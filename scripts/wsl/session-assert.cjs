#!/usr/bin/env node
/**
 * session-assert.cjs — assert dsh-gate behaviour from one dsh --json run.
 *
 * Runs INSIDE WSL (needs the "zstd" CLI, because session files are zstd-compressed
 * JSONL and node's zlib helper only decodes the first frame of a concatenated file).
 *
 * Usage:
 *   node session-assert.cjs <ndjson> <ptc|native> <sessionsRoot> <marker> <targetTool> <0|1>
 *
 * Output: one JSON document between the <<<JSON / JSON>>> fences on stdout, shaped
 *   { checks: [{ id, status, detail }], stats: { ... } }
 * status is PASS | WARN | FAIL. Exit code is always 0; the caller aggregates.
 *
 * PTC assertions (freeze mode: signatures are delivered in a dedicated
 * <gate-loaded> user message instead of the tool result, and <gate-tail> is
 * suppressed while every loaded tool is still covered):
 *   PTC_GATE_SEARCH_CALLED      the model searched the catalog
 *   PTC_GATE_LOAD_CALLED        the model loaded the target tool
 *   PTC_GATE_INVOKE_CALLED      the model invoked a tool through the gate
 *   PTC_INVOKE_IN_LATER_STEP    the invoke happened in a later run_code call (new step)
 *   PTC_INVOKE_MARKER           the invoke really executed (marker in a tool result)
 *   PTC_LOADED_MESSAGE_PRESENT  an ACTIVE user message carries source.kind=gate-loaded
 *   PTC_LOADED_LISTS_TARGET     that message lists the target tool
 *   PTC_LOADED_NO_FULL_INDEX    it has no full "本次会话已加载 N 个" index line
 *   PTC_TAIL_SUPPRESSED         no active <gate-tail> while the surface is not folded
 * Native assertions (host tool-registry already exposes free tools):
 *   NATIVE_NO_LOADED_MESSAGE / NATIVE_NO_TAIL_MESSAGE / NATIVE_NO_TAG_TEXT
 * Takeover assertions (mode "takeover", ticket 11): the host's repeat-tool-reminder must be
 * suppressed while the gate's own guard still fires — only a real session can prove the
 * listener order is right (unit tests use simulated listeners and miss it).
 *   TAKEOVER_HOST_REMINDER_SUPPRESSED / TAKEOVER_GATE_REMINDER_PRESENT
 */
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const argv = process.argv.slice(2);
const ndjsonPath = argv[0];
const mode = argv[1];
const sessionsRoot = argv[2];
const marker = argv[3] || "";
const targetTool = argv[4] || "";
const allowIndex = argv[5] === "1";

const checks = [];
const stats = {};

function add(id, status, detail) {
  checks.push({ id, status, detail: detail === undefined ? "" : String(detail) });
}

function emit() {
  const payload = JSON.stringify({ checks, stats });
  process.stdout.write("<<<JSON\n" + payload + "\nJSON>>>\n");
}

function readNdjson(file) {
  const text = fs.readFileSync(file, "utf8");
  const events = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      events.push({ type: "__unparsed", raw: trimmed.slice(0, 200) });
    }
  }
  return events;
}

/**
 * Result text of one tool_result line. Two shapes exist: dsh --json emits
 * { result: "<text>" } (and sometimes "content"), while the session store emits
 * { data: { message: { content: [{ text }] } } }. Accept all of them.
 */
function resultTextOf(event) {
  if (!event) return "";
  const message = event.data && event.data.message;
  const blocks = message && Array.isArray(message.content) ? message.content : [];
  const fromMessage = blocks.map((block) => (block && typeof block.text === "string" ? block.text : "")).join("\n");
  if (fromMessage) return fromMessage;
  if (typeof event.result === "string") return event.result;
  if (Array.isArray(event.content)) {
    return event.content.map((block) => (block && typeof block.text === "string" ? block.text : "")).join("\n");
  }
  if (typeof event.data === "string") return event.data;
  return "";
}

function messageOf(event) {
  const data = event && event.data;
  return data && data.message !== undefined ? data.message : data;
}

function textOfMessage(event) {
  const message = messageOf(event);
  const blocks = message && Array.isArray(message.content) ? message.content : [];
  return blocks.map((block) => (block && typeof block.text === "string" ? block.text : "")).join("\n");
}

function sourceKindOf(event) {
  const message = messageOf(event);
  const source = message && message.source;
  return source && typeof source === "object" ? String(source.kind || "") : "";
}

function findSessionDir(root, id) {
  // dsh prints the full directory id ("session-<uuid>"); tolerate a bare uuid too.
  const wanted = id.indexOf("session-") === 0 ? id : "session-" + id;
  const queue = [{ dir: root, depth: 0 }];
  while (queue.length) {
    const item = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(item.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(item.dir, entry.name);
      if (entry.name === wanted) return full;
      if (item.depth < 2) queue.push({ dir: full, depth: item.depth + 1 });
    }
  }
  return undefined;
}

function decodeSession(dir) {
  const names = ["session.v4.jsonl.zstd", "session.v3.jsonl.zstd", "session.jsonl.zstd", "session.v4.jsonl"];
  for (const name of names) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) continue;
    if (name.endsWith(".zstd")) {
      const decoded = spawnSync("zstd", ["-dc", file], { maxBuffer: 512 * 1024 * 1024 });
      if (decoded.status !== 0 || !decoded.stdout) {
        return { file, error: "zstd -dc failed: " + String(decoded.stderr || "").slice(0, 300) };
      }
      return { file, text: decoded.stdout.toString("utf8") };
    }
    return { file, text: fs.readFileSync(file, "utf8") };
  }
  return { error: "no session jsonl file found in " + dir };
}

/**
 * Rebuild the active surface: events with surfaceOp "append" join the surface,
 * a replace/remove op (billion-context folding) drops the covered seq range and
 * marks the session as folded. Anything else is history only.
 */
function surfaceOf(events) {
  const active = new Map();
  let folded = false;
  for (const event of events) {
    if (!event) continue;
    const op = event.surfaceOp;
    if (op === "append") {
      active.set(event.seq, event);
      continue;
    }
    if (op && typeof op === "object") {
      const start = typeof op.startSeq === "number" ? op.startSeq : op.start;
      const end = typeof op.endSeq === "number" ? op.endSeq : op.end;
      if (typeof start === "number") {
        folded = true;
        for (const key of Array.from(active.keys())) {
          if (key >= start && key <= (typeof end === "number" ? end : start)) active.delete(key);
        }
      } else if (op.op === "remove" || op.op === "replace" || op.op === "compress") {
        folded = true;
      }
    } else if (op === "remove" || op === "replace" || op === "compress") {
      folded = true;
    }
  }
  return { active: Array.from(active.values()), folded };
}

function main() {
  if (!ndjsonPath || !mode) {
    add("ASSERT_USAGE", "FAIL", "usage: session-assert.cjs <ndjson> <ptc|native> <sessionsRoot> <marker> <targetTool> <0|1>");
    emit();
    return;
  }
  let ndjson;
  try {
    ndjson = readNdjson(ndjsonPath);
  } catch (error) {
    add("NDJSON_READABLE", "FAIL", String(error && error.message ? error.message : error));
    emit();
    return;
  }
  const sessionEvent = ndjson.find((event) => event && event.type === "session" && event.sessionId);
  const finalEvent = ndjson.find((event) => event && event.type === "final");
  const toolCalls = ndjson.filter((event) => event && event.type === "tool_call");
  const toolResults = ndjson.filter((event) => event && event.type === "tool_result");
  const codePrograms = toolCalls.map((event) => JSON.stringify(event.input || {}));
  const allCode = codePrograms.join("\n---PROGRAM---\n");
  const allResults = toolResults.map(resultTextOf).join("\n---RESULT---\n");
  stats.ndjsonEvents = ndjson.length;
  stats.toolCalls = toolCalls.length;
  stats.toolResults = toolResults.length;
  stats.programs = codePrograms.length;
  stats.finalTextLength = finalEvent && typeof finalEvent.text === "string" ? finalEvent.text.length : 0;

  if (!sessionEvent) {
    add("NDJSON_SESSION_EVENT", "FAIL", "no {\"type\":\"session\"} event — the run never started");
    emit();
    return;
  }
  add("NDJSON_SESSION_EVENT", "PASS", sessionEvent.sessionId);

  const sessionDir = findSessionDir(sessionsRoot, sessionEvent.sessionId);
  if (!sessionDir) {
    add("SESSION_DIR_FOUND", "FAIL", "no session directory for " + sessionEvent.sessionId + " under " + sessionsRoot);
    emit();
    return;
  }
  add("SESSION_DIR_FOUND", "PASS", sessionDir);
  const decoded = decodeSession(sessionDir);
  if (decoded.error) {
    add("SESSION_DECODED", "FAIL", decoded.error);
    emit();
    return;
  }
  add("SESSION_DECODED", "PASS", decoded.file);

  const events = decoded.text.split("\n").filter(Boolean).map((line) => {
    try {
      return JSON.parse(line);
    } catch {
      return { type: "__unparsed" };
    }
  });
  const surface = surfaceOf(events);
  stats.sessionEvents = events.length;
  stats.activeSurfaceNodes = surface.active.length;
  stats.folded = surface.folded;
  stats.sessionBytes = fs.statSync(decoded.file).size;

  const activeUser = surface.active.filter((event) => event && event.type === "user/message");
  const activeLoaded = activeUser.filter((event) => sourceKindOf(event) === "gate-loaded");
  const activeTail = activeUser.filter((event) => sourceKindOf(event) === "gate-tail");
  const activeLoadedText = activeLoaded.map(textOfMessage).join("\n");
  stats.activeGateLoaded = activeLoaded.length;
  stats.activeGateTail = activeTail.length;

  if (mode === "ptc") {
    const target = targetTool || "gate_search";
    add("PTC_GATE_SEARCH_CALLED", allCode.indexOf("gate_search") >= 0 ? "PASS" : "FAIL",
      allCode.indexOf("gate_search") >= 0 ? "a run_code program referenced gate_search" : "the model never searched the catalog");

    const loadProgram = codePrograms.findIndex((code) => code.indexOf("gate_load") >= 0 && code.indexOf(target) >= 0);
    add("PTC_GATE_LOAD_CALLED", loadProgram >= 0 ? "PASS" : "FAIL",
      loadProgram >= 0 ? "program #" + (loadProgram + 1) + " loaded " + target : "no program called gate_load(" + target + ")");

    const invokeProgram = codePrograms.findIndex((code) => code.indexOf("gate_invoke") >= 0 && code.indexOf(target) >= 0);
    add("PTC_GATE_INVOKE_CALLED", invokeProgram >= 0 ? "PASS" : "FAIL",
      invokeProgram >= 0 ? "program #" + (invokeProgram + 1) + " invoked " + target : "no program called gate_invoke(" + target + ")");

    const laterStep = loadProgram >= 0 && invokeProgram > loadProgram;
    add("PTC_INVOKE_IN_LATER_STEP", laterStep ? "PASS" : "FAIL",
      laterStep ? "load in program #" + (loadProgram + 1) + ", invoke in program #" + (invokeProgram + 1) + " (separate step, tool table re-admitted)"
        : "load and invoke were not in separate later steps — PTC admission would reject the call");

    const markerHit = marker.length > 0 && allResults.indexOf(marker) >= 0;
    add("PTC_INVOKE_MARKER", markerHit ? "PASS" : "FAIL",
      markerHit ? "a tool result contains " + marker : "marker " + marker + " never appeared in a tool result (the tool did not really run)");

    add("PTC_LOADED_MESSAGE_PRESENT", activeLoaded.length > 0 ? "PASS" : "FAIL",
      activeLoaded.length > 0 ? activeLoaded.length + " active <gate-loaded> message(s)" : "no active user/message with source.kind=gate-loaded");

    const listsTarget = activeLoadedText.indexOf(target) >= 0;
    add("PTC_LOADED_LISTS_TARGET", listsTarget ? "PASS" : "FAIL",
      listsTarget ? "active <gate-loaded> mentions " + target : "active <gate-loaded> does not mention " + target);

    const hasIndex = /本次会话已加载\s*\d+\s*个/.test(activeLoadedText) || /already loaded\s+\d+\s+(tools|items)/i.test(activeLoadedText);
    add("PTC_LOADED_NO_FULL_INDEX", hasIndex ? (allowIndex ? "WARN" : "FAIL") : "PASS",
      hasIndex ? "active <gate-loaded> still carries the full loaded-tool index line" : "no full index line inside <gate-loaded>");

    const tailSuppressed = activeTail.length === 0 && surface.folded === false;
    add("PTC_TAIL_SUPPRESSED", tailSuppressed ? "PASS" : "FAIL",
      activeTail.length > 0 ? activeTail.length + " active <gate-tail> message(s) before any folding"
        : surface.folded ? "no <gate-tail>, but the surface was folded — self-heal path not exercised" : "no <gate-tail> before folding");
  } else if (mode === "takeover") {
    // 接管验收（票 11）：同一个会话里连续重复调用之后，宿主的 repeat-tool-reminder
    // 必须被 gate 抑制到 0 条，而 gate 自己的提醒仍然要在场。
    //
    // 为什么要在这里测：单元测试用的是模拟监听器，宿主监听器的注册顺序一旦搞错，
    // 单测全绿而真机双提醒（0.10.0 首轮就栽在这上面）。只有真机会话能证明顺序对。
    //
    // ⚠️ 「宿主提醒 0 条」本身**不能**当作通过的证据：宿主的判据只认连续相同调用，
    // PTC 下 run_code 与内层 bash 交替落事件会把链重置，所以 0 条也可能是「压根没触发」。
    // 只断言 0 条会得到一个永远为绿、却什么都证明不了的检查（首版就栽在这）。
    // 因此先证明**运行有效**：gate 自己的护栏必须在本会话里真的响过；否则整次判 FAIL。
    const userEvents = events.filter((event) => event && event.type === "user/message");
    const hostReminders = userEvents.filter((event) => sourceKindOf(event) === "repeat-tool-reminder");
    const gateReminders = userEvents.filter((event) => sourceKindOf(event) === "gate-repeat-guard");
    stats.hostReminders = hostReminders.length;
    stats.gateReminders = gateReminders.length;

    // 前提：这次运行必须真的产生了「重复」这一事实，否则后面两条断言都是空转。
    const fired = gateReminders.length > 0;
    add("TAKEOVER_RUN_MEANINGFUL", fired ? "PASS" : "FAIL",
      fired ? "the gate guard fired " + gateReminders.length + " time(s) in this session, so the repeats were real"
        : "the gate guard never fired — the model did not actually repeat the same call, so this run proves nothing (re-run with a stricter prompt)");

    // 主断言：给了「确实有重复」这个前提之后，宿主那一条必须一条都没有。
    const suppressed = fired && hostReminders.length === 0;
    add("TAKEOVER_HOST_REMINDER_SUPPRESSED", suppressed ? "PASS" : "FAIL",
      suppressed
        ? "gate guard fired " + gateReminders.length + " time(s) and zero repeat-tool-reminder reached the surface"
        : !fired
          ? "not judged: the run had no real repeat (see TAKEOVER_RUN_MEANINGFUL)"
          : hostReminders.length + " repeat-tool-reminder message(s) reached the surface — the takeover did not run (check listener order: ctx.on needs { prepend: true })");

    // 对照：gate 自己那条不许被误删。
    add("TAKEOVER_GATE_REMINDER_PRESENT", gateReminders.length > 0 ? "PASS" : "FAIL",
      gateReminders.length > 0 ? gateReminders.length + " gate-repeat-guard message(s) preserved"
        : "no gate-repeat-guard message — the takeover must not suppress the gate's own reminder");
  } else {
    const userEvents = events.filter((event) => event && event.type === "user/message");
    const anyLoaded = userEvents.some((event) => sourceKindOf(event) === "gate-loaded");
    const anyTail = userEvents.some((event) => sourceKindOf(event) === "gate-tail");
    const anyTagText = userEvents.map(textOfMessage).join("\n");
    add("NATIVE_NO_LOADED_MESSAGE", anyLoaded ? "FAIL" : "PASS",
      anyLoaded ? "native session contains a gate-loaded user message" : "zero gate-loaded user messages");
    add("NATIVE_NO_TAIL_MESSAGE", anyTail ? "FAIL" : "PASS",
      anyTail ? "native session contains a gate-tail user message" : "zero gate-tail user messages");
    const tagHit = anyTagText.indexOf("<gate-loaded>") >= 0 || anyTagText.indexOf("<gate-tail>") >= 0;
    add("NATIVE_NO_TAG_TEXT", tagHit ? "FAIL" : "PASS",
      tagHit ? "a user message contains a <gate-loaded>/<gate-tail> literal" : "no <gate-loaded>/<gate-tail> literal in any user message");
    const finished = finalEvent && finalEvent.reason && finalEvent.reason.kind;
    add("NATIVE_RUN_COMPLETED", finished ? "PASS" : "WARN", finished ? String(finished) : "no final event in the NDJSON");
  }

  emit();
}

main();
