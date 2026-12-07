#!/usr/bin/env node
/**
 * verify-wsl-gate.mjs — reproducible WSL2 acceptance harness for dsh-gate.
 *
 * Why this exists: dsh-gate must be verified against a real model inside WSL
 * (profile "gate-ptc" for PTC freeze mode, "gate-accept" for native mode) before a
 * release. Done by hand, the sequence differed every time. This script encodes the
 * sequence, the assertions and the evidence collection.
 *
 * Host safety: read-only with respect to Windows. It never calls "wsl --shutdown",
 * never restarts services, never edits the registry or policies. Inside WSL it writes
 * only to <build-dir> (tarball copies, NDJSON, temp work dirs) and to the
 * billion-context JSON file (timestamped backup first). billion-context SOURCE CODE
 * is never modified — the ticket forbids it.
 *
 * Steps:
 *   1. preflight — distro reachable, dsh/pnpm/zstd present, profiles + model route ready.
 *   2. install   — copy dsh-gate-*.tgz into <build-dir> and install it into both profiles.
 *   3. config    — billion-context.json: no BOM, protectedUserPatterns contains
 *                  "<gate-loaded>", no dead "gate_load" in protectedTools.
 *   4. PTC run   — dsh --profile <ptc> --json "<search/load/invoke task>", then assert
 *                  from the session store: discovery, load, invoke, an ACTIVE
 *                  <gate-loaded> with the signature and without the full index, and
 *                  no <gate-tail> before folding.
 *   5. native run — dsh --profile <native> --json "ok", assert zero <gate-loaded> /
 *                  <gate-tail> injection.
 *
 * Usage:
 *   node scripts/verify-wsl-gate.mjs --dry-run
 *   node scripts/verify-wsl-gate.mjs --dry-run --probe
 *   node scripts/verify-wsl-gate.mjs --tarball dist/dsh-gate-0.9.0.tgz
 *
 * Exit codes: 0 = every executed check passed, 1 = at least one FAIL, 2 = usage error.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HELPER_DIR = path.join(HERE, "wsl");

/* ------------------------------------------------------------------ options */

const DEFAULTS = {
  distro: "Ubuntu",
  user: "deploy",
  linuxHome: "/home/deploy",
  binDir: "/home/deploy/.local/bin",
  buildDir: "/home/deploy/build",
  dshHome: "/home/deploy/.dsh",
  mountRoot: "/mnt",
  profilePtc: "gate-ptc",
  profileNative: "gate-accept",
  configPath: "/home/deploy/.config/billion-context/billion-context.json",
  targetTool: "job_list",
  marker: "PTC_VERIFY_INVOKE_OK",
  tarball: null,
  report: null,
  runTimeoutMs: 300000,
  stepTimeoutMs: 180000,
  dryRun: false,
  probe: false,
  allowLoadedIndex: false,
  requireBillionContext: false,
  keepTemp: false,
  skipInstall: false,
  skipConfig: false,
  skipPtc: false,
  skipNative: false,
  skipTakeover: false,
  help: false,
};

const USAGE = [
  "Usage: node scripts/verify-wsl-gate.mjs [options]",
  "",
  "  --dry-run                     print the command and check plan; mutate nothing in WSL",
  "  --probe                       with --dry-run, still run the read-only step-1 checks",
  "  --tarball <path>              host path to dsh-gate-*.tgz (default: newest under cwd/, cwd/dist, cwd/..)",
  "  --distro <name>               WSL distro               (default: Ubuntu)",
  "  --user <name>                 WSL user                 (default: deploy)",
  "  --linux-home <path>           WSL home                 (default: /home/deploy)",
  "  --bin-dir <path>              WSL bin dir (dsh, pnpm)  (default: /home/deploy/.local/bin)",
  "  --build-dir <path>            WSL tarball/artifact dir (default: /home/deploy/build)",
  "  --dsh-home <path>             WSL DSH home             (default: /home/deploy/.dsh)",
  "  --profile-ptc <name>          PTC profile              (default: gate-ptc)",
  "  --profile-native <name>       native profile           (default: gate-accept)",
  "  --config-path <path>          billion-context.json path",
  "  --target-tool <name>          on-demand tool the PTC task must load and invoke",
  "  --marker <text>               literal the PTC task prints after a successful invoke",
  "  --allow-loaded-index          downgrade 'no full index in <gate-loaded>' to WARN",
  "  --require-billion-context     make 'billion-context not installed' a FAIL instead of WARN",
  "  --skip-install | --skip-config | --skip-ptc | --skip-native | --skip-takeover",
  "  --run-timeout-ms <n>          per dsh run timeout, ms      (default: 300000)",
  "  --step-timeout-ms <n>         per WSL command timeout, ms  (default: 180000)",
  "  --report <path>               write the machine-readable report JSON here",
  "  --keep-temp                   keep the generated WSL scripts on this host",
  "  -h, --help                    show this help",
].join("\n");

function parseArgs(argv) {
  const opts = { ...DEFAULTS };
  const str = new Set([
    "tarball", "distro", "user", "linux-home", "bin-dir", "build-dir", "dsh-home",
    "profile-ptc", "profile-native", "config-path", "target-tool", "marker", "report",
  ]);
  const num = new Set(["run-timeout-ms", "step-timeout-ms"]);
  const bool = new Set([
    "dry-run", "probe", "allow-loaded-index", "require-billion-context", "keep-temp",
    "skip-install", "skip-config", "skip-ptc", "skip-native", "skip-takeover", "help",
  ]);
  const camel = (name) => name.replace(/-([a-z])/g, (_, char) => char.toUpperCase());
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "-h") { opts.help = true; continue; }
    if (!token.startsWith("--")) throw new Error("unexpected argument: " + token);
    const eq = token.indexOf("=");
    const name = eq >= 0 ? token.slice(2, eq) : token.slice(2);
    const inline = eq >= 0 ? token.slice(eq + 1) : undefined;
    const key = camel(name);
    if (bool.has(name)) {
      opts[key] = inline === undefined ? true : !/^(0|false|no)$/i.test(inline);
      continue;
    }
    if (!str.has(name) && !num.has(name)) throw new Error("unknown option: --" + name);
    let value = inline;
    if (value === undefined) {
      i += 1;
      value = argv[i];
      if (value === undefined) throw new Error("missing value for --" + name);
    }
    if (num.has(name)) {
      const parsed = Number(value);
      if (!Number.isFinite(parsed) || parsed <= 0) throw new Error("--" + name + " expects a positive number");
      opts[key] = Math.round(parsed);
    } else {
      opts[key] = value;
    }
  }
  return opts;
}

/* ---------------------------------------------------------------- reporting */

const checks = [];
const notes = [];

function record(id, status, detail) {
  checks.push({ id, status, detail: detail === undefined ? "" : String(detail) });
  console.log("  [" + status + "] " + id + (detail ? " — " + detail : ""));
}

const pass = (id, detail) => record(id, "PASS", detail);
const warn = (id, detail) => record(id, "WARN", detail);
const skip = (id, detail) => record(id, "SKIP", detail);
const fail = (id, detail) => record(id, "FAIL", detail);
const passed = (id, ok, detail) => (ok ? pass(id, detail) : fail(id, detail));
const step = (n, title) => console.log("\n== step " + n + " — " + title + " ==");

/* ------------------------------------------------------------ WSL plumbing */

const shq = (value) => "'" + String(value).replace(/'/g, "'\\''") + "'";

function toWslPath(hostPath, mountRoot) {
  const abs = path.resolve(hostPath);
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(abs);
  if (match) {
    return String(mountRoot || "/mnt").replace(/\/+$/, "") + "/" + match[1].toLowerCase() + "/" + match[2].replace(/\\/g, "/");
  }
  if (abs.startsWith("/")) return abs;
  throw new Error("cannot map host path into WSL: " + hostPath);
}

// Created on first use so that --help / usage errors leave no directory behind.
let tempRoot = null;
let scriptSeq = 0;

function tempDir() {
  if (tempRoot === null) tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-gate-wsl-"));
  return tempRoot;
}

function writeTempScript(body) {
  scriptSeq += 1;
  const file = path.join(tempDir(), "step-" + scriptSeq + ".sh");
  fs.writeFileSync(file, "#!/usr/bin/env bash\n" + body.replace(/\r\n/g, "\n") + "\n", "utf8");
  return file;
}

/** Decode the JSON payload a remote script printed between the <<<JSON / JSON>>> fences. */
function extractPayload(stdout) {
  const open = stdout.lastIndexOf("<<<JSON");
  const close = stdout.lastIndexOf("JSON>>>");
  if (open < 0 || close < 0 || close < open) return undefined;
  try {
    return JSON.parse(stdout.slice(open + "<<<JSON".length, close).trim());
  } catch {
    return undefined;
  }
}

function runRemote(opts, label, body, options) {
  const settings = options || {};
  const scriptFile = writeTempScript(body);
  const started = Date.now();
  const result = spawnSync(
    "wsl.exe",
    ["-d", opts.distro, "-u", opts.user, "--", "bash", toWslPath(scriptFile, opts.mountRoot)],
    { encoding: "utf8", timeout: settings.timeoutMs || opts.stepTimeoutMs, maxBuffer: 128 * 1024 * 1024 },
  );
  const elapsed = Date.now() - started;
  if (result.error) throw new Error(label + " could not start: " + result.error.message);
  const stdout = result.stdout || "";
  const stderr = result.stderr || "";
  if (!settings.quiet) console.log("  $ " + label + " (exit " + result.status + ", " + elapsed + " ms)");
  return { status: result.status, stdout, stderr, payload: extractPayload(stdout), elapsed };
}

/** Path of a helper script on the WSL side (helpers live next to this file). */
function helperPath(opts, name) {
  const hostFile = path.join(HELPER_DIR, name);
  if (!fs.existsSync(hostFile)) throw new Error("helper script missing: " + hostFile);
  return toWslPath(hostFile, opts.mountRoot);
}

const REMOTE_PATH = 'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"';

/* ------------------------------------------------------------------- helpers */

function newestTarball() {
  const dirs = [process.cwd(), path.join(process.cwd(), "dist"), path.join(process.cwd(), "..")];
  const found = [];
  for (const dir of dirs) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !/^dsh-gate-.*\.tgz$/.test(entry.name)) continue;
      const full = path.join(dir, entry.name);
      found.push({ full, mtime: fs.statSync(full).mtimeMs });
    }
  }
  found.sort((a, b) => b.mtime - a.mtime);
  return found.length ? found[0].full : null;
}

function describeTarball(file) {
  if (!file || !fs.existsSync(file)) return null;
  const stat = fs.statSync(file);
  const sha256 = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  let version;
  const extracted = spawnSync("tar", ["-xzOf", file, "package/package.json"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (extracted.status === 0 && extracted.stdout) {
    try {
      version = JSON.parse(extracted.stdout).version;
    } catch {
      version = undefined;
    }
  }
  return { path: file, bytes: stat.size, sha256, version };
}

const REGEX_SPECIALS = ".*+?^$()|[]{}\\";
const escapeRe = (value) => {
  let out = "";
  for (const char of String(value)) out += REGEX_SPECIALS.includes(char) ? "\\" + char : char;
  return out;
};

/* --------------------------------------------------------------- step bodies */

function preflightBody(opts) {
  const lines = [
    "set -uo pipefail",
    'echo "KERNEL $(uname -r)"',
    'echo "DISTRO ' + opts.distro + '"',
    'echo "RUNAS $(id -un)"',
  ];
  for (const bin of [opts.binDir + "/dsh", opts.binDir + "/pnpm"]) {
    lines.push(
      "if [ -x " + shq(bin) + " ]; then echo \"BIN_OK " + bin + " $(" + shq(bin) + " --version 2>/dev/null | head -1)\"; else echo \"BIN_MISSING " + bin + "\"; fi",
    );
  }
  lines.push(
    'if command -v zstd >/dev/null 2>&1; then echo "ZSTD_OK $(command -v zstd)"; else echo "ZSTD_MISSING"; fi',
    'if command -v node >/dev/null 2>&1; then echo "NODE_OK $(node --version)"; else echo "NODE_MISSING"; fi',
  );
  for (const profile of [opts.profilePtc, opts.profileNative]) {
    const dir = opts.dshHome + "/profiles/" + profile;
    lines.push(
      "if [ -f " + shq(dir + "/package.json") + " ]; then echo \"PROFILE_OK " + profile + "\"; else echo \"PROFILE_MISSING " + profile + "\"; fi",
      "if [ -f " + shq(dir + "/cordis.patch.yml") + " ]; then echo \"PATCH_OK " + profile + "\"; else echo \"PATCH_MISSING " + profile + "\"; fi",
      "gate_ver=$(node -p \"require('" + dir + "/node_modules/dsh-gate/package.json').version\" 2>/dev/null || true)",
      "if [ -n \"$gate_ver\" ]; then echo \"GATE_INSTALLED " + profile + " $gate_ver\"; else echo \"GATE_ABSENT " + profile + "\"; fi",
      "if [ -d " + shq(dir + "/node_modules/billion-context") + " ] || [ -d " + shq(dir + "/node_modules/@deepseek-ai/billion-context") + " ]; then echo \"BILLION_OK " + profile + "\"; else echo \"BILLION_ABSENT " + profile + "\"; fi",
    );
  }
  lines.push(
    "if [ -f " + shq(opts.dshHome + "/.env") + " ]; then echo \"ENV_FILE_OK\"; else echo \"ENV_FILE_MISSING\"; fi",
    "if [ -w " + shq(opts.buildDir) + " ]; then echo \"BUILD_DIR_OK " + opts.buildDir + "\"; else echo \"BUILD_DIR_MISSING " + opts.buildDir + "\"; fi",
    "if [ -w " + shq(opts.linuxHome) + " ]; then echo \"HOME_WRITABLE\"; else echo \"HOME_READONLY\"; fi",
  );
  return lines.join("\n");
}

function copyBody(opts, remoteTarball, hostTarball) {
  return [
    "set -uo pipefail",
    "mkdir -p " + shq(opts.buildDir),
    "cp " + shq(toWslPath(hostTarball, opts.mountRoot)) + " " + shq(remoteTarball),
    "ls -l " + shq(remoteTarball),
  ].join("\n");
}

function installBody(opts, remoteTarball) {
  const lines = [
    "set -uo pipefail",
    REMOTE_PATH,
    "tar_ver=$(tar -xzOf " + shq(remoteTarball) + " package/package.json | node -p \"JSON.parse(require('fs').readFileSync(0,'utf8')).version\")",
    'echo "TARBALL_VERSION $tar_ver"',
  ];
  for (const profile of [opts.profilePtc, opts.profileNative]) {
    const dir = opts.dshHome + "/profiles/" + profile;
    lines.push(
      'echo "INSTALL_BEGIN ' + profile + '"',
      "dsh plugin --profile " + shq(profile) + " add " + shq("file:" + remoteTarball) + " 2>&1 | tail -12",
      'echo "INSTALL_EXIT ' + profile + ' $?"',
      "installed=$(node -p \"require('" + dir + "/node_modules/dsh-gate/package.json').version\" 2>/dev/null || echo none)",
      'echo "INSTALLED_VERSION ' + profile + ' $installed"',
    );
  }
  return lines.join("\n");
}

function configBody(opts, apply) {
  return [
    "set -uo pipefail",
    REMOTE_PATH,
    "if ! command -v node >/dev/null 2>&1; then echo NODE_MISSING; exit 0; fi",
    "node " + shq(helperPath(opts, "billion-config.cjs")) + " "
      + [opts.configPath, "<gate-loaded>", apply ? "apply" : "check", opts.dshHome + "/profiles/" + opts.profilePtc, opts.dshHome + "/profiles/" + opts.profileNative].map(shq).join(" "),
  ].join("\n");
}

function runBody(opts, profile, prompt, ndjsonFile, errFile, workDir) {
  return [
    "set -uo pipefail",
    REMOTE_PATH,
    "mkdir -p " + shq(workDir) + " " + shq(path.posix.dirname(ndjsonFile)),
    "cd " + shq(workDir),
    "rm -f " + shq(ndjsonFile) + " " + shq(errFile),
    "timeout " + Math.ceil(opts.runTimeoutMs / 1000) + "s dsh --profile " + shq(profile) + " --json " + shq(prompt) + " > " + shq(ndjsonFile) + " 2> " + shq(errFile),
    'echo "RUN_EXIT $?"',
    'echo "NDJSON_BYTES $(wc -c < " + shq(ndjsonFile) + ")"',
    "if [ -s " + shq(errFile) + " ]; then echo ERR_HEAD; head -4 " + shq(errFile) + "; fi",
    "exit 0",
  ].join("\n");
}

function analyzeBody(opts, ndjsonFile, mode) {
  const emptyId = mode.toUpperCase() + "_NDJSON_EMPTY";
  return [
    "set -uo pipefail",
    REMOTE_PATH,
    "if [ ! -s " + shq(ndjsonFile) + " ]; then echo '<<<JSON'; echo '{\"checks\":[{\"id\":\"" + emptyId + "\",\"status\":\"FAIL\",\"detail\":\"dsh produced no NDJSON\"}]}'; echo 'JSON>>>'; exit 0; fi",
    "node " + shq(helperPath(opts, "session-assert.cjs")) + " "
      + [ndjsonFile, mode, opts.dshHome + "/sessions", opts.marker, opts.targetTool, opts.allowLoadedIndex ? "1" : "0"].map(shq).join(" "),
  ].join("\n");
}

/* ------------------------------------------------------------------- prompts */

const PTC_PROMPT = [
  "Run three real steps, one run_code program per step; do not fake or summarize.",
  'Step 1: tools.gate_search({ query: "__TARGET__" }) and print its JSON result.',
  'Step 2: tools.gate_load({ names: ["__TARGET__"] }) and print the returned fields loaded and unknown.',
  'Step 3, in a NEW separate run_code call: tools.gate_invoke({ tool: "__TARGET__", arguments: {} })',
  "and print the first 200 characters of the result prefixed with __MARKER__.",
].join(" ");

const NATIVE_PROMPT = "Reply with exactly: ok";

/**
 * Takeover prompt (ticket 11): four identical bash calls, one per run_code program.
 * The host's repeat-tool-reminder fires at 3 consecutive identical calls and the gate's
 * guard fires too — after the takeover only ONE of them may reach the surface.
 *
 * The tool is deliberately "bash": every entry of repeatGuard.exclude (wait_agent,
 * todo_write, list_agents, job_list, team_task_list) is transparent and would never
 * trigger either guard, so using one of them makes the run prove nothing.
 */
const TAKEOVER_PROMPT = [
  "Repeat the SAME run_code program SIX times, one program per step, and change NOTHING between steps.",
  "The program body must be byte-for-byte identical every time; copy it exactly as written here:",
  "const r = await tools.bash({ command: \"echo TAKEOVER_PROBE\", description: \"repeat probe\" });",
  "inspect(r);",
  "Do not add comments, do not rephrase, do not vary whitespace, do not call any other tool.",
  "Do not stop early for any reason — six repetitions, then print DONE.",
].join(" ");

const fill = (template, opts) => template.split("__TARGET__").join(opts.targetTool).split("__MARKER__").join(opts.marker);

/* ---------------------------------------------------------------------- main */

function plan(title, lines) {
  console.log("  [plan] " + title);
  for (const line of lines) console.log("         " + line);
}

function billionContextCheck(opts, installed) {
  const detail = "billion-context not installed in " + opts.profilePtc
    + " — compress.protectedUserPatterns cannot take effect until it is installed there";
  if (installed) pass("S1.BILLION_CONTEXT_INSTALLED", "billion-context present in " + opts.profilePtc);
  else if (opts.requireBillionContext) fail("S1.BILLION_CONTEXT_INSTALLED", detail);
  else warn("S1.BILLION_CONTEXT_INSTALLED", detail);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return 0;
  }
  if (process.platform !== "win32") {
    console.error("This harness drives wsl.exe and only runs on Windows hosts.");
    return 2;
  }

  const tarball = describeTarball(opts.tarball ? path.resolve(opts.tarball) : newestTarball());
  if (opts.tarball && !tarball) {
    console.error("tarball not found: " + opts.tarball);
    return 2;
  }
  const remoteTarball = tarball
    ? path.posix.join(opts.buildDir, "dsh-gate-" + (tarball.version || "0.0.0") + "-" + tarball.sha256.slice(0, 8) + ".tgz")
    : path.posix.join(opts.buildDir, "dsh-gate-unknown.tgz");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const artifacts = path.posix.join(opts.buildDir, "verify-" + stamp);
  const ptcNdjson = path.posix.join(artifacts, "ptc.ndjson");
  const ptcErr = path.posix.join(artifacts, "ptc.err");
  const nativeNdjson = path.posix.join(artifacts, "native.ndjson");
  const nativeErr = path.posix.join(artifacts, "native.err");
  const takeoverNdjson = path.posix.join(artifacts, "takeover.ndjson");
  const takeoverErr = path.posix.join(artifacts, "takeover.err");

  console.log("dsh-gate WSL acceptance harness");
  console.log("  mode          : " + (opts.dryRun ? "DRY-RUN (no WSL mutation)" : "EXECUTE"));
  console.log("  distro        : " + opts.distro + " (user " + opts.user + ")");
  console.log("  dsh home      : " + opts.dshHome);
  console.log("  profiles      : " + opts.profilePtc + " (PTC), " + opts.profileNative + " (native)");
  console.log("  target tool   : " + opts.targetTool + "   marker: " + opts.marker);
  console.log("  config        : " + opts.configPath);
  console.log("  tarball       : " + (tarball
    ? tarball.path + " (" + tarball.bytes + " B, v" + (tarball.version || "?") + ", sha256 " + tarball.sha256.slice(0, 12) + ")"
    : "(none found — pass --tarball; steps 2 and 4-5 will fail)"));

  /* step 1 ---------------------------------------------------------------- */
  step(1, "preflight — distro, binaries, profiles, model route");
  const preflight = preflightBody(opts);
  if (opts.dryRun && !opts.probe) {
    plan("wsl.exe -d " + opts.distro + " -u " + opts.user + " -- bash <preflight>", preflight.split("\n").slice(2, 12));
    skip("S1.PREFLIGHT", "dry-run: read-only probe not executed (add --probe)");
  } else {
    const result = runRemote(opts, "preflight", preflight);
    const out = result.stdout;
    const kernel = /KERNEL (.+)/.exec(out);
    passed("S1.WSL_REACHABLE", Boolean(kernel), kernel ? kernel[1].trim() : "distro unreachable: " + result.stderr.trim().slice(0, 300));
    if (!kernel) {
      console.log("  ---- WSL stderr ----\n" + result.stderr.trim().slice(0, 1500));
      fail("S1.BLOCKED", "step 1 failed; later steps would fail too, nothing was mutated");
      return finish(opts, { tarball, artifacts: null });
    }
    for (const bin of [opts.binDir + "/dsh", opts.binDir + "/pnpm"]) {
      const line = new RegExp("BIN_OK " + escapeRe(bin) + " (.+)").exec(out);
      passed("S1.BIN." + path.posix.basename(bin), Boolean(line),
        line ? path.posix.basename(bin) + " " + line[1].trim() : "missing " + bin + " (non-interactive shells need the absolute path)");
    }
    const zstd = /ZSTD_OK .+/.exec(out);
    passed("S1.ZSTD", Boolean(zstd), zstd ? zstd[0].trim() : "zstd CLI missing — session assertions need it (apt-get install zstd)");
    const node = /NODE_OK .+/.exec(out);
    passed("S1.NODE", Boolean(node), node ? node[0].trim() : "node missing in WSL");
    for (const profile of [opts.profilePtc, opts.profileNative]) {
      passed("S1.PROFILE." + profile, out.includes("PROFILE_OK " + profile), out.includes("PROFILE_OK " + profile) ? "profile present" : "profile missing: " + profile);
    }
    const patchOk = out.includes("PATCH_OK " + opts.profilePtc) && out.includes("PATCH_OK " + opts.profileNative);
    passed("S1.MODEL_ROUTE_PATCH", patchOk, patchOk
      ? "cordis.patch.yml present in both profiles (opencode-go route)"
      : "cordis.patch.yml missing — a fresh profile would call api.deepseek.com and fail on auth/balance");
    billionContextCheck(opts, out.includes("BILLION_OK " + opts.profilePtc));
    for (const profile of [opts.profilePtc, opts.profileNative]) {
      const installed = new RegExp("GATE_INSTALLED " + escapeRe(profile) + " (\\S+)").exec(out);
      if (installed) pass("S1.GATE_INSTALLED." + profile, "dsh-gate@" + installed[1]);
      else warn("S1.GATE_INSTALLED." + profile, "dsh-gate not installed in " + profile + " yet (step 2 installs it)");
    }
    if (!out.includes("ENV_FILE_OK")) warn("S1.DSH_ENV", "no ~/.dsh/.env — check OPENCODE_GO_API_KEY before steps 4-5");
    passed("S1.HOME_WRITABLE", out.includes("HOME_WRITABLE"), out.includes("HOME_WRITABLE") ? opts.linuxHome + " writable" : opts.linuxHome + " is read-only");
  }

  /* step 2 ---------------------------------------------------------------- */
  step(2, "install — copy the tarball into WSL and install it into both profiles");
  if (opts.skipInstall) {
    skip("S2.INSTALL", "--skip-install");
  } else if (!tarball) {
    if (opts.dryRun) {
      plan("copy + install", [
        "no dsh-gate-*.tgz found under cwd/, cwd/dist or cwd/.. ",
        "build one first: npm pack   (then re-run with --tarball <path> to plan the real copy)",
        "dsh plugin --profile " + opts.profilePtc + " add file:<build-dir>/dsh-gate-<version>-<sha8>.tgz",
        "dsh plugin --profile " + opts.profileNative + " add file:<build-dir>/dsh-gate-<version>-<sha8>.tgz",
      ]);
      skip("S2.INSTALL", "dry-run: no tarball to plan a copy for");
    } else {
      fail("S2.TARBALL", "no dsh-gate-*.tgz found; build one with npm pack or pass --tarball <path>");
    }
  } else if (opts.dryRun) {
    plan("copy + install", [
      "cp " + toWslPath(tarball.path, opts.mountRoot) + " " + remoteTarball,
      "dsh plugin --profile " + opts.profilePtc + " add file:" + remoteTarball,
      "dsh plugin --profile " + opts.profileNative + " add file:" + remoteTarball,
      "note: the copy name carries sha256[0:8] — pnpm reuses its store when a file: tarball keeps the same path and version",
    ]);
    skip("S2.INSTALL", "dry-run: nothing copied, nothing installed");
  } else {
    const copy = runRemote(opts, "copy tarball", copyBody(opts, remoteTarball, tarball.path));
    passed("S2.TARBALL_COPIED", copy.status === 0 && copy.stdout.includes(path.posix.basename(remoteTarball)), copy.stdout.trim() || copy.stderr.trim().slice(0, 300));
    if (copy.status !== 0) {
      fail("S2.INSTALL", "tarball copy failed");
    } else {
      const install = runRemote(opts, "install into both profiles", installBody(opts, remoteTarball), { timeoutMs: opts.stepTimeoutMs * 3 });
      const out = install.stdout;
      const tarVersion = /TARBALL_VERSION (\S+)/.exec(out);
      if (tarVersion) notes.push("tarball package version: " + tarVersion[1]);
      for (const profile of [opts.profilePtc, opts.profileNative]) {
        const version = new RegExp("INSTALLED_VERSION " + escapeRe(profile) + " (\\S+)").exec(out);
        const ok = Boolean(version) && version[1] !== "none" && (!tarVersion || version[1] === tarVersion[1]);
        passed("S2.INSTALLED." + profile, ok, version
          ? "installed " + version[1] + (tarVersion ? " (tarball " + tarVersion[1] + ")" : "")
          : "install produced no version — see the install log below");
      }
      if (/ERR!|npm error/.test(out)) console.log("  ---- install log tail ----\n" + out.split("\n").slice(-14).join("\n"));
    }
  }

  /* step 3 ---------------------------------------------------------------- */
  step(3, "billion-context config — protectedUserPatterns, BOM, dead protectedTools");
  if (opts.skipConfig) {
    skip("S3.CONFIG", "--skip-config");
  } else if (opts.dryRun && !opts.probe) {
    plan("node scripts/wsl/billion-config.cjs " + opts.configPath + " '<gate-loaded>' apply", [
      "strip a UTF-8 BOM if present, then JSON.parse",
      "compress.protectedUserPatterns += '<gate-loaded>' (deduplicated, non-empty strings only)",
      "drop 'gate_load' from protectedTools (top level and compress) — name matching is a no-op in PTC mode",
      "back up to <file>.bak-<timestamp> before writing; billion-context source is never touched",
    ]);
    skip("S3.CONFIG", "dry-run: config neither read nor written");
  } else {
    const apply = !opts.dryRun;
    const result = runRemote(opts, "billion-context config" + (apply ? " (apply)" : " (check)"), configBody(opts, apply));
    const payload = result.payload;
    if (!payload) {
      fail("S3.CONFIG_READ", "config helper returned no JSON: " + (result.stderr.trim() || result.stdout.trim()).slice(0, 300));
    } else if (payload.error) {
      fail("S3.CONFIG_VALID_JSON", payload.error);
    } else {
      const exists = payload.exists === true && payload.bytes > 0;
      const summary = payload.file + " (" + payload.bytes + " B, changed=" + payload.changed + ", wrote=" + payload.wrote
        + (payload.backup ? ", backup=" + payload.backup : "") + ")";
      if (!exists && !apply) {
        warn("S3.CONFIG_VALID_JSON", "config file does not exist yet (" + payload.file + "); an execute run creates it with the required keys");
      } else {
        passed("S3.CONFIG_VALID_JSON", payload.validJson === true, summary);
        passed("S3.CONFIG_NO_BOM", payload.hadBom !== true && payload.bomAfter !== true,
          payload.hadBom ? "BOM found and stripped (DSH JSON.parse would have failed)" : "no BOM before or after");
        const patterns = Array.isArray(payload.protectedUserPatterns) ? payload.protectedUserPatterns : [];
        passed("S3.PROTECTED_PATTERNS", patterns.indexOf("<gate-loaded>") >= 0, "protectedUserPatterns = " + JSON.stringify(patterns));
        const deadTop = Array.isArray(payload.topLevelProtectedTools) && payload.topLevelProtectedTools.indexOf("gate_load") >= 0;
        const deadCompress = Array.isArray(payload.compressProtectedTools) && payload.compressProtectedTools.indexOf("gate_load") >= 0;
        passed("S3.NO_DEAD_PROTECTED_TOOLS", !deadTop && !deadCompress,
          "protectedTools top=" + JSON.stringify(payload.topLevelProtectedTools) + " compress=" + JSON.stringify(payload.compressProtectedTools));
      }
      const installed = Boolean(payload.billionContext && payload.billionContext[opts.dshHome + "/profiles/" + opts.profilePtc]);
      if (installed) pass("S3.BILLION_CONTEXT_IN_GATE_PTC", "billion-context present in " + opts.profilePtc);
      else if (opts.requireBillionContext) fail("S3.BILLION_CONTEXT_IN_GATE_PTC", "billion-context missing in " + opts.profilePtc + " — the patterns cannot take effect");
      else warn("S3.BILLION_CONTEXT_IN_GATE_PTC", "billion-context missing in " + opts.profilePtc + " — the patterns cannot take effect until it is installed");
    }
  }

  /* step 4 ---------------------------------------------------------------- */
  step(4, "PTC run — the model must discover, load and invoke " + opts.targetTool);
  const ptcPrompt = fill(PTC_PROMPT, opts);
  if (opts.skipPtc) {
    skip("S4.PTC_RUN", "--skip-ptc");
  } else if (opts.dryRun) {
    plan("dsh --profile " + opts.profilePtc + " --json <ptc task>", [
      "timeout " + Math.ceil(opts.runTimeoutMs / 1000) + "s dsh --profile " + opts.profilePtc + " --json '" + ptcPrompt.slice(0, 150) + "...' > " + ptcNdjson,
      "then: node scripts/wsl/session-assert.cjs " + ptcNdjson + " ptc " + opts.dshHome + "/sessions " + opts.marker + " " + opts.targetTool,
      "assert PTC_GATE_SEARCH_CALLED, PTC_GATE_LOAD_CALLED, PTC_GATE_INVOKE_CALLED, PTC_INVOKE_IN_LATER_STEP,",
      "       PTC_INVOKE_MARKER, PTC_LOADED_MESSAGE_PRESENT, PTC_LOADED_LISTS_TARGET,",
      "       PTC_LOADED_NO_FULL_INDEX, PTC_TAIL_SUPPRESSED",
    ]);
    skip("S4.PTC_RUN", "dry-run: model not called");
  } else {
    const run = runRemote(opts, "dsh --profile " + opts.profilePtc,
      runBody(opts, opts.profilePtc, ptcPrompt, ptcNdjson, ptcErr, path.posix.join(artifacts, "work-ptc")),
      { timeoutMs: opts.runTimeoutMs + 60000 });
    const exitMatch = /RUN_EXIT (\d+)/.exec(run.stdout);
    const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;
    passed("S4.PTC_RUN_EXIT", exitCode === 0,
      (exitMatch ? "exit " + exitCode : "no exit marker") + ", " + (/NDJSON_BYTES \d+/.exec(run.stdout) || ["NDJSON_BYTES ?"])[0]);
    if (exitCode === 124) fail("S4.PTC_RUN_TIMEOUT", "the model run exceeded " + opts.runTimeoutMs + " ms");
    if (exitCode !== 0) console.log("  ---- dsh stderr head ----\n" + (run.stdout.split("ERR_HEAD")[1] || "").trim().slice(0, 1500));
    const analysis = runRemote(opts, "assert PTC session store", analyzeBody(opts, ptcNdjson, "ptc"));
    if (!analysis.payload) {
      fail("S4.PTC_ANALYSIS", "session analyzer returned no JSON: " + (analysis.stderr.trim() || analysis.stdout.trim()).slice(0, 400));
    } else {
      for (const check of analysis.payload.checks || []) record(check.id, check.status, check.detail);
      if (analysis.payload.stats) notes.push("PTC stats: " + JSON.stringify(analysis.payload.stats));
    }
  }

  /* step 5 ---------------------------------------------------------------- */
  step(5, "native run — zero <gate-loaded> / <gate-tail> injection");
  if (opts.skipNative) {
    skip("S5.NATIVE_RUN", "--skip-native");
  } else if (opts.dryRun) {
    plan("dsh --profile " + opts.profileNative + " --json '" + NATIVE_PROMPT + "'", [
      "timeout " + Math.ceil(opts.runTimeoutMs / 1000) + "s dsh --profile " + opts.profileNative + " --json '" + NATIVE_PROMPT + "' > " + nativeNdjson,
      "then: node scripts/wsl/session-assert.cjs " + nativeNdjson + " native " + opts.dshHome + "/sessions " + opts.marker + " " + opts.targetTool,
      "assert NATIVE_NO_LOADED_MESSAGE, NATIVE_NO_TAIL_MESSAGE, NATIVE_NO_TAG_TEXT, NATIVE_RUN_COMPLETED",
    ]);
    skip("S5.NATIVE_RUN", "dry-run: model not called");
  } else {
    const run = runRemote(opts, "dsh --profile " + opts.profileNative,
      runBody(opts, opts.profileNative, NATIVE_PROMPT, nativeNdjson, nativeErr, path.posix.join(artifacts, "work-native")),
      { timeoutMs: opts.runTimeoutMs + 60000 });
    const exitMatch = /RUN_EXIT (\d+)/.exec(run.stdout);
    const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;
    passed("S5.NATIVE_RUN_EXIT", exitCode === 0, exitMatch ? "exit " + exitCode : "no exit marker");
    if (exitCode !== 0) console.log("  ---- dsh stderr head ----\n" + (run.stdout.split("ERR_HEAD")[1] || "").trim().slice(0, 1500));
    const analysis = runRemote(opts, "assert native session store", analyzeBody(opts, nativeNdjson, "native"));
    if (!analysis.payload) {
      fail("S5.NATIVE_ANALYSIS", "session analyzer returned no JSON: " + (analysis.stderr.trim() || analysis.stdout.trim()).slice(0, 400));
    } else {
      for (const check of analysis.payload.checks || []) record(check.id, check.status, check.detail);
      if (analysis.payload.stats) notes.push("native stats: " + JSON.stringify(analysis.payload.stats));
    }
  }

  /* step 6 ---------------------------------------------------------------- */
  // A/B 对照：关掉护栏跑一次（宿主提醒应当出现），再打开跑一次（宿主提醒必须消失）。
  //
  // 为什么必须 A/B：「宿主提醒 = 0 条」单独看毫无意义 —— 宿主的判据只认连续相同调用，
  // PTC 下 run_code 与内层 bash 交替落事件会把链重置，所以 0 条完全可能只是「压根没触发」。
  // 首版只断言 0 条，去掉 prepend 注入缺陷后仍然全绿，等于什么都没测到。
  // 只有先证明「关掉时它会来」，才能把「打开时它不来」算作接管的功劳。
  step(6, "takeover A/B — guard off must SHOW the host reminder, guard on must HIDE it");
  const guardPath = path.posix.join(opts.dshHome, "gate.json");
  const setGuard = (enabled) => runRemote(opts, "set repeatGuard.enabled=" + enabled, [
    "set -uo pipefail",
    REMOTE_PATH,
    "node -e " + shq(
      'const fs=require("fs");const p=process.argv[1];const v=process.argv[2]==="1";'
      + 'const j=JSON.parse(fs.readFileSync(p,"utf8"));'
      + 'j.repeatGuard=Object.assign({},j.repeatGuard,{enabled:v});'
      + 'fs.writeFileSync(p,JSON.stringify(j,null,2),"utf8");'
      + 'process.stdout.write("<<<JSON\\n"+JSON.stringify({enabled:v})+"\\nJSON>>>")'
    ) + " " + shq(guardPath) + " " + (enabled ? "1" : "0"),
    "exit 0",
  ].join("\n"), { quiet: true });

  if (opts.skipTakeover) {
    skip("S6.TAKEOVER_AB", "--skip-takeover");
  } else if (opts.dryRun) {
    plan("A/B takeover probe on " + opts.profilePtc, [
      "A: set repeatGuard.enabled=false, run 4 identical bash calls -> expect host repeat-tool-reminder > 0",
      "B: set repeatGuard.enabled=true,  run the same task          -> expect host repeat-tool-reminder === 0",
      "then: node scripts/wsl/session-assert.cjs <ndjson> takeover " + opts.dshHome + "/sessions",
      "assert TAKEOVER_BASELINE_HOST_REMINDER (off), TAKEOVER_HOST_REMINDER_SUPPRESSED (on), TAKEOVER_GATE_REMINDER_PRESENT",
      "the OFF run is what proves the probe can see a host reminder at all",
    ]);
    skip("S6.TAKEOVER_AB", "dry-run: model not called");
  } else {
    // ---- A: 护栏关，宿主提醒应当出现（这是整段的地基，允许重试）-------------
    // 基线为什么可以重试：A 段要建立的不是「接管的功劳」，而是「这个探针确实能看见
    // 宿主提醒」这个前提。前提没建立起来属于**运行无效**（模型没按要求重复），
    // 重跑一次重新取证是正当的；B 段则一次都不许重试，否则就是在挑结果。
    const OFF_ATTEMPTS = 2;
    let offHost = 0;
    let offGate = 0;
    let offSet = null;
    let offAnalysis = null;
    for (let attempt = 1; attempt <= OFF_ATTEMPTS && offHost === 0; attempt += 1) {
      offSet = setGuard(false);
      if (!offSet.payload) { fail("S6.GUARD_OFF", "could not set repeatGuard.enabled=false"); break; }
      const tag = attempt === 1 ? "" : "-retry" + attempt;
      const offNdjson = path.posix.join(artifacts, "takeover-off" + tag + ".ndjson");
      const offErr = path.posix.join(artifacts, "takeover-off" + tag + ".err");
      const offRun = runRemote(opts, "dsh --profile " + opts.profilePtc + " (guard OFF, attempt " + attempt + ")",
        runBody(opts, opts.profilePtc, TAKEOVER_PROMPT, offNdjson, offErr, path.posix.join(artifacts, "work-takeover-off" + tag)),
        { timeoutMs: opts.runTimeoutMs + 60000 });
      const offExit = /RUN_EXIT (\d+)/.exec(offRun.stdout);
      if (attempt === 1) passed("S6.TAKEOVER_OFF_EXIT", offExit && Number(offExit[1]) === 0, offExit ? "exit " + offExit[1] : "no exit marker");
      offAnalysis = runRemote(opts, "assert guard-OFF session store", analyzeBody(opts, offNdjson, "takeover"));
      const offStats = (offAnalysis.payload && offAnalysis.payload.stats) || {};
      offHost = Number(offStats.hostReminders || 0);
      offGate = Number(offStats.gateReminders || 0);
      if (offHost > 0) break;
      if (attempt < OFF_ATTEMPTS) console.log("  (baseline) attempt " + attempt + " produced no host reminder — retrying once");
    }
    if (offSet && offSet.payload) pass("S6.GUARD_OFF", "repeatGuard.enabled=false for the baseline run");

    // ---- B: 护栏开，宿主提醒必须消失（不重试）-----------------------------
    const onSet = setGuard(true);
    if (!onSet.payload) fail("S6.GUARD_ON", "could not set repeatGuard.enabled=true");
    else pass("S6.GUARD_ON", "repeatGuard.enabled=true for the takeover run");
    const onNdjson = path.posix.join(artifacts, "takeover-on.ndjson");
    const onErr = path.posix.join(artifacts, "takeover-on.err");
    const onRun = runRemote(opts, "dsh --profile " + opts.profilePtc + " (guard ON)",
      runBody(opts, opts.profilePtc, TAKEOVER_PROMPT, onNdjson, onErr, path.posix.join(artifacts, "work-takeover-on")),
      { timeoutMs: opts.runTimeoutMs + 60000 });
    const onExit = /RUN_EXIT (\d+)/.exec(onRun.stdout);
    passed("S6.TAKEOVER_ON_EXIT", onExit && Number(onExit[1]) === 0, onExit ? "exit " + onExit[1] : "no exit marker");
    const onAnalysis = runRemote(opts, "assert guard-ON session store", analyzeBody(opts, onNdjson, "takeover"));

    const onStats = (onAnalysis.payload && onAnalysis.payload.stats) || {};
    const onHost = Number(onStats.hostReminders || 0);
    const onGate = Number(onStats.gateReminders || 0);

    // 地基：关了护栏还看不到宿主提醒，说明这次运行根本没制造出「连续相同调用」，
    // B 段的「0 条」就只是没触发，不能算接管生效。
    passed("S6.TAKEOVER_BASELINE_HOST_REMINDER", offHost > 0,
      offHost > 0
        ? "guard OFF: host reminder seen " + offHost + " time(s), gate reminder " + offGate + " — the probe can observe a host reminder"
        : "guard OFF: no host reminder in " + OFF_ATTEMPTS + " attempts — the runs never produced a real repeat, "
          + "so part B proves nothing (the host fires only on CONSECUTIVE identical calls)");

    passed("S6.TAKEOVER_HOST_REMINDER_SUPPRESSED", offHost > 0 && onHost === 0,
      onHost === 0
        ? "guard ON: host reminder dropped from " + offHost + " to 0"
        : "guard ON: host reminder still present " + onHost + " time(s) — takeover did not run (ctx.on needs { prepend: true })");

    passed("S6.TAKEOVER_GATE_REMINDER_PRESENT", onGate > 0,
      onGate > 0 ? "guard ON: gate's own reminder preserved (" + onGate + ")" : "guard ON: gate's own reminder is gone — takeover suppressed too much");

    if (onHost > 0) {
      for (const check of (onAnalysis.payload && onAnalysis.payload.checks) || []) {
        if (check.status === "FAIL") console.log("  (guard-ON note) " + check.id + ": " + check.detail);
      }
    }
    notes.push("takeover A/B stats: off={host:" + offHost + ",gate:" + offGate + "} on={host:" + onHost + ",gate:" + onGate + "}");
  }

  return finish(opts, { tarball, artifacts: opts.dryRun ? null : artifacts });
}

/* ------------------------------------------------------------------ finish */

function finish(opts, context) {
  const failures = checks.filter((check) => check.status === "FAIL");
  const warnings = checks.filter((check) => check.status === "WARN");
  const skipped = checks.filter((check) => check.status === "SKIP");
  const ok = checks.filter((check) => check.status === "PASS");

  console.log("\n== summary ==");
  console.log("  PASS " + ok.length + "  FAIL " + failures.length + "  WARN " + warnings.length + "  SKIP " + skipped.length);
  if (failures.length) {
    console.log("  failing checks:");
    for (const check of failures) console.log("    - " + check.id + ": " + check.detail);
  }
  for (const note of notes) console.log("  note: " + note);
  if (context.artifacts) {
    console.log("  artifacts inside WSL: " + context.artifacts);
    console.log("  replay one assertion by hand:");
    console.log("    node scripts/wsl/session-assert.cjs " + context.artifacts + "/ptc.ndjson ptc " + opts.dshHome + "/sessions " + opts.marker + " " + opts.targetTool);
  }

  const report = {
    generatedAt: new Date().toISOString(),
    tool: "scripts/verify-wsl-gate.mjs",
    dryRun: opts.dryRun,
    options: {
      distro: opts.distro,
      user: opts.user,
      profilePtc: opts.profilePtc,
      profileNative: opts.profileNative,
      targetTool: opts.targetTool,
      marker: opts.marker,
      configPath: opts.configPath,
      runTimeoutMs: opts.runTimeoutMs,
    },
    tarball: context.tarball
      ? { path: context.tarball.path, bytes: context.tarball.bytes, version: context.tarball.version || null, sha256: context.tarball.sha256 }
      : null,
    artifacts: context.artifacts,
    summary: { pass: ok.length, fail: failures.length, warn: warnings.length, skip: skipped.length },
    checks,
    notes,
  };
  if (opts.report) {
    const target = path.resolve(opts.report);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log("  report written: " + target);
  }
  if (tempRoot === null) {
    /* nothing was executed, nothing to clean */
  } else if (opts.keepTemp) {
    console.log("  generated scripts kept: " + tempRoot);
  } else {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
  if (opts.dryRun) return 0;
  return failures.length === 0 ? 0 : 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    // Argument problems are usage errors (exit 2); anything else is a harness bug (exit 1).
    const message = error && error.message ? error.message : String(error);
    const usage = /^(unexpected argument|unknown option|unknown flag|missing value|--\S+ expects)/.test(message);
    console.error("harness error: " + message);
    if (usage) console.error("try: node scripts/verify-wsl-gate.mjs --help");
    else if (error && error.stack) console.error(error.stack);
    process.exit(usage ? 2 : 1);
  });
