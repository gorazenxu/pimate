/**
 * Official Developer API Standard pricing used to estimate the cost of AGY usage.
 *
 * AGY authenticates through the Antigravity account and does not expose an
 * invoice or billing account to Pimate. These rates are therefore estimates,
 * not a claim about the user's AGY subscription bill. Aligned with
 * antigravity-context-viewer (`meter-core.js`).
 */

export const AGY_GEMINI_PRICING_SOURCE = "https://ai.google.dev/gemini-api/docs/pricing";

export interface AgyCostUsage {
  input: number;
  output: number;
  thinking: number;
  cacheRead: number;
  total: number;
}

export interface AgyModelPricing {
  modelFamily: string;
  inputPerMillion: number;
  outputPerMillion: number;
  cacheReadPerMillion: number;
}

const MILLION = 1_000_000;
const GEMINI_37_INTRODUCTORY_PRICE_END = Date.UTC(2027, 0, 1);
const GEMINI_38_INTRODUCTORY_PRICE_END = Date.UTC(2027, 0, 1);
const GEMINI_4_INTRODUCTORY_PRICE_END = Date.UTC(2026, 11, 1);

export function normalizeAgyPricingFamily(modelId: string): string {
  let s = String(modelId || "")
    .trim()
    .toLowerCase()
    .replace(/\s*\((?:low|medium|high|xhigh|max|minimal|thinking|extended|preview)\)\s*$/i, "")
    .trim();
  while (/(?:-(?:low|medium|high|xhigh|max|thinking|sonar|tiered|preview))$/.test(s)) {
    s = s.replace(/(?:-(?:low|medium|high|xhigh|max|thinking|sonar|tiered|preview))$/, "");
  }
  if (!s) return "unknown";
  if (s.includes("3.8-flash") || s.includes("3.8 flash")) return "gemini-3.8-flash";
  if (s.includes("3.7-flash") || s.includes("3.7 flash")) return "gemini-3.7-flash";
  if (s.includes("3.6-flash") || s.includes("3.6 flash")) return "gemini-3.6-flash";
  if (
    s.includes("flash-lite") ||
    s.includes("2.5-flash") ||
    s.includes("3-flash") ||
    s.includes("3.5-flash")
  ) {
    return "gemini-3.5-flash-lite";
  }
  if (s.includes("hydrogen") || s.includes("worker-agy")) return "gemini-4-hydrogen";
  if (s.includes("helium")) return "gemini-helium";
  if (s.includes("neon") || s === "gemini-pro-orchestrator-neon") return "gemini-4-neon";
  if (
    s.includes("4-carbon") ||
    s.includes("carbon") ||
    s.includes("4-argon") ||
    s.includes("argon") ||
    /^gemini-pro-orchestrator(?:-(?:argon|carbon|g1(?:-pro)?))?$/.test(s)
  ) {
    return "gemini-4-argon";
  }
  if (s.includes("3.1-pro")) return "gemini-3.1-pro";
  if (s.includes("2.5-pro")) return "gemini-2.5-pro";
  if (/(?:opus[-_ ]5[._-]5|5[._-]5[-_ ]opus)/.test(s)) return "claude-opus-5-5";
  if (/(?:sonnet[-_ ]5[._-]5|5[._-]5[-_ ]sonnet)/.test(s)) return "claude-sonnet-5-5";
  if (s.includes("claude-opus-4") || s.includes("opus-4-6") || s.includes("opus-4-5")) {
    return "claude-opus-4-6";
  }
  if (s.includes("claude-sonnet-4") || s.includes("sonnet-4-6") || s.includes("sonnet-4-5")) {
    return "claude-sonnet-4-6";
  }
  if (s.includes("gpt-oss")) return "gpt-oss-120b";
  return s;
}

/**
 * Return the official API Standard rates for an AGY model slug.
 * Prices are USD per 1M tokens. Introductory rates change on their
 * documented cutover dates, so historical reports use the rate active at
 * each observation.
 */
export function getAgyModelPricing(
  modelId: string,
  at = Date.now()
): AgyModelPricing | null {
  const family = normalizeAgyPricingFamily(modelId);
  switch (family) {
    case "gemini-4-hydrogen":
    case "gemini-helium": {
      return {
        modelFamily: family,
        inputPerMillion: 1.5,
        outputPerMillion: 7.5,
        cacheReadPerMillion: 0.075,
      };
    }
    case "gemini-4-neon":
      return {
        modelFamily: family,
        inputPerMillion: 3.0,
        outputPerMillion: 15.0,
        cacheReadPerMillion: 0.15,
      };
    case "gemini-4-argon": {
      const introductory = at < GEMINI_4_INTRODUCTORY_PRICE_END;
      return {
        modelFamily: family,
        inputPerMillion: introductory ? 2.0 : 4.0,
        outputPerMillion: introductory ? 10.0 : 20.0,
        cacheReadPerMillion: introductory ? 0.1 : 0.2,
      };
    }
    case "gemini-3.8-flash": {
      const introductory = at < GEMINI_38_INTRODUCTORY_PRICE_END;
      return {
        modelFamily: family,
        inputPerMillion: introductory ? 0.75 : 1.5,
        outputPerMillion: introductory ? 3.75 : 7.5,
        cacheReadPerMillion: introductory ? 0.075 : 0.15,
      };
    }
    case "gemini-3.7-flash":
    case "gemini-3.6-flash": {
      const introductory = at < GEMINI_37_INTRODUCTORY_PRICE_END;
      return {
        modelFamily: family,
        inputPerMillion: introductory ? 0.75 : 1.5,
        outputPerMillion: introductory ? 3.75 : 7.5,
        cacheReadPerMillion: introductory ? 0.075 : 0.15,
      };
    }
    case "gemini-3.5-flash-lite":
      return {
        modelFamily: family,
        inputPerMillion: 0.3,
        outputPerMillion: 2.5,
        cacheReadPerMillion: 0.03,
      };
    case "gemini-3.1-pro":
      return {
        modelFamily: family,
        // AGY usage aggregates tokens across a session and does not retain
        // each request's prompt size, so use Google's <=200K standard tier.
        inputPerMillion: 2.0,
        outputPerMillion: 12.0,
        cacheReadPerMillion: 0.2,
      };
    case "gemini-2.5-pro":
      return {
        modelFamily: family,
        inputPerMillion: 1.25,
        outputPerMillion: 10.0,
        cacheReadPerMillion: 0.125,
      };
    case "claude-opus-5-5":
      return {
        modelFamily: family,
        inputPerMillion: 4.0,
        outputPerMillion: 20.0,
        cacheReadPerMillion: 0.2,
      };
    case "claude-sonnet-5-5":
      return {
        modelFamily: family,
        inputPerMillion: 2.0,
        outputPerMillion: 10.0,
        cacheReadPerMillion: 0.1,
      };
    case "claude-sonnet-4-6":
      return {
        modelFamily: family,
        inputPerMillion: 3.0,
        outputPerMillion: 15.0,
        cacheReadPerMillion: 0.3,
      };
    case "claude-opus-4-6":
      return {
        modelFamily: family,
        inputPerMillion: 5.0,
        outputPerMillion: 25.0,
        cacheReadPerMillion: 0.5,
      };
    case "gpt-oss-120b":
      return {
        modelFamily: family,
        inputPerMillion: 0.15,
        outputPerMillion: 0.6,
        cacheReadPerMillion: 0.075,
      };
    default:
      return null;
  }
}

/**
 * Fallback reference pricing using Gemini 3.8 Flash standard rates for
 * unpriced residual tokens on the activity overview dashboard.
 */
export function calculateReferenceFallbackCost(
  usage: { input: number; output: number; cacheRead: number },
  at = Date.now()
): number {
  const pricing = getAgyModelPricing("gemini-3.8-flash", at);
  if (!pricing) return 0;
  const input = Math.max(0, Number(usage.input) || 0);
  const output = Math.max(0, Number(usage.output) || 0);
  const cacheRead = Math.max(0, Number(usage.cacheRead) || 0);
  return (
    input * pricing.inputPerMillion +
    cacheRead * pricing.cacheReadPerMillion +
    output * pricing.outputPerMillion
  ) / MILLION;
}

/**
 * AGY reports `total_tokens` without adding `cache_read_tokens` to it. Cache
 * reads are exposed as a separate counter, so the raw AGY total cannot be
 * compared directly with Pi's total (Pi's usage total includes cache reads).
 *
 * Keep the raw `total` for AGY snapshot/delta bookkeeping, and use this helper
 * when presenting a cross-provider token total in Pimate. Thinking tokens are
 * already part of AGY's output accounting and must not be added again.
 */
export function getAgyAccountingTotal(usage: Pick<AgyCostUsage, "input" | "output" | "thinking" | "cacheRead" | "total">): number {
  const input = Math.max(0, Number(usage.input) || 0);
  const output = Math.max(0, Number(usage.output) || 0);
  const cacheRead = Math.max(0, Number(usage.cacheRead) || 0);
  const rawTotal = Math.max(0, Number(usage.total) || 0);
  const baseTotal = rawTotal > 0 ? rawTotal : input + output;
  return baseTotal + cacheRead;
}

/**
 * Estimate a completed AGY session/turn in USD.
 *
 * AGY exposes uncached input and cache reads as separate counters. Price each
 * counter with its own rate. Google prices output tokens including thinking
 * tokens, so thinking is not added a second time.
 */
export function calculateAgyCost(
  modelId: string,
  usage: AgyCostUsage,
  at = Date.now()
): number | null {
  const pricing = getAgyModelPricing(modelId, at);
  if (!pricing) return null;

  const input = Math.max(0, Number(usage.input) || 0);
  const output = Math.max(0, Number(usage.output) || 0);
  const cacheRead = Math.max(0, Number(usage.cacheRead) || 0);
  return (
    input * pricing.inputPerMillion
    + cacheRead * pricing.cacheReadPerMillion
    + output * pricing.outputPerMillion
  ) / MILLION;
}
