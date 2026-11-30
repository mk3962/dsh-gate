#!/usr/bin/env node
/**
 * billion-config.cjs — make billion-context.json protect <gate-loaded>.
 *
 * Runs INSIDE WSL. Config-only by design: billion-context source code must never
 * be patched (the ticket forbids it), so everything here happens in the JSON file.
 *
 * What it enforces:
 *   - the file stays UTF-8 without BOM (DSH's JSON.parse chokes on a BOM);
 *   - compress.protectedUserPatterns contains "<gate-loaded>";
 *   - any dead protectedTools entry "gate_load" (top level or under compress) is
 *     removed, because matching by tool name is a no-op in PTC freeze mode: every
 *     tool is dispatched through run_code, and protecting run_code would pin the
 *     whole history.
 *
 * Usage:
 *   node billion-config.cjs <file> <pattern> <apply|check> [<profileDir>] [<profileDir>...]
 *
 * Output: one JSON document between the <<<JSON / JSON>>> fences:
 *   { file, changed, wrote, hadBom, bomAfter, bytes, validJson, backup,
 *     protectedUserPatterns, topLevelProtectedTools, compressProtectedTools,
 *     billionContext: { "<profileDir>": true|false }, error }
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const argv = process.argv.slice(2);
const file = argv[0];
const pattern = argv[1];
const apply = argv[2] === "apply";
const profileDirs = argv.slice(3);

const out = {
  file,
  changed: false,
  wrote: false,
  existed: false,
  hadBom: false,
  bomAfter: false,
  bytes: 0,
  validJson: false,
  backup: null,
  protectedUserPatterns: [],
  topLevelProtectedTools: null,
  compressProtectedTools: null,
  billionContext: {},
  exists: false,
  error: null,
};

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function withoutBom(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    out.hadBom = true;
    return buffer.subarray(3);
  }
  return buffer;
}

function pruneDeadTool(holder, label) {
  if (!isObject(holder) || !Array.isArray(holder.protectedTools)) return false;
  const before = holder.protectedTools.length;
  const kept = holder.protectedTools.filter((name) => name !== "gate_load");
  if (kept.length === before) return false;
  if (kept.length === 0) delete holder.protectedTools;
  else holder.protectedTools = kept;
  return true;
}

try {
  let doc = {};
  if (fs.existsSync(file)) {
    out.existed = true;
    doc = JSON.parse(withoutBom(fs.readFileSync(file)).toString("utf8"));
    if (!isObject(doc)) throw new Error("config root is not a JSON object");
  }
  if (!isObject(doc.compress)) {
    if (doc.compress !== undefined) throw new Error("compress is present but is not an object");
    doc.compress = {};
  }
  if (!Array.isArray(doc.compress.protectedUserPatterns)) doc.compress.protectedUserPatterns = [];
  const patterns = doc.compress.protectedUserPatterns.filter((item) => typeof item === "string" && item.length > 0);
  if (patterns.indexOf(pattern) < 0) patterns.push(pattern);
  const before = JSON.stringify(doc);
  doc.compress.protectedUserPatterns = patterns;
  pruneDeadTool(doc, "top");
  pruneDeadTool(doc.compress, "compress");
  out.changed = JSON.stringify(doc) !== before;

  if (apply && (out.changed || out.hadBom || !out.existed)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (out.existed) {
      out.backup = file + ".bak-" + new Date().toISOString().replace(/[:.]/g, "-");
      fs.copyFileSync(file, out.backup);
    }
    fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n", { encoding: "utf8" });
    out.wrote = true;
  }

  out.exists = fs.existsSync(file);
  const bytes = out.exists ? fs.readFileSync(file) : Buffer.alloc(0);
  out.bytes = bytes.length;
  out.bomAfter = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  if (out.exists) {
    const reparsed = JSON.parse(withoutBom(bytes).toString("utf8"));
    out.validJson = true;
    out.protectedUserPatterns = reparsed.compress && reparsed.compress.protectedUserPatterns ? reparsed.compress.protectedUserPatterns : [];
    out.topLevelProtectedTools = reparsed.protectedTools === undefined ? null : reparsed.protectedTools;
    out.compressProtectedTools = reparsed.compress && reparsed.compress.protectedTools !== undefined ? reparsed.compress.protectedTools : null;
  } else {
    // check mode on a host that never wrote the file: report it, do not invent a parse error.
    out.validJson = true;
    out.protectedUserPatterns = doc.compress && doc.compress.protectedUserPatterns ? doc.compress.protectedUserPatterns : [];
  }
} catch (error) {
  out.error = String(error && error.message ? error.message : error);
}

for (const dir of profileDirs) {
  const candidates = [
    path.join(dir, "node_modules", "billion-context"),
    path.join(dir, "node_modules", "@deepseek-ai", "billion-context"),
  ];
  out.billionContext[dir] = candidates.some((candidate) => fs.existsSync(candidate));
}

process.stdout.write("<<<JSON\n" + JSON.stringify(out) + "\nJSON>>>\n");
