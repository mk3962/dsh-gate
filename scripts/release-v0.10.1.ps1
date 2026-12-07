# release-v0.10.1.ps1 — 发布 dsh-gate v0.10.1（单条命令绕开代理，不改全局 gitconfig）
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File scripts\release-v0.10.1.ps1 -DryRun   # 只检查不推送
#   powershell -ExecutionPolicy Bypass -File scripts\release-v0.10.1.ps1           # 真推（不可逆）
#
# 回滚：
#   git push origin :refs/tags/v0.10.1          # 删远端 tag（Release 随之失效）
#   远端 main 回退需另开审批，不在本脚本内。
param([switch]$DryRun)

$ErrorActionPreference = "Stop"
$ProxyBypass = "http://127.0.0.1:7897"
$Tag = "v0.10.1"
$Src = "integration/dsh-gate-0.10.0"

function Step($msg) { Write-Host "==> $msg" -ForegroundColor Cyan }
function Ok($msg)   { Write-Host "  OK   $msg" -ForegroundColor Green }
function Die($msg)  { Write-Host "  FAIL $msg" -ForegroundColor Red; exit 1 }

function RunGit([string[]]$GitArgs) {
  $out = & git -c "http.https://github.com.proxy=$ProxyBypass" @GitArgs
  if ($LASTEXITCODE -ne 0) { Die ("git " + ($GitArgs -join " ") + " failed (exit $LASTEXITCODE)") }
  return $out
}

Step "1/7 clean worktree"
$dirty = git status --porcelain --untracked-files=no
if ($dirty) { Die "uncommitted changes: $dirty" }
Ok "no uncommitted changes"

Step "2/7 version anchors"
$pkg = node -p "require('./package.json').version"
if ($pkg -ne "0.10.1") { Die "package.json version is $pkg, expected 0.10.1" }
if ($Tag -ne "v$pkg") { Die "tag/version mismatch" }
Ok "package.json=$pkg tag=$Tag"

Step "3/7 target commit and tag availability"
$head = (RunGit @("rev-parse","HEAD") | Out-String).Trim()
RunGit @("rev-parse","--verify",$Src) | Out-Null
$remoteTag = (RunGit @("ls-remote","--tags","origin",$Tag) | Out-String).Trim()
if ($remoteTag) { Die "remote tag already exists: $remoteTag" }
Ok ("HEAD=" + $head.Substring(0,8) + " remote tag absent")

Step "4/7 main can fast-forward"
$count = (RunGit @("rev-list","--left-right","--count","main...$Src") | Out-String).Trim()
$parts = $count -split "\s+"
$behind = [int]$parts[0]
$ahead = [int]$parts[1]
if ($behind -ne 0) { Die "main has $behind commits not in $Src; cannot ff" }
Ok "main is $ahead commits behind, fast-forward possible"

Step "5/7 gates (check + test)"
& npm run check 2>&1 | Select-Object -Last 2 | Out-Host
if ($LASTEXITCODE -ne 0) { Die "npm run check failed" }
& npm test 2>&1 | Select-String "结果:|FAIL" | Select-Object -Last 2 | Out-Host
if ($LASTEXITCODE -ne 0) { Die "npm test failed" }
Ok "gates green"

Step "6/7 remote reachability"
$ls = (RunGit @("ls-remote","--heads","origin","main") | Out-String).Trim()
if (-not $ls) { Die "ls-remote returned nothing" }
$remoteMain = ($ls -split "\s+")[0]
Ok ("origin/main=" + $remoteMain.Substring(0,8))

Step "7/7 push"
if ($DryRun) {
  Write-Host ""
  Write-Host "  [DRY-RUN] would run (not executed):" -ForegroundColor Yellow
  Write-Host "    git checkout main"
  Write-Host "    git merge --ff-only $Src"
  Write-Host "    git push origin main"
  Write-Host "    git tag $Tag"
  Write-Host "    git push origin $Tag"
  Write-Host ""
  Write-Host "  All preconditions passed. Re-run without -DryRun to push." -ForegroundColor Yellow
  exit 0
}

RunGit @("checkout","main") | Out-Null
RunGit @("merge","--ff-only",$Src) | Out-Null
RunGit @("push","origin","main") | Out-Null
RunGit @("tag",$Tag) | Out-Null
RunGit @("push","origin",$Tag) | Out-Null
Ok "pushed main and $Tag"

Write-Host ""
Write-Host "CI creates the Release from the v* tag (.github/workflows/release.yml)." -ForegroundColor Green
Write-Host "Then verify:" -ForegroundColor Green
Write-Host "  gh release view $Tag"
Write-Host "  gh release download $Tag -p *.tgz -D tmp/release-check"
Write-Host "  compare SHA256 with tmp/pack-t11b/dsh-gate-0.10.0.tgz"
