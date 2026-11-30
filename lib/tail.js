/**
 * Pre-step declaration coordinator (ticket 01).
 *
 * Runs on `agent/pre-step` in PTC freeze mode and owns the whole delivery pipeline:
 *
 *   A. Pending — every loaded-but-unannounced capability (merged across all `gate_load`
 *      calls of the step) becomes **one** `role=user` `<gate-loaded>` message appended at
 *      the tail. `markEmitted` runs only after the append is confirmed, so a throw before
 *      that point leaves the capabilities pending instead of silently losing them.
 *   B. Coverage — scan the active surface nodes for `<gate-loaded>` and `<gate-tail>`
 *      messages. If every declarable loaded name is covered by an active declaration,
 *      `<gate-tail>` is suppressed entirely (zero injection).
 *   C. Self-heal — if anything is missing (folded out, truncated, or the plugin restarted
 *      with a warm session), render the index and compare it with the newest active
 *      `<gate-tail>`. Identical means a previous step already healed it: skip. Different
 *      (or absent) means append exactly one deterministic message.
 *
 * Why the surface and not just this step's messages: the host hands `pre-step` only the
 * messages claimed for the current turn. Everything else lives in `session.surface.nodes`,
 * and compression removes nodes from there — that removal is the self-heal trigger.
 *
 * Native mode is a no-op: the host tool registry already exposes newly loaded schemas, so
 * injecting either block would only duplicate them.
 */
import { createGateUserMessage } from "./messages.js";
import { extractDeclaredNamesFromLoadedBlock } from "./declaration.js";

export const GATE_LOADED_KIND = "gate-loaded";
export const TAIL_KIND = "gate-tail";

export const LOADED_ID_PREFIX = "gate-loaded";
export const TAIL_ID_PREFIX = "gate-tail";

/** Source marker for a declaration message (`source.kind` is the only durable tag). */
export const isLoadedMessage = (message) => Boolean(
  message && typeof message === "object" && message.source && typeof message.source === "object"
  && message.source.kind === GATE_LOADED_KIND,
);

export const isTailMessage = (message) => Boolean(
  message && typeof message === "object" && message.source && typeof message.source === "object"
  && message.source.kind === TAIL_KIND,
);

/** Single text-block body of a message (the gate only ever writes one text block). */
export const messageTextOf = (message) => {
  if (!message || typeof message !== "object") return "";
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) if (block && typeof block.text === "string") parts.push(block.text);
  return parts.join("\n");
};

/**
 * Read the newest user message of the active surface.
 *
 * The host API is probed rather than assumed: `session.surface.nodes` is a node-id
 * sequence and `session.eventAt(id)` resolves one node. Either half missing means "no
 * surface information", which must degrade to an empty list (never to a throw).
 *
 * @returns {object[]} messages, oldest first
 */
export const activeSurfaceMessages = (agent) => {
  try {
    const session = agent && agent.session;
    const surface = session && session.surface;
    const nodes = surface && surface.nodes;
    if (nodes === undefined || nodes === null) return [];
    const list = Array.from(nodes);
    if (typeof session.eventAt !== "function") return [];
    const out = [];
    for (const id of list) {
      const event = session.eventAt(id);
      if (!event || event.type !== "user/message") continue;
      const data = event.data;
      const message = data && data.message !== undefined ? data.message : data;
      if (message && typeof message === "object") out.push(message);
    }
    return out;
  } catch {
    return [];
  }
};

export class TailCoordinator {
  /**
   * @param {object} deps
   * @param {object} deps.loadedState   LoadedState instance (`lib/loaded-state.js`)
   * @param {object} deps.renderer      DeclarationRenderer instance (`lib/declaration.js`)
   * @param {() => boolean} [deps.freeze] PTC freeze probe (defaults to the renderer's)
   * @param {(name:string) => object} [deps.resolveTool]
   * @param {(bare:string) => (string|{text:string})} [deps.resolveSection]
   * @param {(name:string) => boolean} [deps.isResidentSection]
   * @param {(spec:object) => Promise<object>} [deps.createUserMessage] message factory
   * @param {object} [deps.logger]
   */
  constructor(deps) {
    const source = deps || {};
    if (!source.loadedState) throw new TypeError("TailCoordinator requires loadedState");
    if (!source.renderer) throw new TypeError("TailCoordinator requires renderer");
    this.loadedState = source.loadedState;
    this.renderer = source.renderer;
    this.freeze = typeof source.freeze === "function" ? source.freeze : () => this.renderer.frozen();
    this.resolveTool = source.resolveTool;
    this.resolveSection = source.resolveSection;
    this.isResidentSection = source.isResidentSection;
    // Default to the canonical constructor so the id grammar stays single-source: the same
    // body must always yield the same id, or the prefix cache breaks at this message.
    this.createUserMessage = typeof source.createUserMessage === "function" ? source.createUserMessage : createGateUserMessage;
    this.logger = source.logger;
  }

  /** Freeze probe shared by both channels (native mode => false). */
  frozen() {
    try { return this.freeze() === true; } catch { return false; }
  }

  /** Policy-dependent half of the shared declarable predicate. */
  deps() {
    return { isResidentSection: this.isResidentSection };
  }

  /**
   * Run the three-step pipeline against a pre-step decision.
   *
   * @param {object} input
   * @param {object} input.agent
   * @param {object[]} input.messages  decision messages (mutated only by appending a copy)
   * @returns {Promise<object>} the decision to return (same object when nothing changed)
   */
  async coordinate(input) {
    const agent = input && input.agent;
    const decision = input && input.decision;
    const messages = input && Array.isArray(input.messages) ? input.messages : [];
    const shape = decision && typeof decision === "object" ? decision : { messages };
    // Native / no agent / gate disabled: nothing to add, and nothing to remove either —
    // a block left from an earlier PTC session is legitimate history.
    if (!this.frozen() || agent === null || typeof agent !== "object") return shape;
    const predicate = this.deps();
    const surface = activeSurfaceMessages(agent);
    // Appended in this step: step B must see them (the surface may not include them yet).
    const appended = [];
    // The host only appends to the surface, so blocks replayed into this turn's messages
    // (a few host versions do that) are still delivered this step and count as coverage.
    const visible = [...surface, ...messages];
    let kept = messages;

    // ── Step A: one merged <gate-loaded> for everything still pending ───────────────────
    const pending = this.loadedState.pendingNames(agent, predicate);
    if (pending.length > 0) {
      const text = this.renderer.renderLoadedBlock({
        names: pending,
        resolveTool: this.resolveTool,
        resolveSection: this.resolveSection,
        isResidentSection: this.isResidentSection,
      });
      if (text.length > 0) {
        const message = await this.makeMessage(LOADED_ID_PREFIX, { kind: GATE_LOADED_KIND }, text);
        kept = [...kept, message];
        appended.push(message);
        // Accounting happens here and only here: the message is now part of the decision
        // the host is about to append to the surface.
        this.loadedState.markEmitted(agent, pending);
      }
    }

    // ── Step B: coverage of the active context ─────────────────────────────────────────
    const declarable = this.loadedState.declarableLoadedNames(agent, predicate);
    if (declarable.length === 0) {
      // Nothing loaded (or only skills / resident sections): suppress the tail entirely.
      return this.finish(decision, kept, messages);
    }
    const coverage = new Set();
    let newestTail = "";
    for (const message of [...visible, ...appended]) {
      if (isLoadedMessage(message)) {
        for (const key of extractDeclaredNamesFromLoadedBlock(messageTextOf(message)).keys) coverage.add(key);
        continue;
      }
      if (isTailMessage(message)) newestTail = messageTextOf(message);
    }
    // A <gate-tail> only lists names; it is not a declaration, so it never adds coverage.
    const missing = declarable.filter((name) => !coverage.has(name));
    if (missing.length === 0) return this.finish(decision, kept, messages);

    // ── Step C: self-heal, deduplicated against the newest active tail ──────────────────
    const text = this.renderer.renderTailIndex({
      names: this.loadedState.view(agent).loaded,
      isResidentSection: this.isResidentSection,
    });
    if (text.length === 0) return this.finish(decision, kept, messages);
    if (newestTail === text) return this.finish(decision, kept, messages);
    const message = await this.makeMessage(TAIL_ID_PREFIX, { kind: TAIL_KIND }, text);
    kept = [...kept, message];
    appended.push(message);
    return this.finish(decision, kept, messages);
  }

  /** Build one gate message through the injected factory (canonical constructor by default). */
  async makeMessage(idPrefix, source, text) {
    const produced = await this.createUserMessage({ source, text, idPrefix });
    if (produced === null || typeof produced !== "object") {
      throw new TypeError("createUserMessage() must return a message object");
    }
    return produced;
  }

  /** Return the original decision untouched when nothing was appended. */
  finish(decision, kept, messages) {
    if (kept === messages) return decision === undefined || decision === null ? { messages } : decision;
    if (decision === undefined || decision === null) return { messages: kept };
    return { ...decision, messages: kept };
  }
}

export const createTailCoordinator = (deps) => new TailCoordinator(deps);
