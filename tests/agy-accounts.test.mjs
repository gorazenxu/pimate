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
      readSystemCred: () => {
        const writtenPath = path.join(tempDir, "written-sys-cred.json");
        if (fs.existsSync(writtenPath)) {
          return JSON.parse(fs.readFileSync(writtenPath, "utf8"));
        }
        return {
          token: {
            access_token: "tok-1",
            refresh_token: "ref-1",
            expiry: new Date(Date.now() + 3600_000).toISOString(),
          },
          id_token_email: "alice@example.com",
        };
      },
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
    await mod.switchAgyAccount("alice@example.com", opts);
    mod.updateAgyAutoSwitchConfig({ enabled: true, target: "gemini5h", thresholdPct: 15, cooldownSec: 60 }, opts);
    const storeForAuto = mod.loadAgyAccountsStore(opts);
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

    // 5. External switch via OS credential (e.g. `agy auth` / desktop plugin) reconciles activeEmail,
    // invalidates stale quota cache belonging to another account, and syncs status cache.
    const carolStore = mod.loadAgyAccountsStore(opts);
    carolStore.accounts["carol@example.com"] = {
      email: "carol@example.com",
      accessToken: "tok-carol",
      refreshToken: "ref-carol",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      addedAtMs: Date.now(),
      updatedAtMs: Date.now(),
    };
    mod.saveAgyAccountsStore(carolStore, opts);
    mod.writeCachedAgyQuotaStatus({
      groups: [{ name: "Gemini", buckets: [{ id: "g5", name: "5h", window: "5h", remainingFraction: 0.9 }] }],
      fetchedAt: Date.now(),
    }, "alice@example.com", opts);
    fs.writeFileSync(path.join(baseDir, "cache", "pimate-account-status.json"), JSON.stringify({
      email: "alice@example.com",
      capturedAt: Date.now(),
    }));

    const extOpts = {
      ...opts,
      readSystemCred: () => ({
        token: {
          access_token: "tok-carol-fresh",
          refresh_token: "ref-carol-fresh",
          expiry: new Date(Date.now() + 7200_000).toISOString(),
        },
        id_token_email: "carol@example.com",
      }),
    };
    // Cached quota belonged to alice -> hidden when live OS credential switched to carol
    assert.equal(mod.readCachedAgyQuotaStatus(extOpts), null);

    // Legacy 1.1.31 cache files had no email field; attribute them to the saved active account.
    const quotaCachePath = path.join(baseDir, "cache", "pimate-quota-cache.json");
    fs.writeFileSync(quotaCachePath, JSON.stringify({
      data: {
        groups: [{ name: "Gemini", buckets: [{ id: "g5", name: "5h", window: "5h", remainingFraction: 0.9 }] }],
        fetchedAt: Date.now(),
      },
    }));
    assert.equal(mod.readCachedAgyQuotaStatus(extOpts), null);

    const synced = mod.syncAgyAccountsStoreWithSystem(extOpts);
    assert.equal(synced.changed, true);
    assert.equal(synced.isExternalActive, false);
    assert.equal(synced.liveEmail, "carol@example.com");
    assert.equal(synced.store.activeEmail, "carol@example.com");
    assert.equal(synced.store.accounts["carol@example.com"].refreshToken, "ref-carol-fresh");
    assert.equal(fs.existsSync(quotaCachePath), false);
    const syncedStatus = JSON.parse(fs.readFileSync(path.join(baseDir, "cache", "pimate-account-status.json"), "utf8"));
    assert.equal(syncedStatus.email, "carol@example.com");

    // 6. Unregistered external OS credential reports isExternalActive=true without fabricating active row
    const unregOpts = {
      ...opts,
      readSystemCred: () => ({
        token: { access_token: "tok-dave", refresh_token: "ref-dave" },
        id_token_email: "dave@example.com",
      }),
    };
    const extUnreg = mod.syncAgyAccountsStoreWithSystem(unregOpts);
    assert.equal(extUnreg.isExternalActive, true);
    assert.equal(extUnreg.liveEmail, "dave@example.com");

    // 7. 7d retention across direct API omissions + resetTime rollover + CLI calibration backfill
    const now = 2_000_000_000_000;
    const futureReset = new Date(now + 3600_000).toISOString();
    const pastReset = new Date(now - 60_000).toISOString();
    const retained = mod.mergeAgyQuotaSnapshot(
      { gemini5h: 81, gemini7d: null, claude5h: 100, claude7d: 50, updatedAtMs: now },
      { gemini5h: 85, gemini7d: 55, claude5h: 100, claude7d: 50, gemini7dResetTime: futureReset, fullCalibratedAtMs: now - 10_000, updatedAtMs: now - 10_000 },
      now
    );
    assert.equal(retained.gemini7d, 55);
    assert.equal(retained.gemini7dResetTime, futureReset);
    assert.equal(retained.fullCalibratedAtMs, now - 10_000);

    const rolledOver = mod.mergeAgyQuotaSnapshot(
      { gemini5h: 100, gemini7d: null, claude5h: 100, claude7d: 100, updatedAtMs: now },
      { gemini5h: 85, gemini7d: 55, claude5h: 100, claude7d: 50, gemini7dResetTime: pastReset, updatedAtMs: now - 10_000 },
      now
    );
    assert.equal(rolledOver.gemini7d, 100);
    assert.equal(rolledOver.gemini7dResetTime, undefined);

    // Direct API omitting Gemini Models synthesizes Gemini group from models + retained 7d,
    // flags missingAuthoritativeGemini7d=true, and CLI calibration backfills authoritative 7d
    const gemini4Opts = {
      ...extOpts,
      fetchFn: async (url) => {
        const s = String(url);
        if (s.includes("loadCodeAssist")) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ cloudaicompanionProject: "proj-g4", paidTier: { id: "pro", name: "Google AI Pro" } }) };
        }
        if (s.includes("fetchAvailableModels")) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              models: {
                "gemini-4-hydrogen-high": { quotaInfo: { remainingFraction: 0.72, resetTime: new Date(Date.now() + 2 * 3600_000).toISOString() } },
              },
            }),
          };
        }
        if (s.includes("retrieveUserQuotaSummary")) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              groups: [{ displayName: "Claude and GPT models", buckets: [{ bucketId: "3p-5h", window: "5h", remainingFraction: 1 }, { bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.5 }] }],
            }),
          };
        }
        return { ok: false, status: 404, text: async () => "{}" };
      },
    };
    const g4Before = mod.loadAgyAccountsStore(gemini4Opts);
    g4Before.accounts["carol@example.com"].quota = {
      gemini5h: 75,
      gemini7d: 55,
      claude5h: 100,
      claude7d: 50,
      gemini7dResetTime: new Date(Date.now() + 48 * 3600_000).toISOString(),
      updatedAtMs: Date.now() - 60_000,
    };
    mod.saveAgyAccountsStore(g4Before, gemini4Opts);

    const directG4 = await mod.fetchDirectAgyQuotaStatus(gemini4Opts);
    assert.equal(directG4.ok, true);
    assert.equal(directG4.missingAuthoritativeGemini7d, true);
    const geminiGroup = directG4.data.groups.find((g) => /gemini/i.test(g.name));
    assert.ok(geminiGroup, "synthesized Gemini group should exist");
    assert.equal(geminiGroup.buckets.find((b) => b.window === "5h")?.remainingFraction, 0.72);
    assert.equal(geminiGroup.buckets.find((b) => b.window === "weekly")?.remainingFraction, 0.55);

    const cliGroups = [
      {
        name: "Gemini Models",
        buckets: [
          { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remainingFraction: 0.49, resetTime: new Date(Date.now() + 48 * 3600_000).toISOString() },
          { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remainingFraction: 0.59, resetTime: new Date(Date.now() + 3 * 3600_000).toISOString() },
        ],
      },
    ];
    // A background CLI quota result must not be attached to a different account
    // if the user switches credentials while the command is running.
    mod.applyCliUsageGroupsToAccountStore(cliGroups, gemini4Opts, "alice@example.com");
    assert.equal(mod.loadAgyAccountsStore(gemini4Opts).accounts["carol@example.com"].quota.gemini7d, 55);

    mod.applyCliUsageGroupsToAccountStore(cliGroups, gemini4Opts);
    const afterCalib = mod.loadAgyAccountsStore(gemini4Opts);
    assert.equal(afterCalib.accounts["carol@example.com"].quota.gemini7d, 49);
    assert.equal(afterCalib.accounts["carol@example.com"].quota.gemini5h, 59);
    assert.equal(typeof afterCalib.accounts["carol@example.com"].quota.fullCalibratedAtMs, "number");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("direct quota refresh keeps the new current account and its cache after an old request returns", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pimate-quota-race-"));
  const baseDir = path.join(tempDir, ".gemini", "antigravity-cli");
  const alice = "alice@example.com";
  const bob = "bob@example.com";
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  let liveEmail = alice;
  let oldRequestStarted;
  let releaseOldRequest;
  const started = new Promise(resolve => { oldRequestStarted = resolve; });
  const deferred = new Promise(resolve => { releaseOldRequest = resolve; });
  const reply = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
  try {
    const mod = await loadAgyAccountsModule(tempDir);
    const opts = {
      homeDir: tempDir, baseDir,
      readSystemCred: () => ({
        id_token_email: liveEmail,
        token: { access_token: liveEmail, refresh_token: liveEmail, expiry: expiresAt },
      }),
      writeSystemCred: () => assert.fail("quota refresh must not write system credentials"),
      fetchFn: async (url, init) => {
        const forAlice = init.headers.Authorization === `Bearer ${alice}`;
        if (String(url).includes("loadCodeAssist") && forAlice) {
          oldRequestStarted();
          await deferred;
        }
        return reply({ groups: [{ displayName: "Gemini", buckets: [
          { window: "5h", remainingFraction: forAlice ? 0.22 : 0.94 },
        ] }] });
      },
    };
    const account = email => ({ email, refreshToken: email, accessToken: email, expiresAt, addedAtMs: 1, updatedAtMs: 1 });
    mod.saveAgyAccountsStore({ version: 1, activeEmail: alice, accounts: {
      [alice]: account(alice), [bob]: account(bob),
    } }, opts);
    const statusPath = path.join(baseDir, "cache", "pimate-account-status.json");
    fs.mkdirSync(path.dirname(statusPath), { recursive: true });
    fs.writeFileSync(statusPath, JSON.stringify({ email: alice }));
    const old = mod.fetchDirectAgyQuotaStatus(opts);
    await started;
    liveEmail = bob;
    mod.syncAgyAccountsStoreWithSystem(opts);
    const current = await mod.fetchDirectAgyQuotaStatus(opts);
    releaseOldRequest();
    const previous = await old;
    assert.equal(current.ok, true);
    assert.equal(previous.ok, false);
    const store = mod.loadAgyAccountsStore(opts);
    assert.equal(store.activeEmail, bob);
    assert.equal(store.accounts[alice].quota.gemini5h, 22);
    assert.equal(store.accounts[bob].quota.gemini5h, 94);
    assert.equal(JSON.parse(fs.readFileSync(statusPath, "utf8")).email, bob);
    assert.deepEqual(mod.readCachedAgyQuotaStatus(opts), current.data);
  } finally {
    releaseOldRequest?.();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("direct quota refresh never pairs a system email with another OAuth file's token", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pimate-quota-identity-"));
  const baseDir = path.join(tempDir, ".gemini", "antigravity-cli");
  try {
    fs.mkdirSync(baseDir, { recursive: true });
    fs.writeFileSync(path.join(tempDir, ".gemini", "oauth_creds.json"), JSON.stringify({
      email: "bob@example.com", access_token: "bob-access", refresh_token: "bob-refresh",
      expiry_date: Date.now() + 3600_000,
    }));
    const mod = await loadAgyAccountsModule(tempDir);
    let requests = 0;
    const opts = {
      homeDir: tempDir, baseDir,
      readSystemCred: () => ({ id_token_email: "alice@example.com" }),
      fetchFn: async (_url, init) => {
        requests++;
        assert.equal(init.headers.Authorization, "Bearer bob-access");
        return { ok: true, status: 200, text: async () => JSON.stringify({
          groups: [{ displayName: "Gemini", buckets: [{ window: "5h", remainingFraction: 0.50 }] }],
        }) };
      },
    };
    assert.equal((await mod.fetchDirectAgyQuotaStatus(opts)).ok, false);
    assert.equal(requests, 0);
    const verified = await mod.fetchDirectAgyQuotaStatus({ ...opts, readSystemCred: () => null });
    assert.equal(verified.ok, true);
    assert.equal(verified.email, "bob@example.com");
    assert.ok(requests > 0);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("AGY releases a timed-out OAuth slot and ignores late completion during a retry", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pimate-agy-timeout-"));
  try {
    const mod = await loadAgyAccountsModule(dir);
    const opts = { homeDir: dir, baseDir: path.join(dir, "agy"),
      oauthClientId: "mock", oauthClientSecret: "mock", writeSystemCred: () => assert.fail("late switch") };
    const email = "expired@example.com";
    mod.saveAgyAccountsStore({ version: 1, accounts: {
      [email]: { email, refreshToken: "expired", expiresAt: new Date(0).toISOString() },
    } }, opts);
    let calls = 0, finish;
    mod.configureAgyAccountNetwork(() => {
      calls++;
      return new Promise(resolve => { finish = resolve; });
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const first = mod.switchAgyAccount(email, opts);
    t.mock.timers.tick(15001);
    assert.match((await first).error, /Request timeout/);
    assert.match((await mod.switchAgyAccount(email, opts)).error, /Request timeout/);
    assert.equal(calls, 1);
    const late = finish;
    t.mock.timers.tick(5001);
    const next = mod.switchAgyAccount(email, opts);
    assert.equal(calls, 2);
    late({ status: 200, text: '{"access_token":"late"}' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(mod.loadAgyAccountsStore(opts).accounts[email].accessToken, undefined);
    const sameRetry = mod.switchAgyAccount(email, opts);
    assert.equal(calls, 2);
    finish({ status: 401, text: '{}' });
    assert.equal((await next).ok, false);
    assert.equal((await sameRetry).ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("auto-switch revalidates the live account, threshold and enabled flag after OAuth", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pimate-switch-race-"));
  try {
    const mod = await loadAgyAccountsModule(dir);
    const a = "current@example.com", b = "backup@example.com";
    const account = (email, value) => ({ email, refreshToken: email, expiresAt: new Date(0).toISOString(),
      quota: { gemini5h: value, updatedAtMs: Date.now() } });
    for (const change of ["disable", "threshold", "manual", "recovered"]) {
      let live = a, writes = 0;
      const opts = { baseDir: dir, homeDir: dir, oauthClientId: "mock", oauthClientSecret: "mock",
        readSystemCred: () => ({ id_token_email: live }),
        writeSystemCred: () => { writes++; return { ok: true }; },
        fetchFn: async () => {
          if (change === "disable") mod.updateAgyAutoSwitchConfig({ enabled: false }, opts);
          if (change === "threshold") mod.updateAgyAutoSwitchConfig({ thresholdPct: 3 }, opts);
          if (change === "manual") live = "other@example.com";
          if (change === "recovered") {
            const store = mod.loadAgyAccountsStore(opts);
            store.accounts[a].quota.gemini5h = 99;
            mod.saveAgyAccountsStore(store, opts);
          }
          return { status: 200, text: async () => '{"access_token":"fresh","expires_in":3600}' };
        } };
      mod.saveAgyAccountsStore({ version: 1, activeEmail: a, accounts: { [a]: account(a, 5), [b]: account(b, 95) },
        autoSwitch: { enabled: true, target: "gemini5h", thresholdPct: 10, cooldownSec: 60 } }, opts);
      const result = await mod.evaluateAgyAutoSwitch(opts);
      assert.equal(result.skippedReason, "state_changed", change);
      assert.equal(writes, 0);
      if (change === "disable") assert.equal(mod.loadAgyAccountsStore(opts).autoSwitch.enabled, false);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("AGY quota batch uses two account workers and retains successful results", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pimate-batch-"));
  try {
    const mod = await loadAgyAccountsModule(dir);
    let active = 0, peak = 0;
    const opts = { baseDir: dir, homeDir: dir, fetchFn: async (url, init) => {
      if (url.includes("loadCodeAssist")) {
        peak = Math.max(peak, ++active);
        await new Promise(resolve => setImmediate(resolve));
        active--;
        if (init.headers.Authorization === "Bearer bad") return { status: 401, text: async () => "{}" };
      }
      return { status: 200, text: async () => JSON.stringify({ groups: [
        { name: "Gemini", buckets: [{ window: "5h", remainingFraction: 0.75 }] },
      ] }) };
    } };
    const accounts = {};
    for (const name of ["one", "bad", "three", "four"]) {
      const email = name + "@example.com";
      accounts[email] = { email, accessToken: name, refreshToken: name, expiresAt: new Date(Date.now()+3600000).toISOString() };
    }
    mod.saveAgyAccountsStore({ version: 1, accounts }, opts);
    const result = await mod.refreshAllAgyAccountQuotas(opts);
    assert.equal(peak, 2);
    assert.match(result.message, /3\/4/);
    assert.equal(Object.values(result.store.accounts).filter(a => a.quota).length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function accountFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pimate-account-order-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const mod = await loadAgyAccountsModule(dir);
  const [a, b, c] = ["a@example.com", "b@example.com", "c@example.com"];
  const expiresAt = new Date(Date.now() + 3600000).toISOString();
  const account = (email, pct) => ({ email, accessToken: email, refreshToken: email, expiresAt,
    quota: { gemini5h: pct, gemini7d: pct, claude5h: null, claude7d: null, updatedAtMs: Date.now() } });
  const store = { version: 1, activeEmail: a, accounts: { [a]: account(a, 5), [b]: account(b, 98), [c]: account(c, 75) },
    autoSwitch: { enabled: true, target: "gemini5h", thresholdPct: 10, cooldownSec: 60 } };
  const writes = [];
  const live = { id_token_email: a, token: { access_token: a, refresh_token: a, expiry: expiresAt } };
  const opts = { baseDir: dir, homeDir: dir, oauthClientId: "demo", oauthClientSecret: "demo",
    readSystemCred: () => live,
    writeSystemCred: payload => { writes.push(payload.id_token_email); Object.assign(live, payload); return { ok: true }; },
    fetchFn: async () => { throw new Error("offline"); } };
  const reply = body => ({ status: 200, text: async () => JSON.stringify(body) });
  const summary = pct => reply({ groups: [{ displayName: "Gemini", buckets: [{ window: "5h", remainingFraction: pct / 100 }] }] });
  mod.saveAgyAccountsStore(store, opts);
  return { mod, dir, opts, live, store, writes, a, b, c, reply, summary };
}

test("import never fills a partial system credential with another login or restores a stale current account", async t => {
  const { mod, dir, opts, live, a, b, summary } = await accountFixture(t);
  const local = path.join(dir, ".gemini");
  fs.mkdirSync(local, { recursive: true });
  fs.writeFileSync(path.join(local, "oauth_creds.json"), JSON.stringify({ email: b, access_token: b,
    refresh_token: b, expiry_date: Date.now() + 3600000 }));
  let calls = 0;
  opts.fetchFn = async () => { calls++; return summary(50); };
  const partial = await mod.importCurrentAgyAccount({ ...opts, readSystemCred: () => ({ id_token_email: a }) });
  assert.equal(partial.ok, false);
  assert.equal(calls, 0);
  assert.equal(mod.loadAgyAccountsStore(opts).accounts[a].refreshToken, a);
  opts.fetchFn = async () => {
    live.id_token_email = b;
    live.token.refresh_token = b;
    mod.syncAgyAccountsStoreWithSystem(opts);
    return summary(90);
  };
  assert.equal((await mod.importCurrentAgyAccount(opts)).ok, false);
  assert.equal(mod.loadAgyAccountsStore(opts).activeEmail, b);
});

test("a slow switch cannot undo a later selection or a change in a second vault", async t => {
  const { mod, opts, live, store, writes, a, b, c, reply } = await accountFixture(t);
  store.accounts[b].expiresAt = new Date(0).toISOString();
  mod.saveAgyAccountsStore(store, opts);
  let release;
  opts.fetchFn = () => new Promise(resolve => { release = () => resolve(reply({ access_token: "fresh", expires_in: 3600 })); });
  const first = mod.switchAgyAccount(b, opts);
  assert.equal((await mod.switchAgyAccount(c, opts)).ok, true);
  release();
  assert.equal((await first).ok, false);
  assert.equal(mod.loadAgyAccountsStore(opts).activeEmail, c);
  const next = mod.switchAgyAccount(b, opts);
  live.id_token_email = a;
  release();
  assert.equal((await next).ok, false);
  assert.deepEqual(writes, [c]);
});

test("stored and refreshed credentials must belong to the requested account", async t => {
  const { mod, opts, store, a, b, writes, reply } = await accountFixture(t);
  store.accounts[b].expiresAt = new Date(0).toISOString();
  mod.saveAgyAccountsStore(store, opts);
  const wrongId = "header." + Buffer.from(JSON.stringify({ email: a })).toString("base64url") + ".test";
  opts.fetchFn = async () => reply({ access_token: "different", id_token: wrongId, expires_in: 3600 });
  assert.equal((await mod.switchAgyAccount(b, opts)).ok, false);
  store.accounts[b].email = a;
  store.accounts[b].expiresAt = new Date(Date.now() + 3600000).toISOString();
  mod.saveAgyAccountsStore(store, opts);
  assert.equal((await mod.switchAgyAccount(b, opts)).ok, false);
  assert.deepEqual(writes, []);
});

test("weekly estimates and cached measurements are display-only for automatic switching", async t => {
  const { mod, opts, store, a, b, c, writes, summary } = await accountFixture(t);
  store.autoSwitch.target = "gemini7d";
  delete store.accounts[c];
  opts.fetchFn = async () => summary(50);
  const fresh = { ...store.accounts[a].quota };
  const partial = { ...fresh, gemini7d: null };
  store.accounts[a].quota = mod.mergeAgyQuotaSnapshot(partial, fresh);
  mod.saveAgyAccountsStore(store, opts);
  assert.equal((await mod.evaluateAgyAutoSwitch(opts)).switched, false);
  store.accounts[a].quota = fresh;
  store.accounts[b].quota = mod.mergeAgyQuotaSnapshot(partial, { ...fresh,
    gemini7dResetTime: new Date(Date.now() - 10000).toISOString() });
  assert.equal(store.accounts[b].quota.gemini7d, 100);
  mod.saveAgyAccountsStore(store, opts);
  assert.equal((await mod.evaluateAgyAutoSwitch(opts)).switched, false);
  assert.deepEqual(writes, []);
  store.accounts[b].quota = { ...fresh, gemini7d: 93 };
  mod.saveAgyAccountsStore(store, opts);
  assert.equal((await mod.evaluateAgyAutoSwitch(opts)).switched, true);
  assert.deepEqual(writes, [b]);
});

test("a partial AGY summary keeps the other weekly window marked as cached", async t => {
  const { mod, opts, summary } = await accountFixture(t);
  const refreshed = await mod.fetchDirectAgyQuotaStatus({ ...opts, fetchFn: async () => summary(30) });
  assert.equal(refreshed.ok, true);
  const group = refreshed.data.groups.find(g => g.name === "Gemini");
  assert.equal(group.buckets.length, 2);
  const weekly = group.buckets.find(b => b.window === "weekly");
  assert.equal(weekly.remainingFraction, 0.05);
  assert.equal(weekly.carried, true);
});

test("AGY quota refresh ignores empty successes and uses a valid summary if the model endpoint fails", async t => {
  const { mod, opts, a, reply, summary, store } = await accountFixture(t);
  opts.fetchFn = async () => reply({});
  assert.equal((await mod.refreshAgyAccountQuota(a, opts)).ok, false);
  assert.equal((await mod.fetchDirectAgyQuotaStatus(opts)).ok, false);
  assert.deepEqual(mod.loadAgyAccountsStore(opts).accounts[a].quota, store.accounts[a].quota);
  opts.fetchFn = async url => {
    if (url.includes("fetchAvailableModels")) throw new Error("model list unavailable");
    return summary(65);
  };
  assert.equal((await mod.refreshAgyAccountQuota(a, opts)).ok, true);
  assert.equal(mod.loadAgyAccountsStore(opts).accounts[a].quota.gemini5h, 65);
});

test("fractional headroom and reset-time estimates do not trigger AGY switching", async t => {
  const { mod, opts, a, reply, summary, writes } = await accountFixture(t);
  opts.fetchFn = async () => summary(10.25);
  await mod.refreshAgyAccountQuota(a, opts);
  assert.equal(mod.loadAgyAccountsStore(opts).accounts[a].quota.gemini5h, 10.25);
  assert.equal((await mod.evaluateAgyAutoSwitch(opts)).switched, false);
  opts.fetchFn = async () => reply({ models: { "gemini-4-neon": {
    quotaInfo: { remainingFraction: 0.01, resetTime: new Date(Date.now() + 3600000).toISOString() },
  } } });
  await mod.refreshAgyAccountQuota(a, opts);
  const q = mod.loadAgyAccountsStore(opts).accounts[a].quota;
  assert.equal(q.gemini5h, 1);
  assert.ok(q.carriedWindows.includes("gemini5h"));
  assert.equal((await mod.evaluateAgyAutoSwitch(opts)).switched, false);
  assert.deepEqual(writes, []);
  opts.fetchFn = async () => summary(10);
  await mod.refreshAgyAccountQuota(a, opts);
  assert.equal((await mod.evaluateAgyAutoSwitch(opts)).switched, true);
});

test("a malformed switch flag or invalid quota values cannot initiate a change", async t => {
  const { mod, opts, store, writes, a } = await accountFixture(t);
  store.autoSwitch.enabled = "false";
  mod.saveAgyAccountsStore(store, opts);
  assert.equal((await mod.evaluateAgyAutoSwitch(opts)).switched, false);
  assert.deepEqual(writes, []);
  for (const fraction of [-1, 1.1]) {
    mod.applyCliUsageGroupsToAccountStore([{ name: "Gemini", buckets: [
      { window: "5h", remainingFraction: fraction },
    ] }], opts, a);
    assert.equal(mod.loadAgyAccountsStore(opts).accounts[a].quota.gemini5h, null);
  }
});

test("a delayed per-account or direct refresh cannot overwrite more recent quota", async t => {
  const { mod, opts, a, summary } = await accountFixture(t);
  for (const direct of [false, true]) {
    let release;
    const slow = { ...opts, fetchFn: async url => {
      if (url.includes("loadCodeAssist")) await new Promise(resolve => { release = resolve; });
      return summary(2);
    } };
    const old = direct ? mod.fetchDirectAgyQuotaStatus(slow) : mod.refreshAgyAccountQuota(a, slow);
    await new Promise(resolve => setImmediate(resolve));
    const current = await mod.fetchDirectAgyQuotaStatus({ ...opts, fetchFn: async () => summary(95) });
    release();
    assert.equal(current.ok, true);
    await old;
    assert.equal(mod.loadAgyAccountsStore(opts).accounts[a].quota.gemini5h, 95);
    assert.deepEqual(mod.readCachedAgyQuotaStatus(opts), current.data);
  }
});
