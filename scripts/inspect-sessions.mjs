#!/usr/bin/env node
/**
 * Read-only local projection helper for Antigravity multi-session supervision.
 * - `list`: Query local ConversationService/ListConversations (strict loopback, no proxy).
 * - `inspect`: Combine GetConversation live runState with byte/line-incremental
 *   transcript.jsonl projection (lossless paginated USER_INPUTs, recent milestones,
 *   structured errorSignals, secret redaction, overall output byte budget).
 *
 * Zero external dependencies. Structured JSON -> stdout; diagnostics -> stderr.
 */

import fs from "node:fs";
import { createHash } from "node:crypto";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const HELP_TEXT = `inspect-sessions.mjs - Read-only supervision projection for Antigravity conversations

Usage:
  node inspect-sessions.mjs list [--running-only] [--include-archived] [--limit <N>] [--max-pages <P>] [--max-output-bytes <B>] [--timeout-ms <ms>] [--pretty]
  node inspect-sessions.mjs inspect --id <conversation-id> [--since-line <N>] [--since-byte <B>] [--since-fingerprint <hex>] [--user-limit <M>] [--tail <K>] [--max-chars <C>] [--max-output-bytes <B>] [--brain-dir <dir>] [--timeout-ms <ms>] [--pretty]
  node inspect-sessions.mjs --help

Options:
  --running-only         Filter list output to conversations not in RUN_STATE_IDLE
  --include-archived     Include archived conversations in list output
  --limit <N>            Max conversations returned by list (default: 30; 0 = unlimited within output budget)
  --max-pages <P>        Safety cap for ConversationService pagination (default: 200)
  --id <uuid>            Target conversation ID for inspect (required)
  --since-line <N>       1-based last delivered line of transcript.jsonl (default: 0)
  --since-byte <B>       Byte offset in transcript.jsonl matching --since-line (default: 0; skips prior I/O)
  --since-fingerprint    Previous cursor.fingerprint for checking the byte boundary before resume
  --user-limit <M>       Max new USER_INPUT items delivered per call (default: 25; holds cursor if more remain)
  --tail <K>             Max recent assistant/tool activity entries to return (default: 6)
  --max-chars <C>        Max characters per excerpt field (default: 320)
  --max-output-bytes <B> Target UTF-8 byte budget for stdout JSON (default: 16000, min: 2048)
  --offline              Inspect disk only, never contact ConversationService
  --brain-dir <dir>      Override brain root (default: ANTIGRAVITY_BRAIN_DIR or ~/.gemini/antigravity/brain)
  --timeout-ms <ms>      Overall loopback RPC deadline in ms (default: 15000)
  --pretty               Pretty-print JSON output (default: compact JSON to save context budget)

Examples:
  node inspect-sessions.mjs list --running-only
  node inspect-sessions.mjs inspect --id <conversation-id> --since-line 1200 --since-byte 482190 --tail 5
`;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function failUsage(msg) {
  process.stderr.write(`Error: ${msg}\nRun with --help for usage and examples.\n`);
  process.exit(2);
}

function parseIntArg(flag, val, min = 0) {
  if (val === undefined || val === "" || !/^\d+$/.test(val)) {
    failUsage(`${flag} requires a non-negative integer (got: ${String(val)})`);
  }
  const n = Number.parseInt(val, 10);
  if (!Number.isSafeInteger(n) || n < min) {
    failUsage(`${flag} must be a safe integer >= ${min} (got: ${val})`);
  }
  return n;
}

function parseArgs(argv) {
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(HELP_TEXT);
    process.exit(0);
  }
  const cmd = argv[0];
  if (cmd !== "list" && cmd !== "inspect") {
    failUsage(`Unknown subcommand "${cmd}". Expected "list" or "inspect".`);
  }
  const opts = {
    cmd,
    runningOnly: false,
    includeArchived: false,
    limit: 30,
    maxPages: 200,
    id: "",
    sinceLine: 0,
    sinceByte: 0,
    hasSinceByte: false,
    userLimit: 25,
    tail: 6,
    maxChars: 320,
    maxOutputBytes: 16000,
    brainDir: process.env.ANTIGRAVITY_BRAIN_DIR || path.join(os.homedir(), ".gemini", "antigravity", "brain"),
    timeoutMs: 15000,
    pretty: false,
  };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--offline") {
      if (cmd !== "inspect") failUsage("--offline only works with inspect");
      opts.offline = true;
    } else if (a === "--running-only") {
      opts.runningOnly = true;
    } else if (a === "--include-archived") {
      opts.includeArchived = true;
    } else if (a === "--pretty") {
      opts.pretty = true;
    } else if (a === "--limit") {
      opts.limit = parseIntArg(a, argv[++i], 0);
    } else if (a === "--max-pages") {
      opts.maxPages = parseIntArg(a, argv[++i], 1);
    } else if (a === "--id") {
      opts.id = argv[++i] || "";
    } else if (a === "--since-line") {
      opts.sinceLine = parseIntArg(a, argv[++i], 0);
    } else if (a === "--since-byte") {
      opts.sinceByte = parseIntArg(a, argv[++i], 0);
      opts.hasSinceByte = true;
    } else if (a === "--since-fingerprint") {
      opts.fingerprint = argv[++i];
      if (!/^[0-9a-f]{24}$/.test(opts.fingerprint)) failUsage("Invalid --since-fingerprint");
    } else if (a === "--user-limit") {
      opts.userLimit = parseIntArg(a, argv[++i], 1);
    } else if (a === "--tail") {
      opts.tail = parseIntArg(a, argv[++i], 1);
    } else if (a === "--max-chars") {
      opts.maxChars = parseIntArg(a, argv[++i], 40);
    } else if (a === "--max-output-bytes") {
      opts.maxOutputBytes = parseIntArg(a, argv[++i], 2048);
    } else if (a === "--brain-dir") {
      opts.brainDir = argv[++i] || "";
      if (!opts.brainDir) failUsage("--brain-dir requires a directory path");
    } else if (a === "--timeout-ms") {
      opts.timeoutMs = parseIntArg(a, argv[++i], 500);
    } else {
      failUsage(`Unknown flag "${a}".`);
    }
  }
  if (cmd === "inspect") {
    if (!opts.id) {
      failUsage("inspect requires --id <conversation-id>");
    }
    if (!/^[a-zA-Z0-9_-]{8,128}$/.test(opts.id)) {
      failUsage(`Invalid conversation id format: "${opts.id}"`);
    }
    if (opts.fingerprint && !opts.hasSinceByte) failUsage("--since-fingerprint requires --since-byte");
    if (opts.sinceByte > 0 && opts.sinceLine === 0) {
      failUsage("--since-byte > 0 requires matching --since-line from the previous cursor");
    }
  }
  return opts;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactSecrets(raw, extraSecrets = []) {
  if (raw == null) return "";
  let text = String(raw);
  for (const sec of extraSecrets) {
    if (sec && sec.length >= 6) {
      text = text.replace(new RegExp(escapeRegExp(sec), "g"), "[REDACTED]");
    }
  }
  text = text
    .replace(/^[ \t]*(?:Set-Cookie|Cookie)[ \t]*:[^\r\n]*/gim, "[REDACTED]")
    .replace(/(["'](?:set-cookie|cookie)["']\s*:\s*")((?:[^"\\\r\n]|\\.)+)(")/gi, "$1[REDACTED]$3")
    .replace(/(["'](?:set-cookie|cookie)["']\s*:\s*')((?:[^'\\\r\n]|\\.)+)(')/gi, "$1[REDACTED]$3")
    .replace(/(["'](?:set-cookie|cookie)["']\s*:\s*\[)((?:[\s,]|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')+)(\])/gi, (m, open, inner, close) =>
      /["']/.test(inner) ? `${open}"[REDACTED]"${close}` : m)
    .replace(/("\s*(?:set-cookie|cookie)\s*:\s*)((?:[^"\\\r\n]|\\.)+)(")/gi, "$1[REDACTED]$3")
    .replace(/('\s*(?:set-cookie|cookie)\s*:\s*)((?:[^'\\\r\n]|\\.)+)(')/gi, "$1[REDACTED]$3")
    .replace(/(^|[\s,{;(])((?:set-cookie|cookie)\s*[:=]\s*")((?:[^"\\\r\n]|\\.)+)(")/gi, "$1$2[REDACTED]$4")
    .replace(/(^|[\s,{;(])((?:set-cookie|cookie)\s*[:=]\s*')((?:[^'\\\r\n]|\\.)+)(')/gi, "$1$2[REDACTED]$4")
    .replace(/(^|[\s,{;(])((?:set-cookie|cookie)\s*=\s*)([^\s"',;}\]\r\n]+)/gi, "$1$2[REDACTED]")
    .replace(/(^|[\s(`\-*])((?:set-cookie|cookie)[ \t]*:[ \t]*)([^\s"'`=:;\r\n]+=[^`"\r\n]*)/gi, "$1$2[REDACTED]")
    .replace(/((?:^|\s)--cookie(?:=|\s+))("(?:[^"\\\r\n]|\\.)+"|'(?:[^'\\\r\n]|\\.)+'|[^\s"'&|;\r\n]+=[^\s"'&|;\r\n]+)/gi, "$1[REDACTED]")
    .replace(/\bcurl(?:\.exe)?\b(?:[^"'\r\n;|&]|"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*')*/gi, (cmd) =>
      cmd.replace(/(\s-b(?:=|\s+))("(?:[^"\\\r\n]|\\.)+"|'(?:[^'\\\r\n]|\\.)+'|[^\s"'&|;\r\n]+=[^\s"'&|;\r\n]+)/g, "$1[REDACTED]"))
    .replace(/\b(Authorization\s*[:=]\s*Digest\s+)([^\r\n]+)/gi, "$1[REDACTED]")
    .replace(/\b(Authorization\s*[:=]\s*(?:(?:Bearer|Basic|Token|ApiKey)\s+)?)([^\s"',;}\]\r\n]+)/gi, "$1[REDACTED]")
    .replace(/\b((?:Bearer|Basic)\s+)([A-Za-z0-9._~+/=-]{6,})/gi, "$1[REDACTED]")
    .replace(/(x-antigravity-csrf-token\s*[:=]\s*)([^\s"',;}\]\r\n]+)/gi, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{16,}|gho_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{20,})\b/g, "[REDACTED]")
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|csrf[_-]?token|authorization|secret|token|password|passwd)\s*["']?\s*[:=]\s*")((?:[^"\\\r\n]|\\.)+)(")/gi, "$1[REDACTED]$3")
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|csrf[_-]?token|authorization|secret|token|password|passwd)\s*["']?\s*[:=]\s*')((?:[^'\\\r\n]|\\.)+)(')/gi, "$1[REDACTED]$3")
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|csrf[_-]?token|authorization|secret|token|password|passwd)\s*[:=]\s*)([^\s"',;}\]\r\n]+)/gi, "$1[REDACTED]");
  return text;
}

function clipText(str, maxChars, extraSecrets = []) {
  if (!str) return { text: "", truncated: false };
  const sanitized = redactSecrets(str, extraSecrets).replace(/\r\n/g, "\n").trim();
  if (sanitized.length <= maxChars) {
    return { text: sanitized, truncated: false };
  }
  return { text: `${sanitized.slice(0, maxChars)}...`, truncated: true };
}

function parseLsEndpoint(rawAddr) {
  if (rawAddr == null || String(rawAddr).trim() === "") {
    return { ok: false, unavailable: true, error: "ANTIGRAVITY_LS_ADDRESS not set" };
  }
  const trimmed = String(rawAddr).trim();
  if (/\s/.test(trimmed)) {
    return { ok: false, error: "ANTIGRAVITY_LS_ADDRESS contains whitespace" };
  }
  if (/^https:\/\//i.test(trimmed)) {
    return { ok: false, error: "HTTPS is not supported for loopback ConversationService; refusing downgrade to HTTP" };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) && !/^http:\/\//i.test(trimmed)) {
    return { ok: false, error: "Unsupported URI scheme in ANTIGRAVITY_LS_ADDRESS (only http:// or host:port allowed)" };
  }
  const candidate = /^http:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let url;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false, error: "Malformed ANTIGRAVITY_LS_ADDRESS" };
  }
  if (url.username || url.password) {
    return { ok: false, error: "ANTIGRAVITY_LS_ADDRESS must not contain credentials" };
  }
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash) {
    return { ok: false, error: "ANTIGRAVITY_LS_ADDRESS must be a bare loopback host:port without path/query/hash" };
  }
  const hostLower = url.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostLower)) {
    return {
      ok: false,
      error: `Refusing non-loopback ANTIGRAVITY_LS_ADDRESS host "${url.hostname}" (only localhost, 127.0.0.1, ::1 allowed)`,
    };
  }
  if (!url.port) {
    return { ok: false, error: "ANTIGRAVITY_LS_ADDRESS must specify an explicit port (1-65535)" };
  }
  const port = Number.parseInt(url.port, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: `Invalid port in ANTIGRAVITY_LS_ADDRESS: ${url.port}` };
  }
  const normalizedHost = hostLower === "[::1]" ? "::1" : hostLower;
  return { ok: true, hostname: normalizedHost, port };
}

function callConversationService(method, bodyObj, timeoutMs) {
  const endpoint = parseLsEndpoint(process.env.ANTIGRAVITY_LS_ADDRESS);
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || "";
  const extraSecrets = csrfToken ? [csrfToken] : [];

  if (!endpoint.ok) {
    return Promise.resolve({
      ok: false,
      unavailable: Boolean(endpoint.unavailable),
      error: endpoint.error,
    });
  }
  if (!csrfToken) {
    return Promise.resolve({
      ok: false,
      unavailable: true,
      error: "ANTIGRAVITY_CSRF_TOKEN not set in environment",
    });
  }

  const payload = Buffer.from(JSON.stringify(bodyObj), "utf8");
  return new Promise((resolve) => {
    let settled = false;
    let req = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadlineTimer);
      resolve(result);
    };

    const deadlineTimer = setTimeout(() => {
      if (req) req.destroy();
      finish({ ok: false, error: `RPC ${method} exceeded overall deadline of ${timeoutMs}ms` });
    }, timeoutMs);

    try {
      req = http.request(
        {
          hostname: endpoint.hostname,
          port: endpoint.port,
          path: `/product.v1.ConversationService/${method}`,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": payload.length,
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": csrfToken,
          },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          let totalBytes = 0;
          const MAX_RPC_BYTES = 16 * 1024 * 1024;
          res.on("data", (c) => {
            totalBytes += c.length;
            if (totalBytes > MAX_RPC_BYTES) {
              res.destroy();
              finish({ ok: false, error: `RPC ${method} response exceeded ${MAX_RPC_BYTES} bytes` });
              return;
            }
            chunks.push(c);
          });
          res.on("aborted", () => {
            finish({ ok: false, error: `RPC ${method} response aborted mid-stream` });
          });
          res.on("error", (err) => {
            finish({
              ok: false,
              error: redactSecrets(`RPC ${method} response error: ${err.message}`, extraSecrets),
            });
          });
          res.on("end", () => {
            if (!res.complete) {
              finish({ ok: false, error: `RPC ${method} ended with incomplete HTTP response` });
              return;
            }
            const raw = Buffer.concat(chunks).toString("utf8");
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
              try {
                finish({ ok: true, data: JSON.parse(raw) });
              } catch (err) {
                finish({
                  ok: false,
                  error: redactSecrets(`RPC ${method} invalid JSON response: ${err.message}`, extraSecrets),
                });
              }
            } else {
              const snippet = clipText(raw, 200, extraSecrets).text;
              finish({
                ok: false,
                statusCode: res.statusCode || 0,
                error: `RPC ${method} HTTP ${res.statusCode || 0}: ${snippet}`,
              });
            }
          });
          res.on("close", () => {
            if (!settled && !res.complete) {
              finish({ ok: false, error: `RPC ${method} closed before response completed` });
            }
          });
        }
      );
      req.on("timeout", () => {
        req.destroy();
        finish({ ok: false, error: `RPC ${method} socket timed out after ${timeoutMs}ms` });
      });
      req.on("error", (err) => {
        finish({
          ok: false,
          error: redactSecrets(`RPC ${method} request failed: ${err.message}`, extraSecrets),
        });
      });
      req.write(payload);
      req.end();
    } catch (err) {
      finish({
        ok: false,
        error: redactSecrets(`RPC ${method} setup failed: ${err.message}`, extraSecrets),
      });
    }
  });
}

function serializeJson(obj, pretty) {
  return (pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj)) + "\n";
}

function validConversation(c) {
  return typeof c?.id === "string" && /^[a-zA-Z0-9_-]{8,128}$/.test(c.id) &&
    typeof c.state?.runState === "string" && /^RUN_STATE_[A-Z0-9_]+$/.test(c.state.runState);
}

function validEnvelope(data) {
  return data && typeof data === "object" && !Array.isArray(data) &&
    data.error == null && data.ok !== false && data.code == null;
}

function summarizeConversationObject(c, extraSecrets = []) {
  const ann = c.annotations || {};
  const st = c.state || {};
  const meta = c.metadata || {};
  const rawTitle = ann.title || st.summary || "(untitled)";
  const titleClip = clipText(rawTitle, 120, extraSecrets);
  const rawTags = Array.isArray(ann.tags) ? ann.tags : Array.isArray(meta.tags) ? meta.tags : [];
  const tags = rawTags.slice(0, 10).map((t) => clipText(t, 40, extraSecrets).text);
  return {
    id: c.id || "",
    title: titleClip.text,
    runState: st.runState || "UNKNOWN",
    updateTime: st.updateTime || null,
    archived: Boolean(ann.archived),
    pinned: Boolean(ann.pinned),
    starred: Boolean(ann.starred),
    tags,
    projectId: meta.projectId || null,
  };
}

function extractUserRequest(raw) {
  if (!raw) return "";
  // The body may itself quote a closing tag. Only the host's outer boundary ends it.
  const m = String(raw).trim().match(/^<USER_REQUEST>([\s\S]*)<\/USER_REQUEST>(?=\s*(?:<ADDITIONAL_METADATA>|$))/);
  return m ? m[1].trim() : String(raw).trim();
}

function hasStructuredReferences(raw, extracted) {
  if (/@\[[^\]\r\n]+\]/.test(extracted)) return true;
  const m = typeof raw === "string"
    ? raw.trim().match(/^<USER_REQUEST>[\s\S]*<\/USER_REQUEST>\s*<ADDITIONAL_METADATA>([\s\S]*)$/)
    : null;
  return Boolean(m && /mentioned some items in the form @\[/.test(m[1]));
}

async function runList(opts) {
  const extraSecrets = process.env.ANTIGRAVITY_CSRF_TOKEN ? [process.env.ANTIGRAVITY_CSRF_TOKEN] : [];
  const all = [];
  const seenTokens = new Set();
  let pageToken = undefined;
  let pages = 0;
  let scanComplete = false;
  let incompleteReason = null;

  while (pages < opts.maxPages) {
    pages += 1;
    const body = { pageSize: 100, includeArchived: opts.includeArchived };
    if (pageToken) body.pageToken = pageToken;
    const res = await callConversationService("ListConversations", body, opts.timeoutMs);
    const data = res.data;
    if (!res.ok || !validEnvelope(data) || !Array.isArray(data.conversations) ||
        !data.conversations.every(validConversation) ||
        (data.nextPageToken !== undefined && typeof data.nextPageToken !== "string")) {
      const errMsg = redactSecrets(res.error || "Invalid ListConversations response", extraSecrets);
      process.stderr.write(`ListConversations error: ${errMsg}\n`);
      process.stdout.write(
        serializeJson(
          {
            ok: false,
            scanComplete: false,
            pagesScanned: pages - 1,
            totalScanned: all.length,
            error: errMsg,
          },
          opts.pretty
        )
      );
      process.exit(1);
    }
    const batch = data.conversations;
    for (const c of batch) {
      all.push(summarizeConversationObject(c, extraSecrets));
    }
    const nextToken = res.data?.nextPageToken || "";
    if (!nextToken) {
      scanComplete = true;
      break;
    }
    if (seenTokens.has(nextToken)) {
      incompleteReason = "repeated_next_page_token";
      break;
    }
    seenTokens.add(nextToken);
    pageToken = nextToken;
  }

  if (!scanComplete && !incompleteReason) {
    incompleteReason = `max_pages_reached (${opts.maxPages})`;
  }

  const selfId = process.env.ANTIGRAVITY_CONVERSATION_ID || null;
  const running = all.filter((c) => c.runState !== "RUN_STATE_IDLE");
  const otherRunning = selfId ? running.filter((c) => c.id !== selfId) : running;
  const filtered = opts.runningOnly ? running : all;
  let shown = opts.limit > 0 ? filtered.slice(0, opts.limit) : filtered.slice();
  let displayTruncated = shown.length < filtered.length;
  let budgetTrimmed = false;

  const buildPayload = (items) => ({
    ok: scanComplete,
    scanComplete,
    incompleteReason,
    pagesScanned: pages,
    selfConversationId: selfId,
    totalScanned: all.length,
    runningCount: running.length,
    otherRunningCount: scanComplete ? otherRunning.length : null,
    selfIsRunning: Boolean(selfId && running.some((c) => c.id === selfId)),
    returnedCount: items.length,
    displayTruncated: items.length < filtered.length,
    budgetTrimmed,
    conversations: items,
  });

  let outJson = serializeJson(buildPayload(shown), opts.pretty);
  while (Buffer.byteLength(outJson, "utf8") > opts.maxOutputBytes && shown.length > 0) {
    budgetTrimmed = true;
    displayTruncated = true;
    shown = shown.slice(0, Math.max(0, Math.floor(shown.length * 0.75)));
    outJson = serializeJson(buildPayload(shown), opts.pretty);
  }

  process.stdout.write(outJson);
  if (!scanComplete) {
    process.stderr.write(`ListConversations incomplete: ${incompleteReason}\n`);
    process.exit(1);
  }
}

function detectErrorSignal(content, extraSecrets) {
  const s = String(content || "");
  let m = s.match(/Command exited with code (-?[1-9]\d*)/i);
  if (m) {
    return { kind: "non_zero_exit", code: m[1], excerpt: clipText(m[0], 140, extraSecrets).text };
  }
  m = s.match(/Exit code:\s*(-?[1-9]\d*)/i);
  if (m) {
    return { kind: "non_zero_exit", code: m[1], excerpt: clipText(m[0], 140, extraSecrets).text };
  }
  if (/Encountered error in tool execution/i.test(s)) {
    return { kind: "tool_error", excerpt: clipText(s, 140, extraSecrets).text };
  }
  if (/Traceback \(most recent call last\)/i.test(s)) {
    const idx = s.indexOf("Traceback (most recent call last)");
    return { kind: "python_traceback", excerpt: clipText(s.slice(idx), 140, extraSecrets).text };
  }
  return null;
}

/**
 * Stream complete newline-terminated lines from a file starting at byteOffset.
 * Returns trailing bytes without newline separately so partial concurrent writes
 * are never skipped.
 */
async function scanLinesFromOffset(filePath, startByte, onCompleteLine) {
  const stream = fs.createReadStream(filePath, { start: startByte });
  let pendingBuf = Buffer.alloc(0);
  let bytePos = startByte;
  let stopEarly = false;

  for await (const chunk of stream) {
    const buf = pendingBuf.length > 0 ? Buffer.concat([pendingBuf, chunk]) : chunk;
    let searchStart = 0;
    while (true) {
      const nlIdx = buf.indexOf(0x0a, searchStart);
      if (nlIdx === -1) break;
      const lineSlice = buf.subarray(searchStart, nlIdx);
      const lineLenWithNl = nlIdx - searchStart + 1;
      const lineEndByte = bytePos + lineLenWithNl;
      const text = lineSlice.toString("utf8").replace(/\r$/, "");
      const cont = onCompleteLine(bytePos === 0 ? text.replace(/^\uFEFF/, "") : text, bytePos, lineEndByte);
      bytePos = lineEndByte;
      searchStart = nlIdx + 1;
      if (cont === false) {
        stopEarly = true;
        break;
      }
    }
    if (stopEarly) {
      stream.destroy();
      pendingBuf = Buffer.alloc(0);
      break;
    }
    pendingBuf = searchStart < buf.length ? Buffer.from(buf.subarray(searchStart)) : Buffer.alloc(0);
  }

  return {
    eofByte: bytePos + pendingBuf.length,
    lastCompleteByte: bytePos,
    trailingBytes: pendingBuf,
    stoppedEarly: stopEarly,
  };
}

async function resolveFullUserEntries(fullPath, targets) {
  const result = new Map();
  if (!targets.length || !fs.existsSync(fullPath)) return result;
  // A physical line is not a tie-breaker when undo has reused a step.
  let line = 0;
  const inspect = text => {
    line++;
    if (!text.includes('"USER_INPUT"')) return;
    let row;
    try { row = JSON.parse(text); } catch { return; }
    if (row?.type !== "USER_INPUT") return;
    const matches = targets.filter(t =>
      (typeof t.obj.step_index === "number" ? t.obj.step_index === row.step_index : t.line === line) &&
      (!t.obj.created_at || t.obj.created_at === row.created_at));
    for (const t of matches) {
      result.set(t.line, matches.length === 1 && !result.has(t.line) && typeof row.content === "string" ? row : null);
    }
  };
  const scan = await scanLinesFromOffset(fullPath, 0, inspect);
  if (scan.trailingBytes.length) inspect(scan.trailingBytes.toString("utf8").trim());
  return result;
}

// Bounded I/O, independent of log length. Bind both the file prefix and the
// delivered boundary, including when the page ended before the physical EOF.
function fingerprint(file, id, line, end) {
  const hash = createHash("sha256").update(JSON.stringify([id, line, end]));
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(Math.min(4096, end));
    for (const start of new Set([0, end - buf.length])) {
      if (fs.readSync(fd, buf, 0, buf.length, start) !== buf.length) throw Error("Transcript changed during scan");
      hash.update(buf);
    }
  } finally { fs.closeSync(fd); }
  return hash.digest("hex").slice(0, 24);
}

async function runInspect(opts) {
  const extraSecrets = process.env.ANTIGRAVITY_CSRF_TOKEN ? [process.env.ANTIGRAVITY_CSRF_TOKEN] : [];
  const svcRes = opts.offline ? { ok: false, error: "offline" } : await callConversationService(
    "GetConversation",
    { conversationId: opts.id },
    opts.timeoutMs
  );
  let liveState = null;
  let serviceError = null;
  const conv = svcRes.data?.conversation ?? svcRes.data;
  if (svcRes.ok && validEnvelope(svcRes.data) && validConversation(conv) && conv.id === opts.id) {
    liveState = summarizeConversationObject(conv, extraSecrets);
  } else {
    serviceError = redactSecrets(svcRes.error || "Invalid GetConversation response or conversation ID mismatch", extraSecrets);
    if (!opts.offline) process.stderr.write(`Warning: GetConversation skipped/failed (${serviceError}); using local transcript if present.\n`);
  }

  const logsDir = path.join(opts.brainDir, opts.id, ".system_generated", "logs");
  const transcriptPath = path.join(logsDir, "transcript.jsonl");
  const fullTranscriptPath = path.join(logsDir, "transcript_full.jsonl");
  const transcriptExists = fs.existsSync(transcriptPath);

  if (!transcriptExists) {
    const bothUnavailable = liveState === null;
    const payload = {
      ok: !bothUnavailable,
      conversationId: opts.id,
      dataSources: { liveRpc: liveState !== null, transcript: false },
      liveState,
      serviceError,
      transcriptPath,
      cursor: {
        sinceLine: opts.sinceLine,
        sinceByte: opts.sinceByte,
        nextLine: opts.sinceLine,
        nextByte: opts.sinceByte,
        fingerprint: opts.fingerprint,
        eofLine: opts.sinceLine,
        eofByte: opts.sinceByte,
        newLines: 0,
        cursorReset: false,
        partialTailPending: false,
        hasMoreUserInputs: false,
      },
      ...(bothUnavailable ? { error: "Both GetConversation RPC and local transcript.jsonl are unavailable" } : {}),
    };
    process.stdout.write(serializeJson(payload, opts.pretty));
    if (bothUnavailable) process.exit(1);
    return;
  }

  const stat = fs.statSync(transcriptPath);
  let effectiveSinceLine = opts.sinceLine;
  let effectiveSinceByte = opts.hasSinceByte ? opts.sinceByte : 0;
  let cursorReset = false;

  // A legacy EOF cursor cannot distinguish no change from an equal-length rollback.
  if (effectiveSinceByte > stat.size || (opts.fingerprint
    ? opts.fingerprint !== fingerprint(transcriptPath, opts.id, effectiveSinceLine, effectiveSinceByte)
    : effectiveSinceByte > 0 && effectiveSinceByte === stat.size)) {
    cursorReset = true;
    effectiveSinceLine = 0;
    effectiveSinceByte = 0;
  }

  let lineNo = opts.hasSinceByte && !cursorReset ? effectiveSinceLine : 0;
  let scanStartByte = opts.hasSinceByte && !cursorReset ? effectiveSinceByte : 0;

  let newLines = 0;
  let lastCreatedAt = null;
  let lastStepIndex = null;
  let toolCallCount = 0;
  let errorSignalCount = 0;
  let malformedLineCount = 0;
  const malformedLines = [];
  const errorSignals = [];
  const toolCounts = Object.create(null);
  const deliveredUserInputs = [];
  const itemsNeedingFull = [];
  let totalNewUserInputs = 0;
  const recentActivity = [];

  const processRecord = (obj, curLine, lineEndByte) => {
    if (obj.created_at) lastCreatedAt = obj.created_at;
    if (typeof obj.step_index === "number") lastStepIndex = obj.step_index;

    const entryType = obj.type || "";
    if (entryType === "USER_INPUT") {
      totalNewUserInputs += 1;
      if (deliveredUserInputs.length < opts.userLimit) {
        const entry = { line: curLine, lineEndByte, obj };
        deliveredUserInputs.push(entry);
        if (obj.truncated_fields) {
          itemsNeedingFull.push(entry);
        }
      }
    } else if (entryType === "PLANNER_RESPONSE") {
      const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      const toolNames = [];
      for (const tc of toolCalls) {
        const tname = tc?.name || "unknown";
        if (toolNames.length < 12) toolNames.push(tname);
        toolCallCount += 1;
        toolCounts[tname] = (toolCounts[tname] || 0) + 1;
      }
      const replyRaw = obj.response || obj.content || "";
      const replyClip = clipText(replyRaw, opts.maxChars, extraSecrets);
      if (toolNames.length > 0 || replyClip.text) {
        recentActivity.push({
          line: curLine,
          stepIndex: obj.step_index ?? null,
          createdAt: obj.created_at || null,
          model: obj.model || null,
          toolNames,
          toolCallCountInStep: toolCalls.length,
          replyExcerpt: replyClip.text || null,
          replyTruncated: replyClip.truncated,
        });
        if (recentActivity.length > opts.tail) {
          recentActivity.shift();
        }
      }
    } else if (entryType === "GENERIC") {
      const sig = detectErrorSignal(obj.content, extraSecrets);
      if (sig) {
        errorSignalCount += 1;
        if (errorSignals.length < 10) {
          errorSignals.push({
            line: curLine,
            stepIndex: obj.step_index ?? null,
            ...sig,
          });
        }
      }
    }
  };

  let lastCompleteLine = lineNo;
  let lastCompleteByte = scanStartByte;

  let partialTailPending = false;
  const consume = (text, startB, endB, tail = false) => {
    // A previous scan may have consumed a complete final JSON without its newline.
    if (scanStartByte > 0 && startB === scanStartByte && text === "") {
      lastCompleteByte = endB;
      return true;
    }
    let obj;
    if (text.trim()) {
      try {
        obj = JSON.parse(text);
      } catch {
        if (tail) {
          partialTailPending = true;
          return false;
        }
      }
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        malformedLineCount++;
        malformedLines.push(lineNo + 1);
        return false; // Keep the last known-good line AND byte.
      }
    }
    lastCompleteLine = ++lineNo;
    lastCompleteByte = endB;
    if (obj && lineNo > effectiveSinceLine) {
      newLines++;
      processRecord(obj, lineNo, endB);
    }
    return true;
  };
  let scanRes = await scanLinesFromOffset(transcriptPath, scanStartByte, consume);
  if (!opts.hasSinceByte && effectiveSinceLine > 0 && effectiveSinceLine >= lastCompleteLine) {
    cursorReset = true;
    effectiveSinceLine = lineNo = lastCompleteLine = lastCompleteByte = malformedLineCount = 0;
    malformedLines.length = 0;
    scanRes = await scanLinesFromOffset(transcriptPath, 0, consume);
  }

  // Use the same record validation before advancing, even without a final newline.
  if (scanRes.trailingBytes.length > 0) {
    const tailText = scanRes.trailingBytes.toString("utf8").trim();
    if (tailText) consume(tailText, scanRes.lastCompleteByte, scanRes.eofByte, true);
  }

  const fullUserMap = await resolveFullUserEntries(fullTranscriptPath, itemsNeedingFull);
  let shownUserInputs = deliveredUserInputs.map(({ line, lineEndByte, obj }) => {
    const sourceTruncated = Boolean(obj.truncated_fields);
    const fullObj = fullUserMap.get(line);
    const resolved = fullObj || obj;
    const hasContent = typeof resolved.content === "string";
    const fullResolved = (!sourceTruncated || Boolean(fullObj)) && hasContent;
    const rawContent = hasContent ? resolved.content : "";
    const extracted = extractUserRequest(rawContent);
    const hasReferences = hasStructuredReferences(rawContent, extracted);
    const clipped = clipText(extracted, opts.maxChars, extraSecrets);
    return {
      line,
      lineEndByte,
      stepIndex: resolved.step_index ?? obj.step_index ?? null,
      source: obj.source ?? fullObj?.source ?? null,
      createdAt: obj.created_at || resolved.created_at || null,
      sourceTruncated,
      fullResolved,
      hasReferences,
      excerptTruncated: clipped.truncated,
      excerpt: clipped.text,
    };
  });

  let hasMoreUserInputs = totalNewUserInputs > shownUserInputs.length;
  let budgetTrimmed = false;

  const topTools = Object.entries(toolCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([name, count]) => ({ name, count }));

  let idleSeconds = null;
  let lastActivityAt = lastCreatedAt || liveState?.updateTime || null;
  let lastActivitySource = lastCreatedAt ? "transcript" : liveState?.updateTime ? "liveRpc" : null;
  if (lastActivityAt) {
    const parsedTs = Date.parse(lastActivityAt);
    if (!Number.isNaN(parsedTs)) {
      idleSeconds = Math.max(0, Math.round((Date.now() - parsedTs) / 1000));
    }
  }

  let shownActivity = recentActivity.slice();
  let shownErrors = errorSignals.slice();
  let shownTopTools = topTools.slice();
  const shrinkWithEllipsis = (str, minBase) => {
    if (!str) return null;
    const base = str.endsWith("...") ? str.slice(0, -3) : str;
    const chars = Array.from(base);
    if (chars.length <= minBase) return null;
    const nextKeep = Math.max(minBase, Math.min(chars.length - 1, Math.floor(chars.length * 0.6)));
    const candidate = `${chars.slice(0, nextKeep).join("")}...`;
    return candidate.length < str.length ? candidate : null;
  };
  const buildInspectPayload = () => {
    const holdCursor = hasMoreUserInputs && shownUserInputs.length > 0;
    const lastU = holdCursor ? shownUserInputs[shownUserInputs.length - 1] : null;
    const nextLine = holdCursor ? lastU.line : lastCompleteLine;
    const nextByte = holdCursor ? lastU.lineEndByte : lastCompleteByte;
    return {
      ok: !malformedLineCount,
      incomplete: !!malformedLineCount,
      conversationId: opts.id,
      dataSources: { liveRpc: liveState !== null, transcript: true },
      liveState,
      serviceError,
      transcriptPath,
      cursor: {
        sinceLine: opts.sinceLine,
        sinceByte: opts.sinceByte,
        nextLine,
        nextByte,
        fingerprint: "0".repeat(24), // Fixed size while trimming the page.
        eofLine: lastCompleteLine,
        eofByte: lastCompleteByte,
        newLines,
        cursorReset,
        partialTailPending,
        hasMoreUserInputs,
        remainingUserInputCount: Math.max(0, totalNewUserInputs - shownUserInputs.length),
      },
      stats: {
        totalCompleteLines: lastCompleteLine,
        lastStepIndex,
        lastCreatedAt,
        lastActivityAt,
        lastActivitySource,
        idleSeconds,
        newUserInputCount: totalNewUserInputs,
        deliveredUserInputCount: shownUserInputs.length,
        toolCallCount,
        errorSignalCount,
        malformedLineCount,
        malformedLines,
        topTools: shownTopTools,
      },
      budgetTrimmed,
      errorSignals: shownErrors,
      newUserInputs: shownUserInputs.map(({ lineEndByte: _b, ...rest }) => rest),
      recentActivity: shownActivity,
    };
  };

  let outJson = serializeJson(buildInspectPayload(), opts.pretty);
  let curBytes = Buffer.byteLength(outJson, "utf8");
  while (curBytes > opts.maxOutputBytes) {
    const prevBytes = curBytes;
    budgetTrimmed = true;
    let mutated = false;
    if (shownActivity.length > 0) {
      shownActivity.shift();
      mutated = true;
    } else if (shownErrors.length > 1) {
      shownErrors.pop();
      mutated = true;
    } else if (shownUserInputs.length > 1) {
      shownUserInputs.pop();
      hasMoreUserInputs = true;
      mutated = true;
    } else {
      const shrunkUser =
        shownUserInputs.length === 1 ? shrinkWithEllipsis(shownUserInputs[0].excerpt, 16) : null;
      if (shrunkUser !== null) {
        shownUserInputs[0].excerpt = shrunkUser;
        shownUserInputs[0].excerptTruncated = true;
        mutated = true;
      } else {
        const shrunkErr =
          shownErrors.length === 1 ? shrinkWithEllipsis(shownErrors[0].excerpt, 24) : null;
        if (shrunkErr !== null) {
          shownErrors[0].excerpt = shrunkErr;
          mutated = true;
        } else if (shownTopTools.length > 0) {
          shownTopTools.pop();
          mutated = true;
        } else if (shownErrors.length > 0) {
          shownErrors.pop();
          mutated = true;
        }
      }
    }
    if (!mutated) break;
    outJson = serializeJson(buildInspectPayload(), opts.pretty);
    curBytes = Buffer.byteLength(outJson, "utf8");
    if (curBytes >= prevBytes) break;
  }

  const payload = buildInspectPayload();
  const cursor = payload.cursor;
  cursor.fingerprint = fingerprint(transcriptPath, opts.id, cursor.nextLine, cursor.nextByte);
  process.stdout.write(serializeJson(payload, opts.pretty));
  if (payload.incomplete) process.exitCode = 1;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.cmd === "list") {
    await runList(opts);
  } else {
    await runInspect(opts);
  }
}

main().catch((err) => {
  const extraSecrets = process.env.ANTIGRAVITY_CSRF_TOKEN ? [process.env.ANTIGRAVITY_CSRF_TOKEN] : [];
  process.stderr.write(`Fatal error: ${redactSecrets(err?.message || String(err), extraSecrets)}\n`);
  process.exit(1);
});
