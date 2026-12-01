import assert from "node:assert/strict";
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
