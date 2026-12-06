/**
 * D14：所有「只有宿主知道」的读取都走这一层。
 * 本测试用假宿主锁定四件事（基线 dsh-tools 0.2.3-alpha.4）：能力探测只一次、
 * 工具视图必需的 registrations / names 读法缺失即抛错（票 05）、执行器判据改由根注册表条目推断、
 * 派发隔离且不吞监听者。
 */
import assert from "node:assert/strict";
import {
  RUN_CODE_TOOL_NAME,
  createHostAdapter,
  readToolView,
} from "../lib/host-adapter.js";

const results = [];
const pending = [];
const check = (label, fn) => {
  try { fn(); results.push({ ok: true, label }); }
  catch (error) { results.push({ ok: false, label, error }); }
};
/** 异步用例：收集到 pending，最后统一 await（瀑布派发本来就是 async）。 */
const acheck = (label, fn) => { pending.push({ label, fn }); };

function logger() {
  const lines = [];
  return { lines, warn: (text) => lines.push(String(text)) };
}

/**
 * alpha.4 形状的最小 tools 服务：registrations.getAll/get、names、根 getAll。
 * 只给这几张面 —— 旧宿主上的 view / selectExecutor 故意不给，读它们会当场抛契约错。
 */
function fakeTools(spec) {
  const source = spec || {};
  // 每个面都必须暴露成函数（alpha.4 的服务方法是函数）；给的是值或函数都能吃。
  const value = (key, fallback) => {
    const raw = source[key] === undefined ? fallback : source[key];
    return typeof raw === "function" ? raw : () => raw;
  };
  return {
    registrations: {
      getAll: value("visible", []),
      get: value("get", undefined),
    },
    names: value("names", { restrictable: new Set(), known: new Set() }),
    getAll: value("root", []),
  };
}

function fakeCtx(overrides) {
  return Object.assign({
    get: () => undefined,
    tools: undefined,
    loader: undefined,
    events: undefined,
  }, overrides || {});
}

check("能力探测只一次：成功与失败都缓存，缺能力告警一次", () => {
  let calls = 0;
  const ctx = fakeCtx({
    get: (name) => {
      calls += 1;
      return name === "tools"
        ? fakeTools({ visible: [{ name: "read" }], names: { restrictable: new Set(["read"]), known: new Set(["read"]) } })
        : undefined;
    },
  });
  const log = logger();
  const adapter = createHostAdapter(ctx, { logger: log });
  assert.equal(adapter.has("tools"), true);
  assert.equal(adapter.has("tools"), true);
  assert.equal(adapter.has("tools"), true);
  assert.equal(calls, 1, "第二次起读缓存");
  assert.equal(adapter.has("agentPresets", "acquireScope"), false);
  assert.equal(adapter.has("agentPresets", "acquireScope"), false);
  assert.equal(adapter.probeSize(), 2);
  assert.equal(log.lines.length, 1, "缺能力只告警一次");
  assert.match(log.lines[0], /agentPresets\.acquireScope/);
});

check("工具视图两条读法：ctx.get('tools') 优先、ctx.tools 兜底，由 registrations/names 重建", () => {
  const viaGet = createHostAdapter(fakeCtx({
    get: () => fakeTools({
      visible: [{ name: "read" }],
      names: { restrictable: new Set(["read", "pwsh"]), known: new Set(["read", "pwsh"]) },
    }),
  }));
  assert.deepEqual([...viaGet.knownNames(undefined)].sort(), ["pwsh", "read"], "known 直取 names()");
  assert.deepEqual([...viaGet.visibleNames(undefined)], ["read"], "visible 来自 registrations.getAll");

  const viaCtx = createHostAdapter(fakeCtx({
    tools: fakeTools({ visible: [{ name: "todo_write" }], names: { restrictable: new Set(), known: new Set(["todo_write"]) } }),
  }));
  assert.deepEqual([...viaCtx.knownNames(undefined)], ["todo_write"]);
  assert.deepEqual([...viaCtx.visibleNames(undefined)], ["todo_write"]);

  // 票 05：registrations.getAll / names 是必需契约 —— 缺失、非数组、非 Set 都必须显式失败并点名。
  const broken = createHostAdapter(fakeCtx({
    tools: fakeTools({ visible: () => { throw new Error("宿主形状变了"); } }),
  }));
  // getAll 自己抛的运行时错误（如无可用根）原样上抛：那是真实运行态，不伪装成契约漂移。
  assert.throws(() => broken.toolView(undefined), /宿主形状变了/, "读取抛错必须带出原始原因");
  assert.throws(() => broken.knownNames(undefined), /宿主形状变了/);

  const noNames = createHostAdapter(fakeCtx({ tools: { registrations: { getAll: () => [] } } }));
  assert.throws(() => noNames.toolView(undefined), /tools\.names/, "缺 names 读法要点名");

  const notArray = createHostAdapter(fakeCtx({ tools: fakeTools({ visible: () => new Map([["read", {}]]) }) }));
  assert.throws(() => notArray.toolView(undefined), /tools\.registrations\.getAll.*不是数组/);

  const looseSets = createHostAdapter(fakeCtx({
    tools: fakeTools({ names: { restrictable: ["read"], known: ["read"] } }),
  }));
  assert.throws(() => looseSets.toolView(undefined), /tools\.names.*Set/, "非 Set 不得退化成空集合");

  // alpha.4 允许多定义同名出现在注册面；不同定义对象就是宿主歧义，当场抛而不是静默取其一。
  const ambiguous = createHostAdapter(fakeCtx({
    tools: fakeTools({ visible: () => [{ name: "read", id: 1 }, { name: "read", id: 2 }] }),
  }));
  assert.throws(() => ambiguous.toolView(undefined), /宿主歧义.*read/);

  assert.throws(
    () => createHostAdapter(fakeCtx({})).toolView(undefined),
    /宿主契约缺失 — tools\.registrations/,
    "没有 tools 服务同样点名必需契约项",
  );
});

check("readToolView 是纯函数：直接吃 tools 服务，不依赖插件 ctx", () => {
  const view = readToolView(fakeTools({
    visible: [{ name: "read" }, { name: "pwsh" }],
    names: { restrictable: new Set(["read"]), known: new Set(["read", "pwsh"]) },
  }), undefined);
  assert.deepEqual([...view.visible.keys()], ["read", "pwsh"]);
  assert.deepEqual([...view.restrictableNames], ["read"]);
  assert.deepEqual([...view.knownNames].sort(), ["pwsh", "read"]);
  assert.throws(() => readToolView(undefined, undefined), (error) => {
    assert.equal(error.name, "HostContractError", "必须带契约错形状，方便调用方分支");
    assert.equal(error.contractItem, "tools.registrations");
    return true;
  });
});

check("执行器判据：根注册表条目数（一条 run_code ⇒ ptc，多条 ⇒ native，其余 unknown）", () => {
  const make = (root) => createHostAdapter(fakeCtx({ tools: fakeTools({ root }) }));
  assert.deepEqual(make([{ name: RUN_CODE_TOOL_NAME }]).detectExecutor(undefined), { kind: "ptc", reason: "root-entries" });
  assert.deepEqual(
    make([{ name: "read" }, { name: "write" }]).detectExecutor(undefined),
    { kind: "native", reason: "root-entries" },
  );
  assert.deepEqual(make([]).detectExecutor(undefined), { kind: "unknown", reason: "empty-root" }, "装了根但空 ⇒ 不许猜 native");
  assert.deepEqual(
    make([{ name: "read" }]).detectExecutor(undefined),
    { kind: "unknown", reason: "unrecognized-root" },
    "恰好一条但不是 run_code：形状不认识，fail-open",
  );

  // alpha.4 删了 selectExecutor：判据只剩根注册表。无可用根（服务缺失 / 没有 getAll /
  // ToolRegistryUnavailableError）一律 unknown(no-root) —— 认不出来就不猜，也不当成契约漂移。
  assert.deepEqual(createHostAdapter(fakeCtx({})).detectExecutor(undefined), { kind: "unknown", reason: "no-root" }, "没有 tools 服务");
  assert.deepEqual(
    createHostAdapter(fakeCtx({ tools: { names: () => ({ restrictable: new Set(), known: new Set() }) } })).detectExecutor(undefined),
    { kind: "unknown", reason: "no-root" },
    "有 tools 服务但没 getAll 读法",
  );
  const unavailable = fakeTools({
    root: () => {
      const error = new Error("no tool registry available");
      error.name = "ToolRegistryUnavailableError";
      error.code = "TOOL_REGISTRY_UNAVAILABLE";
      throw error;
    },
  });
  assert.deepEqual(
    createHostAdapter(fakeCtx({ tools: unavailable })).detectExecutor(undefined),
    { kind: "unknown", reason: "no-root" },
    "ToolRegistryUnavailableError 归 unknown(no-root)",
  );
});

check("toolDefinition：三态分明 —— 未注册 undefined / 契约缺失抛点名 / 读取抛错原样上抛", () => {
  const definition = { name: "read", execute: () => "ok" };
  const adapter = createHostAdapter(fakeCtx({
    tools: fakeTools({ get: (name) => (name === "read" ? definition : undefined) }),
  }));
  assert.equal(adapter.toolDefinition(undefined, "read"), definition);
  assert.equal(adapter.toolDefinition(undefined, "nope"), undefined, "未注册是合法语义，管线据此报 UNKNOWN_TOOL");
  assert.throws(
    () => createHostAdapter(fakeCtx({})).toolDefinition(undefined, "read"),
    /tools\.registrations\.get/,
    "没有 tools 服务要点名契约项，不得塌成 undefined",
  );
  const broken = createHostAdapter(fakeCtx({
    tools: fakeTools({ get: () => { throw new Error("绑定还没就绪"); } }),
  }));
  assert.throws(
    () => broken.toolDefinition(undefined, "read"),
    /绑定还没就绪/,
    "读取抛错是真实运行态，原样上抛，不伪装成未注册",
  );
});

check("隔离派发：一个监听者抛错不影响其余，回执计数准确", () => {
  const seen = [];
  const ctx = fakeCtx({
    events: {
      dispatch: (channel, args) => {
        assert.equal(channel, "emit");
        assert.deepEqual(args, ["tools/result", { ok: true }]);
        return [
          (payload) => seen.push("a:" + JSON.stringify(payload)),
          () => { throw new Error("监听者炸了"); },
          (payload) => seen.push("c:" + JSON.stringify(payload)),
        ];
      },
    },
  });
  const info = createHostAdapter(ctx).dispatchIsolated("tools/result", [{ ok: true }]);
  assert.equal(info.mode, "isolated");
  assert.equal(info.listeners, 3);
  assert.equal(info.delivered, 2);
  assert.equal(info.failed.length, 1);
  assert.match(info.failed[0], /监听者炸了/);
  assert.deepEqual(seen, ["a:{\"ok\":true}", "c:{\"ok\":true}"], "后面的监听者照常收到");
});

/**
 * alpha.4 的 `events.dispatch` 形状：返回逐监听器包装，**调用时**才看该监听者是否已注销；
 * 瀑布通道上被注销的那位改调 next（等价于「跳过」，序号只推进一位）。
 * 旧版（4.1.0）是 `callback.bind(thisArg)`，注销后仍会被调用 —— 两者的差别正是本票要锁住的语义。
 */
function alpha4Dispatch(hooks, channel) {
  return hooks.map((hook) => (...callArgs) => {
    if (hook.removed === true) {
      if (channel === "waterfall") return callArgs[callArgs.length - 1]();
      return undefined;
    }
    return hook.callback(...callArgs);
  });
}

check("隔离派发兜底：没有 per-listener 通道时退回 ctx.emit，两条都没有就 none", () => {
  const emitted = [];
  const viaEmit = createHostAdapter(fakeCtx({ emit: (event, ...args) => emitted.push([event, ...args]) }));
  const info = viaEmit.dispatchIsolated("tools/result", ["r"]);
  assert.equal(info.mode, "emit");
  assert.equal(info.delivered, 1);
  assert.deepEqual(emitted, [["tools/result", "r"]]);

  const none = createHostAdapter(fakeCtx({})).dispatchIsolated("tools/result", []);
  assert.deepEqual(none, { mode: "none", listeners: 0, delivered: 0, failed: [] });
});

check("隔离派发兜底：ctx.emit 抛 AggregateError 时逐监听器归因，且不虚报送达", () => {
  const ctx = fakeCtx({
    emit: () => {
      // alpha.4：跑完全部监听者后把同步错误聚合抛出一条 AggregateError。
      throw new AggregateError(
        [new Error("甲方监听者炸了"), new Error("乙方监听者炸了")],
        'one or more listeners of event "tools/result" failed',
      );
    },
  });
  const info = createHostAdapter(ctx).dispatchIsolated("tools/result", ["r"]);
  assert.equal(info.mode, "emit");
  assert.equal(info.delivered, 0, "有监听者失败时不得说「整链送达」");
  assert.equal(info.listeners, 2, "至少这两位失败的监听者必须被计算在内");
  assert.equal(info.failed.length, 2, "两个失败监听者就得有两条，不得合成一条");
  assert.match(info.failed[0], /甲方监听者炸了/, "逐监听器归因：第一条");
  assert.match(info.failed[1], /乙方监听者炸了/, "逐监听器归因：第二条");
  assert.equal(
    info.failed.some((line) => /one or more listeners/.test(line)),
    false,
    "不得退化为聚合消息（那样排障时分不出是谁炸的）",
  );
  assert.equal(info.listeners, info.delivered + info.failed.length, "记账自洽：送达 + 失败 = 监听者数");

  // 跨 realm / 非 Error 成员的 AggregateError 也照同一口径（name + errors 数组识别）。
  const mixed = createHostAdapter(fakeCtx({
    emit: () => {
      const error = new Error("聚合一发");
      error.name = "AggregateError";
      error.errors = ["字符串炸了", new Error("对象炸了")];
      throw error;
    },
  })).dispatchIsolated("tools/result", []);
  assert.equal(mixed.listeners, 2);
  assert.equal(mixed.delivered, 0);
  assert.deepEqual(mixed.failed, ["error[0]: 字符串炸了", "error[1]: 对象炸了"], "非 Error 成员按值归因");

  // 普通错误（旧宿主/非聚合）保持原口径：一条 message，不冒充逐监听器归因。
  const plain = createHostAdapter(fakeCtx({
    emit: () => { throw new Error("旧宿主只抛第一条"); },
  })).dispatchIsolated("tools/result", []);
  assert.equal(plain.mode, "emit");
  assert.deepEqual(plain.failed, ["旧宿主只抛第一条"]);
  assert.equal(plain.delivered, 0);

  // AggregateError 但 errors 为空：没有逐监听器信息可用，退回 message（不得记成「零失败」）。
  const empty = createHostAdapter(fakeCtx({
    emit: () => { throw new AggregateError([], 'one or more listeners of event "tools/result" failed'); },
  })).dispatchIsolated("tools/result", []);
  assert.equal(empty.failed.length, 1);
  assert.match(empty.failed[0], /one or more listeners/);
});

acheck("瀑布派发：末参 next 注入，最内层返回 acceptValue 默认 {kind:'accept'}", async () => {
  const seen = [];
  const ctx = fakeCtx({
    events: {
      dispatch: (channel, args) => {
        assert.equal(channel, "waterfall", "瀑布必须走 waterfall 通道，不能借 emit");
        // 不带载体时 args = [event, ...payload, inner]
        assert.equal(args[0], "tools/post-execute");
        const [exec, result] = [args[1], args[2]];
        return [
          // 排在前面的一家用 await next() 拿决策（懒加载插件的激活门就是这样写的）
          async (e, r, next) => {
            seen.push("outer:" + e.name);
            const decision = await next();
            seen.push("outer-decision:" + JSON.stringify(decision));
            return decision;
          },
          (e, r, next) => {
            seen.push("inner:" + e.name + ":" + r.ok);
            return next();
          },
        ];
      },
    },
  });
  const info = await createHostAdapter(ctx).dispatchWaterfallIsolated("tools/post-execute", [{ name: "skill" }, { ok: true }]);
  assert.equal(info.mode, "isolated");
  assert.equal(info.listeners, 2);
  assert.equal(info.delivered, 2, "两位监听者都算送达（外层也真的跑完了）");
  assert.deepEqual(info.failed, []);
  assert.deepEqual(seen, [
    "outer:skill",
    "inner:skill:true",
    "outer-decision:{\"kind\":\"accept\"}",
  ], "洋葱顺序：外层先拿到内层的决策，且默认决策是 accept");
});

acheck("瀑布派发：自定义 acceptValue 作为最内层默认决策；空监听者数组不伪造送达", async () => {
  const decisions = [];
  const ctx = fakeCtx({
    events: {
      dispatch: () => [
        async (next_or_exec, maybeResult, maybeNext) => {
          const next = typeof maybeNext === "function" ? maybeNext : next_or_exec;
          decisions.push(await next());
        },
      ],
    },
  });
  const info = await createHostAdapter(ctx).dispatchWaterfallIsolated("tools/post-execute", [], {
    acceptValue: { kind: "reject", reason: "试一下" },
  });
  assert.deepEqual(decisions, [{ kind: "reject", reason: "试一下" }]);
  assert.equal(info.delivered, 1);

  const empty = await createHostAdapter(fakeCtx({
    events: { dispatch: () => [] },
  })).dispatchWaterfallIsolated("tools/post-execute", []);
  assert.equal(empty.mode, "isolated");
  assert.equal(empty.listeners, 0, "零监听者不伪造成 1");
  assert.equal(empty.delivered, 0);
});

acheck("瀑布派发：监听者抛错只进 failed，后面的监听者照常收到（不饿死）", async () => {
  const seen = [];
  const ctx = fakeCtx({
    events: {
      dispatch: () => [
        (exec) => { seen.push("a:" + exec.name); throw new Error("第一位炸了"); },
        (exec, result, next) => { seen.push("b:" + exec.name); return next(); },
      ],
    },
  });
  const info = await createHostAdapter(ctx).dispatchWaterfallIsolated("tools/post-execute", [{ name: "skill" }, { ok: true }]);
  assert.deepEqual(seen, ["a:skill", "b:skill"], "抛错的那位不能吃掉后面那家的信号");
  assert.equal(info.delivered, 1);
  assert.deepEqual(info.failed, ["第一位炸了"]);
});

acheck("瀑布派发：重复调用 next 当场抛错（比宿主严：不让下游跑两遍），只算该监听者失败", async () => {
  const ctx = fakeCtx({
    events: {
      dispatch: () => [
        async (exec, result, next) => {
          await next();
          return next();
        },
        (exec, result, next) => next(),
      ],
    },
  });
  const info = await createHostAdapter(ctx).dispatchWaterfallIsolated("tools/post-execute", [{ name: "skill" }, {}]);
  assert.equal(info.failed.length, 1, "重复 next 的那位失败");
  assert.match(info.failed[0], /next\(\) called multiple times/);
  assert.equal(info.delivered, 1, "后一位仍然送达");
});

acheck("瀑布派发：分发中途注销的监听者被跳过（与宿主 alpha.4 同语义），且不记送达", async () => {
  const seen = [];
  const hooks = [];
  const host = createHostAdapter(fakeCtx({
    events: { dispatch: (channel) => alpha4Dispatch(hooks, channel) },
  }));
  let cCount = 0;
  hooks.push(
    // 外层先注销掉后面那家，再委派 —— 宿主语义：被注销者不跑，序号只推进一位。
    { removed: false, callback: async (exec, result, next) => { seen.push("a"); hooks[1].removed = true; return next(); } },
    { removed: false, callback: (exec, result, next) => { seen.push("b"); return next(); } },
    { removed: false, callback: (exec, result, next) => { cCount += 1; seen.push("c"); return { kind: "accept", from: "c" }; } },
  );
  const info = await host.dispatchWaterfallIsolated("tools/post-execute", [{ name: "skill" }, {}]);
  assert.deepEqual(seen, ["a", "c"], "被注销的那位不得执行，后面那位必须照常跑到且只跑一次");
  assert.equal(cCount, 1, "序号只推进一位：被跳过者不得让后面那位跑两遍");
  assert.equal(info.listeners, 3, "listeners 报的是本次派发枚举到的监听者数");
  assert.deepEqual(info.failed, [], "跳过不是失败");
  // 记账上限：跳过的那位对适配层不可分辨 —— alpha.4 交给我们的包装在「已注销 → 代调 next」
  // 与「活着但立刻委派」两种情况下返回值与 next 调用次数完全相同（见用例下方注释）。
  // 因此 delivered 只能保证「不超过枚举数」，不能声称精确等于真正跑完的个数。
  assert.equal(info.delivered + info.failed.length <= info.listeners, true, "送达 + 失败不得超过枚举数");

  // 最内层注销：外层 await next() 必须拿到 acceptValue，而不是 undefined。
  const seenInner = [];
  const innerHooks = [];
  const innerHost = createHostAdapter(fakeCtx({
    events: { dispatch: (channel) => alpha4Dispatch(innerHooks, channel) },
  }));
  innerHooks.push(
    { removed: false, callback: async (exec, result, next) => { innerHooks[1].removed = true; const decision = await next(); seenInner.push(decision); return decision; } },
    { removed: false, callback: (exec, result, next) => { seenInner.push("b 不该跑"); return { kind: "reject" }; } },
  );
  const innerInfo = await innerHost.dispatchWaterfallIsolated("tools/post-execute", [{ name: "skill" }, {}], {
    acceptValue: { kind: "accept", tag: "innermost" },
  });
  assert.deepEqual(seenInner, [{ kind: "accept", tag: "innermost" }], "被跳过的内层不得顶替最内层默认决策");
  assert.equal(innerInfo.listeners, 2);
  assert.deepEqual(innerInfo.failed, [], "跳过不是失败；也不能因为「没拿到决策」就记失败");
  assert.equal(innerInfo.delivered + innerInfo.failed.length <= innerInfo.listeners, true);
});

/**
 * 为什么上一条不能断言 delivered === 2：
 * alpha.4 的 `dispatch("waterfall", …)` 返回的包装对「钩子已注销 → 改调 next」与
 * 「钩子活着但自己先调 next」给出**完全相同**的可观察信号（同样一次 next 调用、同样返回内层决策），
 * 适配层拿不到钩子的 liveness。要精确区分就得依赖宿主私有字段（hook.removed），
 * 那属于实现耦合，本票按「只断言外部可观察行为」的口径放弃该断言，改为锁住上限与顺序。
 */
acheck("瀑布派发：注销跳过与重复 next 守卫互不干扰", async () => {
  const seen = [];
  const hooks = [];
  const host = createHostAdapter(fakeCtx({
    events: { dispatch: (channel) => alpha4Dispatch(hooks, channel) },
  }));
  hooks.push(
    // 同一监听者：先注销下游，再委派一次，然后再委派一次（必须当场抛错）。
    {
      removed: false,
      callback: async (exec, result, next) => {
        hooks[1].removed = true;
        await next();
        seen.push("a-after-first-next");
        return next();
      },
    },
    { removed: false, callback: (exec, result, next) => { seen.push("b 不该跑"); return next(); } },
    { removed: false, callback: (exec, result, next) => { seen.push("c"); return { kind: "accept" }; } },
  );
  const info = await host.dispatchWaterfallIsolated("tools/post-execute", [{ name: "skill" }, {}]);
  assert.deepEqual(seen, ["c", "a-after-first-next"], "注销只跳过被注销者；尾部那次重复 next 之前的部分照常跑完");
  assert.equal(info.failed.length, 1, "只有重复 next 这一条失败");
  assert.match(info.failed[0], /next\(\) called multiple times/);
  assert.equal(info.delivered, 2, "a、c 各送达一次；被注销的 b 不计");
  assert.equal(info.listeners, 3);
});

acheck("瀑布派发：已委派的监听者抛错时回传下游决策，不把整条链当失败", async () => {
  let inner = 0;
  const ctx = fakeCtx({
    events: {
      dispatch: () => [
        async (exec, result, next) => {
          const decision = await next();
          throw new Error("我委派完才炸");
        },
        (exec, result, next) => { inner += 1; return { kind: "reject", reason: "内层说了算" }; },
      ],
    },
  });
  const info = await createHostAdapter(ctx).dispatchWaterfallIsolated("tools/post-execute", [{ name: "skill" }, {}]);
  assert.equal(inner, 1);
  assert.deepEqual(info.failed, ["我委派完才炸"], "外层自己的异常照记");
  assert.equal(info.delivered, 1, "内层确实送达");
});

acheck("瀑布派发兜底：没有 per-listener 通道就在 ctx.waterfall 上整链跑一次；两条都没有就 none", async () => {
  const calls = [];
  const viaWaterfall = createHostAdapter(fakeCtx({
    waterfall: async (...args) => { calls.push(args); return { kind: "accept" }; },
  }));
  const info = await viaWaterfall.dispatchWaterfallIsolated("tools/post-execute", [{ name: "skill" }, {}]);
  assert.equal(info.mode, "waterfall", "整链只有一次调用机会");
  assert.equal(info.listeners, 1, "枚举不出个体：整链算一个投递单位");
  assert.equal(info.delivered, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "tools/post-execute");
  assert.equal(typeof calls[0][calls[0].length - 1], "function", "末参必须是 next");

  const none = await createHostAdapter(fakeCtx({})).dispatchWaterfallIsolated("tools/post-execute", []);
  assert.deepEqual(none, { mode: "none", listeners: 0, delivered: 0, failed: [] });
});

acheck("瀑布派发：scope 载体一旦给了就必须进实参首位（宿主靠它过滤可见监听者）", async () => {
  const carrier = { Carrier: true };
  let channelArgs;
  const ctx = fakeCtx({
    events: {
      dispatch: (channel, args) => { channelArgs = args; return []; },
    },
  });
  await createHostAdapter(ctx).dispatchWaterfallIsolated("tools/post-execute", [{ name: "skill" }], { carrier });
  assert.equal(channelArgs[0], carrier, "载体会被宿主当成 thisArg");
  assert.equal(channelArgs[1], "tools/post-execute");
  assert.equal(typeof channelArgs[channelArgs.length - 1], "function", "末参依旧是 next");
});

check("确定性用户消息与子代理判定", () => {
  const adapter = createHostAdapter(fakeCtx({}));
  const first = adapter.userMessage("请确认", "gate");
  const second = adapter.userMessage("请确认", "gate");
  assert.deepEqual(first, second, "同一份输入永远同一份消息");
  assert.deepEqual(first, { role: "user", content: [{ type: "text", text: "请确认" }], source: "gate" });
  assert.equal("id" in first, false);
  assert.equal("timestamp" in first, false);
  assert.deepEqual(adapter.userMessage(undefined), { role: "user", content: [{ type: "text", text: "" }] });

  assert.equal(adapter.isSubagent({ parent: {} }), true);
  assert.equal(adapter.isSubagent({}), false);
  assert.equal(adapter.isSubagent(undefined), false);
});

check("loader 条目：生成器/数组都认，缺服务或读失败都点名 loader.entries 抛错；preset 租约缺能力返回 undefined", async () => {
  const gen = createHostAdapter(fakeCtx({ loader: { entries: function* () { yield { name: "a" }; yield { name: "b" }; } } }));
  assert.deepEqual(gen.loaderEntries(), [{ name: "a" }, { name: "b" }]);
  const arr = createHostAdapter(fakeCtx({ loader: { entries: () => [{ name: "c" }] } }));
  assert.deepEqual(arr.loaderEntries(), [{ name: "c" }]);
  // 票 05：loader.entries 是必需契约，缺服务不再当空表。
  assert.throws(() => createHostAdapter(fakeCtx({})).loaderEntries(), /loader\.entries/, "没有 loader 服务");
  assert.throws(() => createHostAdapter(fakeCtx({ loader: {} })).loaderEntries(), /loader\.entries/, "有服务没方法");
  const boom = createHostAdapter(fakeCtx({ loader: { entries: () => { throw new Error("entries 炸了"); } } }));
  assert.throws(() => boom.loaderEntries(), /loader\.entries.*entries 炸了/);

  assert.equal(await createHostAdapter(fakeCtx({})).acquirePresetScope("default"), undefined);
  const scope = { preset: "default" };
  const withPreset = createHostAdapter(fakeCtx({
    get: (name) => (name === "agentPresets" ? { acquireScope: async () => scope } : undefined),
  }));
  assert.equal(await withPreset.acquirePresetScope("default"), scope);
});

for (const item of pending) {
  try { await item.fn(); results.push({ ok: true, label: item.label }); }
  catch (error) { results.push({ ok: false, label: item.label, error }); }
}

console.log("");
for (const row of results) {
  if (row.ok) console.log("  ok    " + row.label);
  else { console.log("  FAIL  " + row.label + "  →  " + (row.error && row.error.message ? row.error.message : row.error)); process.exitCode = 1; }
}
const failed = results.filter((row) => row.ok === false).length;
console.log("");
console.log((results.length - failed) + "/" + results.length + " passed");
