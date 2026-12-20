import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { Module } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const realCli = process.env.PIMATE_TEST_REAL_DSH;

async function loadClient(webMock) {
  const bundle = await build({
    entryPoints: [join(root, "DshAgentClient.ts")], bundle: true, write: false,
    platform: "node", format: "cjs",
    external: webMock ? ["./DshWebTransport"] : [],
  });
  const filename = join(root, "dsh-test.cjs");
  const compiled = new Module(filename);
  compiled.filename = filename;
  compiled.paths = Module._nodeModulePaths(root);
  const original = compiled.require.bind(compiled);
  if (webMock) compiled.require = name => name === "./DshWebTransport" ? { DshWebTransport: webMock } : original(name);
  compiled._compile(bundle.outputFiles[0].text, filename);
  return compiled.exports.DshAgentClient;
}

async function loadTransport() {
  const bundle = await build({
    entryPoints: [join(root, "DshWebTransport.ts")], bundle: true, write: false,
    platform: "node", format: "cjs", external: ["ws"],
  });
  const filename = join(root, "dsh-transport-test.cjs");
  const compiled = new Module(filename);
  compiled.paths = Module._nodeModulePaths(root);
  compiled._compile(bundle.outputFiles[0].text, filename);
  return compiled.exports.DshWebTransport;
}

test("a DSH session stream ending cannot disconnect other tabs, but losing approvals disconnects the host", async () => {
  const Transport = await loadTransport();
  let disconnected = 0;
  const web = new Transport(() => { disconnected++; });
  const requests = [], errors = [], events = [];
  web.socket = { readyState: 1, send: data => requests.push(JSON.parse(data)), terminate() {} };
  const receive = frame => web.receive(Buffer.from(JSON.stringify(frame)));
  web.subscribe("$events", {}, () => {}, e => errors.push(e));
  web.subscribe("session/follow", {}, () => {}, e => errors.push(e));
  web.subscribe("session/follow", {}, v => events.push(v), e => errors.push(e));
  const [host, first, second] = requests;
  receive({ type: "end", streamId: first.streamId });
  assert.equal(disconnected, 0);
  assert.equal(errors.length, 1);
  receive({ type: "item", streamId: second.streamId, value: "still connected" });
  assert.deepEqual(events, ["still connected"]);
  receive({ type: "end", streamId: host.streamId });
  assert.equal(disconnected, 1);
  await web.close();
});

test("DSH transport removes a subscription when its open frame cannot be sent", async () => {
  const Transport = await loadTransport();
  const web = new Transport(() => {});
  web.socket = { readyState: 1, send() { throw new Error("socket lost"); }, terminate() {} };
  assert.throws(() => web.subscribe("session/follow", {}, () => {}, () => {}), /socket lost/);
  assert.equal(web.streams.size, 0);
  await web.close();
});

test("DSH keeps just the committed answer across retries, duplicate chunks and corrected final text", async () => {
  const Dsh = await loadClient();
  const client = new Dsh({ cwd: root });
  const events = [];
  client.on("event", event => events.push(event));
  const turn = { seen: 0, claimed: true, step: "", blocks: new Map(), content: [], tools: new Map() };
  const start = attemptId => client.acceptStream(turn, { type: "start", attemptId, turn: 1, step: 0 });
  const chunk = (attemptId, index, text, reasoning = false) => client.acceptStream(turn, {
    type: "chunk", attemptId, index,
    chunk: { index: reasoning ? 0 : 1, type: reasoning ? "reasoning-delta" : "text-delta", text },
  });
  start("one");
  chunk("one", 0, "discarded");
  client.acceptStream(turn, { type: "end", attemptId: "one", outcome: { kind: "abandoned" } });
  start("two");
  chunk("one", 1, "stale");
  chunk("two", 0, "working", true);
  chunk("two", 1, "draft");
  chunk("two", 1, "draft");
  assert.deepEqual(turn.content.map(b => b.thinking ?? b.text), ["working", "draft"]);
  const final = { type: "assistant/message", seq: 1, data: { turn: 1, step: 0,
    message: { content: [{ type: "reasoning", text: "working" }, { type: "text", text: "final" }] } } };
  client.acceptRecord(turn, final);
  chunk("two", 2, "late");
  assert.deepEqual(turn.content.map(b => b.thinking ?? b.text), ["working", "final"]);
  assert.ok(events.some(e => e.assistantMessageEvent?.type === "thinking_end"));
  assert.ok(!events.some(e => e.assistantMessageEvent?.delta === "stale"));
});

test("DSH Web hydrates fixed-cut history across pages and keeps new output separate", async t => {
  const cwd = await realpath(root);
  const route = { provider: "native", model: "flash", reasoningEffort: "high" };
  const entry = (seq, type, data) => ({ type: "event", event: { seq, type, data } });
  const pages = [];
  let disconnectBeforeSend = false;
  let promptCount = 0;
  let promptAccepted;
  let stopRpcStarted;
  const stopApprovalAnswers = [];
  const stopApprovalEvents = [];
  let finishStopRpc;
  class WebFixture {
    async start(_launch, workspace, _patch, interaction) {
      assert.equal(workspace, cwd);
      this.interaction = interaction;
    }
    close() {}
    waitUntilReady(register) { return new Promise(register); }
    subscribe(endpoint, _args, receive, fail) {
      assert.equal(endpoint, "session/follow");
      this.receive = receive;
      receive({ type: "snapshot", cursor: 8 });
      if (disconnectBeforeSend) fail(new Error("DSH Web event stream ended."));
      return () => { this.receive = undefined; };
    }
    event(seq, type, data) { this.receive({ type: "event", event: entry(seq, type, data).event }); }
    async answer(id, value) {
      if (id === "stop-permit") {
        stopApprovalAnswers.push(value);
        return;
      }
      assert.equal(id, "permit");
      assert.equal(value, "rejected");
      this.event(11, "tool/result", { message: { toolCallId: "read", isError: true, content: [{ type: "text", text: "Rejected" }] } });
      this.receive({ type: "assistant-stream", frame: { type: "start", turn: 8, step: 0 } });
      this.receive({ type: "assistant-stream", frame: { type: "chunk", chunk: { type: "text-delta", index: 0, text: "Replies" } } });
      this.event(12, "assistant/message", { turn: 8, step: 0, message: { content: [{ type: "text", text: "Replies" }] } });
      this.event(13, "turn/end", { reason: { kind: "completed" } });
    }
    async call(method, args) {
      const request = args?.request;
      switch (method) {
        case "session/modelCatalog": return { default: route, groups: [{ id: "native", models: [
          { id: "flash", name: "Flash", reasoning: { efforts: [{ id: "high" }] } },
        ] }] };
        case "session/list": return { items: [
          { sessionId: "previous", cwd, title: "Native title" },
          { sessionId: "elsewhere", cwd: tmpdir() },
        ] };
        case "session/projections": return { asOfSeq: 8, values: {
          modelSelection: { next: route }, permissions: { currentValue: "workspace-write" },
        } };
        case "session/page":
          assert.equal(request.throughSeq, 8);
          pages.push(request.beforeSeq);
          return request.beforeSeq === undefined
            ? { hasMore: true, records: [entry(7, "tool/call", { callId: "first", name: "read" }),
              entry(8, "tool/result", { message: { toolCallId: "first", content: [{ type: "text", text: "tool text" }] } })] }
            : { hasMore: false, records: [entry(1, "sandbox/mode", { mode: "workspace-write" }), entry(2, "approval/policy", { policy: "ask" }),
              entry(3, "user/message", { source: { kind: "user" }, content: [{ type: "text", text: "first question" }] }),
              entry(5, "assistant/message", { message: { content: [{ type: "reasoning", text: "thinking" }, { type: "text", text: "first answer" }] } })] };
        case "commands/execute": return { result: { kind: "success" } };
        case "session/state": return { running: false, queue: [] };
        case "session/prompt":
          promptCount++;
          this.event(9, "user/message", { source: { kind: "user", rpcId: request.requestId } });
          if (request.content[0].text === "Stop this request") {
            this.interaction({ type: "waterfall", eventId: "stop-permit", agentId: "previous",
              event: "approval/request", request: { callId: "stop-tool" } });
            this.event(10, "tool/call", { callId: "stop-tool", name: "read", arguments: { path: "note.md" } });
            promptAccepted();
            return { accepted: true };
          }
          this.interaction({ type: "waterfall", eventId: "permit", agentId: "previous", event: "approval/request", request: { callId: "read" } });
          this.event(10, "tool/call", { callId: "read", name: "read", arguments: { path: "note.md" } });
          return { accepted: true };
        case "session/cancel":
          this.event(11, "turn/end", { reason: { kind: "cancelled" } });
          return new Promise(resolve => {
            finishStopRpc = () => resolve({ accepted: true });
            stopRpcStarted();
          });
        default: assert.fail(method);
      }
    }
  }

  const DshClient = await loadClient(WebFixture);
  const client = new DshClient({ cwd, sessionId: "previous" });
  t.after(() => client.destroy());
  await client.start();
  assert.equal((await client.getState()).data.model.name, "Flash");
  assert.deepEqual((await client.listNativeSessions()).map(row => row.title), ["Native title"]);
  assert.equal((await client.switchSession("elsewhere")).success, false);
  const history = await client.getMessages();
  assert.equal(history.success, true);
  assert.deepEqual(pages, [undefined, 7]);
  assert.deepEqual(history.data.messages.map(message => message.role), ["user", "assistant", "toolResult"]);
  assert.equal(history.data.messages[1].content[0].thinking, "thinking");
  assert.equal(history.data.messages[2].content[0].text, "tool text");
  assert.equal((await client.getLastAssistantText()).data.text, "first answer");

  pages.length = 0;
  const firstPage = await client.getHistoryPage(50);
  assert.deepEqual(pages, [undefined]);
  assert.deepEqual(firstPage.next, { throughSeq: 8, beforeSeq: 7 });
  const earlierPage = await client.getHistoryPage(50, firstPage.next);
  assert.deepEqual(pages, [undefined, 7]);
  assert.equal(earlierPage.next, undefined);
  assert.equal(earlierPage.messages[0].role, "user");

  const events = [];
  const complete = new Promise(resolve => client.on("event", event => {
    events.push(event);
    if (event.type === "extension_ui_request" && event.id === "ui:permit") {
      client.sendUIResponse(event.id, { confirmed: false });
    }
    if (event.type === "agent_settled") resolve();
  }));
  assert.equal((await client.prompt("A new question")).success, true);
  await complete;
  assert.equal(events.find(event => event.type === "extension_ui_request").allowEnabled, true);
  assert.equal((await client.getLastAssistantText()).data.text, "Replies");

  client.on("event", event => {
    if (event.id === "ui:stop-permit") stopApprovalEvents.push(event.type);
  });
  const stopStarted = new Promise(resolve => { stopRpcStarted = resolve; });
  const stopPromptAccepted = new Promise(resolve => { promptAccepted = resolve; });
  const turnAfterStop = new Promise(resolve => {
    const listener = event => {
      if (event.type !== "agent_settled") return;
      client.off("event", listener);
      resolve(event);
    };
    client.on("event", listener);
  });
  assert.equal((await client.prompt("Stop this request")).success, true);
  await stopPromptAccepted;
  const stop = client.abort();
  await stopStarted;
  assert.equal((await client.prompt("Too early")).success, false);
  finishStopRpc();
  await stop;
  await turnAfterStop;
  assert.deepEqual(stopApprovalAnswers, ["rejected"]);
  assert.deepEqual(stopApprovalEvents, ["extension_ui_request", "extension_ui_cancelled"]);

  const promptsBeforeDisconnect = promptCount;
  disconnectBeforeSend = true;
  const failures = [];
  const failed = new Promise(resolve => client.on("event", event => {
    failures.push(event);
    if (event.type === "agent_settled") resolve(event);
  }));
  assert.equal((await client.prompt("This must stay local")).success, true);
  assert.equal((await failed).preserveDisplayedMessages, true);
  assert.equal(promptCount, promptsBeforeDisconnect);
  assert.equal(failures.find(event => event.assistantMessageEvent?.type === "error")
    .assistantMessageEvent.reason, "DSH Web event stream ended.");
});

test("installed DSH migrates an ACP conversation and continues it over Web", {
  timeout: 90_000, skip: !realCli,
}, async t => {
  const isolated = await mkdtemp(join(tmpdir(), "pimate-dsh-web-test-"));
  t.after(() => rm(isolated, { recursive: true, force: true }));

  // A local model fixture exercises the actual DSH process and protocol without
  // using the user's credentials or sending any Vault data to an external API.
  let streamed;
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      if (req.method !== "POST" || !req.url.includes("/messages")) return res.writeHead(404).end();
      const events = [
        { type: "message_start", message: { id: "msg_local", role: "assistant", model: "deepseek-flash", type: "message",
          content: [], stop_reason: null, usage: { input_tokens: 25, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Local DSH response" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
        { type: "message_stop" },
      ];
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const messages = JSON.parse(body).messages;
      const stop = JSON.stringify(messages?.at(-1)).includes("Please stop this fixture");
      for (const event of stop ? events.slice(0, 3) : events) {
        res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      if (stop) streamed?.();
      else res.end();
    });
  });
  await new Promise((resolve, reject) => server.listen(0, "127.0.0.1", resolve).once("error", reject));
  t.after(() => server.close());
  const env = { DSH_HOME: isolated, DEEPSEEK_API_KEY: "pimate-local-fixture",
    DEEPSEEK_BASE_URL: `http://127.0.0.1:${server.address().port}` };
  const original = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const cli = realCli === "1" ? "dsh" : realCli;
  const child = spawn(cli, ["--profile", "acp"], { cwd: isolated, env: process.env, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.resume();
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const acp = createInterface({ input: child.stdout });
  let requestId = 0;
  function call(method, params) {
    const id = ++requestId;
    return new Promise((resolve, reject) => {
      const listener = line => {
        const response = JSON.parse(line);
        if (response.id !== id) return;
        acp.off("line", listener);
        if (response.error) reject(new Error(`ACP failed at ${method}: ${response.error.message}`));
        else resolve(response.result);
      };
      acp.on("line", listener);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  await call("initialize", { protocolVersion: 1, clientCapabilities: {} });
  const { sessionId } = await call("session/new", { cwd: isolated, mcpServers: [] });
  assert.equal((await call("session/prompt", { sessionId, prompt: [{ type: "text", text: "Legacy ACP prompt" }] })).stopReason, "end_turn");
  await call("session/close", { sessionId });
  child.stdin.end();
  await once(child, "close");

  const DshClient = await loadClient();
  const client = new DshClient({ cliPath: cli, cwd: isolated, sessionId });
  t.after(() => client.destroy());
  await client.start();
  const history = await client.getMessages();
  assert.equal(history.success, true, history.error);
  assert.equal(history.data.messages[0].content[0].text, "Legacy ACP prompt");
  assert.equal(history.data.messages[1].content[0].text, "Local DSH response");
  assert.equal((await client.getLastAssistantText()).data.text, "Local DSH response");
  const sessionsBeforeSettings = (await client.listNativeSessions()).map(row => row.sessionId);
  const catalog = await DshClient.inspectDshModels(cli, isolated);
  assert.ok(catalog.models.length > 0);
  assert.deepEqual((await client.listNativeSessions()).map(row => row.sessionId), sessionsBeforeSettings);
  const managementLease = DshClient.acquireSettingsLease(cli, isolated);
  const management = await managementLease;
  t.after(() => management.release());
  const managementWeb = await management.ready;
  const dashboardUrl = new URL(managementWeb.getManagementUrl());
  assert.equal(dashboardUrl.hostname, "127.0.0.1");
  const opened = await fetch(dashboardUrl, { redirect: "manual" });
  assert.ok(opened.status >= 200 && opened.status < 400);
  assert.ok(opened.headers.get("set-cookie"));
  await opened.body?.cancel();
  const settings = await managementWeb.call("settings/describe");
  assert.equal(settings.writable, true);
  assert.ok(settings.namespaces.length > 0);
  assert.deepEqual((await DshClient.inspectDshModels(cli, isolated, managementLease)).models, catalog.models);
  assert.equal(managementWeb.getManagementUrl(), dashboardUrl.href);
  await management.release();
  const reported = [];
  const finished = new Promise(resolve => client.on("event", event => {
    reported.push(event);
    if (event.type === "agent_settled") resolve();
  }));
  assert.equal((await client.prompt("Next Web prompt")).success, true);
  await finished;
  const error = reported.find(event => event.assistantMessageEvent?.type === "error");
  assert.equal(error, undefined, error?.assistantMessageEvent?.reason);
  assert.equal((await client.getLastAssistantText()).data.text, "Local DSH response");
  const continued = await client.getMessages();
  assert.deepEqual(continued.data.messages.map(message => message.role), ["user", "assistant", "user", "assistant"]);
  assert.equal(reported.filter(event => event.assistantMessageEvent?.type === "text_delta")
    .map(event => event.assistantMessageEvent.delta).join(""), "Local DSH response");

  // Compare persisted DSH usage with the two deterministic mock completions.
  const usageBundle = await build({ entryPoints: [join(root, "DshUsageStore.ts")],
    bundle: true, write: false, platform: "node", format: "cjs" });
  const usage = new Module(join(root, "dsh-usage-integration.cjs"));
  usage._compile(usageBundle.outputFiles[0].text, join(root, "dsh-usage-integration.cjs"));
  const usageCache = usage.exports.scanDshUsageIncremental(join(isolated, "sessions"), join(isolated, "usage.json"));
  const files = Object.values(usageCache.perFile).filter(file => file.records.length > 0);
  const rows = files.flatMap(file => file.records);
  const requests = files.flatMap(file => file.requestRecords);
  assert.deepEqual(rows.map(row => row[8]), [30, 30]);
  assert.deepEqual(requests.map(row => row.slice(1)), rows.map(row => row.slice(1, 3)));
  assert.ok(rows.every(row => row[2] !== "unknown"));

  const second = new DshClient({ cliPath: cli, cwd: isolated });
  t.after(() => second.destroy());
  await second.start();
  assert.notEqual(second.getConversationId(), sessionId);
  assert.equal((await second.switchSession(sessionId)).success, false);
  const streaming = new Promise(resolve => { streamed = resolve; });
  const stopped = new Promise(resolve => client.on("event", event => {
    if (event.type === "agent_settled") resolve();
  }));
  assert.equal((await client.prompt("Please stop this fixture")).success, true);
  await streaming;
  assert.equal((await client.abort()).success, true);
  await stopped;
  await client.destroy();
  assert.equal((await second.switchSession(sessionId)).success, true);
  assert.equal((await second.getMessages()).success, true);
  await second.destroy();
});
