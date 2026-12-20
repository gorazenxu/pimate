import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as esbuild from "esbuild";

const rootDir = path.resolve(import.meta.dirname, "..");

async function loadTopbarModule(tempDir) {
  const outfile = path.join(tempDir, "topbar-metrics.cjs");
  await esbuild.build({
    entryPoints: [path.join(rootDir, "PimateTopbarMetrics.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    external: ["obsidian"],
  });
  return (await import(outfile)).default;
}

test("Pi quotas stay bound to the credential file and newest request even across account changes", async t => {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pimate-quota-order-"));
  t.after(() => fs.rmSync(homeDir, { recursive: true, force: true }));
  const mod = await loadTopbarModule(homeDir);
  const authPath = path.join(homeDir, "auth.json");
  const opts = { homeDir, authPath, force: true };
  const writeKey = key => fs.writeFileSync(authPath, JSON.stringify({ "kimi-coding": { type: "api_key", key } }));
  const response = remaining => ({ ok: true, status: 200, text: async () => JSON.stringify({ usage: { limit: 100, remaining } }) });
  writeKey("account-one");
  let release;
  const first = mod.resolvePiProviderQuota("kimi-coding", { ...opts, fetchFn: () => new Promise(resolve => { release = resolve; }) });
  await mod.resolvePiProviderQuota("kimi-coding", { ...opts, fetchFn: async () => response(83) });
  release(response(7));
  await first;
  assert.equal(mod.getCachedPiProviderQuota("kimi-coding", opts)?.primaryPct, 83);
  assert.equal(mod.getCachedPiProviderQuota("kimi-coding", { homeDir, authPath: authPath + ".other" }), null);
  const old = mod.resolvePiProviderQuota("kimi-coding", { ...opts, fetchFn: () => new Promise(resolve => { release = resolve; }) });
  writeKey("second");
  assert.equal(mod.getCachedPiProviderQuota("kimi-coding", opts), null);
  release(response(11));
  assert.equal(await old, null);
  assert.equal(mod.getCachedPiProviderQuota("kimi-coding", opts), null);
  assert.equal(await mod.resolvePiProviderQuota("kimi-coding", { ...opts, fetchFn: async () => response(undefined) }), null);
  let sent = 0;
  for (const ref of ["!provider-key-command", "$PROVIDER_KEY"]) {
    writeKey(ref);
    await mod.resolvePiProviderQuota("kimi-coding", { ...opts, fetchFn: async () => { sent++; return response(10); } });
  }
  assert.equal(sent, 0);
});

test("AGY quota badges never borrow another pool or show a weekly bucket as five hours", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pimate-quota-pool-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mod = await loadTopbarModule(dir);
  const status = { groups: [{ name: "Claude", buckets: [
    { id: "168h", name: "168 Hours", remainingFraction: 0.35, carried: true },
  ] }] };
  assert.equal(mod.extractAgyTopbarQuotaBadge(status, "gemini-4-neon"), null);
  const weekly = mod.extractAgyTopbarQuotaBadge(status, "claude");
  assert.equal(weekly.line1, "7d ≈35%");
  assert.equal(weekly.line2, undefined);
  status.groups[0].buckets[0].remainingFraction = -0.1;
  assert.equal(mod.extractAgyTopbarQuotaBadge(status, "claude"), null);
});

test("PimateTopbarMetrics: formatting, speed grades, AGY quota, and Pi provider quotas", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pimate-topbar-"));
  try {
    const mod = await loadTopbarModule(tempDir);

    // 1. Token formatter
    assert.equal(mod.formatTopbarTokens(1_400_000_000), "1.40B");
    assert.equal(mod.formatTopbarTokens(12_500_000), "12.5M");
    assert.equal(mod.formatTopbarTokens(42_300), "42K");
    assert.equal(mod.formatTopbarTokens(512), "512");
    assert.equal(mod.formatTopbarTokens(null), "--");

    // 2. Speed evaluation
    const waitEval = mod.evaluateTopbarSpeed(null, "waiting");
    assert.equal(waitEval.waiting, true);

    const fastEval = mod.evaluateTopbarSpeed(197.4, "settled");
    assert.equal(fastEval.glyph, "★");
    assert.equal(fastEval.color, "#8B5CF6");
    assert.equal(fastEval.text, "197.4 tok/s");

    const midEval = mod.evaluateTopbarSpeed(75.0, "streaming");
    assert.equal(midEval.glyph, "⚡");
    assert.equal(midEval.color, "#3B82F6");

    // 3. AGY quota badge matching
    const agyStatus = {
      fetchedAt: Date.now(),
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "g5h", name: "Five Hour", window: "5h", remainingFraction: 0.59 },
            { id: "g7d", name: "Weekly", window: "7d", remainingFraction: 0.7 },
          ],
        },
        {
          name: "Claude/3P",
          buckets: [
            { id: "c5h", name: "Five Hour", window: "5h", remainingFraction: 1.0 },
            { id: "c7d", name: "Weekly", window: "7d", remainingFraction: 0.92 },
          ],
        },
      ],
    };
    const geminiBadge = mod.extractAgyTopbarQuotaBadge(agyStatus, "gemini-4-hydrogen-medium");
    assert.equal(geminiBadge.line1, "5h 59%");
    assert.equal(geminiBadge.line2, "7d 70%");
    const claudeBadge = mod.extractAgyTopbarQuotaBadge(agyStatus, "claude-sonnet-4-6");
    assert.equal(claudeBadge.line1, "5h 100%");
    assert.equal(claudeBadge.line2, "7d 92%");

    // 3b. AGY Carbon / Argon / Orchestrator group matching
    const tierStatus = {
      fetchedAt: Date.now(),
      groups: [
        {
          name: "Claude/3P",
          buckets: [{ id: "c5h", name: "Five Hour", window: "5h", remainingFraction: 0.4 }],
        },
        {
          name: "Carbon & Orchestrator Pool",
          buckets: [
            { id: "g5h", name: "Five Hour", window: "5h", remainingFraction: 0.85 },
            { id: "g7d", name: "Weekly", window: "7d", remainingFraction: 0.91 },
          ],
        },
      ],
    };
    const carbonBadge = mod.extractAgyTopbarQuotaBadge(tierStatus, "gemini-4-carbon-high");
    assert.equal(carbonBadge.line1, "5h 85%");
    assert.equal(carbonBadge.line2, "7d 91%");

    // 4. Pi provider quotas with mocked auth.json & fetchFn
    const authPath = path.join(tempDir, "auth.json");
    fs.writeFileSync(
      authPath,
      JSON.stringify({
        "openai-codex": { type: "oauth", access: "tok-codex", accountId: "acct-1" },
        "minimax-cn": { type: "api_key", key: "mm-key" },
        "kimi-coding": { type: "api_key", key: "kimi-key" },
        deepseek: { type: "api_key", key: "ds-key" },
      }),
      "utf8"
    );

    const mockFetch = async (url) => {
      const u = String(url);
      if (u.includes("chatgpt.com/backend-api/wham/usage")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            plan_type: "plus",
            rate_limit: {
              primary_window: { used_percent: 81, limit_window_seconds: 18000 },
              secondary_window: { used_percent: 44, limit_window_seconds: 604800 },
            },
          }),
        };
      }
      if (u.includes("minimaxi.com")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            model_remains: [{
              model_name: "general",
              start_time: 1000,
              end_time: 1000 + 4 * 3600000,
              current_interval_remaining_percent: 93,
              current_weekly_remaining_percent: 94,
            }],
          }),
        };
      }
      if (u.includes("api.kimi.com")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ usage: { limit: "100", remaining: "100" } }),
        };
      }
      return { ok: false, status: 404, text: async () => "{}" };
    };

    const codexBadge = await mod.resolvePiProviderQuota("openai-codex", { homeDir: tempDir, authPath, fetchFn: mockFetch, force: true });
    assert.equal(codexBadge.line1, "5h 19%");
    assert.equal(codexBadge.line2, "7d 56%");

    const mmBadge = await mod.resolvePiProviderQuota("minimax-cn", { homeDir: tempDir, authPath, fetchFn: mockFetch, force: true });
    assert.equal(mmBadge.line1, "4h 93%");
    assert.equal(mmBadge.line2, "7d 94%");

    const kimiBadge = await mod.resolvePiProviderQuota("kimi-coding", { homeDir: tempDir, authPath, fetchFn: mockFetch, force: true });
    assert.equal(kimiBadge.line1, "100%");

    const dsBadge = await mod.resolvePiProviderQuota("deepseek", { homeDir: tempDir, authPath, fetchFn: mockFetch, force: true });
    assert.equal(dsBadge, null);

    // 5. configureTopbarMetricsNetwork routes Pi quota through Obsidian requestUrl
    let requestUrlCalls = 0;
    mod.configureTopbarMetricsNetwork(async (req) => {
      requestUrlCalls++;
      assert.match(req.url, /chatgpt\.com\/backend-api\/wham\/usage/);
      return {
        status: 200,
        text: JSON.stringify({
          plan_type: "pro",
          rate_limit: {
            primary_window: { used_percent: 12, limit_window_seconds: 18000 },
            secondary_window: { used_percent: 30, limit_window_seconds: 604800 },
          },
        }),
      };
    });
    const [viaObsidian, viaObsidianCoalesced] = await Promise.all([
      mod.resolvePiProviderQuota("openai-codex", { homeDir: tempDir, authPath }),
      mod.resolvePiProviderQuota("openai-codex", { homeDir: tempDir, authPath }),
    ]);
    assert.equal(requestUrlCalls, 1);
    assert.equal(viaObsidian.line1, "5h 88%");
    assert.equal(viaObsidian.line2, "7d 70%");
    assert.equal(viaObsidianCoalesced.line1, "5h 88%");

    // 6. extractAgyTopbarQuotaBadge matches Helium and unseen future Google models to Gemini pool
    const quotaStatus = {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { window: "5h", remainingFraction: 0.72 },
            { window: "weekly", remainingFraction: 0.55 },
          ],
        },
        {
          name: "Claude / 3P Models",
          buckets: [
            { window: "5h", remainingFraction: 0.91 },
            { window: "weekly", remainingFraction: 0.84 },
          ],
        },
      ],
    };
    assert.equal(mod.extractAgyTopbarQuotaBadge(quotaStatus, "gemini-helium-high").line1, "5h 72%");
    assert.equal(mod.extractAgyTopbarQuotaBadge(quotaStatus, "gemini-5-lithium-high").line1, "5h 72%");
    assert.equal(mod.extractAgyTopbarQuotaBadge(quotaStatus, "claude-sonnet-5-5-high").line1, "5h 91%");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
