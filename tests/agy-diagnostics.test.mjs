import assert from "node:assert/strict";
import { test } from "node:test";
import { Module } from "node:module";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// Exercise the real adapter with synthetic AGY frames, without starting AGY,
// spending tokens, writing vault files, or reading the user's conversations.
const root = fileURLToPath(new URL("../", import.meta.url));
const bundle = await build({
  stdin: { contents: 'export * from "./AgyAgentClient"; export * from "./AgyDiagnostics"; export * from "./AgyUsageStore";', resolveDir: root },
  bundle: true, write: false, platform: "node", format: "cjs", logLevel: "silent",
});
const compiled = new Module(`${root}agy-test.cjs`);
compiled.paths = Module._nodeModulePaths(root);
compiled._compile(bundle.outputFiles[0].text, compiled.filename = `${root}agy-test.cjs`);
const { AgyAgentClient, AgyDiagnosticStore, AgyUsageStore, classifyAgyFailure, sanitizeAgyDiagnostic } = compiled.exports;
const records = [];
const writeDiagnostic = AgyDiagnosticStore.record;
AgyDiagnosticStore.record = (entry) => records.push(entry);
const usageSnapshots = [];
const writeUsage = AgyUsageStore.record;
const readUsage = AgyUsageStore.getLatest;
AgyUsageStore.record = (snapshot) => usageSnapshots.push(snapshot);
AgyUsageStore.getLatest = async () => null;
test.after(() => {
  AgyDiagnosticStore.record = writeDiagnostic;
  AgyUsageStore.record = writeUsage;
  AgyUsageStore.getLatest = readUsage;
});

test("AGY deletion validates IDs and removes only the requested conversation", async () => {
  const home = await fs.mkdtemp(join(tmpdir(), "pimate-agy-delete-"));
  const oldHome = process.env.HOME;
  const directory = join(home, ".gemini", "antigravity-cli", "conversations");
  const brainDir = join(home, ".gemini", "antigravity-cli", "brain");
  const id = "12345678-1234-4234-8234-123456789abc";
  const orphanId = "22345678-1234-4234-8234-123456789abf";
  const other = "12345678-1234-4234-8234-123456789abd";
  const executable = join(home, "agy");
  await fs.mkdir(directory, { recursive: true });
  await fs.mkdir(join(brainDir, id, ".system_generated", "logs"), { recursive: true });
  await fs.mkdir(join(brainDir, orphanId, ".system_generated", "logs"), { recursive: true });
  await fs.mkdir(join(brainDir, other, ".system_generated", "logs"), { recursive: true });
  await fs.writeFile(join(directory, `${id}.db`), "target");
  await fs.writeFile(join(directory, `${other}.db`), "other");
  await fs.writeFile(join(brainDir, id, ".system_generated", "logs", "transcript.jsonl"), "{}\n");
  await fs.writeFile(join(brainDir, orphanId, ".system_generated", "logs", "transcript.jsonl"), "{}\n");
  await fs.writeFile(join(brainDir, other, ".system_generated", "logs", "transcript.jsonl"), "{}\n");
  // Simulate real `agy conversations clean`: removes `<id>.db` only, leaving `brain/<id>`.
  await fs.writeFile(executable, '#!/bin/sh\n[ "$1" = conversations ] && [ "$2" = clean ] && [ "$3" = --yes ] || exit 1\nrm -- "$HOME/.gemini/antigravity-cli/conversations/$4.db"\n', { mode: 0o700 });
  process.env.HOME = home;
  try {
    await assert.rejects(AgyAgentClient.deleteConversation("--yes", executable), /Invalid conversation ID/);
    await AgyAgentClient.deleteConversation(id, executable);
    assert.equal(AgyAgentClient.conversationExists(id), false);
    // Deleting an orphan brain directory whose .db is already gone succeeds cleanly.
    await AgyAgentClient.deleteConversation(orphanId, executable);
    assert.equal(AgyAgentClient.conversationExists(orphanId), false);
    assert.equal(AgyAgentClient.conversationExists(other), true);
  } finally {
    process.env.HOME = oldHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

function session() {
  records.length = 0;
  usageSnapshots.length = 0;
  const client = new AgyAgentClient({ trackUsage: false });
  const events = [], writes = [];
  client.process = { stdin: { write: (value) => writes.push(value) } };
  client.on("event", (event) => events.push(event));
  client.beginPrompt("Synthetic request");
  return { client, events, writes };
}
function terminal(client, status, error = "", response) {
  client.handleAgyEvent({ event: "result", result: { status, error, response } });
}
const errors = (events) => events.filter(e => e.assistantMessageEvent?.type === "error").map(e => e.assistantMessageEvent);

test("requesting full AGY history upgrades a previously limited cache", async () => {
  const client = new AgyAgentClient({ trackUsage: false });
  client.conversationId = "synthetic-history";
  const messages = Array.from({ length: 230 }, (_, i) => ({ role: "user", content: `history ${i}` }));
  const reads = [];
  client.loadTranscriptHistory = limit => {
    reads.push(limit);
    return limit > 0 ? messages.slice(-limit) : messages;
  };
  assert.equal((await client.getMessages({ limit: 100 })).data.messages.length, 100);
  const full = await client.getMessages({ limit: 0 });
  assert.equal(full.data.messages.length, 230);
  assert.equal(full.data.partialHistory, false);
  assert.deepEqual(full.data.messages, messages);
  await client.getMessages({ limit: 0 });
  assert.deepEqual(reads, [100, 0]);
});

test("full history restores records beyond the 2MB AGY transcript tail", async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), "pimate-history-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const client = new AgyAgentClient({ trackUsage: false });
  client.conversationId = "synthetic-session";
  client.getAgyDataDir = () => dir;
  const logDir = join(dir, "brain", "synthetic-session", ".system_generated", "logs");
  await fs.mkdir(logDir, { recursive: true });
  const entries = Array.from({ length: 240 }, (_, i) => ({
    type: "USER_INPUT", content: `record-${i}:` + "x".repeat(12000),
  }));
  await fs.writeFile(join(logDir, "transcript.jsonl"), entries.map(e => JSON.stringify(e)).join("\n") + "\n");
  const limited = await client.getMessages({ limit: 100 });
  assert.equal(limited.data.messages.length, 100);
  const older = await client.getOlderHistoryPage(100, 50);
  assert.equal(older.before, 90);
  assert.equal(older.total, 240);
  assert.deepEqual(older.messages.map(m => m.content[0].text), entries.slice(90, 140).map(e => e.content));
  const another = await client.getOlderHistoryPage(150, 50, older.before);
  assert.equal(another.before, 40);
  assert.equal(another.messages.length, 50);
  assert.equal(client.historyMessages.length, 100);
  const full = await client.getMessages({ limit: 0 });
  assert.equal(full.data.messages.length, 240);
  assert.equal(full.data.messages[0].content[0].text, entries[0].content);
  assert.equal(full.data.messages.at(-1).content[0].text, entries.at(-1).content);
});

test("stream interruption and remote cancellation never imply a local Stop", () => {
  for (const [reason, status, expected] of [
    ["The stream was interrupted. Please continue the task you were working on.", "ERROR", "network"],
    ["Operation aborted by user", "ERROR", "interrupted"],
    ["", "CANCELLED", "interrupted"],
    ["context canceled", "ERROR", "interrupted"],
    ["timeout waiting for response", "ERROR", "timeout"],
    ["Process exited with code 1", "ERROR", "process"],
    ["INVALID_ARGUMENT (400)", "ERROR", "unknown"],
    ["Your previous response was blocked by content safety filters", "ERROR", "content_safety"],
  ]) {
    assert.equal(classifyAgyFailure(reason, false, status), expected);
    assert.equal(classifyAgyFailure(reason, true, status), "cancelled");
  }
});

test("safety-filtered terminal result keeps visible text, is not retryable, and persists observed usage", () => {
  const client = new AgyAgentClient({
    conversationId: "11111111-1111-4111-8111-111111111111",
    modelId: "gemini-3.8-flash-high",
  });
  const events = [];
  client.process = { stdin: { write: () => {} } };
  // This test exercises the usage journal only; keep its synthetic prompt
  // from touching the user's independent request ledger.
  client.persistRequestRecord = () => {};
  client.on("event", (event) => events.push(event));
  client.beginPrompt("Synthetic request");
  client.handleAgyEvent({
    event: "step_update",
    step_update: {
      step_type: "agent_response",
      text_delta: "A visible answer before the safety result.",
      usage: {
        input_tokens: 120,
        output_tokens: 80,
        thinking_tokens: 20,
        cache_read_tokens: 900,
        total_tokens: 200,
      },
    },
  });
  terminal(
    client,
    "ERROR",
    "Your previous response was blocked by content safety filters: The model output could not be generated. Retries remaining: 3"
  );
  const error = errors(events)[0];
  assert.equal(error.errorCategory, "content_safety");
  assert.equal(error.receivedModelOutput, true);
  assert.equal(error.retryable, false);
  assert.equal(usageSnapshots.length, 1);
  assert.deepEqual(usageSnapshots[0].cumulative, {
    input: 120, output: 80, thinking: 20, cacheRead: 900, total: 200,
  });
  assert.equal(records[0].category, "content_safety");
});

test("content safety failures are never offered for replay even without streamed text", () => {
  const { client, events } = session();
  terminal(client, "ERROR", "Blocked by content safety filters");
  assert.equal(errors(events)[0].errorCategory, "content_safety");
  assert.equal(errors(events)[0].retryable, false);
});

test("completed text followed by stream failure retains reason, reply, and disallows replay", async () => {
  const { client, events, writes } = session();
  client.handleAgyEvent({ event: "step_update", step_update: { step_type: "tool", step_index: 1, state: "DONE", tool_name: "write_to_file" } });
  client.handleAgyEvent({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "Files updated. Finished." } });
  client.recordTurnStderr("ERROR: logging before google.Init: I0905 09:00:00 quota_manager.go: doRefreshQuota\ncontext canceled\n");
  const reason = "The stream was interrupted. Please continue the task you were working on.";
  terminal(client, "ERROR", reason);
  assert.equal(errors(events)[0].reason, reason);
  assert.equal(errors(events)[0].errorCategory, "network");
  assert.equal(errors(events)[0].retryable, false);
  assert.equal(errors(events)[0].receivedModelOutput, true);
  assert.equal(errors(events)[0].hadToolActivity, true);
  assert.equal(writes.length, 1);
  assert.equal(records[0].stopRequested, false);
  assert.equal(records[0].error, reason);
  assert.equal(records[0].status, "ERROR");
  assert.equal(records[0].hadToolActivity, true);
  assert.equal(records[0].receivedModelOutput, true);
  assert.ok(!JSON.stringify(records[0]).includes("Files updated"));
  assert.ok(!errors(events)[0].diagnostic?.includes("doRefreshQuota"));
  assert.equal(events.filter(e => e.type === "agent_settled").length, 1);
  const history = (await client.getMessages()).data.messages;
  const reply = history.find((message) => message.role === "assistant");
  assert.equal(reply?.content.find((block) => block.type === "text")?.text, "Files updated. Finished.");
});

test("final-only failed response is rendered and retained in history", async () => {
  const { client, events } = session();
  terminal(client, "ERROR", "The stream was interrupted", "The answer was completed before close.");
  const textDeltas = events
    .filter((event) => event.assistantMessageEvent?.type === "text_delta")
    .map((event) => event.assistantMessageEvent.delta);
  assert.deepEqual(textDeltas, ["The answer was completed before close."]);
  assert.equal(errors(events)[0].receivedModelOutput, true);
  const history = (await client.getMessages()).data.messages;
  assert.equal(
    history.find((message) => message.role === "assistant")?.content[0]?.text,
    "The answer was completed before close."
  );
});

test("invalidating AGY history reloads the native transcript after a tab switch", async () => {
  const client = new AgyAgentClient({
    conversationId: "synthetic-conversation",
    trackUsage: false,
  });
  client.process = { stdin: { write: () => {} } };
  let loads = 0;
  let persisted = [];
  client.loadTranscriptHistory = () => {
    loads++;
    return persisted;
  };

  await client.getMessages({ limit: 100 });
  assert.equal(loads, 1);
  client.beginPrompt("A request with a late transcript flush");
  client.handleAgyEvent({
    event: "step_update",
    step_update: { step_type: "agent_response", text_delta: "Reply survives switching." },
  });
  terminal(client, "ERROR", "The stream was interrupted");

  persisted = [
    { role: "user", content: [{ type: "text", text: "A request with a late transcript flush" }] },
    { role: "assistant", content: [{ type: "text", text: "Reply survives switching." }] },
  ];
  client.invalidateHistoryCache();
  const reloaded = (await client.getMessages({ limit: 100 })).data.messages;
  // Before sending, upgrade the initial limited read to a complete baseline
  // so identical user prompts can be matched to their actual native turn.
  assert.equal(loads, 3);
  assert.equal(
    reloaded.filter((message) => message.role === "assistant").length,
    1
  );
  assert.equal(reloaded.at(-1).content[0].text, "Reply survives switching.");
});

test("actual abort is cancelled, suppresses diagnostics, and resets on the next prompt", async () => {
  const { client, events } = session();
  client.recordTurnStderr("error: unrelated browser problem\n");
  // The already-exited-child branch settles without signalling a real process.
  client.process.exitCode = 0;
  await client.abort();
  assert.equal(errors(events)[0].errorCategory, "cancelled");
  assert.equal(errors(events)[0].diagnostic, undefined);
  assert.equal(errors(events)[0].retryable, false);
  assert.equal(records[0].stopRequested, true);
  client.beginPrompt("Next synthetic request");
  terminal(client, "ERROR", "The stream was interrupted");
  assert.equal(errors(events)[1].errorCategory, "network");
  assert.equal(records[1].stopRequested, false);
});

test("successful final-only response is recorded as success without an error", () => {
  const { client, events } = session();
  terminal(client, "SUCCESS", "", "Final-only text");
  assert.equal(errors(events).length, 0);
  assert.equal(records[0].status, "SUCCESS");
  assert.equal(records[0].responseChars, "Final-only text".length);
  assert.equal(records[0].receivedModelOutput, true);
  assert.ok(!JSON.stringify(records[0]).includes("Final-only text"));
  terminal(client, "ERROR", "late duplicate");
  assert.equal(records.length, 1);
  assert.equal(errors(events).length, 0);
});

test("remote cancellation preserves AGY wording without asserting user action", () => {
  const { client, events } = session();
  terminal(client, "CANCELLED", "Remote task cancelled");
  assert.equal(errors(events)[0].errorCategory, "interrupted");
  assert.equal(errors(events)[0].reason, "Remote task cancelled");
  assert.equal(records[0].stopRequested, false);
});

test("SIGINT result retains backend wording while recording the local stop request", async () => {
  const { client, events } = session();
  const child = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.kill = (signal) => {
    assert.equal(signal, "SIGINT");
    terminal(client, "CANCELLED", "Request interrupted");
    child.exitCode = 0;
    child.emit("close", 0);
    return true;
  };
  client.process = child;
  await client.abort();
  assert.equal(errors(events)[0].errorCategory, "cancelled");
  assert.equal(records[0].error, "Request interrupted");
  assert.equal(records[0].stopRequested, true);
});

test("UI error data redacts email and credentials", () => {
  const { client, events } = session();
  terminal(client, "ERROR", 'Request failed for demo@example.com api_key="private-example-key"');
  assert.ok(!errors(events)[0].reason.includes("demo@example.com"));
  assert.ok(!errors(events)[0].reason.includes("private-example-key"));
});

test("diagnostics remove common secrets, account paths and URL credentials", () => {
  const text = sanitizeAgyDiagnostic([
    'email=demo@example.com access_token="private-example-token"',
    'Authorization: Bearer private-example-bearer',
    '{"refresh_token":"private-example-refresh"}',
    'https://demo:private-example-pass@example.com/path?key=private-example-url',
    '/Users/Example/Private Vault/file.md',
    'C:\\Users\\Example\\Private Vault\\file.md',
  ].join("\n"));
  assert.ok(!/demo@example|private-example|Private Vault/.test(text));
  assert.ok(text.includes("[email]"));
  assert.ok(text.includes("[local path]"));
});

test("journal rotates, redacts before storage and excludes conversation payloads", async (t) => {
  const originals = Object.fromEntries(["mkdir", "stat", "rename", "appendFile"].map(k => [k, fs[k]]));
  t.after(() => Object.assign(fs, originals));
  const calls = [];
  fs.mkdir = async () => {};
  fs.stat = async () => ({ size: 256 * 1024 });
  fs.rename = async (from, to) => { calls.push({ from, to }); };
  fs.appendFile = async (file, line, options) => { calls.push({ file, line, options }); };
  writeDiagnostic.call(AgyDiagnosticStore, {
    at: new Date().toISOString(), conversationId: null,
    source: "result", status: "ERROR", error: "demo@example.com api_key=private-key",
    stopRequested: false, receivedModelOutput: true, hadToolActivity: true, responseChars: 10,
    response: "PRIVATE CONVERSATION", prompt: "PRIVATE PROMPT",
  }, "/synthetic-private-vault");
  await AgyDiagnosticStore.tail;
  assert.equal(calls.length, 2);
  assert.equal(calls[0].to, `${calls[0].from}.previous`);
  const saved = JSON.parse(calls[1].line);
  assert.equal(saved.status, "ERROR");
  assert.equal(calls[1].options.mode, 0o600);
  assert.ok(!/demo@example|private-key|PRIVATE CONVERSATION|PRIVATE PROMPT/.test(calls[1].line));
  assert.ok(!calls[1].file.includes("synthetic-private-vault"));
});

test("invalidateHistoryCacheIfStale skips reload when transcript stat is unchanged and reloads when modified", async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), "pimate-stale-test-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const convId = "11111111-1111-4111-8111-111111111111";
  const logDir = join(dir, "brain", convId, ".system_generated", "logs");
  await fs.mkdir(logDir, { recursive: true });
  const transcriptPath = join(logDir, "transcript.jsonl");
  await fs.writeFile(transcriptPath, JSON.stringify({ type: "USER_INPUT", content: "first" }) + "\n");

  const client = new AgyAgentClient({ conversationId: convId, trackUsage: false });
  client.getAgyDataDir = () => dir;

  assert.equal(client.invalidateHistoryCacheIfStale(), true);
  const first = (await client.getMessages({ limit: 100 })).data.messages;
  assert.equal(first.length, 1);

  assert.equal(client.invalidateHistoryCacheIfStale(), false);

  await fs.appendFile(transcriptPath, JSON.stringify({ type: "PLANNER_RESPONSE", content: "second" }) + "\n");
  assert.equal(client.invalidateHistoryCacheIfStale(), true);
  const second = (await client.getMessages({ limit: 100 })).data.messages;
  assert.equal(second.length, 2);
});

test("switchSession applies model/effort before start and setModel avoids duplicate restart for running orchestrator alias", async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), "pimate-switch-model-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const convId = "22222222-2222-4222-8222-222222222222";
  await fs.mkdir(join(dir, "brain", convId), { recursive: true });
  const origGetAgyDataDir = AgyAgentClient.getAgyDataDir;
  AgyAgentClient.getAgyDataDir = () => dir;
  t.after(() => { AgyAgentClient.getAgyDataDir = origGetAgyDataDir; });

  const client = new AgyAgentClient({ modelId: "gemini-4-hydrogen-medium", effort: "medium", trackUsage: false });
  let starts = 0;
  let restarts = 0;
  client.destroyInternal = async () => {};
  client.startInternal = async () => {
    starts++;
    client.process = { killed: false };
    client.currentModelId = "gemini-pro-orchestrator-argon";
  };
  client.restart = async () => { restarts++; };

  const res = await client.switchSession(convId, { modelId: "gemini-pro-orchestrator-g1-pro", effort: "high" });
  assert.equal(res.success, true);
  assert.equal(starts, 1);

  const cacheKey = client.getModelsCacheKey();
  AgyAgentClient.modelsCache.set(cacheKey, [
    { id: "gemini-pro-orchestrator-argon", provider: "antigravity", name: "Orchestrator" },
  ]);
  t.after(() => AgyAgentClient.modelsCache.delete(cacheKey));

  const setRes = await client.setModel("antigravity", "gemini-pro-orchestrator-g1-pro");
  assert.equal(setRes.success, true);
  assert.equal(restarts, 0);
});

test("listConversations caches results by metadata and directory mtimes", async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), "pimate-list-cache-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const convId = "33333333-3333-4333-8333-333333333333";
  await fs.mkdir(join(dir, "cache"), { recursive: true });
  await fs.mkdir(join(dir, "conversations"), { recursive: true });
  await fs.mkdir(join(dir, "brain", convId), { recursive: true });
  const metaPath = join(dir, "cache", "conversation_metadata.json");
  await fs.writeFile(metaPath, JSON.stringify({
    conversations: {
      [convId]: {
        summary: { ID: convId, Title: "First", NumSteps: 2, WorkspaceURIs: [] },
        last_modified_time: "2026-12-07T10:00:00Z",
      },
    },
  }));

  const origGetAgyDataDir = AgyAgentClient.getAgyDataDir;
  AgyAgentClient.getAgyDataDir = () => dir;
  t.after(() => { AgyAgentClient.getAgyDataDir = origGetAgyDataDir; });

  const first = AgyAgentClient.listConversations();
  assert.equal(first.length, 1);
  assert.equal(first[0].title, "First");
  first.push({ conversationId: "mutated", title: "", preview: "", mtime: 0, stepCount: 1, workspaceUris: [] });

  const second = AgyAgentClient.listConversations();
  assert.equal(second.length, 1);

  await fs.writeFile(metaPath, JSON.stringify({
    conversations: {
      [convId]: {
        summary: { ID: convId, Title: "Updated Title", NumSteps: 3, WorkspaceURIs: [] },
        last_modified_time: "2026-12-07T10:05:00Z",
      },
    },
  }));
  const third = AgyAgentClient.listConversations();
  assert.equal(third.length, 1);
  assert.equal(third[0].title, "Updated Title");
});

test("AGY compares file URLs without decoding percent escapes in native paths a second time", () => {
  const literal = AgyAgentClient.normalizeWorkspacePath("/example/one%20two");
  assert.notEqual(literal, AgyAgentClient.normalizeWorkspacePath("/example/one two"));
  assert.equal(AgyAgentClient.normalizeWorkspacePath(literal), literal);
  assert.equal(AgyAgentClient.normalizeWorkspacePath(12), "");
  if (process.platform === "win32") {
    assert.equal(AgyAgentClient.normalizeWorkspacePath("file:///C:/one%20two"), "C:/one two");
  } else {
    assert.equal(AgyAgentClient.belongsToWorkspace({ workspaceUris: ["file:///example/one%2520two"] }, literal), true);
    assert.equal(AgyAgentClient.belongsToWorkspace({ workspaceUris: ["file:///example/one%20two"] }, literal), false);
    assert.equal(AgyAgentClient.normalizeWorkspacePath("file:///example/one%2Ftwo"), "");
  }
});

test("multi-step turn overlay preserves text + toolCall + trailing text before transcript flush", async () => {
  const { client } = session();
  client.handleAgyEvent({
    event: "step_update",
    step_update: { step_type: "agent_response", text_delta: "Step 1: checking file." },
  });
  client.handleAgyEvent({
    event: "step_update",
    step_update: {
      step_type: "tool",
      step_index: 2,
      state: "DONE",
      tool_name: "view_file",
      tool_info: { parameters: { path: "note.md" }, output: "ok" },
    },
  });
  client.handleAgyEvent({
    event: "step_update",
    step_update: { step_type: "agent_response", text_delta: "Step 2: all done." },
  });
  terminal(client, "SUCCESS", "Step 2: all done.");
  const history = (await client.getMessages()).data.messages;
  const reply = history.find((m) => m.role === "assistant");
  assert.ok(reply);
  assert.deepEqual(
    reply.content.map((b) => b.type),
    ["text", "toolCall", "text"]
  );
  assert.equal(reply.content[0].text, "Step 1: checking file.");
  assert.equal(reply.content[1].name, "view_file");
  assert.equal(reply.content[2].text, "Step 2: all done.");
});

test("createTranscriptLineParser surfaces ERROR_MESSAGE entries and primeHistorySnapshot avoids stale reload", async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), "pimate-transcript-prime-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const convId = "44444444-4444-4444-8444-444444444444";
  const logsDir = join(dir, "brain", convId, ".system_generated", "logs");
  await fs.mkdir(logsDir, { recursive: true });
  const transcriptPath = join(logsDir, "transcript.jsonl");
  await fs.writeFile(
    transcriptPath,
    [
      JSON.stringify({ type: "USER_INPUT", content: "hi" }),
      JSON.stringify({ type: "ERROR_MESSAGE", error: "Quota exhausted" }),
    ].join("\n") + "\n"
  );

  const origGetAgyDataDir = AgyAgentClient.getAgyDataDir;
  AgyAgentClient.getAgyDataDir = () => dir;
  t.after(() => { AgyAgentClient.getAgyDataDir = origGetAgyDataDir; });

  const snapshot = AgyAgentClient.readTranscriptSnapshot(convId, 100, dir);
  assert.equal(snapshot.messages.length, 2);
  assert.equal(snapshot.messages[1].role, "assistant");
  assert.match(snapshot.messages[1].content[0].text, /Quota exhausted/);

  const client = new AgyAgentClient({ conversationId: convId, trackUsage: false });
  client.primeHistorySnapshot(convId, snapshot, 100);
  assert.equal(client.invalidateHistoryCacheIfStale(), false);
  const older = await client.getOlderHistoryPage(2, 50);
  assert.equal(older.messages.length, 0);
  assert.equal(older.before, 0);
});

test("limited AGY history and its pager include local-only turns without skipping native rows", async t => {
  const dir = await fs.mkdtemp(join(tmpdir(), "pimate-history-local-tail-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const conversationId = "11111111-1111-4111-8111-111111111111";
  const client = new AgyAgentClient({ conversationId, trackUsage: false });
  client.getAgyDataDir = () => dir;
  const logDir = join(dir, "brain", conversationId, ".system_generated", "logs");
  await fs.mkdir(logDir, { recursive: true });
  await fs.writeFile(join(logDir, "transcript.jsonl"),
    JSON.stringify({ type: "USER_INPUT", content: "persisted" }) + "\n");
  const message = (role, text) => ({ role, content: [{ type: "text", text }] });
  client.historyOverlayTurns = [{ ordinal: 2, user: message("user", "question"),
    assistant: message("assistant", "answer"), completed: true }];
  const tail = (await client.getMessages({ limit: 2 })).data;
  assert.deepEqual(tail.messages.map(m => m.content[0].text), ["question", "answer"]);
  assert.equal(tail.partialHistory, true);
  const older = await client.getOlderHistoryPage(2, 50);
  assert.deepEqual(older.messages.map(m => m.content[0].text), ["persisted"]);
  assert.equal(older.total, 3);
  const full = (await client.getMessages({ limit: 0 })).data;
  assert.deepEqual(full.messages.map(m => m.content[0].text), ["persisted", "question", "answer"]);
  const smaller = (await client.getMessages({ limit: 1 })).data;
  assert.deepEqual(smaller.messages.map(m => m.content[0].text), ["answer"]);
  assert.equal(smaller.partialHistory, true);
  const earlier = await client.getOlderHistoryPage(1, 1);
  assert.equal(earlier.messages[0].content[0].text, "question");
  const first = await client.getOlderHistoryPage(2, 1, earlier.before);
  assert.equal(first.messages[0].content[0].text, "persisted");
  assert.equal(first.before, 0);
});
