import assert from "node:assert/strict";
import { test } from "node:test";
import { Module } from "node:module";
import { writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const bundle = await build({ stdin: { resolveDir: root, contents:
  'export { default } from "./main"; export { PiAgentSettingTab } from "./PiAgentSettings";' }, bundle: true,
  write: false, platform: "node", format: "cjs", external: ["obsidian"] });
class Base {}
const stub = { Plugin: Base, ItemView: Base, Modal: Base, SuggestModal: Base,
  PluginSettingTab: Base, Setting: Base, Notice: Base };
const compiled = new Module(`${root}activation-test.cjs`);
compiled.paths = Module._nodeModulePaths(root);
const originalRequire = compiled.require.bind(compiled);
compiled.require = name => name === "obsidian" ? stub : originalRequire(name);
compiled._compile(bundle.outputFiles[0].text, compiled.filename = `${root}activation-test.cjs`);
const Plugin = compiled.exports.default;

function settingsPage(t, leaves = []) {
  const fields = new Map();
  const container = { createEl: () => container, createDiv: () => container, addEventListener() {} };
  stub.Setting = class {
    descEl = container;
    setName(name) { this.name = name; return this; }
    setHeading() { return this; }
    setDesc() { return this; }
    addButton() { return this; }
    addDropdown(configure) { return this.addText(configure); }
    addText(configure) {
      const inputEl = Object.assign(new EventTarget(), { value: "", addClass() {} });
      const field = {
        inputEl,
        addOption() { return this; }, setPlaceholder() { return this; },
        setValue(value) { inputEl.value = value; return this; },
        onChange(change) { this.change = change; return this; },
        type(value) { inputEl.value = value; return this.change?.(value); },
        enter() { inputEl.dispatchEvent(Object.assign(new Event("keydown"), { key: "Enter" })); },
        blur() { inputEl.dispatchEvent(new Event("blur")); },
      };
      configure(field); fields.set(this.name, field);
      return this;
    }
  };
  t.after(() => { stub.Setting = Base; });
  const page = Object.create(compiled.exports.PiAgentSettingTab.prototype);
  page.temporaryProviders = [];
  page.plugin = { settings: { provider: "google", modelId: "original", maxTabs: 5, language: "en" },
    saveSettings: async () => {} };
  page.app = { workspace: { getLeavesOfType: () => leaves } };
  page.getAuthJsonPath = () => "mock";
  page.readAuthData = page.readModelsJson = () => ({});
  page.display = page.renderCliInstallation = () => {};
  page.createSettingsGroup = () => container;
  return { page, fields, container };
}

const tick = () => new Promise(resolve => setImmediate(resolve));
test("typing 12 tabs does not close tabs at 1, and Enter then blur applies once to all views", async t => {
  const calls = [];
  const { page, fields, container } = settingsPage(t, [0, 1].map(id => ({
    view: { setupStaticTabs() { calls.push([id, page.plugin.settings.maxTabs]); } }
  })));
  page.renderGeneralSettings(container, false);
  const field = fields.get("Max session tabs");
  field.type("1"); field.type("12");
  await tick();
  assert.deepEqual(calls, []);
  field.enter(); field.blur();
  await tick();
  assert.deepEqual(calls, [[0, 12], [1, 12]]);
  for (const invalid of ["0", "2x", "2.3", "21", ""]) {
    field.type(invalid); field.blur(); await tick();
    assert.equal(field.inputEl.value, "12");
  }
  assert.equal(calls.length, 2);
});

test("saving Pi settings never sends partial IDs, mismatched providers or changes to newly selected tabs", async t => {
  const calls = [];
  const view = { activeTab: { engine: "pi" },
    updateActiveTabModel: async (...args) => { calls.push(args); },
    updateActiveTabThinkingLevel: async level => { calls.push([level]); } };
  const { page, fields, container } = settingsPage(t, [{ view }]);
  page.renderPiSettings(container, false);
  const id = fields.get("Default Model ID");
  id.type("a"); id.type("abc");
  await tick();
  assert.deepEqual(calls, []);
  id.enter(); id.blur();
  await tick();
  assert.deepEqual(calls, [["google", "abc"]]);
  calls.length = 0;
  id.type("another"); id.blur();
  const effort = fields.get("Default Effort Level").type("high");
  view.activeTab = { engine: "pi" };
  await effort; await tick();
  assert.deepEqual(calls, []);
  const selector = fields.get("Default Provider");
  await Promise.all([selector.type("openai"), selector.type("deepseek")]);
  assert.deepEqual(calls, [["deepseek", "deepseek-v4-pro"]]);
});

test("malformed credential and model entries cannot break settings or duplicate key writes", async t => {
  const { page, fields, container } = settingsPage(t);
  page.readAuthData = () => ({ invalid: { type: "api_key", key: {} }, custom: { key: "a" } });
  page.readModelsJson = () => ({ custom: { models: [null, 9, {}, "ok"] } });
  page.temporaryProviders = ["google"];
  const saves = [];
  page.writeApiKey = (id, value) => { saves.push([id, value]); };
  page.renderPiSettings(container, false);
  const secrets = [...fields.values()].filter(f => f.inputEl.type === "password");
  assert.equal(secrets.length, 2);
  for (const field of secrets) {
    field.type(" new "); field.enter(); field.blur();
  }
  await tick();
  assert.deepEqual(saves, [["google", "new"], ["custom", "new"]]);
});

test("device login errors never echo response bodies, codes, tokens or network exception details", async t => {
  const { page } = settingsPage(t);
  t.after(() => { delete stub.requestUrl; });
  const signal = new AbortController().signal;
  const request = () => page.requestOpenAICodexUserCode(signal);
  const poll = () => page.pollOpenAICodexDeviceAuth({ intervalSeconds: 1 }, signal, () => {});
  const exchange = () => page.exchangeOpenAICodexAuthorizationCode("a", "b", signal);
  const safe = error => !error.message.includes("sensitive-fixture");
  for (const status of [200, 400]) {
    stub.requestUrl = async () => ({ status, text: "sensitive-fixture",
      json: { device_auth_id: "sensitive-fixture", authorization_code: "sensitive-fixture",
        access_token: "sensitive-fixture" } });
    for (const operation of [request, poll, exchange]) await assert.rejects(operation(), safe);
  }
  stub.requestUrl = async () => { throw new Error("sensitive-fixture"); };
  for (const operation of [request, exchange]) await assert.rejects(operation(), safe);
  stub.requestUrl = async () => ({ status: 200, json: { access_token: "a", refresh_token: "b", expires_in: -1 } });
  await assert.rejects(exchange(), /invalid|missing/i);
});

test("closing device login ends a pending request without waiting for a network timeout", async t => {
  const { page } = settingsPage(t);
  t.after(() => { delete stub.requestUrl; });
  let finish;
  stub.requestUrl = () => new Promise(resolve => { finish = resolve; });
  const controller = new AbortController();
  let state = "pending";
  const result = page.requestOpenAICodexUserCode(controller.signal)
    .then(() => { state = "accepted"; }, e => { state = e.message; });
  controller.abort();
  await tick();
  assert.match(state, /cancel/i);
  finish({ status: 200, json: { device_auth_id: "old", user_code: "old", interval: 1 } });
  await result;
});

test("device login still handles pending, slow-down and successful token exchange in order", async t => {
  const { page } = settingsPage(t);
  t.after(() => { delete stub.requestUrl; });
  const responses = [
    { status: 200, json: { user_code: "demo", device_auth_id: "fixture", interval: "2" } },
    { status: 404, get json() { throw new Error("empty"); } },
    { status: 429, json: { error: "slow_down" } },
    { status: 200, json: { authorization_code: "code", code_verifier: "verifier" } },
    { status: 200, json: { access_token: "access", refresh_token: "refresh", expires_in: 600 } },
  ];
  const waits = [];
  page.sleep = async ms => waits.push(ms);
  stub.requestUrl = async () => responses.shift();
  const signal = new AbortController().signal;
  const device = await page.requestOpenAICodexUserCode(signal);
  const code = await page.pollOpenAICodexDeviceAuth(device, signal, () => {});
  const tokens = await page.exchangeOpenAICodexAuthorizationCode(code.authorizationCode, code.codeVerifier, signal);
  assert.deepEqual(waits, [2000, 7000]);
  assert.equal(tokens.access, "access");
  assert.equal(tokens.refresh, "refresh");
  assert.ok(tokens.expires > Date.now() + 590_000);
  assert.equal(responses.length, 0);
});

test("switching providers never rebinds a legacy key, and a late login cannot replace newer credentials", async t => {
  const { page } = settingsPage(t);
  const dir = await mkdtemp(join(tmpdir(), "pimate-auth-switch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "auth.json");
  const plugin = Object.create(Plugin.prototype);
  plugin.autoDetectDefaultModel = () => {};
  plugin.saveSettings = async () => {};
  let saved = { provider: "google", apiKey: "legacy" };
  plugin.loadData = async () => saved;
  await plugin.loadSettings();
  saved = { ...plugin.settings, provider: "another" };
  await plugin.loadSettings();
  assert.equal(plugin.settings.legacyApiKeyProvider, "google");
  page.plugin = plugin;
  page.getAuthJsonPath = () => path;
  const current = { type: "oauth", access: "newer" };
  await writeFile(path, JSON.stringify({ "openai-codex": current }));
  assert.throws(() => page.writeOAuthCredentials("openai-codex", { type: "oauth", access: "old" }, undefined));
  await page.removeAuthProvider("google");
  assert.equal(plugin.settings.apiKey, "");
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { "openai-codex": current });
});

async function providerSettings(t) {
  const state = settingsPage(t);
  const { page } = state;
  const dir = await mkdtemp(join(tmpdir(), "pimate-providers-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const auth = join(dir, "auth.json"), models = join(dir, "models.json");
  page.getAuthJsonPath = () => auth;
  page.getModelsJsonPath = () => models;
  delete page.readAuthData;
  delete page.readModelsJson;
  return { ...state, auth, models };
}

test("a stale credential row cannot disconnect or overwrite a newer account in another window", async t => {
  const { page, auth } = await providerSettings(t);
  const old = { type: "api_key", key: "one" };
  const current = { google: { type: "api_key", key: "two" }, other: { type: "api_key", key: "kept" } };
  await writeFile(auth, JSON.stringify(current));
  assert.throws(() => page.writeApiKey("google", "discard", old), /changed/);
  await assert.rejects(page.removeAuthProvider("google", old), /changed/);
  assert.deepEqual(JSON.parse(await readFile(auth, "utf8")), current);
  page.writeApiKey("google", "replacement", current.google);
  assert.equal(page.readAuthData().other.key, "kept");
  assert.equal(page.readAuthData().google.key, "replacement");
});

test("custom provider deletion validates both files before removing either entry", async t => {
  const { page, auth, models } = await providerSettings(t);
  const credential = { type: "api_key", key: "now" };
  const provider = { baseUrl: "https://example.invalid/v2" };
  const authBody = JSON.stringify({ demo: credential, other: { key: "kept" } });
  const modelsBody = JSON.stringify({ providers: { demo: provider }, rootField: true });
  await writeFile(auth, authBody);
  await writeFile(models, modelsBody);
  await assert.rejects(page.removeCustomProvider("demo", { baseUrl: "old" }, credential));
  await assert.rejects(page.removeCustomProvider("demo", provider, { ...credential, key: "old" }));
  assert.equal(await readFile(auth, "utf8"), authBody);
  assert.equal(await readFile(models, "utf8"), modelsBody);
  await page.removeCustomProvider("demo", provider, credential);
  assert.deepEqual(JSON.parse(await readFile(models, "utf8")), { providers: {}, rootField: true });
  assert.deepEqual(JSON.parse(await readFile(auth, "utf8")), { other: { key: "kept" } });
});

test("a credential field cannot write to a provider whose endpoint changed while settings were open", async t => {
  const { page, auth, models, container, fields } = await providerSettings(t);
  const body = JSON.stringify({ demo: { type: "api_key", key: "old" } });
  await writeFile(auth, body);
  await writeFile(models, JSON.stringify({ providers: { demo: { baseUrl: "https://original.invalid" } } }));
  page.renderPiSettings(container, false);
  const key = fields.get("demo");
  key.type("replacement");
  await writeFile(models, JSON.stringify({ providers: { demo: { baseUrl: "https://changed.invalid" } } }));
  key.blur();
  await tick();
  assert.equal(await readFile(auth, "utf8"), body);
  assert.equal(key.inputEl.value, "replacement");
});

test("adding a provider never silently overwrites another endpoint or reuses its login", async t => {
  const { page, auth, models } = await providerSettings(t);
  const previousWindow = globalThis.window;
  globalThis.window = { confirm: () => false };
  t.after(() => { globalThis.window = previousWindow; });
  const authBody = JSON.stringify({ demo: { type: "oauth", access: "current" } });
  const modelsBody = JSON.stringify({ providers: { custom: { baseUrl: "https://other.invalid" } } });
  await writeFile(auth, authBody);
  await writeFile(models, modelsBody);
  const add = providerId => page.applyCustomProviderConfig({ providerId,
    baseUrl: "https://example.invalid/v1", apiType: "openai-completions", apiKey: "test-value",
    models: [{ id: "model" }] }, false);
  for (const id of ["openai-codex", "demo", "custom"]) assert.equal(add(id), false);
  assert.equal(await readFile(auth, "utf8"), authBody);
  assert.equal(await readFile(models, "utf8"), modelsBody);
  assert.equal(add("fresh"), true);
  assert.equal(page.readAuthData().fresh.key, "test-value");
  assert.doesNotMatch(await readFile(models, "utf8"), /test-value/);
  await writeFile(auth, "{invalid");
  assert.throws(() => add("another"));
  assert.equal(page.readModelsJson().another, undefined);
});

test("a failed key save cannot leave the previous key paired with a replacement endpoint", async t => {
  const { page, auth, models } = await providerSettings(t);
  const previousWindow = globalThis.window;
  globalThis.window = { confirm: () => true };
  t.after(() => { globalThis.window = previousWindow; });
  const previous = { baseUrl: "https://original.invalid", models: [{ id: "first" }] };
  const authBody = JSON.stringify({ demo: { type: "api_key", key: "original" } });
  await writeFile(auth, authBody);
  await writeFile(models, JSON.stringify({ providers: { demo: previous }, version: 1 }));
  const replace = () => page.applyCustomProviderConfig({
    providerId: "demo", apiKey: "replacement", baseUrl: "https://replacement.invalid",
    apiType: "openai-completions", models: [{ id: "second" }],
  }, false);
  const save = t.mock.method(page, "writeApiKey", () => { throw new Error("disk write failed"); });
  assert.throws(replace, /disk write failed/);
  assert.deepEqual(JSON.parse(await readFile(models, "utf8")), { providers: { demo: previous }, version: 1 });
  assert.equal(await readFile(auth, "utf8"), authBody);
  save.mock.restore();
  assert.equal(replace(), true);
  assert.equal(page.readModelsJson().demo.baseUrl, "https://replacement.invalid");
  assert.equal(page.readAuthData().demo.key, "replacement");
  const concurrent = { providers: { demo: { baseUrl: "https://newer.invalid" } } };
  t.mock.method(page, "deletePiCredential", () => {
    writeFileSync(models, JSON.stringify(concurrent));
    throw new Error("concurrent edit");
  });
  await assert.rejects(page.removeCustomProvider("demo", page.readModelsJson().demo, page.readAuthData().demo),
    /safely restore/);
  assert.deepEqual(JSON.parse(await readFile(models, "utf8")), concurrent);
});

test("inline edits cannot overwrite a switched file, rebound editor or changed passage", async () => {
  for (const change of ["file", "editor", "passage", "none"]) {
    let current = "original";
    const from = { line: 2, ch: 0 }, to = { line: 3, ch: 10 };
    const applied = [];
    const editor = {
      getSelection: () => current, getRange: () => current,
      getCursor: side => side === "from" ? from : to,
      replaceRange: (...args) => applied.push(args),
    };
    const ctx = { editor, file: {} };
    const plugin = Object.create(Plugin.prototype);
    plugin.activateView = async () => ({
      inlineEditSelection: async (selection, apply) => {
        assert.equal(selection, "original");
        if (change === "file") ctx.file = {};
        if (change === "editor") ctx.editor = {};
        if (change === "passage") current = "edited";
        apply("  text\n");
      },
    });
    if (change === "none") {
      await plugin.editSelection(editor, ctx);
      assert.deepEqual(applied, [["  text\n", from, to]]);
    } else {
      await assert.rejects(plugin.editSelection(editor, ctx), /changed/i);
      assert.deepEqual(applied, []);
    }
  }
});

for (const existing of [false, true]) {
  test(`open chat reveals collapsed sidebar (${existing ? "existing" : "new"} leaf)`, async () => {
    const calls = [];
    const leaf = { view: {}, setViewState: async state => { calls.push("create");
      assert.equal(state.type, "pimate-chat-view"); } };
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const workspace = {
      getLeavesOfType: () => existing ? [leaf] : [],
      getRightLeaf: () => leaf,
      revealLeaf: async target => { assert.equal(target, leaf); calls.push("reveal"); await gate; },
      setActiveLeaf: target => { assert.equal(target, leaf); calls.push("active"); },
    };
    const plugin = Object.create(Plugin.prototype); plugin.app = { workspace };
    const opened = plugin.activateView();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, existing ? ["reveal"] : ["create", "reveal"]);
    release(); assert.equal(await opened, leaf.view);
    assert.equal(calls.at(-1), "active");
  });
}

test("overlapping open commands share a leaf and discard a leaf rebound while revealing", async () => {
  const plugin = Object.create(Plugin.prototype);
  let created = 0, activated = 0, type = "pimate-chat-view";
  const leaf = { view: { getViewType: () => type }, setViewState: async () => { created++; } };
  plugin.app = { workspace: {
    getLeavesOfType: () => [], getRightLeaf: () => leaf,
    revealLeaf: async () => { type = "markdown"; },
    setActiveLeaf: () => { activated++; },
  } };
  const results = await Promise.all([plugin.activateView(), plugin.activateView()]);
  assert.equal(created, 1);
  assert.deepEqual(results, [null, null]);
  assert.equal(activated, 0);
  type = "pimate-chat-view";
  plugin.app.workspace.revealLeaf = async () => {};
  assert.equal(await plugin.activateView(), leaf.view);
  assert.equal(created, 2);
  assert.equal(activated, 1);
});

test("settings snapshots are written in order, and a failed save does not block recovery", async () => {
  const plugin = Object.create(Plugin.prototype);
  plugin.settings = { sessionTabs: [{ label: "one" }] };
  const writes = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  plugin.saveData = async data => {
    if (data.sessionTabs[0].label === "one") await gate;
    if (data.sessionTabs[0].label === "failure") throw new Error("disk error");
    writes.push(data.sessionTabs[0].label);
  };
  const first = plugin.saveSettings();
  plugin.settings.sessionTabs[0].label = "two";
  const second = plugin.saveSettings();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(writes, []);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(writes, ["one", "two"]);
  plugin.settings.sessionTabs[0].label = "failure";
  const failed = assert.rejects(plugin.saveSettings(), /disk error/);
  plugin.settings.sessionTabs[0].label = "retry";
  await Promise.all([failed, plugin.saveSettings()]);
  assert.equal(writes.at(-1), "retry");
});

test("missing nested defaults are private to a vault and broken tab settings cannot prevent opening", async () => {
  const load = async data => {
    const plugin = Object.create(Plugin.prototype);
    plugin.loadData = async () => data;
    plugin.autoDetectDefaultModel = () => {};
    await plugin.loadSettings();
    return plugin.settings;
  };
  const one = await load(null);
  one.sessionTitles.key = "private";
  one.snippets.push("private");
  const two = await load({ maxTabs: -2, sessionTabs: [null, { label: 4 }, { label: "ok", sessionFile: 1 }],
    snippets: null, agyConversationIndex: [], agySessionTitles: null, agyAutoApproveTools: "false" });
  assert.deepEqual(two.sessionTitles, {});
  assert.deepEqual(two.snippets, []);
  assert.equal(two.maxTabs, 3);
  assert.equal(two.sessionTabs[2].label, "ok");
  assert.equal(two.sessionTabs[2].sessionFile, undefined);
  assert.equal(two.sessionTabs[1].label, "");
  assert.deepEqual(two.agyConversationIndex, {});
  assert.equal(two.agyAutoApproveTools, false);
  const repaired = await load({ sessionTitles: { ok: "name", broken: false }, agySessionTitles: { b: [] },
    agyConversationIndex: { a: { conversationId: "a", workspacePath: "/example", title: 42, preview: {}, updatedAt: "bad" },
      b: { conversationId: 23 }, c: null }, maxHistoryDisplay: -5 });
  assert.deepEqual(repaired.sessionTitles, { ok: "name" });
  assert.deepEqual(repaired.agySessionTitles, {});
  assert.deepEqual(Object.keys(repaired.agyConversationIndex), ["a"]);
  assert.equal(repaired.agyConversationIndex.a.title, undefined);
  assert.equal(repaired.agyConversationIndex.a.preview, undefined);
  assert.equal(repaired.agyConversationIndex.a.updatedAt, 0);
  assert.equal(repaired.maxHistoryDisplay, 100);
});
