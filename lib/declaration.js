/**
 * Declaration / index rendering (ticket 01).
 *
 * Two channels, two tags, zero overlap:
 *   `<gate-loaded>` — the signatures of capabilities that just arrived (plus on-demand
 *                     section bodies). No index line: an index here is what made every
 *                     load re-send the whole name list back to back.
 *   `<gate-tail>`   — the full loaded-name index and the retry hint. No signatures: they
 *                     were delivered once already and re-sending them grows quadratically.
 *
 * Both renderers are pure: no state is read or written except through the injected
 * resolvers, and neither one records a delivery. Accounting belongs to the coordinator
 * (`markEmitted` after the message is appended), so a render used for a debug line can
 * never consume the one-time delivery.
 *
 * Native mode (host tool registry exposes schemas itself) gets the empty string from both
 * renderers. The freeze flag is the single switch, so a caller cannot inject either block
 * by forgetting a second check.
 */
import { isDeclarable, SECTION_PREFIX, sectionNameOf } from "./loaded-state.js";

/** Placeholder body when an on-demand section was loaded but its text is not available yet. */
export const SECTION_TEXT_MISSING = "（这段正文本次装配没有取到；下一次装配后会补齐。）";

/** Retry hint kept in the tail: the only channel that survives a folded `<gate-loaded>`. */
export const TAIL_HINT = "签名已在本会话的增量声明块里给出；参数不对就用 gate_invoke 试，报错会说明。";

const LOADED_TAG_OPEN = "<gate-loaded>";
const LOADED_TAG_CLOSE = "</gate-loaded>";
const TAIL_TAG_OPEN = "<gate-tail>";
const TAIL_TAG_CLOSE = "</gate-tail>";

/** One compact signature line: `- name({ a: string, b?: number }) — First sentence.` */
const signatureLine = (name, definition) => {
  const parameters = definition && definition.parameters;
  const properties = parameters && parameters.properties;
  const text = () => {
    if (!properties || typeof properties !== "object") return name + "()";
    const required = new Set(Array.isArray(parameters.required) ? parameters.required : []);
    const parts = [];
    for (const [key, value] of Object.entries(properties)) {
      parts.push(key + (required.has(key) ? "" : "?") + ": " + typeOf(value));
    }
    return name + "({ " + parts.join(", ") + " })";
  };
  const head = text();
  const detail = firstSentenceOf(definition && definition.description, 72);
  return detail.length === 0 ? "- " + head : "- " + head + " — " + detail;
};

/** Compact schema type (mirrors the shapes the host actually emits). */
export const typeOf = (schema) => {
  if (!schema || typeof schema !== "object") return "any";
  if (Array.isArray(schema.type)) return schema.type.join("|");
  if (Array.isArray(schema.enum)) return schema.enum.map((value) => JSON.stringify(value)).join("|");
  if (schema.type === "array") return "array<" + typeOf(schema.items) + ">";
  if (schema.type === "object") return "object";
  return typeof schema.type === "string" ? schema.type : "any";
};

/**
 * First sentence only: declarations must stay small and byte-stable, and a multi-sentence
 * description changes on every doc edit (which would invalidate the prefix cache).
 */
const firstSentenceOf = (text, limit) => {
  if (typeof text !== "string") return "";
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 64;
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length === 0) return "";
  const stop = flat.search(/[。！？!?]|\.\s/);
  const head = (stop < 0 ? flat : flat.slice(0, stop)).trim().replace(/[。！？.!?]+$/, "").trim();
  if (head.length === 0) return "";
  return head.length > max ? head.slice(0, Math.max(1, max - 1)).trimEnd() + "…" : head;
};

/** Normalise a section resolver answer: string | { text } | undefined. */
const sectionTextOf = (resolved) => {
  if (typeof resolved === "string") return resolved;
  if (resolved && typeof resolved === "object" && typeof resolved.text === "string") return resolved.text;
  return "";
};

const uniqueSorted = (names) => [...new Set(Array.isArray(names) ? names.filter((n) => typeof n === "string" && n.length > 0) : [])].sort();

export class DeclarationRenderer {
  /**
   * @param {object} [options]
   * @param {() => boolean} [options.freeze] PTC freeze probe; anything but `true` renders nothing.
   */
  constructor(options) {
    const opts = options || {};
    this.freeze = typeof opts.freeze === "function" ? opts.freeze : () => false;
    this.sectionMissingText = typeof opts.sectionMissingText === "string" ? opts.sectionMissingText : SECTION_TEXT_MISSING;
  }

  /** Native mode (or a threw probe) renders nothing at all. */
  frozen() {
    try { return this.freeze() === true; } catch { return false; }
  }

  /**
   * Declare the given capabilities.
   *
   * @param {object} spec
   * @param {string[]} spec.names           loaded keys (`name`, `section:name`, `skill:name`)
   * @param {(name:string) => object} [spec.resolveTool]     -> host tool definition (for `parameters`)
   * @param {(bare:string) => (string|{text:string})} [spec.resolveSection]
   * @param {(name:string) => boolean} [spec.isResidentSection] resident-section filter
   * @returns {string} `<gate-loaded>` block + `<gate-section>` blocks, or ""
   */
  renderLoadedBlock(spec) {
    const input = spec || {};
    if (!this.frozen()) return "";
    const deps = { isResidentSection: input.isResidentSection };
    const names = uniqueSorted(input.names).filter((name) => isDeclarable(name, deps));
    if (names.length === 0) return "";
    const tools = [];
    const sections = [];
    for (const name of names) {
      if (name.startsWith(SECTION_PREFIX)) { sections.push(sectionNameOf(name)); continue; }
      let definition;
      try { definition = typeof input.resolveTool === "function" ? input.resolveTool(name) : undefined; } catch { definition = undefined; }
      tools.push(signatureLine(name, definition));
    }
    const blocks = [];
    if (tools.length > 0) {
      const body = [
        LOADED_TAG_OPEN,
        "本次新增的能力（工具表已冻结）：在 run_code 里用 tools.gate_invoke({ tool: \"名字\", arguments: { … } }) 执行。",
        "目标工具的参数校验照旧；参数不对会得到 isError 结果（错误文本），不会静默成功。",
        ...tools,
        LOADED_TAG_CLOSE,
      ];
      blocks.push(body.join("\n"));
    }
    for (const bare of sections) {
      let body = "";
      try { body = sectionTextOf(typeof input.resolveSection === "function" ? input.resolveSection(bare) : undefined); } catch { body = ""; }
      blocks.push(
        "<gate-section name=\"" + bare + "\">\n" +
        (body.length > 0 ? body : this.sectionMissingText) +
        "\n</gate-section>",
      );
    }
    return blocks.join("\n");
  }

  /**
   * The full loaded-name index plus the retry hint. Never carries a signature.
   *
   * @param {object} spec
   * @param {string[]} spec.names
   * @param {(name:string) => boolean} [spec.isResidentSection]
   * @returns {string} `<gate-tail>` block, or ""
   */
  renderTailIndex(spec) {
    const input = spec || {};
    if (!this.frozen()) return "";
    const deps = { isResidentSection: input.isResidentSection };
    const names = uniqueSorted(input.names).filter((name) => isDeclarable(name, deps));
    if (names.length === 0) return "";
    return [
      TAIL_TAG_OPEN,
      "本次会话已加载 " + names.length + " 个：" + names.join(", "),
      TAIL_HINT,
      TAIL_TAG_CLOSE,
    ].join("\n");
  }
}

export const createDeclarationRenderer = (options) => new DeclarationRenderer(options);

/**
 * Read back which capabilities a `<gate-loaded>` message covers.
 *
 * The coordinator needs this to decide whether the tail can be suppressed: the message
 * itself is the only durable record of coverage (compression removes it, which is exactly
 * the signal to fall back to `<gate-tail>`).
 *
 * @param {string} text message text
 * @returns {{ tools: string[], sections: string[], keys: string[] }}
 */
export const extractDeclaredNamesFromLoadedBlock = (text) => {
  const tools = [];
  const sections = [];
  if (typeof text !== "string" || text.length === 0) return { tools, sections, keys: [] };
  // Section bodies are a separate block: a section-only batch carries **no** `<gate-loaded>`
  // wrapper (see `renderLoadedBlock`), so coverage must be read outside the tool block too.
  // A `<gate-tail>` index never contains `<gate-section>`, so it still counts as no coverage.
  const sectionPattern = /<gate-section\s+name="([^"]*)"/g;
  let hit = sectionPattern.exec(text);
  while (hit !== null) {
    const bare = hit[1];
    if (bare.length > 0 && !sections.includes(bare)) sections.push(bare);
    hit = sectionPattern.exec(text);
  }
  // Tool names only come from the declaration channel: a `<gate-tail>` index lists names
  // too, but those carry no signatures and must not count as coverage.
  const open = text.indexOf(LOADED_TAG_OPEN);
  if (open < 0) {
    return { tools, sections, keys: sections.map((bare) => SECTION_PREFIX + bare) };
  }
  const close = text.indexOf(LOADED_TAG_CLOSE, open);
  const head = text.slice(open + LOADED_TAG_OPEN.length, close < 0 ? text.length : close);
  for (const line of head.split(/\r?\n/)) {
    const match = /^-\s+([^\s(]+)\s*\(/.exec(line.trim());
    if (match === null) continue;
    const name = match[1];
    if (name.length === 0 || tools.includes(name)) continue;
    tools.push(name);
  }
  return { tools, sections, keys: [...tools, ...sections.map((bare) => SECTION_PREFIX + bare)] };
};
