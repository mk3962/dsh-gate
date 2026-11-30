/**
 * Regression & contract tests for billion-context protection config migration (ticket 02).
 *
 * Verifies:
 *  1. Strict validation rules for `compress.protectedUserPatterns` (non-empty array of non-empty strings)
 *     and `compress.protectedTools` (must be non-empty if present, matching billion-context parser rules).
 *  2. Message normalization + `matchesProtectedUserPatterns(["<gate-loaded>"])` semantics against
 *     real `createGateUserMessage` outputs from `lib/messages.js`:
 *     - `<gate-loaded>` user message -> true
 *     - `<gate-tail>` user message -> false
 *     - `tool/result` message (even if containing "<gate-loaded>") -> false
 *  3. Host `billion-context.json` on Windows (skipped gracefully when absent / non-Windows):
 *     - No UTF-8 BOM
 *     - Valid JSON
 *     - `compress.protectedUserPatterns` includes "<gate-loaded>"
 *     - `compress.protectedTools` does not include "gate_load" (and is non-empty if present)
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createGateUserMessage } from "../lib/messages.js";

const HOST_CONFIG_PATH = "C:\\Users\\25014\\.config\\billion-context\\billion-context.json";

/**
 * Replicates billion-context's strict non-empty string array validation for
 * `protectedUserPatterns` (and `protectedTools` when present).
 */
const isValidNonEmptyPatternArray = (value) =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((item) => typeof item === "string" && item.trim().length > 0);

/**
 * Normalizes a message's text content and evaluates billion-context's
 * `matchesProtectedUserPatterns` semantics (applies only to user-role messages).
 */
const extractNormalizedUserText = (msg) => {
  if (!msg || msg.role !== "user") return null;
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .filter((block) => block && block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("\n");
  }
  return "";
};

const matchesProtectedUserPatterns = (msg, patterns) => {
  if (!isValidNonEmptyPatternArray(patterns)) return false;
  const text = extractNormalizedUserText(msg);
  if (text === null) return false;
  return patterns.some((pattern) => text.includes(pattern));
};

test("1. validates protectedUserPatterns strict config rules (non-empty string array, no blanks)", () => {
  assert.equal(isValidNonEmptyPatternArray(["<gate-loaded>"]), true);
  assert.equal(isValidNonEmptyPatternArray(["<gate-loaded>", "<other>"]), true);

  // Invalid shapes that would cause billion-context to silently discard compress config
  assert.equal(isValidNonEmptyPatternArray(undefined), false);
  assert.equal(isValidNonEmptyPatternArray(null), false);
  assert.equal(isValidNonEmptyPatternArray("<gate-loaded>"), false);
  assert.equal(isValidNonEmptyPatternArray([]), false);
  assert.equal(isValidNonEmptyPatternArray([""]), false);
  assert.equal(isValidNonEmptyPatternArray(["   "]), false);
  assert.equal(isValidNonEmptyPatternArray(["<gate-loaded>", ""]), false);
  assert.equal(isValidNonEmptyPatternArray([123]), false);
});

test("2. matchesProtectedUserPatterns matches <gate-loaded> user message and ignores <gate-tail> and tool/result", async () => {
  const patterns = ["<gate-loaded>"];

  const loadedMsg = await createGateUserMessage({
    source: { kind: "gate-loaded", agentId: "test-agent" },
    text: "<gate-loaded>\nLoaded tool: demo_tool()\n</gate-loaded>",
    idPrefix: "gate-loaded"
  });

  const tailMsg = await createGateUserMessage({
    source: { kind: "gate-tail", agentId: "test-agent" },
    text: "<gate-tail>\nLoaded tools: demo_tool\n</gate-tail>",
    idPrefix: "gate-tail"
  });

  const toolResultMsg = {
    role: "tool",
    type: "tool/result",
    toolName: "run_code",
    content: [{ type: "text", text: "<gate-loaded>echoed inside tool output</gate-loaded>" }]
  };

  assert.equal(loadedMsg.role, "user");
  assert.equal(loadedMsg.source.kind, "gate-loaded");
  assert.equal(matchesProtectedUserPatterns(loadedMsg, patterns), true);

  assert.equal(tailMsg.role, "user");
  assert.equal(tailMsg.source.kind, "gate-tail");
  assert.equal(matchesProtectedUserPatterns(tailMsg, patterns), false);

  assert.equal(matchesProtectedUserPatterns(toolResultMsg, patterns), false);
});

test("3. host billion-context.json is UTF-8 without BOM, valid JSON, and migrated cleanly", (t) => {
  if (process.platform !== "win32" || !fs.existsSync(HOST_CONFIG_PATH)) {
    t.skip("Host billion-context.json not present in this environment");
    return;
  }

  const rawBuf = fs.readFileSync(HOST_CONFIG_PATH);
  const hasUtf8Bom =
    rawBuf.length >= 3 && rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf;
  assert.equal(hasUtf8Bom, false, "billion-context.json must not have a UTF-8 BOM");

  const config = JSON.parse(rawBuf.toString("utf8"));
  assert.ok(config && typeof config === "object", "config must be a JSON object");
  assert.ok(config.compress && typeof config.compress === "object", "compress section must exist");

  const patterns = config.compress.protectedUserPatterns;
  assert.equal(
    isValidNonEmptyPatternArray(patterns),
    true,
    "compress.protectedUserPatterns must be a non-empty array of non-empty strings"
  );
  assert.equal(
    patterns.includes("<gate-loaded>"),
    true,
    "compress.protectedUserPatterns must include <gate-loaded>"
  );

  if ("protectedTools" in config.compress) {
    assert.equal(
      isValidNonEmptyPatternArray(config.compress.protectedTools),
      true,
      "compress.protectedTools must be non-empty if present"
    );
    assert.equal(
      config.compress.protectedTools.includes("gate_load"),
      false,
      "compress.protectedTools must not contain gate_load"
    );
  }
});
