import { randomUUID } from "crypto";
import { existsSync } from "fs";
import { realpath } from "fs/promises";
import { isAbsolute, win32 } from "path";
import { inspectAgentCli } from "./AgentCliInstallation";
import { dshToolCall, dshToolResult, nativeRecord, readDshHistory, readDshHistoryPage, readDshLastAssistantText, verifyDshToolPolicy, type DshHistoryCursor, type NativeRecord } from "./DshHistory";
import type { DshWebTransport } from "./DshWebTransport";
import { acquireDshWeb } from "./DshWebHost";
import { PiAgentClient, piChildPath, resolvePosixSpawn, type MessageContent, type PiModel, type RpcEvent, type RpcRequest, type RpcResponse } from "./PiAgentClient";

type Selection = { provider: string; model: string; reasoningEffort?: string };
type Route = { model: PiModel; selection: Selection; defaultEffort?: string };
type Session = { sessionId: string; cwd: string; title?: string; updatedAt?: number; parentSessionId?: string; origin?: string };
type Turn = {
  requestId: string;
  claimed: boolean;
  admitted: boolean;
  cancelled: boolean;
  finished: boolean;
  submission?: Promise<void>;
  stop?: Promise<void>;
  seen: number;
  step: string;
  attempt?: { id: string; start: number; lastIndex: number };
  blocks: Map<number, { type: string; text: string }>;
  content: MessageContent[];
  current?: MessageContent;
  tools: Map<string, string>;
  pendingApprovals: Map<string, { callId: string; decision?: "allow" | "deny" }>;
  lastUsage?: Record<string, unknown>;
  finish: (error?: string) => void;
};

function resolveDshLauncher(configuredPath?: string) {
  const command = configuredPath?.trim() || "dsh";
  const resolved = resolvePosixSpawn(command);
  if (resolved) {
    const env = resolved.nodePath
      ? { ...process.env, PATH: piChildPath(process.env.PATH || "", resolved.nodePath) }
      : process.env;
    return { cmd: resolved.cmd, args: resolved.scriptArgs, env };
  }
  if (process.platform === "win32" && isAbsolute(command) && /\.js$/i.test(command)) {
    return { cmd: "node", args: [command], env: process.env };
  }
  if (process.platform === "win32") {
    const dirs = isAbsolute(command)
      ? [/\.cmd$/i.test(command) ? win32.dirname(command) : ""]
      : /^dsh(?:\.cmd|\.exe)?$/i.test(command)
        ? (process.env.PATH || process.env.Path || "").split(win32.delimiter).map(dir => dir.replace(/^"|"$/g, ""))
        : [];
    for (const dir of dirs.filter(dir => win32.isAbsolute(dir))) {
      const launcher = win32.join(dir, "dsh.exe");
      if (existsSync(launcher)) return { cmd: launcher, args: [], env: process.env };
      const script = win32.join(dir, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js");
      if (existsSync(script)) return { cmd: "node", args: [script], env: process.env };
    }
  }
  return { cmd: command, args: [], env: process.env };
}

export class DshAgentClient extends PiAgentClient {
  readonly engine = "dsh" as const;
  private startup?: Promise<void>;
  private shutdown?: Promise<void>;
  private web?: DshWebTransport;
  private lease?: Awaited<ReturnType<typeof acquireDshWeb>>;
  private running = false;
  private switchingSession = false;
  private sessionId?: string;
  private routes: Route[] = [];
  private selection?: Selection;
  private defaultSelection?: Selection;
  private turn?: Turn;
  private lastAssistantText = "";

  constructor(private readonly dshOptions: { cliPath?: string; cwd: string; sessionId?: string }) {
    super({ piPath: "dsh" });
    this.sessionId = dshOptions.sessionId;
  }

  static inspectDshInstallation(cliPath?: string) {
    const launch = resolveDshLauncher(cliPath);
    return inspectAgentCli(launch.cmd, launch.args, launch.env);
  }

  static async inspectDshModels(cliPath: string, cwd: string,
    management?: ReturnType<typeof DshAgentClient.acquireSettingsLease>): Promise<{ defaultModel?: PiModel; models: PiModel[] }> {
    const client = new DshAgentClient({ cliPath, cwd });
    const lease = await (management ?? DshAgentClient.acquireSettingsLease(cliPath, cwd, false));
    try {
      const web = await lease.ready;
      client.readCatalog(await web.call("session/modelCatalog"));
      client.selection = client.defaultSelection;
      return { defaultModel: client.selectedRoute()?.model, models: client.routes.map(route => route.model) };
    } finally {
      if (!management) await lease.release();
    }
  }

  static async acquireSettingsLease(cliPath: string, cwd: string, management = true, disconnect = () => {}) {
    if (!isAbsolute(cwd)) throw new Error("DSH requires a local vault directory.");
    return acquireDshWeb(resolveDshLauncher(cliPath), await realpath(cwd), {
      sessionId: () => undefined, event: () => {}, disconnect,
    }, management);
  }

  getConversationId(): string | undefined { return this.sessionId; }
  supportsImages(): boolean { return this.running; }
  isSwitchingSession(): boolean { return this.switchingSession; }
  isRunning(): boolean { return this.running; }

  start(): Promise<void> {
    if (this.shutdown) return Promise.reject(new Error("DSH is shutting down."));
    if (this.startup) return this.startup;
    if (this.running) return Promise.resolve();
    this.startup = this.startWeb().finally(() => { this.startup = undefined; });
    return this.startup;
  }

  private async startWeb(): Promise<void> {
    if (!isAbsolute(this.dshOptions.cwd)) throw new Error("DSH requires a local vault directory.");
    try {
      const cwd = await realpath(this.dshOptions.cwd);
      const lease = await acquireDshWeb(resolveDshLauncher(this.dshOptions.cliPath), cwd, {
        sessionId: () => this.running ? this.sessionId : undefined,
        event: event => this.interaction(event),
        disconnect: () => { void this.destroy().catch(() => console.warn("[dsh] Connection cleanup failed.")); },
      });
      this.lease = lease;
      if (this.shutdown) throw new Error("DSH startup cancelled.");
      const web = await lease.ready;
      if (this.shutdown || this.lease !== lease) throw new Error("DSH startup cancelled.");
      this.web = web;
      const modelCatalog = await web.call("session/modelCatalog");
      if (this.shutdown || this.lease !== lease) throw new Error("DSH startup cancelled.");
      this.readCatalog(modelCatalog);
      if (this.sessionId) {
        await this.verifyWorkspace(this.sessionId, web);
        this.selection = await this.readSelection(web, this.sessionId);
      } else {
        const created = await web.call("session/create", { request: { cwd, agentPreset: "standard" } });
        if (typeof created?.sessionId !== "string" || !created.sessionId) throw new Error("DSH did not create a session.");
        this.sessionId = created.sessionId;
        this.selection = this.defaultSelection;
      }
      if (this.shutdown) throw new Error("DSH startup cancelled.");
      if (!this.sessionId) throw new Error("DSH did not open a session.");
      lease.assertAvailable(this.sessionId);
      this.running = true;
    } catch (error) {
      await this.closeWeb();
      throw error;
    }
  }

  destroy(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.running = false;
    const startup = this.startup;
    const hadLease = !!this.lease;
    const turn = this.turn;
    if (turn) {
      turn.cancelled = true;
      this.clearPendingApprovals(turn, this.web);
    }
    this.shutdown = Promise.resolve().then(async () => {
      if (turn && this.web && this.sessionId) {
        await turn.submission?.catch(() => {});
        await this.cancelTurn(this.web, this.sessionId, turn).catch(() => {});
      }
      turn?.finish("DSH disconnected.");
      await this.closeWeb();
      await startup?.catch(() => {});
      await this.closeWeb();
      if (hadLease) this.emit("close");
    }).finally(() => { this.shutdown = undefined; });
    return this.shutdown;
  }

  private async closeWeb(): Promise<void> {
    this.web = undefined;
    const lease = this.lease;
    this.lease = undefined;
    await lease?.release();
  }

  async restart(): Promise<void> { await this.destroy(); await this.start(); }

  private readCatalog(catalog: any): void {
    if (!Array.isArray(catalog?.groups)) throw new Error("Invalid DSH model catalog.");
    this.defaultSelection = catalog.default;
    this.routes = [];
    for (const group of catalog.groups) {
      if (typeof group?.id !== "string" || !Array.isArray(group.models)) continue;
      for (const model of group.models) {
        if (typeof model?.id !== "string") continue;
        const efforts = Array.isArray(model.reasoning?.efforts) ? model.reasoning.efforts : [];
        const thinkingLevelMap = Object.fromEntries(efforts.filter((item: any) => typeof item?.id === "string")
          .map((item: any) => [item.id, item.name || item.id]));
        this.routes.push({
          model: { id: `${group.id}/${model.id}`, name: model.name || model.id, provider: "dsh",
            reasoning: efforts.length > 0, thinkingLevelMap } as PiModel,
          selection: { provider: group.id, model: model.id },
          defaultEffort: model.reasoning?.defaultEffort,
        });
      }
    }
  }

  private async readSelection(web: DshWebTransport, sessionId: string): Promise<Selection | undefined> {
    const projection = await web.call("session/projections", { request: { sessionId } });
    if (!projection?.values) throw new Error("DSH Web could not find the saved session.");
    return projection.values.modelSelection?.next ?? this.defaultSelection;
  }

  private selectedRoute(): Route | undefined {
    return this.routes.find(route => route.selection.provider === this.selection?.provider
      && route.selection.model === this.selection?.model);
  }

  async listNativeSessions(web = this.requireWeb()): Promise<Session[]> {
    const result = await web.call("session/list", { _request: {} });
    if (!Array.isArray(result?.items)) throw new Error("Invalid DSH session list.");
    const cwd = await realpath(this.dshOptions.cwd);
    const samePath = (left: string, right: string) => process.platform === "win32"
      ? left.toLowerCase() === right.toLowerCase() : left === right;
    return result.items.filter((session: Session) => typeof session?.sessionId === "string"
      && typeof session.cwd === "string" && session.origin !== "subagent"
      && (samePath(session.cwd, cwd) || samePath(session.cwd, this.dshOptions.cwd)));
  }

  private requireWeb(): DshWebTransport {
    if (!this.running || !this.web) throw new Error("DSH Web is disconnected.");
    return this.web;
  }

  private async verifyWorkspace(sessionId: string, web = this.requireWeb()): Promise<void> {
    if (!(await this.listNativeSessions(web)).some(row => row.sessionId === sessionId)) {
      throw new Error("DSH could not find this session in the current vault.");
    }
  }

  private event(event: RpcEvent): void { this.emit("event", event); }

  private async runPrompt(web: DshWebTransport, sessionId: string, message: string,
    images: Array<{ data: string; mimeType: string }>): Promise<void> {
    const requestId = randomUUID();
    let finish!: Turn["finish"];
    const settled = new Promise<string | undefined>(resolve => { finish = resolve; });
    const turn: Turn = { requestId, finish: error => {
      if (turn.finished) return;
      turn.finished = true;
      finish(error);
    },
      seen: -1, claimed: false, admitted: false, cancelled: false, finished: false,
      step: "", blocks: new Map(), content: [], tools: new Map(), pendingApprovals: new Map() };
    this.turn = turn;
    const prompt = [{ type: "text", text: message }, ...images.map(image => ({ type: "image", ...image }))];
    this.event({ type: "agent_start" });
    this.event({ type: "message_start", message: { role: "user", content: prompt } });
    this.event({ type: "message_start", message: { role: "assistant", content: [] } });

    let stopFollowing: (() => void) | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let failed = false;
    try {
      const checkIdle = async () => {
        const state = await web.call("session/state", { request: { sessionId } });
        if (state?.running || state?.queue?.some((item: any) => item.placement !== "context")) {
          throw new Error("DSH already has a running turn or queued messages in this session.");
        }
      };
      // Consult cold state before commands/execute can activate the saved session.
      await checkIdle();
      if (turn.cancelled) return;
      // Keep the same bounded workspace-write policy as the ACP integration.
      const permission = await web.call("commands/execute", {
        agentId: sessionId, line: "/permission workspace-write", submittedAttachments: [],
      });
      if (permission?.result?.kind !== "success") throw new Error("DSH could not apply workspace tool permissions.");
      await verifyDshToolPolicy(web, sessionId);
      if (turn.cancelled) return;
      await web.waitUntilReady((ready, fail) => {
        stopFollowing = web.subscribe("session/follow",
          { request: { address: { kind: "session", sessionId }, assistantStream: true } }, frame => {
            if (frame?.type === "snapshot" && Number.isSafeInteger(frame.cursor)) {
              turn.seen = frame.cursor;
              ready();
            } else if (!turn.finished && frame?.type === "event" && nativeRecord(frame.event)) {
              this.acceptRecord(turn, frame.event);
            } else if (!turn.finished && frame?.type === "assistant-stream" && turn.claimed) {
              this.acceptStream(turn, frame.frame);
            }
          }, error => { fail(error); turn.finish(error.message); });
      });
      await checkIdle();
      if (turn.finished) {
        const error = await settled;
        if (error) throw new Error(error);
        return;
      }
      if (turn.cancelled) return;
      turn.submission = web.call("session/prompt", { request: {
        sessionId, requestId, mode: "queue",
        content: [{ type: "text", text: message }, ...images.map(image => ({ type: "image", mediaType: image.mimeType, data: image.data }))],
      } }).then(accepted => {
        if (accepted?.accepted !== true) throw new Error("DSH did not accept the message.");
        turn.admitted = true;
      });
      await turn.submission;
      if (turn.cancelled) await this.cancelTurn(web, sessionId, turn);
      deadline = setTimeout(() => {
        turn.cancelled = true;
        this.clearPendingApprovals(turn, web);
        void this.cancelTurn(web, sessionId, turn).catch(() => {}).finally(() => {
          turn.finish("DSH did not complete this turn in time.");
        });
      }, 30 * 60_000);
      const error = await settled;
      if (error) throw new Error(error);
    } catch (error) {
      failed = true;
      this.event({ type: "message_update", assistantMessageEvent: { type: "error", reason: (error as Error).message } });
    } finally {
      clearTimeout(deadline);
      stopFollowing?.();
      turn.finished = true;
      this.clearPendingApprovals(turn, web);
      // A late cancel RPC still targets this session. Keep it busy until that
      // request settles so a new turn cannot start under the old cancellation.
      await turn.stop?.catch(() => {});
      if (this.turn !== turn) return;
      this.finishBlock(turn);
      this.lastAssistantText = turn.content.map(block => block.text ?? "").join("");
      this.turn = undefined;
      this.event({ type: "message_end", message: { role: "assistant", content: turn.content, usage: turn.lastUsage } });
      this.event({ type: "agent_end" });
      this.event({ type: "agent_settled", preserveDisplayedMessages: failed, aborted: turn.cancelled });
    }
  }

  private acceptRecord(turn: Turn, event: NativeRecord): void {
    const { seq, type, data, surfaceOp } = event;
    if (seq <= turn.seen) return;
    turn.seen = seq;
    if (surfaceOp !== undefined && surfaceOp !== "append") return;
    if (type === "user/message" && data.source?.kind === "user" && data.source.rpcId === turn.requestId) {
      turn.claimed = true;
    }
    if (!turn.claimed) return;
    if (type === "turn/end") {
      const reason = data.reason?.kind;
      turn.finish(reason === "error" || reason === "blocked" ? "DSH could not finish the response. Check its provider and credentials." : undefined);
    } else if (type === "assistant/attempt") {
      this.discardAttempt(turn);
    } else if (type === "assistant/message") {
      if (data.usage && typeof data.usage === "object") turn.lastUsage = data.usage;
      const content = data.message?.content;
      if (Array.isArray(content)) {
        const step = `${data.turn}:${data.step}`;
        // The durable message wins if a retry rewrote a streamed prefix.
        if (turn.attempt && (turn.step !== step || [...turn.blocks].some(([index, partial]) => {
          const block = content[index];
          return block?.type !== partial.type || typeof block.text !== "string" || !block.text.startsWith(partial.text);
        }))) this.discardAttempt(turn);
        content.forEach((block: any, index: number) => this.acceptText(turn, step, index, block));
      } else if (typeof content === "string") {
        this.discardAttempt(turn);
        this.acceptText(turn, `${data.turn}:${data.step}`, 0, { type: "text", text: content });
      }
      this.finishBlock(turn);
      turn.attempt = undefined;
    } else if (type === "tool/call") {
      const block = dshToolCall(data, turn.tools);
      if (!block) return;
      this.finishBlock(turn);
      turn.content.push(block);
      this.event({ type: "tool_execution_start", toolCallId: block.id, toolName: block.name, args: block.arguments });
      this.showApprovals(turn, block);
    } else if (type === "tool/result") {
      const result = dshToolResult(data, turn.tools);
      if (result) this.event({ type: "tool_execution_end", toolCallId: result.toolCallId,
        toolName: result.toolName, isError: result.isError, result });
    }
  }

  private finishBlock(turn: Turn): void {
    if (!turn.current) return;
    const type = turn.current.type;
    turn.current = undefined;
    this.event({ type: "message_update", dshAttempt: turn.attempt?.id, assistantMessageEvent: { type: `${type}_end` } });
  }

  private discardAttempt(turn: Turn): void {
    const attempt = turn.attempt;
    if (!attempt) return;
    this.finishBlock(turn);
    turn.attempt = undefined;
    turn.blocks.clear();
    if (turn.content.length === attempt.start) return;
    // Tool records are durable and must survive a failed text attempt.
    const kept = turn.content.slice(attempt.start).filter(block => block.type === "toolCall");
    turn.content.splice(attempt.start, turn.content.length, ...kept);
    this.event({ type: "dsh_attempt_discarded", dshAttempt: attempt.id,
      text: turn.content.map(block => block.text ?? "").join("") });
  }

  private acceptStream(turn: Turn, frame: any): void {
    const id = String(frame?.attemptId ?? "");
    if (frame?.type === "start") {
      const step = `${frame.turn}:${frame.step}`;
      if (turn.attempt?.id === id && turn.step === step) return;
      this.discardAttempt(turn);
      turn.step = step;
      turn.blocks.clear();
      turn.attempt = { id, start: turn.content.length, lastIndex: -1 };
      return;
    }
    const attempt = turn.attempt;
    if (!attempt || attempt.id !== id) return;
    if (frame?.type === "end") {
      if (frame.outcome?.kind === "abandoned" || frame.outcome?.eventType === "assistant/attempt") {
        this.discardAttempt(turn);
      }
      return;
    }
    if (frame?.type !== "chunk") return;
    if (Number.isSafeInteger(frame.index)) {
      if (frame.index <= attempt.lastIndex) return;
      attempt.lastIndex = frame.index;
    }
    const chunk = frame.chunk;
    if (!Number.isSafeInteger(chunk?.index) || chunk.index < 0) return;
    if (chunk.type === "text-delta" || chunk.type === "reasoning-delta") {
      if (typeof chunk.text !== "string") return;
      const previous = turn.blocks.get(chunk.index);
      this.acceptText(turn, turn.step, chunk.index, {
        type: chunk.type === "text-delta" ? "text" : "reasoning", text: (previous?.text ?? "") + chunk.text,
      });
    } else if (chunk.type === "block-end") {
      this.acceptText(turn, turn.step, chunk.index, chunk.block);
      this.finishBlock(turn);
    }
  }

  private acceptText(turn: Turn, step: string, index: number, block: any): void {
    if ((block?.type !== "text" && block?.type !== "reasoning") || typeof block.text !== "string") return;
    if (turn.step !== step) { turn.step = step; turn.blocks.clear(); }
    const previous = turn.blocks.get(index)?.text ?? "";
    if (previous && !block.text.startsWith(previous)) return;
    turn.blocks.set(index, block);
    const delta = block.text.slice(previous.length);
    if (!delta) return;
    const thinking = block.type === "reasoning";
    const type = thinking ? "thinking" : "text";
    if (turn.current?.type !== type) {
      this.finishBlock(turn);
      turn.current = thinking ? { type, thinking: "" } : { type, text: "" };
      turn.content.push(turn.current);
      this.event({ type: "message_update", dshAttempt: turn.attempt?.id, assistantMessageEvent: { type: `${type}_start` } });
    }
    if (thinking) turn.current.thinking += delta;
    else turn.current.text += delta;
    this.event({ type: "message_update", dshAttempt: turn.attempt?.id, assistantMessageEvent: { type: `${type}_delta`, delta } });
  }

  private interaction(value: any): void {
    if (typeof value?.eventId !== "string") return;
    if (value.type === "cancel") {
      const pending = this.turn?.pendingApprovals;
      const approval = pending?.get(value.eventId);
      pending?.delete(value.eventId);
      if (approval?.decision) this.event({ type: "extension_ui_cancelled", id: `ui:${value.eventId}` });
      return;
    }
    if (value.type !== "waterfall") return;
    const web = this.web;
    if (!web || !["approval/request", "user-questions/request"].includes(value.event)) return;
    const turn = this.turn;
    if (value.event === "approval/request" && turn && !turn.cancelled && !turn.finished && value.agentId === this.sessionId
      && typeof value.request?.callId === "string") {
      const callId = value.request.callId;
      if (turn.pendingApprovals.has(value.eventId)) return;
      turn.pendingApprovals.set(value.eventId, { callId });
      const block = turn.content.find(item => item.type === "toolCall" && item.id === callId);
      if (block) this.showApprovals(turn, block);
      return;
    }
    void web.answer(value.eventId, value.event === "approval/request" ? "rejected" : { cancelled: true }).catch(() => {});
  }

  private showApprovals(turn: Turn, block: MessageContent): void {
    for (const [id, approval] of turn.pendingApprovals) {
      if (approval.callId !== block.id || approval.decision) continue;
      const details = block.arguments ? JSON.stringify(block.arguments, null, 2) : "";
      const allowEnabled = details.length > 0 && details.length <= 12_000 && !turn.cancelled;
      approval.decision = allowEnabled ? "allow" : "deny";
      this.event({ type: "extension_ui_request", id: `ui:${id}`, method: "confirm",
        title: `DSH tool permission: ${block.name}`,
        message: allowEnabled ? details : "DSH did not provide complete tool arguments for review.", allowEnabled });
    }
  }

  private clearPendingApprovals(turn: Turn, web = this.web): void {
    if (!turn.pendingApprovals.size) return;
    for (const [eventId, approval] of [...turn.pendingApprovals]) {
      turn.pendingApprovals.delete(eventId);
      if (approval.decision) {
        this.event({ type: "extension_ui_cancelled", id: `ui:${eventId}` });
      }
      if (web) {
        void web.answer(eventId, "rejected").catch(() => {});
      }
    }
  }

  sendUIResponse(id: string, response: Record<string, unknown>): void {
    const turn = this.turn;
    if (!id.startsWith("ui:") || !turn) return;
    const eventId = id.slice(3);
    const decision = turn.pendingApprovals.get(eventId)?.decision;
    if (!decision) return;
    turn.pendingApprovals.delete(eventId);
    const allow = response.confirmed === true && decision === "allow" && !turn.cancelled && !turn.finished;
    void this.web?.answer(eventId, allow ? "allowed-once" : "rejected").catch(() => {});
  }

  private cancelTurn(web: DshWebTransport, sessionId: string, turn: Turn): Promise<void> {
    turn.stop ??= this.requestTurnStop(web, sessionId, turn).finally(() => { turn.stop = undefined; });
    return turn.stop;
  }

  private async requestTurnStop(web: DshWebTransport, sessionId: string, turn: Turn): Promise<void> {
    if (!turn.admitted || turn.finished) return;
    for (let attempt = 0; attempt < 4 && !turn.finished; attempt++) {
      if (turn.claimed) {
        await web.call("session/cancel", { request: { sessionId } });
        return;
      }
      const state = await web.call("session/state", { request: { sessionId } });
      if (turn.finished) return;
      const queued = state?.queue?.find((item: any) => item.rpcId === turn.requestId);
      if (typeof queued?.id === "string") {
        try {
          await web.call("session/updateQueue", { request: { sessionId, itemId: queued.id, action: { kind: "remove" } } });
          turn.finish();
          return;
        } catch (error) {
          if (!(error instanceof Error) || !error.message.includes("(session/queue-item-not-found)")) throw error;
          // The session may have claimed this item since the state read.
        }
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!turn.finished) throw new Error("DSH could not confirm cancellation.");
  }

  async getHistoryPage(limit: number, cursor?: DshHistoryCursor) {
    const web = this.requireWeb();
    const sessionId = this.sessionId!;
    await this.verifyWorkspace(sessionId, web);
    return readDshHistoryPage(web, sessionId, limit, cursor);
  }

  protected async sendCommand<T = unknown>(command: RpcRequest): Promise<RpcResponse<T>> {
    const ok = (data?: unknown): RpcResponse<T> => ({ type: "response", command: command.type, success: true, data: data as T });
    const fail = (error: string): RpcResponse<T> => ({ type: "response", command: command.type, success: false, error });
    try {
      const web = this.requireWeb();
      const sessionId = this.sessionId!;
      switch (command.type) {
        case "prompt": {
          if (this.turn || this.switchingSession) return fail("DSH is busy.");
          void this.runPrompt(web, sessionId, String(command.message ?? ""), Array.isArray(command.images) ? command.images : []);
          return ok();
        }
        case "abort": {
          const turn = this.turn;
          if (!turn || turn.cancelled) return ok();
          turn.cancelled = true;
          this.clearPendingApprovals(turn, web);
          if (turn.admitted) {
            try { await this.cancelTurn(web, sessionId, turn); }
            catch (error) { turn.cancelled = false; throw error; }
          }
          return ok();
        }
        case "get_state": {
          const route = this.selectedRoute();
          return ok({ sessionId, isStreaming: !!this.turn, model: route?.model,
            thinkingLevel: this.selection?.reasoningEffort ?? route?.defaultEffort });
        }
        case "get_available_models":
          return ok({ models: this.routes.map(route => route.model) });
        case "set_model":
        case "set_thinking_level": {
          if (this.turn || this.switchingSession) return fail("DSH is busy.");
          const route = command.type === "set_model"
            ? this.routes.find(item => item.model.id === command.modelId)
            : this.selectedRoute();
          if (!route) return fail("DSH did not advertise this model.");
          const reasoningEffort = command.type === "set_thinking_level" ? String(command.level) : undefined;
          if (reasoningEffort && !Object.hasOwn(route.model.thinkingLevelMap ?? {}, reasoningEffort)) return fail("DSH did not advertise this effort.");
          this.switchingSession = true;
          try {
            const result = await web.call("session/selectModel", { request: {
              sessionId, ...route.selection, reasoningEffort,
            } });
            if (this.web !== web || !this.running || sessionId !== this.sessionId) return fail("DSH session changed.");
            if (!result?.selected) throw new Error("DSH did not confirm the model selection.");
            this.selection = result.selected;
          } finally { this.switchingSession = false; }
          return ok();
        }
        case "get_messages":
          await this.verifyWorkspace(sessionId);
          return ok({ messages: await readDshHistory(web, sessionId) });
        case "get_last_assistant_text": {
          if (this.lastAssistantText) return ok({ text: this.lastAssistantText });
          await this.verifyWorkspace(sessionId, web);
          const text = await readDshLastAssistantText(web, sessionId);
          if (this.web !== web || !this.running || sessionId !== this.sessionId) return fail("DSH session changed.");
          return ok({ text: this.lastAssistantText || text });
        }
        case "get_session_stats": {
          const projection = await web.call("session/projections", { request: { sessionId } });
          const pressure = projection?.values?.contextPressure;
          if (!Number.isFinite(pressure?.pressureTokens) || !(pressure.contextWindow > 0)) return ok({});
          return ok({ contextUsage: { tokens: pressure.pressureTokens, contextWindow: pressure.contextWindow,
            percent: pressure.pressureTokens / pressure.contextWindow * 100 } });
        }
        case "get_commands":
        case "get_fork_messages":
          return ok(command.type === "get_commands" ? { commands: [] } : { messages: [] });
        case "switch_session": {
          if (this.turn || this.switchingSession) return fail("DSH is busy.");
          const next = String(command.sessionPath ?? "");
          if (!next || next === sessionId) return ok();
          this.switchingSession = true;
          try {
            await this.verifyWorkspace(next);
            const selection = await this.readSelection(web, next);
            if (this.web !== web || !this.running || sessionId !== this.sessionId) return fail("DSH session changed.");
            this.lease?.assertAvailable(next);
            this.sessionId = next;
            this.selection = selection;
            this.lastAssistantText = "";
          } finally { this.switchingSession = false; }
          return ok();
        }
        default:
          return fail("That action is unavailable for DSH Web.");
      }
    } catch (error) {
      return fail((error as Error).message);
    }
  }
}
