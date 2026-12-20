import assert from "node:assert/strict";
import { test } from "node:test";
import { Module } from "node:module";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { zstdCompressSync } from "node:zlib";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));

async function loadModule(entryCode, filename, customRequire) {
  const bundle = await build({
    stdin: { contents: entryCode, resolveDir: root },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    external: ["obsidian", "fs", "fs/promises", "path", "os", "zlib", "child_process", "ws", "http", "readline", "crypto"],
    logLevel: "silent",
  });
  const fullPath = path.join(root, filename);
  const mod = new Module(fullPath);
  mod.filename = fullPath;
  mod.paths = Module._nodeModulePaths(root);
  if (customRequire) {
    const orig = mod.require.bind(mod);
    mod.require = (name) => customRequire(name, orig);
  }
  mod._compile(bundle.outputFiles[0].text, fullPath);
  return mod.exports;
}

test("scanDshUsageIncremental does not poison cache when zstd is unavailable and prunes deleted sessions", (t) => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "pimate-dsh-cache-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const sessionsDir = path.join(dir, "sessions");
  const cachePath = path.join(dir, "dsh-usage-cache.json");
  const s1Dir = path.join(sessionsDir, "ws1", "s1");
  const s2Dir = path.join(sessionsDir, "ws1", "s2");
  fs.mkdirSync(s1Dir, { recursive: true });
  fs.mkdirSync(s2Dir, { recursive: true });

  const ts = Date.UTC(2026, 11, 2, 1, 0, 0);
  const line = JSON.stringify({
    seq: 1,
    type: "assistant/message",
    time: ts,
    data: {
      turn: 1,
      step: 1,
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, totalTokens: 150 },
    },
  }) + "\n";
  const zstdPayload = zstdCompressSync(Buffer.from(line));
  const log1 = path.join(s1Dir, "session.v4.jsonl.zstd");
  const log2 = path.join(s2Dir, "session.v4.jsonl.zstd");
  fs.writeFileSync(log1, zstdPayload);
  fs.writeFileSync(log2, zstdPayload);

  let blockWorkspaceRead = false;
  return loadModule('export * from "./DshUsageStore";', "dsh-cache-test.cjs", (name, orig) => {
    const mod = orig(name);
    if (name !== "fs") return mod;
    return { ...mod, readdirSync(directory, ...args) {
      if (blockWorkspaceRead && directory === path.join(sessionsDir, "ws1")) {
        throw Object.assign(new Error("temporary read failure"), { code: "EACCES" });
      }
      return mod.readdirSync(directory, ...args);
    } };
  }).then(({ scanDshUsageIncremental, DSH_USAGE_CACHE_VERSION }) => {
    // 1. Simulate runtime without zstdDecompressSync: cache must NOT store empty poisoned entries.
    const noZstd = scanDshUsageIncremental(sessionsDir, cachePath, { canDecompress: false });
    assert.deepEqual(Object.keys(noZstd.perFile), []);
    assert.equal(fs.existsSync(cachePath), false);

    // Simulate the empty cache that 1.2.1 wrote before runtime support was available.
    const { size, mtimeMs } = fs.statSync(log1);
    fs.writeFileSync(cachePath, JSON.stringify({ version: 1, perFile: {
      "ws1/s1/session.v4.jsonl.zstd": { size, mtimeMs, records: [], requestRecords: [] },
    } }));
    // 2. Once zstd is available, both files are parsed and cached.
    const withZstd = scanDshUsageIncremental(sessionsDir, cachePath, { canDecompress: true });
    assert.equal(Object.keys(withZstd.perFile).length, 2);
    assert.equal(withZstd.perFile["ws1/s1/session.v4.jsonl.zstd"].records.length, 1);

    assert.equal(withZstd.version, DSH_USAGE_CACHE_VERSION);
    blockWorkspaceRead = true;
    assert.deepEqual(scanDshUsageIncremental(sessionsDir, cachePath).perFile, withZstd.perFile);
    assert.deepEqual(JSON.parse(fs.readFileSync(cachePath, "utf8")).perFile, withZstd.perFile);
    blockWorkspaceRead = false;

    // 3. Deleting s2 from disk prunes it from cache.perFile.
    fs.rmSync(s2Dir, { recursive: true, force: true });
    const afterDelete = scanDshUsageIncremental(sessionsDir, cachePath, { canDecompress: true });
    assert.deepEqual(Object.keys(afterDelete.perFile), ["ws1/s1/session.v4.jsonl.zstd"]);
  });
});

test("buildActivityDashboardDataset excludes DSH subagent sessions from totalSessions while keeping tokens", async () => {
  const { buildActivityDashboardDataset } = await loadModule(
    'export * from "./PimateUsageDashboard";',
    "dsh-subagent-dash-test.cjs"
  );
  const ts = new Date(2026, 11, 2, 10, 0, 0).getTime();
  const ds = buildActivityDashboardDataset({
    piPerFile: {},
    agyDeltas: [],
    agyRequests: [],
    dshPerFile: {
      "ws/main/session.v4.jsonl.zstd": {
        size: 100,
        mtimeMs: ts,
        isSubagent: false,
        records: [[ts, "deepseek-official", "deepseek-flash", 1000, 500, 0, 0, 0, 1500, 0.001]],
        requestRecords: [[ts, "deepseek-official", "deepseek-flash"]],
      },
      "ws/sub/session.v4.jsonl.zstd": {
        size: 100,
        mtimeMs: ts,
        isSubagent: true,
        records: [[ts, "deepseek-official", "deepseek-flash", 2000, 500, 0, 0, 0, 2500, 0.002]],
        requestRecords: [],
      },
    },
    engineScope: "dsh",
    now: new Date(2026, 11, 2, 12, 0, 0),
  });
  assert.equal(ds.totalSessions, 1);
  assert.equal(ds.grandTotalTokens, 4000);
});

for (const [name, logName] of [["AgyUsageStore", "agy-usage.jsonl"], ["AgyRequestStore", "agy-requests.jsonl"]]) {
  test(`${name} keeps in-flight records readable and retries a failed write`, async (t) => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "pimate-agy-store-test-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let appendStarted;
    const started = new Promise(resolve => { appendStarted = resolve; });
    let rejectAppend;
    const firstAppend = new Promise((_, reject) => { rejectAppend = reject; });
    let attempts = 0;
    const { [name]: store } = await loadModule(
      `export * from "./${name}";`, `${name}-inflight-test.cjs`, (moduleName, orig) => {
        if (moduleName === "os") return { ...orig(moduleName), homedir: () => dir };
        if (moduleName !== "fs") return orig(moduleName);
        const real = orig(moduleName);
        const file = path.join(dir, logName);
        return { ...real, promises: {
          ...real.promises,
          stat: (_path, ...args) => real.promises.stat(file, ...args),
          readFile: (_path, ...args) => real.promises.readFile(file, ...args),
          mkdir: async () => {},
          appendFile: async (_path, ...args) => {
            if (++attempts === 1) {
              appendStarted();
              await firstAppend;
            }
            return real.promises.appendFile(file, ...args);
          },
        } };
      }
    );

    store.record({
      conversationId: "conv-1", model: "fixture-model", observedAt: 1, numTurns: 1,
      cumulative: { input: 10, output: 20, thinking: 0, cacheRead: 0, total: 30 },
    });
    const flushing = store.flush();
    await started;
    assert.equal((await store.readAll())[0].conversationId, "conv-1");
    rejectAppend(new Error("disk full"));
    await flushing;
    assert.equal((await store.readAll()).length, 1);
    await store.flush();
    assert.equal((await store.readAll()).length, 1);
    assert.equal(fs.readFileSync(path.join(dir, logName), "utf8").trim().split("\n").length, 1);
  });
}

test("DshWebTransport isolates stream listener exceptions without disconnecting shared transport", async () => {
  const { DshWebTransport } = await loadModule(
    'export * from "./DshWebTransport";',
    "dsh-transport-isolation-test.cjs"
  );
  let disconnected = false;
  const transport = new DshWebTransport(() => {
    disconnected = true;
  });
  let receivedOther = null;
  transport.streams.set("s-bad", {
    receive: () => {
      throw new Error("boom in one tab");
    },
    fail: () => {},
  });
  transport.streams.set("s-good", {
    receive: (v) => {
      receivedOther = v;
    },
    fail: () => {},
  });

  transport.receive(Buffer.from(JSON.stringify({ streamId: "s-bad", type: "item", value: { a: 1 } })));
  transport.receive(Buffer.from(JSON.stringify({ streamId: "s-good", type: "item", value: { ok: true } })));
  assert.equal(disconnected, false);
  assert.deepEqual(receivedOther, { ok: true });
});

test("resolveSkillsRunner checks Homebrew and /usr/local/bin on POSIX", async () => {
  const { resolveSkillsRunner } = await loadModule(
    'export * from "./SkillsCommand";',
    "skills-posix-test.cjs"
  );
  const res = resolveSkillsRunner({
    platform: "darwin",
    pathValue: "/usr/bin:/bin",
    homeDir: "/Users/test",
    exists: (p) => p === "/opt/homebrew/bin/npx",
  });
  assert.deepEqual(res, {
    cmd: "/opt/homebrew/bin/npx",
    prefix: [],
    envPathDir: "/opt/homebrew/bin",
  });
});

test("Codex login discards an exchange result that arrives after the modal is closed", async () => {
  let modal;
  class ModalDouble {
    contentEl = { empty() {} };
    open() {
      modal = this;
      this.setProgress = () => {};
      this.setDeviceCode = () => {};
    }
    close() { this.onClose(); }
  }
  const { PiAgentSettingTab } = await loadModule(
    'export { PiAgentSettingTab } from "./PiAgentSettings";',
    "codex-cancel-test.cjs",
    (name, orig) => name === "obsidian"
      ? { Modal: ModalDouble, PluginSettingTab: class {}, ItemView: class {}, SuggestModal: class {},
          Notice: class { constructor() { assert.fail("closed login must not show a notice"); } } }
      : orig(name)
  );
  const settings = Object.create(PiAgentSettingTab.prototype);
  settings.plugin = { settings: { language: "en" } };
  settings.requestOpenAICodexUserCode = async () => ({ userCode: "fixture", intervalSeconds: 1 });
  settings.pollOpenAICodexDeviceAuth = async () => ({ authorizationCode: "fixture", codeVerifier: "fixture" });
  let exchangeStarted;
  const started = new Promise(resolve => { exchangeStarted = resolve; });
  let finishExchange;
  settings.exchangeOpenAICodexAuthorizationCode = (_, __, signal) =>
    new Promise(resolve => { finishExchange = resolve; exchangeStarted(signal); });
  settings.writeOAuthCredentials = () => assert.fail("closed login must not write credentials");

  const login = settings.startOpenAICodexDeviceCodeLogin();
  const signal = await started;
  modal.close();
  assert.equal(signal.aborted, true);
  finishExchange({ access: "fixture", refresh: "fixture", expires: 3600 });
  await login;
});

test("AGY history respects native workspace ownership over stale overrides and coalesces parallel scans", async () => {
  class Base {}
  const { PiAgentView, AgyUsageStore, AgyAgentClient } = await loadModule(
    'export { PiAgentView, AgyAgentClient } from "./PiAgentView"; export { AgyUsageStore } from "./AgyUsageStore";',
    "agy-history-scope-test.cjs",
    (name, orig) => name === "obsidian"
      ? { Modal: Base, PluginSettingTab: Base, ItemView: Base, SuggestModal: Base }
      : orig(name)
  );
  const v = Object.create(PiAgentView.prototype);
  v.plugin = { settings: {
    agyConversationScopeOverrides: { moved: "current", archived: "unassigned", manual: "current" },
    agyConversationIndex: { moved: { conversationId: "moved", workspacePath: "/example", title: "Stale" } }
  }, saveSettings: async () => {} };
  v.getCurrentAgyWorkspacePath = () => AgyAgentClient.normalizeWorkspacePath("/example");
  let scans = 0;
  AgyUsageStore.readAll = async () => [];
  AgyAgentClient.listConversations = () => {
    ++scans;
    return ["moved", "archived", "manual"].map(conversationId => ({
      conversationId, title: conversationId, mtime: 100, preview: "",
      workspaceUris: conversationId === "manual" ? [] : ["/another"]
    }));
  };
  const [buckets] = await Promise.all([v.listAgyHistoryBuckets(), v.listAgyHistoryBuckets()]);
  assert.deepEqual(buckets.current.map(s => s.conversationId), ["manual"]);
  assert.equal(buckets.unassigned.length, 0);
  assert.equal(buckets.all.find(s => s.conversationId === "moved").label, "moved");
  assert.equal(scans, 1);
  v.invalidateAgyHistoryCache();
  const task = v.listAgyHistoryBuckets();
  v.viewClosed = true;
  assert.deepEqual((await task).all, []);
  assert.equal(scans, 1);
});

test("file menu uses the current gesture selection and discards deleted or unrelated items", async () => {
  globalThis.window ??= globalThis;
  class Base {}
  const { default: Plugin } = await loadModule(
    'export { default } from "./main";', "file-menu-selection-test.cjs",
    (name, orig) => name === "obsidian"
      ? { Plugin: Base, PluginSettingTab: Base, ItemView: Base, Modal: Base, SuggestModal: Base }
      : orig(name)
  );
  const plugin = Object.create(Plugin.prototype);
  const [a, b, c] = ["a.md", "b.md", "c.md"].map(path => ({ path }));
  const files = new Map([a, b, c].map(file => [file.path, file]));
  const selection = new Set([a, b]);
  const explorerNode = { id: "explorer-item" };
  const editorTabNode = { id: "editor-tab-header" };
  plugin.app = {
    workspace: {
      getLeavesOfType: () => [{
        view: {
          selection,
          containerEl: { contains: node => node === explorerNode },
        },
      }],
    },
    vault: { getAbstractFileByPath: path => files.get(path) },
  };
  assert.deepEqual(plugin.getRightClickMultiSelection(a), [a, b]);
  assert.deepEqual(plugin.getRightClickMultiSelection(c), [c]);

  // Explorer contextmenu snapshots selection for this gesture, then clears on next tick.
  plugin.captureExplorerMenuSelection(explorerNode);
  selection.clear();
  assert.deepEqual(plugin.getRightClickMultiSelection(a), [a, b]);
  files.delete(b.path);
  assert.deepEqual(plugin.getRightClickMultiSelection(a), [a]);
  files.set(b.path, b);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(plugin.explorerMenuSelection, undefined);
  assert.deepEqual(plugin.getRightClickMultiSelection(a), [a]);

  // Non-explorer contextmenu (e.g. editor tab header) snapshots [] so background selection is ignored.
  selection.add(a);
  selection.add(b);
  plugin.captureExplorerMenuSelection(editorTabNode);
  assert.deepEqual(plugin.getRightClickMultiSelection(a), [a]);
});
