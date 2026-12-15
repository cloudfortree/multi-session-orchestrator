import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "inspect-sessions.mjs");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "inspect-test-"));

function runCli(args, envOverrides = {}) {
  const env = { ...process.env };
  delete env.ANTIGRAVITY_LS_ADDRESS;
  delete env.ANTIGRAVITY_CSRF_TOKEN;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  Object.assign(env, envOverrides);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out: ${args.join(" ")}`));
    }, 15000);
    child.stdout.on("data", (c) => (stdout += c.toString("utf8")));
    child.stderr.on("data", (c) => (stderr += c.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });
}

async function withHttpServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await fn(`127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function withRawServer(onSocket, fn) {
  const server = net.createServer(onSocket);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await fn(`127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function main() {
  let passed = 0;
  const check = async (name, fn) => {
    await fn();
    passed += 1;
    console.log(`[PASS] ${name}`);
  };

  // P0-1a + P0-1b + P0-1c: 21-page pagination, max-pages failure, repeated token, self-exclusion
  await check("P0-1: 21-page pagination & self-exclusion & incomplete fail", async () => {
    await withHttpServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}");
        const page = parsed.pageToken ? Number(parsed.pageToken) : 1;
        if (parsed.pageToken === "loop") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ conversations: [], nextPageToken: "loop" }));
          return;
        }
        const conversations = [];
        if (page <= 20) {
          for (let i = 0; i < 100; i++) {
            conversations.push({
              id: `idle-${page}-${i}`,
              annotations: { title: `Idle ${page}-${i}` },
              state: { runState: "RUN_STATE_IDLE", updateTime: "2026-12-13T00:00:00Z" },
            });
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ conversations, nextPageToken: String(page + 1) }));
        } else {
          conversations.push(
            {
              id: "self-orch-1234",
              annotations: { title: "Self Supervisor" },
              state: { runState: "RUN_STATE_RUNNING", updateTime: "2026-12-13T00:00:00Z" },
            },
            {
              id: "worker-p21-9999",
              annotations: { title: "Page 21 Active Worker" },
              state: { runState: "RUN_STATE_RUNNING", updateTime: "2026-12-13T00:00:00Z" },
            }
          );
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ conversations }));
        }
      });
    }, async (addr) => {
      const r1 = await runCli(["list", "--running-only"], {
        ANTIGRAVITY_LS_ADDRESS: addr,
        ANTIGRAVITY_CSRF_TOKEN: "csrf_super_secret_token_999",
        ANTIGRAVITY_CONVERSATION_ID: "self-orch-1234",
      });
      assert.equal(r1.status, 0);
      const j1 = JSON.parse(r1.stdout);
      assert.equal(j1.ok, true);
      assert.equal(j1.scanComplete, true);
      assert.equal(j1.pagesScanned, 21);
      assert.equal(j1.totalScanned, 2002);
      assert.equal(j1.runningCount, 2);
      assert.equal(j1.otherRunningCount, 1);
      assert.equal(j1.selfIsRunning, true);

      // max-pages cap hit -> must fail with exit 1 and scanComplete: false
      const r2 = await runCli(["list", "--running-only", "--max-pages", "5"], {
        ANTIGRAVITY_LS_ADDRESS: addr,
        ANTIGRAVITY_CSRF_TOKEN: "csrf_super_secret_token_999",
      });
      assert.equal(r2.status, 1);
      const j2 = JSON.parse(r2.stdout);
      assert.equal(j2.ok, false);
      assert.equal(j2.scanComplete, false);
      assert.match(j2.incompleteReason, /max_pages_reached/);
    });
  });

  // P0-2: Loopback enforcement & secret redaction
  await check("P0-2: Reject non-loopback / https & redact secrets", async () => {
    const secret = "csrf_secret_XYZ_987654321";
    for (const badAddr of [
      "https://127.0.0.1:9443",
      "example.invalid:80",
      "http://example.invalid:8080",
      "http://user:pass@127.0.0.1:8080",
      "http://127.0.0.1:8080/evil",
      "  http://127.0.0.1:8080/bad space",
    ]) {
      const r = await runCli(["list"], {
        ANTIGRAVITY_LS_ADDRESS: badAddr,
        ANTIGRAVITY_CSRF_TOKEN: secret,
      });
      assert.equal(r.status, 1, `Expected failure for ${badAddr}`);
      assert.ok(!r.stdout.includes(secret), `Secret leaked in stdout for ${badAddr}`);
      assert.ok(!r.stderr.includes(secret), `Secret leaked in stderr for ${badAddr}`);
    }

    // 401 echoing secret + Bearer + sk- key
    await withHttpServer((_req, res) => {
      res.writeHead(401, { "Content-Type": "text/plain" });
      res.end(`Unauthorized: ${secret} Bearer mySecretBearerToken999 sk-liveSecretKey1234567890`);
    }, async (addr) => {
      const r = await runCli(["list"], {
        ANTIGRAVITY_LS_ADDRESS: addr,
        ANTIGRAVITY_CSRF_TOKEN: secret,
      });
      assert.equal(r.status, 1);
      assert.ok(!r.stdout.includes(secret));
      assert.ok(!r.stderr.includes(secret));
      assert.ok(!r.stdout.includes("mySecretBearerToken999"));
      assert.ok(!r.stdout.includes("sk-liveSecretKey1234567890"));
    });
  });

  // P1-5a: Aborted HTTP response mid-stream -> must exit 1 with structured JSON
  await check("P1-5a: Aborted mid-stream HTTP response returns exit 1 + JSON", async () => {
    await withRawServer((sock) => {
      sock.once("data", () => {
        sock.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{\"conver");
        setTimeout(() => sock.destroy(), 20);
      });
    }, async (addr) => {
      const r = await runCli(["list"], {
        ANTIGRAVITY_LS_ADDRESS: addr,
        ANTIGRAVITY_CSRF_TOKEN: "test-token-123456",
      });
      assert.equal(r.status, 1);
      const j = JSON.parse(r.stdout);
      assert.equal(j.ok, false);
      assert.match(j.error, /aborted|incomplete|closed|failed/i);
    });
  });

  // P1-5b: Both RPC unavailable and transcript missing -> exit 1 & preserve cursor
  await check("P1-5b: Missing transcript + no RPC returns exit 1 and keeps cursor", async () => {
    const r = await runCli(["inspect", "--id", "missing-conv-1234", "--since-line", "42", "--since-byte", "900", "--brain-dir", tmpRoot]);
    assert.equal(r.status, 1);
    const j = JSON.parse(r.stdout);
    assert.equal(j.ok, false);
    assert.equal(j.cursor.nextLine, 42);
    assert.equal(j.cursor.nextByte, 900);
  });

  // P1-1: Half-written JSONL line & file shrink reset
  await check("P1-1: Partial JSONL tail held back; completed on next poll; shrink resets cursor", async () => {
    const cid = "partial-conv-1111";
    const logsDir = path.join(tmpRoot, cid, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const tpath = path.join(logsDir, "transcript.jsonl");
    const l1 = JSON.stringify({ step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-13T10:00:00Z", content: "<USER_REQUEST>msg1</USER_REQUEST>" }) + "\n";
    const l2Part1 = "{\"step_index\":1,\"type\":\"USER_INPUT\",\"source\":\"USER_EXPLICIT\",\"content\":\"<USER_REQUEST>STOP";
    const l2Part2 = " NOW</USER_REQUEST>\"}\n";
    fs.writeFileSync(tpath, l1 + l2Part1, "utf8");

    const r1 = await runCli(["inspect", "--id", cid, "--brain-dir", tmpRoot]);
    assert.equal(r1.status, 0);
    const j1 = JSON.parse(r1.stdout);
    assert.equal(j1.cursor.partialTailPending, true);
    assert.equal(j1.cursor.nextLine, 1);
    assert.equal(j1.newUserInputs.length, 1);

    fs.appendFileSync(tpath, l2Part2, "utf8");
    const r2 = await runCli(["inspect", "--id", cid, "--since-line", String(j1.cursor.nextLine), "--since-byte", String(j1.cursor.nextByte), "--brain-dir", tmpRoot]);
    assert.equal(r2.status, 0);
    const j2 = JSON.parse(r2.stdout);
    assert.equal(j2.cursor.partialTailPending, false);
    assert.equal(j2.cursor.nextLine, 2);
    assert.equal(j2.newUserInputs.length, 1);
    assert.equal(j2.newUserInputs[0].excerpt, "STOP NOW");

    // Shrink file to 1 new line -> must reset and return new line
    const recreated = JSON.stringify({ step_index: 0, type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>RECREATED</USER_REQUEST>" }) + "\n";
    fs.writeFileSync(tpath, recreated, "utf8");
    const r3 = await runCli(["inspect", "--id", cid, "--since-line", "2", "--since-byte", String(j2.cursor.nextByte), "--brain-dir", tmpRoot]);
    assert.equal(r3.status, 0);
    const j3 = JSON.parse(r3.stdout);
    assert.equal(j3.cursor.cursorReset, true);
    assert.equal(j3.newUserInputs.length, 1);
    assert.equal(j3.newUserInputs[0].excerpt, "RECREATED");
  });

  // P1-2: 26 USER_INPUTs lossless pagination (holds cursor so none lost)
  await check("P1-2: 26 USER_INPUTs paginate losslessly without dropping #1", async () => {
    const cid = "paging-conv-2222";
    const logsDir = path.join(tmpRoot, cid, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const tpath = path.join(logsDir, "transcript.jsonl");
    const lines = [];
    for (let i = 1; i <= 26; i++) {
      lines.push(JSON.stringify({
        step_index: i,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        created_at: "2026-12-13T10:00:00Z",
        content: `<USER_REQUEST>msg-${i}${i === 1 ? "-CRITICAL-STOP" : ""}</USER_REQUEST>`,
      }));
    }
    fs.writeFileSync(tpath, lines.join("\n") + "\n", "utf8");

    const r1 = await runCli(["inspect", "--id", cid, "--brain-dir", tmpRoot]);
    assert.equal(r1.status, 0);
    const j1 = JSON.parse(r1.stdout);
    assert.equal(j1.newUserInputs.length, 25);
    assert.equal(j1.newUserInputs[0].excerpt, "msg-1-CRITICAL-STOP");
    assert.equal(j1.cursor.hasMoreUserInputs, true);
    assert.equal(j1.cursor.remainingUserInputCount, 1);
    assert.equal(j1.cursor.nextLine, 25);

    const r2 = await runCli(["inspect", "--id", cid, "--since-line", String(j1.cursor.nextLine), "--since-byte", String(j1.cursor.nextByte), "--brain-dir", tmpRoot]);
    assert.equal(r2.status, 0);
    const j2 = JSON.parse(r2.stdout);
    assert.equal(j2.newUserInputs.length, 1);
    assert.equal(j2.newUserInputs[0].excerpt, "msg-26");
    assert.equal(j2.cursor.hasMoreUserInputs, false);
    assert.equal(j2.cursor.nextLine, 26);
  });

  // P1-3: Mismatched transcript_full.jsonl line must not inject PLANNER_RESPONSE
  await check("P1-3: Full transcript mismatch verified by type/step_index + flags split", async () => {
    const cid = "fullmatch-conv-3333";
    const logsDir = path.join(tmpRoot, cid, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const tpath = path.join(logsDir, "transcript.jsonl");
    const fpath = path.join(logsDir, "transcript_full.jsonl");
    fs.writeFileSync(tpath, [
      JSON.stringify({ step_index: 10, type: "USER_INPUT", source: "USER_EXPLICIT", truncated_fields: ["content"], content: "<USER_REQUEST>compact-10</USER_REQUEST>" }),
      JSON.stringify({ step_index: 20, type: "USER_INPUT", source: "USER_EXPLICIT", truncated_fields: ["content"], content: "<USER_REQUEST>compact-20</USER_REQUEST>" }),
    ].join("\n") + "\n", "utf8");
    // Line 1 in full is PLANNER_RESPONSE (misaligned!), real step 10 is on line 2, step 20 missing!
    fs.writeFileSync(fpath, [
      JSON.stringify({ step_index: 9, type: "PLANNER_RESPONSE", response: "ASSISTANT_SHOULD_NEVER_BE_USER" }),
      JSON.stringify({ step_index: 10, type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>resolved-full-10</USER_REQUEST>" }),
    ].join("\n") + "\n", "utf8");

    const r = await runCli(["inspect", "--id", cid, "--brain-dir", tmpRoot]);
    assert.equal(r.status, 0);
    const j = JSON.parse(r.stdout);
    assert.equal(j.newUserInputs[0].excerpt, "resolved-full-10");
    assert.equal(j.newUserInputs[0].sourceTruncated, true);
    assert.equal(j.newUserInputs[0].fullResolved, true);
    assert.equal(j.newUserInputs[1].excerpt, "compact-20");
    assert.equal(j.newUserInputs[1].sourceTruncated, true);
    assert.equal(j.newUserInputs[1].fullResolved, false);
  });

  // Sug 1 & Sug 2: Error signals (negative exit code, no ok:false FP) + Output byte budget
  await check("Sug 1 & 2: Error signals accuracy + strict UTF-8 output byte budget", async () => {
    const cid = "errbudget-conv-4444";
    const logsDir = path.join(tmpRoot, cid, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const tpath = path.join(logsDir, "transcript.jsonl");
    const rows = [
      JSON.stringify({ step_index: 1, type: "GENERIC", content: "Command exited with code -1073741819" }),
      JSON.stringify({ step_index: 2, type: "GENERIC", content: "Exit code: 2" }),
      JSON.stringify({ step_index: 3, type: "GENERIC", content: 'Command exited with code 0\n{"ok": false}' }),
    ];
    for (let i = 4; i <= 20; i++) {
      rows.push(JSON.stringify({
        step_index: i,
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: `<USER_REQUEST>${"中文测试预算内容".repeat(45)}-${i}</USER_REQUEST>`,
      }));
    }
    fs.writeFileSync(tpath, rows.join("\n") + "\n", "utf8");

    const r = await runCli(["inspect", "--id", cid, "--max-output-bytes", "3000", "--brain-dir", tmpRoot]);
    assert.equal(r.status, 0);
    assert.ok(Buffer.byteLength(r.stdout, "utf8") <= 3000, `Output exceeded budget: ${Buffer.byteLength(r.stdout, "utf8")}`);
    const j = JSON.parse(r.stdout);
    assert.equal(j.stats.errorSignalCount, 2); // -1073741819 + Exit code: 2; NOT "ok": false!
    assert.equal(j.errorSignals[0].code, "-1073741819");
    assert.equal(j.budgetTrimmed, true);
    assert.equal(j.cursor.hasMoreUserInputs, true);
    // Drain remaining under same tight budget to prove 100% lossless!
    let curLine = j.cursor.nextLine;
    let curByte = j.cursor.nextByte;
    let totalCollected = j.newUserInputs.length;
    let safety = 0;
    while (safety < 20) {
      safety += 1;
      const rn = await runCli(["inspect", "--id", cid, "--since-line", String(curLine), "--since-byte", String(curByte), "--max-output-bytes", "3000", "--brain-dir", tmpRoot]);
      assert.equal(rn.status, 0);
      assert.ok(Buffer.byteLength(rn.stdout, "utf8") <= 3000);
      const jn = JSON.parse(rn.stdout);
      totalCollected += jn.newUserInputs.length;
      if (!jn.cursor.hasMoreUserInputs) break;
      curLine = jn.cursor.nextLine;
      curByte = jn.cursor.nextByte;
    }
    assert.equal(totalCollected, 17); // steps 4..20 = 17 inputs, ZERO lost!
  });

  // P1-A: Basic + Digest auth + punctuated & escaped-quote passwords redacted everywhere
  await check("P1-A: Redact Basic, Digest, and escaped-quote passwords everywhere", async () => {
    const cid = "redact-conv-5555";
    const logsDir = path.join(tmpRoot, cid, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const tpath = path.join(logsDir, "transcript.jsonl");
    const samples = [
      'Authorization: Bearer DUMMY_USER_TEST',
      'api_key=DUMMY_KEY_TEST',
      'Authorization: Basic ZHVtbXk6dGVzdA==',
      'Authorization: Digest username="TEST_USER", realm="demo", nonce="DUMMY_NONCE", uri="/app;jsessionid=TEST_SESSION", response="DUMMY_RESPONSE"',
      'password="DummY!Test2026"',
      'password="TestCase2026!tail"',
      '{"password":"Punc\\"TailMarker!2026"}',
    ];
    fs.writeFileSync(tpath, JSON.stringify({
      step_index: 1,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: `<USER_REQUEST>${samples.join("\n")}</USER_REQUEST>`,
    }) + "\n", "utf8");

    await withHttpServer((_req, res) => {
      res.writeHead(401, { "Content-Type": "text/plain" });
      res.end(samples.join("\n"));
    }, async (addr) => {
      const r = await runCli(["inspect", "--id", cid, "--max-chars", "1000", "--brain-dir", tmpRoot], {
        ANTIGRAVITY_LS_ADDRESS: addr,
        ANTIGRAVITY_CSRF_TOKEN: "csrf_test_tok_777",
      });
      assert.equal(r.status, 0);
      const combined = r.stdout + "\n" + r.stderr;
      for (const secretVal of [
        "DUMMY_USER_TEST",
        "DUMMY_KEY_TEST",
        "ZHVtbXk6dGVzdA==",
        "TEST_USER",
        "DUMMY_NONCE",
        "DUMMY_RESPONSE",
        "DummY!Test2026",
        "TestCase2026!tail",
        "TailMarker!2026",
        "!tail",
      ]) {
        assert.ok(!combined.includes(secretVal), `Leaked secret fragment: ${secretVal}\n${combined}`);
      }
    });
  });

  // P1-B: Short full transcript (early EOF) + compact source preserved when full omits source
  await check("P1-B: Short full transcript early EOF resolved + compact source preserved", async () => {
    const cid = "shortfull-conv-6666";
    const logsDir = path.join(tmpRoot, cid, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const tpath = path.join(logsDir, "transcript.jsonl");
    const fpath = path.join(logsDir, "transcript_full.jsonl");
    fs.writeFileSync(tpath, [
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", response: "hi" }),
      JSON.stringify({ step_index: 2, type: "USER_INPUT", source: "USER_EXPLICIT", created_at: "2026-12-13T10:00:00Z", truncated_fields: ["content"], content: "<USER_REQUEST>prefix</USER_REQUEST>" }),
    ].join("\n") + "\n", "utf8");
    // Full file has ONLY 1 line (shorter than line 2!) and omits source
    fs.writeFileSync(fpath, JSON.stringify({
      step_index: 2,
      type: "USER_INPUT",
      created_at: "2026-12-13T10:00:00Z",
      content: "<USER_REQUEST>full-recovered-early-eof</USER_REQUEST>",
    }) + "\n", "utf8");

    const r = await runCli(["inspect", "--id", cid, "--brain-dir", tmpRoot]);
    assert.equal(r.status, 0);
    const j = JSON.parse(r.stdout);
    assert.equal(j.newUserInputs.length, 1);
    assert.equal(j.newUserInputs[0].excerpt, "full-recovered-early-eof");
    assert.equal(j.newUserInputs[0].fullResolved, true);
    assert.equal(j.newUserInputs[0].source, "USER_EXPLICIT");
  });

  // Optional polish: Single large Chinese USER_INPUT still strictly obeys --max-output-bytes
  await check("Single large Chinese input strictly stays under 2048B & 16000B budgets", async () => {
    const cid = "singlebudget-conv-7777";
    const logsDir = path.join(tmpRoot, cid, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const tpath = path.join(logsDir, "transcript.jsonl");
    fs.writeFileSync(tpath, JSON.stringify({
      step_index: 1,
      type: "USER_INPUT",
      source: "USER_EXPLICIT",
      content: `<USER_REQUEST>${"中文超长单条测试输入".repeat(800)}</USER_REQUEST>`,
    }) + "\n", "utf8");

    const r1 = await runCli(["inspect", "--id", cid, "--max-chars", "800", "--max-output-bytes", "2048", "--brain-dir", tmpRoot]);
    assert.equal(r1.status, 0);
    assert.ok(Buffer.byteLength(r1.stdout, "utf8") <= 2048, `2048B budget exceeded: ${Buffer.byteLength(r1.stdout, "utf8")}`);
    const j1 = JSON.parse(r1.stdout);
    assert.equal(j1.budgetTrimmed, true);
    assert.equal(j1.newUserInputs[0].excerptTruncated, true);

    const r2 = await runCli(["inspect", "--id", cid, "--max-chars", "6000", "--brain-dir", tmpRoot]);
    assert.equal(r2.status, 0);
    assert.ok(Buffer.byteLength(r2.stdout, "utf8") <= 16000, `16000B budget exceeded: ${Buffer.byteLength(r2.stdout, "utf8")}`);
    const j2 = JSON.parse(r2.stdout);
    assert.equal(j2.budgetTrimmed, true);
    assert.equal(j2.newUserInputs[0].excerptTruncated, true);
  });

  // P1-C: Combined user input + error signal + topTools under 2048B (compact & --pretty) MUST terminate cleanly
  await check("P1-C: Combined user + error + tools under 2048B & --pretty terminates cleanly", async () => {
    const cid = "combobudget-conv-8888";
    const logsDir = path.join(tmpRoot, cid, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const tpath = path.join(logsDir, "transcript.jsonl");
    const toolCalls = Array.from({ length: 10 }, (_, idx) => ({ name: `long_custom_tool_name_${idx}` }));
    fs.writeFileSync(tpath, [
      JSON.stringify({ step_index: 1, type: "USER_INPUT", source: "USER_EXPLICIT", content: `<USER_REQUEST>${"中文组合测试".repeat(120)}</USER_REQUEST>` }),
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", tool_calls: toolCalls, response: "done" }),
      JSON.stringify({ step_index: 3, type: "GENERIC", content: `Encountered error in tool execution: ${"err".repeat(90)}` }),
    ].join("\n") + "\n", "utf8");

    for (const extraArgs of [[], ["--pretty"]]) {
      const r = await runCli(["inspect", "--id", cid, "--max-output-bytes", "2048", "--brain-dir", tmpRoot, ...extraArgs]);
      assert.equal(r.status, 0);
      assert.ok(Buffer.byteLength(r.stdout, "utf8") <= 2048, `Budget exceeded (${extraArgs}): ${Buffer.byteLength(r.stdout, "utf8")}`);
      const j = JSON.parse(r.stdout);
      assert.equal(j.ok, true);
      assert.equal(j.budgetTrimmed, true);
    }
  });

  await check("Offline rollback: two out-of-order user messages reuse one step", async () => {
    const cid="offline-test-9999";
    const root=path.join(tmpRoot,cid,".system_generated","logs");
    fs.mkdirSync(root,{recursive:true});
    const inputs=["first","second"].map((word,i)=>({
      type:"USER_INPUT",step_index:12,created_at:"2026-01-01T00:00:0"+i+"Z",
      content:"<USER_REQUEST>"+word+"</USER_REQUEST>"
    }));
    const compact=inputs.map(x=>({...x,content:"...",truncated_fields:["content"]}));
    fs.writeFileSync(path.join(root,"transcript.jsonl"),compact.map(x=>JSON.stringify(x)).join("\n")+"\n");
    fs.writeFileSync(path.join(root,"transcript_full.jsonl"),"{}\n{}\n"+inputs.reverse().map(x=>JSON.stringify(x)).join("\n")+"\n");
    const r=await runCli(["inspect","--id",cid,"--offline","--brain-dir",tmpRoot],{ANTIGRAVITY_LS_ADDRESS:"127.0.0.1:1",ANTIGRAVITY_CSRF_TOKEN:"dummy"});
    assert.equal(r.status,0);
    const j=JSON.parse(r.stdout);
    assert.equal(j.dataSources.liveRpc,false);
    assert.equal(j.serviceError,"offline");
    assert.deepEqual(j.newUserInputs.map(x=>x.excerpt),["first","second"]);
    assert(j.newUserInputs.every(x=>x.fullResolved));
  });

  const offline = async (cid, cursor, code = 0) => {
    const args = ["inspect","--id",cid,"--offline","--brain-dir",tmpRoot];
    if (cursor) {
      args.push("--since-line",String(cursor.nextLine),"--since-byte",String(cursor.nextByte));
      if (cursor.fingerprint) args.push("--since-fingerprint",cursor.fingerprint);
    }
    const result = await runCli(args);
    assert.equal(result.status,code,result.stderr+result.stdout);
    return JSON.parse(result.stdout);
  };
  const user = (content,extra={}) => JSON.stringify({type:"USER_INPUT",step_index:1,
    content:"<USER_REQUEST>"+content+"</USER_REQUEST>\n<ADDITIONAL_METADATA>host",...extra})+"\n";
  await check("G1: BOM, equal-size replacement, clean append and persistent corrupt-line barrier",async()=>{
    const id="cursor-check",logs=path.join(tmpRoot,id,".system_generated","logs");
    fs.mkdirSync(logs,{recursive:true});
    const file=path.join(logs,"transcript.jsonl");
    fs.writeFileSync(file,"\uFEFF"+user("KEEP"));
    const a=await offline(id);
    assert.equal(a.newUserInputs[0].excerpt,"KEEP");
    assert.equal(a.cursor.nextByte,fs.statSync(file).size);
    assert.match(a.cursor.fingerprint,/^[0-9a-f]{24}$/);
    assert.equal((await offline(id,a.cursor)).newUserInputs.length,0);
    const stop="\uFEFF"+user("STOP");
    fs.writeFileSync(file,stop);
    for (const cursor of [a.cursor,{...a.cursor,fingerprint:undefined}]) {
      const b=await offline(id,cursor);
      assert(b.cursor.cursorReset);
      assert.equal(b.newUserInputs[0].excerpt,"STOP");
    }
    fs.appendFileSync(file,'{"bad":\n'+user("next"));
    let bad=await offline(id,a.cursor,1);
    assert(bad.cursor.cursorReset);
    for(let i=0;i<2;i++) {
      assert(!bad.ok && bad.incomplete);
      assert.deepEqual(bad.stats.malformedLines,[2]);
      assert.equal(bad.cursor.nextLine,1);
      assert.equal(bad.cursor.nextByte,Buffer.byteLength(stop));
      bad=await offline(id,bad.cursor,1);
      assert.equal(bad.newUserInputs.length,0);
    }
    fs.writeFileSync(file,stop+user("next"));
    const fixed=await offline(id,bad.cursor);
    assert.deepEqual(fixed.newUserInputs.map(x=>x.excerpt),["next"]);
    assert(!fixed.cursor.cursorReset);
  });
  await check("A non-record tail cannot advance the cursor past a pending correction",async()=>{
    const id="tail-record",logs=path.join(tmpRoot,id,".system_generated","logs");
    fs.mkdirSync(logs,{recursive:true});
    const file=path.join(logs,"transcript.jsonl"),prefix=user("before");
    for(const tail of ["null","[]",'"invalid"', "42"]){
      fs.writeFileSync(file,prefix+tail);
      const bad=await offline(id,undefined,1);
      assert(!bad.ok && bad.incomplete);
      assert.deepEqual(bad.stats.malformedLines,[2]);
      assert.equal(bad.cursor.nextLine,1);
      assert.equal(bad.cursor.nextByte,Buffer.byteLength(prefix));
      fs.writeFileSync(file,prefix+user("STOP").trimEnd());
      const fixed=await offline(id,bad.cursor);
      assert.deepEqual(fixed.newUserInputs.map(x=>x.excerpt),["STOP"]);
      fs.appendFileSync(file,"\n"+user("resume"));
      assert.deepEqual((await offline(id,fixed.cursor)).newUserInputs.map(x=>x.excerpt),["resume"]);
    }
  });
  await check("G2: exact, unique full message and literal closing tag inside body",async()=>{
    const id="full-check",logs=path.join(tmpRoot,id,".system_generated","logs");
    fs.mkdirSync(logs,{recursive:true});
    const time={created_at:"2026-01-01T00:00:00Z"},full=path.join(logs,"transcript_full.jsonl");
    fs.writeFileSync(path.join(logs,"transcript.jsonl"),user("...",{...time,truncated_fields:["content"]}));
    fs.writeFileSync(full,user("obsolete"));
    assert.equal((await offline(id)).newUserInputs[0].fullResolved,false);
    const body="quote </USER_REQUEST>\nSTOP";
    fs.appendFileSync(full,user(body,time));
    const x=(await offline(id)).newUserInputs[0];
    assert(x.fullResolved && !x.excerptTruncated);
    assert.equal(x.excerpt,body);
    fs.appendFileSync(full,user("other",time));
    const y=(await offline(id)).newUserInputs[0];
    assert.equal(y.fullResolved,false);
    assert.equal(y.excerpt,"...");
  });
  await check("G9: strip whole cookie headers, JSON/inline cookies, and preserve neighboring prose",async()=>{
    const id="header-check",logs=path.join(tmpRoot,id,".system_generated","logs");
    fs.mkdirSync(logs,{recursive:true});
    const m1=[
      "Discuss Cookie: syntax",
      " Cookie: a=hidden1; b=hidden2",
      "sET-coOKIe: ticket=hidden3; Path=/",
      "CookieJar: ordinary",
      "STOP",
    ].join("\r\n");
    const m2=[
      '{"cookie":"sid=hidden4","headers":{"Set-Cookie":["x=hidden5[0]; HttpOnly","y=hidden6"]},"Set-Cookie":[]}',
      'curl -H "Cookie: c=hidden7; d=hidden8" -H \'Set-Cookie: e=hidden9; Path=/\' --cookie f=hidden10 -b "g=hidden11; z=hidden14"',
      'headers: { cookie: "h=hidden12" } cookie=hidden13 {"CookieJar":"ordinary"}',
    ].join("\n");
    const m3=[
      "- Cookie: sid=hidden15; other=hidden16",
      "- Set-Cookie: id=hidden17; Path=/",
      "Request headers: Cookie: sid=hidden18; `Cookie: k=hidden19`",
      'curl -b "p=hidden20; q=1" && git checkout -b "release-2026" && cmake -S "." -B "build folder" && git diff -b "source.txt"',
    ].join("\n");
    fs.writeFileSync(path.join(logs,"transcript.jsonl"),
      user(m1,{step_index:1,created_at:"2026-01-01T00:00:01Z"})+
      user(m2,{step_index:2,created_at:"2026-01-01T00:00:02Z"})+
      user(m3,{step_index:3,created_at:"2026-01-01T00:00:03Z"}));
    const items=(await offline(id)).newUserInputs;
    const x=items[0].excerpt,y=items[1].excerpt,z=items[2].excerpt;
    assert.doesNotMatch(x+y+z,/hidden|Path=/);
    assert.match(x,/Discuss Cookie: syntax/);
    assert.match(x,/CookieJar: ordinary\nSTOP$/);
    assert.match(y,/"Set-Cookie":\[\]/);
    assert.match(y,/\{"CookieJar":"ordinary"\}/);
    assert.match(z,/git checkout -b "release-2026"/);
    assert.match(z,/cmake -S "\." -B "build folder"/);
    assert.match(z,/git diff -b "source\.txt"/);
  });

  await check("P1-02: flag structured references without dumping metadata and mark missing content unresolved",async()=>{
    const id="ref-check",logs=path.join(tmpRoot,id,".system_generated","logs");
    fs.mkdirSync(logs,{recursive:true});
    const lines=[
      JSON.stringify({type:"USER_INPUT",step_index:1,created_at:"2026-01-01T00:00:01Z",
        content:"<USER_REQUEST>Apply @[Quote] now</USER_REQUEST>\n<ADDITIONAL_METADATA>The user has mentioned some items in the form @[ITEM].\n@[Quote]: SECRET_META_BODY</ADDITIONAL_METADATA>"}),
      user("Plain [link](https://example.com) and @handle",{step_index:2,created_at:"2026-01-01T00:00:02Z"}).trimEnd(),
      JSON.stringify({type:"USER_INPUT",step_index:3,created_at:"2026-01-01T00:00:03Z"}),
      JSON.stringify({type:"USER_INPUT",step_index:4,created_at:"2026-01-01T00:00:04Z",content:null}),
    ].join("\n")+"\n";
    fs.writeFileSync(path.join(logs,"transcript.jsonl"),lines);
    const items=(await offline(id)).newUserInputs;
    assert.equal(items.length,4);
    assert.equal(items[0].fullResolved,true);
    assert.equal(items[0].hasReferences,true);
    assert.doesNotMatch(items[0].excerpt,/SECRET_META_BODY/);
    assert.equal(items[1].fullResolved,true);
    assert.equal(items[1].hasReferences,false);
    assert.equal(items[2].fullResolved,false);
    assert.equal(items[3].fullResolved,false);
  });

  await check("T08: HTTP 200 errors, bad lists and wrong identities cannot certify idle", async () => {
    let response;
    await withHttpServer((req,res)=>{
      req.resume();res.writeHead(200,{"Content-Type":"application/json"});res.end(JSON.stringify(response));
    },async addr=>{
      const env={ANTIGRAVITY_LS_ADDRESS:addr,ANTIGRAVITY_CSRF_TOKEN:"local-test-only"};
      const target="worker-12345",other={id:"worker-23456",state:{runState:"RUN_STATE_IDLE"}};
      for(response of [{error:{message:"not ready"}},{error:"failed",conversations:[]},
        {conversations:{}},{conversations:[{id:target}]},{conversations:[{state:other.state}]}]){
        const r=await runCli(["list","--running-only"],env),j=JSON.parse(r.stdout);
        assert.equal(r.status,1);assert.equal(j.scanComplete,false);assert.notEqual(j.otherRunningCount,0);
      }
      response={conversations:[]};
      assert.equal(JSON.parse((await runCli(["list"],env)).stdout).scanComplete,true);
      response={conversation:other};
      const args=["inspect","--id",target,"--brain-dir",tmpRoot];
      const bad=await runCli(args,env);
      assert.equal(bad.status,1);assert.equal(JSON.parse(bad.stdout).liveState,null);
      const logs=path.join(tmpRoot,target,".system_generated","logs");
      fs.mkdirSync(logs,{recursive:true});fs.writeFileSync(path.join(logs,"transcript.jsonl"),"{}\n");
      const local=JSON.parse((await runCli(args,env)).stdout);
      assert.deepEqual(local.dataSources,{liveRpc:false,transcript:true});
      assert.equal(local.liveState,null);
      response={conversation:{...other,id:target}};
      assert.equal(JSON.parse((await runCli(args,env)).stdout).liveState.id,target);
    });
  });

  console.log(`\nALL ${passed} TEST GROUPS PASSED!`);
}

main()
  .catch((err) => {
    console.error("TEST FAILED:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });
