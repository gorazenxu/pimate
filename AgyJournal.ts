import { promises as fs, type Stats } from "fs";
import { dirname } from "path";

const FLUSH_DELAY_MS = 400;
const STORE_VERSION = 1;

function sameFile(a: Stats, b: Stats): boolean {
  return a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.size === b.size;
}

/** Pimate's append-only AGY ledgers are shared by all open vaults. Keep disk
 * records separate from local pending writes so a refresh cannot lose either. */
export class AgyJournal<T extends object> {
  private records = new Map<string, T>();
  private pending = new Map<string, T>();
  private inFlight = new Map<string, T>();
  private lastStat: Stats | undefined;
  private needsNewline = false;
  private loading: Promise<void> | null = null;
  private writing = false;
  private writeTail: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly getPath: () => string,
    private readonly field: "record" | "snapshot",
    private readonly normalize: (raw: unknown) => T | null,
    private readonly key: (record: T) => string,
  ) {}

  private async refresh(): Promise<void> {
    // While a local append is in progress, readers see its in-memory batch
    // immediately. They never have to wait for a slow or blocked write.
    if (this.writing) return;
    if (!this.loading) {
      this.loading = this.reloadIfChanged().finally(() => { this.loading = null; });
    }
    await this.loading;
  }

  private async reloadIfChanged(): Promise<void> {
    const file = this.getPath();
    try {
      const stat = await fs.stat(file);
      if (this.lastStat && sameFile(stat, this.lastStat)) return;
      const raw = await fs.readFile(file, "utf8");
      const records = new Map<string, T>();
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed?.version !== STORE_VERSION) continue;
          const entry = this.normalize(parsed[this.field]);
          if (!entry) continue;
          const key = this.key(entry);
          if (!records.has(key)) records.set(key, entry);
        } catch {
          // One truncated or invalid line must not invalidate the rest.
        }
      }
      this.records = records;
      this.lastStat = stat;
      this.needsNewline = !!raw && !raw.endsWith("\n");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.lastStat = undefined;
        this.records.clear();
        this.needsNewline = false;
      }
      // Keep the last good snapshot through transient read failures.
    }
  }

  async readAll(): Promise<T[]> {
    await this.refresh();
    const merged = new Map(this.records);
    for (const [key, value] of this.inFlight) if (!merged.has(key)) merged.set(key, value);
    for (const [key, value] of this.pending) if (!merged.has(key)) merged.set(key, value);
    return [...merged.values()];
  }

  record(record: T): void {
    this.pending.set(this.key(record), record);
    if (!this.timer) {
      this.timer = setTimeout(() => { void this.flush(); }, FLUSH_DELAY_MS);
    }
  }

  async flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.pending.size) return this.writeTail;
    const batch = this.pending;
    this.pending = new Map();
    for (const [key, value] of batch) this.inFlight.set(key, value);
    this.writeTail = this.writeTail.then(async () => {
      try {
        await this.refresh();
        this.writing = true;
        const fresh = [...batch].filter(([key]) => !this.records.has(key));
        if (fresh.length === 0) return;
        const file = this.getPath();
        await fs.mkdir(dirname(file), { recursive: true });
        const payload = (this.needsNewline ? "\n" : "") + fresh
          .map(([, value]) => JSON.stringify({ version: STORE_VERSION, [this.field]: value }))
          .join("\n") + "\n";
        await fs.appendFile(file, payload, { encoding: "utf8", mode: 0o600 });
        for (const [key, value] of fresh) this.records.set(key, value);
        this.needsNewline = false;
        const previous = this.lastStat;
        const after = await fs.stat(file).catch(() => undefined);
        // If another window appended too, force a refresh on the next read.
        this.lastStat = after && (!previous || previous.ino === after.ino) &&
          after.size === (previous?.size ?? 0) + Buffer.byteLength(payload) ? after : undefined;
      } catch (error) {
        for (const [key, value] of batch) {
          if (this.inFlight.get(key) === value && !this.pending.has(key)) this.pending.set(key, value);
        }
        console.warn("[agy] Could not append journal " + this.field, error);
      } finally {
        this.writing = false;
        for (const [key, value] of batch) {
          if (this.inFlight.get(key) === value) this.inFlight.delete(key);
        }
      }
    });
    await this.writeTail;
  }
}
