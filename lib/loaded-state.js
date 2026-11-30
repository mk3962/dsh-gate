/**
 * Loaded-state bookkeeping (ticket 01).
 *
 * Two sets per agent, deliberately never merged:
 *   loaded  — what the model may invoke right now.
 *   emitted — what the model has actually been *told* about (a delivered `<gate-loaded>`).
 *
 * The split exists because rendering is not delivery. A signature can be rendered into a
 * return value that the caller never prints, and a declaration can be folded out of the
 * active context afterwards. Accounting at render time would mark both cases as told and
 * leave no way back in; `markEmitted` is therefore the only writer of `emitted` and the
 * caller invokes it at the moment the message is appended.
 *
 * Policy sweeps remove a name from both sets in one pass. A half sweep (loaded pruned,
 * emitted kept) permanently silences a capability: it is "loaded" again after the policy
 * revision is reverted, but nobody ever re-announces its signature (D20).
 */

/** Loaded-key prefixes. Both are part of the public key grammar, not implementation detail. */
export const SKILL_PREFIX = "skill:";
export const SECTION_PREFIX = "section:";

/** Resident tier value (mirrors lib/tiers.js TIER_RESIDENT without importing the policy layer). */
const RESIDENT_TIER = 1;

export const isSkillKey = (name) => typeof name === "string" && name.startsWith(SKILL_PREFIX);
export const isSectionKey = (name) => typeof name === "string" && name.startsWith(SECTION_PREFIX);

/** `section:free-search:engines` -> `free-search:engines`; non-section keys -> "". */
export const sectionNameOf = (name) => (isSectionKey(name) ? name.slice(SECTION_PREFIX.length) : "");

/**
 * The one predicate deciding whether a loaded name deserves a declaration, shared by
 * `<gate-loaded>` rendering, `<gate-tail>` indexing and pending computation.
 *
 * Two exclusions:
 *   - `skill:*`: skill bodies are delivered by `gate_load` itself; repeating them in a
 *     declaration block would duplicate a long text on every load.
 *   - resident sections: the body already sits in the system prompt. Declaring it again
 *     shows the same text twice and, worse, makes the tail index list a section that has
 *     no declaration behind it.
 *
 * `deps` carries the policy-dependent half of the answer so this module stays free of the
 * policy layer:
 *   deps.isResidentSection(bareName) -> boolean   (preferred)
 *   deps.tierForSection(bareName) + deps.residentTier -> boolean (fallback)
 * Missing deps means "nothing is resident", which is the only self-consistent default.
 */
export const isDeclarable = (name, deps) => {
  if (typeof name !== "string" || name.length === 0) return false;
  if (isSkillKey(name)) return false;
  if (!isSectionKey(name)) return true;
  const bare = sectionNameOf(name);
  if (bare.length === 0) return false;
  const source = deps === null || typeof deps !== "object" ? {} : deps;
  try {
    if (typeof source.isResidentSection === "function") return source.isResidentSection(bare) !== true;
    if (typeof source.tierForSection === "function") {
      const resident = source.residentTier === undefined ? RESIDENT_TIER : source.residentTier;
      return source.tierForSection(bare) !== resident;
    }
  } catch {
    // A policy probe that throws must not take the whole pre-step down; treat as declarable.
    return true;
  }
  return true;
};

/** Filter + stable order (byte-stable declarations need a deterministic sequence). */
export const declarableNames = (names, deps) => {
  const out = [];
  for (const name of [...new Set(Array.isArray(names) ? names : [])].sort()) {
    if (isDeclarable(name, deps)) out.push(name);
  }
  return out;
};

/**
 * Per-agent `loaded` / `emitted` bookkeeping.
 *
 * Agents are objects (the host hands the gate the live agent instance), so the storage is
 * a WeakMap: releasing an agent releases its state with it. A non-object agent has no
 * state and every reader returns an empty answer — a missing agent must never make the
 * gate invent capabilities.
 */
export class LoadedState {
  constructor() {
    this.entries = new WeakMap();
  }

  /** Internal entry lookup; `create` decides whether a missing agent gets a fresh entry. */
  entryOf(agent, create) {
    if (agent === null || typeof agent !== "object") return undefined;
    let state = this.entries.get(agent);
    if (state === undefined && create === true) {
      state = { loaded: new Set(), emitted: new Set() };
      this.entries.set(agent, state);
    }
    return state;
  }

  has(agent) { return this.entryOf(agent, false) !== undefined; }

  /** Record capabilities the model may now invoke. Returns the newly added names. */
  markLoaded(agent, names) {
    const state = this.entryOf(agent, true);
    if (state === undefined) return [];
    const added = [];
    for (const name of Array.isArray(names) ? names : [names]) {
      if (typeof name !== "string" || name.length === 0) continue;
      if (state.loaded.has(name)) continue;
      state.loaded.add(name);
      added.push(name);
    }
    return added;
  }

  /**
   * Record that these capabilities were actually delivered to the conversation.
   * Explicit on purpose: pure rendering never calls this, so a render used for a log line
   * or a debug probe cannot consume the one-time delivery.
   *
   * Names that are not currently loaded are ignored — `emitted` stays a subset of
   * `loaded`, which is what makes the symmetric sweep sufficient.
   */
  markEmitted(agent, names) {
    const state = this.entryOf(agent, false);
    if (state === undefined) return [];
    const added = [];
    for (const name of Array.isArray(names) ? names : [names]) {
      if (typeof name !== "string" || name.length === 0) continue;
      if (!state.loaded.has(name)) continue;
      if (state.emitted.has(name)) continue;
      state.emitted.add(name);
      added.push(name);
    }
    return added;
  }

  /** Loaded capabilities that still need a declaration, in stable order. */
  pendingNames(agent, deps) {
    const state = this.entryOf(agent, false);
    if (state === undefined) return [];
    const out = [];
    for (const name of [...state.loaded].sort()) {
      if (state.emitted.has(name)) continue;
      if (!isDeclarable(name, deps)) continue;
      out.push(name);
    }
    return out;
  }

  /** Every loaded capability that deserves a declaration (delivered or not). */
  declarableLoadedNames(agent, deps) {
    const state = this.entryOf(agent, false);
    if (state === undefined) return [];
    return [...state.loaded].filter((name) => isDeclarable(name, deps)).sort();
  }

  /**
   * Apply a policy revision atomically: drop everything `shouldKeep` rejects from
   * `loaded` **and** from `emitted`. Removing only the loaded entry would leave an
   * `emitted` ghost that suppresses the declaration forever once the name comes back.
   */
  sweepPolicy(agent, shouldKeep) {
    const state = this.entryOf(agent, false);
    const dropped = { loaded: [], emitted: [] };
    if (state === undefined) return dropped;
    const keep = typeof shouldKeep === "function" ? shouldKeep : () => true;
    for (const name of [...state.loaded].sort()) {
      let alive = true;
      try { alive = keep(name) !== false; } catch { alive = true; }
      if (alive) continue;
      state.loaded.delete(name);
      dropped.loaded.push(name);
    }
    // Symmetric pass: anything emitted but no longer loaded is stale by definition
    // (a name can only become unloaded through this sweep, a load, or a release).
    for (const name of [...state.emitted].sort()) {
      if (state.loaded.has(name)) continue;
      state.emitted.delete(name);
      dropped.emitted.push(name);
    }
    return dropped;
  }

  /** Read-only projection (diagnostics / snapshot); copies, never the live sets. */
  view(agent) {
    const state = this.entryOf(agent, false);
    return {
      loaded: state === undefined ? [] : [...state.loaded].sort(),
      emitted: state === undefined ? [] : [...state.emitted].sort(),
    };
  }

  /** Drop all state for one agent (release path). */
  forget(agent) {
    return this.entryOf(agent, false) === undefined ? false : this.entries.delete(agent);
  }
}

export const createLoadedState = () => new LoadedState();
