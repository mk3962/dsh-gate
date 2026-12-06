/**
 * S1 宿主契约夹具（票 01 · 四域五缝 S1 · 两段式迁移阶段①）
 *
 * 这一条缝把「宿主语义」和「测试观测」分开：
 *   - 假宿主仍是 test/host.mjs 一份（不引第二份替身），但导出四本观测账
 *     （限制动作 / 派发 / 投递 / 生命周期）；
 *   - 六条宿主事实各有可读的契约夹具：双派发语义、限制完整契约、视图三件套与注册面、
 *     会话表面、撤销器生命周期、消息构造两态；
 *   - 五处假绿 FG-1..FG-5 与两处同源问题 FG-6/FG-7 逐条留证；
 *   - 每个事实都做一次「删被测分支必须红」的定点变异（规格 §805），不引变异框架。
 *
 * 跑法：node --import ./test/stub-loader.mjs test/seams/s1-host-contract.test.mjs
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  makeHost,
  makePtcRoot,
  createSessionStore,
  DISPATCH_BROADCAST,
  DISPATCH_ISOLATED,
  TARGET_DENY,
  TARGET_ALLOW,
} from "../host.mjs";
import { createGate } from "../../lib/gate.js";
import { readToolView } from "../../lib/host-adapter.js";
import { apply as applyGatePlugin } from "../../lib/index.js";
import { resolvePolicy } from "../../lib/policy.js";
import { mountTailGate } from "../../lib/prestep.js";
import { createLoadedState } from "../../lib/loaded-state.js";
import { createDeclarationRenderer } from "../../lib/declaration.js";
import { createTailCoordinator, isLoadedMessage, isTailMessage } from "../../lib/tail.js";
import { registerGateTools } from "../../lib/proxy.js";
import {
  DEFECT_COUNT,
  adrs,
  crossDomainDefects,
  defects,
  falseGreens,
  invariants,
  seams,
  terms,
  validateRegistry,
} from "./defect-registry.mjs";
import { REPO_ROOT, expectRed, cleanupMutations } from "./mutation.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const results = [];
const check = async (label, fn) => {
  try {
    await fn();
    results.push({ label, ok: true });
  } catch (error) {
    results.push({ label, ok: false, error: String((error && error.message) || error) });
  }
};
const lastRow = (rows) => rows[rows.length - 1];

// ─────────────────────────────────────────────────────────────────────────────
// 六条宿主事实的契约审计（正例与变异共用同一份断言 —— 变异时必须原样变红）
// ─────────────────────────────────────────────────────────────────────────────

/** 事实一：双派发语义（FG-1）。 */
async function auditDispatch({ makeHost: make }) {
  const order = [];
  const host = make();
  host.rootCtx.on("demo", (value) => order.push(["a", value]));
  host.rootCtx.on("demo", () => { order.push(["b"]); throw new Error("boom"); });
  host.rootCtx.on("demo", () => order.push(["c"]));
  assert.throws(() => host.emit("demo", 7), /boom/, "广播遇抛错必须把异常抛回调用方");
  assert.deepEqual(order, [["a", 7], ["b"]], "广播必须在抛错处中断：第三个监听者不得执行");
  const broadcast = lastRow(host.readLedger("dispatches"));
  assert.equal(broadcast.mode, DISPATCH_BROADCAST);
  assert.equal(broadcast.listeners, 3);
  assert.equal(broadcast.delivered, 1);
  assert.equal(broadcast.failed.length, 1);
  assert.equal(broadcast.aborted, true);
  assert.equal(broadcast.abortedAt, 1);
  assert.deepEqual(host.deliveriesOf("demo").map((row) => row.status), ["ok", "threw"]);

  // 零监听者不得记「已投递一」（0.5.7 在激活回执上的假阳性）。
  const zero = host.emit("tools/result", { name: "x" }, { content: [] });
  assert.equal(zero.listeners, 0);
  assert.equal(zero.delivered, 0, "零监听者不得记已投递");
  assert.equal(zero.aborted, false);

  // 隔离派发：逐监听者隔离，错误只进 failed / 投递账，不回抛。
  const isolatedHost = make();
  const seen = [];
  isolatedHost.rootCtx.on("demo", () => seen.push(1));
  isolatedHost.rootCtx.on("demo", () => { throw new Error("boom"); });
  isolatedHost.rootCtx.on("demo", () => seen.push(3));
  const receipt = isolatedHost.emitIsolated("demo");
  assert.deepEqual(seen, [1, 3], "隔离派发必须继续执行后续监听者");
  assert.equal(receipt.mode, DISPATCH_ISOLATED);
  assert.equal(receipt.listeners, 3);
  assert.equal(receipt.delivered, 2);
  assert.equal(receipt.failed.length, 1);
  assert.equal(receipt.aborted, false);
  assert.equal(isolatedHost.deliveriesOf("demo").filter((row) => row.status === "threw").length, 1);
}

/** 事实二 a：摘除形状 + 同形幂等短路 + 句柄独占（FG-2）。 */
async function auditRestrictionDeny({ makeHost: make }) {
  const host = make();
  const agent = host.agent;
  const first = agent.ctx.tools.restrict({ deny: ["read"] });
  assert.equal(typeof first, "function", "限制必须返回独占撤销句柄");
  assert.equal(first.target.shape, TARGET_DENY);
  assert.equal(host.applyCount(agent), 1);
  assert.equal(host.visibleOf(agent).has("read"), false, "摘除形状必须真的把工具从视图里去掉");
  assert.equal(host.visibleOf(agent).has("write"), true);
  assert.ok(host.restrictionsFor(agent).some((set) => set.has("read")), "限制必须进 restrictionsFor 的兼容口径");

  const second = agent.ctx.tools.restrict({ deny: ["read"] });
  assert.equal(second, first, "同一目标第二次必须返回同一个句柄");
  assert.equal(host.applyCount(agent), 1, "同形幂等短路不得增加施加次数");
  assert.equal(lastRow(host.readLedger("restrictions")).action, "noop");
  assert.equal(lastRow(host.readLedger("restrictions")).reason, "same-target");

  assert.equal(first(), true, "首次释放必须真的撤销");
  assert.equal(host.visibleOf(agent).has("read"), true, "撤销后工具必须回到视图");
  assert.equal(host.applyCount(agent), 1);
  assert.equal(lastRow(host.readLedger("restrictions")).action, "lift");

  assert.equal(first(), false, "重复释放必须为空操作");
  assert.equal(lastRow(host.readLedger("restrictions")).action, "lift-noop");
  assert.equal(lastRow(host.readLedger("restrictions")).reason, "already-released");
}

/** 事实二 b：句柄身份（过期 / 被替换的句柄释放只能是空操作）。 */
async function auditHandleIdentity({ makeHost: make }) {
  const host = make();
  const agent = host.agent;
  const handle = agent.ctx.tools.restrict({ deny: ["write"] });
  // 另一条代码路径在宿主侧施加了同一目标：旧句柄已经不是当前句柄了。
  host.seedRestriction(agent, ["write"]);
  assert.equal(handle(), false, "过期句柄的释放必须为空操作");
  assert.equal(lastRow(host.readLedger("restrictions")).reason, "stale-handle");
  assert.equal(host.visibleOf(agent).has("write"), false, "别人的同目标限制仍然生效");
  assert.equal(host.applyCount(agent), 2);
}

/** 事实二 c：放行形状（allow-list）与自有层豁免。 */
async function auditRestrictionAllow({ makeHost: make }) {
  const host = make();
  const agent = host.agent;
  const knownBefore = [...host.tools.names(agent).known].sort();
  const handle = agent.ctx.tools.restrict({ allow: ["read", "write"] });
  assert.equal(handle.target.shape, TARGET_ALLOW);
  assert.deepEqual(handle.target.names, ["read", "write"]);
  // 自有层（run_code）不受 allow 收窄，所以视图里仍应有它。
  assert.deepEqual([...host.visibleOf(agent).keys()].sort(), ["read", "run_code", "write"], "放行形状收窄到白名单（自有层保留）");
  assert.deepEqual([...host.tools.names(agent).known].sort(), knownBefore, "放行形状不得改注册面");
  assert.deepEqual(host.allowTargets(agent), [["read", "write"]]);
  handle();
  assert.equal(host.visibleOf(agent).has("read"), true);
  assert.deepEqual(host.allowTargets(agent), []);
}

/** 事实二 d：受保护名被点名时抛出，非法目标显式失败。 */
async function auditProtected({ makeHost: make }) {
  const host = make({ protected: ["gate_load"] });
  const agent = host.agent;
  const denied = await expectRed("deny-protected", () => Promise.resolve(agent.ctx.tools.restrict({ deny: ["gate_load"] })));
  assert.equal(denied.red, true);
  assert.equal(denied.error.code, "PROTECTED_TOOL");
  assert.match(denied.message, /protected tool/);
  const allowed = await expectRed("allow-strips-protected", () => Promise.resolve(agent.ctx.tools.restrict({ allow: ["read"] })));
  assert.equal(allowed.red, true, "放行形状若会摘掉受保护名也必须抛错");
  assert.equal(allowed.error.code, "PROTECTED_TOOL");
  assert.equal(lastRow(host.readLedger("restrictions")).action, "reject");
  assert.equal(lastRow(host.readLedger("restrictions")).reason, "PROTECTED_TOOL");

  const plain = make();
  assert.throws(() => plain.agent.ctx.tools.restrict({ deny: ["does_not_exist"] }), /unknown global tool/);
  // alpha.4：run_code 是 PTC 传输，deny / allow 点名它一律直接抛（不静默忽略）。
  for (const filter of [{ deny: ["run_code"] }, { allow: ["run_code"] }]) {
    const refusal = await expectRed("run-code-transport", () => Promise.resolve(plain.agent.ctx.tools.restrict(filter)));
    assert.equal(refusal.red, true);
    assert.equal(refusal.error.code, "RUN_CODE_NOT_RESTRICTABLE");
  }
  assert.throws(() => plain.agent.ctx.tools.restrict({}), /requires/);
  assert.throws(() => plain.agent.ctx.tools.restrict({ deny: [], allow: [] }), /exactly one target shape/);
  assert.throws(() => plain.rootCtx.tools.restrict({ deny: ["read"] }), /agent-scoped/, "根 ctx 上限制必须直接抛");
}

/** 事实三：工具视图（registrations / names / 全局层）与注册面。 */
async function auditViews({ makeHost: make }) {
  const host = make({ preset: ["pwsh"] });
  const agent = host.agent;
  // alpha.4 只给这几张面：可见定义数组、单条定义、names()、根 getAll。
  const visible = host.tools.visible(agent);
  assert.ok(visible instanceof Map);
  const view = readToolView(host.tools, agent);
  assert.ok(view.visible instanceof Map);
  assert.ok(view.restrictableNames instanceof Set);
  assert.ok(view.knownNames instanceof Set);
  assert.deepEqual([...view.visible.keys()].sort(), [...visible.keys()].sort(), "重建视图与可见定义数组同源");
  assert.equal(visible.has("pwsh"), true, "agent 视图含 preset 平面");
  assert.equal(view.restrictableNames.has("run_code"), false, "run_code 是自有层，不进可限制名单");
  // alpha.4：known = restrictable ∪ 本层自有名字 —— run_code 落在差集里，闸门据此认自有层。
  assert.equal(view.knownNames.has("run_code"), true, "run_code 在注册面、但不可被 restrict");
  assert.equal(host.tools.visible().has("pwsh"), false, "全局层看不到 preset 平面");
  assert.equal(host.tools.registrations.get("pwsh", agent).name, "pwsh", "单条注册面读取（转发 pipeline 的 source.get）");
  assert.equal(host.tools.registrations.get("s1_absent", agent), undefined, "读不到就返回 undefined，不抛");

  const dispose = host.rootCtx.tools.register({ name: "s1_registered", description: "x", execute: async () => ({ content: [] }) });
  assert.equal(host.tools.visible(agent).has("s1_registered"), true);
  const row = lastRow(host.readLedger("lifecycle"));
  assert.equal(row.kind, "tool");
  assert.equal(row.surface, "tool");
  assert.equal(row.status, "registered");
  dispose();
  assert.equal(host.tools.visible(agent).has("s1_registered"), false);
  assert.equal(lastRow(host.readLedger("lifecycle")).status, "disposed");

  const routeDispose = host.rootCtx.registerSurface("route", "/api/dsh-gate/state", () => {});
  assert.equal(lastRow(host.readLedger("lifecycle")).surface, "route");
  routeDispose();
  assert.equal(lastRow(host.readLedger("lifecycle")).status, "disposed");
}

/** 事实三 b：系统提示词装配的 onion 串接。 */
async function auditOnion({ makeHost: make }) {
  const host = make();
  host.rootCtx.on("system-prompt/assemble", async (assembly, _scope, next) => {
    const out = await next();
    return { ...out, system: out.system + "\n[section-A]" };
  });
  host.rootCtx.on("system-prompt/assemble", async (assembly, _scope, next) => {
    const out = await next();
    return { ...out, system: out.system + "\n[section-B]" };
  });
  const out = await host.assemble({ system: "BASE" });
  assert.match(out.system, /\[section-A\]/);
  assert.match(out.system, /\[section-B\]/);
}

/**
 * 事实四：会话表面 + 声明/索引块自愈（FG-3 / FG-6）。
 *
 * 票 04 后这里只有一条投递路径：pre-step 的 TailCoordinator。它把「已加载但还没声明」的
 * 能力合并成 1 条受保护的 `<gate-loaded>` user 消息（并当场记账 emitted）；活跃上下文
 * 一旦覆盖齐全就完全不再注入，只有表面被折叠后才补发 `<gate-tail>` 索引。
 * 所以本夹具改用真的 coordinator（三模块原样接入），不再喂一个只会吐字符串的假 gate。
 */
async function auditSessionSurface({ makeHost: make, mountTailGate: mount }) {
  const host = make();
  const store = host.attachSession(host.agent, {
    header: { origin: "s1-contract" },
    messages: [{ id: "m1", role: "user", content: [{ type: "text", text: "第一句" }] }],
  });
  assert.deepEqual(store.surface.nodes, [1]);
  assert.equal(store.count(), 1);
  assert.equal(store.textOf(1), "第一句");
  assert.equal(store.eventAt(1).type, "user/message");
  store.append({ id: "m2", role: "assistant", content: [{ type: "text", text: "第二句" }] });
  assert.deepEqual(store.ids(), [1, 2]);
  const summary = store.surfaceSummary();
  assert.deepEqual(Object.keys(summary[0]).sort(), ["id", "kind", "role", "textDigest", "textLength", "type"]);
  assert.equal(store.locate((row) => row.text === "第二句").id, 2);
  assert.equal(store.locate((row) => row.text === "没有这一句"), undefined);

  // 一条投递路径：pending 的加载项由 pre-step 合并成一条声明块，紧跟着不再补索引。
  const tailHost = make({ session: true });
  const loadedState = createLoadedState();
  const renderer = createDeclarationRenderer({ freeze: () => true });
  const coordinator = createTailCoordinator({
    loadedState,
    renderer,
    freeze: () => true,
    resolveTool: (name) => ({
      name,
      description: "S1 假工具",
      parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
    }),
  });
  const gate = { tailCoordinator: () => coordinator };
  mount({ ctx: tailHost.rootCtx, gate, policy: { enabled: true } });
  const agent = tailHost.agent;

  loadedState.markLoaded(agent, ["s1_declared_a", "s1_declared_b"]);
  const first = await tailHost.preStep({ kind: "enter", messages: [] }, agent, []);
  assert.equal(first.messages.length, 1, "首次必须把待声明项合并成一条（不是每条一项）");
  assert.equal(isLoadedMessage(first.messages[0]), true, "合并块必须是声明块（FG-6：来源由构造入口打标）");
  assert.equal(first.messages[0].source.kind, "gate-loaded", "声明块来源必须由构造入口打标（不得自拼）");
  assert.match(first.messages[0].id, /^gate-loaded-/, "退化构造的确定性标识");
  assert.ok(textOf(first.messages[0]).includes("- s1_declared_a({ q: string })"), textOf(first.messages[0]));
  const surface = tailHost.sessionOf(agent);
  assert.equal(surface.count(), 1, "宿主把 pre-step 返回的消息追加进表面");
  assert.equal(isTailMessage(first.messages[0]), false, "活跃上下文已覆盖时不得再补索引块");

  const second = await tailHost.preStep({ kind: "enter", messages: [] }, agent, []);
  assert.equal(second.messages.length, 0, "同一份清单不得再声明一遍（删掉 markEmitted 这里必红）");
  assert.equal(surface.count(), 1);

  // 只有表面被折叠（活动上下文里看不到声明块）时才补一条索引，且落在末尾。
  surface.dispose();
  const third = await tailHost.preStep({ kind: "enter", messages: [] }, agent, []);
  assert.equal(third.messages.length, 1, "折叠后必须自愈一条索引块");
  assert.equal(isTailMessage(third.messages[0]), true, "自愈只能是索引块，不得重发签名");
  assert.match(third.messages[0].id, /^gate-tail-/, "索引块同样由构造入口生成标识");
  assert.equal(surface.count(), 1);
  assert.equal(surface.locate((row) => row.text === textOf(third.messages[0])).id, surface.ids().at(-1), "追加必须落在末尾");

  const fourth = await tailHost.preStep({ kind: "enter", messages: [] }, agent, []);
  assert.equal(fourth.messages.length, 0, "索引正文不变时不得重复追加");

  // 新增一项：同一步里只声明新增的那一项（旧项已记账 emitted）；此时表面刚被折叠过，
  // a/b 的签名确实不在活动上下文里，所以允许再带一条索引块 —— 但只允许一条。
  loadedState.markLoaded(agent, ["s1_declared_c"]);
  const fifth = await tailHost.preStep({ kind: "enter", messages: [] }, agent, []);
  const declared = fifth.messages.filter(isLoadedMessage);
  assert.equal(declared.length, 1, "新增一项必须再投递一次声明块：" + JSON.stringify(fifth.messages.map((m) => m.id)));
  const fifthText = textOf(declared[0]);
  assert.ok(fifthText.includes("- s1_declared_c({ q: string })"), fifthText);
  assert.equal(fifthText.includes("s1_declared_a"), false, "已声明过的不许重复声明");
  assert.equal(fifth.messages.filter(isTailMessage).length <= 1, true, "最多补一条索引块");

  // 声明块重新进入活动上下文后再次收敛：下一步什么都不用追加。
  const sixth = await tailHost.preStep({ kind: "enter", messages: [] }, agent, []);
  assert.equal(sixth.messages.length, 0, "覆盖补齐后必须彻底安静（删掉 coverage 判据这里必红）");
}

/** 单段正文（本夹具只读 text 块）。 */
const textOf = (message) => {
  const content = message && message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block && block.type === "text").map((block) => block.text).join("\n");
};

/** 事实五：撤销器生命周期（FG-4）。 */
async function auditLifecycle({ makeHost: make }) {
  const host = make();
  host.rootCtx.on("x", () => {});
  host.rootCtx.effect(() => () => {});
  host.rootCtx.timer(() => {}, 60_000);
  host.rootCtx.openConnection("mcp");
  const scope = host.rootCtx.createScope("reload");
  host.rootCtx.inject(["webServer"], () => {});
  const toolDispose = host.rootCtx.tools.register({ name: "s1_effect_tool", description: "x", execute: async () => ({ content: [] }) });
  const registered = host.liveCounts();
  assert.equal(registered.hooks >= 1, true);
  assert.equal(registered.timers, 1);
  assert.equal(registered.connections, 1);
  assert.equal(registered.scopes, 1);
  assert.equal(registered.injections, 1);
  assert.equal(registered.effects, 1);

  const outcome = host.dispose();
  assert.equal(outcome.disposed >= 7, true, "dispose 必须逐个执行已登记的撤销器");
  const leaks = outcome.leaks;
  assert.deepEqual(
    { hooks: leaks.hooks, injections: leaks.injections, timers: leaks.timers, connections: leaks.connections, scopes: leaks.scopes, effects: leaks.effects },
    { hooks: 0, injections: 0, timers: 0, connections: 0, scopes: 0, effects: 0 },
    "释放后存活定时器 / 监听 / 注入 / 连接必须为零",
  );
  assert.deepEqual(scope.run(() => "late"), { skipped: true }, "释放期间到达的异步结果不得再改状态");
  assert.equal(toolDispose(), undefined);
  assert.equal(lastRow(host.readLedger("lifecycle")).status, "already-disposed");
  assert.equal(outcome.statuses.includes("registered"), false);
}

/** 事实六：消息构造两态（FG-5）。 */
async function auditMessageAdapter({ runAdapter }) {
  const absent = runAdapter({});
  assert.equal(absent.state.mode, "fallback");
  assert.equal(absent.state.reason, "module-missing");
  assert.match(absent.id, /^gate-tail-/);
  const present = runAdapter({ DSH_GATE_STUB_LLM: "present" });
  assert.equal(present.state.mode, "host");
  assert.equal(present.state.reason, "resolved");
  assert.match(present.id, /^msg-/);
  assert.equal(present.frozen, true, "宿主编译器返回的消息必须深冻结");

  for (const [mode, payload] of [["absent", absent], ["present", present]]) {
    assert.equal(payload.deterministic, true, mode + "：同一份正文重放两次必须得到同一个标识");
    assert.equal(payload.text, "S1 尾块正文：同一份正文重放两次必须得到同一个标识。");
    assert.equal(payload.sourceKind, "gate-tail");
    assert.equal(payload.role, "user");
    assert.equal(payload.blocksPreserved, true, mode + "：结构化块必须原样保留");
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 子进程：两态适配器
// ─────────────────────────────────────────────────────────────────────────────

function runAdapter(extraEnv) {
  const child = spawnSync(
    process.execPath,
    ["--import", "./test/stub-loader.mjs", "test/seams/s1-message-adapter.mjs"],
    { cwd: REPO_ROOT, env: { ...process.env, DSH_GATE_STUB_LLM: "", ...extraEnv }, encoding: "utf8" },
  );
  assert.equal(child.status, 0, "两态适配器子进程失败：" + child.stderr);
  const lines = child.stdout.trim().split(/\r?\n/);
  return JSON.parse(lines[lines.length - 1]);
}

const world = { makeHost, mountTailGate, runAdapter };

// ─────────────────────────────────────────────────────────────────────────────
// 正例：六条宿主事实
// ─────────────────────────────────────────────────────────────────────────────

await check("四本观测账齐备且只读（readLedger 深拷贝）", async () => {
  const host = makeHost();
  for (const name of ["restrictions", "dispatches", "deliveries", "lifecycle"]) {
    assert.ok(Array.isArray(host.readLedger(name)), name + " 必须是账本数组");
    assert.equal(host.ledgerCount(name), 0);
  }
  assert.throws(() => host.readLedger("unknown"), /unknown ledger/);
  const copy = host.readLedger("restrictions");
  copy.push({ injected: true });
  assert.equal(host.ledgerCount("restrictions"), 0, "改拷贝不得污染账本");
  assert.equal(typeof host.applyCount, "function");
  assert.deepEqual(Object.keys(host.liveCounts()).sort(), ["connections", "effects", "hooks", "injections", "scopes", "timers", "tools"]);
});

await check("事实一 · 双派发语义（FG-1）", () => auditDispatch(world));
await check("事实二 a · 摘除形状 + 同形幂等 + 句柄撤销（FG-2）", () => auditRestrictionDeny(world));
await check("事实二 b · 句柄身份：过期句柄释放为空操作", () => auditHandleIdentity(world));
await check("事实二 c · 放行形状 allow-list", () => auditRestrictionAllow(world));
await check("事实二 d · 受保护名与非法目标", () => auditProtected(world));
await check("事实三 · 视图三件套与注册面", () => auditViews(world));
await check("事实三 b · 系统提示词装配 onion 串接", () => auditOnion(world));
await check("事实四 · 会话表面 + 尾块自愈（FG-3 / FG-6）", () => auditSessionSurface(world));
await check("事实五 · 撤销器生命周期（FG-4）", () => auditLifecycle(world));
await check("事实六 · 消息构造两态（FG-5）", () => auditMessageAdapter(world));

await check("createSessionStore 独立可用（不依赖宿主）", () => {
  const store = createSessionStore({ header: { h: 1 } });
  assert.equal(store.header.h, 1);
  store.append({ role: "user", content: [{ type: "text", text: "x" }], source: { kind: "gate-tail" } });
  assert.equal(store.surfaceSummary()[0].kind, "gate-tail");
  store.dispose();
  assert.equal(store.count(), 0);
});

// ─────────────────────────────────────────────────────────────────────────────
// 五处假绿 + 两处同源问题的登记与留证
// ─────────────────────────────────────────────────────────────────────────────

await check("五处假绿 + 两处同源问题逐条留证（FG-1..FG-7）", () => {
  assert.equal(falseGreens.length, 7);
  const ids = falseGreens.map((row) => row.id);
  assert.deepEqual(ids, ["FG-1", "FG-2", "FG-3", "FG-4", "FG-5", "FG-6", "FG-7"]);
  for (const row of falseGreens) {
    assert.ok(row.was && row.now, row.id + " 必须写清收口前 / 收口后");
    assert.ok(row.test, row.id + " 必须指向契约夹具里的断言");
    assert.ok(row.seam === "S1" || row.seam === "S4");
  }
  assert.equal(new Set(ids).size, 7);
});

// ─────────────────────────────────────────────────────────────────────────────
// 缺陷回放登记表（17 条 counted + 跨域前端 P0 + 术语/ADR/不变量基线）
// ─────────────────────────────────────────────────────────────────────────────

await check("缺陷回放登记表：17 条 counted，分级 P0×2 + P1×10 + P2×5", () => {
  const report = validateRegistry();
  assert.deepEqual(report.problems, []);
  assert.equal(report.ok, true);
  assert.equal(report.counted, DEFECT_COUNT);
  assert.deepEqual(report.severityCount, { P0: 2, P1: 10, P2: 5 });
  assert.equal(defects.length, 17);
  for (const row of defects) {
    assert.match(row.replay.file, /^test\/seams\/(s[1-5])-.*\.test\.mjs$/);
    assert.ok(row.deleteBranch, row.id + " 必须写明删分支靶点");
    // #02 起逐票激活：state 只能是 registered（票 01 只登记）或 verified（本票已收口，必须带 verifiedBy）。
    assert.ok(row.state === "registered" || row.state === "verified", row.id + " state 非法");
    if (row.state === "verified") {
      assert.ok(row.verifiedBy && row.verifiedBy.file && row.verifiedBy.case, row.id + " verified 缺 verifiedBy");
    }
  }
});

await check("缺陷回放登记表：票 02–07 全覆盖，跨域前端 P0 归 #07", () => {
  const tickets = new Set([...defects, ...crossDomainDefects].map((row) => row.ticket));
  for (let n = 2; n <= 7; n += 1) assert.equal(tickets.has("#0" + n), true, "缺 #0" + n + " 承接");
  assert.equal(crossDomainDefects.length, 1);
  assert.equal(crossDomainDefects[0].id, "X-1");
  assert.equal(crossDomainDefects[0].ticket, "#07");
  assert.equal(crossDomainDefects[0].counted, false);
  // 决策编号必须带消歧前缀（be: / gate: / ui:）。
  for (const row of [...defects, ...crossDomainDefects]) {
    assert.ok(row.decisions.length > 0, row.id + " 缺决策号");
    for (const decision of row.decisions) assert.match(decision, /^(be|gate|ui):D\d+$/);
  }
});

await check("基线清单：18 术语 + 12 ADR + 16 不变量 + 6 条接缝入口", () => {
  assert.equal(terms.length, 18);
  assert.equal(new Set(terms.map((row) => row.term)).size, 18);
  for (const row of terms) assert.ok(row.term && row.gloss);
  assert.equal(adrs.length, 12);
  assert.deepEqual(adrs.map((row) => row.id), Array.from({ length: 12 }, (_v, index) => "A-" + (index + 1)));
  assert.equal(invariants.length, 16);
  assert.deepEqual(invariants.map((row) => row.id), Array.from({ length: 16 }, (_v, index) => "I-" + (index + 1)));
  assert.deepEqual(Object.keys(seams).sort(), ["S1", "S1b", "S2", "S3", "S4", "S5"]);
  for (const [id, seam] of Object.entries(seams)) {
    assert.equal(seam.scripts.length, 1, id + " 必须有一条命令入口");
    assert.equal(seam.blocking, id !== "S1b");
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// #03 缺陷回放（P1-4 / P1-5 / P1-6 / P1-7 / P2-1）
//
// 这五条是「归层决策被算了四遍」的直接后果：planFor 的候选循环、tierMap 的第二次
// resolveTier、planSections 的 shouldDrop、load 的 off/knownSections 各判一遍。
// 每条回放只断言**用户可见的结果**（快照层值 / 桶 / 目录 / 加载回执 / 工具表可见性），
// 不摸内部函数 —— 这样修复可以把实现整体换掉，而这几条断言原样成立。
// ─────────────────────────────────────────────────────────────────────────────

const s1PolicyDir = (label) => fs.mkdtempSync(path.join(os.tmpdir(), "gate-s1-" + label + "-"));
const s1Policy = (label, raw) => resolvePolicy(raw, { dshHome: s1PolicyDir(label) });
const s1Rig = async ({ label, names, raw, root }) => {
  const host = makeHost({ names, id: label });
  if (root !== undefined) host.setRoot(root);
  const gate = createGate({ ctx: host.rootCtx, logger: host.logger, policy: s1Policy(label, raw) });
  await gate.attach(host.agent);
  return { host, gate, agent: host.agent };
};

await check("P1-4 glob 不跨轴：一条工具通配不得连带关掉段落与技能", async () => {
  const { gate, agent } = await s1Rig({
    label: "p1-4",
    names: ["read", "pwsh", "pwsh_probe", "todo_write"],
    raw: {
      defaults: { capability: 2, section: 1, skillpack: 2 },
      capabilities: { "glob:pwsh*": { tier: 0 } },
    },
  });
  gate.recordSections(agent, [{ name: "pwsh-notes", chars: 40, tokens: 12 }]);
  gate.rememberSkills(agent, [{ name: "pwsh-guide", provider: "pkg-pwsh", description: "g", origin: "import", content: "正文" }]);
  gate.reapply(agent);
  const snap = gate.snapshot(agent);
  assert.equal(snap.tiers.pwsh_probe, 0, "glob:pwsh* 必须作用在工具轴");
  assert.equal(gate.planSections(agent).shouldDrop("pwsh-notes"), false, "段落轴不得被工具通配关掉");
  assert.equal(snap.sections.find((row) => row.name === "pwsh-notes").gated, false, "段落仍是常驻（不进摘除集）");
  assert.equal(snap.skills.includes("pwsh-guide"), true, "技能轴不得被工具通配关掉");
  await gate.releaseAll();
});

await check("P1-5 激活不得绕过 off：技能加载不得把显式关闭的工具装回工具表", async () => {
  const { host, gate, agent } = await s1Rig({
    label: "p1-5",
    names: ["read", "univer_status", "univer_sheet", "todo_write"],
    raw: {
      defaults: { capability: 2, section: 1, skillpack: 2 },
      capabilities: { "plugin:dsh-univer-office": { tier: 0 } },
    },
  });
  gate.rememberSkills(agent, [{
    name: "univer", provider: "dsh-univer-office", origin: "import", content: "用法正文",
  }]);
  const receipt = await gate.loadSkill(agent, "univer");
  assert.equal(receipt.ok, true, "技能本身可加载");
  assert.deepEqual(receipt.promoted, [], "显式关闭的工具不得被技能激活放出");
  const snap = gate.snapshot(agent);
  assert.equal(snap.tiers.univer_status, 0, "关闭工具必须保持关闭");
  assert.equal(snap.offNames.includes("univer_status"), true);
  assert.equal(host.visibleOf(agent).has("univer_status"), false, "关闭工具不得被装回工具表");
  await gate.releaseAll();
});

await check("P1-6 off 必须不可 load：关闭段落不得从加载口取正文", async () => {
  const { gate, agent } = await s1Rig({
    label: "p1-6",
    names: ["read", "pwsh", "todo_write"],
    raw: {
      defaults: { capability: 2, section: 2, skillpack: 2 },
      capabilities: { "section:pwsh-notes": { tier: 0 } },
    },
  });
  gate.recordSections(agent, [{ name: "pwsh-notes", chars: 10, tokens: 3, text: "这段本该被关掉" }]);
  assert.equal(gate.planSections(agent).shouldDrop("pwsh-notes"), true, "关闭段落必须被摘掉");
  const receipt = await gate.load(agent, ["section:pwsh-notes"]);
  assert.deepEqual(receipt.loaded, [], "关闭段落不得被加载");
  assert.equal(receipt.denied.includes("section:pwsh-notes"), true, "必须以拒绝回执说明原因");
  assert.equal(gate.loadedTextFor(agent).includes("这段本该被关掉"), false, "关闭段落正文不得进尾部声明");
  await gate.releaseAll();
});

await check("P1-7 重载后 off 仍生效：已加载不得压过显式关闭", async () => {
  const host = makeHost({ names: ["read", "todo_write"], id: "p1-7" });
  const policy = s1Policy("p1-7", { defaults: { capability: 2, section: 1, skillpack: 2 } });
  const gate = createGate({ ctx: host.rootCtx, logger: host.logger, policy });
  const agent = host.agent;
  await gate.attach(agent);
  const first = await gate.load(agent, ["todo_write"]);
  assert.deepEqual(first.loaded, ["todo_write"]);
  assert.equal(gate.snapshot(agent).tiers.todo_write, 1, "加载后按需抬成常驻");
  // 面板把这条改成「关闭」：策略对象就地替换（0.5.7 的 server 保存后就是这么做的）。
  Object.assign(policy, s1Policy("p1-7b", {
    defaults: { capability: 2, section: 1, skillpack: 2 },
    capabilities: { "native:todo_write": { tier: 0 } },
  }));
  gate.reapply(agent);
  const snap = gate.snapshot(agent);
  assert.equal(snap.tiers.todo_write, 0, "显式关闭必须压过已加载");
  assert.equal(snap.residentNames.includes("todo_write"), false, "已加载不得让它留在常驻");
  assert.equal(snap.offNames.includes("todo_write"), true);
  assert.equal(host.visibleOf(agent).has("todo_write"), false, "关闭必须真的从工具表消失");
  await gate.releaseAll();
});

await check("P2-1 冻结视图与快照一致：PTC 冻结下已加载工具仍是按需", async () => {
  const { gate, agent } = await s1Rig({
    label: "p2-1",
    names: ["read", "todo_write", "gate_load"],
    root: makePtcRoot(),
    raw: { defaults: { capability: 2, section: 1, skillpack: 2 } },
  });
  await gate.load(agent, ["todo_write"]);
  const snap = gate.snapshot(agent);
  assert.equal(snap.frozen, true, "PTC 下必须冻结工具表");
  assert.equal(snap.tiers.todo_write, 2, "冻结下已加载仍是按需（桶不变、声明走尾块）");
  assert.equal(snap.onDemandNames.includes("todo_write"), true);
  assert.equal(snap.residentNames.includes("todo_write"), false, "冻结下不得把已加载算成常驻");
  const row = gate.capabilityView(agent).tools.find((tool) => tool.name === "todo_write");
  assert.ok(row, "能力视图必须包含该工具");
  assert.equal(row.bucket, "ondemand", "能力视图的桶必须与快照层值一致");
  await gate.releaseAll();
});

// ─────────────────────────────────────────────────────────────────────────────
// #04 缺陷回放（P2-5）：gate_invoke 不得自调转发
//
// 闸门工具族（gate_invoke / gate_load / gate_search / gate_status）若可被转发，
// gate_invoke 就能自调或递归转发；这条回放只断言**用户可见的错误码**，不摸内部函数。
// ─────────────────────────────────────────────────────────────────────────────

await check("P2-5 gate_invoke 禁止自调转发", async () => {
  const host = makeHost({ id: "p2-5", names: ["read", "ssh_exec"] });
  const agent = host.agent;
  const policy = s1Policy("p2-5", { defaults: { capability: 2, section: 1, skillpack: 2 } });
  const gate = createGate({ ctx: host.rootCtx, logger: host.logger, policy });
  await gate.attach(agent);
  registerGateTools({ ctx: host.rootCtx, gate, policy });
  const invoke = host.tool("gate_invoke");
  assert.ok(invoke, "gate_invoke 必须已注册");
  for (const name of ["gate_invoke", "gate_load", "gate_search", "gate_status"]) {
    await assert.rejects(
      () => invoke.execute({ tool: name, arguments: {} }, { agent, signal: undefined }),
      (error) => {
        assert.equal(error.code, "gate-tool-not-forwardable", "gate_invoke -> " + name + " 必须带可区分错误码");
        assert.match(error.message, /^gate_invoke:/);
        return true;
      },
      "gate_invoke 必须拒绝转发 " + name,
    );
  }
  await gate.releaseAll();
});

await check("P0 实机回归：restrict 与 disposer 同步派发 tools/change 时 gate_invoke 正常转发且无句柄泄漏", async () => {
  const host = makeHost({ id: "p0-reentry-e2e" });
  const agent = host.agent;
  host.setRoot(makePtcRoot());

  // 模拟真实 DSH 0.2.2-rc.1 宿主：tools.restrict() 与其返回的 disposer 均同步派发 internal/dispatch tools/change。
  let syncDispatchCount = 0;
  const origRestrict = agent.ctx.tools.restrict;
  agent.ctx.tools.restrict = (filter) => {
    const dispose = origRestrict(filter);
    syncDispatchCount += 1;
    host.rootCtx.emit("internal/dispatch", "emit", "tools/change");
    return () => {
      const lifted = dispose();
      syncDispatchCount += 1;
      host.rootCtx.emit("internal/dispatch", "emit", "tools/change");
      return lifted;
    };
  };

  const disposePlugin = applyGatePlugin(host.rootCtx, {
    policyFile: path.join(s1PolicyDir("p0-reentry-e2e"), "gate.json"),
    defaults: { capability: 2, section: 1, skillpack: 2 },
    capabilities: {
      "native:read": { tier: 1 },
      "native:pwsh": { tier: 1 },
      "native:office_docx": { tier: 0 },
    },
    http: { enabled: false },
  });
  // 等 agent attach 里的 microtask（entry.ready）落地初始限制。
  await new Promise((resolve) => setTimeout(resolve, 20));

  const statusTool = host.tool("gate_status");
  const loadTool = host.tool("gate_load");
  const invokeTool = host.tool("gate_invoke");
  assert.ok(statusTool && loadTool && invokeTool, "gate_* 工具必须已注册");

  const baseline = await statusTool.execute({}, { agent });
  assert.equal(baseline.onDemand > 0, true, "基线应有按需工具");
  assert.equal(baseline.off > 0, true, "基线应有显式关闭工具");
  assert.equal(baseline.gated > 0, true, "基线应有受限工具");
  assert.equal(host.activeTargets(agent).length, 1, "基线宿主侧恰有 1 个活动限制句柄");
  assert.equal(host.visibleOf(agent).has("ssh_exec"), false, "按需工具在基线态被限制隐藏");

  // 连续多次 gate_load + gate_invoke 转发按需工具，每次必须成功且不泄漏句柄、不清零按需工具面。
  for (const target of ["ssh_exec", "univer_sheet", "mnemon_recall"]) {
    const loadRes = await loadTool.execute({ names: [target] }, { agent });
    assert.deepEqual(loadRes.loaded, [target], "gate_load(" + target + ") 必须成功");

    const invokeRes = await invokeTool.execute(
      { tool: target, arguments: { probe: target } },
      { agent },
    );
    assert.equal(invokeRes.isError, false, "gate_invoke(" + target + ") 不得报 unknown tool: " + invokeRes.text);
    assert.equal(invokeRes.text, target + ' ok {"probe":"' + target + '"}');

    const after = await statusTool.execute({}, { agent });
    assert.equal(after.onDemand, baseline.onDemand, target + " 转发后 onDemand 计数不得清零或漂移");
    assert.equal(after.off, baseline.off, target + " 转发后 off 计数不得变化");
    assert.equal(after.gated, baseline.gated, target + " 转发后 gated 计数必须完整恢复");
    assert.equal(host.activeTargets(agent).length, 1, target + " 转发后宿主侧不得有泄漏句柄");
    assert.equal(host.visibleOf(agent).has(target), false, target + " 转发窗口关闭后限制必须恢复");
  }

  assert.equal(syncDispatchCount > 0, true, "测试必须真的触发了同步 tools/change 派发");
  disposePlugin();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(host.activeTargets(agent).length, 0, "插件卸载后宿主侧不得残留任何限制句柄");
});

// 定点破坏（删分支必红）已迁到 scripts/verify-effectiveness.mjs 的 HF-1..HF-6；
// S1 只保留六条宿主事实的 fixture 与正例断言，避免动态 import 撑爆 2s/文件预算。
await check("擦除临时变异副本", async () => {
  cleanupMutations();
  const fs = await import("node:fs");
  assert.equal(fs.existsSync(path.join(HERE, ".mut", String(process.pid))), false, "本进程的 .mut 桶必须清干净");
});

const failed = results.filter((entry) => !entry.ok);
for (const entry of results) {
  console.log((entry.ok ? "  ok    " : "  FAIL  ") + entry.label + (entry.ok ? "" : "  →  " + entry.error));
}
console.log("\n" + (results.length - failed.length) + "/" + results.length + " passed");
process.exitCode = failed.length === 0 ? 0 : 1;