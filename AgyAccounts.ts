import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as http from "http";
import type { requestUrl } from "obsidian";
import * as crypto from "crypto";
import { execFileSync, spawn, spawnSync } from "child_process";

export interface AgyDirectQuotaBucket {
  id: string;
  name: string;
  window: string;
  remainingFraction: number;
  resetTime?: string;
}

export interface AgyDirectQuotaGroup {
  name: string;
  description?: string;
  buckets: AgyDirectQuotaBucket[];
}

export interface AgyDirectQuotaStatus {
  groups: AgyDirectQuotaGroup[];
  fetchedAt: number;
}

export const AGY_ACCOUNT_QUOTA_STALE_MS = 180_000;
export const AGY_MANUAL_REFRESH_COOLDOWN_MS = 15_000;
export const AGY_CLI_USAGE_CALIBRATION_TTL_MS = 15 * 60 * 1_000;

export interface AgyQuotaSnapshot {
  gemini5h: number | null;
  gemini7d: number | null;
  claude5h: number | null;
  claude7d: number | null;
  gemini5hResetTime?: string;
  gemini7dResetTime?: string;
  claude5hResetTime?: string;
  claude7dResetTime?: string;
  fullCalibratedAtMs?: number;
  tierName?: string;
  nextResetAtMs?: number | null;
  updatedAtMs: number;
}

export interface AgyStoredAccount {
  email: string;
  name?: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  idToken?: string;
  projectId?: string;
  tierId?: string;
  quota?: AgyQuotaSnapshot;
  addedAtMs: number;
  updatedAtMs: number;
}

export type AgyAutoSwitchTarget = "gemini5h" | "gemini7d" | "claude5h" | "claude7d";

export interface AgyAutoSwitchConfig {
  enabled: boolean;
  target: AgyAutoSwitchTarget;
  thresholdPct: number;
  cooldownSec: number;
  lastSwitchAtMs?: number;
  lastResult?: {
    ok: boolean;
    fromEmail?: string;
    toEmail?: string;
    atMs: number;
    message?: string;
    error?: string;
  };
}

export interface AgyAccountsStore {
  version: number;
  activeEmail: string;
  accounts: Record<string, AgyStoredAccount>;
  autoSwitch?: AgyAutoSwitchConfig;
}

export interface AgyOAuthClientConfig {
  key: string;
  clientId: string;
  clientSecret: string;
  source: string;
}

export interface AgyAccountsOptions {
  homeDir?: string;
  baseDir?: string;
  storePath?: string;
  oauthClientId?: string;
  oauthClientSecret?: string;
  openExternal?: (url: string) => void | Promise<void>;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  writeSystemCred?: (payload: Record<string, unknown>) => { ok: boolean; error?: string };
  readSystemCred?: () => Record<string, unknown> | null;
  binaryCandidates?: string[];
}

export interface AgyActionResult {
  ok: boolean;
  email?: string;
  error?: string;
  message?: string;
  quotaOk?: boolean;
  quotaError?: string;
  store?: AgyAccountsStore;
}

const OFFICIAL_OAUTH_CLIENT_PAIRS = [
  {
    key: "antigravity_default",
    clientIdSha256: "bf00c418024ba6bf606ccdc37120976e41bc429dd1d46ecf16a729aa532626ea",
    clientSecretSha256: "1d2f041093fd95aa8995a038c711d50a7960da09a505381c09a745d6ad0ecc60",
  },
  {
    key: "antigravity_enterprise",
    clientIdSha256: "69dee430c4e956f6b672b99a846566d6a86814999fc3b3b050697c0d65ea80c3",
    clientSecretSha256: "a2ddedc84850a9c48b7e01d61700848083bf0e10fb8d6c99c496803e8b48ced0",
  },
];

const ANTIGRAVITY_OAUTH_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
  "https://www.googleapis.com/auth/aicode",
];

const OAUTH_AUTH_URL = "https://accounts.google.com/o/oauth2/auth";
const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const OAUTH_USERINFO_URL = "https://www.googleapis.com/oauth2/v2/userinfo";
const CLOUDCODE_PROD_URL = "https://cloudcode-pa.googleapis.com";
const CLOUDCODE_DAILY_URL = "https://daily-cloudcode-pa.googleapis.com";

const CALLBACK_PORT_START = 11451;
const CALLBACK_PORT_RANGE = 80;

let cachedOAuthPairs: AgyOAuthClientConfig[] | null = null;

function normalizeEmail(email: string | undefined | null): string {
  return String(email || "").trim().toLowerCase();
}

function getAgyPaths(options: AgyAccountsOptions = {}) {
  const homeDir = options.homeDir || os.homedir();
  const cliDir = options.baseDir || path.join(homeDir, ".gemini", "antigravity-cli");
  const geminiDir = path.join(homeDir, ".gemini");
  return {
    homeDir,
    cliDir,
    cacheDir: path.join(cliDir, "cache"),
    storePath: options.storePath || path.join(cliDir, "pimate-accounts.json"),
    cliTokenPath: path.join(cliDir, "antigravity-oauth-token"),
    oauthCredsPath: path.join(geminiDir, "oauth_creds.json"),
    googleAccountsPath: path.join(geminiDir, "google_accounts.json"),
    statusCachePath: path.join(cliDir, "cache", "pimate-account-status.json"),
    quotaCachePath: path.join(cliDir, "cache", "pimate-quota-cache.json"),
  };
}

function atomicWriteJson(filePath: string, data: unknown, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode });
    fs.renameSync(tmp, filePath);
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return fallback;
  }
}

const DEFAULT_AUTO_SWITCH_CONFIG: AgyAutoSwitchConfig = {
  enabled: false,
  target: "gemini5h",
  thresholdPct: 10,
  cooldownSec: 60,
};

function normalizeAutoSwitchConfig(raw: Partial<AgyAutoSwitchConfig> | undefined): AgyAutoSwitchConfig {
  const validTargets: AgyAutoSwitchTarget[] = ["gemini5h", "gemini7d", "claude5h", "claude7d"];
  const target = raw?.target && validTargets.includes(raw.target) ? raw.target : DEFAULT_AUTO_SWITCH_CONFIG.target;
  const thresholdRaw = Number(raw?.thresholdPct);
  const thresholdPct = Number.isFinite(thresholdRaw)
    ? Math.max(1, Math.min(95, Math.round(thresholdRaw)))
    : DEFAULT_AUTO_SWITCH_CONFIG.thresholdPct;
  const cooldownRaw = Number(raw?.cooldownSec);
  const cooldownSec = Number.isFinite(cooldownRaw)
    ? Math.max(10, Math.min(3600, Math.round(cooldownRaw)))
    : DEFAULT_AUTO_SWITCH_CONFIG.cooldownSec;
  return {
    enabled: Boolean(raw?.enabled),
    target,
    thresholdPct,
    cooldownSec,
    ...(typeof raw?.lastSwitchAtMs === "number" ? { lastSwitchAtMs: raw.lastSwitchAtMs } : {}),
    ...(raw?.lastResult ? { lastResult: raw.lastResult } : {}),
  };
}

function hasDefaultPathsOptions(options: AgyAccountsOptions): boolean {
  return (
    !options.readSystemCred &&
    !options.writeSystemCred &&
    !options.homeDir &&
    !options.baseDir &&
    !options.storePath
  );
}

let cachedLiveEmail: { email: string; expiresAtMs: number } | null = null;

function invalidateLiveActiveEmailCache(): void {
  cachedLiveEmail = null;
}

function readSystemCredPayload(options: AgyAccountsOptions = {}): Record<string, unknown> | null {
  if (options.readSystemCred) return options.readSystemCred();
  if (process.platform === "darwin") return readMacKeychainCred();
  if (process.platform === "win32") return readWinCred();
  return null;
}

function extractEmailFromCredPayload(payload: Record<string, unknown> | null | undefined): string {
  if (!payload || typeof payload !== "object") return "";
  const idTok = typeof payload.id_token === "string" ? payload.id_token : undefined;
  return normalizeEmail(
    (typeof payload.id_token_email === "string" ? payload.id_token_email : "") ||
    (decodeJwtPayload(idTok)?.email as string | undefined) ||
    (typeof payload.email === "string" ? payload.email : "")
  );
}

function extractTokensFromCredPayload(payload: Record<string, unknown> | null | undefined): {
  accessToken: string;
  refreshToken: string;
  expiresAt: string;
  idToken?: string;
} | null {
  if (!payload || typeof payload !== "object") return null;
  const tokObj = (payload.token && typeof payload.token === "object" ? payload.token : payload) as Record<string, unknown>;
  const accessToken = String(tokObj?.access_token || "");
  const refreshToken = String(tokObj?.refresh_token || "");
  const expiryRaw = tokObj?.expiry ?? tokObj?.expiry_date;
  const expiresAt = typeof expiryRaw === "number"
    ? new Date(expiryRaw).toISOString()
    : (typeof expiryRaw === "string" && expiryRaw ? expiryRaw : "");
  const idToken = typeof payload.id_token === "string" ? payload.id_token : undefined;
  if (!refreshToken && !accessToken) return null;
  return { accessToken, refreshToken, expiresAt, idToken };
}

export function resolveLiveActiveAgyEmail(options: AgyAccountsOptions = {}, fresh = false): string {
  const useCache = hasDefaultPathsOptions(options);
  if (!fresh && useCache && cachedLiveEmail && Date.now() < cachedLiveEmail.expiresAtMs) {
    return cachedLiveEmail.email;
  }

  const paths = getAgyPaths(options);
  const sysCred = readSystemCredPayload(options);
  const sysEmail = extractEmailFromCredPayload(sysCred);
  let resolved = sysEmail;

  if (!resolved) {
    const cliTok = readJsonSafe<Record<string, unknown> | null>(paths.cliTokenPath, null);
    resolved = extractEmailFromCredPayload(cliTok);
  }
  if (!resolved) {
    const oauthCreds = readJsonSafe<Record<string, unknown> | null>(paths.oauthCredsPath, null);
    resolved = extractEmailFromCredPayload(oauthCreds);
  }
  if (!resolved) {
    const statusCache = readJsonSafe<{ email?: string } | null>(paths.statusCachePath, null);
    resolved = normalizeEmail(statusCache?.email);
  }
  if (!resolved) {
    const googleAccounts = readJsonSafe<{ active?: string } | null>(paths.googleAccountsPath, null);
    resolved = normalizeEmail(googleAccounts?.active);
  }

  if (useCache) {
    cachedLiveEmail = { email: resolved, expiresAtMs: Date.now() + 2_000 };
  }
  return resolved;
}

export function resolveActiveAgyAccountEmail(options: AgyAccountsOptions = {}, fresh = false): string {
  return resolveLiveActiveAgyEmail(options, fresh) || normalizeEmail(loadAgyAccountsStore(options).activeEmail);
}

export interface AgySyncResult {
  store: AgyAccountsStore;
  liveEmail: string;
  isExternalActive: boolean;
  changed: boolean;
}

/**
 * Reconcile Pimate's account store activeEmail & caches with the live OS/CLI credential
 * (e.g., when switched externally via `agy auth` or desktop plugin).
 */
export function syncAgyAccountsStoreWithSystem(options: AgyAccountsOptions = {}): AgySyncResult {
  invalidateLiveActiveEmailCache();
  const paths = getAgyPaths(options);
  const store = loadAgyAccountsStore(options);
  const sysCred = readSystemCredPayload(options);
  const sysEmail = extractEmailFromCredPayload(sysCred);
  const cliTok = !sysEmail ? readJsonSafe<Record<string, unknown> | null>(paths.cliTokenPath, null) : null;
  const cliEmail = !sysEmail ? extractEmailFromCredPayload(cliTok) : "";
  const oauthCreds = !sysEmail && !cliEmail
    ? readJsonSafe<Record<string, unknown> | null>(paths.oauthCredsPath, null)
    : null;
  const statusCache = !sysEmail && !cliEmail
    ? readJsonSafe<{ email?: string } | null>(paths.statusCachePath, null)
    : null;
  const googleAccounts = !sysEmail && !cliEmail
    ? readJsonSafe<{ active?: string } | null>(paths.googleAccountsPath, null)
    : null;
  const liveEmail = sysEmail || cliEmail ||
    extractEmailFromCredPayload(oauthCreds) ||
    normalizeEmail(statusCache?.email) ||
    normalizeEmail(googleAccounts?.active);
  if (hasDefaultPathsOptions(options)) {
    cachedLiveEmail = { email: liveEmail, expiresAtMs: Date.now() + 2_000 };
  }

  if (!liveEmail) {
    return { store, liveEmail: store.activeEmail || "", isExternalActive: false, changed: false };
  }

  const rawQuotaCache = readJsonSafe<{ email?: string; data?: AgyDirectQuotaStatus } | null>(paths.quotaCachePath, null);
  const cachedEmail = normalizeEmail(rawQuotaCache?.email);
  const cachedQuotaBelongsToAnotherAccount = rawQuotaCache?.data &&
    (cachedEmail ? cachedEmail !== liveEmail : normalizeEmail(store.activeEmail) !== liveEmail);
  if (cachedQuotaBelongsToAnotherAccount) {
    clearCachedAgyQuotaStatus(options);
  }

  if (fs.existsSync(paths.statusCachePath)) {
    const curStatus = statusCache ?? readJsonSafe<{ email?: string; capturedAt?: number } | null>(paths.statusCachePath, null);
    if (normalizeEmail(curStatus?.email) !== liveEmail) {
      try {
        atomicWriteJson(paths.statusCachePath, { email: liveEmail, capturedAt: Date.now() }, 0o600);
      } catch {
        /* ignore status cache sync error */
      }
    }
  }

  const existing = store.accounts[liveEmail];
  if (!existing) {
    return { store, liveEmail, isExternalActive: true, changed: false };
  }

  let changed = false;
  if (store.activeEmail !== liveEmail) {
    store.activeEmail = liveEmail;
    changed = true;
  }

  const credSource = sysEmail === liveEmail ? sysCred : (cliEmail === liveEmail ? cliTok : null);
  const tokens = extractTokensFromCredPayload(credSource);
  if (tokens?.refreshToken) {
    const nextExp = Date.parse(tokens.expiresAt || "");
    const prevExp = Date.parse(existing.expiresAt || "");
    const tokenChanged =
      tokens.refreshToken !== existing.refreshToken ||
      (tokens.accessToken &&
        tokens.accessToken !== existing.accessToken &&
        Number.isFinite(nextExp) &&
        (!Number.isFinite(prevExp) || nextExp > prevExp));
    if (tokenChanged) {
      store.accounts[liveEmail] = {
        ...existing,
        accessToken: tokens.accessToken || existing.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: tokens.expiresAt || existing.expiresAt,
        ...(tokens.idToken ? { idToken: tokens.idToken } : {}),
        updatedAtMs: Date.now(),
      };
      changed = true;
    }
  }

  if (changed) {
    saveAgyAccountsStore(store, options);
  }
  return { store, liveEmail, isExternalActive: false, changed };
}

export function loadAgyAccountsStore(options: AgyAccountsOptions = {}): AgyAccountsStore {
  const { storePath } = getAgyPaths(options);
  const raw = readJsonSafe<Partial<AgyAccountsStore> | null>(storePath, null);
  const accounts: Record<string, AgyStoredAccount> = {};
  if (raw?.accounts && typeof raw.accounts === "object") {
    for (const [k, v] of Object.entries(raw.accounts)) {
      if (v && typeof v === "object" && typeof v.email === "string" && v.refreshToken) {
        accounts[normalizeEmail(k || v.email)] = v;
      }
    }
  }
  return {
    version: 1,
    activeEmail: normalizeEmail(raw?.activeEmail),
    accounts,
    autoSwitch: normalizeAutoSwitchConfig(raw?.autoSwitch),
  };
}

export function saveAgyAccountsStore(store: AgyAccountsStore, options: AgyAccountsOptions = {}): void {
  const { storePath } = getAgyPaths(options);
  atomicWriteJson(storePath, store, 0o600);
}

function decodeJwtPayload(token: string | undefined): Record<string, unknown> | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), "=");
    const parsed = JSON.parse(Buffer.from(padded, "base64").toString("utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function streamScanBinaryForOAuthPairs(binPath: string): AgyOAuthClientConfig[] {
  if (!binPath || !fs.existsSync(binPath)) return [];
  const CHUNK_SIZE = 4 * 1024 * 1024;
  const OVERLAP = 512;
  const idAnchor = Buffer.from(".apps.googleusercontent.com", "utf8");
  const secAnchor = Buffer.from("GOCSP" + "X-", "utf8");
  const wantedIdHashes = new Set(OFFICIAL_OAUTH_CLIENT_PAIRS.map((p) => p.clientIdSha256));
  const wantedSecHashes = new Set(OFFICIAL_OAUTH_CLIENT_PAIRS.map((p) => p.clientSecretSha256));
  const idByHash = new Map<string, string>();
  const secByHash = new Map<string, string>();

  const fd = fs.openSync(binPath, "r");
  try {
    const stat = fs.fstatSync(fd);
    let offset = 0;
    let tail = Buffer.alloc(0);
    while (offset < stat.size && (idByHash.size < wantedIdHashes.size || secByHash.size < wantedSecHashes.size)) {
      const readLen = Math.min(CHUNK_SIZE, stat.size - offset);
      const chunk = Buffer.allocUnsafe(readLen);
      const bytesRead = fs.readSync(fd, chunk, 0, readLen, offset);
      if (bytesRead <= 0) break;
      const work = tail.length > 0 ? Buffer.concat([tail, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);

      if (idByHash.size < wantedIdHashes.size) {
        let idx = 0;
        while ((idx = work.indexOf(idAnchor, idx)) !== -1) {
          const start = Math.max(0, idx - 64);
          const windowStr = work.subarray(start, idx + idAnchor.length).toString("utf8");
          const m = windowStr.match(/[0-9]{10,}-[a-z0-9_-]+\.apps\.googleusercontent\.com$/);
          if (m) {
            const h = crypto.createHash("sha256").update(m[0]).digest("hex");
            if (wantedIdHashes.has(h) && !idByHash.has(h)) idByHash.set(h, m[0]);
          }
          idx += idAnchor.length;
        }
      }

      if (secByHash.size < wantedSecHashes.size) {
        let idx = 0;
        while ((idx = work.indexOf(secAnchor, idx)) !== -1) {
          if (idx + 35 <= work.length) {
            const cand = work.subarray(idx, idx + 35).toString("utf8");
            if (/^[A-Za-z0-9_-]{35}$/.test(cand)) {
              const h = crypto.createHash("sha256").update(cand).digest("hex");
              if (wantedSecHashes.has(h) && !secByHash.has(h)) secByHash.set(h, cand);
            }
          }
          idx += secAnchor.length;
        }
      }

      offset += bytesRead;
      tail = work.length > OVERLAP ? Buffer.from(work.subarray(work.length - OVERLAP)) : Buffer.from(work);
    }
  } finally {
    fs.closeSync(fd);
  }

  const pairs: AgyOAuthClientConfig[] = [];
  for (const spec of OFFICIAL_OAUTH_CLIENT_PAIRS) {
    const clientId = idByHash.get(spec.clientIdSha256);
    const clientSecret = secByHash.get(spec.clientSecretSha256);
    if (clientId && clientSecret) {
      pairs.push({ key: spec.key, clientId, clientSecret, source: "host_binary" });
    }
  }
  return pairs;
}

function getDefaultBinaryCandidates(homeDir: string): string[] {
  const candidates: string[] = [];
  if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm",
      "/Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_x64",
      path.join(homeDir, ".gemini", "antigravity-cli", "bin", "agy"),
      path.join(homeDir, ".local", "bin", "agy")
    );
  } else if (process.platform === "win32") {
    const localApp = process.env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    const progFiles = process.env.ProgramFiles || "C:\\Program Files";
    candidates.push(
      path.join(localApp, "Programs", "Antigravity", "resources", "app", "extensions", "antigravity", "bin", "language_server_windows_x64.exe"),
      path.join(progFiles, "Antigravity", "resources", "app", "extensions", "antigravity", "bin", "language_server_windows_x64.exe"),
      path.join(homeDir, ".gemini", "antigravity-cli", "bin", "agy.exe")
    );
  } else {
    candidates.push(
      "/usr/share/antigravity/resources/app/extensions/antigravity/bin/language_server_linux_x64",
      path.join(homeDir, ".gemini", "antigravity-cli", "bin", "agy"),
      path.join(homeDir, ".local", "bin", "agy")
    );
  }
  return candidates;
}

export function resolveAgyOAuthConfigs(options: AgyAccountsOptions = {}): AgyOAuthClientConfig[] {
  if (options.oauthClientId?.trim() && options.oauthClientSecret?.trim()) {
    return [{
      key: "explicit",
      clientId: options.oauthClientId.trim(),
      clientSecret: options.oauthClientSecret.trim(),
      source: "explicit",
    }];
  }
  const envId = String(process.env.ANTIGRAVITY_OAUTH_CLIENT_ID || process.env.AG_OAUTH_CLIENT_ID || "").trim();
  const envSec = String(process.env.ANTIGRAVITY_OAUTH_CLIENT_SECRET || process.env.AG_OAUTH_CLIENT_SECRET || "").trim();
  if (envId && envSec) {
    return [{ key: "environment", clientId: envId, clientSecret: envSec, source: "environment" }];
  }
  if (cachedOAuthPairs?.length) return cachedOAuthPairs;

  const homeDir = options.homeDir || os.homedir();
  const candidates = options.binaryCandidates || getDefaultBinaryCandidates(homeDir);
  for (const binPath of candidates) {
    try {
      const resolved = fs.existsSync(binPath) ? fs.realpathSync(binPath) : "";
      if (resolved) {
        const pairs = streamScanBinaryForOAuthPairs(resolved);
        if (pairs.length) {
          cachedOAuthPairs = pairs;
          return pairs;
        }
      }
    } catch {
      /* continue */
    }
  }
  return [];
}

let agyRequestUrl: typeof requestUrl | undefined;

export function configureAgyAccountNetwork(request: typeof requestUrl): void {
  agyRequestUrl = request;
}

// requestUrl has no abort signal. Briefly coalesce retries after a timeout,
// then let a new request take over even if the transport never settles.
const pendingAccountRequests = new Map<string, Promise<{ status: number; text: string }>>();
const MAX_ACCOUNT_REQUESTS = 8;

function requestAccountData(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }
): Promise<{ status: number; text: string }> {
  if (!agyRequestUrl) throw new Error("AGY account network is unavailable");
  const key = crypto.createHash("sha256").update(JSON.stringify([url, init])).digest("hex");
  const pending = pendingAccountRequests.get(key);
  if (pending) return pending;
  if (pendingAccountRequests.size >= MAX_ACCOUNT_REQUESTS) {
    throw new Error("AGY network busy. Try again later.");
  }
  let deadlineTimer: ReturnType<typeof setTimeout>;
  let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
  const release = () => {
    if (pendingAccountRequests.get(key) === result) pendingAccountRequests.delete(key);
  };
  const request = agyRequestUrl({
    url, method: init.method || "GET", headers: init.headers, body: init.body, throw: false,
  }).finally(() => {
    clearTimeout(recoveryTimer);
    release();
  });
  const deadline = new Promise<never>((_, reject) => {
    deadlineTimer = setTimeout(() => {
      recoveryTimer = setTimeout(release, 5000);
      reject(new Error(`Request timeout: ${new URL(url).hostname}`));
    }, init.timeoutMs ?? 15000);
  });
  const result = Promise.race([request, deadline]).finally(() => clearTimeout(deadlineTimer));
  pendingAccountRequests.set(key, result);
  return result;
}

async function httpJsonRequest(
  urlStr: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number },
  customFetch?: typeof fetch
): Promise<{ ok: boolean; status: number; json: Record<string, unknown> | null; text: string }> {
  let status: number;
  let text: string;
  if (customFetch) {
    const response = await customFetch(urlStr, init);
    status = response.status;
    text = await response.text();
  } else {
    const response = await requestAccountData(urlStr, init);
    status = response.status;
    text = response.text;
  }

  let json: Record<string, unknown> | null = null;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // Some HTTP errors return a plain text response.
  }
  return { ok: status >= 200 && status < 300, status, json, text };
}

function openBrowserUrl(targetUrl: string, customOpen?: (url: string) => void | Promise<void>): void {
  if (typeof customOpen === "function") {
    void Promise.resolve(customOpen(targetUrl)).catch(() => { /* ignore */ });
    return;
  }
  try {
    if (process.platform === "win32") {
      spawn("cmd.exe", ["/c", "start", "", targetUrl], { detached: true, stdio: "ignore" }).unref();
    } else if (process.platform === "darwin") {
      const openBin = fs.existsSync("/usr/bin/open") ? "/usr/bin/open" : "open";
      spawn(openBin, [targetUrl], { detached: true, stdio: "ignore" }).unref();
    } else {
      spawn("xdg-open", [targetUrl], { detached: true, stdio: "ignore" }).unref();
    }
  } catch {
    /* ignore */
  }
}

function readMacKeychainCred(): Record<string, unknown> | null {
  if (process.platform !== "darwin") return null;
  try {
    const out = execFileSync("/usr/bin/security", ["find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
      encoding: "utf8",
      timeout: 4000,
    }).trim();
    const raw = out.startsWith("go-keyring-base64:")
      ? Buffer.from(out.slice("go-keyring-base64:".length), "base64").toString("utf8")
      : out;
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function writeMacKeychainCred(payload: Record<string, unknown>): { ok: boolean; error?: string } {
  if (process.platform !== "darwin") return { ok: false, error: "Not macOS" };
  try {
    const encoded = `go-keyring-base64:${Buffer.from(JSON.stringify(payload), "utf8").toString("base64")}`;
    execFileSync("/usr/bin/security", ["add-generic-password", "-U", "-s", "gemini", "-a", "antigravity", "-w", encoded], {
      timeout: 5000,
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function readWinCred(): Record<string, unknown> | null {
  if (process.platform !== "win32") return null;
  try {
    const ps = `$ErrorActionPreference='Stop'; Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; using System.Text; public class C { [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct CRED { public int F; public int T; public string N; public string Cm; public long L; public int S; public IntPtr B; public int P; public string A; public IntPtr At; public string U; } [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern bool CredRead(string t, int type, int f, out IntPtr p); [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr p); public static string R(string t){ IntPtr p; if(!CredRead(t,1,0,out p)) return null; try{ var c=(CRED)Marshal.PtrToStructure(p,typeof(CRED)); if(c.S<=0||c.B==IntPtr.Zero) return null; byte[] b=new byte[c.S]; Marshal.Copy(c.B,b,0,c.S); return Encoding.UTF8.GetString(b); } finally{ CredFree(p); } } }'; $v=[C]::R('gemini:antigravity'); if($null -ne $v){ [Console]::Out.Write($v) }`;
    const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      encoding: "utf8",
      timeout: 6000,
      windowsHide: true,
    });
    if (res.status !== 0 || !res.stdout) return null;
    return JSON.parse(res.stdout) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function writeWinCred(payload: Record<string, unknown>): { ok: boolean; error?: string } {
  if (process.platform !== "win32") return { ok: false, error: "Not Windows" };
  try {
    let body = { ...payload };
    if (body.id_token && Buffer.byteLength(JSON.stringify(body), "utf8") > 2500) {
      delete body.id_token;
    }
    const b64 = Buffer.from(JSON.stringify(body), "utf8").toString("base64");
    const ps = `$ErrorActionPreference='Stop'; Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; using System.Text; public class C { [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct CRED { public int F; public int T; public string N; public string Cm; public long L; public int S; public IntPtr B; public int P; public string A; public IntPtr At; public string U; } [DllImport("advapi32.dll", SetLastError=true, CharSet=CharSet.Unicode)] public static extern bool CredWrite(ref CRED c, int f); public static bool W(string t, string u, string v){ byte[] b=Encoding.UTF8.GetBytes(v); IntPtr p=Marshal.AllocHGlobal(b.Length); try{ Marshal.Copy(b,0,p,b.Length); var c=new CRED{T=1,N=t,U=u,S=b.Length,B=p,P=2}; return CredWrite(ref c,0); } finally{ Marshal.FreeHGlobal(p); } } }'; $raw=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')); if(-not [C]::W('gemini:antigravity','antigravity',$raw)){ exit 2 }`;
    const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      encoding: "utf8",
      timeout: 6000,
      windowsHide: true,
    });
    return res.status === 0 ? { ok: true } : { ok: false, error: res.stderr || `CredWrite exit ${res.status}` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

async function refreshAccessToken(
  refreshToken: string,
  options: AgyAccountsOptions = {}
): Promise<{ accessToken: string; expiresAt: string; idToken?: string }> {
  const configs = resolveAgyOAuthConfigs(options);
  if (!configs.length) {
    throw new Error("未检测到 Antigravity OAuth 客户端配置（请确认本机已安装 agy 或 Antigravity，或设置 AG_OAUTH_CLIENT_ID / AG_OAUTH_CLIENT_SECRET）");
  }
  let lastErr = "Token 刷新失败";
  for (const cfg of configs) {
    const body = new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }).toString();
    const res = await httpJsonRequest(
      OAUTH_TOKEN_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      },
      options.fetchFn
    );
    if (res.ok && res.json?.access_token) {
      const expiresIn = Number(res.json.expires_in || 3600);
      return {
        accessToken: String(res.json.access_token),
        expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString(),
        idToken: typeof res.json.id_token === "string" ? res.json.id_token : undefined,
      };
    }
    const errDesc = String(res.json?.error_description || res.json?.error || `HTTP ${res.status}`);
    lastErr = errDesc;
    if (!/unauthorized_client|invalid_client/i.test(errDesc)) break;
  }
  throw new Error(lastErr);
}

async function fetchUserInfo(accessToken: string, options: AgyAccountsOptions = {}): Promise<{ email?: string; name?: string }> {
  const res = await httpJsonRequest(
    OAUTH_USERINFO_URL,
    { headers: { Authorization: `Bearer ${accessToken}` } },
    options.fetchFn
  );
  if (!res.ok || !res.json) return {};
  return {
    email: typeof res.json.email === "string" ? res.json.email : undefined,
    name: typeof res.json.name === "string" ? res.json.name : undefined,
  };
}

function normalizeValidResetTime(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 86_400_000) return undefined;
  return trimmed;
}

function pickEarlierResetTime(a: string | undefined, b: string | undefined): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) <= Date.parse(b) ? a : b;
}

function classifyPool(modelId: string): "gemini" | "claude" | null {
  const id = modelId.trim().toLowerCase();
  if (!id) return null;
  if (id.includes("claude") || id.includes("anthropic") || id.includes("gpt") || id.includes("oss") || id.includes("3p")) {
    return "claude";
  }
  if (
    id.includes("gemini") ||
    id.includes("neon") ||
    id.includes("hydrogen") ||
    id.includes("helium") ||
    id.includes("carbon") ||
    id.includes("argon") ||
    id.includes("orchestrator") ||
    id.includes("flash")
  ) {
    return "gemini";
  }
  return null;
}

function parseBucketRemainingFraction(bucket: Record<string, unknown>): number | null {
  for (const rem of [bucket.remainingFraction, bucket.remaining_fraction, bucket.fraction]) {
    if (typeof rem === "number" && Number.isFinite(rem)) {
      return Math.max(0, Math.min(1, rem));
    }
  }
  for (const pct of [bucket.remainingPercentage, bucket.remaining_percentage]) {
    if (typeof pct === "number" && Number.isFinite(pct)) {
      return Math.max(0, Math.min(1, pct / 100));
    }
  }
  return null;
}

function parseBucketRemainingPct(bucket: Record<string, unknown>): number | null {
  const frac = parseBucketRemainingFraction(bucket);
  return frac === null ? null : Math.round(frac * 100);
}

function classifySummaryBucketWindow(bucket: Record<string, unknown>): "5h" | "7d" | null {
  const hint = [bucket.window, bucket.bucketId, bucket.id, bucket.label]
    .filter((x) => typeof x === "string")
    .join(" ")
    .toLowerCase();
  if (/7\s*d|week|weekly|168\s*h|7天|每周/.test(hint)) return "7d";
  if (/5\s*h|five|5小时/.test(hint)) return "5h";
  const resetStr = typeof bucket.resetTime === "string"
    ? bucket.resetTime
    : (typeof bucket.reset_time === "string" ? bucket.reset_time : "");
  const resetMs = resetStr ? Date.parse(resetStr) : NaN;
  if (Number.isFinite(resetMs)) {
    return (resetMs - Date.now()) / 3600000 > 12 ? "7d" : "5h";
  }
  return null;
}

function extractQuotaFromPayloads(
  modelsPayload: Record<string, unknown> | null,
  summaryPayload: Record<string, unknown> | null,
  tierName?: string
): AgyQuotaSnapshot {
  const buckets = {
    gemini5h: [] as number[],
    gemini7d: [] as number[],
    claude5h: [] as number[],
    claude7d: [] as number[],
  };
  const windowResets: {
    gemini5h?: string;
    gemini7d?: string;
    claude5h?: string;
    claude7d?: string;
  } = {};
  const resetTimes: number[] = [];

  // 1. Authoritative 5h + 7d buckets from v1internal:retrieveUserQuotaSummary
  const summaryRoot = ((summaryPayload?.response && typeof summaryPayload.response === "object"
    ? summaryPayload.response
    : summaryPayload) || {}) as Record<string, unknown>;
  const groups = Array.isArray(summaryRoot.groups) ? summaryRoot.groups : [];
  for (const rawGroup of groups) {
    if (!rawGroup || typeof rawGroup !== "object") continue;
    const g = rawGroup as Record<string, unknown>;
    const modelIds = Array.isArray(g.modelIds) ? g.modelIds.map(String) : [];
    const hints = [g.groupId, g.displayName, g.name, g.description, ...modelIds]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    let pool: "gemini" | "claude" | null = null;
    if (hints.includes("3p") || hints.includes("claude") || hints.includes("anthropic") || hints.includes("gpt") || hints.includes("oss")) {
      pool = "claude";
    } else if (
      hints.includes("gemini") ||
      hints.includes("hydrogen") ||
      hints.includes("helium") ||
      hints.includes("neon") ||
      hints.includes("carbon") ||
      hints.includes("argon") ||
      hints.includes("orchestrator") ||
      hints.includes("flash")
    ) {
      pool = "gemini";
    }
    if (!pool) continue;

    const groupBuckets = Array.isArray(g.buckets) ? g.buckets : [];
    for (const rawBucket of groupBuckets) {
      if (!rawBucket || typeof rawBucket !== "object") continue;
      const b = rawBucket as Record<string, unknown>;
      const pct = parseBucketRemainingPct(b);
      if (pct === null) continue;
      const validReset = normalizeValidResetTime(b.resetTime ?? b.reset_time);
      const resetMs = validReset ? Date.parse(validReset) : NaN;
      if (Number.isFinite(resetMs)) resetTimes.push(resetMs);
      const win = classifySummaryBucketWindow(b);
      if (win === "7d") {
        if (pool === "gemini") {
          buckets.gemini7d.push(pct);
          windowResets.gemini7d = pickEarlierResetTime(windowResets.gemini7d, validReset);
        } else {
          buckets.claude7d.push(pct);
          windowResets.claude7d = pickEarlierResetTime(windowResets.claude7d, validReset);
        }
      } else if (win === "5h") {
        if (pool === "gemini") {
          buckets.gemini5h.push(pct);
          windowResets.gemini5h = pickEarlierResetTime(windowResets.gemini5h, validReset);
        } else {
          buckets.claude5h.push(pct);
          windowResets.claude5h = pickEarlierResetTime(windowResets.claude5h, validReset);
        }
      }
    }
  }

  const hasSummaryGemini5h = buckets.gemini5h.length > 0;
  const hasSummaryGemini7d = buckets.gemini7d.length > 0;
  const hasSummaryClaude5h = buckets.claude5h.length > 0;
  const hasSummaryClaude7d = buckets.claude7d.length > 0;

  // 2. Fallback / supplement from v1internal:fetchAvailableModels
  const rawModels = (modelsPayload?.models || modelsPayload) as Record<string, unknown> | undefined;
  if (rawModels && typeof rawModels === "object") {
    for (const [modelId, info] of Object.entries(rawModels)) {
      if (!info || typeof info !== "object") continue;
      const lowerId = modelId.trim().toLowerCase();
      if (lowerId.startsWith("chat_") || lowerId.startsWith("tab_") || lowerId.startsWith("gemini-2.5-") || lowerId.includes("image")) {
        continue;
      }
      const rec = info as Record<string, unknown>;
      if (rec.isInternal === true) continue;
      const pool = classifyPool(modelId);
      if (!pool) continue;
      const quotaInfo = (rec.quotaInfo || rec) as Record<string, unknown>;
      const rem = quotaInfo.remainingFraction;
      if (typeof rem !== "number" || !Number.isFinite(rem)) continue;
      const pct = Math.max(0, Math.min(100, Math.round(rem * 100)));

      const validReset = normalizeValidResetTime(quotaInfo.resetTime ?? quotaInfo.reset_time);
      const resetTime = validReset ? Date.parse(validReset) : NaN;
      if (Number.isFinite(resetTime)) resetTimes.push(resetTime);
      const hoursUntilReset = Number.isFinite(resetTime) ? (resetTime - Date.now()) / 3600000 : NaN;
      if (Number.isFinite(hoursUntilReset) && hoursUntilReset > 12) {
        if (pool === "gemini" && !hasSummaryGemini7d) {
          buckets.gemini7d.push(pct);
          windowResets.gemini7d = pickEarlierResetTime(windowResets.gemini7d, validReset);
        } else if (pool === "claude" && !hasSummaryClaude7d) {
          buckets.claude7d.push(pct);
          windowResets.claude7d = pickEarlierResetTime(windowResets.claude7d, validReset);
        }
      } else {
        if (pool === "gemini" && !hasSummaryGemini5h) {
          buckets.gemini5h.push(pct);
          windowResets.gemini5h = pickEarlierResetTime(windowResets.gemini5h, validReset);
        } else if (pool === "claude" && !hasSummaryClaude5h) {
          buckets.claude5h.push(pct);
          windowResets.claude5h = pickEarlierResetTime(windowResets.claude5h, validReset);
        }
      }
    }
  }

  const now = Date.now();
  const minOrNull = (arr: number[]) => (arr.length ? Math.min(...arr) : null);
  const nextResetAtMs = resetTimes.length ? Math.min(...resetTimes) : null;
  return {
    gemini5h: minOrNull(buckets.gemini5h),
    gemini7d: minOrNull(buckets.gemini7d),
    claude5h: minOrNull(buckets.claude5h),
    claude7d: minOrNull(buckets.claude7d),
    ...(windowResets.gemini5h ? { gemini5hResetTime: windowResets.gemini5h } : {}),
    ...(windowResets.gemini7d ? { gemini7dResetTime: windowResets.gemini7d } : {}),
    ...(windowResets.claude5h ? { claude5hResetTime: windowResets.claude5h } : {}),
    ...(windowResets.claude7d ? { claude7dResetTime: windowResets.claude7d } : {}),
    ...(hasSummaryGemini7d ? { fullCalibratedAtMs: now } : {}),
    ...(tierName ? { tierName } : {}),
    ...(nextResetAtMs !== null ? { nextResetAtMs } : {}),
    updatedAtMs: now,
  };
}

export function mergeAgyQuotaSnapshot(
  incoming: AgyQuotaSnapshot,
  prev?: AgyQuotaSnapshot,
  nowMs = Date.now()
): AgyQuotaSnapshot {
  let gemini7d = incoming.gemini7d;
  let gemini7dResetTime = incoming.gemini7dResetTime;
  let fullCalibratedAtMs = incoming.fullCalibratedAtMs;
  if (gemini7d === null && typeof prev?.gemini7d === "number") {
    const resetMs = prev.gemini7dResetTime ? Date.parse(prev.gemini7dResetTime) : NaN;
    if (Number.isFinite(resetMs) && resetMs > 86_400_000 && nowMs >= resetMs) {
      gemini7d = 100;
      gemini7dResetTime = undefined;
    } else {
      gemini7d = prev.gemini7d;
      gemini7dResetTime = prev.gemini7dResetTime;
      fullCalibratedAtMs = incoming.fullCalibratedAtMs ?? prev.fullCalibratedAtMs;
    }
  } else if (gemini7d !== null && fullCalibratedAtMs === undefined) {
    fullCalibratedAtMs = prev?.fullCalibratedAtMs;
  }

  let claude7d = incoming.claude7d;
  let claude7dResetTime = incoming.claude7dResetTime;
  if (claude7d === null && typeof prev?.claude7d === "number") {
    const resetMs = prev.claude7dResetTime ? Date.parse(prev.claude7dResetTime) : NaN;
    if (Number.isFinite(resetMs) && resetMs > 86_400_000 && nowMs >= resetMs) {
      claude7d = 100;
      claude7dResetTime = undefined;
    } else {
      claude7d = prev.claude7d;
      claude7dResetTime = prev.claude7dResetTime;
    }
  }

  const resetCandidates = [
    incoming.gemini5hResetTime,
    gemini7dResetTime,
    incoming.claude5hResetTime,
    claude7dResetTime,
  ]
    .map((s) => (s ? Date.parse(s) : NaN))
    .filter((ms) => Number.isFinite(ms) && ms > 86_400_000);
  const nextResetAtMs = resetCandidates.length
    ? Math.min(...resetCandidates)
    : incoming.nextResetAtMs;
  const tierName = incoming.tierName || prev?.tierName;

  return {
    gemini5h: incoming.gemini5h,
    gemini7d,
    claude5h: incoming.claude5h,
    claude7d,
    ...(incoming.gemini5hResetTime ? { gemini5hResetTime: incoming.gemini5hResetTime } : {}),
    ...(gemini7dResetTime ? { gemini7dResetTime } : {}),
    ...(incoming.claude5hResetTime ? { claude5hResetTime: incoming.claude5hResetTime } : {}),
    ...(claude7dResetTime ? { claude7dResetTime } : {}),
    ...(typeof fullCalibratedAtMs === "number" ? { fullCalibratedAtMs } : {}),
    ...(tierName ? { tierName } : {}),
    ...(typeof nextResetAtMs === "number" ? { nextResetAtMs } : {}),
    updatedAtMs: incoming.updatedAtMs || nowMs,
  };
}

function synthesizeCompleteDirectQuotaGroups(
  groups: AgyDirectQuotaGroup[],
  quota: AgyQuotaSnapshot
): AgyDirectQuotaGroup[] {
  const out = [...groups];
  const hasGeminiGroup = out.some((g) => !/claude|anthropic|3p|gpt|oss/i.test(`${g.name} ${g.description || ""}`));
  if (!hasGeminiGroup && (quota.gemini5h !== null || quota.gemini7d !== null)) {
    const geminiBuckets: AgyDirectQuotaBucket[] = [];
    if (quota.gemini7d !== null) {
      geminiBuckets.push({
        id: "gemini-weekly",
        name: "Weekly Limit Remaining",
        window: "weekly",
        remainingFraction: Math.max(0, Math.min(1, quota.gemini7d / 100)),
        ...(quota.gemini7dResetTime ? { resetTime: quota.gemini7dResetTime } : {}),
      });
    }
    if (quota.gemini5h !== null) {
      geminiBuckets.push({
        id: "gemini-5h",
        name: "Five Hour Limit Remaining",
        window: "5h",
        remainingFraction: Math.max(0, Math.min(1, quota.gemini5h / 100)),
        ...(quota.gemini5hResetTime ? { resetTime: quota.gemini5hResetTime } : {}),
      });
    }
    if (geminiBuckets.length > 0) {
      out.unshift({ name: "Gemini Models", buckets: geminiBuckets });
    }
  }

  const hasClaudeGroup = out.some((g) => /claude|3p|gpt/i.test(`${g.name} ${g.description || ""}`));
  if (!hasClaudeGroup && (quota.claude5h !== null || quota.claude7d !== null)) {
    const claudeBuckets: AgyDirectQuotaBucket[] = [];
    if (quota.claude7d !== null) {
      claudeBuckets.push({
        id: "3p-weekly",
        name: "Weekly Limit Remaining",
        window: "weekly",
        remainingFraction: Math.max(0, Math.min(1, quota.claude7d / 100)),
        ...(quota.claude7dResetTime ? { resetTime: quota.claude7dResetTime } : {}),
      });
    }
    if (quota.claude5h !== null) {
      claudeBuckets.push({
        id: "3p-5h",
        name: "Five Hour Limit Remaining",
        window: "5h",
        remainingFraction: Math.max(0, Math.min(1, quota.claude5h / 100)),
        ...(quota.claude5hResetTime ? { resetTime: quota.claude5hResetTime } : {}),
      });
    }
    if (claudeBuckets.length > 0) {
      out.push({ name: "Claude and GPT models", buckets: claudeBuckets });
    }
  }

  return out;
}

function extractDirectQuotaGroups(summaryPayload: Record<string, unknown> | null): AgyDirectQuotaGroup[] {
  const summaryRoot = ((summaryPayload?.response && typeof summaryPayload.response === "object"
    ? summaryPayload.response
    : summaryPayload) || {}) as Record<string, unknown>;
  const rawGroups = Array.isArray(summaryRoot.groups) ? summaryRoot.groups : [];
  const groups: AgyDirectQuotaGroup[] = [];
  for (const rawGroup of rawGroups) {
    if (!rawGroup || typeof rawGroup !== "object") continue;
    const g = rawGroup as Record<string, unknown>;
    const name = String(g.displayName || g.name || g.title || g.groupId || "").trim();
    if (!name) continue;
    const description = typeof g.description === "string" && g.description.trim() ? g.description.trim() : undefined;
    const rawBuckets = Array.isArray(g.buckets) ? g.buckets : [];
    const buckets: AgyDirectQuotaBucket[] = [];
    for (const rawBucket of rawBuckets) {
      if (!rawBucket || typeof rawBucket !== "object") continue;
      const b = rawBucket as Record<string, unknown>;
      const frac = parseBucketRemainingFraction(b);
      if (frac === null) continue;
      const win = classifySummaryBucketWindow(b);
      const rawName = String(b.name || b.displayName || b.label || "").trim();
      const bName = rawName || (
        win === "7d"
          ? "Weekly Limit Remaining"
          : win === "5h"
            ? "Five Hour Limit Remaining"
            : String(b.bucketId || b.id || "Quota Remaining")
      );
      const resetStr = normalizeValidResetTime(b.resetTime ?? b.reset_time);
      buckets.push({
        id: String(b.bucketId || b.id || bName),
        name: bName,
        window: String(b.window || win || ""),
        remainingFraction: frac,
        ...(resetStr ? { resetTime: resetStr } : {}),
      });
    }
    if (buckets.length > 0) {
      groups.push({ name, ...(description ? { description } : {}), buckets });
    }
  }
  return groups;
}

async function fetchQuotaSnapshot(
  accessToken: string,
  options: AgyAccountsOptions = {}
): Promise<{ quota: AgyQuotaSnapshot; groups: AgyDirectQuotaGroup[]; projectId?: string; tierId?: string }> {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "User-Agent": "antigravity/2.36.0",
    "Content-Type": "application/json",
  };
  const baseUrls = [CLOUDCODE_DAILY_URL, CLOUDCODE_PROD_URL];
  let lastError = "配额接口请求失败";

  for (const baseUrl of baseUrls) {
    try {
      let projectId = "";
      let tierId = "";
      let tierName = "";

      const loadRes = await httpJsonRequest(
        `${baseUrl}/v1internal:loadCodeAssist`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            metadata: { ideName: "antigravity", ideType: "ANTIGRAVITY", pluginType: "GEMINI", updateChannel: "stable" },
            mode: "FULL_ELIGIBILITY_CHECK",
          }),
        },
        options.fetchFn
      );
      if (loadRes.status === 401 || loadRes.status === 403) {
        throw new Error(`凭据已失效 (HTTP ${loadRes.status})`);
      }
      if (loadRes.ok && loadRes.json) {
        const proj = loadRes.json.cloudaicompanionProject;
        if (typeof proj === "string") projectId = proj;
        const paid = loadRes.json.paidTier as Record<string, unknown> | undefined;
        const cur = loadRes.json.currentTier as Record<string, unknown> | undefined;
        tierId = String(paid?.id || cur?.id || "");
        tierName = String(paid?.name || cur?.name || tierId || "");
      }

      const reqBody = JSON.stringify(projectId ? { project: projectId } : {});
      const [availRes, summaryRes] = await Promise.all([
        httpJsonRequest(`${baseUrl}/v1internal:fetchAvailableModels`, { method: "POST", headers, body: reqBody }, options.fetchFn),
        httpJsonRequest(`${baseUrl}/v1internal:retrieveUserQuotaSummary`, { method: "POST", headers, body: reqBody }, options.fetchFn),
      ]);
      if ((availRes.ok && availRes.json) || (summaryRes.ok && summaryRes.json)) {
        const summaryJson = summaryRes.ok ? summaryRes.json : null;
        return {
          quota: extractQuotaFromPayloads(
            availRes.ok ? availRes.json : null,
            summaryJson,
            tierName || undefined
          ),
          groups: extractDirectQuotaGroups(summaryJson),
          ...(projectId ? { projectId } : {}),
          ...(tierId ? { tierId } : {}),
        };
      }
      lastError = `HTTP ${availRes.status || summaryRes.status}`;
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
      if (/HTTP 401|HTTP 403/.test(lastError)) throw new Error(lastError);
    }
  }
  throw new Error(lastError);
}

async function ensureFreshToken(account: AgyStoredAccount, options: AgyAccountsOptions = {}): Promise<AgyStoredAccount> {
  const expMs = Date.parse(account.expiresAt || "");
  if (account.accessToken && Number.isFinite(expMs) && expMs - Date.now() > 5 * 60 * 1000) {
    return account;
  }
  const refreshed = await refreshAccessToken(account.refreshToken, options);
  return {
    ...account,
    accessToken: refreshed.accessToken,
    expiresAt: refreshed.expiresAt,
    idToken: refreshed.idToken || account.idToken,
    updatedAtMs: Date.now(),
  };
}

export async function importCurrentAgyAccount(options: AgyAccountsOptions = {}): Promise<AgyActionResult> {
  const paths = getAgyPaths(options);
  const sysCred = options.readSystemCred
    ? options.readSystemCred()
    : (process.platform === "darwin" ? readMacKeychainCred() : (process.platform === "win32" ? readWinCred() : null));
  const cliTok = readJsonSafe<Record<string, unknown> | null>(paths.cliTokenPath, null);
  const oauthCreds = readJsonSafe<Record<string, unknown> | null>(paths.oauthCredsPath, null);
  const googleAccounts = readJsonSafe<{ active?: string } | null>(paths.googleAccountsPath, null);
  const statusCache = readJsonSafe<{ email?: string } | null>(paths.statusCachePath, null);

  const primary = sysCred || cliTok;
  const tokObj = (primary?.token && typeof primary.token === "object" ? primary.token : primary) as Record<string, unknown> | null;

  let accessToken = String(tokObj?.access_token || oauthCreds?.access_token || "");
  const refreshToken = String(tokObj?.refresh_token || oauthCreds?.refresh_token || "");
  const expiryRaw = tokObj?.expiry || oauthCreds?.expiry_date;
  let expiresAt = typeof expiryRaw === "number"
    ? new Date(expiryRaw).toISOString()
    : (typeof expiryRaw === "string" && expiryRaw ? expiryRaw : new Date(Date.now() + 3600000).toISOString());
  let idToken = typeof primary?.id_token === "string"
    ? primary.id_token
    : (typeof oauthCreds?.id_token === "string" ? oauthCreds.id_token : undefined);

  if (!refreshToken) {
    return { ok: false, error: "未检测到当前 agy 登录凭据，请先点击“+ 登录添加”或在终端运行 agy auth login。" };
  }

  let email = normalizeEmail(
    extractEmailFromCredPayload(sysCred) ||
    extractEmailFromCredPayload(cliTok) ||
    extractEmailFromCredPayload(oauthCreds) ||
    statusCache?.email ||
    googleAccounts?.active
  );
  let name = typeof decodeJwtPayload(idToken)?.name === "string" ? String(decodeJwtPayload(idToken)?.name) : undefined;

  if (!accessToken || Date.parse(expiresAt) - Date.now() < 60_000) {
    const refreshed = await refreshAccessToken(refreshToken, options);
    accessToken = refreshed.accessToken;
    expiresAt = refreshed.expiresAt;
    if (refreshed.idToken) idToken = refreshed.idToken;
  }

  if (!email) {
    const info = await fetchUserInfo(accessToken, options);
    email = normalizeEmail(info.email);
    if (!name && info.name) name = info.name;
  }

  if (!email) {
    return { ok: false, error: "已读取到 OAuth 凭据，但未能识别邮箱，请使用“+ 登录添加”重新授权。" };
  }

  let quotaOk = true;
  let quotaError: string | undefined;
  let quota: AgyQuotaSnapshot | undefined;
  let projectId: string | undefined;
  let tierId: string | undefined;
  try {
    const q = await fetchQuotaSnapshot(accessToken, options);
    quota = q.quota;
    projectId = q.projectId;
    tierId = q.tierId;
  } catch (e) {
    quotaOk = false;
    quotaError = e instanceof Error ? e.message : String(e);
  }

  const store = loadAgyAccountsStore(options);
  const prev = store.accounts[email];
  store.accounts[email] = {
    email,
    name: name || prev?.name,
    accessToken,
    refreshToken,
    expiresAt,
    idToken: idToken || prev?.idToken,
    projectId: projectId || prev?.projectId,
    tierId: tierId || prev?.tierId,
    quota: quota ? mergeAgyQuotaSnapshot(quota, prev?.quota) : prev?.quota,
    addedAtMs: prev?.addedAtMs || Date.now(),
    updatedAtMs: Date.now(),
  };
  store.activeEmail = email;
  saveAgyAccountsStore(store, options);
  invalidateLiveActiveEmailCache();

  return {
    ok: true,
    email,
    quotaOk,
    quotaError,
    message: `已导入当前账号 ${email}`,
    store,
  };
}

export async function startAgyOAuthLogin(options: AgyAccountsOptions = {}): Promise<AgyActionResult> {
  const configs = resolveAgyOAuthConfigs(options);
  if (!configs.length) {
    return {
      ok: false,
      error: "未检测到 Antigravity OAuth 客户端配置（请确认本机已安装 agy 或 Antigravity，或设置 AG_OAUTH_CLIENT_ID / AG_OAUTH_CLIENT_SECRET）。",
    };
  }
  const cfg = configs[0];
  const stateStr = crypto.randomBytes(16).toString("hex");
  const timeoutMs = options.timeoutMs ?? 120000;

  let boundPort = 0;
  let server: http.Server | null = null;
  let code = "";

  try {
    code = await new Promise<string>((resolve, reject) => {
      let port = CALLBACK_PORT_START;
      let tries = 0;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { server?.close(); } catch { /* ignore */ }
        reject(new Error("OAuth 登录超时，请在浏览器完成授权后重试。"));
      }, timeoutMs);

      const handleReq = (req: http.IncomingMessage, res: http.ServerResponse) => {
        try {
          const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${boundPort}`);
          if (reqUrl.pathname === "/favicon.ico") {
            res.writeHead(204);
            res.end();
            return;
          }
          const errParam = reqUrl.searchParams.get("error");
          const codeParam = reqUrl.searchParams.get("code");
          const stParam = reqUrl.searchParams.get("state");
          if (errParam) {
            res.writeHead(400, { "Content-Type": "text/html; charset=utf-8" });
            res.end("<html><body><h3>OAuth 授权失败</h3><p>您可以关闭此标签页。</p></body></html>");
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              try { server?.close(); } catch { /* ignore */ }
              reject(new Error(`OAuth 授权失败: ${errParam}`));
            }
            return;
          }
          if (codeParam && stParam === stateStr) {
            res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
            res.end("<html><body><h3>✅ 授权成功，请返回 Obsidian Pimate</h3><script>setTimeout(()=>window.close(),1500)</script></body></html>");
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              try { server?.close(); } catch { /* ignore */ }
              resolve(codeParam);
            }
            return;
          }
          res.writeHead(400);
          res.end("Invalid callback");
        } catch {
          res.writeHead(500);
          res.end("Error");
        }
      };

      const tryNextPort = () => {
        if (tries >= CALLBACK_PORT_RANGE) {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error("无法绑定本地 OAuth 回调端口"));
          }
          return;
        }
        const s = http.createServer(handleReq);
        s.on("error", (err: NodeJS.ErrnoException) => {
          try { s.close(); } catch { /* ignore */ }
          if (err.code === "EADDRINUSE") {
            port++;
            tries++;
            tryNextPort();
          } else if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        });
        s.listen(port, "127.0.0.1", () => {
          server = s;
          boundPort = port;
          const redirectUri = `http://127.0.0.1:${boundPort}`;
          const params = new URLSearchParams({
            client_id: cfg.clientId,
            redirect_uri: redirectUri,
            response_type: "code",
            scope: ANTIGRAVITY_OAUTH_SCOPES.join(" "),
            access_type: "offline",
            prompt: "select_account consent",
            state: stateStr,
          });
          openBrowserUrl(`${OAUTH_AUTH_URL}?${params.toString()}`, options.openExternal);
        });
      };

      tryNextPort();
    });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }

  try {
    const redirectUri = `http://127.0.0.1:${boundPort}`;
    const body = new URLSearchParams({
      code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }).toString();
    const tokRes = await httpJsonRequest(
      OAUTH_TOKEN_URL,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      },
      options.fetchFn
    );
    if (!tokRes.ok || !tokRes.json?.access_token || !tokRes.json?.refresh_token) {
      return {
        ok: false,
        error: String(tokRes.json?.error_description || tokRes.json?.error || `Token 交换失败 (HTTP ${tokRes.status})`),
      };
    }

    const accessToken = String(tokRes.json.access_token);
    const refreshToken = String(tokRes.json.refresh_token);
    const expiresIn = Number(tokRes.json.expires_in || 3600);
    const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
    const idToken = typeof tokRes.json.id_token === "string" ? tokRes.json.id_token : undefined;

    const jwtPayload = decodeJwtPayload(idToken);
    let email = normalizeEmail(jwtPayload?.email as string | undefined);
    let name = typeof jwtPayload?.name === "string" ? jwtPayload.name : undefined;
    if (!email) {
      const info = await fetchUserInfo(accessToken, options);
      email = normalizeEmail(info.email);
      if (!name && info.name) name = info.name;
    }
    if (!email) {
      return { ok: false, error: "Google OAuth 未返回账号邮箱。" };
    }

    let quotaOk = true;
    let quotaError: string | undefined;
    let quota: AgyQuotaSnapshot | undefined;
    let projectId: string | undefined;
    let tierId: string | undefined;
    try {
      const q = await fetchQuotaSnapshot(accessToken, options);
      quota = q.quota;
      projectId = q.projectId;
      tierId = q.tierId;
    } catch (e) {
      quotaOk = false;
      quotaError = e instanceof Error ? e.message : String(e);
    }

    const store = loadAgyAccountsStore(options);
    const prev = store.accounts[email];
    store.accounts[email] = {
      email,
      name: name || prev?.name,
      accessToken,
      refreshToken,
      expiresAt,
      idToken: idToken || prev?.idToken,
      projectId: projectId || prev?.projectId,
      tierId: tierId || prev?.tierId,
      quota: quota ? mergeAgyQuotaSnapshot(quota, prev?.quota) : prev?.quota,
      addedAtMs: prev?.addedAtMs || Date.now(),
      updatedAtMs: Date.now(),
    };
    if (!store.activeEmail) store.activeEmail = email;
    saveAgyAccountsStore(store, options);
    invalidateLiveActiveEmailCache();

    return {
      ok: true,
      email,
      quotaOk,
      quotaError,
      message: `已添加账号 ${email}`,
      store,
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export async function refreshAgyAccountQuota(
  targetEmail: string,
  options: AgyAccountsOptions = {}
): Promise<AgyActionResult> {
  const email = normalizeEmail(targetEmail);
  const store = loadAgyAccountsStore(options);
  const acc = store.accounts[email];
  if (!acc) return { ok: false, error: `未找到账号 ${email}`, store };
  try {
    const fresh = await ensureFreshToken(acc, options);
    const q = await fetchQuotaSnapshot(fresh.accessToken, options);
    const latestStore = loadAgyAccountsStore(options);
    if (!latestStore.accounts[email]) return { ok: false, error: `未找到账号 ${email}`, store: latestStore };
    if (latestStore.accounts[email].refreshToken !== acc.refreshToken) {
      return { ok: false, email, error: "账号凭据已变更，请重新刷新", store: latestStore };
    }
    latestStore.accounts[email] = {
      ...latestStore.accounts[email],
      accessToken: fresh.accessToken,
      expiresAt: fresh.expiresAt,
      ...(fresh.idToken ? { idToken: fresh.idToken } : {}),
      quota: mergeAgyQuotaSnapshot(q.quota, latestStore.accounts[email].quota),
      projectId: q.projectId || latestStore.accounts[email].projectId,
      tierId: q.tierId || latestStore.accounts[email].tierId,
      updatedAtMs: Date.now(),
    };
    saveAgyAccountsStore(latestStore, options);
    return { ok: true, email, quotaOk: true, message: `已刷新 ${email} 额度`, store: latestStore };
  } catch (e) {
    return { ok: false, email, error: e instanceof Error ? e.message : String(e), store };
  }
}

async function refreshQuotaBatch(emails: string[], options: AgyAccountsOptions) {
  let index = 0;
  let okCount = 0;
  let lastError: string | undefined;
  async function worker() {
    while (index < emails.length) {
      const result = await refreshAgyAccountQuota(emails[index++], options);
      if (result.ok) okCount++;
      else lastError = result.error;
    }
  }
  await Promise.all([worker(), worker()]);
  return { okCount, lastError };
}

let consecutiveAutoRefreshErrors = 0;
let autoRefreshBackoffUntilMs = 0;
let inFlightSilentStaleRefresh: Promise<{ ok: boolean; refreshedCount: number; skippedCount: number; backedOff?: boolean; store: AgyAccountsStore }> | null = null;

export function isAgyAccountQuotaStale(
  acc: AgyStoredAccount | undefined,
  nowMs = Date.now(),
  staleMs = AGY_ACCOUNT_QUOTA_STALE_MS
): boolean {
  const q = acc?.quota;
  if (!q || typeof q.updatedAtMs !== "number" || !Number.isFinite(q.updatedAtMs)) return true;
  if (nowMs - q.updatedAtMs >= staleMs) return true;
  if (
    typeof q.nextResetAtMs === "number" &&
    Number.isFinite(q.nextResetAtMs) &&
    nowMs >= q.nextResetAtMs &&
    q.updatedAtMs < q.nextResetAtMs
  ) {
    return true;
  }
  return false;
}

export async function refreshStaleAgyAccountQuotas(
  options: AgyAccountsOptions & { staleMs?: number; nowMs?: number; bypassBackoff?: boolean } = {}
): Promise<{ ok: boolean; refreshedCount: number; skippedCount: number; backedOff?: boolean; store: AgyAccountsStore }> {
  const nowMs = options.nowMs ?? Date.now();
  if (!options.bypassBackoff && nowMs < autoRefreshBackoffUntilMs) {
    const store = loadAgyAccountsStore(options);
    return { ok: true, refreshedCount: 0, skippedCount: Object.keys(store.accounts).length, backedOff: true, store };
  }
  if (inFlightSilentStaleRefresh && !options.storePath && !options.baseDir && !options.homeDir) {
    return inFlightSilentStaleRefresh;
  }
  const run = (async () => {
    const store = loadAgyAccountsStore(options);
    const emails = Object.keys(store.accounts);
    const staleMs = options.staleMs ?? AGY_ACCOUNT_QUOTA_STALE_MS;
    const staleEmails = emails.filter((e) => isAgyAccountQuotaStale(store.accounts[e], nowMs, staleMs));
    const skippedCount = emails.length - staleEmails.length;
    if (!staleEmails.length) {
      return { ok: true, refreshedCount: 0, skippedCount, store };
    }
    const { okCount: refreshedCount } = await refreshQuotaBatch(staleEmails, options);
    const hadError = refreshedCount < staleEmails.length;
    if (hadError && refreshedCount === 0) {
      consecutiveAutoRefreshErrors++;
      if (consecutiveAutoRefreshErrors >= 2) {
        autoRefreshBackoffUntilMs = Date.now() + 180_000;
      }
    } else if (refreshedCount > 0) {
      consecutiveAutoRefreshErrors = 0;
      autoRefreshBackoffUntilMs = 0;
    }
    return { ok: !hadError || refreshedCount > 0, refreshedCount, skippedCount, store: loadAgyAccountsStore(options) };
  })();
  if (!options.storePath && !options.baseDir && !options.homeDir) {
    const tracked = run.finally(() => {
      if (inFlightSilentStaleRefresh === tracked) inFlightSilentStaleRefresh = null;
    });
    inFlightSilentStaleRefresh = tracked;
    return tracked;
  }
  return run;
}

export async function refreshAllAgyAccountQuotas(options: AgyAccountsOptions = {}): Promise<AgyActionResult> {
  const store = loadAgyAccountsStore(options);
  const emails = Object.keys(store.accounts);
  if (!emails.length) return { ok: true, message: "暂无已登记账号", store };
  const { okCount, lastError } = await refreshQuotaBatch(emails, options);
  if (okCount > 0) {
    consecutiveAutoRefreshErrors = 0;
    autoRefreshBackoffUntilMs = 0;
  }
  const latest = loadAgyAccountsStore(options);
  return {
    ok: okCount > 0,
    error: okCount === 0 ? lastError : undefined,
    message: `已刷新 ${okCount}/${emails.length} 个账号额度`,
    store: latest,
  };
}

export async function switchAgyAccount(targetEmail: string, options: AgyAccountsOptions = {}): Promise<AgyActionResult> {
  return switchWithFreshCredentials(targetEmail, options);
}

async function switchWithFreshCredentials(
  targetEmail: string,
  options: AgyAccountsOptions,
  canCommit?: (store: AgyAccountsStore) => boolean
): Promise<AgyActionResult & { superseded?: boolean }> {
  const email = normalizeEmail(targetEmail);
  let store = loadAgyAccountsStore(options);
  const acc = store.accounts[email];
  if (!acc) return { ok: false, error: `未找到账号 ${email}`, store };

  let fresh: AgyStoredAccount;
  try {
    fresh = await ensureFreshToken(acc, options);
  } catch (e) {
    return { ok: false, error: `刷新 ${email} 凭据失败: ${e instanceof Error ? e.message : String(e)}`, store };
  }

  // Re-read after OAuth: another vault may have changed accounts or settings.
  store = loadAgyAccountsStore(options);
  const latest = store.accounts[email];
  if (!latest || latest.refreshToken !== acc.refreshToken || (canCommit && !canCommit(store))) {
    return { ok: false, superseded: true, error: "账号状态已变更，本次切换已取消", store };
  }
  fresh = fresh === acc ? latest : {
    ...latest, accessToken: fresh.accessToken, expiresAt: fresh.expiresAt, idToken: fresh.idToken,
    updatedAtMs: fresh.updatedAtMs,
  };

  const paths = getAgyPaths(options);
  const expiryMs = Date.parse(fresh.expiresAt);
  const expirySeconds = Math.floor((Number.isFinite(expiryMs) ? expiryMs : Date.now() + 3600000) / 1000);
  const isoExpiry = new Date(expirySeconds * 1000).toISOString();

  const systemPayload: Record<string, unknown> = {
    token: {
      access_token: fresh.accessToken,
      token_type: "Bearer",
      refresh_token: fresh.refreshToken,
      expiry: isoExpiry,
    },
    auth_method: "consumer",
    id_token_email: email,
    ...(fresh.idToken ? { id_token: fresh.idToken } : {}),
  };

  if (options.writeSystemCred) {
    const credRes = options.writeSystemCred(systemPayload);
    if (!credRes.ok) return { ok: false, error: credRes.error || "写入系统凭据失败", store };
  } else if (process.platform === "darwin") {
    const credRes = writeMacKeychainCred(systemPayload);
    if (!credRes.ok) return { ok: false, error: credRes.error || "写入 macOS 钥匙串失败", store };
  } else if (process.platform === "win32") {
    const credRes = writeWinCred(systemPayload);
    if (!credRes.ok) return { ok: false, error: credRes.error || "写入 Windows 凭据管理器失败", store };
  }

  // Write CLI token files
  fs.mkdirSync(paths.cliDir, { recursive: true });
  atomicWriteJson(paths.cliTokenPath, systemPayload, 0o600);
  atomicWriteJson(paths.oauthCredsPath, {
    access_token: fresh.accessToken,
    refresh_token: fresh.refreshToken,
    token_type: "Bearer",
    expiry_date: expirySeconds * 1000,
    scope: ANTIGRAVITY_OAUTH_SCOPES.join(" "),
    ...(fresh.idToken ? { id_token: fresh.idToken } : {}),
  }, 0o600);

  const prevGa = readJsonSafe<{ active?: string; old?: string[] }>(paths.googleAccountsPath, { active: "", old: [] });
  const oldList = Array.isArray(prevGa.old) ? prevGa.old.filter(Boolean) : [];
  if (prevGa.active && normalizeEmail(prevGa.active) !== email && !oldList.includes(prevGa.active)) {
    oldList.push(prevGa.active);
  }
  atomicWriteJson(paths.googleAccountsPath, { active: email, old: oldList }, 0o600);

  // Sync Pimate status cache so AgyAccountBridge shows the switched email immediately
  atomicWriteJson(paths.statusCachePath, { email, capturedAt: Date.now() }, 0o600);
  clearCachedAgyQuotaStatus(options);

  store.accounts[email] = fresh;
  store.activeEmail = email;
  saveAgyAccountsStore(store, options);
  invalidateLiveActiveEmailCache();

  return {
    ok: true,
    email,
    message: `已切换 agy 账号为 ${email}（新会话立即生效）`,
    store,
  };
}

export async function removeAgyAccount(
  targetEmail: string,
  options: AgyAccountsOptions = {}
): Promise<AgyActionResult> {
  const email = normalizeEmail(targetEmail);
  const synced = syncAgyAccountsStoreWithSystem(options);
  let store = synced.store;
  if (!store.accounts[email]) return { ok: false, error: `未找到账号 ${email}`, store };

  const wasActive = !synced.isExternalActive && (synced.liveEmail || store.activeEmail) === email;
  const fallbackEmail = wasActive
    ? Object.keys(store.accounts).find((candidate) => candidate !== email)
    : undefined;
  if (fallbackEmail) {
    const switchResult = await switchAgyAccount(fallbackEmail, options);
    if (!switchResult.ok) return switchResult;
    store = loadAgyAccountsStore(options);
  }

  delete store.accounts[email];
  if (wasActive && !fallbackEmail) store.activeEmail = "";
  saveAgyAccountsStore(store, options);
  invalidateLiveActiveEmailCache();
  const switchMessage = fallbackEmail ? `，并切换至 ${fallbackEmail}` : "";
  return { ok: true, email, message: `已移除账号 ${email}${switchMessage}`, store };
}

export function readCachedAgyQuotaStatus(options: AgyAccountsOptions = {}): AgyDirectQuotaStatus | null {
  const { quotaCachePath } = getAgyPaths(options);
  const raw = readJsonSafe<{ email?: string; data?: AgyDirectQuotaStatus } | null>(quotaCachePath, null);
  const data = raw?.data;
  if (data && Array.isArray(data.groups) && data.groups.length > 0 && typeof data.fetchedAt === "number") {
    const liveEmail = resolveActiveAgyAccountEmail(options);
    const cacheOwner = normalizeEmail(raw?.email) || normalizeEmail(loadAgyAccountsStore(options).activeEmail);
    if (cacheOwner && cacheOwner !== liveEmail) {
      return null;
    }
    return data;
  }
  return null;
}

export function writeCachedAgyQuotaStatus(
  data: AgyDirectQuotaStatus,
  email = "",
  options: AgyAccountsOptions = {}
): void {
  try {
    const { quotaCachePath } = getAgyPaths(options);
    atomicWriteJson(quotaCachePath, { email: normalizeEmail(email), data }, 0o600);
  } catch {
    /* ignore cache write failure */
  }
}

export function clearCachedAgyQuotaStatus(options: AgyAccountsOptions = {}): void {
  try {
    const { quotaCachePath } = getAgyPaths(options);
    if (fs.existsSync(quotaCachePath)) fs.unlinkSync(quotaCachePath);
  } catch {
    /* ignore */
  }
}

function readDirectQuotaCredentials(options: AgyAccountsOptions) {
  const paths = getAgyPaths(options);
  const sources = [
    () => readSystemCredPayload(options),
    () => readJsonSafe<Record<string, unknown> | null>(paths.cliTokenPath, null),
    () => readJsonSafe<Record<string, unknown> | null>(paths.oauthCredsPath, null),
  ];

  for (const read of sources) {
    const payload = read();
    const email = extractEmailFromCredPayload(payload);
    const tokens = extractTokensFromCredPayload(payload);
    if (!email && !tokens) continue;
    // A higher priority source with missing identity or credentials is ambiguous.
    // Let the CLI resolve its own login instead of combining accounts here.
    if (!email || !tokens?.refreshToken) return null;
    return { ...tokens, email };
  }
  return null;
}

export async function fetchDirectAgyQuotaStatus(
  options: AgyAccountsOptions = {}
): Promise<{
  ok: boolean;
  data?: AgyDirectQuotaStatus;
  email?: string;
  error?: string;
  missingAuthoritativeGemini7d?: boolean;
  fullCalibratedAtMs?: number;
}> {
  try {
    const credentials = readDirectQuotaCredentials(options);
    if (!credentials) {
      return { ok: false, error: "No identifiable direct AGY OAuth credentials available" };
    }

    const { email, refreshToken, expiresAt } = credentials;
    let accessToken = credentials.accessToken;
    const expMs = Date.parse(expiresAt);
    if (!accessToken || !Number.isFinite(expMs) || expMs - Date.now() < 60_000) {
      const refreshed = await refreshAccessToken(refreshToken, options);
      const refreshedEmail = extractEmailFromCredPayload({ id_token: refreshed.idToken });
      if (refreshedEmail && refreshedEmail !== email) {
        return { ok: false, error: "AGY OAuth refresh returned a different account" };
      }
      accessToken = refreshed.accessToken;
    }

    const q = await fetchQuotaSnapshot(accessToken, options);
    const currentCredentials = readDirectQuotaCredentials(options);
    const latestStore = loadAgyAccountsStore(options);
    const existing = latestStore.accounts[email];
    const mergedQuota = mergeAgyQuotaSnapshot(q.quota, existing?.quota);
    const completeGroups = synthesizeCompleteDirectQuotaGroups(q.groups, mergedQuota);
    if (!completeGroups.length) {
      return { ok: false, error: "Direct quota summary returned no groups" };
    }

    const data: AgyDirectQuotaStatus = { groups: completeGroups, fetchedAt: Date.now() };
    if (existing) {
      latestStore.accounts[email] = { ...existing, quota: mergedQuota };
      saveAgyAccountsStore(latestStore, options);
    }

    if (currentCredentials?.email !== email || currentCredentials.refreshToken !== refreshToken) {
      invalidateLiveActiveEmailCache();
      return { ok: false, error: "AGY account changed while reading quota" };
    }
    writeCachedAgyQuotaStatus(data, email, options);

    return {
      ok: true,
      data,
      email,
      missingAuthoritativeGemini7d: q.quota.gemini7d === null,
      ...(typeof mergedQuota.fullCalibratedAtMs === "number"
        ? { fullCalibratedAtMs: mergedQuota.fullCalibratedAtMs }
        : {}),
    };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export function applyCliUsageGroupsToAccountStore(
  groups: AgyDirectQuotaGroup[],
  options: AgyAccountsOptions = {},
  expectedEmail?: string
): AgyDirectQuotaStatus {
  const data: AgyDirectQuotaStatus = { groups, fetchedAt: Date.now() };
  const liveEmail = resolveActiveAgyAccountEmail(options, true);
  if (expectedEmail !== undefined && liveEmail !== expectedEmail) return data;
  const email = expectedEmail ?? liveEmail;
  writeCachedAgyQuotaStatus(data, email, options);
  if (email) {
    const store = loadAgyAccountsStore(options);
    const existing = store.accounts[email];
    if (existing) {
      const cliSnapshot = extractQuotaFromPayloads(null, { groups }, existing.quota?.tierName);
      cliSnapshot.fullCalibratedAtMs = data.fetchedAt;
      store.accounts[email] = {
        ...existing,
        quota: mergeAgyQuotaSnapshot(cliSnapshot, existing.quota, data.fetchedAt),
        updatedAtMs: data.fetchedAt,
      };
      saveAgyAccountsStore(store, options);
      invalidateLiveActiveEmailCache();
    }
  }
  return data;
}

export function updateAgyAutoSwitchConfig(
  patch: Partial<AgyAutoSwitchConfig>,
  options: AgyAccountsOptions = {}
): AgyAccountsStore {
  const store = loadAgyAccountsStore(options);
  const prev = normalizeAutoSwitchConfig(store.autoSwitch);
  store.autoSwitch = normalizeAutoSwitchConfig({ ...prev, ...patch });
  saveAgyAccountsStore(store, options);
  return store;
}

export async function evaluateAgyAutoSwitch(
  options: AgyAccountsOptions & { nowMs?: number } = {}
): Promise<{
  switched: boolean;
  skippedReason?: string;
  fromEmail?: string;
  toEmail?: string;
  message?: string;
  error?: string;
  store: AgyAccountsStore;
}> {
  const nowMs = options.nowMs ?? Date.now();
  const synced = syncAgyAccountsStoreWithSystem(options);
  let store = synced.store;
  const cfg = normalizeAutoSwitchConfig(store.autoSwitch);
  if (!cfg.enabled) {
    return { switched: false, skippedReason: "disabled", store };
  }
  if (synced.isExternalActive) {
    return { switched: false, skippedReason: "external_account_not_saved", store };
  }
  const activeEmail = synced.liveEmail || store.activeEmail;
  const activeAcc = activeEmail ? store.accounts[activeEmail] : undefined;
  if (!activeEmail || !activeAcc) {
    return { switched: false, skippedReason: "no_active_account", store };
  }
  if (cfg.lastSwitchAtMs && nowMs - cfg.lastSwitchAtMs < cfg.cooldownSec * 1000) {
    return { switched: false, skippedReason: "cooldown", store };
  }
  const curVal = activeAcc.quota?.[cfg.target];
  if (typeof curVal !== "number" || !Number.isFinite(curVal)) {
    return { switched: false, skippedReason: "missing_quota", store };
  }
  if (curVal > cfg.thresholdPct) {
    return { switched: false, skippedReason: "above_threshold", store };
  }

  // Refresh any stale candidate accounts once before selecting the highest-quota fallback
  const otherEmails = Object.keys(store.accounts).filter((e) => e !== activeEmail);
  if (!otherEmails.length) {
    return { switched: false, skippedReason: "no_candidates", store };
  }
  const stale = otherEmails.filter(email => isAgyAccountQuotaStale(store.accounts[email], nowMs));
  if (isAgyAccountQuotaStale(activeAcc, nowMs)) stale.unshift(activeEmail);
  if (stale.length) await refreshQuotaBatch(stale, options);

  const decisionTime = () => options.nowMs ?? Date.now();
  function stillEligible(latest: AgyAccountsStore): boolean {
    const current = normalizeAutoSwitchConfig(latest.autoSwitch);
    const account = latest.accounts[activeEmail];
    const value = account?.quota?.[cfg.target];
    return current.enabled && current.target === cfg.target && current.thresholdPct === cfg.thresholdPct &&
      current.cooldownSec === cfg.cooldownSec && current.lastSwitchAtMs === cfg.lastSwitchAtMs &&
      latest.activeEmail === activeEmail && !isAgyAccountQuotaStale(account, decisionTime()) &&
      typeof value === "number" && Number.isFinite(value) && value <= cfg.thresholdPct &&
      resolveActiveAgyAccountEmail(options, true) === activeEmail;
  }

  function bestBackup(latest: AgyAccountsStore): string {
    let best = "";
    let highest = cfg.thresholdPct;
    for (const [email, candidate] of Object.entries(latest.accounts)) {
      if (email === activeEmail || !candidate.refreshToken || isAgyAccountQuotaStale(candidate, decisionTime())) continue;
      const value = candidate.quota?.[cfg.target];
      if (typeof value === "number" && Number.isFinite(value) && value > highest) {
        best = email;
        highest = value;
      }
    }
    return best;
  }

  store = loadAgyAccountsStore(options);
  if (!stillEligible(store)) return { switched: false, skippedReason: "state_changed", store };
  const bestEmail = bestBackup(store);

  if (!bestEmail) {
    const errMsg = "当前额度已低于阈值，但暂无余量充足的备用账号";
    store.autoSwitch = {
      ...cfg,
      lastResult: { ok: false, fromEmail: activeEmail, atMs: nowMs, error: errMsg },
    };
    saveAgyAccountsStore(store, options);
    return { switched: false, skippedReason: "no_eligible_candidate", error: errMsg, store };
  }

  const swRes = await switchWithFreshCredentials(bestEmail, options,
    latest => stillEligible(latest) && bestBackup(latest) === bestEmail);
  const nextStore = loadAgyAccountsStore(options);
  if (swRes.superseded || (!swRes.ok && !stillEligible(nextStore))) {
    return { switched: false, skippedReason: "state_changed", store: nextStore };
  }
  if (!swRes.ok) {
    nextStore.autoSwitch = {
      ...normalizeAutoSwitchConfig(nextStore.autoSwitch),
      lastResult: { ok: false, fromEmail: activeEmail, toEmail: bestEmail, atMs: nowMs, error: swRes.error || "自动切号失败" },
    };
    saveAgyAccountsStore(nextStore, options);
    return { switched: false, skippedReason: "switch_failed", error: swRes.error, store: nextStore };
  }

  const bestVal = swRes.store?.accounts[bestEmail]?.quota?.[cfg.target];
  const okMsg = `已自动从 ${activeEmail} 切换至 ${bestEmail}（${cfg.target} 余量 ${bestVal}%）`;
  nextStore.autoSwitch = {
    ...normalizeAutoSwitchConfig(nextStore.autoSwitch),
    lastSwitchAtMs: decisionTime(),
    lastResult: { ok: true, fromEmail: activeEmail, toEmail: bestEmail, atMs: nowMs, message: okMsg },
  };
  saveAgyAccountsStore(nextStore, options);
  return {
    switched: true,
    fromEmail: activeEmail,
    toEmail: bestEmail,
    message: okMsg,
    store: nextStore,
  };
}
