/**
 * gate 注入段落的 `order` 契约（0.10.0 / 票 07）。
 *
 * 背景：宿主 dsh-system-prompt 把 assembly 里的每个段落原样投影进 `system/message` 事件
 * （lib/index.js:27 `order: section.order`，不兜底），随后 session-store 用
 * `snapshotJsonValue` 做无损 JSON 快照；`undefined` 键会被判为不可序列化并抛
 * `session event "system/message" carries non-JSON-serializable data`，整轮会话直接失败。
 * 宿主声明里 `order: number` 是必需字段，注册时也用 `Number.isFinite` 校验
 * （lib/index.js:482），所以 gate 注入段落**必须**自带有限 number 的 order。
 *
 * 取值口径（不写魔法数，写语义）：
 *   宿主自有段落实测落在 -1000（harness:identity）.. 2600（tool:workflow），
 *   排序是 `a.order - b.order || compareNames(a.name, b.name)`。
 *   gate 的两段都必须在**宿主段落之后**，因此共用一个远高于宿主上界的保留带起点；
 *   保留带取 1e6 是给宿主未来在其自身区间内扩段留出四个数量级余量，
 *   同时保证 gate 段落恒排最后。
 *
 * 必须是常量而非「运行时探测宿主最大 order」：order 会进系统提示词，
 * 随宿主段落集浮动会破坏 gate 一直依赖的「逐字节稳定」前缀缓存。
 */

/** gate 注入段落的 order 保留带起点：宿主段落上界（实测 2600）之上。 */
export const GATE_SECTION_ORDER_BASE = 1_000_000;

/** 技能目录段（gate-catalog）：排宿主段落之后、常驻技能正文之前。 */
export const CATALOG_SECTION_ORDER = GATE_SECTION_ORDER_BASE;

/** 常驻技能正文段：排在目录之后，保证「先目录后正文」的阅读顺序。 */
export const RESIDENT_SKILL_SECTION_ORDER = GATE_SECTION_ORDER_BASE + 1;

/**
 * gate 注入段落的出口校验：order 必须是有限 number。
 *
 * 不做兜底补值——给缺失 order 的段落悄悄补一个数，等于把「宿主会崩」换成
 * 「段落静默排错位置」，两者都比硬失败更难查。缺就当场抛，错误信息直指段落名。
 *
 * @param {object} section gate 自己构造的段落
 * @returns {object} 原段落（便于内联使用）
 */
export function withGateSectionOrder(section, order) {
  if (!section || typeof section.name !== "string" || section.name.length === 0) {
    throw new TypeError("dsh-gate: 注入段落必须带非空 name");
  }
  if (!Number.isFinite(order)) {
    throw new TypeError("dsh-gate: 注入段落 order 必须是有限 number，段落 " + section.name);
  }
  return { ...section, order };
}
