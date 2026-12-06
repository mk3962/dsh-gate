/**
 * 注入段落的 order 契约（0.10.0 / 票 07）。
 *
 * 事故：gate 注入的 gate-catalog 段落没有 order，宿主 dsh-system-prompt 投影时
 * `order: section.order` 取到 undefined，session-store 的无损 JSON 快照判为不可序列化，
 * 整轮会话以 `session event "system/message" carries non-JSON-serializable data` 失败。
 * 0.9.0 同样复现（旧有缺陷），alpha.4 只是把快照校验收紧到不再容忍。
 *
 * 这里只锁三件事：
 *   1) withGateSectionOrder 的入参校验（缺 name / 非有限 order 必须当场抛，不做兜底补值）；
 *   2) 常量语义：目录段与常驻段都在宿主段落上界（实测 2600）之上，且目录在正文之前；
 *   3) applyAssembly 出口：gate 自造段落缺 order 必须抛可读错误，而不是交给宿主崩。
 */
import assert from "node:assert/strict";
import {
  GATE_SECTION_ORDER_BASE,
  CATALOG_SECTION_ORDER,
  RESIDENT_SKILL_SECTION_ORDER,
  withGateSectionOrder,
} from "../lib/section-order.js";
import { applyAssembly, CATALOG_SECTION } from "../lib/sections.js";

const checks = [];
const check = (name, fn) => { fn(); checks.push(name); };

/** 宿主自有段落的 order 实测上界（dsh-system-prompt：harness:identity=-1000 … tool:workflow=2600）。 */
const HOST_MAX_ORDER = 2600;

/** 宿主 dsh-system-prompt 的排序口径：先 order 升序，同 order 再按 name。 */
const sortSections = (rows) => [...rows].sort((a, b) => a.order - b.order
  || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

check("按宿主排序口径实测：gate 段落恒在宿主段落之后，目录先于常驻正文", () => {
  // 三个常量互相比较（base >= base、base+1 > base）是同义反复，什么都证明不了。
  // 这里直接拿宿主的两条边界段落 + gate 的两段跑一遍宿主的比较器，断言**最终顺序**。
  const rows = [
    withGateSectionOrder({ name: "gate-skill:tdd", text: "" }, RESIDENT_SKILL_SECTION_ORDER),
    { name: "tool:workflow", order: HOST_MAX_ORDER },
    withGateSectionOrder({ name: "gate-catalog", text: "" }, CATALOG_SECTION_ORDER),
    { name: "harness:identity", order: -1000 },
  ];
  assert.deepEqual(
    sortSections(rows).map((row) => row.name),
    ["harness:identity", "tool:workflow", "gate-catalog", "gate-skill:tdd"],
    "宿主段落在前；gate 内部目录先于常驻正文",
  );
  assert.ok(GATE_SECTION_ORDER_BASE > HOST_MAX_ORDER, "保留带起点必须高于实测宿主上界（HostMaxOrder=" + HOST_MAX_ORDER + "）");
});

check("两个 order 都是有限 number（宿主注册时会 Number.isFinite 校验）", () => {
  assert.equal(Number.isFinite(CATALOG_SECTION_ORDER), true);
  assert.equal(Number.isFinite(RESIDENT_SKILL_SECTION_ORDER), true);
});

check("withGateSectionOrder 返回带 order 的新对象，不改入参", () => {
  const input = { name: "gate-catalog", text: "x", interpolate: false };
  const out = withGateSectionOrder(input, CATALOG_SECTION_ORDER);
  assert.equal(out.order, CATALOG_SECTION_ORDER);
  assert.equal(out.name, "gate-catalog");
  assert.equal(out.interpolate, false);
  assert.equal(Object.prototype.hasOwnProperty.call(input, "order"), false, "入参不能被就地改写");
});

check("缺 name 的段落当场抛（不做兜底补值）", () => {
  assert.throws(() => withGateSectionOrder({ text: "x" }, CATALOG_SECTION_ORDER), /name/);
  assert.throws(() => withGateSectionOrder(undefined, CATALOG_SECTION_ORDER), /name/);
});

check("order 非有限 number 当场抛（undefined / NaN / Infinity 都算）", () => {
  assert.throws(() => withGateSectionOrder({ name: "a" }, undefined), /order/);
  assert.throws(() => withGateSectionOrder({ name: "a" }, Number.NaN), /order/);
  assert.throws(() => withGateSectionOrder({ name: "a" }, Number.POSITIVE_INFINITY), /order/);
  assert.throws(() => withGateSectionOrder({ name: "a" }, "1000000"), /order/);
});

// 出口契约：applyAssembly 对 gate 自造段落缺 order 必须抛。
const gateStub = (overrides) => ({
  attach: async () => {},
  ensureSkills: async () => {},
  reapply: async () => ({}),
  recordSections: () => {},
  planSections: () => ({ shouldDrop: () => false }),
  catalogFor: () => "<gate-catalog>x</gate-catalog>",
  skillSections: async () => [],
  ...overrides,
});

await (async () => {
  const ok = await applyAssembly({
    gate: gateStub(),
    agent: { id: "a" },
    assembly: { sections: [{ name: "custom", order: 1, text: "c" }] },
  });
  const catalog = ok.sections.find((s) => s.name === CATALOG_SECTION);
  assert.ok(catalog, "应注入目录段");
  assert.equal(catalog.order, CATALOG_SECTION_ORDER, "目录段必须带保留带 order");
  checks.push("applyAssembly 注入的目录段带保留带 order");

  // 常驻段来自 gate.skillSections：若上游漏了 order，出口必须拦住。
  await assert.rejects(
    applyAssembly({
      gate: gateStub({ skillSections: async () => [{ name: "gate-skill:alpha", text: "b", interpolate: false }] }),
      agent: { id: "a" },
      assembly: { sections: [] },
    }),
    /gate-skill:alpha.*order/,
    "常驻技能段缺 order 必须在 gate 出口就抛，不能交给宿主崩",
  );
  checks.push("applyAssembly 出口拦住缺 order 的常驻技能段");

  // 宿主段落不归 gate 管：缺 order 也不能替它抛（那会误伤宿主自己的行为）。
  const hostOnly = await applyAssembly({
    gate: gateStub({ catalogFor: () => "", skillSections: async () => [] }),
    agent: { id: "a" },
    assembly: { sections: [{ name: "host-owned", text: "h" }] },
  });
  assert.equal(hostOnly.sections[0].name, "host-owned");
  checks.push("applyAssembly 不替宿主段落判 order");
})();

console.log("section-order 契约：" + checks.length + " 项通过");
for (const name of checks) console.log("  ✓ " + name);
