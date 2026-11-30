# 票 03 · WSL2 Ubuntu 验收环境排查（只读诊断）

> 结论：`Wsl/Service/CreateInstance/E_UNEXPECTED` 不是配置或服务损坏，而是 **guest 内核 panic**。
> 2026-11-30 18:24:44 的 WSL VM 里落了一次 **Machine Check Exception（Processor Context Corrupt）**，
> Hyper-V 同一时刻回收该 VM 端口，CLI 表层就转述成 `CreateInstance/E_UNEXPECTED`。
> 触发面是硬件级不可恢复错误叠加内存耗尽（物理 8 GB，虚拟内存两次见底）。宿主已自愈，当前 Ubuntu 可正常进入。

## 1. 现场（只读采集，2026-11-30 19:2x）

| 项 | 值 |
|---|---|
| `wsl --version` | WSL 3.0.5.0 / 内核 6.18.58.1-1 / WSLg 1.0.79 / Windows 10.0.26300.9457 |
| `wsl.exe` | `C:\WINDOWS\system32\wsl.exe` (10.0.26100.9278) |
| 服务 | `WslService`=Running(Automatic)、`vmcompute`=Running、`HvHost`=Running、`hns`=Running、`vmms`=Running(Automatic) |
| 缺失的服务 | `LxssManager`、`WslInstaller` 不存在 —— 新一代 WSL 已并入 `WslService`，不是故障 |
| 发行版 | `Ubuntu`（`HKCU\Software\Microsoft\Windows\Linux\...\Lxss\{c7b378bf-2477-4792-ae68-70c3ec8d31c1}`，BasePath `D:\WSL\Ubuntu`，Version=2，Flags=15）、`docker-desktop` |
| 磁盘 | `ext4.vhdx` 5,951 MB，最后写入 2026-11-30 19:25 |
| 当前状态 | 故障期间两者均 Stopped；复查时 `Ubuntu` Running，`wsl -d Ubuntu --exec /bin/echo ok` → `ok`，exit=0 |

## 2. 证据链（时间对齐到秒）

1. **18:24:44 · guest 内核 panic** — `C:\Users\25014\AppData\Local\Temp\wsl-crashes\kernel-panic-1796034284-{64005cf7-0d0c-4586-bf30-867c8896e3de}.txt`（4,146 B）：
   `mce: [Hardware Error]: CPU 0: Machine Check Exception: 4 Bank 0: b200000080060001`、`Machine check: Processor Context Corrupt`、`Kernel panic - not syncing: Fatal local machine check`。
   该 VM 配额只有 4.06 GB（`memory.max=4030595072`）。
2. **18:24:44 · Hyper-V 侧** — `Hyper-V-VmSwitch` 删除该 VM 端口 `62146F41-…`，即 Windows 观察到的是「VM 没了」，与 panic 同一秒。
3. **18:24:44 / 18:30:55 / 18:48:41 · 内存压力** — System 日志事件 26「Windows - 虚拟内存不足」，两次事件 2004 `Resource-Exhaustion-Detector`；占用大户 Fusion360.exe 2.24 GB、MATLAB.exe 1.49 GB、DeepSeek Harness.exe 1.5 GB。物理内存 7.92 GB（单条 DDR4-2667 8 GB），FreePhysicalMemory 0.5 GB，`pagefile.sys` 16 GB、当时用量 1.6–2.4 GB。
4. **更早的硬件不稳定** — System 1001 `WER-SystemErrorReporting` 连续 BSOD：`0x0000012b(0xc00002c4)` 11-27 11:51、`0x1a(0x41790)` 11-27 11:48、`0x1a` 11-26 22:58、`0x133` 11-26 20:50、`0x1e` 11-26 16:21、`0x1a` 11-23 22:42、`0x1a` 11-22 22:45、`0x4e` 11-21 17:22；minidump 在 `C:\WINDOWS\Minidump`（最新 `112726-5468-01.dmp`）。
5. **内存被判坏** — 2026-11-26 21:10 事件 1001 `Memory-Diagnostic-Task-Handler`：「Windows 已从这台电脑中删除了错误的内存区域」。`WHEA-Logger` 无事件落盘，11-28 19:21 另有一次事件 41/6008 意外关机。

**判读**：配置层无异常（服务齐、发行版注册表完整、vhdx 可写）。真正让 WSL 掉线的是 guest 内的 MCE：`Processor Context Corrupt` 属不可恢复，内核直接 panic，宿主只能回收 VM。`E_UNEXPECTED` 是 WSL CLI 对「实例在创建窗口期消失」的通用措辞，不代表注册表或服务坏了。

## 3. 一键恢复（apply + rollback，先 dry-run）

只读预演（不改任何状态，只打印将要做什么）：

```powershell
wsl.exe --list --verbose
Get-Service WslService, vmcompute | Format-Table Name, Status, StartType
# dry-run：只报告 Ubuntu 是否可达，不 terminate、不 shutdown
wsl.exe -d Ubuntu -u deploy --exec /bin/echo probe-ok
```

确认 probe 失败后，按下面的顺序恢复（**逐级升级，前一步成功就停**）：

```powershell
# 第 1 级：只终止这一个发行版，不动 WSL 服务
wsl.exe --terminate Ubuntu
wsl.exe -d Ubuntu -u deploy --exec /bin/echo ok

# 第 2 级：仍失败时重启 WSL 服务（会连带结束 docker-desktop 的 WSL 后端）
Restart-Service -Name WslService

# 第 3 级（破坏性，须先报批）：整栈关闭后重开
# wsl.exe --shutdown
```

**回滚**：本文档的三个动作都不改持久配置。第 1、2 级随时可直接 `wsl -d Ubuntu` 重开；第 3 级等价于重启 WSL，无残留。若想撤销任何加速措施（`.wslconfig` 里的内存上限），删掉对应键后 `wsl --shutdown` 即可回到默认。

## 4. 复现前的环境建议（不改代码）

- `.wslconfig` 别把 `memory` 压到 4 GB 以下：这次的 VM 只有 4.06 GB，宿主同时跑 Fusion/MATLAB 时很容易把 guest 推到 OOM 边界；参数改了要 `wsl --shutdown` 才生效。
- 内存子系统已被 Windows 判过「错误区域」（见证据 5）。MCE 与连续 BSOD 指向同一根因，跑长时验收前先保证单机负载可控，别把「VM 掉了」误判成 gate 缺陷。
- 每次验收前跑 `node scripts/verify-wsl-gate.mjs --dry-run --probe`：它只读探测发行版、`dsh`/`pnpm`/`zstd`、两个 profile 与模型路由，先把环境问题和代码问题分开。

## 5. 验收脚本（票 03 交付物）

`scripts/verify-wsl-gate.mjs`（ESM，英文注释）把手工流水线固化成 5 步，每步都可单独跳过：

| 步 | 做什么 | 关键断言 |
|---|---|---|
| 1 | 预检：发行版可达、`dsh`/`pnpm`/`zstd`/`node`、两个 profile、`cordis.patch.yml` 模型路由、billion-context 是否装进 `gate-ptc` | `S1.WSL_REACHABLE`、`S1.BIN.*`、`S1.MODEL_ROUTE_PATCH` |
| 2 | 把 `dsh-gate-*.tgz` 拷进 `~/build/`（文件名带 sha256 前 8 位，绕开 pnpm 对同名同版本 `file:` tarball 的 store 复用）并装进 `gate-ptc` 与 `gate-accept` | `S2.INSTALLED.<profile>` = tarball 版本 |
| 3 | 只改 billion-context **JSON 配置**：去 BOM、`compress.protectedUserPatterns` 加 `"<gate-loaded>"`、从 `protectedTools` 摘掉 `gate_load`（写前打时间戳备份，绝不改源码） | `S3.PROTECTED_PATTERNS`、`S3.NO_DEAD_PROTECTED_TOOLS`、`S3.CONFIG_NO_BOM` |
| 4 | 跑 `dsh --profile gate-ptc --json` 的真实多步任务（先 `gate_search` → `gate_load` → 换一步 `gate_invoke`） | `PTC_GATE_SEARCH_CALLED`、`PTC_GATE_LOAD_CALLED`、`PTC_GATE_INVOKE_CALLED`、`PTC_INVOKE_IN_LATER_STEP`、`PTC_INVOKE_MARKER`、`PTC_LOADED_MESSAGE_PRESENT`、`PTC_LOADED_LISTS_TARGET`、`PTC_LOADED_NO_FULL_INDEX`、`PTC_TAIL_SUPPRESSED` |
| 5 | 跑 `dsh --profile gate-accept --json` 的 native 任务 | `NATIVE_NO_LOADED_MESSAGE`、`NATIVE_NO_TAIL_MESSAGE`、`NATIVE_NO_TAG_TEXT` |

断言的地基是**会话存档**（`~/.dsh/sessions/<cwd 编码>/session-<uuid>/session.v4.jsonl.zstd`）而不是 NDJSON：只有存档里有 `source.kind` 与 `surfaceOp`，能区分「还在活跃上下文」和「已被折叠」。存档是多帧 zstd，node 的 `zlib.zstdDecompressSync` 只解第一帧，所以脚本用 `zstd -dc` CLI 解码，再按 `surfaceOp`（`"append"` 入表面、`{"op":"replace","startSeq":n,"endSeq":m}` 折叠）重建活跃表面。

```
node scripts/verify-wsl-gate.mjs --dry-run              # 只打印命令与检查计划，零 WSL 变更
node scripts/verify-wsl-gate.mjs --dry-run --probe      # 额外跑只读的第 1 步
node scripts/verify-wsl-gate.mjs --tarball dist/dsh-gate-0.9.0.tgz --report report.json
```

两个辅助脚本可单独重放，便于复核单条断言或修配置：

- `scripts/wsl/session-assert.cjs <ndjson> <ptc|native> <sessionsRoot> <marker> <targetTool> [0|1]`
- `scripts/wsl/billion-config.cjs <file> '<gate-loaded>' <apply|check> [profileDir...]`

**基线提示**：本分支（`feat/gate-loaded-tail-refactor` 之上）里 `lib/gate.js` 的增量块仍带「本次会话已加载 N 个」全集索引、尾块仍复用 `<gate-loaded>` 标签，所以步骤 4 的 `PTC_LOADED_NO_FULL_INDEX` 与 `PTC_TAIL_SUPPRESSED` 要等票 01/02 合入才会转绿 —— 这两条是留给它们的验收闸门，不是脚本缺陷。

## 6. 复现本诊断的只读命令

```powershell
wsl.exe --version
Get-Service WslService, LxssManager, vmcompute, HvHost, hns, vmms -ErrorAction SilentlyContinue | Format-Table Name, Status, StartType
Get-ChildItem "$env:LOCALAPPDATA\Temp\wsl-crashes" | Sort-Object LastWriteTime -Descending | Select-Object -First 3 Name, Length, LastWriteTime
Get-WinEvent -FilterHashtable @{ LogName='System'; StartTime=(Get-Date).AddDays(-9) } |
  Where-Object { $_.ProviderName -match 'WSL|Lxss|Hyper-V|Resource-Exhaustion|Kernel-Power|WER-SystemErrorReporting' } |
  Select-Object -First 40 TimeCreated, Id, ProviderName, @{ n='Msg'; e={ ($_.Message -split "\r?\n")[0] } }
```
