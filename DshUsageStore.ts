import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "fs";
import { homedir } from "os";
import { dirname, join, relative } from "path";
import * as zlib from "zlib";
import { StringDecoder } from "string_decoder";
import { calculateAgyCost } from "./AgyPricing";

const MILLION = 1_000_000;
const ZSTD_MAGIC = 4247762216;
// Rebuild old request/model associations when the decoder is available.
export const DSH_USAGE_CACHE_VERSION = 3;

// [ts, provider, model, uncachedInput, output, reasoning, cacheRead, cacheWrite, total, cost]
export type DshUsageRecord = [
  number,
  string,
  string,
  number,
  number,
  number,
  number,
  number,
  number,
  number
];

// [ts, provider, model]
export type DshRequestRecord = [number, string, string];

export interface DshUsageCacheFile {
  size: number;
  mtimeMs: number;
  isSubagent?: boolean;
  records: DshUsageRecord[];
  requestRecords: DshRequestRecord[];
}

export interface DshUsageCache {
  version: number;
  perFile: Record<string, DshUsageCacheFile>;
}

export type DshPerFileMap = Record<string, DshUsageCacheFile>;

export function dshSessionsBaseDir(): string {
  const home = homedir().replace(/\\/g, "/");
  return `${home}/.dsh/sessions`;
}

export function dshUsageCachePath(): string {
  const home = homedir().replace(/\\/g, "/");
  return `${home}/.pimate/dsh-usage-cache.json`;
}

/**
 * Locate complete Zstandard frames in a concatenated-frame `.jsonl.zstd` buffer.
 * Mirrors `@deepseek-ai/dsh-session-persistence-jsonl` so torn tail writes are ignored safely.
 */
export function scanZstdFrames(buffer: Buffer): Array<{ start: number; end: number }> {
  return Array.from(iterateZstdFrames(buffer));
}

function* iterateZstdFrames(buffer: Buffer): Generator<{ start: number; end: number }> {
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4 || buffer.readUInt32LE(offset) !== ZSTD_MAGIC) break;
    offset += 4;
    if (offset >= buffer.length) break;
    const descriptor = buffer.readUInt8(offset++);
    if ((descriptor & 24) !== 0) break;
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const checksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (buffer.length - offset < remainingHeaderBytes) break;
    offset += remainingHeaderBytes;
    let complete = true;
    for (;;) {
      if (buffer.length - offset < 3) {
        complete = false;
        break;
      }
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) {
        complete = false;
        break;
      }
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (buffer.length - offset < payloadBytes) {
        complete = false;
        break;
      }
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (!complete) break;
    if (checksum) {
      if (buffer.length - offset < 4) break;
      offset += 4;
    }
    yield { start, end: offset };
  }
}

export function canDecompressDshZstd(): boolean {
  const zstdDecompress = (zlib as unknown as { zstdDecompressSync?: (input: Buffer) => Buffer }).zstdDecompressSync;
  return typeof zstdDecompress === "function";
}

export function decompressDshZstdJsonl(buffer: Buffer): string {
  return Array.from(decompressDshZstdChunks(buffer)).join("");
}

function* decompressDshZstdChunks(buffer: Buffer, requireComplete = false): Generator<string> {
  const zstdDecompress = (zlib as unknown as { zstdDecompressSync?: (input: Buffer) => Buffer }).zstdDecompressSync;
  if (typeof zstdDecompress !== "function") {
    if (requireComplete) throw new Error("DSH log decompression unavailable.");
    return;
  }
  const decoder = new StringDecoder("utf8");
  let consumed = 0;
  for (const frame of iterateZstdFrames(buffer)) {
    let decoded: Buffer;
    try {
      decoded = zstdDecompress(buffer.subarray(frame.start, frame.end));
    } catch (error) {
      if (requireComplete) throw error;
      break;
    }
    consumed = frame.end;
    yield decoder.write(decoded);
  }
  if (requireComplete && (!consumed || consumed !== buffer.length)) {
    throw new Error("Incomplete DSH session log.");
  }
  yield decoder.end();
}

function* readDshJsonlLines(chunks: Iterable<string>): Generator<string> {
  let pending = "";
  for (const chunk of chunks) {
    let start = 0;
    for (let end = chunk.indexOf("\n"); end >= 0; end = chunk.indexOf("\n", start)) {
      yield pending + chunk.slice(start, end);
      pending = "";
      start = end + 1;
    }
    pending += chunk.slice(start);
  }
  if (pending) yield pending;
}

/**
 * Official per-1M USD rates from DSH's bundled DeepSeek provider catalog (`deepseek.json`),
 * falling back to `calculateAgyCost` for non-DeepSeek routes configured inside DSH.
 */
export function calculateDshCost(
  modelId: string,
  usage: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; total: number },
  at = Date.now()
): number | null {
  const s = String(modelId || "").trim().toLowerCase();
  const input = Math.max(0, Number(usage.input) || 0);
  const output = Math.max(0, Number(usage.output) || 0);
  const cacheRead = Math.max(0, Number(usage.cacheRead) || 0);
  const cacheWrite = Math.max(0, Number(usage.cacheWrite) || 0);

  let rates: { input: number; output: number; cacheRead: number; cacheWrite: number } | null = null;
  if (s.includes("deepseek-flash") || s.includes("deepseek-v4.1-flash") || s.includes("deepseek-chat")) {
    rates = { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0 };
  } else if (s.includes("deepseek-v4-pro") || s.includes("deepseek-pro") || s.includes("deepseek-reasoner")) {
    rates = { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 };
  }

  if (rates) {
    return (
      input * rates.input +
      cacheRead * rates.cacheRead +
      cacheWrite * rates.cacheWrite +
      output * rates.output
    ) / MILLION;
  }

  return calculateAgyCost(
    modelId,
    {
      input: input + cacheWrite,
      output,
      thinking: Math.max(0, Number(usage.reasoning) || 0),
      cacheRead,
      total: Math.max(0, Number(usage.total) || 0),
    },
    at
  );
}

function extractDshEventUsage(ev: any): {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
} | null {
  if (!ev || typeof ev !== "object" || !ev.data) return null;
  let usage: any = ev.type === "assistant/message" ? ev.data.usage : undefined;
  if (!usage && Array.isArray(ev.data.stream)) {
    for (let i = ev.data.stream.length - 1; i >= 0; i--) {
      const chunk = ev.data.stream[i];
      if (chunk?.usage && typeof chunk.usage === "object") {
        usage = chunk.usage;
        break;
      }
    }
  }
  if (!usage || typeof usage !== "object") return null;
  const inputTokens = Math.max(0, Number(usage.inputTokens) || 0);
  const outputTokens = Math.max(0, Number(usage.outputTokens) || 0);
  const cacheReadTokens = Math.max(0, Number(usage.cacheReadTokens) || 0);
  const cacheWriteTokens = Math.max(0, Number(usage.cacheWriteTokens) || 0);
  const reasoningTokens = Math.max(0, Number(usage.reasoningTokens) || 0);
  const totalTokens =
    Math.max(0, Number(usage.totalTokens) || 0) ||
    inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens + totalTokens <= 0) {
    return null;
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens,
  };
}

export function parseDshSessionJsonl(
  rawText: string,
  st: { size: number; mtimeMs: number }
): DshUsageCacheFile {
  return parseDshSessionLines(readDshJsonlLines([rawText]), st);
}

function parseDshSessionLines(lines: Iterable<string>, st: { size: number; mtimeMs: number }): DshUsageCacheFile {
  const records: DshUsageRecord[] = [];
  const requestRecords: DshRequestRecord[] = [];
  let isSubagent = false;
  let currentProvider = "deepseek-official";
  let currentModel = "unknown";
  let pendingRequests = 0;
  let lastSlot: { turn: number; step: number; index: number } | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: any;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const ev = parsed?.event && typeof parsed.event === "object" ? parsed.event : parsed;
    if (!ev || typeof ev !== "object") continue;

    if (ev.type === "session") {
      if (ev.origin === "subagent" || ev.parentSessionId || (typeof ev.parentSession === "string" && ev.parentSession.length > 0)) {
        isSubagent = true;
      }
      continue;
    }

    if (ev.type === "request/context" && ev.data) {
      if (typeof ev.data.provider === "string" && ev.data.provider) currentProvider = ev.data.provider;
      if (typeof ev.data.model === "string" && ev.data.model) currentModel = ev.data.model;
      // DSH writes user/message before preparing the model call. It writes
      // request/context only when the model or other request settings change.
      for (let i = requestRecords.length - pendingRequests; i < requestRecords.length; i++) {
        requestRecords[i][1] = currentProvider;
        requestRecords[i][2] = currentModel;
      }
      continue;
    }

    if (ev.type === "user/message" && ev.data?.source?.kind === "user") {
      const ts = typeof ev.time === "number" && Number.isFinite(ev.time) ? ev.time : 0;
      requestRecords.push([ts, currentProvider, currentModel]);
      pendingRequests++;
      continue;
    }

    if (ev.type === "turn/end" || ev.type === "turn/start") {
      pendingRequests = 0;
      lastSlot = null;
      continue;
    }

    if (ev.type === "llm/retry-started" && ev.data) {
      if (lastSlot && lastSlot.turn === ev.data.turn && lastSlot.step === ev.data.step) {
        lastSlot = null;
      }
      continue;
    }

    if (ev.type === "assistant/message" || ev.type === "assistant/attempt") {
      pendingRequests = 0;
      const usage = extractDshEventUsage(ev);
      if (!usage) continue;
      const ts = typeof ev.time === "number" && Number.isFinite(ev.time) ? ev.time : 0;
      const turn = Number(ev.data?.turn);
      const step = Number(ev.data?.step);
      const cost =
        calculateDshCost(
          currentModel,
          {
            input: usage.inputTokens,
            output: usage.outputTokens,
            reasoning: usage.reasoningTokens,
            cacheRead: usage.cacheReadTokens,
            cacheWrite: usage.cacheWriteTokens,
            total: usage.totalTokens,
          },
          ts || Date.now()
        ) ?? -1;

      const row: DshUsageRecord = [
        ts,
        currentProvider,
        currentModel,
        usage.inputTokens,
        usage.outputTokens,
        usage.reasoningTokens,
        usage.cacheReadTokens,
        usage.cacheWriteTokens,
        usage.totalTokens,
        cost,
      ];

      if (
        Number.isFinite(turn) &&
        Number.isFinite(step) &&
        lastSlot &&
        lastSlot.turn === turn &&
        lastSlot.step === step
      ) {
        records[lastSlot.index] = row;
      } else {
        const index = records.length;
        records.push(row);
        if (Number.isFinite(turn) && Number.isFinite(step)) {
          lastSlot = { turn, step, index };
        } else {
          lastSlot = null;
        }
      }
    }
  }

  return {
    size: st.size,
    mtimeMs: st.mtimeMs,
    isSubagent,
    records,
    requestRecords,
  };
}

function loadDshUsageCache(cachePath: string): DshUsageCache | null {
  try {
    if (!existsSync(cachePath)) return null;
    const parsed = JSON.parse(readFileSync(cachePath, "utf8"));
    if (parsed?.version === 2 && parsed.perFile) {
      for (const file of Object.values(parsed.perFile) as DshUsageCacheFile[]) file.mtimeMs = -1;
      parsed.version = DSH_USAGE_CACHE_VERSION;
    }
    if (parsed?.version === DSH_USAGE_CACHE_VERSION && parsed.perFile && typeof parsed.perFile === "object") {
      return parsed as DshUsageCache;
    }
  } catch {
    // ignore corrupt cache
  }
  return null;
}

function saveDshUsageCache(cachePath: string, cache: DshUsageCache): void {
  try {
    const dir = dirname(cachePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(cachePath, JSON.stringify(cache), "utf8");
  } catch {
    // ignore write error
  }
}

export function scanDshUsageIncremental(
  baseDir = dshSessionsBaseDir(),
  cachePath = dshUsageCachePath(),
  options?: { decompress?: (buffer: Buffer) => string; canDecompress?: boolean }
): DshUsageCache {
  const cache = loadDshUsageCache(cachePath) || { version: DSH_USAGE_CACHE_VERSION, perFile: {} };
  let dirty = false;
  const seenRelPaths = new Set<string>();
  const canDecompress = options?.canDecompress ?? (options?.decompress ? true : canDecompressDshZstd());

  let scanComplete = true;
  function recordScanError(error: unknown): void {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") scanComplete = false;
  }

  function listChildren(directory: string): string[] {
    try {
      return readdirSync(directory).map(name => join(directory, name));
    } catch (error) {
      recordScanError(error);
      return [];
    }
  }

  for (const workspaceDir of listChildren(baseDir)) {
    for (const sessionDir of listChildren(workspaceDir)) {
      const logPath = join(sessionDir, "session.v4.jsonl.zstd");
      let st;
      try {
        st = statSync(logPath);
        if (!st.isFile()) continue;
      } catch (error) {
        recordScanError(error);
        continue;
      }
      const rel = relative(baseDir, logPath).replace(/\\/g, "/");
      seenRelPaths.add(rel);
      const cached = cache.perFile[rel];
      if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) continue;
      if (!canDecompress) continue;

      try {
        const compressed = readFileSync(logPath);
        if (compressed.length !== st.size || !compressed.length) continue;
        const chunks = options?.decompress ? [options.decompress(compressed)] : decompressDshZstdChunks(compressed, true);
        cache.perFile[rel] = parseDshSessionLines(readDshJsonlLines(chunks), st);
        dirty = true;
      } catch {
        // Keep any existing entry when the log cannot be read or decoded.
      }
    }
  }

  if (scanComplete) {
    for (const rel of Object.keys(cache.perFile)) {
      if (!seenRelPaths.has(rel)) {
        delete cache.perFile[rel];
        dirty = true;
      }
    }
  }

  if (dirty) saveDshUsageCache(cachePath, cache);
  return cache;
}
