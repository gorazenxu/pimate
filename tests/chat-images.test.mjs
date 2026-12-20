import assert from "node:assert/strict";
import { test } from "node:test";
import { Module } from "node:module";
import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = process.env.PIMATE_TEST_BASELINE === "1"
  ? execFileSync("git", ["show", "HEAD:PiAgentView.ts"], { cwd: root, encoding: "utf8" })
  : 'export * from "./PiAgentView";';
const bundle = await build({
  stdin: { contents: source + '\nexport * from "./PimateMessageImages";', resolveDir: root, loader: "ts" },
  bundle: true, write: false, platform: "node", format: "cjs", external: ["obsidian"],
});
class Base {}
const openedModals = [];
class ModalDouble {
  constructor(app) {
    this.app = app;
    this.contentEl = new Element();
    this.titleEl = new Element();
    this.modalEl = new Element();
  }
  open() { openedModals.push(this); this.onOpen?.(); }
  close() { this.onClose?.(); }
}
const obsidian = { ItemView: Base, Modal: ModalDouble, SuggestModal: Base, TFile: class {},
  Notice: class { constructor(text) { assert.fail(`Unexpected notice: ${text}`); } },
  MarkdownRenderer: { render: async () => {} }, setIcon: () => {} };
const compiled = new Module(`${root}chat-images-test.cjs`);
compiled.filename = `${root}chat-images-test.cjs`;
compiled.paths = Module._nodeModulePaths(root);
const originalRequire = compiled.require.bind(compiled);
compiled.require = name => name === "obsidian" ? obsidian : originalRequire(name);
compiled._compile(bundle.outputFiles[0].text, compiled.filename);
const { PiAgentView, getMessageImages, stripPiImageDimensionNotes, extractAgyVaultImagePaths } = compiled.exports;
globalThis.window = globalThis;

// Small DOM double. Tests call the real addMessage, live-event and history
// rendering paths, not a source-string assertion or an attachment stub.
class Element {
  constructor(tag = "div") { this.tag = tag; }
  children = []; parentElement = null; attrs = new Map(); classes = new Set(); ownText = "";
  cssProps = {};
  scrollTop = 0; scrollHeight = 100;
  classList = { contains: name => this.classes.has(name),
    add: (...names) => names.forEach(name => this.classes.add(name)),
    remove: (...names) => names.forEach(name => this.classes.delete(name)) };
  addClass(name) { this.classList.add(name); }
  removeClass(name) { this.classList.remove(name); }
  toggleClass(name, force) {
    if (force === undefined) {
      if (this.classes.has(name)) this.classes.delete(name);
      else this.classes.add(name);
    } else if (force) this.classes.add(name);
    else this.classes.delete(name);
  }
  setCssProps(props) { Object.assign(this.cssProps, props); }
  get textContent() { return this.ownText + this.children.map(child => child.textContent).join(""); }
  set textContent(text) { this.empty(); this.ownText = text; }
  get nextElementSibling() {
    const siblings = this.parentElement?.children || [];
    return siblings[siblings.indexOf(this) + 1] || null;
  }
  append(child) { child.remove(); child.parentElement = this; this.children.push(child); }
  insertBefore(child, anchor) {
    if (child === anchor) return;
    child.remove(); const index = this.children.indexOf(anchor);
    child.parentElement = this;
    this.children.splice(index < 0 ? this.children.length : index, 0, child);
  }
  createEl(tag, options = {}) {
    const child = new Element(tag);
    const cls = typeof options === "string" ? options : options.cls;
    if (cls) child.classList.add(...cls.split(" "));
    if (options.text) child.ownText = options.text;
    for (const [name, value] of Object.entries(options.attr || {})) child.setAttribute(name, value);
    this.append(child); return child;
  }
  createDiv(options) { return this.createEl("div", options); }
  createSpan(options) { return this.createEl("span", options); }
  setText(text) { this.textContent = text; }
  setAttribute(name, value) { this.attrs.set(name, value); }
  getAttribute(name) { return this.attrs.get(name) ?? null; }
  remove() {
    if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(child => child !== this);
    this.parentElement = null;
  }
  empty() { for (const child of [...this.children]) child.remove(); this.ownText = ""; }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  querySelectorAll(selector) {
    return this.children.flatMap(child => [
      ...(selector.startsWith(".") ? child.classes.has(selector.slice(1)) : child.tag === selector) ? [child] : [],
      ...child.querySelectorAll(selector),
    ]);
  }
}

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP1sAAAAASUVORK5CYII=";
const note = "[Image: original 1080x2392, displayed at 903x2000. Multiply coordinates by 1.20 to map to original image.]";
const image = { type: "image", data: png, mimeType: "image/png" };
const message = (text = "Check this", images = [image]) => ({ role: "user",
  content: [{ type: "text", text: `${text}\n\n${images.map(() => note).join("\n")}` }, ...images] });

function view(client = { engine: "pi" }) {
  const v = Object.create(PiAgentView.prototype);
  const tab = { id: "images", engine: client.engine, client, isStreaming: false };
  Object.assign(v, { tabs: [tab], activeTabId: tab.id, client, tabSwitchSeq: 0,
    viewClosed: false, historyLoadSeq: 0, renderedMessages: [], pendingQueuedMessages: [],
    activeBranchHistory: null, forkMessagesByEntryId: new Map(), chatContainer: new Element(),
    streamRenderVersions: new WeakMap(),
    plugin: { settings: { language: "en", maxHistoryDisplay: 100 } } });
  v.clearEmptyState = () => {};
  v.captureBottomFollow = () => () => {};
  v.scrollToBottom = () => {};
  v.renderEmptyState = () => {};
  v.renderHistoryBanner = () => {};
  v.updateButtons = () => {};
  return { v, tab };
}
function assertPreview(rendered, count, text) {
  const rows = rendered.el.querySelectorAll(".pi-agent-message-attachments");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].querySelectorAll("img").length, count);
  assert.equal(rendered.el.children.indexOf(rows[0]) < rendered.el.children.indexOf(rendered.contentEl), true);
  for (const img of rows[0].querySelectorAll("img")) {
    assert.equal(img.getAttribute("src"), `data:image/png;base64,${png}`);
    assert.equal(img.getAttribute("loading"), "lazy");
  }
  assert.equal(rendered.contentEl.textContent, text);
  assert.equal(rendered.contentEl.textContent.includes("Multiply coordinates"), false);
}

test("image parsing accepts native raster payloads without trusting URLs, paths or SVG", () => {
  const content = [null, image, { ...image, data: "https://example.test/image.png" },
    { ...image, mimeType: "image/svg+xml" }, { ...image, data: "a" }, { ...image, data: "a=" },
    { type: "image", data: "", mimeType: "image/png" },
    { type: "text", text: "file:///private/example.png" }, { ...image, mimeType: "text/html" }];
  const before = JSON.stringify(content);
  assert.deepEqual(getMessageImages(content), [{ data: png, mimeType: "image/png" }]);
  assert.deepEqual(getMessageImages("not image blocks"), []);
  assert.equal(JSON.stringify(content), before);
});

test("only image-backed trailing Pi resize hints are hidden; failures and literal examples survive", () => {
  assert.equal(stripPiImageDimensionNotes(`Check\n\n${note}`, 1), "Check");
  assert.equal(stripPiImageDimensionNotes(`Check\n\n${note}\n${note}`, 2), "Check");
  assert.equal(stripPiImageDimensionNotes(note, 0), note);
  assert.equal(stripPiImageDimensionNotes(`Quote: ${note}\nKeep this`, 1), `Quote: ${note}\nKeep this`);
  assert.equal(stripPiImageDimensionNotes(`\`\`\`text\n${note}`, 1), `\`\`\`text\n${note}`);
  assert.equal(stripPiImageDimensionNotes(`~~~text\n${note}`, 1), `~~~text\n${note}`);
  const omitted = "[Image omitted: could not be resized below the inline image size limit.]";
  assert.equal(stripPiImageDimensionNotes(omitted, 1), omitted);
});

test("live Pi echo uses native images even without pending originals and keeps RPC content untouched", () => {
  const { v, tab } = view(); const payload = message("我给你的图你再看看");
  const before = JSON.stringify(payload);
  v.handleMessageStart({ type: "message_start", message: payload }, tab);
  assertPreview(v.renderedMessages[0], 1, "我给你的图你再看看");
  assert.equal(JSON.stringify(payload), before);
  assert.deepEqual(tab.pendingUserImages, []);
});

test("history restores multiple images and image-only messages without mutating the transcript", () => {
  for (const text of ["Compare these", ""]) {
    const { v } = view(); const payload = message(text, [image, image]);
    const before = JSON.stringify(payload);
    v.renderMessageFromHistory(payload);
    assertPreview(v.renderedMessages[0], 2, text);
    assert.equal(JSON.stringify(payload), before);
  }
});

test("queued image echo reuses its existing bubble and attachment row exactly once", () => {
  const { v, tab } = view(); const payload = message();
  v.addOptimisticQueuedMessage("Check this", "Check this", [{ data: png, mimeType: "image/png" }]);
  const rendered = v.renderedMessages[0];
  const row = rendered.el.querySelectorAll(".pi-agent-message-attachments")[0];
  v.handleMessageStart({ type: "message_start", message: payload }, tab);
  assert.equal(v.renderedMessages.length, 1);
  assert.equal(v.renderedMessages[0], rendered);
  assert.equal(v.pendingQueuedMessages.length, 0);
  assert.equal(rendered.el.classList.contains("is-queued"), false);
  assert.equal(rendered.el.querySelectorAll(".pi-agent-message-attachments")[0], row);
  assertPreview(rendered, 1, "Check this");
  assert.equal(rendered.el.getAttribute("data-rpc-message"), payload.content[0].text);
});

test("legacy Pi text echoes and AGY text echoes retain pending image previews", () => {
  for (const engine of ["pi", "antigravity"]) {
    const { v, tab } = view({ engine });
    tab.pendingUserImages = [{ data: png, mimeType: "image/png" }];
    v.handleMessageStart({ type: "message_start", message: { role: "user", content: "Check this" } }, tab);
    assertPreview(v.renderedMessages[0], 1, "Check this");
    assert.deepEqual(tab.pendingUserImages, []);
  }
});

test("text-only history keeps resize-looking text when there is no recoverable image", () => {
  const { v } = view();
  v.renderMessageFromHistory({ role: "user", content: `Example ${note}` });
  assert.equal(v.renderedMessages[0].el.querySelectorAll("img").length, 0);
  assert.equal(v.renderedMessages[0].contentEl.textContent, `Example ${note}`);
});

test("reply-settled reload and repeated RPC history loads retain thumbnails without duplicates", async () => {
  const payload = message();
  const client = { engine: "pi", getMessages: async () => ({ success: true, data: { messages: [payload] } }) };
  const { v, tab } = view(client);
  v.handleMessageStart({ type: "message_start", message: payload }, tab);
  v.refreshStateDisplay = async () => {};
  v.refreshForkMessages = async () => {};
  v.forkScopeVersion = 1;
  await v.refreshForkMessagesAndReloadHistory();
  await v.reloadMessagesFromClient();
  assert.equal(v.renderedMessages.length, 1);
  assert.equal(v.chatContainer.querySelectorAll("img").length, 1);
  assertPreview(v.renderedMessages[0], 1, "Check this");
});

test("JSONL and active-branch RPC history both restore image thumbnails", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pimate-image-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const payload = message();
  const sessionFile = join(dir, "synthetic.jsonl");
  await writeFile(sessionFile, JSON.stringify({ type: "message", id: "image-entry", message: payload }) + "\n");
  const { v, tab } = view({ engine: "pi", getEntries: async () => ({ success: true,
    data: { entries: [{ type: "message", id: "image-entry", message: payload }], leafId: "image-entry" } }) });
  tab.sessionFile = sessionFile;
  await v.reloadMessagesFromClient();
  assertPreview(v.renderedMessages[0], 1, "Check this");
  await v.reloadMessagesFromClient({ forceRpc: true });
  assert.equal(v.renderedMessages.length, 1);
  assertPreview(v.renderedMessages[0], 1, "Check this");
});

test("loading earlier history restores image cards in the older messages", async () => {
  const { v } = view(); const earlier = message("Earlier image"), later = { role: "user", content: "Later" };
  v.activeBranchHistory = [earlier, later];
  v.historyShownCount = 1;
  v.historyTotalCount = 2;
  v.historyBannerEl = v.chatContainer.createDiv();
  v.renderMessageFromHistory(later);
  await v.loadMoreHistory(1);
  assert.equal(v.renderedMessages.length, 2);
  assertPreview(v.renderedMessages[0], 1, "Earlier image");
  assert.equal(v.historyShownCount, 2);
});

test("clicking a chat image opens the built-in zoom modal instead of window.open", () => {
  openedModals.length = 0;
  const origOpen = globalThis.window.open;
  globalThis.window.open = () => assert.fail("must not call window.open for data URLs");
  try {
    const { v, tab } = view();
    v.handleMessageStart({ type: "message_start", message: message("Check zoom") }, tab);
    const imgEl = v.renderedMessages[0].el.querySelectorAll("img")[0];
    imgEl.onclick({ preventDefault: () => {}, stopPropagation: () => {} });
    assert.equal(openedModals.length, 1);
    const modal = openedModals[0];
    const lightboxImg = modal.contentEl.querySelectorAll(".pi-agent-image-lightbox-img")[0];
    assert.equal(lightboxImg.getAttribute("src"), `data:image/png;base64,${png}`);
    const plusBtn = modal.contentEl.querySelectorAll("button").find(b => b.ownText === "+");
    plusBtn.onclick();
    assert.equal(lightboxImg.cssProps["--pimate-zoom-scale"], "1.25");
  } finally {
    globalThis.window.open = origOpen;
  }
});

test("extractAgyVaultImagePaths and history restoration safely recover AGY vault images", () => {
  const sample = [
    "@999agy对话图片/agy-20261124-1-abc.jpg 请分析",
    "@999agy对话图片/../secret.jpg",
    "```md\n@999agy对话图片/ignored-in-fence.png\n```",
  ].join("\n");
  assert.deepEqual(extractAgyVaultImagePaths(sample), ["999agy对话图片/agy-20261124-1-abc.jpg"]);

  const { v } = view({ engine: "antigravity" });
  v.app = {
    vault: {
      getAbstractFileByPath: (p) => p === "999agy对话图片/agy-20261124-1-abc.jpg"
        ? { path: p, name: "agy-20261124-1-abc.jpg" }
        : null,
      getResourcePath: (f) => `app://local/${f.path}`,
    },
  };
  v.renderMessageFromHistory({ role: "user", content: "@999agy对话图片/agy-20261124-1-abc.jpg 这张图" });
  const imgs = v.renderedMessages[0].el.querySelectorAll("img");
  assert.equal(imgs.length, 1);
  assert.equal(imgs[0].getAttribute("src"), "app://local/999agy对话图片/agy-20261124-1-abc.jpg");
});

test("AGY image references restore the saved formats and never match a filename prefix", () => {
  const dir = "999agy对话图片/";
  const paths = ["image.svg", "sample.tiff", "pic..1.jpg", "frame.PNG"].map(name => dir + name);
  const refs = [...paths, dir + "truncated.png.md", dir + "img.jpg/not-a-file"].map(path => "@" + path).join("\n");
  assert.deepEqual(extractAgyVaultImagePaths(refs), paths);
});

test("Pi collapses failed attempts and retries only the last prompt in its original tab", async () => {
  const sent = [];
  const { v, tab } = view({ engine: "pi", isRunning: () => true,
    prompt: async text => { sent.push(text); return { success: true }; } });
  v.scheduleTabTrim = () => {};
  const user = { role: "user", content: "retry me" };
  const failure = { role: "assistant", content: [], stopReason: "error", errorMessage: "UND_ERR_CONNECT_TIMEOUT" };
  v.renderHistoryMessages([user, failure, failure, failure, failure], false, true);
  assert.equal(v.renderedMessages.length, 2);
  const block = v.chatContainer.querySelector(".pi-agent-error-block");
  assert.match(block.textContent, /timed out/);
  const button = block.querySelector("button");
  button.isConnected = true;
  v.activeTabId = "other";
  await button.onclick();
  v.activeTabId = tab.id;
  tab.isStreaming = true;
  await button.onclick();
  assert.match(block.textContent, /pending messages/);
  tab.isStreaming = false;
  assert.deepEqual(sent, []);
  await Promise.all([button.onclick(), button.onclick()]);
  assert.deepEqual(sent, ["retry me"]);
  assert.equal(tab.smartReviewOriginalGoal, "retry me");
});

test("Pi does not restore a failure retracted before a cancelled retry, even with partial content", () => {
  const { v } = view();
  const messages = [];
  v.appendPiHistoryEntry(messages, { type: "message", id: "m1",
    message: { role: "assistant", content: [{ type: "text", text: "partial draft" }], stopReason: "error" } });
  v.appendPiHistoryEntry(messages, { type: "context_edit", targetId: "m1", replacement: null });
  v.renderHistoryMessages(messages);
  assert.equal(v.renderedMessages.length, 0);
});
