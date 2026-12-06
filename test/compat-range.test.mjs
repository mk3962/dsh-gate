/**
 * 兼容区间与版本锚点回归（工单 #03 · DSH 0.2.3-alpha.4 / dsh-gate 0.10.0）
 *
 * 被测契约（全部来自 package.json 与源码常量，不碰内部实现）：
 *   1. 宿主兼容区间下限为 0.2.3-alpha.4，且不保留旧区间 / 不保留 || 双区间；
 *   2. 严格 semver 判定下 alpha.4 通过、0.2.2-rc.5 拒绝；
 *   3. 版本锚点四处同源：package.json / BASELINE_VERSION / PANEL_VERSION / S4 断言。
 *
 * 判定口径对齐宿主 @deepseek-ai/dsh-app-boot 的 unmetRequirements()：
 *   engines.dsh 优先，semver.satisfies(runtime, range, { includePrerelease: true })。
 * 仓库零依赖，这里内联一份严格的 semver 判定（含预发行比较），不引第三方包。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const TARGET = "0.2.3-alpha.4";
const OLD = "0.2.2-rc.5";
const VERSION = "0.10.0";

const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const readJson = (rel) => JSON.parse(readText(rel));

/* ── 严格 semver（prerelease-aware） ─────────────────────────────────── */

const PRERELEASE_ORDER = { alpha: 0, beta: 1, rc: 2 };

function parseVersion(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(text).trim());
  if (match === null) return null;
  const identifiers = match[4] === undefined ? [] : match[4].split(".");
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: identifiers.map((id) => (/^\d+$/.test(id) ? Number(id) : id)),
  };
}

function compareIdentifier(left, right) {
  const leftNum = typeof left === "number";
  const rightNum = typeof right === "number";
  if (leftNum && rightNum) return left === right ? 0 : left < right ? -1 : 1;
  if (leftNum) return -1;
  if (rightNum) return 1;
  if (left === right) return 0;
  const leftRank = PRERELEASE_ORDER[left];
  const rightRank = PRERELEASE_ORDER[right];
  if (leftRank !== undefined && rightRank !== undefined && leftRank !== rightRank) return leftRank < rightRank ? -1 : 1;
  return left < right ? -1 : 1;
}

function compareVersions(left, right) {
  for (const key of ["major", "minor", "patch"]) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  const a = left.prerelease;
  const b = right.prerelease;
  if (a.length === 0 && b.length === 0) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    if (a[index] === undefined) return -1;
    if (b[index] === undefined) return 1;
    const order = compareIdentifier(a[index], b[index]);
    if (order !== 0) return order;
  }
  return 0;
}

/** 只支持本仓实际使用的区间形态：>=x.y.z-a.b、^x.y.z-a.b、精确版本。 */
function satisfies(version, range) {
  const current = parseVersion(version);
  assert.ok(current !== null, "被测版本必须可解析：" + version);
  const trimmed = String(range).trim();
  if (trimmed === "" || trimmed.includes("||") || trimmed.includes(" ")) return false;
  const operator = trimmed.startsWith(">=") ? ">=" : trimmed.startsWith("^") ? "^" : "=";
  const target = parseVersion(trimmed.slice(operator === "=" ? 0 : operator.length));
  if (target === null) return false;
  if (operator === ">=") return compareVersions(current, target) >= 0;
  if (operator === "=") return compareVersions(current, target) === 0;
  // ^x.y.z-pre：major 相同、且不低于下界（对 0.y.z 的宽松上界足够判定本用例）
  if (current.major !== target.major) return false;
  return compareVersions(current, target) >= 0;
}

test("#03 · 判定器自检：预发行序号比较与 includePrerelease 语义", () => {
  assert.equal(compareVersions(parseVersion("0.2.3-alpha.4"), parseVersion("0.2.3-alpha.3")), 1, "alpha.4 > alpha.3");
  assert.equal(compareVersions(parseVersion("0.2.3-alpha.4"), parseVersion("0.2.3")), -1, "预发行低于同号正式版");
  assert.equal(compareVersions(parseVersion("0.2.3-alpha.4"), parseVersion("0.2.2-rc.5")), 1, "0.2.3 > 0.2.2");
  assert.equal(satisfies("0.2.3-alpha.4", ">=0.2.3-alpha.4"), true);
  assert.equal(satisfies("0.2.2-rc.5", ">=0.2.3-alpha.4"), false);
});

test("#03 · package.json 宿主区间：下限 0.2.3-alpha.4、单区间、无旧区间残留", () => {
  const pkg = readJson("package.json");
  const range = pkg.dsh && pkg.dsh.engines && pkg.dsh.engines.dsh;
  assert.equal(typeof range, "string", "必须声明 dsh.engines.dsh");
  assert.equal(range, ">=" + TARGET, "区间必须恰好是 >=0.2.3-alpha.4");
  assert.ok(!range.includes("||"), "不许保留 || 双区间：" + range);
  assert.ok(!range.includes("0.1.7"), "不许残留旧区间下限 0.1.7：" + range);
  assert.ok(!range.includes("0.2.0-rc"), "不许残留旧区间上限 0.2.0-rc：" + range);
});

test("#03 · peer 依赖区间：同样抬到 0.2.3-alpha.4、不保留双区间", () => {
  const pkg = readJson("package.json");
  const peers = pkg.peerDependencies || {};
  const range = peers["@deepseek-ai/dsh-tools"];
  assert.equal(typeof range, "string", "必须声明 @deepseek-ai/dsh-tools 的 peer 区间");
  assert.equal(range, ">=" + TARGET, "peer 区间必须恰好是 >=0.2.3-alpha.4");
  assert.ok(!range.includes("||"), "peer 不许保留 || 双区间：" + range);
});

test("#03 · 严格 semver 留证：alpha.4 通过、0.2.2-rc.5 拒绝", () => {
  const pkg = readJson("package.json");
  const ranges = [
    pkg.dsh.engines.dsh,
    pkg.peerDependencies["@deepseek-ai/dsh-tools"],
  ];
  for (const range of ranges) {
    assert.equal(satisfies(TARGET, range), true, TARGET + " 必须满足 " + range);
    assert.equal(satisfies(OLD, range), false, OLD + " 必须被 " + range + " 拒绝");
  }
});

test("#03 · 版本锚点全量同步为 0.10.0（包 / 基线 / 面板 / 测试断言 / 架构文档）", async () => {
  const pkg = readJson("package.json");
  assert.equal(pkg.version, VERSION, "package.json version");
  const registry = await import(new URL("../scripts/test-suites.mjs", import.meta.url).href);
  assert.equal(registry.BASELINE_VERSION, VERSION, "scripts/test-suites.mjs BASELINE_VERSION");
  const client = readText("client/index.js");
  assert.match(client, new RegExp('const PANEL_VERSION = "' + VERSION.replace(/\./g, "\\.") + '";'), "client PANEL_VERSION 常量");
  assert.match(client, new RegExp('testHook\\.version = "' + VERSION.replace(/\./g, "\\.") + '";'), "client 门控钩子 version");
  assert.match(readText("test/seams/s4-frontend-v2.test.mjs"), new RegExp('PANEL_VERSION, "' + VERSION.replace(/\./g, "\\.") + '"'), "S4 面板版本断言");
  const arch = readText("docs/ARCHITECTURE.md");
  assert.ok(arch.includes(VERSION), "docs/ARCHITECTURE.md 必须标注 " + VERSION);
  assert.ok(!/架构（0\.9\.0）/.test(arch), "架构文档标题不许残留旧版本");
});
