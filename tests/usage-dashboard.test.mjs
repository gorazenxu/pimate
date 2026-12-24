import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Module } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const bundle = await build({
  entryPoints: [`${root}PimateUsageDashboard.ts`],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  logLevel: "silent",
});
const compiled = new Module(`${root}usage-dashboard-test.cjs`);
compiled.paths = Module._nodeModulePaths(root);
compiled._compile(bundle.outputFiles[0].text, `${root}usage-dashboard-test.cjs`);

const {
  buildActivityDashboardDataset,
  computeDashboardTimelineWindow,
  computeTopDailyRanks,
  formatDashTokens,
  formatUsdWithCny,
  getHeatLevel,
} = compiled.exports;

test("formatDashTokens, formatUsdWithCny, and getHeatLevel match plugin conventions", () => {
  assert.equal(formatDashTokens(0), "0");
  assert.equal(formatDashTokens(850), "850");
  assert.equal(formatDashTokens(12_500), "12.5K");
  assert.equal(formatDashTokens(68_800_000), "68.8M");
  assert.equal(formatDashTokens(1_490_000_000), "1.49B");

  assert.equal(formatUsdWithCny(10), "≈ $10.00 (¥67.20)");
  assert.equal(getHeatLevel(0), 0);
  assert.equal(getHeatLevel(1_000_000), 1);
  assert.equal(getHeatLevel(29_999_999), 1);
  assert.equal(getHeatLevel(30_000_000), 2);
  assert.equal(getHeatLevel(79_999_999), 2);
  assert.equal(getHeatLevel(80_000_000), 3);
  assert.equal(getHeatLevel(149_999_999), 3);
  assert.equal(getHeatLevel(150_000_000), 4);
});

test("computeTopDailyRanks returns top 3 active days sorted descending", () => {
  const dailyMap = {
    "2026-11-01": { date: "2026-11-01", input: 1, output: 1, cache: 0, total: 50_000_000, costUSD: 1 },
    "2026-11-02": { date: "2026-11-02", input: 1, output: 1, cache: 0, total: 180_000_000, costUSD: 3 },
    "2026-11-03": { date: "2026-11-03", input: 1, output: 1, cache: 0, total: 0, costUSD: 0 },
    "2026-11-04": { date: "2026-11-04", input: 1, output: 1, cache: 0, total: 120_000_000, costUSD: 2 },
    "2026-11-05": { date: "2026-11-05", input: 1, output: 1, cache: 0, total: 120_000_000, costUSD: 2 },
  };
  const top = computeTopDailyRanks(["2026-11-01", "2026-11-02", "2026-11-03", "2026-11-04", "2026-11-05"], dailyMap);
  assert.deepEqual(
    top.map((t) => [t.rank, t.date, t.total]),
    [
      [1, "2026-11-02", 180_000_000],
      [2, "2026-11-05", 120_000_000],
      [3, "2026-11-04", 120_000_000],
    ]
  );
});

test("buildActivityDashboardDataset merges Pi + AGY, excludes baseline from dailyMap, and filters by engineScope", () => {
  const now = new Date(2026, 11, 1, 15, 0, 0); // 2026-12-01
  const todayTs = new Date(2026, 11, 1, 10, 0, 0).getTime();
  const novTs = new Date(2026, 10, 20, 10, 0, 0).getTime();

  const piPerFile = {
    "s1.jsonl": {
      records: [
        [todayTs, "openai-codex", "gpt-6.1-terra", 100_000, 10_000, 900_000, 0, 1_010_000, 1.5],
        [novTs, "minimax-cn", "MiniMax-M3", 50_000, 5_000, 450_000, 0, 505_000, 0],
      ],
      requestRecords: [[todayTs, "openai-codex", "gpt-6.1-terra"]],
    },
  };

  const agyDeltas = [
    {
      snapshot: {
        conversationId: "agy-conv-1",
        cwd: "/vault",
        model: "gemini-4-hydrogen-high",
        observedAt: todayTs,
        origin: "pimate",
        cumulative: { input: 200_000, output: 20_000, thinking: 5_000, cacheRead: 800_000, total: 220_000 },
      },
      delta: { input: 200_000, output: 20_000, thinking: 5_000, cacheRead: 800_000, total: 220_000 },
      baseline: false,
    },
    {
      snapshot: {
        conversationId: "agy-conv-legacy",
        cwd: "/vault",
        model: "claude-opus-5-5-medium",
        observedAt: todayTs,
        origin: "resumed",
        cumulative: { input: 1_000_000, output: 100_000, thinking: 0, cacheRead: 0, total: 1_100_000 },
      },
      delta: { input: 1_000_000, output: 100_000, thinking: 0, cacheRead: 0, total: 1_100_000 },
      baseline: true,
    },
  ];

  const allDs = buildActivityDashboardDataset({
    piPerFile,
    agyDeltas,
    agyRequests: [{ conversationId: "agy-conv-1", model: "gemini-4-hydrogen-high", observedAt: todayTs }],
    engineScope: "all",
    now,
  });

  // All-time grand total includes baseline (1,010,000 + 505,000 + 1,020,000 + 1,100,000 = 3,635,000)
  assert.equal(allDs.grandTotalTokens, 3_635_000);
  // Today excludes baseline (1,010,000 + 1,020,000 = 2,030,000)
  assert.equal(allDs.todayTokens, 2_030_000);
  assert.equal(allDs.firstUseDate, "2026-11-20");
  assert.equal(allDs.totalActiveDays, 2);
  assert.equal(allDs.monthActiveDays, 1);
  assert.equal(allDs.totalSessions, 3);
  assert.ok(allDs.hybridFallbackTokens > 0);
  assert.ok(allDs.cacheReadPct !== null && allDs.cacheReadPct > 50);

  const agyOnly = buildActivityDashboardDataset({
    piPerFile,
    agyDeltas,
    agyRequests: [],
    engineScope: "agy",
    now,
  });
  assert.equal(agyOnly.grandTotalTokens, 2_120_000);
  assert.equal(agyOnly.todayTokens, 1_020_000);

  const piOnly = buildActivityDashboardDataset({
    piPerFile,
    agyDeltas,
    agyRequests: [],
    engineScope: "pi",
    now,
  });
  assert.equal(piOnly.grandTotalTokens, 1_515_000);
  assert.equal(piOnly.todayTokens, 1_010_000);
});

test("Pi usage counts copied entries once and includes cache writes in the hit rate", () => {
  const now = new Date(2026, 11, 1, 12);
  const original = [now.getTime(), "provider", "model", 10, 5, 40, 50, 105, 1, "original"];
  const separateCall = [...original.slice(0, 9), "separate"];
  const legacy = original.slice(0, 9);
  const data = buildActivityDashboardDataset({
    piPerFile: {
      original: { records: [original, legacy] },
      fork: { records: [[...original], separateCall, [...legacy]] },
    },
    engineScope: "pi",
    now,
  });
  assert.equal(data.grandTotalTokens, 420);
  assert.equal(data.todayTokens, 420);
  assert.equal(data.totalCostUSD, 4);
  assert.equal(data.cacheReadPct, 40);
});

test("computeDashboardTimelineWindow anchors to firstUseDate under 1 year and rolls over 1 year", () => {
  const today = new Date(2026, 11, 1); // 2026-12-01
  const shortWin = computeDashboardTimelineWindow("2026-08-28", today, 0);
  assert.equal(shortWin.canPrev, false);
  assert.equal(shortWin.canNext, false);
  assert.equal(shortWin.winStart.getFullYear(), 2026);
  assert.equal(shortWin.winStart.getMonth(), 7);
  assert.equal(shortWin.winStart.getDate(), 28);

  const longWin = computeDashboardTimelineWindow("2025-01-01", today, 0);
  assert.equal(longWin.canPrev, true);
  assert.equal(longWin.canNext, false);
});

test("expandAgyUsageDeltasWithTranscripts splits Orchestrator usage per model and falls back cleanly", async () => {
  const storeBundle = await build({
    entryPoints: [`${root}AgyUsageStore.ts`],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    logLevel: "silent",
  });
  const storeMod = new Module(`${root}agy-usage-store-test.cjs`);
  storeMod.paths = Module._nodeModulePaths(root);
  storeMod._compile(storeBundle.outputFiles[0].text, `${root}agy-usage-store-test.cjs`);
  const {
    clearAgyTranscriptUsageCache,
    expandAgyUsageDeltasWithTranscripts,
  } = storeMod.exports;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pimate-orch-usage-"));
  const orchId = "11111111-2222-3333-4444-555555555555";
  const missingId = "66666666-7777-8888-9999-aaaaaaaaaaaa";
  const normalId = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
  const logDir = path.join(tmpDir, "brain", orchId, ".system_generated", "logs");
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(
    path.join(logDir, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", content: "hi" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-medium",
        created_at: "2026-12-19T10:00:00.000Z",
        input_tokens: 1000,
        output_tokens: 200,
        cache_read_tokens: 5000,
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-helium-high",
        created_at: "2026-12-19T10:00:05.000Z",
        input_tokens: 2000,
        output_tokens: 300,
        cache_read_tokens: 8000,
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-hydrogen-high",
        created_at: "2026-12-19T10:00:10.000Z",
        input_tokens: 3000,
        output_tokens: 400,
        cache_read_tokens: 9000,
      }),
    ].join("\n") + "\n",
    "utf8"
  );

  try {
    clearAgyTranscriptUsageCache();
    const inputDeltas = [
      {
        snapshot: {
          conversationId: orchId,
          cwd: "/vault",
          model: "gemini-pro-orchestrator-neon",
          observedAt: Date.parse("2026-12-19T10:00:12.000Z"),
          numTurns: 1,
          origin: "pimate",
          cumulative: { input: 6000, output: 900, thinking: 0, cacheRead: 22000, total: 6900 },
        },
        delta: { input: 6000, output: 900, thinking: 0, cacheRead: 22000, total: 6900 },
        baseline: false,
      },
      {
        snapshot: {
          conversationId: missingId,
          cwd: "/vault",
          model: "gemini-pro-orchestrator-neon",
          observedAt: Date.parse("2026-12-19T10:05:00.000Z"),
          numTurns: 1,
          origin: "pimate",
          cumulative: { input: 100, output: 20, thinking: 0, cacheRead: 0, total: 120 },
        },
        delta: { input: 100, output: 20, thinking: 0, cacheRead: 0, total: 120 },
        baseline: false,
      },
      {
        snapshot: {
          conversationId: normalId,
          cwd: "/vault",
          model: "gemini-4-hydrogen-high",
          observedAt: Date.parse("2026-12-19T10:06:00.000Z"),
          numTurns: 1,
          origin: "pimate",
          cumulative: { input: 500, output: 50, thinking: 0, cacheRead: 0, total: 550 },
        },
        delta: { input: 500, output: 50, thinking: 0, cacheRead: 0, total: 550 },
        baseline: false,
      },
    ];

    const { deltas, expandedConversationIds } = await expandAgyUsageDeltasWithTranscripts(
      inputDeltas,
      { dataDir: tmpDir }
    );

    assert.equal(expandedConversationIds.has(orchId), true);
    assert.equal(expandedConversationIds.has(missingId), false);
    assert.equal(expandedConversationIds.has(normalId), false);
    assert.equal(deltas.length, 5); // 3 transcript rows + missing fallback + normal untouched

    const orchRows = deltas.filter((d) => d.snapshot.conversationId === orchId);
    assert.deepEqual(
      orchRows.map((r) => r.snapshot.model),
      ["gemini-4-neon-medium", "gemini-helium-high", "gemini-4-hydrogen-high"]
    );
    assert.equal(orchRows.every((r) => r.fromTranscript === true), true);
    assert.equal(orchRows.reduce((s, r) => s + r.delta.input, 0), 6000);
    assert.equal(orchRows.reduce((s, r) => s + r.delta.output, 0), 900);
    assert.equal(orchRows.reduce((s, r) => s + r.delta.cacheRead, 0), 22000);

    // Fallback row for deleted transcript is preserved untouched
    const fallbackRow = deltas.find((d) => d.snapshot.conversationId === missingId);
    assert.equal(fallbackRow?.snapshot.model, "gemini-pro-orchestrator-neon");
    assert.equal(fallbackRow?.delta.total, 120);

    // Non-orchestrator conversation is untouched
    const normalRow = deltas.find((d) => d.snapshot.conversationId === normalId);
    assert.equal(normalRow?.snapshot.model, "gemini-4-hydrogen-high");
    assert.equal(normalRow?.fromTranscript, undefined);

    // A previously resumed conversation can include older, non-Orchestrator,
    // incomplete, and newer steps in the same transcript. Never replace all
    // snapshots just because one of the models is Orchestrator.
    const make = (at, model, input, output, cacheRead, baseline = false) => {
      const delta = { input, output, cacheRead, thinking: 0, total: input + output };
      return {
        snapshot: { ...inputDeltas[0].snapshot, model, observedAt: Date.parse("2026-12-19T10:00:00.000Z") + at },
        delta, baseline,
      };
    };
    const orch = inputDeltas[0].snapshot.model;
    const baseline = make(1000, orch, 1000, 200, 5000, true);
    const switched = make(6000, "gemini-4-neon", 2000, 300, 8000);
    const right = make(11000, orch, 3000, 400, 9000);
    const absent = make(15000, orch, 10, 5, 0);
    const mixed = await expandAgyUsageDeltasWithTranscripts([baseline, switched, right, absent], { dataDir: tmpDir });
    assert.equal(mixed.deltas.length, 4);
    assert.equal(mixed.deltas[0], baseline);
    assert.equal(mixed.deltas[1], switched);
    assert.equal(mixed.deltas[2].fromTranscript, true);
    assert.equal(mixed.deltas[2].snapshot.model, "gemini-4-hydrogen-high");
    assert.equal(mixed.deltas[3], absent);
    const partial = make(6000, orch, 8000, 999, 18000);
    const incomplete = await expandAgyUsageDeltasWithTranscripts([partial], { dataDir: tmpDir });
    assert.deepEqual(incomplete.deltas, [partial]);
    assert.equal(incomplete.expandedConversationIds.size, 0);

    const thinkingMissing = { ...right, delta: { ...right.delta, thinking: 125 } };
    const recovered = await expandAgyUsageDeltasWithTranscripts(
      [baseline, switched, thinkingMissing], { dataDir: tmpDir },
    );
    const recoveredRows = recovered.deltas.slice(2);
    assert.deepEqual(recoveredRows.map(row => row.snapshot.model), ["gemini-4-hydrogen-high"]);
    assert.equal(recoveredRows[0].delta.thinking, 125);
    for (const [field, amount] of Object.entries(thinkingMissing.delta)) {
      assert.equal(recoveredRows.reduce((sum, row) => sum + row.delta[field], 0), amount);
    }
    assert.equal(recovered.firstModelBySnapshot.get(thinkingMissing.snapshot), "gemini-4-hydrogen-high");
  } finally {
    clearAgyTranscriptUsageCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
