/**
 * 宿主适配层（D14）—— 所有「只有宿主知道」的读取与派发都收在这一层。
 *
 * 领域层（decide / naming / planner / capabilities / skills 的纯函数部分）不得出现宿主私有形状：
 * 事件派发参数形态、会话表面结构、内部派发通道只允许出现在这里。
 * 运行时层（gate / planner 的装配侧）只通过本接口问宿主。
 *
 * 三条硬约束（alpha.4 口径；0.10.0 起只支持这一个基线，契约漂移当场炸出来并点名，绝不静默降级）：
 *  1) 能力探测（has）只探测一次并缓存（成功与失败都缓存），退化告警每项只发一次；
 *  2) 四项**必需契约**缺失即显式失败：工具视图读法（tools.registrations + tools.names，
 *     由 readToolView 重建）、loader.entries、
 *     会话表面（见 tail.js 的 session.surface.nodes 与 session.eventAt）。
 *     alpha.4 已删除 tools.view 与 tools.selectExecutor；其余可选读取（preset 租约等）仍可返回 undefined；
 *  3) 执行器判定**刻意 fail-open**：由 tools.getAll 根注册表的条目数推断，读不出就判 unknown，绝不猜。
 *     理由：无可用根是正常运行态（PTC 根未挂载、native 根未装都会这样），不是契约漂移；
 *     把它当契约错会让插件在合法宿主上启动即退场。故 tools.getAll **不是**必需契约。
 */
import { resolveService, serviceHas } from "./services.js";

/** PTC 根注册表的唯一工具名（alpha.4 保留、且禁止注册同名）。 */
export const RUN_CODE_TOOL_NAME = "run_code";

/**
 * 必需契约失败（票 05）：带契约项名，调用方与日志都能直接看出缺的是哪一项。
 * 只用于「宿主承诺过、目标版本上必有」的读取；可选能力仍然返回 undefined。
 * 提升到模块级：readToolView 是不依赖插件实例的纯函数导出，也要用同一套文案与 error 形状。
 */
const contractError = (item, detail, cause) => {
  // 文案只描述**宿主**版本：本仓库的 0.10.0 是 dsh-gate 自己的版本号，混进来会让用户以为
  // 「DSH 要升到 0.10.0」，两端各该升到哪个版本就说不清了。
  const message = "dsh-gate: 宿主契约缺失 — " + item + "（" + detail + "）。本插件只支持宿主 DSH 0.2.3-alpha.4（dsh-tools 0.2.3-alpha.4）这一条基线，"
    + "不再静默降级：缺这一项时工具视图/执行器判据/loader 的读取没有可信结果。";
  const error = new Error(message);
  error.name = "HostContractError";
  error.contractItem = item;
  if (cause !== undefined) error.cause = cause;
  return error;
};

/**
 * 宿主「重复工具调用提醒」的来源标记（票 10 · 路径 A）。
 *
 * 宿主 @deepseek-ai/dsh-repeat-tool-reminder 在 tools/post-execute 的下游折返处把提醒
 * prepend 到 `downstream.additionalContexts`（与 gate 自己的提醒同事件同数组），
 * 条目形状为 `{ role: "user", source: { kind: "repeat-tool-reminder" }, content: [...] }`。
 *
 * 这个字符串是**宿主私有形状**：只允许出现在本文件。领域层（guardrail.js）只看到
 * `isHostRepeatReminder(entry, contexts)` 这个布尔判定，不得再写死 kind 字面量。
 */
const HOST_REPEAT_REMINDER_KIND = "repeat-tool-reminder";

/**
 * 探测账：**整进程只探一次**（成功失败都缓存），热路径不再重复探测 —— 否则同一会话内
 * 可能出现「前几条按可写处理、后几条按不可写处理」的自相矛盾判定。
 *
 * 探测对象是下游上下文数组**本身**（存在 + 可写），而不是「宿主是否有那个插件」：
 * 后者在插件侧无法确知，猜错代价是误删上下文。所以能力未知时按 fail-open 放行，
 * 判定完全交给逐条的形状识别。
 */
let contextSurface;
let contextProbes = 0;

/**
 * 探测下游上下文数组是否可安全重写（只探一次并缓存）。
 * `sample` 缺失时不算一次探测：没有样本就没有依据，不缓存任何结论（避免一次
 * 「本轮没有上下文」的调用把去重能力永久判死）。
 */
function probeContextSurface(sample) {
  if (sample === undefined || sample === null) return false;
  if (contextSurface === undefined) {
    contextProbes += 1;
    contextSurface = Array.isArray(sample) && Object.isFrozen(sample) !== true;
  }
  return contextSurface;
}

/** 探测次数（测试与诊断用；热路径不得让它增长）。 */
export const contextSurfaceProbeCount = () => contextProbes;

/** 测试用：重置探测缓存（只影响本模块的探测账）。 */
export const resetContextSurfaceProbe = () => {
  contextProbes = 0;
  contextSurface = undefined;
};

/**
 * 这条 additionalContexts 条目是不是**宿主注入的重复提醒**？
 *
 * 判定结果（不是宿主形状）交给领域层：guardrail 只问「要不要按重复提醒处理」，
 * 不认得任何宿主 kind 字面量。
 *
 * fail-open 口径：探测结果未知/不可写、kind 缺失、kind 取值认不出、条目形状不符
 * —— 一律返回 false（原样放行）。宁可漏去重（双提醒），也绝不误删上下文。
 *
 * @param {any} entry downstream.additionalContexts 的一项
 * @param {any} [contexts] 本次下游的 additionalContexts（首次调用时作为探测样本）
 * @returns {boolean}
 */
export function isHostRepeatReminder(entry, contexts) {
  try {
    if (probeContextSurface(contexts) !== true) return false;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return false;
    const source = entry.source;
    if (source === null || typeof source !== "object" || Array.isArray(source)) return false;
    return source.kind === HOST_REPEAT_REMINDER_KIND;
  } catch {
    return false;
  }
}

/**
 * 从 alpha.4 的 tools 服务重建工具视图（纯函数，不依赖插件 ctx；mcp.js / index.js 也用这一份读法）。
 *
 * alpha.4 删掉了 tools.view，但 dist 上这些是普通可读成员（TS private 只是类型层）：
 *  - tools.registrations.getAll(scope) → 受 restriction 过滤后的可见定义数组（= 旧 view.visible）；
 *  - tools.names(scope) → { restrictable, known }（= 旧 view.restrictableNames / knownNames）。
 *
 * 防御两条真机坑：
 *  - 同名出现**不同定义对象** = 宿主歧义（旧 view 会静默取其一），当场抛契约错；
 *  - names 的 restrictable/known 不是 Set = 契约漂移，同样抛，绝不退化成空集合。
 *
 * registrations.getAll 自身抛出的运行时错误（如无可用根时的 ToolRegistryUnavailableError）
 * 原样上抛：那是真实运行态，不是契约漂移，由调用方按语义处理，而不是当成契约缺失。
 *
 * @param {object} tools alpha.4 的 tools 服务
 * @param {object} [scope] agent scope（undefined = 全局层）
 * @returns {{visible: Map<string, object>, restrictableNames: Set<string>, knownNames: Set<string>}}
 */
export function readToolView(tools, scope) {
  if (tools === undefined || tools === null) throw contractError("tools.registrations", "宿主没有 tools 服务");
  const registrations = tools.registrations;
  if (registrations === undefined || registrations === null || typeof registrations.getAll !== "function") {
    throw contractError("tools.registrations.getAll", "tools 上没有 registrations.getAll 读法（alpha.4 应有）");
  }
  if (typeof tools.names !== "function") {
    throw contractError("tools.names", "tools 上没有 names 读法（alpha.4 应有）");
  }
  let definitions = registrations.getAll(scope);
  if (Array.isArray(definitions) !== true) {
    throw contractError("tools.registrations.getAll", "返回不是数组：" + String(definitions));
  }
  const visible = new Map();
  for (const definition of definitions) {
    const name = definition !== undefined && definition !== null ? definition.name : undefined;
    if (typeof name !== "string" || name.length === 0) {
      throw contractError("tools.registrations.getAll", "出现没有名字的定义项");
    }
    const existing = visible.get(name);
    if (existing !== undefined && existing !== definition) {
      throw contractError("tools.registrations.getAll", "同名工具出现不同定义对象（宿主歧义）：" + name);
    }
    visible.set(name, definition);
  }
  let scoped;
  try {
    scoped = tools.names(scope);
  } catch (error) {
    throw contractError("tools.names", "读取时抛错：" + String((error && error.message) || error), error);
  }
  if (scoped === undefined || scoped === null) {
    throw contractError("tools.names", "返回空结果");
  }
  const restrictable = scoped.restrictable;
  const known = scoped.known;
  if (restrictable instanceof Set !== true || known instanceof Set !== true) {
    throw contractError("tools.names", "restrictable/known 不是 Set");
  }
  return { visible, restrictableNames: restrictable, knownNames: known };
}

/**
 * 建一个适配器。同一插件实例一个：能力探测缓存与告警去重都挂在实例上。
 *
 * @param {object} ctx 插件 ctx
 * @param {{logger?:object}} [options]
 * @returns {object}
 */
export function createHostAdapter(ctx, options) {
  const opts = options !== null && typeof options === "object" ? options : {};
  const logger = opts.logger;
  /** 能力探测缓存：键 = 服务名[.方法]，值 = 布尔。 */
  const probed = new Map();
  /** 告警去重（每项只发一次）。 */
  const warned = new Set();

  const warnOnce = (code, message) => {
    if (warned.has(code)) return;
    warned.add(code);
    try {
      if (logger && typeof logger.warn === "function") logger.warn("dsh-gate adapter: " + message);
    } catch { /* 日志失败不影响适配结果 */ }
  };

  /** 错误的可读文本：Error 取 message，非 Error 成员按值转字符串。 */
  const messageOf = (error) => {
    if (error === null || error === undefined) return String(error);
    const message = error.message;
    if (typeof message === "string" && message !== "") return message;
    return String(error);
  };

  /**
   * 认出 alpha.4 的 `AggregateError`：`ctx.emit` 跑完全部监听者后把同步错误聚合抛出。
   *
   * 按 `instanceof` + `name/errors` 双判据认：跨 realm（宿主 dist 与插件各持一份 Error 构造器）
   * 时 `instanceof` 会假阴性，只有名称/结构还在；`errors` 为空数组时没有逐监听器信息可用，
   * 返回 undefined 由调用方退回单条 message（不冒充逐监听器归因，也不记成「零失败」）。
   *
   * @returns {any[]|undefined} 逐监听器错误成员；认不出或空数组返回 undefined
   */
  const aggregateErrorsOf = (error) => {
    if (error === null || error === undefined || typeof error !== "object") return undefined;
    if (error instanceof AggregateError !== true && error.name !== "AggregateError") return undefined;
    const members = error.errors;
    if (Array.isArray(members) !== true || members.length === 0) return undefined;
    return members;
  };

  /** 宿主服务（缺失返回 undefined）。 */
  const service = (name) => resolveService(ctx, name);

  /** 工具面：官方读法是 ctx.get("tools")，cordis 也允许直接挂在 ctx.tools 上（两条都认）。 */
  const toolService = () => service("tools") || (ctx !== null && ctx !== undefined ? ctx.tools : undefined);

  /** loader 面：同上。 */
  const loaderService = () => service("loader") || (ctx !== null && ctx !== undefined ? ctx.loader : undefined);

  /**
   * 能力探测：服务是否存在、是否带某方法。**只探测一次**（成功/失败都缓存）。
   * @param {string} name 服务名
   * @param {string} [method] 方法名
   */
  const has = (name, method) => {
    const key = method === undefined ? String(name) : String(name) + "." + String(method);
    if (probed.has(key)) return probed.get(key);
    let ok = false;
    try { ok = serviceHas(ctx, name, method); } catch { ok = false; }
    probed.set(key, ok);
    if (ok === false) warnOnce(key, "宿主能力缺失：" + key + "（相应功能降级，只提示这一次）");
    return ok;
  };

  const reasonOf = (error) => String((error && error.message) || error);

  /** agent 的完整工具视图（global + 祖先层）；**必需契约**，读不到就抛（读法见 readToolView）。 */
  const toolView = (agent) => {
    const tools = toolService();
    return readToolView(tools, agent);
  };

  /** 注册过的名字（restriction 不影响）；readToolView 已保证是原生 Set，这里直取。 */
  const knownNames = (agent) => toolView(agent).knownNames;

  /** 可见名字（受 restriction 影响）；由重建的视图取键，与 knownNames 同源同契约。 */
  const visibleNames = (agent) => new Set(toolView(agent).visible.keys());

  /**
   * 单个工具定义 —— 转发 pipeline 的 source.get 唯一出口。
   * 三种结果必须分清，不能都塌成 undefined：
   *  - **未注册**（名字不在注册面）⇒ undefined，这是合法语义，管线据此报 UNKNOWN_TOOL；
   *  - **契约缺失**（没有 tools 服务 / 没有 registrations.get）⇒ 抛 contractError；
   *  - **读取抛错**（绑定未就绪等真实运行态）⇒ 原样上抛，不伪装成「未注册」。
   * 塌成 undefined 的代价：契约错会被下游翻译成「当前对该 agent 不可见/未注册」，
   * 于是把宿主问题当成策略问题去查。
   */
  const toolDefinition = (agent, name) => {
    const tools = toolService();
    if (tools === undefined || tools === null) throw contractError("tools.registrations.get", "宿主没有 tools 服务");
    if (tools.registrations === undefined || tools.registrations === null
      || typeof tools.registrations.get !== "function") {
      throw contractError("tools.registrations.get", "tools 上没有 registrations.get 读法（alpha.4 应有）");
    }
    return tools.registrations.get(name, agent);
  };

  /**
   * 执行器判定（PTC / native / unknown），alpha.4 判据：**根注册表条目数**。
   * alpha.4 删掉了 selectExecutor 与执行器对象，PTC 根只含 run_code 一条，native 根是普通
   * 注册表；无可用根抛 ToolRegistryUnavailableError。判不出来就 fail-open（unknown），绝不猜。
   */
  const detectExecutor = (agent) => {
    const tools = toolService();
    if (tools === undefined || tools === null || typeof tools.getAll !== "function") {
      return { kind: "unknown", reason: "no-root" };
    }
    let entries;
    try {
      entries = tools.getAll(agent);
    } catch {
      // ToolRegistryUnavailableError（TOOL_REGISTRY_UNAVAILABLE）等一律归 unknown。
      return { kind: "unknown", reason: "no-root" };
    }
    if (Array.isArray(entries) !== true) return { kind: "unknown", reason: "no-root" };
    if (entries.length === 0) return { kind: "unknown", reason: "empty-root" };
    if (entries.length === 1 && entries[0] && entries[0].name === RUN_CODE_TOOL_NAME) {
      return { kind: "ptc", reason: "root-entries" };
    }
    if (entries.length > 1) return { kind: "native", reason: "root-entries" };
    // 恰好一条但不是 run_code：形状不认识，fail-open。
    return { kind: "unknown", reason: "unrecognized-root" };
  };

  /**
   * 隔离派发：cordis 的 emit 是 dispatch().map(cb => cb(...args))，一个监听者抛错会中断后面所有
   * 监听者。这里改走 per-listener 通道，串行调用、各自 try/catch。宿主没有该通道时退回 emit。
   *
   * @returns {{mode:"isolated"|"emit"|"none", listeners:number, delivered:number, failed:string[]}}
   */
  const dispatchIsolated = (event, args) => {
    const info = { mode: "none", listeners: 0, delivered: 0, failed: [] };
    const events = ctx !== null && ctx !== undefined ? ctx.events : undefined;
    let callbacks;
    if (events !== undefined && events !== null && typeof events.dispatch === "function") {
      try {
        callbacks = events.dispatch("emit", [event, ...args]);
      } catch (error) {
        info.failed.push("dispatch: " + String((error && error.message) || error));
      }
    }
    // C45：派发返回**空数组**就是「当前零监听者」—— 不能退回 ctx.emit 再伪造一个
    // delivered=1/listeners=1（那会让激活回执永远说「送到了」，真机却没人收）。
    if (Array.isArray(callbacks)) {
      info.mode = "isolated";
      info.listeners = callbacks.length;
      for (const callback of callbacks) {
        try {
          callback(...args);
          info.delivered += 1;
        } catch (error) {
          info.failed.push(String((error && error.message) || error));
        }
      }
      return info;
    }
    if (typeof ctx.emit !== "function") return info;
    info.mode = "emit";
    try {
      ctx.emit(event, ...args);
      info.delivered = 1;
      info.listeners = 1;
      return info;
    } catch (error) {
      // alpha.4 起 `ctx.emit` 不再「遇抛错即中断」：它跑完全部监听者，再把同步错误聚合成一条
      // AggregateError 抛出。这里若仍只取 `error.message`，N 个监听者失败会塌成 1 条、且只剩
      // 宿主的套话（"one or more listeners ... failed"），排障时分不出是谁炸的。
      // 所以：逐成员记 failed（`error[i]` 前缀保住归因与顺序），listeners 取「至少这么多位出过手」
      // 的下界；成功投递数宿主聚合后不再报告，记 0 —— 宁可少报，绝不虚报「已送达」。
      const members = aggregateErrorsOf(error);
      if (members !== undefined) {
        members.forEach((member, index) => {
          info.failed.push("error[" + index + "]: " + messageOf(member));
        });
        info.delivered = 0;
        info.listeners = info.failed.length;
        return info;
      }
      // 非聚合错误（旧宿主，或聚合里没有逐监听器信息）：保持原口径——一条 message。
      info.failed.push(messageOf(error));
      // 至少这一位监听者真实存在（否则不会抛），listeners 不能记 0 而 failed 记 1。
      info.listeners = info.delivered + info.failed.length;
      return info;
    }
  };

  /**
   * 取派发用的 scope 载体（waterfall 的 thisArg）。
   *
   * 真实宿主的载体由 @deepseek-ai/dsh-scope 的 `scopeTarget(base, key)` 铸造，而
   * 纬（scope 键 → 祖先链）存在该包的私有 WeakMap 里 —— 闸门**不能**自己造一个等价物，
   * 也不能 import 那个包（本插件只声明 dsh-tools 一个 peer，多一个包解析不到就整插件加载失败）。
   * 所以这里只认宿主**已经交给我们的**载体，找不到就不带载体派发：
   *  1) 调用方显式给（options.carrier / options.scopeTarget）；
   *  2) agent 自己身上带（宿主将来把载体挂到 agent 上时自动生效）；
   *  3) 宿主 ctx 上有 scopeTarget 辅助函数时现算。
   * 都没有 ⇒ undefined，与 dispatchIsolated 今天的口径一致（不带载体 = 不过滤监听者）。
   */
  const scopeCarrierOf = (agent, options) => {
    const opts = options !== null && typeof options === "object" ? options : {};
    const given = opts.carrier;
    if (given !== undefined && given !== null && typeof given === "object") return given;
    const carried = agent !== null && agent !== undefined ? agent.carrier : undefined;
    if (carried !== undefined && carried !== null && typeof carried === "object") return carried;
    const helper = typeof opts.scopeTarget === "function" ? opts.scopeTarget : undefined;
    if (helper !== undefined) {
      try {
        const built = agent === undefined || agent === null ? helper() : helper(agent);
        return built !== undefined && built !== null && typeof built === "object" ? built : undefined;
      } catch { return undefined; }
    }
    return undefined;
  };

  /**
   * **瀑布**隔离派发（A1 兼发的 post-execute 通道）—— 与 dispatchIsolated 是两件事：
   * 那个只做 emit（无返回值、无末参 next），这个按宿主的 waterfall 语义注入 `next`。
   *
   * 为什么不能塞进 dispatchIsolated：`tools/post-execute` 的监听者签名是
   * `(exec, result, next)`，next 缺失就是 TypeError（第三方懒加载插件的激活门正是这样写的：
   * `const decision = await next()` 然后才注册工具）。emit 通道永远给不出 next。
   *
   * 三条纪律：
   *  1) **per-listener 异常隔离**：一个监听者抛错只进 failed，后面的监听者照常收到
   *     （真实 cordis 的 waterfall 是串联上抛，会把后面那家饿死 —— 0.5.4 的老坑）；
   *  2) **next 语义保真**：每个监听者的 next 指向链上下一位，最内层 next 返回
   *     `acceptValue ?? { kind: "accept" }`（宿主 post-execute 的默认决策）；
   *  3) **重复调用 next 当场抛错**（比 cordis 更严）：宿主自己只会 shift 下一位，
   *     重复 next 等于把下游监听者跑两遍、副作用翻倍（插件据此注册工具、记账）。
   *     宁可让这一位失败并进 failed，也不让同一条链被静默执行两次。
   *
   * 回执：`{ mode, listeners, delivered, failed }`
   *  - mode "isolated"：逐个枚举回调（宿主有 events.dispatch）；
   *  - mode "waterfall"：只能整条链调用一次（没有 per-listener 通道）→ 整链算 1 个投递单位；
   *  - mode "none"：宿主两条通道都没有。
   *
   * @param {string} event 事件名（如 "tools/post-execute"）
   * @param {any[]} args 监听者参数（**不含** next —— 由本函数注入）
   * @param {{agent?:object, acceptValue?:any, carrier?:object, scopeTarget?:Function}} [options]
   * @returns {Promise<{mode:"isolated"|"waterfall"|"none", listeners:number, delivered:number, failed:string[]}>}
   */
  const dispatchWaterfallIsolated = async (event, args, options) => {
    const opts = options !== null && typeof options === "object" ? options : {};
    const acceptValue = opts.acceptValue === undefined ? { kind: "accept" } : opts.acceptValue;
    const inner = () => Promise.resolve(acceptValue);
    const list = Array.isArray(args) ? args : [];
    const info = { mode: "none", listeners: 0, delivered: 0, failed: [] };
    const carrier = scopeCarrierOf(opts.agent, opts);
    const events = ctx !== null && ctx !== undefined ? ctx.events : undefined;
    let callbacks;
    if (events !== undefined && events !== null && typeof events.dispatch === "function") {
      try {
        // 与 cordis 同：args 的第一位是 thisArg（载体），第二位是事件名，末位（宿主的 inner）不会被 dispatch 使用。
        const channelArgs = carrier === undefined ? [event, ...list, inner] : [carrier, event, ...list, inner];
        callbacks = events.dispatch("waterfall", channelArgs);
      } catch (error) {
        info.failed.push("dispatch: " + String((error && error.message) || error));
      }
    }
    if (Array.isArray(callbacks)) {
      info.mode = "isolated";
      info.listeners = callbacks.length;
      /** 串行组合：第 i 位的 next 走到第 i+1 位；最内层给 acceptValue。 */
      const runAt = async (index) => {
        const callback = callbacks[index];
        if (callback === undefined) return inner();
        let called = false;
        let chain;
        const next = () => {
          if (called === true) throw new Error("next() called multiple times (gate: 同一监听者只允许委派一次)");
          called = true;
          chain = runAt(index + 1);
          return chain;
        };
        try {
          const decision = await callback(...list, next);
          info.delivered += 1;
          return decision;
        } catch (error) {
          info.failed.push(String((error && error.message) || error));
          // 已经委派过：下游结果才是这条链的真实决策，原样交回（下游自己的失败已各自记账）。
          if (chain !== undefined) {
            try { return await chain; } catch { /* 下游异常不会穿到这里（每层都吞），兜底继续 */ }
            return inner();
          }
          // 没委派就抛错：隔离语义 —— 后面的监听者照常收到，绝不饿死。
          return runAt(index + 1);
        }
      };
      return runAt(0).then(() => info);
    }
    if (typeof ctx.waterfall !== "function") return info;
    info.mode = "waterfall";
    // 无法逐个枚举：整条链算一个投递单位（回执里 listeners/delivered 同为 1 表示「跑过一次」）。
    info.listeners = 1;
    try {
      const channelArgs = carrier === undefined ? [event, ...list, inner] : [carrier, event, ...list, inner];
      await ctx.waterfall(...channelArgs);
      info.delivered = 1;
    } catch (error) {
      info.failed.push(String((error && error.message) || error));
    }
    return info;
  };

  /** 确定性用户消息：同一份输入永远同一份消息对象（无时间戳、无自增 id）。 */
  const userMessage = (text, source) => {
    const content = typeof text === "string" ? text : String(text === undefined || text === null ? "" : text);
    const message = { role: "user", content: [{ type: "text", text: content }] };
    if (source !== undefined) message.source = source;
    return message;
  };

  /** 子代理判定：只认宿主给的标记，不猜。 */
  const isSubagent = (agent) => {
    if (agent === null || agent === undefined) return false;
    try {
      return agent.parent !== undefined && agent.parent !== null;
    } catch { return false; }
  };

  /** loader 条目（生成器/数组都认）；**必需契约**，缺服务/读失败都抛错（票 05）。 */
  const loaderEntries = () => {
    const loader = loaderService();
    if (loader === undefined || loader === null) throw contractError("loader.entries", "宿主没有 loader 服务");
    if (typeof loader.entries !== "function") throw contractError("loader.entries", "loader 上没有 entries 方法");
    let rows;
    try {
      rows = loader.entries();
    } catch (error) {
      throw contractError("loader.entries", "读取时抛错：" + reasonOf(error), error);
    }
    if (rows === undefined || rows === null) throw contractError("loader.entries", "返回空表（不是可迭代集合）");
    try {
      return Array.from(rows);
    } catch (error) {
      throw contractError("loader.entries", "返回的条目不可迭代：" + reasonOf(error), error);
    }
  };

  /** preset 租约：拿默认 preset 的 standing scope；服务缺失返回 undefined。 */
  const acquirePresetScope = async (preset) => {
    if (!has("agentPresets", "acquireScope")) return undefined;
    try {
      const presets = service("agentPresets");
      return await presets.acquireScope(preset);
    } catch { return undefined; }
  };

  return {
    service,
    has,
    warnOnce,
    toolView,
    knownNames,
    visibleNames,
    toolDefinition,
    detectExecutor,
    dispatchIsolated,
    dispatchWaterfallIsolated,
    userMessage,
    isSubagent,
    loaderEntries,
    acquirePresetScope,
    /** 探测缓存规模（测试与诊断用）。 */
    probeSize: () => probed.size,
  };
}