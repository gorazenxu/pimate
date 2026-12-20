import assert from "node:assert/strict";
import { test } from "node:test";
import { Module } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const bundle = await build({
  entryPoints: [root + "AgyAgentClient.ts"], bundle: true, write: false,
  platform: "node", format: "cjs", external: ["child_process"],
});
const turn = () => new Promise(resolve => setImmediate(resolve));
const id = "11111111-1111-4111-8111-111111111111";
const result = (response = "fresh") => ({ event: "result", result: { status: "SUCCESS", response } });
const failure = { event: "result", result: { status: "ERROR", error: "Network timeout" } };
const model = "gemini-4-neon-medium";
const next = "gemini-4-neon-high";

function fixture(t, { manualInit = false, conversationId, execFile } = {}) {
  const children = [], events = [];
  const mod = new Module(root + "agy-lifecycle-test.cjs");
  mod.paths = Module._nodeModulePaths(root);
  const orig = mod.require.bind(mod);
  mod.require = name => name === "child_process" ? {
    spawn: (_, args) => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        exitCode: null, signalCode: null, killed: false, writes: [], signals: [], args,
        frame(data) { this.stdout.write(JSON.stringify(data) + "\n"); },
        init(conversation = id) {
          this.frame({ event: "init", conversation_id: conversation, init: { model: this.args[this.args.indexOf("--model") + 1] } });
        },
        kill(signal) {
          this.killed = true;
          this.signals.push(signal);
          this.signalCode = signal;
          queueMicrotask(() => this.emit("close", null, signal));
          return true;
        },
      });
      children.push(child);
      child.stdin.on("data", data => child.writes.push(JSON.parse(data.toString()).message.content));
      if (!manualInit) queueMicrotask(() => child.init());
      return child;
    },
    execFile: execFile ?? (() => { throw new Error("Unexpected CLI call"); }),
  } : orig(name);
  mod._compile(bundle.outputFiles[0].text, root + "agy-lifecycle-test.cjs");
  const { AgyAgentClient } = mod.exports;
  const client = new AgyAgentClient({ trackUsage: false, agyPath: "agy", modelId: model, conversationId });
  client.resolveLaunchSelection = async () => ({ modelId: client.currentModelId, effectiveEffort: "medium" });
  client.loadTranscriptHistory = () => [];
  client.recordTerminalDiagnostic = () => {};
  client.on("event", event => events.push(event));
  t.after(async () => { await client.destroy(); });
  return { client, children, events, AgyAgentClient };
}

test("AGY startup reconciles configuration changed during launch selection", async t => {
  const { client, children } = fixture(t);
  const pick = client.resolveLaunchSelection;
  let release;
  client.resolveLaunchSelection = async () => {
    const selection = await pick();
    client.resolveLaunchSelection = pick;
    await new Promise(resolve => { release = resolve; });
    return selection;
  };
  const start = client.start();
  await turn();
  await client.setModel("antigravity", next);
  release();
  await start;
  assert.equal(client.isRunning(), true);
  assert.equal(children.length, 1);
  assert.equal(children[0].args.includes(next), true);
  await client.prompt("hello");
  assert.deepEqual(children[0].writes, ["hello"]);
});

test("AGY never sends an early prompt to an uninitialized or superseded process", async t => {
  const { client, children } = fixture(t, { manualInit: true });
  const start = client.start();
  await turn();
  const sending = client.prompt("send after init");
  await turn();
  const early = [...children[0].writes];
  await client.setModel("antigravity", next);
  children[0].init();
  await turn();
  children[1]?.init();
  await Promise.all([start, sending]);
  assert.deepEqual(early, []);
  assert.deepEqual(children[0].writes, []);
  assert.deepEqual(children[1].writes, ["send after init"]);
});

test("AGY rejects a failed initialization and a mismatched resumed conversation without leaving a writable child", async t => {
  const { client, children } = fixture(t, { manualInit: true, conversationId: id });
  const first = assert.rejects(client.start(), /Network timeout/);
  await turn();
  children[0].frame(failure);
  await first;
  assert.equal(client.isRunning(), false);
  const second = assert.rejects(client.start(), /conversation/i);
  await turn();
  children[1].init("22222222-2222-4222-8222-222222222222");
  await second;
  assert.equal(client.getConversationId(), id);
  assert.equal(client.isRunning(), false);
  assert.equal(children.every(c => c.killed), true);
});

test("AGY disposal interrupts init without waiting for its 20s timeout", async t => {
  const { client, children } = fixture(t, { manualInit: true });
  const start = client.start();
  const rejected = assert.rejects(start, /destroy/i);
  await turn();
  const closing = client.destroy();
  await turn();
  if (!children[0].killed) children[0].init();
  await Promise.all([rejected, closing]);
  assert.equal(children[0].killed, true);
  assert.equal(client.isRunning(), false);
  await assert.rejects(client.prompt("closed"), /destroy/i);
});

test("AGY does not let late catalog results change the active model or mutate an in-flight turn", async t => {
  const { client, AgyAgentClient } = fixture(t);
  await client.start();
  let release;
  AgyAgentClient.getAvailableModels = () => new Promise(resolve => { release = resolve; });
  const changing = client.setThinkingLevel("high");
  await client.setModel("antigravity", "gemini-pro-orchestrator-neon");
  release([]);
  assert.equal((await changing).success, false);
  assert.equal(client.currentModelId, "gemini-pro-orchestrator-neon");
  const config = client.setOrchestratorConfig({ plannerEffort: "high" });
  await client.prompt("new");
  release([]);
  assert.equal((await config).success, false);
  assert.deepEqual(client.getOrchestratorConfig(), {});
});

test("AGY preserves a valid final result without a newline and ignores late orphan deltas", async t => {
  const { client, children, events } = fixture(t);
  await client.prompt("hello");
  const child = children[0];
  child.stdout.write(JSON.stringify(result("final answer")));
  child.exitCode = 0;
  child.emit("close", 0);
  assert.equal(events.some(e => e.assistantMessageEvent?.type === "error"), false);
  assert.equal((await client.getLastAssistantText()).data.text, "final answer");
  const length = events.length;
  client.handleAgyEvent({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "stray" } });
  assert.equal(events.length, length);
});

test("AGY promptAndWait uses only its own successful response, including synchronous and final-only replies", async t => {
  const { client, children } = fixture(t);
  await client.start();
  const child = children[0];
  child.stdin.once("data", () => child.frame(result("final-only")));
  assert.equal((await client.promptAndWait("title", 100)).data.text, "final-only");
  const pending = assert.rejects(client.promptAndWait("second", 100), /Network timeout/i);
  await turn();
  child.frame(failure);
  await pending;
  assert.equal(client.listenerCount("destroyed"), 0);
  await client.prompt("chat in progress");
  await assert.rejects(client.promptAndWait("should not queue", 100), /busy|wait|running/i);
  assert.equal(client.pendingPrompts.length, 0);
});

test("AGY failed input is detached and later prompts reconnect without a duplicate terminal event", async t => {
  const { client, children, events } = fixture(t);
  await client.prompt("first");
  const first = children[0];
  first.stdin.emit("error", new Error("pipe failed"));
  assert.equal(client.isRunning(), false);
  await client.prompt("second");
  first.emit("close", 3);
  assert.equal(client.isTurnStreaming, true);
  children[1].frame(result());
  assert.equal(events.filter(e => e.type === "agent_settled").length, 2);
  assert.equal(events.filter(e => e.assistantMessageEvent?.type === "error").length, 1);
  assert.deepEqual(children[1].writes, ["second"]);
});

test("AGY a zero terminal frame does not erase valid stream usage, partial totals are refreshed", async t => {
  const { client, children } = fixture(t);
  const persisted = [];
  client.persistUsageSnapshot = () => persisted.push(client.totalTokens);
  await client.prompt("first");
  const child = children[0];
  child.frame({ event: "step_update", step_update: { step_type: "agent_response",
    usage: { input_tokens: 20, output_tokens: 15, total_tokens: 35, cache_read_tokens: 40 } } });
  child.frame({ event: "result", result: { status: "SUCCESS", response: "ok",
    usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0, cache_read_tokens: 0 } } });
  assert.deepEqual(persisted, [35]);
  await client.prompt("second");
  child.frame({ event: "result", result: { status: "SUCCESS", response: "ok",
    usage: { input_tokens: 25, output_tokens: 20 } } });
  const stats = await client.getSessionStats({ includeHistory: false });
  assert.deepEqual(persisted, [35, 45]);
  assert.equal(stats.data.totalTokens, 85);
  await client.prompt("failed");
  child.frame({ event: "result", result: { status: "ERROR", error: "failed", usage: { total_tokens: 0 } } });
  assert.deepEqual(persisted, [35, 45]);
});

test("AGY abort does not keep a live SIGINT child or send a second pending request", async t => {
  const { client, children, events } = fixture(t);
  await client.prompt("first");
  const child = children[0];
  const kill = child.kill;
  child.kill = signal => {
    if (signal !== "SIGINT") return kill.call(child, signal);
    child.killed = true;
    child.signals.push(signal);
    queueMicrotask(() => child.frame({ event: "result", result: { status: "CANCELLED" } }));
    return true;
  };
  const extra = client.prompt("should not be sent");
  const stopped = Promise.all([client.abort(), client.abort()]);
  await assert.rejects(extra, /aborted/);
  await stopped;
  assert.deepEqual(child.signals, ["SIGINT", "SIGTERM"]);
  assert.deepEqual(child.writes, ["first"]);
  assert.equal(events.filter(e => e.type === "agent_settled").length, 1);
  await client.prompt("second");
  assert.deepEqual(children[1].writes, ["second"]);
});

test("a switch in another vault recycles the old idle account before sending, preserving the conversation", async t => {
  const { AgyAgentClient, client, children } = fixture(t);
  let marker = "a";
  AgyAgentClient.readAccountMarker = () => marker;
  await client.prompt("first");
  children[0].frame(result());
  await client.prompt("same");
  assert.equal(children.length, 1);
  marker = "b";
  children[0].frame(result());
  await client.prompt("second");
  assert.equal(children.length, 2);
  assert.deepEqual(children[0].writes, ["first", "same"]);
  assert.deepEqual(children[1].writes, ["second"]);
  assert.ok(children[1].args.includes(id));
  children[1].frame(result());
});

test("a switch during AGY init never sends a new prompt through the stale child", async t => {
  const { AgyAgentClient, client, children } = fixture(t, { manualInit: true });
  let marker = "a";
  AgyAgentClient.readAccountMarker = () => marker;
  const send = client.prompt("new login");
  await turn();
  marker = "b";
  children[0].init();
  await turn();
  assert.deepEqual(children[0].writes, []);
  assert.equal(children.length, 2);
  children[1].init();
  assert.equal((await send).success, true);
  assert.deepEqual(children[1].writes, ["new login"]);
  children[1].frame(result());
});

test("cleared or superseded AGY model probes cannot re-populate the new account's catalog", async t => {
  const callbacks = [];
  const { AgyAgentClient } = fixture(t, { execFile: (_, _args, _options, cb) => callbacks.push(cb) });
  const get = force => AgyAgentClient.getAvailableModels("agy", { force });
  let marker = "a";
  AgyAgentClient.readAccountMarker = () => marker;
  const stale = get(false);
  AgyAgentClient.clearModelsCache();
  const fresh = get(false);
  callbacks[1](null, "gemini-4-neon-high\tGemini 4 Neon (High)\n");
  assert.equal((await fresh)[0].id, next);
  callbacks[0](null, "gemini-4-neon-medium\tGemini 4 Neon (Medium)\n");
  assert.deepEqual(await stale, []);
  assert.equal((await get(false))[0].id, next);
  marker = "b";
  const otherAccount = get(false);
  assert.equal(callbacks.length, 3);
  callbacks[2](null, "gemini-4-neon-medium\tGemini 4 Neon (Medium)\n");
  assert.equal((await otherAccount)[0].id, model);
  const first = get(true), second = get(true);
  callbacks[4](null, "gemini-4-neon-high\tGemini 4 Neon (High)\n");
  callbacks[3](null, "gemini-4-neon-medium\tGemini 4 Neon (Medium)\n");
  assert.equal((await second)[0].id, next);
  await first;
  assert.equal((await get(false))[0].id, next);
});

test("overlapping quota cards share forced probes, and late responses cannot overwrite a new login or manual check", async () => {
  const probe = await build({ entryPoints: [root + "AgyAgentClient.ts"], bundle: true, write: false,
    platform: "node", format: "cjs", external: ["./AgyAccounts", "child_process"] });
  const mod = new Module(root + "agy-quota-order.cjs");
  mod.paths = Module._nodeModulePaths(root);
  const orig = mod.require.bind(mod);
  const pending = [];
  let email = "first@example.com";
  mod.require = name => name === "./AgyAccounts" ? {
    resolveActiveAgyAccountEmail: () => email,
    readCachedAgyQuotaStatus: () => null,
    clearCachedAgyQuotaStatus: () => {},
    fetchDirectAgyQuotaStatus: () => {
      const owner = email;
      return new Promise(resolve => pending.push(value =>
        resolve({ ok: true, email: owner, data: { groups: [{ name: value }], fetchedAt: Date.now() } })));
    },
  } : name === "child_process" ? { execFile: () => assert.fail("stale response attempted fallback") } : orig(name);
  mod._compile(probe.outputFiles[0].text, root + "agy-quota-order.cjs");
  const Client = mod.exports.AgyAgentClient;
  const query = (manual = false) => Client.getQuotaStatus("agy", { force: true, manual });
  const first = query(), second = query();
  assert.equal(pending.length, 1);
  const manual = query(true);
  assert.equal(pending.length, 2);
  pending[1]("latest");
  assert.equal((await manual).success, true);
  pending[0]("old");
  await Promise.all([first, second]);
  assert.equal(Client.getCachedQuotaStatus().groups[0].name, "latest");
  const stale = query();
  email = "second@example.com";
  Client.clearModelsCache();
  const fresh = query();
  pending[3]("new login");
  assert.equal((await fresh).success, true);
  pending[2]("stale");
  assert.equal((await stale).success, false);
  assert.equal(Client.getCachedQuotaStatus().groups[0].name, "new login");
});

test("failed AGY resume restores unflushed local replies and retry state in the previous conversation", async t => {
  const { client, children } = fixture(t, { conversationId: id });
  await client.prompt("first");
  children[0].frame(result("not on disk"));
  await client.prompt("second");
  children[0].frame(failure);
  const retry = client.retryablePrompt;
  assert.ok(retry);
  const target = "22222222-2222-4222-8222-222222222222";
  const response = await client.switchSessionInternal(target);
  assert.equal(response.success, false);
  assert.equal(client.getConversationId(), id);
  assert.equal(client.retryablePrompt, retry);
  const { data } = await client.getMessages({ limit: 0 });
  assert.deepEqual(data.messages.map(m => m.content[0].text), ["first", "not on disk", "second"]);
  assert.equal((await client.getLastAssistantText()).data.text, "not on disk");
});
