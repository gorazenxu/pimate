import { createReadStream, promises as fs } from "fs";
import * as os from "os";
import * as path from "path";
import { createInterface } from "readline";
import { AgyJournal } from "./AgyJournal";

export interface AgyUsageTotals {
  input: number;
  output: number;
  thinking: number;
  cacheRead: number;
  total: number;
}

export interface AgyUsageSnapshot {
  conversationId: string;
  cwd: string;
  model: string;
  observedAt: number;
  numTurns?: number;
  origin?: "pimate" | "resumed";
  cumulative: AgyUsageTotals;
}

export interface AgyUsageDeltaRow {
  snapshot: AgyUsageSnapshot;
  delta: AgyUsageTotals;
  baseline: boolean;
  fromTranscript?: boolean;
}

export interface AgyTranscriptUsageEntry {
  observedAt: number;
  model: string;
  input: number;
  output: number;
  thinking: number;
  cacheRead: number;
  total: number;
}

const AGY_CONVERSATION_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CACHED_TRANSCRIPTS = 128;
const transcriptUsageCache = new Map<
  string,
  { sig: string; entries: AgyTranscriptUsageEntry[] }
>();

export function clearAgyTranscriptUsageCache(): void {
  transcriptUsageCache.clear();
}

export async function readAgyTranscriptUsage(
  conversationId: string,
  dataDir?: string
): Promise<AgyTranscriptUsageEntry[] | null> {
  const id = conversationId.trim();
  if (!AGY_CONVERSATION_UUID_RE.test(id)) return null;
  const resolvedDataDir = dataDir || path.join(getHomeDir(), ".gemini", "antigravity-cli");
  const transcriptPath = path.join(
    resolvedDataDir,
    "brain",
    id,
    ".system_generated",
    "logs",
    "transcript.jsonl"
  );

  let stat: Awaited<ReturnType<typeof fs.stat>>;
  try {
    stat = await fs.lstat(transcriptPath);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }
  const sig = [stat.ino, stat.ctimeMs, stat.mtimeMs, stat.size].join(":");
  const cacheKey = `${resolvedDataDir}\u0000${id}`;
  const cached = transcriptUsageCache.get(cacheKey);
  if (cached && cached.sig === sig) {
    transcriptUsageCache.delete(cacheKey);
    transcriptUsageCache.set(cacheKey, cached);
    return cached.entries;
  }

  const entries: AgyTranscriptUsageEntry[] = [];
  const stream = createReadStream(transcriptPath, { encoding: "utf8" });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.includes('"PLANNER_RESPONSE"')) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (parsed?.type !== "PLANNER_RESPONSE") continue;
      const input = nonNegativeNumber(parsed.input_tokens);
      const output = nonNegativeNumber(parsed.output_tokens);
      const thinking = nonNegativeNumber(parsed.thinking_tokens);
      const cacheRead = nonNegativeNumber(parsed.cache_read_tokens);
      if (input <= 0 && output <= 0 && thinking <= 0 && cacheRead <= 0) continue;
      const rawModel = typeof parsed.model === "string" ? parsed.model.trim() : "";
      const rawTs = typeof parsed.created_at === "string" ? Date.parse(parsed.created_at) : NaN;
      entries.push({
        observedAt: Number.isFinite(rawTs) && rawTs > 0 ? rawTs : 0,
        model: rawModel || "unknown",
        input,
        output,
        thinking,
        cacheRead,
        total: input + output,
      });
    }
  } catch {
    return null;
  } finally {
    lines.close();
    stream.destroy();
  }

  if (entries.length === 0) return null;
  entries.sort((a, b) => a.observedAt - b.observedAt);
  transcriptUsageCache.set(cacheKey, { sig, entries });
  if (transcriptUsageCache.size > MAX_CACHED_TRANSCRIPTS) {
    const oldest = transcriptUsageCache.keys().next().value;
    if (oldest !== undefined) transcriptUsageCache.delete(oldest);
  }
  return entries;
}

/**
 * Expand Orchestrator conversations into per-step, per-model usage rows by
 * streaming their local `transcript.jsonl` (`PLANNER_RESPONSE` records).
 * Non-Orchestrator conversations and conversations whose transcript is missing
 * keep their original `AgyUsageStore` delta rows untouched.
 */
export async function expandAgyUsageDeltasWithTranscripts(
  deltas: AgyUsageDeltaRow[],
  options: {
    dataDir?: string;
    isOrchestratorModel?: (modelId: string) => boolean;
  } = {}
): Promise<{
  deltas: AgyUsageDeltaRow[];
  expandedConversationIds: Set<string>;
  firstModelBySnapshot: Map<AgyUsageSnapshot, string>;
}> {
  const isOrch =
    options.isOrchestratorModel || ((modelId: string) => /orchestrator/i.test(modelId || ""));
  const groups = new Map<string, AgyUsageDeltaRow[]>();
  const expandedConversationIds = new Set<string>();
  const firstModelBySnapshot = new Map<AgyUsageSnapshot, string>();
  const replacements = new Map<AgyUsageDeltaRow, AgyUsageDeltaRow[]>();
  for (const row of deltas) {
    if (!row.baseline && isOrch(row.snapshot.model)) groups.set(row.snapshot.conversationId, []);
  }
  for (const row of deltas) groups.get(row.snapshot.conversationId)?.push(row);

  // A single conversation can alternate between ordinary and orchestrated
  // prompts. Only split a snapshot when the corresponding transcript window
  // reconciles with it. Missing, partial or unrelated steps cannot change the
  // total, move a resumed baseline into today, or replace later prompts.
  const queue = groups.entries();
  async function worker(): Promise<void> {
    for (const [convId, rows] of queue) {
      const entries = await readAgyTranscriptUsage(convId, options.dataDir);
      if (!entries?.length) continue;

      let cursor = 0;
      while (cursor < entries.length && !entries[cursor].observedAt) cursor++;
      rows.sort((a, b) => a.snapshot.observedAt - b.snapshot.observedAt);
      for (const row of rows) {
        const { snapshot, delta } = row;
        const first = cursor;
        while (cursor < entries.length && entries[cursor].observedAt <= snapshot.observedAt) cursor++;
        if (first === cursor || row.baseline || !isOrch(snapshot.model)) continue;
        const steps = entries.slice(first, cursor);
        const sums = { input: 0, output: 0, thinking: 0, cacheRead: 0 };
        for (const step of steps) {
          sums.input += step.input;
          sums.output += step.output;
          sums.thinking += step.thinking;
          sums.cacheRead += step.cacheRead;
        }
        if (sums.input !== delta.input || sums.output !== delta.output ||
            sums.cacheRead !== delta.cacheRead || sums.thinking > delta.thinking ||
            (delta.total > 0 && delta.total !== sums.input + sums.output)) continue;
        expandedConversationIds.add(convId);
        firstModelBySnapshot.set(snapshot, steps[0].model);
        const split: AgyUsageDeltaRow[] = steps.map(({ observedAt, model, ...totals }) => ({
          snapshot: { ...snapshot, model, observedAt, cumulative: totals },
          delta: totals,
          baseline: false,
          fromTranscript: true,
        }));
        // The transcript may omit per-step thinking counts. Attribute that
        // difference to the planner row without emitting a 0-total Orchestrator row
        // or charging output twice.
        const unassignedThinking = delta.thinking - sums.thinking;
        if (unassignedThinking > 0 && split.length > 0) {
          const nextTotals = {
            ...split[0].delta,
            thinking: split[0].delta.thinking + unassignedThinking,
          };
          split[0] = {
            ...split[0],
            snapshot: { ...split[0].snapshot, cumulative: nextTotals },
            delta: nextTotals,
          };
        }
        replacements.set(row, split);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(groups.size, 4) }, worker));
  return {
    deltas: replacements.size ? deltas.flatMap(row => replacements.get(row) || [row]) : deltas,
    expandedConversationIds,
    firstModelBySnapshot,
  };
}

function getHomeDir(): string {
  return process.env.HOME || os.homedir();
}

export function getAgyUsageStorePath(): string {
  return path.join(getHomeDir(), ".pimate", "agy-usage.jsonl");
}

function nonNegativeNumber(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function normalizeTotals(value: Partial<AgyUsageTotals> | undefined): AgyUsageTotals {
  return {
    input: nonNegativeNumber(value?.input),
    output: nonNegativeNumber(value?.output),
    thinking: nonNegativeNumber(value?.thinking),
    cacheRead: nonNegativeNumber(value?.cacheRead),
    total: nonNegativeNumber(value?.total),
  };
}

function normalizeSnapshot(value: unknown): AgyUsageSnapshot | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<AgyUsageSnapshot> & { version?: number };
  const conversationId = typeof raw.conversationId === "string" ? raw.conversationId.trim() : "";
  if (!conversationId) return null;
  const observedAt = nonNegativeNumber(raw.observedAt);
  if (!observedAt) return null;
  return {
    conversationId,
    cwd: typeof raw.cwd === "string" ? raw.cwd : "",
    model: typeof raw.model === "string" ? raw.model : "unknown",
    observedAt,
    numTurns:
      typeof raw.numTurns === "number" && Number.isFinite(raw.numTurns)
        ? raw.numTurns
        : undefined,
    origin: raw.origin === "pimate" || raw.origin === "resumed" ? raw.origin : undefined,
    cumulative: normalizeTotals(raw.cumulative),
  };
}

function snapshotKey(snapshot: AgyUsageSnapshot): string {
  const totals = snapshot.cumulative;
  return [
    snapshot.conversationId,
    snapshot.numTurns ?? "",
    totals.input,
    totals.output,
    totals.thinking,
    totals.cacheRead,
    totals.total,
  ].join(":");
}

/**
 * Pimate-owned, append-only AGY usage journal.
 *
 * AGY's conversation database is an internal SQLite/Protobuf store and does
 * not expose a stable historical usage API. We therefore persist the usage
 * snapshots AGY already emits in stream-json. Writes are batched and never
 * happen on the token-delta path.
 */
export class AgyUsageStore {
  private static readonly journal = new AgyJournal(getAgyUsageStorePath, "snapshot", normalizeSnapshot, snapshotKey);

  static async getLatest(conversationId: string): Promise<AgyUsageSnapshot | null> {
    const id = conversationId.trim();
    if (!id) return null;
    let latest: AgyUsageSnapshot | null = null;
    for (const snapshot of await this.journal.readAll()) {
      if (snapshot.conversationId !== id) continue;
      const usage = snapshot.cumulative;
      if (!usage.input && !usage.output && !usage.thinking && !usage.cacheRead && !usage.total) continue;
      if (!latest || snapshot.observedAt > latest.observedAt ||
          (snapshot.observedAt === latest.observedAt && (snapshot.numTurns ?? -1) >= (latest.numTurns ?? -1))) {
        latest = snapshot;
      }
    }
    return latest;
  }

  static readAll(): Promise<AgyUsageSnapshot[]> {
    return this.journal.readAll();
  }

  static record(snapshot: AgyUsageSnapshot): void {
    const normalized = normalizeSnapshot(snapshot);
    if (normalized) this.journal.record(normalized);
  }

  static flush(): Promise<void> {
    return this.journal.flush();
  }
}
