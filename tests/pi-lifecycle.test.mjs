import assert from "node:assert/strict";
import { test } from "node:test";
import { Module } from "node:module";
import { EventEmitter } from "node:events";
import * as childProcess from "node:child_process";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const bundle = await build({ entryPoints: [`${root}PiAgentClient.ts`], bundle: true,
  write: false, platform: "node", format: "cjs", external: ["child_process"] });
const children = [];
let replyToStartup = true;
let holdProxyLookup;
class Child extends EventEmitter {
  stdout = new EventEmitter(); stderr = new EventEmitter(); stdin = new EventEmitter();
  killed = false; exitCode = null; signalCode = null; signals = []; writes = [];
  ignoreTerm = false; ignoreKill = false;
  constructor() { super(); this.stdin.write = (text, callback) => {
    this.writes.push(text); callback?.(null);
    const req = JSON.parse(text);
    if (req.type === "get_state" && replyToStartup) queueMicrotask(() => this.stdout.emit("data", Buffer.from(JSON.stringify({ type: "response", id: req.id, command: req.type, success: true, data: {} }) + "\n")));
  }; }
  close(code = 0, signal = null) { this.exitCode = code; this.signalCode = signal; this.emit("close", code); }
  kill(signal) { this.killed = true; this.signals.push(signal);
    if (!(signal === "SIGTERM" ? this.ignoreTerm : this.ignoreKill)) this.close(null, signal);
    return true;
  }
}
const compiled = new Module(`${root}pi-lifecycle-test.cjs`);
compiled.paths = Module._nodeModulePaths(root);
const originalRequire = compiled.require.bind(compiled);
compiled.require = name => name === "child_process" ? { ...childProcess,
  execFile: (file, args, options, done) => {
    assert.equal(file, "/usr/sbin/scutil");
    assert.deepEqual(args, ["--proxy"]);
    if (holdProxyLookup) holdProxyLookup(done);
    else done(null, "HTTPSEnable : 0");
  },
  spawn: (executable, args, options) => {
    const child = new Child();
    child.spawnExecutable = executable;
    child.spawnArgs = args;
    child.spawnEnv = options?.env;
    children.push(child);
    return child;
  } } : originalRequire(name);
compiled._compile(bundle.outputFiles[0].text, compiled.filename = `${root}pi-lifecycle-test.cjs`);
const { PiAgentClient } = compiled.exports;
globalThis.window = globalThis;
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
const makeClient = () => new PiAgentClient({ piPath: "/nonexistent/pimate-test-pi", cwd: root });

test("concurrent starts share one process and exit rejects RPC immediately", async () => {
  const c = makeClient(), before = children.length;
  await Promise.all([c.start(), c.start(), c.start()]);
  assert.equal(children.length, before + 1);
  const rpc = c.getMessages(); const rejected = assert.rejects(rpc, /exited/);
  children.at(-1).close(1); await rejected;
  assert.equal(c.pendingRequests.size, 0); assert.equal(c.isRunning(), false);
  await c.destroy();
});

test("destroy escalates SIGTERM to SIGKILL despite killed=true", async () => {
  const c = makeClient(); await c.start(); const p = children.at(-1); p.ignoreTerm = true;
  await Promise.all([c.destroy(), c.destroy()]);
  assert.deepEqual(p.signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(p.signalCode, "SIGKILL");
});

test("normal exit is not force killed and repeated cleanup is idempotent", async () => {
  const c = makeClient(); await c.start(); const p = children.at(-1);
  await c.destroy(); await c.destroy();
  assert.deepEqual(p.signals, ["SIGTERM"]);
});

test("restart ignores old close/data/error and resets partial UTF-8 and JSON", async () => {
  const c = makeClient(), events = [], errors = [];
  c.on("event", e => events.push(e)); c.on("error", e => errors.push(e));
  await c.start(); const old = children.at(-1);
  old.stdout.emit("data", Buffer.from('{"type":"event","secret":'));
  old.stdout.emit("data", Buffer.from([0xe4, 0xb8]));
  await c.restart(); const current = children.at(-1);
  old.emit("close", 1); old.emit("error", new Error("old error"));
  old.stdout.emit("data", Buffer.from('{"type":"event","old":true}\n'));
  current.stdout.emit("data", Buffer.from('{"type":"event","new":true}\n'));
  assert.equal(c.process, current); assert.deepEqual(events, [{ type: "event", new: true }]);
  assert.deepEqual(errors, []); await c.destroy();
});

test("destroy during startup cancels readiness and leaves no process", async () => {
  replyToStartup = false;
  const c = makeClient();
  try {
    const started = c.start();
    const rejected = assert.rejects(started, /destroyed/i); await tick();
    const p = children.at(-1); await c.destroy(); await rejected;
    assert.equal(c.process, null); assert.deepEqual(p.signals, ["SIGTERM"]);
  } finally { replyToStartup = true; }
});

test("invalid stdout and stderr never print response or credential contents", async () => {
  const c = makeClient(); await c.start(); const p = children.at(-1);
  const logs = [], warn = console.warn; console.warn = (...args) => logs.push(args.join(" "));
  try {
    p.stdout.emit("data", Buffer.from('private-prompt sk-secret\n'));
    p.stderr.emit("data", Buffer.from('private-prompt sk-secret'));
  } finally { console.warn = warn; await c.destroy(); }
  assert.equal(logs.length, 2); assert.doesNotMatch(logs.join(" "), /private-prompt|sk-secret/);
});

test("startup waits for a successful state response", async () => {
  replyToStartup = false;
  const c = makeClient(); let ready = false;
  try {
    const starting = c.start().then(() => { ready = true; }); await tick();
    const p = children.at(-1), req = JSON.parse(p.writes[0]);
    assert.equal(req.type, "get_state"); assert.equal(ready, false);
    p.stdout.emit("data", Buffer.from(JSON.stringify({ type: "response", id: req.id, success: true, data: {} }) + "\n"));
    await starting; assert.equal(ready, true);
  } finally { replyToStartup = true; await c.destroy(); }
});

test("early Pi startup failure reports a safe model diagnosis without stderr secrets", async () => {
  replyToStartup = false;
  const c = makeClient();
  try {
    const started = c.start(); const rejected = assert.rejects(started, error => {
      assert.match(error.message, /provider or model/);
      assert.doesNotMatch(error.message, /secret-token/); return true;
    });
    await tick(); const p = children.at(-1);
    p.stderr.emit("data", Buffer.from("Unknown provider secret-token"));
    p.close(1); await rejected;
  } finally { replyToStartup = true; await c.destroy(); }
});

test("asynchronous pipe write failures reject pending RPC", async () => {
  const c = makeClient(); await c.start(); const p = children.at(-1);
  p.stdin.write = (_text, callback) => callback(new Error("EPIPE"));
  await assert.rejects(c.getMessages(), /could not be written/);
  assert.equal(c.pendingRequests.size, 0); await c.destroy();
});

test("unresponsive force kill fails within a bound and can be cleaned up again", async () => {
  const c = makeClient(); await c.start(); const p = children.at(-1);
  p.ignoreTerm = true; p.ignoreKill = true;
  await assert.rejects(c.destroy(), /did not exit/);
  assert.equal(c.process, p); p.ignoreKill = false;
  await c.destroy(); assert.equal(c.process, null);
});

test("explicit shutdown cancels queued restart instead of resurrecting a process", async () => {
  const c = makeClient(); await c.start(); const p = children.at(-1);
  p.ignoreTerm = true; const before = children.length;
  const restarting = c.restart(); const rejected = assert.rejects(restarting, /cancelled/);
  await tick(); await c.destroy(); await rejected;
  assert.equal(children.length, before); assert.equal(c.process, null);
});

test("omits --provider when modelId is empty and maps GEMINI_API_KEY without leaking !command keys", async () => {
  const withoutModel = new PiAgentClient({
    piPath: "/nonexistent/pimate-test-pi",
    cwd: root,
    provider: "google",
    modelId: "",
    apiKey: "gemini-secret-123",
  });
  await withoutModel.start();
  const childA = children.at(-1);
  assert.equal(childA.spawnArgs.includes("--provider"), false);
  assert.equal(childA.spawnArgs.includes("--model"), false);
  assert.equal(childA.spawnEnv.GEMINI_API_KEY, "gemini-secret-123");
  assert.equal(childA.spawnEnv.GOOGLE_API_KEY, undefined);
  await withoutModel.destroy();

  const withCmdKey = new PiAgentClient({
    piPath: "/nonexistent/pimate-test-pi",
    cwd: root,
    provider: "google",
    modelId: "gemini-2.5-flash",
    apiKey: "!security find-generic-password -w",
  });
  await withCmdKey.start();
  const childB = children.at(-1);
  assert.deepEqual(childB.spawnArgs.slice(0, 6), [
    "--mode", "rpc", "--provider", "google", "--model", "gemini-2.5-flash",
  ]);
  assert.equal(childB.spawnEnv.GEMINI_API_KEY, process.env.GEMINI_API_KEY);
  await withCmdKey.destroy();
});

test("promptAndWait checks prompt failure, handled disposition, and early agent_settled", async () => {
  const c = makeClient();
  await c.start();
  const p = children.at(-1);

  let mode = "error";
  p.stdin.write = (text, callback) => {
    p.writes.push(text);
    callback?.(null);
    const req = JSON.parse(text);
    if (req.type === "prompt") {
      if (mode === "error") {
        queueMicrotask(() => p.stdout.emit("data", Buffer.from(JSON.stringify({
          type: "response", id: req.id, command: "prompt", success: false, error: "bad prompt",
        }) + "\n")));
      } else if (mode === "handled") {
        queueMicrotask(() => p.stdout.emit("data", Buffer.from(JSON.stringify({
          type: "response", id: req.id, command: "prompt", success: true, data: { disposition: "handled" },
        }) + "\n")));
      } else if (mode === "race") {
        queueMicrotask(() => {
          p.stdout.emit("data", Buffer.from(
            JSON.stringify({ type: "event", ...{ type: "agent_settled" } }) + "\n" +
            JSON.stringify({ type: "response", id: req.id, command: "prompt", success: true, data: { disposition: "started" } }) + "\n"
          ));
        });
      }
    } else if (req.type === "get_last_assistant_text") {
      queueMicrotask(() => p.stdout.emit("data", Buffer.from(JSON.stringify({
        type: "response", id: req.id, command: "get_last_assistant_text", success: true, data: { text: "settled reply" },
      }) + "\n")));
    }
  };

  await assert.rejects(c.promptAndWait("fail me", 500), /bad prompt/);

  mode = "handled";
  const handledRes = await c.promptAndWait("/extension-cmd", 500);
  assert.equal(handledRes.success, true);
  assert.equal(handledRes.data.text, "");

  mode = "race";
  const raceRes = await c.promptAndWait("fast turn", 500);
  assert.equal(raceRes.success, true);
  assert.equal(raceRes.data.text, "settled reply");

  await c.destroy();
});

test("promptAndWait rejects failed and aborted turns, but accepts a successful automatic retry", async () => {
  const c = makeClient();
  let fallbackCalls = 0;
  c.getLastAssistantText = async () => { fallbackCalls++; return { success: true, data: { text: "previous" } }; };
  const reply = (...events) => {
    c.prompt = async () => {
      for (const event of events) c.emit("event", event);
      return { success: true };
    };
    return c.promptAndWait("synthetic", 250);
  };
  const failure = { type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "failed" } };
  const settled = { type: "agent_settled" };
  await assert.rejects(reply(failure, settled), /failed/i);
  await assert.rejects(reply({ ...settled, aborted: true }), /abort/i);
  await assert.rejects(reply({ type: "message_update", assistantMessageEvent: { type: "error", reason: "blocked" } },
    { type: "message_end", message: { role: "assistant", content: [] } }, settled), /blocked/i);
  const ok = await reply(failure, { type: "auto_retry_start" }, { type: "auto_retry_end", success: true },
    { type: "message_end", message: { role: "assistant", stopReason: "stop", content: [
      { type: "text", text: "correct" }, { type: "thinking", thinking: "internal" }, { type: "text", text: " reply" },
    ] } }, settled);
  assert.equal(ok.data.text, "correct reply");
  assert.equal(fallbackCalls, 0);
  assert.equal(c.listenerCount("event"), 0);
  assert.equal(c.listenerCount("close"), 0);
});

test("promptAndWait shuts down promptly when the client is destroyed or the prompt acknowledgement stalls", async () => {
  const c = makeClient();
  c.prompt = async () => ({ success: true });
  const pending = assert.rejects(c.promptAndWait("request", 500), /destroy|closed|exited/i);
  await tick();
  await c.destroy();
  await pending;
  const other = makeClient();
  other.prompt = () => new Promise(() => {});
  await assert.rejects(other.promptAndWait("stalled", 20), /timed out/i);
  assert.equal(other.listenerCount("event"), 0);
  assert.equal(other.listenerCount("close"), 0);
  assert.equal(other.listenerCount("destroyed"), 0);
});

test("Pi command serialization failure leaves no timer or pending RPC", async () => {
  const c = makeClient();
  await c.start();
  try {
    const loop = { type: "test" };
    loop.nested = loop;
    await assert.rejects(c.sendCommand(loop), /circular/i);
    assert.equal(c.pendingRequests.size, 0);
  } finally { await c.destroy(); }
});

test("multi-chunk stdout without intermediate newlines buffers via pendingChunks and clears on close", async () => {
  const c = makeClient();
  await c.start();
  const p = children.at(-1);
  const lines = [];
  p.stdin.write = (chunk, callback) => {
    lines.push(JSON.parse(chunk));
    callback?.(null);
    return true;
  };
  const pendingRpc = c.getMessages();
  const reqId = lines.at(-1)?.id;
  assert.ok(reqId);

  const payload = JSON.stringify({
    type: "response",
    id: reqId,
    command: "get_messages",
    success: true,
    data: { messages: [{ role: "user", content: "X".repeat(4000) }] },
  }) + "\n";

  // Emit in 3 chunks without newlines until the final chunk.
  p.stdout.emit("data", Buffer.from(payload.slice(0, 100)));
  p.stdout.emit("data", Buffer.from(payload.slice(100, 2000)));
  assert.equal(c.pendingChunks.length, 2);
  p.stdout.emit("data", Buffer.from(payload.slice(2000)));
  assert.equal(c.pendingChunks.length, 0);

  const res = await pendingRpc;
  assert.equal(res.success, true);
  assert.equal(res.data.messages[0].content.length, 4000);

  // Partial chunk before close must be cleared on close.
  p.stdout.emit("data", Buffer.from('{"partial":true'));
  assert.equal(c.pendingChunks.length, 1);
  p.emit("close", 0);
  assert.equal(c.pendingChunks.length, 0);
  await c.destroy();
});

test("oversized partial Pi RPC output releases buffers and rejects outstanding requests", async () => {
  const c = makeClient();
  await c.start();
  const child = children.at(-1);
  const outstanding = assert.rejects(c.getMessages(), /larger than the supported limit/);
  c.pendingChunkChars = 64 * 1024 * 1024;
  child.stdout.emit("data", Buffer.from("x"));
  await outstanding;
  await c.destroy();
  assert.equal(c.pendingChunkChars, 0);
  assert.equal(c.pendingChunks.length, 0);
  assert.equal(c.isRunning(), false);
});

test("Pi only accepts fixed local HTTPS proxies, with validated ports", async () => {
  const proxyModule = await build({ entryPoints: [root + "PiSystemProxy.ts"], bundle: true,
    write: false, platform: "node", format: "cjs" });
  const compiledProxy = new Module(root + "proxy-test.cjs");
  compiledProxy._compile(proxyModule.outputFiles[0].text, compiledProxy.filename = root + "proxy-test.cjs");
  const { localHttpsProxy } = compiledProxy.exports;
  const config = "HTTPSEnable : 1\n HTTPSProxy : 127.0.0.1\n HTTPSPort : 7890";
  assert.equal(localHttpsProxy(config), "http://127.0.0.1:7890");
  assert.equal(localHttpsProxy(config.replace("127.0.0.1", "::1")), "http://[::1]:7890");
  for (const invalid of [config.replace("7890", "65536"), config.replace("127.0.0.1", "remote.test"),
    config.replace("Enable : 1", "Enable : 0"), config + "\nProxyAutoConfigEnable : 1"]) {
    assert.equal(localHttpsProxy(invalid), undefined);
  }
});

test("destroy during system proxy lookup prevents a late Pi launch", {
  skip: process.platform !== "darwin" || !!process.env.PI_CODING_AGENT_DIR ||
    Object.keys(process.env).some(key => /^(https?|all)_proxy$/i.test(key)),
}, async () => {
  const c = makeClient();
  const before = children.length;
  let finish;
  holdProxyLookup = done => { finish = done; };
  try {
    const started = assert.rejects(c.start(), /destroyed/i);
    await tick();
    const closed = c.destroy();
    finish(null, "HTTPSEnable : 0");
    await Promise.all([started, closed]);
    assert.equal(children.length, before);
  } finally {
    holdProxyLookup = undefined;
  }
});
