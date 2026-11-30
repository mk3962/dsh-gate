/**
 * LoadedState unit tests (ticket 01).
 *
 * Behaviour under test lives entirely in the observable seam: which names are pending,
 * whether a sweep left an asymmetrical ghost behind, and whether a pure render can
 * consume a delivery. Nothing here reaches into the internal Sets.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  LoadedState,
  createLoadedState,
  isDeclarable,
  declarableNames,
  sectionNameOf,
  SECTION_PREFIX,
} from "../lib/loaded-state.js";

const agent = () => ({ id: "agent-" + Math.random().toString(16).slice(2) });
const residentNone = () => ({ isResidentSection: () => false });

test("loaded / emitted stay separate: a load is pending until it is explicitly delivered", () => {
  const state = createLoadedState();
  const a = agent();
  state.markLoaded(a, ["read", "write"]);
  assert.deepEqual(state.pendingNames(a, residentNone()), ["read", "write"]);
  state.markEmitted(a, ["read"]);
  assert.deepEqual(state.pendingNames(a, residentNone()), ["write"]);
  assert.deepEqual(state.view(a), { loaded: ["read", "write"], emitted: ["read"] });
});

test("markEmitted refuses names that are not loaded (emitted stays a subset of loaded)", () => {
  const state = createLoadedState();
  const a = agent();
  state.markLoaded(a, ["read"]);
  assert.deepEqual(state.markEmitted(a, ["write"]), [], "不在 loaded 里的名字不许记账");
  assert.deepEqual(state.view(a).emitted, []);
});

test("pendingNames is deduplicated and sorted so declarations render byte-stable", () => {
  const state = createLoadedState();
  const a = agent();
  state.markLoaded(a, ["zeta", "alpha", "zeta", "alpha"]);
  assert.deepEqual(state.pendingNames(a, residentNone()), ["alpha", "zeta"]);
  assert.deepEqual(state.view(a).loaded, ["alpha", "zeta"]);
});

test("skill:* and resident sections are never declarable (one predicate for every caller)", () => {
  const deps = { isResidentSection: (bare) => bare === "HARNESS_IDENTITY" };
  assert.equal(isDeclarable("skill:univer", deps), false);
  assert.equal(isDeclarable(SECTION_PREFIX + "HARNESS_IDENTITY", deps), false);
  assert.equal(isDeclarable(SECTION_PREFIX + "free-search:engines", deps), true);
  assert.equal(isDeclarable("read", deps), true);
  assert.equal(isDeclarable("", deps), false);
  assert.deepEqual(
    declarableNames(["skill:x", "section:HARNESS_IDENTITY", "read", "section:docs"], deps),
    ["read", "section:docs"],
  );
});

test("tierForSection fallback filters resident sections exactly like isResidentSection", () => {
  const a = agent();
  const state = createLoadedState();
  state.markLoaded(a, [SECTION_PREFIX + "pinned", SECTION_PREFIX + "on-demand"]);
  const deps = { tierForSection: (bare) => (bare === "pinned" ? 1 : 2), residentTier: 1 };
  assert.deepEqual(state.pendingNames(a, deps), [SECTION_PREFIX + "on-demand"]);
});

test("a throwing policy probe degrades to 'declarable' instead of breaking pre-step", () => {
  const deps = { tierForSection: () => { throw new Error("policy unavailable"); } };
  assert.equal(isDeclarable(SECTION_PREFIX + "anything", deps), true);
  assert.equal(isDeclarable("read", deps), true);
});

test("D20: sweepPolicy clears loaded AND emitted atomically; a re-loaded name re-announces", () => {
  const state = createLoadedState();
  const a = agent();
  state.markLoaded(a, ["read", "univer_doc", SECTION_PREFIX + "gone"]);
  state.markEmitted(a, ["read", "univer_doc", SECTION_PREFIX + "gone"]);
  const dropped = state.sweepPolicy(a, (name) => name === "read");
  assert.deepEqual(dropped.loaded, [SECTION_PREFIX + "gone", "univer_doc"]);
  assert.deepEqual(dropped.emitted, [SECTION_PREFIX + "gone", "univer_doc"], "清扫必须同时清 emitted（旧实现的缺陷）");
  assert.deepEqual(state.view(a), { loaded: ["read"], emitted: ["read"] });
  // Re-loading the pruned name must produce a declaration again (no emitted ghost).
  state.markLoaded(a, ["univer_doc"]);
  assert.deepEqual(state.pendingNames(a, residentNone()), ["univer_doc"]);
});

test("sweepPolicy keeps emitted symmetrical even for names dropped by an earlier load", () => {
  const state = createLoadedState();
  const a = agent();
  state.markLoaded(a, ["alpha", "beta"]);
  state.markEmitted(a, ["alpha", "beta"]);
  // A keep rule that only names beta: alpha must disappear from both projections.
  state.sweepPolicy(a, (name) => name === "beta");
  assert.deepEqual(state.view(a), { loaded: ["beta"], emitted: ["beta"] });
  assert.deepEqual(state.pendingNames(a, residentNone()), []);
});

test("sweepPolicy tolerates a throwing predicate as 'keep' and an unknown agent", () => {
  const state = createLoadedState();
  const a = agent();
  state.markLoaded(a, ["read"]);
  const dropped = state.sweepPolicy(a, () => { throw new Error("boom"); });
  assert.deepEqual(dropped, { loaded: [], emitted: [] });
  assert.deepEqual(state.view(a).loaded, ["read"]);
  assert.deepEqual(state.sweepPolicy({ id: "stranger" }, () => false), { loaded: [], emitted: [] });
});

test("pure readers never create state for an unknown agent", () => {
  const state = new LoadedState();
  const a = agent();
  assert.deepEqual(state.pendingNames(a, residentNone()), []);
  assert.deepEqual(state.declarableLoadedNames(a, residentNone()), []);
  assert.deepEqual(state.view(a), { loaded: [], emitted: [] });
  assert.equal(state.has(a), false, "读操作不许建条目");
  assert.deepEqual(state.markEmitted(a, ["read"]), [], "没有 loaded 就没有可投递");
  assert.equal(state.forget(a), false);
});

test("forget() releases one agent without touching the others", () => {
  const state = createLoadedState();
  const a = agent();
  const b = agent();
  state.markLoaded(a, ["read"]);
  state.markLoaded(b, ["write"]);
  assert.equal(state.forget(a), true);
  assert.deepEqual(state.view(a).loaded, []);
  assert.deepEqual(state.view(b).loaded, ["write"]);
});

test("non-object agents are inert (no WeakMap key coercion, no throw)", () => {
  const state = createLoadedState();
  for (const value of [undefined, null, "agent", 42]) {
    assert.deepEqual(state.markLoaded(value, ["read"]), []);
    assert.deepEqual(state.view(value), { loaded: [], emitted: [] });
  }
});

test("sectionNameOf unwraps only section keys", () => {
  assert.equal(sectionNameOf(SECTION_PREFIX + "docs"), "docs");
  assert.equal(sectionNameOf("read"), "");
  assert.equal(sectionNameOf("skill:x"), "");
});
// ─────────────────────────────────────────────────────────────────────────────
// 定点变异：删掉被测分支，同一组断言必须变红（规格 §805「删分支必须红」）
// ─────────────────────────────────────────────────────────────────────────────
import { loadMutated, cleanupMutations } from "./seams/mutation.mjs";

/** 跑一条断言，非预期地抛错才算「红」。 */
const mustGoRed = async (label, fn) => {
  try {
    await fn();
  } catch {
    return;
  }
  throw new Error("mutation survived: " + label + " 的断言在变异副本上仍然通过（假绿）");
};

test("mutation: removing the symmetric emitted sweep must turn the D20 assertion red", async () => {
  const mutated = await loadMutated("lib/loaded-state.js", [{
    label: "drop emitted sweep",
    find: "    for (const name of [...state.emitted].sort()) {",
    replace: "    for (const name of []) {",
  }]);
  try {
    const state = mutated.namespace.createLoadedState();
    const a = { id: "agent-mut" };
    state.markLoaded(a, ["univer_doc"]);
    state.markEmitted(a, ["univer_doc"]);
    state.sweepPolicy(a, () => false);
    await mustGoRed("sweepPolicy 漏清 emitted", () => {
      assert.deepEqual(state.view(a), { loaded: [], emitted: [] }, "清扫后两份投影都必须为空");
    });
    // 同一份被清干净的状态在原实现里必须让「重新加载 ⇒ 再次待投递」成立。
    state.markLoaded(a, ["univer_doc"]);
    assert.deepEqual(state.view(a).emitted, ["univer_doc"], "变异副本留下 emitted 幽灵（正是原实现要防的缺陷）");
  } finally {
    mutated.cleanup();
    cleanupMutations();
  }
});

test("mutation: dropping the skill/resident filter must turn the declarable assertion red", async () => {
  const mutated = await loadMutated("lib/loaded-state.js", [{
    label: "skill filter removed",
    find: "  if (isSkillKey(name)) return false;",
    replace: "  if (false) return false;",
  }]);
  try {
    await mustGoRed("skill:* 过滤被删", () => {
      assert.equal(mutated.namespace.isDeclarable("skill:univer", { isResidentSection: () => false }), false);
    });
  } finally {
    mutated.cleanup();
    cleanupMutations();
  }
});
