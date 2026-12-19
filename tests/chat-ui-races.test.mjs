import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { Module } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
// Optional negative control: the same behavior tests must fail on the
// pre-fix source. Compile it in memory, without checking out or editing files.
const sourceOptions = process.env.PIMATE_TEST_BASELINE === "1"
  ? { stdin: { contents: execFileSync("git", ["show", "HEAD:PiAgentView.ts"],
      { cwd: root, encoding: "utf8" }), resolveDir: root, loader: "ts" } }
  : { entryPoints: [`${root}PiAgentView.ts`] };
const bundle = await build({ ...sourceOptions, bundle: true,
  write: false, platform: "node", format: "cjs", external: ["obsidian"] });
let markdownRender = async () => {};
const notices = [];
class Base {}
class TestModal {
  titleEl = { setText() {} };
  contentEl = { empty() {} };
  open() {}
  close() { this.onClose?.(); }
}
class TestComponent {
  loaded = false;
  unloaded = false;
  load() { this.loaded = true; }
  unload() { this.unloaded = true; }
}
const obsidian = { ItemView: Base, Modal: TestModal, SuggestModal: Base, Component: TestComponent,
  FileSystemAdapter: class {},
  Notice: class { constructor(text) { notices.push(text); } },
  MarkdownRenderer: { render: (...args) => markdownRender(...args) } };
const compiled = new Module(`${root}chat-ui-test.cjs`);
compiled.filename = `${root}chat-ui-test.cjs`;
compiled.paths = Module._nodeModulePaths(root);
const requireOriginal = compiled.require.bind(compiled);
compiled.require = name => name === "obsidian" ? obsidian : requireOriginal(name);
compiled._compile(bundle.outputFiles[0].text, compiled.filename);
const { PiAgentView, AgyAgentClient, deriveAgyUsageDeltas, parseUsageFile, scanUsageIncremental } = compiled.exports;
globalThis.window = globalThis;
globalThis.activeDocument = new EventTarget();
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => {
  resolve = a; reject = b;
}); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

// Minimal DOM double, including attachment and node replacement semantics.
class Element {
  children = []; parentElement = null; textContent = ""; attrs = new Map(); connected = false;
  ownerDocument = { createElement: () => new Element() };
  classes = new Set();
  classList = { add: (...names) => names.forEach(n => this.classes.add(n)),
    remove: (...names) => names.forEach(n => this.classes.delete(n)),
    contains: name => this.classes.has(name) };
  removeClass(name) { this.classList.remove(name); }
  toggleClass(name, force) {
    if (force === undefined) {
      if (this.classes.has(name)) this.classes.delete(name);
      else this.classes.add(name);
    } else if (force) this.classes.add(name);
    else this.classes.delete(name);
  }
  get isConnected() { return this.connected || !!this.parentElement?.isConnected; }
  get childNodes() { return this.children; }
  contains(node) { return node === this || this.children.some(c => c.contains(node)); }
  append(child) { child.remove(); child.parentElement = this; this.children.push(child); }
  createDiv(options) { const el = new Element();
    const cls = typeof options === "string" ? options : options?.cls;
    if (cls) el.classList.add(...cls.split(" ")); this.append(el); return el; }
  createSpan(options) { return this.createDiv(options); }
  setText(text) { this.textContent = text; }
  setAttribute(key, value) { this.attrs.set(key, value); }
  getAttribute(key) { return this.attrs.get(key) ?? null; }
  remove() { if (this.parentElement) {
    this.parentElement.children = this.parentElement.children.filter(c => c !== this);
    this.parentElement = null;
  } }
  empty() { for (const child of [...this.children]) child.remove(); this.textContent = ""; }
  replaceChildren(...children) { this.empty(); children.forEach(c => this.append(c)); }
}
function view(client = null) {
  const v = Object.create(PiAgentView.prototype);
  const tab = { id: "one", client, engine: client?.engine || "pi", isStreaming: false };
  Object.assign(v, { tabs: [tab], activeTabId: tab.id, client, tabStarts: new Map(),
    closingTabClients: new Map(),
    viewClosed: false, tabSwitchSeq: 0, historyLoadSeq: 0, streamRenderVersions: new WeakMap(),
    modelPopupSeq: 0, effortPopupSeq: 0, effortPopupPending: false,
    plugin: { settings: { language: "en", maxHistoryDisplay: 0, streamingRenderMode: "auto" } },
    renderedMessages: [], chatContainer: new Element(), renderTimeout: null, lastRenderTime: 0 });
  v.chatContainer.connected = true;
  v.captureBottomFollow = () => () => {};
  v.normalizeAssistantMarkdown = text => text;
  v.setStatus = () => {};
  v.applyTabRuntimePreferences = async () => {};
  v.loadAvailableCommands = async () => {};
  v.renderEmptyState = () => {};
  v.renderHistoryBanner = () => {};
  v.scrollToBottom = () => {};
  v.renderMessageFromHistory = msg => v.renderedMessages.push(msg);
  return { v, tab };
}
function fakeClient(gate = null) {
  const c = new EventEmitter();
  c.engine = "pi"; c.starts = 0; c.destroys = 0; c.running = false;
  c.isRunning = () => c.running;
  c.start = async () => { c.starts++; if (gate) await gate.promise; c.running = true; };
  c.destroy = async () => { c.destroys++; c.running = false; };
  return c;
}

test("a resumed DSH tab reads its native preferences without writing stale selections", async () => {
  const client = {
    engine: "dsh",
    setModel: () => assert.fail("stale model was sent to DSH"),
    setThinkingLevel: () => assert.fail("stale effort was sent to DSH"),
  };
  const { v, tab } = view(client);
  tab.modelProvider = "dsh";
  tab.modelId = "old-model";
  tab.thinkingLevel = "high";
  let read = false;
  v.syncTabStateFromPi = async source => {
    assert.equal(source, tab);
    read = true;
  };
  await PiAgentView.prototype.applyTabRuntimePreferences.call(v, tab);
  assert.equal(read, true);
});

test("background tab reports completion and preserves errors through settlement", () => {
  const { v, tab } = view();
  const background = { id: "two", client: null, engine: "pi", isStreaming: false };
  v.tabs.push(background);
  v.recordTabRuntimeState(background, { type: "agent_start" });
  assert.equal(background.isStreaming, true);
  v.recordTabRuntimeState(background, { type: "agent_settled" });
  assert.equal(background.activityNotice, "completed");
  v.recordTabRuntimeState(background, { type: "agent_start" });
  assert.equal(background.activityNotice, undefined);
  v.recordTabRuntimeState(background, { type: "message_update", assistantMessageEvent: { type: "error" } });
  v.recordTabRuntimeState(background, { type: "agent_settled" });
  assert.equal(background.activityNotice, "error");
  v.recordTabRuntimeState(tab, { type: "agent_start" });
  v.recordTabRuntimeState(tab, { type: "agent_settled" });
  assert.equal(tab.activityNotice, undefined);
});

test("moving a tab preserves selection and saves the new order and display preference", async () => {
  const { v, tab } = view();
  tab.label = "First";
  const other = { id: "two", label: "Second", showNumberOnly: true };
  v.tabs.push(other);
  v.plugin.saveSettings = async () => {};

  await v.moveTab(other, -1);
  assert.deepEqual(v.tabs, [other, tab]);
  assert.equal(v.activeTab, tab);
  assert.equal(v.plugin.settings.activeTabIndex, 1);
  assert.deepEqual(v.plugin.settings.sessionTabs.map(item => item.label), ["Second", "First"]);
  assert.equal(v.plugin.settings.sessionTabs[0].showNumberOnly, true);
});

test("a background confirmation waits for its tab and replies to its original client", () => {
  const replies = [];
  const activeClient = { engine: "pi", sendUIResponse: () => assert.fail("wrong client") };
  const { v, tab } = view(activeClient);
  const client = { sendUIResponse: (...args) => replies.push(args) };
  const background = { id: "two", client };
  v.tabs.push(background);

  v.queueExtensionRequest(background, client, { id: "confirm-1", method: "confirm" });
  assert.equal(v.extensionModal, undefined);
  v.activeTabId = background.id;
  v.showPendingExtensionRequest();
  const { modal } = v.extensionModal;
  v.activeTabId = tab.id;
  modal.done(true);
  assert.deepEqual(replies, [["confirm-1", { confirmed: true }]]);
  assert.equal(background.pendingUIRequests.length, 0);
});

test("manual title entered before Pi creates a session takes precedence over an automatic title", async () => {
  const { v, tab } = view();
  tab.pendingManualTitle = "Review notes";
  v.pendingAutoTitles = new Map();
  v.plugin.saveSettings = async () => {};

  await v.persistAutoSessionTitle(tab, "Automatic title");
  assert.equal(v.plugin.settings.sessionTabs[0].pendingManualTitle, "Review notes");

  tab.sessionFile = "/test/sessions/example.jsonl";
  await v.persistAutoSessionTitle(tab, "Late automatic title");
  assert.equal(v.getSessionTitle(tab.sessionFile), "Review notes");
  assert.equal(v.plugin.settings.sessionTabs[0].pendingManualTitle, undefined);
});

test("same tab shares startup, and removed tabs dispose delayed clients", async () => {
  const gate = deferred(), client = fakeClient(gate), { v, tab } = view();
  let created = 0;
  v.createClient = () => { created++; return client; };
  const a = v.ensureTabClient(tab), b = v.ensureTabClient(tab);
  await tick();
  assert.equal(created, 1); assert.equal(client.starts, 1);
  v.tabs = [];
  gate.resolve(); await Promise.all([a, b]);
  assert.equal(client.destroys, 1); assert.equal(v.tabStarts.size, 0);
  v.recordTabRuntimeState = () => assert.fail("orphan callback reached view");
  client.emit("event", { type: "agent_start" });
});

test("reducing the tab limit disposes idle clients and preserves the active tab and drafts", async () => {
  const { v, tab: active } = view(fakeClient());
  const draft = { id: "draft", client: fakeClient(), draft: "unsent" };
  const idle = { id: "idle", client: fakeClient() };
  const idleClient = idle.client;
  v.tabs = [draft, idle, active];
  v.plugin.settings.maxTabs = 2;
  v.plugin.saveSettings = async () => {};
  v.switchToTab = () => assert.fail("the active session was unnecessarily reloaded");

  await v.setupStaticTabs();

  assert.deepEqual(v.tabs, [draft, active]);
  assert.equal(v.activeTabId, active.id);
  assert.equal(active.client.destroys, 0);
  assert.equal(draft.client.destroys, 0);
  assert.equal(idleClient.destroys, 1);
  assert.equal(idle.client, null);
  assert.equal(v.plugin.settings.activeTabIndex, 1);
});

test("reducing the tab limit waits for a background turn, its approval and its queue", async () => {
  const { v, tab: active } = view();
  const background = { id: "working", client: null };
  const client = fakeClient();
  v.tabs.push(background);
  v.createClient = () => client;
  v.plugin.settings.maxTabs = 2;
  v.plugin.saveSettings = async () => {};
  await v.ensureTabClient(background);
  client.emit("event", { type: "agent_start" });
  client.emit("event", { type: "queue_update", steering: [], followUp: ["queued"] });
  client.emit("event", { type: "extension_ui_request", id: "approval", method: "confirm" });

  v.plugin.settings.maxTabs = 1;
  await v.setupStaticTabs();
  client.emit("event", { type: "agent_end" });
  assert.equal(client.destroys, 0);
  assert.equal(background.pendingUIRequests.length, 1);
  assert.equal(background.queueCount, 1);
  client.emit("event", { type: "extension_ui_cancelled", id: "approval" });
  await v.tabTrimPromise;
  assert.equal(client.destroys, 0);
  client.emit("event", { type: "agent_settled" });
  await v.tabTrimPromise;
  assert.equal(client.destroys, 0, "still queued");
  client.emit("event", { type: "queue_update", steering: [], followUp: [] });
  await v.tabTrimPromise;
  assert.deepEqual(v.tabs, [active]);
  assert.equal(client.destroys, 1);
});

test("a newer tab limit applies before the next client is closed", async () => {
  const { v, tab: active } = view();
  const started = deferred(), complete = deferred(), client = fakeClient();
  const kept = { id: "kept", client: fakeClient() };
  const removed = { id: "removed", client };
  client.destroy = async () => {
    client.destroys++;
    started.resolve();
    await complete.promise;
  };
  v.tabs = [active, kept, removed];
  v.plugin.saveSettings = async () => {};
  v.plugin.settings.maxTabs = 1;
  const first = v.setupStaticTabs();
  await started.promise;
  v.plugin.settings.maxTabs = 2;
  const second = v.setupStaticTabs();
  complete.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(v.tabs, [active, kept]);
  assert.equal(kept.client.destroys, 0);
  assert.equal(client.destroys, 1);
});

test("Pi state protects a tab whose prompt was accepted before the streaming event arrived", async () => {
  const { v, tab: active } = view();
  v.app = { vault: { adapter: {} } };
  v.readProviderApiKey = () => undefined;
  v.plugin.settings.maxTabs = 2;
  v.plugin.saveSettings = async () => {};
  const background = { id: "pi", client: null, engine: "pi", isStreaming: false };
  const client = v.createClient(background);
  let streaming = true, destroys = 0;
  client.start = async () => {};
  client.isRunning = () => true;
  client.getState = async () => ({ success: true, data: { isStreaming: streaming } });
  client.destroy = async () => { destroys++; };
  v.createClient = () => client;
  v.tabs.push(background);
  await v.ensureTabClient(background);

  v.plugin.settings.maxTabs = 1;
  await v.setupStaticTabs();
  assert.deepEqual(v.tabs, [active, background]);
  assert.equal(destroys, 0);
  streaming = false;
  client.emit("event", { type: "agent_settled" });
  await v.tabTrimPromise;
  assert.deepEqual(v.tabs, [active]);
  assert.equal(destroys, 1);
});

test("failed client cleanup leaves the tab reachable for another attempt", async () => {
  const { v, tab: active } = view();
  const client = fakeClient(), idle = { id: "idle", client };
  const destroy = client.destroy;
  client.destroy = async () => { throw new Error("termination failed"); };
  v.tabs.push(idle);
  v.plugin.settings.maxTabs = 1;
  v.plugin.saveSettings = async () => {};
  const warn = console.warn;
  console.warn = () => {};
  try { await v.setupStaticTabs(); } finally { console.warn = warn; }
  assert.deepEqual(v.tabs, [active, idle]);
  assert.equal(idle.client, client);

  client.destroy = destroy;
  await v.setupStaticTabs();
  assert.deepEqual(v.tabs, [active]);
  assert.equal(client.destroys, 1);
});

test("closing the active tab selects and saves its neighbor before the old client exits", async () => {
  const client = fakeClient(), stopping = deferred(), loading = deferred();
  const { v, tab } = view(client);
  const neighbor = { id: "next", client: null, engine: "pi", isStreaming: false };
  v.tabs.push(neighbor);
  v.plugin.saveSettings = async () => {};
  client.destroy = async () => { client.destroys++; await stopping.promise; };
  v.switchToTab = async id => {
    v.activeTabId = id;
    v.client = neighbor.client;
    await loading.promise;
  };

  const closing = v.closeActiveSessionTab();
  assert.deepEqual(v.tabs, [neighbor]);
  assert.equal(v.activeTab, neighbor);
  assert.equal(v.client, null);
  assert.equal(tab.client, null);
  assert.equal(v.plugin.settings.sessionTabs.length, 1);
  loading.resolve();
  await closing;
  assert.equal(client.destroys, 1);
  assert.equal(v.closingTabClients.has(client), true);
  const cleanup = v.closingTabClients.get(client).cleanup;
  stopping.resolve();
  await cleanup;
  assert.equal(v.closingTabClients.has(client), false);
});

test("closing the last tab shows its replacement while startup and teardown are pending", async () => {
  const client = fakeClient(), stopping = deferred(), starting = deferred();
  const { v, tab } = view(client);
  v.plugin.saveSettings = async () => {};
  client.destroy = () => stopping.promise;
  Object.assign(v, { forkMessagesByEntryId: new Map(), forkScopeVersion: 0 });
  for (const name of ["closeModelPopup", "closeEffortPopup", "saveActiveComposerState",
    "restoreComposerState", "updateWidget", "updateButtons", "renderActiveTabModelAndEffort"]) {
    v[name] = () => {};
  }
  let visibleTab;
  v.renderTabs = () => { visibleTab = v.activeTab; };
  v.ensureTabClient = () => starting.promise;

  const closing = v.closeActiveSessionTab();
  assert.equal(v.tabs.length, 1);
  assert.equal(visibleTab, v.tabs[0]);
  assert.notEqual(visibleTab.id, tab.id);
  starting.resolve();
  await closing;
  const cleanup = v.closingTabClients.get(client)?.cleanup;
  assert.ok(cleanup);
  stopping.resolve();
  await cleanup;
});

test("closing a background tab refreshes its tab bar and retries failed cleanup on view close", async () => {
  const { v, tab } = view();
  const background = { id: "background", client: fakeClient() };
  const client = background.client;
  const stopping = deferred();
  v.tabs.push(background);
  v.plugin.saveSettings = async () => {};
  v.switchToTab = () => assert.fail("closing a background tab changed the active tab");
  let visibleTabs;
  v.renderTabs = () => { visibleTabs = [...v.tabs]; };
  client.destroy = async () => {
    if (++client.destroys === 1) await stopping.promise;
  };

  await v.closeTab(background.id);
  assert.deepEqual(visibleTabs, [tab]);
  assert.equal(client.destroys, 1);
  const warn = console.warn;
  console.warn = () => {};
  try {
    const viewClose = v.onClose();
    stopping.reject(new Error("first shutdown failed"));
    await viewClose;
  } finally {
    console.warn = warn;
  }
  assert.equal(client.destroys, 2);
  assert.equal(v.closingTabClients.size, 0);
});

test("reopening a closing conversation waits for its previous client to exit", async () => {
  const client = fakeClient(), stopping = deferred();
  const { v } = view();
  const background = { id: "background", client, sessionId: "conversation" };
  client.engine = "antigravity";
  client.destroy = () => stopping.promise;
  v.tabs.push(background);
  v.plugin.saveSettings = async () => {};
  let resumed = false;
  v.openAgyResumeSession = async () => { resumed = true; };

  await v.closeTab(background.id);
  const reopen = v.openResumeSession({ engine: "antigravity", conversationId: "conversation" });
  await Promise.resolve();
  assert.equal(resumed, false);
  stopping.resolve();
  await reopen;
  assert.equal(resumed, true);
});

function engineSwitchView(oldClient) {
  const { v, tab } = view(oldClient);
  Object.assign(v, { inputEl: { value: "First draft" }, contextItems: [],
    forkMessagesByEntryId: new Map(), forkScopeVersion: 0 });
  v.plugin.saveSettings = async () => {};
  v.refreshStateDisplay = async () => {};
  for (const name of ["renderActiveTabModelAndEffort", "renderActiveTabRuntimeStatus",
    "renderActiveTabSpeed", "updateWidget", "updateButtons"]) v[name] = () => {};
  return { v, tab };
}

test("engine switching renders the new conversation immediately and sends once to the new client when ready", async () => {
  const old = fakeClient(), stopping = deferred(), starting = deferred();
  const { v, tab } = engineSwitchView(old);
  const replacement = fakeClient(starting);
  replacement.engine = "dsh";
  v.createClient = () => replacement;
  old.destroy = async () => { old.destroys++; await stopping.promise; };
  v.renderedMessages = ["Old conversation"];
  v.activeBranchHistory = ["Old history"];
  tab.sessionFile = "old-session.jsonl";
  const sent = [], footer = [];
  v.renderActiveTabModelAndEffort = () => footer.push(v.activeTab.engine);
  v.sendTabMessage = async target => sent.push([target.client, v.inputEl.value]);

  const switching = v.switchTabEngine(tab, "dsh");
  assert.equal(v.client, null);
  assert.equal(tab.client, null);
  assert.equal(tab.sessionFile, undefined);
  assert.deepEqual(v.renderedMessages, []);
  assert.equal(v.activeBranchHistory, null);
  assert.deepEqual(footer, ["dsh"]);
  assert.equal(v.inputEl.value, "First draft");

  const first = v.sendMessage();
  v.inputEl.value = "Updated draft";
  const second = v.sendMessage();
  await tick();
  assert.equal(old.destroys, 1);
  assert.equal(replacement.starts, 1);
  assert.deepEqual(sent, []);
  starting.resolve();
  await Promise.all([switching, first, second]);
  assert.deepEqual(sent, [[replacement, "Updated draft"]]);
  assert.equal(v.closingTabClients.has(old), true);
  const cleanup = v.closingTabClients.get(old).cleanup;
  stopping.resolve();
  await cleanup;
});

test("quickly choosing another engine invalidates the prior startup and its pending send", async () => {
  const firstStart = deferred(), secondStart = deferred();
  const { v, tab } = engineSwitchView(fakeClient());
  const firstClient = fakeClient(firstStart), secondClient = fakeClient(secondStart);
  firstClient.engine = "dsh";
  v.createClient = () => tab.engine === "dsh" ? firstClient : secondClient;
  v.sendTabMessage = () => assert.fail("the prior engine's draft must not be sent to a different engine");

  const firstSwitch = v.switchTabEngine(tab, "dsh");
  const pendingSend = v.sendMessage();
  await tick();
  const secondSwitch = v.switchTabEngine(tab, "pi");
  secondStart.resolve();
  await secondSwitch;
  assert.equal(v.client, secondClient);
  firstStart.resolve();
  await Promise.all([firstSwitch, pendingSend]);
  assert.equal(tab.client, secondClient);
  assert.equal(v.client, secondClient);
  assert.equal(v.inputEl.value, "First draft");
  assert.ok(firstClient.destroys >= 1);
});

test("a failed engine connection retains the submitted draft", async () => {
  const { v, tab } = engineSwitchView(fakeClient());
  const failing = fakeClient();
  failing.engine = "dsh";
  failing.start = async () => { throw new Error("unavailable"); };
  v.createClient = () => failing;
  v.sendTabMessage = () => assert.fail("send attempted with a failed client");
  const switching = v.switchTabEngine(tab, "dsh");
  const submitted = v.sendMessage();
  await Promise.all([switching, submitted]);
  assert.equal(tab.client, null);
  assert.equal(v.inputEl.value, "First draft");
});

test("failed startup is cleaned up and can be retried", async () => {
  const { v, tab } = view(), failed = fakeClient(), replacement = fakeClient();
  failed.start = async () => { throw new Error("failed"); };
  let created = 0; v.createClient = () => ++created === 1 ? failed : replacement;
  await assert.rejects(v.ensureTabClient(tab, { requireSessionRestore: true }), /failed/);
  assert.equal(tab.client, null); assert.equal(failed.destroys, 1);
  await v.ensureTabClient(tab);
  assert.equal(tab.client, replacement); assert.equal(created, 2);
});

test("selecting a replacement model for a dead Pi client preserves the session", async () => {
  const client = fakeClient(); let destroys = 0;
  client.destroy = async () => { destroys++; };
  const { v, tab } = view(client);
  tab.sessionFile = "session.jsonl"; tab.modelProvider = "removed"; tab.modelId = "old";
  v.plugin.saveSettings = async () => {};
  v.persistSessionTabs = async () => {};
  v.renderActiveTabModelAndEffort = () => {};
  await v.updateActiveTabModel("new-provider", "new-model");
  assert.equal(destroys, 1); assert.equal(tab.client, null);
  assert.equal(tab.sessionFile, "session.jsonl");
  assert.equal(tab.modelProvider, "new-provider"); assert.equal(tab.modelId, "new-model");
});

test("updating thinking level for a dead Pi client preserves session and saves locally", async () => {
  const client = fakeClient(); let destroys = 0;
  client.destroy = async () => { destroys++; };
  client.setThinkingLevel = async () => { throw new Error("Pi process is not running"); };
  const { v, tab } = view(client);
  tab.sessionFile = "session.jsonl";
  v.plugin.saveSettings = async () => {};
  v.persistSessionTabs = async () => {};
  v.renderActiveTabModelAndEffort = () => {};
  await v.updateActiveTabThinkingLevel("high");
  assert.equal(destroys, 1);
  assert.equal(tab.client, null);
  assert.equal(tab.sessionFile, "session.jsonl");
  assert.equal(tab.thinkingLevel, "high");
  assert.equal(v.plugin.settings.thinkingLevel, "high");
});

test("updating thinking level for a disconnected DSH tab reconnects without polluting Pi settings", async () => {
  const deadClient = fakeClient();
  let deadDestroys = 0;
  deadClient.engine = "dsh";
  deadClient.destroy = async () => { deadDestroys++; };

  const liveClient = fakeClient();
  liveClient.engine = "dsh";
  liveClient.isRunning = () => true;
  const setLevels = [];
  liveClient.setThinkingLevel = async (level) => {
    setLevels.push(level);
    return { type: "response", command: "set_thinking_level", success: true };
  };

  const { v, tab } = view(deadClient);
  tab.engine = "dsh";
  tab.sessionId = "dsh-sess-1";
  v.plugin.settings.thinkingLevel = "medium";
  v.plugin.saveSettings = async () => {};
  v.persistSessionTabs = async () => {};
  v.renderActiveTabModelAndEffort = () => {};
  v.syncTabStateFromPi = async (t) => { t.thinkingLevel = "high"; };
  v.ensureTabClient = async (t, options) => {
    assert.equal(options.requireSessionRestore, true);
    t.client = liveClient;
  };

  await v.updateActiveTabThinkingLevel("high");
  assert.equal(deadDestroys, 1);
  assert.equal(tab.client, liveClient);
  assert.deepEqual(setLevels, ["high"]);
  assert.equal(tab.thinkingLevel, "high");
  assert.equal(v.plugin.settings.thinkingLevel, "medium");
});

test("AGY model recovery propagates startup failure rather than reporting success", async () => {
  const { v, tab } = view();
  tab.engine = "antigravity"; tab.sessionId = "synthetic-session";
  tab.thinkingLevel = "high";
  v.plugin.saveSettings = async () => {}; v.persistSessionTabs = async () => {};
  v.renderActiveTabModelAndEffort = () => {};
  v.ensureTabClient = async (_tab, options) => {
    assert.equal(options.requireSessionRestore, true);
    throw new Error("synthetic startup failure");
  };
  await assert.rejects(v.updateActiveTabModel("antigravity", "claude-sonnet-4-6"), /synthetic startup failure/);
  assert.equal(tab.sessionId, "synthetic-session");
});

test("failed history preserves visible replies; successful empty history replaces them", async () => {
  for (const engine of ["pi", "antigravity"]) {
    const client = { engine, getMessages: async () => ({ success: false }) };
    const { v } = view(client); const reply = v.chatContainer.createDiv();
    v.renderedMessages = ["existing"]; v.activeBranchHistory = ["branch"];
    await v.reloadMessagesFromClient();
    assert.deepEqual(v.renderedMessages, ["existing"]);
    assert.ok(v.chatContainer.contains(reply));
    assert.deepEqual(v.activeBranchHistory, ["branch"]);
    client.getMessages = async () => ({ success: true, data: { messages: [] } });
    await v.reloadMessagesFromClient();
    assert.deepEqual(v.renderedMessages, []); assert.equal(v.chatContainer.contains(reply), false);
  }
});

test("failed branch RPC is not treated as authoritative empty history", async () => {
  const client = { engine: "pi", getEntries: async () => ({ success: false }),
    getMessages: async () => ({ success: false }) };
  const { v } = view(client); v.renderedMessages = ["existing"];
  await v.reloadMessagesFromClient({ forceRpc: true });
  assert.deepEqual(v.renderedMessages, ["existing"]);
});

test("history snapshot does not erase a turn that started while loading", async () => {
  const gate = deferred(), client = { engine: "pi", getMessages: () => gate.promise };
  const { v, tab } = view(client); v.renderedMessages = ["live reply"];
  const loading = v.reloadMessagesFromClient(); tab.isStreaming = true;
  gate.resolve({ success: true, data: { messages: ["old snapshot"] } }); await loading;
  assert.deepEqual(v.renderedMessages, ["live reply"]);
});

test("valid branch history retains authoritative empty-branch semantics", async () => {
  const client = { engine: "pi", getEntries: async () => ({ success: true,
    data: { entries: [], leafId: null } }),
    getMessages: async () => assert.fail("empty branch must not fall back") };
  const { v } = view(client); v.buildActiveBranchHistory = () => ({ messages: [], activeEntryCount: 0 });
  v.renderedMessages = ["old branch"];
  await v.reloadMessagesFromClient({ forceRpc: true });
  assert.deepEqual(v.renderedMessages, []);
});

test("switching back to Pi shows its cached branch before the RPC finishes", async () => {
  const gate = deferred(), startGate = deferred();
  const client = { engine: "pi", isRunning: () => true, getEntries: () => gate.promise };
  const { v, tab } = view(client);
  const other = { id: "other", engine: "antigravity", client: {}, isStreaming: false };
  tab.sessionFile = "session.jsonl";
  tab.historySnapshot = { client, sessionFile: tab.sessionFile, messages: ["cached"], total: 1, complete: true };
  v.tabs.push(other); v.activeTabId = other.id; v.client = other.client;
  Object.assign(v, { forkMessagesByEntryId: new Map(), forkScopeVersion: 0 });
  for (const name of ["closeModelPopup", "closeEffortPopup", "saveActiveComposerState",
    "updateEngineDisplay", "restoreComposerState", "renderTabs", "resetActiveRenderState",
    "updateWidget", "renderActiveTabRuntimeStatus", "renderActiveTabSpeed", "updateButtons",
    "renderActiveTabModelAndEffort"]) v[name] = () => {};
  v.isSessionFileInCurrentWorkspace = () => true;
  v.ensureTabClient = () => startGate.promise; v.refreshStateDisplay = async () => {};
  v.refreshForkMessages = async () => {}; v.persistSessionTabs = async () => {};
  v.buildActiveBranchHistory = () => ({ messages: ["fresh"], activeEntryCount: 1 });
  const switching = v.switchToTab(tab.id);
  assert.deepEqual(v.renderedMessages, ["cached"]);
  startGate.resolve(); await tick();
  gate.resolve({ success: true, data: { entries: [{}] } }); await switching;
  assert.deepEqual(v.renderedMessages, ["fresh"]);
  assert.deepEqual(tab.historySnapshot.messages, ["fresh"]);
});

test("current Markdown preview commits normally before fast streaming resumes", async () => {
  const { v } = view(), block = v.chatContainer.createDiv(); v.currentTextBlock = block;
  markdownRender = async (_app, _raw, target) => target.createDiv().setText("preview");
  v.renderMarkdownWithCursor("first\n", block); await tick();
  assert.equal(block.children[0].textContent, "preview");
  v.convertCurrentTextBlockToFastStreaming(); v.lastRenderTime = 0;
  v.appendStreamingDelta("first\nnext", "next");
  assert.ok(block.contains(v.streamingTextEl));
  assert.equal(v.streamingTextEl.textContent, "first\nnext");
});

test("late history cannot overwrite newer loads or a different tab", async () => {
  const old = deferred(); const client = { engine: "pi", getMessages: () => old.promise };
  const { v } = view(client);
  const first = v.reloadMessagesFromClient();
  client.getMessages = async () => ({ success: true, data: { messages: ["new"] } });
  await v.reloadMessagesFromClient();
  old.resolve({ success: true, data: { messages: ["old"] } }); await first;
  assert.deepEqual(v.renderedMessages, ["new"]);
  const late = deferred(); client.getMessages = () => late.promise;
  const second = v.reloadMessagesFromClient(); v.activeTabId = "other";
  late.resolve({ success: true, data: { messages: ["wrong tab"] } }); await second;
  assert.deepEqual(v.renderedMessages, ["new"]);
});

test("newline promotion followed by text keeps attached nodes and rejects stale Markdown", async () => {
  const { v } = view(), block = v.chatContainer.createDiv();
  v.currentTextBlock = block; v.convertCurrentTextBlockToFastStreaming();
  const render = deferred(); let staging;
  markdownRender = async (_app, _raw, target) => { staging = target; await render.promise;
    target.createDiv().setText("old preview"); };
  block.setAttribute("data-stream-raw", "first\n");
  v.appendStreamingDelta("first\n", "\n");
  assert.equal(block.classList.contains("pi-agent-streaming-block"), false);
  v.convertCurrentTextBlockToFastStreaming();
  v.lastRenderTime = 0;
  v.appendStreamingDelta("first\nnext", "next");
  assert.equal(v.streamingTextEl.textContent, "first\nnext");
  assert.ok(block.contains(v.streamingTextEl)); assert.notEqual(staging, block);
  render.resolve(); await tick();
  assert.ok(block.contains(v.streamingTextEl));
  assert.equal(v.streamingTextEl.textContent, "first\nnext");
});

test("finalization invalidates pending preview, including after tab reset", async () => {
  for (const reset of [false, true]) {
    const { v } = view(), block = v.chatContainer.createDiv(), gate = deferred();
    markdownRender = async (_app, _raw, target) => { await gate.promise;
      target.createDiv().setText("stale"); };
    v.renderMarkdownWithCursor("partial", block);
    if (reset) v.resetActiveRenderState(); else v.invalidateStreamRender(block);
    const final = block.createDiv(); final.setText("final");
    gate.resolve(); await tick(); assert.ok(block.contains(final));
  }
});

test("closed or switched model popup ignores late results and delayed listeners", async () => {
  const gate = deferred(), client = { engine: "pi", getAvailableModels: () => gate.promise };
  const { v } = view(client); v.getModelsCacheForEngine = () => [];
  v.setModelsCacheForEngine = () => assert.fail("stale cache write");
  v.renderModelPopup = () => assert.fail("closed popup reopened");
  const anchor = v.chatContainer.createDiv();
  const task = v.toggleModelPopup(anchor); v.closeModelPopup();
  gate.resolve({ success: true, data: { models: [{ id: "model" }] } }); await task;
  await tick(); assert.equal(v.modelPopupEl, null);
});

test("AGY model list finishes loading if the conversation client changes mid-request", async () => {
  const gate = deferred();
  const { v, tab } = view({ engine: "antigravity", getAvailableModels: () => gate.promise });
  const anchor = v.chatContainer.createDiv();
  const models = [{ id: "hydrogen", provider: "antigravity", name: "Hydrogen" }];
  let renderedModels;
  v.renderModelPopup = (_anchor, result) => { renderedModels = result; };

  const opening = v.toggleModelPopup(anchor);
  assert.equal(v.modelPopupEl.children[0].textContent, "Loading models...");
  v.client = tab.client = { engine: "antigravity" };
  gate.resolve({ success: true, data: { models } });
  await opening;

  assert.equal(v.modelPopupEl, null);
  assert.deepEqual(renderedModels, models);
});

test("AGY model lookup failure closes the loading popup and shows a retry notice", async () => {
  const { v } = view({ engine: "antigravity", getAvailableModels: async () => ({ success: false }) });
  v.setModelsCacheForEngine("antigravity", []);
  const anchor = v.chatContainer.createDiv();

  await v.toggleModelPopup(anchor);

  assert.equal(v.modelPopupEl, null);
  assert.match(notices.at(-1), /try again/i);
});

test("AGY effort popup survives client change mid-request and cleans up loading popup on empty catalog", async () => {
  const gate = deferred();
  const origGetAvailable = AgyAgentClient.getAvailableModels;
  AgyAgentClient.getAvailableModels = () => gate.promise;
  try {
    const { v, tab } = view({ engine: "antigravity" });
    v.setModelsCacheForEngine("antigravity", []);
    const anchor = v.chatContainer.createDiv();
    let rendered = false;
    v.renderEffortPopup = () => { rendered = true; };

    const opening = v.toggleEffortPopup(anchor);
    assert.equal(v.effortPopupEl.children[0].textContent, "Loading effort options...");
    v.client = tab.client = { engine: "antigravity" };
    gate.resolve([{ id: "gemini-4-hydrogen-high", provider: "antigravity", name: "Gemini 4 Hydrogen (High)" }]);
    await opening;

    assert.equal(v.effortPopupEl, null);
    assert.equal(rendered, true);
  } finally {
    AgyAgentClient.getAvailableModels = origGetAvailable;
  }
});

test("handleAgyAccountSwitched clears AGY caches and recycles idle AGY tab clients", async () => {
  const { v, tab } = view({ engine: "antigravity" });
  v.setModelsCacheForEngine("antigravity", [{ id: "gemini-4-hydrogen-high", provider: "antigravity", name: "H" }]);
  let switched = 0;
  const fakeAgyClient = Object.create(AgyAgentClient.prototype);
  fakeAgyClient.onAccountSwitched = async () => { switched++; };
  tab.client = fakeAgyClient;
  v.refreshTopbarQuota = () => {};
  const origGetAvailable = AgyAgentClient.getAvailableModels;
  AgyAgentClient.getAvailableModels = async () => [];
  try {
    await v.handleAgyAccountSwitched();
    assert.equal(switched, 1);
    assert.equal(v.getModelsCacheForEngine("antigravity"), null);
  } finally {
    AgyAgentClient.getAvailableModels = origGetAvailable;
  }
});

test("repeated effort clicks cancel pending open; changing tab prevents reopening", async () => {
  for (const switchTab of [false, true]) {
    const { v } = view({ engine: "pi" }), gate = deferred();
    v.syncTabStateFromPi = () => gate.promise;
    v.renderEffortPopup = () => assert.fail("stale effort popup opened");
    const anchor = v.chatContainer.createDiv();
    const first = v.toggleEffortPopup(anchor);
    if (switchTab) v.activeTabId = "other";
    else await v.toggleEffortPopup(anchor);
    gate.resolve(); await first; assert.equal(v.effortPopupPending, false);
  }
});

test("actual text_delta event path resumes visible output after newline promotion", async () => {
  for (const mode of ["auto", "fast", "pretty"]) {
    const { v } = view(); v.plugin.settings.streamingRenderMode = mode;
    v.addSpeedDelta = () => {};
    v.currentRawText = ""; v.currentBlockRawText = "";
    v.currentAssistantMsg = { el: v.chatContainer.createDiv(), contentEl: v.chatContainer.createDiv() };
    markdownRender = async (_app, raw, target) => target.createDiv().setText(raw);
    const emit = delta => v.handleMessageUpdate({ assistantMessageEvent: { type: "text_delta", delta } });
    emit("# 标题\n"); await tick();
    v.lastRenderTime = 0;
    emit("换行后的文字"); await tick();
    assert.equal(v.currentBlockRawText, "# 标题\n换行后的文字");
    if (mode !== "pretty") {
      assert.ok(v.currentTextBlock.contains(v.streamingTextEl));
      assert.equal(v.streamingTextEl.textContent, v.currentBlockRawText);
    } else {
      assert.match(v.currentTextBlock.children[0].textContent, /换行后的文字/);
    }
    v.resetActiveRenderState();
  }
});

test("code-fence deltas remain visible without premature Markdown promotion", () => {
  const { v } = view(); v.addSpeedDelta = () => {};
  v.currentRawText = ""; v.currentBlockRawText = "";
  v.currentAssistantMsg = { el: v.chatContainer.createDiv(), contentEl: v.chatContainer.createDiv() };
  markdownRender = () => assert.fail("open fence must not promote");
  for (const delta of ["```js\n", "const value = 1;\n", "console.log(value)"]) {
    v.lastRenderTime = 0;
    v.handleMessageUpdate({ assistantMessageEvent: { type: "text_delta", delta } });
    assert.ok(v.currentTextBlock.contains(v.streamingTextEl));
    assert.equal(v.streamingTextEl.textContent, v.currentBlockRawText);
  }
  v.resetActiveRenderState();
});

test("preview failure preserves text and later deltas still render", async () => {
  const { v } = view(); v.addSpeedDelta = () => {};
  v.currentRawText = ""; v.currentBlockRawText = "";
  v.currentAssistantMsg = { el: v.chatContainer.createDiv(), contentEl: v.chatContainer.createDiv() };
  markdownRender = async () => { throw new Error("renderer failure"); };
  v.handleMessageUpdate({ assistantMessageEvent: { type: "text_delta", delta: "first\n" } });
  await tick();
  assert.equal(v.streamingTextEl.textContent, "first\n");
  v.lastRenderTime = 0;
  v.handleMessageUpdate({ assistantMessageEvent: { type: "text_delta", delta: "next" } });
  assert.equal(v.streamingTextEl.textContent, "first\nnext");
  v.resetActiveRenderState();
});

test("100 overlapping startup requests still create one client", async () => {
  const gate = deferred(), c = fakeClient(gate), { v, tab } = view();
  let created = 0; v.createClient = () => { created++; return c; };
  const tasks = Array.from({ length: 100 }, () => v.ensureTabClient(tab));
  await tick(); assert.equal(created, 1);
  gate.resolve(); await Promise.all(tasks);
  assert.equal(c.starts, 1); assert.equal(v.tabStarts.size, 0);
});

test("20 overlapping history requests commit only the newest snapshot", async () => {
  const gates = Array.from({ length: 20 }, deferred); let index = 0;
  const { v } = view({ engine: "pi", getMessages: () => gates[index++].promise });
  const tasks = gates.map(() => v.reloadMessagesFromClient());
  for (let i = gates.length - 1; i >= 0; i--) {
    gates[i].resolve({ success: true, data: { messages: [`snapshot ${i}`] } });
    await tasks[i];
  }
  assert.deepEqual(v.renderedMessages, ["snapshot 19"]);
});

test("closing the view during startup disposes the client without reporting Ready", async () => {
  const gate = deferred(), c = fakeClient(gate), { v, tab } = view();
  v.createClient = () => c;
  const status = []; v.setStatus = text => status.push(text);
  const task = v.ensureTabClient(tab); await tick(); v.viewClosed = true;
  gate.resolve(); await task;
  assert.equal(c.destroys, 1); assert.equal(status.includes("Ready"), false);
});

test("view close cleans every client even if session saving and one destroy fail", async () => {
  const { v, tab } = view(); const calls = [];
  tab.client = { destroy: async () => { calls.push("first"); throw new Error("failed"); } };
  v.tabs.push({ id: "two", client: { destroy: async () => { calls.push("second"); } } });
  v.persistSessionTabs = async () => { throw new Error("save failed"); };
  const original = console.warn; console.warn = () => {};
  try { await v.onClose(); } finally { console.warn = original; }
  assert.deepEqual(calls.sort(), ["first", "second"]);
  assert.equal(v.client, null); assert.ok(v.tabs.every(t => t.client === null));
  assert.equal(v.viewClosed, true);
});

test("AGY history keeps full total and can page to the very first message", async () => {
  const messages = Array.from({ length: 245 }, (_, i) => ({ role: "user", content: `history ${i}` }));
  const limits = [];
  const pages = [];
  const c = { engine: "antigravity", getMessages: async ({ limit }) => {
    limits.push(limit);
    const selected = limit > 0 ? messages.slice(-limit) : messages;
    return {
      success: true,
      data: {
        messages: selected,
        totalMessages: selected.length,
        partialHistory: limit > 0 && messages.length > limit,
      },
    };
  }, getOlderHistoryPage: async (shown, limit, before = messages.length - shown) => {
    pages.push([shown, limit, before]);
    const start = limit > 0 ? Math.max(0, before - limit) : 0;
    return { messages: messages.slice(start, before), before: start, total: messages.length };
  } };
  const { v, tab } = view(c);
  v.plugin.settings.maxHistoryDisplay = 100;
  tab.sessionFile = "/synthetic/agy/transcript.jsonl";
  v.readLastMessagesFromFile = () => { throw new Error("Must not use Pi parser for AGY"); };
  v.renderMessageFromHistory = (msg, options = {}) => {
    if (options.prependHistory) v.renderedMessages.splice(v.historyPrependInsertIndex++, 0, msg);
    else v.renderedMessages.push(msg);
  };
  await v.loadMessages();
  assert.deepEqual(limits, [100]);
  assert.equal(v.historyTotalCount, 100);
  assert.equal(v.historyShownCount, 100);
  assert.equal(v.historyHasMoreRemote, true);
  assert.deepEqual(v.renderedMessages, messages.slice(-100));
  await v.loadMoreHistory(50);
  assert.deepEqual(limits, [100]);
  assert.deepEqual(pages, [[100, 50, 145]]);
  assert.equal(v.historyTotalCount, 245);
  assert.equal(v.historyHasMoreRemote, true);
  assert.equal(tab.historySnapshot.messages.length, 100);
  assert.deepEqual(v.renderedMessages, messages.slice(-150));
  await v.loadMoreHistory(Infinity);
  assert.deepEqual(v.renderedMessages, messages);
  assert.equal(v.historyShownCount, 245);
  assert.deepEqual(limits, [100], "paging must not request all messages through the client cache");
  assert.deepEqual(pages, [[100, 50, 145], [150, 0, 95]]);
});

test("model popup still opens when an AGY tab has no running client (e.g. failed startup)", async () => {
  const { v, tab } = view(null);
  tab.engine = "antigravity";
  v.setModelsCacheForEngine("antigravity", [
    { id: "gemini-4-neon-xhigh", provider: "antigravity", name: "Gemini 4 Neon (XHigh)" },
  ]);
  let renderedModels = null;
  v.renderModelPopup = (_anchor, models) => { renderedModels = models; };
  const anchor = v.chatContainer.createDiv();
  await v.toggleModelPopup(anchor);
  assert.equal(renderedModels?.length, 1);
  assert.equal(renderedModels[0].id, "gemini-4-neon-xhigh");
});

test("AGY effort options exclude off/minimal and reflect per-model xhigh/fixed budgets", () => {
  const { v, tab } = view(null);
  tab.engine = "antigravity";
  tab.piModelMeta = {
    id: "gemini-4-neon-xhigh",
    provider: "antigravity",
    reasoning: true,
    thinkingLevelMap: { off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh" },
  };
  assert.deepEqual(
    v.buildThinkingLevelOptions(tab).options.map((o) => o.id),
    ["low", "medium", "high", "xhigh"]
  );

  tab.piModelMeta = {
    id: "gemini-pro-orchestrator-neon",
    provider: "antigravity",
    reasoning: false,
    thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null },
  };
  const orchResult = v.buildThinkingLevelOptions(tab);
  assert.deepEqual(orchResult.options, []);
  assert.match(orchResult.note, /AGY CLI|fixed reasoning budget/);
  assert.equal(v.getTabEffortDisplayLabel(tab), "Default");

  // Non-reasoning Pi models keep the generic non-configurable note.
  const { v: piView, tab: piTab } = view(null);
  piTab.engine = "pi";
  piTab.piModelMeta = { id: "plain-model", provider: "openai", reasoning: false };
  assert.match(piView.buildThinkingLevelOptions(piTab).note, /does not expose configurable reasoning/);
});

test("exportSessionToVaultNote exports AGY toolCall/toolResult and Antigravity assistant heading", async () => {
  const createdFiles = [];
  const client = {
    engine: "antigravity",
    getMessages: async () => ({
      success: true,
      data: {
        messages: [
          { role: "user", content: [{ type: "text", text: "Check file" }] },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "Inspecting" },
              { type: "toolCall", name: "read_file" },
              { type: "text", text: "Done" },
            ],
          },
          { role: "toolResult", toolName: "read_file", content: "file body" },
        ],
      },
    }),
  };
  const { v } = view(client);
  v.app = {
    vault: {
      create: async (name, content) => {
        createdFiles.push({ name, content });
        return { path: name };
      },
    },
    workspace: { getLeaf: () => ({ openFile: async () => {} }) },
  };
  await v.exportSessionToVaultNote();
  assert.equal(createdFiles.length, 1);
  const md = createdFiles[0].content;
  assert.match(md, /### ✦ Antigravity/);
  assert.match(md, /Tool call `read_file`/);
  assert.match(md, /Tool output `read_file`\n> file body/);
  assert.doesNotMatch(md, /### toolResult/);
});

test("hardSteerMessage uses native clearQueue RPC without restarting Pi process", async () => {
  let aborted = 0;
  let cleared = 0;
  let prompted = [];
  const client = {
    engine: "pi",
    isRunning: () => true,
    abort: async () => { aborted++; return { success: true }; },
    clearQueue: async () => { cleared++; return { success: true, data: { steering: [], followUp: ["old queued"] } }; },
    prompt: async (msg) => { prompted.push(msg); return { success: true }; },
  };
  const { v, tab } = view(client);
  tab.isStreaming = true;
  tab.queueCount = 1;
  tab.followUpCount = 1;
  const queuedEl = v.chatContainer.createDiv();
  v.renderedMessages = [{ el: queuedEl }];
  v.pendingQueuedMessages = [{ rendered: v.renderedMessages[0], rpcMessage: "old queued" }];
  v.updateButtons = () => {};
  v.restartClientAfterHardSteer = () => assert.fail("must not restart Pi when clearQueue succeeds");

  const ok = await v.hardSteerMessage("new direction", { userGoal: "new direction" });
  assert.equal(ok, true);
  assert.equal(aborted, 1);
  assert.equal(cleared, 1);
  assert.deepEqual(prompted, ["new direction"]);
  assert.equal(tab.queueCount, 0);
  assert.equal(v.pendingQueuedMessages.length, 0);
});

test("deriveAgyUsageDeltas keeps pimate-origin multi-turn first observations and post-reset turns", () => {
  const rows = deriveAgyUsageDeltas([
    {
      conversationId: "pimate-conv",
      cwd: "/",
      model: "gemini-4-hydrogen-medium",
      observedAt: 1000,
      numTurns: 2,
      origin: "pimate",
      cumulative: { input: 500, output: 100, thinking: 20, cacheRead: 0, total: 600 },
    },
    {
      conversationId: "pimate-conv",
      cwd: "/",
      model: "gemini-4-hydrogen-medium",
      observedAt: 1200,
      numTurns: 0,
      origin: "pimate",
      cumulative: { input: 0, output: 0, thinking: 0, cacheRead: 0, total: 0 },
    },
    {
      conversationId: "pimate-conv",
      cwd: "/",
      model: "gemini-4-hydrogen-medium",
      observedAt: 1300,
      numTurns: 3,
      origin: "pimate",
      cumulative: { input: 510, output: 100, thinking: 20, cacheRead: 0, total: 610 },
    },
    {
      conversationId: "pimate-conv",
      cwd: "/",
      model: "gemini-4-hydrogen-medium",
      observedAt: 2000,
      numTurns: 4,
      origin: "pimate",
      cumulative: { input: 200, output: 50, thinking: 10, cacheRead: 0, total: 250 },
    },
    {
      conversationId: "resumed-conv",
      cwd: "/",
      model: "gemini-4-hydrogen-medium",
      observedAt: 1500,
      numTurns: 5,
      origin: "resumed",
      cumulative: { input: 4000, output: 400, thinking: 50, cacheRead: 1000, total: 4400 },
    },
  ]);

  assert.equal(rows[0].baseline, false);
  assert.equal(rows[0].delta.total, 600);
  assert.equal(rows[1].baseline, false);
  assert.equal(rows[1].delta.total, 10);
  assert.equal(rows[2].delta.total, 250);
  assert.equal(rows[3].baseline, true);
});

test("switching back to an unchanged AGY tab uses historySnapshot and skips loadMessages", async () => {
  let getMessagesCalls = 0;
  const cachedMessages = [{ role: "user", content: [{ type: "text", text: "cached agy" }] }];
  const agyClient = {
    engine: "antigravity",
    isRunning: () => true,
    getConversationId: () => "11111111-1111-4111-8111-111111111111",
    invalidateHistoryCacheIfStale: () => false,
    getMessages: async () => {
      getMessagesCalls++;
      return { success: true, data: { messages: cachedMessages, totalMessages: 1 } };
    },
    getState: async () => ({ success: true, data: {} }),
    getCommands: async () => ({ success: true, data: { commands: [] } }),
    getSessionStats: async () => ({ success: true, data: {} }),
  };
  const { v, tab: agyTab } = view(agyClient);
  agyTab.engine = "antigravity";
  agyTab.sessionId = "11111111-1111-4111-8111-111111111111";
  agyTab.historySnapshot = {
    client: agyClient,
    sessionId: agyTab.sessionId,
    messages: cachedMessages,
    total: 1,
    complete: true,
    partialHistory: false,
  };
  const otherClient = {
    engine: "pi",
    isRunning: () => true,
    getMessages: async () => ({ success: true, data: { messages: [] } }),
    getEntries: async () => ({ success: false }),
    getState: async () => ({ success: true, data: {} }),
    getCommands: async () => ({ success: true, data: { commands: [] } }),
    getSessionStats: async () => ({ success: true, data: {} }),
  };
  const otherTab = { id: "tab-2", engine: "pi", label: "Pi", client: otherClient, isStreaming: false };
  v.tabs.push(otherTab);
  v.activeTabId = otherTab.id;
  v.client = otherClient;
  Object.assign(v, { forkMessagesByEntryId: new Map(), forkScopeVersion: 0 });
  for (const name of [
    "closeModelPopup", "closeEffortPopup", "saveActiveComposerState",
    "updateEngineDisplay", "restoreComposerState", "renderTabs", "resetActiveRenderState",
    "updateWidget", "renderActiveTabRuntimeStatus", "renderActiveTabSpeed", "updateButtons",
    "renderActiveTabModelAndEffort", "showPendingExtensionRequest", "loadAvailableCommands",
  ]) {
    v[name] = () => {};
  }
  v.ensureTabClient = async () => {};
  v.refreshStateDisplay = async () => {};
  v.refreshForkMessages = async () => {};
  v.persistSessionTabs = async () => {};
  v.renderMessageFromHistory = (msg) => { v.renderedMessages.push(msg); };

  await v.switchToTab(agyTab.id);
  assert.equal(getMessagesCalls, 0);
  assert.deepEqual(v.renderedMessages, cachedMessages);
});

test("switchToTab updates footer model and effort immediately before ensureTabClient resolves", async () => {
  const startGate = deferred();
  const piClient = { engine: "pi", isRunning: () => true };
  const { v, tab: piTab } = view(piClient);
  piTab.engine = "pi";
  piTab.modelProvider = "anthropic";
  piTab.modelId = "claude-sonnet-4-5";
  piTab.thinkingLevel = "medium";

  const agyTab = {
    id: "tab-agy",
    engine: "antigravity",
    label: "AGY",
    client: null,
    isStreaming: false,
    modelProvider: "antigravity",
    modelId: "gemini-4-neon-xhigh",
    thinkingLevel: "xhigh",
  };
  v.tabs.push(agyTab);
  Object.assign(v, { forkMessagesByEntryId: new Map(), forkScopeVersion: 0 });
  const modelLabel = { text: "", title: "", setText(t) { this.text = t; }, setAttribute(k, val) { if (k === "title") this.title = val; } };
  const effortLabel = { text: "", setText(t) { this.text = t; } };
  v.footerModelLabel = modelLabel;
  v.footerEffortCurrent = effortLabel;
  for (const name of [
    "closeModelPopup", "closeEffortPopup", "saveActiveComposerState",
    "updateEngineDisplay", "restoreComposerState", "renderTabs", "resetActiveRenderState",
    "updateWidget", "renderActiveTabRuntimeStatus", "renderActiveTabSpeed", "updateButtons",
    "showPendingExtensionRequest", "loadAvailableCommands", "refreshTopbarQuota",
  ]) {
    v[name] = () => {};
  }
  v.ensureTabClient = () => startGate.promise;

  v.renderActiveTabModelAndEffort();
  assert.equal(modelLabel.title, "anthropic/claude-sonnet-4-5");

  const switching = v.switchToTab(agyTab.id);
  assert.match(modelLabel.title, /antigravity\/gemini-4-neon-xhigh/);
  assert.notEqual(effortLabel.text, "");

  // Even if ensureTabClient fails to create a client, the target tab's model remains displayed.
  startGate.resolve();
  await switching;
  assert.match(modelLabel.title, /antigravity\/gemini-4-neon-xhigh/);
});

test("readLastMessagesFromFile tail-slices files over 2MB and supports full read on demand", async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), "pimate-pi-tail-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sessionPath = join(dir, "session.jsonl");
  const entries = Array.from({ length: 240 }, (_, i) => ({
    type: "message",
    id: `entry-${i}`,
    message: { role: "user", content: [{ type: "text", text: `pi-msg-${i}:` + "x".repeat(12000) }] },
  }));
  await fs.writeFile(sessionPath, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");

  const { v } = view(null);
  const tail = v.readLastMessagesFromFile(sessionPath, 50);
  assert.equal(tail.truncated, true);
  assert.equal(tail.messages.length, 50);
  assert.ok(tail.total < 240);
  assert.equal(tail.messages.at(-1).content[0].text, entries.at(-1).message.content[0].text);

  const full = v.readLastMessagesFromFile(sessionPath, 0, { tailOnly: false });
  assert.equal(full.truncated, false);
  assert.equal(full.total, 240);
  assert.equal(full.messages[0].content[0].text, entries[0].message.content[0].text);
});

test("cold-start Pi switchToTab shows local preview before ensureTabClient resolves", async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), "pimate-pi-preview-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sessionPath = join(dir, "cold-session.jsonl");
  await fs.writeFile(sessionPath, JSON.stringify({
    type: "message",
    id: "e1",
    message: { role: "user", content: [{ type: "text", text: "local preview text" }] },
  }) + "\n");

  const startGate = deferred();
  const piClient = {
    engine: "pi",
    isRunning: () => true,
    getEntries: async () => ({
      success: true,
      data: {
        entries: [{
          type: "message",
          id: "e1",
          message: { role: "user", content: [{ type: "text", text: "authoritative branch text" }] },
        }],
        leafId: "e1",
      },
    }),
    getState: async () => ({ success: true, data: {} }),
    getCommands: async () => ({ success: true, data: { commands: [] } }),
    getSessionStats: async () => ({ success: true, data: {} }),
  };

  const { v, tab } = view(null);
  tab.engine = "pi";
  tab.sessionFile = sessionPath;
  Object.assign(v, { forkMessagesByEntryId: new Map(), forkScopeVersion: 0 });
  for (const name of [
    "closeModelPopup", "closeEffortPopup", "saveActiveComposerState",
    "updateEngineDisplay", "restoreComposerState", "renderTabs", "resetActiveRenderState",
    "updateWidget", "renderActiveTabRuntimeStatus", "renderActiveTabSpeed", "updateButtons",
    "renderActiveTabModelAndEffort", "showPendingExtensionRequest", "loadAvailableCommands",
  ]) {
    v[name] = () => {};
  }
  v.isSessionFileInCurrentWorkspace = () => true;
  v.refreshStateDisplay = async () => {};
  v.refreshForkMessages = async () => {};
  v.persistSessionTabs = async () => {};
  v.ensureTabClient = async (target) => {
    await startGate.promise;
    target.client = piClient;
  };
  v.renderMessageFromHistory = (msg) => { v.renderedMessages.push(msg); };

  const switching = v.switchToTab(tab.id);
  assert.equal(v.renderedMessages.length, 1);
  assert.equal(v.renderedMessages[0].content[0].text, "local preview text");

  startGate.resolve();
  await switching;
  assert.equal(v.renderedMessages.length, 1);
  assert.equal(v.renderedMessages[0].content[0].text, "authoritative branch text");
});

test("parseUsageFile and scanUsageIncremental resume by byte offset and rebuild on truncation", async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), "pimate-usage-inc-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const sessionsDir = join(dir, "sessions");
  const wsDir = join(sessionsDir, "--ws--");
  await fs.mkdir(wsDir, { recursive: true });
  const sessionPath = join(wsDir, "s1.jsonl");
  const cachePath = join(dir, "usage-cache.json");

  const line1 = JSON.stringify({
    type: "message",
    timestamp: "2026-12-07T10:00:00Z",
    message: { role: "assistant", provider: "openai", model: "gpt-5", usage: { input: 100, output: 20, totalTokens: 120 } },
  }) + "\n";
  await fs.writeFile(sessionPath, line1);

  const c1 = scanUsageIncremental(sessionsDir, cachePath);
  const entry1 = c1.perFile["--ws--/s1.jsonl"];
  assert.equal(entry1.records.length, 1);
  assert.equal(entry1.processedBytes, Buffer.byteLength(line1));

  // Append an incomplete line without trailing newline: must not parse yet.
  const partialLine = JSON.stringify({
    type: "message",
    timestamp: "2026-12-07T10:01:00Z",
    message: { role: "assistant", provider: "openai", model: "gpt-5", usage: { input: 50, output: 10, totalTokens: 60 } },
  });
  await fs.appendFile(sessionPath, partialLine);
  const c2 = scanUsageIncremental(sessionsDir, cachePath);
  const entry2 = c2.perFile["--ws--/s1.jsonl"];
  assert.equal(entry2.records.length, 1);
  assert.equal(entry2.processedBytes, Buffer.byteLength(line1));

  // Complete the line with newline: resumes from processedBytes and appends the new record.
  await fs.appendFile(sessionPath, "\n");
  const c3 = scanUsageIncremental(sessionsDir, cachePath);
  const entry3 = c3.perFile["--ws--/s1.jsonl"];
  assert.equal(entry3.records.length, 2);
  assert.equal(entry3.records[1][7], 60);

  // Truncate/overwrite file: rebuilds from offset 0.
  const lineShort = JSON.stringify({
    type: "message",
    timestamp: "2026-12-07T10:02:00Z",
    message: { role: "assistant", provider: "openai", model: "gpt-5", usage: { input: 10, output: 5, totalTokens: 15 } },
  }) + "\n";
  await fs.writeFile(sessionPath, lineShort);
  const stShort = await fs.stat(sessionPath);
  const rebuilt = parseUsageFile(sessionPath, entry3, { size: stShort.size, mtimeMs: stShort.mtimeMs });
  assert.equal(rebuilt.records.length, 1);
  assert.equal(rebuilt.records[0][7], 15);
});

test("linear Pi loadMessages caps historySnapshot, releases activeBranchHistory, and compacts toolResult", async () => {
  const bigToolText = "T".repeat(12_000);
  const entries = Array.from({ length: 140 }, (_, i) => ({
    type: "message",
    id: `e-${i}`,
    parentId: i > 0 ? `e-${i - 1}` : null,
    message: i === 139
      ? { role: "toolResult", toolName: "bash", content: [{ type: "text", text: bigToolText }, { type: "image", data: "base64..." }] }
      : { role: "user", content: [{ type: "text", text: `u-${i}` }] },
  }));
  const client = {
    engine: "pi",
    getEntries: async () => ({ success: true, data: { entries, leafId: "e-139" } }),
  };
  const { v, tab } = view(client);
  tab.sessionFile = "linear-session.jsonl";
  tab.requiresBranchHistoryRpc = false;
  v.plugin.settings.maxHistoryDisplay = 50;
  v.renderMessageFromHistory = (msg) => { v.renderedMessages.push(msg); };

  await v.loadMessages({ forceRpc: true });
  assert.equal(v.historyTotalCount, 140);
  assert.equal(v.historyShownCount, 50);
  assert.equal(v.activeBranchHistory, null, "linear file-backed Pi session releases full branch array");
  assert.equal(tab.historySnapshot.messages.length, 50, "snapshot retains only display window");
  const lastMsg = v.renderedMessages.at(-1);
  assert.equal(lastMsg.role, "toolResult");
  assert.ok(lastMsg.content[0].text.length < 8_100);
  assert.equal(lastMsg.content[1].type, "text");
});

test("clearChatContainer and renderMarkdownWithCursor unload superseded Markdown Components", async () => {
  const renderCalls = [];
  const prevRender = markdownRender;
  markdownRender = async (_app, _md, _el, _src, comp) => { renderCalls.push(comp); };
  try {
    const { v } = view(null);
    const owner = v.chatContainer.createDiv();
    const secondOwner = v.chatContainer.createDiv();
    const comp1 = v.getChatRenderComponent(owner);
    const second = v.getChatRenderComponent(secondOwner);
    assert.equal(comp1.loaded, true);
    assert.equal(comp1.unloaded, false);

    v.removeRenderedMessage({ el: owner });
    assert.equal(comp1.unloaded, true);
    assert.equal(second.unloaded, false);
    v.clearChatContainer();
    assert.equal(second.unloaded, true);
    const comp2 = v.getChatRenderComponent(v.chatContainer.createDiv());
    assert.notEqual(comp2, comp1);

    const target = v.chatContainer.createDiv();
    v.renderMarkdownWithCursor("hello", target);
    const preview1 = renderCalls.at(-1);
    assert.equal(preview1.loaded, true);
    assert.equal(preview1.unloaded, false);

    v.renderMarkdownWithCursor("hello world", target);
    assert.equal(preview1.unloaded, true);
  } finally {
    markdownRender = prevRender;
  }
});

test("linear Pi >256KB session skips get_entries RPC while branched session falls back to get_entries", async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), "pimate-linear-fast-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const linearPath = join(dir, "linear.jsonl");
  const linearEntries = [
    { type: "session", id: "sess-1", timestamp: "2026-12-07T00:00:00Z" },
    ...Array.from({ length: 40 }, (_, i) => ({
      type: "message",
      id: `m-${i}`,
      parentId: i === 0 ? null : `m-${i - 1}`,
      message: { role: "user", content: [{ type: "text", text: `linear-${i}:` + "a".repeat(8000) }] },
    })),
  ];
  await fs.writeFile(linearPath, linearEntries.map((e) => JSON.stringify(e)).join("\n") + "\n");

  let getEntriesCalls = 0;
  const linearClient = {
    engine: "pi",
    getEntries: async () => {
      getEntriesCalls++;
      return { success: true, data: { entries: [], leafId: null } };
    },
  };
  const { v: v1, tab: t1 } = view(linearClient);
  t1.sessionFile = linearPath;
  t1.requiresBranchHistoryRpc = false;
  v1.plugin.settings.maxHistoryDisplay = 10;
  v1.renderMessageFromHistory = (msg) => { v1.renderedMessages.push(msg); };

  await v1.loadMessages({ forceRpc: true });
  assert.equal(getEntriesCalls, 0, "linear >256KB Pi file must skip get_entries RPC");
  assert.equal(v1.historyTotalCount, 40);
  assert.equal(v1.historyShownCount, 10);
  assert.equal(v1.renderedMessages.at(-1).entryId, "m-39");

  // Branched file: m-5 forks off m-2 instead of m-4 -> must fall back to get_entries
  const branchedPath = join(dir, "branched.jsonl");
  const branchedEntries = [
    { type: "session", id: "sess-2", timestamp: "2026-12-07T00:00:00Z" },
    ...Array.from({ length: 40 }, (_, i) => ({
      type: "message",
      id: `b-${i}`,
      parentId: i === 0 ? null : i === 5 ? "b-2" : `b-${i - 1}`,
      message: { role: "user", content: [{ type: "text", text: `branched-${i}:` + "b".repeat(8000) }] },
    })),
  ];
  await fs.writeFile(branchedPath, branchedEntries.map((e) => JSON.stringify(e)).join("\n") + "\n");

  let branchRpcCalls = 0;
  const branchClient = {
    engine: "pi",
    getEntries: async () => {
      branchRpcCalls++;
      return {
        success: true,
        data: { entries: branchedEntries.slice(1, 7), leafId: "b-5" },
      };
    },
  };
  const { v: v2, tab: t2 } = view(branchClient);
  t2.sessionFile = branchedPath;
  t2.requiresBranchHistoryRpc = false;
  v2.plugin.settings.maxHistoryDisplay = 10;
  v2.renderMessageFromHistory = (msg) => { v2.renderedMessages.push(msg); };

  await v2.loadMessages({ forceRpc: true });
  assert.equal(branchRpcCalls, 1, "branched Pi file must fall back to get_entries");
  assert.equal(v2.renderedMessages.at(-1).entryId, "b-5");
});

test("Pi stops smart review on failure or cancellation, but permits a recovered turn", () => {
  for (const outcome of ["failure", "cancelled", "success"]) {
    const { v, tab } = view({ engine: "pi" });
    tab.smartReviewOriginalGoal = "current goal";
    v.recordTabRuntimeState(tab, { type: "agent_start" });
    v.recordTabRuntimeState(tab, { type: "message_end",
      message: { role: "assistant", stopReason: "error", errorMessage: "ETIMEDOUT" } });
    v.recordTabRuntimeState(tab, { type: "auto_retry_end", success: outcome === "success",
      finalError: outcome === "cancelled" ? "Retry cancelled" : undefined });
    v.recordTabRuntimeState(tab, { type: "agent_settled" });
    assert.equal(tab.smartReviewOriginalGoal, outcome === "success" ? "current goal" : null);
    assert.equal(tab.activityNotice, outcome === "failure" ? "error" : undefined);
    assert.equal(Boolean(tab.piFailure), outcome === "failure");
  }
});

test("Pi keeps piFailure status and unpersisted error card across status refresh and history reload", async () => {
  let statusText = "";
  const { v, tab } = view({
    engine: "pi",
    getMessages: async () => ({ success: true, data: { messages: [{ role: "user", content: "hi" }] } }),
  });
  v.setStatus = (text) => { statusText = text; };
  v.addMessage = (role) => {
    const patch = (el) => {
      const origCreateDiv = el.createDiv.bind(el);
      const wrap = (opts) => {
        const child = patch(origCreateDiv(opts));
        if (typeof opts?.text === "string") child.textContent = opts.text;
        return child;
      };
      el.createDiv = wrap;
      el.createEl = (_tag, opts) => wrap(opts);
      el.createSpan = wrap;
      return el;
    };
    const contentEl = patch(v.chatContainer.createDiv());
    const msg = { role, contentEl, el: v.chatContainer.createDiv() };
    v.renderedMessages.push(msg);
    return msg;
  };
  tab.piFailure = "⚠️ Pi connection timed out. Check your network and proxy.";

  v.renderActiveTabRuntimeStatus();
  assert.equal(statusText, tab.piFailure);

  // Also test without replace:true (e.g. switching back to a background tab whose first turn failed).
  await v.loadMessages();
  assert.equal(v.renderedMessages.length, 2);
  const errorBlock = v.renderedMessages[1].contentEl.children[0];
  assert.match(errorBlock.children[0].textContent, /connection timed out/);
  assert.equal(errorBlock.children.length, 3); // span + retry button + feedback status

  // Fork / Clone / session rebind clears stale failure state from the previous branch.
  tab.activityNotice = "error";
  v.forkMessagesByEntryId = new Map();
  v.forkScopeVersion = 0;
  v.refreshStateDisplay = async () => {};
  v.persistSessionTabs = async () => {};
  v.loadMessages = async () => {};
  v.refreshForkMessages = async () => {};
  await v.reloadAfterSessionRebind();
  assert.equal(tab.piFailure, undefined);
  assert.equal(tab.activityNotice, undefined);
  assert.equal(statusText, "✅ Ready");
});

test("Orchestrator config keeps explicit default tab isolated and aborts mutation when streaming", async () => {
  const { v, tab } = view(null);
  tab.engine = "antigravity";
  tab.modelId = "gemini-pro-orchestrator-neon";
  tab.agyOrchestrator = {};
  v.plugin.settings.agyOrchestratorPlannerEffort = "medium";
  v.plugin.settings.agyOrchestratorExecutorModel = "gemini-helium";
  v.plugin.settings.agyOrchestratorExecutorEffort = "high";
  v.plugin.settings.saveSettings = async () => {};
  v.plugin.saveSettings = async () => {};
  v.persistSessionTabs = async () => {};
  v.renderActiveTabModelAndEffort = () => {};

  // Explicit empty {} on tab must NOT inherit global Helium setting.
  assert.deepEqual(v.getEffectiveAgyOrchestratorConfig(tab), {});
  // Uninitialized undefined DOES inherit global default.
  assert.deepEqual(
    v.getEffectiveAgyOrchestratorConfig({ ...tab, agyOrchestrator: undefined }),
    { plannerEffort: "medium", executorModel: "gemini-helium", executorEffort: "high" }
  );

  // While streaming, updateActiveTabAgyOrchestratorConfig must not mutate tab or settings.
  tab.isStreaming = true;
  await v.updateActiveTabAgyOrchestratorConfig({ executorModel: "gemini-4-neon", executorEffort: "low" });
  assert.deepEqual(tab.agyOrchestrator, {});
  assert.equal(v.plugin.settings.agyOrchestratorExecutorModel, "gemini-helium");
});
