/**
 * S4 契约：前端零构建垫片 + 反向契约（默认导出只有 inject/apply、require 白名单）
 * + 假传输 6 类失败 + 渲染确定性 + 草稿跨页签 + 默认策略模板跨端一致性（FG-7 判据）。
 *
 * 运行：node --import ./test/stub-loader.mjs test/seams/s4-frontend-contract.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

import {
  CLIENT_PATH,
  PLATFORM_MODULES,
  PRODUCTION_EXPORT_KEYS,
  createReact,
  createSandbox,
  loadClient,
  inspectProductionSurface,
  createSlotHost,
  createFakeTransport,
  panelRoutes,
  panelFixtures,
  rootKeys,
  stableTree,
  treeEqual,
  createDraftStorage,
  createDraftRepo,
  readClientDefaultTemplate,
  serverDefaultTemplate,
  compareTemplates,
  summarizeDifferences,
  deepDiff,
} from "./s4-frontend-harness.mjs";
import { applyMutations } from "./mutation.mjs";
import { normalizeRepeatGuardConfig } from "../../lib/guardrail.js";

const clientSource = () => fs.readFileSync(CLIENT_PATH, "utf8");

const mountPanel = async (options = {}) => {
  const { react, createRenderer } = createReact();
  const transport = createFakeTransport(options.routes || panelRoutes(options.fixtures));
  const sandbox = createSandbox({ react, fetch: transport.fetch, hook: options.hook });
  const loaded = loadClient({ sandbox, source: options.source });
  const host = createSlotHost();
  host.apply(loaded.exports);
  const element = host.component({});
  const mounted = createRenderer().mount(element);
  await mounted.settle();
  return { react, transport, sandbox, loaded, host, mounted };
};

/* ── 1. 加载器捕获与生产态反向契约 ─────────────────────────────────────── */

test("S4 · loader 只调用一次且 id/factory 形状固定", () => {
  const { react } = createReact();
  const loaded = loadClient({ sandbox: createSandbox({ react }) });
  assert.equal(loaded.id, "dsh-gate");
  assert.equal(typeof loaded.factory, "function");
  assert.equal(loaded.loads.length, 1);
  assert.deepEqual(loaded.required, ["react"]);
});

test("S4 · 生产态导出键严格等于 ['apply','inject']（I-6 反向契约）", () => {
  const { react } = createReact();
  const loaded = loadClient({ sandbox: createSandbox({ react }) });
  const surface = inspectProductionSurface(loaded);
  assert.deepEqual(surface.keys, PRODUCTION_EXPORT_KEYS);
  assert.deepEqual(PRODUCTION_EXPORT_KEYS, ["apply", "inject"]);
  assert.equal(surface.ok, true);
  assert.deepEqual(surface.problems, []);
  // exports.inject 在 vm realm 里创建，先规整成本 realm 再深比较（跨 realm 的原型不同）。
  assert.deepEqual(Array.from(loaded.exports.inject), ["slots"]);
  assert.equal(typeof loaded.exports.apply, "function");
});

test("S4 · 生产态没有 __DSH_GATE_TEST_HOOK__（内部面不许裸奔）", () => {
  const { react } = createReact();
  const loaded = loadClient({ sandbox: createSandbox({ react }) });
  assert.deepEqual(loaded.hook, { present: false, source: "absent" });
  assert.equal(loaded.window.__DSH_GATE_TEST_HOOK__, undefined);
});

test("S4 · 载荷 require 白名单恰好 10 个模块，越界必须抛 MODULE_NOT_ALLOWED", () => {
  const { react } = createReact();
  const sandbox = createSandbox({ react });
  for (const name of PLATFORM_MODULES) assert.ok(sandbox.require(name), "白名单模块应可解析：" + name);
  assert.equal(PLATFORM_MODULES.length, 10);
  assert.throws(() => sandbox.require("node:fs"), (error) => error.code === "MODULE_NOT_ALLOWED");
  assert.throws(() => sandbox.require("@deepseek-ai/dsh-tools"), (error) => error.code === "MODULE_NOT_ALLOWED");
  assert.deepEqual(sandbox.unknown, ["node:fs", "@deepseek-ai/dsh-tools"]);
});

test("S4 · 真 client 是单文件 + 无 BOM + 只有一处 require('react')（与 check-spec 同源）", () => {
  const bytes = fs.readFileSync(CLIENT_PATH);
  assert.notDeepEqual(Array.from(bytes.subarray(0, 3)), [0xef, 0xbb, 0xbf], "client 不许带 BOM");
  const source = bytes.toString("utf8");
  assert.equal((source.match(/__ModuleLoader__\.load\(/g) || []).length, 1, "只允许一处 loader.load");
  const requires = source.match(/require\((["'])([^"']+)\1\)/g) || [];
  assert.deepEqual(requires, ['require("react")']);
});

/* ── 2. 槽位注册与两种视图 ─────────────────────────────────────────────── */

test("S4 · apply 只注册 plugins.row.config 的一个槽位（key 固定）", () => {
  const { react } = createReact();
  const loaded = loadClient({ sandbox: createSandbox({ react }) });
  const host = createSlotHost();
  host.apply(loaded.exports);
  assert.deepEqual(host.calls, [
    { kind: "inject", name: "plugins.row.config" },
    { kind: "register", name: "plugins.row.config", key: "dsh-gate#surface-gate" },
  ]);
  assert.equal(typeof host.component, "function");
});

test("S4 · summary 视图是纯字符串（无 DOM、无 React 也能求值）", () => {
  const { react } = createReact();
  const loaded = loadClient({ sandbox: createSandbox({ react }) });
  const host = createSlotHost();
  host.apply(loaded.exports);
  assert.equal(host.component({ view: "summary" }), "两层工具闸门 · 按能力开关");
  assert.equal(host.component({ view: "other" }).type.name, "GatePanel");
});

/* ── 3. 无头挂载：假传输喂真组件 ───────────────────────────────────────── */

test("S4 · 无头挂载真面板：五个接口各取一次，且不落错误态", async () => {
  const mounted = await mountPanel();
  assert.deepEqual(mounted.transport.paths(), [
    "/api/dsh-gate/state",
    "/api/dsh-gate/capabilities",
    "/api/dsh-gate/policy",
    "/api/dsh-gate/skills",
    "/api/dsh-gate/mcp",
  ]);
  assert.equal(mounted.mounted.tree.type, "div");
  assert.ok(mounted.mounted.text.includes("能力"), "面板应渲染能力 Tab");
  assert.ok(!mounted.mounted.text.includes("读不到闸门状态"), "错误 fixture 之外不许进错误态");
  assert.ok(mounted.mounted.renders >= 2, "reload 后必须至少重渲染一次");
});

test("S4 · 失败 fixture（state 500）进错误态并给出重试按钮", async () => {
  const routes = panelRoutes();
  routes["/api/dsh-gate/state"] = { status: 500, body: { message: "state 接口炸了" } };
  const mounted = await mountPanel({ routes });
  assert.ok(mounted.mounted.text.includes("读不到闸门状态"), "必须显示错误态");
  assert.ok(mounted.mounted.text.includes("state 接口炸了"), "错误文案透传 body.message");
  assert.ok(mounted.mounted.text.includes("重试"), "错误态必须提供重试");
});

test("S4 · 行投影两次挂载深相等（同一 fixture 必须逐字节一致）", async () => {
  const first = await mountPanel();
  const second = await mountPanel();
  const a = stableTree(first.mounted.tree);
  const b = stableTree(second.mounted.tree);
  const diffs = deepDiff(a, b);
  assert.deepEqual(diffs.map((item) => item.path + " => " + JSON.stringify(item.left) + " vs " + JSON.stringify(item.right)), [], "两次挂载不得有任何差异");
  assert.deepEqual(a, b, "两次挂载必须深相等（含键序）");
  assert.equal(treeEqual(first.mounted.tree, second.mounted.tree), true);
  assert.deepEqual(rootKeys(first.mounted.tree), rootKeys(second.mounted.tree));
});

test("S4 · 根子节点键稳定：非空、两次渲染同序同集", async () => {
  const mounted = await mountPanel();
  const keysBefore = rootKeys(mounted.mounted.tree);
  assert.ok(keysBefore.length > 0, "根节点必须有子节点");
  const again = mounted.mounted.rerender();
  assert.deepEqual(rootKeys(again.tree), keysBefore);
  assert.equal(treeEqual(again.tree, mounted.mounted.tree), true);
});

test("S4 · 确定性探针是灵敏的：注入随机值必须判不等（反向自检）", async () => {
  const { react, createRenderer } = createReact();
  const h = react.createElement;
  const Chaos = () => h("div", { className: "chaos" }, String(Math.random()));
  const mounted = createRenderer().mount(h(Chaos));
  const before = stableTree(mounted.tree);
  const after = stableTree(mounted.rerender().tree);
  assert.notDeepEqual(before, after, "随机内容必须让确定性判据变红");
});

/* ── 4. 假传输：6 类失败 + 成功 ────────────────────────────────────────── */

test("S4 · 假传输覆盖 timeout / aborted / network / http / protocol / auth", async () => {
  const transport = createFakeTransport({
    "/timeout": { failure: "timeout", detail: 800 },
    "/aborted": { failure: "aborted" },
    "/network": { failure: "network" },
    "/http": { status: 500, body: { message: "服务端 500" } },
    "/protocol": { status: 200, bodyText: "<html>不是 JSON</html>" },
    "/auth": { status: 401, body: { error: "unauthorized" } },
    "/ok": { body: { hello: "world" } },
  });
  const timeout = await transport.request("/timeout");
  assert.deepEqual([timeout.ok, timeout.status, timeout.body], [false, 0, null]);
  assert.match(timeout.error, /timeout|超时/i);

  const aborted = await transport.request("/aborted");
  assert.deepEqual([aborted.ok, aborted.status], [false, 0]);
  assert.match(aborted.error, /aborted|中断/i);

  const network = await transport.request("/network");
  assert.deepEqual([network.ok, network.status], [false, 0]);
  assert.match(network.error, /Failed to fetch/);

  const http = await transport.request("/http");
  assert.deepEqual([http.ok, http.status], [false, 500]);
  assert.equal(http.error, "服务端 500", "非 2xx 必须优先 body.message");

  const protocol = await transport.request("/protocol");
  assert.deepEqual([protocol.ok, protocol.status, protocol.body], [true, 200, null], "非 JSON 响应→body:null 但不判失败");

  const auth = await transport.request("/auth");
  assert.deepEqual([auth.ok, auth.status], [false, 401]);
  assert.equal(auth.error, "unauthorized");

  const ok = await transport.request("/ok");
  assert.deepEqual([ok.ok, ok.status, ok.body], [true, 200, { hello: "world" }]);
  assert.deepEqual(transport.paths(), ["/timeout", "/aborted", "/network", "/http", "/protocol", "/auth", "/ok"]);
});

test("S4 · 假传输返回深拷贝：调用方改坏响应不影响下一次", async () => {
  const transport = createFakeTransport({ "/fixture": { body: { nested: { value: 1 } } } });
  const first = await transport.request("/fixture");
  first.body.nested.value = 99;
  const second = await transport.request("/fixture");
  assert.equal(second.body.nested.value, 1);
});

/* ── 5. 草稿跨页签 ─────────────────────────────────────────────────────── */

test("S4 · 草稿仓库跨页签保存不丢未提交内容", () => {
  const storage = createDraftStorage();
  const tabA = createDraftRepo({ storage });
  const tabB = createDraftRepo({ storage });
  assert.equal(tabA.read(), null);
  const draft = { text: "未保存的 JSON 草稿", dirty: true, tab: "A" };
  tabA.write(draft);
  assert.deepEqual(tabB.read(), draft, "页签 B 必须看到 A 的未提交草稿");
  tabB.write({ text: "B 覆盖", dirty: true, tab: "B" });
  assert.deepEqual(tabA.read(), { text: "B 覆盖", dirty: true, tab: "B" });
  assert.deepEqual(Object.keys(storage.snapshot()), ["dsh-gate:draft"]);
  tabA.clear();
  assert.equal(tabB.read(), null, "清空后两个页签都读到 null");
});

/* ── 6. 默认策略模板跨端一致性（FG-7 判据） ───────────────────────────── */

test("S4 · 静态抽取 client 默认策略模板（hook 出现前唯一读取途径）", () => {
  const source = clientSource();
  const extracted = readClientDefaultTemplate({ source, hook: { present: false } });
  assert.equal(extracted.source, "static-extract");
  assert.ok(Array.isArray(extracted.span) && extracted.span[1] > extracted.span[0]);
  const template = extracted.template;
  assert.equal(template.version, 3);
  assert.deepEqual(template.defaults, { capability: 2, section: 1, skillpack: 2 });
  assert.equal(Object.keys(template.capabilities).length, 9, "空模板只写 9 个原生工具常驻");
  assert.equal(template.narrowPassThrough, 12);
  assert.deepEqual(template.protected, []);
});

test("S4 · 跨端模板比对必须抓到 0.5.7 的 6 处漂移（FG-7 先红）", () => {
  const source = clientSource();
  const client = readClientDefaultTemplate({ source, hook: { present: false } }).template;
  const server = serverDefaultTemplate();
  const compared = compareTemplates(client, server);
  assert.equal(compared.equal, false, "0.5.7 前端手抄模板与服务端权威模板必然不一致");
  const paths = compared.differences.map((item) => item.path);
  assert.deepEqual(paths, [
    "catalog.signatureSummary",
    "catalog.skillGroups",
    "freezePtcToolset",
    "mcp",
    "repeatGuard",
    "skills",
  ], "漂移必须逐键可读：" + summarizeDifferences(compared.differences).join("; "));
  assert.equal(compared.count, 6);
});

test("S4 · 模板比对器本身可靠：同值 0 差异，改一个值 1 条差异", () => {
  const server = serverDefaultTemplate();
  assert.deepEqual(compareTemplates(server, server), { equal: true, differences: [], count: 0 });
  const mutated = JSON.parse(JSON.stringify(server));
  mutated.defaults.capability = 0;
  const compared = compareTemplates(mutated, server);
  assert.equal(compared.count, 1);
  assert.equal(compared.differences[0].path, "defaults.capability");
  assert.deepEqual([compared.differences[0].left, compared.differences[0].right], [2, 0]);
  assert.deepEqual(deepDiff({ a: 1 }, { a: 1 }), []);
});

/* ── 6.x 护栏字段名锁：client 内置默认必须用服务端实名（票 10） ────────── */

/**
 * 从 client 源码里把三处内置 repeatGuard 默认对象**求值成真对象**（不是正则比字面量）。
 *
 * 三处：`emptyPolicy()` 的空策略、`toPolicy()` 的兜底、面板视图的 `guard: Object.assign(...)`。
 * 用 vm 求值而不是逐字段断言，是为了能对整份对象做 deepEqual —— 漏一个字段就直接红。
 */
function clientRepeatGuardDefaults(source) {
  const sandbox = { TIER_OFF: 0, TIER_RESIDENT: 1, TIER_ONDEMAND: 2 };
  const context = vm.createContext(sandbox);
  const grab = (pattern, label) => {
    const match = pattern.exec(source);
    assert.ok(match !== null, "client 里找不到 " + label + " 的内置 repeatGuard 默认");
    return JSON.parse(JSON.stringify(vm.runInContext("(" + match[1] + ")", context, { timeout: 1000 })));
  };
  return {
    // emptyPolicy：repeatGuard: { ... }
    emptyPolicy: grab(/repeatGuard:\s*(\{[^}]*\})/, "emptyPolicy"),
    // toPolicy 兜底：content.repeatGuard = { ... }
    toPolicy: grab(/if \(!isObject\(content\.repeatGuard\)\) content\.repeatGuard = (\{[^}]*\});/, "toPolicy"),
    // 面板视图：Object.assign({ ... }, ...)
    panelView: grab(/guard: Object\.assign\((\{[^}]*\}),/, "panelView"),
  };
}

test("S4 · client 三处内置 repeatGuard 默认整体等于服务端 fallback（漏字段/错值即红）", () => {
  // 服务端权威值：normalizeRepeatGuardConfig({}) 就是「用户什么都没配」时真正生效的那份。
  const server = normalizeRepeatGuardConfig({});
  assert.deepEqual(server, {
    enabled: false,
    windowSize: 20,
    windowThreshold: 3,
    maxRemindersPerEpisode: 2,
    // exclude 语义是「默认五项恒在 + 用户追加」：内置默认必须是这五项本身，
    // 空数组会让面板初值显示成「无排除项」，与服务端实际生效值不符。
    exclude: ["wait_agent", "todo_write", "list_agents", "job_list", "team_task_list"],
    argumentsPreviewChars: 500,
  }, "服务端 fallback 自身的取值（本断言的独立真源，不由 client 推出）");

  const defaults = clientRepeatGuardDefaults(clientSource());
  for (const [where, value] of Object.entries(defaults)) {
    // 整份 deepEqual：少一个键、多一个键、任一值不同都会红，不必逐字段维护。
    assert.deepEqual(value, server, "client「" + where + "」的内置 repeatGuard 默认必须与服务端 fallback 逐字段相同");
  }
  // 退役字段名单独再锁一次，报错信息比 deepEqual 的差异表更直白。
  for (const where of Object.keys(defaults)) {
    for (const retiredName of ["threshold", "reminders", "previewChars", "exclusions"]) {
      assert.equal(Object.hasOwn(defaults[where], retiredName), false, "client「" + where + "」仍含退役字段名 " + retiredName);
    }
  }
});

test("S4 · client 护栏表单的字段名与草稿键 = 服务端实名", () => {
  const source = clientSource();
  for (const key of ["windowThreshold", "maxRemindersPerEpisode", "argumentsPreviewChars", "exclude"]) {
    assert.ok(source.includes('"' + key + '"'), "client 护栏表单缺少服务端实名「" + key + "」");
  }
  assert.ok(source.includes('keys.guard("exclude")'), "排除名单的草稿键必须是 exclude（服务端实名）");
  assert.equal(source.includes('keys.guard("exclusions")'), false, "不得再用退役名 exclusions 作为草稿键");
  assert.equal(source.includes('numeric("t", "threshold"'), false, "阈值输入不得再绑退役名 threshold");
  assert.equal(source.includes('numeric("r", "reminders"'), false, "提醒数输入不得再绑退役名 reminders");
  assert.equal(source.includes('numeric("p", "previewChars"'), false, "预览字符输入不得再绑退役名 previewChars");
});

/* ── 7. 删分支必红：反向契约的故障注入 ─────────────────────────────────── */

test("S4 · 删分支必红：给生产态多挂一个内部导出键，反向契约必须判红", () => {
  const source = clientSource();
  const mutated = applyMutations(source, [{
    label: "生产态漏出内部调试面",
    find: "    return module.exports;\n  },\n});",
    replace: "    exports.debug = {};\n    return module.exports;\n  },\n});",
  }]);
  const { react } = createReact();
  const loaded = loadClient({ source: mutated.text, sandbox: createSandbox({ react }) });
  const surface = inspectProductionSurface(loaded);
  assert.equal(surface.ok, false);
  assert.deepEqual(surface.keys, ["apply", "debug", "inject"]);
  assert.deepEqual(surface.problems.map((item) => item.code), ["EXPORT_KEYS"]);
});

test("S4 · 删分支必红：client 里偷 require 白名单外的模块必须被拒", () => {
  const source = clientSource();
  const mutated = applyMutations(source, [{
    label: "偷偷 require node:fs",
    find: '    const react = require("react");',
    replace: '    const react = require("react");\n    void require("node:fs");',
  }]);
  const { react } = createReact();
  assert.throws(
    () => loadClient({ source: mutated.text, sandbox: createSandbox({ react }) }),
    (error) => error.code === "MODULE_NOT_ALLOWED" && error.message.includes("node:fs"),
  );
});