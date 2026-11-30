/**
 * DeclarationRenderer unit tests (ticket 01).
 *
 * The contract under test is the *split* between the two channels — a regression that
 * puts the index line back into <gate-loaded>, or signatures back into <gate-tail>, is
 * exactly the defect this module exists to make impossible.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DeclarationRenderer,
  createDeclarationRenderer,
  extractDeclaredNamesFromLoadedBlock,
  SECTION_TEXT_MISSING,
} from "../lib/declaration.js";

const TOOLS = new Map([
  ["univer_doc", { name: "univer_doc", description: "文档工具。第二句不该出现。" }],
  ["tail_sig", {
    name: "tail_sig",
    description: "带参数的工具。",
    parameters: {
      type: "object",
      properties: { text: { type: "string" }, limit: { type: "number" }, tags: { type: "array", items: { type: "string" } } },
      required: ["text"],
    },
  }],
]);
const resolveTool = (name) => TOOLS.get(name);
const SECTIONS = new Map([["free-search:engines", "ENGINES-BODY-42"], ["pinned", "PINNED-BODY"]]);
const resolveSection = (bare) => SECTIONS.get(bare);
const isResidentSection = (bare) => bare === "pinned";
const renderer = () => createDeclarationRenderer({ freeze: () => true });
const spec = (names) => ({ names, resolveTool, resolveSection, isResidentSection });

test("PTC freeze off (native) renders nothing from either channel", () => {
  const native = createDeclarationRenderer({ freeze: () => false });
  assert.equal(native.renderLoadedBlock(spec(["univer_doc"])), "");
  assert.equal(native.renderTailIndex(spec(["univer_doc"])), "");
  // A throwing freeze probe must fail closed too.
  const broken = createDeclarationRenderer({ freeze: () => { throw new Error("no executor"); } });
  assert.equal(broken.renderLoadedBlock(spec(["univer_doc"])), "");
  assert.equal(broken.renderTailIndex(spec(["univer_doc"])), "");
  // Default construction (no probe at all) is native-equivalent.
  assert.equal(new DeclarationRenderer().renderLoadedBlock(spec(["univer_doc"])), "");
});

test("<gate-loaded> carries signatures and never the full index line", () => {
  const text = renderer().renderLoadedBlock(spec(["tail_sig", "univer_doc"]));
  assert.ok(text.startsWith("<gate-loaded>"), text);
  assert.ok(text.endsWith("</gate-loaded>"), text);
  assert.ok(text.includes("- univer_doc()"), "无参数工具也要有签名：" + text);
  assert.ok(text.includes("- tail_sig({ text: string, limit?: number, tags?: array<string> })"), text);
  assert.ok(text.includes("gate_invoke"), "必须给出执行通道：" + text);
  assert.equal(text.includes("本次会话已加载"), false, "增量块绝对不许带全集索引：" + text);
  assert.equal(text.includes("第二句不该出现"), false, "只保留首句，声明必须字节稳定：" + text);
});

test("<gate-tail> carries the index and never a signature", () => {
  const text = renderer().renderTailIndex(spec(["tail_sig", "univer_doc"]));
  assert.ok(text.startsWith("<gate-tail>"), text);
  assert.ok(text.endsWith("</gate-tail>"), text);
  assert.ok(text.includes("本次会话已加载 2 个：tail_sig, univer_doc"), text);
  assert.equal(text.includes("tail_sig({"), false, "尾部不许重复签名：" + text);
  assert.equal(text.includes("<gate-loaded>"), false, "两个通道的标签必须分开：" + text);
});

test("both channels exclude skill:* and resident sections", () => {
  const r = renderer();
  const loaded = r.renderLoadedBlock(spec(["skill:univer", "section:pinned", "univer_doc"]));
  assert.equal(loaded.includes("skill:univer"), false, loaded);
  assert.equal(loaded.includes("PINNED-BODY"), false, "常驻段落正文已在系统提示词里，不许重复搬：" + loaded);
  const tail = r.renderTailIndex(spec(["skill:univer", "section:pinned", "univer_doc"]));
  assert.equal(tail.includes("skill:univer"), false, tail);
  assert.equal(tail.includes("section:pinned"), false, tail);
  assert.ok(tail.includes("本次会话已加载 1 个：univer_doc"), "索引不许列出没有声明的项：" + tail);
});

test("on-demand sections render <gate-section> bodies next to the tool signatures", () => {
  const text = renderer().renderLoadedBlock(spec(["section:free-search:engines", "univer_doc"]));
  assert.ok(text.includes('<gate-section name="free-search:engines">'), text);
  assert.ok(text.includes("ENGINES-BODY-42"), "段落正文必须出现");
  assert.ok(text.includes("</gate-section>"), text);
  assert.ok(text.includes("- univer_doc()"), "工具与段落可以同批声明");
});

test("a section-only batch renders no empty <gate-loaded> wrapper", () => {
  const text = renderer().renderLoadedBlock(spec(["section:free-search:engines"]));
  assert.equal(text.includes("<gate-loaded>"), false, "没有签名就不该出现空的声明标签：" + text);
  assert.ok(text.includes("ENGINES-BODY-42"), text);
});

test("missing section body renders the stable placeholder instead of an empty block", () => {
  const text = renderer().renderLoadedBlock(spec(["section:not-in-inventory"]));
  assert.ok(text.includes(SECTION_TEXT_MISSING), text);
});

test("an empty or fully-filtered batch renders nothing", () => {
  const r = renderer();
  assert.equal(r.renderLoadedBlock(spec([])), "");
  assert.equal(r.renderLoadedBlock(spec(["skill:x", "section:pinned"])), "");
  assert.equal(r.renderTailIndex(spec([])), "");
  assert.equal(r.renderTailIndex(spec(["skill:x"])), "");
});

test("rendering is byte-stable: sorted names, two renders identical, order-independent", () => {
  const r = renderer();
  const first = r.renderLoadedBlock(spec(["univer_doc", "tail_sig"]));
  const again = r.renderLoadedBlock(spec(["univer_doc", "tail_sig"]));
  const reversed = r.renderLoadedBlock(spec(["tail_sig", "univer_doc", "tail_sig"]));
  assert.equal(again, first, "同一份清单两次渲染必须逐字节相同");
  assert.equal(reversed, first, "加载顺序不该影响声明字节（按名字排序）");
  assert.equal(r.renderTailIndex(spec(["b", "a"])), r.renderTailIndex(spec(["a", "b"])));
});

test("extractDeclaredNamesFromLoadedBlock reads back tool names and section keys", () => {
  const text = renderer().renderLoadedBlock(spec(["tail_sig", "univer_doc", "section:free-search:engines"]));
  const found = extractDeclaredNamesFromLoadedBlock(text);
  assert.deepEqual(found.tools, ["tail_sig", "univer_doc"]);
  assert.deepEqual(found.sections, ["free-search:engines"]);
  assert.deepEqual(found.keys, ["tail_sig", "univer_doc", "section:free-search:engines"]);
});

test("extraction recognises a hand-written block and ignores non-declaration text", () => {
  const text = [
    "<gate-loaded>",
    "本次新增的能力（工具表已冻结）：…",
    "- alpha({ x: string })",
    "  continuation line that is not a signature",
    "- beta()",
    "</gate-loaded>",
    "<gate-section name=\"docs\">body</gate-section>",
  ].join("\n");
  assert.deepEqual(extractDeclaredNamesFromLoadedBlock(text).keys, ["alpha", "beta", "section:docs"]);
});

test("extraction does NOT treat a <gate-tail> index as coverage", () => {
  const tail = renderer().renderTailIndex(spec(["univer_doc"]));
  assert.deepEqual(extractDeclaredNamesFromLoadedBlock(tail).keys, []);
  assert.deepEqual(extractDeclaredNamesFromLoadedBlock("").keys, []);
  assert.deepEqual(extractDeclaredNamesFromLoadedBlock(undefined).keys, []);
});

test("a truncated (<gate-loaded> without its closing tag) still recovers what it can", () => {
  const text = "<gate-loaded>\n- alpha({ x: string })\n- beta()";
  assert.deepEqual(extractDeclaredNamesFromLoadedBlock(text).tools, ["alpha", "beta"]);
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

test("mutation: leaking skill/resident names into the index must turn the split assertion red", async () => {
  const mutated = await loadMutated("lib/declaration.js", [{
    label: "index filter removed",
    find: "    const names = uniqueSorted(input.names).filter((name) => isDeclarable(name, deps));",
    replace: "    const names = uniqueSorted(input.names);",
  }]);
  try {
    const r = mutated.namespace.createDeclarationRenderer({ freeze: () => true });
    await mustGoRed("尾部索引列出没有声明的项", () => {
      const tail = r.renderTailIndex({ names: ["skill:univer", "univer_doc"], isResidentSection: () => false });
      assert.equal(tail.includes("skill:univer"), false, tail);
    });
  } finally {
    mutated.cleanup();
    cleanupMutations();
  }
});

test("mutation: removing the freeze gate from the tail must turn the native no-op red", async () => {
  const mutated = await loadMutated("lib/declaration.js", [{
    label: "tail freeze gate removed",
    find: [
      "  renderTailIndex(spec) {",
      "    const input = spec || {};",
      '    if (!this.frozen()) return "";',
    ].join("\n"),
    replace: [
      "  renderTailIndex(spec) {",
      "    const input = spec || {};",
    ].join("\n"),
  }]);
  try {
    const native = mutated.namespace.createDeclarationRenderer({ freeze: () => false });
    await mustGoRed("native 仍然渲染了索引", () => {
      assert.equal(native.renderTailIndex({ names: ["univer_doc"] }), "");
    });
  } finally {
    mutated.cleanup();
    cleanupMutations();
  }
});
