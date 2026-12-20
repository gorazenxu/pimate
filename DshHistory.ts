import type { DshWebTransport } from "./DshWebTransport";
import type { Message, MessageContent } from "./PiAgentClient";

export type NativeRecord = { type: string; seq: number; time?: number; data: Record<string, any>; surfaceOp?: unknown };

export function nativeRecord(event: any): event is NativeRecord {
  return Number.isSafeInteger(event?.seq) && typeof event?.type === "string"
    && !!event.data && typeof event.data === "object";
}

type ContentBlock = MessageContent & { data?: string; mimeType?: string };

export function normalizeDshContent(content: unknown): ContentBlock[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (!Array.isArray(content)) return [];
  const blocks: ContentBlock[] = [];
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") {
      blocks.push({ type: "text", text: block.text });
    } else if (block?.type === "reasoning" && typeof block.text === "string") {
      blocks.push({ type: "thinking", thinking: block.text });
    } else if (block?.type === "image" && typeof block.data === "string" && supportedImage(block.mediaType)) {
      blocks.push({ type: "image", data: block.data, mimeType: block.mediaType });
    }
  }
  return blocks;
}

function supportedImage(value: unknown): value is string {
  return typeof value === "string" && /^image\/(?:jpeg|png|gif|webp)$/.test(value);
}

async function historyContent(web: DshWebTransport, sessionId: string, content: unknown): Promise<ContentBlock[]> {
  if (!Array.isArray(content)) return normalizeDshContent(content);
  const blocks: ContentBlock[] = [];
  for (const block of content) {
    const attachment = block?.type === "image" ? block.attachment : undefined;
    if (typeof attachment?.attachmentId !== "string") {
      blocks.push(...normalizeDshContent([block]));
      continue;
    }
    try {
      const response = await web.call("session/attachment", {
        request: { sessionId, attachmentId: attachment.attachmentId, attachment },
      });
      if (response?.attachment?.attachmentId !== attachment.attachmentId || !response.data ||
          typeof response.data !== "string" || !supportedImage(response.attachment.mediaType)) {
        throw new Error("Invalid DSH attachment.");
      }
      blocks.push({ type: "image", data: response.data, mimeType: response.attachment.mediaType });
    } catch {
      blocks.push({ type: "text", text: "[DSH image unavailable]" });
    }
  }
  return blocks;
}

export type DshHistoryCursor = { throughSeq: number; beforeSeq: number };

async function readPage(
  web: DshWebTransport, sessionId: string, throughSeq: number, beforeSeq?: number, maxMessages = 100,
): Promise<{ records: NativeRecord[]; next?: DshHistoryCursor }> {
  if (!Number.isSafeInteger(throughSeq)) throw new Error("DSH Web history is unavailable.");
  const page = await web.call("session/page", { request: {
    address: { kind: "session", sessionId }, throughSeq, beforeSeq, maxMessages,
  } });
  if (!Array.isArray(page?.records) || typeof page.hasMore !== "boolean") throw new Error("Invalid DSH history page.");
  const records = page.records.map((record: any) => record?.event).filter(nativeRecord)
    .sort((a: NativeRecord, b: NativeRecord) => a.seq - b.seq) as NativeRecord[];
  if (records.length !== page.records.length || records.some((record, index) => record.seq > throughSeq
    || (index > 0 && records[index - 1].seq === record.seq)
    || (beforeSeq !== undefined && record.seq >= beforeSeq))) throw new Error("Invalid DSH history sequence.");
  if (page.hasMore && !records.length) throw new Error("DSH history pagination did not advance.");
  return { records, next: page.hasMore ? { throughSeq, beforeSeq: records[0].seq } : undefined };
}

async function* readPages(web: DshWebTransport, sessionId: string, throughSeq: number): AsyncGenerator<NativeRecord[]> {
  let beforeSeq: number | undefined;
  for (;;) {
    const { records, next } = await readPage(web, sessionId, throughSeq, beforeSeq);
    yield records;
    if (!next) break;
    beforeSeq = next.beforeSeq;
  }
}

export async function verifyDshToolPolicy(web: DshWebTransport, sessionId: string): Promise<void> {
  const projection = await web.call("session/projections", { request: { sessionId } });
  if (projection?.values?.permissions?.currentValue === "workspace-write") {
    let sandbox: unknown;
    let approval: unknown;
    for await (const page of readPages(web, sessionId, projection.asOfSeq)) {
      for (const event of page.reverse()) {
        if (event.type === "sandbox/mode" && sandbox === undefined) sandbox = event.data.mode;
        if (event.type === "approval/policy" && approval === undefined) approval = event.data.policy;
        if (sandbox !== undefined && approval !== undefined) {
          if (sandbox === "workspace-write" && approval === "ask") return;
          throw new Error("DSH did not apply workspace-write permissions with tool approval.");
        }
      }
    }
  }
  throw new Error("DSH tool permissions could not be verified.");
}

export async function readDshHistory(web: DshWebTransport, sessionId: string): Promise<Message[]> {
  const projection = await web.call("session/projections", { request: { sessionId } });
  const pages: NativeRecord[][] = [];
  for await (const page of readPages(web, sessionId, projection?.asOfSeq)) pages.push(page);
  return hydrateDshHistory(web, sessionId, pages.reverse());
}

/** Find the latest committed text without downloading any image attachments. */
export async function readDshLastAssistantText(web: DshWebTransport, sessionId: string): Promise<string> {
  const projection = await web.call("session/projections", { request: { sessionId } });
  for await (const page of readPages(web, sessionId, projection?.asOfSeq)) {
    for (const event of page.reverse()) {
      if (event.type !== "assistant/message" || (event.surfaceOp !== undefined && event.surfaceOp !== "append")) continue;
      const text = normalizeDshContent(event.data.message?.content)
        .map(block => block.type === "text" ? block.text : "").join("");
      if (text) return text;
    }
  }
  return "";
}

export async function readDshHistoryPage(
  web: DshWebTransport, sessionId: string, limit: number, cursor?: DshHistoryCursor,
): Promise<{ messages: Message[]; next?: DshHistoryCursor }> {
  const throughSeq = cursor?.throughSeq
    ?? (await web.call("session/projections", { request: { sessionId } }))?.asOfSeq;
  let beforeSeq = cursor?.beforeSeq;
  for (;;) {
    const { records, next } = await readPage(web, sessionId, throughSeq, beforeSeq, limit);
    const messages = await hydrateDshHistory(web, sessionId, [records], true);
    if (messages.length || !next) return { messages, next };
    beforeSeq = next.beforeSeq;
  }
}

async function hydrateDshHistory(
  web: DshWebTransport, sessionId: string, pages: NativeRecord[][], paged = false,
): Promise<Message[]> {
  const messages: Message[] = [];
  const names = new Map<string, string>();
  for (const records of pages) {
    for (const event of records) {
      if (event.surfaceOp !== undefined && event.surfaceOp !== "append") continue;
      const { data, time: timestamp } = event;
      if (event.type === "user/message" && data.source?.kind === "user") {
        const content = await historyContent(web, sessionId, data.content);
        if (content.length) messages.push({ role: "user", content, timestamp });
      } else if (event.type === "assistant/message" || event.type === "tool/call") {
        const content = event.type === "assistant/message"
          ? await historyContent(web, sessionId, data.message?.content)
          : [dshToolCall(data, names)].filter((block): block is MessageContent => !!block);
        if (!content.length) continue;
        const previous = messages.at(-1);
        if (previous?.role === "assistant" && Array.isArray(previous.content)) previous.content.push(...content);
        else messages.push({ role: "assistant", content, timestamp });
      } else if (event.type === "tool/result") {
        const result = dshToolResult(data, names);
        if (result) {
          result.content = await historyContent(web, sessionId, data.message.content);
          messages.push({ ...result, timestamp });
        } else if (paged && typeof data.message?.toolCallId === "string") {
          // A call can be on an earlier page. Keep a small standalone excerpt
          // so paging does not silently hide its result.
          const content = data.message.content;
          const text = typeof content === "string" ? content : Array.isArray(content)
            ? content.find(block => block?.type === "text" && typeof block.text === "string")?.text : undefined;
          const excerpt = text?.slice(0, 8000);
          if (excerpt) messages.push({ role: "assistant", timestamp,
            content: [{ type: "text", text: `Tool result: ${excerpt}${text.length > 8000 ? "…" : ""}` }] });
        }
      }
    }
  }
  return messages;
}

export function dshToolCall(data: Record<string, any>, names: Map<string, string>): MessageContent | undefined {
  const { callId, name, arguments: args } = data;
  if (typeof callId !== "string" || typeof name !== "string" || names.has(callId)) return;
  names.set(callId, name);
  return { type: "toolCall", id: callId, name, arguments: args && typeof args === "object" && !Array.isArray(args) ? args : undefined };
}

export function dshToolResult(data: Record<string, any>, names: Map<string, string>): Message | undefined {
  const id = data.message?.toolCallId;
  const name = names.get(id);
  if (!name) return;
  return { role: "toolResult", toolCallId: id, toolName: name, isError: data.message.isError === true,
    content: normalizeDshContent(data.message.content) };
}
