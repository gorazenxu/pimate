import { ChildProcess, spawn, execFile, type SpawnOptions } from "child_process";
import { StringDecoder } from "string_decoder";
import { EventEmitter } from "events";
import { createInterface } from "readline";
import { fileURLToPath } from "url";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import { inspectAgentCli, type AgentCliInstallation } from "./AgentCliInstallation";
import type {
  RpcResponse,
  RpcEvent,
  PiModel,
  PiAgentState,
  AvailableModelsResult,
  SetModelResult,
  ForkMessagesResult,
  SessionEntriesResult,
} from "./PiAgentClient";
import { calculateAgyCost, getAgyAccountingTotal } from "./AgyPricing";
import { AgyUsageStore } from "./AgyUsageStore";
import { AgyRequestStore } from "./AgyRequestStore";
import { AgyDiagnosticStore, classifyAgyFailure, sanitizeAgyDiagnostic, type AgyFailureCategory } from "./AgyDiagnostics";
import {
  AGY_CLI_USAGE_CALIBRATION_TTL_MS,
  applyCliUsageGroupsToAccountStore,
  clearCachedAgyQuotaStatus,
  evaluateAgyAutoSwitch,
  fetchDirectAgyQuotaStatus,
  readAgyAccountMarker,
  readCachedAgyQuotaStatus,
  resolveActiveAgyAccountEmail,
} from "./AgyAccounts";
import {
  mergeAgyHistory,
  normalizeAgyUserText,
  type AgyHistoryBlock,
  type AgyHistoryMessage,
  type AgyHistoryOverlayTurn,
} from "./AgyHistoryMerge";

export interface AgyOrchestratorConfig {
  /** Optional reasoning effort for the Orchestrator's planner model (e.g. "low" | "medium" | "high" | "xhigh"). */
  plannerEffort?: string;
  /** Optional executor model family baseId (e.g. "gemini-helium", "gemini-4-hydrogen", "claude-sonnet-5-5"). */
  executorModel?: string;
  /** Optional reasoning effort for the Orchestrator's executor model. */
  executorEffort?: string;
}

export interface AgyOrchestratorSettingsPayload {
  orchestrator: {
    planner?: string;
    executor?: string;
  };
}

export interface AgyAgentClientOptions {
  agyPath?: string;
  modelId?: string;
  effort?: string;
  orchestrator?: AgyOrchestratorConfig;
  cwd?: string;
  /** Obsidian Vault root that AGY should explicitly register as a workspace. */
  workspacePath?: string;
  conversationId?: string;
  dangerouslySkipPermissions?: boolean;
  /** Disable Pimate's usage journal for internal helper conversations. */
  trackUsage?: boolean;
}

export interface AgyConversationSummary {
  conversationId: string;
  title: string;
  preview: string;
  mtime: number;
  stepCount: number;
  workspaceUris: string[];
}

export type AgyConversationWorkspaceStatus =
  | "current"
  | "foreign"
  | "unassigned"
  | "missing";

export interface AgyQuotaBucket {
  id: string;
  name: string;
  window: string;
  remainingFraction: number;
  carried?: boolean;
  resetTime?: string;
}

export interface AgyQuotaGroup {
  name: string;
  description?: string;
  buckets: AgyQuotaBucket[];
}

export interface AgyQuotaStatus {
  groups: AgyQuotaGroup[];
  fetchedAt: number;
}

type AgyPromptOptions = {
  streamingBehavior?: "steer" | "followUp";
  images?: Array<{ type: string; data: string; mimeType: string }>;
};

interface PendingAgyPrompt {
  message: string;
  options?: AgyPromptOptions;
  kind: "steering" | "followUp";
}

interface ActiveAgyPrompt {
  message: string;
  options?: AgyPromptOptions;
  retryAttempt: number;
  receivedModelOutput: boolean;
  hadToolActivity: boolean;
  /** At least one stream frame supplied usage for this specific turn. */
  receivedUsage: boolean;
}

interface RetryableAgyPrompt {
  message: string;
  options?: AgyPromptOptions;
  retryAttempt: number;
}

interface AgyFailureInfo {
  category: AgyFailureCategory;
  retryable: boolean;
  diagnostic?: string;
  receivedModelOutput: boolean;
  hadToolActivity: boolean;
}

// Transcript files can grow very large. Pimate only renders the recent
// history on first paint, so avoid synchronously parsing an entire AGY
// transcript before the user can see a restored conversation.
const DEFAULT_AGY_HISTORY_MESSAGES = 100;
const AGY_HISTORY_TAIL_BYTES = 2 * 1024 * 1024;
// Give AGY enough time to turn SIGINT into a turn-level cancellation before
// falling back to a hard process stop. This keeps the normal Stop action close
// to the interactive CLI's Esc behavior without allowing a stuck agent to run
// indefinitely in the background.
const AGY_ABORT_GRACE_MS = 2_000;
const AGY_ABORT_CLOSE_GRACE_MS = 250;
// AGY's stream-json transport runs through print mode. Passing `0` disables
// agy's print-mode wall-clock timeout so long multi-step / subagent turns can
// run until completion or manual user stop.
export const AGY_PRINT_TIMEOUT = "0";
export const DEFAULT_AGY_MODEL_ID = "gemini-4-hydrogen-high";
export const DEFAULT_AGY_MODEL_BASE_ID = "gemini-4-hydrogen";
const AGY_MODELS_CACHE_TTL_MS = 5 * 60_000;
const AGY_MODELS_DISK_CACHE_TTL_MS = 24 * 60 * 60_000;

function isNodeTestEnvironment(): boolean {
  return Boolean(
    process.env.NODE_TEST_CONTEXT ||
      process.execArgv.includes("--test") ||
      process.argv.includes("--test")
  );
}

export const AGY_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type AgyEffortLevel = (typeof AGY_EFFORT_LEVELS)[number];

const AGY_EFFORT_LEVEL_SET = new Set<string>(AGY_EFFORT_LEVELS);
const AGY_BASE_PI_LEVELS = ["off", "minimal", "low", "medium", "high"] as const;
const AGY_EFFORT_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh|max)$/;

export function isAgyEffortLevel(level: string | undefined | null): level is AgyEffortLevel {
  return typeof level === "string" && AGY_EFFORT_LEVEL_SET.has(level.trim().toLowerCase());
}

export function parseAgyModelEffortSuffix(
  modelId: string
): { baseId: string; effort: AgyEffortLevel } | null {
  const match = modelId.trim().match(AGY_EFFORT_SUFFIX_RE);
  if (!match) return null;
  return {
    baseId: match[1],
    effort: match[2] as AgyEffortLevel,
  };
}

/**
 * Orchestrator models in AGY CLI have a fixed reasoning budget
 * (`adjustable: false`) and reject `--effort` / `/effort`.
 */
export function isAgyFixedEffortModel(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  return (
    normalized === "gemini-pro-orchestrator" ||
    normalized.startsWith("gemini-pro-orchestrator-") ||
    normalized.startsWith("orchestrator")
  );
}

/**
 * Build a Pi-compatible `thinkingLevelMap` for an AGY model.
 * `PiAgentView.buildThinkingLevelOptions` starts from Pi's base set
 * (`off`, `minimal`, `low`, `medium`, `high`) and removes keys mapped to `null`,
 * so unsupported base levels (always `off` and `minimal` for AGY) must be
 * explicitly mapped to `null`.
 */
export function buildAgyThinkingLevelMap(
  availableLevels: readonly string[]
): Record<string, string | null> {
  const allowed = new Set(
    availableLevels
      .map((level) => level.trim().toLowerCase())
      .filter((level): level is AgyEffortLevel => AGY_EFFORT_LEVEL_SET.has(level))
  );
  const map: Record<string, string | null> = {};
  for (const base of AGY_BASE_PI_LEVELS) {
    map[base] = allowed.has(base as AgyEffortLevel) ? base : null;
  }
  for (const extra of ["xhigh", "max"] as const) {
    if (allowed.has(extra)) {
      map[extra] = extra;
    }
  }
  return map;
}

export function getAgyFallbackEffortLevels(modelId: string): AgyEffortLevel[] {
  if (isAgyFixedEffortModel(modelId)) return [];
  const suffix = parseAgyModelEffortSuffix(modelId);
  const baseId = (suffix?.baseId || modelId).trim().toLowerCase();
  if (baseId === "gemini-4-neon" || baseId === "gemini-4-hydrogen" || baseId === "gemini-helium") {
    return ["low", "medium", "high", "xhigh"];
  }
  if (baseId === "gpt-oss-120b") {
    return ["medium"];
  }
  const levels: AgyEffortLevel[] = ["low", "medium", "high"];
  if (suffix && !levels.includes(suffix.effort)) {
    levels.push(suffix.effort);
  }
  return levels;
}

export function getAgyModelEffortLevels(
  modelId: string,
  cachedModels?: readonly PiModel[] | null
): AgyEffortLevel[] {
  const trimmed = modelId.trim();
  if (!trimmed || isAgyFixedEffortModel(trimmed)) return [];
  if (cachedModels && cachedModels.length > 0) {
    const families = groupAgyModelsByFamily(cachedModels);
    const baseId = parseAgyModelEffortSuffix(trimmed)?.baseId || trimmed;
    const family = families.find(
      (f) => f.baseId === baseId || f.defaultModelId === trimmed
    );
    if (family) {
      return [...family.levels];
    }
  }
  return getAgyFallbackEffortLevels(trimmed);
}

export function pickClosestAgyEffort(
  availableLevels: readonly AgyEffortLevel[],
  preferredEffort?: string
): AgyEffortLevel | "" {
  if (availableLevels.length === 0) return "";
  const normalized = preferredEffort?.trim().toLowerCase() || "";
  if (isAgyEffortLevel(normalized) && availableLevels.includes(normalized)) {
    return normalized;
  }
  const fallbackOrder: AgyEffortLevel[] =
    normalized === "max"
      ? ["xhigh", "high", "medium", "low"]
      : normalized === "xhigh"
        ? ["high", "medium", "low", "max"]
        : normalized === "low"
          ? ["medium", "high", "xhigh", "max"]
          : normalized === "high"
            ? ["medium", "xhigh", "low", "max"]
            : ["medium", "high", "low", "xhigh", "max"];
  for (const candidate of fallbackOrder) {
    if (availableLevels.includes(candidate)) return candidate;
  }
  return availableLevels[0];
}

export function resolveAgyOrchestratorAlias(
  modelId: string,
  availableModels: readonly PiModel[]
): string {
  const trimmed = modelId.trim();
  if (!trimmed || availableModels.length === 0) return trimmed;
  if (availableModels.some((m) => m.id === trimmed)) return trimmed;

  const lower = trimmed.toLowerCase();
  const candidates: string[] = [];
  if (lower === "gemini-pro-orchestrator-g1-pro") {
    candidates.push("gemini-pro-orchestrator-argon");
  } else if (lower === "gemini-pro-orchestrator-argon") {
    candidates.push("gemini-pro-orchestrator-g1-pro");
  } else if (lower === "gemini-pro-orchestrator-carbon") {
    candidates.push("gemini-pro-orchestrator");
  } else if (lower === "gemini-pro-orchestrator") {
    candidates.push("gemini-pro-orchestrator-carbon");
  }

  for (const candidate of candidates) {
    if (availableModels.some((m) => m.id === candidate)) {
      return candidate;
    }
  }
  return trimmed;
}

export function clampAgyEffortForModel(
  modelId: string,
  preferredEffort?: string,
  cachedModels?: readonly PiModel[] | null
): { modelId: string; effort: AgyEffortLevel | "" } {
  const trimmed = modelId.trim();
  if (!trimmed) {
    return { modelId: DEFAULT_AGY_MODEL_ID, effort: "high" };
  }
  if (isAgyFixedEffortModel(trimmed)) {
    return {
      modelId: cachedModels?.length
        ? resolveAgyOrchestratorAlias(trimmed, cachedModels)
        : trimmed,
      effort: "",
    };
  }
  const suffix = parseAgyModelEffortSuffix(trimmed);
  const baseId = suffix?.baseId || trimmed;

  if (cachedModels && cachedModels.length > 0) {
    const families = groupAgyModelsByFamily(cachedModels);
    const family = families.find(
      (f) => f.baseId === baseId || f.defaultModelId === trimmed
    );
    if (family) {
      const resolvedModelId = resolveAgyFamilyVariant(
        family,
        preferredEffort || suffix?.effort
      );
      const resolvedSuffix = parseAgyModelEffortSuffix(resolvedModelId);
      const resolvedEffort =
        resolvedSuffix?.effort ||
        pickClosestAgyEffort(family.levels, preferredEffort || suffix?.effort);
      return { modelId: resolvedModelId, effort: resolvedEffort };
    }
  }

  const levels = getAgyFallbackEffortLevels(trimmed);
  // Without a verified catalog we cannot assume a sibling model exists.
  // Preserve the exact ID; only clamp the separate effort argument.
  const effort = suffix?.effort || pickClosestAgyEffort(levels, preferredEffort);
  return {
    modelId: trimmed,
    effort,
  };
}

export function pickAgyTitleModel(
  cachedModels: readonly PiModel[] | null | undefined,
  fallbackModelId: string,
  fallbackEffort?: string
): { modelId: string; effort: AgyEffortLevel | "" } {
  if (cachedModels && cachedModels.length > 0) {
    const preferredIds = [
      "gemini-3.8-flash-low",
      "gemini-helium-low",
      "gemini-4-hydrogen-low",
      "gemini-4-carbon-low",
      "gemini-3.8-flash-medium",
      "gemini-helium-medium",
      "gemini-4-hydrogen-medium",
      "gemini-4-carbon-medium",
      "gemini-4-neon-low",
    ];
    for (const candidateId of preferredIds) {
      const hit = cachedModels.find((m) => m.id === candidateId);
      if (hit) {
        return {
          modelId: hit.id,
          effort: parseAgyModelEffortSuffix(hit.id)?.effort || "low",
        };
      }
    }

    if (isAgyFixedEffortModel(fallbackModelId)) {
      const families = groupAgyModelsByFamily(cachedModels);
      const nonFixed = families.find(
        (family) => !isAgyFixedEffortModel(family.defaultModelId)
      );
      if (nonFixed) {
        const resolvedId = resolveAgyFamilyVariant(nonFixed, "low");
        return {
          modelId: resolvedId,
          effort: parseAgyModelEffortSuffix(resolvedId)?.effort || "low",
        };
      }
    }

    return clampAgyEffortForModel(fallbackModelId, "low", cachedModels);
  }

  return clampAgyEffortForModel(fallbackModelId, fallbackEffort || "low", null);
}

export function buildAgyModelMeta(
  modelId: string,
  cachedModels?: readonly PiModel[] | null,
  name?: string
): PiModel {
  const trimmed = modelId.trim();
  if (cachedModels && cachedModels.length > 0) {
    const exact = cachedModels.find((m) => m.id === trimmed);
    if (exact) {
      return {
        ...exact,
        thinkingLevelMap: exact.thinkingLevelMap
          ? { ...exact.thinkingLevelMap }
          : exact.thinkingLevelMap,
      };
    }
  }
  if (isAgyFixedEffortModel(trimmed)) {
    return {
      id: trimmed,
      provider: "antigravity",
      name: name || formatAgyModelDisplayName(trimmed, cachedModels),
      reasoning: false,
      thinkingLevelMap: buildAgyThinkingLevelMap([]),
    };
  }
  const levels = getAgyModelEffortLevels(trimmed, cachedModels);
  return {
    id: trimmed,
    provider: "antigravity",
    name: name || formatAgyModelDisplayName(trimmed, cachedModels),
    reasoning: levels.length > 0,
    thinkingLevelMap: buildAgyThinkingLevelMap(levels),
  };
}

/**
 * Parse `agy models` stdout into PiModel entries, stripping carriage-return
 * spinner frames and deriving each model family's supported effort tiers
 * directly from the published sibling IDs.
 */
export function parseAgyModelsOutput(stdout: string): PiModel[] {
  const rawEntries: Array<{ id: string; name: string }> = [];
  const seenIds = new Set<string>();

  for (const rawLine of stdout.split("\n")) {
    // `agy models` writes spinner updates separated by `\r` before the first
    // model row on the same line; keep only the final overwritten segment.
    const segments = rawLine.replace(/\r$/, "").split("\r");
    const line = (segments[segments.length - 1] || "").trim();
    if (!line || line.startsWith("Fetching") || /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(line)) {
      continue;
    }

    const parts = line.includes("\t") ? line.split(/\t+/) : line.split(/\s{2,}/);
    if (parts.length < 2) continue;
    const id = parts[0].trim();
    const name = parts[1].trim();
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    rawEntries.push({ id, name });
  }

  const familyLevels = new Map<string, Set<AgyEffortLevel>>();
  for (const entry of rawEntries) {
    const suffix = parseAgyModelEffortSuffix(entry.id);
    if (!suffix) continue;
    let set = familyLevels.get(suffix.baseId);
    if (!set) {
      set = new Set<AgyEffortLevel>();
      familyLevels.set(suffix.baseId, set);
    }
    set.add(suffix.effort);
  }

  return rawEntries.map(({ id, name }) => {
    if (isAgyFixedEffortModel(id)) {
      return {
        id,
        provider: "antigravity",
        name,
        reasoning: false,
        thinkingLevelMap: buildAgyThinkingLevelMap([]),
      };
    }
    const suffix = parseAgyModelEffortSuffix(id);
    if (suffix) {
      const levels = AGY_EFFORT_LEVELS.filter((level) =>
        familyLevels.get(suffix.baseId)?.has(level)
      );
      return {
        id,
        provider: "antigravity",
        name,
        reasoning: true,
        thinkingLevelMap: buildAgyThinkingLevelMap(levels),
      };
    }
    return {
      id,
      provider: "antigravity",
      name,
      reasoning: true,
      thinkingLevelMap: buildAgyThinkingLevelMap(["low", "medium", "high"]),
    };
  });
}

const AGY_EFFORT_LABEL_SUFFIX_RE = /\s*\((?:low|medium|high|xhigh|extra|max)\)\s*$/i;

export function readAgyCliOrchestratorDefaults(
  dataDir = AgyAgentClient.getAgyDataDir()
): { planner?: string; executor?: string } {
  try {
    const raw = fs.readFileSync(path.join(dataDir, "settings.json"), "utf8");
    const parsed = JSON.parse(raw) as { orchestrator?: { planner?: unknown; executor?: unknown } };
    const orch = parsed?.orchestrator;
    if (!orch || typeof orch !== "object") return {};
    const planner = typeof orch.planner === "string" ? orch.planner.trim() : "";
    const executor = typeof orch.executor === "string" ? orch.executor.trim() : "";
    return {
      ...(planner ? { planner } : {}),
      ...(executor ? { executor } : {}),
    };
  } catch {
    return {};
  }
}

export function normalizeAgyOrchestratorConfig(
  config?: AgyOrchestratorConfig | null
): AgyOrchestratorConfig {
  if (!config) return {};
  const plannerEffort = config.plannerEffort?.trim().toLowerCase() || "";
  const executorModel = config.executorModel?.trim() || "";
  const executorEffort = config.executorEffort?.trim().toLowerCase() || "";
  const out: AgyOrchestratorConfig = {};
  if (plannerEffort && isAgyEffortLevel(plannerEffort)) {
    out.plannerEffort = plannerEffort;
  }
  if (executorModel) {
    out.executorModel = executorModel;
  }
  if (executorEffort && isAgyEffortLevel(executorEffort)) {
    out.executorEffort = executorEffort;
  }
  return out;
}

/**
 * Resolve the planner model family for an Orchestrator model purely from the
 * live model catalog so newly introduced Orchestrator variants (e.g.
 * `Orchestrator (Xenon)`) work without code updates.
 */
export function resolveAgyOrchestratorPlannerFamily(
  orchestratorModelId: string,
  cachedModels?: readonly PiModel[] | null
): AgyModelFamily | null {
  const trimmed = orchestratorModelId.trim();
  if (!trimmed || !isAgyFixedEffortModel(trimmed) || !cachedModels || cachedModels.length === 0) {
    return null;
  }
  const families = getAgyOrchestratorExecutorFamilies(cachedModels);
  if (families.length === 0) return null;

  const modelEntry = cachedModels.find((m) => m.id.trim() === trimmed);
  const parenMatch = modelEntry?.name?.match(/\(([^)]+)\)/);
  const suffixMatch = trimmed.match(/^gemini-pro-orchestrator-(.+)$/i);
  const rawToken = (parenMatch?.[1] || suffixMatch?.[1] || "").trim().toLowerCase();

  if (rawToken) {
    const exactMatch = families.find((f) => {
      const baseLower = f.baseId.toLowerCase();
      const nameLower = f.name.toLowerCase();
      return baseLower.endsWith(`-${rawToken}`) || baseLower === rawToken || nameLower.includes(rawToken);
    });
    if (exactMatch) return exactMatch;
    const looseMatch = families.find((f) => f.baseId.toLowerCase().includes(rawToken));
    if (looseMatch) return looseMatch;
    if (rawToken === "g1-pro" || rawToken === "g1") {
      const argonOrCarbon = families.find((f) =>
        /argon|carbon/i.test(`${f.baseId} ${f.name}`)
      );
      if (argonOrCarbon) return argonOrCarbon;
    }
    return null;
  }

  // Bare `gemini-pro-orchestrator` maps to Carbon/Argon when present.
  return (
    families.find((f) => /carbon/i.test(`${f.baseId} ${f.name}`)) ||
    families.find((f) => /argon/i.test(`${f.baseId} ${f.name}`)) ||
    null
  );
}

/**
 * Return all non-Orchestrator model families available as Orchestrator executors
 * from the live model catalog.
 */
export function getAgyOrchestratorExecutorFamilies(
  cachedModels?: readonly PiModel[] | null
): AgyModelFamily[] {
  if (!cachedModels || cachedModels.length === 0) return [];
  return groupAgyModelsByFamily(cachedModels).filter(
    (family) => !isAgyFixedEffortModel(family.defaultModelId)
  );
}

/**
 * Build the per-session `--settings` JSON payload for `agy` using concrete
 * model IDs (required by `agy` CLI 1.6.x; display names fail to initialize).
 * Returns `null` when no effective overrides apply.
 */
export function buildAgyOrchestratorSettingsPayload(
  orchestratorModelId: string,
  config?: AgyOrchestratorConfig | null,
  cachedModels?: readonly PiModel[] | null
): AgyOrchestratorSettingsPayload | null {
  if (!isAgyFixedEffortModel(orchestratorModelId)) return null;
  const normalized = normalizeAgyOrchestratorConfig(config);
  const orchestrator: { planner?: string; executor?: string } = {};

  if (normalized.plannerEffort) {
    const plannerFamily = resolveAgyOrchestratorPlannerFamily(orchestratorModelId, cachedModels);
    if (plannerFamily) {
      const plannerId = resolveAgyFamilyVariant(plannerFamily, normalized.plannerEffort);
      if (plannerId) {
        orchestrator.planner = plannerId;
      }
    }
  }

  if (normalized.executorModel) {
    const executorFamilies = getAgyOrchestratorExecutorFamilies(cachedModels);
    if (executorFamilies.length > 0) {
      const target = normalized.executorModel.toLowerCase();
      const targetBase = (parseAgyModelEffortSuffix(normalized.executorModel)?.baseId || normalized.executorModel).toLowerCase();
      const executorFamily = executorFamilies.find(
        (f) =>
          f.baseId.toLowerCase() === target ||
          f.baseId.toLowerCase() === targetBase ||
          f.defaultModelId.toLowerCase() === target ||
          Object.values(f.variants).some((v) => v?.toLowerCase() === target)
      );
      if (executorFamily) {
        const preferredEffort =
          normalized.executorEffort ||
          parseAgyModelEffortSuffix(normalized.executorModel)?.effort;
        const executorId = resolveAgyFamilyVariant(executorFamily, preferredEffort);
        if (executorId) {
          orchestrator.executor = executorId;
        }
      }
    }
  }

  if (!orchestrator.planner && !orchestrator.executor) {
    return null;
  }
  return { orchestrator };
}

function shortAgyEffortLabel(effort: string): string {
  switch (effort.trim().toLowerCase()) {
    case "low":
      return "Low";
    case "medium":
      return "Med";
    case "high":
      return "High";
    case "xhigh":
      return "XHigh";
    case "max":
      return "Max";
    default:
      return effort;
  }
}

function shortAgyFamilyName(nameOrId: string): string {
  const cleaned = stripAgyEffortLabelSuffix(nameOrId)
    .replace(/^(Gemini|Claude|OpenAI)\s+/i, "")
    .replace(/^gemini-(?:\d+(?:\.\d+)?-)?/i, "")
    .replace(/^claude-/i, "")
    .trim();
  if (!cleaned) return nameOrId;
  if (/^[a-z]/.test(cleaned)) {
    return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
  }
  return cleaned;
}

export function formatAgyOrchestratorSummary(
  config: AgyOrchestratorConfig | undefined | null,
  cachedModels: readonly PiModel[] | null | undefined,
  isZh: boolean
): string {
  const normalized = normalizeAgyOrchestratorConfig(config);
  const pShort = normalized.plannerEffort ? shortAgyEffortLabel(normalized.plannerEffort) : "";
  let execLabel = "";
  if (normalized.executorModel) {
    const families = getAgyOrchestratorExecutorFamilies(cachedModels);
    const target = normalized.executorModel.toLowerCase();
    const targetBase = (parseAgyModelEffortSuffix(normalized.executorModel)?.baseId || normalized.executorModel).toLowerCase();
    const family = families.find(
      (f) =>
        f.baseId.toLowerCase() === target ||
        f.baseId.toLowerCase() === targetBase ||
        f.defaultModelId.toLowerCase() === target
    );
    const baseName = shortAgyFamilyName(family?.name || normalized.executorModel);
    const eShort = normalized.executorEffort ? shortAgyEffortLabel(normalized.executorEffort) : "";
    execLabel = eShort ? `${baseName} · ${eShort}` : baseName;
  }

  if (pShort && execLabel) {
    return `P:${pShort} · ${execLabel}`;
  }
  if (execLabel) {
    return execLabel;
  }
  if (pShort) {
    return isZh ? `规划 ${pShort}` : `Plan ${pShort}`;
  }
  return isZh ? "默认" : "Default";
}

export interface AgyModelFamily {
  /** Base family identifier (without `-low`/`-medium`/`-high`/`-xhigh`/`-max`). */
  baseId: string;
  /** Clean display name without the trailing `(Low)`/`(Medium)`/... effort label. */
  name: string;
  /** Default concrete CLI model ID for this family. */
  defaultModelId: string;
  /** Available concrete CLI model IDs keyed by AGY effort level. */
  variants: Partial<Record<AgyEffortLevel, string>>;
  /** Ordered effort levels supported by this family (empty for fixed-budget models). */
  levels: AgyEffortLevel[];
  /** Whether this model family supports user-adjustable effort levels. */
  adjustable: boolean;
}

export function stripAgyEffortLabelSuffix(name: string): string {
  return name.replace(AGY_EFFORT_LABEL_SUFFIX_RE, "").trim();
}

/**
 * Collapse AGY's per-effort model variants (e.g. `gemini-4-neon-low`,
 * `gemini-4-neon-medium`, `gemini-4-neon-high`, `gemini-4-neon-xhigh`) into
 * one selectable model family so Model and Effort can be chosen independently.
 */
export function groupAgyModelsByFamily(models: readonly PiModel[]): AgyModelFamily[] {
  const families: AgyModelFamily[] = [];
  const byBaseId = new Map<string, AgyModelFamily>();

  for (const model of models) {
    const id = model.id.trim();
    if (!id) continue;
    const rawName = (model.name || id).trim();

    if (isAgyFixedEffortModel(id)) {
      if (byBaseId.has(id)) continue;
      const family: AgyModelFamily = {
        baseId: id,
        name: rawName,
        defaultModelId: id,
        variants: {},
        levels: [],
        adjustable: false,
      };
      byBaseId.set(id, family);
      families.push(family);
      continue;
    }

    const suffix = parseAgyModelEffortSuffix(id);
    if (!suffix) {
      if (byBaseId.has(id)) continue;
      const family: AgyModelFamily = {
        baseId: id,
        name: rawName,
        defaultModelId: id,
        variants: {},
        levels: ["low", "medium", "high"],
        adjustable: true,
      };
      byBaseId.set(id, family);
      families.push(family);
      continue;
    }

    let family = byBaseId.get(suffix.baseId);
    if (!family) {
      family = {
        baseId: suffix.baseId,
        name: stripAgyEffortLabelSuffix(rawName) || suffix.baseId,
        defaultModelId: id,
        variants: {},
        levels: [],
        adjustable: true,
      };
      byBaseId.set(suffix.baseId, family);
      families.push(family);
    }
    family.variants[suffix.effort] = id;
    if (!family.levels.includes(suffix.effort)) {
      family.levels = AGY_EFFORT_LEVELS.filter(
        (level) => Boolean(family!.variants[level])
      );
    }
  }

  for (const family of families) {
    if (family.levels.length > 0 && Object.keys(family.variants).length > 0) {
      family.defaultModelId =
        family.variants.medium ||
        family.variants.high ||
        family.variants.low ||
        family.variants[family.levels[0]] ||
        family.defaultModelId;
      family.adjustable = family.levels.length > 1;
    }
  }

  return families;
}

/**
 * Pick the concrete AGY CLI model ID for a family given the user's preferred
 * effort level, clamping gracefully when a family does not offer that tier
 * (for example `xhigh` -> `high` when switching from Neon to Argon).
 */
export function resolveAgyFamilyVariant(
  family: AgyModelFamily,
  preferredEffort?: string
): string {
  const variantKeys = Object.keys(family.variants);
  if (variantKeys.length === 0) return family.defaultModelId;

  const normalized = preferredEffort?.trim().toLowerCase() || "";
  if (isAgyEffortLevel(normalized) && family.variants[normalized]) {
    return family.variants[normalized]!;
  }

  const fallbackOrder: AgyEffortLevel[] =
    normalized === "max"
      ? ["xhigh", "high", "medium", "low"]
      : normalized === "xhigh"
        ? ["high", "medium", "low", "max"]
        : normalized === "low"
          ? ["medium", "high", "xhigh", "max"]
          : normalized === "high"
            ? ["medium", "xhigh", "low", "max"]
            : ["medium", "high", "low", "xhigh", "max"];

  for (const level of fallbackOrder) {
    if (family.variants[level]) return family.variants[level]!;
  }
  return family.defaultModelId;
}

/**
 * Format an AGY model ID for the chat footer without repeating the effort
 * tier (which is displayed in the adjacent Effort control).
 */
export function formatAgyModelDisplayName(
  modelId: string,
  cachedModels?: readonly PiModel[] | null
): string {
  const trimmed = modelId.trim();
  if (!trimmed) return "";
  if (cachedModels && cachedModels.length > 0) {
    const exact = cachedModels.find((m) => m.id === trimmed);
    if (exact?.name) {
      return isAgyFixedEffortModel(trimmed)
        ? exact.name.trim()
        : stripAgyEffortLabelSuffix(exact.name);
    }
    const suffix = parseAgyModelEffortSuffix(trimmed);
    if (suffix) {
      const sibling = cachedModels.find(
        (m) => parseAgyModelEffortSuffix(m.id)?.baseId === suffix.baseId && m.name
      );
      if (sibling?.name) {
        return stripAgyEffortLabelSuffix(sibling.name);
      }
    }
  }

  if (isAgyFixedEffortModel(trimmed)) {
    const lower = trimmed.toLowerCase();
    if (lower === "gemini-pro-orchestrator-neon") return "Orchestrator (Neon)";
    if (lower === "gemini-pro-orchestrator-g1-pro") return "Orchestrator (Argon)";
    if (lower === "gemini-pro-orchestrator-argon") return "Orchestrator (Argon)";
    if (lower === "gemini-pro-orchestrator-carbon") return "Orchestrator (Carbon)";
    if (lower === "gemini-pro-orchestrator") return "Orchestrator";
    return trimmed;
  }

  const baseId = parseAgyModelEffortSuffix(trimmed)?.baseId || trimmed;
  if (/^gpt-oss-120b$/i.test(baseId)) return "GPT-OSS 120B";
  const claudeMatch = baseId.match(/^claude-(opus|sonnet|haiku)-(\d+)-(\d+)(?:-thinking)?$/i);
  if (claudeMatch) {
    const family = claudeMatch[1].charAt(0).toUpperCase() + claudeMatch[1].slice(1).toLowerCase();
    return `Claude ${family} ${claudeMatch[2]}.${claudeMatch[3]}`;
  }
  return baseId
    .split("-")
    .map((part) => {
      if (/^\d+(?:\.\d+)*$/.test(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

export interface ResolveAgySpawnOptions {
  platform?: string;
  pathValue?: string;
  localAppData?: string;
  userProfile?: string;
  homeDir?: string;
  exists?: (candidate: string) => boolean;
}

/**
 * Resolve the agy executable path on Windows and POSIX.
 */
export function resolveAgySpawn(
  userAgyPath?: string,
  options: ResolveAgySpawnOptions = {}
): { cmd: string; scriptArgs: string[] } {
  const p = userAgyPath?.trim() || "agy";
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? fs.existsSync;

  if (platform === "win32") {
    const isCmdOrBat = /\.(cmd|bat)$/i.test(p);
    const hasSeparator = /[\\/]/.test(p);

    if (hasSeparator) {
      if (!isCmdOrBat && exists(p)) return { cmd: p, scriptArgs: [] };
      if (!/\.exe$/i.test(p) && !isCmdOrBat && exists(`${p}.exe`)) {
        return { cmd: `${p}.exe`, scriptArgs: [] };
      }
      if (isCmdOrBat) {
        const exeSibling = p.replace(/\.(cmd|bat)$/i, ".exe");
        if (exists(exeSibling)) return { cmd: exeSibling, scriptArgs: [] };
      }
    }

    const baseName = path.win32.basename(p).replace(/\.(exe|cmd|bat)$/i, "") || "agy";
    const pathValue = options.pathValue ?? process.env.PATH ?? process.env.Path ?? "";
    const pathDirs = pathValue
      .split(path.win32.delimiter)
      .map((dir) => dir.trim().replace(/^"|"$/g, ""))
      .filter(Boolean);
    const localAppData = options.localAppData ?? process.env.LOCALAPPDATA ?? "";
    const userProfile = options.userProfile ?? process.env.USERPROFILE ?? "";

    const winCandidates: string[] = [];
    for (const dir of pathDirs) {
      winCandidates.push(path.win32.join(dir, `${baseName}.exe`));
    }
    if (localAppData) {
      winCandidates.push(path.win32.join(localAppData, "Programs", "agy", `${baseName}.exe`));
    }
    if (userProfile) {
      winCandidates.push(path.win32.join(userProfile, ".local", "bin", `${baseName}.exe`));
    }

    const seenWin = new Set<string>();
    for (const candidate of winCandidates) {
      const key = candidate.toLowerCase();
      if (!candidate || seenWin.has(key)) continue;
      seenWin.add(key);
      if (exists(candidate)) return { cmd: candidate, scriptArgs: [] };
    }

    return {
      cmd: isCmdOrBat ? p.replace(/\.(cmd|bat)$/i, ".exe") : p,
      scriptArgs: [],
    };
  }

  // POSIX (macOS, Linux)
  const homeDir = options.homeDir ?? process.env.HOME;
  let resolvedPosix = p;
  if (resolvedPosix.startsWith("~/") && homeDir) {
    resolvedPosix = path.join(homeDir, resolvedPosix.slice(2));
  }
  if (path.isAbsolute(resolvedPosix)) {
    if (exists(resolvedPosix)) return { cmd: resolvedPosix, scriptArgs: [] };
  }

  const searchDirs = [
    homeDir ? path.join(homeDir, ".local", "bin") : "",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    ...(options.pathValue ?? process.env.PATH ?? "").split(path.delimiter),
    "/usr/bin",
    "/bin",
  ];

  const seen = new Set<string>();
  for (const dir of searchDirs) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    const candidate = path.join(dir, resolvedPosix);
    if (exists(candidate)) {
      return { cmd: candidate, scriptArgs: [] };
    }
  }

  return { cmd: resolvedPosix, scriptArgs: [] };
}

/**
 * AgyAgentClient manages an `agy` CLI sub-process communicating via
 * `--input-format stream-json --output-format stream-json`.
 *
 * It adapts the official stream-json events into Pimate's standard RpcEvent stream,
 * allowing seamless reuse of the Pimate chat UI, markdown rendering, tool call views,
 * and session state management.
 */
export class AgyAgentClient extends EventEmitter {
  readonly engine = "antigravity" as const;

  private static quotaCache: {
    path: string;
    email: string;
    expiresAt: number;
    data: AgyQuotaStatus;
  } | null = null;
  private static quotaRequest: {
    path: string;
    forced: boolean;
    manual: boolean;
    startedAt: number;
    promise: Promise<RpcResponse<AgyQuotaStatus>>;
  } | null = null;
  private static quotaRevision = 0;
  private static modelsCache = new Map<string, PiModel[]>();
  private static modelsCacheExpiresAt = new Map<string, number>();
  private static modelsRequests = new Map<string, Promise<PiModel[]>>();
  private static authStatusCache: {
    path: string;
    expiresAt: number;
    value: { installed: boolean; authenticated: boolean | null; version?: string; error?: string };
  } | null = null;
  private static lastPostTurnQuotaRefreshAt = 0;
  private static postTurnQuotaTimer: ReturnType<typeof setTimeout> | null = null;
  private static conversationsCache: {
    dataDir: string;
    metaSig: string;
    convDirMtime: number;
    brainDirMtime: number;
    summaries: AgyConversationSummary[];
  } | null = null;
  private static autoSwitchHandler: ((info: { fromEmail?: string; toEmail: string; message?: string }) => void) | null = null;
  private static quotaCalibratedListeners = new Set<(data: AgyQuotaStatus) => void>();
  private static cliCalibrationPromise: Promise<void> | null = null;
  private static lastCliCalibrationAttemptAt = 0;
  private static accountMarker?: string;
  private static cacheRevision = 0;
  private processAccountMarker = "";

  private static readAccountMarker(): string {
    return isNodeTestEnvironment() ? "" : readAgyAccountMarker();
  }

  private static syncAccountMarker(): string {
    const next = this.readAccountMarker();
    if (this.accountMarker !== undefined && next !== this.accountMarker) this.invalidateMemoryCaches();
    this.accountMarker = next;
    return next;
  }

  static setAutoSwitchHandler(
    handler: ((info: { fromEmail?: string; toEmail: string; message?: string }) => void) | null
  ): void {
    AgyAgentClient.autoSwitchHandler = handler;
    if (!handler && this.postTurnQuotaTimer) {
      clearTimeout(this.postTurnQuotaTimer);
      this.postTurnQuotaTimer = null;
    }
  }

  static onQuotaCalibrated(listener: (data: AgyQuotaStatus) => void): () => void {
    this.quotaCalibratedListeners.add(listener);
    return () => {
      this.quotaCalibratedListeners.delete(listener);
    };
  }

  private process: ChildProcess | null = null;
  private abortingProcess: ChildProcess | null = null;
  private buffer = "";
  private decoder = new StringDecoder("utf8");
  private destroyed = false;
  private disposeRequested = false;
  private preferenceRevision = 0;
  private abortPromise: Promise<RpcResponse> | null = null;
  private stopRevision = 0;
  private processGeneration = 0;
  private configGeneration = 0;
  private activeProcessConfigGen = 0;
  private startPromise: Promise<void> | null = null;
  // AGY can be called by startup, tab switching, model changes, and history
  // restore at nearly the same time. Serialize lifecycle mutations so a
  // queued destroy cannot invalidate a start that a restore is waiting for.
  private lifecycleTail: Promise<void> = Promise.resolve();

  private options: AgyAgentClientOptions;
  private conversationId: string | null = null;
  private currentModelId: string;
  private currentEffort: string;
  private currentOrchestrator: AgyOrchestratorConfig = {};
  private availableTools: string[] = [];
  private pendingPrompts: PendingAgyPrompt[] = [];
  private activePrompt: ActiveAgyPrompt | null = null;
  private retryablePrompt: RetryableAgyPrompt | null = null;
  private recentTurnStderr = "";
  // Set only by a local abort request; remote error wording is not evidence.
  private stopRequested = false;
  private historyLoadedConversationId: string | null = null;
  private historyLoadedLimit: number | null = null;
  private historyIsPartial = false;
  private historyFileSignature: string | null = null;
  private lastTranscriptTruncated = false;
  private lastTranscriptHasMore = false;
  private lastTranscriptSignature: string | null = null;
  // Keep native snapshots separate from unconfirmed local turns: rereading a
  // stale or temporarily unavailable transcript must never confirm our own
  // in-memory overlay as if it had already persisted.
  private historyNativeMessages: AgyHistoryMessage[] = [];
  private historyOverlayTurns: AgyHistoryOverlayTurn[] = [];
  private activeHistoryTurn: AgyHistoryOverlayTurn | null = null;
  private historyNeedsReload = false;
  private toolCallStates = new Map<string, "active" | "done">();
  private activeTurnBlocks: AgyHistoryBlock[] = [];
  private pendingAccountRestart = false;

  private lastAssistantText = "";
  private lastAssistantThinking = "";
  private isTurnStreaming = false;
  private inputTokens = 0;
  private outputTokens = 0;
  private thinkingTokens = 0;
  private cacheReadTokens = 0;
  private totalTokens = 0;
  private usageKnown = false;
  private usageObservedAt = 0;
  private usageModelId: string | null = null;
  private usageLoadPromise: Promise<void> = Promise.resolve();
  private usageStateRevision = 0;
  private conversationOrigin: "pimate" | "resumed";
  private readonly trackUsage: boolean;

  private historyMessages: AgyHistoryMessage[] = [];

  private initResolve: ((value?: unknown) => void) | null = null;
  private initReject: ((reason?: unknown) => void) | null = null;

  private enqueueLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.lifecycleTail.then(operation, operation);
    this.lifecycleTail = run.then(() => undefined, () => undefined);
    return run;
  }

  constructor(options: AgyAgentClientOptions) {
    super();
    this.options = { ...options };
    this.conversationId = options.conversationId || null;
    this.conversationOrigin = options.conversationId ? "resumed" : "pimate";
    this.currentModelId = options.modelId || DEFAULT_AGY_MODEL_ID;
    this.currentEffort = options.effort || "high";
    this.currentOrchestrator = normalizeAgyOrchestratorConfig(options.orchestrator);
    this.trackUsage = options.trackUsage !== false;
    this.usageLoadPromise = this.trackUsage
      ? this.restorePersistedUsage(this.conversationId)
      : Promise.resolve();
  }

  getConversationId(): string | null {
    return this.conversationId;
  }

  isRunning(): boolean {
    return !this.disposeRequested && this.process !== null && !this.process.killed &&
      this.process.exitCode == null && this.process.signalCode == null;
  }

  private static getTranscriptPath(dataDir: string, conversationId: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(conversationId)) throw new Error("Invalid AGY conversation ID");
    return path.join(
      dataDir,
      "brain",
      conversationId,
      ".system_generated",
      "logs",
      "transcript.jsonl"
    );
  }

  private static readTranscriptTail(
    transcriptPath: string,
    maxMessages: number
  ): { raw: string; truncated: boolean; signature: string | null } {
    const useTail = maxMessages > 0;
    try {
      const stat = fs.statSync(transcriptPath);
      const size = stat.size;
      const signature = `${stat.mtimeMs}:${size}`;
      if (!useTail || size <= AGY_HISTORY_TAIL_BYTES) {
        return {
          raw: fs.readFileSync(transcriptPath, "utf-8"),
          truncated: false,
          signature,
        };
      }

      const length = Math.min(size, AGY_HISTORY_TAIL_BYTES);
      const offset = Math.max(0, size - length);
      const buffer = Buffer.alloc(length);
      const fd = fs.openSync(transcriptPath, "r");
      try {
        const bytesRead = fs.readSync(fd, buffer, 0, length, offset);
        let raw = buffer.subarray(0, bytesRead).toString("utf-8");
        // The first record is normally cut in half when reading a tail. Drop
        // it so every remaining line remains valid JSONL.
        if (offset > 0) {
          const firstNewline = raw.indexOf("\n");
          raw = firstNewline >= 0 ? raw.slice(firstNewline + 1) : "";
        }
        return { raw, truncated: true, signature };
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return { raw: "", truncated: false, signature: null };
    }
  }

  public static readTranscriptSnapshot(
    conversationId: string,
    maxMessages = DEFAULT_AGY_HISTORY_MESSAGES,
    dataDir = AgyAgentClient.getAgyDataDir()
  ): {
    messages: AgyHistoryMessage[];
    truncated: boolean;
    hasMore: boolean;
    signature: string | null;
  } {
    const id = conversationId?.trim();
    if (!id) {
      return { messages: [], truncated: false, hasMore: false, signature: null };
    }
    try {
      const transcriptPath = AgyAgentClient.getTranscriptPath(dataDir, id);
      if (!fs.existsSync(transcriptPath)) {
        return { messages: [], truncated: false, hasMore: false, signature: null };
      }
      const { raw, truncated, signature } = AgyAgentClient.readTranscriptTail(
        transcriptPath,
        maxMessages
      );
      const parseLine = AgyAgentClient.createTranscriptLineParser();
      const messages: AgyHistoryMessage[] = [];
      for (const line of raw.split("\n")) {
        const message = parseLine(line);
        if (message) messages.push(message);
      }
      const hasMore = maxMessages > 0 && (truncated || messages.length > maxMessages);
      return {
        messages: maxMessages > 0 ? messages.slice(-maxMessages) : messages,
        truncated,
        hasMore,
        signature,
      };
    } catch {
      return { messages: [], truncated: false, hasMore: false, signature: null };
    }
  }

  private static createTranscriptLineParser(): (line: string) => AgyHistoryMessage | undefined {
    let messageCount = 0;
    const emit = (message: AgyHistoryMessage): AgyHistoryMessage => {
    messageCount++;
    return message;
    };
    const pendingToolCalls: Array<{
      id: string;
      name: string;
      arguments: Record<string, unknown>;
    }> = [];
    const parseToolArguments = (argRaw: unknown): Record<string, unknown> => {
      if (argRaw && typeof argRaw === "object" && !Array.isArray(argRaw)) {
        return argRaw as Record<string, unknown>;
      }
      if (typeof argRaw === "string") {
        try {
          const parsed = JSON.parse(argRaw);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          // Keep an opaque string argument readable in the restored tool row.
        }
        return { command: argRaw };
      }
      return {};
    };

    return (line: string): AgyHistoryMessage | undefined => {
      if (
        !line.includes("USER_INPUT") &&
        !line.includes("PLANNER_RESPONSE") &&
        !line.includes("ERROR_MESSAGE") &&
        (pendingToolCalls.length === 0 || !line.includes("GENERIC"))
      ) {
        return;
      }
      try {
        const entry = JSON.parse(line);
        if (entry.type === "USER_INPUT" && entry.content) {
          pendingToolCalls.length = 0;
          const text = normalizeAgyUserText(String(entry.content));
          return emit({
            role: "user",
            content: [{ type: "text", text }],
          });
        } else if (entry.type === "PLANNER_RESPONSE") {
          // A planner response can contain assistant text, thinking, tool
          // calls, or a combination. Keep all of those in restored history.
          pendingToolCalls.length = 0;
          const blocks: AgyHistoryBlock[] = [];
          if (typeof entry.thinking === "string" && entry.thinking.trim()) {
            blocks.push({ type: "thinking", thinking: entry.thinking });
          }
          if (typeof entry.content === "string" && entry.content.trim()) {
            blocks.push({ type: "text", text: entry.content });
          }
          if (Array.isArray(entry.tool_calls)) {
            for (const [index, toolCall] of entry.tool_calls.entries()) {
              const name = String(toolCall?.name || toolCall?.tool_name || "tool");
              const toolId = `agy-history-tool-${entry.step_index ?? messageCount}-${index}`;
              const argumentsValue = parseToolArguments(toolCall?.args ?? toolCall?.arguments);
              blocks.push({
                type: "toolCall",
                id: toolId,
                name,
                arguments: argumentsValue,
              });
              pendingToolCalls.push({ id: toolId, name, arguments: argumentsValue });
            }
          }
          if (blocks.length > 0) {
            return emit({ role: "assistant", content: blocks });
          }
        } else if (
          entry.type === "ERROR_MESSAGE" &&
          typeof entry.error === "string" &&
          entry.error.trim()
        ) {
          pendingToolCalls.length = 0;
          return emit({
            role: "assistant",
            content: [{ type: "text", text: `⚠️ ${sanitizeAgyDiagnostic(entry.error.trim())}` }],
          });
        } else if (
          entry.type === "GENERIC" &&
          typeof entry.content === "string" &&
          pendingToolCalls.length > 0
        ) {
          const toolCall = pendingToolCalls.shift();
          if (toolCall) {
            return emit({
              role: "toolResult",
              toolName: toolCall.name,
              toolCallId: toolCall.id,
              content: entry.content,
              isError: entry.status === "ERROR",
              details: toolCall.arguments,
            });
          }
        }
      } catch {}
    };
  }

  async getOlderHistoryPage(shown: number, limit: number, before?: number): Promise<{
    messages: AgyHistoryMessage[];
    before: number;
    total: number;
  }> {
    if (!this.conversationId) return { messages: [], before: 0, total: shown };
    // The merged baseline may contain unflushed local turns. Paging it by
    // display position avoids counting those rows as native transcript lines.
    if (this.historyLoadedConversationId === this.conversationId && this.historyLoadedLimit === 0) {
      const end = before ?? Math.max(0, this.historyMessages.length - shown);
      const start = limit > 0 ? Math.max(0, end - limit) : 0;
      return { messages: this.historyMessages.slice(start, end), before: start, total: end + shown };
    }
    const file = AgyAgentClient.getTranscriptPath(this.getAgyDataDir(), this.conversationId);
    const stat = await fs.promises.stat(file);
    const renderedSize = Number(this.historyFileSignature?.split(":").at(-1));
    const scanSize = Number.isSafeInteger(renderedSize) && renderedSize > 0 ? renderedSize : stat.size;
    if (scanSize > stat.size) throw new Error("AGY history changed while reading earlier messages");
    if (!scanSize) return { messages: [], before: 0, total: shown };

    const scan = async (visit: (message: AgyHistoryMessage, index: number) => boolean) => {
      const stream = fs.createReadStream(file, { end: scanSize - 1, encoding: "utf8" });
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      const parseLine = AgyAgentClient.createTranscriptLineParser();
      let count = 0;
      try {
        for await (const line of lines) {
          const message = parseLine(line);
          if (message && !visit(message, count++)) break;
        }
        return count;
      } finally {
        lines.close();
        stream.destroy();
      }
    };

    if (before === undefined) before = Math.max(0, await scan(() => true) - shown);

    const end = before;
    const start = limit > 0 ? Math.max(0, end - limit) : 0;
    const messages: AgyHistoryMessage[] = [];
    if (end > start) {
      const visited = await scan((message, index) => {
        if (index >= end) return false;
        if (index >= start) messages.push(message);
        return true;
      });
      if (visited < end) throw new Error("AGY history changed while reading earlier messages");
    }
    const current = await fs.promises.stat(file);
    if (current.ino !== stat.ino || current.size < stat.size) {
      throw new Error("AGY history changed while reading earlier messages");
    }
    return { messages, before: start, total: end + shown };
  }

  private loadTranscriptHistory(maxMessages = DEFAULT_AGY_HISTORY_MESSAGES): AgyHistoryMessage[] {
    if (!this.conversationId) return [];
    const snapshot = AgyAgentClient.readTranscriptSnapshot(
      this.conversationId,
      maxMessages,
      this.getAgyDataDir()
    );
    this.lastTranscriptTruncated = snapshot.truncated;
    this.lastTranscriptHasMore = snapshot.hasMore;
    this.lastTranscriptSignature = snapshot.signature;
    return snapshot.messages;
  }

  private ensureHistoryLoaded(maxMessages = DEFAULT_AGY_HISTORY_MESSAGES): void {
    const requestedLimit = Math.max(0, Math.floor(maxMessages));
    const alreadyLoaded =
      this.historyLoadedConversationId === this.conversationId &&
      this.historyLoadedLimit !== null &&
      (this.historyLoadedLimit === 0 || (requestedLimit > 0 && this.historyLoadedLimit >= requestedLimit)) &&
      !this.historyNeedsReload;
    if (!this.conversationId || alreadyLoaded) {
      return;
    }
    this.lastTranscriptTruncated = false;
    this.lastTranscriptHasMore = false;
    this.lastTranscriptSignature = null;
    // Turn ordinals require a complete native baseline. Limited UI callers
    // still receive a tail below, but cannot match a new "OK" to an old one.
    const readLimit = this.historyOverlayTurns.length ? 0 : requestedLimit;
    const persistedMessages = this.loadTranscriptHistory(readLimit);
    if (persistedMessages.length > 0) this.historyNativeMessages = persistedMessages;
    const merged = mergeAgyHistory(this.historyNativeMessages, this.historyOverlayTurns);
    this.historyOverlayTurns = merged.pendingTurns;
    this.historyMessages = merged.messages;
    const isComplete =
      readLimit === 0 ||
      (persistedMessages.length > 0 &&
        !this.lastTranscriptTruncated &&
        !this.lastTranscriptHasMore &&
        (this.lastTranscriptSignature !== null || persistedMessages.length < requestedLimit));
    this.historyLoadedConversationId = this.conversationId;
    this.historyLoadedLimit = isComplete ? 0 : requestedLimit;
    this.historyIsPartial = !isComplete && (this.lastTranscriptTruncated ||
      this.lastTranscriptHasMore || persistedMessages.length >= requestedLimit);
    if (this.lastTranscriptSignature) {
      this.historyFileSignature = this.lastTranscriptSignature;
    }
    this.historyNeedsReload = false;
  }

  private buildAssistantHistoryBlocks(
    text: string,
    thinking = this.lastAssistantThinking
  ): AgyHistoryBlock[] {
    if (this.activeTurnBlocks.length > 0) {
      const blocks: AgyHistoryBlock[] = this.activeTurnBlocks.map((block) =>
        block.type === "toolCall"
          ? { ...block, arguments: { ...block.arguments } }
          : { ...block }
      );
      const streamedText = blocks
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("");
      if (!streamedText && text) {
        blocks.push({ type: "text", text });
      } else if (text && streamedText && !streamedText.endsWith(text) && text.startsWith(streamedText)) {
        const trailing = text.slice(streamedText.length);
        const lastBlock = blocks[blocks.length - 1];
        if (lastBlock && lastBlock.type === "text") {
          lastBlock.text += trailing;
        } else {
          blocks.push({ type: "text", text: trailing });
        }
      }
      return blocks;
    }
    const blocks: AgyHistoryBlock[] = [];
    if (thinking) blocks.push({ type: "thinking", thinking });
    if (text) blocks.push({ type: "text", text });
    return blocks;
  }

  /**
   * Keep both successful and failed replies beside their originating input
   * until AGY has flushed that turn. This never marks a failed turn successful.
   */
  private rememberAssistantHistory(text: string, thinking = this.lastAssistantThinking): void {
    const blocks = this.buildAssistantHistoryBlocks(text, thinking);
    const turn = this.activeHistoryTurn;
    if (!turn) return;
    turn.completed = true;
    if (blocks.length === 0) return;
    const message: AgyHistoryMessage = { role: "assistant", content: blocks };
    if (turn.assistant) {
      const index = this.historyMessages.indexOf(turn.assistant);
      if (index >= 0) this.historyMessages[index] = message;
    } else this.historyMessages.push(message);
    turn.assistant = message;
    this.historyNeedsReload = true;
  }

  private discardUnsentHistoryTurn(): void {
    const turn = this.activeHistoryTurn;
    if (!turn) return;
    this.historyMessages = this.historyMessages.filter(message => message !== turn.user);
    this.historyOverlayTurns = this.historyOverlayTurns.filter(overlay => overlay !== turn);
    this.activeHistoryTurn = null;
  }

  private emitQueueUpdate(): void {
    this.emit("event", {
      type: "queue_update",
      steering: this.pendingPrompts
        .filter((prompt) => prompt.kind === "steering")
        .map((prompt) => prompt.message),
      followUp: this.pendingPrompts
        .filter((prompt) => prompt.kind === "followUp")
        .map((prompt) => prompt.message),
    });
  }

  private invalidateProcess(child: ChildProcess): void {
    if (this.process !== child) return;
    this.process = null;
    this.processGeneration++;
    this.buffer = "";
    this.decoder = new StringDecoder("utf8");
    this.isTurnStreaming = false;
    this.toolCallStates.clear();
    this.activeTurnBlocks = [];
    this.pendingAccountRestart = false;
  }

  private async terminateChild(
    child: ChildProcess,
    signal: NodeJS.Signals = "SIGTERM"
  ): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;

    await new Promise<void>((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(forceKillTimer);
        child.removeListener("close", finish);
        resolve();
      };
      const forceKillTimer = setTimeout(() => {
        try {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
          }
        } catch {
          // The process may have exited between the status check and kill.
        }
        finish();
      }, 1_000);

      child.once("close", finish);
      try {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill(signal);
        } else {
          finish();
        }
      } catch {
        finish();
      }
    });
  }

  private getModelsCacheKey(): string {
    const resolved = resolveAgySpawn(this.options.agyPath);
    return [resolved.cmd, ...resolved.scriptArgs].join("\u0000");
  }

  private buildModelMeta(modelId: string): PiModel {
    const cached = AgyAgentClient.modelsCache.get(this.getModelsCacheKey());
    return buildAgyModelMeta(modelId, cached);
  }

  private pickFallbackAgyFamily(families: readonly AgyModelFamily[]): AgyModelFamily | undefined {
    const preferredBases = [
      DEFAULT_AGY_MODEL_BASE_ID,
      "gemini-4-carbon",
      "gemini-4-neon",
    ];
    for (const baseId of preferredBases) {
      const hit = families.find((f) => f.baseId === baseId);
      if (hit) return hit;
    }
    return families.find((f) => !isAgyFixedEffortModel(f.defaultModelId)) || families[0];
  }

  private async resolveLaunchSelection(): Promise<{
    modelId: string;
    effortArg?: string;
    effectiveEffort: string;
  }> {
    const modelId = this.currentModelId;
    const rawEffort = this.currentEffort?.trim().toLowerCase() || "";
    const effort = isAgyEffortLevel(rawEffort) ? rawEffort : "";
    const cacheKey = this.getModelsCacheKey();
    const cached = AgyAgentClient.modelsCache.get(cacheKey);
    const cachedExpiresAt = AgyAgentClient.modelsCacheExpiresAt.get(cacheKey) || 0;
    const getCatalog = async (): Promise<PiModel[]> => {
      if (cached && cached.length > 0 && cachedExpiresAt > Date.now()) {
        return cached;
      }
      return AgyAgentClient.getAvailableModels(this.options.agyPath);
    };

    const resolveFallbackFromCatalog = (
      availableModels: readonly PiModel[],
      desiredEffort?: string
    ): { modelId: string; effectiveEffort: string } | null => {
      const families = groupAgyModelsByFamily(availableModels);
      const fallbackFamily = this.pickFallbackAgyFamily(families);
      if (!fallbackFamily) return null;
      const resolvedId = resolveAgyFamilyVariant(fallbackFamily, desiredEffort);
      if (isAgyFixedEffortModel(resolvedId)) {
        return { modelId: resolvedId, effectiveEffort: "" };
      }
      const resolvedSuffix = parseAgyModelEffortSuffix(resolvedId);
      const resolvedEffort =
        resolvedSuffix?.effort ||
        pickClosestAgyEffort(fallbackFamily.levels, desiredEffort);
      return { modelId: resolvedId, effectiveEffort: resolvedEffort };
    };

    // Orchestrator models have a fixed reasoning budget and reject --effort.
    if (isAgyFixedEffortModel(modelId)) {
      const availableModels = await getCatalog();
      if (availableModels.length > 0) {
        const resolvedModelId = resolveAgyOrchestratorAlias(modelId, availableModels);
        if (availableModels.some((m) => m.id === resolvedModelId)) {
          return { modelId: resolvedModelId, effectiveEffort: "" };
        }
        const fallback = resolveFallbackFromCatalog(availableModels, effort);
        if (fallback) {
          console.warn(
            `[agy] Model ${modelId} is not available for the current account; falling back to ${fallback.modelId}`
          );
          return fallback;
        }
      }
      return { modelId, effectiveEffort: "" };
    }

    const suffix = parseAgyModelEffortSuffix(modelId);

    // Models without an effort suffix accept --effort directly.
    if (!suffix) {
      const safeEffort = pickClosestAgyEffort(getAgyModelEffortLevels(modelId, cached), effort);
      return {
        modelId,
        effortArg: effort ? safeEffort || undefined : undefined,
        effectiveEffort: effort ? safeEffort : "",
      };
    }

    const encodedEffort = suffix.effort;
    const desiredEffort = effort || encodedEffort;
    const candidateModelId = `${suffix.baseId}-${desiredEffort}`;
    const availableModels = await getCatalog();
    if (availableModels.length === 0) {
      // Without a verified catalog we cannot fabricate model IDs.
      return { modelId, effectiveEffort: encodedEffort };
    }

    if (availableModels.some((model) => model.id === candidateModelId)) {
      return { modelId: candidateModelId, effectiveEffort: desiredEffort };
    }

    const families = groupAgyModelsByFamily(availableModels);
    const matchingFamily = families.find((f) => f.baseId === suffix.baseId);
    if (matchingFamily) {
      const resolvedId = resolveAgyFamilyVariant(matchingFamily, desiredEffort);
      const resolvedEffort =
        parseAgyModelEffortSuffix(resolvedId)?.effort ||
        pickClosestAgyEffort(matchingFamily.levels, desiredEffort);
      console.warn(
        `[agy] Model ${candidateModelId} is not available; using ${resolvedId} (${resolvedEffort} effort)`
      );
      return { modelId: resolvedId, effectiveEffort: resolvedEffort };
    }

    const fallback = resolveFallbackFromCatalog(availableModels, desiredEffort);
    if (fallback) {
      console.warn(
        `[agy] Model ${modelId} is not available in the active AGY catalog; falling back to ${fallback.modelId}`
      );
      return fallback;
    }

    return { modelId, effectiveEffort: encodedEffort };
  }

  private getAgyDataDir(): string {
    return AgyAgentClient.getAgyDataDir();
  }

  private resetHistoryCache(): void {
    this.lastAssistantText = "";
    this.lastAssistantThinking = "";
    this.activeTurnBlocks = [];
    this.retryablePrompt = null;
    this.historyMessages = [];
    this.historyNativeMessages = [];
    this.historyOverlayTurns = [];
    this.activeHistoryTurn = null;
    this.historyLoadedConversationId = null;
    this.historyLoadedLimit = null;
    this.historyIsPartial = false;
    this.historyFileSignature = null;
    this.historyNeedsReload = false;
  }

  /**
   * Force the next history read to consult AGY's native transcript again.
   * Pimate keeps AGY clients alive per tab, so a plain tab switch otherwise
   * reuses an in-memory snapshot that may predate the latest stream result.
   */
  public invalidateHistoryCache(): void {
    this.historyLoadedConversationId = null;
    this.historyLoadedLimit = null;
    this.historyIsPartial = false;
    this.historyFileSignature = null;
    this.historyNeedsReload = true;
  }

  /**
   * Check whether the backing transcript file has changed since the last load.
   * Returns true and invalidates the cache if a reload is needed; returns false
   * when the in-memory snapshot is already up to date.
   */
  public invalidateHistoryCacheIfStale(): boolean {
    if (
      !this.conversationId ||
      this.historyLoadedConversationId !== this.conversationId ||
      this.historyNeedsReload ||
      this.historyOverlayTurns.length > 0 ||
      !this.historyFileSignature
    ) {
      this.historyNeedsReload = true;
      return true;
    }
    try {
      const transcriptPath = AgyAgentClient.getTranscriptPath(
        this.getAgyDataDir(),
        this.conversationId
      );
      const stat = fs.statSync(transcriptPath);
      const signature = `${stat.mtimeMs}:${stat.size}`;
      if (signature === this.historyFileSignature) {
        return false;
      }
    } catch {
      // Missing or unreadable file: fall through and mark stale.
    }
    this.historyNeedsReload = true;
    return true;
  }

  /**
   * Seed the client's history baseline from an already-read transcript snapshot
   * (for example, a cold-start or resume preview) so subsequent staleness checks
   * and pagination calls avoid re-parsing the same tail.
   */
  public primeHistorySnapshot(
    conversationId: string,
    snapshot: {
      messages: AgyHistoryMessage[];
      truncated: boolean;
      hasMore: boolean;
      signature: string | null;
    },
    requestedLimit: number
  ): void {
    const limit = Math.max(0, Math.floor(requestedLimit));
    if (
      !conversationId ||
      this.conversationId !== conversationId ||
      this.historyOverlayTurns.length > 0 ||
      !snapshot.signature
    ) {
      return;
    }
    this.historyNativeMessages = [...snapshot.messages];
    this.historyMessages = [...snapshot.messages];
    this.lastTranscriptTruncated = snapshot.truncated;
    this.lastTranscriptHasMore = snapshot.hasMore;
    this.lastTranscriptSignature = snapshot.signature;
    this.historyLoadedConversationId = conversationId;
    const isComplete = !snapshot.truncated && !snapshot.hasMore;
    this.historyLoadedLimit = isComplete ? 0 : limit;
    this.historyIsPartial = !isComplete;
    this.historyFileSignature = snapshot.signature;
    this.historyNeedsReload = false;
  }

  private resetUsageState(): void {
    this.usageStateRevision++;
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.thinkingTokens = 0;
    this.cacheReadTokens = 0;
    this.totalTokens = 0;
    this.usageKnown = false;
    this.usageObservedAt = 0;
    this.usageModelId = null;
  }

  private async restorePersistedUsage(conversationId: string | null): Promise<void> {
    if (!this.trackUsage) return;
    this.resetUsageState();
    if (!conversationId) return;
    const loadRevision = this.usageStateRevision;
    try {
      const snapshot = await AgyUsageStore.getLatest(conversationId);
      if (
        !snapshot ||
        this.conversationId !== conversationId ||
        this.usageStateRevision !== loadRevision
      ) return;
      this.inputTokens = snapshot.cumulative.input;
      this.outputTokens = snapshot.cumulative.output;
      this.thinkingTokens = snapshot.cumulative.thinking;
      this.cacheReadTokens = snapshot.cumulative.cacheRead;
      this.totalTokens = snapshot.cumulative.total;
      this.usageKnown = true;
      this.usageObservedAt = snapshot.observedAt;
      this.usageModelId = snapshot.model || null;
      this.usageStateRevision++;
    } catch {
      // Usage history is optional and must never prevent a conversation from
      // starting or being restored.
    }
  }

  private persistUsageSnapshot(numTurns: unknown): void {
    if (!this.trackUsage || !this.conversationId || !this.usageKnown) return;
    AgyUsageStore.record({
      conversationId: this.conversationId,
      cwd: this.options.cwd || process.cwd(),
      model: this.currentModelId || "unknown",
      observedAt: Date.now(),
      numTurns:
        typeof numTurns === "number" && Number.isFinite(numTurns)
          ? numTurns
          : undefined,
      origin: this.conversationOrigin,
      cumulative: {
        input: this.inputTokens,
        output: this.outputTokens,
        thinking: this.thinkingTokens,
        cacheRead: this.cacheReadTokens,
        total: this.totalTokens,
      },
    });
    this.schedulePostTurnQuotaRefresh();
  }

  private schedulePostTurnQuotaRefresh(): void {
    const handler = AgyAgentClient.autoSwitchHandler;
    if (!handler || isNodeTestEnvironment()) return;
    const marker = this.processAccountMarker;
    const current = () => handler === AgyAgentClient.autoSwitchHandler &&
      marker === AgyAgentClient.syncAccountMarker();
    const now = Date.now();
    if (now - AgyAgentClient.lastPostTurnQuotaRefreshAt < 20_000) return;
    if (AgyAgentClient.postTurnQuotaTimer) clearTimeout(AgyAgentClient.postTurnQuotaTimer);
    const agyPath = this.options.agyPath;
    const timer = setTimeout(() => {
      AgyAgentClient.postTurnQuotaTimer = null;
      AgyAgentClient.lastPostTurnQuotaRefreshAt = Date.now();
      void (async () => {
        try {
          if (!current()) return;
          const quota = await AgyAgentClient.getQuotaStatus(agyPath, { force: true });
          if (!quota.success || !current()) return;
          const sw = await evaluateAgyAutoSwitch({}, current);
          if (sw.switched && sw.toEmail && handler === AgyAgentClient.autoSwitchHandler) {
            AgyAgentClient.clearModelsCache();
            AgyAgentClient.autoSwitchHandler?.({
              fromEmail: sw.fromEmail,
              toEmail: sw.toEmail,
              message: sw.message,
            });
          }
        } catch {
          /* background post-turn sync is best-effort */
        }
      })();
    }, 1500);
    timer.unref?.();
    AgyAgentClient.postTurnQuotaTimer = timer;
  }

  /**
   * Record one prompt accepted by Pimate. This deliberately does not depend
   * on AGY returning usage data, so failed/usage-less turns still have an
   * accurate request count from the point this ledger was introduced.
   */
  private persistRequestRecord(): void {
    if (!this.trackUsage || !this.conversationId) return;
    AgyRequestStore.record({
      conversationId: this.conversationId,
      model: this.currentModelId || "unknown",
      observedAt: Date.now(),
    });
  }

  /**
   * Launch `agy` process in stream-json mode and wait for the "init" event.
   */
  async start(): Promise<void> {
    return this.enqueueLifecycle(() => this.startInternal());
  }

  private async startInternal(): Promise<void> {
    if (this.destroyed || this.disposeRequested) throw new Error("Client destroyed");
    if (this.startPromise) return this.startPromise;
    const marker = AgyAgentClient.syncAccountMarker();
    if (this.isRunning() && this.activeProcessConfigGen === this.configGeneration &&
        this.processAccountMarker === marker) return;

    const startPromise = this.startCurrentConfiguration();
    this.startPromise = startPromise;
    try {
      await startPromise;
    } finally {
      if (this.startPromise === startPromise) this.startPromise = null;
    }
  }

  private async startCurrentConfiguration(): Promise<void> {
    // A preference click may supersede a catalog lookup or a child waiting
    // for init. Never resolve start() until the final configuration is ready.
    for (;;) {
      if (this.destroyed || this.disposeRequested) throw new Error("Client destroyed");
      if (this.isTurnStreaming || this.abortingProcess) throw new Error("Antigravity is busy");
      if (this.process) await this.closeIdleChild();
      const generation = this.configGeneration;
      this.processAccountMarker = AgyAgentClient.syncAccountMarker();
      try {
        await this.startProcess();
      } catch (err) {
        if (generation === this.configGeneration || this.disposeRequested) throw err;
        continue;
      }
      if (this.destroyed || this.disposeRequested) throw new Error("Client destroyed");
      if (generation !== this.configGeneration || this.processAccountMarker !== AgyAgentClient.syncAccountMarker()) continue;
      if (!this.isRunning()) throw new Error("Antigravity exited during initialization");
      return;
    }
  }

  private async startProcess(): Promise<void> {
    if (this.destroyed || this.disposeRequested) throw new Error("Client destroyed");
    const launchConfigGen = this.configGeneration;
    const launchSelection = await this.resolveLaunchSelection();
    if (this.destroyed || this.disposeRequested) throw new Error("Client destroyed");
    if (this.configGeneration !== launchConfigGen) return;
    this.currentModelId = launchSelection.modelId;
    this.currentEffort = launchSelection.effectiveEffort;
    this.activeProcessConfigGen = launchConfigGen;

    const resolved = resolveAgySpawn(this.options.agyPath);
    const args: string[] = [
      ...resolved.scriptArgs,
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--print-timeout", AGY_PRINT_TIMEOUT,
    ];

    // `cwd` controls the child process directory, but AGY's workspace and
    // permission context is established separately. Register the active
    // Obsidian Vault explicitly so AGY resolves files/searches against the
    // same workspace that Pimate is displaying.
    const workspacePath = this.options.workspacePath?.trim();
    if (workspacePath) {
      const resolvedWorkspacePath = path.resolve(workspacePath);
      try {
        if (fs.statSync(resolvedWorkspacePath).isDirectory()) {
          args.push("--add-dir", resolvedWorkspacePath);
        }
      } catch {
        // A non-filesystem Obsidian adapter may not expose a local directory.
        // Keep the existing cwd behavior and let AGY report any real error.
      }
    }

    if (this.options.dangerouslySkipPermissions === true) {
      args.push("--dangerously-skip-permissions");
    }

    // A suffix such as `-high` is part of the model ID. When present, the
    // matching effort is encoded in that ID and must not be passed again.
    if (this.currentModelId) {
      args.push("--model", this.currentModelId);
    }
    if (launchSelection.effortArg) {
      args.push("--effort", launchSelection.effortArg);
    }
    if (isAgyFixedEffortModel(this.currentModelId)) {
      const cachedModels = AgyAgentClient.modelsCache.get(this.getModelsCacheKey());
      const settingsPayload = buildAgyOrchestratorSettingsPayload(
        this.currentModelId,
        this.currentOrchestrator,
        cachedModels
      );
      if (settingsPayload) {
        args.push("--settings", JSON.stringify(settingsPayload));
      }
    }
    if (this.conversationId) {
      args.push("--conversation", this.conversationId);
    }

    this.destroyed = false;

    const homeDir = process.env.HOME || "";
    const customPath = [
      path.join(homeDir, ".local", "bin"),
      "/opt/homebrew/bin",
      "/usr/local/bin",
      process.env.PATH || "",
    ].filter(Boolean).join(path.delimiter);

    const spawnOptions: SpawnOptions = {
      cwd: this.options.cwd || process.cwd(),
      env: {
        ...process.env,
        PATH: customPath,
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    };

    return new Promise((resolve, reject) => {
      let settled = false;
      let initTimeout: ReturnType<typeof setTimeout> | null = null;
      let launching: ChildProcess | undefined;
      const settle = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (initTimeout) {
          clearTimeout(initTimeout);
          initTimeout = null;
        }
        this.initResolve = null;
        this.initReject = null;
        if (err) {
          if (launching && this.process === launching) {
            this.invalidateProcess(launching);
            void this.terminateChild(launching);
          }
          reject(err);
        } else resolve();
      };

      try {
        const child = spawn(resolved.cmd, args, spawnOptions);
        launching = child;
        this.process = child;
        const generation = ++this.processGeneration;
        this.buffer = "";
        this.decoder = new StringDecoder("utf8");

        // Wait up to 20s for the init event
        initTimeout = setTimeout(() => {
          if (!settled) {
            settle(new Error("Timeout waiting for agy init event"));
          }
        }, 20_000);

        this.initResolve = () => {
          settle();
        };
        this.initReject = (err: unknown) => {
          settle(err instanceof Error ? err : new Error(String(err)));
        };

        child.stdout!.on("data", (chunk: Buffer) => {
          if (this.process !== child || this.processGeneration !== generation) return;
          this.handleData(chunk);
        });

        child.stderr!.on("data", (chunk: Buffer) => {
          if (this.process !== child || this.processGeneration !== generation) return;
          const stderr = chunk.toString();
          this.recordTurnStderr(stderr);
          console.warn("[agy stderr]", sanitizeAgyDiagnostic(stderr));
        });

        const onFailure = (err: Error) => {
          if (this.process !== child || this.processGeneration !== generation) return;
          if (!settled) return settle(err);
          if (this.abortingProcess === child || this.destroyed || this.disposeRequested) return;
          // Invalidate before a later prompt can reuse a broken pipe. Keep
          // partial output and usage for exactly one terminal event.
          if (this.isTurnStreaming) this.finishActiveTurnWithError("AGY process error: " + err.message);
          this.invalidateProcess(child);
          void this.terminateChild(child);
          if (this.listenerCount("error")) this.emit("error", err);
          this.emit("close");
        };
        child.stdin!.on("error", onFailure);
        child.stdout!.on("error", onFailure);
        child.stderr!.on("error", onFailure);
        child.on("error", onFailure);

        child.on("close", (code, signal) => {
          if (this.process !== child || this.processGeneration !== generation) return;
          console.log(`[agy] Process closed with code ${code}`);
          // AGY can close stdout immediately after a complete result object
          // without the trailing newline. Consume it before deciding failure.
          const tail = this.decoder.end();
          if (this.buffer || tail) this.handleData(Buffer.from(tail + "\n"));
          if (this.process !== child || this.processGeneration !== generation) return;
          const wasRunningTurn = this.isTurnStreaming;
          const wasExpectedAbort = this.abortingProcess === child;
          if (wasExpectedAbort) this.abortingProcess = null;
          this.process = null;

          if (!settled) {
            this.isTurnStreaming = false;
            this.pendingPrompts = [];
            this.toolCallStates.clear();
            this.emitQueueUpdate();
            settle(new Error(`agy exited with code ${code} before initialization`));
          } else {
            if (wasRunningTurn) {
              this.finishActiveTurnWithError(
                wasExpectedAbort
                  ? "Operation aborted by user"
                  : `Process exited with code ${code}${signal ? ` (signal ${signal})` : ""}`
              );
            } else {
              this.isTurnStreaming = false;
              this.pendingPrompts = [];
              this.toolCallStates.clear();
              this.emitQueueUpdate();
            }
            // An unexpected close is surfaced. The view restores this same
            // conversation lazily when the user sends the next message.
            if (!wasExpectedAbort) this.emit("close");
          }
        });
      } catch (err) {
        settle(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /**
   * Parse NDJSON lines from agy stdout.
   */
  private handleData(chunk: Buffer): void {
    this.buffer +=
      typeof chunk === "string" ? chunk : this.decoder.write(chunk);

    while (true) {
      const newlineIndex = this.buffer.indexOf("\n");
      if (newlineIndex === -1) break;

      let line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);

      if (line.endsWith("\r")) {
        line = line.slice(0, -1);
      }

      line = line.trim();
      if (!line) continue;

      try {
        const parsed = JSON.parse(line);
        this.handleAgyEvent(parsed);
      } catch {
        // This can be a partial event containing prompt text or file contents.
        console.debug("[agy] Invalid event (content omitted)");
      }
    }
  }

  /**
   * Adapt official agy stream-json events to Pimate RpcEvents.
   */
  private handleAgyEvent(data: any): void {
    if (!data || typeof data !== "object") return;

    const eventName = data.event;

    // 1. Session Init
    if (eventName === "init") {
      const opened = typeof data.conversation_id === "string" ? data.conversation_id.trim() : "";
      if (this.conversationId && opened && opened !== this.conversationId) {
        this.initReject?.(new Error("Antigravity did not restore the requested conversation"));
        return;
      }
      this.conversationId = opened || this.conversationId;
      if (
        this.activeProcessConfigGen === this.configGeneration &&
        typeof data.init?.model === "string" &&
        data.init.model.trim()
      ) {
        this.currentModelId = data.init.model.trim();
      }
      this.availableTools = data.init?.tools || [];
      if (this.initResolve) {
        this.initResolve();
        this.initResolve = null;
        this.initReject = null;
      }
      return;
    }

    // 2. Step Update
    if (eventName === "step_update") {
      if (!this.isTurnStreaming || !this.activePrompt) return;
      const step = data.step_update;
      if (!step) return;

      // User input echo
      if (step.step_type === "user_input") {
        return;
      }

      // Tool call execution
      if (step.step_type === "tool") {
        // Never offer a replay after AGY has started a tool. A disconnected
        // stream cannot prove whether that tool completed remotely.
        if (this.activePrompt) this.activePrompt.hadToolActivity = true;
        const toolCallId = `agy-tool-${step.step_index ?? Date.now()}`;
        const toolName = step.tool_name || step.tool_info?.name || "tool";
        const args = { ...(step.tool_info?.parameters || {}) };

        // Normalize argument keys to help Pimate UI features
        if (args.AbsolutePath && !args.path) args.path = args.AbsolutePath;
        if (args.TargetFile && !args.path) args.path = args.TargetFile;
        if (args.DirectoryPath && !args.path) args.path = args.DirectoryPath;
        if (args.CommandLine && !args.command) args.command = args.CommandLine;

        let outputText = "";
        if (typeof step.tool_info?.output === "string") {
          outputText = step.tool_info.output;
        } else if (step.tool_info?.output !== undefined) {
          outputText = JSON.stringify(step.tool_info.output, null, 2);
        }

        // A tool step can be reported as ACTIVE and then DONE. Render the
        // execution only once, and surface errors carried in tool_info.
        const isError = step.state === "ERROR" || !!step.tool_info?.error;
        const toolState = this.toolCallStates.get(toolCallId);
        if (toolState === "done") return;
        if (step.state === "ACTIVE") {
          if (toolState) return;
          this.toolCallStates.set(toolCallId, "active");
          this.activeTurnBlocks.push({
            type: "toolCall",
            id: toolCallId,
            name: toolName,
            arguments: { ...args },
          });
          this.emit("event", {
            type: "tool_execution_start",
            toolCallId,
            toolName,
            args,
          });
          return;
        }

        // Some CLI versions only emit the terminal tool event. Starting it
        // here keeps those versions renderable; ACTIVE/DONE versions get a
        // single start from the ACTIVE branch above.
        if (toolState !== "active") {
          this.activeTurnBlocks.push({
            type: "toolCall",
            id: toolCallId,
            name: toolName,
            arguments: { ...args },
          });
          this.emit("event", {
            type: "tool_execution_start",
            toolCallId,
            toolName,
            args,
          });
        }
        this.toolCallStates.set(toolCallId, "done");

        // Emit tool execution end
        this.emit("event", {
          type: "tool_execution_end",
          toolCallId,
          toolName,
          isError,
          result: {
            toolCallId,
            toolName,
            content: [{ type: "text", text: outputText }],
            isError,
            details: args,
          },
        });
        return;
      }

      // Model assistant streaming
      if (step.step_type === "agent_response") {
        if ((step.thinking_delta || step.text_delta) && this.activePrompt) {
          this.activePrompt.receivedModelOutput = true;
        }
        if (step.thinking_delta) {
          this.lastAssistantThinking += step.thinking_delta;
          const prevBlock = this.activeTurnBlocks[this.activeTurnBlocks.length - 1];
          if (prevBlock && prevBlock.type === "thinking") {
            prevBlock.thinking += step.thinking_delta;
          } else {
            this.activeTurnBlocks.push({ type: "thinking", thinking: step.thinking_delta });
          }
          this.emit("event", {
            type: "message_update",
            assistantMessageEvent: {
              type: "thinking_delta",
              delta: step.thinking_delta,
            },
          });
        }

        if (step.text_delta) {
          this.lastAssistantText += step.text_delta;
          const prevBlock = this.activeTurnBlocks[this.activeTurnBlocks.length - 1];
          if (prevBlock && prevBlock.type === "text") {
            prevBlock.text += step.text_delta;
          } else {
            this.activeTurnBlocks.push({ type: "text", text: step.text_delta });
          }
          this.emit("event", {
            type: "message_update",
            assistantMessageEvent: {
              type: "text_delta",
              delta: step.text_delta,
            },
          });
        }

        if (step.usage) {
          this.updateTurnUsage(step.usage);
        }
        return;
      }
    }

    // 3. Turn Result
    if (eventName === "result") {
      const result = data.result;
      if (!this.isTurnStreaming) {
        // A CLI validation/authentication failure can be reported as a result
        // before init (for example an invalid model/effort combination).
        // Reject startup immediately so the UI receives the useful AGY error
        // instead of waiting for the generic init timeout.
        if (result?.status !== "SUCCESS" && this.initReject) {
          const rejectInit = this.initReject;
          this.initResolve = null;
          this.initReject = null;
          rejectInit(new Error(result?.error || "Antigravity initialization failed"));
        }
        return;
      }
      if (result?.usage) this.updateTurnUsage(result.usage);
      // A rejected or interrupted terminal result can still follow valid
      // stream usage frames. Keep that accounting: the request was made and
      // tokens may have been consumed even though AGY did not mark the turn
      // SUCCESS. This is deliberately limited to usage observed during this
      // turn, so an older restored cumulative value is never re-recorded.
      this.persistActiveTurnUsage(result?.num_turns);

      if (result?.status === "SUCCESS") {
        this.recordTerminalDiagnostic("result", "SUCCESS", typeof result.error === "string" ? result.error : "", undefined, result.response);
        this.activePrompt = null;
        this.retryablePrompt = null;
        const responseText = typeof result.response === "string" && result.response ? result.response : this.lastAssistantText;
        const blocks = this.buildAssistantHistoryBlocks(responseText);
        this.rememberAssistantHistory(responseText);
        this.lastAssistantText = blocks.map(block => block.type === "text" ? block.text : "").join("");

        this.emit("event", {
          type: "message_update",
          assistantMessageEvent: {
            type: "done",
          },
        });
        this.emit("event", {
          type: "message_end",
          message: {
            role: "assistant",
            content: blocks,
          },
        });
      } else {
        const resultError =
          typeof result?.error === "string" ? result.error : "";
        const resultStatus = String(result?.status || "");
        const errorMsg = resultError || "Agent execution failed";
        const resultResponse = typeof result?.response === "string" ? result.response : "";
        const responseText = resultResponse || this.lastAssistantText;
        // Some AGY versions provide a final response only on the result
        // frame. Treat it as output too, so it can never qualify for replay.
        if (responseText && this.activePrompt) {
          this.activePrompt.receivedModelOutput = true;
        }
        this.rememberAssistantHistory(responseText);
        // A final-only response has no preceding text_delta for the view to
        // render. Emit it once before the error so the user sees the reply
        // that AGY actually produced, while the terminal status stays an
        // error and remains non-replayable.
        if (resultResponse && !this.lastAssistantText) {
          this.lastAssistantText = resultResponse;
          this.emit("event", {
            type: "message_update",
            assistantMessageEvent: {
              type: "text_delta",
              delta: resultResponse,
            },
          });
        }
        const failure = this.prepareFailure(
          errorMsg,
          this.pendingPrompts.length === 0,
          resultStatus,
          "result"
        );
        this.emit("event", {
          type: "message_update",
          assistantMessageEvent: {
            type: "error",
            reason: sanitizeAgyDiagnostic(errorMsg),
            errorCategory: failure.category,
            retryable: failure.retryable,
            diagnostic: failure.diagnostic,
            receivedModelOutput: failure.receivedModelOutput,
            hadToolActivity: failure.hadToolActivity,
          },
        });
        this.emit("event", {
          type: "message_end",
          message: {
            role: "assistant",
            content: responseText,
          },
        });
      }

      this.emit("event", { type: "agent_end" });
      this.emit("event", { type: "turn_end" });

      const nextPrompt = this.pendingPrompts.shift();
      this.emitQueueUpdate();
      if (nextPrompt) {
        try {
          this.sendNow(nextPrompt.message, nextPrompt.options);
        } catch {
          // sendNow already completed the failed turn.
        }
      } else {
        this.isTurnStreaming = false;
        this.emit("event", { type: "agent_settled" });
        if (this.pendingAccountRestart) {
          this.pendingAccountRestart = false;
          void this.onAccountSwitched().catch(() => undefined);
        }
      }
      return;
    }
  }

  private finishActiveTurnWithError(reason: string): void {
    const partialText = this.lastAssistantText;
    this.rememberAssistantHistory(partialText);
    // A process/transport failure can arrive after AGY already emitted an
    // incremental usage frame but before a terminal result. Preserve the
    // observed accounting without inventing values for usage-less failures.
    this.persistActiveTurnUsage(undefined);
    const failure = this.prepareFailure(reason, this.pendingPrompts.length === 0);
    this.pendingPrompts = [];
    this.toolCallStates.clear();
    this.emitQueueUpdate();
    this.isTurnStreaming = false;
    if (this.pendingAccountRestart) {
      this.pendingAccountRestart = false;
      void this.onAccountSwitched().catch(() => undefined);
    }
    this.emit("event", {
      type: "message_update",
      assistantMessageEvent: {
        type: "error",
        reason: sanitizeAgyDiagnostic(reason),
        errorCategory: failure.category,
        retryable: failure.retryable,
        diagnostic: failure.diagnostic,
        receivedModelOutput: failure.receivedModelOutput,
        hadToolActivity: failure.hadToolActivity,
      },
    });
    this.emit("event", {
      type: "message_end",
      message: { role: "assistant", content: partialText },
    });
    this.emit("event", { type: "agent_end" });
    this.emit("event", { type: "turn_end" });
    this.emit("event", { type: "agent_settled" });
  }

  /**
   * Retain only enough diagnostics to explain a failed turn. AGY normally
   * writes its detailed Go log to disk, but some builds also write useful
   * transport errors to stderr.
   */
  private recordTurnStderr(stderr: string): void {
    if (!this.isTurnStreaming || !stderr) return;
    this.recentTurnStderr = `${this.recentTurnStderr}${stderr}`.slice(-8_000);
  }

  private getTurnDiagnostic(): string | undefined {
    const stderrRelevant = this.recentTurnStderr
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^ERROR: logging before google\.Init:\s*/, ""))
      .filter((line) => !/^I\d{4}\s/.test(line))
      .filter((line) => /error|fail|broken pipe|timeout|reset|denied|invalid.argument/i.test(line));
    return sanitizeAgyDiagnostic(stderrRelevant.slice(-2).join(" · ")) || undefined;
  }

  private recordTerminalDiagnostic(
    source: "result" | "transport", status: string, error: string,
    category?: AgyFailureCategory, response?: unknown
  ): void {
    AgyDiagnosticStore.record({
      at: new Date().toISOString(), conversationId: this.conversationId,
      source, status, error, category, stopRequested: this.stopRequested,
      receivedModelOutput: !!this.activePrompt?.receivedModelOutput || !!this.lastAssistantText || !!response,
      hadToolActivity: !!this.activePrompt?.hadToolActivity,
      responseChars: typeof response === "string" ? response.length : this.lastAssistantText.length,
    }, this.options.cwd || process.cwd());
  }

  /**
   * A retry is intentionally opt-in and offered once only. It is eligible
   * solely when this adapter received neither model output nor a tool event,
   * and when there are no queued prompts that would change turn ordering.
   */
  private prepareFailure(
    reason: string, noQueuedPrompts: boolean, status = "",
    source: "result" | "transport" = "transport"
  ): AgyFailureInfo {
    const activePrompt = this.activePrompt;
    const receivedModelOutput =
      !!activePrompt?.receivedModelOutput || !!this.lastAssistantText;
    const hadToolActivity = !!activePrompt?.hadToolActivity;
    const category = classifyAgyFailure(reason, this.stopRequested, status);
    const diagnostic = this.stopRequested ? undefined : this.getTurnDiagnostic();
    this.recordTerminalDiagnostic(source, status, reason, category);
    const retryable =
      category !== "cancelled" &&
      category !== "authentication" &&
      category !== "quota" &&
      category !== "permission" &&
      category !== "content_safety" &&
      noQueuedPrompts &&
      !!activePrompt &&
      activePrompt.retryAttempt === 0 &&
      !activePrompt.receivedModelOutput &&
      !activePrompt.hadToolActivity;

    if (retryable && activePrompt) {
      this.retryablePrompt = {
        message: activePrompt.message,
        options: activePrompt.options,
        retryAttempt: activePrompt.retryAttempt,
      };
    } else {
      this.retryablePrompt = null;
    }
    this.activePrompt = null;

    return {
      category,
      retryable,
      diagnostic,
      receivedModelOutput,
      hadToolActivity,
    };
  }

  private beginPrompt(
    message: string,
    options?: AgyPromptOptions,
    retryAttempt = 0
  ): void {
    this.ensureHistoryLoaded(0);
    this.lastAssistantText = "";
    this.lastAssistantThinking = "";
    this.activeTurnBlocks = [];
    this.isTurnStreaming = true;
    this.toolCallStates.clear();
    this.retryablePrompt = null;
    this.recentTurnStderr = "";
    this.stopRequested = false;
    this.activePrompt = {
      message,
      options,
      retryAttempt,
      receivedModelOutput: false,
      hadToolActivity: false,
      receivedUsage: false,
    };

    const user: AgyHistoryMessage = {
      role: "user",
      content: [{ type: "text", text: message }],
    };
    const turn: AgyHistoryOverlayTurn = {
      ordinal: this.historyMessages.filter(entry => entry.role === "user").length + 1,
      user,
      completed: false,
    };
    this.historyMessages.push(user);
    this.historyOverlayTurns.push(turn);
    this.activeHistoryTurn = turn;

    // Emit initial stream lifecycle events for UI
    this.emit("event", { type: "turn_start" });
    this.emit("event", { type: "agent_start" });
    this.emit("event", {
      type: "message_start",
      message: { role: "user", content: message, retry: retryAttempt > 0 },
    });
    this.emit("event", {
      type: "message_start",
      message: { role: "assistant" },
    });

    const payload = JSON.stringify({
      event: "user",
      message: { content: message },
    }) + "\n";

    const input = this.process?.stdin;
    if (!input || input.destroyed || input.writableEnded) {
      throw new Error("AGY input stream is not writable");
    }
    input.write(payload);
    this.persistRequestRecord();
  }

  private updateTurnUsage(usage: {
    input_tokens?: number;
    output_tokens?: number;
    thinking_tokens?: number;
    cache_read_tokens?: number;
    total_tokens?: number;
  }): void {
    if (this.updateUsage(usage) && this.activePrompt) {
      this.activePrompt.receivedUsage = true;
    }
  }

  /** Persist only usage returned while the current prompt was active. */
  private persistActiveTurnUsage(numTurns: unknown): void {
    if (this.activePrompt?.receivedUsage) {
      this.persistUsageSnapshot(numTurns);
    }
  }

  private updateUsage(usage: {
    input_tokens?: number;
    output_tokens?: number;
    thinking_tokens?: number;
    cache_read_tokens?: number;
    total_tokens?: number;
  }): boolean {
    const count = (n?: number) => n != null && Number.isFinite(n) && n >= 0 ? n : undefined;
    const input = count(usage.input_tokens);
    const output = count(usage.output_tokens);
    const thinking = count(usage.thinking_tokens);
    const cacheRead = count(usage.cache_read_tokens);
    const total = count(usage.total_tokens);
    // Error and cancellation results sometimes contain an empty usage object
    // or zero counters after a usable stream frame. Keep the last real frame.
    if (!input && !output && !thinking && !cacheRead && !total) return false;
    const reset = (input != null && input < this.inputTokens) ||
      (output != null && output < this.outputTokens) ||
      (!!total && total < this.totalTokens);
    this.inputTokens = input ?? (reset ? 0 : this.inputTokens);
    this.outputTokens = output ?? (reset ? 0 : this.outputTokens);
    this.thinkingTokens = reset ? thinking ?? 0 : Math.max(this.thinkingTokens, thinking ?? 0);
    this.cacheReadTokens = reset ? cacheRead ?? 0 : Math.max(this.cacheReadTokens, cacheRead ?? 0);
    this.totalTokens = total || (input != null || output != null
      ? this.inputTokens + this.outputTokens
      : this.totalTokens);
    this.usageStateRevision++;
    this.usageKnown = true;
    this.usageObservedAt = Date.now();
    this.usageModelId = this.currentModelId;
    return true;
  }

  /**
   * Send a prompt to Antigravity CLI over stdin stream.
   */
  async prompt(
    message: string,
    options?: AgyPromptOptions
  ): Promise<RpcResponse> {
    if (options?.images?.length) {
      return {
        type: "response", command: "prompt", success: false,
        error: "Antigravity CLI image attachments are not supported by this adapter yet",
      };
    }
    return this.withReadyProcess(() => {
      if (this.isTurnStreaming) {
        this.pendingPrompts.push({
          message,
          options,
          kind: options?.streamingBehavior === "steer" ? "steering" : "followUp",
        });
        this.emitQueueUpdate();
      } else this.sendNow(message, options);
      return { type: "response", command: "prompt", success: true };
    });
  }

  // Serialize only the dispatch, never the model response. A child exists
  // before it emits init and an idle child may already be queued for recycle.
  private withReadyProcess<T>(send: () => T): Promise<T> {
    const requested = this.conversationId;
    const stop = this.stopRevision;
    return this.enqueueLifecycle(async () => {
      if (this.destroyed || this.disposeRequested) throw new Error("Client destroyed");
      if (this.abortPromise || stop !== this.stopRevision) throw new Error("Operation aborted");
      if (requested && this.conversationId !== requested) throw new Error("Antigravity conversation changed");
      if (!this.isTurnStreaming) await this.startInternal();
      if (this.destroyed || this.disposeRequested) throw new Error("Client destroyed");
      if (this.abortPromise || stop !== this.stopRevision) throw new Error("Operation aborted");
      if (!this.isRunning() || this.activeProcessConfigGen !== this.configGeneration) {
        throw new Error("Antigravity configuration changed before the prompt was sent");
      }
      return send();
    });
  }

  private sendNow(message: string, options?: AgyPromptOptions, attempt = 0): void {
    try {
      this.beginPrompt(message, options, attempt);
    } catch (err) {
      this.discardUnsentHistoryTurn();
      this.finishActiveTurnWithError("Failed to send prompt: " + (err as Error).message);
      const child = this.process;
      if (child) {
        this.invalidateProcess(child);
        void this.terminateChild(child);
      }
      throw err;
    }
  }

  /**
   * Retry the immediately preceding failed turn once, only after
   * `prepareFailure` established that no model output or tool event reached
   * this adapter. This is deliberately user-invoked; Pimate never retries a
   * potentially side-effecting turn on its own.
   */
  async retryLastFailedPrompt(): Promise<RpcResponse> {
    if (this.destroyed) {
      return {
        type: "response",
        command: "retry_last_failed_prompt",
        success: false,
        error: "Antigravity client is no longer available",
      };
    }
    if (this.isTurnStreaming) {
      return {
        type: "response",
        command: "retry_last_failed_prompt",
        success: false,
        error: "Wait for the current Antigravity turn to finish before retrying",
      };
    }
    const retry = this.retryablePrompt;
    if (!retry) {
      return {
        type: "response",
        command: "retry_last_failed_prompt",
        success: false,
        error: "This Antigravity turn is not safe to retry automatically",
      };
    }

    return this.withReadyProcess(() => {
      if (this.isTurnStreaming || this.retryablePrompt !== retry) {
        return { type: "response", command: "retry_last_failed_prompt", success: false,
          error: "The Antigravity turn is no longer available for retry" };
      }
      this.retryablePrompt = null;
      this.sendNow(retry.message, retry.options, retry.retryAttempt + 1);
      return { type: "response", command: "retry_last_failed_prompt", success: true };
    });
  }

  /**
   * Queue steer message (equivalent to prompt for AGY).
   */
  async steer(
    message: string,
    options?: { images?: Array<{ type: string; data: string; mimeType: string }> }
  ): Promise<RpcResponse> {
    return this.prompt(message, { ...options, streamingBehavior: "steer" });
  }

  /**
   * Queue follow-up message (equivalent to prompt for AGY).
   */
  async followUp(
    message: string,
    options?: { images?: Array<{ type: string; data: string; mimeType: string }> }
  ): Promise<RpcResponse> {
    return this.prompt(message, { ...options, streamingBehavior: "followUp" });
  }

  /**
   * Abort the active turn.
   */
  async abort(): Promise<RpcResponse> {
    if (this.abortPromise) return this.abortPromise;
    this.stopRevision++;
    this.abortPromise = this.abortTurn().finally(() => { this.abortPromise = null; });
    return this.abortPromise;
  }

  private async abortTurn(): Promise<RpcResponse> {
    this.initReject?.(new Error("Operation aborted during startup"));
    const hadActiveTurn = this.isTurnStreaming;
    if (hadActiveTurn) this.stopRequested = true;
    const partialText = this.lastAssistantText;
    const child = this.process;
    this.retryablePrompt = null;
    this.pendingPrompts = [];
    this.emitQueueUpdate();

    if (!child || child.exitCode !== null || child.signalCode !== null) {
      if (hadActiveTurn) {
        this.lastAssistantText = partialText;
        this.finishActiveTurnWithError("Operation aborted by user");
      }
      return { type: "response", command: "abort", success: true };
    }

    // Interactive AGY maps its interrupt key to a turn-level cancellation.
    // Headless mode does not document a separate cancel frame, so first send
    // SIGINT and keep routing events while AGY has a chance to emit its normal
    // terminal result. Only a non-responsive child is force-terminated below.
    this.abortingProcess = child;
    const outcomePromise = this.waitForAbortOutcome(child, AGY_ABORT_GRACE_MS);
    try {
      child.kill("SIGINT");
    } catch {
      // The close/timeout path below still provides a safe fallback.
    }

    const outcome = await outcomePromise;
    if (outcome === "settled" || outcome === "closed") {
      if (outcome === "settled" && this.process === child) {
        // A headless AGY build may emit its cancellation result immediately
        // and close the process on the following event-loop turn. Keep the
        // expected-abort marker alive long enough to cover that race.
        const closed = await this.waitForProcessClose(child, AGY_ABORT_CLOSE_GRACE_MS);
        if (!closed && this.process === child) await this.closeIdleChild();
      }
      if (this.abortingProcess === child) {
        this.abortingProcess = null;
      }
      return { type: "response", command: "abort", success: true };
    }

    // A stuck headless process must not continue running tools after the user
    // presses Stop. Invalidate it before the hard kill so late output cannot
    // be routed into a later prompt.
    if (this.process === child) {
      this.invalidateProcess(child);
      if (this.abortingProcess === child) this.abortingProcess = null;
      await this.terminateChild(child, "SIGKILL");
      if (hadActiveTurn) {
        this.lastAssistantText = partialText;
        this.finishActiveTurnWithError("Operation aborted by user");
      }
    }

    return { type: "response", command: "abort", success: true };
  }

  /**
   * Authoritative state getter.
   */
  async getState(): Promise<RpcResponse<PiAgentState>> {
    const modelMeta = this.buildModelMeta(this.currentModelId);
    const effectiveEffort = isAgyFixedEffortModel(this.currentModelId)
      ? ""
      : this.currentEffort;
    return {
      type: "response",
      command: "get_state",
      success: true,
      data: {
        isStreaming: this.isTurnStreaming,
        pendingMessageCount: this.pendingPrompts.length,
        model: modelMeta,
        thinkingLevel: effectiveEffort,
        sessionId: this.conversationId || undefined,
        sessionName: "Antigravity Session",
      },
    };
  }

  /**
   * Set model. If the process is currently running, restarts with the new model.
   */
  async setModel(
    provider: string,
    modelId: string
  ): Promise<RpcResponse<SetModelResult>> {
    if (this.destroyed || this.disposeRequested) throw new Error("Client destroyed");
    this.preferenceRevision++;
    const suffix = parseAgyModelEffortSuffix(modelId);
    const fixedEffort = isAgyFixedEffortModel(modelId);
    const cachedModels = AgyAgentClient.modelsCache.get(this.getModelsCacheKey()) || [];
    const matchesRunningFixedAlias =
      fixedEffort &&
      this.isRunning() &&
      resolveAgyOrchestratorAlias(modelId, cachedModels) === this.currentModelId;
    if ((this.currentModelId === modelId || matchesRunningFixedAlias) && this.isRunning()) {
      if (suffix) this.currentEffort = suffix.effort;
      else if (fixedEffort) this.currentEffort = "";
      return {
        type: "response",
        command: "set_model",
        success: true,
        data: this.buildModelMeta(this.currentModelId),
      };
    }
    if (this.isTurnStreaming) {
      return {
        type: "response",
        command: "set_model",
        success: false,
        error: "Wait for the current Antigravity turn to finish before changing models",
      };
    }
    this.currentModelId = modelId;
    this.configGeneration++;
    // When the user explicitly selects a suffixed AGY model (e.g.
    // gemini-4-neon-xhigh), align currentEffort to that suffix so
    // resolveLaunchSelection honors the chosen tier instead of silently
    // switching back to the previous tab effort.
    if (suffix) {
      this.currentEffort = suffix.effort;
    } else if (fixedEffort) {
      this.currentEffort = "";
    }
    if ((this.isRunning() || this.startPromise) && !this.isTurnStreaming) {
      void this.recycleIdleProcess();
    }
    return {
      type: "response",
      command: "set_model",
      success: true,
      data: this.buildModelMeta(this.currentModelId),
    };
  }

  getOrchestratorConfig(): AgyOrchestratorConfig {
    return { ...this.currentOrchestrator };
  }

  /**
   * Update per-session Orchestrator planner/executor overrides without mutating
   * `~/.gemini/antigravity-cli/settings.json`.
   */
  async setOrchestratorConfig(config: AgyOrchestratorConfig): Promise<RpcResponse> {
    if (this.destroyed || this.disposeRequested) throw new Error("Client destroyed");
    const revision = ++this.preferenceRevision;
    if (this.isTurnStreaming) {
      return {
        type: "response",
        command: "set_orchestrator_config",
        success: false,
        error: "Wait for the current Antigravity turn to finish before changing Orchestrator settings",
      };
    }

    const cacheKey = this.getModelsCacheKey();
    let cachedModels = AgyAgentClient.modelsCache.get(cacheKey);
    if ((!cachedModels || cachedModels.length === 0) && isAgyFixedEffortModel(this.currentModelId)) {
      cachedModels = await AgyAgentClient.getAvailableModels(this.options.agyPath);
    }
    if (this.isTurnStreaming || revision !== this.preferenceRevision || this.destroyed || this.disposeRequested) {
      return { type: "response", command: "set_orchestrator_config", success: false,
        error: "Antigravity settings changed or a turn started during model discovery" };
    }
    const prevPayload = buildAgyOrchestratorSettingsPayload(
      this.currentModelId,
      this.currentOrchestrator,
      cachedModels
    );
    const nextConfig = normalizeAgyOrchestratorConfig(config);
    const nextPayload = buildAgyOrchestratorSettingsPayload(
      this.currentModelId,
      nextConfig,
      cachedModels
    );

    this.currentOrchestrator = nextConfig;
    const changed = JSON.stringify(prevPayload) !== JSON.stringify(nextPayload);
    if (changed) {
      this.configGeneration++;
      if (isAgyFixedEffortModel(this.currentModelId) && (this.isRunning() || this.startPromise) && !this.isTurnStreaming) {
        void this.recycleIdleProcess();
      }
    }

    return {
      type: "response",
      command: "set_orchestrator_config",
      success: true,
      data: this.getOrchestratorConfig(),
    };
  }

  /**
   * Set thinking effort level.
   */
  async setThinkingLevel(level: string): Promise<RpcResponse> {
    if (this.destroyed || this.disposeRequested) throw new Error("Client destroyed");
    const revision = ++this.preferenceRevision;
    const normalized = level.trim().toLowerCase();
    if (isAgyFixedEffortModel(this.currentModelId)) {
      return {
        type: "response",
        command: "set_thinking_level",
        success: false,
        error: "Reasoning effort is not adjustable for this Antigravity model",
      };
    }
    if (!isAgyEffortLevel(normalized)) {
      return {
        type: "response",
        command: "set_thinking_level",
        success: false,
        error: `Unsupported Antigravity reasoning effort "${level}" (valid: ${AGY_EFFORT_LEVELS.join(", ")})`,
      };
    }
    if (this.isTurnStreaming) {
      return {
        type: "response",
        command: "set_thinking_level",
        success: false,
        error: "Wait for the current Antigravity turn to finish before changing effort",
      };
    }

    let nextModelId = this.currentModelId;
    let nextEffort: AgyEffortLevel = normalized;
    const suffix = parseAgyModelEffortSuffix(this.currentModelId);
    if (suffix) {
      const cacheKey = this.getModelsCacheKey();
      let catalog = AgyAgentClient.modelsCache.get(cacheKey);
      if (!catalog || catalog.length === 0) {
        catalog = await AgyAgentClient.getAvailableModels(this.options.agyPath);
      }
      if (catalog.length > 0) {
        const families = groupAgyModelsByFamily(catalog);
        const family =
          families.find((f) => f.baseId === suffix.baseId) ||
          this.pickFallbackAgyFamily(families);
        if (family) {
          nextModelId = resolveAgyFamilyVariant(family, normalized);
          nextEffort =
            parseAgyModelEffortSuffix(nextModelId)?.effort ||
            pickClosestAgyEffort(family.levels, normalized) ||
            normalized;
        }
      } else {
        const fallbackLevels = getAgyFallbackEffortLevels(this.currentModelId);
        nextEffort = pickClosestAgyEffort(fallbackLevels, normalized) || normalized;
        nextModelId = `${suffix.baseId}-${nextEffort}`;
      }
    }

    if (this.isTurnStreaming || revision !== this.preferenceRevision || this.destroyed || this.disposeRequested) {
      return { type: "response", command: "set_thinking_level", success: false,
        error: "Antigravity settings changed or a turn started during model discovery" };
    }
    if (
      nextModelId === this.currentModelId &&
      this.currentEffort === nextEffort &&
      this.isRunning()
    ) {
      return {
        type: "response",
        command: "set_thinking_level",
        success: true,
      };
    }

    this.currentModelId = nextModelId;
    this.currentEffort = nextEffort;
    this.configGeneration++;
    if ((this.isRunning() || this.startPromise) && !this.isTurnStreaming) {
      void this.recycleIdleProcess();
    }
    return {
      type: "response",
      command: "set_thinking_level",
      success: true,
    };
  }

  /**
   * Fetch available models using `agy models`.
   */
  async getAvailableModels(): Promise<RpcResponse<AvailableModelsResult>> {
    const models = await AgyAgentClient.getAvailableModels(this.options.agyPath);
    if (models.length === 0) {
      return {
        type: "response",
        command: "get_available_models",
        success: false,
        error: "Unable to query available Antigravity models",
      };
    }
    return {
      type: "response",
      command: "get_available_models",
      success: true,
      data: { models },
    };
  }

  async getMessages(options: { limit?: number } = {}): Promise<RpcResponse> {
    const limit = typeof options.limit === "number" && Number.isFinite(options.limit)
      ? Math.max(0, Math.floor(options.limit)) : DEFAULT_AGY_HISTORY_MESSAGES;
    this.ensureHistoryLoaded(limit);
    const messages = this.historyMessages.slice(limit > 0 ? -limit : 0);
    const partialHistory = this.historyIsPartial || messages.length < this.historyMessages.length;
    return {
      type: "response",
      command: "get_messages",
      success: true,
      data: {
        messages,
        totalMessages: this.historyMessages.length,
        partialHistory,
        hasMoreHistory: partialHistory,
      },
    };
  }

  async getCommands(): Promise<RpcResponse> {
    return {
      type: "response",
      command: "get_commands",
      success: true,
      data: { commands: [] },
    };
  }

  async getSessionStats(options: { includeHistory?: boolean } = {}): Promise<RpcResponse> {
    await this.usageLoadPromise;
    const includeHistory = options.includeHistory !== false;
    if (includeHistory) this.ensureHistoryLoaded();
    const accountingTotal = this.usageKnown
      ? getAgyAccountingTotal({
        input: this.inputTokens,
        output: this.outputTokens,
        thinking: this.thinkingTokens,
        cacheRead: this.cacheReadTokens,
        total: this.totalTokens,
      })
      : 0;
    const cost = this.usageKnown
      ? calculateAgyCost(this.usageModelId || this.currentModelId, {
        input: this.inputTokens,
        output: this.outputTokens,
        thinking: this.thinkingTokens,
        cacheRead: this.cacheReadTokens,
        total: this.totalTokens,
      }, this.usageObservedAt || Date.now())
      : null;
    return {
      type: "response",
      command: "get_session_stats",
      success: true,
      data: {
        totalMessages: includeHistory ? this.historyMessages.length : undefined,
        tokens: {
          total: accountingTotal,
          input: this.inputTokens,
          output: this.outputTokens,
          thinking: this.thinkingTokens,
          cacheRead: this.cacheReadTokens,
        },
        cost: cost ?? 0,
        costKnown: cost !== null,
        costEstimated: cost !== null,
        contextUsage: undefined,
        totalTokens: accountingTotal,
        inputTokens: this.inputTokens,
        outputTokens: this.outputTokens,
        thinkingTokens: this.thinkingTokens,
        cacheReadTokens: this.cacheReadTokens,
        usageKnown: this.usageKnown,
        usageObservedAt: this.usageObservedAt || undefined,
        partialHistory: includeHistory ? this.historyIsPartial : undefined,
      },
    };
  }

  /**
   * Switch or resume a previous conversation by ID.
   */
  async switchSession(
    conversationId: string,
    options?: { modelId?: string; effort?: string }
  ): Promise<RpcResponse> {
    const nextConversationId = conversationId.trim();
    const workspacePath = this.options.workspacePath || this.options.cwd;
    const workspaceStatus = AgyAgentClient.getConversationWorkspaceStatus(
      nextConversationId,
      workspacePath
    );
    if (workspaceStatus === "missing") {
      return {
        type: "response",
        command: "switch_session",
        success: false,
        error: "Antigravity conversation was not found",
      };
    }
    if (workspacePath && workspaceStatus === "foreign") {
      return {
        type: "response",
        command: "switch_session",
        success: false,
        error: "Antigravity conversation belongs to another workspace",
      };
    }

    return this.enqueueLifecycle(() => this.switchSessionInternal(nextConversationId, options));
  }

  private async switchSessionInternal(
    conversationId: string,
    options?: { modelId?: string; effort?: string }
  ): Promise<RpcResponse> {
    if (this.isTurnStreaming) {
      return {
        type: "response",
        command: "switch_session",
        success: false,
        error: "Wait for the current Antigravity turn to finish before switching conversations",
      };
    }

    if (this.disposeRequested) throw new Error("Client destroyed");
    this.preferenceRevision++;
    const previousConversationId = this.conversationId;
    const previousOrigin = this.conversationOrigin;
    const previousModelId = this.currentModelId;
    const previousEffort = this.currentEffort;
    const previousRetry = this.retryablePrompt;
    const previousNative = this.historyNativeMessages;
    const previousLocal = this.historyOverlayTurns;
    const previousMessages = this.historyMessages;
    const previousText = this.lastAssistantText;
    // Finish retiring the old process while it still owns its original ID.
    await this.destroyInternal();
    if (this.disposeRequested) throw new Error("Client destroyed");
    this.conversationId = conversationId;
    this.conversationOrigin = "resumed";
    if (options?.modelId?.trim()) {
      const requestedModel = options.modelId.trim();
      this.currentModelId = requestedModel;
      const suffix = parseAgyModelEffortSuffix(requestedModel);
      if (suffix) {
        this.currentEffort = suffix.effort;
      } else if (isAgyFixedEffortModel(requestedModel)) {
        this.currentEffort = "";
      } else if (options.effort) {
        const normalizedEffort = options.effort.trim().toLowerCase();
        if (isAgyEffortLevel(normalizedEffort)) {
          this.currentEffort = normalizedEffort;
        }
      }
    } else if (
      options?.effort &&
      !isAgyFixedEffortModel(this.currentModelId) &&
      !parseAgyModelEffortSuffix(this.currentModelId)
    ) {
      const normalizedEffort = options.effort.trim().toLowerCase();
      if (isAgyEffortLevel(normalizedEffort)) {
        this.currentEffort = normalizedEffort;
      }
    }
    this.resetHistoryCache();
    this.usageLoadPromise = this.restorePersistedUsage(conversationId);
    await this.usageLoadPromise;

    try {
      this.destroyed = false;
      await this.startInternal();
      if (this.conversationId !== conversationId) {
        await this.destroyInternal();
        throw new Error("Antigravity did not restore the requested conversation");
      }
    } catch (err) {
      if (this.disposeRequested) throw err;
      const reason = err instanceof Error ? err.message : String(err);

      // A failed restore must not leave the tab holding a destroyed client.
      // Reconnect the previous conversation so the user can retry without
      // restarting Obsidian.
      this.conversationId = previousConversationId;
      this.conversationOrigin = previousOrigin;
      this.currentModelId = previousModelId;
      this.currentEffort = previousEffort;
      this.resetHistoryCache();
      this.historyNativeMessages = previousNative;
      this.historyOverlayTurns = previousLocal;
      this.historyMessages = previousMessages;
      this.retryablePrompt = previousRetry;
      this.lastAssistantText = previousText;
      this.usageLoadPromise = this.restorePersistedUsage(previousConversationId);
      await this.usageLoadPromise;
      this.destroyed = false;
      await this.startInternal().catch(() => undefined);
      return {
        type: "response",
        command: "switch_session",
        success: false,
        error: `Failed to restore Antigravity conversation: ${reason}`,
      };
    }

    return {
      type: "response",
      command: "switch_session",
      success: true,
    };
  }

  async fork(entryId: string): Promise<RpcResponse> {
    return {
      type: "response",
      command: "fork",
      success: false,
      error: "Branching/forking is not supported by Antigravity CLI",
    };
  }

  async getForkMessages(): Promise<RpcResponse<ForkMessagesResult>> {
    return {
      type: "response",
      command: "get_fork_messages",
      success: false,
      error: "Branching/forking is not supported by Antigravity CLI",
    };
  }

  async getEntries(): Promise<RpcResponse<SessionEntriesResult>> {
    return {
      type: "response",
      command: "get_entries",
      success: false,
      error: "Session entry trees are not exposed by Antigravity CLI",
    };
  }

  async clone(): Promise<RpcResponse> {
    return {
      type: "response",
      command: "clone",
      success: false,
      error: "Session cloning is not supported by Antigravity CLI",
    };
  }

  async exportHtml(): Promise<RpcResponse> {
    return {
      type: "response",
      command: "export_html",
      success: false,
      error: "HTML export is not supported by Antigravity CLI",
    };
  }

  async compact(): Promise<RpcResponse> {
    return this.enqueueLifecycle(async () => {
      const fail = (error: string): RpcResponse => ({
        type: "response", command: "compact", success: false, error,
      });
      const id = this.conversationId || "";
      if (this.destroyed || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
        return fail("There is no saved AGY conversation to compact.");
      }
      if (this.startPromise || this.isTurnStreaming || this.pendingPrompts.length) {
        return fail("Wait for AGY to finish the current request and queue.");
      }
      const transcript = AgyAgentClient.getTranscriptPath(AgyAgentClient.getAgyDataDir(), id);
      const lastCheckpoint = () => {
        const { raw } = AgyAgentClient.readTranscriptTail(transcript, 1);
        return raw.split("\n").reverse().find(line => {
          if (!line.includes('"CHECKPOINT"')) return false;
          try {
            return JSON.parse(line).type === "CHECKPOINT";
          } catch {
            return false;
          }
        });
      };
      try {
        await this.closeIdleChild();
        const before = lastCheckpoint();
        const { cmd, scriptArgs } = resolveAgySpawn(this.options.agyPath);
        const args = [...scriptArgs, "--conversation", id, "--print", "/compact",
          "--output-format", "json", "--print-timeout", "90s",
          "--settings", '{"disableSlashCommands":false}'];
        if (this.currentModelId) args.push("--model", this.currentModelId);
        const homeDir = process.env.HOME || "";
        const customPath = [
          path.join(homeDir, ".local", "bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
          process.env.PATH || "",
        ].filter(Boolean).join(path.delimiter);
        const result = await new Promise<any>((resolve, reject) => {
          execFile(cmd, args, {
            cwd: this.options.cwd || process.cwd(),
            env: { ...process.env, PATH: customPath },
            timeout: 100_000,
            maxBuffer: 2 * 1024 * 1024, windowsHide: true,
          }, (err, stdout, stderr) => {
            try {
              resolve(JSON.parse(stdout));
            } catch {
              reject(new Error(stderr.trim() || (err?.killed ? "AGY compaction timed out." : "AGY did not return a compaction result.")));
            }
          });
        });
        this.invalidateHistoryCache();
        if (result.conversation_id !== id || result.status !== "SUCCESS") {
          return fail(sanitizeAgyDiagnostic(result.error || "AGY could not compact this conversation."));
        }
        const after = lastCheckpoint();
        if (!after || after === before) return fail("AGY did not write a new compaction checkpoint.");
        if (result.usage && this.updateUsage(result.usage)) this.persistUsageSnapshot(result.num_turns);
        return { type: "response", command: "compact", success: true };
      } catch (err) {
        return fail(sanitizeAgyDiagnostic((err as Error).message));
      }
    });
  }

  async bash(command: string): Promise<RpcResponse> {
    return {
      type: "response",
      command: "bash",
      success: false,
      error: "Direct Bash mode is only supported by the Pi engine; ask Antigravity in a normal prompt to run a command",
    };
  }

  async getLastAssistantText(): Promise<RpcResponse> {
    let text = this.lastAssistantText;
    if (!text) {
      this.ensureHistoryLoaded();
      for (let i = this.historyMessages.length - 1; i >= 0; i--) {
        const m = this.historyMessages[i];
        if (m.role === "assistant") {
          text = m.content.map(block => block.type === "text" ? block.text : "").join("");
          if (text) break;
        }
      }
    }
    return {
      type: "response",
      command: "get_last_assistant_text",
      success: true,
      data: { text },
    };
  }

  async promptAndWait(message: string, timeoutMs = 0): Promise<RpcResponse> {
    // Do not hold the lifecycle queue while waiting for the model. Register
    // handlers before writing, and resolve at this turn's end, even if a
    // follow-up is already waiting. Never fall back to an older answer.
    const { response } = await this.withReadyProcess(() => {
      if (this.isTurnStreaming) throw new Error("Antigravity is busy");
      const response = new Promise<RpcResponse>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = () => {
          if (timer) clearTimeout(timer);
          this.off("event", onEvent);
          this.off("destroyed", onDestroyed);
        };
        const fail = (err: unknown) => { cleanup(); reject(err); };
        const onDestroyed = () => fail(new Error("Client destroyed"));
        const onEvent = (event: RpcEvent) => {
          const update = event.assistantMessageEvent as { type?: string; reason?: string } | undefined;
          if (event.type === "message_update" && update?.type === "error") {
            fail(new Error(update.reason || "Antigravity request failed"));
          } else if (event.type === "agent_end") {
            cleanup();
            resolve({ type: "response", command: "get_last_assistant_text", success: true,
              data: { text: this.lastAssistantText } });
          }
        };
        this.on("event", onEvent);
        this.on("destroyed", onDestroyed);
        if (timeoutMs > 0) timer = setTimeout(() => fail(new Error("Timed out waiting for agy response")), timeoutMs);
        try {
          this.sendNow(message);
        } catch (err) {
          fail(err);
        }
      });
      return { response };
    });
    return response;
  }

  private waitForAbortOutcome(
    child: ChildProcess,
    timeoutMs: number
  ): Promise<"settled" | "closed" | "timeout"> {
    return new Promise((resolve) => {
      let finished = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const finish = (outcome: "settled" | "closed" | "timeout") => {
        if (finished) return;
        finished = true;
        if (timeout) clearTimeout(timeout);
        this.off("event", onEvent);
        child.off("close", onClose);
        resolve(outcome);
      };
      const onEvent = (event: RpcEvent) => {
        if (event.type === "agent_settled") finish("settled");
      };
      const onClose = () => finish("closed");

      timeout = setTimeout(() => finish("timeout"), timeoutMs);
      this.on("event", onEvent);
      child.once("close", onClose);
    });
  }

  private waitForProcessClose(
    child: ChildProcess,
    timeoutMs: number
  ): Promise<boolean> {
    if (child.exitCode != null || child.signalCode != null) return Promise.resolve(true);
    return new Promise((resolve) => {
      let finished = false;
      const finish = (closed: boolean) => {
        if (finished) return;
        finished = true;
        clearTimeout(timeout);
        child.off("close", onClose);
        resolve(closed);
      };
      const onClose = () => finish(true);
      const timeout = setTimeout(() => finish(false), timeoutMs);

      child.once("close", onClose);
    });
  }

  sendUIResponse(id: string, response: Record<string, unknown>): void {
    // AGY runs headlessly without the Pi extension UI protocol.
  }

  async reloadExtensionsViaBridge(bridgePath: string): Promise<any> {
    return {
      success: false,
      fallbackToRestart: false,
      error: "Extension reload is not supported by Antigravity CLI",
    };
  }

  async restart(): Promise<void> {
    return this.enqueueLifecycle(() => this.restartInternal());
  }

  private async restartInternal(): Promise<void> {
    if (this.disposeRequested) throw new Error("Client destroyed");
    await this.destroyInternal();
    this.destroyed = false;
    await this.startInternal();
  }

  private async recycleIdleProcess(): Promise<void> {
    if (this.destroyed || this.isTurnStreaming) return;
    if (!this.process && !this.startPromise) return;
    await this.enqueueLifecycle(() => this.stopIdleProcessForConfigChange());
  }

  private async stopIdleProcessForConfigChange(): Promise<void> {
    if (this.destroyed || this.isTurnStreaming) return;
    const pendingStart = this.startPromise;
    if (pendingStart) {
      await pendingStart.catch(() => undefined);
      if (this.destroyed || this.isTurnStreaming) return;
    }
    if (this.activeProcessConfigGen === this.configGeneration) return;
    await this.closeIdleChild();
  }

  public async onAccountSwitched(): Promise<void> {
    if (this.destroyed) return;
    if (this.isTurnStreaming) {
      this.pendingAccountRestart = true;
      return;
    }
    this.pendingAccountRestart = false;
    if (!this.process && !this.startPromise) return;
    await this.enqueueLifecycle(() => this.stopIdleProcessForAccountSwitch());
  }

  private async stopIdleProcessForAccountSwitch(): Promise<void> {
    if (this.destroyed) return;
    if (this.isTurnStreaming) {
      this.pendingAccountRestart = true;
      return;
    }
    const pendingStart = this.startPromise;
    if (pendingStart) {
      await pendingStart.catch(() => undefined);
      if (this.destroyed) return;
      if (this.isTurnStreaming) {
        this.pendingAccountRestart = true;
        return;
      }
    }
    await this.closeIdleChild();
  }

  private async closeIdleChild(): Promise<void> {
    const child = this.process;
    if (!child) return;
    // Invalidate first so the close handler ignores the expected shutdown
    // and does not surface a spurious disconnected warning.
    this.invalidateProcess(child);
    if (this.abortingProcess === child) this.abortingProcess = null;
    await this.terminateChild(child);
  }

  async destroy(): Promise<void> {
    this.disposeRequested = true;
    this.preferenceRevision++;
    this.initReject?.(new Error("Client destroyed during startup"));
    return this.enqueueLifecycle(() => this.destroyInternal());
  }

  private async destroyInternal(): Promise<void> {
    if (this.destroyed && !this.process && !this.startPromise) return;
    this.destroyed = true;
    this.pendingPrompts = [];
    this.activePrompt = null;
    this.retryablePrompt = null;
    this.recentTurnStderr = "";
    this.emitQueueUpdate();
    this.isTurnStreaming = false;
    if (this.pendingAccountRestart) {
      this.pendingAccountRestart = false;
      void this.onAccountSwitched().catch(() => undefined);
    }
    this.toolCallStates.clear();
    this.processGeneration++;
    this.emit("destroyed");

    if (this.initReject) {
      this.initReject(new Error("Client destroyed"));
      this.initResolve = null;
      this.initReject = null;
    }

    if (this.process) {
      const p = this.process;
      this.process = null;
      if (this.abortingProcess === p) this.abortingProcess = null;

      await this.terminateChild(p);
    }

    // A model/effort reconciliation may still be probing `agy models` before
    // spawning. Wait for that startup attempt to observe `destroyed` and
    // finish before a restart can begin a second process.
    const pendingStart = this.startPromise;
    if (pendingStart) await pendingStart.catch(() => undefined);
    await AgyUsageStore.flush();
    await AgyRequestStore.flush();
  }

  // ─── Static Helpers ────────────────────────────────────────────────────────

  static getAgyDataDir(): string {
    const home = process.env.HOME || os.homedir();
    return path.join(home, ".gemini", "antigravity-cli");
  }

  static conversationExists(conversationId: string): boolean {
    const id = conversationId.trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
      return false;
    }
    const dataDir = AgyAgentClient.getAgyDataDir();
    return (
      fs.existsSync(path.join(dataDir, "conversations", `${id}.db`)) ||
      fs.existsSync(path.join(dataDir, "brain", id))
    );
  }

  static async deleteConversation(conversationId: string, agyPath?: string): Promise<void> {
    const id = conversationId.trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
      throw new Error("Invalid conversation ID");
    }
    const dataDir = AgyAgentClient.getAgyDataDir();
    const dbPath = path.join(dataDir, "conversations", `${id}.db`);
    const brainRoot = path.resolve(path.join(dataDir, "brain"));
    const brainPath = path.join(brainRoot, id);

    if (fs.existsSync(dbPath)) {
      const resolved = resolveAgySpawn(agyPath);
      await new Promise<void>((resolve, reject) => {
        execFile(resolved.cmd, [...resolved.scriptArgs, "conversations", "clean", "--yes", id],
          { timeout: 30_000, env: process.env }, (error) => {
            if (error) reject(new Error("AGY could not delete the conversation"));
            else resolve();
          });
      });
      if (fs.existsSync(dbPath)) {
        throw new Error("AGY did not remove all conversation data");
      }
    }

    if (fs.existsSync(brainPath)) {
      if (
        path.dirname(path.resolve(brainPath)) !== brainRoot ||
        fs.lstatSync(brainPath).isSymbolicLink()
      ) {
        throw new Error("Refusing to remove unsafe conversation brain path");
      }
      await fs.promises.rm(brainPath, { recursive: true, force: true });
    }

    AgyAgentClient.conversationsCache = null;
    if (AgyAgentClient.conversationExists(id)) {
      throw new Error("AGY did not remove all conversation data");
    }
  }

  static getConversationSummary(conversationId: string): AgyConversationSummary | undefined {
    const key = conversationId.trim().toLowerCase();
    if (!key) return undefined;
    return AgyAgentClient.listConversations().find(
      (summary) => summary.conversationId.toLowerCase() === key
    );
  }

  /** Normalize an AGY workspace URI/path into the same form as process.cwd(). */
  static normalizeWorkspacePath(workspace?: string): string {
    const raw = typeof workspace === "string" ? workspace.trim() : "";
    if (!raw) return "";
    try {
      // Only URI input is escaped. A literal "%20" in a vault name must
      // survive repeated comparisons with the already-normalized path.
      const filePath = /^file:\/\//i.test(raw) ? fileURLToPath(raw) : raw;
      return path.isAbsolute(filePath) ? path.resolve(filePath).replace(/\\/g, "/") : "";
    } catch {
      return "";
    }
  }

  static belongsToWorkspace(summary: AgyConversationSummary, workspace?: string): boolean {
    const target = AgyAgentClient.normalizeWorkspacePath(workspace);
    return !!target && summary.workspaceUris.some(
      (uri) => AgyAgentClient.normalizeWorkspacePath(uri) === target
    );
  }

  static getConversationWorkspaceStatus(
    conversationId: string,
    workspace?: string
  ): AgyConversationWorkspaceStatus {
    const id = conversationId.trim();
    if (!id || !AgyAgentClient.conversationExists(id)) return "missing";

    const target = AgyAgentClient.normalizeWorkspacePath(workspace);
    if (!target) return "unassigned";

    const summary = AgyAgentClient.getConversationSummary(id);
    if (!summary || summary.workspaceUris.length === 0) return "unassigned";
    return AgyAgentClient.belongsToWorkspace(summary, target) ? "current" : "foreign";
  }

  /**
   * Read AGY's persistent conversation metadata cache. The cache is the same
   * source used by the native `/resume` picker; the actual `.db` file check
   * keeps stale cache records out of Pimate's list.
   */
  static listConversations(cwd?: string): AgyConversationSummary[] {
    const dataDir = AgyAgentClient.getAgyDataDir();
    const metadataPath = path.join(dataDir, "cache", "conversation_metadata.json");
    const conversationsDir = path.join(dataDir, "conversations");
    const brainDir = path.join(dataDir, "brain");

    let metaSig = "";
    try {
      const stat = fs.statSync(metadataPath);
      metaSig = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      // Metadata cache may not exist.
    }
    let convDirMtime = 0;
    try {
      convDirMtime = fs.statSync(conversationsDir).mtimeMs;
    } catch {}
    let brainDirMtime = 0;
    try {
      brainDirMtime = fs.statSync(brainDir).mtimeMs;
    } catch {}

    const cached = AgyAgentClient.conversationsCache;
    let summaries: AgyConversationSummary[];
    if (
      cached &&
      cached.dataDir === dataDir &&
      cached.metaSig === metaSig &&
      cached.convDirMtime === convDirMtime &&
      cached.brainDirMtime === brainDirMtime
    ) {
      summaries = cached.summaries;
    } else {
      let metadata: Record<string, any> = {};
      try {
        const parsed = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
        if (parsed?.conversations && typeof parsed.conversations === "object") {
          metadata = parsed.conversations;
        }
      } catch {
        // AGY may be updating the cache, or an older version may not have it.
      }

      const conversationMtimes = new Map<string, number>();
      try {
        for (const name of fs.readdirSync(conversationsDir)) {
          const match = name.match(
            /^([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.db$/i
          );
          if (!match) continue;
          try {
            const stat = fs.statSync(path.join(conversationsDir, name));
            if (stat.isFile()) conversationMtimes.set(match[1].toLowerCase(), stat.mtimeMs);
          } catch {
            // A conversation can be removed while the directory is scanned.
          }
        }
      } catch {
        // The brain directory below may still contain recoverable sessions.
      }
      try {
        for (const name of fs.readdirSync(brainDir)) {
          if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(name)) {
            continue;
          }
          const key = name.toLowerCase();
          if (conversationMtimes.has(key)) continue;
          try {
            const stat = fs.statSync(path.join(brainDir, name));
            if (stat.isDirectory()) conversationMtimes.set(key, stat.mtimeMs);
          } catch {
            // A conversation can be removed while the directory is scanned.
          }
        }
      } catch {
        // Return records backed by the conversations directory when brain is unavailable.
      }

      summaries = [];
      for (const [key, record] of Object.entries(metadata)) {
        const summary = record?.summary;
        if (!summary || typeof summary !== "object") continue;

        const conversationId =
          typeof summary.ID === "string" && summary.ID.trim() ? summary.ID.trim() : key;
        const conversationKey = conversationId.toLowerCase();
        if (!conversationMtimes.has(conversationKey)) continue;

        const stepCount = Number(summary.NumSteps) || 0;
        // Match AGY's native picker behavior: empty startup shells are not
        // recoverable conversations and should not clutter the list.
        if (stepCount <= 0) continue;

        const workspaceUris = Array.isArray(summary.WorkspaceURIs)
          ? summary.WorkspaceURIs.filter((uri: unknown): uri is string => typeof uri === "string")
          : [];
        const updatedAt = Date.parse(
          typeof record.last_modified_time === "string"
            ? record.last_modified_time
            : typeof summary.UpdatedAt === "string"
              ? summary.UpdatedAt
              : ""
        );
        summaries.push({
          conversationId,
          title: typeof summary.Title === "string" ? summary.Title.trim() : "",
          preview: typeof summary.Preview === "string" ? summary.Preview.trim() : "",
          mtime: Number.isFinite(updatedAt) ? updatedAt : conversationMtimes.get(conversationKey) || 0,
          stepCount,
          workspaceUris,
        });
      }
      summaries.sort((a, b) => b.mtime - a.mtime);
      AgyAgentClient.conversationsCache = {
        dataDir,
        metaSig,
        convDirMtime,
        brainDirMtime,
        summaries,
      };
    }

    if (cwd) {
      // Do not treat AGY's unscoped print-mode records as belonging to the
      // current vault. Pimate has its own ownership index for records it
      // created or the user explicitly imports; this low-level method only
      // trusts an explicit AGY workspace URI.
      return summaries.filter((summary) =>
        AgyAgentClient.belongsToWorkspace(summary, cwd)
      );
    }

    return [...summaries];
  }

  static getCachedQuotaStatus(
    activeEmail = resolveActiveAgyAccountEmail()
  ): AgyQuotaStatus | null {
    if (AgyAgentClient.quotaCache?.data && AgyAgentClient.quotaCache.email === activeEmail) {
      return AgyAgentClient.quotaCache.data;
    }
    return readCachedAgyQuotaStatus();
  }

  private static getModelsDiskCachePath(): string {
    const home = process.env.HOME || os.homedir();
    return path.join(home, ".pimate", "agy-models-cache.json");
  }

  private static getModelsDiskCacheKey(cacheKey: string): string {
    return `${cacheKey}\u0000${resolveActiveAgyAccountEmail() || ""}`;
  }

  private static readModelsDiskCache(cacheKey: string): PiModel[] | null {
    if (isNodeTestEnvironment()) return null;
    try {
      const raw = fs.readFileSync(AgyAgentClient.getModelsDiskCachePath(), "utf8");
      const parsed = JSON.parse(raw) as {
        key?: string;
        updatedAt?: number;
        models?: PiModel[];
      };
      if (
        parsed?.key !== AgyAgentClient.getModelsDiskCacheKey(cacheKey) ||
        typeof parsed.updatedAt !== "number" ||
        Date.now() - parsed.updatedAt > AGY_MODELS_DISK_CACHE_TTL_MS ||
        !Array.isArray(parsed.models) ||
        parsed.models.length === 0
      ) {
        return null;
      }
      return parsed.models;
    } catch {
      return null;
    }
  }

  private static writeModelsDiskCache(cacheKey: string, models: PiModel[]): void {
    if (isNodeTestEnvironment() || models.length === 0) return;
    try {
      const filePath = AgyAgentClient.getModelsDiskCachePath();
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(
        filePath,
        JSON.stringify({
          key: AgyAgentClient.getModelsDiskCacheKey(cacheKey),
          updatedAt: Date.now(),
          models,
        }),
        "utf8"
      );
    } catch {
      /* disk cache is best-effort */
    }
  }

  private static invalidateMemoryCaches(): void {
    this.cacheRevision++;
    this.quotaRevision++;
    AgyAgentClient.modelsCache.clear();
    AgyAgentClient.modelsCacheExpiresAt.clear();
    AgyAgentClient.modelsRequests.clear();
    AgyAgentClient.quotaCache = null;
    AgyAgentClient.quotaRequest = null;
    AgyAgentClient.authStatusCache = null;
    this.lastCliCalibrationAttemptAt = 0;
    this.cliCalibrationPromise = null;
  }

  static clearModelsCache(): void {
    this.invalidateMemoryCaches();
    if (!isNodeTestEnvironment()) {
      clearCachedAgyQuotaStatus();
      try {
        fs.rmSync(AgyAgentClient.getModelsDiskCachePath(), { force: true });
      } catch {
        /* best-effort cleanup */
      }
    }
  }

  /**
   * Query available models from `agy models`.
   * Coalesces concurrent requests and caches non-empty results for 5 minutes.
   */
  static getAvailableModels(
    userAgyPath?: string,
    options: { force?: boolean } = {}
  ): Promise<PiModel[]> {
    const resolved = resolveAgySpawn(userAgyPath);
    const marker = this.syncAccountMarker();
    const cacheKey = [resolved.cmd, ...resolved.scriptArgs].join("\u0000");
    const now = Date.now();

    if (!options.force) {
      const cached = AgyAgentClient.modelsCache.get(cacheKey);
      const expiresAt = AgyAgentClient.modelsCacheExpiresAt.get(cacheKey) || 0;
      if (cached && cached.length > 0 && expiresAt > now) {
        return Promise.resolve([...cached]);
      }
      if (!cached || cached.length === 0) {
        const diskCached = AgyAgentClient.readModelsDiskCache(cacheKey);
        if (diskCached && diskCached.length > 0) {
          AgyAgentClient.modelsCache.set(cacheKey, diskCached);
          AgyAgentClient.modelsCacheExpiresAt.set(
            cacheKey,
            now + AGY_MODELS_CACHE_TTL_MS
          );
          return Promise.resolve([...diskCached]);
        }
      }
      const pending = AgyAgentClient.modelsRequests.get(cacheKey);
      if (pending) {
        return pending.then((models) => [...models]);
      }
    }

    const revision = this.cacheRevision;
    const promise: Promise<PiModel[]> = new Promise<PiModel[]>((resolve) => {
      execFile(
        resolved.cmd,
        [...resolved.scriptArgs, "models"],
        { timeout: 30_000, env: process.env },
        (err, stdout) => {
          if (err || !stdout || revision !== this.cacheRevision ||
              marker !== this.syncAccountMarker() || this.modelsRequests.get(cacheKey) !== promise) {
            return resolve([]);
          }

          const models = parseAgyModelsOutput(stdout);
          if (models.length > 0) {
            AgyAgentClient.modelsCache.set(cacheKey, models);
            AgyAgentClient.modelsCacheExpiresAt.set(
              cacheKey,
              Date.now() + AGY_MODELS_CACHE_TTL_MS
            );
            AgyAgentClient.writeModelsDiskCache(cacheKey, models);
          }
          resolve(models);
        }
      );
    }).finally(() => {
      if (AgyAgentClient.modelsRequests.get(cacheKey) === promise) {
        AgyAgentClient.modelsRequests.delete(cacheKey);
      }
    });

    AgyAgentClient.modelsRequests.set(cacheKey, promise);
    return promise.then((models) => [...models]);
  }

  static inspectInstallation(userAgyPath?: string): Promise<AgentCliInstallation> {
    const resolved = resolveAgySpawn(userAgyPath);
    return inspectAgentCli(resolved.cmd, resolved.scriptArgs);
  }

  /** Check CLI availability and whether the model catalog is accessible. */
  static async checkAuthStatus(
    userAgyPath?: string,
    options: { force?: boolean; installation?: Promise<AgentCliInstallation> } = {}
  ): Promise<{ installed: boolean; authenticated: boolean | null; version?: string; error?: string }> {
    const resolved = resolveAgySpawn(userAgyPath);
    const marker = this.syncAccountMarker();
    const revision = this.cacheRevision;
    const cacheKey = [resolved.cmd, ...resolved.scriptArgs].join("\u0000");

    const suppliedInstallation = await options.installation;
    if (suppliedInstallation && suppliedInstallation.state !== "ready") {
      return { installed: false, authenticated: null };
    }
    if (!options.force && this.authStatusCache && this.authStatusCache.path === cacheKey && this.authStatusCache.expiresAt > Date.now()) {
      return this.authStatusCache.value;
    }

    const install = suppliedInstallation ?? await inspectAgentCli(resolved.cmd, resolved.scriptArgs);
    if (install.state !== "ready") return { installed: false, authenticated: null };

    // 2. Reuse cached/in-flight models when available to avoid spawning a
    // second `agy models` process concurrently with the settings dropdown.
    if (!options.force) {
      const cached = AgyAgentClient.modelsCache.get(cacheKey);
      const expiresAt = AgyAgentClient.modelsCacheExpiresAt.get(cacheKey) || 0;
      if (cached && cached.length > 0 && expiresAt > Date.now()) {
        return {
          installed: true,
          authenticated: true,
          version: install.version,
        };
      }
      const pending = AgyAgentClient.modelsRequests.get(cacheKey);
      if (pending) {
        const models = await pending;
        if (models.length > 0) {
          return {
            installed: true,
            authenticated: true,
            version: install.version,
          };
        }
      }
    }

    // 3. Check auth by querying models
    const authRes = await new Promise<{ status: boolean | null; error?: string }>((res) => {
      execFile(
        resolved.cmd,
        [...resolved.scriptArgs, "models"],
        { timeout: 30_000, env: process.env },
        (err, stdout, stderr) => {
          const diagnostic = [stderr?.trim(), err?.message].filter(Boolean).join(" ");
          if (err || !stdout) {
            // `agy models` is a network/service probe, not a reliable local
            // OAuth check. Treat transient failures as unknown instead of
            // telling the user that their cached credentials are invalid.
            if (/not (?:logged|signed) in|sign[- ]?in required|login required|no (?:valid )?credentials|unauthorized|\b401\b/i.test(diagnostic)) {
              return res({ status: false, error: diagnostic });
            }
            return res({ status: null, error: diagnostic || "Could not query available models" });
          }
          const parsedModels = parseAgyModelsOutput(stdout);
          if (parsedModels.length > 0 && revision === this.cacheRevision &&
              marker === this.syncAccountMarker() && !this.modelsRequests.has(cacheKey)) {
            AgyAgentClient.modelsCache.set(cacheKey, parsedModels);
            AgyAgentClient.modelsCacheExpiresAt.set(
              cacheKey,
              Date.now() + AGY_MODELS_CACHE_TTL_MS
            );
            return res({ status: true });
          }
          // If models list contains known model names or has at least 1 model
          if (stdout.includes("gemini") || stdout.includes("claude") || stdout.includes("gpt")) {
            return res({ status: true });
          }
          res({ status: null, error: "agy returned no recognizable model list" });
        }
      );
    });

    const result = {
      installed: true,
      authenticated: authRes.status,
      version: install.version,
      error: authRes.error,
    };
    if (result.authenticated === true && revision === this.cacheRevision && marker === this.syncAccountMarker()) {
      this.authStatusCache = {
        path: cacheKey,
        expiresAt: Date.now() + 60_000,
        value: result,
      };
    }
    return result;
  }

  private static queryCliUsageGroups(
    resolved: { cmd: string; scriptArgs: string[] },
    expectedEmail: string
  ): Promise<RpcResponse<AgyQuotaStatus>> {
    const revision = this.quotaRevision;
    const startedAt = performance.timeOrigin + performance.now();
    if (resolveActiveAgyAccountEmail({}, true) !== expectedEmail) {
      return Promise.resolve({
        type: "response",
        command: "usage",
        success: false,
        error: "AGY account changed while reading quota",
      });
    }
    return new Promise<RpcResponse<AgyQuotaStatus>>((resolve) => {
      execFile(
        resolved.cmd,
        [...resolved.scriptArgs, "-p", "/usage", "--output-format", "json"],
        { timeout: 30_000, env: process.env, maxBuffer: 2 * 1024 * 1024 },
        (err, stdout, stderr) => {
          const diagnostic = [stderr?.trim(), err?.message].filter(Boolean).join(" ");
          if (err && !stdout?.trim()) {
            resolve({
              type: "response",
              command: "usage",
              success: false,
              error: diagnostic || "Could not query AGY quota",
            });
            return;
          }

          try {
            const payload = JSON.parse(stdout.trim());
            if (payload?.status !== "SUCCESS") {
              throw new Error(payload?.error || diagnostic || "AGY quota query failed");
            }
            const rawGroups = payload?.command?.data?.groups;
            if (!Array.isArray(rawGroups)) {
              throw new Error("AGY returned no quota groups");
            }
            const groups: AgyQuotaGroup[] = rawGroups
              .filter((group: any) => group && typeof group.name === "string")
              .map((group: any) => ({
                name: group.name.trim(),
                description:
                  typeof group.description === "string" ? group.description.trim() : undefined,
                buckets: Array.isArray(group.buckets)
                  ? group.buckets
                      .filter((bucket: any) =>
                        bucket &&
                        typeof bucket.name === "string" &&
                        typeof bucket.remaining_fraction === "number" &&
                        bucket.remaining_fraction >= 0 && bucket.remaining_fraction <= 1
                      )
                      .map((bucket: any) => {
                        const rawReset =
                          typeof bucket.reset_time === "string" ? bucket.reset_time.trim() : "";
                        const resetMs = rawReset ? Date.parse(rawReset) : NaN;
                        return {
                          id: typeof bucket.id === "string" ? bucket.id : bucket.name,
                          name: bucket.name.trim(),
                          window: typeof bucket.window === "string" ? bucket.window : "",
                          remainingFraction: Math.max(
                            0,
                            Math.min(1, bucket.remaining_fraction)
                          ),
                          resetTime:
                            Number.isFinite(resetMs) && resetMs > 86_400_000 ? rawReset : undefined,
                        };
                      })
                  : [],
              }))
              .filter((group: AgyQuotaGroup) => group.buckets.length > 0);
            if (groups.length === 0) throw new Error("AGY returned no quota buckets");

            if (revision !== this.quotaRevision || resolveActiveAgyAccountEmail({}, true) !== expectedEmail) {
              resolve({
                type: "response",
                command: "usage",
                success: false,
                error: "AGY account changed while reading quota",
              });
              return;
            }
            const data = applyCliUsageGroupsToAccountStore(groups, {}, expectedEmail, startedAt);
            resolve({ type: "response", command: "usage", success: true, data });
          } catch (parseError) {
            resolve({
              type: "response",
              command: "usage",
              success: false,
              error:
                parseError instanceof Error
                  ? parseError.message
                  : diagnostic || "Invalid AGY quota response",
            });
          }
        }
      );
    });
  }

  private static scheduleCliQuotaCalibration(
    resolved: { cmd: string; scriptArgs: string[] },
    cacheKey: string,
    expectedEmail: string
  ): void {
    if (
      process.env.NODE_TEST_CONTEXT ||
      process.execArgv.includes("--test") ||
      process.argv.includes("--test") ||
      this.cliCalibrationPromise
    ) {
      return;
    }
    this.lastCliCalibrationAttemptAt = Date.now();
    const revision = this.quotaRevision;
    const run = this.queryCliUsageGroups(resolved, expectedEmail)
      .then((res) => {
        if (
          this.quotaRevision === revision &&
          res.success &&
          res.data &&
          res.data.groups.length > 0 &&
          resolveActiveAgyAccountEmail({}, true) === expectedEmail
        ) {
          this.quotaCache = {
            path: cacheKey,
            email: expectedEmail,
            expiresAt: Date.now() + 120_000,
            data: res.data,
          };
          for (const listener of this.quotaCalibratedListeners) {
            try {
              listener(res.data);
            } catch {
              /* ignore listener error */
            }
          }
        }
      })
      .catch(() => {
        /* background calibration is best-effort */
      })
      .finally(() => {
        if (this.cliCalibrationPromise === run) {
          this.cliCalibrationPromise = null;
        }
      });
    this.cliCalibrationPromise = run;
  }

  /**
   * Query AGY's read-only `/usage` command in print mode. AGY 1.1.x returns a
   * structured quota payload here without starting an agent turn, consuming
   * quota, or creating a conversation record.
   */
  static getQuotaStatus(
    userAgyPath?: string,
    options: { force?: boolean; manual?: boolean } = {}
  ): Promise<RpcResponse<AgyQuotaStatus>> {
    const resolved = resolveAgySpawn(userAgyPath);
    this.syncAccountMarker();
    const activeEmail = resolveActiveAgyAccountEmail({}, options.force === true);
    const quotaCacheKey = (email: string) =>
      [resolved.cmd, ...resolved.scriptArgs, email].join("\u0000");
    const cacheKey = quotaCacheKey(activeEmail);
    const now = Date.now();
    if (
      !options.force &&
      this.quotaCache &&
      this.quotaCache.path === cacheKey &&
      this.quotaCache.expiresAt > now
    ) {
      return Promise.resolve({
        type: "response",
        command: "usage",
        success: true,
        data: this.quotaCache.data,
      });
    }
    const pending = this.quotaRequest;
    if (pending?.path === cacheKey && (!options.manual || pending.manual) &&
      (!options.force || (pending.forced && now - pending.startedAt < 1000))) {
      return pending.promise;
    }

    const revision = ++this.quotaRevision;
    const superseded: RpcResponse<AgyQuotaStatus> = {
      type: "response", command: "usage", success: false, error: "AGY quota request superseded",
    };
    const promise = (async (): Promise<RpcResponse<AgyQuotaStatus>> => {
      try {
        const direct = await fetchDirectAgyQuotaStatus();
        if (revision !== this.quotaRevision) return superseded;
        if (direct.ok && direct.email && direct.data && direct.data.groups.length > 0
          && direct.email === activeEmail && resolveActiveAgyAccountEmail({}, true) === activeEmail) {
          const directEmail = direct.email;
          const directCacheKey = quotaCacheKey(directEmail);
          this.quotaCache = {
            path: directCacheKey,
            email: directEmail,
            expiresAt: Date.now() + 120_000,
            data: direct.data,
          };
          if (direct.missingAuthoritativeGemini7d) {
            const nowMs = Date.now();
            const neverCalibrated = !direct.fullCalibratedAtMs;
            const ttlExpired =
              !direct.fullCalibratedAtMs ||
              nowMs - direct.fullCalibratedAtMs >= AGY_CLI_USAGE_CALIBRATION_TTL_MS;
            const retryCool = nowMs - this.lastCliCalibrationAttemptAt >= 30_000;
            if ((options.manual || neverCalibrated || ttlExpired) && (options.manual || retryCool)) {
              this.scheduleCliQuotaCalibration(resolved, directCacheKey, directEmail);
            }
          }
          return { type: "response", command: "usage", success: true, data: direct.data };
        }
      } catch {
        /* fallback to agy -p /usage */
      }

      if (revision !== this.quotaRevision) return superseded;
      const cliRes = await this.queryCliUsageGroups(resolved, activeEmail);
      if (revision !== this.quotaRevision) return superseded;
      if (cliRes.success && cliRes.data) {
        if (resolveActiveAgyAccountEmail({}, true) !== activeEmail) {
          return { type: "response", command: "usage", success: false, error: "AGY account changed while reading quota" };
        }
        this.quotaCache = {
          path: cacheKey,
          email: activeEmail,
          expiresAt: Date.now() + 120_000,
          data: cliRes.data,
        };
      }
      return cliRes;
    })();

    this.quotaRequest = {
      path: cacheKey, forced: !!options.force, manual: !!options.manual, startedAt: now, promise,
    };
    void promise.then(
      () => {
        if (this.quotaRequest?.promise === promise) this.quotaRequest = null;
      },
      () => {
        if (this.quotaRequest?.promise === promise) this.quotaRequest = null;
      }
    );
    return promise;
  }
}
