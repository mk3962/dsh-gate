/**
 * TailCoordinator unit tests (ticket 01).
 *
 * Every assertion is made on the external seam: the decision messages the host will
 * append, their source tags, their determinism, and what the second and third steps see
 * after a fold. The surface is a small fake (node ids + eventAt) — the same shape the host
 * exposes and the same shape the S1 contract seam uses.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { createGateUserMessage } from "../lib/messages.js";
import { createLoadedState } from "../lib/loaded-state.js";
import { createDeclarationRenderer } from "../lib/declaration.js";
import {
  TailCoordinator,
  createTailCoordinator,
  activeSurfaceMessages,
  isLoadedMessage,
  isTailMessage,
  messageTextOf,
  GATE_LOADED_KIND,
  TAIL_KIND,
} from "../lib/tail.js";

/** Minimal host-shaped surface: append-only node ids, eventAt(id) resolution. */
const makeSurface = (initial) => {
  const events = [];
  let nextId = 1;
  const session = {
    header: {},
    surface: { get nodes() { return events.map((event) => event.id); } },
    eventAt(id) {
      const hit = events.find((event) => event.id === id);
      return hit === undefined ? undefined : { type: hit.type, data: hit.data };
    },
    append(message) {
      const id = nextId;
      nextId += 1;
      events.push({ id, type: "user/message", data: { message } });
      return id;
    },
    push(event) { events.push(event); },
    messages() { return events.map((event) => (event.data.message !== undefined ? event.data.message : event.data)); },
  };
  for (const message of initial || []) session.append(message);
  return session;
};

const TOOLS = new Map([
  ["univer_doc", { name: "univer_doc", description: "文档工具。" }],
  ["ssh_exec", { name: "ssh_exec", description: "命令工具。", parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } }],
]);
const SECTIONS = new Map([["docs", "DOCS-BODY"]]);

const makeRig = (options) => {
  const opts = options || {};
  const agent = { id: opts.id || "agent-1", session: opts.session === undefined ? makeSurface() : opts.session };
  const loadedState = createLoadedState();
  const renderer = createDeclarationRenderer({ freeze: () => opts.freeze !== false });
  const coordinator = createTailCoordinator({
    loadedState,
    renderer,
    freeze: () => opts.freeze !== false,
    resolveTool: (name) => TOOLS.get(name),
    resolveSection: (bare) => SECTIONS.get(bare),
    isResidentSection: (bare) => bare === "pinned",
    createUserMessage: createGateUserMessage,
  });
  return { agent, loadedState, renderer, coordinator };
};

const run = async (rig, messages) => {
  const decision = { kind: "enter", messages: messages === undefined ? [] : messages };
  const next = await rig.coordinator.coordinate({ agent: rig.agent, decision, messages: decision.messages });
  return next;
};

/** One full host turn: run pre-step, then append the produced messages to the surface. */
const runTurn = async (rig, messages) => {
  const input = messages === undefined ? [] : messages;
  const next = await run(rig, input);
  for (const message of next.messages) {
    if (input.includes(message)) continue;
    rig.agent.session.append(message);
  }
  return next;
};

const userMessage = (id, text) => ({ id, role: "user", content: [{ type: "text", text }] });
const assistant = (id) => ({ id, role: "assistant", content: [{ type: "text", text: "答" }] });

test("step A: pending capabilities merge into ONE <gate-loaded> user message", async () => {
  const rig = makeRig();
  rig.loadedState.markLoaded(rig.agent, ["univer_doc"]);
  rig.loadedState.markLoaded(rig.agent, ["ssh_exec"]);
  const next = await run(rig, [userMessage("u1", "hi")]);
  assert.equal(next.messages.length, 2, "两批加载必须合并成一条，而不是首尾各一条");
  const block = next.messages[1];
  assert.equal(block.role, "user");
  assert.equal(block.source.kind, GATE_LOADED_KIND);
  const text = messageTextOf(block);
  assert.ok(text.includes("<gate-loaded>"), text);
  assert.ok(text.includes("- univer_doc()") && text.includes("- ssh_exec({ command: string })"), text);
  assert.match(String(block.id), /^gate-loaded-/, "退化 id 必须带确定性前缀");
  assert.deepEqual(rig.loadedState.view(rig.agent).emitted, ["ssh_exec", "univer_doc"], "投递确认后才记账");
});

test("step A: emitted accounting happens only after the append (render alone never consumes it)", async () => {
  const rig = makeRig();
  rig.loadedState.markLoaded(rig.agent, ["univer_doc"]);
  // A pure render (diagnostics / debug) must not mark anything as delivered.
  rig.renderer.renderLoadedBlock({ names: ["univer_doc"], resolveTool: (name) => TOOLS.get(name) });
  assert.deepEqual(rig.loadedState.view(rig.agent).emitted, []);
  const first = await runTurn(rig, [userMessage("u1", "hi")]);
  assert.equal(first.messages.length, 2);
  // The next step has nothing pending and the surface covers it: zero injection.
  const second = await runTurn(rig, [assistant("a1")]);
  assert.equal(second.messages.length, 1, "已投递的不许重发");
  assert.equal(second.messages[0].id, "a1");
});

test("step A: a second batch after delivery produces exactly one more block", async () => {
  const rig = makeRig();
  rig.loadedState.markLoaded(rig.agent, ["univer_doc"]);
  await runTurn(rig, [userMessage("u1", "一")]);
  rig.loadedState.markLoaded(rig.agent, ["ssh_exec"]);
  const next = await runTurn(rig, [assistant("a1")]);
  assert.equal(next.messages.length, 2, "只有本次新增的一条声明（+ 本轮原有消息）");
  const text = messageTextOf(next.messages[1]);
  assert.ok(text.includes("ssh_exec"), text);
  assert.equal(text.includes("univer_doc"), false, "增量块只含本次新增：" + text);
});

test("step A: skills and resident sections never reach the declaration", async () => {
  const rig = makeRig();
  rig.loadedState.markLoaded(rig.agent, ["skill:univer", "section:pinned"]);
  const next = await run(rig);
  assert.equal(next.messages.length, 0, "只有技能/常驻段时零注入");
});

test("native mode injects neither channel and records nothing", async () => {
  const rig = makeRig({ freeze: false });
  rig.loadedState.markLoaded(rig.agent, ["univer_doc"]);
  const next = await run(rig, [userMessage("u1", "hi")]);
  assert.equal(next.messages.length, 1);
  assert.equal(next.messages[0].id, "u1");
  assert.deepEqual(rig.loadedState.view(rig.agent).emitted, []);
});

test("step B: a fully covered context suppresses <gate-tail> entirely", async () => {
  const rig = makeRig();
  rig.loadedState.markLoaded(rig.agent, ["univer_doc", "ssh_exec"]);
  const first = await run(rig);
  rig.agent.session.append(first.messages[0]);
  // Second step, different turn messages: coverage comes from the surface, not this turn.
  const second = await run(rig, [assistant("a1")]);
  assert.equal(second.messages.length, 1, "全覆盖时不许注入 <gate-tail>");
  assert.equal(second.messages[0].id, "a1");
});

test("step B: coverage is per item — one missing declaration triggers the tail", async () => {
  const rig = makeRig();
  rig.loadedState.markLoaded(rig.agent, ["univer_doc", "ssh_exec"]);
  await runTurn(rig, [userMessage("u1", "一")]);
  // A partial declaration survives (only univer_doc): ssh_exec's signature is gone.
  const partial = {
    id: "gate-loaded-partial",
    role: "user",
    source: { kind: GATE_LOADED_KIND },
    content: [{ type: "text", text: "<gate-loaded>\n- univer_doc()\n</gate-loaded>" }],
  };
  rig.agent.session = makeSurface([userMessage("u1", "一"), partial]);
  const healed = await run(rig, [assistant("a2")]);
  assert.equal(healed.messages.length, 2, "缺失一项就要兜底注入");
  assert.equal(isTailMessage(healed.messages[1]), true);
  assert.ok(messageTextOf(healed.messages[1]).includes("ssh_exec"));
});

test("step C: after a fold the tail self-heals with one deterministic message", async () => {
  const rig = makeRig();
  rig.loadedState.markLoaded(rig.agent, ["univer_doc", "ssh_exec"]);
  const first = await run(rig);
  assert.equal(first.messages.length, 1, "先投递声明");
  // Simulate compression: the surface no longer has the <gate-loaded>.
  rig.agent.session = makeSurface([userMessage("u1", "hi")]);
  const healed = await run(rig, [assistant("a2")]);
  assert.equal(healed.messages.length, 2);
  const tail = healed.messages[1];
  assert.equal(tail.source.kind, TAIL_KIND);
  assert.match(String(tail.id), /^gate-tail-/);
  const text = messageTextOf(tail);
  assert.ok(text.includes("<gate-tail>") && text.includes("</gate-tail>"), text);
  assert.ok(text.includes("univer_doc") && text.includes("ssh_exec"), text);
  assert.equal(text.includes("ssh_exec({"), false, "兜底块只给索引，不重复签名");
});

test("step C: an identical active tail suppresses a second injection (no per-step repeat)", async () => {
  const rig = makeRig();
  rig.loadedState.markLoaded(rig.agent, ["univer_doc"]);
  await run(rig);
  rig.agent.session = makeSurface();
  const healed = await run(rig, [assistant("a2")]);
  assert.equal(healed.messages.length, 2);
  rig.agent.session.append(healed.messages[1]);
  const again = await run(rig, [assistant("a3")]);
  assert.equal(again.messages.length, 1, "表面里已有同一份尾块，不许再发");
  assert.equal(again.messages[0].id, "a3");
});

test("step C: a changed index replaces the tail instead of stacking a stale one", async () => {
  const rig = makeRig();
  rig.loadedState.markLoaded(rig.agent, ["univer_doc"]);
  await run(rig);
  rig.agent.session = makeSurface();
  const healed = await run(rig, [assistant("a2")]);
  rig.agent.session.append(healed.messages[1]);
  // A new capability arrives; its declaration is emitted, and the old tail is now stale.
  rig.loadedState.markLoaded(rig.agent, ["ssh_exec"]);
  const next = await run(rig, [assistant("a3")]);
  const kinds = next.messages.map((message) => (message.source && message.source.kind) || message.role);
  assert.deepEqual(kinds, ["assistant", GATE_LOADED_KIND, TAIL_KIND], "先投递新签名，再刷新索引：" + kinds.join(","));
  assert.ok(messageTextOf(next.messages[2]).includes("ssh_exec"));
});

test("determinism: identical state yields byte-identical messages across coordinators", async () => {
  const a = makeRig();
  const b = makeRig();
  for (const rig of [a, b]) rig.loadedState.markLoaded(rig.agent, ["univer_doc", "ssh_exec", "section:docs"]);
  const first = await run(a);
  const second = await run(b);
  assert.equal(messageTextOf(first.messages[0]), messageTextOf(second.messages[0]), "同一份清单必须逐字节相同");
  assert.equal(first.messages[0].id, second.messages[0].id, "确定性 id（前缀缓存纪律）");
});

test("the existing decision object is never mutated and untouched messages keep identity", async () => {
  const rig = makeRig();
  rig.loadedState.markLoaded(rig.agent, ["univer_doc"]);
  const history = [userMessage("u1", "一"), assistant("a1")];
  const decision = { kind: "enter", messages: history.slice() };
  const next = await rig.coordinator.coordinate({ agent: rig.agent, decision, messages: decision.messages });
  assert.equal(history.length, 2, "输入数组不许被就地修改");
  assert.equal(next.messages[0], history[0]);
  assert.equal(next.messages[1], history[1]);
  assert.notEqual(next, decision);
});

test("no change returns the original decision object (byte-stable no-op)", async () => {
  const rig = makeRig();
  const decision = { kind: "enter", messages: [userMessage("u1", "hi")] };
  const next = await rig.coordinator.coordinate({ agent: rig.agent, decision, messages: decision.messages });
  assert.equal(next, decision, "什么都没变时必须原对象返回");
});

test("surface probing fails loudly and names the missing contract item", async () => {
  // 票 05：这四处是目标宿主上的**必需契约**，缺失时必须显式抛错并指明是哪一项，
  // 不再退化成「没有表面信息」（那会让 <gate-tail> 在真机上静默重复注入）。
  assert.throws(() => activeSurfaceMessages(undefined), /agent\.session/, "没有 agent 就没有会话契约");
  assert.throws(() => activeSurfaceMessages({}), /agent\.session/, "agent 没有 session");
  assert.throws(() => activeSurfaceMessages({ session: {} }), /session\.surface/, "有 session 没有 surface");
  assert.throws(
    () => activeSurfaceMessages({ session: { surface: {} } }),
    /session\.surface\.nodes/,
    "缺 nodes 必须点名 session.surface.nodes",
  );
  assert.throws(
    () => activeSurfaceMessages({ session: { surface: { nodes: [1, 2] } } }),
    /session\.eventAt/,
    "缺 eventAt 必须点名 session.eventAt",
  );
  const throwing = { session: { surface: { nodes: [1] }, eventAt: () => { throw new Error("boom"); } } };
  assert.throws(() => activeSurfaceMessages(throwing), /session\.eventAt.*boom/, "读取抛错同样是契约漂移");
  const mixed = {
    session: {
      surface: { nodes: [1, 2, 3] },
      eventAt: (id) => (id === 1 ? { type: "user/message", data: userMessage("u1", "hi") }
        : id === 2 ? { type: "step/start", data: {} }
          : id === 3 ? { type: "user/message", data: { message: userMessage("u2", "there") } } : undefined),
    },
  };
  assert.deepEqual(activeSurfaceMessages(mixed).map((message) => message.id), ["u1", "u2"]);
  // 契约缺失不许被吞成「一切都没声明」：协调器必须把错误抛给宿主，而不是静默重发。
  const rig = makeRig({ session: null });
  rig.loadedState.markLoaded(rig.agent, ["univer_doc"]);
  await assert.rejects(run(rig), /宿主契约缺失 — agent\.session/, "没有表面时协调器必须显式失败并点名");
});

test("constructor contract: loadedState and renderer are required", () => {
  assert.throws(() => new TailCoordinator({}), /loadedState/);
  assert.throws(() => new TailCoordinator({ loadedState: createLoadedState() }), /renderer/);
});

test("message guards are tag-based and ignore objects without source", () => {
  assert.equal(isLoadedMessage({ source: { kind: GATE_LOADED_KIND } }), true);
  assert.equal(isLoadedMessage({ source: { kind: TAIL_KIND } }), false);
  assert.equal(isTailMessage({ source: { kind: TAIL_KIND } }), true);
  assert.equal(isTailMessage({ role: "user" }), false);
  assert.equal(messageTextOf({ content: [{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }] }), "a\nb");
});
// ─────────────────────────────────────────────────────────────────────────────
// 定点变异：删掉被测分支，同一组断言必须变红（规格 §805「删分支必须红」）
// ─────────────────────────────────────────────────────────────────────────────
import { loadMutated, cleanupMutations } from "./seams/mutation.mjs";

const mustGoRed = async (label, fn) => {
  try {
    await fn();
  } catch {
    return;
  }
  throw new Error("mutation survived: " + label + " 的断言在变异副本上仍然通过（假绿）");
};

/** 用变异后的 tail.js 重搭一条最短链路（依赖模块用原实现）。 */
const mutatedRig = async (mutations) => {
  const mutated = await loadMutated("lib/tail.js", mutations);
  const ns = mutated.namespace;
  const loadedState = createLoadedState();
  const renderer = createDeclarationRenderer({ freeze: () => true });
  const session = makeSurface();
  const agent = { id: "agent-mut", session };
  const coordinator = ns.createTailCoordinator({
    loadedState,
    renderer,
    freeze: () => true,
    resolveTool: (name) => TOOLS.get(name),
    resolveSection: (bare) => SECTIONS.get(bare),
    isResidentSection: (bare) => bare === "pinned",
    createUserMessage: createGateUserMessage,
  });
  return { mutated, loadedState, agent, coordinator };
};

test("mutation: dropping the coverage check must turn the suppression assertion red", async () => {
  const rig = await mutatedRig([{
    label: "coverage suppression removed",
    find: "    if (missing.length === 0) return this.finish(decision, kept, messages);",
    replace: "    if (missing.length === -1) return this.finish(decision, kept, messages);",
  }]);
  try {
    rig.loadedState.markLoaded(rig.agent, ["univer_doc"]);
    const first = await rig.coordinator.coordinate({ agent: rig.agent, decision: { kind: "enter", messages: [] }, messages: [] });
    // Only the declaration reaches the surface: no tail exists to mask the coverage branch.
    for (const message of first.messages) {
      if (message.source && message.source.kind === GATE_LOADED_KIND) rig.agent.session.append(message);
    }
    const second = await rig.coordinator.coordinate({ agent: rig.agent, decision: { kind: "enter", messages: [assistant("a1")] }, messages: [assistant("a1")] });
    await mustGoRed("全覆盖时仍然注入了 <gate-tail>", () => {
      assert.equal(second.messages.length, 1, "全覆盖必须 0 注入");
    });
  } finally {
    rig.mutated.cleanup();
    cleanupMutations();
  }
});

test("mutation: dropping the delivery accounting must turn the 'no re-send' assertion red", async () => {
  const rig = await mutatedRig([{
    label: "emit accounting removed",
    find: "        this.loadedState.markEmitted(agent, pending);",
    replace: "        /* accounting removed */",
  }]);
  try {
    rig.loadedState.markLoaded(rig.agent, ["univer_doc"]);
    await rig.coordinator.coordinate({ agent: rig.agent, decision: { kind: "enter", messages: [] }, messages: [] });
    await mustGoRed("投递后没有记账（每步都会重发）", () => {
      assert.deepEqual(rig.loadedState.view(rig.agent).emitted, ["univer_doc"]);
    });
  } finally {
    rig.mutated.cleanup();
    cleanupMutations();
  }
});

test("mutation: removing the identical-tail dedupe must turn the no-repeat assertion red", async () => {
  const rig = await mutatedRig([{
    label: "tail dedupe removed",
    find: "    if (newestTail === text) return this.finish(decision, kept, messages);",
    replace: "    if (false) return this.finish(decision, kept, messages);",
  }]);
  try {
    rig.loadedState.markLoaded(rig.agent, ["univer_doc"]);
    rig.loadedState.markEmitted(rig.agent, ["univer_doc"]);
    const first = await rig.coordinator.coordinate({ agent: rig.agent, decision: { kind: "enter", messages: [] }, messages: [] });
    for (const message of first.messages) rig.agent.session.append(message);
    const second = await rig.coordinator.coordinate({ agent: rig.agent, decision: { kind: "enter", messages: [assistant("a2")] }, messages: [assistant("a2")] });
    await mustGoRed("同一份尾块每步重发", () => {
      assert.equal(second.messages.length, 1, "已有的同一份尾块不许重发");
    });
  } finally {
    rig.mutated.cleanup();
    cleanupMutations();
  }
});
