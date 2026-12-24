import {
  ItemView,
  WorkspaceLeaf,
  Notice,
  MarkdownRenderer,
  Component,
  FileSystemAdapter,
  Modal,
  App,
  SuggestModal,
  TFile,
  TFolder,
  MarkdownView,
  Menu,
  setIcon,
} from "obsidian";
import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { createHash, randomUUID } from "crypto";
import { basename, dirname, join, relative } from "path";
import { homedir } from "os";
import type PiAgentPlugin from "./main";
import { piKeyForProvider, readPiAuth } from "./PiAuthFile";
import { ChatScrollFollower } from "./ChatScrollFollower";
import type {
  AgyConversationIndexEntry,
  AgyConversationScopeOverride,
} from "./PiAgentSettings";
import type { AgentEngine } from "./PiAgentSettings";
import { AGENT_BRANDS } from "./AgentBrandIcons";
import type { DshHistoryCursor } from "./DshHistory";
import { DshAgentClient } from "./DshAgentClient";
import {
  dshUsageCachePath,
  scanDshUsageIncremental,
  type DshUsageCacheFile,
} from "./DshUsageStore";
import {
  PiAgentClient,
  type RpcEvent,
  type AssistantMessageEvent,
  type MessageContent,
  type Message as PiHistoryMessage,
  type ForkMessage,
  type SessionEntry,
  type PiModel as PiModelFromClient,
} from "./PiAgentClient";
import {
  AgyAgentClient,
  DEFAULT_AGY_MODEL_ID,
  buildAgyModelMeta,
  clampAgyEffortForModel,
  formatAgyModelDisplayName,
  formatAgyOrchestratorSummary,
  getAgyOrchestratorExecutorFamilies,
  groupAgyModelsByFamily,
  isAgyFixedEffortModel,
  isAgyEffortLevel,
  normalizeAgyOrchestratorConfig,
  parseAgyModelEffortSuffix,
  pickAgyTitleModel,
  readAgyCliOrchestratorDefaults,
  resolveAgyFamilyVariant,
  resolveAgyOrchestratorPlannerFamily,
  type AgyOrchestratorConfig,
  type AgyConversationSummary,
  type AgyConversationWorkspaceStatus,
} from "./AgyAgentClient";
import {
  AGY_GEMINI_PRICING_SOURCE,
  calculateAgyCost,
  getAgyAccountingTotal,
} from "./AgyPricing";
import {
  AgyUsageStore,
  expandAgyUsageDeltasWithTranscripts,
  getAgyUsageStorePath,
  type AgyUsageSnapshot,
  type AgyUsageTotals,
} from "./AgyUsageStore";
import {
  evaluateTopbarSpeed,
  extractAgyTopbarQuotaBadge,
  formatTopbarTokens,
  getCachedPiProviderQuota,
  resolvePiProviderQuota,
  resolveQuotaRingColor,
  type TopbarQuotaBadge,
} from "./PimateTopbarMetrics";
import {
  AgyRequestStore,
  getAgyRequestStorePath,
  type AgyRequestRecord,
} from "./AgyRequestStore";
import {
  buildActivityDashboardDataset,
  renderPimateUsageDashboard,
  type ActivityDashboardDataset,
  type DashboardEngineScope,
} from "./PimateUsageDashboard";
import { computeHitRate, isNewPiUsageRecord, type PiUsageRecord } from "./UsageAccounting";
import { normalizeAgyFileLinks } from "./AgyFileLinkUtils";
import {
  extractAgyVaultImagePaths,
  getMessageImages,
  stripPiImageDimensionNotes,
  type MessageImage,
} from "./PimateMessageImages";
import {
  getVaultFileExtension,
  getVaultFileIcon,
  getVaultFileTypeLabel,
  isVaultContextFilePath,
  isVaultContextFolderPath,
} from "./PimateContextUtils";

export type AgentClient = PiAgentClient | AgyAgentClient;

import {
  isPiCommandFromPath,
  type PiCommandInfo,
} from "./PiCommandUtils";
import { SessionTreeModal } from "./SessionTreeModal";
import { getPimateUiText } from "./PimateUiText";

export { AgyAgentClient };
export const PI_AGENT_VIEW_TYPE = "pimate-chat-view";

// ─── Message Rendering Types ────────────────────────────────────────────

// Use Pi model metadata from the client (includes reasoning / thinkingLevelMap).
// Re-exported here to keep local usage ergonomic.
type PiModel = PiModelFromClient;

interface ExpandedSkillMessage {
  name: string;
  location: string;
  content: string;
  args: string;
}

// Pi's `get_commands` RPC intentionally returns only extension commands,
// prompt templates, and skills. These operations exist on the RPC protocol
// itself, so Pimate supplies them to the same slash-command picker and
// dispatches them directly instead of sending literal `/compact` text to a
// model.
const PIMATE_BUILTIN_COMMANDS: readonly PiCommandInfo[] = [
  { name: "compact", description: "Compress the current conversation context", source: "pimate" },
  { name: "model", description: "Choose the active model", source: "pimate" },
  { name: "fork", description: "Fork from an earlier user prompt", source: "pimate" },
  { name: "tree", description: "Open the current session tree", source: "pimate" },
  { name: "reload", description: "Reload Pi extensions, prompts, and skills", source: "pimate" },
  { name: "export", description: "Export the session (use `html` for HTML)", source: "pimate" },
  { name: "new", description: "Start a new conversation", source: "pimate" },
  { name: "clone", description: "Clone the current branch", source: "pimate" },
  { name: "stats", description: "Show current session statistics", source: "pimate" },
];

function supportsBuiltin(engine: AgentEngine, name: string, args = ""): boolean {
  if (engine === "pi") return true;
  if (name === "compact") return engine === "antigravity";
  if (name === "export") return args.trim().toLowerCase() !== "html";
  return name === "model" || name === "new" || name === "stats";
}

function builtinCommandsFor(engine: AgentEngine = "pi"): PiCommandInfo[] {
  return PIMATE_BUILTIN_COMMANDS
    .filter(command => supportsBuiltin(engine, command.name))
    .map(command => engine !== "pi" && command.name === "export"
      ? { ...command, description: "Export the session as a Markdown note" }
      : command);
}

interface ResumeSessionItem {
  path: string;
  label: string;
  mtime: number;
  preview?: string;
  engine?: AgentEngine;
  conversationId?: string;
  agyHistoryScope?: "current" | "unassigned" | "other";
}

interface AgyHistoryBuckets {
  current: ResumeSessionItem[];
  unassigned: ResumeSessionItem[];
  all: ResumeSessionItem[];
}

interface ResumeSessionPreviewCacheEntry {
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  preview: string | null;
}

const SESSION_PREVIEW_MAX_BYTES = 128 * 1024;
const PI_HISTORY_TAIL_BYTES = 2 * 1024 * 1024;
const PI_LINEAR_FAST_PATH_MIN_BYTES = 256 * 1024;
const MAX_HISTORY_TOOL_RESULT_CHARS = 8_000;
const AGY_HISTORY_LIST_CACHE_MS = 10_000;
// AGY's stream-json input currently accepts text content blocks only. Pasted
// images are materialized here so AGY can read them from the active vault.
const AGY_IMAGE_ATTACHMENT_DIR = "999agy对话图片";
// Reuse one hidden AGY conversation for title requests, then rotate it before
// its accumulated context starts affecting title quality or startup latency.
const AGY_TITLE_SESSION_MAX_TURNS = 40;

interface ParsedSnippet {
  title: string;
  content: string;
  group?: string;
}

interface ContextItem {
  id: string;
  type: "file" | "folder" | "selection" | "image";
  label: string;
  value: string;
  mimeType?: string;
  extension?: string;
}

interface ChatTab {
  id: string;
  label: string;
  showNumberOnly?: boolean;
  pendingManualTitle?: string;
  pendingAutoTitle?: string;
  titleRequest?: symbol;
  titleClient?: AgentClient;
  changingSession?: boolean;
  restoringKey?: string;
  statsSeq?: number;
  engine?: AgentEngine;
  client: AgentClient | null;
  isStreaming: boolean;
  activityNotice?: "completed" | "error";
  piFailure?: string;
  piCancelled?: boolean;
  reviewGeneration?: number;
  queueCount?: number;
  pendingUIRequests?: Array<{ event: RpcEvent; client: AgentClient }>;
  steeringCount?: number;
  followUpCount?: number;
  modelProvider?: string;
  modelId?: string;
  thinkingLevel?: string;
  agyOrchestrator?: AgyOrchestratorConfig;
  // Last known model metadata reported by Pi (only in memory; do not persist).
  // Used to derive available thinking levels without re-querying every popup.
  piModelMeta?: PiModel | null;
  // Monotonic counter incremented before each Pi state sync; stale responses
  // (older sequence) are discarded.
  syncSeq?: number;
  speedStartedAt?: number | null;
  speedEstimatedTokens?: number;
  speedHideAt?: number | null;
  lastSpeedTps?: number | null;
  speedWaiting?: boolean;
  sessionFile?: string;
  sessionId?: string;
  restored?: boolean;
  // True only when get_entries found entries outside the active leaf path.
  // Such sessions must keep using branch-aware RPC reloads after each turn.
  requiresBranchHistoryRpc?: boolean;
  // Last authoritative Pi branch, kept only while its client/session is alive.
  historySnapshot?: { client: AgentClient; sessionFile?: string; sessionId?: string; messages: any[]; total: number; complete: boolean; partialHistory?: boolean };
  isCompacting?: boolean;
  reloadInFlight?: boolean;
  piCredentialsDirty?: boolean;
  piHasMessages?: boolean;
  engineSwitch?: { ready: Promise<AgentClient | null> };
  pendingSend?: symbol;
  attachmentReads?: number;
  savingImages?: boolean;
  abortInFlight?: boolean;
  hardSteerInFlight?: boolean;
  sendsInFlight?: number;
  // Composer state belongs to the tab even though the view reuses one visible
  // textarea and context row for the active tab.
  draft?: string;
  contextItems?: ContextItem[];
  pendingUserImages?: Array<{ data: string; mimeType: string }>;
  smartReviewContinues?: number;
  smartReviewOriginalGoal?: string | null;
}

interface InlineEditReviewResult {
  action: "apply" | "reject" | "regenerate";
  replacement?: string;
}

interface RenderedMessage {
  id: string;
  entryId?: string;
  role: string;
  el: HTMLElement;
  contentEl: HTMLElement;
  forkBtn?: HTMLButtonElement;
  steerBtn?: HTMLButtonElement;
  // For streaming assistant messages
  textBlock?: HTMLElement;
  thinkingBlock?: HTMLElement;
  thinkingContent?: HTMLElement;
  toolBlocks?: Map<string, HTMLElement>;
}

interface PendingQueuedMessage {
  rendered: RenderedMessage;
  rpcMessage: string;
  userInput: string;
  images: Array<{ data: string; mimeType: string }>;
}

interface MentionEntry {
  kind: "file" | "folder";
  file?: TFile;
  folder?: TFolder;
  score: number;
  path: string;
  name: string;
}

export class PiAgentView extends ItemView {
  plugin: PiAgentPlugin;
  client: AgentClient | null = null;
  private chatContainer: HTMLElement | null = null;
  private messageNavEl: HTMLElement | null = null;
  private inputAreaEl: HTMLElement | null = null;
  private inputEl: HTMLTextAreaElement | null = null;
  private streamingTextEl: HTMLElement | null = null;
  private streamingCursorEl: HTMLElement | null = null;
  private streamRenderVersions = new WeakMap<HTMLElement, number>();
  private tabStarts = new Map<ChatTab, Promise<void>>();
  private closingTabClients = new Map<AgentClient, { sessionKey?: string; cleanup: Promise<void> }>();
  private deletingAgyConversations = new Set<string>();
  private deletingPiSessions = new Set<string>();
  private tabTrimPromise?: Promise<void>;
  private retryTabTrim = false;
  private agyDisablePending = false;
  private viewClosed = false;
  private historyLoadSeq = 0;
  private sessionTabsEl: HTMLElement | null = null;
  private readonly tabButtons = new Map<ChatTab, HTMLButtonElement>();
  private extensionModal?: { modal: Modal; tab: ChatTab; client: AgentClient; eventId: string };
  private contextRowEl: HTMLElement | null = null;
  private imagePreviewEl: HTMLElement | null = null;
  private widgetEl: HTMLElement | null = null;
  private historyBtnEl: HTMLElement | null = null;
  private abortBtn: HTMLButtonElement | null = null;
  private steerBtn: HTMLButtonElement | null = null;
  private statusBar: HTMLElement | null = null;
  private topbarMetricsEl: HTMLElement | null = null;
  private topbarQuotaEl: HTMLElement | null = null;
  private topbarQuotaRingFillEl: SVGCircleElement | null = null;
  private topbarQuotaLine1El: HTMLElement | null = null;
  private topbarQuotaLine2El: HTMLElement | null = null;
  private speedEl: HTMLElement | null = null;
  private speedIconEl: HTMLElement | null = null;
  private speedWaitEl: HTMLElement | null = null;
  private speedTextEl: HTMLElement | null = null;
  private lastSettledSpeedTps: number | null = null;
  private topbarTokensEl: HTMLElement | null = null;
  private topbarTokensValEl: HTMLElement | null = null;
  private topbarTokensTimer: number | null = null;
  private topbarQuotaSeq = 0;
  private topbarTokensSeq = 0;
  private unsubQuotaCalibrated: (() => void) | null = null;
  private speedStartedAt: number | null = null;
  private speedEstimatedTokens = 0;
  private speedTimer: number | null = null;
  private speedHideTimer: number | null = null;
  private footerEngineButton: HTMLButtonElement | null = null;
  private footerModelLabel: HTMLElement | null = null;
  private footerModelDropdown: HTMLElement | null = null;
  private effortSelector: HTMLElement | null = null;
  private effortGearsEl: HTMLElement | null = null;
  private footerEffortCurrent: HTMLElement | null = null;
  private footerEffortOptions: HTMLElement | null = null;
  private compactedContextActive = false;
  private footerContextEl: HTMLElement | null = null;
  private footerContextFillEl: SVGCircleElement | null = null;
  private footerContextPercentEl: HTMLElement | null = null;
  private smartReviewToggleEl: HTMLElement | null = null;
  // Tab ids for which automatic title generation has already been requested.
  // A title is generated at most once per new tab, while manual titles remain
  // authoritative in settings.sessionTitles.
  private agyTitleGenerationTail: Promise<void> = Promise.resolve();
  private renderedMessages: RenderedMessage[] = [];
  private chatRenderComponents = new Map<HTMLElement, Component>();
  private streamPreviewComponent: Component | null = null;
  // History paging (used for fast file-based load of large sessions).
  private historyShownCount = 0;     // currently displayed
  private historyTotalCount = 0;     // total messages in file
  private historyHasMoreRemote = false;
  private historyBannerEl: HTMLElement | null = null;
  private historyPrependAnchorEl: HTMLElement | null = null;
  private historyPrependInsertIndex = 0;
  // Retain the complete Pi active branch or AGY transcript snapshot so
  // paging never falls back to Pi's flattened JSONL parser.
  private activeBranchHistory: any[] | null = null;
  private agyHistoryBefore?: number;
  private dshHistoryCursor?: DshHistoryCursor;
  // Session previews only need the beginning of each JSONL file. Cache them
  // until the file changes so opening/closing the history panel is cheap.
  private readonly resumeSessionPreviewCache = new Map<
    string,
    ResumeSessionPreviewCacheEntry
  >();
  private tabs: ChatTab[] = [];
  private activeTabId: string | null = null;
  // A tab switch can involve several async RPCs. Only the newest switch is
  // allowed to publish its client/history back into the shared view state.
  private tabSwitchSeq = 0;
  private historyPanelEl: HTMLElement | null = null;
  private modelPopupEl: HTMLElement | null = null;
  private effortPopupEl: HTMLElement | null = null;
  private modelPopupSeq = 0;
  private effortPopupSeq = 0;
  private effortPopupPending = false;
  private isHistoryOpen = false;
  private historyPanelRevision = 0;
  private historySearchQuery = "";
  private historySearchTimer: ReturnType<typeof setTimeout> | null = null;
  // AGY's own cache is global. Keep a short-lived view cache after Pimate has
  // classified records by this vault, so reopening the history panel does not
  // repeatedly scan AGY metadata and the usage journal.
  private agyHistoryScope: "current" | "unassigned" | "all" = "current";
  private agyHistoryCache: {
    workspacePath: string;
    createdAt: number;
    buckets: AgyHistoryBuckets;
  } | null = null;
  private agyHistoryLoad?: { workspacePath: string; task: Promise<AgyHistoryBuckets> };
  private nextTabNumber = 1;
  private contextItems: ContextItem[] = [];
  private isStreaming = false;
  // A hard steer is intentionally different from Pi's native `steer`: it
  // first aborts the current stream, then starts a replacement prompt.
  private pendingQueuedMessages: PendingQueuedMessage[] = [];
  private currentAssistantMsg: RenderedMessage | null = null;
  private currentTextBlock: HTMLElement | null = null;
  private currentThinkingBlock: HTMLElement | null = null;
  private currentThinkingContent: HTMLElement | null = null;
  private thinkingStartedAt: number | null = null;
  private thinkingTimer: number | null = null;
  private shouldAutoScroll = true;
  private pendingUIRequests = new Map<string, (value: unknown) => void>();
  // Pi get_fork_messages is the sole authority for card-level Fork actions.
  private forkMessagesByEntryId = new Map<string, ForkMessage>();
  private forkScopeVersion = 0;

  // ─── Stream Render Helper States ────────────────────────────────────
  private lastRenderTime = 0;
  private renderTimeout: number | null = null;
  private currentRawText = "";
  private currentBlockRawText = "";

  // ─── Autocomplete Mention Helper States ─────────────────────────────
  private mentionDropdown: HTMLElement | null = null;
  private filteredMentionFiles: MentionEntry[] = [];
  private activeMentionIndex = 0;
  private mentionQueryStart = -1;

  // ─── Autocomplete Slash Command Helper States ───────────────────────
  private commandDropdown: HTMLElement | null = null;
  private filteredCommands: PiCommandInfo[] = [];
  private activeCommandIndex = 0;
  private commandQueryStart = -1;
  private availableCommands: PiCommandInfo[] = [...PIMATE_BUILTIN_COMMANDS];
  private commandLoadPromise: Promise<void> | null = null;
  private commandLoadClient: AgentClient | null = null;
  private commandCatalogClient: AgentClient | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: PiAgentPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  setInputText(text: string): void {
    if (!this.inputEl) return;
    this.inputEl.value = text;
    this.resizeInputEl();
    this.inputEl.focus();
  }

  prependInputText(text: string): void {
    if (!this.inputEl) return;
    this.inputEl.value = text + this.inputEl.value;
    this.resizeInputEl();
    this.inputEl.focus();
  }

  appendInputText(text: string): void {
    if (!this.inputEl) return;
    const needsSpace = this.inputEl.value.length > 0 && !/\s$/.test(this.inputEl.value);
    this.inputEl.value = `${this.inputEl.value}${needsSpace ? " " : ""}${text}`;
    this.resizeInputEl();
    this.inputEl.focus();
  }

  private resizeInputEl(): void {
    if (!this.inputEl) return;
    this.inputEl.setCssProps({ height: "auto" });
    // 限制最大高度为 240px，防止高度占满整个聊天视口
    this.inputEl.setCssProps({ height: `${Math.min(this.inputEl.scrollHeight, 240)}px` });
  }

  focusComposer(): void {
    this.inputEl?.focus();
  }

  private runAsync(task: () => Promise<void>): void {
    void task().catch((err: unknown) => {
      console.error("[pimate] async action failed", err);
      new Notice(err instanceof Error ? err.message : String(err));
    });
  }

  async newChatSession(): Promise<void> {
    await this.newSession();
  }

  async closeActiveSessionTab(): Promise<void> {
    if (this.activeTabId) await this.closeTab(this.activeTabId);
  }

  async resumePreviousSession(): Promise<void> {
    await this.showResumeSelector();
  }

  async forkFromPreviousPrompt(): Promise<void> {
    await this.showForkSelector();
  }

  async cloneCurrentSessionBranch(): Promise<void> {
    await this.cloneCurrentBranch();
  }

  scrollToPreviousMessage(): void {
    this.focusAdjacentMessage(-1);
  }

  scrollToNextMessage(): void {
    this.focusAdjacentMessage(1);
  }

  toggleLastToolBlock(): void {
    const outputs = Array.from(this.chatContainer?.querySelectorAll(".pi-agent-tool-output") || []) as HTMLElement[];
    const output = outputs[outputs.length - 1];
    if (output) output.toggleClass("is-visible", !output.hasClass("is-visible"));
  }

  scrollToLastDiff(): void {
    const diff = Array.from(this.chatContainer?.querySelectorAll(".pi-agent-diff-pre") || []).pop() as HTMLElement | undefined;
    diff?.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  addActiveFileContext(): void {
    this.addCurrentFileContext();
  }

  addExplorerSelectionContext(): void {
    const isZh = this.plugin.settings.language === "zh";
    const items = this.plugin.getExplorerSelectionForContext();
    if (items.length === 0) {
      new Notice(
        isZh
          ? "Pimate：没有检测到文件管理器选中项。请先在左侧文件管理器中多选文件/文件夹。"
          : "Pimate: no file-explorer selection detected. Select files/folders in the file explorer first."
      );
      return;
    }

    let count = 0;
    for (const item of items) {
      if (item instanceof TFile) {
        this.addFileContextItem(item);
        count++;
      } else if (item instanceof TFolder) {
        this.addFolderContextItem(item, true);
        count++;
      }
    }
    new Notice(
      isZh
        ? `Pimate：已附加 ${count} 个选中项到上下文`
        : `Pimate: attached ${count} selected item${count === 1 ? "" : "s"} to context`
    );
    this.inputEl?.focus();
  }

  openCommandsAndSkills(): void {
    this.runAsync(() => this.showCommandSelector());
  }

  addSelectionContext(selection: string): void {
    const trimmed = selection.trim();
    if (!trimmed) return;
    this.addContextItem({
      id: `ctx-sel-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      type: "selection",
      label: `${trimmed.slice(0, 28)}${trimmed.length > 28 ? "…" : ""}`,
      value: trimmed,
    });
    this.inputEl?.focus();
  }

  getViewType(): string {
    return PI_AGENT_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Pimate";
  }

  getIcon(): string {
    return "pimate-logo";
  }

  async onOpen(): Promise<void> {
    this.viewClosed = false;
    const container = this.containerEl.children[1];
    container.empty();
    container.addClass("pi-agent-container");

    const isZh = this.plugin.settings.language === "zh";

    // ─── Build UI ──────────────────────────────────────────────────────
    const header = container.createDiv("pi-agent-header");

    const titleEl = header.createDiv("pi-agent-title");
    titleEl.createSpan({ text: "π", cls: "pi-agent-logo" });
    titleEl.createSpan({ text: "Pimate" });

    this.topbarMetricsEl = header.createDiv("pi-agent-topbar-metrics");

    // 1. 订阅额度圆环（仅在当前模型/Provider 有套餐额度时显示）
    this.topbarQuotaEl = this.topbarMetricsEl.createDiv("pimate-metric-unit is-quota pi-agent-hidden");
    const qSvg = this.topbarQuotaEl.createSvg("svg", {
      cls: "pimate-quota-ring-svg",
      attr: { viewBox: "0 0 18 18", width: "18", height: "18", "aria-hidden": "true" },
    });
    qSvg.createSvg("circle", {
      cls: "pimate-quota-ring-track",
      attr: { cx: "9", cy: "9", r: "6.5", fill: "none", "stroke-width": "2.1" },
    });
    this.topbarQuotaRingFillEl = qSvg.createSvg("circle", {
      cls: "pimate-quota-ring-fill",
      attr: {
        cx: "9",
        cy: "9",
        r: "6.5",
        fill: "none",
        "stroke-width": "2.1",
        "stroke-linecap": "round",
        transform: "rotate(-90 9 9)",
        "stroke-dasharray": "40.84",
        "stroke-dashoffset": "40.84",
      },
    });
    const qDual = this.topbarQuotaEl.createSpan({ cls: "pimate-quota-dual" });
    this.topbarQuotaLine1El = qDual.createSpan({ cls: "pimate-quota-line" });
    this.topbarQuotaLine2El = qDual.createSpan({ cls: "pimate-quota-line is-secondary pi-agent-hidden" });

    // 2. 输出速度 (★ 197.4 tok/s / 等待沙漏)
    this.speedEl = this.topbarMetricsEl.createDiv("pimate-metric-unit is-speed");
    this.speedIconEl = this.speedEl.createSpan({ cls: "pimate-speed-glyph", text: "⚡" });
    this.speedWaitEl = this.speedEl.createSpan({ cls: "pimate-speed-wait pi-agent-hidden" });
    const hgSvg = this.speedWaitEl.createSvg("svg", {
      attr: { viewBox: "0 0 14 14", width: "14", height: "14", fill: "none", stroke: "currentColor", "stroke-width": "1.35", "stroke-linecap": "round", "stroke-linejoin": "round" },
    });
    hgSvg.createSvg("path", { attr: { d: "M3.2 2.2h7.6M3.2 11.8h7.6M4 2.2c0 2.5 3 4.2 3 4.8s-3 2.3-3 4.8M10 2.2c0 2.5-3 4.2-3 4.8s3 2.3 3 4.8", opacity: "0.88" } });
    hgSvg.createSvg("path", { attr: { d: "M4.8 3.2h4.4L7 6.1z", fill: "currentColor", stroke: "none" } });
    hgSvg.createSvg("line", { attr: { x1: "7", y1: "6.7", x2: "7", y2: "9.4", "stroke-dasharray": "1 1.2", "stroke-width": "1.2" } });
    hgSvg.createSvg("path", { attr: { d: "M4.8 11.1h4.4L7 8.4z", fill: "currentColor", stroke: "none" } });
    this.speedTextEl = this.speedEl.createSpan({ cls: "pimate-speed-val", text: "-- tok/s" });
    this.speedEl.setAttribute("title", isZh ? "输出速度" : "Output speed");

    // 3. 历史总累计 Token (📊 1.40B)
    this.topbarTokensEl = this.topbarMetricsEl.createDiv("pimate-metric-unit is-tokens");
    const tokIcon = this.topbarTokensEl.createSpan({ cls: "pimate-tokens-icon" });
    const barSvg = tokIcon.createSvg("svg", {
      attr: { viewBox: "0 0 16 16", width: "13", height: "13", fill: "none", stroke: "currentColor", "stroke-width": "1.7", "stroke-linecap": "round", "stroke-linejoin": "round" },
    });
    barSvg.createSvg("path", { attr: { d: "M3 13V9M8 13V4M13 13V7" } });
    this.topbarTokensValEl = this.topbarTokensEl.createSpan({ cls: "pimate-tokens-val", text: "--" });
    this.topbarTokensEl.setAttribute("title", isZh ? "全量历史累计 Token" : "All-time total tokens");

    this.scheduleTopbarTotalTokensRefresh(80);
    void this.refreshTopbarQuota();
    this.unsubQuotaCalibrated?.();
    this.unsubQuotaCalibrated = AgyAgentClient.onQuotaCalibrated((data) => {
      if (this.viewClosed || !this.topbarQuotaEl) return;
      const tab = this.activeTab;
      const engine = tab?.engine || this.plugin.settings.defaultEngine || "pi";
      if (engine !== "antigravity") return;
      const modelId = tab?.modelId || this.plugin.settings.agyModel || DEFAULT_AGY_MODEL_ID;
      this.renderTopbarQuotaBadge(extractAgyTopbarQuotaBadge(data, modelId));
    });

    // 右上角设置按钮 (按用户要求保留，放右上角合适的位置)
    const headerActions = header.createDiv("pi-agent-header-actions");

    const moreBtn = headerActions.createDiv("pi-agent-mini-action");
    setIcon(moreBtn, "more-horizontal");
    moreBtn.setAttribute("title", isZh ? "更多操作" : "More actions");
    moreBtn.onclick = (e) => this.showMoreMenu(e);

    const settingsBtn = headerActions.createDiv("pi-agent-mini-action");
    setIcon(settingsBtn, "settings");
    settingsBtn.setAttribute("title", isZh ? "插件设置" : "Plugin settings");
    settingsBtn.onclick = () => {
      const setting = (this.app as any).setting;
      if (setting) {
        setting.open();
        setting.openTabById(this.plugin.manifest.id);
      }
    };

    this.scrollFollower?.dispose();
    const conversationPane = container.createDiv("pi-agent-conversation-pane");
    this.chatContainer = conversationPane.createDiv("pi-agent-chat");
    this.chatContainer.addEventListener("click", (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target || target.tagName !== "IMG") return;
      if (target.closest(".pi-agent-message-image")) return;
      const src = (target as HTMLImageElement).getAttribute("src") || "";
      if (!/^(app:|capacitor:|blob:|data:image\/)/i.test(src)) return;
      e.preventDefault();
      e.stopPropagation();
      const alt = (target as HTMLImageElement).getAttribute("alt") || "";
      new PimateImageZoomModal(
        this.app,
        [{ src, label: alt || undefined }],
        0,
        this.plugin.settings.language !== "en"
      ).open();
    });
    this.scrollFollower = new ChatScrollFollower(this.chatContainer, () => this.plugin.settings.autoScroll);
    this.renderEmptyState();

    this.historyPanelEl = conversationPane.createDiv("pi-agent-history-panel");
    this.historyPanelEl.addClass("pi-agent-hidden");

    this.widgetEl = container.createDiv("pi-agent-widget");
    this.widgetEl.addClass("pi-agent-hidden");

    // Toolbar above input wrapper
    const composerTools = container.createDiv("pi-agent-composer-tools");
    this.sessionTabsEl = composerTools.createDiv("pi-agent-session-tabs");

    const composerActions = composerTools.createDiv("pi-agent-composer-actions");

    const newTabBtn = composerActions.createDiv("pi-agent-mini-action");
    setIcon(newTabBtn, "square-plus");
    newTabBtn.setAttribute("title", isZh ? "新建会话卡" : "New tab");
    newTabBtn.onclick = () => {
      const maxTabs = this.plugin.settings.maxTabs || 3;
      if (this.tabs.length < maxTabs) {
        this.runAsync(() => this.createAndSwitchTab());
      } else {
        new Notice(isZh ? `已达到最大会话卡数量限制 (${maxTabs})` : `Maximum tab count reached (${maxTabs})`);
      }
    };
    // 新建按钮右键：重置所有会话卡
    newTabBtn.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const menu = new Menu();
      menu.addItem((item: any) => {
        item.setTitle(isZh ? "重置所有会话卡 (1, 2, 3)" : "Reset all session tabs")
            .setIcon("refresh-cw")
            .onClick(() => this.runAsync(async () => {
              this.saveActiveComposerState();
              for (const old of [...this.tabs]) {
                const tab = this.replaceSessionTab(old);
                tab.draft = old.draft;
                tab.contextItems = old.contextItems;
              }
              const active = this.activeTab;
              if (active) await this.connectFreshTab(active);
              new Notice(isZh ? "所有会话卡均已重置" : "All session tabs reset");
            }));
      });
      menu.showAtMouseEvent(e);
    });

    const forkBtn = composerActions.createDiv("pi-agent-mini-action");
    setIcon(forkBtn, "square-pen");
    forkBtn.setAttribute("title", isZh ? "新建/重置当前会话" : "New conversation");
    forkBtn.onclick = () => this.runAsync(() => this.newSession());
    // 分支按钮右键：分支或克隆
    forkBtn.addEventListener("contextmenu", (e) => {
      if (this.activeTab?.engine !== "pi") return;
      e.preventDefault();
      e.stopPropagation();
      const menu = new Menu();
      menu.addItem((item: any) => {
        item.setTitle(isZh ? "分支当前会话..." : "Fork current conversation...")
            .setIcon("git-fork")
            .onClick(() => this.runAsync(() => this.showForkSelector()));
      });
      menu.addItem((item: any) => {
        item.setTitle(isZh ? "克隆当前会话分支" : "Clone current branch")
            .setIcon("copy")
            .onClick(() => this.runAsync(() => this.cloneCurrentBranch()));
      });
      menu.showAtMouseEvent(e);
    });

    const historyBtn = composerActions.createEl("button", {
      cls: "pi-agent-mini-action",
      attr: {
        type: "button",
        "aria-expanded": "false",
        "aria-label": isZh ? "会话历史" : "Conversation history",
      },
    });
    this.historyBtnEl = historyBtn;
    setIcon(historyBtn, "history");
    historyBtn.setAttribute("title", isZh ? "恢复会话/历史" : "History sessions");
    historyBtn.onclick = () => this.runAsync(() => this.toggleHistoryPanel());
    // 历史按钮右键：在系统管理器中打开历史目录
    historyBtn.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.activeTab?.engine === "dsh") return;
      const menu = new Menu();
      menu.addItem((item: any) => {
        item.setTitle(isZh ? "打开历史会话保存目录" : "Open history sessions directory")
            .setIcon("folder")
            .onClick(() => {
              try {
                const historyDir = join(homedir(), ".pi", "agent", "sessions");
                const electron = (window as unknown as { require?: (moduleName: string) => { shell?: { openPath: (target: string) => Promise<string> } } }).require?.("electron");
                void electron?.shell?.openPath(historyDir);
              } catch (err) {
                new Notice(isZh ? `无法打开目录: ${(err as Error).message}` : `Cannot open dir: ${(err as Error).message}`);
              }
            });
      });
      menu.showAtMouseEvent(e);
    });

    const inputArea = container.createDiv("pi-agent-input-area");
    this.inputAreaEl = inputArea;
    this.contextRowEl = inputArea.createDiv("pi-agent-context-row");
    this.imagePreviewEl = inputArea.createDiv("pi-agent-image-preview");

    // Wrap textarea + right-side controls in a flex row. The right column
    // contains the 4 message-nav buttons stacked vertically.
    const inputRow = inputArea.createDiv("pi-agent-input-row");

    this.inputEl = inputRow.createEl("textarea", {
      cls: "pi-agent-input",
      attr: {
        placeholder: "How can I help you today?",
        rows: "4",
      },
    });

    // Right-side controls: 4 message-nav buttons stacked.
    const rightCol = inputRow.createDiv("pi-agent-input-right");
    const navEl = rightCol.createDiv("pi-agent-message-nav");
    const mkNavBtn = (cls: string, icon: string, title: string, handler: () => void) => {
      const btn = navEl.createDiv(`pi-agent-message-nav-btn ${cls}`);
      setIcon(btn, icon);
      btn.setAttribute("title", title);
      btn.onclick = handler;
      return btn;
    };
    mkNavBtn("is-first", "chevrons-up",       "Jump to first user message",     () => this.focusEdgeMessage("first"));
    mkNavBtn("is-prev",  "chevron-up",        "Previous user message (Alt+↑)",  () => this.focusAdjacentMessage(-1));
    mkNavBtn("is-next",  "chevron-down",      "Next user message (Alt+↓)",      () => this.focusAdjacentMessage(1));
    mkNavBtn("is-last",  "chevrons-down",     "Jump to last user message",      () => this.focusEdgeMessage("last"));
    this.messageNavEl = navEl;

    this.inputEl.addEventListener("keydown", (e: KeyboardEvent) => {
      // IME confirmation and Shift+Enter belong to the textarea, even with a popup open.
      if (e.isComposing || e.keyCode === 229 || (e.key === "Enter" && e.shiftKey)) return;
      // 1. Mention autocomplete key intercepts
      if (this.mentionDropdown && this.filteredMentionFiles.length > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          this.activeMentionIndex = (this.activeMentionIndex + 1) % this.filteredMentionFiles.length;
          this.renderMentionDropdownItems();
          return;
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          this.activeMentionIndex =
            (this.activeMentionIndex - 1 + this.filteredMentionFiles.length) %
            this.filteredMentionFiles.length;
          this.renderMentionDropdownItems();
          return;
        } else if (e.key === "Enter") {
          e.preventDefault();
          this.insertMentionSelection();
          return;
        } else if (e.key === "Escape") {
          e.preventDefault();
          this.closeMentionDropdown();
          return;
        }
      }

      // 2. Command autocomplete key intercepts
      if (this.commandDropdown && this.filteredCommands.length > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          this.activeCommandIndex = (this.activeCommandIndex + 1) % this.filteredCommands.length;
          this.renderCommandDropdownItems();
          return;
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          this.activeCommandIndex =
            (this.activeCommandIndex - 1 + this.filteredCommands.length) %
            this.filteredCommands.length;
          this.renderCommandDropdownItems();
          return;
        } else if (e.key === "Enter") {
          e.preventDefault();
          // A complete Pimate built-in command should run on the first Enter;
          // otherwise `/compact` would only be reinserted as `/compact ` and
          // look as if it had no effect.
          const builtin = this.parsePimateBuiltinCommand(this.inputEl?.value || "");
          if (builtin && !builtin.args) {
            this.closeCommandDropdown();
            this.runAsync(() => this.sendMessage());
            return;
          }
          this.insertCommandSelection();
          return;
        } else if (e.key === "Escape") {
          e.preventDefault();
          this.closeCommandDropdown();
          return;
        }
      }

      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        this.runAsync(() => this.sendMessage());
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        this.runAsync(() => this.showCommandSelector());
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        this.runAsync(() => this.newSession());
      } else if (e.altKey && e.key === "ArrowUp") {
        e.preventDefault();
        this.scrollToPreviousMessage();
      } else if (e.altKey && e.key === "ArrowDown") {
        e.preventDefault();
        this.scrollToNextMessage();
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "e") {
        e.preventDefault();
        this.toggleLastToolBlock();
      } else if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "d") {
        e.preventDefault();
        this.scrollToLastDiff();
      } else if (e.key === "Escape" && this.isStreaming) {
        e.preventDefault();
        this.abortAgent();
      }
    });

     this.inputEl.addEventListener("paste", (e: ClipboardEvent) => {
      this.runAsync(() => this.handlePaste(e));
    });
    this.inputEl.addEventListener("dragover", (e: DragEvent) => {
      e.preventDefault();
      this.inputEl?.addClass("is-drag-over");
    });
    this.inputEl.addEventListener("dragleave", () => {
      this.inputEl?.removeClass("is-drag-over");
    });
    this.inputEl.addEventListener("drop", (e: DragEvent) => {
      this.runAsync(() => this.handleDrop(e));
    });
    this.inputEl.addEventListener("input", () => {
      if (this.activeTab) this.activeTab.draft = this.inputEl?.value || "";
      this.updateInputModeState();
      this.handleMentionInput();
      this.handleCommandInput();
      this.resizeInputEl();
      this.updateButtons();
    });

    const footer = inputArea.createDiv("pi-agent-input-footer");
    const footerLeft = footer.createDiv("pi-agent-input-footer-left");
    
    // 0. Engine Selector Container
    const footerEngineSelector = footerLeft.createDiv("pi-agent-engine-selector");
    const footerEngineBtn = footerEngineSelector.createEl("button", {
      cls: "pi-agent-engine-btn",
      attr: { type: "button", "aria-haspopup": "menu" },
    });
    this.footerEngineButton = footerEngineBtn;
    footerEngineBtn.createSpan({ cls: "pi-agent-engine-icon", attr: { "aria-hidden": "true" } });
    footerEngineBtn.createSpan("pi-agent-engine-name");
    footerEngineBtn.createSpan("pi-agent-engine-short-name");
    this.updateEngineDisplay();

    footerEngineBtn.onclick = (e) => {
      e.stopPropagation();
      this.toggleEngineMenu(footerEngineBtn);
    };

    // 1. Model Selector Container (Compat with Claudian)
    const initialIsAgy =
      this.plugin.settings.enableAntigravity !== false &&
      this.plugin.settings.defaultEngine === "antigravity";
    const initialProvider = initialIsAgy
      ? "antigravity"
      : (this.plugin.settings.provider || "");
    const initialModelId = initialIsAgy
      ? (this.plugin.settings.agyModel || DEFAULT_AGY_MODEL_ID)
      : (this.plugin.settings.modelId || "Sonnet");
    const initialEffort = initialIsAgy
      ? (isAgyFixedEffortModel(initialModelId)
          ? (isZh ? "固定" : "Fixed")
          : this.getThinkingLevelLabel(this.plugin.settings.agyEffort || "high"))
      : this.getThinkingLevelLabel(this.plugin.settings.thinkingLevel);

    const modelSelector = footerLeft.createDiv("pi-agent-model-selector");
    const footerModelBtn = modelSelector.createDiv("pi-agent-model-btn");
    this.footerModelLabel = footerModelBtn.createSpan("pi-agent-model-label");
    this.updateModelDisplay(initialProvider, initialModelId);
    
    // 点击模型按钮，在按钮正上方弹起局部的模型选择浮层
    footerModelBtn.onclick = (e) => {
      e.stopPropagation();
      this.runAsync(() => this.toggleModelPopup(footerModelBtn));
    };

    // 2. Effort Selector Container (Compat with Claudian)
    this.effortSelector = footerLeft.createDiv("pi-agent-thinking-effort");
    const effortLabel = this.effortSelector.createSpan("pi-agent-thinking-label-text");
    effortLabel.setText(isZh ? "Effort:" : "Effort:");
    this.effortGearsEl = this.effortSelector.createDiv("pi-agent-thinking-gears");
    this.footerEffortCurrent = this.effortGearsEl.createDiv("pi-agent-thinking-current");
    this.footerEffortCurrent.setText(initialEffort);
    
    // 点击思考强度，在上方弹起局部的思考强度选择浮层
    this.effortGearsEl.onclick = (e) => {
      e.stopPropagation();
      if (this.effortGearsEl) {
        this.runAsync(() => this.toggleEffortPopup(this.effortGearsEl!));
      }
    };

    // 3. Folder Context Button
    const folderBtn = footerLeft.createSpan({
      cls: "pi-agent-footer-folder-btn",
      attr: { title: isZh ? "选择文件上下文" : "Select file context" },
    });
    setIcon(folderBtn, "folder");
    folderBtn.onclick = () => this.runAsync(() => this.addFileContext());

    this.statusBar = footerLeft.createSpan({
      text: "Starting…",
      cls: "pi-agent-status pi-agent-status-thinking",
    });
    this.footerContextEl = footerLeft.createSpan({
      cls: "pi-agent-context-meter-inline",
      attr: { title: "Context usage" },
    });
    const svg = this.footerContextEl.createSvg("svg", {
      attr: { viewBox: "0 0 24 24", width: "18", height: "18" },
    });
    svg.createSvg("circle", {
      cls: "pi-agent-context-meter-bg",
      attr: { cx: "12", cy: "12", r: "8", fill: "none", "stroke-width": "2" },
    });
    this.footerContextFillEl = svg.createSvg("circle", {
      cls: "pi-agent-context-meter-fill",
      attr: {
        cx: "12",
        cy: "12",
        r: "8",
        fill: "none",
        "stroke-width": "2",
        "stroke-linecap": "round",
      },
    }) as SVGCircleElement;
    this.footerContextPercentEl = this.footerContextEl.createSpan({ text: "", cls: "pi-agent-context-meter-percent" });

    const footerRight = footer.createDiv("pi-agent-input-footer-right");

    // Smart Review Toggle
    this.smartReviewToggleEl = footerRight.createSpan({ cls: "pi-agent-smart-review-toggle" });
    this.smartReviewToggleEl.onclick = () => {
      this.runAsync(async () => {
        this.plugin.settings.smartReviewEnabled = !this.plugin.settings.smartReviewEnabled;
        await this.plugin.saveSettings();
        this.updateSmartReviewToggleUI();
      });
    };
    this.updateSmartReviewToggleUI();

    // While Pi is generating, ordinary sends are queued as follow-ups. This
    // one-shot action explicitly stops the current run and starts the typed
    // message as the new direction.
    this.steerBtn = footerRight.createEl("button", {
      cls: "pi-agent-footer-btn pi-agent-steer-btn pi-agent-hidden",
      attr: {
        title: isZh ? "中断当前回复并按输入调整" : "Stop current response and redirect",
        "aria-label": isZh ? "中断当前回复并按输入调整" : "Stop current response and redirect",
      },
    });
    setIcon(this.steerBtn, "corner-up-right");
    this.steerBtn.createSpan({ text: isZh ? "调整方向" : "Steer" });
    this.steerBtn.onclick = () => this.runAsync(() => this.sendMessage("steer"));

    this.abortBtn = footerRight.createEl("button", {
      text: "×",
      cls: "pi-agent-footer-btn pi-agent-abort-btn",
      attr: { title: "Abort" },
    });
    this.abortBtn.addClass("pi-agent-hidden");
    this.abortBtn.onclick = () => this.abortAgent();

    // ─── Start real Pi session tabs ───────────────────────────────────
    await this.restoreOrCreateInitialTab();
  }

  // ─── Client Management ────────────────────────────────────────────────

  private get activeTab(): ChatTab | null {
    return this.tabs.find((tab) => tab.id === this.activeTabId) ?? null;
  }

  getActiveDshModel(): PiModelFromClient | undefined {
    const tab = this.activeTab;
    return tab?.engine === "dsh" && tab.client?.isRunning() ? tab.piModelMeta ?? undefined : undefined;
  }

  private preferredEngine(engine = this.plugin.settings.defaultEngine): AgentEngine {
    return engine === "dsh" ? "dsh"
      : engine === "antigravity" && this.plugin.settings.enableAntigravity !== false ? "antigravity"
      : "pi";
  }

  private saveActiveComposerState(): void {
    const tab = this.activeTab;
    if (!tab) return;
    if (this.inputEl) tab.draft = this.inputEl.value;
    tab.contextItems = this.contextItems.map((item) => ({ ...item }));
  }

  private restoreComposerState(tab: ChatTab): void {
    if (this.inputEl) {
      this.inputEl.value = tab.draft || "";
      this.resizeInputEl();
    }
    this.contextItems = (tab.contextItems || []).map((item) => ({ ...item }));
    this.renderContextItems();
    this.updateInputModeState();
    this.closeMentionDropdown();
    this.closeCommandDropdown();
  }

  private async restoreOrCreateInitialTab(): Promise<void> {
    const maxTabs = this.plugin.settings.maxTabs || 3;
    const persisted = this.plugin.settings.sessionTabs || [];

    this.tabs = [];
    // 有历史缓存时按历史缓存的卡片数还原（保持关闭某些卡片后的数量），初次无缓存时直接满额开满 maxTabs 个
    const count = persisted.length > 0 ? Math.min(persisted.length, maxTabs) : maxTabs;
    let savedIndex = this.plugin.settings.activeTabIndex;
    if (!Number.isInteger(savedIndex) || savedIndex < 0 || savedIndex >= persisted.length) {
      const file = this.plugin.settings.activeSessionFile;
      savedIndex = file ? persisted.findIndex(item => item.sessionFile &&
        this.workspacePathKey(item.sessionFile) === this.workspacePathKey(file)) : -1;
    }
    // A reduced limit can leave busy tabs open until the view closes. Keep
    // the active conversation even when it is beyond the new limit.
    const restored = persisted.slice(0, count);
    if (savedIndex >= count) {
      restored[count - 1] = persisted[savedIndex];
      savedIndex = count - 1;
    }

    for (let i = 1; i <= count; i++) {
      const saved = restored[i - 1];
      const engine = this.preferredEngine(saved?.engine ?? (saved?.sessionFile ? "pi" : undefined));
      // Disabled/invalid engines cannot share a native conversation or model with Pi.
      const pTab = saved?.engine && saved.engine !== engine ? undefined : saved;
      this.tabs.push({
        id: `tab-static-${i}`,
        label: pTab?.label === String(i) ? "" : (pTab?.label || ""),
        showNumberOnly: pTab?.showNumberOnly === true,
        pendingManualTitle: pTab?.pendingManualTitle,
        client: null,
        isStreaming: false,
        engine,
        modelProvider: engine === "dsh" ? "dsh" : pTab?.modelProvider || (engine === "antigravity" ? "antigravity" : this.plugin.settings.provider),
        modelId: pTab?.modelId || (engine === "dsh" ? "" : engine === "antigravity" ? this.plugin.settings.agyModel : this.plugin.settings.modelId),
        thinkingLevel: pTab?.thinkingLevel || (engine === "dsh" ? "" : engine === "antigravity" ? this.plugin.settings.agyEffort : this.plugin.settings.thinkingLevel),
        agyOrchestrator: engine === "antigravity"
          ? normalizeAgyOrchestratorConfig(
              pTab
                ? {
                    plannerEffort: pTab.agyOrchestratorPlannerEffort,
                    executorModel: pTab.agyOrchestratorExecutorModel,
                    executorEffort: pTab.agyOrchestratorExecutorEffort,
                  }
                : {
                    plannerEffort: this.plugin.settings.agyOrchestratorPlannerEffort,
                    executorModel: this.plugin.settings.agyOrchestratorExecutorModel,
                    executorEffort: this.plugin.settings.agyOrchestratorExecutorEffort,
                  }
            )
          : undefined,
        sessionFile: pTab?.sessionFile,
        sessionId: pTab?.sessionId,
        piHasMessages: engine === "pi" ? pTab?.piHasMessages : undefined,
        restored: !!pTab?.sessionFile || !!pTab?.sessionId,
        requiresBranchHistoryRpc: false,
      });
    }

    const active = this.tabs[savedIndex] ?? this.tabs[0];
    this.activeTabId = active?.id || null;
    this.renderTabs();
    if (active) await this.switchToTab(active.id);
  }

  private async createAndSwitchTab(): Promise<void> {
    const defaultEngine = this.preferredEngine();
    const tab: ChatTab = {
      id: `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      label: "",
      client: null,
      isStreaming: false,
      engine: defaultEngine,
      modelProvider: defaultEngine === "dsh" ? "dsh" : defaultEngine === "antigravity" ? "antigravity" : this.plugin.settings.provider,
      modelId: defaultEngine === "dsh" ? "" : defaultEngine === "antigravity" ? this.plugin.settings.agyModel : this.plugin.settings.modelId,
      thinkingLevel: defaultEngine === "dsh" ? "" : defaultEngine === "antigravity" ? this.plugin.settings.agyEffort : this.plugin.settings.thinkingLevel,
      agyOrchestrator: defaultEngine === "antigravity"
        ? normalizeAgyOrchestratorConfig({
            plannerEffort: this.plugin.settings.agyOrchestratorPlannerEffort,
            executorModel: this.plugin.settings.agyOrchestratorExecutorModel,
            executorEffort: this.plugin.settings.agyOrchestratorExecutorEffort,
          })
        : undefined,
      requiresBranchHistoryRpc: false,
    };
    this.tabs.push(tab);
    await this.switchToTab(tab.id);
    await this.persistSessionTabs();
  }

  private renderTabs(revealActive = false): void {
    if (!this.sessionTabsEl) return;
    const previousScroll = this.sessionTabsEl.scrollLeft;
    const focused = this.sessionTabsEl.ownerDocument.activeElement;
    for (const [tab, button] of this.tabButtons) {
      if (this.tabs.includes(tab) && button.parentElement === this.sessionTabsEl) continue;
      button.remove();
      this.tabButtons.delete(tab);
    }
    const isZh = this.plugin.settings.language === "zh";
    
    let activeButton: HTMLButtonElement | undefined;
    for (let index = 0; index < this.tabs.length; index++) {
      const tab = this.tabs[index];
      const isActive = tab.id === this.activeTabId;
      const awaitingInput = tab.pendingUIRequests?.some(request => request.client === tab.client);
      const state = awaitingInput ? "attention" : tab.activityNotice === "error" ? "error" : tab.isStreaming ? "streaming" : tab.activityNotice;
      const status = state === "attention" ? (isZh ? "等待你处理" : "Waiting for your input")
        : state === "error" ? (isZh ? "出错" : "Error")
        : state === "streaming" ? (isZh ? "生成中" : "Generating")
        : state === "completed" ? (isZh ? "后台已完成" : "Completed in background") : "";
      const savedTitle = tab.engine === "dsh" && tab.sessionId
        ? this.getSessionTitle(`dsh:${tab.sessionId}`)
        : tab.engine === "antigravity" && tab.sessionId
        ? this.getAgySessionTitle(tab.sessionId)
        : tab.sessionFile ? this.getSessionTitle(tab.sessionFile) : undefined;
      const sessionLabel = (tab.pendingManualTitle || savedTitle || tab.label).replace(/\s+/g, " ").trim();
      const title = `${isZh ? `会话卡 ${index + 1}` : `Session ${index + 1}`}${sessionLabel ? ` · ${sessionLabel}` : ""}${status ? ` · ${status}` : ""}`;
      let tabEl = this.tabButtons.get(tab);
      if (!tabEl) {
        tabEl = this.sessionTabsEl.createEl("button", { attr: { type: "button" } });
        this.tabButtons.set(tab, tabEl);
        tabEl.createSpan({ cls: "pi-agent-session-tab-label" });
        tabEl.createSpan({ cls: "pi-agent-session-tab-title", attr: { dir: "auto" } });
        tabEl.createSpan({ cls: "pi-agent-session-tab-indicator", attr: { "aria-hidden": "true" } });
        tabEl.onclick = () => this.runAsync(() => this.switchToTab(tab.id));
        tabEl.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          e.stopPropagation();
          this.showTabMenu(tab, e);
        });
        const button = tabEl;
        tabEl.addEventListener("keydown", (event) => this.handleTabKeydown(event, tab, button));
      }
      const currentAtIndex = this.sessionTabsEl.children.item(index);
      if (currentAtIndex !== tabEl) this.sessionTabsEl.insertBefore(tabEl, currentAtIndex);
      tabEl.className = `pi-agent-session-tab ${isActive ? "is-active" : ""}${state ? ` is-${state}` : ""}`;
      tabEl.setAttribute("title", title);
      tabEl.setAttribute("aria-label", title);
      tabEl.setAttribute("aria-pressed", String(isActive));
      const [numberEl, titleEl, indicator] = Array.from(tabEl.children) as HTMLElement[];
      numberEl.textContent = String(index + 1);
      titleEl.textContent = sessionLabel;
      titleEl.toggleClass("pi-agent-hidden", !isActive || !sessionLabel || !!tab.showNumberOnly);
      indicator.toggleClass("pi-agent-hidden", !state);
      if (isActive) activeButton = tabEl;
    }
    if (focused && this.sessionTabsEl.contains(focused) && this.sessionTabsEl.ownerDocument.activeElement !== focused) {
      (focused as HTMLElement).focus({ preventScroll: true });
    }
    this.sessionTabsEl.scrollLeft = previousScroll;
    if (revealActive && activeButton) {
      const viewport = this.sessionTabsEl.getBoundingClientRect();
      const badge = activeButton.getBoundingClientRect();
      if (badge.left < viewport.left) this.sessionTabsEl.scrollLeft += badge.left - viewport.left;
      else if (badge.right > viewport.right) this.sessionTabsEl.scrollLeft += badge.right - viewport.right;
    }
  }

  private handleTabKeydown(event: KeyboardEvent, tab: ChatTab, button: HTMLButtonElement): void {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      this.showTabMenu(tab);
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const index = this.tabs.indexOf(tab);
    let next: ChatTab | undefined;
    if (event.key === "ArrowLeft") next = this.tabs[index - 1];
    else if (event.key === "ArrowRight") next = this.tabs[index + 1];
    else if (event.key === "Home") next = this.tabs[0];
    else if (event.key === "End") next = this.tabs[this.tabs.length - 1];
    else return;
    event.preventDefault();
    if (next) this.tabButtons.get(next)?.focus();
    else button.focus();
  }

  private showTabMenu(tab: ChatTab, event?: MouseEvent): void {
    const isZh = this.plugin.settings.language === "zh";
    const menu = new Menu();
    menu.addItem((item) => item
      .setTitle(isZh ? "重命名标签页…" : "Rename tab…")
      .setIcon("pencil")
      .onClick(() => this.runAsync(() => this.renameTab(tab))));
    menu.addItem((item) => item
      .setTitle(isZh ? "显示编号" : "Show number only")
      .setChecked(tab.showNumberOnly === true)
      .onClick(() => this.runAsync(async () => {
        if (!this.tabs.includes(tab)) return;
        tab.showNumberOnly = !tab.showNumberOnly;
        this.renderTabs(true);
        await this.persistSessionTabs();
      })));

    const index = this.tabs.indexOf(tab);
    if (index > 0) {
      menu.addItem((item) => item
        .setTitle(isZh ? "向左移动" : "Move left")
        .setIcon("arrow-left")
        .onClick(() => this.runAsync(() => this.moveTab(tab, -1))));
    }
    if (index >= 0 && index < this.tabs.length - 1) {
      menu.addItem((item) => item
        .setTitle(isZh ? "向右移动" : "Move right")
        .setIcon("arrow-right")
        .onClick(() => this.runAsync(() => this.moveTab(tab, 1))));
    }
    menu.addSeparator();
    menu.addItem((item) => item
      .setTitle(isZh ? "关闭标签页" : "Close tab")
      .setIcon("x")
      .onClick(() => this.runAsync(() => this.closeTab(tab.id))));
    if (event) menu.showAtMouseEvent(event);
    else {
      const button = this.tabButtons.get(tab);
      if (!button) return;
      const rect = button.getBoundingClientRect();
      menu.showAtPosition({ x: rect.left, y: rect.bottom }, button.ownerDocument);
    }
  }

  private async moveTab(tab: ChatTab, direction: -1 | 1): Promise<void> {
    const index = this.tabs.indexOf(tab);
    const destination = index + direction;
    if (index < 0 || destination < 0 || destination >= this.tabs.length) return;
    this.tabs.splice(index, 1);
    this.tabs.splice(destination, 0, tab);
    this.renderTabs(true);
    await this.persistSessionTabs();
  }

  private async renameTab(tab: ChatTab): Promise<void> {
    if (!this.tabs.includes(tab)) return;
    const isZh = this.plugin.settings.language === "zh";
    const { engine, sessionFile, sessionId, client } = tab;
    const savedTitle = engine === "dsh" && sessionId
      ? this.getSessionTitle(`dsh:${sessionId}`)
      : engine === "antigravity" && sessionId
      ? this.getAgySessionTitle(sessionId)
      : sessionFile ? this.getSessionTitle(sessionFile) : undefined;
    const value = await new Promise<string | null>((resolve) => {
      new PiAgentEditorModal(
        this.app,
        isZh ? "重命名标签页" : "Rename tab",
        tab.pendingManualTitle || savedTitle || tab.label,
        resolve
      ).open();
    });
    const title = value?.replace(/\s+/g, " ").trim();
    if (!title || this.viewClosed || !this.tabs.includes(tab) ||
        tab.engine !== engine || tab.sessionFile !== sessionFile ||
        tab.sessionId !== sessionId || tab.client !== client) return;

    this.cancelAutoTitle(tab);
    tab.pendingManualTitle = title;
    await this.persistAutoSessionTitle(tab, title);
    if (this.isHistoryOpen) await this.renderHistoryPanel();
  }

  private async switchToTab(tabId: string, preparedClient?: AgentClient): Promise<void> {
    const tab = this.tabs.find((item) => item.id === tabId);
    if (!tab) return;
    this.closeModelPopup();
    this.closeEffortPopup();
    this.saveActiveComposerState();
    const switchSeq = ++this.tabSwitchSeq;
    this.activeTabId = tab.id;
    this.scheduleTabTrim();
    tab.activityNotice = undefined;
    if (this.isHistoryOpen) void this.renderHistoryPanel();
    this.client = tab.client;
    this.renderActiveTabModelAndEffort();
    this.restoreComposerState(tab);
    this.forkMessagesByEntryId.clear();
    this.forkScopeVersion++;
    this.pendingQueuedMessages = [];
    this.availableCommands = builtinCommandsFor(tab.engine);
    this.commandCatalogClient = null;
    this.isStreaming = tab.isStreaming;
    this.renderTabs(true);
    this.showPendingExtensionRequest();
    this.resetTabTranscriptView();
    this.updateContextMeter(null, "Context usage");
    if (tab.changingSession) {
      this.setStatus(this.plugin.settings.language === "zh" ? "正在切换会话…" : "Switching sessions…", "thinking");
      this.updateButtons();
      return; // The operation will refresh this tab if it is still selected.
    }
    // Validate workspace ownership before reading or showing a cached transcript.
    const previewId = tab.sessionId;
    const previewFile = tab.sessionFile;
    const workspace = tab.engine === "antigravity" && previewId
      ? this.getAgyConversationWorkspaceStatus(previewId) : undefined;
    const allowPreview = workspace !== "foreign" && workspace !== "missing";
    // Show an already-running tab snapshot before waiting for preference/state RPCs.
    const cachedClient = tab.client;
    const snapshot = tab.historySnapshot;
    const canShowSnapshot = allowPreview && (!tab.engine || tab.engine === "pi" || tab.engine === "antigravity") && !tab.isStreaming &&
      !!cachedClient && (cachedClient.engine === "antigravity" || cachedClient.isRunning()) &&
      snapshot?.client === cachedClient &&
      snapshot.sessionFile === tab.sessionFile && snapshot.sessionId === tab.sessionId &&
      (!tab.sessionFile || this.isSessionFileInCurrentWorkspace(tab.sessionFile));
    if (canShowSnapshot && snapshot) {
      const limit = this.plugin.settings.maxHistoryDisplay;
      const messages = limit > 0 ? snapshot.messages.slice(-limit) : snapshot.messages;
      this.activeBranchHistory = snapshot.complete ? snapshot.messages : null;
      this.historyShownCount = messages.length;
      this.historyTotalCount = snapshot.total;
      this.historyHasMoreRemote = tab.engine === "antigravity" && Boolean(snapshot.partialHistory);
      this.renderHistoryMessages(messages, false, !tab.isStreaming);
      this.renderHistoryBanner();
      this.scrollToBottom(true, true);
      this.updateButtons();
    }
    let showedLocalPreview = false;
    let agyLocalPreview: ReturnType<typeof AgyAgentClient.readTranscriptSnapshot> | null = null;
    if (allowPreview && !canShowSnapshot && !tab.isStreaming) {
      const limit = this.plugin.settings.maxHistoryDisplay;
      if (tab.engine === "antigravity" && tab.sessionId) {
        const preview = AgyAgentClient.readTranscriptSnapshot(
          tab.sessionId,
          limit > 0 ? limit : 0
        );
        if (preview.messages.length > 0) {
          agyLocalPreview = preview;
          this.activeBranchHistory = preview.hasMore ? null : preview.messages;
          this.historyShownCount = preview.messages.length;
          this.historyTotalCount = preview.messages.length;
          this.historyHasMoreRemote = preview.hasMore;
          this.renderHistoryMessages(preview.messages);
          this.renderHistoryBanner();
          this.scrollToBottom(true, true);
          showedLocalPreview = true;
        }
      } else if (
        (!tab.engine || tab.engine === "pi") &&
        tab.sessionFile &&
        this.isSessionFileInCurrentWorkspace(tab.sessionFile, tab.piHasMessages === true, tab.sessionId)
      ) {
        const preview = this.readLastMessagesFromFile(
          tab.sessionFile,
          limit > 0 ? limit : 100
        );
        if (preview.messages.length > 0) {
          this.historyShownCount = preview.messages.length;
          this.historyTotalCount = preview.total;
          this.historyHasMoreRemote = Boolean(preview.truncated);
          this.renderHistoryMessages(preview.messages);
          this.renderHistoryBanner();
          this.scrollToBottom(true, true);
          showedLocalPreview = true;
        }
      }
    }
    if (!preparedClient || preparedClient !== tab.client) await this.ensureTabClient(tab);
    if (this.viewClosed || this.tabSwitchSeq !== switchSeq || this.activeTab !== tab) return;

    const client = tab.client;
    this.client = client;
    const previewChanged = tab.engine === "antigravity" ? tab.sessionId !== previewId : tab.sessionFile !== previewFile;
    if ((canShowSnapshot && client !== cachedClient) || ((canShowSnapshot || showedLocalPreview) && previewChanged)) {
      this.resetTabTranscriptView();
      agyLocalPreview = null;
      showedLocalPreview = false;
    }
    if (!client) {
      this.updateButtons();
      return;
    }
    if (tab.engine === "dsh" && this.isHistoryOpen) void this.renderHistoryPanel();
    let skipAgyReload = false;
    if (tab.engine === "antigravity") {
      if (agyLocalPreview && tab.sessionId) {
        const limit = this.plugin.settings.maxHistoryDisplay;
        (client as AgyAgentClient).primeHistorySnapshot(
          tab.sessionId,
          agyLocalPreview,
          limit > 0 ? limit : 0
        );
      }
      // AGY clients stay alive with their tabs. Check transcript stat before
      // discarding the cached snapshot so unchanged tabs switch instantaneously.
      const agyStale = (client as AgyAgentClient).invalidateHistoryCacheIfStale();
      if (canShowSnapshot && !previewChanged && client === cachedClient && !agyStale) {
        skipAgyReload = true;
      } else if (showedLocalPreview && agyLocalPreview && !agyStale) {
        tab.historySnapshot = {
          client,
          sessionFile: tab.sessionFile,
          sessionId: tab.sessionId,
          messages: agyLocalPreview.messages,
          total: agyLocalPreview.messages.length,
          complete: !agyLocalPreview.hasMore,
          partialHistory: agyLocalPreview.hasMore,
        };
        skipAgyReload = true;
      }
    }
    this.renderActiveTabRuntimeStatus();
    this.renderActiveTabSpeed();
    // Parallelize non-blocking post-start calls so the UI feels snappy.
    // Each call sets a different part of the UI and they don't depend on each other.
    void this.refreshStateDisplay(tab, client);
    void this.loadAvailableCommands(client);
    // A Pi tab may restore a session that already contains sibling branches,
    // so calibrate once against Pi's authoritative active leaf. AGY has no
    // entry-tree RPC; asking it for one only adds a failed round trip before
    // its transcript-backed history is loaded.
    if (!skipAgyReload) {
      await this.loadMessages({
        forceRpc: !tab.engine || tab.engine === "pi",
        expectedTab: tab,
        expectedClient: client,
        expectedSwitchSeq: switchSeq,
        replace: canShowSnapshot || showedLocalPreview,
      });
    }
    if (this.tabSwitchSeq !== switchSeq || this.activeTab !== tab || this.client !== client) return;
    void this.refreshForkMessages();
    this.renderActiveTabRuntimeStatus();
    this.renderActiveTabSpeed();
    this.renderActiveTabModelAndEffort();
    this.updateButtons();
    this.runAsync(() => this.persistSessionTabs());
  }

  private resetTabTranscriptView(): void {
    this.resetActiveRenderState();
    if (this.chatContainer) this.clearChatContainer();
    this.renderedMessages = [];
    this.activeBranchHistory = null;
    this.historyShownCount = 0;
    this.historyTotalCount = 0;
    this.historyHasMoreRemote = false;
    this.agyHistoryBefore = undefined;
    this.dshHistoryCursor = undefined;
    this.historyBannerEl = null;
    this.renderEmptyState();
    this.updateWidget("tasks", undefined);
  }

  private async closeTab(tabId: string): Promise<void> {
    if (this.viewClosed) return;
    const index = this.tabs.findIndex((tab) => tab.id === tabId);
    if (index === -1) return;
    const [tab] = this.tabs.splice(index, 1);
    this.detachTabClient(tab, true);

    let navigation: Promise<void> | undefined;
    if (!this.tabs.length) {
      this.activeTabId = null;
      this.client = null;
      navigation = this.createAndSwitchTab();
    } else if (this.activeTabId === tabId) {
      const next = this.tabs[Math.max(0, index - 1)];
      navigation = this.switchToTab(next.id);
    } else {
      this.renderTabs();
      this.scheduleTabTrim();
    }
    await Promise.all([navigation, this.persistSessionTabs()]);
  }

  private detachTabClient(tab: ChatTab, notifyFailure: boolean): void {
    this.cancelAutoTitle(tab);
    this.tabStarts.delete(tab);
    tab.engineSwitch = undefined;
    tab.pendingSend = undefined;
    tab.piCredentialsDirty = false;
    const client = tab.client;
    if (!client) return;
    tab.client = null;
    if (this.client === client) this.client = null;
    this.clearExtensionRequests(tab, client);
    const sessionId = client instanceof DshAgentClient || client instanceof AgyAgentClient
      ? client.getConversationId() || tab.sessionId : tab.sessionId;
    const sessionKey = client.engine === "pi" ? tab.sessionFile?.toLowerCase() : sessionId;
    if (this.closingTabClients.has(client)) return;
    // Keep ownership of detached clients until cleanup succeeds.
    const cleanup = Promise.resolve().then(() => client.destroy()).then(() => {
      this.closingTabClients.delete(client);
    }).catch((error: unknown) => {
      console.warn("[pimate] Could not close the session client", error);
      if (notifyFailure && !this.viewClosed) {
        new Notice(this.plugin.settings.language === "zh"
          ? "会话标签已关闭，但客户端清理失败。关闭 Pimate 面板时会重试。"
          : "The tab closed, but its client could not be cleaned up. Pimate will retry when the panel closes.");
      }
    });
    this.closingTabClients.set(client, { sessionKey, cleanup });
  }

  private isSessionFileInCurrentWorkspace(sessionFile: string, mustExist = false, expectedId?: string): boolean {
    if (!sessionFile) return false;
    const vaultPath = (this.app.vault.adapter as any).getBasePath?.() || "";
    if (!vaultPath) return !mustExist || existsSync(sessionFile);
    const expected = this.workspacePathKey(this.encodeWorkspacePath(vaultPath));
    const file = this.workspacePathKey(sessionFile);
    if (!file.endsWith(".jsonl") || !file.slice(0, file.lastIndexOf("/")).endsWith('/sessions/' + expected)) return false;
    try {
      const fileStat = lstatSync(sessionFile);
      if (!fileStat.isFile() || (mustExist && !fileStat.size)) return false;
      // Recheck the header even if the list preview was cached. Different
      // vaults can map to the same Pi folder ("/one-two" and "/one/two").
      return this.readSessionPreview(sessionFile, vaultPath, true, expectedId) !== null;
    } catch (error) {
      // A new Pi session can have a path before the first turn is persisted.
      return !mustExist && (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }

  private workspacePathKey(path: string): string {
    const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "").normalize("NFC");
    return process.platform === "win32" || process.platform === "darwin" ? normalized.toLowerCase() : normalized;
  }

  private async ensureTabClient(
    tab: ChatTab,
    options: { requireSessionRestore?: boolean } = {}
  ): Promise<void> {
    if (this.viewClosed || !this.tabs.includes(tab)) return;
    let starting = this.tabStarts.get(tab);
    if (!starting) {
      // Defer until the lock is registered, including synchronous start failures.
      starting = Promise.resolve().then(() => {
        if (this.tabStarts.get(tab) === starting) return this.startTabClient(tab);
      });
      this.tabStarts.set(tab, starting);
    }
    try {
      await starting;
    } catch (err) {
      if (options.requireSessionRestore) throw err;
    } finally {
      if (this.tabStarts.get(tab) === starting) {
        this.tabStarts.delete(tab);
        this.scheduleTabTrim();
      }
    }
  }

  private async startTabClient(tab: ChatTab): Promise<void> {
    const startup = this.tabStarts.get(tab);
    const ownsStartup = () => !this.viewClosed && this.tabs.includes(tab) && this.tabStarts.get(tab) === startup;
    if (!ownsStartup()) return;
    const agyWorkspace = tab.engine === "antigravity" && tab.sessionId
      ? this.getAgyConversationWorkspaceStatus(tab.sessionId.trim()) : undefined;
    if (agyWorkspace === "foreign" || agyWorkspace === "missing" ||
        (tab.sessionFile && !this.isSessionFileInCurrentWorkspace(tab.sessionFile))) {
      // Never reuse a live process or cached messages from a different vault.
      // Remove the binding only, leaving the native history untouched.
      const stale = tab.client;
      tab.client = null;
      if (this.client === stale) this.client = null;
      this.clearPreviousSessionState(tab);
      tab.label = "";
      tab.sessionFile = undefined;
      tab.sessionId = undefined;
      tab.restored = false;
      if (stale) {
        this.clearExtensionRequests(tab, stale);
        await stale.destroy().catch(() => undefined);
        if (!ownsStartup() || tab.client) return;
      }
    }

    // A tab switch only changes visibility. The existing process owns the
    // model and effort, and an idle AGY client also owns pending retries.
    if (tab.client && (tab.client.isRunning() || tab.client.engine === "antigravity")) return;
    if (tab.client) {
      const stale = tab.client;
      tab.client = null;
      if (this.client === stale) this.client = null;
      await stale.destroy().catch(() => undefined);
      if (!ownsStartup() || tab.client) return;
    }

    if (this.viewClosed || !this.tabs.includes(tab)) return;
    const client = this.createClient(tab);
    if (client.engine === "pi") tab.piCredentialsDirty = false;
    tab.client = client;
    const ownsClient = () => !this.viewClosed && this.tabs.includes(tab) && tab.client === client;

    client.on("event", (event: RpcEvent) => {
      if (!ownsClient()) return;
      if (event.type === "agent_start" || event.type === "message_start" || event.type === "compaction_start") {
        tab.historySnapshot = undefined;
      }
      this.recordTabRuntimeState(tab, event);
      if (event.type === "extension_ui_request" && this.queueExtensionRequest(tab, client, event)) return;
      if (event.type === "extension_ui_cancelled" && typeof event.id === "string") {
        this.clearExtensionRequests(tab, client, event.id);
        this.scheduleTabTrim();
        return;
      }
      if (event.type === "agent_settled") this.clearExtensionRequests(tab, client);
      if (event.type === "agent_settled" || event.type === "queue_update" || event.type === "compaction_end") {
        this.scheduleTabTrim();
      }
      if (this.activeTabId !== tab.id) {
        if (event.type === "message_start" && (event.message as PiHistoryMessage)?.role === "user") {
          tab.pendingUserImages = [];
        }
        return;
      }
      this.handleEvent(event, tab);
    });

    client.on("error", (err: Error) => {
      if (!ownsClient()) return;
      tab.activityNotice = "error";
      this.renderTabs();
      if (this.activeTabId === tab.id) this.setStatus(`❌ Error: ${err.message}`, "error");
    });

    client.on("close", () => {
      if (!ownsClient()) return;
      this.clearExtensionRequests(tab, client);
      tab.isStreaming = false;
      tab.isCompacting = false;
      tab.queueCount = tab.steeringCount = tab.followUpCount = 0;
      this.scheduleTabTrim();
      this.renderTabs();
      if (this.activeTabId === tab.id) {
        const engineLabel = client.engine === "dsh" ? "DSH" : client.engine === "antigravity" ? "Antigravity CLI" : "Pi process";
        this.setStatus(`⚠️ ${engineLabel} disconnected`, "warning");
        this.isStreaming = false;
        this.updateButtons();
      }
    });

    try {
      await client.start();
      if (!ownsClient()) {
        await client.destroy();
        return;
      }
      if (client.engine === "antigravity") {
        tab.sessionId = (client as AgyAgentClient).getConversationId() || tab.sessionId;
      } else if (client instanceof DshAgentClient) {
        tab.sessionId = client.getConversationId();
      } else if (tab.sessionFile || tab.piHasMessages) {
        // Pi can create a fresh conversation at a missing path. Only an
        // unused tab may start without the original file on disk.
        if (!tab.sessionFile || !this.isSessionFileInCurrentWorkspace(tab.sessionFile, tab.piHasMessages === true, tab.sessionId)) {
          throw new Error(this.plugin.settings.language === "zh"
            ? "无法确认原 Pi 会话，输入已保留。请从历史记录恢复或新建会话。"
            : "Cannot verify the original Pi session. Draft kept. Restore from history or start a new session.");
        }
        const result = await client.switchSession(tab.sessionFile);
        if (!ownsClient()) return;
        if (!result.success || (result.data as any)?.cancelled) {
          const restoreError = result.error || `Failed to restore session: ${tab.label}`;
          throw new Error(restoreError);
        }
      }
      await this.applyTabRuntimePreferences(tab);
      if (!ownsClient()) {
        await client.destroy();
        return;
      }
      if (ownsClient() && this.activeTabId === tab.id) {
        this.client = client;
        this.setStatus("Ready", "ok");
        void this.loadAvailableCommands(client);
      }
    } catch (err) {
      if (ownsClient() && this.activeTabId === tab.id) {
        const engineLabel = client.engine === "dsh" ? "DSH" : client.engine === "antigravity" ? "Antigravity CLI" : "pi";
        this.setStatus(
          `❌ Failed to start ${engineLabel}: ${(err as Error).message}`,
          "error"
        );
      }
      if (tab.client === client) tab.client = null;
      if (this.client === client) this.client = null;
      this.clearExtensionRequests(tab, client);
      await client.destroy().catch(() => undefined);
      throw err;
    }
  }

  private createClient(tab?: ChatTab): AgentClient {
    const settings = this.plugin.settings;
    const adapter = this.app.vault.adapter;
    const vaultBasePath =
      adapter instanceof FileSystemAdapter ? adapter.getBasePath() : undefined;

    const engine = this.preferredEngine(tab?.engine);
    if (tab?.engine === "antigravity" && engine !== tab.engine) {
      throw new Error("Antigravity is disabled");
    }
    if (engine === "dsh") {
      return new DshAgentClient({ cliPath: settings.dshPath, cwd: vaultBasePath || "", sessionId: tab?.sessionId });
    }

    if (engine === "antigravity") {
      const modelId = tab?.modelId || settings.agyModel || DEFAULT_AGY_MODEL_ID;
      const effort = tab?.thinkingLevel || settings.agyEffort || "high";
      return new AgyAgentClient({
        agyPath: settings.agyPath,
        modelId,
        effort,
        orchestrator: this.getEffectiveAgyOrchestratorConfig(tab),
        cwd: vaultBasePath,
        workspacePath: vaultBasePath,
        conversationId: tab?.sessionId,
        dangerouslySkipPermissions: settings.agyAutoApproveTools === true,
      });
    }

    const provider = tab?.modelProvider || settings.provider;
    const modelId = tab?.modelId || settings.modelId;
    const thinkingLevel = tab?.thinkingLevel || settings.thinkingLevel;

    return new PiAgentClient({
      piPath: settings.piPath,
      provider,
      modelId,
      thinkingLevel,
      apiKey: this.readProviderApiKey(provider),
      cwd: vaultBasePath,
      noSession: false,
      extensionPaths: this.plugin.piReloadBridgePath
        ? [this.plugin.piReloadBridgePath]
        : undefined,
    });
  }

  private readProviderApiKey(provider: string): string {
    const data = readPiAuth(join(homedir(), ".pi", "agent", "auth.json"));
    return piKeyForProvider(data, provider, this.plugin.settings);
  }

  /**
   * Refresh cached credentials and restart Pi clients without touching AGY tabs.
   */
  public async restartPiClients(): Promise<void> {
    this.piModelsCache = null;
    const tabs = this.tabs.filter(tab => tab.client?.engine === "pi");
    for (const tab of tabs) tab.piCredentialsDirty = true;
    // An in-progress turn can finish with its original process. Refresh it
    // before the next idle send, instead of aborting it from the settings UI.
    let failure: unknown;
    for (const tab of tabs) {
      try { await this.refreshPiCredentials(tab); }
      catch (error) { failure ??= error; }
    }
    if (failure) throw failure;
  }

  private async refreshPiCredentials(tab: ChatTab): Promise<boolean> {
    const client = tab.client;
    if (!tab.piCredentialsDirty || client?.engine !== "pi") return true;
    if (this.viewClosed || !this.tabs.includes(tab) || this.tabStarts.has(tab) ||
        tab.changingSession || tab.sendsInFlight || tab.isStreaming || tab.queueCount ||
        tab.reloadInFlight || tab.isCompacting || tab.engineSwitch || tab.hardSteerInFlight ||
        tab.abortInFlight || tab.pendingUIRequests?.length) return false;

    tab.reloadInFlight = true;
    tab.piCredentialsDirty = false;
    try {
      if (client.isRunning()) {
        const result = await client.getState(5_000);
        if (this.viewClosed || tab.client !== client || !this.tabs.includes(tab)) return false;
        const state = result.data;
        if (!result.success || !state || state.isStreaming !== false || state.isCompacting ||
            state.pendingMessageCount || tab.isStreaming || tab.queueCount) {
          tab.piCredentialsDirty = true;
          return false;
        }
        const saved = state.sessionFile && existsSync(state.sessionFile) &&
          this.isSessionFileInCurrentWorkspace(state.sessionFile, true, state.sessionId) ? state.sessionFile : undefined;
        if (!saved && state.messageCount !== 0) {
          tab.piCredentialsDirty = true;
          new Notice(this.plugin.settings.language === "zh"
            ? "当前会话尚无法确认可恢复，已保留原 Pi 进程。" : "Pi was kept running because its session could not be verified.");
          return false;
        }
        this.applyAuthoritativePiState(tab, state);
        tab.sessionFile = saved;
      }
      await client.destroy();
      if (this.viewClosed || tab.client !== client || !this.tabs.includes(tab)) return false;
      tab.client = null;
      tab.historySnapshot = undefined;
      if (this.client === client) this.client = null;
      await this.ensureTabClient(tab, { requireSessionRestore: true });
      const replacement = (tab as ChatTab).client;
      if (!replacement || this.viewClosed || !this.tabs.includes(tab)) return false;
      if (this.activeTab === tab) {
        this.client = replacement;
        this.commandCatalogClient = null;
        void this.loadAvailableCommands(replacement);
        void this.refreshStateDisplay(tab, replacement);
      }
      await this.persistSessionTabs();
      return !tab.piCredentialsDirty;
    } catch (error) {
      if (tab.client === client) tab.piCredentialsDirty = true;
      throw error;
    } finally {
      tab.reloadInFlight = false;
      this.scheduleTabTrim();
    }
  }

  /**
   * Recycle idle Antigravity CLI subprocesses and clear AGY caches after the
   * active account changes so subsequent turns use the new OAuth credentials.
   */
  public async handleAgyAccountSwitched(): Promise<void> {
    if (this.viewClosed) return;
    this.agyModelsCache = null;
    this.invalidateAgyHistoryCache();
    const activeEngine = this.activeTab?.engine || this.plugin.settings.defaultEngine || "pi";
    if (activeEngine === "antigravity") {
      this.closeModelPopup();
      this.closeEffortPopup();
    }
    for (const tab of this.tabs) {
      if (tab.engine === "antigravity" && tab.client instanceof AgyAgentClient) {
        await tab.client.onAccountSwitched().catch(() => undefined);
      }
    }
    if (activeEngine === "antigravity" && !this.activeTab?.isStreaming) {
      const agyPath = this.plugin.settings.agyPath;
      void AgyAgentClient.getAvailableModels(agyPath, { force: true })
        .then((models) => {
          if (this.viewClosed || this.plugin.settings.agyPath !== agyPath) return;
          if (models.length > 0) {
            this.setModelsCacheForEngine("antigravity", models);
            this.renderActiveTabModelAndEffort();
          }
        })
        .catch(() => undefined);
    }
    void this.refreshTopbarQuota({ postTurn: true });
    if (this.isHistoryOpen) void this.renderHistoryPanel();
  }

  private async applyTabRuntimePreferences(tab: ChatTab): Promise<void> {
    const client = tab.client;
    if (!client) return;
    // DSH restores its native choice. AGY has already resolved the requested
    // variant at startup, including any fallback for a retired model.
    if (client.engine !== "pi") {
      await this.syncTabStateFromPi(tab);
      return;
    }
    try {
      if (tab.modelProvider && tab.modelId) {
        await client.setModel(tab.modelProvider, tab.modelId);
      }
      if (tab.client !== client) return;
      if (tab.thinkingLevel) await client.setThinkingLevel(tab.thinkingLevel);
    } catch (err) {
      console.warn("[pimate] failed to apply tab runtime preferences", err);
    }
    if (tab.client !== client) return;
    // Reuse the state read for model/effort reconciliation. Pi can report a
    // successful switch to a newly created session at the original path.
    const verifyRestore = tab.piHasMessages === true && !!tab.sessionFile;
    const synced = await this.syncTabStateFromPi(tab, verifyRestore);
    if (verifyRestore && !synced && tab.client === client) {
      throw new Error(this.plugin.settings.language === "zh"
        ? "Pi 未确认恢复到原会话，消息未发送。"
        : "Pi did not confirm the original conversation. Message not sent.");
    }
  }

  private async reconnectDshForPreference(tab: ChatTab): Promise<void> {
    const dead = tab.client;
    if (dead) {
      tab.client = null;
      if (this.client === dead) this.client = null;
      await dead.destroy().catch(() => undefined);
    }
    if (this.viewClosed || this.activeTab !== tab || tab.changingSession) return;
    await this.ensureTabClient(tab, { requireSessionRestore: true });
    if (this.viewClosed || this.activeTab !== tab || tab.changingSession) return;
    if (!tab.client?.isRunning()) throw new Error("DSH session did not start");
    this.client = tab.client;
  }

  private async updateActiveTabModel(provider: string, modelId: string): Promise<void> {
    const tab = this.activeTab;
    if (!tab || this.viewClosed || tab.changingSession) return;
    const startup = this.tabStarts.get(tab);
    if (startup) {
      await startup.catch(error => {
        if ((tab.engine ?? "pi") !== "pi") throw error;
      });
    }
    if (this.viewClosed || this.activeTab !== tab || tab.changingSession) return;
    if (tab.engine === "dsh" && !tab.client?.isRunning()) {
      await this.reconnectDshForPreference(tab);
      if (this.viewClosed || this.activeTab !== tab || tab.changingSession) return;
    }
    const client = tab.client;
    if (!client || (tab.engine !== "antigravity" && !client.isRunning())) {
      // Save the explicit selection before restarting a disconnected tab.
      if (client) {
        tab.client = null;
        if (this.client === client) this.client = null;
        await client.destroy().catch(() => undefined);
        if (this.viewClosed || this.activeTab !== tab || tab.client || tab.changingSession) return;
      }
      tab.modelProvider = provider;
      tab.modelId = modelId;
      tab.piModelMeta = null;
      if (tab?.engine === "antigravity") {
        const clamped = clampAgyEffortForModel(
          modelId,
          tab.thinkingLevel || this.plugin.settings.agyEffort,
          this.agyModelsCache
        );
        tab.modelId = clamped.modelId;
        tab.thinkingLevel = clamped.effort;
        tab.piModelMeta = buildAgyModelMeta(clamped.modelId, this.agyModelsCache);
        this.plugin.settings.agyModel = clamped.modelId;
        if (clamped.effort) {
          this.plugin.settings.agyEffort = clamped.effort;
        }
      } else if (tab?.engine !== "dsh") {
        this.plugin.settings.provider = provider;
        this.plugin.settings.modelId = modelId;
      }
      await this.persistSessionTabs();
      if (this.viewClosed || this.activeTab !== tab) return;
      this.renderActiveTabModelAndEffort();
      if (!tab.client) {
        if (tab.engine !== "dsh") {
          await this.ensureTabClient(tab, { requireSessionRestore: true });
          const recoveredClient = (tab as ChatTab).client;
          if (this.viewClosed || this.activeTab !== tab) return;
          if (!recoveredClient?.isRunning()) {
            throw new Error("Session did not start; model selection was saved for retry");
          }
          this.client = recoveredClient;
          this.renderActiveTabModelAndEffort();
        } else {
          this.setStatus(
            this.plugin.settings.language === "zh"
              ? "模型设置已保存，切换到其他会话再切回以重试。"
              : "Model saved. Switch away and back to retry this session.", "warning");
        }
      }
      return;
    }

    let response;
    try {
      response = await client.setModel(provider, modelId);
      if (this.viewClosed || !this.tabs.includes(tab) || tab.client !== client || tab.changingSession) return;
    } catch (err) {
      console.error("[pimate] setModel failed", err);
      throw err;
    }
    if (!response?.success) {
      throw new Error(response?.error || "setModel failed");
    }

    // Stash metadata returned by Pi so the effort popup can render correctly
    // before the explicit getState() round-trip lands. Pi versions have
    // returned both `data = model` and `data = { model }`; accept either.
    tab.piModelMeta = this.extractPiModelFromRpcData(response.data);

    // Now pull authoritative state from Pi — it may have clamped the
    // current thinking level to a value the new model supports.
    await this.syncTabStateFromPi(tab);
    this.renderActiveTabModelAndEffort();

    // If an effort popup is open, the displayed model just changed; close it
    // so the user reopens with the new model's options.
    if (this.activeTab === tab && this.effortPopupEl) this.closeEffortPopup();
  }

  private getEffectiveAgyOrchestratorConfig(
    tab?: ChatTab | null
  ): AgyOrchestratorConfig {
    if (tab?.agyOrchestrator !== undefined) {
      return normalizeAgyOrchestratorConfig(tab.agyOrchestrator);
    }
    return normalizeAgyOrchestratorConfig({
      plannerEffort: this.plugin.settings.agyOrchestratorPlannerEffort,
      executorModel: this.plugin.settings.agyOrchestratorExecutorModel,
      executorEffort: this.plugin.settings.agyOrchestratorExecutorEffort,
    });
  }

  private async updateActiveTabAgyOrchestratorConfig(
    nextConfig: AgyOrchestratorConfig
  ): Promise<void> {
    const tab = this.activeTab;
    const isZh = this.plugin.settings.language === "zh";
    if (tab?.isStreaming) {
      new Notice(
        isZh
          ? "请等当前 Antigravity 回复结束后再调整 Orchestrator 配置"
          : "Wait for the current Antigravity turn to finish before changing Orchestrator settings"
      );
      return;
    }

    if (!tab || this.viewClosed || tab.changingSession || tab.engine !== "antigravity") return;
    const normalized = normalizeAgyOrchestratorConfig(nextConfig);
    const client = tab.client;
    if (client instanceof AgyAgentClient) {
      const resp = await client.setOrchestratorConfig(normalized);
      if (this.viewClosed || !this.tabs.includes(tab) || tab.client !== client || tab.changingSession) return;
      if (!resp.success) {
        new Notice(resp.error || "Failed to update Orchestrator settings");
        return;
      }
    }

    tab.agyOrchestrator = normalized;
    if (this.activeTab !== tab) return this.persistSessionTabs();
    this.plugin.settings.agyOrchestratorPlannerEffort = normalized.plannerEffort || "";
    this.plugin.settings.agyOrchestratorExecutorModel = normalized.executorModel || "";
    this.plugin.settings.agyOrchestratorExecutorEffort = normalized.executorEffort || "";
    await this.persistSessionTabs();
    this.renderActiveTabModelAndEffort();
  }

  private async updateActiveTabThinkingLevel(level: string): Promise<void> {
    const tab = this.activeTab;
    if (!tab || this.viewClosed || tab.changingSession) return;
    const startup = this.tabStarts.get(tab);
    if (startup) await startup;
    if (this.viewClosed || this.activeTab !== tab || tab.changingSession) return;
    if (tab.engine === "dsh" && !tab.client?.isRunning()) {
      await this.reconnectDshForPreference(tab);
      if (this.viewClosed || this.activeTab !== tab || tab.changingSession) return;
    } else if (!tab.client || (tab.engine !== "antigravity" && !tab.client.isRunning())) {
      const hadDeadClient = Boolean(tab?.client);
      if (tab?.client) {
        const deadClient = tab.client;
        tab.client = null;
        if (this.client === deadClient) this.client = null;
        await deadClient.destroy().catch(() => undefined);
        if (this.viewClosed || this.activeTab !== tab || tab.client || tab.changingSession) return;
      }
      if (tab.engine === "antigravity") {
        const clamped = clampAgyEffortForModel(
          tab.modelId || this.plugin.settings.agyModel || DEFAULT_AGY_MODEL_ID,
          level,
          this.agyModelsCache
        );
        tab.modelId = clamped.modelId;
        tab.thinkingLevel = clamped.effort || level;
        tab.piModelMeta = buildAgyModelMeta(clamped.modelId, this.agyModelsCache);
        this.plugin.settings.agyModel = clamped.modelId;
        this.plugin.settings.agyEffort = (clamped.effort || level) as any;
      } else if (tab?.engine !== "dsh") {
        if (tab) tab.thinkingLevel = level;
        this.plugin.settings.thinkingLevel = level;
      } else if (tab) {
        tab.thinkingLevel = level;
      }
      await this.persistSessionTabs();
      if (this.viewClosed || this.activeTab !== tab) return;
      this.renderActiveTabModelAndEffort();
      if (hadDeadClient && tab && tab.engine !== "antigravity") {
        this.setStatus(
          this.plugin.settings.language === "zh"
            ? "思考强度已保存，切换到其他会话再切回以重试。"
            : "Thinking level saved. Switch away and back to retry this session.",
          "warning"
        );
      }
      return;
    }

    const activeClient = tab.client;
    if (!activeClient) {
      throw new Error("Session client is not available");
    }

    let response;
    try {
      response = await activeClient.setThinkingLevel(level);
      if (this.viewClosed || !this.tabs.includes(tab) || tab.client !== activeClient || tab.changingSession) return;
    } catch (err) {
      console.error("[pimate] setThinkingLevel failed", err);
      throw err;
    }
    if (!response?.success) {
      throw new Error(response?.error || "setThinkingLevel failed");
    }

    // Pi/AGY may clamp or adjust suffixed model IDs; let getState() be authoritative.
    await this.syncTabStateFromPi(tab);
    if (this.isCurrentTabClient(tab, activeClient)) this.renderActiveTabModelAndEffort();
  }

  // ─── Pi authoritative state sync ───────────────────────────────────────────
  //
  // Pulls full state from Pi and reconciles it into the in-memory tab,
  // global settings, footer display, and persisted session. A monotonic
  // sequence plus client reference check guards against late responses that
  // arrive after a tab has switched clients or moved on to another sync.

  private extractPiModelFromRpcData(data: unknown): PiModel | null {
    if (!data || typeof data !== "object") return null;

    const maybeWrapped = data as { model?: unknown };
    if (maybeWrapped.model && typeof maybeWrapped.model === "object") {
      const model = maybeWrapped.model as Partial<PiModel>;
      if (typeof model.id === "string" && typeof model.provider === "string") {
        return model as PiModel;
      }
    }

    const maybeModel = data as Partial<PiModel>;
    if (typeof maybeModel.id === "string" && typeof maybeModel.provider === "string") {
      return maybeModel as PiModel;
    }

    return null;
  }

  private async syncTabStateFromPi(tab: ChatTab, verifyRestore = false): Promise<boolean> {
    if (!tab.client) return false;
    const client = tab.client;
    const seq = (tab.syncSeq ?? 0) + 1;
    tab.syncSeq = seq;

    let response;
    try {
      response = await client.getState();
    } catch (err) {
      console.warn("[pimate] getState failed", err);
      return false;
    }

    // Drop stale responses: tab moved on, or its client was swapped out.
    if (tab.syncSeq !== seq) return false;
    if (tab.client !== client) return false;
    if (!response?.success || !response.data) return false;
    if (verifyRestore && (!response.data.sessionFile ||
        this.workspacePathKey(response.data.sessionFile) !== this.workspacePathKey(tab.sessionFile ?? "") ||
        (tab.sessionId && response.data.sessionId !== tab.sessionId))) return false;

    this.applyAuthoritativePiState(tab, response.data);
    return true;
  }

  private applyAuthoritativePiState(
    tab: ChatTab,
    state: import("./PiAgentClient").PiAgentState
  ): void {
    const previousProvider = tab.modelProvider;
    const previousModelId = tab.modelId;
    const previousLevel = tab.thinkingLevel;
    const previousFile = tab.sessionFile;
    const previousId = tab.sessionId;

    if (state.model) {
      tab.piModelMeta = state.model;
      tab.modelProvider = state.model.provider;
      tab.modelId = state.model.id;
    } else if (tab.engine === "dsh") {
      tab.piModelMeta = null;
      tab.modelProvider = "dsh";
      tab.modelId = "";
    }
    if (typeof state.isCompacting === "boolean") {
      tab.isCompacting = state.isCompacting;
    }
    // Pi's get_state already carries the authoritative session binding. Keep
    // this independent of the context-meter UI/get_session_stats path so a
    // fork or clone cannot leave the tab pointing at its previous file.
    if (typeof state.sessionFile === "string") tab.sessionFile = state.sessionFile;
    if (typeof state.sessionId === "string") tab.sessionId = state.sessionId;
    if (tab.engine === "pi" && typeof state.messageCount === "number") tab.piHasMessages = state.messageCount > 0;
    if (typeof state.thinkingLevel === "string") {
      tab.thinkingLevel = state.thinkingLevel;
    } else if (tab.engine === "dsh" || (state.thinkingLevel == null && tab.piModelMeta?.reasoning === false)) {
      // Reasoning-off models may report no level at all; clear stale values.
      tab.thinkingLevel = "";
    }
    if (typeof state.isStreaming === "boolean") {
      tab.isStreaming = state.isStreaming;
      if (tab === this.activeTab) {
        this.isStreaming = state.isStreaming;
        this.updateButtons();
        this.renderActiveTabRuntimeStatus();
      }
    }

    const modelChanged =
      previousProvider !== tab.modelProvider ||
      previousModelId !== tab.modelId;
    const levelChanged = previousLevel !== tab.thinkingLevel;
    // Reflect into global settings so newly created/restarted tabs inherit
    // the Pi-confirmed pair (e.g. prevent openai-codex + MiniMax-M3 combos).
    if (
      modelChanged &&
      tab.modelProvider &&
      tab.modelId &&
      tab === this.activeTab && tab.engine !== "dsh"
    ) {
      if (tab.engine === "antigravity") {
        this.plugin.settings.agyModel = tab.modelId;
      } else {
        this.plugin.settings.provider = tab.modelProvider;
        this.plugin.settings.modelId = tab.modelId;
      }
    }
    if (
      levelChanged &&
      tab.thinkingLevel !== undefined &&
      tab === this.activeTab && tab.engine !== "dsh"
    ) {
      if (tab.engine === "antigravity") {
        const effort = tab.thinkingLevel.trim().toLowerCase();
        if (isAgyEffortLevel(effort)) this.plugin.settings.agyEffort = effort;
      } else {
        this.plugin.settings.thinkingLevel = tab.thinkingLevel;
      }
    }

    // Persist + notify footer only when something actually changed.
    if (modelChanged || levelChanged || previousFile !== tab.sessionFile || previousId !== tab.sessionId) {
      this.runAsync(() => this.persistSessionTabs());
      if (tab.engine === "dsh" && tab === this.activeTab) {
        this.renderActiveTabModelAndEffort();
        return;
      }
      if (
        modelChanged &&
        tab.modelProvider &&
        tab.modelId &&
        tab === this.activeTab
      ) {
        this.updateModelDisplay(tab.modelProvider, tab.modelId);
      }
      if (levelChanged && tab === this.activeTab && this.footerEffortCurrent) {
        this.footerEffortCurrent.setText(
          this.getTabEffortDisplayLabel(tab, tab.thinkingLevel ?? "")
        );
      }
    }
  }

  private createRenderComponent(): Component {
    if (typeof Component === "function") {
      const comp = new Component();
      comp.load?.();
      return comp;
    }
    return this as unknown as Component;
  }

  private getChatRenderComponent(owner: HTMLElement): Component {
    const components = this.chatRenderComponents ??= new Map();
    let component = components.get(owner);
    if (!component) {
      component = this.createRenderComponent();
      components.set(owner, component);
    }
    return component;
  }

  private releaseChatRenderComponent(owner: HTMLElement): void {
    const component = this.chatRenderComponents?.get(owner);
    this.chatRenderComponents?.delete(owner);
    if (component && component !== (this as unknown as Component)) component.unload?.();
  }

  private removeRenderedMessage(message: RenderedMessage): void {
    this.releaseChatRenderComponent(message.el);
    message.el.remove();
  }

  private unloadStreamPreviewComponent(): void {
    const comp = this.streamPreviewComponent;
    this.streamPreviewComponent = null;
    if (comp && comp !== (this as unknown as Component)) {
      comp.unload?.();
    }
  }

  private resetChatRenderComponent(): void {
    this.unloadStreamPreviewComponent();
    for (const owner of this.chatRenderComponents?.keys() ?? []) {
      this.releaseChatRenderComponent(owner);
    }
  }

  private clearChatContainer(): void {
    this.resetChatRenderComponent();
    this.chatContainer?.empty();
  }

  private resetActiveRenderState(): void {
    if (this.renderTimeout) window.clearTimeout(this.renderTimeout);
    this.renderTimeout = null;
    this.unloadStreamPreviewComponent();
    this.streamingTextEl = null;
    this.streamingCursorEl = null;
    this.streamRenderVersions = new WeakMap();
    this.currentAssistantMsg = null;
    this.currentTextBlock = null;
    this.currentThinkingBlock = null;
    this.currentThinkingContent = null;
    this.currentBlockRawText = "";
    this.currentRawText = "";
    if (this.thinkingTimer != null) window.clearInterval(this.thinkingTimer);
    this.thinkingTimer = null;
  }

  // ─── Event Handling ───────────────────────────────────────────────────

  private getQueueCounts(event: RpcEvent): { steering: number; followUp: number } {
    const steering = event.steering as string[] | undefined;
    const followUp = event.followUp as string[] | undefined;
    return {
      steering: steering?.length || 0,
      followUp: followUp?.length || 0,
    };
  }

  private recordTabRuntimeState(tab: ChatTab, event: RpcEvent): void {
    if (event.type === "agent_start") tab.reviewGeneration = (tab.reviewGeneration ?? 0) + 1;
    // A get_state already in flight may describe the state before this event.
    if (event.type === "agent_start" || event.type === "agent_settled" ||
        event.type === "compaction_start" || event.type === "compaction_end") {
      tab.syncSeq = (tab.syncSeq ?? 0) + 1;
    }
    if (tab.client?.engine === "pi") {
      if (event.type === "message_start" && !tab.piHasMessages) {
        tab.piHasMessages = true;
        if (tab.sessionFile) this.runAsync(() => this.persistSessionTabs());
      }
      const msg = event.message as PiHistoryMessage | undefined;
      if (event.type === "agent_start" || (event.type === "message_start" && msg?.role === "user")) {
        tab.piFailure = undefined;
        tab.piCancelled = false;
      }
      if (event.type === "message_end" && msg?.role === "assistant") {
        tab.piCancelled = msg.stopReason === "aborted";
        tab.piFailure = msg.stopReason === "error" ? this.piFailureText(msg.errorMessage) : undefined;
      }
      if (event.type === "auto_retry_end") {
        tab.piCancelled = event.finalError === "Retry cancelled";
        if (event.success || tab.piCancelled) tab.piFailure = undefined;
        else tab.piFailure ??= this.piFailureText(event.finalError);
      }
      if (event.type === "agent_settled") {
        if (event.aborted === true) {
          tab.piCancelled = true;
          tab.piFailure = undefined;
        }
        if (tab.piFailure || tab.piCancelled) tab.smartReviewOriginalGoal = null;
        if (tab.piFailure) tab.activityNotice = "error";
      }
    }
    switch (event.type) {
      case "agent_start":
        tab.isStreaming = true;
        tab.activityNotice = undefined;
        this.renderTabs();
        break;
      case "agent_end":
        // A run can end while another queued run is about to start. Pi only
        // becomes fully idle at agent_settled.
        break;
      case "agent_settled":
        tab.isStreaming = false;
        this.scheduleTopbarTotalTokensRefresh(500);
        if (this.activeTabId !== tab.id && tab.activityNotice !== "error") tab.activityNotice = "completed";
        this.renderTabs();
        break;
      case "message_update": {
        const delta = event.assistantMessageEvent as AssistantMessageEvent | undefined;
        if (tab.client?.engine !== "pi" && delta?.type === "error" && delta.errorCategory !== "cancelled") {
          tab.activityNotice = "error";
          this.renderTabs();
        }
        break;
      }
      case "compaction_start":
        tab.isCompacting = true;
        break;
      case "compaction_end":
        tab.isCompacting = false;
        break;
      case "queue_update": {
        const counts = this.getQueueCounts(event);
        tab.steeringCount = counts.steering;
        tab.followUpCount = counts.followUp;
        tab.queueCount = counts.steering + counts.followUp;
        break;
      }
      case "thinking_level_changed":
      case "model_changed":
        // Startup reconciles these explicitly after restoring the session.
        // An early event must not persist the launcher's temporary session ID.
        if (tab.client?.engine === "pi" && (this.tabStarts.has(tab) || tab.changingSession)) break;
        // Authoritative state — pull full state from Pi to reconcile.
        // The level / model fields on this event are advisory; getState()
        // is the single source of truth for clamp results.
        void this.syncTabStateFromPi(tab);
        break;
    }
  }

  private renderActiveTabRuntimeStatus(): void {
    const tab = this.activeTab;
    if (!tab) {
      this.setStatus("✅ Ready", "ok");
      return;
    }
    const queueCount = tab.queueCount || 0;
    if (queueCount > 0) {
      const steering = tab.steeringCount || 0;
      const followUp = tab.followUpCount || 0;
      const isZh = this.plugin.settings.language !== "en";
      const queueLabel = isZh
        ? [
            steering > 0 ? `转向 ${steering}` : "",
            followUp > 0 ? `排队 ${followUp}` : "",
          ].filter(Boolean).join(" · ")
        : [
            steering > 0 ? `steer ${steering}` : "",
            followUp > 0 ? `follow-up ${followUp}` : "",
          ].filter(Boolean).join(" · ");
      this.setStatus(`📋 ${queueLabel || `${queueCount} queued`}`, "thinking");
    } else if (tab.isStreaming) {
      this.setStatus("🤔 Thinking...", "thinking");
    } else if (tab.piFailure && tab.client?.engine === "pi") {
      this.setStatus(tab.piFailure, "warning");
    } else {
      this.setStatus("✅ Ready", "ok");
    }
  }

  private handleEvent(event: RpcEvent, sourceTab?: ChatTab | null): void {
    const tab = sourceTab || this.activeTab;
    switch (event.type) {
      case "dsh_attempt_discarded": {
        if (tab?.engine !== "dsh" || typeof event.dshAttempt !== "string") break;
        const message = this.currentAssistantMsg;
        if (!message) break;
        for (const child of Array.from(message.contentEl.children)) {
          if (child.getAttribute("data-dsh-attempt") !== event.dshAttempt) continue;
          this.invalidateStreamRender(child as HTMLElement);
          child.remove();
        }
        this.resetActiveRenderState();
        this.currentAssistantMsg = message;
        this.currentRawText = typeof event.text === "string" ? event.text : "";
        break;
      }
      case "agent_start":
        this.isStreaming = true;
        if (tab) tab.isStreaming = true;
        this.startSpeedIndicator();
        this.updateButtons();
        this.setStatus("🤔 Thinking...", "thinking");
        break;

      case "agent_end":
        // End of one run is not the end of the queue. Keep the generating UI
        // active until Pi emits agent_settled.
        this.resetActiveRenderState();
        this.renderActiveTabRuntimeStatus();
        break;

      case "agent_settled":
        this.isStreaming = false;
        if (tab) tab.isStreaming = false;
        for (const pending of this.pendingQueuedMessages) {
          pending.rendered.el.removeClass("is-queued");
        }
        this.pendingQueuedMessages = [];
        this.resetActiveRenderState();
        this.stopSpeedIndicator();
        this.updateButtons();
        this.renderActiveTabRuntimeStatus();
        if (tab?.piFailure && tab.client?.engine === "pi" && !tab.hardSteerInFlight) {
          this.setStatus(tab.piFailure, "warning");
          const last = this.renderedMessages.at(-1);
          if (!last?.contentEl?.querySelector(".pi-agent-error-block")) {
            const reply = this.addMessage("assistant", "");
            reply.contentEl.createDiv("pi-agent-error-block").setText(tab.piFailure);
            this.scrollToBottom();
          }
        }
        // A hard steer immediately follows this settled event with a fresh
        // prompt. Reloading history or starting Smart Review in between would
        // race that replacement prompt and can revive the old direction.
        if (!tab?.hardSteerInFlight && event.preserveDisplayedMessages !== true) {
          void this.refreshForkMessagesAndReloadHistory();
          if (!tab?.piFailure && !tab?.piCancelled && event.aborted !== true) {
            void this.maybeAutoContinueSmartReview(tab || undefined);
          }
        }
        break;

      case "message_start":
        this.handleMessageStart(event, tab);
        break;

      case "message_update":
        this.handleMessageUpdate(event);
        break;

      case "message_end":
        this.handleMessageEnd(event);
        break;

      case "tool_execution_start":
        this.handleToolStart(event);
        break;

      case "tool_execution_update":
        this.handleToolUpdate(event);
        break;

      case "tool_execution_end":
        this.handleToolEnd(event);
        break;

      case "turn_start":
        this.setStatus("🔄 Processing turn...", "thinking");
        break;

      case "turn_end":
        this.renderActiveTabRuntimeStatus();
        break;

      case "queue_update":
        this.handleQueueUpdate(event, tab);
        break;

      case "compaction_start":
        this.setStatus("📦 Compacting context...", "thinking");
        break;

      case "compaction_end":
        this.compactedContextActive = !event.aborted;
        this.setStatus("✅ Compaction complete", "ok");
        break;

      case "auto_retry_start": {
        const attempt = typeof event.attempt === "number" ? event.attempt : 1;
        const maxAttempts = typeof event.maxAttempts === "number" ? event.maxAttempts : 3;
        this.setStatus(
          this.plugin.settings.language !== "en"
            ? `↻ 正在自动重试 (${attempt}/${maxAttempts})…`
            : `↻ Auto-retrying (${attempt}/${maxAttempts})…`,
          "thinking"
        );
        break;
      }

      case "auto_retry_end":
        this.renderActiveTabRuntimeStatus();
        break;

      case "extension_error":
        console.error("[pi-agent] Extension error", event);
        if (event.event !== "command") {
          new Notice(
            getPimateUiText(this.plugin.settings.language, "piExtensionError", {
              error: String(
                event.error ||
                  getPimateUiText(this.plugin.settings.language, "unknownError")
              ),
            })
          );
        }
        break;

      case "extension_ui_request":
        // Handle extension UI requests from pi extensions
        this.handleExtensionUIRequest(event);
        break;

      default:
        // Unknown event, log for debugging
        console.log("[pi-agent] Unhandled event:", event.type, event);
    }
  }

  private handleMessageStart(event: RpcEvent, sourceTab?: ChatTab | null): void {
    const message = event.message as {
      role: string;
      content?: string | MessageContent[];
      retry?: boolean;
    };
    if (!message) return;
    const followBottom = this.captureBottomFollow();
    const tab = sourceTab || this.activeTab;

    if (message.role === "user") {
      if (message.retry) {
        this.addSystemMessage(
          this.plugin.settings.language !== "en"
            ? "↻ 正在重试上一轮 AGY 请求…"
            : "↻ Retrying the previous AGY request…"
        );
        return;
      }
      const content =
        typeof message.content === "string"
          ? message.content
          : message.content
              ?.map((c) => c?.text || c?.thinking || "")
              .join("") || "";
      const nativeImages = getMessageImages(message.content);
      const visibleContent = stripPiImageDimensionNotes(content, nativeImages.length);
      const pendingIndex = this.findPendingQueuedMessage(visibleContent);
      if (pendingIndex !== -1) {
        const [pending] = this.pendingQueuedMessages.splice(pendingIndex, 1);
        pending.rendered.el.removeClass("is-queued");
        if (this.parseExpandedSkillMessage(content)) {
          this.renderUserMessageContent(pending.rendered.el, pending.rendered.contentEl, visibleContent);
        }
        if (nativeImages.length > 0) this.renderUserMessageImages(pending.rendered, nativeImages);
        pending.rendered.el.setAttribute("data-rpc-message", content);
        if (tab) tab.pendingUserImages = [];
        this.updateButtons();
        return;
      }

      const rendered = this.addMessage("user", this.stripRecentContextGuard(visibleContent));
      // Prefer Pi's authoritative normalized image blocks, then pending originals,
      // and finally AGY's persisted Vault image references.
      const images: MessageImage[] =
        nativeImages.length > 0
          ? nativeImages
          : tab?.pendingUserImages?.length
            ? tab.pendingUserImages
            : this.resolveAgyVaultImagesFromText(visibleContent);
      if (images.length > 0) this.renderUserMessageImages(rendered, images);
      if (tab) tab.pendingUserImages = [];
    } else if (message.role === "assistant") {
      this.currentAssistantMsg = this.addMessage("assistant", "");
      this.currentTextBlock = null;
      this.currentThinkingBlock = null;
      this.currentThinkingContent = null;
      this.currentRawText = "";
      this.currentBlockRawText = "";
      this.lastRenderTime = 0;
      if (this.renderTimeout) {
        window.clearTimeout(this.renderTimeout);
        this.renderTimeout = null;
      }
      followBottom();
    } else if (message.role === "toolResult") {
      // Tool results are handled by tool_execution_end
    }
  }

  private ensureAssistantStreamMessage(): RenderedMessage {
    if (!this.currentAssistantMsg) {
      this.currentAssistantMsg = this.addMessage("assistant", "");
      this.currentTextBlock = null;
      this.currentThinkingBlock = null;
      this.currentThinkingContent = null;
      this.currentRawText = "";
      this.currentBlockRawText = "";
      this.lastRenderTime = 0;
    }
    return this.currentAssistantMsg;
  }

  private handleMessageUpdate(event: RpcEvent): void {
    const delta = event.assistantMessageEvent as AssistantMessageEvent;
    if (!delta) return;

    switch (delta.type) {
      case "text_start":
        this.currentBlockRawText = "";
        this.currentTextBlock = null;
        this.streamingTextEl = null;
        this.streamingCursorEl = null;
        break;

      case "text_delta": {
        const message = this.ensureAssistantStreamMessage();
        // A tool-only assistant wrapper is compact and has no role badge;
        // restore the normal badge if AGY later emits visible text in it.
        message.el.removeClass("is-tool-only");
        if (!this.currentTextBlock) {
          const usePretty = this.shouldUsePrettyStreaming(0);
          this.currentTextBlock =
            message.contentEl.createDiv(
              usePretty
                ? "pi-agent-text-block markdown-preview-view markdown-rendered"
                : "pi-agent-text-block pi-agent-streaming-block"
            );
          if (typeof event.dshAttempt === "string") {
            this.currentTextBlock.setAttribute("data-dsh-attempt", event.dshAttempt);
          }
          if (!usePretty) {
            this.streamingTextEl = this.currentTextBlock.createDiv(
              "pi-agent-streaming-text"
            );
            this.streamingCursorEl = this.currentTextBlock.createSpan(
              "pi-agent-streaming-cursor"
            );
          }
        }
        const deltaText = delta.delta || "";
        this.currentBlockRawText += deltaText;
        this.currentRawText += deltaText;
        this.addSpeedDelta(deltaText);
        this.currentTextBlock.setAttribute("data-stream-raw", this.currentBlockRawText);

        const usePretty = this.shouldUsePrettyStreaming(this.currentBlockRawText.length);
        if (usePretty) {
          this.throttleRender(this.currentBlockRawText, this.currentTextBlock);
        } else {
          if (!this.currentTextBlock.classList.contains("pi-agent-streaming-block")) {
            this.convertCurrentTextBlockToFastStreaming();
          }
          this.appendStreamingDelta(this.currentBlockRawText, deltaText);
        }
        break;
      }

      case "thinking_start":
        if (this.plugin.settings.showThinking) {
          const message = this.ensureAssistantStreamMessage();
          message.el.removeClass("is-tool-only");
          this.thinkingStartedAt = Date.now();
          this.currentThinkingBlock =
            message.contentEl.createDiv(
              "pi-agent-thinking-block"
            );
          if (typeof event.dshAttempt === "string") {
            this.currentThinkingBlock.setAttribute("data-dsh-attempt", event.dshAttempt);
          }
          const header = this.currentThinkingBlock.createDiv(
            "pi-agent-thinking-header"
          );
          const iconSpan = header.createSpan("pi-agent-thinking-icon");
          setIcon(iconSpan, "brain");
          const textSpan = header.createSpan("pi-agent-thinking-text");
          textSpan.setText(" Thinking (1s)...");

          this.currentThinkingContent =
            this.currentThinkingBlock.createDiv(
              "pi-agent-thinking-content"
            );

          const block = this.currentThinkingBlock;
          header.onclick = () => {
            block.toggleClass("is-collapsed", !block.hasClass("is-collapsed"));
          };

          if (this.thinkingTimer) {
            window.clearInterval(this.thinkingTimer);
          }
          this.thinkingTimer = window.setInterval(() => {
            const elapsed = this.thinkingStartedAt
              ? Math.max(1, Math.round((Date.now() - this.thinkingStartedAt) / 1000))
              : 1;
            const textSpan = header.querySelector(".pi-agent-thinking-text");
            if (textSpan) {
              textSpan.setText(` Thinking (${elapsed}s)...`);
            }
          }, 1000);
        }
        break;

      case "thinking_delta":
        if (this.currentThinkingContent) {
          const followBottom = this.captureBottomFollow();
          this.currentThinkingContent.appendText(delta.delta || "");
          followBottom();
        }
        break;

      case "thinking_end":
        if (this.thinkingTimer) {
          window.clearInterval(this.thinkingTimer);
          this.thinkingTimer = null;
        }
        if (this.currentThinkingBlock) {
          this.currentThinkingBlock.addClass("is-collapsed");
          const header =
            this.currentThinkingBlock.querySelector(
              ".pi-agent-thinking-header"
            );
          if (header) {
            const elapsed = this.thinkingStartedAt
              ? Math.max(1, Math.round((Date.now() - this.thinkingStartedAt) / 1000))
              : 0;
            const textSpan = header.querySelector(".pi-agent-thinking-text");
            if (textSpan) {
              textSpan.setText(elapsed > 0 ? ` Thought for ${elapsed}s` : " Thought");
            }
          }
        }
        break;

      case "toolcall_start":
        // Tool call started - will be fleshed out in tool_execution events
        break;

      case "done":
        break;

      case "error": {
        // Pi reports the final outcome after retries. An individual attempt can recover.
        if (this.activeTab?.client?.engine === "pi") break;
        const followBottom = this.captureBottomFollow();
        const message = this.ensureAssistantStreamMessage();
        message.el.removeClass("is-tool-only");
        const errorEl = message.contentEl.createDiv("pi-agent-error-block");
        const isAgyFailure = !!delta.errorCategory;
        const isCancelled = delta.errorCategory === "cancelled";
        const receivedModelOutput = delta.receivedModelOutput === true;
        const isZh = this.plugin.settings.language !== "en";
        const summary = isAgyFailure
          ? this.getAgyFailureSummary(delta.errorCategory || "unknown", isZh, receivedModelOutput)
          : `Error: ${delta.reason || "Unknown error"}`;
        errorEl.toggleClass("is-cancelled", isCancelled);
        errorEl.toggleClass("has-response", receivedModelOutput && !isCancelled);
        errorEl.createSpan({ text: isCancelled ? summary : `⚠️ ${summary}` });

        if (!isCancelled && ((isAgyFailure && delta.reason) || delta.diagnostic)) {
          const details = errorEl.createEl("details", { cls: "pi-agent-error-detail" });
          details.createEl("summary", { text: isZh ? "查看诊断信息" : "Show diagnostics" });
          if (isAgyFailure && delta.reason) {
            details.createDiv().setText(`${isZh ? "AGY 信息（已脱敏）：" : "AGY detail (redacted): "}${delta.reason}`);
          }
          if (delta.diagnostic) details.createDiv().setText(delta.diagnostic);
        }
        if (!isCancelled && delta.retryable) {
          const retryBtn = errorEl.createEl("button", {
            text: isZh ? "↻ 重试本轮" : "↻ Retry this turn",
            cls: "pi-agent-error-retry",
            attr: {
              title: isZh
                ? "仅重新发送本轮请求；Pimate 不会自动重试。"
                : "Resend this turn only. Pimate never retries automatically.",
            },
          });
          const tab = this.activeTab;
          const client = tab?.client;
          const turn = tab?.reviewGeneration;
          retryBtn.onclick = () => {
            if (!tab || !client || !this.isCurrentTabClient(tab, client) || tab.reviewGeneration !== turn) {
              retryBtn.remove();
              return;
            }
            this.retryLastAgyTurn(retryBtn);
          };
        }
        followBottom();
        break;
      }
    }
  }

  private getAgyFailureSummary(
    category: string,
    isZh: boolean,
    receivedModelOutput = false
  ): string {
    if (category === "content_safety") {
      return isZh
        ? (receivedModelOutput
          ? "AGY 的本轮回复被内容安全策略拦截；已显示部分可能不完整，会话已保留。"
          : "AGY 的本轮回复被内容安全策略拦截。请换一种合规表述后再试。")
        : (receivedModelOutput
          ? "AGY's reply was blocked by content safety filters; the visible portion may be incomplete and the session is preserved."
          : "AGY blocked this reply through content safety filters. Try a compliant rewording.");
    }
    if (receivedModelOutput && category !== "cancelled") {
      return isZh
        ? "AGY 已产生回复内容，但收尾异常，会话已保留。"
        : "AGY produced reply content, but turn finalization failed; the session is preserved.";
    }
    if (!isZh) {
      switch (category) {
        case "network": return "AGY connection was interrupted; the session is preserved.";
        case "timeout": return "AGY timed out waiting for this turn; the session is preserved.";
        case "authentication": return "AGY authentication failed.";
        case "quota": return "AGY quota or rate limit was reached.";
        case "permission": return "AGY denied this operation.";
        case "process": return "AGY process exited unexpectedly; the session is preserved.";
        case "cancelled": return "Operation stopped by user.";
        case "interrupted": return "AGY interrupted this turn; the session is preserved.";
        default: return "AGY could not complete this turn; the session is preserved.";
      }
    }
    switch (category) {
      case "network": return "AGY 连接中断，会话已保留。";
      case "timeout": return "AGY 等待本轮响应超时，会话已保留。";
      case "authentication": return "AGY 登录或鉴权失败。";
      case "quota": return "AGY 用量额度或请求频率受限。";
      case "permission": return "AGY 拒绝了这项操作。";
      case "process": return "AGY 进程意外退出，会话已保留。";
      case "cancelled": return "已停止本轮任务。";
      case "interrupted": return "AGY 本轮被中断，会话已保留。";
      default: return "AGY 未能完成本轮，会话已保留。";
    }
  }

  private retryLastAgyTurn(button: HTMLButtonElement): void {
    const tab = this.activeTab;
    const client = tab?.client;
    if (!tab || !client || client.engine !== "antigravity" || button.disabled ||
        this.plugin.settings.enableAntigravity === false || tab.sendsInFlight ||
        tab.changingSession || tab.abortInFlight || tab.isCompacting || tab.engineSwitch) return;

    button.disabled = true;
    tab.sendsInFlight = (tab.sendsInFlight ?? 0) + 1;
    this.runAsync(async () => {
      try {
        if (tab.isStreaming) {
          throw new Error("Wait for the current turn to finish before retrying");
        }
        const isZh = this.plugin.settings.language !== "en";
        this.setStatus(isZh ? "↻ 正在重试本轮…" : "↻ Retrying this turn…", "thinking");
        const response = await (client as AgyAgentClient).retryLastFailedPrompt();
        if (!response.success) throw new Error(response.error || "AGY did not accept the retry");
        button.remove();
      } catch (err) {
        button.disabled = false;
        new Notice(
          `❌ ${this.plugin.settings.language !== "en" ? "重试失败：" : "Retry failed: "}${(err as Error).message}`
        );
      } finally {
        tab.sendsInFlight = (tab.sendsInFlight ?? 1) - 1;
        this.scheduleTabTrim();
      }
    });
  }

  private handleMessageEnd(event: RpcEvent): void {
    if (this.thinkingTimer) {
      window.clearInterval(this.thinkingTimer);
      this.thinkingTimer = null;
    }
    if (this.renderTimeout) {
      window.clearTimeout(this.renderTimeout);
      this.renderTimeout = null;
    }

    if (this.currentAssistantMsg) {
      this.currentAssistantMsg.el.setAttribute("data-raw-content", this.currentRawText);
      const followBottom = this.captureBottomFollow();
      const renderPromises: Promise<unknown>[] = [];

      // Finalize all streaming text blocks: replace the cheap <pre>-style buffer
      // with a single full MarkdownRenderer pass.
      this.unloadStreamPreviewComponent();
      const streamingBlocks =
        this.currentAssistantMsg.contentEl.querySelectorAll(
          ".pi-agent-text-block"
        );
      streamingBlocks.forEach((textBlock: any) => {
        this.invalidateStreamRender(textBlock);
        const pre = textBlock.querySelector(
          ".pi-agent-streaming-text"
        ) as HTMLElement | null;
        const raw = textBlock.getAttribute("data-stream-raw") || pre?.textContent || "";
        if (raw.trim().length > 0) {
          // Swap to a real markdown block.
          textBlock.classList.remove("pi-agent-streaming-block");
          textBlock.classList.add(
            "markdown-preview-view",
            "markdown-rendered"
          );
          textBlock.empty();
          renderPromises.push(MarkdownRenderer.render(
            this.app,
            this.normalizeAssistantMarkdown(raw),
            textBlock as HTMLElement,
            "",
            this.getChatRenderComponent(this.currentAssistantMsg!.el)
          ));
        } else {
          textBlock.remove();
        }
      });

      this.streamingTextEl = null;
      this.streamingCursorEl = null;

      // Inline option chips: when the AI ends its message with a list of
      // numbered/lettered options followed by a question, render them as
      // clickable chips that fill the input. The user can also type freely.
      const parsed = this.parseOptionsFromMessage(this.currentRawText);
      if (parsed && parsed.options.length >= 2) {
        this.renderOptionChips(this.currentAssistantMsg, parsed.options, parsed.isQuestion);
      }
      this.finalizeAssistantMessageVisibility(this.currentAssistantMsg);

      followBottom();
      void Promise.all(renderPromises).then(followBottom);
    } else {
      this.scrollToBottom();
    }
  }

  private parseOptionsFromMessage(
    text: string
  ): { options: string[]; isQuestion: boolean } | null {
    if (!text) return null;
    const lines = text.split("\n").map((l) => l.trim());
    // 只识别显式编号（1. / 2) / a. / 一、 等）；不再把普通 bullet（- * •）
    // 误判为选项，避免回复里随手列点 → 跳出快速选项。
    const optionRe = /^(?:\d+[.)]|[一二三四五六七八九十]+[、.)]|[a-zA-Z][.)])\s+(.+)$/;

    // 找到所有连续选项块及位置（不止一个，可能存在历史/总结 + 提问）
    type Block = { startIdx: number; endIdx: number; options: string[] };
    const blocks: Block[] = [];
    let cur: Block | null = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line === "") {
        if (cur && cur.options.length >= 2) blocks.push(cur);
        cur = null;
        continue;
      }
      const m = line.match(optionRe);
      if (m) {
        if (!cur) cur = { startIdx: i, endIdx: i, options: [] };
        cur.endIdx = i;
        cur.options.push(m[1].trim());
      } else {
        if (cur && cur.options.length >= 2) blocks.push(cur);
        cur = null;
      }
    }
    if (cur && cur.options.length >= 2) blocks.push(cur);
    if (blocks.length === 0) return null;

    const last = blocks[blocks.length - 1];

    // 要求：选项块后面**紧跟**的下一行是非空问题。
    // - 如果列表后面还有别的内容（其他段、表格、列表），不认为是在问选哪个
    // - 问题不能是 yes/no（不要 `要...吗` 模式），必须真的是在问选哪个
    let nextLine: string | null = null;
    for (let i = last.endIdx + 1; i < lines.length; i++) {
      if (lines[i] !== "") {
        nextLine = lines[i];
        break;
      }
    }
    if (nextLine === null) return null;

    const isSelectionQuestion =
      /[?？]\s*$/.test(nextLine) || // 以 ? / ？ 结尾（开放或选择问句）
      /请选择|请告诉我|选哪个|用哪个|choose|pick|select/i.test(nextLine); // 显式选择短语
    if (!isSelectionQuestion) return null;

    return { options: last.options.slice(0, 8), isQuestion: true };
  }

  private renderOptionChips(
    message: RenderedMessage,
    options: string[],
    isQuestion: boolean
  ): void {
    if (message.contentEl.querySelector(".pi-agent-option-chips")) return;
    const isZh = this.plugin.settings.language === "zh";
    const wrap = message.contentEl.createDiv("pi-agent-option-chips");
    const label = wrap.createDiv("pi-agent-option-chips-label");
    label.setText(
      isQuestion
        ? isZh
          ? "快捷选项（也可直接在下方输入框自行回复）："
          : "Quick options (or just type your answer in the input below):"
        : isZh
          ? "快捷选项（也可直接在下方输入框自行回复）："
          : "Quick options (or just type your answer in the input below):"
    );

    const selected = new Set<string>();
    const chipEls: HTMLElement[] = [];

    for (const opt of options) {
      const chip = wrap.createEl("button", {
        text: opt,
        cls: "pi-agent-option-chip",
        attr: { type: "button" },
      });
      chipEls.push(chip);
      chip.onclick = () => {
        if (selected.has(opt)) {
          selected.delete(opt);
          chip.removeClass("is-selected");
        } else {
          selected.add(opt);
          chip.addClass("is-selected");
        }
        updateSubmit();
      };
    }

    const submit = wrap.createEl("button", {
      text: isZh ? "提交 (0)" : "Submit (0)",
      cls: "pi-agent-option-submit is-disabled",
      attr: { type: "button" },
    });
    submit.onclick = () => {
      if (selected.size === 0) return;
      const text = Array.from(selected).join("\n");
      this.setInputText(text);
      this.inputEl?.focus();
      // Trigger send after the input is set.
      this.runAsync(() => this.sendMessage());
    };

    const customBtn = wrap.createEl("button", {
      text: isZh ? "✎ 自行输入" : "✎ Type your own",
      cls: "pi-agent-option-custom",
      attr: { type: "button" },
    });
    customBtn.onclick = () => {
      this.inputEl?.focus();
      this.inputEl?.scrollIntoView({ block: "center", behavior: "smooth" });
    };

    const clearBtn = wrap.createEl("button", {
      text: isZh ? "清空" : "Clear",
      cls: "pi-agent-option-clear",
      attr: { type: "button" },
    });
    clearBtn.onclick = () => {
      selected.clear();
      chipEls.forEach((c) => c.removeClass("is-selected"));
      updateSubmit();
    };

    const updateSubmit = () => {
      const count = selected.size;
      submit.setText(
        isZh ? `提交 (${count})` : `Submit (${count})`
      );
      submit.toggleClass("is-disabled", count === 0);
    };
  }

  private handleToolStart(event: RpcEvent): void {
    const followBottom = this.captureBottomFollow();
    const toolName = event.toolName as string;
    const toolCallId = event.toolCallId as string;
    const args = event.args as Record<string, unknown> | undefined;

    if (!this.currentAssistantMsg) {
      this.currentAssistantMsg = this.addMessage("assistant", "");
    }

    const hasVisibleContent = !!this.currentAssistantMsg.contentEl.querySelector(
      ".pi-agent-text-block, .pi-agent-thinking-block, .pi-agent-error-block"
    );
    this.currentAssistantMsg.el.addClass("has-tool-content");
    if (!hasVisibleContent) {
      // Match the finalized tool-only rendering while the stream is live so
      // every AGY tool row does not carry an otherwise empty Pi badge.
      this.currentAssistantMsg.el.addClass("is-tool-only");
    }

    const toolBlock = this.currentAssistantMsg.contentEl.createDiv(
      "pi-agent-tool-block"
    );
    const header = toolBlock.createDiv("pi-agent-tool-header");
    header.createSpan({ text: this.getToolIcon(toolName), cls: "pi-agent-tool-icon" });
    header.createSpan({ text: this.toTitleCase(toolName), cls: "pi-agent-tool-name" });

    if (args) {
      const argsText = this.formatToolArgs(toolName, args);
      if (argsText) {
        const argsEl = header.createSpan({ text: argsText, cls: "pi-agent-tool-args" });
        let path = (typeof args.path === "string" ? args.path : "") ||
                   (typeof args.AbsolutePath === "string" ? args.AbsolutePath : "") ||
                   (typeof args.TargetFile === "string" ? args.TargetFile : "") ||
                   (typeof args.DirectoryPath === "string" ? args.DirectoryPath : "") ||
                   (typeof args.target === "string" ? args.target : "");

        const adapter = this.app.vault.adapter;
        const vaultBasePath = adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "";
        if (path && vaultBasePath && path.startsWith(vaultBasePath)) {
          path = path.slice(vaultBasePath.length).replace(/^[/\\]+/, "");
        }

        if (path) {
          argsEl.addClass("is-clickable");
          argsEl.setAttribute("title", `${path} (Click to open)`);
          argsEl.onclick = (event) => {
            event.stopPropagation();
            const file = this.app.vault.getAbstractFileByPath(path);
            if (file instanceof TFile) {
              void this.app.workspace.getLeaf(false).openFile(file).catch((err: unknown) => {
                console.error("[pimate] open file failed", err);
              });
            }
          };
        } else if (["bash", "run_command"].includes(toolName) && (args.command || args.CommandLine)) {
          argsEl.addClass("is-clickable");
          const fullCmd = (args.command || args.CommandLine) as string;
          const isZh = this.plugin.settings.language === "zh";
          argsEl.setAttribute("title", `${fullCmd} (Click to copy)`);
          argsEl.onclick = (event) => {
            event.stopPropagation();
            void navigator.clipboard.writeText(fullCmd).then(() => {
              new Notice(isZh ? "命令已复制到剪贴板" : "Command copied to clipboard");
            }).catch((err: unknown) => {
              new Notice(`Failed to copy: ${err}`);
            });
          };
        }
      }
    }
    header.createSpan({ text: "...", cls: "pi-agent-tool-close is-loading" });

    const outputEl = toolBlock.createDiv("pi-agent-tool-output");
    header.onclick = () => outputEl.toggleClass("is-visible", !outputEl.hasClass("is-visible"));

    // Store reference for updates
    toolBlock.setAttribute("data-tool-id", toolCallId);
    (toolBlock as any).__outputEl = outputEl;
    (toolBlock as any).__startedAt = Date.now();
    followBottom();
  }

  private shouldWarnToolExecution(toolName: string, args?: Record<string, unknown>): boolean {
    if (["write", "edit"].includes(toolName)) return true;
    if (toolName === "bash") {
      const command = String(args?.command || "");
      return this.isDangerousBashCommand(command);
    }
    return false;
  }

  private handleToolUpdate(event: RpcEvent): void {
    const followBottom = this.captureBottomFollow();
    const toolCallId = event.toolCallId as string;
    const partialResult = event.partialResult as
      | { content?: Array<{ type: string; text: string }> }
      | undefined;

    const toolBlock = this.chatContainer?.querySelector(
      `[data-tool-id="${toolCallId}"]`
    ) as HTMLElement | null;
    if (toolBlock && partialResult?.content) {
      const outputEl = (toolBlock as any).__outputEl as HTMLElement;
      if (outputEl) {
        const text = partialResult.content.map((c) => c.text).join("");
        const preview = text.trim();
        outputEl.setText(preview.length > 1200 ? preview.slice(0, 1200) + "\n…" : preview);
        // Keep command output collapsed while streaming. The header remains
        // clickable, and opening it shows the latest partial result without
        // making a long tool chain expand to hundreds of lines by itself.
        followBottom();
      }
    }
  }

  private handleToolEnd(event: RpcEvent): void {
    const followBottom = this.captureBottomFollow();
    const toolCallId = event.toolCallId as string;
    const result = event.result as
      | { content?: Array<{ type: string; text: string }>; isError?: boolean }
      | undefined;
    const isError = event.isError as boolean;

    const toolBlock = this.chatContainer?.querySelector(
      `[data-tool-id="${toolCallId}"]`
    ) as HTMLElement | null;
    if (toolBlock) {
      toolBlock.addClass(isError ? "is-error" : "is-success");
      const closeEl = toolBlock.querySelector(".pi-agent-tool-close") as HTMLElement | null;
      if (closeEl) {
        closeEl.removeClass("is-loading");
        closeEl.textContent = isError ? "×" : "✓";
      }

      const details = (event.result as any)?.details;
      const diffText = this.getDiffText(details);
      const stats = this.getDiffStats(details);
      if (stats) {
        const closeEl = toolBlock.querySelector(".pi-agent-tool-close");
        const statEl = activeDocument.createElement("span");
        statEl.className = "pi-agent-tool-diff";
        const addedEl = activeDocument.createElement("span");
        addedEl.className = "pi-agent-tool-add";
        addedEl.textContent = `+${stats.added}`;
        const removedEl = activeDocument.createElement("span");
        removedEl.className = "pi-agent-tool-remove";
        removedEl.textContent = `−${stats.removed}`;
        statEl.append(addedEl, removedEl);
        closeEl?.parentElement?.insertBefore(statEl, closeEl);
      }

      const outputEl = (toolBlock as any).__outputEl as HTMLElement;
      if (outputEl && result?.content) {
        const text = result.content.map((c) => c.text).join("").trim();
        outputEl.empty();
        if (isError) {
          outputEl.createSpan({ text, cls: "pi-agent-tool-error" });
          outputEl.addClass("is-visible");
        } else if (diffText && ["edit", "write", "replace_file_content", "write_to_file"].includes(event.toolName as string)) {
          this.renderDiffOutput(outputEl, diffText);
        } else if (text && ["bash", "grep", "find", "ls", "run_command", "grep_search", "find_by_name", "list_dir"].includes(event.toolName as string)) {
          const displayText =
            text.length > 1600 ? text.slice(0, 1600) + "\n…" : text;
          const pre = outputEl.createEl("pre");
          pre.setText(displayText);
          this.renderDetectedFiles(outputEl, text);
          if (isError) {
            outputEl.addClass("is-visible");
          }
        }
      }
    }
    followBottom();
  }

  private handleQueueUpdate(event: RpcEvent, sourceTab?: ChatTab | null): void {
    const counts = this.getQueueCounts(event);
    const total = counts.steering + counts.followUp;
    const tab = sourceTab || this.activeTab;
    if (tab) {
      tab.steeringCount = counts.steering;
      tab.followUpCount = counts.followUp;
      tab.queueCount = total;
    }
    this.renderActiveTabRuntimeStatus();
  }

  private queueExtensionRequest(tab: ChatTab, client: AgentClient, event: RpcEvent): boolean {
    if (!["confirm", "select", "input", "editor"].includes(String(event.method))) return false;
    if (typeof event.id !== "string") return true;
    const requests = tab.pendingUIRequests ??= [];
    if (requests.some(request => request.client === client && request.event.id === event.id)) return true;
    requests.push({ client, event });
    this.renderTabs();
    this.showPendingExtensionRequest();
    return true;
  }

  private clearExtensionRequests(tab: ChatTab, client: AgentClient, id?: string): void {
    if (!tab.pendingUIRequests?.length) return;
    const removed = tab.pendingUIRequests.filter(request => request.client === client &&
      (id === undefined || request.event.id === id));
    if (!removed.length) return;
    tab.pendingUIRequests = tab.pendingUIRequests.filter(request => !removed.includes(request));
    const current = this.extensionModal;
    if (current?.tab === tab && current.client === client &&
      (id === undefined || current.eventId === id)) current.modal.close();
    this.renderTabs();
  }

  private showPendingExtensionRequest(): void {
    const tab = this.activeTab;
    if (this.viewClosed || !tab || this.extensionModal) return;
    const request = tab.pendingUIRequests?.find(item => item.client === tab.client);
    if (!request) return;
    const { client, event } = request;
    const finish = (response: Record<string, unknown>) => {
      if (this.extensionModal?.modal === modal) this.extensionModal = undefined;
      const pending = tab.pendingUIRequests;
      const index = pending?.indexOf(request) ?? -1;
      if (pending && index >= 0) {
        pending.splice(index, 1);
        if (!this.viewClosed && this.tabs.includes(tab) && tab.client === client) {
          client.sendUIResponse(event.id as string, response);
        }
        this.renderTabs();
      }
      queueMicrotask(() => this.showPendingExtensionRequest());
    };
    const finishValue = (value: string | null) =>
      finish(value === null ? { cancelled: true } : { value });
    const title = String(event.title ?? "");
    let modal: Modal;
    switch (event.method) {
      case "confirm":
        modal = new PiAgentConfirmModal(
          this.app, title, String(event.message ?? ""),
          confirmed => finish({ confirmed }), event.allowEnabled !== false
        );
        break;
      case "select":
        modal = new PiAgentSelectModal(
          this.app,
          title,
          Array.isArray(event.options) ? event.options.filter((option): option is string => typeof option === "string") : [],
          finishValue
        );
        break;
      case "input":
        modal = new PiAgentInputModal(this.app, title, String(event.placeholder ?? ""), finishValue);
        break;
      default:
        modal = new PiAgentEditorModal(this.app, title, String(event.prefill ?? ""), finishValue);
    }
    this.extensionModal = { modal, tab, client, eventId: event.id as string };
    modal.open();
  }

  private handleExtensionUIRequest(event: RpcEvent): void {
    const method = event.method;
    if (method === "notify") {
      new Notice(`🔔 ${(event.message as string) || ""}`);
    } else if (method === "setStatus") {
      const statusText = typeof event.statusText === "string" ? event.statusText.trim() : "";
      if (statusText) this.setStatus(statusText, "thinking");
      else this.renderActiveTabRuntimeStatus();
    } else if (method === "set_editor_text") {
      if (this.inputEl && typeof event.text === "string") {
        this.inputEl.value = event.text;
        if (this.activeTab) this.activeTab.draft = event.text;
        this.resizeInputEl();
        this.updateButtons();
      }
    } else if (method === "setWidget") {
      console.log("[pimate] setWidget event received:", event);
      this.updateWidget(event.widgetKey as string, event.widgetLines as string[] | undefined);
    }
  }

  // ─── UI Rendering ─────────────────────────────────────────────────────

  private async refreshForkMessages(): Promise<boolean> {
    const tab = this.activeTab;
    const client = this.client;
    const scopeVersion = this.forkScopeVersion;
    if (!tab || !client) return false;

    try {
      const result = await client.getForkMessages();
      if (
        this.activeTab !== tab ||
        this.client !== client ||
        this.forkScopeVersion !== scopeVersion ||
        !result.success
      ) {
        return false;
      }

      this.forkMessagesByEntryId = new Map(
        (result.data?.messages || [])
          .filter((message) => message.entryId && message.text)
          .map((message) => [message.entryId, message])
      );
      for (const message of this.renderedMessages) {
        if (message.role !== "user" || !message.entryId) continue;
        const forkMessage = this.forkMessagesByEntryId.get(message.entryId);
        if (forkMessage) this.bindForkEntry(message, forkMessage);
      }
      return true;
    } catch {
      return false;
    }
  }

  private async refreshForkMessagesAndReloadHistory(): Promise<void> {
    const tab = this.activeTab;
    if (tab?.engine === "antigravity" || tab?.engine === "dsh") {
      // Antigravity and DSH stream live into chatContainer without Pi fork metadata.
      // Retain live DOM so turn completion does not wipe the displayed message.
      return;
    }
    const scopeVersion = this.forkScopeVersion;
    // Session files are created lazily on the first completed response. Sync
    // the path before deciding between file history and branch-aware RPC.
    await this.refreshStateDisplay();
    if (
      this.activeTab !== tab ||
      this.forkScopeVersion !== scopeVersion ||
      this.activeTab?.isStreaming
    ) {
      return;
    }
    // Fork-button metadata is optional. Linear sessions can use the fast file
    // path; only sessions known to contain off-path entries need get_entries.
    await this.refreshForkMessages();
    if (
      this.activeTab !== tab ||
      this.forkScopeVersion !== scopeVersion ||
      this.activeTab?.isStreaming
    ) {
      return;
    }
    await this.reloadMessagesFromClient({
      forceRpc: tab?.requiresBranchHistoryRpc === true,
    });
  }

  private addMessage(
    role: string,
    content: string,
    options: {
      prependHistory?: boolean;
      entryId?: string;
      userInput?: string;
      queued?: boolean;
    } = {}
  ): RenderedMessage {
    if (!this.chatContainer) {
      throw new Error("Chat container not initialized");
    }

    const followBottom = this.captureBottomFollow();
    this.clearEmptyState();
    const msgEl = this.chatContainer.createDiv(
      `pi-agent-message pi-agent-message-${role}`
    );
    if (options.prependHistory && this.historyPrependAnchorEl) {
      this.chatContainer.insertBefore(msgEl, this.historyPrependAnchorEl);
    }

    // Role badge
    const badge = msgEl.createDiv("pi-agent-message-badge");
    switch (role) {
      case "user":
        badge.setText("👤 You");
        break;
      case "assistant":
        badge.setText("π Pi");
        break;
      case "system":
        badge.setText("ℹ️ System");
        break;
      default:
        badge.setText(role);
    }

    // Content
    const contentEl = msgEl.createDiv("pi-agent-message-content");

    if (role === "user" && content) {
      this.renderUserMessageContent(msgEl, contentEl, content);
      if (options.userInput) {
        msgEl.setAttribute("data-user-input", options.userInput);
      }
      if (options.queued) {
        msgEl.addClass("is-queued");
      }
    }

    let forkBtn: HTMLButtonElement | undefined;
    let steerBtn: HTMLButtonElement | undefined;

    // Add floating hover actions
    if (role === "user" || role === "assistant") {
      const actionsEl = msgEl.createDiv("pi-agent-msg-actions");

      // 1. Copy button
      const copyBtn = actionsEl.createEl("button", {
        cls: "pi-agent-action-btn",
        attr: { title: "Copy message" },
      });
      copyBtn.setText("📋");
      copyBtn.onclick = (e) => {
        e.stopPropagation();
        const rawContent = msgEl.getAttribute("data-raw-content") || msgEl.textContent || "";
        void navigator.clipboard.writeText(rawContent).then(() => {
          new Notice("Copied to clipboard");
        }).catch((err: unknown) => {
          console.error("[pimate] copy message failed", err);
        });
      };

      // 2. Insert to active editor (assistant only)
      if (role === "assistant") {
        const insertBtn = actionsEl.createEl("button", {
          cls: "pi-agent-action-btn",
          attr: { title: "Insert into active note" },
        });
        insertBtn.setText("↵");
        insertBtn.onclick = (e) => {
          e.stopPropagation();
          const rawContent = msgEl.getAttribute("data-raw-content") || msgEl.textContent || "";
          const activeMarkdown = this.app.workspace.getActiveViewOfType(MarkdownView);
          const editor = activeMarkdown?.editor;
          if (!editor) {
            new Notice("Please open a markdown note first");
            return;
          }
          editor.replaceSelection(rawContent);
          new Notice("Inserted response into note");
        };
      }

      // 3. Fork & Edit / Reuse (user only)
      if (role === "user") {
        // While a run is active, a sent/queued user message can be sent
        // immediately as a one-shot steering instruction.
        steerBtn = actionsEl.createEl("button", {
          cls: "pi-agent-action-btn pi-agent-message-steer-btn pi-agent-hidden",
          attr: {
            title: getPimateUiText(this.plugin.settings.language, "steerTooltip"),
            "aria-label": getPimateUiText(this.plugin.settings.language, "steerTooltip"),
          },
        });
        setIcon(steerBtn, "corner-up-right");
        steerBtn.createSpan({
          text: getPimateUiText(this.plugin.settings.language, "steerButton"),
        });
        steerBtn.onclick = (e) => {
          e.stopPropagation();
          this.runAsync(() => this.steerExistingMessage(msgEl, steerBtn));
        };

        // Fork button
        forkBtn = actionsEl.createEl("button", {
          cls: "pi-agent-action-btn",
          attr: {
            title: getPimateUiText(
              this.plugin.settings.language,
              "forkPromptTooltip"
            ),
          },
        });
        forkBtn.setText("🌿");
        if (!options.entryId) {
          forkBtn.disabled = true;
          forkBtn.setAttribute(
            "aria-label",
            getPimateUiText(this.plugin.settings.language, "forkPromptUnavailable")
          );
          forkBtn.setAttribute(
            "title",
            getPimateUiText(this.plugin.settings.language, "forkPromptNotSaved")
          );
        }

        // Reuse button
        const reuseBtn = actionsEl.createEl("button", {
          cls: "pi-agent-action-btn",
          attr: { title: "Reuse and edit message" },
        });
        reuseBtn.setText("✏️");
        reuseBtn.onclick = (e) => {
          e.stopPropagation();
          const rawContent = msgEl.getAttribute("data-raw-content") || "";
          this.setInputText(rawContent);
        };

        // Double click card to auto fill
        msgEl.ondblclick = (e) => {
          e.stopPropagation();
          const rawContent = msgEl.getAttribute("data-raw-content") || "";
          this.setInputText(rawContent);
        };
      }
    }

    const rendered: RenderedMessage = {
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      entryId: options.entryId,
      role,
      el: msgEl,
      contentEl,
      forkBtn,
      steerBtn,
    };
    if (options.entryId) {
      const forkMessage = this.forkMessagesByEntryId.get(options.entryId);
      if (forkMessage) this.bindForkEntry(rendered, forkMessage);
    }

    if (options.prependHistory) {
      this.renderedMessages.splice(this.historyPrependInsertIndex++, 0, rendered);
    } else {
      this.renderedMessages.push(rendered);
    }

    // Limit displayed messages
    if (!options.prependHistory) {
      const maxDisplay = this.plugin.settings.maxHistoryDisplay;
      while (this.renderedMessages.length > maxDisplay) {
        const oldest = this.renderedMessages.shift();
        if (oldest) this.removeRenderedMessage(oldest);
      }
      if (role === "user") this.scrollToBottom(true, true);
      else followBottom();
    }
    return rendered;
  }

  /**
   * Pi expands `/skill:name` into a full `<skill ...>...</skill>` user message
   * before emitting it over RPC. Keep the original prompt in the session, but
   * make the chat bubble readable and let users inspect the expanded content
   * on demand.
   */
  private parseExpandedSkillMessage(content: string): ExpandedSkillMessage | null {
    const opening = content.match(/^\s*<skill\b([^>]*)>\s*/i);
    if (!opening) return null;

    const name = opening[1].match(/\bname\s*=\s*["']([^"']+)["']/i)?.[1]?.trim();
    const location = opening[1]
      .match(/\blocation\s*=\s*["']([^"']+)["']/i)?.[1]
      ?.trim();
    if (!name || !location || !/(?:^|[\\/])SKILL\.md$/i.test(location)) return null;

    const closingIndex = content.toLowerCase().lastIndexOf("</skill>");
    if (closingIndex < opening[0].length) return null;
    const expandedContent = content.slice(opening[0].length, closingIndex).trim();
    const args = content.slice(closingIndex + "</skill>".length).trim();
    if (!expandedContent) return null;

    return { name, location, content: expandedContent, args };
  }

  private getExpandedSkillCommand(content: string): string | null {
    const skill = this.parseExpandedSkillMessage(content);
    if (!skill) return null;
    return [`/skill:${skill.name}`, skill.args].filter(Boolean).join(" ");
  }

  private renderExpandedSkillMessage(
    messageEl: HTMLElement,
    contentEl: HTMLElement,
    skill: ExpandedSkillMessage
  ): string {
    const isZh = this.plugin.settings.language !== "en";
    const command = [`/skill:${skill.name}`, skill.args].filter(Boolean).join(" ");

    messageEl.addClass("pi-agent-message-skill");
    messageEl.setAttribute("data-raw-content", command);

    const summaryRow = contentEl.createDiv("pi-agent-skill-summary");
    summaryRow.createSpan({ text: command, cls: "pi-agent-skill-command" });
    summaryRow.createSpan({
      text: isZh ? "已加载技能" : "Skill loaded",
      cls: "pi-agent-skill-status",
    });

    const details = contentEl.createEl("details", {
      cls: "pi-agent-skill-details",
    });
    const detailsSummary = details.createEl("summary", {
      cls: "pi-agent-skill-details-summary",
    });
    detailsSummary.setText(isZh ? "查看完整技能内容" : "View expanded skill content");
    details.createEl("pre", {
      cls: "pi-agent-skill-details-body",
      text: skill.content,
    });

    return command;
  }

  private renderUserMessageContent(
    messageEl: HTMLElement,
    contentEl: HTMLElement,
    content: string
  ): string {
    // Queued messages may already contain image attachments. Replace only the
    // text/details portion so an authoritative message_start event keeps them.
    for (const child of Array.from(contentEl.children)) {
      if (!(child as HTMLElement).classList.contains("pi-agent-message-attachments")) {
        child.remove();
      }
    }
    messageEl.removeClass("pi-agent-message-skill");

    const expandedSkill = this.parseExpandedSkillMessage(content);
    if (expandedSkill) {
      return this.renderExpandedSkillMessage(messageEl, contentEl, expandedSkill);
    }

    const visibleContent = this.stripRecentContextGuard(content);
    if (visibleContent) contentEl.createSpan({ text: visibleContent });
    messageEl.setAttribute("data-raw-content", visibleContent);
    return visibleContent;
  }

  private async steerExistingMessage(
    messageEl: HTMLElement,
    steerBtn?: HTMLButtonElement
  ): Promise<void> {
    const userInput = (
      messageEl.getAttribute("data-user-input") ||
      messageEl.getAttribute("data-raw-content") ||
      ""
    ).trim();
    if (!userInput) {
      new Notice(
        getPimateUiText(this.plugin.settings.language, "steerNoText")
      );
      return;
    }

    // A queued bubble already carries the exact RPC payload (including any
    // Pimate system prompt). Reuse it when possible; older history falls back
    // to the visible user text with the current system prompt applied.
    const queuedRpcMessage =
      messageEl.getAttribute("data-queue-rpc-message") ||
      messageEl.getAttribute("data-rpc-message");
    const message = queuedRpcMessage || this.applySystemPrompt(userInput);
    await this.hardSteerMessage(message, {
      steerBtn,
      userGoal: userInput,
    });
  }

  /**
   * Pi's native `steer` command is deliberately soft: it waits for the
   * current assistant turn to finish. Pimate's "调整方向" action promises a
   * user-visible direction change now, so it aborts first and then sends a
   * normal prompt once Pi has acknowledged that it is idle.
   */
  private async hardSteerMessage(
    message: string,
    options: {
      steerBtn?: HTMLButtonElement;
      userGoal?: string;
      images?: Array<{ type: string; data: string; mimeType: string }>;
      tab?: ChatTab;
      client?: AgentClient;
    } = {}
  ): Promise<boolean> {
    const tab = options.tab || this.activeTab;
    const initialClient = options.client || tab?.client || this.client;
    const isZh = this.plugin.settings.language !== "en";
    if (!initialClient || !tab || !tab.isStreaming) {
      new Notice(isZh ? "当前没有正在生成的任务" : "There is no active response to redirect");
      return false;
    }
    if (tab.hardSteerInFlight || tab.abortInFlight) {
      new Notice(isZh ? "正在调整方向，请稍候" : "Redirecting the current response…");
      return false;
    }

    // Pi 1.3.0 exposes `clear_queue` RPC to flush steering and follow-up queues
    // without tearing down the process. Keep restartClientAfterHardSteer as a
    // fallback only when clearQueue is unavailable or fails.
    const queuedBeforeAbort = [...this.pendingQueuedMessages];
    const hasQueuedMessages =
      queuedBeforeAbort.length > 0 || (tab.queueCount || 0) > 0;

    tab.hardSteerInFlight = true;
    tab.smartReviewContinues = 0;
    tab.smartReviewOriginalGoal = null;
    if (options.steerBtn) options.steerBtn.disabled = true;
    this.setStatus(isZh ? "↪ 正在中断并调整方向…" : "↪ Stopping and redirecting…", "thinking");
    this.updateButtons();

    try {
      const abortResponse = await initialClient.abort();
      if (!abortResponse.success) {
        throw new Error(abortResponse.error || "Pi did not stop the current response");
      }

      if (this.viewClosed || tab.client !== initialClient) return false;
      let client = initialClient;
      if (hasQueuedMessages) {
        if (initialClient.engine === "antigravity") {
          // Agy owns its in-memory queue and abort() clears it while
          // terminating the current print-mode process. It has no Pi-style
          // session file, so restarting through restartTabClient() would
          // incorrectly reject a valid redirect.
          this.discardQueuedMessageBubbles(queuedBeforeAbort);
        } else {
          let clearedInPlace = false;
          if (typeof (initialClient as PiAgentClient).clearQueue === "function") {
            const clearRes = await (initialClient as PiAgentClient).clearQueue().catch(() => null);
            if (clearRes?.success) {
              tab.queueCount = 0;
              tab.steeringCount = 0;
              tab.followUpCount = 0;
              this.discardQueuedMessageBubbles(queuedBeforeAbort);
              clearedInPlace = true;
            }
          }
          if (!clearedInPlace) {
            client = await this.restartClientAfterHardSteer(tab, initialClient);
            this.discardQueuedMessageBubbles(queuedBeforeAbort);
          }
        }
      }

      if (this.viewClosed || tab.client !== client) return false;
      const response = await client.prompt(message, { images: options.images });
      if (!response.success) {
        throw new Error(response.error || "Pi did not accept the redirect message");
      }

      tab.smartReviewOriginalGoal = options.userGoal || message;
      if (this.activeTab === tab) {
        new Notice(isZh ? "已中断当前回复并调整方向" : "Current response stopped and redirected");
        this.setStatus(isZh ? "↪ 正在按新方向继续…" : "↪ Continuing in the new direction…", "thinking");
      }
      return true;
    } catch (err) {
      if (options.images?.length && tab) tab.pendingUserImages = [];
      new Notice(`❌ ${isZh ? "调整方向失败：" : "Could not redirect: "}${(err as Error).message}`);
      return false;
    } finally {
      tab.hardSteerInFlight = false;
      this.updateButtons();
      this.scheduleTabTrim();
    }
  }

  /** Remove optimistic bubbles whose server-side queue is being discarded. */
  private discardQueuedMessageBubbles(messages: PendingQueuedMessage[]): void {
    if (messages.length === 0) return;
    const rendered = new Set(messages.map((message) => message.rendered));
    for (const message of rendered) this.removeRenderedMessage(message);
    this.renderedMessages = this.renderedMessages.filter(
      (message) => !rendered.has(message)
    );
    this.pendingQueuedMessages = this.pendingQueuedMessages.filter(
      (message) => !rendered.has(message.rendered)
    );
  }

  /**
   * Restart only when a hard redirect must discard Pi's already-submitted
   * follow-up queue. Pi keeps that queue in memory and exposes no RPC command
   * to remove individual items.
   */
  private async restartClientAfterHardSteer(
    tab: ChatTab,
    previousClient: AgentClient
  ): Promise<AgentClient> {
    return this.restartTabClient(tab, previousClient, {
      clearQueuedState: true,
      missingSessionError: "Pi did not provide the current session to resume",
      restartError: "Could not restart Pi for the redirect",
    });
  }

  private async restartTabClient(
    tab: ChatTab,
    previousClient: AgentClient,
    options: {
      clearQueuedState: boolean;
      missingSessionError: string;
      restartError: string;
    }
  ): Promise<AgentClient> {
    if (previousClient.engine !== "pi" || tab.client !== previousClient || this.viewClosed) {
      throw new Error(options.missingSessionError);
    }
    const result = await previousClient.getState(5_000);
    if (this.viewClosed || tab.client !== previousClient || !this.tabs.includes(tab)) {
      throw new Error("The conversation changed while restarting Pi");
    }
    const state = result.data;
    if (!result.success || !state || state.isStreaming !== false || state.isCompacting ||
        (!options.clearQueuedState && (state.pendingMessageCount || tab.queueCount))) {
      throw new Error("Could not verify the current session before restarting Pi");
    }
    // Never trust the tab's older binding if Pi no longer reports a file.
    const sessionFile = state.sessionFile;
    if (!sessionFile || !existsSync(sessionFile) || !this.isSessionFileInCurrentWorkspace(sessionFile, true, state.sessionId)) {
      throw new Error(options.missingSessionError);
    }
    const sessionId = state.sessionId;
    this.applyAuthoritativePiState(tab, state);
    await previousClient.destroy();
    if (this.viewClosed || tab.client !== previousClient || !this.tabs.includes(tab)) {
      throw new Error("The conversation changed while restarting Pi");
    }
    tab.client = null;
    if (options.clearQueuedState) {
      tab.queueCount = 0;
      tab.steeringCount = 0;
      tab.followUpCount = 0;
    }
    if (this.client === previousClient) this.client = null;

    // Preserve the authoritative binding even if startup fails, so a later
    // retry can still resume the user's conversation.
    tab.sessionFile = sessionFile;
    tab.sessionId = sessionId;
    await this.ensureTabClient(tab, { requireSessionRestore: true });
    const replacement = (tab as ChatTab).client;
    if (!replacement?.isRunning()) throw new Error(options.restartError);

    if (this.activeTab === tab) {
      this.client = tab.client;
      this.isStreaming = false;
      this.renderActiveTabRuntimeStatus();
    }
    return replacement;
  }

  private normalizeQueuedMessage(text: string): string {
    const skillCommand = this.getExpandedSkillCommand(text);
    if (skillCommand) return skillCommand;
    return text.replace(/\s+/g, " ").trim();
  }

  private findPendingQueuedMessage(content: string): number {
    const normalized = this.normalizeQueuedMessage(content);
    if (!normalized) return -1;
    return this.pendingQueuedMessages.findIndex((pending) => {
      const rpcMessage = this.normalizeQueuedMessage(pending.rpcMessage);
      const userInput = this.normalizeQueuedMessage(pending.userInput);
      return (
        rpcMessage === normalized ||
        (userInput.length > 0 && userInput === normalized) ||
        rpcMessage.endsWith(normalized) ||
        (userInput.length > 0 && normalized.endsWith(userInput))
      );
    });
  }

  private addOptimisticQueuedMessage(
    rpcMessage: string,
    userInput: string,
    images: Array<{ data: string; mimeType: string }>
  ): PendingQueuedMessage {
    const displayText = userInput || rpcMessage;
    const rendered = this.addMessage("user", displayText, {
      userInput: userInput || displayText,
      queued: true,
    });
    rendered.el.setAttribute("data-queue-rpc-message", rpcMessage);
    if (images.length > 0) {
      this.renderUserMessageImages(rendered, images);
    }
    const pending = { rendered, rpcMessage, userInput, images };
    this.pendingQueuedMessages.push(pending);
    this.updateButtons();
    return pending;
  }

  private bindForkEntry(message: RenderedMessage, forkMessage: ForkMessage): void {
    if (!message.forkBtn || !forkMessage.entryId) return;
    message.entryId = forkMessage.entryId;
    const { forkBtn } = message;
    forkBtn.disabled = false;
    forkBtn.removeAttribute("aria-label");
    const isZh = this.plugin.settings.language === "zh";
    forkBtn.setAttribute("title", isZh ? "Fork 从此提问分支" : "Fork from this prompt");
    forkBtn.onclick = (e) => {
      e.stopPropagation();
      const fallbackText = message.el.getAttribute("data-raw-content") || "";
      this.runAsync(async () => {
        await this.forkFromEntry(forkMessage.entryId, fallbackText);
      });
    };
  }

  private addSystemMessage(text: string): void {
    if (!this.chatContainer) return;
    this.clearEmptyState();
    const el = this.chatContainer.createDiv("pi-agent-system-msg");
    el.setText(text);
    this.scrollToBottom(true, true);
  }

  private addCompactionSummaryMessage(
    summary: string,
    tokensBefore?: number,
    title = "Context compacted",
    options: { prependHistory?: boolean } = {}
  ): void {
    if (!this.chatContainer) return;
    this.clearEmptyState();
    const wrap = this.chatContainer.createDiv("pi-agent-compaction-summary");
    if (options.prependHistory && this.historyPrependAnchorEl) {
      this.chatContainer.insertBefore(wrap, this.historyPrependAnchorEl);
    }
    const header = wrap.createDiv("pi-agent-compaction-header");
    header.setText(
      tokensBefore
        ? `📦 ${title} · ${tokensBefore.toLocaleString()} tokens summarized`
        : `📦 ${title}`
    );
    if (summary && summary.trim()) {
      const body = wrap.createDiv("pi-agent-compaction-body markdown-preview-view markdown-rendered");
      void MarkdownRenderer.render(this.app, summary, body, "", this.getChatRenderComponent(wrap));
    }
    if (!options.prependHistory) this.scrollToBottom(true, true);
  }

  private renderEmptyState(): void {
    if (!this.chatContainer || this.chatContainer.querySelector(".pi-agent-empty-state")) return;
    const empty = this.chatContainer.createDiv("pi-agent-empty-state");
    empty.createDiv({ text: "π", cls: "pi-agent-empty-logo" });
    empty.createDiv({ text: "Pimate", cls: "pi-agent-empty-title" });
    const isZh = this.plugin.settings.language === "zh";
    empty.createDiv({
      text: isZh ? "让智能体阅读、整理或修改你的笔记。" : "Ask your agent to read, organize, or edit your notes.",
      cls: "pi-agent-empty-subtitle",
    });
    const prompts = empty.createDiv("pi-agent-empty-prompts");
    for (const prompt of [
      "总结当前笔记",
      "把选中内容改得更克制",
      "搜索这个 vault 里的相关内容",
      "解释我粘贴的截图",
    ]) {
      const chip = prompts.createSpan({ text: prompt, cls: "pi-agent-empty-prompt" });
      chip.onclick = () => this.setInputText(prompt);
    }
  }

  private clearEmptyState(): void {
    this.chatContainer?.querySelector(".pi-agent-empty-state")?.remove();
  }

  private applySpeedVisual(
    rate: number | null | undefined,
    phase: "idle" | "waiting" | "streaming" | "settled",
    tokens?: number,
    elapsedSec?: number
  ): void {
    if (!this.speedEl || !this.speedIconEl || !this.speedWaitEl || !this.speedTextEl) return;
    const isZh = this.plugin.settings.language === "zh";
    const ev = evaluateTopbarSpeed(rate, phase);
    if (ev.waiting) {
      this.speedIconEl.addClass("pi-agent-hidden");
      this.speedTextEl.addClass("pi-agent-hidden");
      this.speedWaitEl.removeClass("pi-agent-hidden");
      this.speedEl.setAttribute("title", isZh ? ev.labelZh : ev.labelEn);
      return;
    }
    this.speedWaitEl.addClass("pi-agent-hidden");
    this.speedIconEl.removeClass("pi-agent-hidden");
    this.speedTextEl.removeClass("pi-agent-hidden");
    this.speedIconEl.setText(ev.glyph);
    this.speedIconEl.setCssProps({ color: ev.color });
    this.speedTextEl.setText(ev.text);
    const label = isZh ? ev.labelZh : ev.labelEn;
    if (rate && rate > 0 && tokens && elapsedSec) {
      this.speedEl.setAttribute(
        "title",
        `${label} · ${ev.text} (${Math.round(tokens)} tokens / ${elapsedSec.toFixed(1)}s)`
      );
    } else {
      this.speedEl.setAttribute("title", label);
    }
  }

  private startSpeedIndicator(): void {
    if (this.speedHideTimer) {
      window.clearTimeout(this.speedHideTimer);
      this.speedHideTimer = null;
    }
    if (this.speedTimer) {
      window.clearInterval(this.speedTimer);
      this.speedTimer = null;
    }
    const tab = this.activeTab;
    if (tab) {
      tab.speedStartedAt = null;
      tab.speedEstimatedTokens = 0;
      tab.speedHideAt = null;
      tab.speedWaiting = true;
    }
    this.speedStartedAt = null;
    this.speedEstimatedTokens = 0;
    this.applySpeedVisual(null, "waiting");
  }

  private estimateTokenCount(text: string): number {
    if (!text) return 0;
    let cjk = 0;
    let other = 0;
    for (const ch of text) {
      if (/\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(ch)) cjk++;
      else if (!/\s/.test(ch)) other++;
    }
    return cjk + other / 4;
  }

  private addSpeedDelta(text: string): void {
    if (!text) return;
    const estimatedTokens = this.estimateTokenCount(text);
    const tab = this.activeTab;
    if (tab) {
      if (!tab.speedStartedAt) tab.speedStartedAt = Date.now();
      tab.speedEstimatedTokens = (tab.speedEstimatedTokens || 0) + estimatedTokens;
      tab.speedHideAt = null;
      tab.speedWaiting = false;
    }
    if (!this.speedStartedAt) this.speedStartedAt = Date.now();
    this.speedEstimatedTokens += estimatedTokens;
    if (!this.speedTimer) {
      this.speedTimer = window.setInterval(() => this.updateSpeedIndicator(false), 500);
    }
    this.updateSpeedIndicator(false);
  }

  private updateSpeedIndicator(final: boolean): void {
    if (!this.speedEl) return;
    const tab = this.activeTab;
    const startedAt = tab?.speedStartedAt ?? this.speedStartedAt;
    const tokens = tab?.speedEstimatedTokens ?? this.speedEstimatedTokens;
    if (!startedAt || tokens <= 0) {
      return;
    }
    const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
    const rate = tokens / elapsedSec;
    if (final) {
      if (tab) tab.lastSpeedTps = rate;
      this.lastSettledSpeedTps = rate;
    }
    this.applySpeedVisual(rate, final ? "settled" : "streaming", tokens, elapsedSec);
  }

  private stopSpeedIndicator(): void {
    if (this.speedTimer) {
      window.clearInterval(this.speedTimer);
      this.speedTimer = null;
    }
    const tab = this.activeTab;
    if (tab?.speedWaiting) {
      tab.speedWaiting = false;
      const prevRate = tab.lastSpeedTps ?? this.lastSettledSpeedTps;
      this.applySpeedVisual(prevRate, prevRate ? "settled" : "idle");
    } else {
      this.updateSpeedIndicator(true);
    }
    void this.refreshTopbarQuota({ postTurn: true });
  }

  private renderActiveTabSpeed(): void {
    if (!this.speedEl) return;
    if (this.speedTimer) {
      window.clearInterval(this.speedTimer);
      this.speedTimer = null;
    }
    if (this.speedHideTimer) {
      window.clearTimeout(this.speedHideTimer);
      this.speedHideTimer = null;
    }
    const tab = this.activeTab;
    if (!tab) {
      this.applySpeedVisual(this.lastSettledSpeedTps, this.lastSettledSpeedTps ? "settled" : "idle");
      return;
    }
    const startedAt = tab.speedStartedAt || null;
    const tokens = tab.speedEstimatedTokens || 0;
    this.speedStartedAt = startedAt;
    this.speedEstimatedTokens = tokens;
    if (tab.isStreaming) {
      if (tab.speedWaiting || !startedAt || tokens <= 0) {
        this.applySpeedVisual(null, "waiting");
      } else {
        this.updateSpeedIndicator(false);
        this.speedTimer = window.setInterval(() => this.updateSpeedIndicator(false), 500);
      }
      return;
    }
    const savedRate = tab.lastSpeedTps ?? this.lastSettledSpeedTps;
    this.applySpeedVisual(savedRate, savedRate ? "settled" : "idle");
  }

  private renderTopbarQuotaBadge(badge: TopbarQuotaBadge | null): void {
    if (!this.topbarQuotaEl || !this.topbarQuotaRingFillEl || !this.topbarQuotaLine1El || !this.topbarQuotaLine2El) return;
    if (!badge) {
      this.topbarQuotaEl.addClass("pi-agent-hidden");
      return;
    }
    this.topbarQuotaEl.removeClass("pi-agent-hidden");
    const circumference = 2 * Math.PI * 6.5;
    const pct = Math.max(0, Math.min(100, badge.primaryPct));
    this.topbarQuotaRingFillEl.setAttribute("stroke-dasharray", `${circumference}`);
    this.topbarQuotaRingFillEl.setAttribute("stroke-dashoffset", `${circumference * (1 - pct / 100)}`);
    this.topbarQuotaRingFillEl.setAttribute("stroke", resolveQuotaRingColor(pct));
    this.topbarQuotaLine1El.setText(badge.line1);
    if (badge.line2) {
      this.topbarQuotaLine2El.setText(badge.line2);
      this.topbarQuotaLine2El.removeClass("pi-agent-hidden");
    } else {
      this.topbarQuotaLine2El.addClass("pi-agent-hidden");
    }
    this.topbarQuotaEl.setAttribute("title", badge.tooltip);
  }

  async refreshTopbarQuota(opts: { postTurn?: boolean } = {}): Promise<void> {
    if (this.viewClosed || !this.topbarQuotaEl) return;
    const seq = ++this.topbarQuotaSeq;
    const tab = this.activeTab;
    const engine = tab?.engine || this.plugin.settings.defaultEngine || "pi";
    const isAgy = engine === "antigravity";

    if (engine === "dsh") {
      this.renderTopbarQuotaBadge(null);
      return;
    }
    if (isAgy) {
      const modelId = tab?.modelId || this.plugin.settings.agyModel || DEFAULT_AGY_MODEL_ID;
      const cached = AgyAgentClient.getCachedQuotaStatus();
      this.renderTopbarQuotaBadge(extractAgyTopbarQuotaBadge(cached, modelId));
      try {
        const res = await AgyAgentClient.getQuotaStatus(this.plugin.settings.agyPath, {
          force: Boolean(opts.postTurn),
        });
        if (this.viewClosed || seq !== this.topbarQuotaSeq) return;
        if (res.success && res.data) {
          this.renderTopbarQuotaBadge(extractAgyTopbarQuotaBadge(res.data, modelId));
        }
      } catch {
        /* keep cached or hidden */
      }
      return;
    }

    const provider = tab?.modelProvider || this.plugin.settings.provider || "";
    const cachedPi = getCachedPiProviderQuota(provider);
    this.renderTopbarQuotaBadge(cachedPi);
    try {
      const badge = await resolvePiProviderQuota(provider, {
        force: Boolean(opts.postTurn),
      });
      if (this.viewClosed || seq !== this.topbarQuotaSeq) return;
      this.renderTopbarQuotaBadge(badge);
    } catch {
      /* keep cached or hidden */
    }
  }

  private scheduleTopbarTotalTokensRefresh(delayMs = 150): void {
    if (this.viewClosed || !this.topbarTokensValEl) return;
    const seq = ++this.topbarTokensSeq;
    if (this.topbarTokensTimer) {
      window.clearTimeout(this.topbarTokensTimer);
      this.topbarTokensTimer = null;
    }
    this.topbarTokensTimer = window.setTimeout(() => {
      this.topbarTokensTimer = null;
      if (this.viewClosed || !this.topbarTokensValEl) return;
      const home = homedir().replace(/\\/g, "/");
      const sessionsBaseDir = `${home}/.pi/agent/sessions`;
      void scanUnifiedUsageRange(sessionsBaseDir, null, null)
        .then((res) => {
          if (this.viewClosed || seq !== this.topbarTokensSeq || !this.topbarTokensValEl || !this.topbarTokensEl) return;
          const total = res.totals.totalTokens || 0;
          this.topbarTokensValEl.setText(formatTopbarTokens(total));
          const isZh = this.plugin.settings.language === "zh";
          this.topbarTokensEl.setAttribute(
            "title",
            isZh
              ? `全量历史累计: ${Math.round(total).toLocaleString()} tokens（${res.sessionCount} 个会话）`
              : `All-time total: ${Math.round(total).toLocaleString()} tokens (${res.sessionCount} sessions)`
          );
        })
        .catch(() => { /* silent */ });
    }, delayMs);
  }

  private getTabEffortDisplayLabel(
    tab: ChatTab | null | undefined,
    fallbackLevel?: string
  ): string {
    const isAgy = (tab?.engine || this.plugin.settings.defaultEngine) === "antigravity";
    const modelId =
      tab?.modelId ||
      tab?.piModelMeta?.id ||
      (isAgy
        ? (this.plugin.settings.agyModel || DEFAULT_AGY_MODEL_ID)
        : (this.plugin.settings.modelId || ""));
    if (isAgy && modelId && isAgyFixedEffortModel(modelId)) {
      return formatAgyOrchestratorSummary(
        this.getEffectiveAgyOrchestratorConfig(tab),
        this.agyModelsCache,
        this.plugin.settings.language === "zh"
      );
    }
    const level =
      fallbackLevel ??
      tab?.thinkingLevel ??
      (isAgy
        ? (this.plugin.settings.agyEffort || "high")
        : (this.plugin.settings.thinkingLevel ?? ""));
    return this.getThinkingLevelLabel(level);
  }

  private renderActiveTabModelAndEffort(): void {
    const tab = this.activeTab;
    if (!tab) return;
    this.updateEngineDisplay();
    this.smartReviewToggleEl?.toggleClass("pi-agent-hidden", tab.engine === "dsh");
    if (tab.engine === "dsh") {
      const name = tab.piModelMeta?.name || "DSH";
      this.footerModelLabel?.setText(name);
      this.footerModelLabel?.setAttribute("title", name);
      this.effortSelector?.toggleClass("pi-agent-hidden", tab.piModelMeta?.reasoning !== true);
      this.footerEffortCurrent?.setText(this.getThinkingLevelLabel(tab.thinkingLevel || ""));
      void this.refreshTopbarQuota();
      return;
    }
    this.effortSelector?.removeClass("pi-agent-hidden");
    const isAgy = (tab.engine || this.plugin.settings.defaultEngine) === "antigravity";
    const provider = tab.modelProvider || (isAgy ? "antigravity" : (this.plugin.settings.provider || ""));
    const modelId = tab.modelId || (isAgy ? (this.plugin.settings.agyModel || DEFAULT_AGY_MODEL_ID) : (this.plugin.settings.modelId || ""));
    this.updateModelDisplay(provider, modelId);
    if (this.footerEffortCurrent) {
      this.footerEffortCurrent.setText(this.getTabEffortDisplayLabel(tab));
    }
    void this.refreshTopbarQuota();
  }

  private scrollFollower: ChatScrollFollower | null = null;

  private captureBottomFollow(): () => void {
    return this.scrollFollower?.capture() ?? (() => {});
  }

  private scrollToBottom(immediate = true, force = false): void {
    this.scrollFollower?.scroll(immediate, force);
  }

  private focusAdjacentMessage(direction: -1 | 1): void {
    // Only navigate between USER messages, not assistant/system/tool messages.
    const messages = Array.from(
      this.chatContainer?.querySelectorAll(".pi-agent-message-user") || []
    ) as HTMLElement[];
    if (messages.length === 0) return;

    // Use viewport-relative position to find current message reliably.
    // This is more stable than scroll-center calculation.
    const containerRect = this.chatContainer?.getBoundingClientRect();
    if (!containerRect) return;
    const viewportCenterY = containerRect.top + containerRect.height / 2;

    // Find the message whose vertical center is closest to viewport center.
    let currentIndex = 0;
    let minDist = Infinity;
    messages.forEach((msg, i) => {
      const msgRect = msg.getBoundingClientRect();
      const msgCenter = msgRect.top + msgRect.height / 2;
      const dist = Math.abs(msgCenter - viewportCenterY);
      if (dist < minDist) {
        minDist = dist;
        currentIndex = i;
      }
    });

    // Navigate: clamp to valid range.
    const nextIndex = Math.max(0, Math.min(messages.length - 1, currentIndex + direction));
    if (nextIndex === currentIndex) return; // At boundary, nothing to do.
    messages[nextIndex]?.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  /** Jump to the first or last USER message in the chat (used by the floating nav). */
  private focusEdgeMessage(edge: "first" | "last"): void {
    const messages = Array.from(
      this.chatContainer?.querySelectorAll(".pi-agent-message-user") || []
    ) as HTMLElement[];
    if (messages.length === 0) return;
    const target = edge === "first" ? messages[0] : messages[messages.length - 1];
    target?.scrollIntoView({ block: "start", behavior: "smooth" });
  }

  /**
   * Show/hide the prev/next nav buttons based on how many user messages exist.
   * Hide both when there's < 2 user messages (only one target, prev/next are no-ops).
   */
  private setStatus(
    text: string,
    type: "ok" | "thinking" | "error" | "warning"
  ): void {
    if (!this.statusBar) return;
    this.statusBar.empty();
    this.statusBar.removeAttribute("title");
    this.statusBar.className = `pi-agent-status pi-agent-status-${type}`;

    if (type === "ok") return;

    if (type === "error") {
      setIcon(this.statusBar, "alert-circle");
      this.statusBar.setAttribute("title", text);
      return;
    }

    if (type === "warning") {
      setIcon(this.statusBar, "alert-triangle");
      this.statusBar.setAttribute("title", text);
      return;
    }

    if (type === "thinking") {
      const lowerText = text.toLowerCase();
      if (lowerText.includes("thinking")) {
        setIcon(this.statusBar, "brain");
        this.statusBar.setAttribute("title", "Thinking...");
      } else if (lowerText.includes("compact")) {
        setIcon(this.statusBar, "shrink");
        this.statusBar.setAttribute("title", "Compacting memory...");
      } else if (lowerText.includes("queue")) {
        setIcon(this.statusBar, "list-ordered");
        this.statusBar.setAttribute("title", text);
      } else {
        setIcon(this.statusBar, "loader-2");
        this.statusBar.setAttribute("title", "Running...");
      }
    }
  }

  private renderDetectedFiles(outputEl: HTMLElement, text: string): void {
    const pathRegex = /[a-zA-Z0-9_\-\/\\.]+\.[a-zA-Z]{2,10}/g;
    const words = text.match(pathRegex) || [];
    if (words.length === 0) return;

    const uniqueFiles = new Set<TFile>();
    for (const word of words) {
      if (word.includes("node_modules") || word.includes(".git") || word.startsWith("http")) continue;
      const base = this.getBasename(word);
      if (!base || base.length < 4) continue;
      const file = this.app.metadataCache.getFirstLinkpathDest(base, "");
      if (file instanceof TFile) {
        uniqueFiles.add(file);
      }
    }

    if (uniqueFiles.size > 0) {
      const chipsContainer = activeDocument.createElement("div");
      chipsContainer.className = "pi-agent-detected-files";
      chipsContainer.createSpan({ text: "Detected files: ", cls: "pi-agent-detected-label" });
      uniqueFiles.forEach((file) => {
        const chip = chipsContainer.createSpan({
          text: file.name,
          cls: "pi-agent-file-chip is-clickable",
          attr: { title: `${file.path} (Click to open)` }
        });
        chip.onclick = (e) => {
          e.stopPropagation();
          void this.app.workspace.getLeaf(false).openFile(file).catch((err: unknown) => {
            console.error("[pimate] open linked file failed", err);
          });
        };
      });
      outputEl.insertBefore(chipsContainer, outputEl.firstChild);
    }
  }

  private updateWidget(widgetKey: string, lines: string[] | undefined): void {
    if (!this.widgetEl) return;
    try {
      if (!lines || lines.length === 0) {
        this.widgetEl.empty();
        this.widgetEl.addClass("pi-agent-hidden");
        return;
      }

      this.widgetEl.empty();
      this.widgetEl.removeClass("pi-agent-hidden");
      this.widgetEl.className = `pi-agent-widget pi-agent-widget-${widgetKey}`;

      const titleLine = lines[0];
      const contentLines = lines.slice(1);

      const header = this.widgetEl.createDiv("pi-agent-widget-header");
      const icon = header.createSpan("pi-agent-widget-icon");
      try {
        setIcon(icon, "list-todo");
      } catch {
        icon.setText("📋");
      }

      header.createSpan({ text: titleLine, cls: "pi-agent-widget-title" });

      const listContainer = this.widgetEl.createDiv("pi-agent-widget-list");
      let foundActive = false;

      for (const line of contentLines) {
        const item = listContainer.createDiv("pi-agent-widget-item");
        let text = line.trim();
        let status = "pending";

        if (text.startsWith("✓")) {
          status = "done";
          text = text.slice(1).trim();
        } else {
          if (!foundActive) {
            status = "active";
            foundActive = true;
          } else {
            status = "pending";
          }
          if (text.startsWith("●")) {
            text = text.slice(1).trim();
          }
        }

        const iconEl = item.createSpan(`pi-agent-widget-item-icon pi-status-${status}`);
        iconEl.setText(status === "done" ? "✓" : "●");

        const textEl = item.createSpan(`pi-agent-widget-item-text pi-status-${status}`);
        textEl.setText(text);
      }
    } catch (err) {
      console.error("[pimate] updateWidget error:", err);
    }
  }

  // ─── Actions ───────────────────────────────────────────────────────────

  private showMoreMenu(event: MouseEvent): void {
    const menu = new Menu();
    const engine = this.activeTab?.engine ?? "pi";
    const isZh = this.plugin.settings.language === "zh";

    menu.addItem((item) =>
      item
        .setTitle(isZh ? "指令 / 技能" : "Commands / Skills")
        .setIcon("terminal")
        .onClick(() => this.runAsync(() => this.showCommandSelector()))
    );
    menu.addItem((item) =>
      item
        .setTitle(isZh ? "附加当前打开的笔记" : "Attach current open note")
        .setIcon("file-plus")
        .onClick(() => this.addCurrentFileContext())
    );
    menu.addItem((item) =>
      item
        .setTitle(isZh ? "附加文件管理器选中项" : "Attach file explorer selection")
        .setIcon("list-plus")
        .onClick(() => this.addExplorerSelectionContext())
    );
    menu.addItem((item) =>
      item
        .setTitle(isZh ? "插入最后一条回复" : "Insert last response")
        .setIcon("pencil")
        .onClick(() => this.insertLastAssistantIntoActiveNote())
    );

    const snippets = this.getParsedSnippets();
    if (snippets.length > 0) {
      menu.addSeparator();
      for (const snippet of snippets.slice(0, 12)) {
        const title = snippet.group ? `${snippet.group} / ${snippet.title}` : snippet.title;
        const snippetLabel = isZh ? "片段" : "Snippet";
        menu.addItem((item) =>
          item
            .setTitle(`${snippetLabel}: ${title.slice(0, 42)}${title.length > 42 ? "…" : ""}`)
            .setIcon("text-cursor-input")
            .onClick(() => this.appendInputText(this.expandSnippet(snippet.content)))
        );
      }
    }

    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle(isZh ? "恢复会话..." : "Resume session…")
        .setIcon("history")
        .onClick(() => this.showResumeSelector())
    );
    if (engine === "pi") {
      menu.addItem((item) =>
        item
          .setTitle(isZh ? "可 Fork 的历史节点..." : "Forkable history…")
          .setIcon("git-branch")
          .onClick(() => this.showForkHistoryModal())
      );
      menu.addItem((item) =>
        item
          .setTitle(isZh ? "从提示词分叉..." : "Fork from prompt…")
          .setIcon("git-fork")
          .onClick(() => this.showForkSelector())
      );
      menu.addItem((item) =>
        item
          .setTitle(isZh ? "克隆当前分支" : "Clone current branch")
          .setIcon("copy")
          .onClick(() => this.cloneCurrentBranch())
      );
      menu.addItem((item) =>
        item
          .setTitle(isZh ? "重载扩展与技能 (/reload)" : "Reload extensions & skills (/reload)")
          .setIcon("refresh-cw")
          .onClick(() => this.runAsync(() => this.reloadExtensions()))
      );
    }
    menu.addSeparator();
    if (supportsBuiltin(engine, "compact")) {
      menu.addItem((item) =>
        item
          .setTitle(isZh ? "压缩上下文" : "Compact context")
          .setIcon("archive")
          .onClick(() => this.runAsync(() => this.compactSession()))
      );
    }
    menu.addItem((item) =>
      item
        .setTitle(isZh ? "导出为 Vault 笔记" : "Export to Vault Note")
        .setIcon("file-output")
        .onClick(() => this.runAsync(() => this.exportSessionToVaultNote()))
    );
    if (engine === "pi") {
      menu.addItem((item) =>
        item
          .setTitle(isZh ? "导出 HTML" : "Export HTML")
          .setIcon("download")
          .onClick(() => this.runAsync(() => this.exportSessionHtml()))
      );
    }
    menu.addItem((item) =>
      item
        .setTitle(isZh ? "会话统计" : "Session stats")
        .setIcon("bar-chart-2")
        .onClick(() => this.runAsync(() => this.showStats()))
    );
    menu.addItem((item) =>
      item
        .setTitle(isZh ? "Token 用量..." : "Token Usage…")
        .setIcon("bar-chart-3")
        .onClick(() => this.showUsageStats())
    );
    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle(isZh ? "上一条消息" : "Previous message")
        .setIcon("arrow-up")
        .onClick(() => this.scrollToPreviousMessage())
    );
    menu.addItem((item) =>
      item
        .setTitle(isZh ? "下一条消息" : "Next message")
        .setIcon("arrow-down")
        .onClick(() => this.scrollToNextMessage())
    );
    menu.addItem((item) =>
      item
        .setTitle(isZh ? "切换最后一条工具输出" : "Toggle last tool output")
        .setIcon("panel-bottom-close")
        .onClick(() => this.toggleLastToolBlock())
    );
    menu.addItem((item) =>
      item
        .setTitle(isZh ? "跳到最后一次 diff" : "Jump to last diff")
        .setIcon("git-compare")
        .onClick(() => this.scrollToLastDiff())
    );

    menu.showAtMouseEvent(event);
  }

  private getParsedSnippets(): ParsedSnippet[] {
    return (this.plugin.settings.snippets || [])
      .map((line) => this.parseSnippet(line))
      .filter((snippet): snippet is ParsedSnippet => Boolean(snippet?.content));
  }

  private parseSnippet(line: string): ParsedSnippet | null {
    const raw = line.trim();
    if (!raw) return null;
    const [head, ...rest] = raw.split("::");
    if (rest.length === 0) {
      return {
        title: raw.slice(0, 36),
        content: raw,
      };
    }
    const content = rest.join("::").trim();
    if (!content) return null;
    const parts = head.split("/").map((part) => part.trim()).filter(Boolean);
    const title = parts.pop() || content.slice(0, 36);
    const group = parts.join(" / ") || undefined;
    return { title, group, content };
  }

  private expandSnippet(snippet: string): string {
    const activeFile = this.app.workspace.getActiveFile();
    const selection = this.contextItems.find((item) => item.type === "selection")?.value || "";
    return snippet
      .replace(/\{\{selection\}\}/g, selection)
      .replace(/\{\{current_file\}\}/g, activeFile?.path || "")
      .replace(/\{\{current_title\}\}/g, activeFile?.basename || "")
      .replace(/\{\{date\}\}/g, new Date().toISOString().slice(0, 10));
  }

  private updateInputModeState(): void {
    if (!this.inputEl) return;
    const isBash = this.inputEl.value.trimStart().startsWith("!");
    this.inputEl.toggleClass("is-bash-mode", isBash);
    this.inputAreaEl?.toggleClass("is-bash-mode", isBash);
    this.inputEl.setAttribute(
      "placeholder",
      isBash
        ? "Bash mode — command will run locally"
        : "How can I help you today?"
    );
    this.statusBar?.toggleClass("is-bash-mode", isBash);
    if (isBash && this.statusBar) this.statusBar.setText("Bash mode");
  }

  private captureComposer(tab: ChatTab, input: HTMLTextAreaElement) {
    const draft = input.value;
    const context = [...this.contextItems];
    const switchSeq = this.tabSwitchSeq;
    const unchanged = () => !this.viewClosed && this.tabSwitchSeq === switchSeq &&
      this.activeTab === tab && this.inputEl === input && input.value === draft &&
      this.contextItems.length === context.length &&
      context.every((item, index) => this.contextItems[index] === item);
    return { draft, context, unchanged };
  }

  private async sendMessage(streamingBehavior?: "steer" | "followUp"): Promise<void> {
    const tab = this.activeTab;
    if (!tab) return;
    if (tab.engine === "antigravity" && this.plugin.settings.enableAntigravity === false) {
      new Notice(this.plugin.settings.language === "zh"
        ? "AGY 已关闭，当前任务结束后将切换至 Pi。输入已保留。"
        : "Antigravity is disabled. Pimate will switch to Pi when idle. Draft kept.");
      return;
    }
    if (tab.engine === "antigravity" && tab.isCompacting) {
      new Notice(this.plugin.settings.language === "en"
        ? "Wait for AGY to finish compacting the context."
        : "AGY 正在压缩上下文，请稍后发送。");
      return;
    }
    if (tab.changingSession) {
      new Notice(this.plugin.settings.language === "zh" ? "会话切换中，请稍后发送。" : "Wait for the session switch to finish.");
      return;
    }
    if (tab.attachmentReads || tab.savingImages) {
      new Notice(this.plugin.settings.language === "zh" ? "正在处理图片，请稍后发送。" : "Wait for the images to finish loading.");
      return;
    }
    if (tab.abortInFlight || tab.hardSteerInFlight) {
      new Notice(this.plugin.settings.language === "zh" ? "正在停止当前回复，请稍后发送。" : "Wait for the current response to stop.");
      return;
    }
    // A running process may still be restoring a different session. A second
    // Enter replaces the pending send, never the draft of a different tab.
    const ready = tab.engineSwitch?.ready ?? this.tabStarts.get(tab);
    const requestedProvider = (tab.engine ?? "pi") === "pi" ? tab.modelProvider : undefined;
    const reconnect = !ready && !tab.isStreaming && !tab.reloadInFlight &&
      (!tab.client || (tab.client.engine === "pi" && !tab.client.isRunning()));
    if (ready || reconnect) {
      if (!this.inputEl) return;
      const { draft, context, unchanged } = this.captureComposer(tab, this.inputEl);
      if (!draft.trim() && !context.length) return;
      const engine = tab.engine ?? "pi";
      const file = tab.sessionFile;
      const id = tab.sessionId;
      // Older saved tabs have no message flag. Only a known-empty Pi tab
      // may acquire a new native ID while a draft is waiting for startup.
      const requireSameId = !!id && (engine !== "pi" || tab.piHasMessages !== false);
      if (reconnect && engine === "pi" && (file
        ? !this.isSessionFileInCurrentWorkspace(file, tab.piHasMessages !== false, tab.sessionId)
        : tab.piHasMessages)) {
        new Notice(this.plugin.settings.language === "zh"
          ? "无法确认原 Pi 会话，输入已保留。请从历史记录恢复或新建会话。"
          : "Could not verify the Pi session. Draft kept. Restore it from history or start a new session.");
        return;
      }
      const pendingSend = tab.pendingSend = Symbol();
      this.setStatus(this.plugin.settings.language === "zh"
        ? "连接后发送…" : "Sending when connected…", "thinking");
      try {
        await (ready ?? this.ensureTabClient(tab, { requireSessionRestore: true }));
      } catch {
        // Startup already reports its failure. Leave the draft intact.
        return;
      }
      if (tab.pendingSend !== pendingSend || !tab.client || !unchanged()) return;
      tab.pendingSend = undefined;
      if (engine !== tab.client.engine || (requireSameId && tab.sessionId !== id) ||
          (engine === "pi" && file && this.workspacePathKey(tab.sessionFile ?? "") !== this.workspacePathKey(file))) {
        new Notice(this.plugin.settings.language === "zh"
          ? "会话已变化，消息未发送。请确认当前会话。" : "Session changed. Check the conversation before sending.");
        return;
      }
      this.client = tab.client;
    }
    // The settings page may have changed credentials while startup was in
    // flight. Check here, before sendsInFlight would prevent a safe restart.
    if (tab.piCredentialsDirty) {
      if (!this.inputEl) return;
      const { unchanged } = this.captureComposer(tab, this.inputEl);
      const refreshed = await this.refreshPiCredentials(tab);
      if (!unchanged()) return;
      if (!refreshed || tab.piCredentialsDirty) {
        new Notice(this.plugin.settings.language === "zh"
          ? "Pi 凭据尚未更新，消息未发送。请等会话空闲后重试。"
          : "Pi credentials are still pending. Message not sent. Retry when the session is idle.");
        return;
      }
    }
    if (requestedProvider && tab.modelProvider !== requestedProvider) {
      new Notice(this.plugin.settings.language === "zh"
        ? "Pi 服务商已变化。请核对当前模型后重新发送。"
        : "Pi provider changed. Check the active model before resending.");
      return;
    }
    tab.sendsInFlight = (tab.sendsInFlight || 0) + 1;
    try {
      await this.sendTabMessage(tab, streamingBehavior);
    } finally {
      tab.sendsInFlight--;
      this.scheduleTabTrim();
    }
  }

  private async sendTabMessage(tab: ChatTab, streamingBehavior?: "steer" | "followUp"): Promise<void> {
    const client = tab.client;
    if (!client || !this.inputEl || tab.engineSwitch) {
      new Notice(getPimateUiText(this.plugin.settings.language, "conversationNotReady"));
      return;
    }
    const { draft, context, unchanged } = this.captureComposer(tab, this.inputEl);
    const stillCurrent = () => unchanged() && tab.client === client && !tab.engineSwitch &&
      (tab.engine !== "antigravity" || this.plugin.settings.enableAntigravity !== false) &&
      !tab.attachmentReads && !tab.abortInFlight && !tab.hardSteerInFlight;
    // AGY print-mode processes may exit after an interrupted turn. Do not
    // reconnect proactively: only revive the same client when the user sends
    // a new message, preserving its conversation ID and avoiding background
    // work after an error.
    if (!client.isRunning()) {
      if ((client.engine !== "antigravity" && client.engine !== "dsh") || tab.isStreaming) {
        new Notice(
          getPimateUiText(this.plugin.settings.language, "conversationNotReady")
        );
        return;
      }
      const isZh = this.plugin.settings.language !== "en";
      try {
        this.setStatus(
          isZh ? "↻ 正在恢复会话…" : "↻ Restoring session…",
          "thinking"
        );
        await client.start();
        if (!stillCurrent()) return;
      } catch (err) {
        if (!stillCurrent()) return;
        this.setStatus(
          `❌ ${isZh ? "无法恢复会话：" : "Could not restore session: "}${(err as Error).message}`,
          "error"
        );
        return;
      }
    }
    // The visible composer belongs to the tab selected at the instant Enter
    // was pressed. Repair the legacy shared pointer if an older async tab
    // switch left it pointing at another client, but never use that pointer as
    // the send target below.
    if (this.client !== client) {
      console.warn("[pimate] repaired stale active client pointer before send", {
        tabId: tab.id,
      });
      this.client = client;
    }
    if (tab.reloadInFlight) {
      new Notice("Pi 正在重新加载资源，请稍候");
      return;
    }
    const rawMessage = draft.trim();
    const contextPrefix = this.buildContextPrefix();
    const images = this.getImagePayloads();
    const builtinCommand = this.parsePimateBuiltinCommand(rawMessage);
    if (builtinCommand && !supportsBuiltin(client.engine, builtinCommand.name, builtinCommand.args)) {
      const name = AGENT_BRANDS[client.engine].fullName;
      new Notice(this.plugin.settings.language === "zh"
        ? name + " 不支持此命令。" : "This command is unavailable in " + name + ".");
      return;
    }
    if (client.engine === "pi" && rawMessage.startsWith("!") && context.length) {
      new Notice(this.plugin.settings.language === "zh"
        ? "请先移除附加内容，再执行 ! 命令。" : "Remove the attachments before running a ! command.");
      return;
    }
    if (client.engine !== "pi" && rawMessage.startsWith("!")) {
      const name = AGENT_BRANDS[client.engine].fullName;
      new Notice(this.plugin.settings.language === "zh"
        ? name + " 不支持直接执行 ! 命令。" : "Direct ! commands are unavailable in " + name + ".");
      return;
    }
    if (client instanceof DshAgentClient) {
      const isZh = this.plugin.settings.language === "zh";
      if (tab.isStreaming || client.isSwitchingSession()) {
        new Notice(isZh ? "请等待 DSH 完成本轮回复，或先停止回复。" : "Wait for the DSH response to finish or stop it first.");
        return;
      }
      if (images.length && !client.supportsImages()) {
        new Notice(isZh ? "当前 DSH 配置不支持图片输入。" : "The current DSH configuration does not support images.");
        return;
      }
    }
    if (builtinCommand) {
      this.inputEl.value = "";
      this.inputEl.setCssProps({ height: "auto" });
      this.updateInputModeState();
      this.closeCommandDropdown();
      // Local commands such as /stats do not consume the next prompt's attachments.
      tab.draft = "";
      await this.executePimateBuiltinCommand(builtinCommand.name, builtinCommand.args);
      return;
    }

    let agyImagePaths: string[] = [];
    if (client.engine === "antigravity" && images.length > 0) {
      try {
        tab.savingImages = true;
        agyImagePaths = await this.persistAgyImageAttachments(images);
        if (!stillCurrent() || tab.isCompacting) return;
      } catch (err) {
        new Notice(
          `❌ ${this.plugin.settings.language !== "en" ? "保存 AGY 图片失败：" : "Could not save image for AGY: "}${(err as Error).message}`
        );
        return;
      } finally {
        tab.savingImages = false;
      }
    }
    const agyImagePrefix = this.buildAgyImagePrefix(agyImagePaths);
    const userMessage = rawMessage || (images.length ? "Please analyze the attached image(s)." : "");
    const baseMessage = `${contextPrefix}${agyImagePrefix}${userMessage}`.trim();
    if (!baseMessage) {
      if (streamingBehavior === "steer") {
        this.inputEl.focus();
        new Notice("请先输入调整内容，再点击“调整方向”");
      }
      return;
    }

    const message = this.applySystemPrompt(baseMessage);
    const shouldQueue = tab.isStreaming && !message.startsWith("!");
    const previousGoal = tab.smartReviewOriginalGoal;
    const previousContinues = tab.smartReviewContinues;
    const shouldHardSteer = shouldQueue && streamingBehavior === "steer";
    // Pi receives native image payloads. AGY receives the generated local-file
    // references in `message` instead; its stream-json adapter must stay text-only.
    const sendImages = client.engine === "antigravity" ? [] : images;

    // Stash images so the user-message bubble (rendered when Pi echoes via
    // message_start) can show the attached images at the top, like Claudian.
    const pendingImages = images.map((i) => ({ data: i.data, mimeType: i.mimeType }));
    tab.pendingUserImages = pendingImages;
    let queued: PendingQueuedMessage | undefined;

    // Queued prompts do not always emit message_start until Pi begins the next
    // turn. Render a temporary user bubble now, then reconcile it when the
    // authoritative event arrives.
    if (shouldQueue && !shouldHardSteer) {
      queued = this.addOptimisticQueuedMessage(message, rawMessage || userMessage, pendingImages);
      tab.pendingUserImages = [];
    }

    // Clear input
    this.inputEl.value = "";
    this.inputEl.setCssProps({ height: "auto" });
    this.updateInputModeState();
    this.clearContextItems();

    // Reset smart-review counter for fresh user goals so the auto-continue
    // loop only runs within the same goal.
    tab.smartReviewContinues = 0;
    tab.smartReviewOriginalGoal = rawMessage || message;
    tab.draft = "";
    tab.contextItems = [];

    const undoPendingSend = () => {
      if (queued && this.pendingQueuedMessages.includes(queued)) this.discardQueuedMessageBubbles([queued]);
      if (tab.pendingUserImages === pendingImages) tab.pendingUserImages = [];
      if (tab.smartReviewOriginalGoal === (rawMessage || message)) {
        tab.smartReviewOriginalGoal = previousGoal ?? null;
        tab.smartReviewContinues = previousContinues;
      }
    };
    const restoreRejectedInput = () => {
      undoPendingSend();
      if (this.viewClosed || !this.tabs.includes(tab) || tab.client !== client) return;
      const visible = this.activeTab === tab;
      if (visible ? this.inputEl?.value || this.contextItems.length : tab.draft || tab.contextItems?.length) return;
      tab.draft = draft;
      tab.contextItems = context;
      if (visible) this.restoreComposerState(tab);
    };
    try {
      if (message.startsWith("!")) {
        tab.smartReviewOriginalGoal = null;
        await this.runBashMode(message, client);
      } else if (shouldHardSteer) {
        // This is deliberately not Pi's native `steer`: the action promises
        // to stop the current output before starting this input as a fresh
        // direction.
        const redirected = await this.hardSteerMessage(message, {
          images: sendImages,
          userGoal: rawMessage || userMessage,
          tab,
          client,
        });
        if (!redirected) {
          restoreRejectedInput();
          return;
        }
      } else {
        const response = await client.prompt(message, {
          ...(shouldQueue ? { streamingBehavior: "followUp" as const } : {}),
          images: sendImages,
        });
        if (!response.success) throw new Error(response.error || "The agent did not accept the message");
        // An extension can consume the prompt without starting a turn.
        if ((response.data as { disposition?: string })?.disposition === "handled") {
          undoPendingSend();
          return;
        }
      }
      if (this.viewClosed || !this.tabs.includes(tab) || tab.client !== client || message.startsWith("!")) return;
      this.maybeTitleTab(tab, rawMessage || userMessage);
      if (client.engine === "antigravity") {
        void this.recordAgyConversationAfterAcceptedPrompt(
          tab,
          rawMessage || userMessage
        ).catch((err) => {
          console.warn("[pimate] could not record AGY conversation ownership:", err);
        });
      }
    } catch (err) {
      restoreRejectedInput();
      if (this.viewClosed || !this.tabs.includes(tab) || tab.client !== client) return;
      if (this.activeTab === tab) {
        this.addSystemMessage(`❌ Failed to send: ${(err as Error).message}`);
      } else {
        new Notice(`❌ Failed to send: ${(err as Error).message}`);
      }
    }
  }

  private applySystemPrompt(message: string): string {
    // Pi only dispatches extension commands, skills, and prompt templates when
    // the slash command is the leading message token. Wrapping it in prose
    // would turn it into an ordinary model prompt.
    if (message.startsWith("!") || message.startsWith("/")) return message;

    const systemInstructions: string[] = [];
    const systemPrompt = (this.plugin.settings.systemPrompt || "").trim();
    if (systemPrompt) systemInstructions.push(systemPrompt);

    const smartReviewPrompt = this.activeTab?.engine === "dsh" ? "" : this.getSmartReviewPrompt();
    if (smartReviewPrompt) systemInstructions.push(smartReviewPrompt);

    if (systemInstructions.length === 0) return message;
    return [
      "System instruction for this Pimate turn:",
      systemInstructions.join("\n\n"),
      "",
      "User request:",
      message,
    ].join("\n");
  }  private getSmartReviewPrompt(): string {
    if (this.plugin.settings.smartReviewEnabled !== true) return "";
    const isZh = this.plugin.settings.language !== "en";
    return isZh
      ? "智能审核已开启。任务完成后请明确回复“已完成”；若未完成，请简要说明还差什么。"
      : "Smart review is on. When the task is complete, reply exactly with \"Done\". If not yet complete, briefly state what is still missing.";
  }

  // ─── Smart Review Auto-Continue Loop ───────────────────────────────
  // Lightweight rule-based check against the last assistant text. We avoid an
  // extra LLM call here to keep latency and cost low; upgrade to a judge
  // later if we need richer semantics.

  private shouldAutoContinueFromAssistantText(text: string): boolean {
    const t = (text || "").trim();
    if (!t) return false;
    const lower = t.toLowerCase();

    // Clear "done" markers — if any of these are present we trust the reply.
    const doneMarkers = [
      /已完成/,
      /已经完成/,
      /任务完成/,
      /全部完成/,
      /最终结果/,
      /已经修复/,
      /已经通过/,
      /测试通过/,
      /build (?:passes|succeeded|ok)/i,
      /all (?:tests|checks?) pass/i,
      /task (?:is )?(?:complete|done|finished)/i,
      /no further (?:changes?|actions?) (?:needed|required)/i,
      /lgtm/i,
    ];
    if (doneMarkers.some((r) => r.test(t))) return false;

    // Incomplete markers — if any are present, continue.
    const continueMarkers = [
      /我将继续/,
      /接下来我会/,
      /下一步我会/,
      /现在去/,
      /我去/,
      /正在修复/,
      /尚未完成/,
      /还没有完成/,
      /未完成/,
      /还没修复/,
      /需要继续/,
      /需要进一步/,
      /还需要/,
      /仍然存在/,
      /测试失败/,
      /failed/i,
      /will (?:now |then )?(?:continue|fix|verify|run|check|proceed)/i,
      /next[, ]? i (?:will|'ll)/i,
      /todo:/i,
      /not (?:yet )?(?:complete|done|finished|fixed)/i,
      /still (?:need|needs|failing|pending)/i,
    ];
    if (continueMarkers.some((r) => r.test(t))) return true;

    // Trailing ellipsis or trailing action hint often means the reply was cut
    // off or the model is deferring action. Treat as continue.
    if (/[。.…]{1,3}$/.test(t) && /(我|我们|i|we)\s*(?:将|会|'ll|will)/.test(lower)) {
      return true;
    }

    return false;
  }

  private getSmartReviewMaxContinues(): number {
    const raw = this.plugin.settings.smartReviewMaxContinues;
    if (typeof raw !== "number" || isNaN(raw)) return 3;
    return Math.max(1, Math.min(10, Math.floor(raw)));
  }

  private async maybeAutoContinueSmartReview(expectedTab?: ChatTab): Promise<void> {
    const tab = expectedTab || this.activeTab;
    const client = tab?.client;
    if (this.plugin.settings.smartReviewEnabled !== true) return;
    if (!tab || !client || client.engine === "dsh") return;
    if (client.engine === "antigravity" && this.plugin.settings.enableAntigravity === false) return;
    if (tab.isStreaming || tab.changingSession || tab.reloadInFlight || tab.piCredentialsDirty) return;
    if (tab.smartReviewOriginalGoal == null) return;

    const max = this.getSmartReviewMaxContinues();
    const continues = tab.smartReviewContinues || 0;
    if (continues >= max) {
      this.setStatus(
        `✅ Smart review limit reached (${continues}/${max})`,
        "ok",
      );
      tab.smartReviewOriginalGoal = null;
      return;
    }

    const generation = tab.reviewGeneration;
    const goal = tab.smartReviewOriginalGoal;
    let result;
    try {
      result = await client.getLastAssistantText();
    } catch (err) {
      console.warn("[pimate] smart review: failed to fetch last assistant text", err);
      return;
    }
    if (!this.isCurrentTabClient(tab, client) || tab.isStreaming || tab.piCancelled || tab.piFailure ||
        (client.engine === "antigravity" && this.plugin.settings.enableAntigravity === false) ||
        tab.changingSession || tab.reloadInFlight || tab.piCredentialsDirty || this.plugin.settings.smartReviewEnabled !== true ||
        tab.reviewGeneration !== generation || tab.smartReviewOriginalGoal !== goal) return;
    if (!result.success) return;
    const text = ((result.data as any)?.text as string | null | undefined) ?? "";
    if (!text.trim()) return;

    if (!this.shouldAutoContinueFromAssistantText(text)) {
      tab.smartReviewOriginalGoal = null;
      return;
    }

    tab.smartReviewContinues = continues + 1;
    const continuePrompt = this.buildSmartReviewContinuePrompt(tab.smartReviewOriginalGoal);
    this.setStatus(
      `🔁 Smart review continue ${tab.smartReviewContinues}/${max}`,
      "thinking",
    );
    this.addSystemMessage(`🔁 Smart review auto-continue (${tab.smartReviewContinues}/${max})`);

    try {
      if (!this.isCurrentTabClient(tab, client)) return;
      const response = await client.prompt(continuePrompt);
      if (!response.success) throw new Error(response.error || "The agent did not accept the request.");
    } catch (err) {
      if (!this.isCurrentTabClient(tab, client) || tab.smartReviewOriginalGoal !== goal) return;
      this.addSystemMessage(
        `❌ Smart review continue failed: ${(err as Error).message}`,
      );
      tab.smartReviewOriginalGoal = null;
    }
  }

  private buildSmartReviewContinuePrompt(goalOverride?: string | null): string {
    const isZh = this.plugin.settings.language !== "en";
    const goal = (goalOverride || "").trim();
    const goalSnippet = goal
      ? `${isZh ? "原始目标" : "Original goal"}: ${goal.slice(0, 400)}\n\n`
      : "";
    return isZh
      ? [
          "智能审核自动继续指令：",
          goalSnippet,
          "你最近一轮回复看起来尚未真正完成原始目标，或者显示出还需要继续/修复/验证的信号。",
          "请立即继续执行：不要再次复述目标，不要做新一轮总结性输出。",
          "优先：完成未完成的步骤、运行已有测试或工具验证、修正上一轮提到的问题。",
          "如果目标确实已经全部完成，请明确回复“已完成”并停止。",
        ].join("\n")
      : [
          "Smart review auto-continue:",
          goalSnippet,
          "Your previous reply suggests the original goal is not fully complete or contains signals that more work / verification is required.",
          "Continue executing now. Do not restate the goal; do not produce another summary first.",
          "Prioritize: finish remaining steps, run existing tests or tools to verify, fix issues called out last turn.",
          "If the goal is genuinely fully complete, reply exactly with \"Done\" and stop.",
        ].join("\n");
  }

  private normalizeSessionTitleKey(sessionPath: string): string {
    return sessionPath.replace(/\\/g, "/").toLowerCase();
  }

  private normalizeAgySessionTitleKey(conversationId: string): string {
    return conversationId.trim().toLowerCase();
  }

  private getCurrentAgyWorkspacePath(): string {
    const vaultPath = (this.app.vault.adapter as any).getBasePath?.();
    return AgyAgentClient.normalizeWorkspacePath(
      typeof vaultPath === "string" ? vaultPath : ""
    );
  }

  private getAgyConversationWorkspaceStatus(
    conversationId: string
  ): AgyConversationWorkspaceStatus {
    return AgyAgentClient.getConversationWorkspaceStatus(
      conversationId,
      this.getCurrentAgyWorkspacePath()
    );
  }

  private getAgyConversationIndex(): Record<string, AgyConversationIndexEntry> {
    const settings = this.plugin.settings as typeof this.plugin.settings & {
      agyConversationIndex?: Record<string, AgyConversationIndexEntry>;
    };
    if (!settings.agyConversationIndex || typeof settings.agyConversationIndex !== "object") {
      settings.agyConversationIndex = {};
    }
    return settings.agyConversationIndex;
  }

  private getAgyConversationScopeOverrides(): Record<string, AgyConversationScopeOverride> {
    const settings = this.plugin.settings as typeof this.plugin.settings & {
      agyConversationScopeOverrides?: Record<string, AgyConversationScopeOverride>;
    };
    if (
      !settings.agyConversationScopeOverrides ||
      typeof settings.agyConversationScopeOverrides !== "object"
    ) {
      settings.agyConversationScopeOverrides = {};
    }
    return settings.agyConversationScopeOverrides;
  }

  private getAgyConversationScopeOverride(
    conversationId: string
  ): AgyConversationScopeOverride | undefined {
    const id = conversationId.trim();
    if (!id) return undefined;
    const key = this.normalizeAgySessionTitleKey(id);
    const overrides = this.getAgyConversationScopeOverrides();
    const value = overrides[key] || overrides[id];
    return value === "current" || value === "unassigned" ? value : undefined;
  }

  private setAgyConversationScopeOverride(
    conversationId: string,
    scope: AgyConversationScopeOverride | null
  ): boolean {
    const id = conversationId.trim();
    if (!id) return false;
    const key = this.normalizeAgySessionTitleKey(id);
    const overrides = this.getAgyConversationScopeOverrides();
    let changed = false;
    for (const savedId of Object.keys(overrides)) {
      if (this.normalizeAgySessionTitleKey(savedId) !== key) continue;
      if (scope && savedId === key && overrides[savedId] === scope) continue;
      delete overrides[savedId];
      changed = true;
    }
    if (scope && overrides[key] !== scope) {
      overrides[key] = scope;
      changed = true;
    }
    if (changed) this.invalidateAgyHistoryCache();
    return changed;
  }

  private getAgyConversationIndexEntry(conversationId: string): AgyConversationIndexEntry | undefined {
    const id = conversationId.trim();
    if (!id) return undefined;
    const entries = this.getAgyConversationIndex();
    const key = this.normalizeAgySessionTitleKey(id);
    return entries[key] || entries[id];
  }

  private isAgyConversationTrackedInCurrentVault(
    conversationId: string,
    knownSummary?: AgyConversationSummary
  ): boolean {
    const workspacePath = this.getCurrentAgyWorkspacePath();
    const scopeOverride = this.getAgyConversationScopeOverride(conversationId);
    const summary = knownSummary || AgyAgentClient.getConversationSummary(conversationId);

    // An explicit AGY workspace remains authoritative for safety. A local
    // override can classify unscoped sessions, but cannot import a session
    // that AGY explicitly says belongs to another vault.
    if (
      summary &&
      summary.workspaceUris.length > 0 &&
      !AgyAgentClient.belongsToWorkspace(summary, workspacePath)
    ) {
      return false;
    }
    if (scopeOverride === "unassigned") return false;
    if (scopeOverride === "current") return !!workspacePath;

    const entry = this.getAgyConversationIndexEntry(conversationId);
    if (
      !workspacePath ||
      !entry ||
      AgyAgentClient.normalizeWorkspacePath(entry.workspacePath) !== workspacePath
    ) {
      return false;
    }

    // The local index is only a Pimate hint. AGY's own workspace metadata is
    // authoritative whenever it is available; this prevents a stale resume
    // record from reassigning a conversation created in another Vault.
    return !summary ||
      summary.workspaceUris.length === 0 ||
      AgyAgentClient.belongsToWorkspace(summary, workspacePath);
  }

  private invalidateAgyHistoryCache(): void {
    this.agyHistoryCache = null;
    this.agyHistoryLoad = undefined;
  }

  private upsertAgyConversationIndex(
    conversationId: string,
    source: AgyConversationIndexEntry["source"],
    details: {
      title?: string;
      preview?: string;
      clearTitle?: boolean;
      internal?: boolean;
    } = {},
    knownSummary?: AgyConversationSummary
  ): boolean {
    const id = conversationId.trim();
    const workspacePath = this.getCurrentAgyWorkspacePath();
    if (!id || !workspacePath) return false;

    const summary = knownSummary || AgyAgentClient.getConversationSummary(id);
    if (
      summary &&
      summary.workspaceUris.length > 0 &&
      !AgyAgentClient.belongsToWorkspace(summary, workspacePath)
    ) {
      console.warn(
        `[pimate] Refusing to bind AGY conversation ${id} from another workspace.`
      );
      return false;
    }

    const entries = this.getAgyConversationIndex();
    const key = this.normalizeAgySessionTitleKey(id);
    const existing = entries[key] || entries[id];
    const now = Date.now();
    const next: AgyConversationIndexEntry = {
      ...existing,
      conversationId: id,
      workspacePath,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      // Do not downgrade a session Pimate already owns to a weaker discovery
      // signal merely because AGY metadata happens to be inspected later.
      source:
        existing?.internal || existing?.source === "title"
          ? "title"
          : existing?.source === "pimate" || existing?.source === "resumed"
          ? existing.source
          : source,
    };
    if (existing?.internal || details.internal || source === "title") {
      next.internal = true;
    }
    if (details.clearTitle) {
      delete next.title;
    } else if (details.title?.trim()) {
      next.title = details.title.trim();
    }
    if (details.preview?.trim()) next.preview = details.preview.trim();

    const previous = existing ? JSON.stringify(existing) : "";
    const updated = JSON.stringify(next);
    if (previous === updated) return false;
    entries[key] = next;
    if (key !== id) delete entries[id];
    this.invalidateAgyHistoryCache();
    return true;
  }

  private async recordAgyConversationAfterAcceptedPrompt(
    tab: ChatTab,
    seed: string
  ): Promise<void> {
    if (tab.engine !== "antigravity") return;
    const conversationId = this.getAgyConversationId(tab);
    if (!conversationId) return;

    tab.sessionId = conversationId;
    const changed = this.upsertAgyConversationIndex(conversationId, "pimate", {
      title: this.getAgySessionTitle(conversationId),
      preview: seed,
    });
    const pendingTitle = tab.pendingManualTitle || tab.pendingAutoTitle;
    if (pendingTitle) {
      await this.persistAutoSessionTitle(tab, pendingTitle);
      return;
    }
    if (changed) await this.plugin.saveSettings();
  }

  private async recordAgyConversationResume(
    conversationId: string,
    preview?: string
  ): Promise<void> {
    const changed = this.upsertAgyConversationIndex(conversationId, "resumed", {
      title: this.getAgySessionTitle(conversationId),
      preview,
    });
    if (changed) await this.plugin.saveSettings();
  }

  private fallbackSessionTitle(seed: string): string {
    const compact = seed
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const firstLine = compact.split(/\r?\n/, 1)[0] || compact;
    const title = Array.from(firstLine).slice(0, 18).join("").trim();
    if (title) return title;
    return this.plugin.settings.language === "en" ? "Conversation" : "对话";
  }

  private getAgySessionTitle(conversationId: string): string | undefined {
    const id = conversationId.trim();
    if (!id) return undefined;
    const titles = this.plugin.settings.agySessionTitles || {};
    const key = this.normalizeAgySessionTitleKey(id);
    const exact = titles[key] || titles[id];
    return exact?.trim() || this.getAgyConversationIndexEntry(id)?.title?.trim() || undefined;
  }

  private hasAgySessionTitle(conversationId: string): boolean {
    return !!this.getAgySessionTitle(conversationId);
  }

  private deleteAgySessionTitle(conversationId: string): boolean {
    const titles = this.plugin.settings.agySessionTitles;
    if (!titles) return false;
    const id = conversationId.trim();
    if (!id) return false;
    const key = this.normalizeAgySessionTitleKey(id);
    let deleted = false;
    for (const savedId of Object.keys(titles)) {
      if (this.normalizeAgySessionTitleKey(savedId) === key) {
        delete titles[savedId];
        deleted = true;
      }
    }
    return deleted;
  }

  private getAgyConversationId(tab: ChatTab): string {
    const savedId = tab.sessionId?.trim();
    if (savedId) return savedId;
    if (tab.client?.engine === "antigravity") {
      return (tab.client as AgyAgentClient).getConversationId()?.trim() || "";
    }
    return "";
  }

  private getSessionTitle(sessionPath: string): string | undefined {
    const titles = this.plugin.settings.sessionTitles;
    if (!titles) return undefined;
    const key = this.normalizeSessionTitleKey(sessionPath);
    const exact = titles[key] || titles[sessionPath];
    if (exact?.trim()) return exact;
    for (const [savedPath, title] of Object.entries(titles)) {
      if (this.normalizeSessionTitleKey(savedPath) === key && title?.trim()) return title;
    }
    return undefined;
  }

  private hasSessionTitle(sessionPath: string): boolean {
    return !!this.getSessionTitle(sessionPath);
  }

  private deleteSessionTitle(sessionPath: string): boolean {
    const titles = this.plugin.settings.sessionTitles;
    if (!titles) return false;
    const key = this.normalizeSessionTitleKey(sessionPath);
    let deleted = false;
    for (const savedPath of Object.keys(titles)) {
      if (this.normalizeSessionTitleKey(savedPath) === key) {
        delete titles[savedPath];
        deleted = true;
      }
    }
    return deleted;
  }

  private cancelAutoTitle(tab: ChatTab): void {
    tab.titleRequest = undefined;
    tab.pendingAutoTitle = undefined;
    const client = tab.titleClient;
    tab.titleClient = undefined;
    if (client) void client.destroy().catch(() => undefined);
  }

  private maybeTitleTab(tab: ChatTab, seed: string): void {
    if (this.plugin.settings.autoNameSessions === false || tab.pendingManualTitle || tab.titleRequest) return;
    if (tab.engine === "dsh") {
      if (tab.sessionId && !this.hasSessionTitle(`dsh:${tab.sessionId}`)) {
        void this.persistAutoSessionTitle(tab, this.fallbackSessionTitle(seed));
      }
      return;
    }
    if (tab.engine === "antigravity") {
      const conversationId = this.getAgyConversationId(tab);
      if (conversationId && this.hasAgySessionTitle(conversationId)) return;
    } else if (tab.sessionFile && this.hasSessionTitle(tab.sessionFile)) {
      return;
    }
    const cleanedSeed = seed
      .replace(/@\S+/g, "")
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleanedSeed) return;
    const request = tab.titleRequest = Symbol();
    this.runAsync(async () => {
      const title = await this.generateTitleWithLLM(cleanedSeed, tab, request);
      if (!this.viewClosed && this.tabs.includes(tab) && tab.titleRequest === request) {
        await this.persistAutoSessionTitle(tab, title || this.fallbackSessionTitle(cleanedSeed));
      }
    });
  }

  private async generateTitleWithLLM(seed: string, tab: ChatTab, request: symbol): Promise<string> {
    const settings = this.plugin.settings;
    if (tab.engine === "antigravity") {
      // AGY does not expose a no-session metadata request. Reuse one hidden
      // conversation per vault instead of creating one native record per
      // title. The queue is important because AGY cannot safely accept two
      // independent print-mode clients writing the same conversation.
      const queued = this.agyTitleGenerationTail.then(() =>
        !this.viewClosed && tab.titleRequest === request && this.tabs.includes(tab)
          ? this.generateAgyTitleWithFixedSession(seed, tab, request) : ""
      );
      this.agyTitleGenerationTail = queued.then(() => undefined, () => undefined);
      return queued;
    }

    const provider = tab.modelProvider || settings.provider || "";
    const modelId = tab.modelId || settings.modelId || "";
    if (!provider || !modelId) {
      return "";
    }

    const oneOff = new PiAgentClient({
      piPath: settings.piPath,
      provider,
      modelId,
      thinkingLevel: tab.thinkingLevel || settings.thinkingLevel,
      apiKey: this.readProviderApiKey(provider),
      // Pi supports noSession, so this metadata-only request never becomes a
      // visible Pi or AGY conversation.
      noSession: true,
    });

    try {
      tab.titleClient = oneOff;
      await oneOff.start();
      if (tab.titleRequest !== request || this.viewClosed) return "";
      const prompt = this.buildTitlePrompt(seed);
      const title = await this.raceTitleFetch(oneOff, prompt, 15_000);
      return this.cleanTitleOutput(title);
    } catch (err) {
      if (tab.titleRequest === request) console.warn("[pi-agent] auto title generation failed:", err);
      return "";
    } finally {
      if (tab.titleClient === oneOff) {
        tab.titleClient = undefined;
        await oneOff.destroy().catch(() => undefined);
      }
    }
  }

  private async generateAgyTitleWithFixedSession(
    seed: string,
    tab: ChatTab,
    request: symbol
  ): Promise<string> {
    const settings = this.plugin.settings;
    const workspacePath = this.getCurrentAgyWorkspacePath();
    if (!workspacePath) {
      return "";
    }

    let conversationId = settings.agyTitleConversationId?.trim() || "";
    let turns = Number(settings.agyTitleConversationTurns);
    if (!Number.isFinite(turns) || turns < 0) turns = 0;

    // Rotate occasionally so the helper's own old prompts do not become a
    // large hidden context that makes later titles less precise or slower.
    if (
      conversationId &&
      (turns >= AGY_TITLE_SESSION_MAX_TURNS ||
        !AgyAgentClient.conversationExists(conversationId))
    ) {
      conversationId = "";
      turns = 0;
      settings.agyTitleConversationId = "";
      settings.agyTitleConversationTurns = 0;
    }

    const titleSelection = pickAgyTitleModel(
      this.agyModelsCache,
      tab.modelId || settings.agyModel || DEFAULT_AGY_MODEL_ID,
      tab.thinkingLevel || settings.agyEffort || "high"
    );

    const titleClient = new AgyAgentClient({
      agyPath: settings.agyPath,
      modelId: titleSelection.modelId,
      effort: titleSelection.effort || undefined,
      cwd: workspacePath,
      workspacePath,
      conversationId: conversationId || undefined,
      // A title request must not run tools, even if a model interprets the
      // surrounding conversation as an implementation task.
      dangerouslySkipPermissions: false,
      // Do not charge the internal title helper into Pimate's usage journal.
      trackUsage: false,
    });

    try {
      tab.titleClient = titleClient;
      await titleClient.start();
      if (tab.titleRequest !== request || this.viewClosed) return "";
      const actualConversationId = titleClient.getConversationId()?.trim();
      if (!actualConversationId) {
        throw new Error("AGY did not return a title conversation id");
      }

      const sameConversation =
        conversationId.toLowerCase() === actualConversationId.toLowerCase();
      settings.agyTitleConversationId = actualConversationId;
      settings.agyTitleConversationTurns = sameConversation ? turns : 0;

      const existing = this.getAgyConversationIndexEntry(actualConversationId);
      const indexChanged = existing?.internal
        ? false
        : this.upsertAgyConversationIndex(actualConversationId, "title", {
            internal: true,
            preview: "Pimate internal auto-title session",
          });
      if (!sameConversation || indexChanged) {
        await this.plugin.saveSettings();
      }

      if (tab.titleRequest !== request || this.viewClosed) return "";
      const title = await this.raceTitleFetch(
        titleClient,
        this.buildTitlePrompt(seed),
        15_000
      );
      if (tab.titleRequest !== request || this.viewClosed) return "";
      settings.agyTitleConversationTurns += 1;
      await this.plugin.saveSettings();
      return this.cleanTitleOutput(title);
    } catch (err) {
      if (tab.titleRequest === request) console.warn("[pimate] AGY auto title generation failed:", err);
      return "";
    } finally {
      if (tab.titleClient === titleClient) {
        tab.titleClient = undefined;
        await titleClient.destroy().catch(() => undefined);
      }
    }
  }

  private async persistAutoSessionTitle(tab: ChatTab, title: string): Promise<void> {
    const manualTitle = tab.pendingManualTitle;
    if (manualTitle) title = manualTitle;
    if (tab.engine === "antigravity") {
      const conversationId = this.getAgyConversationId(tab);
      if (!conversationId || !this.isAgyConversationTrackedInCurrentVault(conversationId)) {
        if (!manualTitle) tab.pendingAutoTitle = title;
        tab.label = title;
        this.renderTabs();
        await this.persistSessionTabs();
        return;
      }

      tab.sessionId = conversationId;
      const existing = manualTitle ? undefined : this.getAgySessionTitle(conversationId);
      if (!existing) {
        if (!this.plugin.settings.agySessionTitles) this.plugin.settings.agySessionTitles = {};
        this.plugin.settings.agySessionTitles[
          this.normalizeAgySessionTitleKey(conversationId)
        ] = title;
      }
      this.upsertAgyConversationIndex(conversationId, "pimate", {
        title: existing || title,
      });
      tab.pendingAutoTitle = undefined;
      tab.pendingManualTitle = undefined;
      tab.label = existing || title;
      this.renderTabs();
      await this.persistSessionTabs();
      return;
    }

    const titleKey = tab.engine === "dsh" && tab.sessionId ? `dsh:${tab.sessionId}` : tab.sessionFile;
    if (!titleKey) {
      if (manualTitle) {
        tab.label = manualTitle;
        this.renderTabs();
        await this.persistSessionTabs();
      } else {
        tab.pendingAutoTitle = title;
      }
      return;
    }
    if (!manualTitle && this.hasSessionTitle(titleKey)) return;
    if (!this.plugin.settings.sessionTitles) this.plugin.settings.sessionTitles = {};
    this.plugin.settings.sessionTitles[this.normalizeSessionTitleKey(titleKey)] = title;
    tab.pendingAutoTitle = undefined;
    tab.pendingManualTitle = undefined;
    tab.label = title;
    this.renderTabs();
    await this.persistSessionTabs();
  }

  private async raceTitleFetch(
    client: AgentClient,
    prompt: string,
    timeoutMs: number
  ): Promise<string> {
    let timer: number | null = null;
    try {
      return await new Promise<string>((resolve, reject) => {
        timer = window.setTimeout(() => {
          reject(new Error(`title gen timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        client
          .promptAndWait(prompt)
          .then((res) => {
            const text =
              ((res?.data as any)?.text as string | undefined) ??
              ((res?.data as any) as string | undefined) ??
              "";
            resolve(typeof text === "string" ? text : "");
          })
          .catch(reject);
      });
    } finally {
      if (timer !== null) window.clearTimeout(timer);
    }
  }

  private buildTitlePrompt(seed: string): string {
    const isZh = this.plugin.settings.language !== "en";
    const snippet = seed.slice(0, 500);
    return isZh
      ? [
          "你是一个会话标题生成器。",
          "这是一个可复用的内部命名会话；本次请求与之前的命名请求完全独立。只处理本次提供的用户首条消息，不要引用或延续之前的内容。",
          "",
          "用户输入是一条对话的首条消息，请输出 4-12 个字的简洁标题。",
          "",
          "要求：",
          "- 仅输出一行",
          "- 无引号、无前缀、无解释、无 emoji",
          "- 用用户原文的语言",
          '- 若无可概括内容，输出"对话"',
          "",
          `用户首条消息:<<<`,
          snippet,
          `>>>`,
        ].join("\n")
      : [
          "You are a session title generator.",
          "This is a reusable internal title session. Treat this request as fully independent from earlier title requests; use only the first user message provided below.",
          "",
          "Given the user's first message of a conversation, output a concise 3-8 word title.",
          "",
          "Requirements:",
          "- Output exactly one line",
          "- No quotes, no prefix, no explanation, no emoji",
          "- Match the user's original language",
          '- If there is nothing to summarize, output "Conversation"',
          "",
          `First user message: <<<`,
          snippet,
          `>>>`,
        ].join("\n");
  }

  private cleanTitleOutput(raw: string): string {
    return raw
      .replace(/^[\s"'“”‘’「」『』]+|[\s"'“”‘’「」『』]+$/g, "")
      .replace(/\n[\s\S]*/, "")
      .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, "")
      .trim()
      .slice(0, 30);
  }

  private abortAgent(): void {
    const tab = this.activeTab;
    const client = tab?.client;
    const isZh = this.plugin.settings.language !== "en";
    if (!tab || !client || !tab.isStreaming || tab.abortInFlight || tab.hardSteerInFlight) {
      return;
    }

    tab.abortInFlight = true;
    tab.smartReviewContinues = 0;
    tab.smartReviewOriginalGoal = null;
    this.setStatus(isZh ? "⏹ 正在停止…" : "⏹ Stopping…", "warning");
    this.updateButtons();

    this.runAsync(async () => {
      const queuedBeforeAbort = [...this.pendingQueuedMessages];
      try {
        const response = await client.abort();
        if (!response.success) {
          throw new Error(response.error || "Pi did not stop the current response");
        }
        if (this.viewClosed || this.activeTab !== tab || tab.client !== client) return;
        if (client.engine === "antigravity") {
          // Agy abort() deliberately drops prompts that were still queued in
          // the adapter. Remove their optimistic bubbles instead of leaving
          // them in the transcript as if they had been sent.
          this.discardQueuedMessageBubbles(queuedBeforeAbort);
          if (client.isRunning()) {
            this.setStatus(isZh ? "✅ 已停止，连接保留" : "✅ Stopped; session kept", "ok");
          } else {
            this.setStatus(
              isZh ? "⏸ 已停止，下次发送时重连" : "⏸ Stopped; reconnects on next message",
              "warning"
            );
          }
        }
      } catch (err) {
        new Notice(`❌ ${isZh ? "停止失败：" : "Could not stop: "}${(err as Error).message}`);
      } finally {
        tab.abortInFlight = false;
        this.scheduleTabTrim();
        if (!this.viewClosed) this.updateButtons();
      }
    });
  }

  private replaceSessionTab(old: ChatTab): ChatTab {
    // Keep the slot and model, but give the new conversation its own identity.
    // Late events, drafts and pending starts still belong to the retired tab.
    const tab: ChatTab = {
      id: old.id, label: "", engine: old.engine, showNumberOnly: old.showNumberOnly,
      modelProvider: old.modelProvider, modelId: old.modelId, thinkingLevel: old.thinkingLevel,
      agyOrchestrator: old.agyOrchestrator, piModelMeta: old.piModelMeta,
      client: null, isStreaming: false,
    };
    this.detachTabClient(old, true);
    this.tabs[this.tabs.indexOf(old)] = tab;
    return tab;
  }

  private async newSession(): Promise<void> {
    const old = this.activeTab;
    if (!old || this.viewClosed) return;
    const tab = this.replaceSessionTab(old);
    this.restoreComposerState(tab);
    await this.connectFreshTab(tab);
    if (this.activeTab === tab && tab.client && !this.viewClosed) {
      new Notice(this.plugin.settings.language === "zh" ? "已重置并开启新会话" : "Session reset and new chat started");
    }
  }

  private parsePimateBuiltinCommand(
    rawMessage: string
  ): { name: string; args: string } | null {
    const match = rawMessage.trim().match(/^\/([\w-]+)(?:\s+([\s\S]*))?$/);
    if (!match) return null;
    const name = match[1].toLowerCase();
    if (!PIMATE_BUILTIN_COMMANDS.some((command) => command.name === name)) {
      return null;
    }
    return { name, args: (match[2] || "").trim() };
  }

  /** Execute the Pimate-side half of the unified slash-command catalog. */
  private async executePimateBuiltinCommand(
    name: string,
    args: string
  ): Promise<void> {
    const isZh = this.plugin.settings.language !== "en";
    switch (name) {
      case "compact":
        if (this.isStreaming) {
          new Notice(isZh ? "请先等待当前回复结束或停止，再压缩上下文" : "Wait for the current response to finish or stop it before compacting");
          return;
        }
        await this.compactSession(args || undefined);
        return;
      case "model":
        if (args) {
          new Notice(isZh ? "请在弹出的列表中选择模型" : "Choose a model from the selector");
        }
        await this.showModelSelector();
        return;
      case "fork":
        await this.showForkSelector();
        return;
      case "tree":
        this.showForkHistoryModal();
        return;
      case "reload":
        await this.reloadExtensions();
        return;
      case "export":
        if (args.toLowerCase() === "html") {
          await this.exportSessionHtml();
        } else {
          await this.exportSessionToVaultNote();
        }
        return;
      case "new":
        await this.newSession();
        return;
      case "clone":
        await this.cloneCurrentBranch();
        return;
      case "stats":
        await this.showStats();
        return;
    }
  }

  private async compactSession(customInstructions?: string): Promise<void> {
    const tab = this.activeTab;
    const client = tab?.client;
    if (!tab || !client) return;
    const isZh = this.plugin.settings.language === "zh";
    if (tab.isCompacting || tab.changingSession || tab.engineSwitch || this.tabStarts.has(tab)) return;
    if (client.engine === "dsh" || tab.isStreaming || tab.queueCount || tab.abortInFlight || tab.hardSteerInFlight) {
      new Notice(client.engine === "dsh"
        ? (isZh ? "DSH 暂不支持手动压缩。" : "Manual compaction is unavailable for DSH.")
        : (isZh ? "请等当前回复和队列处理完成后再压缩。" : "Wait for the response and queue to finish before compacting."));
      return;
    }
    if (tab.reloadInFlight) {
      new Notice(isZh ? "Pi 正在重新加载资源，请稍候" : "Pi resources are reloading");
      return;
    }
    tab.isCompacting = true;
    this.setStatus(isZh ? "正在压缩上下文…" : "Compacting context…", "thinking");
    // 保险：60 秒后还在 thinking 就强制重置（防止事件丢失导致水印死转）
    const safetyTimer = window.setTimeout(() => {
      if (this.activeTab === tab && tab.client === client) {
        this.setStatus("⚠️ Compaction is taking longer than expected", "warning");
      }
    }, 60_000);
    try {
      const result = await client.compact(customInstructions?.trim() || undefined);
      // 响应回来后强制重置状态，不管 compaction_end 事件是否被正确处理
      window.clearTimeout(safetyTimer);
      if (this.viewClosed || this.activeTab !== tab || tab.client !== client) return;
      this.setStatus("✅ Ready", "ok");
      if (result.success) {
        this.compactedContextActive = true;
        const summary = (result.data as any)?.summary || "";
        this.addCompactionSummaryMessage(summary, (result.data as any)?.tokensBefore);
        new Notice(isZh ? "上下文已压缩；可见对话已保留" : "Context compacted; visible chat preserved");
      } else {
        const label = isZh ? "上下文压缩失败" : "Compaction failed";
        new Notice(result.error ? `${label} · ${result.error}` : label);
      }
    } catch (err) {
      window.clearTimeout(safetyTimer);
      if (!this.viewClosed && this.activeTab === tab && tab.client === client) {
        this.setStatus("✅ Ready", "ok");
      }
      new Notice(`Compaction failed: ${(err as Error).message}`);
    } finally {
      tab.isCompacting = false;
      this.scheduleTabTrim();
    }
  }

  private showUsageStats(): void {
    new UsageStatsModal(this.app, this.plugin.settings.language).open();
  }

  private async showStats(): Promise<void> {
    const tab = this.activeTab;
    const client = tab?.client;
    if (!tab || !client) return;
    const seq = this.tabSwitchSeq;
    const current = () => this.isCurrentTabClient(tab, client) && seq === this.tabSwitchSeq && !tab.changingSession;
    const isZh = this.plugin.settings.language === "zh";
    const unavailable = isZh ? "暂无数据" : "unavailable";
    try {
      const result = await client.getSessionStats();
      if (!current()) return;
      if (!result.success || !result.data) {
        new Notice(result.error || (isZh ? "无法获取会话统计" : "Could not load session stats"));
        return;
      }
      const data = result.data as any;
      const tokens = data.tokens;
      const count = Number.isFinite(data.totalMessages) ? data.totalMessages + (data.partialHistory ? "+" : "") : unavailable;
      const cost = data.costKnown !== false && Number.isFinite(data.cost)
        ? (data.costEstimated ? "≈ " : "") + "$" + data.cost.toFixed(4)
        : unavailable;
      const usage = data.usageKnown !== false && Number.isFinite(tokens?.total)
        ? tokens.total + " (" + [
            [isZh ? "输入" : "in", tokens.input], [isZh ? "输出" : "out", tokens.output],
            [isZh ? "思考" : "thinking", tokens.thinking], [isZh ? "缓存读取" : "cache read", tokens.cacheRead],
            [isZh ? "缓存写入" : "cache write", tokens.cacheWrite],
          ].filter(([, n]) => Number.isFinite(n)).map(([label, n]) => label + ": " + n).join(", ") + ")"
        : unavailable;
      const info = [
        (isZh ? "消息数：" : "Messages: ") + count,
        "Tokens: " + usage,
        (isZh ? "费用：" : "Cost: ") + cost,
      ];
      const context = data.contextUsage;
      if (Number.isFinite(context?.percent)) {
        info.push((isZh ? "上下文：" : "Context: ") + Number(context.percent.toFixed(1)) +
          "% (" + (context.tokens ?? "?") + "/" + (context.contextWindow ?? "?") + ")");
      }
      new Notice(info.join("\n"), 8000);
    } catch (err) {
      if (current()) new Notice((isZh ? "获取会话统计失败：" : "Failed: ") + (err as Error).message);
    }
  }

  private showForkHistoryModal(): void {
    const client = this.client;
    const scopeVersion = this.forkScopeVersion;
    if (!client) {
      new Notice(
        getPimateUiText(this.plugin.settings.language, "piClientNotReady")
      );
      return;
    }
    if (client.engine !== "pi") {
      new Notice(this.plugin.settings.language === "zh" ? "仅 Pi 支持查看分支树。" : "Session trees require Pi.");
      return;
    }
    new SessionTreeModal(
      this.app,
      client,
      this.plugin.settings.language,
      async (node) => {
        if (this.client !== client || this.forkScopeVersion !== scopeVersion) {
          new Notice(
            getPimateUiText(this.plugin.settings.language, "sessionSwitched")
          );
          return false;
        }
        return this.forkFromEntry(node.entryId, node.text);
      }
    ).open();
  }

  private async reloadExtensions(): Promise<void> {
    const tab = this.activeTab;
    const client = tab?.client;
    const isZh = this.plugin.settings.language !== "en";
    if (!tab || !client) {
      new Notice(isZh ? "Pi 进程未运行" : "Pi is not running");
      return;
    }
    if (client.engine !== "pi") {
      new Notice(isZh ? "仅 Pi 支持重载扩展。" : "Extension reload requires Pi.");
      return;
    }
    if (tab.reloadInFlight || tab.changingSession || tab.engineSwitch || this.tabStarts.has(tab)) {
      new Notice(isZh ? "Pi 会话正在更新" : "The Pi session is already updating");
      return;
    }
    if (
      tab.isStreaming ||
      tab.isCompacting ||
      tab.hardSteerInFlight ||
      tab.abortInFlight ||
      (tab.queueCount || 0) > 0
    ) {
      new Notice(
        isZh
          ? "请等待当前回复、压缩或排队消息处理完毕后再重载"
          : "Wait for the current response, compaction, and queued messages before reloading"
      );
      return;
    }

    tab.reloadInFlight = true;
    this.setStatus(isZh ? "🔄 正在重新加载 Pi 资源..." : "🔄 Reloading Pi resources...", "thinking");
    try {
      const stateResponse = await client.getState();
      if (tab.client !== client) throw new Error("The conversation changed while reloading");
      if (!stateResponse.success || !stateResponse.data) {
        throw new Error(
          stateResponse.error ||
            (isZh
              ? "无法确认 Pi 当前状态，请稍后重试"
              : "Could not verify Pi's current state; try again shortly")
        );
      }
      const state = stateResponse.data;
      if (
        state?.isStreaming ||
        state?.isCompacting ||
        (state?.pendingMessageCount || 0) > 0
      ) {
        throw new Error(
          isZh ? "Pi 当前不空闲，请稍后重试" : "Pi is not idle; try again shortly"
        );
      }
      let reloadedInProcess = false;
      let fallbackToRestart = !this.plugin.piReloadBridgePath;
      let bridgeError = "Pimate reload bridge is unavailable";
      const bridgePath = this.plugin.piReloadBridgePath;
      if (bridgePath) {
        const result = await client.reloadExtensionsViaBridge(bridgePath);
        reloadedInProcess = result.success;
        fallbackToRestart = result.fallbackToRestart === true;
        bridgeError = result.error || bridgeError;
      }

      if (!reloadedInProcess) {
        if (!fallbackToRestart) throw new Error(bridgeError);
        console.warn(`[pimate] In-process reload unavailable: ${bridgeError}`);
        await this.restartTabClient(tab, client, {
          clearQueuedState: false,
          missingSessionError: isZh
            ? `热重载失败（${bridgeError}），且当前会话尚无可恢复的 session file；为防止丢失内容，未重启 Pi`
            : `Hot reload failed (${bridgeError}), and this conversation has no resumable session file; Pi was not restarted`,
          restartError: isZh
            ? "重启 Pi 后未能恢复当前会话"
            : "Could not restore the current session after restarting Pi",
        });
      }

      if (reloadedInProcess && tab.client !== client) {
        throw new Error("The conversation changed while reloading");
      }
      if (this.activeTab === tab) {
        this.client = tab.client;
        this.commandCatalogClient = null;
        this.commandLoadClient = null;
        await this.syncTabStateFromPi(tab);
        await this.loadAvailableCommands();
        this.renderActiveTabModelAndEffort();
        this.renderActiveTabRuntimeStatus();
      }
      await this.persistSessionTabs();

      new Notice(
        reloadedInProcess
          ? (isZh
              ? "✅ 已重新加载 Pi 扩展、技能、提示词及相关资源"
              : "✅ Reloaded Pi extensions, skills, prompts, and related resources")
          : (isZh
              ? "✅ 已重启 Pi 并恢复当前会话，资源已重新加载"
              : "✅ Restarted Pi, restored this session, and reloaded resources")
      );
    } catch (err) {
      const message = (err as Error).message;
      new Notice(`${isZh ? "重载扩展失败" : "Could not reload Pi resources"}: ${message}`);
      if (this.activeTab === tab) this.setStatus(`❌ ${message}`, "error");
    } finally {
      tab.reloadInFlight = false;
      this.scheduleTabTrim();
      if (this.activeTab === tab && tab.client?.isRunning()) {
        this.renderActiveTabRuntimeStatus();
      }
      this.updateButtons();
    }
  }

  private async exportSessionToVaultNote(): Promise<void> {
    const tab = this.activeTab;
    const client = tab?.client;
    if (!tab || !client || tab.changingSession) return;
    const seq = this.tabSwitchSeq;
    const language = this.plugin.settings.language;
    try {
      const isAgy = client.engine === "antigravity";
      const res = isAgy
        ? await (client as AgyAgentClient).getMessages({ limit: 0 })
        : await client.getMessages();
      if (!this.isCurrentTabClient(tab, client) || seq !== this.tabSwitchSeq || tab.changingSession) return;
      if (!res.success || !res.data) {
        new Notice(getPimateUiText(language, "exportMessagesFailed"));
        return;
      }
      const rawMessages = ((res.data as any).messages || []) as any[];
      if (rawMessages.length === 0) {
        new Notice(getPimateUiText(language, "exportNoMessages"));
        return;
      }

      const now = new Date();
      const dateStr = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
      const timeStr = now.toTimeString().slice(0, 8).replace(/:/g, "-");
      const fileName = `Pimate Export ${dateStr} ${timeStr}.md`;

      const assistantRole = client.engine === "dsh" ? "exportDshAssistantRole" :
        isAgy ? "exportAgyAssistantRole" : "exportAssistantRole";
      let mdContent = `# ${getPimateUiText(language, "exportTitle", { date: dateStr })}\n\n`;
      mdContent += `> ${getPimateUiText(language, "exportedAt", {
        time: now.toLocaleString(language === "zh" ? "zh-CN" : "en-US"),
      })}\n\n---\n\n`;

      for (const msg of rawMessages) {
        if (msg.role === "toolResult") {
          const toolText = typeof msg.content === "string"
            ? msg.content
            : Array.isArray(msg.content)
              ? msg.content
                  .filter((c: any) => c?.type === "text" && c.text)
                  .map((c: any) => c.text)
                  .join("\n")
              : "";
          const header = `> [!example]- ${getPimateUiText(language, "exportToolResult")}${msg.toolName ? ` \`${msg.toolName}\`` : ""}`;
          mdContent += toolText.trim()
            ? `${header}\n> ${toolText.trim().replace(/\n/g, "\n> ")}\n\n---\n\n`
            : `${header}\n\n---\n\n`;
          continue;
        }

        const roleStr = msg.role === "user"
          ? getPimateUiText(language, "exportUserRole")
          : msg.role === "assistant"
            ? getPimateUiText(language, assistantRole)
            : msg.role;
        mdContent += `### ${roleStr}\n\n`;
        if (typeof msg.content === "string") {
          mdContent += `${msg.content}\n\n`;
        } else if (Array.isArray(msg.content)) {
          for (const item of msg.content) {
            if (item.type === "text" && item.text) {
              mdContent += `${item.text}\n\n`;
            } else if (item.type === "thinking" && item.thinking) {
              mdContent += `> [!note] ${getPimateUiText(language, "exportThinking")}\n> ${item.thinking.replace(/\n/g, "\n> ")}\n\n`;
            } else if (item.type === "tool_call" || item.type === "toolCall") {
              mdContent += `> [!info] ${getPimateUiText(language, "exportToolCall")} \`${item.name}\`\n\n`;
            }
          }
        }
        mdContent += `---\n\n`;
      }

      const createdFile = await this.app.vault.create(fileName, mdContent);
      const leaf = this.app.workspace.getLeaf(true);
      await leaf.openFile(createdFile);
      new Notice(
        getPimateUiText(language, "exportNoteSuccess", { fileName })
      );
    } catch (err) {
      new Notice(
        getPimateUiText(language, "exportNoteFailure", {
          error: (err as Error).message,
        })
      );
    }
  }

  private async exportSessionHtml(): Promise<void> {
    if (!this.client) return;
    try {
      const result = await this.client.exportHtml();
      if (!result.success) {
        new Notice(result.error || "Export failed");
        return;
      }
      new Notice(`Exported: ${((result.data as any)?.path || "HTML file")}`);
    } catch (err) {
      new Notice(`Export failed: ${(err as Error).message}`);
    }
  }

  private async showResumeSelector(): Promise<void> {
    try {
      const tab = this.activeTab;
      const seq = this.tabSwitchSeq;
      const current = () => !this.viewClosed && tab === this.activeTab && this.tabSwitchSeq === seq;
      const isAgy = tab?.engine === "antigravity";
      const isDsh = tab?.engine === "dsh";
      const sessions = await this.listResumeSessionsForActiveEngine();
      if (!current()) return;
      if (sessions.length === 0) {
        new Notice("No previous sessions found");
        return;
      }
      new ResumeSessionSuggestModal(this.app, sessions, async (session) => {
        if (!current()) return;
        if (isAgy || isDsh) {
          await this.openResumeSession(session);
          return;
        }
        new ResumeActionModal(this.app, session, async (action) => {
          if (!current()) return;
          if (action === "open") await this.openResumeSession(session);
          if (action === "delete") await this.deleteResumeSession(session);
        }).open();
      }, isDsh ? "Resume which DSH session?" : isAgy ? "Resume which Antigravity conversation?" : "Resume which Pi session?").open();
    } catch (err) {
      new Notice(`Resume failed: ${(err as Error).message}`);
    }
  }

  private async listAgyHistoryBuckets(): Promise<AgyHistoryBuckets> {
    const workspacePath = this.getCurrentAgyWorkspacePath();
    const empty: AgyHistoryBuckets = { current: [], unassigned: [], all: [] };
    if (!workspacePath || this.viewClosed) return empty;

    const cached = this.agyHistoryCache;
    if (
      cached &&
      cached.workspacePath === workspacePath &&
      Date.now() - cached.createdAt < AGY_HISTORY_LIST_CACHE_MS
    ) {
      return cached.buckets;
    }

    if (this.agyHistoryLoad?.workspacePath === workspacePath) return this.agyHistoryLoad.task;
    const task = AgyUsageStore.readAll().then(usageSnapshots => {
      if (this.viewClosed || this.agyHistoryLoad?.task !== task ||
          this.getCurrentAgyWorkspacePath() !== workspacePath) return empty;
      return this.buildAgyHistoryBuckets(workspacePath, usageSnapshots);
    });
    this.agyHistoryLoad = { workspacePath, task };
    try {
      return await task;
    } finally {
      if (this.agyHistoryLoad?.task === task) this.agyHistoryLoad = undefined;
    }
  }

  private buildAgyHistoryBuckets(
    workspacePath: string,
    usageSnapshots: Awaited<ReturnType<typeof AgyUsageStore.readAll>>
  ): AgyHistoryBuckets {
    // AGY's metadata cache is global. Do the one synchronous scan once, then
    // classify it against Pimate's vault-owned index and usage journal.
    const summaries = AgyAgentClient.listConversations();
    const indexedEntries = Object.values(this.getAgyConversationIndex());
    const currentWorkspace = indexedEntries.filter(
      (entry) =>
        !!entry &&
        AgyAgentClient.normalizeWorkspacePath(entry.workspacePath) === workspacePath
    );
    const summaryById = new Map(
      summaries.map((summary) => [this.normalizeAgySessionTitleKey(summary.conversationId), summary])
    );
    // AGY may create the transcript immediately but update its global
    // conversation_metadata.json only later (or after the process exits). A
    // Pimate-owned index entry is enough to show that just-created session in
    // this Vault while AGY's cache catches up. The actual backing file check
    // prevents stale local index entries from becoming ghost history items.
    for (const entry of currentWorkspace) {
      if (!entry) continue;
      const id = entry.conversationId?.trim();
      if (!id) continue;
      const key = this.normalizeAgySessionTitleKey(id);
      if (summaryById.has(key) || !AgyAgentClient.conversationExists(id)) continue;
      const synthetic: AgyConversationSummary = {
        conversationId: id,
        title: entry.title?.trim() || "",
        preview: entry.preview?.trim() || "",
        mtime: Math.max(entry.updatedAt || 0, entry.createdAt || 0),
        stepCount: 1,
        workspaceUris: [],
      };
      summaries.push(synthetic);
      summaryById.set(key, synthetic);
    }
    const isExplicitlyForeign = (summary: AgyConversationSummary | undefined): boolean =>
      !!summary &&
      summary.workspaceUris.length > 0 &&
      !AgyAgentClient.belongsToWorkspace(summary, workspacePath);
    const currentIds = new Set<string>();
    let indexChanged = false;

    for (const entry of indexedEntries) {
      const id = entry?.conversationId?.trim();
      if (!id) continue;
      if (AgyAgentClient.normalizeWorkspacePath(entry.workspacePath) !== workspacePath) continue;
      const key = this.normalizeAgySessionTitleKey(id);
      if (this.getAgyConversationScopeOverride(id) === "unassigned") continue;
      const summary = summaryById.get(key);
      if (summary && !isExplicitlyForeign(summary)) currentIds.add(key);
    }

    // Migrate conversations that Pimate's existing usage journal can prove
    // were run from this vault. This recovers pre-index AGY sessions without
    // guessing about every global, unscoped AGY record.
    for (const snapshot of usageSnapshots) {
      const key = this.normalizeAgySessionTitleKey(snapshot.conversationId);
      const summary = summaryById.get(key);
      if (
        AgyAgentClient.normalizeWorkspacePath(snapshot.cwd) !== workspacePath ||
        !summary ||
        isExplicitlyForeign(summary)
      ) {
        continue;
      }
      if (this.getAgyConversationScopeOverride(snapshot.conversationId) === "unassigned") {
        continue;
      }
      currentIds.add(key);
      if (!this.isAgyConversationTrackedInCurrentVault(snapshot.conversationId, summary)) {
        indexChanged = this.upsertAgyConversationIndex(
          snapshot.conversationId,
          "usage",
          {},
          summary
        ) || indexChanged;
      }
    }

    for (const summary of summaries) {
      const key = this.normalizeAgySessionTitleKey(summary.conversationId);
      const scopeOverride = this.getAgyConversationScopeOverride(summary.conversationId);
      if (scopeOverride === "unassigned") continue;
      if (scopeOverride === "current") {
        if (isExplicitlyForeign(summary)) continue;
        currentIds.add(key);
        continue;
      }
      if (!AgyAgentClient.belongsToWorkspace(summary, workspacePath)) continue;
      currentIds.add(key);
      if (!this.isAgyConversationTrackedInCurrentVault(summary.conversationId, summary)) {
        indexChanged = this.upsertAgyConversationIndex(
          summary.conversationId,
          "provider",
          {},
          summary
        ) || indexChanged;
      }
    }

    const toItem = (
      summary: ReturnType<typeof AgyAgentClient.listConversations>[number],
      agyHistoryScope: ResumeSessionItem["agyHistoryScope"]
    ): ResumeSessionItem => {
      const indexed = this.getAgyConversationIndexEntry(summary.conversationId);
      const useIndexedMetadata =
        agyHistoryScope !== "other" &&
        !!indexed &&
        AgyAgentClient.normalizeWorkspacePath(indexed.workspacePath) === workspacePath;
      const customTitle = useIndexedMetadata
        ? this.getAgySessionTitle(summary.conversationId)
        : undefined;
      return {
        path: "",
        label:
          customTitle ||
          (useIndexedMetadata ? indexed?.title : undefined) ||
          summary.title ||
          (summary.preview
            ? summary.preview.slice(0, 24)
            : summary.conversationId.slice(0, 12)),
        mtime: Math.max(summary.mtime, useIndexedMetadata ? indexed?.updatedAt || 0 : 0),
        preview: useIndexedMetadata ? indexed?.preview || summary.preview : summary.preview,
        engine: "antigravity",
        conversationId: summary.conversationId,
        agyHistoryScope,
      };
    };

    const current: ResumeSessionItem[] = [];
    const unassigned: ResumeSessionItem[] = [];
    const all: ResumeSessionItem[] = [];
    for (const summary of summaries) {
      const indexed = this.getAgyConversationIndexEntry(summary.conversationId);
      if (indexed?.internal || indexed?.source === "title") {
        // The reusable AGY title session is a real native conversation, but it
        // is implementation detail rather than user history.
        continue;
      }
      const key = this.normalizeAgySessionTitleKey(summary.conversationId);
      // Metadata can gain a workspace after the user classified an unscoped
      // conversation. Never let a stale override undo the ownership check.
      const scope = isExplicitlyForeign(summary) ? "other"
        : currentIds.has(key) ? "current"
        : !summary.workspaceUris.length || this.getAgyConversationScopeOverride(key) === "unassigned"
          ? "unassigned" : "other";
      const item = toItem(summary, scope);
      all.push(item);
      if (scope === "current") current.push(item);
      if (scope === "unassigned") unassigned.push(item);
    }

    const sortNewest = (items: ResumeSessionItem[]) =>
      items.sort((a, b) => b.mtime - a.mtime);
    const buckets: AgyHistoryBuckets = {
      current: sortNewest(current),
      unassigned: sortNewest(unassigned),
      all: sortNewest(all),
    };
    this.agyHistoryCache = {
      workspacePath,
      createdAt: Date.now(),
      buckets,
    };
    if (indexChanged) this.runAsync(() => this.plugin.saveSettings());
    return buckets;
  }

  private async listResumeSessionsForActiveEngine(): Promise<ResumeSessionItem[]> {
    if (this.activeTab?.engine === "antigravity") {
      return (await this.listAgyHistoryBuckets()).current;
    }
    if (this.activeTab?.engine === "dsh") {
      const client = this.activeTab.client;
      if (!(client instanceof DshAgentClient) || !client.isRunning()) return [];
      return (await client.listNativeSessions()).map(({ sessionId: conversationId, title, updatedAt }) => ({
        path: `dsh:${conversationId}`, engine: "dsh", conversationId, mtime: updatedAt ?? 0,
        label: this.getSessionTitle(`dsh:${conversationId}`) || title || `DSH · ${conversationId.slice(0, 8)}`,
      }));
    }

    const directory = this.getSessionDirectory();
    return directory ? this.listResumeSessions(directory) : [];
  }

  private async openResumeSession(session: ResumeSessionItem): Promise<void> {
    if (session.engine === "antigravity" && session.conversationId &&
      this.deletingAgyConversations?.has(session.conversationId.toLowerCase())) {
      new Notice(this.plugin.settings.language === "zh" ? "此会话正在删除" : "This conversation is being deleted");
      return;
    }
    const active = this.activeTab;
    if (!active || this.viewClosed || active.changingSession) return;
    const transition = active.engineSwitch;
    if (transition) {
      const switchSeq = this.tabSwitchSeq;
      const client = await transition.ready;
      if (this.viewClosed || this.activeTab !== active || this.tabSwitchSeq !== switchSeq ||
        !client || active?.client !== client) return;
    }
    if (this.tabStarts.has(active)) {
      const seq = this.tabSwitchSeq;
      await this.tabStarts.get(active)?.catch(() => undefined);
      if (this.viewClosed || this.activeTab !== active || this.tabSwitchSeq !== seq) return;
    }
    const engine = session.engine === "dsh" ? "dsh"
      : session.engine === "antigravity" || session.conversationId ? "antigravity" : "pi";
    const sessionKey = engine === "pi" ? session.path?.toLowerCase() : session.conversationId;
    if (sessionKey) {
      const pending = [...this.closingTabClients].filter(([client, entry]) =>
        client.engine === engine && entry.sessionKey === sessionKey
      );
      if (pending.length) {
        const switchSeq = this.tabSwitchSeq;
        await Promise.all(pending.map(([, entry]) => entry.cleanup));
        if (this.viewClosed || this.tabSwitchSeq !== switchSeq) return;
        if (pending.some(([client]) => this.closingTabClients.has(client))) {
          new Notice(this.plugin.settings.language === "zh"
            ? "原会话客户端仍未退出，请关闭并重新打开 Pimate 面板后再试。"
            : "The previous session client is still open. Reopen the Pimate panel and try again.");
          return;
        }
      }
    }
    if (this.activeTab !== active || !sessionKey || this.viewClosed) return;
    if (engine === "pi" && this.deletingPiSessions.has(sessionKey)) return;
    if (engine === "antigravity" && this.deletingAgyConversations?.has(sessionKey.toLowerCase())) return;
    if (engine === "antigravity") {
      await this.openAgyResumeSession(session);
      return;
    }
    if (engine !== (active.engine ?? "pi")) return;
    if (engine === "pi" && !this.isSessionFileInCurrentWorkspace(session.path, true)) {
      new Notice(this.plugin.settings.language === "zh"
        ? "Pi 会话文件不存在或属于其他工作区。" : "This Pi session is missing or belongs to another workspace.");
      return;
    }
    await this.resumeTabSession(active, session, sessionKey);
  }

  private async openAgyResumeSession(session: ResumeSessionItem): Promise<void> {
    const active = this.activeTab;
    const conversationId = session.conversationId?.trim();
    const isZh = this.plugin.settings.language === "zh";
    if (!active || !conversationId || active.engine !== "antigravity") return;
    if (!AgyAgentClient.conversationExists(conversationId)) {
      new Notice(isZh ? "AGY 历史会话不存在或已被删除" : "Antigravity conversation was not found");
      return;
    }
    if (this.getAgyConversationWorkspaceStatus(conversationId) === "foreign") {
      new Notice(isZh ? "该 AGY 会话属于其他工作区，不能载入当前 Vault"
        : "This Antigravity conversation belongs to another workspace and cannot be loaded here");
      return;
    }
    await this.resumeTabSession(active, session, conversationId);
  }

  /** Invalidate outstanding history, state and fork reads before a native rebind. */
  private beginSessionChange(tab: ChatTab): boolean {
    if (this.viewClosed || tab !== this.activeTab) return false;
    if (tab.changingSession || tab.engineSwitch || tab.isStreaming || tab.isCompacting ||
        tab.reloadInFlight || tab.attachmentReads || tab.savingImages || tab.queueCount ||
        tab.pendingUIRequests?.length || tab.abortInFlight || tab.hardSteerInFlight) {
      new Notice(this.plugin.settings.language === "zh"
        ? "请等待当前会话任务完成后再切换。" : "Wait for the current session's work to finish.");
      return false;
    }
    tab.changingSession = true;
    tab.syncSeq = (tab.syncSeq ?? 0) + 1;
    tab.statsSeq = (tab.statsSeq ?? 0) + 1;
    ++this.tabSwitchSeq;
    ++this.historyLoadSeq;
    ++this.forkScopeVersion;
    this.closeModelPopup();
    this.closeEffortPopup();
    this.setStatus(this.plugin.settings.language === "zh" ? "正在切换会话…" : "Switching sessions…", "thinking");
    return true;
  }

  private clearPreviousSessionState(tab: ChatTab): void {
    this.cancelAutoTitle(tab);
    tab.piHasMessages = undefined;
    tab.pendingManualTitle = undefined;
    tab.pendingUserImages = [];
    tab.requiresBranchHistoryRpc = false;
    tab.historySnapshot = undefined;
    tab.piFailure = undefined;
    tab.piCancelled = false;
    tab.activityNotice = undefined;
    tab.smartReviewContinues = 0;
    tab.smartReviewOriginalGoal = null;
    tab.reviewGeneration = (tab.reviewGeneration ?? 0) + 1;
    tab.syncSeq = (tab.syncSeq ?? 0) + 1;
    tab.statsSeq = (tab.statsSeq ?? 0) + 1;
    tab.speedStartedAt = tab.speedHideAt = tab.lastSpeedTps = null;
    tab.speedWaiting = false;
    tab.speedEstimatedTokens = 0;
  }

  private async finishSessionChange(tab: ChatTab): Promise<void> {
    tab.changingSession = false;
    tab.restoringKey = undefined;
    if (this.viewClosed || !this.tabs.includes(tab)) return;
    this.scheduleTabTrim();
    this.renderTabs();
    // A successful native switch is authoritative, even if its tab is now in
    // the background. Only the still-visible tab can replace the shared DOM.
    const refresh = this.activeTab === tab ? this.switchToTab(tab.id, tab.client ?? undefined) : undefined;
    await Promise.all([this.persistSessionTabs(), refresh]);
  }

  private async resumeTabSession(tab: ChatTab, session: ResumeSessionItem, key: string): Promise<void> {
    const engine = tab.engine ?? "pi";
    const zh = this.plugin.settings.language === "zh";
    const existing = this.tabs.find(item => (item.engine ?? "pi") === engine &&
      (engine === "pi" ? item.sessionFile?.toLowerCase() : item.sessionId) === key);
    if (existing) {
      await this.switchToTab(existing.id);
      return;
    }
    if (tab.sendsInFlight || this.tabs.some(item => item.engine === tab.engine && item.restoringKey === key)) {
      new Notice(zh ? "会话仍在处理中，请稍后重试。" : "A session operation is in progress. Try again shortly.");
      return;
    }
    if (!this.beginSessionChange(tab)) return;
    tab.restoringKey = key;
    const client = tab.client;
    try {
      if (client?.isRunning()) {
        // Keep the previous binding until the engine confirms the change. A
        // failed switch must never persist a preview as the real session.
        const limit = this.plugin.settings.maxHistoryDisplay;
        const preview = engine === "antigravity" ? AgyAgentClient.readTranscriptSnapshot(key, limit > 0 ? limit : 0)
          : engine === "pi" ? this.readLastMessagesFromFile(session.path, limit > 0 ? limit : 100) : null;
        if (preview?.messages.length) {
          this.resetTabTranscriptView();
          this.renderHistoryMessages(preview.messages);
          this.scrollToBottom(true, true);
        }
        const result = engine === "antigravity"
          ? await (client as AgyAgentClient).switchSession(key, { modelId: tab.modelId, effort: tab.thinkingLevel })
          : await client.switchSession(engine === "pi" ? session.path : key);
        if (this.viewClosed || tab.client !== client || !this.tabs.includes(tab)) return;
        if (!result.success || (result.data as any)?.cancelled) {
          new Notice(result.error || (zh ? "切换历史会话失败" : "Failed to switch session"));
          return;
        }
      } else if (client) {
        this.detachTabClient(tab, false);
      }

      this.clearPreviousSessionState(tab);
      tab.sessionFile = engine === "pi" ? session.path : undefined;
      tab.sessionId = engine === "pi" ? undefined : key;
      tab.label = session.label;
      tab.restored = true;
      if (tab.client) await this.applyTabRuntimePreferences(tab);
      if (engine === "antigravity" && tab.sessionId === key && !this.viewClosed && this.tabs.includes(tab)) {
        await this.recordAgyConversationResume(key, session.preview);
      }
    } catch (err) {
      if (!this.viewClosed && this.tabs.includes(tab)) {
        new Notice((zh ? "恢复会话时出错：" : "Session restore error: ") + (err as Error).message);
      }
    } finally {
      await this.finishSessionChange(tab);
    }
  }

  private listenOutsidePopup(anchor: HTMLElement, popup: HTMLElement, close: () => void): () => void {
    // A pop-out window can lose focus before its popup closes.
    const doc = anchor.ownerDocument;
    const outside = (e: PointerEvent) => {
      if (!popup.contains(e.target as Node) && !anchor.contains(e.target as Node)) close();
    };
    doc.addEventListener("pointerdown", outside);
    return () => doc.removeEventListener("pointerdown", outside);
  }

  private async queryPiRecoveryModels(piPath: string) {
    const adapter = this.app.vault.adapter;
    const probe = new PiAgentClient({
      piPath,
      cwd: adapter instanceof FileSystemAdapter ? adapter.getBasePath() : undefined,
      noSession: true,
      noExtensions: true,
    });
    try {
      await probe.start();
      return await probe.getAvailableModels(5_000);
    } finally {
      await probe.destroy();
    }
  }

  private async toggleModelPopup(anchorEl: HTMLElement): Promise<void> {
    if (this.modelPopupEl) {
      this.closeModelPopup();
      return;
    }
    this.closeEffortPopup();

    const client = this.client;
    const tab = this.activeTab;
    const currentEngine = tab?.engine || this.plugin.settings.defaultEngine || "pi";
    const cache = this.getModelsCacheForEngine(currentEngine);
    const agyPath = this.plugin.settings.agyPath;
    const piPath = this.plugin.settings.piPath;
    const piRecovery = currentEngine === "pi" && !client?.isRunning();
    // Query the catalog without passing the failed tab's provider or model.
    const fetchModels = piRecovery
      ? () => this.queryPiRecoveryModels(piPath)
      : client ? () => client.getAvailableModels()
      : currentEngine === "antigravity"
        ? async () => {
            const models = await AgyAgentClient.getAvailableModels(agyPath);
            return models.length > 0
              ? { success: true, data: { models } }
              : { success: false, error: "Unable to query available Antigravity models" };
          }
        : null;
    if (!fetchModels && (!cache || cache.length === 0)) return;

    const request = ++this.modelPopupSeq;
    const isCurrent = () => !this.viewClosed && request === this.modelPopupSeq
      && this.activeTab === tab && anchorEl.isConnected
      && (tab?.engine || this.plugin.settings.defaultEngine || "pi") === currentEngine
      // AGY queries the CLI catalog independently of its conversation client.
      && (piRecovery ? this.plugin.settings.piPath === piPath
        : currentEngine === "antigravity" ? this.plugin.settings.agyPath === agyPath : this.client === client);
    const isZh = this.plugin.settings.language === "zh";

    // 1. 如果有缓存，立即瞬间弹出渲染，实现“零延迟秒开”！
    if (cache && cache.length > 0) {
      this.renderModelPopup(anchorEl, cache);
      // 同时在后台静默抓取最新模型列表并更新缓存
      if (fetchModels) {
        fetchModels().then(result => {
          if (!isCurrent()) return;
          if (result.success && result.data) {
            const models = ((result.data as any).models || []) as PiModel[];
            if (models.length > 0) {
              this.setModelsCacheForEngine(currentEngine, models);
            }
          }
        }).catch(err => {
          console.warn("[pi-agent] Background model update failed:", err);
        });
      }
      return;
    }

    if (!fetchModels) return;

    // 2. 如果无缓存，先画一个 Loading 占位层，决不让界面卡死无响应
    const parent = anchorEl.parentElement;
    let loadingPopup: HTMLElement | undefined;
    if (parent) {
      loadingPopup = parent.createDiv({ cls: "pi-agent-model-popup" });
      this.modelPopupEl = loadingPopup;
      const loadingEl = loadingPopup.createDiv("pi-agent-model-popup-group-title");
      loadingEl.setText(isZh ? "正在加载模型列表..." : "Loading models...");
      
      // 注册关闭事件，使得即使在 Loading 期间，用户点击别处也能随时关闭它！
      this.modelPopupCleanup = this.listenOutsidePopup(anchorEl, this.modelPopupEl, () => this.closeModelPopup());
    }

    try {
      const result = await fetchModels();
      if (!isCurrent()) return;
      if (!result.success || !result.data) {
        new Notice(isZh ? "加载模型列表失败，请重试。" : "Could not load the model list. Please try again.");
        return;
      }

      const models = ((result.data as any).models || []) as PiModel[];
      if (models.length === 0) {
        new Notice(isZh ? "没有可用的模型" : "No models available");
        return;
      }

      this.setModelsCacheForEngine(currentEngine, models);
      // 关闭 Loading 骨架，渲染正式菜单
      this.closeModelPopup();
      this.renderModelPopup(anchorEl, models);
    } catch (err) {
      if (!isCurrent()) return;
      new Notice(isZh ? `获取模型失败: ${(err as Error).message}` : `Failed to load models: ${(err as Error).message}`);
    } finally {
      if (loadingPopup && this.modelPopupEl === loadingPopup) this.closeModelPopup();
    }
  }

  private closeModelPopup(): void {
    ++this.modelPopupSeq;
    if (this.modelPopupEl) {
      this.modelPopupEl.remove();
      this.modelPopupEl = null;
    }
    this.modelPopupCleanup?.();
    this.modelPopupCleanup = undefined;
  }

  private renderModelPopup(anchorEl: HTMLElement, models: PiModel[]): void {
    const parent = anchorEl.parentElement;
    if (!parent) return;

    const isZh = this.plugin.settings.language === "zh";

    this.modelPopupEl = parent.createDiv({ cls: "pi-agent-model-popup" });
    
    const groups = new Map<string, PiModel[]>();
    for (const model of models) {
      let groupName = model.provider.toUpperCase();
      if (groupName === "ANTHROPIC" || groupName === "CLAUDE") {
        groupName = "CLAUDE";
      }
      if (!groups.has(groupName)) {
        groups.set(groupName, []);
      }
      groups.get(groupName)!.push(model);
    }

    const isAgy = (this.activeTab?.engine || this.plugin.settings.defaultEngine) === "antigravity";
    const currentProvider = this.activeTab?.modelProvider || (isAgy ? "antigravity" : this.plugin.settings.provider) || "";
    const currentModelId = this.activeTab?.modelId || (isAgy ? (this.plugin.settings.agyModel || DEFAULT_AGY_MODEL_ID) : this.plugin.settings.modelId) || "";
    const currentEffort = this.activeTab?.thinkingLevel ?? (isAgy ? (this.plugin.settings.agyEffort || "high") : (this.plugin.settings.thinkingLevel ?? ""));

    if (isAgy) {
      const families = groupAgyModelsByFamily(models);
      const currentBaseId = parseAgyModelEffortSuffix(currentModelId)?.baseId || currentModelId;
      const titleEl = this.modelPopupEl.createDiv("pi-agent-model-popup-group-title");
      titleEl.setText("ANTIGRAVITY");

      for (const family of families) {
        const isCurrent =
          currentModelId === family.defaultModelId ||
          currentBaseId === family.baseId;
        const itemEl = this.modelPopupEl.createDiv({
          cls: `pi-agent-model-popup-item ${isCurrent ? "is-active" : ""}`
        });

        const iconEl = itemEl.createDiv("pi-agent-model-popup-item-icon");
        setIcon(iconEl, this.getProviderIconName("antigravity", family.defaultModelId));

        itemEl.createSpan({ text: family.name, cls: "pi-agent-model-popup-item-name" });

        itemEl.onclick = (e) => {
          e.stopPropagation();
          const targetModelId = resolveAgyFamilyVariant(family, currentEffort);
          this.closeModelPopup();
          this.runAsync(async () => {
            await this.updateActiveTabModel("antigravity", targetModelId);
            new Notice(isZh ? `模型已切换为 ${family.name}` : `Model set to ${family.name}`);
          });
        };
      }
    } else {
      for (const [groupName, groupModels] of groups.entries()) {
        const titleEl = this.modelPopupEl.createDiv("pi-agent-model-popup-group-title");
        titleEl.setText(groupName);

        for (const model of groupModels) {
          const isCurrent = currentModelId === model.id && (!currentProvider || currentProvider === model.provider);
          const itemEl = this.modelPopupEl.createDiv({
            cls: `pi-agent-model-popup-item ${isCurrent ? "is-active" : ""}`
          });

          const iconEl = itemEl.createDiv("pi-agent-model-popup-item-icon");
          setIcon(iconEl, this.getProviderIconName(model.provider, model.id));

          const shortName = model.name || this.getModelShortName(model.id);
          itemEl.createSpan({ text: shortName, cls: "pi-agent-model-popup-item-name" });

          itemEl.onclick = (e) => {
            e.stopPropagation();
            this.closeModelPopup();
            this.runAsync(async () => {
              await this.updateActiveTabModel(model.provider, model.id);
              new Notice(isZh ? `模型已切换为 ${shortName}` : `Model set to ${shortName}`);
            });
          };
        }
      }
    }

    this.modelPopupCleanup = this.listenOutsidePopup(anchorEl, this.modelPopupEl, () => this.closeModelPopup());
  }

  private async toggleEffortPopup(anchorEl: HTMLElement): Promise<void> {
    if (this.effortPopupEl || this.effortPopupPending) {
      this.closeEffortPopup();
      return;
    }
    this.closeModelPopup();

    // Pull latest Pi/AGY state so the popup renders against current model
    // metadata (reasoning / thinkingLevelMap) instead of stale local data.
    const tab = this.activeTab;
    const client = tab?.client;
    const currentEngine = tab?.engine || this.plugin.settings.defaultEngine || "pi";
    const isAgy = currentEngine === "antigravity";
    const agyPath = this.plugin.settings.agyPath;
    const request = ++this.effortPopupSeq;
    const isCurrent = () =>
      !this.viewClosed &&
      request === this.effortPopupSeq &&
      this.activeTab === tab &&
      anchorEl.isConnected &&
      (tab?.engine || this.plugin.settings.defaultEngine || "pi") === currentEngine &&
      (isAgy ? this.plugin.settings.agyPath === agyPath : tab?.client === client);

    this.effortPopupPending = true;
    let loadingPopup: HTMLElement | undefined;
    try {
      if (isAgy && (!this.agyModelsCache || this.agyModelsCache.length === 0)) {
        const parent = anchorEl.parentElement;
        if (parent) {
          const isZh = this.plugin.settings.language === "zh";
          loadingPopup = parent.createDiv({ cls: "pi-agent-model-popup" });
          this.effortPopupEl = loadingPopup;
          const loadingEl = loadingPopup.createDiv("pi-agent-model-popup-group-title");
          loadingEl.setText(isZh ? "正在加载思考强度..." : "Loading effort options...");
          this.effortPopupCleanup = this.listenOutsidePopup(anchorEl, this.effortPopupEl, () => this.closeEffortPopup());
        }
        const models = await AgyAgentClient.getAvailableModels(agyPath);
        if (!isCurrent()) return;
        if (models.length > 0) {
          this.setModelsCacheForEngine("antigravity", models);
        }
      }
      if (tab?.client) await this.syncTabStateFromPi(tab);
      if (tab && isAgy) {
        const activeModelId = tab.modelId || this.plugin.settings.agyModel || DEFAULT_AGY_MODEL_ID;
        tab.piModelMeta = buildAgyModelMeta(activeModelId, this.agyModelsCache);
      }
      if (!isCurrent()) return;
      if (loadingPopup && this.effortPopupEl === loadingPopup) {
        loadingPopup.remove();
        this.effortPopupEl = null;
        this.effortPopupCleanup?.();
        this.effortPopupCleanup = undefined;
      }
      this.renderEffortPopup(anchorEl);
    } finally {
      if (loadingPopup && this.effortPopupEl === loadingPopup) this.closeEffortPopup();
      if (request === this.effortPopupSeq) this.effortPopupPending = false;
    }
  }

  private closeEffortPopup(): void {
    ++this.effortPopupSeq;
    this.effortPopupPending = false;
    if (this.effortPopupEl) {
      this.effortPopupEl.remove();
      this.effortPopupEl = null;
    }
    this.effortPopupCleanup?.();
    this.effortPopupCleanup = undefined;
  }

  // ─── Thinking level options derivation ────────────────────────────────────
  //
  // Pi advertises per-model thinking-level availability via
  // `model.thinkingLevelMap`. We render the popup from that map's keys:
  //   - `reasoning !== true`  → no clickable options, informational row.
  //   - `thinkingLevelMap`    → only the keys Pi declared.
  //   - reasoning without map → safe fallback: show current Pi level as a
  //     read-only note (we do NOT invent a static list, because we have
  //     no authoritative source for what the model supports).

  private getStaticLevelDescription(
    id: string,
    isZh: boolean
  ): { name: string; desc: string } {
    const known: Record<string, { name: string; zh: string; en: string }> = {
      off: { name: "off", zh: "关闭", en: "Reasoning Off" },
      minimal: { name: "minimal", zh: "最低", en: "Minimal Reasoning" },
      low: { name: "low", zh: "较低", en: "Low Reasoning" },
      medium: { name: "medium", zh: "中等", en: "Medium Reasoning" },
      high: { name: "high", zh: "较高", en: "High Reasoning" },
      xhigh: { name: "xhigh", zh: "极高", en: "X-High Reasoning" },
      max: { name: "max", zh: "极限", en: "Max Reasoning" },
    };
    const entry = known[id];
    if (entry) return { name: entry.name, desc: isZh ? entry.zh : entry.en };
    return {
      name: id,
      desc: isZh ? "当前 Pi 模型声明的档位" : "Declared by current Pi model",
    };
  }

  private buildThinkingLevelOptions(tab: ChatTab | null | undefined): {
    options: { id: string; name: string; desc: string }[];
    note?: string;
  } {
    const isZh = this.plugin.settings.language === "zh";
    if (tab?.engine === "dsh") {
      return {
        options: Object.entries(tab.piModelMeta?.thinkingLevelMap ?? {}).flatMap(([id, label]) =>
          typeof label === "string" ? [{ id, name: label, desc: "" }] : []),
        note: isZh ? "当前 DSH 模型未提供思考强度选项" : "This DSH model does not expose reasoning options",
      };
    }
    const isAgy = (tab?.engine || this.plugin.settings.defaultEngine) === "antigravity";
    const meta =
      tab?.piModelMeta ||
      (isAgy
        ? buildAgyModelMeta(
            tab?.modelId || this.plugin.settings.agyModel || DEFAULT_AGY_MODEL_ID,
            this.agyModelsCache
          )
        : undefined);

    if (!meta) {
      return {
        options: [],
        note: isZh
          ? "等待 Pi 返回当前模型能力"
          : "Awaiting Pi model capabilities",
      };
    }

    if (meta.reasoning !== true) {
      if (isAgy && isAgyFixedEffortModel(meta.id)) {
        return {
          options: [],
          note: isZh
            ? "当前模型在 AGY CLI 中使用固定推理预算，无需手动调节档位"
            : "This model uses a fixed reasoning budget in AGY CLI (not adjustable)",
        };
      }
      return {
        options: [],
        note: isZh
          ? "当前模型不支持可配置推理"
          : "Current model does not expose configurable reasoning",
      };
    }

    // Pi's thinkingLevelMap is an override/extension map, not a complete
    // availability list. Reasoning models support the base levels; map keys
    // add higher/provider-specific levels (e.g. xhigh/max) or remove a level
    // when explicitly mapped to null.
    const orderedKnownLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
    const ids = new Set<string>(["off", "minimal", "low", "medium", "high"]);
    const map = meta.thinkingLevelMap;
    if (map && typeof map === "object" && !Array.isArray(map)) {
      for (const [id, mapped] of Object.entries(map as Record<string, unknown>)) {
        if (mapped === null) {
          ids.delete(id);
        } else {
          ids.add(id);
        }
      }
    }

    const ordered = [
      ...orderedKnownLevels.filter((id) => ids.has(id)),
      ...Array.from(ids).filter((id) => !orderedKnownLevels.includes(id)),
    ];

    return {
      options: ordered.map((id) => ({
        id,
        ...this.getStaticLevelDescription(id, isZh),
      })),
    };
  }

  private renderEffortPopup(anchorEl: HTMLElement): void {
    const parent = anchorEl.parentElement;
    if (!parent) return;

    const isZh = this.plugin.settings.language === "zh";
    const tab = this.activeTab;
    const isAgy = (tab?.engine || this.plugin.settings.defaultEngine) === "antigravity";
    const activeModelId =
      tab?.modelId ||
      tab?.piModelMeta?.id ||
      (isAgy ? (this.plugin.settings.agyModel || DEFAULT_AGY_MODEL_ID) : "");

    if (isAgy && activeModelId && isAgyFixedEffortModel(activeModelId)) {
      this.renderAgyOrchestratorPopup(anchorEl, parent, activeModelId, isZh);
      return;
    }

    const { options, note } = this.buildThinkingLevelOptions(tab);

    this.effortPopupEl = parent.createDiv({ cls: "pi-agent-effort-popup" });

    const currentLevel = tab?.thinkingLevel ?? "";
    const renderItem = (
      id: string,
      name: string,
      desc: string,
      onClick?: () => void | Promise<void>
    ) => {
      const isCurrent = currentLevel === id;
      const itemEl = this.effortPopupEl!.createDiv({
        cls: `pi-agent-effort-popup-item ${isCurrent ? "is-active" : ""}`,
      });

      const leftEl = itemEl.createSpan({ cls: "pi-agent-effort-popup-left" });
      const checkEl = leftEl.createSpan({ cls: "pi-agent-effort-popup-item-check" });
      checkEl.setText("✓");

      leftEl.createSpan({ text: name, cls: "pi-agent-effort-popup-item-name" });
      itemEl.createSpan({ text: desc, cls: "pi-agent-effort-popup-item-desc" });

      if (onClick) {
        itemEl.onclick = (e) => {
          e.stopPropagation();
          this.runAsync(async () => {
            await onClick();
            new Notice(isZh ? `思考强度已设为 ${name}` : `Thinking level set to ${name}`);
            this.closeEffortPopup();
          });
        };
      } else {
        itemEl.addClass("is-disabled");
      }
    };

    if (options.length === 0) {
      // Informational / safe-fallback row. Do not expose a clickable level
      // when Pi has not declared any supported option for this model.
      const noteEl = this.effortPopupEl.createDiv({
        cls: "pi-agent-effort-popup-note",
      });
      noteEl.setText(note ?? "");
    } else {
      for (const option of options) {
        renderItem(option.id, option.name, option.desc, async () => {
          await this.updateActiveTabThinkingLevel(option.id);
        });
      }
    }

    this.effortPopupCleanup = this.listenOutsidePopup(anchorEl, this.effortPopupEl, () => this.closeEffortPopup());
  }

  private renderAgyOrchestratorPopup(
    anchorEl: HTMLElement,
    parent: HTMLElement,
    orchestratorModelId: string,
    isZh: boolean
  ): void {
    const popupEl = parent.createDiv({ cls: "pi-agent-effort-popup pi-agent-orch-popup" });
    this.effortPopupEl = popupEl;

    const renderContents = () => {
      if (this.effortPopupEl !== popupEl) return;
      popupEl.empty();

      const tab = this.activeTab;
      const config = this.getEffectiveAgyOrchestratorConfig(tab);
      const cachedModels = this.agyModelsCache;
      const plannerFamily = resolveAgyOrchestratorPlannerFamily(orchestratorModelId, cachedModels);
      const execFamilies = getAgyOrchestratorExecutorFamilies(cachedModels);
      const cliDefaults = readAgyCliOrchestratorDefaults();

      const rerenderAfterUpdate = (nextConfig: AgyOrchestratorConfig) => {
        this.runAsync(async () => {
          await this.updateActiveTabAgyOrchestratorConfig(nextConfig);
          renderContents();
        });
      };

      // Section 1: Planner Effort
      const plannerSection = popupEl.createDiv({ cls: "pi-agent-orch-section" });
      const plannerTitleRow = plannerSection.createDiv({ cls: "pi-agent-orch-title-row" });
      const plannerTitle = plannerFamily
        ? (isZh ? `规划器 · ${plannerFamily.name}` : `Planner · ${plannerFamily.name}`)
        : (isZh ? "规划器思考强度" : "Planner Effort");
      plannerTitleRow.createDiv({ text: plannerTitle, cls: "pi-agent-orch-title" });
      if (cliDefaults.planner) {
        const parenMatch = cliDefaults.planner.match(/\(([^)]+)\)/);
        const plannerHint = parenMatch ? parenMatch[1].trim() : cliDefaults.planner;
        plannerTitleRow.createDiv({
          text: `CLI: ${plannerHint}`,
          cls: "pi-agent-orch-title-hint",
        });
      }
      const plannerChips = plannerSection.createDiv({ cls: "pi-agent-orch-chips" });

      const addPlannerChip = (label: string, effortVal: string) => {
        const isActive = (config.plannerEffort || "") === effortVal;
        const chip = plannerChips.createEl("button", {
          type: "button",
          text: label,
          cls: `pi-agent-orch-chip ${isActive ? "is-active" : ""}`,
        });
        chip.onclick = (e) => {
          e.stopPropagation();
          rerenderAfterUpdate({
            ...config,
            plannerEffort: effortVal || undefined,
          });
        };
      };

      addPlannerChip(isZh ? "默认" : "Default", "");
      if (plannerFamily) {
        for (const level of plannerFamily.levels) {
          addPlannerChip(this.getThinkingLevelLabel(level), level);
        }
      } else if (!cachedModels?.length) {
        plannerSection.createDiv({
          text: isZh ? "正在读取模型目录…" : "Loading model catalog…",
          cls: "pi-agent-effort-popup-note",
        });
      }

      // Section 2: Executor Model
      popupEl.createDiv({ cls: "pi-agent-orch-divider" });
      const execSection = popupEl.createDiv({ cls: "pi-agent-orch-section" });
      execSection.createDiv({
        text: isZh ? "执行器模型 (Executor)" : "Executor Model",
        cls: "pi-agent-orch-title",
      });
      const execList = execSection.createDiv({ cls: "pi-agent-orch-list" });

      const addExecItem = (label: string, baseId: string, iconModelId?: string) => {
        const isActive = (config.executorModel || "") === baseId;
        const item = execList.createDiv({
          cls: `pi-agent-orch-item ${isActive ? "is-active" : ""}`,
        });
        const iconEl = item.createSpan({ cls: "pi-agent-orch-item-icon" });
        if (iconModelId) {
          setIcon(iconEl, this.getProviderIconName("antigravity", iconModelId));
        } else {
          setIcon(iconEl, "sliders-horizontal");
        }
        item.createSpan({ text: label, cls: "pi-agent-orch-item-name" });
        item.createSpan({ text: "✓", cls: "pi-agent-orch-item-check" });
        item.onclick = (e) => {
          e.stopPropagation();
          if (!baseId) {
            rerenderAfterUpdate({
              plannerEffort: config.plannerEffort,
              executorModel: undefined,
              executorEffort: undefined,
            });
            return;
          }
          const targetFam = execFamilies.find((f) => f.baseId === baseId);
          const nextEffort =
            config.executorEffort && targetFam?.levels.includes(config.executorEffort as any)
              ? config.executorEffort
              : undefined;
          rerenderAfterUpdate({
            ...config,
            executorModel: baseId,
            executorEffort: nextEffort,
          });
        };
      };

      const defaultExecLabel = cliDefaults.executor
        ? (isZh ? `CLI 默认 · ${cliDefaults.executor}` : `CLI default · ${cliDefaults.executor}`)
        : (isZh ? "CLI 默认（跟随系统）" : "CLI default (auto)");
      addExecItem(defaultExecLabel, "");
      for (const fam of execFamilies) {
        addExecItem(fam.name, fam.baseId, fam.defaultModelId);
      }

      // Section 3: Executor Effort (when an executor is chosen)
      const activeExecFamily = config.executorModel
        ? execFamilies.find(
            (f) =>
              f.baseId === config.executorModel ||
              f.defaultModelId === config.executorModel
          )
        : undefined;
      if (activeExecFamily && activeExecFamily.levels.length > 0) {
        popupEl.createDiv({ cls: "pi-agent-orch-divider" });
        const execEffortSection = popupEl.createDiv({ cls: "pi-agent-orch-section" });
        execEffortSection.createDiv({
          text: isZh ? "执行器思考强度" : "Executor Effort",
          cls: "pi-agent-orch-title",
        });
        const execEffortChips = execEffortSection.createDiv({ cls: "pi-agent-orch-chips" });

        const addExecEffortChip = (label: string, effortVal: string) => {
          const isActive = (config.executorEffort || "") === effortVal;
          const chip = execEffortChips.createEl("button", {
            type: "button",
            text: label,
            cls: `pi-agent-orch-chip ${isActive ? "is-active" : ""}`,
          });
          chip.onclick = (e) => {
            e.stopPropagation();
            rerenderAfterUpdate({
              ...config,
              executorEffort: effortVal || undefined,
            });
          };
        };

        addExecEffortChip(isZh ? "默认" : "Default", "");
        for (const level of activeExecFamily.levels) {
          addExecEffortChip(this.getThinkingLevelLabel(level), level);
        }
      }

      popupEl.createDiv({
        text: isZh
          ? "仅当前会话生效，不改写 CLI 全局配置"
          : "Session-only override; global CLI config unchanged",
        cls: "pi-agent-orch-footer",
      });
    };

    renderContents();

    if (!this.agyModelsCache || this.agyModelsCache.length === 0) {
      AgyAgentClient.getAvailableModels(this.plugin.settings.agyPath)
        .then((models) => {
          if (this.viewClosed || models.length === 0) return;
          this.agyModelsCache = models;
          if (this.effortPopupEl === popupEl) {
            renderContents();
          }
        })
        .catch(() => undefined);
    }

    this.effortPopupCleanup = this.listenOutsidePopup(anchorEl, this.effortPopupEl, () => this.closeEffortPopup());
  }

  private async toggleHistoryPanel(): Promise<void> {
    this.setHistoryPanelOpen(!this.isHistoryOpen);
    if (this.isHistoryOpen) await this.renderHistoryPanel();
  }

  private setHistoryPanelOpen(open: boolean): void {
    this.isHistoryOpen = open;
    if (!open) {
      this.historyPanelRevision++;
      if (this.historySearchTimer) {
        clearTimeout(this.historySearchTimer);
        this.historySearchTimer = null;
      }
    }
    this.historyBtnEl?.toggleClass("is-active", open);
    this.historyBtnEl?.setAttribute("aria-expanded", String(open));
    this.historyPanelEl?.toggleClass("pi-agent-hidden", !open);
    this.historyPanelEl?.parentElement?.toggleClass("has-open-history", open);
  }

  private getShortPath(pathText: string): string {
    if (!pathText) return "";
    const sep = pathText.includes("/") ? "/" : "\\";
    const parts = pathText.split(sep).filter(Boolean);
    if (parts.length <= 2) return pathText;
    return ".../" + parts.slice(-2).join(sep);
  }

  private decodeWorkspaceDirName(name: string): string {
    if (name.startsWith("--") && name.endsWith("--")) {
      const core = name.slice(2, -2);
      if (core.includes("--")) {
        const idx = core.indexOf("--");
        const drive = core.slice(0, idx);
        const rest = core.slice(idx + 2).replace(/-/g, "/");
        return `${drive}:/${rest}`;
      }
      return core.replace(/-/g, "/");
    }
    return name;
  }

  private listAllWorkspaceSessions(): Array<{
    pathName: string;
    rawDirName: string;
    dirPath: string;
    isCurrent: boolean;
    sessions: ResumeSessionItem[];
  }> {
    const home = homedir().replace(/\\/g, "/");
    const sessionsBaseDir = `${home}/.pi/agent/sessions`;
    
    if (!existsSync(sessionsBaseDir)) return [];
    
    const vaultPath = (this.app.vault.adapter as any).getBasePath?.() || "";
    const currentEncoded = vaultPath ? this.encodeWorkspacePath(vaultPath).toLowerCase() : "";
    
    const groups = [];
    const dirs = readdirSync(sessionsBaseDir);
    
    for (const name of dirs) {
      const dirPath = `${sessionsBaseDir}/${name}`;
      try {
        const stat = statSync(dirPath);
        if (!stat.isDirectory()) continue;
        
        const sessions = this.listResumeSessions(dirPath);
        const isCurrent = name.toLowerCase() === currentEncoded;
        
        // 解码得到可读路径
        let readablePath = name;
        if (name.startsWith("--") && name.endsWith("--")) {
          let core = name.slice(2, -2);
          if (core.includes("--")) {
            const idx = core.indexOf("--");
            const drive = core.slice(0, idx);
            const rest = core.slice(idx + 2).replace(/-/g, "/");
            readablePath = `${drive}:/${rest}`;
          } else {
            readablePath = core.replace(/-/g, "/");
          }
        }
        
        groups.push({
          pathName: readablePath,
          rawDirName: name,
          dirPath,
          isCurrent,
          sessions,
        });
      } catch (e) {
        new Notice(`读取目录 ${name} 报错: ${(e as Error).message}`);
        console.error("[pi-agent] listAllWorkspaceSessions error", e);
      }
    }
    
    // 排序：当前工作区最前，其余按路径名排序
    return groups.sort((a, b) => {
      if (a.isCurrent) return -1;
      if (b.isCurrent) return 1;
      return a.pathName.localeCompare(b.pathName);
    });
  }

  private async renderHistoryPanel(): Promise<void> {
    if (!this.historyPanelEl) return;
    const revision = ++this.historyPanelRevision;
    this.historyPanelEl.empty();

    const isZh = this.plugin.settings.language === "zh";
    const header = this.historyPanelEl.createDiv("pi-agent-history-header");
    header.createDiv({ text: isZh ? "会话历史" : "Conversations", cls: "pi-agent-history-title" });

    try {
      const isAgy = this.activeTab?.engine === "antigravity";
      const agyBuckets = isAgy ? await this.listAgyHistoryBuckets() : null;
      // Pi reads its current-workspace JSONL directory. AGY records are
      // classified by Pimate before display, rather than trusting AGY's
      // global metadata cache as this vault's history list.
      const sessions = agyBuckets
        ? agyBuckets[this.agyHistoryScope]
        : await this.listResumeSessionsForActiveEngine();
      if (revision !== this.historyPanelRevision || this.viewClosed) return;

      if (agyBuckets) {
        const scopeRow = this.historyPanelEl.createDiv("pi-agent-history-scope");
        const scopes: Array<{
          id: "current" | "unassigned" | "all";
          label: string;
          count: number;
        }> = [
          {
            id: "current",
            label: isZh ? "当前空间" : "This vault",
            count: agyBuckets.current.length,
          },
          {
            id: "unassigned",
            label: isZh ? "未归属" : "Unassigned",
            count: agyBuckets.unassigned.length,
          },
          {
            id: "all",
            label: isZh ? "全部 AGY" : "All AGY",
            count: agyBuckets.all.length,
          },
        ];
        for (const scope of scopes) {
          const button = scopeRow.createEl("button", {
            text: `${scope.label} ${scope.count}`,
            cls: "pi-agent-history-scope-btn",
          });
          button.toggleClass("is-active", this.agyHistoryScope === scope.id);
          button.onclick = () => {
            if (this.agyHistoryScope === scope.id) return;
            this.agyHistoryScope = scope.id;
            void this.renderHistoryPanel();
          };
        }
      }

      if (sessions.length === 0) {
        this.historyPanelEl.createDiv({
          text:
            agyBuckets && this.agyHistoryScope === "current" && agyBuckets.unassigned.length > 0
              ? (isZh
                  ? "当前空间暂无已归属会话；可在“未归属”中手动导入。"
                  : "No conversations belong to this vault yet. Import one from Unassigned if needed.")
              : (isZh ? "暂无会话历史" : "No conversation history"),
          cls: "pi-agent-history-empty",
        });
        return;
      }

      const searchWrap = this.historyPanelEl.createDiv("pi-agent-history-search-wrap");
      const searchInput = searchWrap.createEl("input", {
        cls: "pi-agent-history-search",
        attr: {
          type: "search",
          placeholder: isZh ? "搜索历史会话..." : "Search conversations...",
        },
      });

      const HISTORY_PAGE_SIZE = 80;
      const listContainer = this.historyPanelEl.createDiv("pi-agent-history-list");
      const renderList = (query = "") => {
        listContainer.empty();
        const q = query.trim().toLowerCase();
        const filtered = q
          ? sessions.filter((session) => {
              const haystack = [session.label, session.preview, session.path, session.conversationId]
                .filter(Boolean)
                .join(" ")
                .toLowerCase();
              return haystack.includes(q);
            })
          : sessions;

        if (filtered.length === 0) {
          listContainer.createDiv({
            text: isZh ? "没有匹配的会话" : "No matching conversations",
            cls: "pi-agent-history-empty",
          });
          return;
        }

        const isDsh = this.activeTab?.engine === "dsh";
        const currentConversationId = isDsh ? this.activeTab?.sessionId : isAgy
          ? this.activeTab?.sessionId ||
            (this.activeTab?.client?.engine === "antigravity"
              ? (this.activeTab.client as AgyAgentClient).getConversationId() || ""
              : "")
          : "";
        const currentSessionPath = !isAgy
          ? this.activeTab?.sessionFile?.replace(/\\/g, "/").toLowerCase()
          : "";

        let renderedCount = 0;
        let loadMoreWrap: HTMLElement | null = null;
        const appendBatch = (limitCount: number) => {
          if (loadMoreWrap) {
            loadMoreWrap.remove();
            loadMoreWrap = null;
          }
          const end = Math.min(filtered.length, renderedCount + limitCount);
          for (let i = renderedCount; i < end; i++) {
            const session = filtered[i];
            const sessionPath = session.path?.replace(/\\/g, "/").toLowerCase();
            const isCurrentSession = isAgy || isDsh
              ? !!currentConversationId && session.conversationId === currentConversationId
              : !!currentSessionPath && sessionPath === currentSessionPath;
            const itemEl = listContainer.createDiv(
              isCurrentSession
                ? "pi-agent-history-item is-current-session"
                : "pi-agent-history-item"
            );
            const iconEl = itemEl.createDiv("pi-agent-history-item-icon");
            setIcon(iconEl, isCurrentSession ? "message-square-dot" : "message-square");

            const contentEl = itemEl.createDiv("pi-agent-history-item-content");
            const nameText = session.label || (isZh ? "未命名对话" : "Untitled Session");
            contentEl.createDiv({ text: nameText, cls: "pi-agent-history-item-name" });
            if (isCurrentSession) {
              contentEl.createDiv({
                text: "Current session",
                cls: "pi-agent-history-item-current",
              });
            } else if (session.mtime > 0) {
              const timeText = this.formatHistoryTime(session.mtime);
              contentEl.createDiv({ text: timeText, cls: "pi-agent-history-item-time" });
            }

            const agyScopeAction: AgyConversationScopeOverride | null =
              isAgy && session.engine === "antigravity" && session.agyHistoryScope === "current"
                ? "unassigned"
                : isAgy && session.engine === "antigravity" && session.agyHistoryScope === "unassigned"
                  ? "current"
                  : null;
            const runAgyScopeAction = () => {
              if (!agyScopeAction) return;
              this.runAsync(async () => {
                await this.setAgyConversationHistoryScope(session, agyScopeAction);
                await this.renderHistoryPanel();
              });
            };
            if (agyScopeAction) {
              const actionsEl = itemEl.createDiv("pi-agent-history-item-actions");
              const actionBtn = actionsEl.createEl("button", {
                cls: "pi-agent-history-item-action",
                attr: {
                  "aria-label": agyScopeAction === "unassigned"
                    ? (isZh ? "移至未归属" : "Move to unassigned")
                    : (isZh ? "归入当前空间" : "Assign to this vault"),
                  title: agyScopeAction === "unassigned"
                    ? (isZh ? "移至未归属" : "Move to unassigned")
                    : (isZh ? "归入当前空间" : "Assign to this vault"),
                },
              });
              setIcon(actionBtn, agyScopeAction === "unassigned" ? "archive" : "folder-plus");
              actionBtn.onclick = (event) => {
                event.stopPropagation();
                runAgyScopeAction();
              };
            }

            itemEl.onclick = () => {
              this.runAsync(async () => {
                await this.openResumeSession(session);
                if (!this.isHistoryOpen || this.viewClosed) return;
                if ((this.historyPanelEl?.parentElement?.clientWidth ?? 0) >= 720) {
                  await this.renderHistoryPanel();
                } else {
                  this.setHistoryPanelOpen(false);
                }
              });
            };

            itemEl.addEventListener("contextmenu", (e) => {
              e.preventDefault();
              e.stopPropagation();
              const menu = new Menu();
              menu.addItem((item: any) => {
                item
                  .setTitle(isZh ? "重命名" : "Rename")
                  .setIcon("pencil")
                  .onClick(() => this.runAsync(async () => {
                    await this.renameResumeSession(session);
                    await this.renderHistoryPanel();
                  }));
              });
              if (agyScopeAction) {
                menu.addItem((item: any) => {
                  item
                    .setTitle(
                      agyScopeAction === "unassigned"
                        ? (isZh ? "移至未归属" : "Move to unassigned")
                        : (isZh ? "归入当前空间" : "Assign to this vault")
                    )
                    .setIcon(agyScopeAction === "unassigned" ? "archive" : "folder-plus")
                    .onClick(runAgyScopeAction);
                });
              }
              if (session.engine !== "dsh") {
                menu.addItem((item: any) => {
                  item
                    .setTitle(isZh ? "删除此会话" : "Delete session")
                    .setIcon("trash-2")
                    .onClick(() => this.runAsync(async () => {
                      await this.deleteResumeSession(session);
                      await this.renderHistoryPanel();
                    }));
                });
              }
              menu.showAtMouseEvent(e);
            });
          }
          renderedCount = end;
          const remaining = filtered.length - renderedCount;
          if (remaining > 0) {
            loadMoreWrap = listContainer.createDiv("pi-agent-history-empty");
            const moreBtn = loadMoreWrap.createEl("button", {
              text: isZh ? `显示更多 (${remaining})` : `Show more (${remaining})`,
              cls: "pi-agent-history-banner-btn",
            });
            moreBtn.onclick = () => appendBatch(HISTORY_PAGE_SIZE);
          }
        };

        appendBatch(HISTORY_PAGE_SIZE);
      };

      searchInput.value = this.historySearchQuery;
      searchInput.addEventListener("input", () => {
        this.historySearchQuery = searchInput.value;
        if (this.historySearchTimer) {
          clearTimeout(this.historySearchTimer);
        }
        this.historySearchTimer = setTimeout(() => {
          this.historySearchTimer = null;
          if (revision !== this.historyPanelRevision || this.viewClosed) return;
          renderList(this.historySearchQuery);
        }, 120);
      });
      renderList(searchInput.value);
    } catch (err) {
      if (revision !== this.historyPanelRevision || this.viewClosed) return;
      this.historyPanelEl.createDiv({
        text: `Failed to load: ${(err as Error).message}`,
        cls: "pi-agent-history-error",
      });
    }
  }

  private formatHistoryTime(mtime: number): string {
    const isZh = this.plugin.settings.language === "zh";
    const date = new Date(mtime);
    const now = new Date();
    
    if (date.toDateString() === now.toDateString()) {
      const hours = String(date.getHours()).padStart(2, "0");
      const minutes = String(date.getMinutes()).padStart(2, "0");
      return `${hours}:${minutes}`;
    }
    
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (date.toDateString() === yesterday.toDateString()) {
      return isZh ? "昨天" : "Yesterday";
    }

    const month = date.getMonth() + 1;
    const day = date.getDate();
    return isZh ? `${month}月${day}日` : date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }

  private async renameResumeSession(session: ResumeSessionItem): Promise<void> {
    const isZh = this.plugin.settings.language === "zh";
    if (session.engine === "antigravity") {
      const conversationId = session.conversationId?.trim();
      if (!conversationId) return;
      const current = this.getAgySessionTitle(conversationId) || session.label || "";
      const value = await new Promise<string | null>((resolve) => {
        new PiAgentEditorModal(
          this.app,
          isZh ? "重命名会话" : "Rename session",
          current,
          resolve
        ).open();
      });
      if (value === null) return;
      const title = value.trim();
      if (title) {
        if (!this.plugin.settings.agySessionTitles) this.plugin.settings.agySessionTitles = {};
        this.plugin.settings.agySessionTitles[
          this.normalizeAgySessionTitleKey(conversationId)
        ] = title;
        this.upsertAgyConversationIndex(conversationId, "resumed", {
          title,
          preview: session.preview,
        });
        session.label = title;
      } else {
        this.deleteAgySessionTitle(conversationId);
        this.upsertAgyConversationIndex(conversationId, "resumed", {
          clearTitle: true,
          preview: session.preview,
        });
        const fallback = AgyAgentClient.listConversations().find(
          (conversation) => conversation.conversationId === conversationId
        );
        session.label = fallback?.title || fallback?.preview?.slice(0, 24) || conversationId.slice(0, 12);
      }
      await this.plugin.saveSettings();
      new Notice(isZh ? "会话已重命名" : "Session renamed");
      return;
    }
    const current = this.getSessionTitle(session.path) || session.label || "";
    const value = await new Promise<string | null>((resolve) => {
      new PiAgentEditorModal(
        this.app,
        isZh ? "重命名会话" : "Rename session",
        current,
        resolve
      ).open();
    });
    if (value === null) return;
    const title = value.trim();
    if (!this.plugin.settings.sessionTitles) this.plugin.settings.sessionTitles = {};
    if (title) {
      this.plugin.settings.sessionTitles[this.normalizeSessionTitleKey(session.path)] = title;
      session.label = title;
    } else {
      this.deleteSessionTitle(session.path);
    }
    await this.plugin.saveSettings();
    new Notice(isZh ? "会话已重命名" : "Session renamed");
  }

  private async setAgyConversationHistoryScope(
    session: ResumeSessionItem,
    scope: AgyConversationScopeOverride
  ): Promise<void> {
    const isZh = this.plugin.settings.language === "zh";
    const conversationId = session.conversationId?.trim();
    if (session.engine !== "antigravity" || !conversationId) return;

    if (scope === "current") {
      const workspaceStatus = this.getAgyConversationWorkspaceStatus(conversationId);
      if (workspaceStatus === "missing") {
        new Notice(isZh ? "AGY 历史会话不存在或已被删除" : "Antigravity conversation was not found");
        return;
      }
      if (workspaceStatus === "foreign") {
        new Notice(
          isZh
            ? "该 AGY 会话属于其他工作区，不能归入当前空间"
            : "This Antigravity conversation belongs to another workspace"
        );
        return;
      }
    }

    const overrideChanged = this.setAgyConversationScopeOverride(conversationId, scope);
    const indexChanged = scope === "current"
      ? this.upsertAgyConversationIndex(conversationId, "resumed", {
          title: this.getAgySessionTitle(conversationId) || session.label,
          preview: session.preview,
        })
      : false;
    if (overrideChanged || indexChanged) await this.plugin.saveSettings();

    new Notice(
      scope === "unassigned"
        ? (isZh
            ? "已移至未归属（不会删除 AGY 原始会话）"
            : "Moved to Unassigned; the native AGY conversation was not deleted")
        : (isZh ? "已归入当前空间" : "Conversation assigned to this vault")
    );
  }

  private async deleteResumeSession(session: ResumeSessionItem): Promise<void> {
    if (session.engine === "dsh") return;
    if (session.engine === "antigravity") {
      const isZh = this.plugin.settings.language === "zh";
      const id = session.conversationId?.trim();
      if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
        new Notice(isZh ? "会话 ID 无效，无法删除" : "Invalid conversation ID");
        return;
      }
      const key = id.toLowerCase();
      if (this.deletingAgyConversations.has(key)) return;
      const confirmed = await new Promise<boolean>((resolve) => {
        new PiAgentConfirmModal(this.app,
          isZh ? "删除 AGY 会话？" : "Delete AGY conversation?",
          isZh
            ? `确定删除“${session.label}”？这会删除 AGY 中的原始会话，无法撤销。`
            : `Delete “${session.label}”? This deletes the original AGY conversation and cannot be undone.`,
          resolve).open();
      });
      if (!confirmed || this.viewClosed || this.deletingAgyConversations.has(key)) return;
      this.deletingAgyConversations.add(key);
      try {
        const open = this.tabs.some(tab => tab.engine === "antigravity" &&
          (this.getAgyConversationId(tab).toLowerCase() === key || tab.restoringKey?.toLowerCase() === key));
        if (open) {
          new Notice(isZh ? "请先关闭使用此会话的标签页，再删除历史记录。" : "Close the tab using this conversation before deleting it.");
          return;
        }
        const pending = [...this.closingTabClients].filter(([client, entry]) =>
          client.engine === "antigravity" && entry.sessionKey?.toLowerCase() === key);
        await Promise.all(pending.map(([, entry]) => entry.cleanup));
        if (pending.some(([client]) => this.closingTabClients.has(client))) {
          throw new Error(isZh ? "原会话客户端未能退出" : "The conversation client could not be closed");
        }
        if (this.viewClosed) return;
        await AgyAgentClient.deleteConversation(id, this.plugin.settings.agyPath);
        this.deleteAgySessionTitle(id);
        this.setAgyConversationScopeOverride(id, null);
        const entries = this.getAgyConversationIndex();
        for (const savedId of Object.keys(entries)) {
          if (this.normalizeAgySessionTitleKey(savedId) === key) delete entries[savedId];
        }
        this.invalidateAgyHistoryCache();
        await this.plugin.saveSettings();
        new Notice(isZh ? "AGY 会话已删除" : "AGY conversation deleted");
      } catch (error) {
        this.invalidateAgyHistoryCache();
        new Notice(`${isZh ? "删除 AGY 会话失败" : "Could not delete AGY conversation"}: ${(error as Error).message}`);
      } finally {
        this.deletingAgyConversations.delete(key);
      }
      return;
    }
    const path = session.path;
    const key = path.toLowerCase();
    const validTarget = () => path.endsWith(".jsonl") && this.isSessionFileInCurrentWorkspace(path) &&
      relative(this.getSessionDirectory(), path) === basename(path);
    if (this.deletingPiSessions.has(key) || !validTarget()) return;
    const confirmed = await new Promise<boolean>((resolve) => {
      new PiAgentConfirmModal(
        this.app,
        "Delete Pimate session?",
        `Delete this session file?\n\n${session.path}\n\nThis cannot be undone from Pimate.`,
        resolve
      ).open();
    });
    if (!confirmed || this.viewClosed || this.deletingPiSessions.has(key)) return;
    this.deletingPiSessions.add(key);
    try {
      const tab = this.tabs.find(item => item.sessionFile?.toLowerCase() === key || item.restoringKey === key);
      if (tab) {
        if (tab.changingSession || tab.isStreaming || tab.isCompacting || tab.reloadInFlight ||
            tab.sendsInFlight || tab.queueCount || this.tabStarts.has(tab)) {
          new Notice(this.plugin.settings.language === "zh" ? "请先停止会话再删除。" : "Stop the active session before deleting it.");
          return;
        }
        await this.closeTab(tab.id);
      }
      const pending = [...this.closingTabClients].filter(([client, entry]) =>
        client.engine === "pi" && entry.sessionKey === key);
      await Promise.all(pending.map(([, entry]) => entry.cleanup));
      if (this.viewClosed) return;
      if (pending.some(([client]) => this.closingTabClients.has(client)) ||
          this.tabs.some(item => item.sessionFile?.toLowerCase() === key || item.restoringKey === key)) {
        throw new Error("The session is still open.");
      }
      if (!validTarget() || !lstatSync(path).isFile()) throw new Error("Invalid session file.");
      unlinkSync(path);
      this.resumeSessionPreviewCache.delete(path);
      if (this.deleteSessionTitle(path)) await this.plugin.saveSettings();
      new Notice("Session deleted");
    } catch (err) {
      new Notice(`Failed to delete session: ${(err as Error).message}`);
    } finally {
      this.deletingPiSessions.delete(key);
    }
  }

  private encodeWorkspacePath(vaultPath: string): string {
    // Match Pi's getDefaultSessionDirPath, including drive letters and colons.
    const normalized = vaultPath.replace(/\\/g, "/").replace(/\/+$/, "");
    return "--" + normalized.replace(/^\//, "").replace(/[/:]/g, "-") + "--";
  }

  private getSessionDirectory(): string {
    try {
      const vaultPath = (this.app.vault.adapter as any).getBasePath?.() || "";
      if (vaultPath) {
        const encodedDirName = this.encodeWorkspacePath(vaultPath);
        const home = homedir().replace(/\\/g, "/");
        const sessionsBaseDir = `${home}/.pi/agent/sessions`;

        // 1. 优先使用原本的 directory
        const directory = `${sessionsBaseDir}/${encodedDirName}`;
        if (existsSync(directory)) {
          return directory;
        }

        // 2. 如果不存在，在 sessions 目录下进行大小写无关的查找
        if (existsSync(sessionsBaseDir)) {
          const targetNameLower = encodedDirName.toLowerCase();
          const dirs = readdirSync(sessionsBaseDir);
          const matchedDir = dirs.find((d: string) => d.toLowerCase() === targetNameLower);
          if (matchedDir) {
            return `${sessionsBaseDir}/${matchedDir}`;
          }
        }
      }
    } catch (err) {
      console.log("[pi-agent] Failed to auto detect workspace sessions dir, fallback to old logic", err);
    }

    const sessionFile =
      this.activeTab?.sessionFile ||
      this.plugin.settings.activeSessionFile ||
      this.plugin.settings.sessionTabs?.find((tab) => tab.sessionFile)?.sessionFile ||
      "";
    return sessionFile && this.isSessionFileInCurrentWorkspace(sessionFile) && existsSync(dirname(sessionFile))
      ? dirname(sessionFile) : "";
  }

  private listResumeSessions(directory: string): ResumeSessionItem[] {
    const vaultPath = (this.app?.vault?.adapter as any)?.getBasePath?.() || "";
    const files: Array<{ name: string; path: string; mtimeMs: number; ctimeMs: number; size: number }> = [];

    for (const name of readdirSync(directory)) {
      if (!name.endsWith(".jsonl")) continue;

      const path = join(directory, name);
      try {
        const stat = lstatSync(path);
        if (!stat.isFile()) continue;
        files.push({ name, path, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, size: stat.size });
      } catch {
        // A session can disappear while the directory is being scanned.
      }
    }

    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const seen = new Set(files.map(file => file.path));
    for (const path of this.resumeSessionPreviewCache.keys()) {
      if (!seen.has(path)) this.resumeSessionPreviewCache.delete(path);
    }

    const sessions: ResumeSessionItem[] = [];
    for (const { name, path, mtimeMs, ctimeMs, size } of files) {
      let cached = this.resumeSessionPreviewCache.get(path);
      if (!cached || cached.mtimeMs !== mtimeMs || cached.ctimeMs !== ctimeMs || cached.size !== size) {
        cached = { mtimeMs, ctimeMs, size, preview: this.readSessionPreview(path, vaultPath) };
        this.resumeSessionPreviewCache.set(path, cached);
      }
      const { preview } = cached;
      if (preview === null) continue;
      sessions.push({
        path,
        label: this.getSessionTitle(path) ||
          (preview ? preview.slice(0, 24) : basename(name, ".jsonl").slice(0, 12)),
        mtime: mtimeMs,
        preview,
      });
    }
    return sessions;
  }

  private readSessionPreview(path: string, vaultPath: string, headerOnly = false, expectedId?: string): string | null {
    let fd: number | null = null;
    try {
      fd = openSync(path, "r");
      const buffer = Buffer.alloc(headerOnly ? 8192 : SESSION_PREVIEW_MAX_BYTES);
      const bytesRead = readSync(fd, buffer, 0, buffer.length, 0);
      const text = buffer.subarray(0, bytesRead).toString("utf8");
      // JSON.parse below ignores an incomplete trailing record. A complete
      // final record without a newline is valid JSONL and must be searchable.
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        let entry: any;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (entry?.type === "session" && vaultPath && typeof entry.cwd === "string" && entry.cwd &&
            this.workspacePathKey(entry.cwd) !== this.workspacePathKey(vaultPath)) return null;
        if (headerOnly) return expectedId && (entry?.type !== "session" || entry.id !== expectedId) ? null : "";
        const content = entry?.message?.content ?? entry?.content;
        const role = entry?.message?.role ?? entry?.role;
        if (role === "user") {
          if (typeof content === "string") return content.replace(/\s+/g, " ").trim();
          if (Array.isArray(content)) {
            const part = content.find((item) => item?.type === "text" && item.text);
            if (part?.text) return String(part.text).replace(/\s+/g, " ").trim();
          }
        }
      }
    } catch {
      return null;
    } finally {
      if (fd !== null) closeSync(fd);
    }
    return expectedId ? null : "";
  }

  /**
   * Convert one Pi session-tree entry into the history payload understood by
   * renderMessageFromHistory.  Non-renderable metadata entries are skipped.
   */
  private compactHistoryMessageForMemory(msg: any): any {
    if (!msg || typeof msg !== "object" || msg.role !== "toolResult") {
      return msg;
    }
    if (typeof msg.content === "string") {
      if (msg.content.length <= MAX_HISTORY_TOOL_RESULT_CHARS) return msg;
      return { ...msg, content: msg.content.slice(0, MAX_HISTORY_TOOL_RESULT_CHARS) + "\n…" };
    }
    if (Array.isArray(msg.content)) {
      const needsCompaction = msg.content.some(
        (block: any) =>
          block &&
          typeof block === "object" &&
          (block.type !== "text" ||
            (typeof block.text === "string" && block.text.length > MAX_HISTORY_TOOL_RESULT_CHARS))
      );
      if (!needsCompaction) return msg;
      const compacted = msg.content.map((block: any) => {
        if (!block || typeof block !== "object") return block;
        if (block.type === "text") {
          const text = typeof block.text === "string" ? block.text : "";
          if (text.length <= MAX_HISTORY_TOOL_RESULT_CHARS) return block;
          return { ...block, text: text.slice(0, MAX_HISTORY_TOOL_RESULT_CHARS) + "\n…" };
        }
        return { type: "text", text: "[binary tool output omitted in history]" };
      });
      return { ...msg, content: compacted };
    }
    return msg;
  }

  private appendPiHistoryEntry(messages: any[], entry: SessionEntry): void {
    // Pi retracts a failed attempt before sleeping. A cancellation during
    // backoff leaves that edit as the last record, without another reply.
    if (entry.type === "context_edit" && entry.replacement === null) {
      const last = messages.at(-1);
      if (last?.entryId === entry.targetId && last?.stopReason === "error") last.omittedAttempt = true;
      return;
    }
    const message = this.sessionEntryToHistoryMessage(entry);
    if (message) messages.push(message);
  }

  private sessionEntryToHistoryMessage(entry: SessionEntry): any | null {
    if (!entry?.id) return null;
    if (entry.type === "message" && entry.message) {
      return this.compactHistoryMessageForMemory({ ...entry.message, entryId: entry.id });
    }
    if (entry.type === "compaction") {
      return {
        role: "compactionSummary",
        summary: typeof entry.summary === "string" ? entry.summary : "",
        tokensBefore: entry.tokensBefore,
        entryId: entry.id,
      };
    }
    if (entry.type === "branch_summary") {
      return {
        role: "branchSummary",
        summary: typeof entry.summary === "string" ? entry.summary : "",
        entryId: entry.id,
      };
    }
    return null;
  }

  /**
   * Follow parentId from Pi's active leaf instead of treating every JSONL
   * entry as part of the conversation.  A session file can contain abandoned
   * branches after /tree or fork operations; only this path is renderable.
   */
  private buildActiveBranchHistory(
    entries: SessionEntry[],
    leafId?: string | null
  ): { messages: any[]; activeEntryCount: number } {
    if (!entries.length || leafId === null) {
      return { messages: [], activeEntryCount: 0 };
    }

    const byId = new Map<string, SessionEntry>();
    for (const entry of entries) {
      if (entry?.id) byId.set(entry.id, entry);
    }

    // `null` is an authoritative Pi state meaning "before the first entry".
    // Only undefined (older/partial payloads) may fall back to the last entry.
    let cursor = leafId ?? entries[entries.length - 1]?.id ?? "";
    const path: SessionEntry[] = [];
    const visited = new Set<string>();
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor);
      const entry = byId.get(cursor);
      if (!entry) break;
      path.push(entry);
      cursor = typeof entry.parentId === "string" ? entry.parentId : "";
    }

    path.reverse();
    const messages: any[] = [];
    for (const entry of path) this.appendPiHistoryEntry(messages, entry);
    return { messages: this.filterPiHistoryMessages(messages), activeEntryCount: path.length };
  }

  /**
   * Read the active branch through Pi.  `get_entries` is preferred because it
   * carries entry ids (needed by Fork buttons) and the selected leaf.  Older
   * Pi builds can fall back to `get_messages`, which still keeps the UI
   * usable, albeit without entry ids for those messages.
   */
  private async readActiveBranchFromPi(
    expectedTab: ChatTab | null = this.activeTab,
    expectedClient: AgentClient | null = expectedTab?.client ?? this.client
  ): Promise<any[]> {
    const tab = expectedTab;
    const client = expectedClient;
    if (!client) return [];

    try {
      const entriesResult = await client.getEntries();
      const data = entriesResult.data as any;
      if (entriesResult.success && Array.isArray(data?.entries)) {
        const entries = data.entries as SessionEntry[];
        const branch = this.buildActiveBranchHistory(entries, data.leafId);
        if (tab && this.activeTab === tab && this.client === client) {
          // A linear persisted fork has every entry on the active path and can
          // return to fast JSONL reloads. Sessions with off-path entries must
          // keep asking Pi for its authoritative leaf after each turn.
          tab.requiresBranchHistoryRpc = branch.activeEntryCount !== entries.length;
        }
        // A successful get_entries response is authoritative even when the
        // active branch currently has no renderable messages. Falling back to
        // get_messages here could reintroduce the very branch flattening this
        // path is meant to prevent.
        return branch.messages;
      }
    } catch {
      // Fall back below for Pi versions without get_entries.
    }

    try {
      const result = await client.getMessages();
      if (!result.success || !Array.isArray((result.data as any)?.messages)) {
        throw new Error("Could not load session history");
      }
      const messages = (result.data as any).messages;
      return messages;
    } catch {
      throw new Error("Could not load session history");
    }
  }

  /**
   * Stream a Pi JSONL session file in 1MB chunks to verify linear ancestry
   * (no branches) using only the first 512 bytes of each line, then read and
   * parse only the last `limit` renderable entries by byte offset.
   * Returns `null` if the file is unreadable, has non-linear branches, or
   * lacks recognizable tree headers so callers can fall back to `get_entries`.
   */
  public scanPiSessionFileChunked(
    filePath: string,
    limit: number,
    options: { requireLinear?: boolean } = {}
  ): { messages: any[]; total: number; isLinear: boolean } | null {
    const requireLinear = options.requireLinear === true;
    let fd: number | null = null;
    try {
      const stat = statSync(filePath);
      if (stat.size <= 0) return { messages: [], total: 0, isLinear: true };
      fd = openSync(filePath, "r");
      const chunkSize = Math.min(1024 * 1024, Math.max(1, stat.size));
      const chunkBuf = Buffer.allocUnsafe(chunkSize);
      const lineHead = Buffer.allocUnsafe(512);
      let headLength = 0;
      let lineOffset = 0;
      let fileOffset = 0;
      let prevTreeId: string | null = null;
      let treeEntryCount = 0;
      let total = 0;
      const offsets: Array<{ start: number; end: number; id: string; omitted?: boolean }> = [];
      const keepLimit = limit > 0 ? limit + 32 : 0;

      while (fileOffset < stat.size) {
        const toRead = Math.min(chunkBuf.length, stat.size - fileOffset);
        const bytesRead = readSync(fd, chunkBuf, 0, toRead, fileOffset);
        if (bytesRead <= 0) break;
        const chunk = chunkBuf.subarray(0, bytesRead);
        let start = 0;
        while (start < bytesRead) {
          const newline = chunk.indexOf(0x0a, start);
          const end = newline < 0 ? bytesRead : newline;
          const headEnd = Math.min(end, start + lineHead.length - headLength);
          headLength += chunk.copy(lineHead, headLength, start, headEnd);
          if (newline < 0) break;
          const completeStart = lineOffset;
          const completeEnd = fileOffset + newline;
          const head = lineHead.toString("utf8", 0, headLength);
          headLength = 0;
          start = newline + 1;
          lineOffset = fileOffset + start;
          if (completeEnd === completeStart || head === "\r") continue;
          const typeMatch = head.match(/"type"\s*:\s*"([^"]+)"/);
          if (!typeMatch) {
            if (requireLinear) return null;
            continue;
          }
          const entryType = typeMatch[1];
          const idMatch = head.match(/"id"\s*:\s*"([^"]+)"/);
          const entryId = idMatch?.[1] ?? "";
          if (entryType === "context_edit" && /"replacement"\s*:\s*null/.test(head)) {
            const previous = offsets.at(-1);
            const targetId = head.match(/"targetId"\s*:\s*"([^"]+)"/)?.[1];
            if (previous && !previous.omitted && previous.id === targetId) {
              const prevLen = previous.end - previous.start;
              let isErrorAttempt = false;
              if (prevLen > 0 && prevLen <= 65536) {
                try {
                  const prevBuf = Buffer.allocUnsafe(prevLen);
                  const readLen = readSync(fd, prevBuf, 0, prevLen, previous.start);
                  if (readLen > 0) {
                    const prevEntry = JSON.parse(prevBuf.subarray(0, readLen).toString("utf8")) as SessionEntry;
                    isErrorAttempt = prevEntry?.type === "message" && prevEntry.message?.stopReason === "error";
                  }
                } catch {
                  isErrorAttempt = false;
                }
              }
              if (isErrorAttempt) {
                previous.omitted = true;
                offsets.pop();
                total = Math.max(0, total - 1);
              }
            }
          }
          if (requireLinear) {
            if (entryType === "leaf_change" || (entryType !== "session" && !entryId)) {
              return null;
            }
            if (entryType !== "session") {
              const parentMatch = head.match(/"parentId"\s*:\s*(null|"[^"]+")/);
              let parentId: string | null;
              if (parentMatch) {
                parentId = parentMatch[1] === "null" ? null : parentMatch[1].slice(1, -1);
              } else if (treeEntryCount === 0) {
                parentId = null;
              } else {
                return null;
              }
              const expectedParent = treeEntryCount === 0 ? null : prevTreeId;
              if (parentId !== expectedParent) {
                return null;
              }
              prevTreeId = entryId;
              treeEntryCount++;
            }
          }
          if (
            entryId &&
            (entryType === "message" ||
              entryType === "compaction" ||
              entryType === "branch_summary")
          ) {
            total++;
            offsets.push({
              id: entryId,
              start: completeStart,
              end: completeEnd,
            });
            if (keepLimit > 0 && offsets.length > keepLimit) {
              offsets.shift();
            }
          }
        }
        fileOffset += bytesRead;
      }

      const parsed: any[] = [];
      for (const range of offsets) {
        const len = range.end - range.start;
        if (len <= 0) continue;
        const lineBuf = Buffer.allocUnsafe(len);
        const n = readSync(fd, lineBuf, 0, len, range.start);
        if (n <= 0) continue;
        try {
          const entry = JSON.parse(lineBuf.subarray(0, n).toString("utf8")) as SessionEntry;
          const historyMessage = this.sessionEntryToHistoryMessage(entry);
          if (historyMessage && range.omitted && historyMessage.stopReason === "error") historyMessage.omittedAttempt = true;
          if (historyMessage) parsed.push(historyMessage);
        } catch {
          if (requireLinear) return null;
        }
      }

      const filtered = this.filterPiHistoryMessages(parsed);
      const messages = limit > 0 ? filtered.slice(-limit) : filtered;
      return { messages, total: Math.max(total, filtered.length), isLinear: true };
    } catch {
      return null;
    } finally {
      if (fd !== null) closeSync(fd);
    }
  }

  /**
   * Read the last N renderable history entries from a JSONL session file.
   * Returns { messages, total } where total matches the UI history count.
   *
   * This bypasses the Pi RPC roundtrip which would otherwise serialize the
   * whole session.messages to JSON and pipe it back. For multi-MB sessions
   * (3000+ messages) this is 10-50x faster than the RPC path.
   */
  private readLastMessagesFromFile(
    filePath: string,
    limit: number,
    options: { tailOnly?: boolean } = {}
  ): { messages: any[]; total: number; truncated: boolean } {
    try {
      if (!existsSync(filePath)) return { messages: [], total: 0, truncated: false };
      const stat = statSync(filePath);
      const useTail = options.tailOnly !== false && limit > 0 && stat.size > PI_HISTORY_TAIL_BYTES;
      if (!useTail && stat.size > PI_HISTORY_TAIL_BYTES && limit > 0) {
        const chunked = this.scanPiSessionFileChunked(filePath, limit, { requireLinear: false });
        if (chunked) {
          return { messages: chunked.messages, total: chunked.total, truncated: false };
        }
      }
      let text = "";
      if (useTail) {
        const length = Math.min(stat.size, PI_HISTORY_TAIL_BYTES);
        const offset = Math.max(0, stat.size - length);
        const buffer = Buffer.alloc(length);
        let fd: number | null = null;
        try {
          fd = openSync(filePath, "r");
          const bytesRead = readSync(fd, buffer, 0, length, offset);
          text = buffer.subarray(0, bytesRead).toString("utf8");
          if (offset > 0) {
            const firstNewline = text.indexOf("\n");
            text = firstNewline >= 0 ? text.slice(firstNewline + 1) : "";
          }
        } finally {
          if (fd !== null) closeSync(fd);
        }
      } else {
        text = readFileSync(filePath, "utf8");
      }
      const messageLines: any[] = [];
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line) as SessionEntry;
          this.appendPiHistoryEntry(messageLines, entry);
        } catch {
          // skip malformed
        }
      }
      const filtered = this.filterPiHistoryMessages(messageLines);
      const total = filtered.length;
      const messages = limit > 0 ? filtered.slice(-limit) : filtered;
      return { messages, total, truncated: useTail };
    } catch (err) {
      console.warn("[pi-agent] readLastMessagesFromFile failed:", err);
      return { messages: [], total: 0, truncated: false };
    }
  }

  private async forkFromEntry(entryId: string, fallbackText: string): Promise<boolean> {
    return this.changePiBranch({ entryId, fallbackText });
  }

  private async cloneCurrentBranch(): Promise<void> {
    await this.changePiBranch();
  }

  private async changePiBranch(fork?: { entryId: string; fallbackText: string }): Promise<boolean> {
    const tab = this.activeTab;
    const client = tab?.client;
    const zh = this.plugin.settings.language === "zh";
    if (!tab || !client || client.engine !== "pi") {
      new Notice(zh ? "分支和克隆仅支持 Pi 会话。" : "Fork and clone require a Pi session.");
      return false;
    }
    if (!this.beginSessionChange(tab)) return false;
    const draft = this.inputEl?.value;
    try {
      const result = fork ? await client.fork(fork.entryId) : await client.clone();
      if (this.viewClosed || tab.client !== client || !this.tabs.includes(tab)) return false;
      if (!result.success || (result.data as any)?.cancelled) {
        new Notice(result.error || (zh ? "分支操作已取消" : "Branch operation cancelled"));
        return false;
      }
      this.clearPreviousSessionState(tab);
      tab.sessionFile = undefined;
      tab.sessionId = undefined;
      tab.label = "";
      if (fork) {
        const text = ((result.data as any)?.text || fork.fallbackText).trim();
        const currentDraft = this.activeTab === tab ? this.inputEl?.value : tab.draft;
        if (currentDraft === draft) {
          tab.draft = text;
          if (this.activeTab === tab) this.setInputText(text);
        }
      }
      await this.syncTabStateFromPi(tab);
      if (this.activeTab === tab && tab.client === client && !this.viewClosed) {
        new Notice(fork ? (zh ? "分支已创建" : "Fork created") : (zh ? "当前分支已克隆" : "Current branch cloned"));
      }
      return true;
    } catch (err) {
      new Notice((zh ? "分支操作失败：" : "Branch operation failed: ") + (err as Error).message);
      return false;
    } finally {
      await this.finishSessionChange(tab);
    }
  }

  private async showForkSelector(): Promise<void> {
    const client = this.client;
    if (!client) return;
    if (client.engine !== "pi") {
      new Notice(this.plugin.settings.language === "zh" ? "仅 Pi 支持会话分支。" : "Fork requires a Pi session.");
      return;
    }
    const scope = this.forkScopeVersion;
    const current = () => !this.viewClosed && this.client === client && this.forkScopeVersion === scope;
    const isZh = this.plugin.settings.language === "zh";
    try {
      const result = await client.getForkMessages();
      if (!current()) return;
      const messages = (result.data?.messages || []).filter(
        (item) => item.entryId && item.text
      );
      if (!result.success || messages.length === 0) {
        new Notice(
          isZh
            ? "当前没有可用于分支的历史提问节点"
            : "No previous user prompts available to fork"
        );
        return;
      }
      new ForkMessageSuggestModal(this.app, messages, async (message) => {
        if (!current()) return false;
        return this.forkFromEntry(message.entryId, message.text);
      }).open();
    } catch (err) {
      new Notice(
        isZh
          ? `获取历史节点失败: ${(err as Error).message}`
          : `Fork failed: ${(err as Error).message}`
      );
    }
  }

  private async runBashMode(message: string, targetClient?: AgentClient): Promise<void> {
    const client = targetClient || this.activeTab?.client || this.client;
    if (!client) return;

    const tab = this.activeTab;
    const seq = this.tabSwitchSeq;
    if (client.engine !== "pi" || !this.isCurrentTabClient(tab, client)) return;

    const command = message.replace(/^!+/, "").trim();
    if (!command) return;

    if (this.isDangerousBashCommand(command)) {
      const allowed = await new Promise<boolean>((resolve) => {
        new PiAgentConfirmModal(
          this.app,
          "Dangerous bash command",
          `Pimate is about to run:\n\n${command}\n\nThis looks destructive. Allow it?`,
          resolve
        ).open();
      });
      if (this.tabSwitchSeq !== seq || !this.isCurrentTabClient(tab, client)) return;
      if (!allowed) {
        this.addSystemMessage("Dangerous bash command blocked");
        return;
      }
    }

    const toolMsg = this.addMessage("assistant", "");
    const toolBlock = toolMsg.contentEl.createDiv("pi-agent-tool-block");
    const header = toolBlock.createDiv("pi-agent-tool-header");
    header.createSpan({ text: this.getToolIcon("bash"), cls: "pi-agent-tool-icon" });
    header.createSpan({ text: "Bash", cls: "pi-agent-tool-name" });
    header.createSpan({ text: command, cls: "pi-agent-tool-args" });
    header.createSpan({ text: "...", cls: "pi-agent-tool-close is-loading" });
    
    const outputEl = toolBlock.createDiv("pi-agent-tool-output is-visible");
    header.onclick = () => outputEl.toggleClass("is-visible", !outputEl.hasClass("is-visible"));

    let success = false;
    let output = "";
    try {
      const result = await client.bash(command);
      // A successful RPC only means the CLI returned a process result.
      const data = result.data as { exitCode?: number; cancelled?: boolean; output?: string; truncated?: boolean } | undefined;
      success = result.success && !data?.cancelled && data?.exitCode === 0;
      const stdout = typeof data?.output === "string" ? data.output : "";
      const zh = this.plugin.settings.language === "zh";
      const lines = [stdout.slice(0, 3000)];
      if (stdout.length > 3000 || data?.truncated) lines.push(zh ? "（输出已截断）" : "(output truncated)");
      if (!result.success) lines.push(result.error || (zh ? "命令执行失败" : "Command failed"));
      else if (data?.cancelled) lines.push(zh ? "命令已取消" : "Command cancelled");
      else if (!success) lines.push(zh ? `退出码 ${data?.exitCode ?? "未知"}` : `Exit code ${data?.exitCode ?? "unknown"}`);
      output = lines.filter(Boolean).join("\n");
    } catch (err) {
      output = err instanceof Error ? err.message : String(err);
    }
    const closeEl = toolBlock.querySelector(".pi-agent-tool-close") as HTMLElement | null;
    if (closeEl) {
      closeEl.removeClass("is-loading");
      closeEl.textContent = success ? "✓" : "×";
    }
    outputEl.setText(output);
    outputEl.toggleClass("pi-agent-tool-error", !success);
  }

  private isDangerousBashCommand(command: string): boolean {
    const normalized = command.toLowerCase().replace(/\s+/g, " ").trim();
    return [
      /\brm\s+-[^\n]*r[^\n]*f\b/,
      /\brm\s+-rf\b/,
      /\bdel\s+\/s\b/,
      /\brmdir\s+\/s\b/,
      /\bformat\b/,
      /\bgit\s+reset\s+--hard\b/,
      /\bgit\s+clean\s+-[^\n]*f/,
      /\bmkfs\b/,
      /\bshutdown\b/,
      /\breboot\b/,
    ].some((pattern) => pattern.test(normalized));
  }

  private async showCommandSelector(): Promise<void> {
    const client = this.client;
    const tab = this.activeTab;
    const seq = this.tabSwitchSeq;
    if (!client) return;
    const current = () => this.isCurrentTabClient(tab, client) && this.tabSwitchSeq === seq;
    try {
      const result = await client.getCommands();
      if (!current()) return;
      const piCommands = result.success && result.data
        ? ((result.data as any).commands || []) as PiCommandInfo[]
        : [];
      const commands = this.mergePimateCommands(piCommands);
      if (!commands.length) {
        new Notice("No Pi commands or skills available");
        return;
      }
      new CommandSuggestModal(this.app, commands, (command) => {
        if (current()) this.prependInputText(`/${command.name} `);
      }).open();
    } catch (err) {
      new Notice(`Failed: ${(err as Error).message}`);
    }
  }

  private async showModelSelector(): Promise<void> {
    const client = this.client;
    const tab = this.activeTab;
    const seq = this.tabSwitchSeq;
    if (!tab) return;
    const piPath = this.plugin.settings.piPath;
    const piRecovery = (tab.engine ?? "pi") === "pi" && !client?.isRunning();
    const fetchModels = piRecovery ? () => this.queryPiRecoveryModels(piPath)
      : client ? () => client.getAvailableModels() : null;
    if (!fetchModels) return;
    const current = () => this.tabSwitchSeq === seq && (piRecovery
      ? !this.viewClosed && this.activeTab === tab && (tab.engine ?? "pi") === "pi"
        && this.plugin.settings.piPath === piPath
      : !!client && this.isCurrentTabClient(tab, client));
    try {
      const result = await fetchModels();
      if (!current()) return;
      if (!result.success || !result.data) {
        new Notice(this.plugin.settings.language === "zh" ? "加载模型列表失败，请重试。" : "Could not load the model list. Please try again.");
        return;
      }

      const models = ((result.data as any).models || []) as PiModel[];
      if (models.length === 0) {
        new Notice("No models available");
        return;
      }

      new ModelSuggestModal(this.app, models, async (model) => {
        if (!current()) return;
        await this.updateActiveTabModel(model.provider, model.id);
        if (!current()) return;
        new Notice(`Model set to ${model.provider}/${model.id}`);
      }).open();
    } catch (err) {
      if (current()) new Notice(`Failed: ${(err as Error).message}`);
    }
  }

  async inlineEditSelection(
    selection: string,
    applyReplacement: (replacement: string) => void
  ): Promise<void> {
    const client = this.client;
    const tab = this.activeTab;
    const seq = this.tabSwitchSeq;
    if (!client || !tab || !selection.trim()) return;
    const current = () => this.isCurrentTabClient(tab, client) && this.tabSwitchSeq === seq &&
      !tab.changingSession && !tab.engineSwitch;
    const ready = () => {
      if (!current()) return false;
      if (tab.piCredentialsDirty || this.tabStarts.has(tab)) {
        new Notice(this.plugin.settings.language === "zh" ? "请先完成当前会话的连接和凭据更新。"
          : "Finish connecting and updating credentials before editing a selection.");
        return false;
      }
      if (tab.isStreaming || tab.isCompacting || tab.sendsInFlight || tab.queueCount || tab.abortInFlight || tab.reloadInFlight) {
        new Notice("Wait for the current conversation to finish before editing a selection.");
        return false;
      }
      return true;
    };
    if (!ready()) return;

    const instruction = await new Promise<string | null>((resolve) => {
      new PiAgentInlineEditModal(this.app, resolve).open();
    });
    if (!instruction || !ready()) return;

    this.addSystemMessage("Inline edit started…");
    let attempt = 1;

    try {
      while (true) {
        const replacement = await this.generateInlineReplacement(client, selection, instruction, attempt);
        if (!current()) return;
        if (!replacement.trim()) {
          new Notice("Pimate returned an empty replacement");
          return;
        }
        const review = await new Promise<InlineEditReviewResult>((resolve) => {
          new PiAgentInlineEditReviewModal(
            this.app,
            selection,
            replacement,
            resolve
          ).open();
        });
        if (!current()) return;
        if (review.action === "reject") {
          new Notice("Inline edit rejected");
          return;
        }
        if (review.action === "regenerate") {
          if (!ready()) return;
          attempt++;
          this.addSystemMessage(`Regenerating inline edit… (${attempt})`);
          continue;
        }
        applyReplacement(review.replacement ?? replacement);
        new Notice("Selection edited by Pimate");
        return;
      }
    } catch (err) {
      new Notice(`Inline edit failed: ${(err as Error).message}`);
    }
  }

  private async generateInlineReplacement(
    client: AgentClient,
    selection: string,
    instruction: string,
    attempt: number
  ): Promise<string> {
    const prompt = [
      "You are editing a selected passage from an Obsidian markdown note.",
      "Return ONLY the replacement text. Do not add explanations, markdown fences, or commentary.",
      `Instruction: ${instruction}`,
      attempt > 1 ? `This is regeneration attempt ${attempt}. Produce a different, better version.` : "",
      "Selected text:",
      "```markdown",
      selection,
      "```",
    ]
      .filter(Boolean)
      .join("\n");

    const result = await client.promptAndWait(prompt);
    if (!result.success) throw new Error(result.error || "Agent did not complete the edit");
    const text = (result.data as { text?: string } | undefined)?.text;
    return typeof text === "string" ? text : "";
  }

  /**
   * Files that Pimate considers attachable to chat context.
   * This includes common notes, text/code/data files, Office documents,
   * PDFs, and images. Internal application folders are excluded by the
   * shared path policy in PimateContextUtils.
   */
  private getAttachableFiles(): TFile[] {
    return this.app.vault
      .getFiles()
      .filter((file) => isVaultContextFilePath(file.path));
  }

  private async addFileContext(): Promise<void> {
    const files = this.getAttachableFiles();
    if (files.length === 0) {
      new Notice("No attachable files in this vault");
      return;
    }
    const tab = this.activeTab;
    const seq = this.tabSwitchSeq;
    new FileSuggestModal(this.app, files, (file) => {
      if (!this.viewClosed && this.activeTab === tab && this.tabSwitchSeq === seq) this.addFileContextItem(file);
    }).open();
  }

  private addCurrentFileContext(): void {
    const file = this.app.workspace.getActiveFile();
    if (!file) {
      new Notice("No active file");
      return;
    }
    this.addFileContextItem(file);
  }

  public addFileContextItem(file: TFile): void {
    this.addContextItem({
      id: `ctx-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      type: "file",
      label: file.basename,
      value: file.path,
      extension: file.extension.toLowerCase(),
    });
  }

  public addFolderContextItem(folder: TFolder, isRecursive: boolean): void {
    const path = folder.path || "/";
    this.addContextItem({
      id: `ctx-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      type: "folder",
      label: folder.name || path,
      value: path,
      mimeType: isRecursive ? "recursive" : "files",
    });
  }

  private async handlePaste(event: ClipboardEvent): Promise<void> {
    // Clipboard items are only readable during the synchronous paste event.
    const files = Array.from(event.clipboardData?.items ?? [])
      .filter(item => item.type.startsWith("image/"))
      .map(item => item.getAsFile())
      .filter((file): file is File => !!file);
    if (!files.length) return;
    event.preventDefault();
    await this.attachImageFiles(files, "pasted image");
  }

  private async handleDrop(event: DragEvent): Promise<void> {
    event.preventDefault();
    this.inputEl?.removeClass("is-drag-over");
    const files = Array.from(event.dataTransfer?.files ?? []).filter(file => file.type.startsWith("image/"));
    const paths = this.extractVaultPaths(event.dataTransfer?.getData("text/plain") || "");
    for (const path of paths) {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) this.addFileContextItem(file);
    }
    if (paths.length || files.length) this.inputEl?.focus();
    if (files.length) await this.attachImageFiles(files, "dropped image");
  }

  private async attachImageFiles(files: File[], fallbackLabel: string): Promise<void> {
    const tab = this.activeTab;
    if (!tab) return;
    tab.attachmentReads = (tab.attachmentReads || 0) + 1;
    try {
      for (const file of files) {
        const dataUrl = await this.readFileAsDataUrl(file);
        if (this.viewClosed || !this.tabs.includes(tab)) return;
        const [, base64] = dataUrl.split(",", 2);
        if (!base64) throw new Error("Empty image");
        this.addContextItem({
          id: `ctx-img-${Date.now()}-${Math.random().toString(36).slice(2)}`,
          type: "image",
          label: file.name && file.name !== "image.png" ? file.name : fallbackLabel,
          value: base64,
          mimeType: file.type || "image/png",
        }, tab);
      }
    } finally {
      tab.attachmentReads--;
      this.scheduleTabTrim();
    }
  }

  private extractVaultPaths(text: string): string[] {
    const paths = new Set<string>();
    for (const line of text.split(/\r?\n/)) {
      const candidate = line.trim();
      if (!candidate) continue;
      let path = candidate;
      if (/^obsidian:\/\/open\?/i.test(candidate)) {
        const params = new URLSearchParams(candidate.slice(candidate.indexOf("?") + 1));
        const targetVault = params.get("vault");
        if (targetVault && targetVault !== this.app.vault.getName()) continue;
        path = params.get("file") || "";
      } else if (candidate.includes("%") && !(this.app.vault.getAbstractFileByPath(candidate) instanceof TFile)) {
        try { path = decodeURIComponent(candidate); } catch { continue; }
      }
      if (isVaultContextFilePath(path) && this.app.vault.getAbstractFileByPath(path) instanceof TFile) paths.add(path);
    }
    return [...paths];
  }

  private readFileAsDataUrl(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(reader.error || new Error("Failed to read pasted image"));
      reader.onabort = () => reject(new Error("Image read cancelled"));
      reader.readAsDataURL(file);
    });
  }

  /**
   * AGY's documented stream-json input accepts text content blocks only. Save
   * pasted/drop images into the vault and send their relative paths as text so
   * AGY can open them with its workspace file tools.
   */
  private async persistAgyImageAttachments(
    images: Array<{ data: string; mimeType: string }>
  ): Promise<string[]> {
    if (images.length === 0) return [];

    const existingFolder = this.app.vault.getAbstractFileByPath(AGY_IMAGE_ATTACHMENT_DIR);
    if (existingFolder && !(existingFolder instanceof TFolder)) {
      throw new Error(`Vault path is not a folder: ${AGY_IMAGE_ATTACHMENT_DIR}`);
    }
    if (!existingFolder) {
      try {
        await this.app.vault.createFolder(AGY_IMAGE_ATTACHMENT_DIR);
      } catch (error) {
        // Another tab may have created the same folder while we awaited it.
        if (!(this.app.vault.getAbstractFileByPath(AGY_IMAGE_ATTACHMENT_DIR) instanceof TFolder)) throw error;
      }
    }

    const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
    const paths: string[] = [];
    for (const [index, image] of images.entries()) {
      const extension = this.getAgyImageExtension(image.mimeType);
      const suffix = Math.random().toString(36).slice(2, 8);
      const imagePath = `${AGY_IMAGE_ATTACHMENT_DIR}/agy-${stamp}-${index + 1}-${suffix}.${extension}`;
      await this.app.vault.createBinary(
        imagePath,
        this.decodeBase64ToArrayBuffer(image.data)
      );
      paths.push(imagePath);
    }
    return paths;
  }

  private getAgyImageExtension(mimeType: string): string {
    const normalized = mimeType.toLowerCase().split(";", 1)[0];
    switch (normalized) {
      case "image/jpeg":
      case "image/jpg":
        return "jpg";
      case "image/gif":
        return "gif";
      case "image/webp":
        return "webp";
      case "image/bmp":
        return "bmp";
      case "image/svg+xml":
        return "svg";
      case "image/avif":
        return "avif";
      case "image/tiff":
        return "tiff";
      default:
        return "png";
    }
  }

  private decodeBase64ToArrayBuffer(value: string): ArrayBuffer {
    const commaIndex = value.indexOf(",");
    const base64 = (commaIndex >= 0 ? value.slice(commaIndex + 1) : value).replace(/\s/g, "");
    if (!base64) throw new Error("Image data is empty");

    let binary: string;
    try {
      binary = atob(base64);
    } catch {
      throw new Error("Image data is not valid base64");
    }
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes.buffer;
  }

  private buildAgyImagePrefix(paths: string[]): string {
    if (paths.length === 0) return "";
    const references = paths.map((imagePath) => `@${imagePath}`).join("\n");
    // The @-references are sufficient context for AGY. Avoid adding an
    // implementation-oriented sentence to the user's visible prompt/history.
    return `${references}\n\n`;
  }

  private addContextItem(item: ContextItem, tab = this.activeTab): void {
    const visible = tab === this.activeTab;
    const items = tab && !visible ? (tab.contextItems ??= []) : this.contextItems;
    if (items.some(existing => existing.type === item.type && existing.value === item.value)) return;
    items.push(item);
    if (!visible) return;
    if (tab) tab.contextItems = [...items];
    this.renderContextItems();
  }

  private removeContextItem(id: string): void {
    this.contextItems = this.contextItems.filter((item) => item.id !== id);
    if (this.activeTab) {
      this.activeTab.contextItems = this.contextItems.map((contextItem) => ({ ...contextItem }));
    }
    this.renderContextItems();
  }

  private clearContextItems(): void {
    this.contextItems = [];
    if (this.activeTab) this.activeTab.contextItems = [];
    this.renderContextItems();
  }

  private renderContextItems(): void {
    if (!this.contextRowEl) return;
    this.contextRowEl.empty();
    if (this.imagePreviewEl) this.imagePreviewEl.empty();

    // Split: images go to a dedicated large-thumbnail preview row;
    // files/folders/selections stay in the chip row.
    const images = this.contextItems.filter((i) => i.type === "image");
    const others = this.contextItems.filter((i) => i.type !== "image");

    if (this.imagePreviewEl) {
      this.imagePreviewEl.toggleClass("has-content", images.length > 0);
      const zoomItems: ImageZoomModalItem[] = images.map((imgItem) => ({
        src: `data:${imgItem.mimeType || "image/png"};base64,${imgItem.value}`,
        label: imgItem.label,
      }));
      images.forEach((item, index) => {
        const card = this.imagePreviewEl!.createDiv("pi-agent-image-card");
        const img = card.createEl("img", {
          cls: "pi-agent-image-card-thumb",
          attr: {
            src: zoomItems[index].src,
            title: item.label,
          },
        });
        img.onclick = (e) => {
          e.stopPropagation();
          new PimateImageZoomModal(
            this.app,
            zoomItems,
            index,
            this.plugin.settings.language !== "en"
          ).open();
        };
        const remove = card.createSpan({ text: "×", cls: "pi-agent-image-card-remove" });
        remove.onclick = (e) => {
          e.stopPropagation();
          this.removeContextItem(item.id);
        };
      });
    }

    this.contextRowEl.toggleClass("has-content", others.length > 0);
    for (const item of others) {
      const chip = this.contextRowEl.createSpan({ cls: "pi-agent-file-chip" });
      const fileExtension = item.extension || getVaultFileExtension(item.value);
      chip.createSpan({
        text:
          item.type === "selection"
            ? "▤"
            : item.type === "folder"
              ? "▦"
              : getVaultFileIcon(fileExtension),
        cls: "pi-agent-file-chip-icon",
      });
      chip.createSpan({ text: item.label, cls: "pi-agent-file-chip-name" });
      chip.setAttribute(
        "title",
        item.type === "file"
          ? `${item.value} · ${getVaultFileTypeLabel(fileExtension)}`
          : item.value
      );
      const remove = chip.createSpan({ text: "×", cls: "pi-agent-file-chip-remove" });
      remove.onclick = (event) => {
        event.stopPropagation();
        this.removeContextItem(item.id);
      };
      chip.onclick = () => {
        this.runAsync(async () => {
          if (item.type === "file") {
          const file = this.app.vault.getAbstractFileByPath(item.value);
          if (file instanceof TFile) await this.app.workspace.getLeaf(false).openFile(file);
        } else if (item.type === "folder") {
          // Open the first markdown file in the folder.
          const all = this.app.vault.getMarkdownFiles();
          const prefix = item.value === "/" ? "" : item.value + "/";
          const first = all.find((f) => {
            const parent = f.parent;
            if (!parent) return false;
            return item.value === "/"
              ? !f.path.includes("/")
              : f.path.startsWith(prefix) || parent.path === item.value;
          });
          if (first) {
            const leaf = this.app.workspace.getLeaf(false);
            await leaf.openFile(first);
          } else {
            const fileExplorer = this.app.workspace.getLeavesOfType("file-explorer")[0];
            if (fileExplorer) {
              this.app.workspace.setActiveLeaf(fileExplorer);
            }
          }
        } else {
            new ContextPreviewModal(this.app, item).open();
          }
        });
      };
    }
  }

  /**
   * Resolve safe `@999agy对话图片/...` references in AGY user messages back into
   * Vault-backed image items for live and history bubble thumbnails.
   */
  private resolveAgyVaultImagesFromText(text: string): MessageImage[] {
    const vault = (this.app as { vault?: { getAbstractFileByPath?: (p: string) => unknown; getResourcePath?: (f: any) => string } } | undefined)?.vault;
    if (!vault || typeof vault.getAbstractFileByPath !== "function" || typeof vault.getResourcePath !== "function") {
      return [];
    }
    const paths = extractAgyVaultImagePaths(text);
    const out: MessageImage[] = [];
    for (const vaultPath of paths) {
      const file = vault.getAbstractFileByPath(vaultPath) as { path?: string; name?: string; children?: unknown } | null;
      if (!file || Array.isArray(file.children)) continue;
      if (file instanceof TFile || (typeof file.path === "string" && !file.children)) {
        const src = vault.getResourcePath(file);
        if (src) {
          out.push({
            src,
            vaultPath,
            label: file.name || basename(vaultPath),
          });
        }
      }
    }
    return out;
  }

  /**
   * Render image attachments at the top of a user message bubble.
   * Mirrors Claudian's layout: image(s) above the text prompt, click to zoom.
   */
  private renderUserMessageImages(
    msg: RenderedMessage,
    images: MessageImage[]
  ): void {
    // An optimistic queued bubble may already have previews when Pi echoes
    // its normalized images. Reuse its attachment row instead of duplicating it.
    const existing = Array.from(msg.el.children).find((child) =>
      child.classList.contains("pi-agent-message-attachments")
    ) as HTMLElement | undefined;
    const attachments = existing ?? msg.el.createDiv("pi-agent-message-attachments");
    attachments.empty();
    // Move the attachments block above the text content.
    msg.el.insertBefore(attachments, msg.contentEl);

    const rawText = msg.el.getAttribute("data-raw-content") || msg.contentEl.textContent || "";
    const agyVaultPaths = extractAgyVaultImagePaths(rawText);
    const zoomItems: ImageZoomModalItem[] = [];
    const resolvedImages: Array<{ src: string; itemIndex: number; label: string }> = [];

    images.forEach((img, idx) => {
      const src = img.src || (img.data ? `data:${img.mimeType || "image/png"};base64,${img.data}` : "");
      if (!src) return;
      const vaultPath = img.vaultPath || agyVaultPaths[idx];
      const label = img.label || (vaultPath ? basename(vaultPath) : `Image ${zoomItems.length + 1}`);
      const itemIndex = zoomItems.length;
      zoomItems.push({ src, label, vaultPath });
      resolvedImages.push({ src, itemIndex, label });
    });

    const isZh = this.plugin?.settings?.language !== "en";
    for (const entry of resolvedImages) {
      const card = attachments.createDiv("pi-agent-message-image");
      const el = card.createEl("img", {
        attr: {
          src: entry.src,
          alt: entry.label || "Attached image",
          title: isZh ? "点击放大查看细节" : "Click to zoom",
          loading: "lazy",
          decoding: "async",
        },
      });
      const openZoom = (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        new PimateImageZoomModal(this.app, zoomItems, entry.itemIndex, isZh).open();
      };
      card.onclick = openZoom;
      el.onclick = openZoom;
    }
  }

  private stripRecentContextGuard(text: string): string {
    return text
      .replace(/<recent_context_guard>[\s\S]*?<\/recent_context_guard>\s*/g, "")
      .trim();
  }


  private buildContextPrefix(): string {
    const fileItems = this.contextItems.filter((item) => item.type === "file");
    const folderItems = this.contextItems.filter((item) => item.type === "folder");
    const selectionItems = this.contextItems.filter((item) => item.type === "selection");
    const fileText = fileItems.map((item) => `@${item.value}`).join(" ");
    const folderText = folderItems
      .map((item) => `Folder @${item.value}`)
      .join("\n\n");
    const selectionText = selectionItems
      .map((item, index) => `Selection ${index + 1}:\n${item.value}`)
      .join("\n\n");
    const parts = [fileText, folderText, selectionText].filter(Boolean);
    return parts.length ? `${parts.join("\n\n")}\n\n` : "";
  }

  private listFolderFiles(folderPath: string, recursive: boolean): string[] {
    const allFiles = this.app.vault.getMarkdownFiles();
    const out: string[] = [];
    for (const f of allFiles) {
      const parent = f.parent;
      if (!parent) continue;
      const parentPath = parent.path || "/";
      if (
        parentPath === folderPath ||
        (recursive &&
          parentPath.startsWith(folderPath === "/" ? "/" : folderPath + "/"))
      ) {
        out.push(f.path);
      }
    }
    return out;
  }

  private getImagePayloads(): Array<{ type: string; data: string; mimeType: string }> {
    return this.contextItems
      .filter((item) => item.type === "image")
      .map((item) => ({
        type: "image",
        data: item.value,
        mimeType: item.mimeType || "image/png",
      }));
  }

  private async refreshStateDisplay(
    expectedTab: ChatTab | null = this.activeTab,
    expectedClient: AgentClient | null = expectedTab?.client ?? this.client
  ): Promise<void> {
    const tab = expectedTab;
    const client = expectedClient;
    if (!tab || !client) return;
    try {
      await this.syncTabStateFromPi(tab);
      if (!this.isCurrentTabClient(tab, client)) return;

      await this.refreshContextUsageDisplay(tab, client);
      if (!this.isCurrentTabClient(tab, client)) return;

      // 预热可用模型列表缓存，确保点击弹出时能“秒开”且不阻塞用户
      client.getAvailableModels().then(res => {
        if (this.isCurrentTabClient(tab, client) && res.success && res.data) {
          const engine = tab.engine || this.plugin.settings.defaultEngine || "pi";
          this.setModelsCacheForEngine(engine, (res.data.models || []) as PiModel[]);
        }
      }).catch(() => {});
    } catch {
      // Non-fatal; UI can still function without state display.
    }
  }

  private async refreshContextUsageDisplay(
    expectedTab: ChatTab | null = this.activeTab,
    expectedClient: AgentClient | null = expectedTab?.client ?? this.client
  ): Promise<void> {
    const tab = expectedTab;
    const client = expectedClient;
    if (!tab || !client || !this.footerContextEl || tab.changingSession) return;
    const seq = tab.statsSeq = (tab.statsSeq ?? 0) + 1;
    const current = () => tab.statsSeq === seq && this.isCurrentTabClient(tab, client);
    try {
      const result = client.engine === "antigravity"
        ? await (client as AgyAgentClient).getSessionStats({ includeHistory: false })
        : await client.getSessionStats();
      if (!current()) return;
      if (result.success) {
        const { sessionFile, sessionId, label } = tab;
        this.updateActiveTabSessionInfo(result.data as any, tab);
        if (sessionFile !== tab.sessionFile || sessionId !== tab.sessionId || label !== tab.label) {
          await this.persistSessionTabs();
        }
        if (!current()) return;
      }
      const usage = (result.data as any)?.contextUsage;
      if (result.success && usage?.percent != null) {
        this.updateContextMeter(Number(usage.percent), `Context: ${usage.tokens ?? "?"}/${usage.contextWindow ?? "?"}`);
      } else {
        this.updateContextMeter(null, "Context usage");
      }
    } catch {
      if (current()) {
        this.updateContextMeter(null, "Context usage");
      }
    }
  }

  private isCurrentTabClient(
    tab: ChatTab | null,
    client: AgentClient | null
  ): boolean {
    return !this.viewClosed && !!tab && !!client && this.activeTab === tab && tab.client === client && this.client === client;
  }

  private updateContextMeter(percent: number | null, title: string): void {
    if (!this.footerContextEl || !this.footerContextFillEl || !this.footerContextPercentEl) return;
    const circumference = 2 * Math.PI * 8;
    this.footerContextFillEl.setAttribute("stroke-dasharray", `${circumference}`);
    if (percent == null || Number.isNaN(percent)) {
      this.footerContextPercentEl.setText("");
      this.footerContextFillEl.setAttribute("stroke-dashoffset", `${circumference}`);
      this.footerContextEl.removeClass("warning");
      this.footerContextEl.removeClass("danger");
      this.footerContextEl.setAttribute("title", title);
      return;
    }
    const clamped = Math.max(0, Math.min(100, percent));
    this.footerContextFillEl.setAttribute("stroke-dashoffset", `${circumference * (1 - clamped / 100)}`);
    this.footerContextPercentEl.setText(`${Math.round(clamped)}%`);
    this.footerContextEl.toggleClass("warning", clamped >= 70 && clamped < 85);
    this.footerContextEl.toggleClass("danger", clamped >= 85);
    this.footerContextEl.setAttribute("title", title);
  }

  private updateActiveTabSessionInfo(data: any, expectedTab?: ChatTab): void {
    const tab = expectedTab || this.activeTab;
    if (!tab || !data) return;
    if (typeof data.sessionFile === "string") tab.sessionFile = data.sessionFile;
    if (typeof data.sessionId === "string") tab.sessionId = data.sessionId;
    const pendingTitle = tab.pendingManualTitle || tab.pendingAutoTitle;
    const agyConversationId = tab.engine === "antigravity" ? this.getAgyConversationId(tab) : "";
    if (pendingTitle && (tab.sessionFile || agyConversationId || (tab.engine === "dsh" && tab.sessionId))) {
      tab.pendingAutoTitle = undefined;
      void this.persistAutoSessionTitle(tab, pendingTitle);
    }
    const maybeName = data.name || data.sessionName || data.title;
    if (!pendingTitle && typeof maybeName === "string" && maybeName.trim()) {
      tab.label = maybeName.trim().slice(0, 24);
      this.renderTabs();
    }
  }

  private async persistSessionTabs(): Promise<void> {
    this.plugin.settings.sessionTabs = this.tabs.map((tab) => ({
      label: tab.label,
      showNumberOnly: tab.showNumberOnly,
      pendingManualTitle: tab.pendingManualTitle,
      piHasMessages: tab.engine === "pi" ? tab.piHasMessages : undefined,
      sessionFile: tab.sessionFile,
      sessionId: tab.sessionId,
      engine: tab.engine,
      modelProvider: tab.modelProvider,
      modelId: tab.modelId,
      thinkingLevel: tab.thinkingLevel,
      agyOrchestratorPlannerEffort: tab.agyOrchestrator?.plannerEffort,
      agyOrchestratorExecutorModel: tab.agyOrchestrator?.executorModel,
      agyOrchestratorExecutorEffort: tab.agyOrchestrator?.executorEffort,
    }));
    const activeIndex = this.tabs.findIndex((tab) => tab.id === this.activeTabId);
    this.plugin.settings.activeTabIndex = activeIndex >= 0 ? activeIndex : 0;
    this.plugin.settings.activeSessionFile = this.activeTab?.sessionFile || "";
    await this.plugin.saveSettings();
  }

  public refreshEngineVisibility(): void {
    this.updateEngineDisplay();
    this.agyDisablePending = false;
    if (this.viewClosed || this.plugin.settings.enableAntigravity !== false) return;
    for (const tab of this.tabs) {
      if (tab.engine !== "antigravity") continue;
      if (this.engineSwitchBlocked(tab)) this.agyDisablePending = true;
      else this.runAsync(() => this.switchTabEngine(tab, "pi"));
    }
  }

  private updateEngineDisplay(): void {
    const button = this.footerEngineButton;
    if (!button) return;
    const isZh = this.plugin.settings.language === "zh";
    const brand = AGENT_BRANDS[this.activeTab?.engine ?? this.preferredEngine()];
    const label = isZh ? `切换智能体（当前为 ${brand.fullName}）` : `Switch agent (current: ${brand.fullName})`;
    const [icon, name, shortName] = button.children;
    if (button.dataset.agentIcon !== brand.icon) {
      setIcon(icon as HTMLElement, brand.icon);
      button.dataset.agentIcon = brand.icon;
    }
    name.textContent = brand.label;
    shortName.textContent = brand.shortLabel;
    button.setAttribute("title", label);
    button.setAttribute("aria-label", label);
  }

  private toggleEngineMenu(anchorEl: HTMLElement): void {
    const tab = this.activeTab;
    if (!tab) return;
    const currentEngine = tab.engine ?? this.preferredEngine();
    const menu = new Menu().setUseNativeMenu(false);

    for (const engine of ["pi", "antigravity", "dsh"] as const) {
      if (engine === "antigravity" && this.plugin.settings.enableAntigravity === false) continue;
      const brand = AGENT_BRANDS[engine];
      menu.addItem((item) => item
        .setTitle(brand.label)
        .setIcon(brand.icon)
        .setChecked(currentEngine === engine)
        .onClick(() => {
          if (currentEngine !== engine) this.runAsync(() => this.switchTabEngine(tab, engine));
        }));
    }

    const rect = anchorEl.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.top - 10 }, anchorEl.ownerDocument);
  }

  private engineSwitchBlocked(tab: ChatTab): boolean {
    return !!(tab.isStreaming || tab.sendsInFlight || tab.isCompacting || tab.reloadInFlight ||
      tab.changingSession || tab.attachmentReads || tab.abortInFlight || tab.hardSteerInFlight ||
      tab.queueCount || tab.pendingUIRequests?.length ||
      (tab.client instanceof DshAgentClient && tab.client.isSwitchingSession()));
  }

  private async switchTabEngine(tab: ChatTab, newEngine: AgentEngine): Promise<void> {
    if (this.viewClosed || !this.tabs.includes(tab) || tab.engine === newEngine ||
        (newEngine === "antigravity" && this.plugin.settings.enableAntigravity === false)) return;
    const isZh = this.plugin.settings.language === "zh";
    if (this.engineSwitchBlocked(tab)) {
      new Notice(isZh ? "请等当前会话任务完成后再切换智能体。" : "Wait for the current session's work to finish before switching agents.");
      return;
    }

    this.detachTabClient(tab, false);
    tab.engine = newEngine;

    this.clearPreviousSessionState(tab);
    tab.label = "";
    tab.sessionFile = undefined;
    tab.sessionId = undefined;
    tab.restored = false;
    tab.piModelMeta = null;

    if (newEngine === "dsh") {
      tab.modelProvider = "dsh";
      tab.modelId = "";
      tab.thinkingLevel = "";
      tab.agyOrchestrator = undefined;
    } else if (newEngine === "antigravity") {
      const clamped = clampAgyEffortForModel(
        this.plugin.settings.agyModel || DEFAULT_AGY_MODEL_ID,
        this.plugin.settings.agyEffort || "high",
        this.agyModelsCache
      );
      tab.modelProvider = "antigravity";
      tab.modelId = clamped.modelId;
      tab.thinkingLevel = clamped.effort;
      tab.agyOrchestrator = normalizeAgyOrchestratorConfig({
        plannerEffort: this.plugin.settings.agyOrchestratorPlannerEffort,
        executorModel: this.plugin.settings.agyOrchestratorExecutorModel,
        executorEffort: this.plugin.settings.agyOrchestratorExecutorEffort,
      });
      tab.piModelMeta = buildAgyModelMeta(clamped.modelId, this.agyModelsCache);
    } else {
      tab.modelProvider = this.plugin.settings.provider;
      tab.modelId = this.plugin.settings.modelId;
      tab.thinkingLevel = this.plugin.settings.thinkingLevel;
      tab.agyOrchestrator = undefined;
    }

    await this.connectFreshTab(tab);
  }

  private async connectFreshTab(tab: ChatTab): Promise<void> {
    const isZh = this.plugin.settings.language === "zh";
    const newEngine = tab.engine ?? "pi";
    const name = AGENT_BRANDS[newEngine].fullName;
    const transition: NonNullable<ChatTab["engineSwitch"]> = {
      ready: Promise.resolve().then(async () => {
        if (tab.engineSwitch !== transition) return null;
        try {
          await this.ensureTabClient(tab);
          if (this.viewClosed || !this.tabs.includes(tab) || tab.engineSwitch !== transition) return null;
          const client = tab.client;
          if (this.activeTab === tab) {
            this.client = client;
            if (client) {
              this.renderActiveTabRuntimeStatus();
              this.renderActiveTabModelAndEffort();
              this.renderActiveTabSpeed();
              void this.refreshStateDisplay(tab, client);
              void this.loadAvailableCommands(client);
              if (newEngine === "dsh" && this.isHistoryOpen) void this.renderHistoryPanel();
            }
            this.updateButtons();
          }
          return client;
        } finally {
          if (tab.engineSwitch === transition) {
            tab.engineSwitch = undefined;
            this.scheduleTabTrim();
          }
        }
      }),
    };
    tab.engineSwitch = transition;
    if (this.activeTab === tab) {
      ++this.tabSwitchSeq;
      this.client = null;
      this.isStreaming = false;
      this.closeModelPopup();
      this.closeEffortPopup();
      this.closeCommandDropdown();
      this.forkMessagesByEntryId.clear();
      this.forkScopeVersion++;
      this.pendingQueuedMessages = [];
      this.availableCommands = builtinCommandsFor(tab.engine);
      this.commandCatalogClient = null;
      this.resetTabTranscriptView();
      this.updateContextMeter(null, "Context usage");
      this.renderActiveTabModelAndEffort();
      this.setStatus(isZh ? `正在连接 ${name}…` : `Starting ${name}…`, "thinking");
      this.updateButtons();
      if (this.isHistoryOpen) void this.renderHistoryPanel();
    }
    this.renderTabs();
    await Promise.all([transition.ready, this.persistSessionTabs()]);
  }

  private updateModelDisplay(provider: string, modelId: string): void {
    if (!this.footerModelLabel) return;
    const isAgy =
      provider === "antigravity" ||
      (this.activeTab?.engine || this.plugin.settings.defaultEngine) === "antigravity";
    const shortName = isAgy
      ? formatAgyModelDisplayName(modelId, this.agyModelsCache).slice(0, 24)
      : modelId
          .replace(/^claude-/, "")
          .replace(/^gemini-/, "Gemini ")
          .replace(/^gpt-/, "GPT-")
          .replace(/^deepseek-/, "DeepSeek ")
          .slice(0, 22);
    this.footerModelLabel.setText(shortName || provider);
    this.footerModelLabel.setAttribute("title", `${provider}/${modelId}`);
  }

  public refreshSmartReviewToggle(): void {
    this.updateSmartReviewToggleUI();
  }

  private updateSmartReviewToggleUI(): void {
    if (!this.smartReviewToggleEl) return;
    const isEnabled = this.plugin.settings.smartReviewEnabled === true;
    const isZh = this.plugin.settings.language === "zh";
    this.smartReviewToggleEl.setText(isZh ? "审" : "Review");
    this.smartReviewToggleEl.setAttribute(
      "title",
      isEnabled
        ? isZh
          ? "智能审核已开启：长任务会自检并优化后再输出"
          : "Smart review on: long tasks self-check before replying"
        : isZh
          ? "智能审核已关闭"
          : "Smart review off"
    );
    this.smartReviewToggleEl.toggleClass("is-enabled", isEnabled);
  }

  async insertLastAssistantIntoActiveNote(): Promise<void> {
    const client = this.client;
    const tab = this.activeTab;
    const seq = this.tabSwitchSeq;
    if (!client) return;

    const target = () => {
      const workspace = this.app.workspace;
      const active = workspace.getActiveViewOfType(MarkdownView);
      if (active) return active;
      const file = workspace.getActiveFile();
      const views = workspace.getLeavesOfType("markdown")
        .map(leaf => leaf.view)
        .filter((view): view is MarkdownView => view instanceof MarkdownView && (!file || view.file === file));
      return views.length === 1 ? views[0] : null;
    };
    const activeMarkdown = target();
    const editor = activeMarkdown?.editor;
    if (!editor) {
      new Notice("Open a markdown note first");
      return;
    }

    try {
      const file = activeMarkdown.file;
      const selection = editor.getSelection();
      const from = editor.getCursor("from");
      const to = editor.getCursor("to");
      const result = await client.getLastAssistantText();
      if (!this.isCurrentTabClient(tab, client) || seq !== this.tabSwitchSeq) return;
      const nowFrom = editor.getCursor("from");
      const nowTo = editor.getCursor("to");
      if (target() !== activeMarkdown || activeMarkdown.file !== file || activeMarkdown.editor !== editor ||
          nowFrom.line !== from.line || nowFrom.ch !== from.ch || nowTo.line !== to.line || nowTo.ch !== to.ch ||
          selection !== editor.getSelection()) {
        new Notice("The note or selection changed. Insert the response again at the intended position.");
        return;
      }
      const text = (result.data as any)?.text as string | null | undefined;
      if (!result.success || !text) {
        new Notice("No Pimate response to insert");
        return;
      }
      editor.replaceSelection(text);
      new Notice("Inserted last Pimate response");
    } catch (err) {
      new Notice(`Insert failed: ${(err as Error).message}`);
    }
  }

  public async refreshThinkingVisibility(): Promise<void> {
    if (this.activeTab?.isStreaming) return;
    await this.reloadMessagesFromClient();
  }

  private async reloadMessagesFromClient(
    options: { forceRpc?: boolean } = {}
  ): Promise<void> {
    await this.loadMessages({ ...options, replace: true });
  }

  private async loadMessages(
    options: {
      forceRpc?: boolean;
      expectedTab?: ChatTab | null;
      expectedClient?: AgentClient | null;
      expectedSwitchSeq?: number;
      replace?: boolean;
    } = {}
  ): Promise<void> {
    const tab = options.expectedTab ?? this.activeTab;
    const client = options.expectedClient ?? tab?.client ?? this.client;
    const request = ++this.historyLoadSeq;
    const isCurrentRequest = (): boolean =>
      !this.viewClosed && request === this.historyLoadSeq &&
      !!tab &&
      !!client &&
      this.isCurrentTabClient(tab, client) &&
      (options.expectedSwitchSeq === undefined || this.tabSwitchSeq === options.expectedSwitchSeq);

    if (!tab || !client || !isCurrentRequest()) return;

    // Decide source: prefer direct file read (fast, paginated) when we
    // have a known sessionFile. Falls back to RPC for sessions that live
    // only in memory (e.g. --no-session) or when the file is missing.
    const filePath = tab?.sessionFile;
    const limit = this.plugin.settings.maxHistoryDisplay;
    let messages: any[] = [];
    let total = 0;
    let usedFile = false;
    let branchHistory: any[] | null = null;
    let partialHistory = false;
    let dshCursor: DshHistoryCursor | undefined;
    let loadedDshPage = false;

    // A normal session load is allowed to use the fast JSONL path; do not let
    // a branch cache from the previously active tab leak into its pager.
    if (options.forceRpc) {
      let fastLinear: { messages: any[]; total: number; isLinear: boolean } | null = null;
      if (
        (!tab.engine || tab.engine === "pi") &&
        !tab.requiresBranchHistoryRpc &&
        filePath &&
        existsSync(filePath)
      ) {
        try {
          if (statSync(filePath).size >= PI_LINEAR_FAST_PATH_MIN_BYTES) {
            fastLinear = this.scanPiSessionFileChunked(filePath, limit, { requireLinear: true });
          }
        } catch {
          fastLinear = null;
        }
      }
      if (fastLinear !== null) {
        messages = fastLinear.messages;
        total = fastLinear.total;
        usedFile = true;
        branchHistory = null;
        tab.requiresBranchHistoryRpc = false;
      } else {
        let branchMessages: any[];
        try {
          branchMessages = await this.readActiveBranchFromPi(tab, client);
        } catch {
          if (isCurrentRequest()) this.reportHistoryLoadFailure();
          return;
        }
        if (!isCurrentRequest()) return;
        const compactedBranch = branchMessages.map((m) => this.compactHistoryMessageForMemory(m));
        branchHistory = compactedBranch;
        total = compactedBranch.length;
        messages = limit > 0 ? compactedBranch.slice(-limit) : compactedBranch;
      }
    }

    // Prefer direct jsonl reads when possible. During streaming, RPC getMessages
    // can contend with live generation on the same subprocess and make large
    // model replies feel slower; missed live deltas are recovered by
    // ensureAssistantStreamMessage().
    if (!options.forceRpc && filePath && client.engine !== "antigravity") {
      const fileResult = this.readLastMessagesFromFile(filePath, limit);
      if (fileResult.total > 0) {
        messages = fileResult.messages;
        total = fileResult.total;
        partialHistory = Boolean(fileResult.truncated);
        usedFile = true;
      }
    }
    if (!options.forceRpc && !usedFile) {
      try {
        const agyLimit = limit > 0 ? limit : 0;
        const dshPage = client.engine === "dsh" && limit > 0
          ? await (client as DshAgentClient).getHistoryPage(limit)
          : undefined;
        loadedDshPage = dshPage !== undefined;
        dshCursor = dshPage?.next;
        const result = dshPage
          ? { success: true, data: { messages: dshPage.messages, partialHistory: !!dshCursor } }
          : client.engine === "antigravity"
            ? await (client as AgyAgentClient).getMessages({ limit: agyLimit })
            : await client.getMessages();
        if (!isCurrentRequest()) return;
        if (result.success && result.data) {
          const rpcMessages = (result.data as any).messages;
          if (!Array.isArray(rpcMessages)) throw new Error("Invalid history response");
          const compactedRpc = rpcMessages.map((m: any) => this.compactHistoryMessageForMemory(m));
          partialHistory =
            Boolean(dshCursor) || (client.engine === "antigravity" &&
            Boolean((result.data as any).partialHistory ?? (result.data as any).hasMoreHistory));
          if (client.engine !== "pi" && !partialHistory) branchHistory = compactedRpc;
          const reportedTotal = Number((result.data as any).totalMessages);
          total = Number.isFinite(reportedTotal) && reportedTotal >= compactedRpc.length
            ? reportedTotal
            : compactedRpc.length;
          messages = limit > 0 && !loadedDshPage ? compactedRpc.slice(-limit) : compactedRpc;
        } else {
          throw new Error("Could not load session history");
        }
      } catch {
        if (isCurrentRequest()) this.reportHistoryLoadFailure();
        return;
      }
    }

    if (!isCurrentRequest()) return;
    // A new turn may have started while history was in flight. Never erase
    // visible live deltas with an earlier snapshot; settled will reconcile it.
    if (options.replace && tab.isStreaming) return;

    if (!tab.isStreaming && (branchHistory !== null || usedFile || client.engine === "antigravity")) {
      const sourceMessages = branchHistory ?? messages;
      const snapshotMessages = limit > 0 && sourceMessages.length > limit
        ? sourceMessages.slice(-limit)
        : sourceMessages;
      const snapshotComplete =
        !partialHistory &&
        branchHistory !== null &&
        snapshotMessages.length === sourceMessages.length;
      tab.historySnapshot = {
        client,
        sessionFile: tab.sessionFile,
        sessionId: tab.sessionId,
        messages: snapshotMessages,
        total,
        complete: snapshotComplete,
        partialHistory,
      };
    }

    if (options.replace) {
      this.resetActiveRenderState();
      this.clearChatContainer();
      this.renderedMessages = [];
      this.historyBannerEl = null;
      this.renderEmptyState();
    }
    const releaseLinearPiBranchHistory =
      (!tab.engine || tab.engine === "pi") &&
      !tab.requiresBranchHistoryRpc &&
      Boolean(filePath) &&
      branchHistory !== null &&
      branchHistory.length > messages.length;
    this.activeBranchHistory = releaseLinearPiBranchHistory ? null : branchHistory;
    this.historyShownCount = messages.length;
    this.historyTotalCount = total;
    this.historyHasMoreRemote = partialHistory;
    this.agyHistoryBefore = undefined;
    this.dshHistoryCursor = dshCursor;
    if (loadedDshPage) this.historyPrependInsertIndex = this.renderedMessages.length;
    try {
      this.renderHistoryMessages(messages, Boolean(loadedDshPage), !tab.isStreaming);
      if (!loadedDshPage && !tab.isStreaming && tab.piFailure && client.engine === "pi") {
        const lastRendered = this.renderedMessages.at(-1);
        if (!lastRendered?.contentEl?.querySelector(".pi-agent-error-block")) {
          const reply = this.addMessage("assistant", "");
          const block = reply.contentEl.createDiv("pi-agent-error-block");
          block.createSpan({ text: tab.piFailure });
          const lastMsg = messages.at(-1);
          if (lastMsg?.role === "user") {
            this.addPiRetryButton(block, lastMsg as PiHistoryMessage, reply);
          }
        }
      }
    } finally {
      if (loadedDshPage) this.historyPrependInsertIndex = 0;
    }
    this.renderHistoryBanner();
    this.scrollToBottom(true, true);
  }

  private reportHistoryLoadFailure(): void {
    new Notice(this.plugin.settings.language === "zh"
      ? "历史加载失败，当前已显示内容已保留。请稍后重试。"
      : "History could not be loaded. Existing content was kept; please retry later.");
  }

  /** Append more history (e.g. when user clicks "Load earlier"). */
  private async loadMoreHistory(moreBy: number): Promise<void> {
    const tab = this.activeTab;
    const loadAll = !Number.isFinite(moreBy) || moreBy <= 0;
    const newLimit = loadAll ? 0 : this.historyShownCount + moreBy;
    let allMessages: any[];
    let total: number;

    let earlierPage = false;
    if (this.historyHasMoreRemote && (tab?.client?.engine === "antigravity" || tab?.client?.engine === "dsh")) {
      const client = tab.client;
      const shown = this.historyShownCount;
      const request = this.historyLoadSeq;
      const switchSeq = this.tabSwitchSeq;
      const isCurrent = () => !this.viewClosed && this.activeTab === tab && tab.client === client
        && this.historyLoadSeq === request && this.tabSwitchSeq === switchSeq && this.historyShownCount === shown;
      try {
        if (client.engine === "antigravity") {
          const page = await client.getOlderHistoryPage(shown, loadAll ? 0 : moreBy, this.agyHistoryBefore);
          if (!isCurrent()) return;
          allMessages = page.messages;
          total = page.total;
          this.agyHistoryBefore = page.before;
          this.historyHasMoreRemote = page.before > 0;
        } else {
          if (!this.dshHistoryCursor) return;
          const pages: any[][] = [];
          let cursor: DshHistoryCursor | undefined = this.dshHistoryCursor;
          do {
            const page: Awaited<ReturnType<DshAgentClient["getHistoryPage"]>> =
              await (client as DshAgentClient).getHistoryPage(loadAll ? 100 : moreBy, cursor);
            if (!isCurrent()) return;
            pages.push(page.messages);
            cursor = page.next;
          } while (loadAll && cursor);
          allMessages = pages.reverse().flat();
          this.dshHistoryCursor = cursor;
          this.historyHasMoreRemote = Boolean(cursor);
          total = shown + allMessages.length;
        }
      } catch {
        if (isCurrent()) this.reportHistoryLoadFailure();
        return;
      }
      earlierPage = true;
    } else if (this.activeBranchHistory !== null) {
      allMessages = this.activeBranchHistory;
      total = allMessages.length;
    } else {
      if (!tab?.sessionFile) return;
      const fileResult = this.readLastMessagesFromFile(tab.sessionFile, newLimit, { tailOnly: false });
      allMessages = fileResult.messages;
      total = fileResult.total;
      this.historyHasMoreRemote = false;
    }

    const visibleMessages = !earlierPage && this.activeBranchHistory !== null && newLimit > 0
      ? allMessages.slice(-newLimit)
      : allMessages;
    const newCount = earlierPage ? this.historyShownCount + visibleMessages.length : visibleMessages.length;
    if (newCount <= this.historyShownCount) {
      this.historyTotalCount = total;
      this.historyHasMoreRemote = false;
      this.renderHistoryBanner();
      new Notice("No more messages to load");
      return;
    }
    const newOnes = earlierPage ? visibleMessages : visibleMessages.slice(0, newCount - this.historyShownCount);
    const chat = this.chatContainer;
    const oldScrollHeight = chat?.scrollHeight || 0;
    const oldScrollTop = chat?.scrollTop || 0;
    this.historyPrependAnchorEl = this.historyBannerEl?.nextElementSibling as HTMLElement | null;
    this.historyPrependInsertIndex = 0;
    try {
      this.renderHistoryMessages(newOnes, true, false, visibleMessages[newOnes.length]);
    } finally {
      this.historyPrependAnchorEl = null;
      this.historyPrependInsertIndex = 0;
    }
    this.historyShownCount = newCount;
    this.historyTotalCount = total;
    this.renderHistoryBanner();
    if (chat) {
      chat.scrollTop = oldScrollTop + (chat.scrollHeight - oldScrollHeight);
    }
  }

  /** Render the "Showing N of M" + "Load earlier" banner above the chat. */
  private renderHistoryBanner(): void {
    if (!this.chatContainer) return;
    if (this.historyBannerEl) this.historyBannerEl.remove();
    this.historyBannerEl = null;
    if (this.historyTotalCount <= this.historyShownCount && !this.historyHasMoreRemote) return;

    const banner = this.chatContainer.createDiv("pi-agent-history-banner");
    const text = banner.createSpan("pi-agent-history-banner-text");
    text.setText(
      this.historyHasMoreRemote
        ? `Showing the latest ${this.historyShownCount} messages (earlier history available)`
        : `Showing the latest ${this.historyShownCount} of ${this.historyTotalCount} messages`
    );
    const btn = banner.createEl("button", {
      text: "Load 50 more",
      cls: "pi-agent-history-banner-btn",
    });
    btn.onclick = () => {
      btn.setText("Loading…");
      btn.disabled = true;
      void this.loadMoreHistory(50).finally(() => {
        btn.setText("Load 50 more");
        btn.disabled = false;
      });
    };
    const allBtn = banner.createEl("button", {
      text: "Load all",
      cls: "pi-agent-history-banner-btn pi-agent-history-banner-btn-secondary",
    });
    allBtn.onclick = () => {
      allBtn.setText("Loading…");
      allBtn.disabled = true;
      void this.loadMoreHistory(Infinity).finally(() => {
        allBtn.setText("Load all");
        allBtn.disabled = false;
      });
    };
    this.chatContainer.prepend(banner);
    this.historyBannerEl = banner;
  }

  private finalizeAssistantMessageVisibility(message: RenderedMessage): void {
    const hasText = !!message.contentEl.querySelector(".pi-agent-text-block");
    const thinkingBlocks = Array.from(
      message.contentEl.querySelectorAll(".pi-agent-thinking-block")
    ) as HTMLElement[];
    const hasThinking = thinkingBlocks.some((block) => {
      const content = block.querySelector(".pi-agent-thinking-content") as HTMLElement | null;
      return !!content?.textContent?.trim();
    });
    const hasTool = !!message.contentEl.querySelector(".pi-agent-tool-block");
    const hasError = !!message.contentEl.querySelector(".pi-agent-error-block");

    for (const block of thinkingBlocks) {
      const content = block.querySelector(".pi-agent-thinking-content") as HTMLElement | null;
      if (!content?.textContent?.trim()) block.remove();
    }

    if (!hasText && !hasThinking && !hasTool && !hasError) {
      this.removeRenderedMessage(message);
      this.renderedMessages = this.renderedMessages.filter((m) => m !== message);
      return;
    }

    message.el.toggleClass("is-tool-only", hasTool && !hasText && !hasThinking);
  }

  private piFailureText(error: unknown): string {
    const zh = this.plugin.settings.language !== "en";
    const reason = typeof error === "string" ? error : "";
    if (/connect timeout|UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT/i.test(reason)) {
      return zh ? "⚠️ Pi 连接模型超时，请检查网络和代理设置。" : "⚠️ Pi connection timed out. Check your network and proxy.";
    }
    if (/401|unauthorized|authentication/i.test(reason)) {
      return zh ? "⚠️ Pi 模型认证失败，请检查登录状态。" : "⚠️ Pi authentication failed. Check your sign-in.";
    }
    return zh ? "⚠️ Pi 未能完成本轮请求。" : "⚠️ Pi could not complete this turn.";
  }

  private filterPiHistoryMessages(messages: any[]): any[] {
    const out: any[] = [];
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (msg?.omittedAttempt) continue;
      const next = messages[i + 1];
      if (
        msg?.role === "assistant" &&
        msg?.stopReason === "error" &&
        !msg?.content?.length &&
        next?.role === "assistant"
      ) {
        continue;
      }
      out.push(msg);
    }
    return out;
  }

  private renderHistoryMessages(messages: any[], prependHistory = false, allowRetry = false, nextPage?: any): void {
    const pi = (this.activeTab?.engine ?? "pi") === "pi";
    let previousUser: PiHistoryMessage | undefined;
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (pi && msg.omittedAttempt) continue;
      const failed = pi && msg.role === "assistant" && msg.stopReason === "error";
      const next = messages[i + 1] ?? nextPage;
      // Pi persists each attempt. Hide empty attempts superseded by a later reply.
      if (failed && !msg.content?.length && next?.role === "assistant") continue;
      const retryUser = failed && allowRetry && !prependHistory && !next && !msg.content?.length
        ? previousUser : undefined;
      this.renderMessageFromHistory(msg, { prependHistory, retryUser });
      previousUser = msg.role === "user" ? msg : undefined;
    }
  }

  private addPiRetryButton(block: HTMLElement, user: PiHistoryMessage, reply: RenderedMessage): void {
    const tab = this.activeTab;
    const client = tab?.client;
    if (!tab || client?.engine !== "pi") return;
    const parts = Array.isArray(user.content) ? user.content : [];
    const images = getMessageImages(parts).map(image => ({
      type: "image", data: image.data!, mimeType: image.mimeType!,
    }));
    if (parts.filter(part => part.type !== "text").length !== images.length) return;
    const raw = typeof user.content === "string" ? user.content : parts.map(part => part.text || "").join("");
    const prompt = stripPiImageDimensionNotes(raw, images.length);
    if (!prompt.trim() && !images.length) return;
    const zh = this.plugin.settings.language !== "en";
    const sessionId = tab.sessionId;
    const sessionFile = tab.sessionFile;
    const generation = tab.reviewGeneration;
    const button = block.createEl("button", {
      cls: "pi-agent-error-retry", text: zh ? "↻ 重试本轮" : "↻ Retry this turn",
    });
    const feedback = block.createDiv({ attr: { role: "status" } });
    button.onclick = async () => {
      if (button.disabled || !button.isConnected || this.viewClosed || this.activeTab !== tab) return;
      if (tab.client !== client || tab.sessionId !== sessionId || tab.sessionFile !== sessionFile ||
          tab.reviewGeneration !== generation || this.renderedMessages.at(-1) !== reply) {
        button.disabled = true;
        feedback.setText(zh ? "会话已更新，请从最新消息重试。" : "Conversation changed. Retry from the latest message.");
        return;
      }
      if (tab.engineSwitch || tab.reloadInFlight || tab.isCompacting || tab.abortInFlight || tab.hardSteerInFlight) {
        feedback.setText(zh ? "会话正在切换或整理，请稍后重试。" : "Session is updating. Try again shortly.");
        return;
      }
      if (tab.isStreaming || tab.sendsInFlight || tab.queueCount) {
        feedback.setText(zh ? "还有消息正在处理，请等本轮结束后重试。" : "Wait for pending messages to finish.");
        return;
      }
      if (!client.isRunning()) {
        feedback.setText(zh ? "Pi 已断开，请重新打开此会话后重试。" : "Pi disconnected. Reopen this session to retry.");
        return;
      }
      const promptBody = prompt.replace(/^System instruction for this Pimate turn:\n[\s\S]*?\n\nUser request:\n/, "");
      const userGoal = this.stripRecentContextGuard(promptBody).trim() || prompt;
      feedback.setText(zh ? "正在重试…" : "Retrying…");
      button.disabled = true;
      tab.sendsInFlight = (tab.sendsInFlight || 0) + 1;
      tab.pendingUserImages = images.map(image => ({ data: image.data, mimeType: image.mimeType }));
      tab.smartReviewContinues = 0;
      tab.smartReviewOriginalGoal = userGoal;
      try {
        const result = await client.prompt(prompt, { images: images.length ? images : undefined });
        if (!result.success) throw new Error("Pi rejected prompt");
      } catch {
        tab.pendingUserImages = [];
        tab.smartReviewOriginalGoal = null;
        button.disabled = false;
        feedback.setText(zh ? "Pi 重试失败，请检查连接后再试。" : "Pi retry failed. Check your connection.");
      } finally {
        tab.sendsInFlight--;
        this.scheduleTabTrim();
      }
    };
  }

  /** Render a single message from a history payload (file or RPC). */
  private renderMessageFromHistory(
    msg: any,
    options: { prependHistory?: boolean; retryUser?: PiHistoryMessage } = {}
  ): void {
    const messageOptions = { prependHistory: options.prependHistory, entryId: msg.entryId };
    if (msg.role === "user") {
      const content =
        typeof msg.content === "string"
          ? msg.content
          : Array.isArray(msg.content)
            ? msg.content.map((c: any) => c?.text || "").join("")
            : "";
      const nativeImages = getMessageImages(msg.content);
      const visibleContent = stripPiImageDimensionNotes(content, nativeImages.length);
      const images: MessageImage[] =
        nativeImages.length > 0
          ? nativeImages
          : this.resolveAgyVaultImagesFromText(visibleContent);
      const rendered = this.addMessage("user", this.stripRecentContextGuard(visibleContent), messageOptions);
      if (images.length > 0) this.renderUserMessageImages(rendered, images);
    } else if (msg.role === "system" && typeof msg.content === "string") {
      this.addSystemMessage(msg.content);
    } else if (msg.role === "compactionSummary") {
      this.addCompactionSummaryMessage(msg.summary || "", msg.tokensBefore, "Context compacted", options);
    } else if (msg.role === "branchSummary") {
      this.addCompactionSummaryMessage(msg.summary || "", undefined, "Branch summary", options);
    } else if (msg.role === "assistant") {
      const blocks = Array.isArray(msg.content)
        ? msg.content
        : typeof msg.content === "string" && msg.content.trim()
          ? [{ type: "text", text: msg.content }]
          : [];
      const hasVisibleText = blocks.some((block: any) => block.type === "text" && String(block.text || "").trim());
      const hasVisibleThinking = blocks.some((block: any) => block.type === "thinking" && String(block.thinking || "").trim());
      const hasToolCall = blocks.some((block: any) => block.type === "toolCall");
      const failed = (this.activeTab?.engine ?? "pi") === "pi" && msg.stopReason === "error" && !msg.omittedAttempt;
      if (!hasVisibleText && !hasVisibleThinking && !hasToolCall && !failed) return;

      const rendered = this.addMessage("assistant", "", messageOptions);
      this.currentAssistantMsg = rendered;
      if (blocks.length > 0) {
        for (const block of blocks) {
          if (block.type === "text" && block.text) {
            rendered.el.setAttribute("data-raw-content", block.text);
            const textBlock =
              rendered.contentEl.createDiv("pi-agent-text-block markdown-preview-view markdown-rendered");
            void MarkdownRenderer.render(this.app, this.normalizeAssistantMarkdown(block.text), textBlock, "", this.getChatRenderComponent(rendered.el));
          } else if (block.type === "thinking" && this.plugin.settings.showThinking && String(block.thinking || "").trim()) {
            const tb = rendered.contentEl.createDiv("pi-agent-thinking-block is-collapsed");
            const header = tb.createDiv("pi-agent-thinking-header");
            const iconSpan = header.createSpan("pi-agent-thinking-icon");
            setIcon(iconSpan, "brain");
            const textSpan = header.createSpan("pi-agent-thinking-text");
            textSpan.setText(" Thought");
            tb.createDiv("pi-agent-thinking-content").textContent = block.thinking || "";
            header.onclick = () => {
              tb.toggleClass("is-collapsed", !tb.hasClass("is-collapsed"));
            };
          } else if (block.type === "toolCall") {
            this.handleToolStart({
              type: "tool_execution_start",
              toolName: block.name,
              toolCallId: block.id,
              args: block.arguments
            });
          }
        }
      }
      if (failed) {
        const block = rendered.contentEl.createDiv("pi-agent-error-block");
        block.createSpan({ text: this.piFailureText(msg.errorMessage) });
        if (options.retryUser) this.addPiRetryButton(block, options.retryUser, rendered);
      }
      this.finalizeAssistantMessageVisibility(rendered);
      this.currentAssistantMsg = null;
    } else if (msg.role === "toolResult") {
      const toolResultContent = Array.isArray(msg.content)
        ? msg.content
        : typeof msg.content === "string"
          ? [{ type: "text", text: msg.content }]
          : [];
      this.handleToolEnd({
        type: "tool_execution_end",
        toolName: msg.toolName,
        toolCallId: msg.toolCallId,
        isError: msg.isError,
        result: {
          content: toolResultContent,
          isError: msg.isError,
          details: msg.details
        }
      });
    }
  }

  private updateButtons(): void {
    const redirectBusy = !!(this.activeTab?.hardSteerInFlight || this.activeTab?.abortInFlight);
    const latestUserMessage = [...this.renderedMessages]
      .reverse()
      .find((message) => message.role === "user");
    for (const message of this.renderedMessages) {
      if (!message.steerBtn) continue;
      const canSteer =
        this.isStreaming && this.activeTab?.engine !== "dsh" &&
        (message.el.hasClass("is-queued") || message === latestUserMessage);
      if (canSteer) {
        message.steerBtn.removeClass("pi-agent-hidden");
        message.steerBtn.disabled = redirectBusy;
      } else {
        message.steerBtn.addClass("pi-agent-hidden");
        message.steerBtn.disabled = true;
      }
    }
    if (this.steerBtn) {
      if (this.isStreaming && this.activeTab?.engine !== "dsh") {
        this.steerBtn.removeClass("pi-agent-hidden");
        this.steerBtn.disabled = redirectBusy;
      } else {
        this.steerBtn.addClass("pi-agent-hidden");
        this.steerBtn.disabled = redirectBusy;
      }
    }
    if (this.abortBtn) {
      if (this.isStreaming) {
        this.abortBtn.removeClass("pi-agent-hidden");
      } else {
        this.abortBtn.addClass("pi-agent-hidden");
      }
      this.abortBtn.disabled = redirectBusy;
    }
    this.containerEl.toggleClass("is-generating", this.isStreaming);
  }

  private getBasename(pathText: string): string {
    if (!pathText) return "";
    const parts = pathText.split(/[/\\]/);
    return parts[parts.length - 1] || pathText;
  }

  private formatToolArgs(
    toolName: string,
    args: Record<string, unknown>
  ): string {
    switch (toolName) {
      case "read":
      case "view_file":
      case "read_url_content":
      case "read_browser_page": {
        const path = (args.path as string) || (args.AbsolutePath as string) || (args.Url as string) || (args.TargetFile as string) || (args.target as string) || "";
        const base = this.getBasename(path);
        return `${base}${args.offset ? ` (offset: ${args.offset})` : ""}`;
      }
      case "bash":
      case "run_command": {
        const cmd = (args.command as string) || (args.CommandLine as string) || "";
        return cmd.length > 35 ? cmd.slice(0, 35) + "..." : cmd;
      }
      case "write":
      case "write_to_file": {
        const path = (args.path as string) || (args.TargetFile as string) || (args.target as string) || "";
        return this.getBasename(path);
      }
      case "edit":
      case "replace_file_content":
      case "multi_replace_file_content": {
        const path = (args.path as string) || (args.TargetFile as string) || (args.target as string) || "";
        return this.getBasename(path);
      }
      case "grep":
      case "grep_search":
        return `${args.pattern || args.Query || ""}`;
      case "find":
      case "find_by_name":
        return `${args.pattern || args.Pattern || ""}`;
      case "search_web":
        return `${args.query || ""}`;
      case "ls":
      case "list_dir": {
        return this.getBasename((args.path as string) || (args.DirectoryPath as string) || ".");
      }
      default:
        return JSON.stringify(args).slice(0, 100);
    }
  }

  private getToolIcon(toolName: string): string {
    switch (toolName) {
      case "read":
      case "view_file":
      case "read_url_content":
      case "read_browser_page":
        return "◇";
      case "write":
      case "write_to_file":
        return "⊞";
      case "edit":
      case "replace_file_content":
      case "multi_replace_file_content":
        return "✎";
      case "bash":
      case "run_command":
        return "⌘";
      case "grep":
      case "grep_search":
      case "find":
      case "find_by_name":
      case "search_web":
        return "⌕";
      case "ls":
      case "list_dir":
        return "▣";
      default:
        return "✧";
    }
  }

  private toTitleCase(value: string): string {
    return value.charAt(0).toUpperCase() + value.slice(1);
  }

  private renderDiffOutput(container: HTMLElement, diffText: string): void {
    const actions = container.createDiv("pi-agent-diff-actions");
    const copy = actions.createEl("button", { text: "Copy diff" });
    copy.onclick = (event) => {
      event.stopPropagation();
      void navigator.clipboard.writeText(diffText).then(() => {
        new Notice("Diff copied");
      }).catch((err: unknown) => {
        console.error("[pimate] copy diff failed", err);
      });
    };

    const pre = container.createEl("pre", { cls: "pi-agent-diff-pre" });
    const shown = diffText.length > 12000 ? diffText.slice(0, 12000) + "\n…" : diffText;
    for (const line of shown.split("\n")) {
      const span = pre.createSpan({ text: `${line}\n` });
      if (line.startsWith("+") && !line.startsWith("+++")) span.addClass("pi-agent-diff-line-add");
      else if (line.startsWith("-") && !line.startsWith("---")) span.addClass("pi-agent-diff-line-remove");
      else if (line.startsWith("@@")) span.addClass("pi-agent-diff-line-hunk");
      else if (line.startsWith("diff ") || line.startsWith("+++") || line.startsWith("---")) {
        span.addClass("pi-agent-diff-line-meta");
      }
    }
  }

  private getDiffText(details: unknown): string {
    if (!details || typeof details !== "object") return "";
    const maybeDetails = details as Record<string, unknown>;
    return typeof maybeDetails.patch === "string"
      ? maybeDetails.patch
      : typeof maybeDetails.diff === "string"
      ? maybeDetails.diff
      : "";
  }

  private getDiffStats(
    details: unknown
  ): { added: number; removed: number } | null {
    const diff = this.getDiffText(details);
    if (!diff) return null;

    let added = 0;
    let removed = 0;
    for (const line of diff.split("\n")) {
      if (line.startsWith("+++") || line.startsWith("---")) continue;
      if (line.startsWith("+")) added++;
      if (line.startsWith("-")) removed++;
    }
    return added || removed ? { added, removed } : null;
  }

  async onClose(): Promise<void> {
    this.viewClosed = true;
    for (const tab of this.tabs) this.cancelAutoTitle(tab);
    this.extensionModal?.modal.close();
    this.unsubQuotaCalibrated?.();
    this.unsubQuotaCalibrated = null;
    this.closeModelPopup();
    this.closeEffortPopup();
    this.resetActiveRenderState();
    this.resetChatRenderComponent();
    this.scrollFollower?.dispose();
    this.scrollFollower = null;
    if (this.speedTimer) {
      window.clearInterval(this.speedTimer);
      this.speedTimer = null;
    }
    if (this.speedHideTimer) {
      window.clearTimeout(this.speedHideTimer);
      this.speedHideTimer = null;
    }
    if (this.historySearchTimer) {
      clearTimeout(this.historySearchTimer);
      this.historySearchTimer = null;
    }
    if (this.topbarTokensTimer) {
      window.clearTimeout(this.topbarTokensTimer);
      this.topbarTokensTimer = null;
    }

    await this.tabTrimPromise?.catch(() => undefined);
    try {
      await this.persistSessionTabs();
    } catch {
      console.warn("[pimate] Session tabs could not be saved during close");
    } finally {
      const clients = new Set(this.tabs.map(tab => tab.client).filter((client): client is AgentClient => !!client));
      for (const tab of this.tabs) tab.client = null;
      this.client = null;
      const results = await Promise.allSettled([
        ...[...clients].map(client => client.destroy()),
        this.finishDetachedTabCleanup(),
      ]);
      if (results.some(result => result.status === "rejected")) {
        console.warn("[pimate] Some clients could not finish cleanup during close");
      }
    }
  }

  private async finishDetachedTabCleanup(): Promise<void> {
    await Promise.all([...this.closingTabClients.values()].map(entry => entry.cleanup));
    const clients = [...this.closingTabClients.keys()];
    this.closingTabClients.clear();
    const results = await Promise.allSettled(clients.map(client => client.destroy()));
    if (results.some(result => result.status === "rejected")) {
      throw new Error("A detached session client could not be closed");
    }
  }

  // ─── Stream Render Methods ──────────────────────────────────────────

  private shouldUsePrettyStreaming(rawLength: number): boolean {
    const mode = this.plugin.settings.streamingRenderMode || "auto";
    if (mode === "pretty") return true;
    if (mode === "fast") return false;
    // Auto: stay in cheap fast streaming while tokens are flowing; an idle
    // debounce in throttleRender() promotes the accumulated text to pretty
    // when the model pauses. Pretty is also force-flushed at text_end /
    // message_end so we never leave a reply half-decorated.
    return false;
  }

  private isAutoStreamingMode(): boolean {
    const mode = this.plugin.settings.streamingRenderMode || "auto";
    return mode === "auto";
  }

  private convertCurrentTextBlockToFastStreaming(): void {
    if (!this.currentTextBlock) return;
    this.invalidateStreamRender(this.currentTextBlock);
    this.currentTextBlock.classList.remove("markdown-preview-view", "markdown-rendered");
    this.currentTextBlock.classList.add("pi-agent-streaming-block");
    this.currentTextBlock.empty();
    this.streamingTextEl = this.currentTextBlock.createDiv("pi-agent-streaming-text");
    this.streamingCursorEl = this.currentTextBlock.createSpan("pi-agent-streaming-cursor");
  }

  private throttleRender(rawText: string, targetEl: HTMLElement): void {
    if (this.renderTimeout) {
      window.clearTimeout(this.renderTimeout);
      this.renderTimeout = null;
    }

    // In auto mode we behave like an idle debounce: keep fast text on screen,
    // and only promote to pretty MarkdownRenderer when the model pauses.
    // Pretty throttles on a 150ms cadence (was 80ms) to leave the main thread
    // some breathing room on long replies. Fast mode is unaffected.
    const isAuto = this.isAutoStreamingMode();
    const delay = isAuto ? 140 : 150;

    const now = Date.now();
    if (now - this.lastRenderTime >= delay) {
      this.renderMarkdownWithCursor(rawText, targetEl);
      this.lastRenderTime = now;
    } else {
      this.renderTimeout = window.setTimeout(() => {
        this.renderMarkdownWithCursor(rawText, targetEl);
        this.lastRenderTime = Date.now();
      }, delay - (now - this.lastRenderTime));
    }
  }

  // Lightweight appender used during streaming. We only set the textContent of
  // two <div>/<span> nodes — no MarkdownRenderer pass, no DOM re-build, no
  // markdown re-parse. The final MarkdownRenderer.render() happens once at
  // message_end in handleMessageEnd().
  //
  // Auto mode promotes the accumulated block on newlines. A later delta
  // restores the fast nodes; unfinished Markdown is never frozen by line.
  private appendStreamingDelta(rawText: string, deltaText: string): void {
    if (this.renderTimeout) {
      window.clearTimeout(this.renderTimeout);
      this.renderTimeout = null;
    }
    const now = Date.now();
    const delay = 50;
    const target = this.currentTextBlock;
    const textEl = this.streamingTextEl;
    const version = target ? this.streamRenderVersions.get(target) : undefined;
    const apply = () => {
      if (this.viewClosed || !target || target !== this.currentTextBlock
        || this.streamRenderVersions.get(target) !== version
        || !textEl || !target.contains(textEl)) return;
      const followBottom = this.captureBottomFollow();
      textEl.textContent = rawText;
      followBottom();
      this.lastRenderTime = Date.now();
    };
    if (now - this.lastRenderTime >= delay) {
      apply();
    } else {
      this.renderTimeout = window.setTimeout(
        apply,
        delay - (now - this.lastRenderTime)
      );
    }

    if (
      this.isAutoStreamingMode() &&
      deltaText &&
      deltaText.includes("\n") &&
      !this.isInsideUnclosedFence(rawText)
    ) {
      this.flushPrettyIfNeeded();
    }
  }

  private isInsideUnclosedFence(text: string): boolean {
    // Treat a line as a fenced code block delimiter only when the marker
    // occupies the whole line (after optional indentation). This avoids
    // mis-counting lines like `open \`\`\` here` or `\`\`\`` embedded in
    // prose as fence openers/closers.
    let inFence = false;
    let fenceChar = "";
    let fenceLen = 0;
    for (const line of text.split(/\r?\n/)) {
      const match = line.match(/^\s*(`{3,}|~{3,})\s*([^\s`]*)\s*$/);
      if (!match) continue;
      const marker = match[1];
      const markerChar = marker[0];
      if (!inFence) {
        inFence = true;
        fenceChar = markerChar;
        fenceLen = marker.length;
      } else if (markerChar === fenceChar && marker.length >= fenceLen) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
    }
    return inFence;
  }

  // Promote the in-flight fast text to pretty Markdown right now. Used by
  // auto mode at text_end / message_end to guarantee the user never sees an
  // unrendered reply.
  private flushPrettyIfNeeded(): void {
    if (!this.isAutoStreamingMode()) return;
    if (!this.currentTextBlock || !this.streamingTextEl) return;
    const raw = this.currentTextBlock.getAttribute("data-stream-raw")
      || this.streamingTextEl.textContent
      || "";
    if (!raw) return;
    this.renderMarkdownWithCursor(raw, this.currentTextBlock);
  }

  private normalizeAssistantMarkdown(text: string): string {
    if (!text) return text;
    const codeBlocks: string[] = [];
    const placeholderPrefix = "@@PIMATE_CODE_BLOCK_";
    const protectedText = text.replace(/```[\s\S]*?```/g, (block) => {
      const key = `${placeholderPrefix}${codeBlocks.length}@@`;
      codeBlocks.push(block);
      return key;
    });

    const vaultBasePath = (this.app.vault.adapter as any).getBasePath?.();
    const normalizedFileLinks = normalizeAgyFileLinks(
      protectedText,
      typeof vaultBasePath === "string" ? vaultBasePath : ""
    );

    const normalized = normalizedFileLinks
      // Fix: "文字###标题" -> "文字\n\n### 标题".
      .replace(/([^\n])([ \t]*#{2,6})(?=[\p{L}\p{N}])/gu, (_m, before, hashes) => {
        return `${before}\n\n${hashes.trim()} `;
      })
      // Fix: "###A." / "###第1步" -> "### A." / "### 第1步".
      .replace(/^(#{1,6})(?!\s)([^#\s].*)$/gmu, (_m, hashes, rest) => {
        return `${hashes} ${rest}`;
      })
      // Fix: "### C.暂停" -> "### C. 暂停".
      .replace(/^(#{1,6}\s+[A-Za-z]\.)(?=\S)/gmu, "$1 ");

    return normalized.replace(
      new RegExp(`${placeholderPrefix}(\\d+)@@`, "g"),
      (_m, index) => codeBlocks[Number(index)] || ""
    );
  }

  private renderMarkdownWithCursor(rawText: string, targetEl: HTMLElement): void {
    const followBottom = this.captureBottomFollow();
    const version = this.invalidateStreamRender(targetEl);
    const versions = this.streamRenderVersions;
    // Mark the promotion immediately so the next delta recreates fast nodes.
    targetEl.classList.remove("pi-agent-streaming-block");
    targetEl.classList.add("markdown-preview-view", "markdown-rendered");
    const staging = targetEl.ownerDocument.createElement("div");

    const normalizedText = this.normalizeAssistantMarkdown(rawText);
    const inCodeblock = this.isInsideUnclosedFence(normalizedText);

    const cursor = inCodeblock ? " ▊" : ' <span class="pi-agent-typing-cursor">▊</span>';
    const textWithCursor = normalizedText + cursor;
    const finalRenderText = inCodeblock ? textWithCursor + "\n```" : textWithCursor;

    this.unloadStreamPreviewComponent();
    const previewComp = this.createRenderComponent();
    this.streamPreviewComponent = previewComp;
    void MarkdownRenderer.render(
      this.app,
      finalRenderText,
      staging,
      "",
      previewComp
    ).then(() => {
      if (this.viewClosed || this.streamRenderVersions !== versions
        || versions.get(targetEl) !== version || !targetEl.isConnected) return;
      targetEl.replaceChildren(...Array.from(staging.childNodes));
      followBottom();
    }).catch(() => {
      // Keep the visible fast text if a streaming preview fails. The final
      // message renderer still gets the complete raw block.
      if (!this.viewClosed && this.streamRenderVersions === versions
        && versions.get(targetEl) === version && this.currentTextBlock === targetEl) {
        this.convertCurrentTextBlockToFastStreaming();
        if (this.streamingTextEl) this.streamingTextEl.textContent = rawText;
      }
    });
  }

  private invalidateStreamRender(target: HTMLElement): number {
    const version = (this.streamRenderVersions.get(target) || 0) + 1;
    this.streamRenderVersions.set(target, version);
    return version;
  }

  // ─── Autocomplete Mention Methods ───────────────────────────────────

  private handleMentionInput(): void {
    if (!this.inputEl) return;
    const value = this.inputEl.value;
    const caretPos = this.inputEl.selectionStart;

    let atIndex = -1;
    for (let i = caretPos - 1; i >= 0; i--) {
      const char = value[i];
      if (char === " " || char === "\n") {
        break;
      }
      if (char === "@") {
        if (i === 0 || value[i - 1] === " " || value[i - 1] === "\n") {
          atIndex = i;
          break;
        }
      }
    }

    if (atIndex !== -1) {
      const query = value.slice(atIndex + 1, caretPos).toLowerCase();
      this.mentionQueryStart = atIndex;
      this.showMentionDropdown(query);
    } else {
      this.closeMentionDropdown();
    }
  }

  private showMentionDropdown(query: string): void {
    if (!this.inputEl) return;

    if (!this.mentionDropdown) {
      const inputArea = this.inputEl.parentElement;
      if (!inputArea) return;
      this.mentionDropdown = inputArea.createDiv({ cls: "pi-agent-mention-dropdown" });
    }

    const q = query.toLowerCase();
    const files = this.getAttachableFiles();
    const folders: TFolder[] = (this.app.vault as any).getAllFolders
      ? (this.app.vault as any).getAllFolders()
      : this.collectAllFolders();

    const activePath = this.app.workspace.getActiveFile()?.path;
    const fileEntries = files
      .map((file) => this.createMentionEntry("file", file, q, activePath))
      .filter((entry): entry is MentionEntry => entry !== null);
    const folderEntries = folders
      .filter(folder => isVaultContextFolderPath(folder.path || "/"))
      .map((folder) => this.createMentionEntry("folder", folder, q))
      .filter((entry): entry is MentionEntry => entry !== null);

    this.filteredMentionFiles = [...folderEntries, ...fileEntries]
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (a.path.length !== b.path.length) return a.path.length - b.path.length;
        return a.path.localeCompare(b.path);
      })
      .slice(0, 20);

    this.renderMentionDropdownItems();
  }

  private createMentionEntry(
    kind: "file" | "folder",
    item: TFile | TFolder,
    query: string,
    activePath?: string
  ): MentionEntry | null {
    const path = item.path || "/";
    const name = item instanceof TFile ? item.basename : item.name || path;
    const score = this.scoreMentionMatch(name, path, query);
    if (score <= 0) return null;

    const activeFileBonus = item instanceof TFile && activePath === item.path ? 100 : 0;
    const typeBonus = kind === "folder" ? 20 : 0;

    return {
      kind,
      file: item instanceof TFile ? item : undefined,
      folder: item instanceof TFolder ? item : undefined,
      score: score + activeFileBonus + typeBonus,
      path,
      name,
    };
  }

  private scoreMentionMatch(name: string, path: string, query: string): number {
    if (!query) return 100;

    const q = query.toLowerCase();
    const n = name.toLowerCase();
    const p = path.toLowerCase();

    if (n === q || p === q) return 1000;
    if (n.startsWith(q)) return 800;
    if (p.startsWith(q)) return 700;
    if (n.includes(q)) return 600;
    if (p.includes(q)) return 400;
    return 0;
  }

  private collectAllFolders(): TFolder[] {
    const out: TFolder[] = [];
    const root = this.app.vault.getRoot();
    const walk = (folder: TFolder) => {
      out.push(folder);
      for (const child of folder.children ?? []) {
        if (child instanceof TFolder) walk(child);
      }
    };
    if (root) walk(root);
    return out;
  }

  private renderMentionDropdownItems(): void {
    if (!this.mentionDropdown) return;
    this.mentionDropdown.empty();

    if (this.filteredMentionFiles.length === 0) {
      this.closeMentionDropdown();
      return;
    }

    this.activeMentionIndex = Math.min(
      this.activeMentionIndex,
      this.filteredMentionFiles.length - 1
    );
    if (this.activeMentionIndex < 0) this.activeMentionIndex = 0;

    this.filteredMentionFiles.forEach((entry, index) => {
      const itemEl = this.mentionDropdown!.createDiv({
        cls: `pi-agent-mention-item ${index === this.activeMentionIndex ? "is-active" : ""}`,
      });
      const icon =
        entry.kind === "folder"
          ? "📁"
          : getVaultFileIcon(entry.file!.extension);
      const label = entry.kind === "folder" ? entry.path : entry.name;
      const subLabel = entry.kind === "folder" ? "" : entry.path;

      itemEl.createSpan({ text: icon + " ", cls: "pi-agent-mention-item-icon" });
      const textEl = itemEl.createDiv({ cls: "pi-agent-mention-item-text" });
      textEl.createSpan({ text: label, cls: "pi-agent-mention-item-name" });
      if (entry.kind === "file" && entry.file) {
        textEl.createSpan({
          text: getVaultFileTypeLabel(entry.file.extension),
          cls: "pi-agent-mention-item-type",
        });
      }
      if (subLabel && subLabel !== label) {
        textEl.createSpan({ text: subLabel, cls: "pi-agent-mention-item-path" });
      }

      itemEl.onclick = (e) => {
        e.stopPropagation();
        this.activeMentionIndex = index;
        this.insertMentionSelection();
      };
    });
  }

  private insertMentionSelection(): void {
    if (!this.inputEl || this.mentionQueryStart === -1) return;
    const entry = this.filteredMentionFiles[this.activeMentionIndex];
    if (!entry) return;

    const value = this.inputEl.value;
    const caretPos = this.inputEl.selectionStart;

    const before = value.slice(0, this.mentionQueryStart);
    const after = value.slice(caretPos);

    let mentionText: string;
    if (entry.kind === "folder") {
      const folder = entry.folder;
      if (!folder) return;
      mentionText = "[[" + (folder.path && folder.path !== "/" ? folder.path + "/" : "/") + "]]";
      this.addFolderContextItem(folder, false);
    } else {
      const file = entry.file;
      if (!file) return;
      mentionText = `[[${file.basename}]]`;
      this.addFileContextItem(file);
    }

    this.inputEl.value = before + mentionText + " " + after;

    const newCaretPos = this.mentionQueryStart + mentionText.length + 1;
    this.inputEl.setSelectionRange(newCaretPos, newCaretPos);

    this.closeMentionDropdown();
    this.inputEl.focus();
  }

  private closeMentionDropdown(): void {
    if (this.mentionDropdown) {
      this.mentionDropdown.remove();
      this.mentionDropdown = null;
    }
    this.mentionQueryStart = -1;
    this.filteredMentionFiles = [];
    this.activeMentionIndex = 0;
  }

  // ─── Autocomplete Slash Command Methods ─────────────────────────────

  /** Add direct RPC operations that Pi intentionally omits from get_commands. */
  private mergePimateCommands(piCommands: PiCommandInfo[]): PiCommandInfo[] {
    const seen = new Set<string>();
    const bridgePath = this.plugin.piReloadBridgePath;
    const vaultBasePath = (this.app.vault.adapter as any).getBasePath?.() || process.cwd();
    const visiblePiCommands = bridgePath
      ? piCommands.filter(
          (command) => !isPiCommandFromPath(command, bridgePath, vaultBasePath)
        )
      : piCommands;
    return [...builtinCommandsFor(this.activeTab?.engine), ...visiblePiCommands].filter((command) => {
      const name = command?.name?.trim();
      if (!name) return false;
      const key = name.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  private async loadAvailableCommands(expectedClient: AgentClient | null = this.client): Promise<void> {
    const client = expectedClient;
    if (!client) return;

    if (this.commandCatalogClient === client) return;

    if (this.commandLoadPromise && this.commandLoadClient === client) {
      await this.commandLoadPromise;
      return;
    }

    const request = (async () => {
      try {
        const res = await client.getCommands();
        // A tab switch can replace the active client while the RPC is in
        // flight. Do not leak the previous tab's command list into the new
        // composer.
        if (this.client !== client || this.activeTab?.client !== client) return;
        const piCommands = res.success && res.data
          ? ((res.data as any).commands || []) as PiCommandInfo[]
          : [];
        this.availableCommands = this.mergePimateCommands(piCommands);
        this.commandCatalogClient = client;
      } catch {}
    })();

    this.commandLoadClient = client;
    this.commandLoadPromise = request;
    try {
      await request;
    } finally {
      if (this.commandLoadPromise === request) {
        this.commandLoadPromise = null;
        this.commandLoadClient = null;
      }
    }
  }

  private getSlashCommandQuery(): string | null {
    if (!this.inputEl) return null;
    const value = this.inputEl.value;
    const caretPos = this.inputEl.selectionStart;
    if (caretPos <= 0) return null;

    // Pi executes extension commands, skills, and prompt templates only when the
    // command begins the submitted message. Keep completion aligned with that
    // execution contract rather than suggesting inert mid-sentence tokens.
    const beforeCaret = value.slice(0, caretPos);
    const match = beforeCaret.match(/^\s*(\/[^\s]*)$/);
    if (!match) return null;

    const commandToken = match[1];
    this.commandQueryStart = beforeCaret.length - commandToken.length;
    return commandToken.slice(1).toLowerCase();
  }

  private handleCommandInput(): void {
    if (!this.inputEl) return;
    const query = this.getSlashCommandQuery();

    if (query !== null) {
      this.showCommandDropdown(query);

      // Command loading is intentionally fire-and-forget during tab startup.
      // If the user types `/` before that RPC completes, retry the render as
      // soon as the authoritative list arrives instead of leaving an empty
      // inline dropdown.
      if (this.commandCatalogClient !== this.client) {
        void this.loadAvailableCommands().then(() => {
          const refreshedQuery = this.getSlashCommandQuery();
          if (refreshedQuery !== null) {
            this.showCommandDropdown(refreshedQuery);
          }
        });
      }
    } else {
      this.closeCommandDropdown();
    }
  }

  private showCommandDropdown(query: string): void {
    if (!this.inputEl) return;

    if (!this.commandDropdown) {
      const inputArea = this.inputEl.parentElement;
      if (!inputArea) return;
      this.commandDropdown = inputArea.createDiv({ cls: "pi-agent-command-dropdown" });
    }

    this.filteredCommands = this.availableCommands
      .filter((cmd) => cmd.name.toLowerCase().includes(query) || (cmd.description && cmd.description.toLowerCase().includes(query)))
      .slice(0, 5);

    this.renderCommandDropdownItems();
  }

  private renderCommandDropdownItems(): void {
    if (!this.commandDropdown) return;
    this.commandDropdown.empty();

    if (this.filteredCommands.length === 0) {
      this.closeCommandDropdown();
      return;
    }

    this.activeCommandIndex = Math.min(
      this.activeCommandIndex,
      this.filteredCommands.length - 1
    );
    if (this.activeCommandIndex < 0) this.activeCommandIndex = 0;

    this.filteredCommands.forEach((cmd, index) => {
      const itemEl = this.commandDropdown!.createDiv({
        cls: `pi-agent-command-item ${index === this.activeCommandIndex ? "is-active" : ""}`,
      });
      itemEl.createSpan({ text: "⚡ ", cls: "pi-agent-command-item-icon" });
      itemEl.createSpan({ text: `/${cmd.name}`, cls: "pi-agent-command-item-name" });
      if (cmd.description) {
        itemEl.createSpan({ text: ` - ${cmd.description}`, cls: "pi-agent-command-item-desc" });
      }

      itemEl.onclick = (e) => {
        e.stopPropagation();
        this.activeCommandIndex = index;
        this.insertCommandSelection();
      };
    });
  }

  private insertCommandSelection(): void {
    if (!this.inputEl || this.commandQueryStart === -1) return;
    const cmd = this.filteredCommands[this.activeCommandIndex];
    if (!cmd) return;

    const value = this.inputEl.value;
    const caretPos = this.inputEl.selectionStart;

    const before = value.slice(0, this.commandQueryStart);
    const after = value.slice(caretPos);

    const commandText = `/${cmd.name}`;
    this.inputEl.value = before + commandText + " " + after;

    const newCaretPos = this.commandQueryStart + commandText.length + 1;
    this.inputEl.setSelectionRange(newCaretPos, newCaretPos);

    this.closeCommandDropdown();
    this.resizeInputEl();
    this.inputEl.focus();
  }

  private closeCommandDropdown(): void {
    if (this.commandDropdown) {
      this.commandDropdown.remove();
      this.commandDropdown = null;
    }
    this.commandQueryStart = -1;
    this.filteredCommands = [];
    this.activeCommandIndex = 0;
  }

  private getThinkingLevelLabel(level: string): string {
    const v = level?.toLowerCase() || "";
    switch (v) {
      case "":
      case "auto":
        return "Auto";
      case "off":
        return "Off";
      case "minimal":
        return "Minimal";
      case "low":
        return "Low";
      case "medium":
        return "Medium";
      case "high":
        return "High";
      case "xhigh":
        return "XHigh";
      case "max":
        return "Max";
      default:
        // Unknown level from Pi — render the raw id so the user can see
        // exactly what the model is using, instead of masking it as "Auto".
        return level || "Auto";
    }
  }

  private async showThinkingLevelSelector(): Promise<void> {
    const isZh = this.plugin.settings.language === "zh";

    const tab = this.activeTab;
    const isAgy = (tab?.engine || this.plugin.settings.defaultEngine) === "antigravity";
    if (isAgy && (!this.agyModelsCache || this.agyModelsCache.length === 0)) {
      const models = await AgyAgentClient.getAvailableModels(this.plugin.settings.agyPath);
      if (models.length > 0) {
        this.setModelsCacheForEngine("antigravity", models);
      }
    }
    if (tab?.client) {
      await this.syncTabStateFromPi(tab);
    }
    const { options, note } = this.buildThinkingLevelOptions(tab);

    let modalOptions: ThinkingLevelOption[];
    if (options.length === 0) {
      new Notice(note ?? (isZh ? "当前模型没有可选思考档位" : "No selectable thinking level for current model"));
      return;
    } else {
      modalOptions = options.map((opt) => ({
        id: opt.id,
        name:
          opt.name.toLowerCase() === opt.id.toLowerCase()
            ? this.getThinkingLevelLabel(opt.id)
            : `${opt.name} (${opt.id})`,
        desc: opt.desc,
      }));
    }

    new ThinkingLevelSuggestModal(this.app, modalOptions, isZh, async (option) => {
      await this.updateActiveTabThinkingLevel(option.id);
      new Notice(isZh ? `思考强度已设为 ${option.name}` : `Thinking level set to ${option.name}`);
    }).open();
  }

  public async setupStaticTabs(): Promise<void> {
    if (this.tabTrimPromise) await this.tabTrimPromise;
    if (this.viewClosed) return;
    const maxTabs = this.plugin.settings.maxTabs || 3;
    if (this.tabs.length > maxTabs) {
      await this.trimTabsToLimit();
      if (!this.viewClosed && this.tabs.length > (this.plugin.settings.maxTabs || 3)) {
        new Notice(this.plugin.settings.language === "zh"
          ? "部分会话标签仍需保留。待可安全关闭时会继续缩减。"
          : "Some session tabs must stay open for now. Tabs will be removed when safe.");
      }
      return;
    }
    if (this.tabs.length === maxTabs) return;
    while (this.tabs.length < maxTabs) {
      const defaultEngine = this.preferredEngine();
      this.tabs.push({
        id: `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        label: "",
        client: null,
        isStreaming: false,
        engine: defaultEngine,
        modelProvider: defaultEngine === "dsh" ? "dsh" : defaultEngine === "antigravity" ? "antigravity" : this.plugin.settings.provider,
        modelId: defaultEngine === "dsh" ? "" : defaultEngine === "antigravity" ? this.plugin.settings.agyModel : this.plugin.settings.modelId,
        thinkingLevel: defaultEngine === "dsh" ? "" : defaultEngine === "antigravity" ? this.plugin.settings.agyEffort : this.plugin.settings.thinkingLevel,
      });
    }
    const needsSelection = !this.activeTab;
    this.renderTabs();
    if (needsSelection && this.tabs[0]) await this.switchToTab(this.tabs[0].id);
    await this.persistSessionTabs();
  }

  private scheduleTabTrim(): void {
    // Revisit deferred engine changes after the terminal event has rendered.
    if (this.agyDisablePending) {
      this.agyDisablePending = false;
      queueMicrotask(() => { if (!this.viewClosed) this.refreshEngineVisibility(); });
    }
    if (this.viewClosed || this.tabs.length <= (this.plugin.settings.maxTabs || 3)) return;
    if (this.tabTrimPromise) {
      this.retryTabTrim = true;
    } else {
      this.runAsync(() => this.trimTabsToLimit());
    }
  }

  private trimTabsToLimit(): Promise<void> {
    this.tabTrimPromise ??= Promise.resolve().then(() => this.removeIdleTabs()).finally(() => {
      this.tabTrimPromise = undefined;
      if (this.retryTabTrim) {
        this.retryTabTrim = false;
        this.scheduleTabTrim();
      }
    });
    return this.tabTrimPromise;
  }

  private async removeIdleTabs(): Promise<void> {
    const skippedTabs = new Set<ChatTab>();
    let changed = false;
    while (!this.viewClosed && this.tabs.length > (this.plugin.settings.maxTabs || 3)) {
      const tab = [...this.tabs].reverse().find(candidate =>
        !skippedTabs.has(candidate) && this.canRemoveIdleTab(candidate)
      );
      if (!tab) break;
      const client = tab.client;
      if (client instanceof PiAgentClient && client.engine === "pi" && client.isRunning()) {
        // The prompt response can arrive before agent_start or queue_update.
        const switchSeq = this.tabSwitchSeq;
        const state = await client.getState(1_500).catch(() => undefined);
        if (this.viewClosed || this.tabs.length <= (this.plugin.settings.maxTabs || 3)) break;
        if (switchSeq !== this.tabSwitchSeq || !this.tabs.includes(tab) ||
          tab.client !== client || !this.canRemoveIdleTab(tab) ||
          !state?.success || state.data?.isStreaming !== false ||
          state.data.isCompacting || (state.data.pendingMessageCount ?? 0) > 0) {
          skippedTabs.add(tab);
          continue;
        }
      }
      const index = this.tabs.indexOf(tab);
      // Detach before awaiting shutdown so this tab cannot be selected or reused.
      this.tabs.splice(index, 1);
      this.renderTabs();
      try {
        await client?.destroy();
        this.cancelAutoTitle(tab);
        tab.client = null;
        changed = true;
      } catch (error) {
        this.tabs.splice(index, 0, tab);
        skippedTabs.add(tab);
        console.warn("[pimate] Could not close a session tab while reducing the tab limit", error);
        if (!this.viewClosed) this.renderTabs();
      }
    }
    if (changed && !this.viewClosed) await this.persistSessionTabs();
  }

  private canRemoveIdleTab(tab: ChatTab): boolean {
    return !tab.changingSession && !tab.hardSteerInFlight && !tab.abortInFlight && !tab.attachmentReads && tab.id !== this.activeTabId &&
      !this.tabStarts.has(tab) && !tab.engineSwitch && !tab.sendsInFlight &&
      !tab.isStreaming && !tab.isCompacting && !tab.reloadInFlight &&
      !tab.queueCount && !tab.steeringCount && !tab.followUpCount &&
      !tab.pendingUIRequests?.some(request => request.client === tab.client) &&
      !tab.draft && !tab.contextItems?.length &&
      !(tab.client instanceof DshAgentClient && tab.client.isSwitchingSession());
  }

  private activeDropdown: "model" | "effort" | null = null;
  private activeDropdownEl: HTMLElement | null = null;
  private piModelsCache: PiModel[] | null = null;
  private agyModelsCache: PiModel[] | null = null;
  private dshModelsCache: PiModel[] | null = null;

  private getModelsCacheForEngine(engine?: string): PiModel[] | null {
    const eng = engine || this.activeTab?.engine || this.plugin.settings.defaultEngine || "pi";
    return eng === "dsh" ? this.dshModelsCache : eng === "antigravity" ? this.agyModelsCache : this.piModelsCache;
  }

  private setModelsCacheForEngine(engine: string, models: PiModel[]): void {
    if (engine === "dsh") {
      this.dshModelsCache = models;
    } else if (engine === "antigravity") {
      this.agyModelsCache = models;
      for (const tab of this.tabs) {
        if (tab.engine === "antigravity") {
          const activeModelId = tab.modelId || this.plugin.settings.agyModel || DEFAULT_AGY_MODEL_ID;
          tab.piModelMeta = buildAgyModelMeta(activeModelId, models);
        }
      }
    } else {
      this.piModelsCache = models;
    }
  }

  private modelPopupCleanup?: () => void;
  private effortPopupCleanup?: () => void;

  private getModelShortName(modelId: string): string {
    const lower = modelId.toLowerCase();
    if (lower.includes("opus")) return "Opus";
    if (lower.includes("sonnet")) return "Sonnet";
    if (lower.includes("haiku")) return "Haiku";
    if (lower.includes("deepseek")) {
      if (lower.includes("reasoner") || lower.includes("r1")) return "DeepSeek-R1";
      if (lower.includes("chat") || lower.includes("v3")) return "DeepSeek-V3";
      const last = modelId.split("/").pop() || modelId;
      if (last.toLowerCase() === "deepseek") return "DeepSeek";
      return last.split("-").map(part => part.charAt(0).toUpperCase() + part.slice(1)).join("-");
    }
    if (lower.includes("gemini")) return "Gemini";
    if (lower.includes("gpt-4o")) return "GPT-4o";
    if (lower.includes("o1")) return "o1";
    if (lower.includes("o3")) return "o3";
    return modelId.split("/").pop() || modelId;
  }

  private getProviderIconName(provider: string, modelId: string): string {
    const p = provider.toLowerCase();
    const m = modelId.toLowerCase();
    if (p.includes("xiaomi") || p.includes("小米") || m.includes("xiaomi") || m.includes("milm")) return "pi-agent-icon-xiaomi";
    if (p.includes("openai") || p.includes("gpt") || m.includes("gpt")) return "pi-agent-icon-openai";
    if (p.includes("anthropic") || p.includes("claude") || m.includes("claude")) return "pi-agent-icon-claude";
    if (p.includes("deepseek") || m.includes("deepseek")) return "pi-agent-icon-deepseek";
    if (p.includes("minimax") || m.includes("minimax")) return "pi-agent-icon-minimax";
    if (p.includes("google") || p.includes("gemini") || m.includes("gemini")) return "pi-agent-icon-gemini";
    if (p.includes("volcengine") || p.includes("doubao") || p.includes("seed") || m.includes("doubao") || m.includes("seed")) return "pi-agent-icon-volcengine";
    if (p.includes("siliconflow") || p.includes("siliconcloud") || m.includes("siliconflow") || m.includes("siliconcloud")) return "pi-agent-icon-siliconflow";
    if (p.includes("zhipu") || p.includes("智谱") || m.includes("glm") || m.includes("zhipu")) return "pi-agent-icon-zhipu";
    return "pi-agent-icon-claude";
  }

}

class CommandSuggestModal extends SuggestModal<PiCommandInfo> {
  constructor(
    app: App,
    private readonly commands: PiCommandInfo[],
    private readonly onChoose: (command: PiCommandInfo) => void
  ) {
    super(app);
    this.setPlaceholder("Search commands and skills...");
  }

  getSuggestions(query: string): PiCommandInfo[] {
    const q = query.toLowerCase().trim();
    if (!q) return this.commands.slice(0, 80);
    return this.commands
      .filter((command) =>
        `${command.name} ${command.description || ""} ${command.source || ""}`
          .toLowerCase()
          .includes(q)
      )
      .slice(0, 80);
  }

  renderSuggestion(command: PiCommandInfo, el: HTMLElement): void {
    el.addClass("pi-agent-suggestion");
    el.createDiv({
      text: `/${command.name}`,
      cls: "pi-agent-suggestion-title",
    });
    el.createDiv({
      text: `${command.source || "command"}${command.description ? ` · ${command.description}` : ""}`,
      cls: "pi-agent-suggestion-note",
    });
  }

  onChooseSuggestion(command: PiCommandInfo): void {
    this.onChoose(command);
  }
}

class ResumeSessionSuggestModal extends SuggestModal<ResumeSessionItem> {
  constructor(
    app: App,
    private readonly sessions: ResumeSessionItem[],
    private readonly onChoose: (session: ResumeSessionItem) => void | Promise<void>,
    placeholder = "Resume which Pi session?"
  ) {
    super(app);
    this.setPlaceholder(placeholder);
  }

  getSuggestions(query: string): ResumeSessionItem[] {
    const q = query.toLowerCase().trim();
    if (!q) return this.sessions;
    return this.sessions
      .filter((session) =>
        `${session.label} ${session.preview || ""} ${session.path || ""} ${session.conversationId || ""}`
          .toLowerCase()
          .includes(q)
      );
  }

  renderSuggestion(session: ResumeSessionItem, el: HTMLElement): void {
    el.addClass("pi-agent-suggestion");
    el.createDiv({
      text: session.label || session.conversationId || basename(session.path),
      cls: "pi-agent-suggestion-title",
    });
    const date = new Date(session.mtime).toLocaleString();
    el.createDiv({
      text: `${date} · ${session.preview || session.conversationId || session.path}`,
      cls: "pi-agent-suggestion-note",
    });
  }

  onChooseSuggestion(session: ResumeSessionItem): void {
    void Promise.resolve(this.onChoose(session)).catch((err: unknown) => {
      console.error("[pimate] resume session selection failed", err);
    });
  }
}

class ResumeActionModal extends Modal {
  constructor(
    app: App,
    private readonly session: ResumeSessionItem,
    private readonly done: (action: "open" | "delete" | "cancel") => void | Promise<void>
  ) {
    super(app);
    this.titleEl.setText("Pimate session");
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pi-agent-editor-modal");
    contentEl.createDiv({ text: this.session.label, cls: "pi-agent-suggestion-title" });
    contentEl.createDiv({ text: this.session.path, cls: "pi-agent-suggestion-note" });
    if (this.session.preview) {
      const pre = contentEl.createEl("pre", { cls: "pi-agent-context-preview-text" });
      pre.setText(this.session.preview);
    }
    const buttons = contentEl.createDiv("pi-agent-editor-modal-buttons");
    const cancel = buttons.createEl("button", { text: "Cancel" });
    const del = buttons.createEl("button", { text: "Delete" });
    const open = buttons.createEl("button", { text: "Open", cls: "mod-cta" });
    cancel.onclick = () => {
      void Promise.resolve(this.done("cancel")).catch((err: unknown) => console.error("[pimate] resume action failed", err));
      this.close();
    };
    del.onclick = () => {
      void Promise.resolve(this.done("delete")).catch((err: unknown) => console.error("[pimate] resume action failed", err));
      this.close();
    };
    open.onclick = () => {
      void Promise.resolve(this.done("open")).catch((err: unknown) => console.error("[pimate] resume action failed", err));
      this.close();
    };
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class ForkMessageSuggestModal extends SuggestModal<ForkMessage> {
  constructor(
    app: App,
    private readonly messages: ForkMessage[],
    private readonly onChoose: (message: ForkMessage) => void | Promise<unknown>
  ) {
    super(app);
    this.setPlaceholder("Fork from which previous prompt?");
  }

  getSuggestions(query: string): ForkMessage[] {
    const q = query.toLowerCase().trim();
    if (!q) return this.messages.slice().reverse().slice(0, 80);
    return this.messages
      .filter((message) => message.text.toLowerCase().includes(q))
      .reverse()
      .slice(0, 80);
  }

  renderSuggestion(message: ForkMessage, el: HTMLElement): void {
    el.addClass("pi-agent-suggestion");
    el.createDiv({
      text: message.text.split("\n")[0].slice(0, 90) || "Untitled prompt",
      cls: "pi-agent-suggestion-title",
    });
    el.createDiv({
      text: message.entryId,
      cls: "pi-agent-suggestion-note",
    });
  }

  onChooseSuggestion(message: ForkMessage): void {
    void Promise.resolve(this.onChoose(message)).catch((err: unknown) => {
      console.error("[pimate] fork message selection failed", err);
    });
  }
}

class ModelSuggestModal extends SuggestModal<PiModel> {
  constructor(
    app: App,
    private readonly models: PiModel[],
    private readonly onChoose: (model: PiModel) => void | Promise<void>
  ) {
    super(app);
    this.setPlaceholder("Search model, e.g. deepseek / claude / gpt...");
  }

  getSuggestions(query: string): PiModel[] {
    const q = query.toLowerCase().trim();
    if (!q) return this.models.slice(0, 80);
    return this.models
      .filter((model) =>
        `${model.provider}/${model.id} ${model.name || ""}`
          .toLowerCase()
          .includes(q)
      )
      .slice(0, 80);
  }

  renderSuggestion(model: PiModel, el: HTMLElement): void {
    el.addClass("pi-agent-suggestion");
    el.createDiv({
      text: model.name || model.id,
      cls: "pi-agent-suggestion-title",
    });
    el.createDiv({
      text: `${model.provider}/${model.id}`,
      cls: "pi-agent-suggestion-note",
    });
  }

  onChooseSuggestion(model: PiModel): void {
    void Promise.resolve(this.onChoose(model)).catch((err: unknown) => {
      console.error("[pimate] model selection failed", err);
    });
  }
}

class FileSuggestModal extends SuggestModal<TFile> {
  constructor(
    app: App,
    private readonly files: TFile[],
    private readonly onChoose: (file: TFile) => void
  ) {
    super(app);
    this.setPlaceholder("Search file to attach as @context...");
  }

  getSuggestions(query: string): TFile[] {
    const q = query.toLowerCase().trim();
    if (!q) return this.files.slice(0, 80);
    return this.files
      .filter((file) => file.path.toLowerCase().includes(q))
      .slice(0, 80);
  }

  renderSuggestion(file: TFile, el: HTMLElement): void {
    el.addClass("pi-agent-suggestion");
    el.createDiv({
      text: `${getVaultFileIcon(file.extension)} ${file.basename}`,
      cls: "pi-agent-suggestion-title",
    });
    el.createDiv({
      text: `${getVaultFileTypeLabel(file.extension)} · ${file.path}`,
      cls: "pi-agent-suggestion-note",
    });
  }

  onChooseSuggestion(file: TFile): void {
    this.onChoose(file);
  }
}

class PiAgentSelectModal extends SuggestModal<string> {
  private answered = false;

  constructor(
    app: App,
    private readonly modalTitle: string,
    private readonly options: string[],
    private readonly done: (value: string | null) => void
  ) {
    super(app);
    this.setPlaceholder(modalTitle || "Select an option");
  }

  getSuggestions(query: string): string[] {
    const q = query.toLowerCase();
    return this.options.filter((option) => option.toLowerCase().includes(q));
  }

  renderSuggestion(value: string, el: HTMLElement): void {
    el.setText(value);
  }

  onChooseSuggestion(value: string): void {
    this.answered = true;
    this.done(value);
  }

  onClose(): void {
    super.onClose();
    if (!this.answered) this.done(null);
  }
}

class PiAgentInputModal extends Modal {
  private answered = false;
  private inputEl!: HTMLInputElement;

  constructor(
    app: App,
    title: string,
    private readonly placeholder: string,
    private readonly done: (value: string | null) => void
  ) {
    super(app);
    this.titleEl.setText(title || "Pimate input");
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pi-agent-editor-modal");
    this.inputEl = contentEl.createEl("input", {
      cls: "pi-agent-input-modal-input",
      attr: { type: "text", placeholder: this.placeholder },
    });
    this.inputEl.value = this.placeholder || "";
    this.inputEl.focus();
    this.inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter") this.submit();
      if (e.key === "Escape") this.cancel();
    });

    const buttons = contentEl.createDiv("pi-agent-editor-modal-buttons");
    buttons.createEl("button", { text: "Cancel" }).onclick = () => this.cancel();
    buttons.createEl("button", { text: "OK", cls: "mod-cta" }).onclick = () => this.submit();
  }

  private submit(): void {
    this.answered = true;
    this.done(this.inputEl.value);
    this.close();
  }

  private cancel(): void {
    this.answered = true;
    this.done(null);
    this.close();
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.answered) this.done(null);
  }
}

class PiAgentConfirmModal extends Modal {
  private answered = false;

  constructor(
    app: App,
    title: string,
    private readonly message: string,
    private readonly done: (confirmed: boolean) => void,
    private readonly allowEnabled = true
  ) {
    super(app);
    this.titleEl.setText(title || "Pimate confirmation");
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pi-agent-editor-modal");
    const pre = contentEl.createEl("pre", { cls: "pi-agent-context-preview-text" });
    pre.setText(this.message || "Allow this action?");

    const buttons = contentEl.createDiv("pi-agent-editor-modal-buttons");
    const deny = buttons.createEl("button", { text: "Deny" });
    const allow = buttons.createEl("button", { text: "Allow", cls: "mod-cta" });
    allow.disabled = !this.allowEnabled;
    deny.onclick = () => {
      this.answered = true;
      this.done(false);
      this.close();
    };
    allow.onclick = () => {
      if (!this.allowEnabled) return;
      this.answered = true;
      this.done(true);
      this.close();
    };
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.answered) this.done(false);
  }
}

export interface ImageZoomModalItem {
  src: string;
  label?: string;
  vaultPath?: string;
}

export class PimateImageZoomModal extends Modal {
  private currentIndex: number;
  private scale = 1;
  private panX = 0;
  private panY = 0;
  private naturalSize = false;
  private dragging = false;
  private movedDistance = 0;
  private dragStartX = 0;
  private dragStartY = 0;
  private dragOriginX = 0;
  private dragOriginY = 0;
  private stageEl: HTMLElement | null = null;
  private imgEl: HTMLImageElement | null = null;
  private zoomLabelEl: HTMLElement | null = null;
  private countLabelEl: HTMLElement | null = null;
  private openFileBtn: HTMLButtonElement | null = null;
  private naturalBtn: HTMLButtonElement | null = null;
  private prevBtn: HTMLButtonElement | null = null;
  private nextBtn: HTMLButtonElement | null = null;
  private removeKeyListener?: () => void;

  constructor(
    app: App,
    private readonly items: ImageZoomModalItem[],
    initialIndex = 0,
    private readonly isZh = true
  ) {
    super(app);
    this.currentIndex = Math.max(0, Math.min(items.length - 1, initialIndex));
  }

  onOpen(): void {
    const contentEl = this.contentEl as HTMLElement;
    if (!contentEl) return;
    contentEl.empty?.();
    contentEl.addClass?.("pi-agent-image-lightbox-content");
    (this as { modalEl?: { addClass?: (c: string) => void } }).modalEl?.addClass?.("pi-agent-image-lightbox-modal");

    const toolbar = contentEl.createDiv("pi-agent-image-lightbox-toolbar");
    const navGroup = toolbar.createDiv("pi-agent-image-lightbox-group");
    if (this.items.length > 1) {
      this.prevBtn = navGroup.createEl("button", {
        cls: "pi-agent-image-lightbox-btn",
        text: "‹",
        attr: { title: this.isZh ? "上一张 (←)" : "Previous (←)" },
      }) as HTMLButtonElement;
      this.prevBtn.onclick = () => this.stepImage(-1);

      this.countLabelEl = navGroup.createSpan({ cls: "pi-agent-image-lightbox-count" });

      this.nextBtn = navGroup.createEl("button", {
        cls: "pi-agent-image-lightbox-btn",
        text: "›",
        attr: { title: this.isZh ? "下一张 (→)" : "Next (→)" },
      }) as HTMLButtonElement;
      this.nextBtn.onclick = () => this.stepImage(1);
    }

    const controlsGroup = toolbar.createDiv("pi-agent-image-lightbox-group");
    const zoomOutBtn = controlsGroup.createEl("button", {
      cls: "pi-agent-image-lightbox-btn",
      text: "−",
      attr: { title: this.isZh ? "缩小 (-)" : "Zoom out (-)" },
    }) as HTMLButtonElement;
    zoomOutBtn.onclick = () => this.adjustZoom(1 / 1.25);

    this.zoomLabelEl = controlsGroup.createSpan({ cls: "pi-agent-image-lightbox-zoom-label", text: "100%" });

    const zoomInBtn = controlsGroup.createEl("button", {
      cls: "pi-agent-image-lightbox-btn",
      text: "+",
      attr: { title: this.isZh ? "放大 (+)" : "Zoom in (+)" },
    }) as HTMLButtonElement;
    zoomInBtn.onclick = () => this.adjustZoom(1.25);

    this.naturalBtn = controlsGroup.createEl("button", {
      cls: "pi-agent-image-lightbox-btn",
      text: "1:1",
      attr: { title: this.isZh ? "切换原始尺寸 / 适应窗口" : "Toggle 1:1 natural size / fit" },
    }) as HTMLButtonElement;
    this.naturalBtn.onclick = () => {
      this.naturalSize = !this.naturalSize;
      this.scale = 1;
      this.panX = 0;
      this.panY = 0;
      this.applyTransform();
    };

    const resetBtn = controlsGroup.createEl("button", {
      cls: "pi-agent-image-lightbox-btn",
      text: "↺",
      attr: { title: this.isZh ? "重置视图 (0)" : "Reset view (0)" },
    }) as HTMLButtonElement;
    resetBtn.onclick = () => this.resetView();

    this.openFileBtn = controlsGroup.createEl("button", {
      cls: "pi-agent-image-lightbox-btn is-open-file pi-agent-hidden",
      text: this.isZh ? "打开原图" : "Open file",
      attr: { title: this.isZh ? "在 Obsidian 标签页中打开" : "Open in Obsidian tab" },
    }) as HTMLButtonElement;
    this.openFileBtn.onclick = () => this.openVaultFile();

    this.stageEl = contentEl.createDiv("pi-agent-image-lightbox-stage");
    this.imgEl = this.stageEl.createEl("img", {
      cls: "pi-agent-image-lightbox-img",
      attr: { draggable: "false" },
    }) as HTMLImageElement;

    this.stageEl.addEventListener?.("wheel", (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
      this.adjustZoom(factor);
    }, { passive: false });

    this.stageEl.addEventListener?.("pointerdown", (e: PointerEvent) => {
      if (e.button !== 0) return;
      this.dragging = true;
      this.movedDistance = 0;
      this.dragStartX = e.clientX;
      this.dragStartY = e.clientY;
      this.dragOriginX = this.panX;
      this.dragOriginY = this.panY;
      this.stageEl?.addClass?.("is-dragging");
      try {
        this.stageEl?.setPointerCapture?.(e.pointerId);
      } catch {
        // Ignore in headless/test environments.
      }
    });

    this.stageEl.addEventListener?.("pointermove", (e: PointerEvent) => {
      if (!this.dragging) return;
      const dx = e.clientX - this.dragStartX;
      const dy = e.clientY - this.dragStartY;
      this.movedDistance = Math.hypot(dx, dy);
      this.panX = this.dragOriginX + dx;
      this.panY = this.dragOriginY + dy;
      this.applyTransform();
    });

    const endDrag = () => {
      if (!this.dragging) return;
      this.dragging = false;
      this.stageEl?.removeClass?.("is-dragging");
    };
    this.stageEl.addEventListener?.("pointerup", endDrag);
    this.stageEl.addEventListener?.("pointercancel", endDrag);

    this.stageEl.addEventListener?.("dblclick", (e: MouseEvent) => {
      e.preventDefault();
      if (this.movedDistance > 6) return;
      if (this.scale > 1.05 || this.naturalSize) {
        this.resetView();
      } else {
        this.scale = 2.5;
        this.panX = 0;
        this.panY = 0;
        this.applyTransform();
      }
    });

    contentEl.createDiv({
      cls: "pi-agent-image-lightbox-hint",
      text: this.isZh
        ? "滚轮缩放 · 拖拽移动 · 双击快速放大 · 快捷键 +/-/0"
        : "Scroll to zoom · Drag to pan · Double-click to toggle zoom · Keys +/-/0",
    });

    const doc = contentEl.ownerDocument;
    if (doc?.addEventListener) {
      const onKey = (e: KeyboardEvent) => {
        if (e.key === "+" || e.key === "=") {
          e.preventDefault();
          this.adjustZoom(1.25);
        } else if (e.key === "-") {
          e.preventDefault();
          this.adjustZoom(1 / 1.25);
        } else if (e.key === "0") {
          e.preventDefault();
          this.resetView();
        } else if (e.key === "ArrowLeft" && this.items.length > 1) {
          e.preventDefault();
          this.stepImage(-1);
        } else if (e.key === "ArrowRight" && this.items.length > 1) {
          e.preventDefault();
          this.stepImage(1);
        }
      };
      doc.addEventListener("keydown", onKey);
      this.removeKeyListener = () => doc.removeEventListener("keydown", onKey);
    }

    this.renderCurrentImage();
  }

  private stepImage(delta: -1 | 1): void {
    if (this.items.length <= 1) return;
    this.currentIndex = (this.currentIndex + delta + this.items.length) % this.items.length;
    this.renderCurrentImage();
  }

  private renderCurrentImage(): void {
    const item = this.items[this.currentIndex];
    if (!item || !this.imgEl) return;
    (this as { titleEl?: { setText?: (t: string) => void } }).titleEl?.setText?.(
      item.label || (this.isZh ? "图片预览" : "Image Preview")
    );
    this.imgEl.setAttribute("src", item.src);
    this.imgEl.setAttribute("alt", item.label || "Image");
    if (this.countLabelEl) {
      this.countLabelEl.setText(`${this.currentIndex + 1} / ${this.items.length}`);
    }
    const vaultFile = this.resolveVaultFile(item.vaultPath);
    this.openFileBtn?.toggleClass?.("pi-agent-hidden", !vaultFile);
    this.resetView();
  }

  private resolveVaultFile(vaultPath?: string): TFile | null {
    if (!vaultPath) return null;
    const vault = (this.app as { vault?: { getAbstractFileByPath?: (p: string) => unknown } } | undefined)?.vault;
    const file = vault?.getAbstractFileByPath?.(vaultPath);
    return file instanceof TFile ? file : null;
  }

  private openVaultFile(): void {
    const item = this.items[this.currentIndex];
    const file = this.resolveVaultFile(item?.vaultPath);
    if (!file) return;
    void this.app.workspace.getLeaf("tab").openFile(file).catch((err: unknown) => {
      console.error("[pimate] open zoomed image file failed", err);
    });
    this.close();
  }

  private adjustZoom(factor: number): void {
    const next = Math.max(0.25, Math.min(8, Number((this.scale * factor).toFixed(3))));
    if (next === this.scale) return;
    this.scale = next;
    if (this.scale <= 1 && !this.naturalSize) {
      this.panX = 0;
      this.panY = 0;
    }
    this.applyTransform();
  }

  private resetView(): void {
    this.scale = 1;
    this.panX = 0;
    this.panY = 0;
    this.naturalSize = false;
    this.applyTransform();
  }

  private applyTransform(): void {
    this.imgEl?.toggleClass?.("is-natural-size", this.naturalSize);
    this.naturalBtn?.toggleClass?.("is-active", this.naturalSize);
    this.stageEl?.toggleClass?.("is-zoomed", this.scale > 1.01 || this.naturalSize);
    const cssImg = this.imgEl as (HTMLImageElement & { setCssProps?: (props: Record<string, string>) => void }) | null;
    cssImg?.setCssProps?.({
      "--pimate-zoom-scale": String(this.scale),
      "--pimate-zoom-x": `${Math.round(this.panX)}px`,
      "--pimate-zoom-y": `${Math.round(this.panY)}px`,
    });
    if (this.zoomLabelEl) {
      const pct = `${Math.round(this.scale * 100)}%`;
      this.zoomLabelEl.setText(this.naturalSize ? `1:1 · ${pct}` : pct);
    }
  }

  onClose(): void {
    this.removeKeyListener?.();
    this.removeKeyListener = undefined;
    this.contentEl?.empty?.();
  }
}

class ContextPreviewModal extends Modal {
  constructor(app: App, private readonly item: ContextItem) {
    super(app);
    this.titleEl.setText(this.item.label || "Context preview");
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pi-agent-context-preview-modal");

    if (this.item.type === "image") {
      contentEl.createEl("img", {
        cls: "pi-agent-context-preview-image",
        attr: { src: `data:${this.item.mimeType || "image/png"};base64,${this.item.value}` },
      });
      return;
    }

    const pre = contentEl.createEl("pre", { cls: "pi-agent-context-preview-text" });
    pre.setText(this.item.value);
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class PiAgentInlineEditModal extends Modal {
  private readonly done: (value: string | null) => void;
  private submitted = false;

  constructor(app: App, done: (value: string | null) => void) {
    super(app);
    this.titleEl.setText("Inline edit with Pimate");
    this.done = done;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pi-agent-editor-modal");

    contentEl.createDiv({
      text: "Describe how Pimate should rewrite the selected text.",
      cls: "pi-agent-suggestion-note",
    });

    const textarea = contentEl.createEl("textarea", {
      cls: "pi-agent-editor-modal-textarea",
      attr: { placeholder: "Make it clearer, shorter, more direct..." },
    });
    textarea.addClass("pi-agent-textarea-min-height");
    textarea.focus();

    const buttons = contentEl.createDiv("pi-agent-editor-modal-buttons");
    const cancel = buttons.createEl("button", { text: "Cancel" });
    const submit = buttons.createEl("button", {
      text: "Apply",
      cls: "mod-cta",
    });

    cancel.onclick = () => {
      this.submitted = true;
      this.done(null);
      this.close();
    };
    submit.onclick = () => {
      this.submitted = true;
      this.done(textarea.value.trim() || null);
      this.close();
    };
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.submitted) this.done(null);
  }
}

class PiAgentInlineEditReviewModal extends Modal {
  private readonly done: (result: InlineEditReviewResult) => void;
  private answered = false;

  constructor(
    app: App,
    private readonly original: string,
    private readonly replacement: string,
    done: (result: InlineEditReviewResult) => void
  ) {
    super(app);
    this.titleEl.setText("Review Pimate inline edit");
    this.done = done;
  }

  private renderSimpleDiff(container: HTMLElement, original: string, replacement: string): void {
    container.empty();
    const lines = this.computeSimpleDiff(original, replacement);
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      container.createSpan({ text: line.text, cls: line.cls });
      if (idx < lines.length - 1) container.appendText("\n");
    }
  }

  private computeSimpleDiff(original: string, replacement: string): Array<{ text: string; cls?: string }> {
    const origLines = original.split("\n");
    const replLines = replacement.split("\n");

    // A full LCS table grows quadratically. Preserve the complete preview
    // for long selections in two blocks instead of allocating millions of
    // cells and thousands of DOM nodes on every keystroke.
    if (origLines.length * replLines.length > 500_000 || origLines.length + replLines.length > 2500) {
      if (original === replacement) return [{ text: original }];
      return [
        { text: "- " + origLines.join("\n- "), cls: "pi-diff-del" },
        { text: "+ " + replLines.join("\n+ "), cls: "pi-diff-ins" },
      ];
    }
    const dp: number[][] = Array(origLines.length + 1)
      .fill(null)
      .map(() => Array(replLines.length + 1).fill(0));

    for (let i = 1; i <= origLines.length; i++) {
      for (let j = 1; j <= replLines.length; j++) {
        if (origLines[i - 1] === replLines[j - 1]) {
          dp[i][j] = dp[i - 1][j - 1] + 1;
        } else {
          dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1]);
        }
      }
    }

    let i = origLines.length;
    let j = replLines.length;
    const result: Array<{ text: string; cls?: string }> = [];

    while (i > 0 || j > 0) {
      if (i > 0 && j > 0 && origLines[i - 1] === replLines[j - 1]) {
        result.push({ text: origLines[i - 1] });
        i--;
        j--;
      } else if (j > 0 && (i === 0 || dp[i][j - 1] >= dp[i - 1][j])) {
        result.push({ text: `+ ${replLines[j - 1]}`, cls: "pi-diff-ins" });
        j--;
      } else {
        result.push({ text: `- ${origLines[i - 1]}`, cls: "pi-diff-del" });
        i--;
      }
    }

    return result.reverse();
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pi-agent-editor-modal");

    contentEl.createDiv({
      text: "Changes Preview (红绿差异比对)",
      cls: "pi-agent-suggestion-title",
    });

    const diffContainer = contentEl.createEl("pre", {
      cls: "pi-agent-diff-view-pre",
    });
    this.renderSimpleDiff(diffContainer, this.original, this.replacement);

    contentEl.createDiv({
      text: "Edit Replacement (可选：微调修改文)",
      cls: "pi-agent-suggestion-title",
    });
    const replacementBox = contentEl.createEl("textarea", {
      cls: "pi-agent-editor-modal-textarea",
    });
    replacementBox.value = this.replacement;
    replacementBox.addClass("pi-agent-textarea-min-height");
    replacementBox.focus();

    // Live update diff view when editing replacement text
    replacementBox.addEventListener("input", () => {
      this.renderSimpleDiff(diffContainer, this.original, replacementBox.value);
    });

    const buttons = contentEl.createDiv("pi-agent-editor-modal-buttons");
    const reject = buttons.createEl("button", { text: "Reject" });
    const regenerate = buttons.createEl("button", { text: "Regenerate" });
    const apply = buttons.createEl("button", {
      text: "Apply",
      cls: "mod-cta",
    });

    reject.onclick = () => {
      this.answered = true;
      this.done({ action: "reject" });
      this.close();
    };
    regenerate.onclick = () => {
      this.answered = true;
      this.done({ action: "regenerate" });
      this.close();
    };
    apply.onclick = () => {
      this.answered = true;
      this.done({ action: "apply", replacement: replacementBox.value });
      this.close();
    };
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.answered) this.done({ action: "reject" });
  }
}

class PiAgentEditorModal extends Modal {
  private value: string;
  private readonly done: (value: string | null) => void;
  private submitted = false;

  constructor(
    app: App,
    title: string,
    prefill: string,
    done: (value: string | null) => void
  ) {
    super(app);
    this.titleEl.setText(title || "Edit response");
    this.value = prefill;
    this.done = done;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pi-agent-editor-modal");

    const textarea = contentEl.createEl("textarea", {
      cls: "pi-agent-editor-modal-textarea",
    });
    textarea.value = this.value;
    textarea.focus();

    const buttons = contentEl.createDiv("pi-agent-editor-modal-buttons");
    const cancel = buttons.createEl("button", { text: "Cancel" });
    const submit = buttons.createEl("button", {
      text: "Submit",
      cls: "mod-cta",
    });

    cancel.onclick = () => {
      this.submitted = true;
      this.done(null);
      this.close();
    };
    submit.onclick = () => {
      this.submitted = true;
      this.done(textarea.value);
      this.close();
    };
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.submitted) this.done(null);
  }
}

export interface ThinkingLevelOption {
  id: string;
  name: string;
  desc: string;
}

export class ThinkingLevelSuggestModal extends SuggestModal<ThinkingLevelOption> {
  constructor(
    app: App,
    private readonly options: ThinkingLevelOption[],
    private readonly isZh: boolean,
    private readonly onChoose: (option: ThinkingLevelOption) => void | Promise<void>
  ) {
    super(app);
    this.setPlaceholder(isZh ? "搜索或选择思考强度..." : "Search or select thinking level...");
  }

  getSuggestions(query: string): ThinkingLevelOption[] {
    const q = query.toLowerCase().trim();
    if (!q) return this.options;
    return this.options.filter(
      (opt) =>
        opt.name.toLowerCase().includes(q) ||
        opt.id.toLowerCase().includes(q) ||
        opt.desc.toLowerCase().includes(q)
    );
  }

  renderSuggestion(option: ThinkingLevelOption, el: HTMLElement): void {
    el.addClass("pi-agent-suggestion");
    el.createDiv({
      text: option.name,
      cls: "pi-agent-suggestion-title",
    });
    el.createDiv({
      text: option.desc,
      cls: "pi-agent-suggestion-note",
    });
  }

  onChooseSuggestion(option: ThinkingLevelOption): void {
    void Promise.resolve(this.onChoose(option)).catch((err: unknown) => {
      console.error("[pimate] thinking level selection failed", err);
    });
  }
}

// ─── Usage Stats Modal (mirrors pi-web UsageStats) ────────────────────
type UsageRangePreset =
  | "today"
  | "yesterday"
  | "last7"
  | "last30"
  | "thisMonth"
  | "all"
  | "custom";

interface UsageModelRow {
  provider: string;
  model: string;
  requestCount: number;
  requestCountExact: boolean;
  input: number;
  output: number;
  thinking: number;
  cacheRead: number;
  cacheWrite: number;
  cacheTotal: number;
  totalTokens: number;
  cost: number;
  costKnown: boolean;
  hitRate: number | null;
  firstUsed: number | null;
  lastUsed: number | null;
}

interface UsageTotals {
  input: number;
  output: number;
  thinking: number;
  cacheRead: number;
  cacheWrite: number;
  cacheTotal: number;
  totalTokens: number;
  cost: number;
  costKnownMessages: number;
  estimatedCostMessages: number;
  unknownCostMessages: number;
  requestCount: number;
  requestCountExact: boolean;
  /** AGY prompts in this range for which no token observation exists. */
  unknownAgyUsageRequests: number;
}

interface UsageResult {
  from: number | null;
  to: number | null;
  sessionCount: number;
  byModel: UsageModelRow[];
  totals: UsageTotals;
}

type UsageSortKey =
  | "requestCount"
  | "totalTokens"
  | "input"
  | "output"
  | "thinking"
  | "cacheRead"
  | "cacheWrite"
  | "cacheTotal"
  | "hitRate"
  | "cost";

function startOfLocalDay(d: Date): Date {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}
function endOfLocalDay(d: Date): Date {
  const x = new Date(d);
  x.setHours(23, 59, 59, 999);
  return x;
}
function toLocalInputValue(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function fromLocalInputValue(s: string): Date {
  return new Date(s);
}
function fmtNum(n: number): string {
  if (n >= 1_000_000_000) return (n / 1_000_000_000).toFixed(2) + "B";
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + "M";
  if (n >= 10_000) return (n / 1000).toFixed(1) + "k";
  if (n >= 1000) return (n / 1000).toFixed(2) + "k";
  return String(n);
}
function fmtCost(n: number): string {
  if (n === 0) return "$0";
  if (n < 0.0001) return "<$0.0001";
  if (n < 0.01) return "$" + n.toFixed(4);
  if (n < 1) return "$" + n.toFixed(3);
  return "$" + n.toFixed(2);
}
function fmtRequestCount(count: number): string {
  return count.toLocaleString();
}
function fmtDateCompact(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}
function hitRateColor(hr: number | null): string {
  if (hr === null) return "var(--text-muted)";
  if (hr >= 0.7) return "rgba(34, 197, 94, 0.95)";
  if (hr >= 0.3) return "rgba(234, 179, 8, 0.95)";
  return "rgba(239, 68, 68, 0.95)";
}
function hitRateLabel(hr: number | null): string {
  if (hr === null) return "—";
  return (hr * 100).toFixed(1) + "%";
}
function rowHasMeasuredUsage(row: Pick<UsageModelRow, "input" | "output" | "thinking" | "cacheRead" | "cacheWrite" | "totalTokens">): boolean {
  return row.input > 0 || row.output > 0 || row.thinking > 0 ||
    row.cacheRead > 0 || row.cacheWrite > 0 || row.totalTokens > 0;
}
function isAgyUsageUnavailable(row: UsageModelRow): boolean {
  return row.provider === "Antigravity" && row.requestCount > 0 && !rowHasMeasuredUsage(row);
}

function normalizeUsageModelName(provider: string, model: string): string {
  const trimmed = (model || "").trim();
  if (!trimmed) return "unknown";
  if (provider === "Antigravity") {
    return trimmed
      .toLowerCase()
      .replace(/-(low|medium|high|xhigh|max)$/, "");
  }
  return trimmed;
}

function getUsageModelRow(
  byModel: Map<string, UsageModelRow>,
  provider: string,
  model: string
): UsageModelRow {
  const normalizedProvider = provider || "unknown";
  const normalizedModel = normalizeUsageModelName(normalizedProvider, model);
  const key = `${normalizedProvider}::${normalizedModel}`;
  let row = byModel.get(key);
  if (!row) {
    row = {
      provider: normalizedProvider,
      model: normalizedModel,
      requestCount: 0,
      requestCountExact: true,
      input: 0,
      output: 0,
      thinking: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cacheTotal: 0,
      totalTokens: 0,
      cost: 0,
      costKnown: true,
      hitRate: null,
      firstUsed: null,
      lastUsed: null,
    };
    byModel.set(key, row);
  }
  return row;
}

export function buildRange(
  preset: UsageRangePreset,
  customFrom: string,
  customTo: string
): { from: number | null; to: number | null; label: string } {
  const now = new Date();
  switch (preset) {
    case "today":
      return {
        from: startOfLocalDay(now).getTime(),
        to: endOfLocalDay(now).getTime(),
        label: "今天 / Today",
      };
    case "yesterday": {
      const y = new Date(now);
      y.setDate(y.getDate() - 1);
      return {
        from: startOfLocalDay(y).getTime(),
        to: endOfLocalDay(y).getTime(),
        label: "昨天 / Yesterday",
      };
    }
    case "last7": {
      const s = new Date(now);
      s.setDate(s.getDate() - 6);
      return {
        from: startOfLocalDay(s).getTime(),
        to: endOfLocalDay(now).getTime(),
        label: "最近 7 天 / Last 7 days",
      };
    }
    case "last30": {
      const s = new Date(now);
      s.setDate(s.getDate() - 29);
      return {
        from: startOfLocalDay(s).getTime(),
        to: endOfLocalDay(now).getTime(),
        label: "最近 30 天 / Last 30 days",
      };
    }
    case "thisMonth": {
      const s = new Date(now.getFullYear(), now.getMonth(), 1);
      return {
        from: startOfLocalDay(s).getTime(),
        to: endOfLocalDay(now).getTime(),
        label: "本月 / This month",
      };
    }
    case "all":
      return { from: null, to: null, label: "全部 / All time" };
    case "custom": {
      const from = customFrom
        ? fromLocalInputValue(customFrom).getTime()
        : startOfLocalDay(now).getTime();
      const to = customTo
        ? fromLocalInputValue(customTo).getTime() + (customTo.length === 16 ? 59_999 : 0)
        : now.getTime();
      const f = new Date(from);
      const t = new Date(to);
      const fmt = (d: Date) => `${d.getMonth() + 1}/${d.getDate()}`;
      return { from, to, label: `${fmt(f)} – ${fmt(t)}` };
    }
  }
}

// 一条精简的用量记录（按文件持久化，供增量缓存与范围过滤复用）：
// [ts, provider, model, user entry ID]
type RequestRecord = [number, string, string, string?];

interface UsageCacheFile {
  size: number;
  ctimeMs?: number;
  ino?: number;
  prefixSignature?: string;
  pendingRequests?: number;
  mtimeMs: number;
  processedLines: number;
  processedBytes?: number;
  records: PiUsageRecord[];
  hasEntryIds?: boolean;
  requestRecords: RequestRecord[];
  currentProvider: string;
  currentModel: string;
}

interface UsageCache {
  version: number;
  perFile: Record<string, UsageCacheFile>;
}

const USAGE_CACHE_VERSION = 2;
const USAGE_SCAN_CHUNK_BYTES = 1024 * 1024;
let memoryUsageCache: {
  cachePath: string;
  mtimeMs: number;
  size: number;
  cache: UsageCache;
} | null = null;

function usageCachePath(): string {
  return join(homedir(), ".pi", "agent", "usage-cache.json");
}

function loadUsageCache(cachePath: string): UsageCache | null {
  try {
    if (!existsSync(cachePath)) return null;
    const st = statSync(cachePath);
    if (
      memoryUsageCache &&
      memoryUsageCache.cachePath === cachePath &&
      memoryUsageCache.mtimeMs === st.mtimeMs &&
      memoryUsageCache.size === st.size
    ) {
      return memoryUsageCache.cache;
    }
    const raw = readFileSync(cachePath, "utf8");
    const c = JSON.parse(raw) as UsageCache;
    if (!c || c.version !== USAGE_CACHE_VERSION || !c.perFile || typeof c.perFile !== "object" || Array.isArray(c.perFile)) return null;
    for (const [key, file] of Object.entries(c.perFile)) {
      if (!Array.isArray(file?.records) || !file.records.every(Array.isArray) ||
          (file.requestRecords != null && (!Array.isArray(file.requestRecords) || !file.requestRecords.every(Array.isArray)))) {
        delete c.perFile[key];
      }
    }
    memoryUsageCache = { cachePath, mtimeMs: st.mtimeMs, size: st.size, cache: c };
    return c;
  } catch {
    return null;
  }
}

function saveUsageCache(cachePath: string, cache: UsageCache): void {
  const tmp = cachePath + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify(cache), { flag: "wx", mode: 0o600 });
    renameSync(tmp, cachePath);
    const st = statSync(cachePath);
    memoryUsageCache = { cachePath, mtimeMs: st.mtimeMs, size: st.size, cache };
  } catch {
    try { unlinkSync(tmp); } catch { /* no temporary file */ }
  }
}

// A growing file can be a replacement with a newline at the old offset.
// Check small samples on both sides of the processed prefix before appending.
function usagePrefixSignature(fd: number, end: number): string {
  const hash = createHash("sha256");
  const sample = Buffer.allocUnsafe(Math.min(4096, end));
  const addSample = (pos: number) => {
    if (readSync(fd, sample, 0, sample.length, pos) !== sample.length) {
      throw new Error("Session changed during scan");
    }
    hash.update(sample);
  };
  if (end > 0) addSample(0);
  if (end > sample.length) addSample(end - sample.length);
  return hash.digest("hex");
}

// Buffer only the unfinished line between chunks, even for large image/tool
// messages. A trailing line without a newline is retried on the next append.
function* completeUsageLines(fd: number, start: number, size: number): Generator<Buffer> {
  const buffer = Buffer.allocUnsafe(Math.min(USAGE_SCAN_CHUNK_BYTES, Math.max(1, size - start)));
  const parts: Buffer[] = [];
  let offset = start;
  while (offset < size) {
    const count = readSync(fd, buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (count <= 0) throw new Error("Session truncated during scan");
    offset += count;
    const chunk = buffer.subarray(0, count);
    let begin = 0;
    while (begin < count) {
      const nl = chunk.indexOf(0x0a, begin);
      if (nl === -1) {
        parts.push(Buffer.from(chunk.subarray(begin)));
        break;
      }
      const tail = chunk.subarray(begin, nl);
      if (parts.length) {
        parts.push(tail);
        yield Buffer.concat(parts);
        parts.length = 0;
      } else {
        yield tail;
      }
      begin = nl + 1;
    }
  }
}

function usageTimestamp(value: unknown): number {
  const ts = typeof value === "string" ? Date.parse(value) : Number(value);
  return Number.isFinite(ts) && ts > 0 ? ts : 0;
}

function usageQuantity(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export function parseUsageFile(
  fullPath: string,
  cached: UsageCacheFile | undefined,
  st: { size: number; mtimeMs: number; ctimeMs?: number; ino?: number }
): UsageCacheFile {
  let fd: number | null = null;
  try {
    fd = openSync(fullPath, "r");
    const prevBytes = cached?.processedBytes ?? -1;
    const canResume = cached && cached.hasEntryIds && cached.prefixSignature &&
      Number.isSafeInteger(prevBytes) && prevBytes >= 0 && prevBytes <= cached.size &&
      st.size > cached.size && (cached.ino == null || st.ino === cached.ino) &&
      cached.prefixSignature === usagePrefixSignature(fd, prevBytes);
    const previous = canResume ? cached : undefined;
    const records = previous?.records.slice() ?? [];
    const requestRecords = previous?.requestRecords.slice() ?? [];
    let pendingRequests = previous?.pendingRequests ?? 0;
    let currentProvider = previous?.currentProvider || "unknown";
    let currentModel = previous?.currentModel || "unknown";
    let processedLines = previous?.processedLines ?? 0;
    let processedBytes = previous ? prevBytes : 0;

    for (const bytes of completeUsageLines(fd, processedBytes, st.size)) {
      processedBytes += bytes.length + 1;
      processedLines++;
      if (!bytes.includes('"message"') && !bytes.includes('"model_change"')) continue;
      let evt: any;
      try {
        evt = JSON.parse(bytes.toString("utf8"));
      } catch {
        continue;
      }
      if (evt?.type === "model_change") {
        if (typeof evt.provider === "string" && evt.provider.trim()) currentProvider = evt.provider.trim();
        if (typeof evt.modelId === "string" && evt.modelId.trim()) currentModel = evt.modelId.trim();
        continue;
      }
      if (evt?.type !== "message" || !evt.message) continue;
      const msg = evt.message;
      const ts = usageTimestamp(evt.timestamp) || usageTimestamp(msg.timestamp);
      const entryId = typeof evt.id === "string" ? evt.id : undefined;
      if (msg.role === "user") {
        requestRecords.push([ts, currentProvider, currentModel, entryId]);
        pendingRequests++;
        continue;
      }
      if (msg.role !== "assistant") continue;
      const provider = [msg.provider, evt.provider].find(v => typeof v === "string" && v.trim()) || currentProvider;
      const model = [msg.model, evt.model].find(v => typeof v === "string" && v.trim()) || currentModel;
      currentProvider = provider;
      currentModel = model;
      // A new Pi session may not emit a model_change before its first user
      // message. The first assistant response identifies the actual model.
      for (let i = Math.max(0, requestRecords.length - pendingRequests); i < requestRecords.length; i++) {
        const [time, p, m, id] = requestRecords[i];
        if (p === "unknown" || m === "unknown") {
          requestRecords[i] = [time, p === "unknown" ? provider : p, m === "unknown" ? model : m, id];
        }
      }
      pendingRequests = 0;
      const usage = msg.usage;
      if (!usage) continue;
      const input = usageQuantity(usage.input);
      const output = usageQuantity(usage.output);
      const cacheRead = usageQuantity(usage.cacheRead);
      const cacheWrite = usageQuantity(usage.cacheWrite);
      const total = usageQuantity(usage.totalTokens) || input + output + cacheRead + cacheWrite;
      const cost = usageQuantity(usage.cost?.total);
      records.push([ts, provider, model, input, output, cacheRead, cacheWrite, total, cost, entryId]);
    }

    return {
      size: st.size,
      mtimeMs: st.mtimeMs,
      ctimeMs: st.ctimeMs,
      ino: st.ino,
      prefixSignature: usagePrefixSignature(fd, processedBytes),
      processedLines,
      processedBytes,
      records,
      hasEntryIds: true,
      requestRecords,
      pendingRequests,
      currentProvider,
      currentModel,
    };
  } catch {
    return cached ?? {
      size: 0,
      mtimeMs: 0,
      processedLines: 0,
      processedBytes: 0,
      records: [],
      requestRecords: [],
      currentProvider: "unknown",
      currentModel: "unknown",
    };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

// 增量扫描：mtime+size 未变的文件直接复用缓存记录，只读变化的文件；
// 保留已删除文件的历史；有变更时回写缓存。
export function scanUsageIncremental(
  sessionsBaseDir: string,
  cachePath: string
): UsageCache {
  let cache = loadUsageCache(cachePath);
  if (!cache) cache = { version: USAGE_CACHE_VERSION, perFile: {} };
  let dirty = false;
  if (existsSync(sessionsBaseDir)) {
    let workspaceDirs: string[];
    try {
      workspaceDirs = readdirSync(sessionsBaseDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && entry.name.startsWith("--") && entry.name.endsWith("--"))
        .map(entry => join(sessionsBaseDir, entry.name));
    } catch {
      return cache;
    }
    for (const wsDir of workspaceDirs) {
      let files: string[];
      try {
        files = readdirSync(wsDir).filter((f) => f.endsWith(".jsonl"));
      } catch {
        continue;
      }
      for (const f of files) {
        const fullPath = join(wsDir, f);
        let st;
        try {
          st = lstatSync(fullPath);
          if (!st.isFile()) continue;
        } catch {
          continue;
        }
        const rel = relative(sessionsBaseDir, fullPath).replace(/\\/g, "/");
        const cached = cache.perFile[rel];
        if (cached?.hasEntryIds && cached.prefixSignature && cached.size === st.size &&
            cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs && cached.ino === st.ino) {
          continue; // 命中缓存，复用 cached.records
        }
        const parsed = parseUsageFile(fullPath, cached?.hasEntryIds ? cached : undefined, st);
        // Keep old records if the file disappeared or became unreadable during migration.
        if (cached && !parsed.hasEntryIds) continue;
        cache.perFile[rel] = parsed;
        dirty = true;
      }
    }
  }
  // 注意：已从磁盘删除的 session 文件不清理 —— 其 records 作为历史保留，
  // 仍参与统计。文件截断/轮转（size 变小）由 parseUsageFile 全量重建处理。
  if (dirty) saveUsageCache(cachePath, cache);
  return cache;
}

// 在已缓存的全量记录上按 [from, to] 过滤并聚合，无需再次读盘。
function matchesUsageRange(ts: number, from: number | null, to: number | null): boolean {
  if (from == null && to == null) return true;
  return ts > 0 && (from == null || ts >= from) && (to == null || ts <= to);
}

export function aggregateUsage(
  perFile: Record<string, UsageCacheFile>,
  from: number | null,
  to: number | null
): UsageResult {
  const byModel = new Map<string, UsageModelRow>();
  const totals: UsageTotals = {
    input: 0,
    output: 0,
    thinking: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheTotal: 0,
    totalTokens: 0,
    cost: 0,
    costKnownMessages: 0,
    estimatedCostMessages: 0,
    unknownCostMessages: 0,
    requestCount: 0,
    requestCountExact: true,
    unknownAgyUsageRequests: 0,
  };
  let sessionCount = 0;
  const seenUsage = new Set<string>();
  const seenRequests = new Set<string>();
  for (const key of Object.keys(perFile)) {
    const cacheFile = perFile[key];
    const fileRecords = cacheFile.records;
    let touched = false;
    for (const r of fileRecords) {
      const ts = r[0];
      if (!matchesUsageRange(ts, from, to)) {
        continue;
      }
      if (!isNewPiUsageRecord(r, seenUsage)) continue;
      const provider = r[1];
      const model = r[2];
      const row = getUsageModelRow(byModel, provider, model);
      const input = r[3];
      const output = r[4];
      const cacheRead = r[5];
      const cacheWrite = r[6];
      const total = r[7];
      const cost = r[8];
      row.input += input;
      row.output += output;
      row.cacheRead += cacheRead;
      row.cacheWrite += cacheWrite;
      row.cacheTotal += cacheRead + cacheWrite;
      row.totalTokens += total;
      row.cost += cost;
      if (ts) {
        if (row.firstUsed == null || ts < row.firstUsed) row.firstUsed = ts;
        if (row.lastUsed == null || ts > row.lastUsed) row.lastUsed = ts;
      }
      totals.input += input;
      totals.output += output;
      totals.costKnownMessages += 1;
      totals.cacheRead += cacheRead;
      totals.cacheWrite += cacheWrite;
      totals.totalTokens += total;
      totals.cost += cost;
      touched = true;
    }
    for (const request of cacheFile.requestRecords || []) {
      const ts = request[0];
      if (!matchesUsageRange(ts, from, to)) {
        continue;
      }
      if (request[3] && ts > 0) {
        const key = String(ts) + ":" + request[3];
        if (seenRequests.has(key)) continue;
        seenRequests.add(key);
      }
      const row = getUsageModelRow(byModel, request[1], request[2]);
      row.requestCount += 1;
      if (ts) {
        if (row.firstUsed == null || ts < row.firstUsed) row.firstUsed = ts;
        if (row.lastUsed == null || ts > row.lastUsed) row.lastUsed = ts;
      }
      totals.requestCount += 1;
      touched = true;
    }
    if (touched) sessionCount += 1;
  }
  for (const row of byModel.values()) {
    if (row.requestCount && !row.input && !row.output && !row.cacheRead && !row.cacheWrite && !row.totalTokens) {
      row.costKnown = false;
    }
    row.hitRate = computeHitRate(row.input, row.cacheRead, row.cacheWrite);
  }
  totals.cacheTotal = totals.cacheRead + totals.cacheWrite;
  const list = Array.from(byModel.values()).sort(
    (a, b) => b.totalTokens - a.totalTokens
  );
  return { from, to, sessionCount, byModel: list, totals };
}

function scanUsageRange(
  sessionsBaseDir: string,
  from: number | null,
  to: number | null
): UsageResult {
  const cache = scanUsageIncremental(sessionsBaseDir, usageCachePath());
  return aggregateUsage(cache.perFile, from, to);
}

function subtractAgyUsage(
  current: AgyUsageTotals,
  previous: AgyUsageTotals | null
): AgyUsageTotals {
  if (!previous) return { ...current };
  const subtract = (a: number, b: number) => Math.max(0, a - b);
  return {
    input: subtract(current.input, previous.input),
    output: subtract(current.output, previous.output),
    thinking: subtract(current.thinking, previous.thinking),
    cacheRead: subtract(current.cacheRead, previous.cacheRead),
    total: subtract(current.total, previous.total),
  };
}

function agyUsageHasValues(usage: AgyUsageTotals): boolean {
  return usage.input > 0 || usage.output > 0 || usage.thinking > 0 || usage.cacheRead > 0 || usage.total > 0;
}

export function deriveAgyUsageDeltas(
  snapshots: AgyUsageSnapshot[]
): Array<{ snapshot: AgyUsageSnapshot; delta: AgyUsageTotals; baseline: boolean }> {
  const grouped = new Map<string, AgyUsageSnapshot[]>();
  const seen = new Set<string>();
  for (const snapshot of snapshots) {
    const totals = snapshot.cumulative;
    // A zero-only frame provides no usable baseline. The next valid snapshot
    // may still include every token observed before it.
    if (!agyUsageHasValues(totals)) continue;
    const key = [
      snapshot.conversationId,
      snapshot.numTurns ?? "",
      totals.input,
      totals.output,
      totals.thinking,
      totals.cacheRead,
      totals.total,
    ].join(":");
    if (seen.has(key)) continue;
    seen.add(key);
    const list = grouped.get(snapshot.conversationId) || [];
    list.push(snapshot);
    grouped.set(snapshot.conversationId, list);
  }

  const result: Array<{ snapshot: AgyUsageSnapshot; delta: AgyUsageTotals; baseline: boolean }> = [];
  for (const list of grouped.values()) {
    list.sort((a, b) => {
      // A failed terminal frame may not include num_turns even though AGY
      // already emitted a valid usage frame. Keep journal chronology primary;
      // otherwise that unnumbered snapshot would be sorted after every later
      // numbered one and could be counted as a false reset.
      if (a.observedAt !== b.observedAt) return a.observedAt - b.observedAt;
      const aTurn = a.numTurns ?? Number.MAX_SAFE_INTEGER;
      const bTurn = b.numTurns ?? Number.MAX_SAFE_INTEGER;
      return aTurn - bTurn;
    });

    let previous: AgyUsageTotals | null = null;
    for (const snapshot of list) {
      const current = { ...snapshot.cumulative };
      if (!current.total) current.total = current.input + current.output;
      const reset = previous && (
        current.input < previous.input ||
        current.output < previous.output ||
        current.total < previous.total
      );
      if (previous && !reset) {
        // AGY can omit optional counters or send zero for them. A decrease
        // alone must not restart all cumulative counters or count the same
        // cache reads again when the next full frame arrives.
        current.thinking = Math.max(current.thinking, previous.thinking);
        current.cacheRead = Math.max(current.cacheRead, previous.cacheRead);
      }
      // When `previous` exists and AGY's cumulative counter resets, `current` is
      // the new turn's own usage (not pre-Pimate history). When `!previous`,
      // Pimate-originated conversations (even if Turn 1 failed before emitting
      // usage and Turn 2 reports numTurns > 1) are also newly incurred usage.
      const baseline = !previous
        ? snapshot.origin === "pimate"
          ? false
          : snapshot.numTurns == null || snapshot.numTurns > 1
        : false;
      result.push({
        snapshot,
        delta: reset ? current : subtractAgyUsage(current, previous),
        baseline,
      });
      previous = current;
    }
  }
  return result;
}

async function scanAgyUsageRange(
  from: number | null,
  to: number | null
): Promise<UsageResult> {
  const [snapshots, requestRecords] = await Promise.all([
    AgyUsageStore.readAll(),
    AgyRequestStore.readAll(),
  ]);
  return aggregateAgyUsage(snapshots, requestRecords, from, to, AgyAgentClient.getAgyDataDir());
}

export async function aggregateAgyUsage(
  snapshots: AgyUsageSnapshot[],
  requestRecords: AgyRequestRecord[],
  from: number | null,
  to: number | null,
  dataDir: string
): Promise<UsageResult> {
  const boundedRange = from != null || to != null;
  const byModel = new Map<string, UsageModelRow>();
  const totals: UsageTotals = {
    input: 0,
    output: 0,
    thinking: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheTotal: 0,
    totalTokens: 0,
    cost: 0,
    costKnownMessages: 0,
    estimatedCostMessages: 0,
    unknownCostMessages: 0,
    requestCount: 0,
    requestCountExact: true,
    unknownAgyUsageRequests: 0,
  };
  const sessions = new Set<string>();
  // No historical AGY transcript backfill: snapshots observed before the
  // first Pimate-owned request remain visible with an approximate count.
  const trackingStartedAt = requestRecords.reduce<number | null>(
    (earliest, record) =>
      earliest == null ? record.observedAt : Math.min(earliest, record.observedAt),
    null
  );

  const observations = deriveAgyUsageDeltas(snapshots);
  const { deltas: expandedDeltas, firstModelBySnapshot } =
    await expandAgyUsageDeltasWithTranscripts(observations, {
      dataDir,
      isOrchestratorModel: isAgyFixedEffortModel,
    });

  // For split Orchestrator turns, count each PLANNER_RESPONSE step on its real
  // sub-model so executors do not show 0 requests, while retaining unmatched
  // usage-less prompt submissions from the prompt ledger.
  const requestsByConversation = new Map<string, AgyRequestRecord[]>();
  for (const request of requestRecords) {
    const list = requestsByConversation.get(request.conversationId) || [];
    list.push(request);
    requestsByConversation.set(request.conversationId, list);
  }
  for (const list of requestsByConversation.values()) list.sort((a, b) => a.observedAt - b.observedAt);
  const nextRequest = new Map<string, number>();
  const matchedExpandedRequests = new Set<AgyRequestRecord>();
  for (const { snapshot, delta, baseline } of observations) {
    const id = snapshot.conversationId;
    const list = requestsByConversation.get(id) || [];
    let index = nextRequest.get(id) ?? 0;
    let match: AgyRequestRecord | undefined;
    while (index < list.length && list[index].observedAt <= snapshot.observedAt) match = list[index++];
    nextRequest.set(id, index);
    const planner = firstModelBySnapshot.get(snapshot);
    if (match && planner && isAgyFixedEffortModel(match.model)) {
      matchedExpandedRequests.add(match);
    }
    if (!planner && (trackingStartedAt == null || snapshot.observedAt < trackingStartedAt) &&
        !(boundedRange && baseline) && matchesUsageRange(snapshot.observedAt, from, to) && agyUsageHasValues(delta)) {
      const row = getUsageModelRow(byModel, "Antigravity", snapshot.model);
      row.requestCount += 1;
      row.requestCountExact = false;
      totals.requestCount += 1;
      totals.requestCountExact = false;
      sessions.add(id);
    }
  }
  for (const { snapshot, delta, baseline, fromTranscript } of expandedDeltas) {
    // A first observation of an existing conversation contains AGY's entire
    // historical cumulative usage. Keep it available in "All time", but do
    // not attribute that old usage to the day on which Pimate first saw it.
    if (boundedRange && baseline) continue;
    if (from != null && snapshot.observedAt < from) continue;
    if (to != null && snapshot.observedAt > to) continue;
    if (!agyUsageHasValues(delta)) continue;

    const provider = "Antigravity";
    const model = snapshot.model || "unknown";
    const cost = calculateAgyCost(model, delta, snapshot.observedAt);
    const row = getUsageModelRow(byModel, provider, model);
    row.costKnown = row.costKnown && cost !== null;
    if (fromTranscript) {
      row.requestCount += 1;
      totals.requestCount += 1;
    }
    row.input += delta.input;
    row.output += delta.output;
    row.thinking += delta.thinking;
    row.cacheRead += delta.cacheRead;
    row.cacheTotal += delta.cacheRead;
    // AGY's raw total_tokens excludes cache_read_tokens. Normalize it here so
    // AGY rows use the same all-token total as Pi rows in the unified report.
    const accountingTotal = getAgyAccountingTotal(delta);
    row.totalTokens += accountingTotal;
    row.cost += cost ?? 0;
    if (row.firstUsed == null || snapshot.observedAt < row.firstUsed) row.firstUsed = snapshot.observedAt;
    if (row.lastUsed == null || snapshot.observedAt > row.lastUsed) row.lastUsed = snapshot.observedAt;

    totals.input += delta.input;
    totals.output += delta.output;
    totals.thinking += delta.thinking;
    totals.cacheRead += delta.cacheRead;
    totals.cacheTotal += delta.cacheRead;
    totals.totalTokens += accountingTotal;
    if (cost === null) {
      totals.unknownCostMessages += 1;
    } else {
      totals.cost += cost;
      totals.costKnownMessages += 1;
      totals.estimatedCostMessages += 1;
    }
    sessions.add(snapshot.conversationId);
  }

  // New AGY requests are counted from Pimate's own prompt ledger. This also
  // includes requests that produced no usage snapshot (for example a failed
  // or usage-less turn), without reading AGY's global transcript directory.
  for (const request of requestRecords) {
    if (
      (from != null && request.observedAt < from) ||
      (to != null && request.observedAt > to)
    ) {
      continue;
    }
    if (matchedExpandedRequests.has(request)) continue;
    const row = getUsageModelRow(byModel, "Antigravity", request.model);
    row.requestCount += 1;
    if (
      row.input === 0 && row.output === 0 && row.thinking === 0 &&
      row.cacheRead === 0 && row.cacheWrite === 0 && row.totalTokens === 0
    ) {
      row.costKnown = false;
    }
    if (row.firstUsed == null || request.observedAt < row.firstUsed) {
      row.firstUsed = request.observedAt;
    }
    if (row.lastUsed == null || request.observedAt > row.lastUsed) {
      row.lastUsed = request.observedAt;
    }
    totals.requestCount += 1;
    sessions.add(request.conversationId);
  }

  for (const row of byModel.values()) {
    row.hitRate = computeHitRate(row.input, row.cacheRead, row.cacheWrite);
    if (isAgyUsageUnavailable(row)) {
      totals.unknownAgyUsageRequests += row.requestCount;
    }
  }

  return {
    from,
    to,
    sessionCount: sessions.size,
    byModel: [...byModel.values()].sort((a, b) => b.totalTokens - a.totalTokens),
    totals,
  };
}

function mergeUsageResults(results: UsageResult[]): UsageResult {
  const byModel = new Map<string, UsageModelRow>();
  const totals: UsageTotals = {
    input: 0,
    output: 0,
    thinking: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheTotal: 0,
    totalTokens: 0,
    cost: 0,
    costKnownMessages: 0,
    estimatedCostMessages: 0,
    unknownCostMessages: 0,
    requestCount: 0,
    requestCountExact: true,
    unknownAgyUsageRequests: 0,
  };
  for (const result of results) {
    totals.input += result.totals.input;
    totals.output += result.totals.output;
    totals.thinking += result.totals.thinking;
    totals.cacheRead += result.totals.cacheRead;
    totals.cacheWrite += result.totals.cacheWrite;
    totals.cacheTotal += result.totals.cacheTotal;
    totals.totalTokens += result.totals.totalTokens;
    totals.cost += result.totals.cost;
    totals.costKnownMessages += result.totals.costKnownMessages;
    totals.estimatedCostMessages += result.totals.estimatedCostMessages;
    totals.unknownCostMessages += result.totals.unknownCostMessages;
    totals.requestCount += result.totals.requestCount;
    totals.requestCountExact = totals.requestCountExact && result.totals.requestCountExact;
    totals.unknownAgyUsageRequests += result.totals.unknownAgyUsageRequests;

    for (const row of result.byModel) {
      const key = `${row.provider}::${row.model}`;
      const existing = byModel.get(key);
      if (!existing) {
        byModel.set(key, { ...row });
        continue;
      }
      existing.requestCount += row.requestCount;
      existing.requestCountExact = existing.requestCountExact && row.requestCountExact;
      existing.input += row.input;
      existing.output += row.output;
      existing.thinking += row.thinking;
      existing.cacheRead += row.cacheRead;
      existing.cacheWrite += row.cacheWrite;
      existing.cacheTotal += row.cacheTotal;
      existing.totalTokens += row.totalTokens;
      existing.cost += row.cost;
      existing.costKnown = existing.costKnown && row.costKnown;
      if (row.firstUsed != null && (existing.firstUsed == null || row.firstUsed < existing.firstUsed)) {
        existing.firstUsed = row.firstUsed;
      }
      if (row.lastUsed != null && (existing.lastUsed == null || row.lastUsed > existing.lastUsed)) {
        existing.lastUsed = row.lastUsed;
      }
    }
  }

  for (const row of byModel.values()) {
    row.hitRate = computeHitRate(row.input, row.cacheRead, row.cacheWrite);
  }

  return {
    from: results[0]?.from ?? null,
    to: results[0]?.to ?? null,
    sessionCount: results.reduce((sum, result) => sum + result.sessionCount, 0),
    byModel: [...byModel.values()].sort((a, b) => b.totalTokens - a.totalTokens),
    totals,
  };
}

export function aggregateDshUsage(
  perFile: Record<string, DshUsageCacheFile>,
  from: number | null,
  to: number | null
): UsageResult {
  const byModel = new Map<string, UsageModelRow>();
  const totals: UsageTotals = {
    input: 0,
    output: 0,
    thinking: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheTotal: 0,
    totalTokens: 0,
    cost: 0,
    costKnownMessages: 0,
    estimatedCostMessages: 0,
    unknownCostMessages: 0,
    requestCount: 0,
    requestCountExact: true,
    unknownAgyUsageRequests: 0,
  };
  let sessionCount = 0;
  for (const cacheFile of Object.values(perFile)) {
    let touched = false;
    for (const r of cacheFile.records || []) {
      const ts = r[0];
      if (!matchesUsageRange(ts, from, to)) {
        continue;
      }
      const provider = r[1] || "deepseek-official";
      const model = r[2] || "unknown";
      const row = getUsageModelRow(byModel, provider, model);
      const input = r[3];
      const output = r[4];
      const thinking = r[5];
      const cacheRead = r[6];
      const cacheWrite = r[7];
      const total = r[8];
      const cost = r[9];
      row.input += input;
      row.output += output;
      row.thinking += thinking;
      row.cacheRead += cacheRead;
      row.cacheWrite += cacheWrite;
      row.cacheTotal += cacheRead + cacheWrite;
      row.totalTokens += total;
      if (cost >= 0) {
        row.cost += cost;
        totals.cost += cost;
        totals.costKnownMessages += 1;
      } else {
        row.costKnown = false;
        totals.unknownCostMessages += 1;
      }
      if (ts) {
        if (row.firstUsed == null || ts < row.firstUsed) row.firstUsed = ts;
        if (row.lastUsed == null || ts > row.lastUsed) row.lastUsed = ts;
      }
      totals.input += input;
      totals.output += output;
      totals.thinking += thinking;
      totals.cacheRead += cacheRead;
      totals.cacheWrite += cacheWrite;
      totals.totalTokens += total;
      touched = true;
    }
    for (const req of cacheFile.requestRecords || []) {
      const ts = req[0];
      if (!matchesUsageRange(ts, from, to)) {
        continue;
      }
      const row = getUsageModelRow(byModel, req[1] || "deepseek-official", req[2] || "unknown");
      row.requestCount += 1;
      if (ts) {
        if (row.firstUsed == null || ts < row.firstUsed) row.firstUsed = ts;
        if (row.lastUsed == null || ts > row.lastUsed) row.lastUsed = ts;
      }
      totals.requestCount += 1;
      touched = true;
    }
    if (touched && !cacheFile.isSubagent) sessionCount += 1;
  }
  for (const row of byModel.values()) {
    row.hitRate = computeHitRate(row.input, row.cacheRead, row.cacheWrite);
  }
  totals.cacheTotal = totals.cacheRead + totals.cacheWrite;
  return {
    from,
    to,
    sessionCount,
    byModel: Array.from(byModel.values()).sort((a, b) => b.totalTokens - a.totalTokens),
    totals,
  };
}

function scanDshUsageRange(from: number | null, to: number | null): UsageResult {
  const cache = scanDshUsageIncremental();
  return aggregateDshUsage(cache.perFile, from, to);
}

async function scanUnifiedUsageRange(
  sessionsBaseDir: string,
  from: number | null,
  to: number | null,
  engineScope: DashboardEngineScope = "all"
): Promise<UsageResult> {
  const parts: UsageResult[] = [];
  if (engineScope === "all" || engineScope === "pi") {
    parts.push(scanUsageRange(sessionsBaseDir, from, to));
  }
  if (engineScope === "all" || engineScope === "agy") {
    parts.push(await scanAgyUsageRange(from, to));
  }
  if (engineScope === "all" || engineScope === "dsh") {
    parts.push(scanDshUsageRange(from, to));
  }
  return mergeUsageResults(parts);
}

class UsageStatsModal extends Modal {
  private boardTab: "overview" | "models" = "overview";
  private engineScope: DashboardEngineScope = "all";
  private preset: UsageRangePreset = "last7";
  private customFrom: string = toLocalInputValue(
    startOfLocalDay(new Date(new Date().setDate(new Date().getDate() - 6)))
  );
  private customTo: string = toLocalInputValue(new Date());
  private data: UsageResult | null = null;
  private dashData: ActivityDashboardDataset | null = null;
  private loading = false;
  private error: string | null = null;
  private sortKey: UsageSortKey = "totalTokens";
  private sortDir: "asc" | "desc" = "desc";
  private bodyEl: HTMLElement | null = null;
  private dashboardWrapEl: HTMLElement | null = null;
  private summaryEl: HTMLElement | null = null;
  private tableEl: HTMLElement | null = null;
  private statusEl: HTMLElement | null = null;
  private rangeLabelEl: HTMLElement | null = null;
  private disposeDashboard: (() => void) | null = null;
  private reqId = 0;
  private lang: "zh" | "en" = "zh";

  constructor(app: App, lang: string) {
    super(app);
    this.lang = lang === "zh" ? "zh" : "en";
  }

  onOpen(): void {
    const { contentEl, modalEl } = this;
    contentEl.empty();
    modalEl.addClass("pi-agent-usage-modal");
    contentEl.addClass("pi-agent-usage-content");
    this.render();
  }

  onClose(): void {
    this.reqId++;
    this.disposeDashboard?.();
    this.disposeDashboard = null;
    this.contentEl.empty();
    this.modalEl.removeClass("pi-agent-usage-modal");
    this.modalEl.removeClass("is-overview");
  }

  private render(): void {
    const { contentEl } = this;
    this.modalEl.toggleClass("is-overview", this.boardTab === "overview");
    this.disposeDashboard?.();
    this.disposeDashboard = null;
    contentEl.empty();
    this.dashboardWrapEl = null;
    this.summaryEl = null;
    this.tableEl = null;
    const isZh = this.lang === "zh";
    const range = buildRange(this.preset, this.customFrom, this.customTo);
    // Header
    const header = contentEl.createDiv("pi-agent-usage-header");
    const titleWrap = header.createDiv("pi-agent-usage-title");
    const titleIcon = titleWrap.createSpan();
    setIcon(titleIcon, "bar-chart-3");
    const titleText = titleWrap.createSpan({ text: isZh ? "Token 用量" : "Token Usage" });
    titleText.addClass("pi-agent-title-text-spaced");
    this.rangeLabelEl = titleWrap.createSpan({
      text: this.boardTab === "models" ? ` · ${range.label}` : "",
      cls: "pi-agent-usage-range-label",
    });

    const boardTabsEl = header.createDiv("pi-agent-usage-board-tabs");
    const boardTabs: Array<{ id: "overview" | "models"; label: string }> = [
      { id: "overview", label: isZh ? "活动看板" : "Activity" },
      { id: "models", label: isZh ? "模型明细" : "Models" },
    ];
    for (const bt of boardTabs) {
      const btn = boardTabsEl.createEl("button", {
        text: bt.label,
        cls: `pi-agent-usage-board-tab${this.boardTab === bt.id ? " is-active" : ""}`,
      });
      btn.onclick = () => {
        if (this.boardTab === bt.id) return;
        this.boardTab = bt.id;
        this.render();
      };
    }

    const scopeTabsEl = header.createDiv("pi-agent-usage-scope-tabs");
    const scopeOpts: Array<{ id: DashboardEngineScope; label: string }> = [
      { id: "all", label: isZh ? "全部" : "All" },
      { id: "agy", label: "AGY" },
      { id: "pi", label: "Pi" },
      { id: "dsh", label: "DSH" },
    ];
    for (const sc of scopeOpts) {
      const btn = scopeTabsEl.createEl("button", {
        text: sc.label,
        cls: `pi-agent-usage-scope-tab${this.engineScope === sc.id ? " is-active" : ""}`,
      });
      btn.onclick = () => {
        if (this.engineScope === sc.id) return;
        this.engineScope = sc.id;
        this.render();
      };
    }

    this.statusEl = header.createDiv("pi-agent-usage-status");

    const refreshBtn = header.createEl("button", { cls: "pi-agent-usage-btn-icon", attr: { title: isZh ? "刷新" : "Refresh", "aria-label": "Refresh" } });
    setIcon(refreshBtn, "refresh-cw");
    refreshBtn.onclick = () => this.scan();
    const closeBtn = header.createEl("button", { cls: "pi-agent-usage-btn-icon", attr: { title: isZh ? "关闭" : "Close", "aria-label": "Close" } });
    setIcon(closeBtn, "x");
    closeBtn.onclick = () => this.close();

    if (this.boardTab === "overview") {
      this.dashboardWrapEl = contentEl.createDiv("pi-agent-usage-dashboard-wrap");
    } else {
      // Range selector (legacy model breakdown board)
      const rangeBar = contentEl.createDiv("pi-agent-usage-rangebar");
      const presets: { id: UsageRangePreset; label: string }[] = [
        { id: "today", label: isZh ? "今天" : "Today" },
        { id: "yesterday", label: isZh ? "昨天" : "Yesterday" },
        { id: "last7", label: isZh ? "最近 7 天" : "Last 7d" },
        { id: "last30", label: isZh ? "最近 30 天" : "Last 30d" },
        { id: "thisMonth", label: isZh ? "本月" : "This month" },
        { id: "all", label: isZh ? "全部" : "All time" },
        { id: "custom", label: isZh ? "自定义…" : "Custom…" },
      ];
      for (const p of presets) {
        const btn = rangeBar.createEl("button", {
          text: p.label,
          cls: "pi-agent-usage-preset" + (this.preset === p.id ? " is-active" : ""),
        });
        btn.onclick = () => {
          this.preset = p.id;
          this.render();
        };
      }
      if (this.preset === "custom") {
        const wrap = rangeBar.createDiv("pi-agent-usage-custom-range");
        const fromInp = wrap.createEl("input", {
          attr: { type: "datetime-local", value: this.customFrom },
        });
        wrap.createSpan({ text: "→" });
        const toInp = wrap.createEl("input", {
          attr: { type: "datetime-local", value: this.customTo },
        });
        fromInp.onchange = () => {
          this.customFrom = fromInp.value;
          this.scan();
        };
        toInp.onchange = () => {
          this.customTo = toInp.value;
          this.scan();
        };
      }
      // Summary
      this.summaryEl = contentEl.createDiv("pi-agent-usage-summary");
      // Table area
      this.tableEl = contentEl.createDiv("pi-agent-usage-table");
      this.tableEl.addClass("pi-agent-usage-table-scroll");
    }

    // Footer
    const footer = contentEl.createDiv("pi-agent-usage-footer");
    const source = footer.createSpan({
      text:
        this.boardTab === "overview"
          ? (isZh
            ? "数据源：Pi 本地会话日志 + AGY 实时增量账本 + DSH 会话日志 · 悬停或点击热力格查看当日明细"
            : "Sources: Pi session logs + AGY usage journal + DSH session logs · Hover or click cells for daily breakdown")
          : (isZh
            ? "点击列标题排序 · 按提交次数统计请求，Orchestrator 请求计入首个规划模型"
            : "Click a column to sort · requests count submitted prompts, attributed to the first planner for Orchestrator"),
    });
    source.setAttribute(
      "title",
      `${usageCachePath()}\n${getAgyUsageStorePath()}\n${getAgyRequestStorePath()}\n${dshUsageCachePath()}\n${AGY_GEMINI_PRICING_SOURCE}`
    );
    footer.createSpan({ text: "Esc", cls: "pi-agent-usage-foot-hint" });
    this.scan();
  }

  private scan(): void {
    const reqId = ++this.reqId;
    this.loading = true;
    this.error = null;
    this.updateStatus();
    window.setTimeout(() => {
      if (reqId !== this.reqId) return;
      void (async () => {
        try {
          const home = homedir().replace(/\\/g, "/");
          const sessionsBaseDir = `${home}/.pi/agent/sessions`;
          if (this.boardTab === "overview") {
            const scope = this.engineScope;
            const piFiles = scope === "all" || scope === "pi" ? scanUsageIncremental(sessionsBaseDir, usageCachePath()).perFile : {};
            const dshFiles = scope === "all" || scope === "dsh" ? scanDshUsageIncremental().perFile : {};
            const includeAgy = scope === "all" || scope === "agy";
            const [snapshots, requestRecords] = includeAgy
              ? await Promise.all([AgyUsageStore.readAll(), AgyRequestStore.readAll()])
              : [[], []];
            if (reqId !== this.reqId) return;
            const { deltas: agyDeltas } = includeAgy
              ? await expandAgyUsageDeltasWithTranscripts(deriveAgyUsageDeltas(snapshots), {
                  dataDir: AgyAgentClient.getAgyDataDir(),
                  isOrchestratorModel: isAgyFixedEffortModel,
                })
              : { deltas: [] };
            if (reqId !== this.reqId) return;
            this.dashData = buildActivityDashboardDataset({
              piPerFile: piFiles,
              agyDeltas,
              agyRequests: requestRecords,
              dshPerFile: dshFiles,
              engineScope: this.engineScope,
            });
            this.loading = false;
            this.updateRangeLabel();
            this.renderOverviewDashboard();
            this.updateStatus();
          } else {
            const range = buildRange(this.preset, this.customFrom, this.customTo);
            if (range.from != null && range.to != null &&
                (!Number.isFinite(range.from) || !Number.isFinite(range.to) || range.from > range.to)) {
              this.summaryEl?.empty();
              this.tableEl?.empty();
              this.data = null;
              throw new Error(this.lang === "zh" ? "请选择有效的起止时间" : "Choose a valid date range");
            }
            const result = await scanUnifiedUsageRange(
              sessionsBaseDir,
              range.from,
              range.to,
              this.engineScope
            );
            if (reqId !== this.reqId) return;
            this.data = result;
            this.loading = false;
            this.updateRangeLabel();
            this.renderSummary();
            this.renderTable();
            this.updateStatus();
          }
        } catch (err) {
          if (reqId !== this.reqId) return;
          this.error = (err as Error).message;
          this.loading = false;
          this.updateStatus();
        }
      })();
    }, 0);
  }

  private renderOverviewDashboard(): void {
    if (!this.dashboardWrapEl) return;
    this.disposeDashboard?.();
    this.disposeDashboard = null;
    if (!this.dashData) return;
    this.disposeDashboard = renderPimateUsageDashboard(
      this.dashboardWrapEl,
      this.dashData,
      this.lang === "zh"
    );
  }

  private updateRangeLabel(): void {
    if (!this.rangeLabelEl) return;
    if (this.boardTab === "overview") {
      this.rangeLabelEl.setText("");
      return;
    }
    const range = buildRange(this.preset, this.customFrom, this.customTo);
    this.rangeLabelEl.setText(" · " + range.label);
  }

  private updateStatus(): void {
    if (!this.statusEl) return;
    const isZh = this.lang === "zh";
    if (this.error) {
      this.statusEl.setText(`❌ ${this.error}`);
      this.statusEl.addClass("pi-agent-text-error");
      return;
    }
    if (this.loading) {
      this.statusEl.setText(isZh ? "扫描中…" : "Scanning…");
      this.statusEl.removeClass("pi-agent-text-error");
      this.statusEl.addClass("pi-agent-text-muted");
      return;
    }
    if (this.boardTab === "overview" && this.dashData) {
      this.statusEl.setText(
        `${isZh ? "已扫描" : "scanned"} ${this.dashData.totalSessions} ${isZh ? "个会话" : "session" + (this.dashData.totalSessions === 1 ? "" : "s")}`
      );
      this.statusEl.removeClass("pi-agent-text-error");
      this.statusEl.addClass("pi-agent-text-muted");
      return;
    }
    if (this.data) {
      this.statusEl.setText(
        `${isZh ? "已扫描" : "scanned"} ${this.data.sessionCount} ${isZh ? "个会话" : "session" + (this.data.sessionCount === 1 ? "" : "s")}`
      );
      this.statusEl.removeClass("pi-agent-text-error");
      this.statusEl.addClass("pi-agent-text-muted");
    }
  }

  private renderSummary(): void {
    if (!this.summaryEl) return;
    this.summaryEl.empty();
    if (!this.data) return;
    const isZh = this.lang === "zh";
    const t = this.data.totals;
    const hr = computeHitRate(t.input, t.cacheRead, t.cacheWrite);
    const estimatedCost = t.estimatedCostMessages > 0;
    const allUsageUnavailable = t.totalTokens === 0 && t.unknownAgyUsageRequests > 0;
    const unavailableUsageText = isZh
      ? `${fmtRequestCount(t.unknownAgyUsageRequests)} 个 AGY 请求未返回用量`
      : `${fmtRequestCount(t.unknownAgyUsageRequests)} AGY request${t.unknownAgyUsageRequests === 1 ? "" : "s"} did not return usage`;
    const costSub = t.unknownCostMessages > 0
      ? (t.costKnownMessages > 0
        ? (estimatedCost
          ? (isZh ? "部分按 Gemini API 官方价计算；AGY 部分未知" : "Partly calculated at Gemini API list price; some AGY costs unavailable")
          : (isZh ? "AGY 费用未提供" : "AGY cost unavailable"))
        : (isZh ? "AGY 未提供费用" : "AGY does not provide cost"))
      : estimatedCost
        ? (isZh ? "按 Gemini API Standard 官方价计算" : "Calculated at Gemini API Standard list price")
      : `${fmtRequestCount(t.requestCount)} ${isZh ? "个请求" : "requests"}`;
    const cards = [
      {
        label: isZh ? "总 Token" : "Total tokens",
        value: allUsageUnavailable ? "—" : fmtNum(t.totalTokens),
        sub: allUsageUnavailable ? unavailableUsageText : (t.unknownAgyUsageRequests > 0 ? unavailableUsageText : t.totalTokens.toLocaleString()),
      },
      { label: isZh ? "输入" : "Input", value: allUsageUnavailable ? "—" : fmtNum(t.input), sub: allUsageUnavailable ? unavailableUsageText : t.input.toLocaleString() },
      { label: isZh ? "输出" : "Output", value: allUsageUnavailable ? "—" : fmtNum(t.output), sub: allUsageUnavailable ? unavailableUsageText : t.output.toLocaleString() },
      { label: isZh ? "思考" : "Thinking", value: allUsageUnavailable ? "—" : fmtNum(t.thinking), sub: allUsageUnavailable ? unavailableUsageText : t.thinking.toLocaleString() },
      {
        label: isZh ? "缓存读" : "Cache read",
        value: allUsageUnavailable ? "—" : fmtNum(t.cacheRead),
        sub: allUsageUnavailable ? unavailableUsageText : (hr === null ? "—" : `${isZh ? "占比" : "share"} ${(hr * 100).toFixed(1)}%`),
        subColor: hitRateColor(hr),
      },
      {
        label: isZh ? "费用" : "Cost",
        value: t.costKnownMessages > 0 ? fmtCost(t.cost) : "—",
        sub: costSub,
      },
    ];
    for (const c of cards) {
      const card = this.summaryEl.createDiv("pi-agent-usage-card");
      card.createDiv({ text: c.label, cls: "pi-agent-usage-card-label" });
      card.createDiv({ text: c.value, cls: "pi-agent-usage-card-value" });
      const sub = card.createDiv({ text: c.sub, cls: "pi-agent-usage-card-sub" });
      if (c.subColor) sub.setCssProps({ color: c.subColor });
    }
  }

  private renderTable(): void {
    if (!this.tableEl) return;
    this.tableEl.empty();
    const isZh = this.lang === "zh";
    if (this.error) {
      this.tableEl.createDiv({
        text: `${isZh ? "错误" : "Error"}: ${this.error}`,
        cls: "pi-agent-usage-empty",
      }).addClass("pi-agent-text-error");
      return;
    }
    if (!this.data) {
      this.tableEl.createDiv({
        text: isZh ? "加载中…" : "Loading…",
        cls: "pi-agent-usage-empty",
      });
      return;
    }
    if (this.data.byModel.length === 0) {
      this.tableEl.createDiv({
        text: isZh ? "此时间范围内没有用量数据" : "No usage data in this range.",
        cls: "pi-agent-usage-empty",
      });
      return;
    }
    const sorted = [...this.data.byModel].sort((a, b) => {
      const aNull = a[this.sortKey] === null || a[this.sortKey] === undefined;
      const bNull = b[this.sortKey] === null || b[this.sortKey] === undefined;
      if (aNull && bNull) return 0;
      if (aNull) return 1;
      if (bNull) return -1;
      const av = a[this.sortKey] as number;
      const bv = b[this.sortKey] as number;
      return this.sortDir === "desc" ? bv - av : av - bv;
    });
    const maxTotal = Math.max(...sorted.map((m) => m.totalTokens));
    const totalAll = this.data.totals.totalTokens || 0;
    const table = this.tableEl.createEl("table", { cls: "pi-agent-usage-table-el" });
    const thead = table.createEl("thead");
    const trh = thead.createEl("tr");
    const cols: { key: UsageSortKey | "model" | "provider" | "share" | "firstLast"; label: string; align: "left" | "right" }[] = [
      { key: "model", label: isZh ? "模型" : "Model", align: "left" },
      { key: "provider", label: isZh ? "提供方" : "Provider", align: "left" },
      { key: "requestCount", label: isZh ? "请求" : "Requests", align: "right" },
      { key: "input", label: isZh ? "输入" : "Input", align: "right" },
      { key: "output", label: isZh ? "输出" : "Output", align: "right" },
      { key: "thinking", label: isZh ? "思考" : "Thinking", align: "right" },
      { key: "cacheRead", label: isZh ? "缓存读" : "Cache R", align: "right" },
      { key: "cacheWrite", label: isZh ? "缓存写" : "Cache W", align: "right" },
      { key: "totalTokens", label: isZh ? "总计" : "Total", align: "right" },
      { key: "hitRate", label: isZh ? "命中率" : "Hit", align: "right" },
      { key: "cost", label: isZh ? "费用" : "Cost", align: "right" },
      { key: "share", label: isZh ? "占比" : "Share", align: "left" },
    ];
    const sortArrow = (k: string) => this.sortKey === k ? (this.sortDir === "desc" ? " ↓" : " ↑") : "";
    for (const c of cols) {
      const th = trh.createEl("th", {
        text: c.label + (c.key === this.sortKey ? sortArrow(c.key) : ""),
        attr: { title: c.label },
      });
      th.setCssProps({ textAlign: c.align });
      if (c.key !== "share") {
        th.addClass("is-sortable");
        th.onclick = () => {
          if (this.sortKey === c.key) {
            this.sortDir = this.sortDir === "desc" ? "asc" : "desc";
          } else {
            this.sortKey = c.key as UsageSortKey;
            this.sortDir = c.key === "hitRate" ? "asc" : "desc";
          }
          this.renderTable();
        };
      }
    }
    const tbody = table.createEl("tbody");
    for (const m of sorted) {
      const tr = tbody.createEl("tr");
      const usageUnavailable = isAgyUsageUnavailable(m);
      const usageUnavailableTitle = usageUnavailable
        ? (isZh
          ? "AGY 已接受请求，但未返回可记录的 Token 用量；这不是 0 Token。"
          : "AGY accepted the request but did not return recordable token usage; this is not zero tokens.")
        : undefined;
      // Model
      const tdModel = tr.createEl("td");
      tdModel.addClass("pi-agent-text-left");
      tdModel.createDiv({ cls: "pi-agent-usage-model-name", text: m.model });
      tdModel.createDiv({ cls: "pi-agent-usage-model-time", text: `${fmtDateCompact(m.firstUsed ? new Date(m.firstUsed).toISOString() : null)} → ${fmtDateCompact(m.lastUsed ? new Date(m.lastUsed).toISOString() : null)}` });
      // Provider
      const tdProv = tr.createEl("td", { text: m.provider });
      tdProv.addClass("pi-agent-text-left");
      tdProv.addClass("pi-agent-text-muted");
      // Numeric cells
      const cells: Array<[string, "right" | "left", string?, string?]> = [
        [
          fmtRequestCount(m.requestCount),
          "right",
          undefined,
          m.requestCountExact
            ? undefined
            : (isZh
              ? "历史 AGY 未回填；该数字按旧用量快照近似显示"
              : "Historical AGY was not backfilled; this value is approximate from legacy usage snapshots"),
        ],
        [usageUnavailable ? "—" : fmtNum(m.input), "right", undefined, usageUnavailableTitle],
        [usageUnavailable ? "—" : fmtNum(m.output), "right", undefined, usageUnavailableTitle],
        [usageUnavailable ? "—" : fmtNum(m.thinking), "right", undefined, usageUnavailableTitle],
        [usageUnavailable ? "—" : fmtNum(m.cacheRead), "right", undefined, usageUnavailableTitle],
        [usageUnavailable ? "—" : fmtNum(m.cacheWrite), "right", undefined, usageUnavailableTitle],
        [usageUnavailable ? "—" : fmtNum(m.totalTokens), "right", undefined, usageUnavailableTitle],
        [hitRateLabel(m.hitRate), "right", hitRateColor(m.hitRate)],
        [m.costKnown ? fmtCost(m.cost) : "—", "right"],
      ];
      for (const [val, align, color, title] of cells) {
        const td = tr.createEl("td", { text: val });
        td.setCssProps({ textAlign: align });
        td.addClass("pi-agent-tabular-nums");
        if (color) td.setCssProps({ color });
        if (title) td.setAttribute("title", title);
      }
      // Share bar
      const tdShare = tr.createEl("td");
      tdShare.addClass("pi-agent-text-left");
      tdShare.addClass("pi-agent-share-cell");
      const pct = totalAll > 0 ? (m.totalTokens / totalAll) * 100 : 0;
      const barW = maxTotal > 0 ? (m.totalTokens / maxTotal) * 100 : 0;
      const barWrap = tdShare.createDiv({ cls: "pi-agent-usage-bar" });
      const bar = barWrap.createDiv({ cls: "pi-agent-usage-bar-fill" });
      bar.setCssProps({ width: `${barW}%` });
      const shareText = usageUnavailable ? "—" : `${pct.toFixed(1)}%`;
      tdShare.createSpan({ text: shareText, cls: "pi-agent-usage-pct" });
      if (usageUnavailableTitle) tdShare.setAttribute("title", usageUnavailableTitle);
    }
  }
}
