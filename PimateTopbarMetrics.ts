import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as https from "https";
import type { requestUrl } from "obsidian";
import type { AgyDirectQuotaStatus } from "./AgyAccounts";

export interface TopbarQuotaBadge {
  primaryPct: number;
  line1: string;
  line2?: string;
  tooltip: string;
}

export interface TopbarSpeedEval {
  glyph: string;
  color: string;
  text: string;
  waiting: boolean;
  labelZh: string;
  labelEn: string;
}

export interface PiQuotaOptions {
  homeDir?: string;
  authPath?: string;
  fetchFn?: typeof fetch;
  force?: boolean;
  staleMs?: number;
}

const SUPPORTED_PI_QUOTA_PROVIDERS = new Set([
  "openai-codex",
  "minimax-cn",
  "minimax",
  "kimi-coding",
  "zai-coding-cn",
]);

interface CachedPiQuotaEntry {
  badge: TopbarQuotaBadge | null;
  fetchedAt: number;
  backoffUntil: number;
}

const piQuotaMemCache = new Map<string, CachedPiQuotaEntry>();
const inFlightPiQuotaRequests = new Map<string, Promise<TopbarQuotaBadge | null>>();
let piDiskCacheLoaded = false;

function isTestProcess(): boolean {
  return Boolean(
    process.env.NODE_TEST_CONTEXT ||
    process.execArgv.includes("--test") ||
    process.argv.includes("--test")
  );
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function getPiQuotaCachePath(homeDir?: string): string {
  const root = homeDir || os.homedir();
  return path.join(root, ".pimate", "pi-provider-quota-cache.json");
}

function getPiAuthPath(options: PiQuotaOptions = {}): string {
  if (options.authPath) return options.authPath;
  const root = options.homeDir || os.homedir();
  return path.join(root, ".pi", "agent", "auth.json");
}

function ensureDiskCacheLoaded(homeDir?: string): void {
  if (piDiskCacheLoaded || homeDir) return;
  piDiskCacheLoaded = true;
  try {
    const filePath = getPiQuotaCachePath(homeDir);
    if (!fs.existsSync(filePath)) return;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, CachedPiQuotaEntry>;
    if (raw && typeof raw === "object") {
      for (const [k, v] of Object.entries(raw)) {
        if (v && typeof v === "object" && typeof v.fetchedAt === "number") {
          piQuotaMemCache.set(k, v);
        }
      }
    }
  } catch {
    /* ignore cache read error */
  }
}

function persistDiskCache(homeDir?: string): void {
  if (homeDir) return;
  try {
    const filePath = getPiQuotaCachePath(homeDir);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const obj: Record<string, CachedPiQuotaEntry> = {};
    for (const [k, v] of piQuotaMemCache.entries()) {
      obj[k] = v;
    }
    fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
  } catch {
    /* ignore cache write error */
  }
}

export function formatTopbarTokens(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value < 0) return "--";
  if (value >= 1e9) {
    const b = value / 1e9;
    return `${b < 10 ? b.toFixed(2) : b.toFixed(1)}B`;
  }
  if (value >= 1e6) {
    const m = value / 1e6;
    return `${m < 10 ? m.toFixed(2) : m.toFixed(1)}M`;
  }
  if (value >= 1000) {
    const k = value / 1000;
    return `${k < 10 ? k.toFixed(1) : Math.round(k)}K`;
  }
  return String(Math.round(value));
}

export function resolveQuotaRingColor(pct: number): string {
  if (pct > 50) return "#16A34A";
  if (pct > 20) return "#F59E0B";
  return "#EF4444";
}

export function evaluateTopbarSpeed(
  rate: number | null | undefined,
  phase: "idle" | "waiting" | "streaming" | "settled"
): TopbarSpeedEval {
  if (phase === "waiting") {
    return {
      glyph: "⚡",
      color: "#A78BFA",
      text: "",
      waiting: true,
      labelZh: "等待首字响应…",
      labelEn: "Waiting for first token…",
    };
  }
  if (rate == null || !Number.isFinite(rate) || rate <= 0) {
    return {
      glyph: "⚡",
      color: "var(--text-muted)",
      text: "-- tok/s",
      waiting: false,
      labelZh: "输出速度",
      labelEn: "Output speed",
    };
  }
  const text = `${rate.toFixed(1)} tok/s`;
  if (rate >= 120) {
    return { glyph: "★", color: "#8B5CF6", text, waiting: false, labelZh: "S级 · 疾速爆发", labelEn: "Grade S · Optimal" };
  }
  if (rate >= 60) {
    return { glyph: "⚡", color: "#3B82F6", text, waiting: false, labelZh: "A级 · 高速输出", labelEn: "Grade A · Fast" };
  }
  if (rate >= 30) {
    return { glyph: "●", color: "#10B981", text, waiting: false, labelZh: "B级 · 流畅跟读", labelEn: "Grade B · Smooth" };
  }
  if (rate >= 10) {
    return { glyph: "▲", color: "#F59E0B", text, waiting: false, labelZh: "C级 · 偏慢", labelEn: "Grade C · Slow" };
  }
  return { glyph: "!", color: "#EF4444", text, waiting: false, labelZh: "D级 · 卡顿", labelEn: "Grade D · Stalled" };
}

export function extractAgyTopbarQuotaBadge(
  status: AgyDirectQuotaStatus | null | undefined,
  modelId: string
): TopbarQuotaBadge | null {
  if (!status || !Array.isArray(status.groups) || status.groups.length === 0) return null;
  const is3p = /claude|anthropic|gpt|oss/i.test(modelId || "");
  const matchedGroup =
    status.groups.find((g) => {
      const hint = `${g.name || ""} ${g.description || ""}`;
      return is3p ? /claude|gpt|3p/i.test(hint) : /gemini|hydrogen|neon|carbon|argon|orchestrator|flash/i.test(hint);
    }) || status.groups[0];

  if (!matchedGroup || !Array.isArray(matchedGroup.buckets) || matchedGroup.buckets.length === 0) {
    return null;
  }

  const bucket5h = matchedGroup.buckets.find((b) =>
    /5\s*h|five|hour|5小时/i.test(`${b.window || ""} ${b.id || ""} ${b.name || ""}`)
  );
  const bucket7d = matchedGroup.buckets.find((b) =>
    /7\s*d|week|168|7天|每周/i.test(`${b.window || ""} ${b.id || ""} ${b.name || ""}`)
  );

  if (bucket5h && bucket7d) {
    const pct5h = clampPct(bucket5h.remainingFraction * 100);
    const pct7d = clampPct(bucket7d.remainingFraction * 100);
    return {
      primaryPct: pct5h,
      line1: `5h ${pct5h}%`,
      line2: `7d ${pct7d}%`,
      tooltip: `${matchedGroup.name}: 5h ${pct5h}% · 7d ${pct7d}%`,
    };
  }

  const single = bucket5h || bucket7d || matchedGroup.buckets[0];
  const pct = clampPct(single.remainingFraction * 100);
  return {
    primaryPct: pct,
    line1: `${pct}%`,
    tooltip: `${matchedGroup.name}: ${pct}%`,
  };
}

let topbarRequestUrl: typeof requestUrl | undefined;

export function configureTopbarMetricsNetwork(request: typeof requestUrl): void {
  topbarRequestUrl = request;
}

async function fetchJsonGet(
  urlStr: string,
  headers: Record<string, string>,
  customFetch?: typeof fetch
): Promise<{ ok: boolean; status: number; json: Record<string, unknown> | null }> {
  if (customFetch) {
    const res = await customFetch(urlStr, { method: "GET", headers });
    const text = await res.text();
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      /* ignore */
    }
    return { ok: res.ok, status: res.status, json };
  }

  if (topbarRequestUrl) {
    let timer: ReturnType<typeof setTimeout>;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timeout: ${new URL(urlStr).hostname}`)), 6000);
    });
    const res = await Promise.race([
      topbarRequestUrl({ url: urlStr, method: "GET", headers, throw: false }),
      deadline,
    ]).finally(() => clearTimeout(timer));
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(res.text) as Record<string, unknown>;
    } catch {
      /* ignore */
    }
    return { ok: res.status >= 200 && res.status < 300, status: res.status, json };
  }

  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request(
      u,
      { method: "GET", headers, timeout: 6000 },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json: Record<string, unknown> | null = null;
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            /* ignore */
          }
          const status = res.statusCode || 0;
          resolve({ ok: status >= 200 && status < 300, status, json });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`Timeout: ${u.hostname}`)));
    req.on("error", reject);
    req.end();
  });
}

export function getCachedPiProviderQuota(
  provider: string,
  options: { homeDir?: string } = {}
): TopbarQuotaBadge | null {
  const key = String(provider || "").trim().toLowerCase();
  if (!SUPPORTED_PI_QUOTA_PROVIDERS.has(key)) return null;
  ensureDiskCacheLoaded(options.homeDir);
  return piQuotaMemCache.get(key)?.badge || null;
}

export async function resolvePiProviderQuota(
  provider: string,
  options: PiQuotaOptions = {}
): Promise<TopbarQuotaBadge | null> {
  const key = String(provider || "").trim().toLowerCase();
  if (!SUPPORTED_PI_QUOTA_PROVIDERS.has(key)) return null;

  ensureDiskCacheLoaded(options.homeDir);
  const now = Date.now();
  const staleMs = options.staleMs ?? 180_000;
  const cached = options.homeDir ? undefined : piQuotaMemCache.get(key);
  if (cached && !options.force) {
    if (now < cached.backoffUntil) return cached.badge;
    if (now - cached.fetchedAt < staleMs) return cached.badge;
  }

  if (isTestProcess() && !options.fetchFn && !topbarRequestUrl) {
    return cached?.badge || null;
  }

  const inFlightKey = `${key}\u0000${options.authPath || ""}\u0000${options.homeDir || ""}`;
  if (!options.force) {
    const existing = inFlightPiQuotaRequests.get(inFlightKey);
    if (existing) return existing;
  }

  const pending = (async (): Promise<TopbarQuotaBadge | null> => {
  let authData: Record<string, Record<string, unknown>> = {};
  try {
    const authPath = getPiAuthPath(options);
    if (fs.existsSync(authPath)) {
      authData = JSON.parse(fs.readFileSync(authPath, "utf8")) as Record<string, Record<string, unknown>>;
    }
  } catch {
    /* ignore */
  }

  try {
    let badge: TopbarQuotaBadge | null = null;
    const entry = authData[key] || {};

    if (key === "openai-codex") {
      if (entry.type !== "oauth" || typeof entry.access !== "string" || !entry.access) {
        return null;
      }
      const res = await fetchJsonGet(
        "https://chatgpt.com/backend-api/wham/usage",
        {
          Authorization: `Bearer ${entry.access}`,
          ...(entry.accountId ? { "ChatGPT-Account-Id": String(entry.accountId) } : {}),
          "User-Agent": "codex-cli",
        },
        options.fetchFn
      );
      if (res.ok && res.json) {
        const rateLimit = res.json.rate_limit as Record<string, unknown> | undefined;
        const pw = rateLimit?.primary_window as Record<string, unknown> | undefined;
        const sw = rateLimit?.secondary_window as Record<string, unknown> | undefined;
        if (pw && typeof pw.used_percent === "number") {
          const pPct = clampPct(100 - Number(pw.used_percent));
          const pHours = Math.max(1, Math.round(Number(pw.limit_window_seconds || 18000) / 3600));
          const hasSecondary = sw && typeof sw.used_percent === "number";
          const sPct = hasSecondary ? clampPct(100 - Number(sw.used_percent)) : null;
          const plan = typeof res.json.plan_type === "string" ? res.json.plan_type : "Plus";
          badge = {
            primaryPct: pPct,
            line1: `${pHours}h ${pPct}%`,
            ...(sPct !== null ? { line2: `7d ${sPct}%` } : {}),
            tooltip: `OpenAI Codex (${plan}): ${pHours}h ${pPct}%${sPct !== null ? ` · 7d ${sPct}%` : ""}`,
          };
        }
      }
    } else if (key === "minimax-cn" || key === "minimax") {
      const apiKey = String(
        entry.key ||
        (key === "minimax-cn" ? process.env.MINIMAX_CN_API_KEY : process.env.MINIMAX_API_KEY) ||
        ""
      ).trim();
      if (!apiKey) return null;
      const url = key === "minimax-cn"
        ? "https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains"
        : "https://www.minimax.io/v1/api/openplatform/coding_plan/remains";
      const res = await fetchJsonGet(
        url,
        { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        options.fetchFn
      );
      if (res.ok && res.json && Array.isArray(res.json.model_remains)) {
        const list = res.json.model_remains as Array<Record<string, unknown>>;
        const item = list.find((m) => m.model_name === "general") || list.find((m) => m.model_name !== "video") || list[0];
        if (item && typeof item.current_interval_remaining_percent === "number") {
          const p1 = clampPct(Number(item.current_interval_remaining_percent));
          const p2 = typeof item.current_weekly_remaining_percent === "number"
            ? clampPct(Number(item.current_weekly_remaining_percent))
            : null;
          const winHours = item.end_time && item.start_time
            ? Math.max(1, Math.round((Number(item.end_time) - Number(item.start_time)) / 3600000))
            : 4;
          badge = {
            primaryPct: p1,
            line1: `${winHours}h ${p1}%`,
            ...(p2 !== null ? { line2: `7d ${p2}%` } : {}),
            tooltip: `MiniMax Coding Plan: ${winHours}h ${p1}%${p2 !== null ? ` · 7d ${p2}%` : ""}`,
          };
        }
      }
    } else if (key === "kimi-coding") {
      const apiKey = String(entry.key || process.env.KIMI_API_KEY || "").trim();
      if (!apiKey) return null;
      const res = await fetchJsonGet(
        "https://api.kimi.com/coding/v1/usages",
        { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        options.fetchFn
      );
      const usage = res.ok ? (res.json?.usage as Record<string, unknown> | undefined) : undefined;
      if (usage && Number(usage.limit) > 0) {
        const limit = Number(usage.limit);
        const remaining = Number(usage.remaining);
        const pct = clampPct((remaining / limit) * 100);
        badge = {
          primaryPct: pct,
          line1: `${pct}%`,
          tooltip: `Kimi For Coding: ${remaining}/${limit} (${pct}%)`,
        };
      }
    } else if (key === "zai-coding-cn") {
      const apiKey = String(entry.key || process.env.ZAI_CODING_CN_API_KEY || "").trim();
      if (!apiKey) return null;
      const res = await fetchJsonGet(
        "https://open.bigmodel.cn/api/monitor/usage/quota/limit",
        { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        options.fetchFn
      );
      const dataObj = res.ok ? (res.json?.data as Record<string, unknown> | undefined) : undefined;
      const limits = Array.isArray(dataObj?.limits) ? (dataObj.limits as Array<Record<string, unknown>>) : [];
      const tokLimit = limits.find((l) => l.type === "TOKENS_LIMIT");
      if (tokLimit && typeof tokLimit.percentage === "number") {
        const rem = clampPct(100 - Number(tokLimit.percentage));
        badge = {
          primaryPct: rem,
          line1: `5h ${rem}%`,
          tooltip: `智谱 Coding Plan: 5h ${rem}%`,
        };
      }
    }

    if (badge) {
      piQuotaMemCache.set(key, { badge, fetchedAt: now, backoffUntil: 0 });
      persistDiskCache(options.homeDir);
      return badge;
    }
    piQuotaMemCache.set(key, {
      badge: cached?.badge || null,
      fetchedAt: cached?.fetchedAt || now,
      backoffUntil: now + 120_000,
    });
    return cached?.badge || null;
  } catch {
    piQuotaMemCache.set(key, {
      badge: cached?.badge || null,
      fetchedAt: cached?.fetchedAt || now,
      backoffUntil: now + 120_000,
    });
    return cached?.badge || null;
  }
  })();

  inFlightPiQuotaRequests.set(inFlightKey, pending);
  try {
    return await pending;
  } finally {
    if (inFlightPiQuotaRequests.get(inFlightKey) === pending) {
      inFlightPiQuotaRequests.delete(inFlightKey);
    }
  }
}
