import { spawn, type ChildProcessWithoutNullStreams } from "child_process";
import { randomUUID } from "crypto";
import { request as httpRequest } from "http";
import { createInterface } from "readline";
import WebSocket from "ws";

const MAX_FRAME_BYTES = 32 * 1024 * 1024;
const TIMEOUT_MS = 20_000;

type Launch = { cmd: string; args: string[]; env: NodeJS.ProcessEnv };
type Subscription = { endpoint: string; receive: (value: any) => void; fail: (error: Error) => void };

export class DshWebTransport {
  private readonly lifetime = new AbortController();
  private readonly streams = new Map<string, Subscription>();
  private child?: ChildProcessWithoutNullStreams;
  private socket?: WebSocket;
  private origin?: string;
  private launchUrl?: string;
  private cookie = "";
  private clientId = "";
  private closing?: Promise<void>;

  constructor(private readonly onDisconnect: () => void) {}

  async start(launch: Launch, cwd: string, patch: string, onEvent?: (value: any) => void): Promise<void> {
    if (this.lifetime.signal.aborted || this.child) throw new Error("DSH Web startup cancelled.");
    const child = spawn(launch.cmd, [...launch.args, "--profile", "web", "--patch", patch,
      "--no-open", "--host", "127.0.0.1", "--port", "0"], {
      cwd, env: launch.env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stdin.on("error", () => this.disconnected());
    child.on("error", () => this.disconnected());
    child.once("close", () => this.disconnected());

    const url = await new Promise<URL>((resolve, reject) => {
      const stdout = createInterface({ input: child.stdout });
      const stderr = createInterface({ input: child.stderr });
      const finish = (error?: Error, value?: URL) => {
        clearTimeout(timer);
        this.lifetime.signal.removeEventListener("abort", abort);
        stdout.close();
        stderr.close();
        child.stdout.resume();
        child.stderr.resume();
        if (value) resolve(value);
        else reject(error);
      };
      const abort = () => finish(new Error("DSH Web exited before startup completed."));
      const timer = setTimeout(() => finish(new Error("DSH Web did not start. Check the dsh web profile.")), TIMEOUT_MS);
      const line = (value: string) => {
        const found = value.match(/https?:\/\/[^\s"'<>]+\?token=[A-Za-z0-9_%.-]+/);
        if (!found) return;
        try {
          const url = new URL(found[0]);
          if (url.protocol === "http:" && url.hostname === "127.0.0.1" && url.port
            && url.pathname === "/" && !url.username && !url.password && url.searchParams.get("token")) finish(undefined, url);
        } catch { /* Ignore invalid startup output. */ }
      };
      this.lifetime.signal.addEventListener("abort", abort, { once: true });
      stdout.on("line", line);
      stderr.on("line", line);
    });

    const response = await this.request(url, "GET");
    if (response.status < 200 || response.status >= 400 || !response.cookies?.length) {
      throw new Error("DSH Web could not authenticate its local connection.");
    }
    this.origin = url.origin;
    this.cookie = response.cookies.map(cookie => cookie.split(";")[0]).join("; ");
    if (this.lifetime.signal.aborted) {
      throw new Error("DSH Web disconnected.");
    }
    if (!onEvent) {
      this.launchUrl = url.href;
      return;
    }
    const socket = new WebSocket(`ws://${url.host}/api/remote.mux`, {
      headers: { Cookie: this.cookie, Origin: url.origin }, maxPayload: MAX_FRAME_BYTES,
      handshakeTimeout: TIMEOUT_MS, followRedirects: false,
    });
    this.socket = socket;
    socket.on("error", () => this.disconnected());
    socket.once("close", () => this.disconnected());
    socket.on("message", (frame: Buffer) => this.receive(frame));

    await this.waitUntilReady((ready, fail) => {
      socket.once("open", () => this.subscribe("$events", {}, value => {
        if (value?.type === "ready" && typeof value.clientId === "string" && value.clientId) {
          this.clientId = value.clientId;
          ready();
        } else {
          onEvent(value);
        }
      }, fail));
    });
  }

  getManagementUrl(): string {
    if (!this.launchUrl || this.lifetime.signal.aborted) throw new Error("DSH Web settings are unavailable.");
    return this.launchUrl;
  }

  waitUntilReady(register: (ready: () => void, fail: (error: Error) => void) => void): Promise<void> {
    return new Promise((resolve, reject) => {
      const abort = () => finish(new Error("DSH Web disconnected."));
      const timer = setTimeout(() => finish(new Error("DSH Web event stream timed out.")), TIMEOUT_MS);
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.lifetime.signal.removeEventListener("abort", abort);
        if (error) reject(error); else resolve();
      };
      if (this.lifetime.signal.aborted) return abort();
      this.lifetime.signal.addEventListener("abort", abort, { once: true });
      try { register(() => finish(), finish); } catch (error) { finish(error as Error); }
    });
  }

  async call(method: string, args: object = {}): Promise<any> {
    if (!this.origin || this.lifetime.signal.aborted) throw new Error("DSH Web is disconnected.");
    const rpcId = randomUUID();
    const response = await this.request(new URL(`/api/${method}`, this.origin), "POST",
      JSON.stringify({ type: "client-request", rpcId, method, payload: { args } }));
    if (response.status !== 200) throw new Error(`DSH Web returned HTTP ${response.status}.`);
    let frame;
    try { frame = JSON.parse(response.body); }
    catch { throw new Error("DSH Web returned an invalid response."); }
    if (frame?.rpcId !== rpcId || frame.result?.ok !== true) {
      const code = frame?.result?.error?.code;
      const safeCode = typeof code === "string" && /^[a-z0-9_/-]{1,80}$/i.test(code) ? ` (${code})` : "";
      throw new Error(`DSH Web rejected ${method}${safeCode}.`);
    }
    return frame.result.value;
  }

  answer(eventId: string, value: unknown): Promise<unknown> {
    return this.call("$events/result", { clientId: this.clientId, eventId, outcome: { kind: "result", value } });
  }

  subscribe(endpoint: string, args: object, receive: Subscription["receive"], fail: Subscription["fail"]): () => void {
    const socket = this.socket;
    if (this.lifetime.signal.aborted || socket?.readyState !== WebSocket.OPEN) throw new Error("DSH Web event stream is unavailable.");
    const streamId = randomUUID();
    this.streams.set(streamId, { endpoint, receive, fail });
    try {
      socket.send(JSON.stringify({ type: "open", streamId, endpoint, payload: { args } }));
    } catch (error) {
      this.streams.delete(streamId);
      throw error;
    }
    return () => {
      if (this.streams.delete(streamId) && socket.readyState === WebSocket.OPEN) {
        try { socket.send(JSON.stringify({ type: "cancel", streamId })); }
        catch { this.disconnected(); }
      }
    };
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.lifetime.abort();
    this.launchUrl = undefined;
    this.streams.clear();
    this.socket?.terminate();
    const child = this.child;
    this.closing = new Promise((resolve, reject) => {
      if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
      const timer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill("SIGKILL"); } catch { /* Report unconfirmed exit below. */ }
        }
      }, 6_000);
      const timeout = setTimeout(() => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else reject(new Error("DSH Web did not confirm shutdown."));
      }, 8_000);
      child.once("close", () => { clearTimeout(timer); clearTimeout(timeout); resolve(); });
      child.stdin.end();
    });
    return this.closing;
  }

  private disconnected(): void {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    this.onDisconnect();
  }

  private receive(raw: Buffer): void {
    let frame: any;
    try {
      frame = JSON.parse(raw.toString());
    } catch {
      this.disconnected();
      return;
    }
    const stream = this.streams.get(frame?.streamId);
    if (!stream) return;
    let error = "DSH Web event stream ended.";
    if (frame.type === "item") {
      try {
        stream.receive(frame.value);
        return;
      } catch {
        // Never log raw frames or exceptions containing private tool arguments.
        error = "DSH Web could not process a stream item.";
        if (this.socket?.readyState === WebSocket.OPEN) {
          try { this.socket.send(JSON.stringify({ type: "cancel", streamId: frame.streamId })); }
          catch { this.disconnected(); }
        }
      }
    }
    this.streams.delete(frame.streamId);
    try { stream.fail(new Error(error)); } catch { /* teardown must continue */ }
    // Only the approval stream belongs to the shared host. A failed local
    // session/follow subscription must not stop other tabs' turns.
    if (stream.endpoint === "$events") this.disconnected();
  }

  private request(url: URL, method: "GET" | "POST", body?: string): Promise<{ status: number; cookies?: string[]; body: string }> {
    return new Promise((resolve, reject) => {
      const headers = body === undefined ? {} : {
        Cookie: this.cookie, Origin: url.origin, "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body),
      };
      const request = httpRequest(url, { method, headers, signal: this.lifetime.signal }, response => {
        const chunks: Buffer[] = [];
        let length = 0;
        response.on("error", reject);
        response.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length > MAX_FRAME_BYTES) request.destroy(new Error("DSH Web response exceeded its size limit."));
          else chunks.push(chunk);
        });
        response.on("end", () => resolve({ status: response.statusCode ?? 0,
          cookies: response.headers["set-cookie"], body: Buffer.concat(chunks).toString() }));
      });
      const timer = setTimeout(() => request.destroy(new Error("DSH Web request timed out.")), TIMEOUT_MS);
      request.once("close", () => clearTimeout(timer));
      request.once("error", () => reject(new Error("DSH Web request failed.")));
      request.end(body);
    });
  }
}
