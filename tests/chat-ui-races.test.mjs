import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EventEmitter, getEventListeners } from "node:events";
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
  FileSystemAdapter: class {}, TFile: class {},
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
  ownerDocument = Object.assign(new EventTarget(), { createElement: () => new Element() });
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
    closingTabClients: new Map(), deletingPiSessions: new Set(), resumeSessionPreviewCache: new Map(),
    viewClosed: false, tabSwitchSeq: 0, historyLoadSeq: 0, streamRenderVersions: new WeakMap(),
    modelPopupSeq: 0, effortPopupSeq: 0, effortPopupPending: false,
    plugin: { settings: { language: "en", maxHistoryDisplay: 0, streamingRenderMode: "auto" } },
    renderedMessages: [], chatContainer: new Element(), renderTimeout: null, lastRenderTime: 0 });
  v.chatContainer.connected = true;
  v.captureBottomFollow = () => () => {};
  v.getAgyConversationWorkspaceStatus = () => "current";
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

test("inline edit preview preserves manual whitespace and cannot cross tabs during generation or review", async t => {
  const open = TestModal.prototype.open;
  t.after(() => { TestModal.prototype.open = open; });
  for (const stage of ["busy", "instruction", "generating", "review", "unchanged", "delete"]) {
    const client = fakeClient();
    const { v, tab } = view(client);
    const applied = [];
    let sends = 0, reviews = 0;
    tab.isStreaming = stage === "busy";
    v.addSystemMessage = () => {};
    client.promptAndWait = async () => {
      sends++;
      if (stage === "generating") v.tabSwitchSeq++;
      return { success: true, data: { text: "  original whitespace\n" } };
    };
    TestModal.prototype.open = function () {
      if (this.original === undefined) {
        if (stage === "instruction") v.tabSwitchSeq++;
        this.done("rewrite");
      } else {
        reviews++;
        if (stage === "review") v.tabSwitchSeq++;
        const large = this.computeSimpleDiff("a\n".repeat(6000), "b\n".repeat(6000));
        assert.equal(large.length, 2);
        assert.equal(this.replacement, "  original whitespace\n");
        this.done({ action: "apply", replacement: stage === "delete" ? "" : "  final  \n" });
      }
    };
    await v.inlineEditSelection("original", text => applied.push(text));
    assert.equal(sends, ["busy", "instruction"].includes(stage) ? 0 : 1);
    assert.equal(reviews, ["review", "unchanged", "delete"].includes(stage) ? 1 : 0);
    assert.deepEqual(applied, stage === "unchanged" ? ["  final  \n"] : stage === "delete" ? [""] : []);
  }
});

test("inserting an assistant response refuses a changed editor selection or a different note", async () => {
  for (const change of ["cursor", "selection", "note", "none"]) {
    const client = fakeClient();
    const { v } = view(client);
    const applied = [];
    let selection = "selected", ch = 3;
    const editor = {
      getSelection: () => selection, getCursor: () => ({ line: 0, ch }),
      replaceSelection: text => applied.push(text),
    };
    let active = { editor, file: {} };
    v.app = { workspace: { getActiveViewOfType: () => active } };
    client.getLastAssistantText = async () => {
      if (change === "cursor") ch++;
      if (change === "selection") selection = "new text";
      if (change === "note") active = { editor, file: {} };
      return { success: true, data: { text: "reply" } };
    };
    await v.insertLastAssistantIntoActiveNote();
    assert.deepEqual(applied, change === "none" ? ["reply"] : []);
  }
});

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

function composerView(client) {
  const { v, tab } = engineSwitchView(client);
  Object.assign(v.inputEl, {
    setCssProps() {}, toggleClass() {}, setAttribute() {}, focus() {},
  });
  v.plugin.settings.autoNameSessions = false;
  v.resizeInputEl = () => {};
  v.pendingQueuedMessages = [];
  const other = { id: "two", client: fakeClient(), engine: "pi", draft: "Second draft", isStreaming: false };
  v.tabs.push(other);
  const switchToOther = () => {
    v.saveActiveComposerState();
    v.tabSwitchSeq++;
    v.activeTabId = other.id;
    v.client = other.client;
    v.restoreComposerState(other);
  };
  return { v, tab, other, switchToOther };
}

const testImage = { id: "img", type: "image", label: "test", value: "YQ==", mimeType: "image/png" };

test("composer never reads a different tab's draft after delayed AGY or DSH reconnect", async () => {
  for (const engine of ["antigravity", "dsh"]) {
    const gate = deferred(), client = fakeClient(gate), sent = [];
    client.engine = engine;
    client.prompt = async msg => { sent.push(msg); return { success: true }; };
    const { v, tab, other, switchToOther } = composerView(client);
    const sending = v.sendMessage();
    switchToOther();
    gate.resolve();
    await sending;
    assert.deepEqual(sent, []);
    assert.equal(v.client, other.client);
    assert.equal(v.inputEl.value, "Second draft");
    assert.equal(tab.draft, "First draft");
  }
});

test("composer waits for session restore and cancels a stale send if the draft changes", async () => {
  const gate = deferred(), client = fakeClient(), sent = [];
  client.running = true;
  client.prompt = async msg => { sent.push(msg); return { success: true }; };
  const { v, tab } = composerView(client);
  v.tabStarts.set(tab, gate.promise);
  const sending = v.sendMessage();
  v.inputEl.value = "Edited draft";
  gate.resolve();
  await sending;
  assert.deepEqual(sent, []);
  assert.equal(v.inputEl.value, "Edited draft");
});

test("a disconnected Pi tab restores its exact file once before sending, even on double Enter", async () => {
  for (const move of [false, true]) {
    const { v, tab, client, gate, calls, switchToOther } = resumeView();
    client.running = false;
    const next = fakeClient();
    next.switchSession = async file => { calls.push(file); return gate.promise; };
    next.prompt = async message => { calls.push(message); return { success: true }; };
    v.createClient = () => next;
    const attempts = [v.sendMessage(), v.sendMessage()];
    await tick();
    assert.deepEqual(calls, ["original.jsonl"]);
    if (move) switchToOther();
    gate.resolve({ success: true });
    await Promise.all(attempts);
    assert.equal(client.destroys, 1);
    assert.equal(tab.client, next);
    assert.deepEqual(calls, move ? ["original.jsonl"] : ["original.jsonl", "First draft"]);
    assert.equal(v.inputEl.value, move ? "Second draft" : "");
  }
});

test("failed Pi reconnect leaves the draft and old binding intact for the next manual send", async () => {
  const { v, tab, client, calls } = resumeView();
  client.running = false;
  v.createClient = () => {
    const next = fakeClient();
    next.switchSession = async file => { calls.push(file); return { success: calls.length > 1 }; };
    next.prompt = async message => { calls.push(message); return { success: true }; };
    return next;
  };
  await v.sendMessage();
  assert.equal(v.inputEl.value, "First draft");
  assert.equal(tab.sessionFile, "original.jsonl");
  await v.sendMessage();
  assert.deepEqual(calls, ["original.jsonl", "original.jsonl", "First draft"]);
});

test("Pi reconnect revalidates the file after launch and does not send after a provider change", async () => {
  for (const kind of ["moved", "provider", "edit"]) {
    const { v, tab, client, gate, calls } = resumeView();
    client.running = false;
    tab.modelProvider = "requested";
    tab.piHasMessages = true;
    let accessible = true;
    v.isSessionFileInCurrentWorkspace = () => accessible;
    const replacement = fakeClient(gate);
    replacement.switchSession = async file => { calls.push(file); return { success: true }; };
    replacement.prompt = async () => { calls.push("sent"); return { success: true }; };
    v.createClient = () => replacement;
    v.applyTabRuntimePreferences = async () => {
      if (kind === "provider") tab.modelProvider = "different";
    };
    const send = v.sendMessage();
    await tick();
    if (kind === "moved") accessible = false;
    if (kind === "edit") v.inputEl.value = "New draft";
    gate.resolve();
    await send;
    assert.deepEqual(calls, kind === "moved" ? [] : ["original.jsonl"]);
    assert.equal(v.inputEl.value, kind === "edit" ? "New draft" : "First draft");
    assert.equal(v.client, kind === "moved" ? null : replacement);
  }
});

test("an unusable Pi session can never redirect a pending send to a new conversation", async () => {
  for (const kind of ["lost-file", "never-saved", "different-after-start", "legacy-same-file-new-id"]) {
    const { v, tab, client, gate, calls } = resumeView();
    client.running = false;
    if (kind === "different-after-start" || kind === "legacy-same-file-new-id") {
      v.tabStarts.set(tab, gate.promise);
    } else {
      v.isSessionFileInCurrentWorkspace = () => false;
      if (kind === "never-saved") {
        v.recordTabRuntimeState(tab, { type: "message_start", message: { role: "user" } });
        tab.sessionFile = undefined;
      }
    }
    let created = 0;
    v.createClient = () => { created++; return fakeClient(); };
    const send = v.sendMessage();
    if (kind === "different-after-start" || kind === "legacy-same-file-new-id") {
      client.running = true;
      if (kind === "different-after-start") tab.sessionFile = "other.jsonl";
      else {
        tab.sessionId = "new-at-the-same-path";
        tab.piHasMessages = false;
      }
      gate.resolve();
    }
    await send;
    assert.deepEqual(calls, []);
    assert.equal(created, 0);
    assert.equal(v.inputEl.value, "First draft");
  }
});

test("returning to a saved Pi tab never sends to an empty or replaced session at the same path", async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), "pimate-pi-binding-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const vault = "/example/work";
  const sessions = join(dir, "sessions", "--example-work--");
  await fs.mkdir(sessions, { recursive: true });
  for (const kind of ["missing", "truncated", "replaced", "original", "new"]) {
    const { v, tab } = composerView(null);
    v.tabs = [tab];
    v.app = { vault: { adapter: { getBasePath: () => vault } } };
    const path = join(sessions, kind + ".jsonl");
    if (kind === "truncated") await fs.writeFile(path, "");
    if (kind === "original" || kind === "replaced") {
      await fs.writeFile(path, JSON.stringify({ type: "session", id: kind, cwd: vault }) + "\n");
    }
    Object.assign(tab, { sessionFile: path, sessionId: "original", piHasMessages: kind !== "new" });
    await v.persistSessionTabs();
    v.switchToTab = async () => {};
    await v.restoreOrCreateInitialTab();
    const calls = [], next = fakeClient();
    v.createClient = () => next;
    next.switchSession = async () => { calls.push("restore"); return { success: true }; };
    next.prompt = async () => { calls.push("sent"); return { success: true }; };
    const ready = v.ensureTabClient(v.activeTab);
    await Promise.all([ready, v.sendMessage()]);
    const valid = kind === "original" || kind === "new";
    assert.deepEqual(calls, valid ? ["restore", "sent"] : [], kind);
    assert.equal(v.inputEl.value, valid ? "" : "First draft");
    assert.equal(v.activeTab.sessionFile, path);
  }
});

test("a successful Pi switch RPC with the wrong native session cannot receive the pending draft", async () => {
  const { v, tab, client, calls } = resumeView();
  client.running = false;
  tab.piHasMessages = true;
  const next = fakeClient();
  next.switchSession = async file => { calls.push(file); return { success: true }; };
  next.getState = async () => ({ success: true, data: {
    sessionFile: "original.jsonl", sessionId: "different", messageCount: 0,
  } });
  next.prompt = async () => { calls.push("sent"); return { success: true }; };
  v.createClient = () => next;
  delete v.applyTabRuntimePreferences;
  await v.sendMessage();
  assert.deepEqual(calls, ["original.jsonl"]);
  assert.equal(v.inputEl.value, "First draft");
  assert.equal(tab.sessionId, "original");
  assert.equal(tab.client, null);
  assert.equal(next.destroys, 1);
});

test("an out-of-scope Pi binding cannot keep its old running client after a tab change", async () => {
  const { v, tab, client } = resumeView();
  const next = fakeClient();
  v.isSessionFileInCurrentWorkspace = () => false;
  v.createClient = () => next;
  tab.historySnapshot = { client, messages: ["wrong workspace"] };
  await v.ensureTabClient(tab, { requireSessionRestore: true });
  assert.equal(tab.client, next);
  assert.equal(client.destroys, 1);
  assert.equal(tab.sessionFile, undefined);
  assert.equal(tab.historySnapshot, undefined);
  assert.equal(tab.label, "");
});

test("failed startup detaches the old client before its close and event callbacks", async () => {
  const { v, tab } = view();
  const bad = fakeClient();
  bad.start = async () => { throw new Error("broken"); };
  bad.destroy = async () => { bad.emit("event", { type: "agent_start" }); bad.emit("close"); };
  v.createClient = () => bad;
  const statuses = [];
  v.setStatus = status => statuses.push(status);
  v.recordTabRuntimeState = () => statuses.push("late event");
  v.handleEvent = () => {};
  await assert.rejects(v.ensureTabClient(tab, { requireSessionRestore: true }), /broken/);
  assert.match(statuses.at(-1), /broken/);
  assert.equal(tab.client, null);
});

test("a persisted active session survives a reduced tab limit", async () => {
  const { v } = view();
  Object.assign(v.plugin.settings, { activeTabIndex: 3, maxTabs: 2,
    sessionTabs: ["one", "two", "three", "four"].map(label => ({ label, engine: "pi" })) });
  v.switchToTab = async () => {};
  await v.restoreOrCreateInitialTab();
  assert.equal(v.activeTab.label, "four");
  assert.equal(v.tabs.length, 2);
  assert.equal(v.tabs[0].label, "one");
});

test("AGY disable leaves busy work alone, blocks new input and changes engine after settlement", async () => {
  for (const enableAgain of [false, true]) {
    const client = fakeClient();
    client.engine = "antigravity"; client.running = true;
    const { v, tab } = composerView(client);
    let sent = 0;
    v.addOptimisticQueuedMessage = () => ({});
    client.prompt = async () => { sent++; return { success: true }; };
    v.createClient = () => fakeClient();
    v.plugin.settings.enableAntigravity = false;
    tab.isStreaming = true;
    v.refreshEngineVisibility();
    await v.sendMessage();
    assert.equal(sent, 0);
    assert.equal(v.inputEl.value, "First draft");
    assert.equal(client.destroys, 0);
    assert.equal(tab.engine, "antigravity");
    if (enableAgain) {
      v.plugin.settings.enableAntigravity = true;
      v.refreshEngineVisibility();
    }
    tab.isStreaming = false;
    v.scheduleTabTrim();
    await tick();
    assert.equal(tab.engine, enableAgain ? "antigravity" : "pi");
    assert.equal(client.destroys, enableAgain ? 0 : 1);
    assert.equal(v.inputEl.value, "First draft");
  }
});

test("Bash execution status comes from the process result and preserves RPC errors", async () => {
  for (const [result, expected, success] of [
    [{ success: true, data: { exitCode: 0, output: "done" } }, /done/, true],
    [{ success: true, data: { exitCode: 2, output: "failure" } }, /failure[\s\S]*2/, false],
    [{ success: true, data: { cancelled: true, output: "" } }, /cancel/i, false],
    [{ success: false, error: "RPC error" }, /RPC error/, false],
  ]) {
    const { v } = view({ engine: "pi", bash: async () => result });
    const header = new Element(), output = new Element(), close = new Element();
    const tool = { createDiv: cls => cls.includes("header") ? header : output,
      querySelector: () => close };
    v.addMessage = () => ({ contentEl: { createDiv: () => tool } });
    await v.runBashMode("!example");
    assert.equal(close.textContent, success ? "✓" : "×");
    assert.match(output.textContent, expected);
    assert.equal(output.classList.contains("pi-agent-tool-error"), !success);
  }
});

test("pending credential edit or startup cannot send an inline edit through the old client", async t => {
  const open = TestModal.prototype.open;
  t.after(() => { TestModal.prototype.open = open; });
  let opened = 0;
  TestModal.prototype.open = function () { opened++; this.done(null); };
  const client = fakeClient();
  const { v, tab } = view(client);
  tab.piCredentialsDirty = true;
  await v.inlineEditSelection("passage", () => {});
  tab.piCredentialsDirty = false;
  v.tabStarts.set(tab, Promise.resolve());
  await v.inlineEditSelection("passage", () => {});
  assert.equal(opened, 0);
});

test("composer saves AGY images once and never clears a later draft", async () => {
  const gate = deferred(), client = fakeClient(), sent = [];
  client.engine = "antigravity";
  client.running = true;
  client.prompt = async msg => { sent.push(msg); return { success: true }; };
  const { v } = composerView(client);
  v.addContextItem(testImage);
  let saved = 0;
  v.persistAgyImageAttachments = async () => { saved++; return gate.promise; };
  const first = v.sendMessage(), second = v.sendMessage();
  v.inputEl.value = "Edited while saving";
  gate.resolve(["img.png"]);
  await Promise.all([first, second]);
  assert.equal(saved, 1);
  assert.deepEqual(sent, []);
  assert.equal(v.inputEl.value, "Edited while saving");
  assert.deepEqual(v.contextItems, [testImage]);
});

test("composer restores rejected input and attachments only if no newer draft exists", async () => {
  for (const next of ["", "newer"]) {
    const gate = deferred(), client = fakeClient();
    client.running = true;
    client.prompt = async () => gate.promise;
    const { v, tab, switchToOther } = composerView(client);
    v.addContextItem(testImage);
    const sending = v.sendMessage();
    assert.equal(v.inputEl.value, "");
    v.inputEl.value = next;
    switchToOther();
    gate.resolve({ success: false, error: "rejected" });
    await sending;
    assert.equal(v.inputEl.value, "Second draft");
    assert.equal(tab.draft, next || "First draft");
    assert.deepEqual(tab.contextItems, next ? [] : [testImage]);
    assert.deepEqual(tab.pendingUserImages, []);
  }
});

test("composer captures all clipboard files synchronously and finishes on the original tab", async () => {
  const { v, tab, switchToOther } = composerView(fakeClient());
  const gate = deferred();
  let open = true;
  const items = ["1", "2"].map(name => ({
    type: "image/png", getAsFile: () => open ? { name, type: "image/png" } : null,
  }));
  v.readFileAsDataUrl = async file => { await gate.promise; return "data:image/png;base64," + file.name; };
  const paste = v.handlePaste({ clipboardData: { items }, preventDefault() {} });
  open = false;
  switchToOther();
  assert.equal(v.canRemoveIdleTab({ ...tab, draft: "" }), false);
  gate.resolve();
  await paste;
  assert.deepEqual(v.contextItems, []);
  assert.deepEqual(tab.contextItems.map(item => item.label), ["1", "2"]);
});

test("composer parses dropped percent signs and escaped separators without double decoding", () => {
  const { v } = view();
  const paths = ["100%.md", "A&B.md", "literal%20space.md"];
  v.app = { vault: { getName: () => "test", getAbstractFileByPath: path => paths.includes(path) ? new obsidian.TFile() : null } };
  assert.deepEqual(v.extractVaultPaths(["100%.md", "%invalid",
    "obsidian://open?vault=test&file=A%26B.md", "obsidian://open?file=literal%2520space.md"].join("\n")), paths);
});

test("dragging a different vault URI does not attach an unrelated local file with the same name", () => {
  const { v } = view();
  v.app = { vault: { getName: () => "Current", getAbstractFileByPath: () => new obsidian.TFile() } };
  assert.deepEqual(v.extractVaultPaths("obsidian://open?vault=Other&file=report.md"), []);
  assert.deepEqual(v.extractVaultPaths("obsidian://open?vault=Current&file=report.md"), ["report.md"]);
  assert.deepEqual(v.extractVaultPaths("../../outside.md\n.obsidian/settings.json"), []);
});

test("a command with attached context never becomes an ordinary model prompt or loses the attachment", async () => {
  for (const command of ["!echo hello", "/stats"]) {
    const { v, calls, client } = resumeView();
    client.getSessionStats = async () => ({ success: true, data: {} });
    v.inputEl.value = command;
    const context = { id: "linked", type: "file", value: "linked.md", label: "linked" };
    v.addContextItem(context);
    v.addContextItem(testImage);
    v.runBashMode = () => assert.fail("ambiguous command must not be executed");
    await v.sendMessage();
    assert.deepEqual(calls, []);
    assert.deepEqual(v.contextItems, [context, testImage]);
    if (command.startsWith("!")) assert.equal(v.inputEl.value, command);
  }
});

test("new session detaches old startup and cannot wipe another tab during slow teardown", async () => {
  const stopping = deferred(), client = fakeClient();
  client.destroy = async () => stopping.promise;
  const { v, tab, other, switchToOther } = composerView(client);
  tab.sessionFile = "old.jsonl";
  v.createClient = () => fakeClient();
  const reset = v.newSession();
  switchToOther();
  stopping.resolve();
  await reset;
  assert.equal(v.client, other.client);
  assert.equal(v.inputEl.value, "Second draft");
  assert.equal(v.tabs[0].sessionFile, undefined);
  assert.ok(!v.tabs[0].draft);
  assert.ok(v.tabs[0].client?.isRunning());
});

test("a late automatic title cannot rename the next conversation in a reused slot", async () => {
  const { v, tab } = composerView(fakeClient());
  const requests = [], oldTitle = deferred();
  v.plugin.settings.autoNameSessions = true;
  v.generateTitleWithLLM = async seed => {
    requests.push(seed);
    return seed === "First" ? oldTitle.promise : "Second title";
  };
  v.createClient = () => fakeClient();
  v.maybeTitleTab(tab, "First");
  await v.newSession();
  v.activeTab.sessionFile = "/test/sessions/second.jsonl";
  v.maybeTitleTab(v.activeTab, "Second");
  oldTitle.resolve("Wrong title");
  await tick();
  assert.deepEqual(requests, ["First", "Second"]);
  assert.equal(v.getSessionTitle(v.activeTab.sessionFile), "Second title");
  assert.equal(tab.label || "", "");
});

function resumeView(engine = "pi") {
  const gate = deferred(), client = fakeClient();
  client.engine = engine;
  client.running = true;
  const calls = [];
  client.prompt = async () => { calls.push("sent"); return { success: true }; };
  client.switchSession = async id => { calls.push(id); return gate.promise; };
  client.getState = async () => ({ success: true, data: {} });
  client.getMessages = async () => ({ success: true, data: { messages: [] } });
  const state = composerView(client);
  const { v, tab } = state;
  tab.sessionFile = engine === "pi" ? "original.jsonl" : undefined;
  tab.sessionId = "original";
  tab.label = "Original";
  v.readLastMessagesFromFile = () => ({ messages: [], total: 0 });
  v.isSessionFileInCurrentWorkspace = () => true;
  v.getAgyConversationWorkspaceStatus = () => "current";
  v.refreshForkMessages = async () => true;
  v.loadMessages = async () => {};
  return { ...state, client, gate, calls };
}

test("Pi resume commits the native session to its own tab even after navigating away", async () => {
  const { v, tab, gate, calls, switchToOther, other } = resumeView();
  const operation = v.openResumeSession({ path: "second.jsonl", label: "Second" });
  await tick();
  await v.sendMessage();
  switchToOther();
  gate.resolve({ success: true });
  await operation;
  assert.deepEqual(calls, ["second.jsonl"]);
  assert.equal(tab.sessionFile, "second.jsonl");
  assert.equal(v.plugin.settings.sessionTabs[0].sessionFile, "second.jsonl");
  assert.equal(v.client, other.client);
  assert.equal(v.inputEl.value, "Second draft");
  assert.equal(tab.draft, "First draft");
});

test("Pi resume rejects overlapping restores, busy sessions and other workspaces", async () => {
  const { v, gate, calls, tab } = resumeView();
  const session = { path: "next.jsonl", label: "Next" };
  tab.isStreaming = true;
  const busy = v.openResumeSession(session);
  tab.isStreaming = false;
  v.isSessionFileInCurrentWorkspace = path => path !== "outside.jsonl";
  const foreign = v.openResumeSession({ path: "outside.jsonl", label: "Wrong" });
  const first = v.openResumeSession(session);
  const another = v.openResumeSession({ path: "other.jsonl", label: "Other" });
  gate.resolve({ success: true });
  await Promise.all([busy, foreign, first, another]);
  assert.deepEqual(calls, ["next.jsonl"]);
  assert.equal(tab.sessionFile, "next.jsonl");
});

test("AGY resume failure after navigation keeps the previous session and label", async t => {
  const { v, tab, gate, switchToOther, other } = resumeView("antigravity");
  t.mock.method(AgyAgentClient, "conversationExists", () => true);
  t.mock.method(AgyAgentClient, "readTranscriptSnapshot", () => ({ messages: [], hasMore: false }));
  const restoring = v.openResumeSession({ engine: "antigravity", conversationId: "new", label: "New" });
  await tick();
  switchToOther();
  gate.resolve({ success: false, error: "refused" });
  await restoring;
  assert.equal(tab.sessionId, "original");
  assert.equal(tab.label, "Original");
  assert.equal(v.client, other.client);
});

test("a delayed fork can update its old session without writing into the newly selected draft", async () => {
  const { v, tab, gate, switchToOther, other, client } = resumeView();
  client.fork = async () => gate.promise;
  client.getState = async () => ({ success: true, data: { sessionFile: "fork.jsonl", sessionId: "fork" } });
  const forking = v.forkFromEntry("id", "Prompt");
  switchToOther();
  gate.resolve({ success: true, data: { text: "Forked prompt" } });
  await forking;
  assert.equal(tab.sessionFile, "fork.jsonl");
  assert.equal(v.client, other.client);
  assert.equal(v.inputEl.value, "Second draft");
});

test("Pi credential reload restores the authoritative session, leaving a streaming tab alone", async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), "pimate-reauth-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const path = join(dir, "active.jsonl");
  await fs.writeFile(path, "{}\n");
  const { v, tab, other, client } = resumeView();
  v.readProviderApiKey = () => "";
  client.getState = async () => ({ success: true, data: {
    isStreaming: false, sessionFile: path, sessionId: "active", messageCount: 2,
  } });
  let directRestarts = 0;
  for (const c of [client, other.client]) {
    c.setApiKey = () => {};
    c.restart = async () => { directRestarts++; };
  }
  other.client.running = true;
  other.isStreaming = true;
  const restored = [];
  const replacement = fakeClient();
  replacement.switchSession = async file => { restored.push(file); return { success: true }; };
  v.createClient = () => replacement;
  await v.restartPiClients();
  assert.equal(directRestarts, 0);
  assert.deepEqual(restored, [path]);
  assert.equal(tab.client, replacement);
  assert.equal(v.client, replacement);
  assert.equal(other.client.destroys, 0);
  assert.equal(v.inputEl.value, "First draft");
});

test("Pi credential reload never tears down a pending or unsaved non-empty session", async () => {
  for (const state of [{ messageCount: 5 }, { pendingMessageCount: 1, messageCount: 0 }]) {
    const { v, tab, client } = resumeView();
    v.tabs = [tab];
    v.readProviderApiKey = () => "";
    client.getState = async () => ({ success: true, data: { isStreaming: false, ...state } });
    client.setApiKey = () => {};
    client.restart = async () => { client.destroys++; };
    await v.restartPiClients();
    assert.equal(client.destroys, 0);
    assert.equal(tab.client, client);
  }
});

test("Pi credentials changed during startup are applied before a pending send", async () => {
  const { v, tab, client, gate, calls } = resumeView();
  v.tabs = [tab];
  tab.sessionFile = undefined;
  client.getState = async () => ({ success: true, data: { isStreaming: false, messageCount: 0 } });
  const fresh = fakeClient();
  fresh.prompt = async message => { calls.push(message); return { success: true }; };
  v.createClient = () => fresh;
  v.tabStarts.set(tab, gate.promise);
  const sending = v.sendMessage();
  await v.restartPiClients();
  assert.equal(client.destroys, 0);
  v.tabStarts.delete(tab);
  gate.resolve();
  await sending;
  assert.deepEqual(calls, ["First draft"]);
  assert.equal(tab.client, fresh);
  assert.equal(client.destroys, 1);
});

test("a failed Pi credential refresh does not skip other tabs or send from a stale client", async () => {
  const { v, tab, other, client, calls } = resumeView();
  client.getState = async () => { throw new Error("offline"); };
  other.client.running = true;
  other.client.getState = async () => ({ success: true, data: { isStreaming: false, messageCount: 0 } });
  const fresh = fakeClient();
  v.createClient = () => fresh;
  await assert.rejects(v.restartPiClients(), /offline/);
  assert.equal(other.client, fresh);
  assert.ok(tab.piCredentialsDirty);
  client.getState = async () => ({ success: false });
  notices.length = 0;
  await v.sendMessage();
  assert.equal(notices.length, 1);
  assert.deepEqual(calls, []);
  assert.equal(v.inputEl.value, "First draft");
});

test("a Pi session file learned from state is persisted even when the model is unchanged", async () => {
  const { v, tab, client } = resumeView();
  let saves = 0;
  v.plugin.saveSettings = async () => { saves++; };
  client.getState = async () => ({ success: true, data: { sessionFile: "first-turn.jsonl", sessionId: "new" } });
  await v.syncTabStateFromPi(tab);
  await v.syncTabStateFromPi(tab);
  assert.equal(saves, 1);
  assert.equal(v.plugin.settings.sessionTabs[0].sessionFile, "first-turn.jsonl");
});

test("fixed-effort AGY models do not erase the last adjustable effort", async () => {
  const { v, tab } = resumeView("antigravity");
  v.plugin.settings.agyEffort = "high";
  tab.thinkingLevel = "high";
  v.applyAuthoritativePiState(tab, { thinkingLevel: "" });
  assert.equal(tab.thinkingLevel, "");
  assert.equal(v.plugin.settings.agyEffort, "high");
});

test("non-Pi menus and typed commands respect the engine without dropping input or restarting it", async () => {
  for (const engine of ["antigravity", "dsh"]) {
    const { v, tab, client, calls } = resumeView(engine);
    v.app = { vault: { adapter: {} } };
    const commands = v.mergePimateCommands([]).map(c => c.name);
    assert.deepEqual(commands, [...(engine === "antigravity" ? ["compact"] : []), "model", "export", "new", "stats"]);
    let actions = 0;
    for (const method of ["getState", "getForkMessages", "clone", "compact", "exportHtml"]) {
      client[method] = async () => { actions++; return { success: true, data: {} }; };
    }
    for (const text of ["/reload", "/fork", "/tree", "/clone", "/export html", ...(engine === "dsh" ? ["/compact"] : [])]) {
      v.inputEl.value = text;
      await v.sendMessage();
      assert.equal(v.inputEl.value, text);
    }
    await v.reloadExtensions();
    assert.equal(actions, 0);
    assert.equal(tab.client, client);
    assert.deepEqual(calls, []);
  }
});

test("Pi restart fallback refuses a stale, foreign or missing file before destroying the process", async () => {
  for (const sessionFile of [undefined, "missing.jsonl", import.meta.filename]) {
    const { v, tab, client } = resumeView();
    client.getState = async () => ({ success: true, data: { isStreaming: false, sessionFile } });
    v.isSessionFileInCurrentWorkspace = file => file !== import.meta.filename;
    await assert.rejects(v.restartTabClient(tab, client, {
      clearQueuedState: false, missingSessionError: "unverified", restartError: "restart failed",
    }), /unverified/);
    assert.equal(client.destroys, 0);
    assert.equal(tab.client, client);
    assert.equal(tab.sessionFile, "original.jsonl");
  }
});

test("session stats distinguish missing readings from zero and drop late results after navigation", async () => {
  const { v, client, switchToOther } = resumeView("dsh");
  notices.length = 0;
  client.getSessionStats = async () => ({ success: true, data: { contextUsage: {
    percent: 12.5555, tokens: 12555, contextWindow: 100000,
  } } });
  await v.showStats();
  assert.match(notices[0], /Context: 12\.6%/);
  assert.doesNotMatch(notices[0], /\$0|Tokens: 0|Messages: 0/);
  const pending = v.showStats();
  switchToOther();
  await pending;
  assert.equal(notices.length, 1);
});

test("a command consumed by Pi must not leave images or a smart-review goal for the next turn", async () => {
  const { v, tab, client } = resumeView();
  v.inputEl.value = "/example";
  v.addContextItem(testImage);
  client.prompt = async () => ({ success: true, data: { disposition: "handled" } });
  await v.sendMessage();
  assert.deepEqual(tab.pendingUserImages, []);
  assert.equal(tab.smartReviewOriginalGoal, null);
});

test("Pi deletion waits for a closing writer and refuses an unverified path", async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), "pimate-delete-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  t.mock.method(TestModal.prototype, "open", function() { this.done(true); });
  const { v } = view();
  const path = join(dir, "active.jsonl"), outside = join(dir, "unrelated.jsonl");
  await fs.writeFile(path, "{}\n");
  await fs.writeFile(outside, "{}\n");
  v.getSessionDirectory = () => dir;
  v.isSessionFileInCurrentWorkspace = file => file === path;
  const client = fakeClient(), gate = deferred();
  v.closingTabClients.set(client, { sessionKey: path.toLowerCase(), cleanup: gate.promise });
  const deleting = v.deleteResumeSession({ path });
  await tick();
  await fs.access(path);
  v.closingTabClients.delete(client);
  gate.resolve();
  await deleting;
  await assert.rejects(fs.access(path), { code: "ENOENT" });
  await v.deleteResumeSession({ path: outside });
  await fs.access(outside);
});

test("Pi history reads a valid last preview without newline, ignores broken links and releases removed previews", async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), "pimate-preview-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const path = join(dir, "session.jsonl");
  await fs.writeFile(path, '{}\n{"message":{"role":"user","content":"Last line"}}');
  if (process.platform !== "win32") await fs.symlink(path, join(dir, "alias.jsonl"));
  const { v } = view();
  assert.deepEqual(v.listResumeSessions(dir).map(item => item.preview), ["Last line"]);
  await fs.unlink(path);
  assert.deepEqual(v.listResumeSessions(dir), []);
  assert.equal(v.resumeSessionPreviewCache.size, 0);
});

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
  const replacement = fakeClient();
  const restored = [];
  replacement.switchSession = async file => { restored.push(file); return { success: true }; };
  v.isSessionFileInCurrentWorkspace = file => file === "session.jsonl";
  v.createClient = currentTab => {
    assert.equal(currentTab.modelProvider, "new-provider");
    assert.equal(currentTab.modelId, "new-model");
    return replacement;
  };
  v.plugin.saveSettings = async () => {};
  v.persistSessionTabs = async () => {};
  v.renderActiveTabModelAndEffort = () => {};
  await v.updateActiveTabModel("new-provider", "new-model");
  assert.equal(destroys, 1); assert.equal(tab.client, replacement);
  assert.equal(replacement.starts, 1);
  assert.deepEqual(restored, ["session.jsonl"]);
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

test("speed rendering neither cancels history search nor drops total-token updates", () => {
  const { v, tab } = view();
  v.speedEl = new Element();
  v.applySpeedVisual = () => {};
  const timer = setTimeout(() => {}, 1000);
  try {
    for (const render of ["startSpeedIndicator", "renderActiveTabSpeed"]) {
      v.historySearchTimer = v.topbarTokensTimer = timer;
      v[render]();
      assert.equal(v.historySearchTimer, timer);
      assert.equal(v.topbarTokensTimer, timer);
    }
  } finally { clearTimeout(timer); }
  const timers = [];
  v.scheduleTopbarTotalTokensRefresh = delay => timers.push(delay);
  v.activeTabId = "other";
  v.recordTabRuntimeState(tab, { type: "agent_settled" });
  assert.deepEqual(timers, [500]);
});

test("model popup releases its own document listener after focus moves to a different window", async t => {
  const original = globalThis.activeDocument;
  t.after(() => { globalThis.activeDocument = original; });
  const doc = new EventTarget();
  const gate = deferred(), client = { engine: "pi", isRunning: () => true, getAvailableModels: () => gate.promise };
  const { v } = view(client);
  v.getModelsCacheForEngine = () => [];
  const anchor = v.chatContainer.createDiv();
  anchor.ownerDocument = doc;
  globalThis.activeDocument = doc;
  const opening = v.toggleModelPopup(anchor);
  await tick();
  assert.equal(getEventListeners(doc, "pointerdown").length, 1);
  globalThis.activeDocument = new EventTarget();
  v.closeModelPopup();
  gate.resolve({ success: false });
  await opening;
  assert.equal(getEventListeners(doc, "pointerdown").length, 0);
});

test("increasing the tab limit preserves live sessions without restoring stale engine preferences", async () => {
  const { v, tab } = view(fakeClient());
  tab.modelId = "live";
  v.plugin.settings.maxTabs = 3;
  v.plugin.settings.sessionTabs = [{ engine: "antigravity", modelId: "old" }];
  v.plugin.saveSettings = async () => {};
  v.switchToTab = () => assert.fail("active chat should stay visible");
  await v.setupStaticTabs();
  assert.equal(tab.engine, "pi");
  assert.equal(tab.modelId, "live");
  assert.equal(v.plugin.settings.sessionTabs.length, 3);
});

test("restoring disabled AGY tabs never passes an AGY model or conversation to Pi", async () => {
  const { v } = view();
  Object.assign(v.plugin.settings, {
    enableAntigravity: false, provider: "pi-provider", modelId: "pi-model", thinkingLevel: "medium",
    sessionTabs: [{ engine: "antigravity", modelProvider: "antigravity", modelId: "agy-only",
      thinkingLevel: "high", label: "Old", sessionId: "agy-id" }],
  });
  v.switchToTab = async () => {};
  await v.restoreOrCreateInitialTab();
  const tab = v.activeTab;
  assert.equal(tab.engine, "pi");
  assert.equal(tab.sessionId, undefined);
  assert.equal(tab.modelProvider, "pi-provider");
  assert.equal(tab.modelId, "pi-model");
  assert.equal(tab.thinkingLevel, "medium");
  assert.equal(tab.label, "");
});

test("closed or switched model popup ignores late results and delayed listeners", async () => {
  const gate = deferred(), client = { engine: "pi", isRunning: () => true, getAvailableModels: () => gate.promise };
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

test("discarded DSH streams remove just their own blocks and reset the live text", () => {
  const { v, tab } = view();
  tab.engine = "dsh";
  v.plugin.settings.streamingRenderMode = "fast";
  v.addSpeedDelta = () => {};
  v.currentRawText = ""; v.currentBlockRawText = "";
  const content = v.chatContainer.createDiv();
  const tool = content.createDiv("pi-agent-tool-block");
  v.currentAssistantMsg = { el: v.chatContainer.createDiv(), contentEl: content };
  const emit = (id, delta) => v.handleEvent({ type: "message_update", dshAttempt: id,
    assistantMessageEvent: { type: "text_delta", delta } });
  emit("one", "broken");
  v.handleEvent({ type: "dsh_attempt_discarded", dshAttempt: "one", text: "" });
  assert.deepEqual(content.children, [tool]);
  emit("two", "new answer");
  assert.equal(v.currentRawText, "new answer");
  assert.equal(content.children.length, 2);
  v.resetActiveRenderState();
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

test("AGY optional counters can temporarily disappear without resetting cumulative usage", () => {
  const rows = deriveAgyUsageDeltas([
    { input: 100, output: 40, thinking: 30, cacheRead: 900, total: 140 },
    { input: 120, output: 50, thinking: 0, cacheRead: 0, total: 0 },
    { input: 150, output: 80, thinking: 40, cacheRead: 980, total: 230 },
  ].map((cumulative, i) => ({
    conversationId: "test", origin: "pimate", observedAt: 100 + i, numTurns: 1 + i, cumulative,
  })));
  assert.deepEqual(rows.map(({ delta }) => delta.total), [140, 30, 60]);
  assert.deepEqual(rows.map(({ delta }) => delta.thinking), [30, 0, 10]);
  assert.deepEqual(rows.map(({ delta }) => delta.cacheRead), [900, 0, 80]);
});

test("AGY counts Orchestrator requests per planner step and retains usage-less submissions", async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), "pimate-orch-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const conversationId = "11111111-2222-3333-4444-555555555555";
  const model = "gemini-pro-orchestrator-neon";
  const logs = join(dir, "brain", conversationId, ".system_generated", "logs");
  await fs.mkdir(logs, { recursive: true });
  const steps = ["gemini-4-neon-medium", "gemini-helium-high"].map((name, i) => JSON.stringify({
    type: "PLANNER_RESPONSE", model: name, input_tokens: 30, output_tokens: 10,
    cache_read_tokens: 100, created_at: new Date(2000 + 500 * i).toISOString(),
  }));
  await fs.writeFile(join(logs, "transcript.jsonl"), steps.join("\n") + "\n");
  const snapshots = [{
    conversationId, model, origin: "pimate", observedAt: 3000, numTurns: 1,
    cumulative: { input: 60, output: 20, thinking: 0, cacheRead: 200, total: 80 },
  }];
  const requests = [1000, 4000].map(observedAt => ({ conversationId, model, observedAt }));
  const { aggregateAgyUsage } = compiled.exports;
  const all = await aggregateAgyUsage(snapshots, requests, null, null, dir);
  assert.equal(all.totals.totalTokens, 280);
  assert.equal(all.totals.requestCount, 3);
  assert.equal(all.totals.unknownAgyUsageRequests, 1);
  assert.equal(all.byModel.find(row => row.model === "gemini-4-neon").requestCount, 1);
  assert.equal(all.byModel.find(row => row.model === "gemini-helium").requestCount, 1);
  const first = await aggregateAgyUsage(snapshots, requests, 1000, 3000, dir);
  assert.equal(first.totals.requestCount, 2);
  assert.equal(first.totals.unknownAgyUsageRequests, 0);
  const legacy = await aggregateAgyUsage(snapshots, [], null, null, dir);
  assert.equal(legacy.totals.requestCount, 2);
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

test("Pi usage invalidates replaced prefixes even at the same byte offset", async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), "pimate-replaced-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = join(dir, "history.jsonl");
  const line = input => JSON.stringify({
    type: "message", timestamp: "2026-12-01T09:00:00Z",
    message: { role: "assistant", usage: { input, output: 1 } },
  }) + "\n";
  await fs.writeFile(file, line(100));
  const first = parseUsageFile(file, undefined, await fs.stat(file));
  await fs.writeFile(file, line(200));
  const second = parseUsageFile(file, first, await fs.stat(file));
  assert.deepEqual(second.records.map(r => r[3]), [200]);
  await fs.writeFile(file, line(300) + line(400));
  const third = parseUsageFile(file, second, await fs.stat(file));
  assert.deepEqual(third.records.map(r => r[3]), [300, 400]);
});

test("Pi usage counts submitted prompts once across forks and keeps the first real model", async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), "pimate-fork-usage-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = join(dir, "history.jsonl");
  const time = Date.parse("2026-12-01T09:00:00Z");
  const message = (id, data) => JSON.stringify({ type: "message", id, message: { timestamp: time, ...data } }) + "\r\n";
  await fs.writeFile(file, message("u1", { role: "user", content: "测试".repeat(370000) }));
  const first = parseUsageFile(file, undefined, await fs.stat(file));
  const assistant = { role: "assistant", provider: "p", model: "m", usage: { input: 20, output: 5 } };
  await fs.appendFile(file, message("a1", assistant));
  const original = parseUsageFile(file, first, await fs.stat(file));
  assert.deepEqual(original.requestRecords[0].slice(0, 3), [time, "p", "m"]);
  assert.equal(first.requestRecords[0][2], "unknown"); // append did not mutate previous cache
  await fs.appendFile(file, message("u2", { role: "user" }) + message("a2", assistant));
  const fork = parseUsageFile(file, original, await fs.stat(file));
  const { aggregateUsage } = compiled.exports;
  const result = aggregateUsage({ original, fork }, time, time);
  assert.equal(result.totals.requestCount, 2);
  assert.equal(result.totals.totalTokens, 50);
  assert.equal(result.byModel.length, 1);
  assert.equal(result.byModel[0].requestCount, 2);
  assert.equal(aggregateUsage({ original, fork }, time + 1, null).totals.totalTokens, 0);
});

test("Pi and DSH undated records belong only to all-time usage, custom ranges include the end minute", () => {
  const { aggregateUsage, aggregateDshUsage, buildRange } = compiled.exports;
  const date = "2026-12-18T07:03";
  const { from, to } = buildRange("custom", date, date);
  assert.equal(to - from, 59_999);
  for (const [aggregate, row] of [
    [aggregateUsage, [0, "p", "m", 4, 1, 0, 0, 5, 0]],
    [aggregateDshUsage, [0, "p", "m", 4, 1, 0, 0, 0, 5, 0]],
  ]) {
    const cache = { f: { records: [row], requestRecords: [[0, "p", "m"]] } };
    assert.equal(aggregate(cache, from, to).totals.totalTokens, 0);
    assert.equal(aggregate(cache, null, to).totals.requestCount, 0);
    assert.equal(aggregate(cache, null, null).totals.totalTokens, 5);
    assert.equal(aggregate(cache, null, null).totals.requestCount, 1);
  }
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
  v.contextItems = [];
  v.updateWidget = v.updateButtons = v.renderActiveTabSpeed = () => {};
  v.renderActiveTabModelAndEffort = () => {};
  tab.client.clone = async () => ({ success: true });
  tab.client.isRunning = () => true;
  tab.client.getState = async () => ({ success: true, data: { sessionId: "cloned" } });
  await v.cloneCurrentBranch();
  assert.equal(tab.sessionId, "cloned");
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

test("returning to a warm tab does not resend preferences and an idle AGY client keeps its retry state", async () => {
  for (const [engine, running] of [["pi", true], ["antigravity", true], ["antigravity", false], ["dsh", true]]) {
    const client = fakeClient();
    client.engine = engine;
    client.running = running;
    const { v, tab } = view(client);
    v.applyTabRuntimePreferences = async () => assert.fail("tab switch sent model/effort commands");
    v.createClient = () => assert.fail("discarded a reusable client");
    await v.ensureTabClient(tab, { requireSessionRestore: true });
    assert.equal(tab.client, client);
  }
});

test("AGY startup trusts the actual fallback variant instead of immediately reapplying a retired model", async () => {
  const client = fakeClient();
  client.engine = "antigravity";
  const writes = [];
  client.setModel = async (...args) => { writes.push(args); };
  const { v, tab } = view(client);
  tab.modelProvider = "antigravity"; tab.modelId = "retired";
  v.syncTabStateFromPi = async target => { target.modelId = "current"; };
  await PiAgentView.prototype.applyTabRuntimePreferences.call(v, tab);
  assert.deepEqual(writes, []);
  assert.equal(tab.modelId, "current");
});

test("a disconnected DSH model selection restores the session and applies the requested model once", async () => {
  const dead = fakeClient(), live = fakeClient();
  dead.engine = live.engine = "dsh";
  live.running = true;
  const { v, tab } = view(dead);
  tab.sessionId = "previous";
  v.plugin.settings.modelId = "pi";
  const selections = [];
  v.plugin.saveSettings = async () => {};
  v.persistSessionTabs = async () => {};
  v.renderActiveTabModelAndEffort = () => {};
  v.ensureTabClient = async (t, options) => {
    assert.equal(t.sessionId, "previous");
    assert.equal(options.requireSessionRestore, true);
    t.client = live;
  };
  live.setModel = async (provider, modelId) => { selections.push([provider, modelId]); return { success: true }; };
  v.syncTabStateFromPi = async target => { target.modelId = "provider/new"; };
  await v.updateActiveTabModel("dsh", "provider/new");
  assert.equal(dead.destroys, 1);
  assert.equal(tab.client, live);
  assert.equal(v.client, live);
  assert.deepEqual(selections, [["dsh", "provider/new"]]);
  assert.equal(v.plugin.settings.modelId, "pi");
});

test("a superseded preference response cannot alter a replacement client or the other tab's defaults", async () => {
  for (const action of ["model", "effort", "orchestrator"]) {
    const old = Object.create(AgyAgentClient.prototype);
    const gate = deferred();
    old.setModel = old.setThinkingLevel = old.setOrchestratorConfig = () => gate.promise;
    old.engine = "antigravity";
    const { v, tab } = view(old);
    v.renderActiveTabModelAndEffort = () => {};
    v.plugin.saveSettings = async () => {};
    v.persistSessionTabs = async () => {};
    v.plugin.settings.agyModel = "chosen";
    let syncs = 0;
    v.syncTabStateFromPi = async () => { syncs++; };
    const pending = action === "model" ? v.updateActiveTabModel("antigravity", "old")
      : action === "effort" ? v.updateActiveTabThinkingLevel("low")
        : v.updateActiveTabAgyOrchestratorConfig({ plannerEffort: "high" });
    v.client = tab.client = fakeClient();
    tab.piModelMeta = { id: "replacement" };
    tab.modelId = "other";
    gate.resolve({ success: true, data: { id: "old", provider: "antigravity" } });
    await pending;
    assert.equal(tab.piModelMeta.id, "replacement");
    assert.equal(v.plugin.settings.agyModel, "chosen");
    assert.equal(syncs, 0);
    assert.equal(tab.agyOrchestrator, undefined);
  }
});

test("vault export requests full AGY history, uses DSH headings, and ignores replaced sessions", async () => {
  for (const engine of ["antigravity", "dsh"]) {
    for (const replaced of [false, true]) {
      const created = [];
      let requested;
      const client = { engine, getMessages: async options => {
        requested = options;
        if (replaced) v.tabSwitchSeq++;
        return { success: true, data: { messages: [{ role: "assistant", content: "test" }] } };
      } };
      const { v } = view(client);
      v.app = {
        vault: { create: async (name, content) => { created.push(content); return { path: name }; } },
        workspace: { getLeaf: () => ({ openFile: async () => {} }) },
      };
      await v.exportSessionToVaultNote();
      if (engine === "antigravity") assert.equal(requested?.limit, 0);
      assert.equal(created.length, replaced ? 0 : 1);
      if (!replaced && engine === "dsh") assert.match(created[0], /### .*DSH/);
    }
  }
});

test("Pi history distinguishes vaults that share an encoded folder and rechecks the target before deletion", async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), "pimate-vault-collision-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const { v } = view();
  const vault = "/example/one-two", other = "/example/one/two";
  v.app = { vault: { adapter: { getBasePath: () => vault } } };
  const sessions = join(dir, "sessions", v.encodeWorkspacePath(vault));
  assert.equal(v.encodeWorkspacePath(vault), v.encodeWorkspacePath(other));
  await fs.mkdir(sessions, { recursive: true });
  const own = join(sessions, "own.jsonl"), foreign = join(sessions, "other.jsonl");
  const sessionData = cwd => JSON.stringify({ type: "session", cwd }) + "\n" +
    JSON.stringify({ type: "message", message: { role: "user", content: "prompt" } });
  await fs.writeFile(own, sessionData(vault));
  await fs.writeFile(foreign, sessionData(other));
  v.getSessionDirectory = () => sessions;
  assert.equal(v.isSessionFileInCurrentWorkspace(own), true);
  assert.equal(v.isSessionFileInCurrentWorkspace(foreign), false);
  assert.deepEqual((await v.listResumeSessionsForActiveEngine()).map(row => row.path), [own]);
  if (process.platform !== "win32") {
    const link = join(sessions, "alias.jsonl");
    await fs.symlink(own, link);
    assert.equal(v.isSessionFileInCurrentWorkspace(link), false);
  }
  t.mock.method(TestModal.prototype, "open", function () {
    void fs.writeFile(own, sessionData(other)).then(() => this.done(true));
  });
  await v.deleteResumeSession({ path: own });
  await fs.access(own);
  assert.deepEqual(await v.listResumeSessionsForActiveEngine(), []);
});
