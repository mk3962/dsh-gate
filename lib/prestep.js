/**
 * 技能闸门：skill 目录是 @deepseek-ai/dsh-tool-skill 在 pre-step 注入的一条 user message。
 *  - skill 工具本身被藏起来时，宿主自己就不注入目录（零成本）。
 *  - skill 工具常驻但策略要求技能按需时，这里把目录那条消息摘掉，名字交给 gate 目录列出。
 *  - 技能常驻（tier=1，默认）时也要**记录**名单：否则 UI 的技能列永远是空的，
 *    用户根本没机会把某个技能改成按需（真事故：默认设置下面板技能区一直空）。
 */

import { createGateUserMessage } from "./messages.js";
// Tail message grammar lives in lib/tail.js (single source with the coordinator).
import { isLoadedMessage, isTailMessage, messageTextOf } from "./tail.js";
import { TIER_RESIDENT } from "./policy.js";
import { defaultsOf } from "./capabilities.js";
import { resolveService } from "./server.js";

export const SKILL_CATALOG_KIND = "skill-catalog";
export const SKILL_INVOCATION_KIND = "skill-invocation";

export function isSkillCatalogMessage(message) {
  const source = message && message.source;
  if (!source || typeof source !== "object") return false;
  if (source.kind !== SKILL_CATALOG_KIND) return false;
  return source.form === undefined || source.form === "catalog";
}

/**
 * 「是不是宿主的技能目录消息」—— 只看 source.kind，不看 form/entries（工单 14）。
 * 接管后必须**无条件**摘掉全部 skill-catalog：宿主在 skill 工具不可见时仍会补发一条
 * entries=[] 的 replacement（"No skills are currently available…"，TS:956-964），
 * 只按「按需档」摘会把它漏过去，模型就会以为这一会话没有任何技能。
 */
export function isSkillCatalogLike(message) {
  const source = message && message.source;
  return Boolean(source && typeof source === "object" && source.kind === SKILL_CATALOG_KIND);
}

/**
 * 用户显式调用技能（/name）时宿主注入的正文消息（TS:913-924）。接管后正文改由 gate_load 出，
 * 这条应当摘掉，否则同一份正文会出现两次（宿主那条还不受 gate 的 off 控制）。
 */
export function isSkillInvocationMessage(message) {
  const source = message && message.source;
  return Boolean(source && typeof source === "object" && source.kind === SKILL_INVOCATION_KIND);
}

/** 这条 /name 正文是不是 gate 自己注入的（重复注入要能被自己认出来）。 */
export function isGateSkillInvocation(message) {
  const source = message && message.source;
  return Boolean(source && typeof source === "object" && source.kind === SKILL_INVOCATION_KIND && source.gate === "dsh-gate");
}

/** 用户手打 /name 的名字文法（与宿主一致：小写字母数字 + 连字符）。 */
const SLASH_NAME = /^\/([a-z0-9]+(?:-[a-z0-9]+)*)$/;

/**
 * 从本轮 claimed 的用户消息里认出「整条正文就是一个 /name」。
 * 只认整条（不是包含），避免把正文里出现的 /xxx 误当调用；gate 自己造的消息一律跳过。
 * 返回去重保序的名字数组；是否存在、叫什么档位由调用方（gate 技能表）判定。
 */
export function collectSlashInvocations(messages) {
  const names = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || message.role !== "user") continue;
    if (isSkillCatalogLike(message) || isSkillInvocationMessage(message) || isLoadedMessage(message) || isTailMessage(message)) continue;
    const text = messageTextOf(message).trim();
    const match = SLASH_NAME.exec(text);
    if (match === null) continue;
    const name = match[1];
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

/** 一条技能正文消息（与宿主同形；source.gate 是我们的标记，用来做到幂等）。 */
const makeSkillInvocationMessage = (name, text) => createGateUserMessage({
  source: { kind: SKILL_INVOCATION_KIND, name, form: "instructions", gate: "dsh-gate" },
  text,
  idPrefix: "gate-skill-invocation",
  idSeed: name + "\u0000" + text,
});

/** 从 pre-step 的消息里取出技能清单（名字 + 描述）。 */
export function collectSkillEntries(messages) {
  const skills = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!isSkillCatalogMessage(message)) continue;
    const entries = message.source && message.source.entries;
    if (!Array.isArray(entries)) continue;
    for (const item of entries) {
      if (item && typeof item.name === "string") skills.push({ name: item.name, description: item.description });
    }
  }
  return skills;
}

/**
 * 给技能清单补 provider（来源标注的唯一可信信号，docs 02 A7）。
 * 宿主只把 name/description 投影进目录消息（A8），provider 只能回查 ctx.skills.list；
 * 取不到就保持原样（来源标 unknown），绝不拿 description 猜归属。
 * 按 agent 缓存：名单没变时不重复查（每一步 pre-step 都会走到这里）。
 */
const skillProviderCache = new WeakMap();

async function withSkillProviders(ctx, agent, skills, signal) {
  if (!Array.isArray(skills) || skills.length === 0) return skills;
  const service = resolveService(ctx, "skills");
  if (service === undefined || typeof service.list !== "function") return skills;
  try {
    // D12（C42）：工作目录必须先解析、并纳入缓存键 —— 会话切到别的目录后，
    // 同名技能的 provider 可能完全不同（导入技能按 cwd 扫描），只按名字缓存会永远读到旧归属。
    const workingDirectory = resolveService(ctx, "workingDirectory");
    const cwd = workingDirectory && typeof workingDirectory.ensure === "function"
      ? await workingDirectory.ensure(agent, signal)
      : undefined;
    const key = String(cwd === undefined ? "" : cwd) + "\u0000" + skills.map((item) => item.name).join("\u0000");
    if (agent !== null && typeof agent === "object") {
      const cached = skillProviderCache.get(agent);
      if (cached !== undefined && cached.key === key) {
        return cached.skills.map((item) => ({ ...item }));
      }
    }
    const list = await service.list({ cwd, signal, scope: agent });
    const providers = new Map();
    for (const item of Array.isArray(list) ? list : []) {
      if (item && typeof item.name === "string" && typeof item.provider === "string" && item.provider.length > 0) {
        providers.set(item.name, item.provider);
      }
    }
    if (providers.size === 0) return skills;
    const enriched = skills.map((item) => (providers.has(item.name) ? { ...item, provider: providers.get(item.name) } : item));
    if (agent !== null && typeof agent === "object") skillProviderCache.set(agent, { key, skills: enriched });
    return enriched.map((item) => ({ ...item }));
  } catch {
    return skills;
  }
}

/**
 * 技能步骤（D12）：pre-step 三动作里的**第一步**。无注册的纯实现 ——
 * 单独挂载（mountSkillGate，兼容旧测试/旧接线）与有序管线（mountPreStepPipeline）共用同一份。
 */
export async function applySkillStep(state, { gate, policy }) {
    const decision = state.decision;
    const agent = state.agent;
    const signal = state.signal;
    const takeover = !(policy.skills && policy.skills.takeover === false);
    const collected = collectSkillEntries(decision.messages);
    if (takeover) {
      // 名单自己维护；宿主服务缺失时 refreshSkills 会用本轮目录消息里的 entries 兜底。
      try { await gate.refreshSkills(agent, signal, collected); } catch { /* 刷新失败不影响摘除：下一步还会再试 */ }
    } else {
      const skills = await withSkillProviders(state.ctx, agent, collected, signal);
      // 先记账：常驻、按需两种档位都要能在 UI 里看到并切换。
      if (agent !== undefined && skills.length > 0) gate.rememberSkills(agent, skills);
    }
    // 技能轴真源是 defaults.skillpack；skills.tier 只是 0.1.8 的只读别名。
    const skillTier = policy.skills && policy.skills.tier !== undefined ? policy.skills.tier : defaultsOf(policy).skillpack;
    // 层值是 policy.js 的常量，别在这里写裸 1（改了常量这一处会静默跟丢）。
    const stripAll = takeover || skillTier !== TIER_RESIDENT;
    if (!stripAll) return decision;
    // 用户 /name 显式调用：宿主注入的正文与 skill 工具是否可见无关，必须自己接过来。
    // 收集本轮所有 invocation 消息里的名字（宿主原文 + 上一步我们自己注入的都算），
    // 去重保序；然后按 gate 的技能表判档，off/shadowed 不注入，其余用 gate 渲染的正文各注入一条。
    // 幂等：每步都先全摘再按同一份名字表重注入 ⇒ 同一步重复跑、decision 已含我们的消息，都只留一条。
    const invoked = [];
    const priorGate = new Map();
    if (takeover) {
      for (const message of decision.messages) {
        if (!isSkillInvocationMessage(message)) continue;
        const name = message.source && message.source.name;
        if (typeof name !== "string" || name.length === 0) continue;
        if (!invoked.includes(name)) invoked.push(name);
        // 上一步我们自己注入的同名消息：正文没变就复用同一个对象（id 也不换），
        // 否则每步都生成新 id，前缀缓存会从这条消息处断掉。
        if (isGateSkillInvocation(message)) priorGate.set(name, message);
      }
      // P2-12（复核 2026-11-14）：导入技能宿主不认识，用户打 /导入技能名 时宿主当普通文本，
      // 于是「/name 只对宿主技能有效」——这与「接管后技能统一由 gate 管」矛盾。
      // 这里按**严格词法**兜底：本轮 claimed 的用户消息正文整体就是 /<技能名> 时，
      // 若该名字属于 gate 技能表，按同一份正文注入（渲染/判档/reason 全部复用 resolveSkill）。
      for (const name of collectSlashInvocations(decision.messages)) {
        if (!invoked.includes(name)) invoked.push(name);
      }
    }
    let removed = 0;
    const kept = [];
    for (const message of decision.messages) {
      const drop = takeover
        ? isSkillCatalogLike(message) || isSkillInvocationMessage(message)
        : isSkillCatalogMessage(message);
      if (drop) { removed += 1; continue; }
      kept.push(message);
    }
    let added = 0;
    if (takeover && invoked.length > 0) {
      for (const name of invoked) {
        let rendered;
        try { rendered = await gate.renderSkill(agent, name, signal); } catch { rendered = { ok: false }; }
        if (!rendered || rendered.ok !== true) continue;
        const prior = priorGate.get(name);
        if (prior !== undefined && messageTextOf(prior) === rendered.text) {
          kept.push(prior);
          added += 1;
          continue;
        }
        kept.push(await makeSkillInvocationMessage(rendered.name, rendered.text));
        added += 1;
      }
    }
    // 什么都没摘、也没注入（例如本轮没有任何技能消息）：原样返回，不制造一份新数组。
    if (removed === 0 && added === 0) return decision;
    return { ...decision, messages: kept };
}

/** 单动作挂载：把 action 包成一次 prepend 的 pre-step 处理器（兼容入口）。 */
function mountPreStepAction(options, action) {
  const policy = options.policy;
  return options.ctx.on("agent/pre-step", async (payload, next) => {
    const decision = await next();
    if (!decision || decision.kind !== "enter" || !Array.isArray(decision.messages)) return decision;
    if (policy.enabled === false) return decision;
    const state = {
      ctx: options.ctx,
      payload,
      agent: payload && payload.agent,
      signal: payload && payload.signal,
      decision,
    };
    const nextDecision = await action(state);
    return nextDecision === undefined ? state.decision : nextDecision;
  }, { prepend: true });
}

/**
 * 技能闸门（0.3.0 工单 14 接管版）：
 *
 *   takeover=true（默认）—— gate 是技能注入的唯一入口：
 *     · 名单自己维护（ctx.skills.list + gate.json 的 skills.imports 扫描，见 gate.refreshSkills）；
 *     · 宿主的两条消息**按 source.kind 无条件摘掉**：skill-catalog（含 entries=[] 的 replacement）
 *       与 skill-invocation（用户 /name 显式调用时宿主注入的正文）；
 *     · 目录进 gate-catalog、常驻正文进系统提示词独立段落、正文走 gate_load("skill:x")。
 *
 *   takeover=false —— 完整退回 0.1.8：只按层摘目录（常驻时不摘），名单从目录消息里读，
 *     正文由宿主 skill 工具负责（gate_load 仍转发）。
 *
 * 摘除是幂等的：同一份历史每一步都按 kind 过滤，不依赖上一次是否摘过（durable 历史里
 * 早期版本的目录消息也照摘）。
 */
export function mountSkillGate(options) {
  return mountPreStepAction(options, (state) => applySkillStep(state, options));
}

/**
 * Tail step (D12): the second of the three pre-step actions (after skills, before the
 * repeat-guard reset).
 *
 * The gate hands out its per-agent `TailCoordinator`; that object is the **only** place
 * that appends a declaration:
 *
 *   · one merged `<gate-loaded>` for everything loaded-but-not-yet-declared, and the
 *     delivery is recorded at the very moment the message is appended;
 *   · `<gate-tail>` is suppressed entirely while the active context still carries the
 *     declaration, and re-appended only after the declaration was folded away;
 *   · native mode (no freeze) appends nothing at all.
 */
export async function applyTailStep(state, { gate }) {
  const agent = state.agent;
  if (agent === null || typeof agent !== "object") return state.decision;
  let coordinator;
  try { coordinator = gate.tailCoordinator(agent); } catch { coordinator = undefined; }
  if (coordinator === undefined || coordinator === null) return state.decision;
  return coordinator.coordinate({
    agent,
    decision: state.decision,
    messages: state.decision && Array.isArray(state.decision.messages) ? state.decision.messages : [],
  });
}

/** Single-action mount for the tail step (kept for seam tests that wire one action only). */
export function mountTailGate(options) {
  return mountPreStepAction(options, (state) => applyTailStep(state, options));
}

/**
 * pre-step 三动作的固定顺序（C42）。组合器**只注册一次**，顺序在代码里写死 ——
 * 不再靠「谁先 prepend 谁先跑」这种隐式注册序（0.5.7 就是两次插队注册 + 隐式顺序）。
 *
 *   1) 技能步骤       刷技能表、摘宿主目录、按 /name 重注入正文
 *   2) 尾块步骤       已加载能力声明：合并成一条 <gate-loaded>，覆盖齐全时不发索引块
 *   3) 护栏重置       读**本轮决策结果**的消息数组（C44），用户消息命中才清状态
 *
 * @param {object} options
 * @param {object} options.ctx
 * @param {object} options.gate
 * @param {object} options.policy
 * @param {(agent:object, messages:object[]|undefined)=>boolean} [options.reset] 护栏重置钩子
 */
export const PRE_STEP_ORDER = Object.freeze(["skills", "tail", "reset-repeat-guard"]);

export function mountPreStepPipeline(options) {
  const gate = options.gate;
  const policy = options.policy;
  const reset = options.reset;
  return options.ctx.on("agent/pre-step", async (payload, next) => {
    const decision = await next();
    const agent = payload && payload.agent;
    const messages = decision && Array.isArray(decision.messages) ? decision.messages : undefined;
    if (decision && decision.kind === "enter" && Array.isArray(decision.messages) && policy.enabled !== false) {
      const state = { ctx: options.ctx, payload, agent, signal: payload && payload.signal, decision };
      // C37：热加载后已存在的活跃子代理不经过 attach 就永远拿不到限制/目录 ——
      // 任何一步走到这里都补挂一次（attach 幂等，已挂的会等它的 ready）。
      try { await gate.attach(agent); } catch { /* 挂载失败下一步再试 */ }
      state.decision = await applySkillStep(state, { gate, policy });
      state.decision = await applyTailStep(state, { gate, policy });
      // 3) 护栏重置恒为最后一步：它读的是「尾块追加完」的决策消息（本轮真正交给模型的形状）。
      try { if (typeof reset === "function") reset(agent, state.decision && Array.isArray(state.decision.messages) ? state.decision.messages : undefined); } catch { /* 护栏不阻断主流程 */ }
      return state.decision;
    }
    // 决策不是 enter / 没有消息数组：显式降级为「本轮不重置」（由护栏自己记计数，C44）。
    try { if (typeof reset === "function") reset(agent, messages); } catch { /* 忽略 */ }
    return decision;
  }, { prepend: true });
}

/** 显式失效技能 provider 缓存（切换目录 / 重新扫描导入技能后调用）。 */
export function invalidateSkillProviders(agent) {
  if (agent !== null && typeof agent === "object") skillProviderCache.delete(agent);
  else skillProviderCache.clear?.();
}
