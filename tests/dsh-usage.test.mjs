import assert from "node:assert/strict";
import { test } from "node:test";
import { Module } from "node:module";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const bundleStore = await build({
  entryPoints: [`${root}DshUsageStore.ts`],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  logLevel: "silent",
});
const compiledStore = new Module(`${root}dsh-usage-test.cjs`);
compiledStore.paths = Module._nodeModulePaths(root);
compiledStore._compile(bundleStore.outputFiles[0].text, `${root}dsh-usage-test.cjs`);

const {
  calculateDshCost,
  decompressDshZstdJsonl,
  parseDshSessionJsonl,
  scanDshUsageIncremental,
} = compiledStore.exports;

const bundleDash = await build({
  entryPoints: [`${root}PimateUsageDashboard.ts`],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  logLevel: "silent",
});
const compiledDash = new Module(`${root}dsh-dash-test.cjs`);
compiledDash.paths = Module._nodeModulePaths(root);
compiledDash._compile(bundleDash.outputFiles[0].text, `${root}dsh-dash-test.cjs`);

const { buildActivityDashboardDataset } = compiledDash.exports;

test("decompressDshZstdJsonl decodes concatenated zstd frames and ignores torn tail", () => {
  const f1 = zstdCompressSync(Buffer.from('{"type":"session","version":4}\n'));
  const f2 = zstdCompressSync(Buffer.from('{"seq":1,"type":"turn/start","data":{"turn":1}}\n'));
  const tornTail = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]);
  const text = decompressDshZstdJsonl(Buffer.concat([f1, f2, tornTail]));
  const lines = text.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].type, "session");
  assert.equal(lines[1].seq, 1);
});

test("DSH frame-wise decoding preserves UTF-8 split across frames", () => {
  const input = Buffer.from('{"text":"会话"}\n');
  const split = input.indexOf(Buffer.from("会")) + 1;
  const frames = [input.subarray(0, split), input.subarray(split)].map(part => zstdCompressSync(part));
  assert.equal(decompressDshZstdJsonl(Buffer.concat(frames)), input.toString());
});

test("DSH request records use the context that follows each prompt, even across a model switch", () => {
  const user = { type: "user/message", time: 12, data: { source: { kind: "user" } } };
  const context = model => ({ type: "request/context", data: { provider: "local", model } });
  const answer = { type: "assistant/message", time: 13, data: { usage: { inputTokens: 1 } } };
  const events = [user, context("a"), answer, user, answer, user, context("b"), answer,
    user, { type: "turn/end" }, user, context("c"), answer];
  const file = parseDshSessionJsonl(events.map(e => JSON.stringify(e)).join("\n"), { size: 0, mtimeMs: 0 });
  assert.deepEqual(file.requestRecords.map(r => r[2]), ["a", "a", "b", "b", "c"]);
  assert.deepEqual(file.records.map(r => r[2]), ["a", "a", "b", "c"]);
});

test("an unreadable or half-written DSH log does not erase good usage or prevent recovery", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pimate-dsh-cache-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sessions = join(dir, "sessions");
  const session = join(sessions, "workspace", "session");
  await mkdir(session, { recursive: true });
  const file = join(session, "session.v4.jsonl.zstd");
  const scan = () => Object.values(scanDshUsageIncremental(sessions, join(dir, "usage.json")).perFile)[0];
  const frame = zstdCompressSync(Buffer.from('{"type":"assistant/message","time":5,"data":{"usage":{"inputTokens":24}}}\n'));
  await writeFile(file, frame);
  const first = scan();
  assert.equal(first.records[0][8], 24);
  for (const bad of [frame.subarray(0, 7), Buffer.from("not zstd"), Buffer.alloc(0)]) {
    await writeFile(file, bad);
    assert.deepEqual(scan(), first);
  }
  await writeFile(file, Buffer.concat([frame, frame]));
  assert.equal(scan().records.length, 2);
});

test("parseDshSessionJsonl tracks user prompts, step replacements, retries, and DeepSeek pricing", () => {
  const ts = Date.UTC(2026, 11, 2, 1, 0, 0);
  const events = [
    { type: "session", version: 4, id: "s1", createdAt: ts },
    { seq: 1, type: "request/context", time: ts, data: { provider: "deepseek-official", model: "deepseek-flash" } },
    { seq: 2, type: "user/message", time: ts + 10, data: { source: { kind: "runtime-context" } } },
    { seq: 3, type: "user/message", time: ts + 20, data: { source: { kind: "user" } } },
    {
      seq: 4,
      type: "assistant/attempt",
      time: ts + 30,
      data: {
        turn: 1,
        step: 1,
        stream: [{ usage: { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, totalTokens: 1100 } }],
      },
    },
    {
      seq: 5,
      type: "assistant/message",
      time: ts + 40,
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 10_000, reasoningTokens: 50, totalTokens: 11_200 },
      },
    },
    { seq: 6, type: "llm/retry-started", time: ts + 50, data: { turn: 1, step: 1 } },
    {
      seq: 7,
      type: "assistant/message",
      time: ts + 60,
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 0, totalTokens: 600 },
      },
    },
  ];
  const parsed = parseDshSessionJsonl(events.map((e) => JSON.stringify(e)).join("\n"), {
    size: 100,
    mtimeMs: ts,
  });

  assert.equal(parsed.isSubagent, false);
  assert.equal(parsed.requestRecords.length, 1);
  assert.equal(parsed.records.length, 2);
  assert.equal(parsed.records[0][8], 11_200);
  assert.equal(parsed.records[1][8], 600);

  const flashCost = calculateDshCost("deepseek-flash", {
    input: 1_000_000,
    output: 1_000_000,
    reasoning: 0,
    cacheRead: 1_000_000,
    cacheWrite: 0,
    total: 3_000_000,
  });
  assert.ok(Math.abs(flashCost - (0.3 + 1.2 + 0.006)) < 1e-9);

  const proCost = calculateDshCost("deepseek-v4-pro", {
    input: 1_000_000,
    output: 1_000_000,
    reasoning: 0,
    cacheRead: 1_000_000,
    cacheWrite: 0,
    total: 3_000_000,
  });
  assert.ok(Math.abs(proCost - (1.32 + 3.96 + 0.044)) < 1e-9);
});

test("buildActivityDashboardDataset supports engineScope dsh and all", () => {
  const ts = new Date(2026, 11, 2, 10, 0, 0).getTime();
  const dshPerFile = {
    "ws/s1/session.v4.jsonl.zstd": {
      size: 120,
      mtimeMs: ts,
      records: [[ts, "deepseek-official", "deepseek-flash", 2_000_000, 500_000, 0, 1_000_000, 0, 3_500_000, 1.206]],
      requestRecords: [[ts, "deepseek-official", "deepseek-flash"]],
    },
  };

  const dshOnly = buildActivityDashboardDataset({
    piPerFile: {
      "pi.jsonl": { records: [[ts, "openai-codex", "gpt-5", 100, 50, 0, 0, 150, 0.01]] },
    },
    agyDeltas: [],
    agyRequests: [],
    dshPerFile,
    engineScope: "dsh",
    now: new Date(2026, 11, 2, 12, 0, 0),
  });
  assert.equal(dshOnly.grandTotalTokens, 3_500_000);
  assert.equal(dshOnly.totalSessions, 1);
  assert.ok(Math.abs(dshOnly.totalCostUSD - 1.206) < 1e-9);

  const allCombined = buildActivityDashboardDataset({
    piPerFile: {
      "pi.jsonl": { records: [[ts, "openai-codex", "gpt-5", 100, 50, 0, 0, 150, 0.01]] },
    },
    agyDeltas: [],
    agyRequests: [],
    dshPerFile,
    engineScope: "all",
    now: new Date(2026, 11, 2, 12, 0, 0),
  });
  assert.equal(allCombined.grandTotalTokens, 3_500_150);
  assert.equal(allCombined.totalSessions, 2);
});
