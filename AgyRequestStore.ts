import { randomUUID } from "crypto";
import { AgyJournal } from "./AgyJournal";
import * as os from "os";
import * as path from "path";

/**
 * A request accepted by Pimate's AGY adapter.
 *
 * This is deliberately separate from AGY's usage snapshots. A snapshot is a
 * cumulative accounting observation, while this record represents one prompt
 * submitted through Pimate. No prompt text is persisted.
 */
export interface AgyRequestRecord {
  conversationId: string;
  model: string;
  observedAt: number;
  /** Unique across windows, including same-millisecond submissions. */
  requestId?: string;
}

function getHomeDir(): string {
  return process.env.HOME || os.homedir();
}

export function getAgyRequestStorePath(): string {
  return path.join(getHomeDir(), ".pimate", "agy-requests.jsonl");
}

function positiveNumber(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function normalizeRecord(value: unknown): AgyRequestRecord | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<AgyRequestRecord>;
  const conversationId =
    typeof raw.conversationId === "string" ? raw.conversationId.trim() : "";
  if (!conversationId) return null;
  const observedAt = positiveNumber(raw.observedAt);
  if (!observedAt) return null;
  return {
    conversationId,
    model: typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : "unknown",
    observedAt,
    requestId: typeof raw.requestId === "string" && raw.requestId.trim()
      ? raw.requestId.trim()
      : undefined,
  };
}

function recordKey(record: AgyRequestRecord): string {
  return record.requestId
    ? [record.conversationId, record.requestId].join(":")
    : [record.conversationId, record.observedAt, record.model].join(":");
}

/** Pimate-owned append-only ledger for AGY requests created after this feature. */
export class AgyRequestStore {
  private static readonly journal = new AgyJournal(getAgyRequestStorePath, "record", normalizeRecord, recordKey);

  static readAll(): Promise<AgyRequestRecord[]> {
    return this.journal.readAll();
  }

  static record(record: AgyRequestRecord): void {
    const normalized = normalizeRecord(record);
    if (!normalized) return;
    normalized.requestId ||= randomUUID();
    this.journal.record(normalized);
  }

  static flush(): Promise<void> {
    return this.journal.flush();
  }
}
