import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";

/** A missing file is empty. A broken file must never trigger a fallback key. */
export function readPiAuth(filePath: string): Record<string, any> | null {
  try {
    const data: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
  }
  // JSON.parse errors can include fragments of the original secrets.
  console.warn("[pimate] Cannot read Pi credentials. File contents omitted.");
  return null;
}

export function hasPiCredential(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const { type, key, access, refresh } = entry as Record<string, unknown>;
  const present = (value: unknown) => typeof value === "string" && !!value.trim();
  return type === "oauth" ? present(access) || present(refresh) : present(key);
}

/** Let Pi resolve command keys and interpolated config values in its own process. */
export function literalPiKey(key: unknown): string {
  const value = typeof key === "string" ? key.trim() : "";
  return value.startsWith("!") || /\$[\w{!$]/.test(value) ? "" : value;
}

export function piKeyForProvider(
  data: Record<string, any> | null,
  provider: string,
  settings: { apiKey: string; legacyApiKeyProvider?: string }
): string {
  if (!data || !provider) return "";
  if (Object.hasOwn(data, provider)) {
    const entry = data[provider];
    return entry?.type === "api_key" ? literalPiKey(entry.key) : "";
  }
  return settings.legacyApiKeyProvider === provider ? literalPiKey(settings.apiKey) : "";
}

function readSnapshot(filePath: string): string | null {
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) throw new Error("Refusing to replace a linked auth file");
    return fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error("Cannot read auth file safely");
  }
}

/** Validate the same file and symlink constraints for a multi-file edit. */
export function editablePiAuth(filePath: string): { before: string | null; data: Record<string, any> } {
  const before = readSnapshot(filePath);
  let data: Record<string, any> = {};
  if (before !== null) {
    try {
      data = JSON.parse(before);
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
    } catch {
      throw new Error("Invalid auth file; existing credentials were not overwritten");
    }
  }
  // Treat all provider IDs, including names inherited from Object, as data.
  Object.setPrototypeOf(data, null);
  return { before, data };
}

export function checkPiCredential(data: Record<string, unknown>, provider: string, expected: unknown): void {
  if (JSON.stringify(data[provider]) !== JSON.stringify(expected)) {
    throw new Error("Pi credentials changed. Reopen settings and retry.");
  }
}

/** Update only the requested fields, using the latest file, never a UI snapshot. */
export function updatePiAuthFile(
  filePath: string,
  update: (data: Record<string, any>) => void
): void {
  const { before, data } = editablePiAuth(filePath);
  update(data);
  if (before === null && !Object.keys(data).length) return;
  const serialized = JSON.stringify(data, null, 2);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = path.join(path.dirname(filePath), `.pimate-auth-${randomUUID()}.tmp`);
  let fd: number | undefined;
  try {
    fd = fs.openSync(temporary, "wx", 0o600);
    fs.writeFileSync(fd, serialized, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    // Detect external refreshes before replacement (optimistic concurrency check).
    if (readSnapshot(filePath) !== before) throw new Error("Auth file changed; retry saving credentials");
    fs.renameSync(temporary, filePath);
  } catch (error) {
    // Do not expose file contents or credentials through filesystem errors.
    throw new Error("Could not save credentials safely; existing auth file was kept");
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { console.warn("[pimate] Could not close temporary auth file"); }
    }
    try { fs.unlinkSync(temporary); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.warn("[pimate] Could not remove temporary auth file");
      }
    }
  }
}
