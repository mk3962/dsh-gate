# 工单 #03 留证：宿主区间收窄与严格 semver 判定（0.10.0）

- 日期：2026-12-06
- 基线：`integration/dsh-gate-0.10.0 @ 392a774` → 分支 `feat/t03-compat-range`
- 目标宿主：DSH `0.2.3-alpha.4`；发布版本 `0.10.0`
- 判定口径：对齐 `@deepseek-ai/dsh-app-boot` 的 `unmetRequirements()`——`engines.dsh` 优先，`semver.satisfies(runtime, range, { includePrerelease: true })`

## 一、区间改动（改前 → 改后）

| 位置 | 改前 | 改后 |
|---|---|---|
| `package.json` → `dsh.engines.dsh` | `>=0.1.7-rc.1` | `>=0.2.3-alpha.4` |
| `package.json` → `peerDependencies["@deepseek-ai/dsh-tools"]` | `^0.1.7-rc.1 || ^0.2.0-rc.1` | `>=0.2.3-alpha.4` |

不保留旧区间、不保留 `||` 双区间、不保留降级安装路径。

## 二、严格 semver 判定结果（命令实跑）

命令（独立判定探针，与 `test/compat-range.test.mjs` 内的判定器同源但独立执行；仓库零依赖，不引第三方 semver 包）：

    node .scratch-tmp/semver-evidence.mjs "<仓库根>"

输出（exit 0）：

    dsh.engines.dsh  range=>=0.2.3-alpha.4  runtime=0.2.3-alpha.4  satisfies=true
    dsh.engines.dsh  range=>=0.2.3-alpha.4  runtime=0.2.3-alpha.3  satisfies=false
    dsh.engines.dsh  range=>=0.2.3-alpha.4  runtime=0.2.2-rc.5  satisfies=false
    dsh.engines.dsh  range=>=0.2.3-alpha.4  runtime=0.2.3  satisfies=true
    peerDependencies[@deepseek-ai/dsh-tools]  range=>=0.2.3-alpha.4  runtime=0.2.3-alpha.4  satisfies=true
    peerDependencies[@deepseek-ai/dsh-tools]  range=>=0.2.3-alpha.4  runtime=0.2.3-alpha.3  satisfies=false
    peerDependencies[@deepseek-ai/dsh-tools]  range=>=0.2.3-alpha.4  runtime=0.2.2-rc.5  satisfies=false
    peerDependencies[@deepseek-ai/dsh-tools]  range=>=0.2.3-alpha.4  runtime=0.2.3  satisfies=true

结论：**alpha.4 通过（true）**、**0.2.2-rc.5 拒绝（false）** 在两条区间上同时成立；alpha.3 也被拒绝，说明下限就是 alpha.4 而不是「0.2.3 整行放行」。

## 三、旧区间为何双双判定 false（背景事实）

旧 peer 区间 `^0.1.7-rc.1 || ^0.2.0-rc.1` 的两个上界都落在预发行行内（`<0.2.0-0`、`<0.3.0-0` 中的预发行约束），semver 的 `^0.x.y-pre` 只在同 `x.y.z` 行内比较预发行标签，跨 `x.y.z` 行时不认预发行版本。因此 `0.2.3-alpha.4` 与 `0.2.2-rc.5` 都不满足旧区间——与规格中「现区间对 alpha.4 与 0.2.2-rc.5 均判定 false」的实测一致。

## 四、门禁与测试（命令 + 退出码）

| 命令 | 退出码 | 摘要 |
|---|---|---|
| `node scripts/check-spec.mjs` | 0 | 检查 18 / 通过 18 / 失败 0 / 警告 0（G90.1 版本基线、G90.4 CHANGELOG 顶部版本均绿） |
| `node scripts/run-tests.mjs` | 0 | 文件 46 执行 46 通过 0 失败（跳过 1 = loadtest 长跑套件），断言 685，用时 7.45s / 预算 12s |
| `node scripts/verify-effectiveness.mjs` | 0 | 合格 13 / 13，失效 0，基线红 0，锚点缺失 0，阻塞 0 |
| `node --import ./test/stub-loader.mjs test/compat-range.test.mjs` | 0 | 5 条用例全绿（先红后绿：改前 3 条红） |

改前基线（同一工作树，未改动时）：check-spec exit 0（18/18）、run-tests exit 0（45 文件 / 680 断言）。改动后新增 `test/compat-range.test.mjs`，文件数与断言数各 +1 / +5。

## 五、版本锚点同步清单

| 锚点 | 文件:行 | 改后 |
|---|---|---|
| 包版本 | `package.json:3` | `0.10.0` |
| 测试基线常量 | `scripts/test-suites.mjs:24` | `BASELINE_VERSION = "0.10.0"` |
| 面板版本常量 | `client/index.js:3248` | `PANEL_VERSION = "0.10.0"` |
| 门控钩子版本 | `client/index.js:4306` | `testHook.version = "0.10.0"` |
| 钩子常量导出 | `client/index.js:4320` | `PANEL_VERSION: "0.10.0"` |
| S4 面板断言 | `test/seams/s4-frontend-v2.test.mjs:172` | `assert.equal(..., "0.10.0")` |
| 架构文档 | `docs/ARCHITECTURE.md:1,3,38` | 标题 / 导语 / 模块清单均 0.10.0 |
| CHANGELOG | `CHANGELOG.md:5` | 新增 `## [0.10.0] — 2026-12-06` 段 |

## 六、未覆盖 / 遗留

- **WSL 实机验收未在本票内执行**（属规格的验收段，需真宿主 + Node ≥24.22.3 + pnpm）。本票只给本地门禁与真 semver 判定留证。
- **本机 Node 为 v24.16.0**，低于目标宿主要求 `^24.22.3 || >=26.13.1`；不影响本票的区间判定（区间判的是 DSH 版本，不是 Node 版本），但实机安装仍需先升级 Node。
- **`test/seams/defect-registry.mjs` 的 `BASELINE_VERSION = "0.5.7"` 未动**：该常量是历代缺陷登记的冻结历史锚点（0.5.7 时代的缺陷基线），不参与发版版本同源校验；改它会破坏 G91.3 的历史段核对，属越界。
- **`scripts/verify-wsl-gate.mjs:31` 注释里的 `dist/dsh-gate-0.9.0.tgz` 与 `evidence/t03-wsl-diagnosis.md:82` 的示例命令未动**：前者是用法示例、后者是 0.9.0 实机诊断的历史记录（历史证据不可回改）。二者都不参与版本同源断言。
