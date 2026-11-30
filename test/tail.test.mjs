/**
 * PTC 冻结 + 末尾声明 + gate_invoke（工单 07）用例。
 *
 * 回归的是三件真事故/真结论（docs/dsh-gate-0.2.0-03-A原型实验.md）：
 *  1) PTC 判据不能靠 view.visible.has("run_code")（0.2.2 的 view 不含 transport，判据恒假 ⇒
 *     冻结静默失效）；只能看选中的执行器，认不出来就 fail-open 并记录原因。
 *  2) PTC 下每次 gate_load 都改工具表 = 每次从前缀缓存断掉（实测 2.3–2.6K 未命中/步）。
 *     冻结后加载只追加一条尾部声明：工具表、gate-catalog、deny 集逐字节不变。
 *  3) gate_invoke 必须走宿主完整执行管线（参数校验还在），宿主侧错误变成 isError 结果，
 *     闸门自己的越界调用（自调 / 未知 / 上游隐藏）才是程序错误。
 *
 * 宿主来自共享 seam（test/host.mjs），批量管线来自 test/vendor/dsh-tools/pipeline.js。
 * 跑法：node --import ./test/stub-loader.mjs test/tail.test.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGate } from "../lib/gate.js";
import { DEFAULT_POLICY, resolvePolicy } from "../lib/policy.js";
import { mountSectionGate } from "../lib/sections.js";
import { mountTailGate } from "../lib/prestep.js";
import { isLoadedMessage, isTailMessage, messageTextOf } from "../lib/tail.js";
import { registerGateTools } from "../lib/proxy.js";
import { makeHost, makePtcExecutor, makeNativeExecutor, makeOpaqueExecutor } from "./host.mjs";
import { failBatchTimes } from "./vendor/dsh-tools/pipeline.js";

let seq = 0;
const results = [];
const check = async (label, fn) => {
  try { await fn(); results.push({ ok: true, label }); }
  catch (error) { results.push({ ok: false, label, error: String((error && error.message) || error) }); }
};

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "gate-tail-"));
const policyFor = (freeze, extra) => {
  const raw = Object.assign({
    defaults: { capability: 2, section: 2, skillpack: 2 },
    capabilities: { "native:read": { tier: 1 }, "native:pwsh": { tier: 1 } },
  }, extra || {});
  if (freeze !== undefined) raw.freezePtcToolset = freeze;
  return resolvePolicy(raw, { dshHome: tmp() });
};

/** 一个完整 rig：宿主 + 策略 + 闸门（执行器可选）。 */
const makeRig = (options) => {
  const opts = options || {};
  // Every rig carries a session surface: the coordinator decides coverage from it, so a rig
  // without one would inject a <gate-tail> on every step (which is correct behaviour but not
  // what these cases are about).
  let host;
  if (opts.names !== undefined) host = makeHost({ id: "tail-" + (++seq), names: opts.names, session: true });
  else host = makeHost({ id: "tail-" + (++seq), session: true });
  if (opts.executor !== undefined) host.setExecutor(host.agent, opts.executor);
  const policy = policyFor(opts.freeze, opts.policy);
  const gate = createGate({ ctx: host.rootCtx, logger: host.logger, policy });
  return { host, gate, policy, agent: host.agent };
};

const userMessage = (id, text) => ({ id, role: "user", content: [{ type: "text", text }] });
const denySnapshot = (host, agent) => JSON.stringify(host.restrictionsFor(agent).map((set) => [...set].sort()).sort());
/** 类名认不出来、describe 只给 run_code 的执行器（走语义判据那条分支）。 */
const schemasOnlyPtc = () => new (class CustomExecutor {
  describe() { return { schemas: [{ name: "run_code" }] }; }
})();

// ── 1. PTC 判据（工单 07 的硬前提） ──────────────────────────────────────────
await check("PTC 判据：constructor.name 命中 PtcExecutor ⇒ ptc 且冻结", async () => {
  const { gate, agent } = makeRig({ executor: makePtcExecutor() });
  await gate.attach(agent);
  const state = gate.snapshot(agent);
  assert.deepEqual(state.executor, { kind: "ptc", reason: "constructor" });
  assert.equal(state.frozen, true);
  await gate.release(agent);
});

await check("PTC 判据：类名不认识时看 describe().schemas，只有 run_code ⇒ ptc", async () => {
  const { gate, agent } = makeRig({ executor: schemasOnlyPtc() });
  await gate.attach(agent);
  assert.deepEqual(gate.snapshot(agent).executor, { kind: "ptc", reason: "schemas" });
  assert.equal(gate.snapshot(agent).frozen, true);
  await gate.release(agent);
});

await check("PTC 判据：NativeToolExecutor ⇒ native，不冻结（保持 0.1.8 行为）", async () => {
  const { gate, agent } = makeRig({ executor: makeNativeExecutor() });
  await gate.attach(agent);
  assert.deepEqual(gate.snapshot(agent).executor, { kind: "native", reason: "constructor" });
  assert.equal(gate.snapshot(agent).frozen, false);
  await gate.release(agent);
});

await check("PTC 判据：拿不到执行器 / 认不出来 ⇒ fail-open，不冻结也不追加声明", async () => {
  for (const executor of [undefined, makeOpaqueExecutor()]) {
    const { gate, host, agent } = makeRig({ executor });
    await gate.attach(agent);
    const state = gate.snapshot(agent);
    assert.equal(state.executor.kind, "unknown", JSON.stringify(state.executor));
    assert.equal(state.frozen, false);
    assert.ok(["no-executor", "unrecognized-executor"].includes(state.executor.reason), state.executor.reason);
    // fail-open 的意思就是回到 0.1.8：加载会把工具放回工具表。
    await gate.load(agent, ["univer_doc"]);
    assert.equal(host.visibleOf(agent).has("univer_doc"), true, "判不出来时必须保持旧行为");
    assert.equal(gate.loadedTextFor(agent), "", "判不出来时不许启用尾部声明");
    await gate.release(agent);
  }
});

// ── 2. 冻结：加载不再改工具表 / 目录 / 拒绝集 ───────────────────────────────
await check("冻结：gate_load 后工具仍不在工具表里，但仍可 gate_invoke", async () => {
  const rig = makeRig({ executor: makePtcExecutor() });
  const { gate, host, agent } = rig;
  registerGateTools({ ctx: host.rootCtx, gate, policy: rig.policy });
  await gate.attach(agent);
  await gate.load(agent, ["univer_doc"]);
  assert.equal(host.visibleOf(agent).has("univer_doc"), false, "冻结后已加载工具不该进工具表");
  assert.equal(gate.canInvoke(agent, "univer_doc").ok, true, "已加载工具必须仍可转发");
  const forwarded = await host.tool("gate_invoke").execute({ tool: "univer_doc", arguments: { q: 1 } }, { agent, signal: undefined });
  assert.equal(forwarded.isError, false);
  assert.ok(forwarded.text.includes("univer_doc ok"), forwarded.text);
  assert.ok(gate.snapshot(agent).onDemandNames.includes("univer_doc"), "冻结下加载过的工具仍在第二层（否则目录会变）");
  await gate.release(agent);
});

await check("关闭就是关闭：off 的工具 gate_load 不收、gate_invoke 不转发（gate_call 已移除）", async () => {
  const rig = makeRig({ executor: makePtcExecutor(), policy: { capabilities: { "plugin:dsh-univer-office": { tier: 0 } } } });
  const { gate, host, agent } = rig;
  registerGateTools({ ctx: host.rootCtx, gate, policy: rig.policy });
  await gate.attach(agent);
  assert.equal(host.tool("gate_call"), undefined, "gate_call 不得再注册");
  const loaded = await gate.load(agent, ["univer_doc"]);
  assert.deepEqual(loaded.denied, ["univer_doc"], "off 的工具不能算 loaded");
  assert.deepEqual(loaded.loaded, []);
  assert.deepEqual(gate.canInvoke(agent, "univer_doc"), { ok: false, reason: "off" });
  const invoke = host.tool("gate_invoke");
  await assert.rejects(
    () => invoke.execute({ tool: "univer_doc", arguments: {} }, { agent, signal: undefined }),
    (error) => {
      assert.equal(error.code, "gate-target-not-invocable");
      assert.match(error.message, /^gate_invoke:/);
      assert.match(error.message, /关闭/);
      return true;
    },
  );
  await gate.release(agent);
});

await check("冻结：加载前后 gate-catalog 与 deny 集逐字节不变", async () => {
  const { gate, host, agent } = makeRig({ executor: makePtcExecutor() });
  await gate.attach(agent);
  const catalogBefore = gate.catalogFor(agent);
  const denyBefore = denySnapshot(host, agent);
  const restrictCallsBefore = host.restrictCalls(agent).length;
  await gate.load(agent, ["univer_doc", "ssh_exec"]);
  assert.equal(gate.catalogFor(agent), catalogBefore, "gate-catalog 必须逐字节不变");
  assert.equal(denySnapshot(host, agent), denyBefore, "deny 集必须不变（否则工具表就变了）");
  assert.equal(host.restrictCalls(agent).length, restrictCallsBefore, "加载不该再建立/撤销限制");
  await gate.release(agent);
});

await check("冻结：第二次 gate_load 只让尾部声明变长，工具表与目录不动", async () => {
  const { gate, host, agent } = makeRig({ executor: makePtcExecutor() });
  await gate.attach(agent);
  const catalogBefore = gate.catalogFor(agent);
  await gate.load(agent, ["univer_doc"]);
  const first = gate.loadedTextFor(agent);
  await gate.load(agent, ["ssh_exec"]);
  const second = gate.loadedTextFor(agent);
  assert.ok(first.length > 0);
  assert.ok(second.includes("univer_doc") && second.includes("ssh_exec"), second);
  assert.ok(second.length > first.length);
  assert.equal(host.visibleOf(agent).has("ssh_exec"), false);
  assert.equal(gate.catalogFor(agent), catalogBefore);
  await gate.release(agent);
});

// ── 3. 末尾声明：一条合并的 <gate-loaded>、不改历史、同输入逐字节一致 ─────────
//
// 契约（票 04）：
//   · 声明只在 pre-step 里投递，一次一个合并块（<gate-loaded>），后续步骤不再重发；
//   · gate_load 的工具结果**不再**携带签名 —— 它是「拿到了什么」的回执，不是声明通道；
//   · 活跃上下文仍然覆盖全部已声明名字时，<gate-tail> 零注入；折叠之后才补一条。
await check("声明投递：gate_load 结果只给结构化数据，声明块由 pre-step 合并成一条 user 消息", async () => {
  const rig = makeRig({ executor: makePtcExecutor() });
  const { gate, host, agent, policy } = rig;
  host.registry.set("tail_sig", {
    name: "tail_sig",
    description: "带参数的工具。第二句不该出现。",
    parameters: {
      type: "object",
      properties: { text: { type: "string" }, limit: { type: "number" } },
      required: ["text"],
    },
    execute: async () => ({ content: [{ type: "text", text: "tail_sig ok" }] }),
  });
  registerGateTools({ ctx: host.rootCtx, gate, policy });
  mountTailGate({ ctx: host.rootCtx, gate, policy });
  await gate.attach(agent);
  const loadTool = host.tool("gate_load");
  const receipt = await loadTool.execute({ names: ["univer_doc", "tail_sig"] }, { agent, signal: undefined });
  assert.deepEqual(receipt.loaded, ["univer_doc", "tail_sig"], "回执仍要说清加载了什么");
  assert.equal("deltaText" in receipt, false, "gate_load 结果不得再携带声明正文");
  const receiptText = loadTool.output.render({}, receipt).map((block) => block.text).join("\n");
  assert.equal(receiptText.includes("<gate-loaded>"), false, "工具结果里不许出现声明块（否则同一份签名发两遍）");
  assert.ok(receiptText.includes("声明块会由下一步的装配合并成一条消息给出"), "回执要指明声明由 pre-step 投递：" + receiptText);
  assert.equal(/^\s*-\s+\w+\(/m.test(receiptText), false, "工具结果里不许出现签名行：" + receiptText);

  const messages = [userMessage("u1", "第一句"), userMessage("u2", "第二句"), { id: "a1", role: "assistant", content: [{ type: "text", text: "答" }] }];
  const decision = await host.preStep({ kind: "enter", messages: messages.slice() }, agent);
  assert.equal(decision.messages.length, messages.length + 1, "两批加载必须合并成一条声明");
  for (let i = 0; i < messages.length; i += 1) assert.equal(decision.messages[i], messages[i], "已有消息必须原对象、原位置");
  const block = decision.messages[decision.messages.length - 1];
  assert.equal(isLoadedMessage(block), true, "声明块必须带 source.kind=gate-loaded");
  assert.equal(block.role, "user", "声明块是一条 user 消息");
  assert.match(String(block.id), /^gate-loaded-/, "退化构造的确定性标识");
  const text = messageTextOf(block);
  assert.ok(text.includes("<gate-loaded>"), text);
  assert.ok(text.includes("gate_invoke"), text);
  assert.ok(text.includes("- univer_doc()"), "无参数工具也要有签名");
  assert.ok(text.includes("- tail_sig({ text: string, limit?: number })"), "声明里要有必填/可选标记的紧凑签名：" + text);
  await gate.release(agent);
});

await check("声明投递：同一份清单重复 pre-step 不再追加（合并块只投递一次）", async () => {
  const { gate, host, agent } = makeRig({ executor: makePtcExecutor() });
  const policy = policyFor();
  mountTailGate({ ctx: host.rootCtx, gate, policy });
  await gate.attach(agent);
  await gate.load(agent, ["univer_doc"]);
  const decision = await host.preStep({ kind: "enter", messages: [userMessage("u1", "hi")] }, agent);
  assert.equal(decision.messages.length, 2);
  const again = await host.preStep({ kind: "enter", messages: decision.messages }, agent);
  assert.equal(again.messages, decision.messages, "清单没变就不该新建数组/消息");
  assert.equal(again.messages.filter(isLoadedMessage).length, 1, "声明块不能重复");
  await gate.release(agent);
});

await check("声明投递：清单变化后只追加新增的一条，旧块留在原处且历史顺序不变", async () => {
  const { gate, host, agent } = makeRig({ executor: makePtcExecutor() });
  const policy = policyFor();
  mountTailGate({ ctx: host.rootCtx, gate, policy });
  await gate.attach(agent);
  await gate.load(agent, ["univer_doc"]);
  const messages = [userMessage("u1", "一"), userMessage("u2", "二")];
  const first = await host.preStep({ kind: "enter", messages: messages.slice() }, agent);
  assert.equal(first.messages.length, messages.length + 1);
  await gate.load(agent, ["ssh_exec"]);
  const second = await host.preStep({ kind: "enter", messages: [userMessage("u3", "三")] }, agent);
  assert.equal(second.messages.length, 2, "只追加本次新增的声明");
  const block = second.messages[1];
  assert.notEqual(block, first.messages[first.messages.length - 1], "新增的能力要换新块");
  const text = messageTextOf(block);
  assert.ok(text.includes("ssh_exec"), text);
  assert.equal(text.includes("- univer_doc("), false, "已声明的签名不重复：" + text);
  await gate.release(agent);
});

await check("声明投递：活跃上下文已覆盖时 <gate-tail> 零注入，折叠后自愈", async () => {
  const rig = makeRig({ executor: makePtcExecutor() });
  const { gate, host, agent, policy } = rig;
  mountTailGate({ ctx: host.rootCtx, gate, policy });
  await gate.attach(agent);
  await gate.load(agent, ["univer_doc"]);
  const first = await host.preStep({ kind: "enter", messages: [userMessage("u1", "一")] }, agent);
  assert.equal(first.messages.length, 2);
  // 宿主把返回的消息追加进会话表面（preStep 挂了会话表面时照做）。
  assert.equal(host.sessionOf(agent).count(), 1, "声明块必须真的进了会话表面");
  assert.equal(host.sessionOf(agent).textOf(host.sessionOf(agent).ids()[0]), messageTextOf(first.messages[1]));
  const second = await host.preStep({ kind: "enter", messages: [userMessage("u2", "二")] }, agent);
  assert.equal(second.messages.length, 1, "全覆盖时不得注入 <gate-tail>");
  assert.equal(second.messages.filter(isTailMessage).length, 0);
  // 压缩：声明节点从表面消失 ⇒ 下一步补一条只带索引的 <gate-tail>。
  host.sessionOf(agent).dispose();
  host.sessionOf(agent).append(userMessage("u2", "二"));
  const healed = await host.preStep({ kind: "enter", messages: [userMessage("u3", "三")] }, agent);
  assert.equal(healed.messages.length, 2, "折叠后必须自愈");
  const tail = healed.messages[1];
  assert.equal(isTailMessage(tail), true);
  const tailText = messageTextOf(tail);
  assert.ok(tailText.includes("本次会话已加载 1 个"), tailText);
  assert.equal(tailText.includes("univer_doc()"), false, "自愈块只给索引，不重复签名：" + tailText);
  await gate.release(agent);
});

await check("声明投递：用户新消息排在声明块之后，同一份声明不会随位置重发", async () => {
  const { gate, host, agent } = makeRig({ executor: makePtcExecutor() });
  const policy = policyFor();
  mountTailGate({ ctx: host.rootCtx, gate, policy });
  await gate.attach(agent);
  await gate.load(agent, ["univer_doc"]);
  const first = await host.preStep({ kind: "enter", messages: [userMessage("u1", "一")] }, agent);
  const block = first.messages[1];
  const u3 = userMessage("u3", "用户又说话了");
  const moved = await host.preStep({ kind: "enter", messages: [u3] }, agent);
  assert.equal(moved.messages.length, 1, "已有声明覆盖全部名字 ⇒ 不搬、不重发");
  assert.equal(moved.messages[0], u3, "本轮消息必须原对象返回");
  assert.equal(host.sessionOf(agent).count(), 1, "表面只多了那条声明（本轮用户消息是输入，不重复进表面）");
  assert.equal(host.sessionOf(agent).textOf(host.sessionOf(agent).ids()[0]), messageTextOf(block), "原声明块留在原处、逐字节不变");
  await gate.release(agent);
});

/**
 * 0.3.1 回归：宿主的 pre-step 只交本轮 claim 的新增消息（dsh-agent-loop 的 claimed），
 * 历史里的声明不会出现在 decision.messages 里；返回数组只走 append。
 * 所以「内容不变就复用同一条消息」在真机上不可能发生 —— 曾经的实现因此每步追加一条，
 * 一条 40 多步的会话累积成 57 条 / 约 1 万 token（session.v4.jsonl.zstd 实测）。
 */
await check("声明投递：本轮 claimed 为空时不重复追加（历史不累积）", async () => {
  const { gate, host, agent } = makeRig({ executor: makePtcExecutor() });
  mountTailGate({ ctx: host.rootCtx, gate, policy: policyFor() });
  await gate.attach(agent);
  await gate.load(agent, ["univer_doc"]);
  const first = await host.preStep({ kind: "enter", messages: [userMessage("u1", "一")] }, agent);
  assert.equal(first.messages.length, 2, "第一次要追加一条声明");
  assert.equal(isLoadedMessage(first.messages[1]), true);
  // 第二步：宿主只交本轮新消息（不含历史里那条声明）
  const assistant = { id: "a1", role: "assistant", content: [{ type: "text", text: "调工具" }] };
  const second = await host.preStep({ kind: "enter", messages: [assistant] }, agent);
  assert.equal(second.messages.length, 1, "清单没变，不能再追加一条");
  assert.equal(second.messages[0], assistant, "本轮消息必须原对象返回");
  const third = await host.preStep({ kind: "enter", messages: [userMessage("u2", "二")] }, agent);
  assert.equal(third.messages.length, 1, "同一份声明不能每步发一次");
  assert.equal(third.messages[0].id, "u2");
  await gate.release(agent);
});

await check("声明投递：continuation 步（本轮 claimed 为空）照样补发本次新增", async () => {
  const { gate, host, agent } = makeRig({ executor: makePtcExecutor() });
  mountTailGate({ ctx: host.rootCtx, gate, policy: policyFor() });
  await gate.attach(agent);
  await gate.load(agent, ["univer_doc"]);
  const first = await host.preStep({ kind: "enter", messages: [userMessage("u1", "一")] }, agent);
  assert.equal(first.messages.length, 2);
  // 工具循环内部：claimed 是空的（工具结果不进 inbox），此时清单变了必须补一条
  await gate.load(agent, ["ssh_exec"]);
  const empty = await host.preStep({ kind: "enter", messages: [] }, agent);
  assert.equal(empty.messages.length, 1, "claimed 为空也要补发（否则模型永远不知道刚加载了什么）");
  assert.equal(isLoadedMessage(empty.messages[0]), true);
  const text = messageTextOf(empty.messages[0]);
  assert.ok(text.includes("ssh_exec"), text);
  assert.equal(text.includes("- univer_doc("), false, "已声明的不重复：" + text);
  // 再往下一步还是空 claimed，但清单没变：不再发
  const again = await host.preStep({ kind: "enter", messages: [] }, agent);
  assert.equal(again.messages.length, 0, "清单没变就不再追加");
  await gate.release(agent);
});

await check("表面自愈：插件重启（加载态是新的）时按会话表面补齐，不漏也不重复", async () => {
  // 新 rig = 新插件实例（加载态里没有这个 agent 的记录），但会话表面里已经有一条完整声明。
  const first = makeRig({ executor: makePtcExecutor() });
  mountTailGate({ ctx: first.host.rootCtx, gate: first.gate, policy: policyFor() });
  await first.gate.attach(first.agent);
  await first.gate.load(first.agent, ["univer_doc"]);
  const text = first.gate.loadedTextFor(first.agent);
  assert.ok(text.length > 0);
  first.host.attachSession(first.agent, { messages: [userMessage("u1", "一")] });
  first.host.sessionOf(first.agent).append({
    id: "gate-loaded-x", role: "user", source: { kind: "gate-loaded" }, content: [{ type: "text", text }],
  });

  // 新实例第一次 pre-step：pending 非空（它的加载态是空白的）⇒ 必须补一条声明。
  const second = makeRig({ executor: makePtcExecutor() });
  mountTailGate({ ctx: second.host.rootCtx, gate: second.gate, policy: policyFor() });
  second.agent.session = first.agent.session;
  await second.gate.attach(second.agent);
  await second.gate.load(second.agent, ["univer_doc"]);
  const healed = await second.host.preStep({ kind: "enter", messages: [userMessage("u2", "二")] }, second.agent);
  assert.equal(healed.messages.length, 2, "重启后加载态是新的 ⇒ 必须重新声明一次");
  assert.equal(isLoadedMessage(healed.messages[1]), true);
  assert.ok(messageTextOf(healed.messages[1]).includes("- univer_doc()"));
  // 之后表面已覆盖、加载态已记账 ⇒ 不再追加。
  const settled = await second.host.preStep({ kind: "enter", messages: [userMessage("u3", "三")] }, second.agent);
  assert.equal(settled.messages.length, 1, "表面已覆盖 ⇒ 不许每步重发");
  await first.gate.release(first.agent);
  await second.gate.release(second.agent);
});

await check("同输入字节一致：两次渲染 / 两个独立 rig / 不同加载顺序都逐字节相同", async () => {
  const a = makeRig({ executor: makePtcExecutor() });
  const b = makeRig({ executor: makePtcExecutor() });
  for (const rig of [a, b]) { await rig.gate.attach(rig.agent); }
  await a.gate.load(a.agent, ["univer_doc", "ssh_exec"]);
  await b.gate.load(b.agent, ["ssh_exec", "univer_doc"]);
  const first = a.gate.loadedTextFor(a.agent);
  const again = a.gate.loadedTextFor(a.agent);
  assert.equal(again, first, "同一份清单两次渲染必须相同");
  assert.equal(b.gate.loadedTextFor(b.agent), first, "加载顺序不该影响声明字节（按名字排序）");
  assert.equal(a.gate.catalogFor(a.agent), b.gate.catalogFor(b.agent), "目录也必须逐字节相同");
  await a.gate.release(a.agent);
  await b.gate.release(b.agent);
});


// ── 4. native / 开关 ────────────────────────────────────────────────────────
await check("native：不启用尾部声明，gate_load 仍进工具表（0.1.8 行为）", async () => {
  const { gate, host, agent } = makeRig({ executor: makeNativeExecutor() });
  const policy = policyFor();
  mountTailGate({ ctx: host.rootCtx, gate, policy });
  await gate.attach(agent);
  const catalogBefore = gate.catalogFor(agent);
  await gate.load(agent, ["univer_doc"]);
  assert.equal(host.visibleOf(agent).has("univer_doc"), true, "native 下加载要进工具表");
  assert.equal(gate.catalogFor(agent).includes("univer_doc"), false, "native 下目录要少一行（0.1.8 行为）");
  assert.notEqual(gate.catalogFor(agent), catalogBefore);
  assert.equal(gate.loadedTextFor(agent), "");
  const decision = await host.preStep({ kind: "enter", messages: [userMessage("u1", "hi")] }, agent);
  assert.equal(decision.messages.length, 1, "native 下不该追加尾部块");
  await gate.release(agent);
});

await check("freezePtcToolset=false：PTC 下也回到 0.1.8 行为（开关是策略键，不是常量）", async () => {
  assert.equal(DEFAULT_POLICY.freezePtcToolset, true, "默认必须冻结");
  const { gate, host, agent } = makeRig({ executor: makePtcExecutor(), freeze: false });
  await gate.attach(agent);
  assert.equal(gate.snapshot(agent).frozen, false);
  await gate.load(agent, ["univer_doc"]);
  assert.equal(host.visibleOf(agent).has("univer_doc"), true);
  assert.equal(gate.loadedTextFor(agent), "");
  await gate.release(agent);
});

await check("坏值不静默改语义：freezePtcToolset 非布尔值按默认 true", async () => {
  const resolved = resolvePolicy({ freezePtcToolset: "yes", defaults: { capability: 2, section: 2, skillpack: 2 } }, { dshHome: tmp() });
  assert.equal(resolved.freezePtcToolset, true);
  const explicit = resolvePolicy({ freezePtcToolset: false, defaults: { capability: 2, section: 2, skillpack: 2 } }, { dshHome: tmp() });
  assert.equal(explicit.freezePtcToolset, false);
});

// ── 5. gate_invoke 的转发与护栏 ──────────────────────────────────────────────
await check("gate_invoke：成功转发（未加载的工具也能调，走宿主管线）", async () => {
  const rig = makeRig({ executor: makePtcExecutor() });
  const { gate, host, agent } = rig;
  registerGateTools({ ctx: host.rootCtx, gate, policy: rig.policy });
  await gate.attach(agent);
  const forwarded = await host.tool("gate_invoke").execute({ tool: "ssh_exec", arguments: { command: "echo hi" } }, { agent, signal: undefined });
  assert.equal(forwarded.isError, false);
  assert.equal(forwarded.text, 'ssh_exec ok {"command":"echo hi"}');
  // 强制 suspend 结束后限制自动恢复。
  assert.equal(host.visibleOf(agent).has("ssh_exec"), false);
  await gate.release(agent);
});

await check("gate_invoke：参数错误由宿主管线变成 isError 结果，不静默成功", async () => {
  const rig = makeRig({ executor: makePtcExecutor() });
  const { gate, host, agent } = rig;
  host.registry.set("tail_echo", {
    name: "tail_echo",
    description: "回显参数。第二句不该出现。",
    parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
    execute: async (args) => ({ content: [{ type: "text", text: "tail_echo:" + args.text }] }),
  });
  registerGateTools({ ctx: host.rootCtx, gate, policy: rig.policy });
  await gate.attach(agent);
  const bad = await host.tool("gate_invoke").execute({ tool: "tail_echo", arguments: {} }, { agent, signal: undefined });
  assert.equal(bad.isError, true, "缺必填参数必须 isError");
  assert.match(bad.text, /^Error: invalid arguments: missing required property "text"/);
  const wrongType = await host.tool("gate_invoke").execute({ tool: "tail_echo", arguments: { text: 42 } }, { agent, signal: undefined });
  assert.equal(wrongType.isError, true);
  assert.match(wrongType.text, /should be string/);
  const good = await host.tool("gate_invoke").execute({ tool: "tail_echo", arguments: { text: "hi" } }, { agent, signal: undefined });
  assert.equal(good.isError, false);
  assert.equal(good.text, "tail_echo:hi");
  await gate.release(agent);
});

await check("gate_invoke：目标工具抛错 → isError 结果（不打断整轮）", async () => {
  const rig = makeRig({ executor: makePtcExecutor() });
  const { gate, host, agent } = rig;
  host.registry.set("tail_boom", {
    name: "tail_boom",
    description: "总是失败。",
    execute: async () => { throw new Error("boom"); },
  });
  registerGateTools({ ctx: host.rootCtx, gate, policy: rig.policy });
  await gate.attach(agent);
  const forwarded = await host.tool("gate_invoke").execute({ tool: "tail_boom", arguments: {} }, { agent, signal: undefined });
  assert.equal(forwarded.isError, true);
  assert.match(forwarded.text, /^Error: boom/);
  await gate.release(agent);
});

await check("gate_invoke：自调 / 未知 / 上游隐藏是程序错误（抛错，不是 isError）", async () => {
  const rig = makeRig({ executor: makePtcExecutor() });
  const { gate, host, agent } = rig;
  registerGateTools({ ctx: host.rootCtx, gate, policy: rig.policy });
  await gate.attach(agent);
  const invoke = host.tool("gate_invoke");
  const exec = { agent, signal: undefined };
  await assert.rejects(() => invoke.execute({ tool: "gate_invoke" }, exec), /不能自调/);
  await assert.rejects(() => invoke.execute({ tool: "" }, exec), /不能为空/);
  await assert.rejects(() => invoke.execute({ tool: "no_such_tool_xyz" }, exec), /未知工具/);
  // 上游隐藏：注册过、当前视图没有、又不是闸门自己藏的。
  const lift = agent.ctx.tools.restrict({ deny: ["read"] });
  assert.equal(gate.snapshot(agent).upstreamHidden.includes("read"), true);
  await assert.rejects(() => invoke.execute({ tool: "read" }, exec), /被上游隐藏/);
  lift();
  await gate.release(agent);
});

// ── 5b. 宿主批量委派失败的补偿（0.3.3 生产体检） ─────────────────────────────
await check("宿主批量委派失败：自动重试一次并成功（生产日志里 95 次同一条报错）", async () => {
  const rig = makeRig({ executor: makePtcExecutor() });
  const { gate, host, agent } = rig;
  registerGateTools({ ctx: host.rootCtx, gate, policy: rig.policy });
  await gate.attach(agent);
  failBatchTimes(1);
  const forwarded = await host.tool("gate_invoke").execute({ tool: "ssh_exec", arguments: { command: "echo hi" } }, { agent, signal: undefined });
  assert.equal(forwarded.isError, false, "第一次批量失败、重试成功 ⇒ 不能把失败交给模型");
  assert.equal(forwarded.text, 'ssh_exec ok {"command":"echo hi"}');
  await gate.release(agent);
});

await check("宿主批量委派失败：连续两次都失败时，文案要说明「参数没错」且只重试一次", async () => {
  const rig = makeRig({ executor: makePtcExecutor() });
  const { gate, host, agent } = rig;
  registerGateTools({ ctx: host.rootCtx, gate, policy: rig.policy });
  await gate.attach(agent);
  failBatchTimes(99);
  const forwarded = await host.tool("gate_invoke").execute({ tool: "ssh_exec", arguments: { command: "echo hi" } }, { agent, signal: undefined });
  assert.equal(forwarded.isError, true, "两次都失败 ⇒ 仍是 isError 结果");
  assert.match(forwarded.text, /宿主执行通道暂时不可用/);
  assert.match(forwarded.text, /参数没有错/);
  assert.doesNotMatch(forwarded.text, /Tool batch execution failed/, "不能再把宿主内部报错原样丢给模型");
  failBatchTimes(0);
  await gate.release(agent);
});

await check("真实工具报错不触发重试：副作用只做一次（判据是「抛」不是「文案」）", async () => {
  const rig = makeRig({ executor: makePtcExecutor() });
  const { gate, host, agent } = rig;
  failBatchTimes(0);
  let runs = 0;
  host.registry.set("tail_count", {
    name: "tail_count",
    description: "计数后失败。",
    // 目标工具自己抛的错误文本恰好与宿主文案相同 —— 宿主管线会把它变成结果（不是抛），
    // 所以不会命中重试判据。这条用例守的就是「别因为文案相同把副作用做两遍」。
    execute: async () => { runs += 1; throw new Error("Tool batch execution failed"); },
  });
  registerGateTools({ ctx: host.rootCtx, gate, policy: rig.policy });
  await gate.attach(agent);
  const forwarded = await host.tool("gate_invoke").execute({ tool: "tail_count", arguments: {} }, { agent, signal: undefined });
  assert.equal(forwarded.isError, true);
  assert.equal(runs, 1, "工具只执行一次（重试判据只认宿主抛出的批量失败）");
  assert.match(forwarded.text, /Tool batch execution failed/, "工具自己的错误原样返回，不被改写成「通道不可用」");
  await gate.release(agent);
});

// ── 6. 段落：冻结下搬到尾部，不再改系统提示词 ───────────────────────────────
await check("段落：冻结下加载段落不进系统提示词，正文搬到声明块（系统提示词逐字节不变）", async () => {
  const { gate, host, policy, agent } = makeRig({
    executor: makePtcExecutor(),
    policy: { capabilities: { "native:read": { tier: 1 }, "native:pwsh": { tier: 1 }, "section:HARNESS_IDENTITY": { tier: 1 } } },
  });
  mountSectionGate({ ctx: host.rootCtx, gate, logger: host.logger, policy });
  mountTailGate({ ctx: host.rootCtx, gate, policy });
  await gate.attach(agent);
  const assembly = () => ({
    sections: [
      { name: "HARNESS_IDENTITY", text: "you are dsh" },
      { name: "free-search:engines", text: "ENGINES-BODY-42" },
      { name: "tools:sdk", text: "sdk" },
    ],
    contexts: [],
    tools: [],
    variables: {},
  });
  const before = await host.assemble(assembly(), agent);
  const promptBefore = JSON.stringify(before.sections);
  assert.equal(before.sections.some((s) => s.name === "free-search:engines"), false, "按需段落应被摘掉");
  assert.ok(before.sections.some((s) => s.name === "gate-catalog"));
  await gate.load(agent, ["section:free-search:engines"]);
  const after = await host.assemble(assembly(), agent);
  assert.equal(JSON.stringify(after.sections), promptBefore, "加载段落不许改系统提示词（缓存纪律）");
  // 段落正文与工具签名走同一条通道：声明块里给一次，尾部只留索引。
  const decision = await host.preStep({ kind: "enter", messages: [userMessage("u1", "hi")] }, agent);
  const block = decision.messages.find(isLoadedMessage);
  assert.ok(block, "段落正文也走声明块：" + JSON.stringify(decision.messages.map((m) => m.id + "|" + messageTextOf(m).slice(0, 200))));
  
  const text = messageTextOf(block);
  assert.ok(text.includes('<gate-section name="free-search:engines">'), text);
  assert.ok(text.includes("ENGINES-BODY-42"), "段落正文必须出现");
  assert.equal(text.includes("you are dsh"), false, "常驻段落不该被重复搬一遍");
  assert.equal(decision.messages.filter(isTailMessage).length, 0, "上下文齐全时不得注入 <gate-tail>");
  await gate.release(agent);
});


// ── 7. 段落保护：tools:sdk / tools:ptc-only 永不被摘（tier=off 也不行） ───────
await check("段落保护：tools:sdk / tools:ptc-only 内在保护，用户 protected 追加同样生效", async () => {
  const { gate, host, policy, agent } = makeRig({
    executor: makePtcExecutor(),
    policy: {
      capabilities: {
        "section:tools:sdk": { tier: 0 },
        "section:tools:ptc-only": { tier: 0 },
        "section:custom:keep": { tier: 0 },
      },
      protected: ["custom:keep"],
    },
  });
  mountSectionGate({ ctx: host.rootCtx, gate, logger: host.logger, policy });
  await gate.attach(agent);
  const plan = gate.planSections(agent);
  assert.equal(plan.shouldDrop("tools:sdk"), false, "tools:sdk 内在保护，即使策略明确 tier=0 也不许摘");
  assert.equal(plan.shouldDrop("tools:ptc-only"), false, "tools:ptc-only 内在保护，tier=0 也不许摘");
  assert.equal(plan.shouldDrop("custom:keep"), false, "用户 protected 追加的段落同样永不被摘");
  assert.equal(plan.shouldDrop("free-search:engines"), true, "未保护的按需段落仍照常摘");

  const assembly = () => ({
    sections: [
      { name: "tools:sdk", text: "SDK-SIGNATURES" },
      { name: "tools:ptc-only", text: "PTC-SIGNATURES" },
      { name: "custom:keep", text: "KEEP-ME" },
      { name: "free-search:engines", text: "DROP-ME" },
    ],
    contexts: [],
    tools: [],
    variables: {},
  });
  const result = await host.assemble(assembly(), agent);
  const names = result.sections.map((section) => section.name);
  assert.ok(names.includes("tools:sdk"), "装配结果必须保留 tools:sdk：" + JSON.stringify(names));
  assert.ok(names.includes("tools:ptc-only"), "装配结果必须保留 tools:ptc-only：" + JSON.stringify(names));
  assert.ok(names.includes("custom:keep"), "装配结果必须保留用户 protected 段落");
  assert.equal(names.includes("free-search:engines"), false, "未保护段落照常摘");
  await gate.release(agent);
});

// ── 8. gate_load("section:不存在") 不收：按当前清单校验 bare 名 ───────────────
await check("段落加载校验：不存在的段落进 unknown，真实段落才收；先记录清单再生效", async () => {
  const { gate, host, policy, agent } = makeRig({ executor: makePtcExecutor() });
  mountSectionGate({ ctx: host.rootCtx, gate, logger: host.logger, policy });
  await gate.attach(agent);

  // 还没装配过：清单为空，任何段落名都不该被收下。
  const early = await gate.load(agent, ["section:free-search:engines"]);
  assert.deepEqual(early.loaded, [], "没有清单时不许收段落");
  assert.deepEqual(early.unknown, ["section:free-search:engines"]);

  await host.assemble({
    sections: [{ name: "free-search:engines", text: "ENGINES-BODY" }],
    contexts: [],
    tools: [],
    variables: {},
  }, agent);

  const missing = await gate.load(agent, ["section:不存在", "section:"]);
  assert.deepEqual(missing.loaded, [], "不存在的段落名不许进 loaded");
  assert.deepEqual(missing.unknown, ["section:不存在", "section:"], "不存在 / 空名都要进 unknown");

  const real = await gate.load(agent, ["section:free-search:engines"]);
  assert.deepEqual(real.loaded, ["section:free-search:engines"], "真实段落必须能加载");
  assert.deepEqual(real.unknown, []);
  assert.ok(gate.loadedTextFor(agent).includes("ENGINES-BODY"));
  await gate.release(agent);
});

// ── 9. 段落正文加载时定格：尾部先出正文，后改装配文本也不变 ──────────────────
await check("段落正文定格：加载时从 inventory 抄正文，后续装配改文不改尾部声明（不出占位）", async () => {
  const { gate, host, policy, agent } = makeRig({ executor: makePtcExecutor() });
  mountSectionGate({ ctx: host.rootCtx, gate, logger: host.logger, policy });
  mountTailGate({ ctx: host.rootCtx, gate, policy });
  await gate.attach(agent);
  const assembly = (text) => ({
    sections: [
      { name: "HARNESS_IDENTITY", text: "you are dsh" },
      { name: "free-search:engines", text },
    ],
    contexts: [],
    tools: [],
    variables: {},
  });

  await host.assemble(assembly("BODY-A"), agent);
  const loaded = await gate.load(agent, ["section:free-search:engines"]);
  assert.deepEqual(loaded.loaded, ["section:free-search:engines"]);
  const first = gate.loadedTextFor(agent);
  assert.ok(first.includes("BODY-A"), "首次加载必须直接拿到正文：" + first);
  assert.equal(first.includes("未取到段落正文"), false, "不许先出正文缺失占位");

  // 装配文本变了，但加载时已定格：尾部声明逐字节不变。
  await host.assemble(assembly("BODY-B"), agent);
  const second = gate.loadedTextFor(agent);
  assert.equal(second, first, "加载后改装配文本，尾部声明必须逐字节不变");
  assert.equal(second.includes("BODY-B"), false, "后改的正文不许漏进尾部声明");
  await gate.release(agent);
});

// ── 10. D20 清扫：策略 revision 变了，loaded / emitted 对称清理 ───────────────
await check("D20 清扫：策略 revision 变了，消失的工具从声明里彻底消失（不留 emitted 幽灵）", async () => {
  const rig = makeRig({ executor: makePtcExecutor() });
  const { gate, host, agent } = rig;
  mountTailGate({ ctx: host.rootCtx, gate, policy: rig.policy });
  await gate.attach(agent);
  await gate.load(agent, ["univer_doc"]);
  const first = await host.preStep({ kind: "enter", messages: [userMessage("u1", "一")] }, agent);
  assert.equal(first.messages.length, 2, "先投递一次");
  assert.ok(messageTextOf(first.messages[1]).includes("univer_doc"));

  // 工具从注册表消失（插件卸载）⇒ revision 变化后 planFor 的清扫必须把它从声明里删掉。
  host.registry.delete("univer_doc");
  rig.policy.version += 1;
  gate.reapply(agent);
  assert.equal(gate.loadedTextFor(agent).includes("univer_doc"), false, "消失的工具不得继续出现在声明里");
  const after = await host.preStep({ kind: "enter", messages: [userMessage("u2", "二")] }, agent);
  assert.equal(after.messages.length, 1, "没有可声明的名字 ⇒ 一条都不追加");

  // 重新注册同名工具：清扫同时删掉了 emitted，所以它必须能再次被声明。
  host.registry.set("univer_doc", {
    name: "univer_doc",
    description: "回来了。",
    parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
    execute: async () => ({ content: [{ type: "text", text: "univer_doc ok" }] }),
  });
  await gate.load(agent, ["univer_doc"]);
  const back = await host.preStep({ kind: "enter", messages: [userMessage("u3", "三")] }, agent);
  assert.equal(back.messages.length, 2, "重新出现的工具必须能被再次声明（emitted 不得留幽灵）");
  assert.ok(messageTextOf(back.messages[1]).includes("- univer_doc({ q: string })"), messageTextOf(back.messages[1]));
  await gate.release(agent);
});

await check("声明字节账：20 次加载只投递新增签名，累计远小于全量重发", async () => {
  const rig = makeRig({ executor: makePtcExecutor() });
  const { gate, host, agent } = rig;
  mountTailGate({ ctx: host.rootCtx, gate, policy: rig.policy });
  await gate.attach(agent);
  const names = [...(rig.host.registry ?? new Map()).keys()]
    .filter((name) => !name.startsWith("gate_") && name !== "skill")
    .slice(0, 8);
  assert.ok(names.length >= 3, "测试宿主里至少要有 3 个可加载工具");
  let fullTotal = 0;
  let declaredTotal = 0;
  for (const name of names) {
    await gate.load(agent, [name]);
    const decision = await host.preStep({ kind: "enter", messages: [{ id: "a-" + name, role: "assistant", content: [{ type: "text", text: "调工具" }] }] }, agent);
    for (const message of decision.messages) {
      if (!isLoadedMessage(message)) continue;
      declaredTotal += messageTextOf(message).length;
    }
    fullTotal += gate.loadedTextFor(agent).length;
  }
  assert.ok(declaredTotal > 0, "至少投递过一次声明");
  assert.ok(declaredTotal < fullTotal, "增量累计(" + declaredTotal + ")必须小于全量重发累计(" + fullTotal + ")");
  await gate.release(agent);
});


const failed = results.filter((row) => !row.ok);
for (const row of results) console.log((row.ok ? "  ok    " : "  FAIL  ") + row.label + (row.ok ? "" : "  →  " + row.error));
console.log("\n" + (results.length - failed.length) + "/" + results.length + " passed");
process.exitCode = failed.length === 0 ? 0 : 1;
