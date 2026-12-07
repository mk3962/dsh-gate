# dsh-gate

把 DeepSeek Harness 的工具面收成**层 0 / 层 1 / 层 2**，只把当下用得上的声明留在上下文里，其余按需展开。

上下文里的工具声明是**每一步都要付一次**的固定开销。工具一多，这笔开销就压在每一次往返上。dsh-gate 让模型先看到一份**窄**的工具表加一页**目录**，需要什么再按名字拉进来——用完即走，不长期占位。

## 它解决什么问题

- **工具太多**：两三十个常驻工具声明抬高了每一步的底价。dsh-gate 让它们进目录，用时一个名字就能调。
- **段落太长**：系统提示里的说明段同样每步重发。dsh-gate 把不常用的收进层 0，按需注入。
- **技能与 MCP 打架**：多个管理器各自往里塞、彼此不知情。dsh-gate 统一决策、统一出口。
- **重复劳动**：同一调用签名反复发生、结果一模一样。内置护栏会提醒一次，别把同一件事做三遍。

## 层 0 / 层 1 / 层 2

| 层 | 名称 | 行为 | 适合什么 |
|---|---|---|---|
| 层 0 | 关闭零 | 不在工具表、不在目录，模型完全看不见 | 从不用、或只想临时关掉的 |
| 层 1 | 常驻一 | 常驻工具表，随时可调 | 高频、几乎每轮都用 |
| 层 2 | 按需二 | 只在目录里留一行；调用走 `gate_invoke` | 低频、按场景才用 |

层值的写法统一为「层 0 / 层 1 / 层 2」。

**层 2 的两种用法**：签名已知时直接 `gate_invoke({ tool, arguments })`，零额外往返；未知签名或需要正文时，先 `gate_load(["名字"])` 再调。

## 四个常驻工具

闸门自身常驻注册四个工具，受保护、策略不可摘除：

| 工具 | 用途 |
|---|---|
| `gate_status` | 看当前状态、各层计数、生效策略版本 |
| `gate_search` | 在目录里按关键词找工具与技能 |
| `gate_load` | 把工具或技能正文拉进上下文 |
| `gate_invoke` | 统一的按需转发执行口（native 与 PTC 模式同一入口） |

## 安装

    dsh plugin install dsh-gate

或从 [Releases](https://github.com/mk3962/dsh-gate/releases) 下载 `dsh-gate-<version>.tgz` 本地安装。

安装脚本把配置写进 `cordis.patch.yml`；卸载时**只删自己写的那几行**，profile 里其它内容保持不动。

> **0.10.0 只支持宿主 DSH `0.2.3-alpha.4`。** 兼容区间下限一次性抬到 alpha.4，不保留旧区间、不保留 `||` 双区间、不提供降级安装路径。`0.2.2-rc.5` 及更早宿主安装 0.10.0 **会被插件闸门拒绝**——这是预期行为，不是缺陷。旧宿主请留在 0.9.x。
>
> 拒绝依据是 `peerDependencies["@deepseek-ai/dsh-tools"]` 的区间，**不是** `package.json` 里嵌套的 `dsh.engines.dsh`（后者宿主根本不读，详见 CHANGELOG 的机制更正）。

## 配置

策略文件在 `~/.dsh/gate.json`（设了 `DSH_HOME` 则是 `$DSH_HOME/gate.json`），v3 schema。没写的键取默认值；**写错的文件不会被空模板覆盖**，而是报错并保持原文件。

最小示例（JSON 里层值用整数 `0` / `1` / `2`）：

    {
      "version": 3,
      "defaults": { "capability": 2, "section": 1, "skillpack": 2 },
      "capabilities": {
        "native:read": { "tier": 1 },
        "native:write": { "tier": 0 },
        "native:pwsh": { "tier": 0 }
      },
      "skills": { "takeover": true, "off": [] },
      "mcp": { "servers": {} }
    }

字段全集与类型见 `gate.example.json` 与 `lib/policy-schema.js`；示例与空模板的顶层键由门禁强制一致（G90.10）。

### 重复调用护栏（`repeatGuard`）

**默认是关的。** `enabled` 缺省即 `false`，`gate.example.json` 里也是 `false`——照示例开箱拿到的是一条**关着的**护栏。

打开前请先确认：宿主的 `repeat-tool-reminder` 不会再重复下发。0.10.0 起 gate 已在下游折返处**接管**这条提醒——策略里 `repeatGuard.enabled === true` 时，gate 会过滤掉宿主注入的那条，只留自己的。

> **升级到 0.10.0 之后**，可以删掉 profile 的 `cordis.patch.yml` 里这段配置债：
>
>     - id: repeat-tool-reminder
>       disabled: true
>
> 删掉后如果仍然只收到一条提醒，说明接管生效。若两条都来了，说明没有重新安装或版本没对上。

### 默认值的唯一真源

**默认值以服务端为准**：`lib/policy-schema.js` 的 `DEFAULT_REPEAT_GUARD` / `normalizeRepeatGuardConfig()` 是唯一真源，`gate.example.json` 与面板（`client/index.js`）里的内置默认只是同一份值的投影，**不得各自另立一套**（`repeatGuard` 的字段名与默认值由 `test/seams/s4-frontend-contract.test.mjs` 锁住）。改默认值先改服务端，再同步另两处。

## 注意点

1. **改动配置后**：`repeatGuard` 每次事件现读，面板一保存下一次调用就按新配置判定，不用重启。其它键的生效时机见 CHANGELOG。
2. **层 2 不免费**：每次「先 load 后调」多花一次往返。高频工具留在层 1 更划算，别为了省声明把它推到层 2。
3. **不确定就先 `gate_search`**：目录里名字很多，猜错的代价是一次失败调用加一次重试。
4. **PTC 冻结模式下**，`gate_load` 新加载的能力对**本次程序**不可用，要等下一个程序（程序先行）。这是宿主行为，不是缺陷。
5. **卸载不清策略文件**；重装会复用原文件。

## 架构

0.6.0 把职责拆成七个模块，每个都能单独测试：

| 模块 | 职责 |
|---|---|
| `lib/policy-schema.js` | 策略字段、类型、层值、合并与校验的唯一真源 |
| `lib/storage-seam.js` | 策略文件读写接缝：剥 BOM、原子落盘、串行写、租约 |
| `lib/decide.js` | 决策单入口：三轴（工具/段落/技能）× 四维（层/桶/原因/可见性） |
| `lib/naming.js` | 工具与技能名字的匹配、别名、前缀切分 |
| `lib/planner.js` | 把决策结果编译成一次装载计划，带戳可复现 |
| `lib/host-adapter.js` | 宿主能力适配：隔离派发、撤销器、子代理判定、消息构造 |
| `lib/normalize.js` | 执行面公共件：结果结构化、文本拼接、超限占位与转发禁令 |
| `lib/guardrail.js` | 重复调用护栏：窗口 + 结果指纹,并接管宿主同类提醒 |

数据流：策略文件 → storage-seam（读）→ policy-schema（校验/合并）→ decide（出层值）→ planner（编译计划）→ host-adapter / restriction（施加到宿主）→ normalize（结果回传）。

不可执行的不变量（I-10–I-16）写进了测试与 `scripts/verify-effectiveness.mjs`：每条都能在临时沙箱里定点破坏源码后必红，绝不污染工作树。

| 编号 | 约束 |
|---|---|
| I-10 | 读策略先剥 BOM；解析失败不得用空模板覆盖 |
| I-11 | 落盘原子、同进程写串行、写前重解析 |
| I-12 | 租约期内不得撤摘除集；窗口内先记账归零再一次施加 |
| I-13 | 执行转发保留结构化结果块，不得字符串化 |
| I-14 | 决策单入口，产出层值/桶/原因，其余模块只投影 |
| I-15 | 控制面失败必须状态码 + 错误信封，不得 200-on-failure |
| I-16 | 部署装卸对称、失败可回滚、patch 行知识单真源 |

## 控制面端点

默认只监听本机回环地址；路由元数据 `CONTROL_PLANE_ROUTES` 是唯一真源。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | /api/dsh-gate/state | 当前状态、策略 revision、生效层统计 |
| GET | /api/dsh-gate/policy | 读取生效策略 |
| POST | /api/dsh-gate/policy | 写入策略（走 storage-seam） |
| GET | /api/dsh-gate/capabilities | 能力清单与当前层值 |
| GET | /api/dsh-gate/skills | 技能组 |
| POST | /api/dsh-gate/skills | 修改技能组 |
| GET | /api/dsh-gate/mcp | MCP 服务器 |
| POST | /api/dsh-gate/mcp | 修改 MCP 服务器 |
| GET | /api/dsh-gate/diagnostics | 只读诊断：文件状态、revision、租约窗口 |

## 开发

    npm run check                    # 工程门禁 G90–G92（18 项）
    npm test                         # 扫描 test/ 与 test/seams/，输出文件/断言/跳过/用时
    npm run test:effectiveness       # 定点破坏自检（HF-1–7 + I-10–I-16）
    npm run verify                   # 上面三步串起来

测试总预算 12s；单个文件 2s。跳过必须带原因，静默跳过视为失败。

**WSL 实机验收**（发布前必跑）：

    node scripts/verify-wsl-gate.mjs --tarball <pkg.tgz>

六步：环境预检 → 安装 → 配置 → PTC 运行 → native 运行 → **接管 A/B**。
最后一步用对照法验证双提醒：关掉护栏时宿主提醒**必须出现**（证明场景有效），打开时**必须消失**（证明接管生效）。只看「0 条」是不成立的——宿主的判据只认连续相同调用，PTC 下经常压根不触发。

## 兼容与升级

- **0.10.0 是破坏性收窄**：只支持 DSH `0.2.3-alpha.4`，旧宿主请留在 0.9.x。
- `engines.node` 同步收到 `^24.22.3 || >=26.13.1`（与宿主一致）；不满足时**安装期**即失败，不会「装得上但宿主拒绝启动」。
- 0.5.x 的 `gate.json` 可直接升级：v2 → v3 由 `lib/migrate.js` 完成，`repeatGuard` 等段不会丢。
- 0.6.0 起 `npm test` 不再依赖手写长链；新测试放进 `test/` 或 `test/seams/` 自动执行（注册表遗漏被门禁 G90.5 抓到）。

## 许可

MIT。
