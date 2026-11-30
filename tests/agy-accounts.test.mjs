import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as esbuild from "esbuild";

const rootDir = path.resolve(import.meta.dirname, "..");

async function loadAgyAccountsModule(tempDir) {
  const outfile = path.join(tempDir, "agy-accounts.cjs");
  await esbuild.build({
    entryPoints: [path.join(rootDir, "AgyAccounts.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    external: ["obsidian"],
  });
  return (await import(outfile)).default;
}

test("AgyAccounts: import, refresh quota, switch, and remove account in isolated temp dir", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pimate-agy-accounts-"));
  const homeDir = path.join(tempDir, "home");
  const baseDir = path.join(homeDir, ".gemini", "antigravity-cli");
  fs.mkdirSync(path.join(baseDir, "cache"), { recursive: true });

  try {
    const mod = await loadAgyAccountsModule(tempDir);

    const mockFetch = async (url) => {
      const s = String(url);
      if (s.includes("oauth2.googleapis.com/token")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ access_token: "fresh-tok", expires_in: 3600 }),
        };
      }
      if (s.includes("loadCodeAssist")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ cloudaicompanionProject: "proj-1", paidTier: { id: "pro", name: "Google AI Pro" } }),
        };
      }
      if (s.includes("fetchAvailableModels")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            models: {
              "gemini-3-pro": { quotaInfo: { remainingFraction: 0.85, resetTime: new Date(Date.now() + 2 * 3600_000).toISOString() } },
              "claude-sonnet-4": { quotaInfo: { remainingFraction: 0.9, resetTime: new Date(Date.now() + 2 * 3600_000).toISOString() } },
            },
          }),
        };
      }
      if (s.includes("retrieveUserQuotaSummary")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            groups: [
              {
                displayName: "Gemini",
                modelIds: ["gemini-3-pro"],
                buckets: [
                  { window: "5h", remaining_fraction: 0.85, reset_time: new Date(Date.now() + 2 * 3600_000).toISOString() },
                  { window: "weekly", remaining_fraction: 0.98, reset_time: new Date(Date.now() + 48 * 3600_000).toISOString() },
                ],
              },
              {
                displayName: "Claude/3P",
                modelIds: ["claude-sonnet-4"],
                buckets: [
                  { window: "5h", remaining_fraction: 1.0 },
                  { window: "7d", remaining_fraction: 0.9 },
                ],
              },
            ],
          }),
        };
      }
      return { ok: false, status: 404, text: async () => "{}" };
    };

    const opts = {
      homeDir,
      baseDir,
      oauthClientId: "test-client-id",
      oauthClientSecret: "test-client-secret",
      fetchFn: mockFetch,
      readSystemCred: () => ({
        token: {
          access_token: "tok-1",
          refresh_token: "ref-1",
          expiry: new Date(Date.now() + 3600_000).toISOString(),
        },
        id_token_email: "alice@example.com",
      }),
      writeSystemCred: (payload) => {
        fs.writeFileSync(path.join(tempDir, "written-sys-cred.json"), JSON.stringify(payload), "utf8");
        return { ok: true };
      },
    };

    // 1. Import current
    const imp = await mod.importCurrentAgyAccount(opts);
    assert.equal(imp.ok, true);
    assert.equal(imp.email, "alice@example.com");
    assert.equal(imp.store.accounts["alice@example.com"].quota.gemini5h, 85);
    assert.equal(imp.store.accounts["alice@example.com"].quota.gemini7d, 98);
    assert.equal(imp.store.accounts["alice@example.com"].quota.claude5h, 100);
    assert.equal(imp.store.accounts["alice@example.com"].quota.claude7d, 90);
    assert.equal(imp.store.accounts["alice@example.com"].quota.tierName, "Google AI Pro");

    // 1b. Direct quota status + disk cache
    const direct = await mod.fetchDirectAgyQuotaStatus(opts);
    assert.equal(direct.ok, true);
    assert.equal(direct.data.groups.length, 2);
    assert.equal(mod.readCachedAgyQuotaStatus(opts).groups.length, 2);

    // 2. Add a second account and switch to it (clears cached quota status)
    const store = mod.loadAgyAccountsStore(opts);
    store.accounts["bob@example.com"] = {
      email: "bob@example.com",
      accessToken: "tok-bob",
      refreshToken: "ref-bob",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      addedAtMs: Date.now(),
      updatedAtMs: Date.now(),
    };
    mod.saveAgyAccountsStore(store, opts);

    const sw = await mod.switchAgyAccount("bob@example.com", opts);
    assert.equal(sw.ok, true);
    assert.equal(sw.store.activeEmail, "bob@example.com");
    assert.equal(mod.readCachedAgyQuotaStatus(opts), null);
    const statusCache = JSON.parse(fs.readFileSync(path.join(baseDir, "cache", "pimate-account-status.json"), "utf8"));
    assert.equal(statusCache.email, "bob@example.com");
    const cliTok = JSON.parse(fs.readFileSync(path.join(baseDir, "antigravity-oauth-token"), "utf8"));
    assert.equal(cliTok.id_token_email, "bob@example.com");
    assert.equal(cliTok.token.refresh_token, "ref-bob");

    // 3. Refresh quota for bob
    const ref = await mod.refreshAgyAccountQuota("bob@example.com", opts);
    assert.equal(ref.ok, true);
    assert.equal(ref.store.accounts["bob@example.com"].quota.gemini5h, 85);

    // 3b. Stale detection & selective silent refresh
    const freshStore = mod.loadAgyAccountsStore(opts);
    assert.equal(mod.isAgyAccountQuotaStale(freshStore.accounts["bob@example.com"], Date.now(), 180_000), false);
    assert.equal(mod.isAgyAccountQuotaStale(freshStore.accounts["bob@example.com"], Date.now() + 181_000, 180_000), true);
    assert.equal(
      mod.isAgyAccountQuotaStale({
        ...freshStore.accounts["bob@example.com"],
        quota: { gemini5h: 85, gemini7d: 98, claude5h: 100, claude7d: 90, updatedAtMs: 1000, nextResetAtMs: 2000 },
      }, 2500, 180_000),
      true
    );

    const selective = await mod.refreshStaleAgyAccountQuotas({ ...opts, bypassBackoff: true, staleMs: 180_000 });
    assert.equal(selective.ok, true);
    assert.equal(selective.refreshedCount, 0);
    assert.equal(selective.skippedCount, 2);

    const selectiveStale = await mod.refreshStaleAgyAccountQuotas({
      ...opts,
      bypassBackoff: true,
      staleMs: 180_000,
      nowMs: Date.now() + 200_000,
    });
    assert.equal(selectiveStale.ok, true);
    assert.equal(selectiveStale.refreshedCount, 2);
    assert.equal(selectiveStale.skippedCount, 0);

    // 3c. Threshold auto-switch: above threshold -> skip; below threshold -> pick best backup & respect cooldown
    mod.updateAgyAutoSwitchConfig({ enabled: true, target: "gemini5h", thresholdPct: 15, cooldownSec: 60 }, opts);
    const storeForAuto = mod.loadAgyAccountsStore(opts);
    storeForAuto.activeEmail = "alice@example.com";
    storeForAuto.accounts["alice@example.com"].quota.gemini5h = 50;
    storeForAuto.accounts["bob@example.com"].quota.gemini5h = 85;
    mod.saveAgyAccountsStore(storeForAuto, opts);

    const noSwitch = await mod.evaluateAgyAutoSwitch({ ...opts, nowMs: 1_000_000 });
    assert.equal(noSwitch.switched, false);
    assert.equal(noSwitch.skippedReason, "above_threshold");

    storeForAuto.accounts["alice@example.com"].quota.gemini5h = 10;
    mod.saveAgyAccountsStore(storeForAuto, opts);
    const didSwitch = await mod.evaluateAgyAutoSwitch({ ...opts, nowMs: 1_000_000 });
    assert.equal(didSwitch.switched, true);
    assert.equal(didSwitch.toEmail, "bob@example.com");
    assert.equal(didSwitch.store.activeEmail, "bob@example.com");

    const cooldownSkip = await mod.evaluateAgyAutoSwitch({ ...opts, nowMs: 1_010_000 });
    assert.equal(cooldownSkip.switched, false);
    assert.equal(cooldownSkip.skippedReason, "cooldown");

    // 4. Remove bob -> active falls back to alice
    const rem = await mod.removeAgyAccount("bob@example.com", opts);
    assert.equal(rem.ok, true);
    assert.equal(rem.store.activeEmail, "alice@example.com");
    assert.equal(rem.store.accounts["bob@example.com"], undefined);
    const switchedCred = JSON.parse(fs.readFileSync(path.join(tempDir, "written-sys-cred.json"), "utf8"));
    assert.equal(switchedCred.id_token_email, "alice@example.com");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
