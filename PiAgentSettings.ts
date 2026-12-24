import { App, FileSystemAdapter, PluginSettingTab, Setting, Notice, Modal, requestUrl } from "obsidian";
import type PiAgentPlugin from "./main";
import { PI_AGENT_VIEW_TYPE, PiAgentView } from "./PiAgentView";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { runSkillsCommand } from "./SkillsCommand";
import { applyPiSystemProxy } from "./PiSystemProxy";
import { checkPiCredential, editablePiAuth, hasPiCredential, readPiAuth, updatePiAuthFile } from "./PiAuthFile";
import { updatePiModelsFile } from "./PiModelsFile";
import {
  AgyAgentClient,
  DEFAULT_AGY_MODEL_BASE_ID,
  DEFAULT_AGY_MODEL_ID,
  clampAgyEffortForModel,
  formatAgyModelDisplayName,
  getAgyModelEffortLevels,
  getAgyOrchestratorExecutorFamilies,
  groupAgyModelsByFamily,
  isAgyFixedEffortModel,
  parseAgyModelEffortSuffix,
  resolveAgyFamilyVariant,
  resolveAgyOrchestratorPlannerFamily,
  type AgyEffortLevel,
  type AgyModelFamily,
  type AgyQuotaStatus,
} from "./AgyAgentClient";
import { PiAgentClient, type PiModel } from "./PiAgentClient";
import { DshAgentClient } from "./DshAgentClient";
import type { AgentCliInstallation } from "./AgentCliInstallation";
import {
  installAgyAccountBridge,
  readAgyAccountBridge,
  removeAgyAccountBridge,
} from "./AgyAccountBridge";
import {
  AGY_MANUAL_REFRESH_COOLDOWN_MS,
  importCurrentAgyAccount,
  refreshAllAgyAccountQuotas,
  refreshStaleAgyAccountQuotas,
  removeAgyAccount,
  startAgyOAuthLogin,
  switchAgyAccount,
  syncAgyAccountsStoreWithSystem,
  updateAgyAutoSwitchConfig,
  type AgyAccountsStore,
  type AgyAutoSwitchTarget,
} from "./AgyAccounts";
import {
  createOpenAICodexOAuthCredentials,
  migrateLegacyOpenAICodexCredential,
  type OpenAICodexOAuthCredentials,
  type OpenAICodexOAuthTokens,
} from "./OpenAICodexAuth";

// OpenAI Codex (ChatGPT) device-code flow constants, reverse-engineered from
// @earendil-works/pi-ai/dist/utils/oauth/openai-codex.js
const OPENAI_CODEX_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const OPENAI_CODEX_DEVICE_USER_CODE_URL = "https://auth.openai.com/api/accounts/deviceauth/usercode";
const OPENAI_CODEX_DEVICE_TOKEN_URL = "https://auth.openai.com/api/accounts/deviceauth/token";
const OPENAI_CODEX_TOKEN_URL = "https://auth.openai.com/oauth/token";
const OPENAI_CODEX_VERIFICATION_URI = "https://auth.openai.com/codex/device";
const OPENAI_CODEX_DEVICE_REDIRECT_URI = "https://auth.openai.com/deviceauth/callback";
const OPENAI_CODEX_TIMEOUT_SECONDS = 15 * 60;

// ─── Pi 内置 Provider 清单 ────────────────────────────────────────────────
// 与 @earendil-works/pi-ai 的 env-api-keys.ts 对齐。Pimate 设置页据此区分
// 「内置（配 key 即用）」与「自定义（来自 models.json）」两类 provider。
// 完整列表见 Pi 文档 providers.md；此处只列常用项，未列出的内置 provider
// 仍可通过环境变量直接使用。
interface BuiltinProvider {
  id: string;
  name: string;
  envVar: string;
  oauth?: boolean;        // true = 走订阅/OAuth，不填 API Key
  authJsonKey?: string;   // auth.json 里的字段名（多数等于 id，少数不同）
}

const BUILTIN_PROVIDERS: BuiltinProvider[] = [
  // ─ 国际主流 ─
  { id: "anthropic",     name: "Anthropic (Claude)",        envVar: "ANTHROPIC_API_KEY",   authJsonKey: "anthropic" },
  { id: "openai-codex",  name: "OpenAI (ChatGPT 订阅)",      envVar: "",                    oauth: true, authJsonKey: "openai-codex" },
  { id: "openai",        name: "OpenAI (API Key)",           envVar: "OPENAI_API_KEY",      authJsonKey: "openai" },
  { id: "google",        name: "Google (Gemini)",            envVar: "GEMINI_API_KEY",      authJsonKey: "google" },
  { id: "groq",          name: "Groq",                       envVar: "GROQ_API_KEY",        authJsonKey: "groq" },
  { id: "xai",           name: "xAI (Grok)",                 envVar: "XAI_API_KEY",         authJsonKey: "xai" },
  { id: "openrouter",    name: "OpenRouter",                 envVar: "OPENROUTER_API_KEY",  authJsonKey: "openrouter" },
  { id: "mistral",       name: "Mistral",                    envVar: "MISTRAL_API_KEY",     authJsonKey: "mistral" },
  { id: "together",      name: "Together AI",                envVar: "TOGETHER_API_KEY",    authJsonKey: "together" },
  { id: "fireworks",     name: "Fireworks",                  envVar: "FIREWORKS_API_KEY",   authJsonKey: "fireworks" },
  { id: "nvidia",        name: "NVIDIA NIM",                 envVar: "NVIDIA_API_KEY",      authJsonKey: "nvidia" },
  // ─ 国内 / 中文场景 ─
  { id: "deepseek",      name: "DeepSeek",                   envVar: "DEEPSEEK_API_KEY",    authJsonKey: "deepseek" },
  { id: "zai",           name: "智谱 Z.AI (GLM)",            envVar: "ZAI_API_KEY",         authJsonKey: "zai" },
  { id: "zai-coding-cn", name: "智谱 Coding Plan (国内)",    envVar: "ZAI_CODING_CN_API_KEY", authJsonKey: "zai-coding-cn" },
  { id: "minimax",       name: "MiniMax (国际)",             envVar: "MINIMAX_API_KEY",     authJsonKey: "minimax" },
  { id: "minimax-cn",    name: "MiniMax (国内)",             envVar: "MINIMAX_CN_API_KEY",  authJsonKey: "minimax-cn" },
  { id: "moonshotai",    name: "月之暗面 Kimi (国际)",        envVar: "MOONSHOT_API_KEY",    authJsonKey: "moonshotai" },
  { id: "moonshotai-cn", name: "月之暗面 Kimi (国内)",        envVar: "MOONSHOT_API_KEY",    authJsonKey: "moonshotai-cn" },
  { id: "xiaomi",        name: "小米 MiMo",                  envVar: "XIAOMI_API_KEY",      authJsonKey: "xiaomi" },
  { id: "kimi-coding",   name: "Kimi For Coding",            envVar: "KIMI_API_KEY",        authJsonKey: "kimi-coding" },
];

export type AgentEngine = "pi" | "antigravity" | "dsh";

export interface PersistedSessionTab {
  label: string;
  showNumberOnly?: boolean;
  piHasMessages?: boolean;
  pendingManualTitle?: string;
  sessionFile?: string;
  sessionId?: string;
  engine?: AgentEngine;
  modelProvider?: string;
  modelId?: string;
  thinkingLevel?: string;
  agyOrchestratorPlannerEffort?: string;
  agyOrchestratorExecutorModel?: string;
  agyOrchestratorExecutorEffort?: string;
}

/**
 * Pimate-owned metadata for an Antigravity native conversation.
 *
 * AGY keeps its own global conversation cache. This lightweight index only
 * records which native conversation belongs to this Obsidian vault; it is not
 * a replacement for AGY's actual transcript or model context.
 */
export interface AgyConversationIndexEntry {
  conversationId: string;
  workspacePath: string;
  createdAt: number;
  updatedAt: number;
  source: "pimate" | "resumed" | "usage" | "provider" | "title";
  /** Internal AGY helper session; never show it in Pimate history. */
  internal?: boolean;
  title?: string;
  preview?: string;
}

/**
 * Per-vault classification overrides for AGY's global conversation list.
 * These do not modify AGY's native conversation data.
 */
export type AgyConversationScopeOverride = "current" | "unassigned";

export interface PiAgentSettings {
  enableAntigravity: boolean;
  defaultEngine: AgentEngine;
  dshPath: string;
  activeTabIndex: number;
  agyPath: string;
  agyModel: string;
  agyEffort: "low" | "medium" | "high" | "xhigh" | "max";
  agyOrchestratorPlannerEffort: string;
  agyOrchestratorExecutorModel: string;
  agyOrchestratorExecutorEffort: string;
  agyAutoApproveTools: boolean;
  piPath: string;
  provider: string;
  modelId: string;
  thinkingLevel: string;
  apiKey: string;
  legacyApiKeyProvider?: string;
  autoScroll: boolean;
  showThinking: boolean;
  smartReviewEnabled: boolean;
  smartReviewMaxContinues: number;
  autoNameSessions: boolean;
  maxHistoryDisplay: number;
  sessionTabs: PersistedSessionTab[];
  activeSessionFile: string;
  systemPrompt: string;
  snippets: string[];
  language: "zh" | "en";
  maxTabs: number;
  streamingRenderMode: "auto" | "pretty" | "fast";
  sessionTitles: Record<string, string>;
  agySessionTitles: Record<string, string>;
  agyConversationIndex: Record<string, AgyConversationIndexEntry>;
  agyConversationScopeOverrides: Record<string, AgyConversationScopeOverride>;
  /** One reusable AGY conversation per Obsidian vault for auto-title prompts. */
  agyTitleConversationId: string;
  agyTitleConversationTurns: number;
}

export const DEFAULT_SETTINGS: PiAgentSettings = {
  enableAntigravity: true,
  defaultEngine: "pi",
  dshPath: "dsh",
  activeTabIndex: 0,
  agyPath: "agy",
  agyModel: DEFAULT_AGY_MODEL_ID,
  agyEffort: "high",
  agyOrchestratorPlannerEffort: "",
  agyOrchestratorExecutorModel: "",
  agyOrchestratorExecutorEffort: "",
  agyAutoApproveTools: false,
  piPath: "pi",
  provider: "",
  modelId: "",
  thinkingLevel: "",
  apiKey: "",
  autoScroll: true,
  showThinking: true,
  smartReviewEnabled: false,
  smartReviewMaxContinues: 3,
  autoNameSessions: true,
  maxHistoryDisplay: 100,
  sessionTabs: [],
  activeSessionFile: "",
  systemPrompt: "",
  snippets: [],
  language: "zh",
  maxTabs: 3,
  streamingRenderMode: "pretty",
  sessionTitles: {},
  agySessionTitles: {},
  agyConversationIndex: {},
  agyConversationScopeOverrides: {},
  agyTitleConversationId: "",
  agyTitleConversationTurns: 0,
};

export interface DiscoveredSkill {
  name: string;
  description: string;
  disabled: boolean;
  filePath: string;
  scope: "global" | "project";
}

export class PiAgentSettingTab extends PluginSettingTab {
  plugin: PiAgentPlugin;
  temporaryProviders: string[] = [];
  // 刚添加（未提交 key）的内置 provider id，display() 后用
  // `data-just-added` 定位那一行的 key input，避免「猜最后一个 input」的
  // 误跳焦点问题（自定义 provider 区里的 input 也匹配 input[type=password]）。
  justAddedBuiltinId: string | null = null;
  private activeSettingsTab: "pi" | "agy" | "dsh" | "general" | "display" = "pi";
  private lastEngineSettingsTab: "pi" | "agy" | "dsh" = "pi";
  private renderedSettingsTab?: PiAgentSettingTab["activeSettingsTab"];
  private readonly settingsScrollPositions = new Map<PiAgentSettingTab["activeSettingsTab"], number>();
  private skillsExpanded = false;
  private deviceLogin?: AbortController;
  private renderSeq = 0;
  private quotaCalibratedUnsubscribers = new Set<() => void>();
  private dshManagement?: { path: string; lease: ReturnType<typeof DshAgentClient.acquireSettingsLease> };

  constructor(app: App, plugin: PiAgentPlugin) {
    super(app, plugin);
    this.plugin = plugin;
    plugin.register(() => {
      this.renderSeq++;
      this.deviceLogin?.abort();
      this.clearQuotaCalibratedSubscriptions();
      this.closeDshManagement();
    });
  }

  private clearQuotaCalibratedSubscriptions(): void {
    for (const unsubscribe of this.quotaCalibratedUnsubscribers) unsubscribe();
    this.quotaCalibratedUnsubscribers.clear();
  }

  private trackQuotaCalibratedSubscription(unsubscribe: () => void): () => void {
    this.quotaCalibratedUnsubscribers.add(unsubscribe);
    return unsubscribe;
  }

  private syncAgyAccountsWithCurrentCredentials(): ReturnType<typeof syncAgyAccountsStoreWithSystem> {
    const synced = syncAgyAccountsStoreWithSystem();
    if (synced.changed || synced.isExternalActive) AgyAgentClient.clearModelsCache();
    return synced;
  }

  hide(): void {
    this.renderSeq++;
    this.clearQuotaCalibratedSubscriptions();
    super.hide();
  }

  // 辅助方法：获取 auth.json 的绝对路径
  private getAuthJsonPath(): string {
    const homeDir = os.homedir();
    return path.join(homeDir, ".pi", "agent", "auth.json");
  }

  private readAuthData(filePath = this.getAuthJsonPath()): Record<string, any> {
    return readPiAuth(filePath) ?? {};
  }

  private async removeAuthProvider(provider: string, expected: unknown): Promise<void> {
    this.deletePiCredential(provider, expected);
    await this.clearLegacyKey(provider);
  }

  private deletePiCredential(provider: string, expected: unknown): void {
    updatePiAuthFile(this.getAuthJsonPath(), data => {
      checkPiCredential(data, provider, expected);
      delete data[provider];
    });
  }

  private async clearLegacyKey(provider: string): Promise<void> {
    if (this.plugin.settings.legacyApiKeyProvider === provider) {
      this.plugin.settings.apiKey = "";
      delete this.plugin.settings.legacyApiKeyProvider;
      await this.plugin.saveSettings();
    }
  }

  private async restartPiTabsInViews(): Promise<void> {
    const leaves = this.app.workspace.getLeavesOfType(PI_AGENT_VIEW_TYPE);
    const results = await Promise.allSettled(leaves.map(async leaf => {
      const view = leaf.view as {
        restartPiClients?: () => Promise<void>;
        activeTab?: { engine?: string };
        client?: { engine?: string; restart?: () => Promise<void> };
      } | undefined;
      if (!view) return;
      if (typeof view.restartPiClients === "function") {
        await view.restartPiClients();
      } else if (view.client && view.client.engine === "pi" && typeof view.client.restart === "function") {
        await view.client.restart();
      }
    }));
    const failure = results.find(result => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
  }

  // 辅助方法：获取 models.json 的绝对路径（自定义 provider 定义）
  private getModelsJsonPath(): string {
    const homeDir = os.homedir();
    return path.join(homeDir, ".pi", "agent", "models.json");
  }

  // 辅助方法：读取 models.json 的 providers 部分
  // 返回 { providers: Record<string, any> }；文件不存在或格式错返回空对象
  private readModelsJson(strict = false): Record<string, any> {
    const filePath = this.getModelsJsonPath();
    if (!fs.existsSync(filePath)) return {};
    try {
      const content = fs.readFileSync(filePath, "utf-8");
      const data = JSON.parse(content);
      if (!data || typeof data !== "object" || Array.isArray(data) ||
          (data.providers !== undefined &&
            (!data.providers || typeof data.providers !== "object" || Array.isArray(data.providers)))) {
        throw new Error("Invalid models.json");
      }
      return data.providers ?? {};
    } catch {
      if (strict) throw new Error("Cannot verify Pi model configuration. Check models.json and retry.");
      console.warn("[pimate] Cannot read Pi models. File contents omitted.");
      return {};
    }
  }

  private checkProviderDestination(id: string, expected: unknown): void {
    const providers = this.readModelsJson(true);
    const current = Object.hasOwn(providers, id) ? providers[id] : undefined;
    if (JSON.stringify(current) !== JSON.stringify(expected)) {
      throw new Error("Pi provider changed. Reopen settings and retry.");
    }
  }

  // 辅助方法：判断某 provider id 是否为 Pi 内置
  private isBuiltinProvider(id: string): boolean {
    return BUILTIN_PROVIDERS.some(p => p.id === id);
  }

  // 辅助方法：取内置 provider 的展示信息
  private getBuiltinProvider(id: string): BuiltinProvider | undefined {
    return BUILTIN_PROVIDERS.find(p => p.id === id);
  }

  private lastAccountsManualRefreshAt = 0;
  private lastQuotaManualRefreshAt = 0;

  // 辅助方法：以 UTF-8 编码将对应厂商的 API Key 写入 auth.json
  private writeApiKey(provider: string, apiKey: string, expected: unknown, destination: unknown): void {
    const filePath = this.getAuthJsonPath();
    const trimmedKey = apiKey.trim();
    updatePiAuthFile(filePath, data => {
      checkPiCredential(data, provider, expected);
      this.checkProviderDestination(provider, destination);
      if (!trimmedKey) delete data[provider];
      else data[provider] = { type: "api_key", key: trimmedKey };
    });
  }

  private writeOAuthCredentials(
    provider: string,
    credentials: OpenAICodexOAuthCredentials,
    expected: unknown,
    destination: unknown
  ): void {
    const filePath = this.getAuthJsonPath();
    updatePiAuthFile(filePath, data => {
      checkPiCredential(data, provider, expected);
      this.checkProviderDestination(provider, destination);
      data[provider] = credentials;
    });
  }

  // 获取全局 skills 物理路径
  private getGlobalSkillsDir(): string {
    return path.join(os.homedir(), ".pi", "agent", "skills");
  }

  // 获取本地 Vault 各个项目级技能路径列表
  private getProjectSkillsDirs(): string[] {
    const adapter = this.app.vault.adapter as any;
    const basePath = adapter.basePath || "";
    if (!basePath) return [];
    return [
      path.join(basePath, ".pi", "agent", "skills"),
      path.join(basePath, "skills"),
      path.join(basePath, ".agents", "skills")
    ];
  }

  // 解析单个技能文件的 frontmatter
  private parseSkillFile(filePath: string): { name: string; description: string; disabled: boolean } | null {
    if (!fs.existsSync(filePath)) return null;
    try {
      const content = fs.readFileSync(filePath, "utf-8");
      const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      let name = path.basename(path.dirname(filePath));
      let description = "";
      let disabled = false;

      if (match) {
        const yamlStr = match[1];
        const lines = yamlStr.split("\n");
        for (const line of lines) {
          const parts = line.split(":");
          if (parts.length >= 2) {
            const key = parts[0].trim();
            const val = parts.slice(1).join(":").trim().replace(/^"|"$/g, "").replace(/^'|'$/g, "");
            if (key === "name") {
               name = val;
            } else if (key === "description") {
               description = val;
            } else if (key === "disable-model-invocation") {
               disabled = val === "true";
            }
          }
        }
      }
      return { name, description, disabled };
    } catch (e) {
      console.error("解析 skill 文件失败:", filePath, e);
      return null;
    }
  }

  // 外科手术式修改或删除前言属性
  private toggleSkill(filePath: string, disableModelInvocation: boolean): void {
    if (!fs.existsSync(filePath)) return;
    try {
      const content = fs.readFileSync(filePath, "utf-8");
      const key = "disable-model-invocation";
      const hasFrontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.test(content);
      let updated = content;

      if (hasFrontmatter) {
        const alreadySet = new RegExp(`^${key}\\s*:.*\\r?\\n`, "m").test(content);
        if (disableModelInvocation && !alreadySet) {
          updated = content.replace(/^---\r?\n/, `---\n${key}: true\n`);
        } else if (!disableModelInvocation && alreadySet) {
          updated = content.replace(new RegExp(`^${key}\\s*:.*\\r?\\n`, "m"), "");
        }
      } else {
        if (disableModelInvocation) {
          updated = `---\n${key}: true\n---\n${content}`;
        }
      }
      fs.writeFileSync(filePath, updated, "utf-8");
    } catch (e) {
      console.error("更新 skill 启用状态失败:", filePath, e);
    }
  }

  // 扫描所有技能目录并合并去重
  private scanSkills(): DiscoveredSkill[] {
    const list: DiscoveredSkill[] = [];

    // 1. 扫描全局
    const globalDir = this.getGlobalSkillsDir();
    if (fs.existsSync(globalDir)) {
      try {
        const items = fs.readdirSync(globalDir);
        for (const item of items) {
          const subDir = path.join(globalDir, item);
          if (fs.statSync(subDir).isDirectory()) {
            for (const filename of ["SKILL.md", "skill.md"]) {
              const filePath = path.join(subDir, filename);
              const parsed = this.parseSkillFile(filePath);
              if (parsed) {
                list.push({ ...parsed, filePath, scope: "global" });
                break;
              }
            }
          }
        }
      } catch (e) {
        console.error("扫描全局 skills 目录失败:", e);
      }
    }

    // 2. 扫描本地项目
    const projectDirs = this.getProjectSkillsDirs();
    for (const pDir of projectDirs) {
      if (fs.existsSync(pDir)) {
        try {
          const items = fs.readdirSync(pDir);
          for (const item of items) {
            const subDir = path.join(pDir, item);
            if (fs.statSync(subDir).isDirectory()) {
              for (const filename of ["SKILL.md", "skill.md"]) {
                const filePath = path.join(subDir, filename);
                const parsed = this.parseSkillFile(filePath);
                if (parsed) {
                  if (!list.some(s => s.filePath === filePath)) {
                    list.push({ ...parsed, filePath, scope: "project" });
                  }
                  break;
                }
              }
            }
          }
        } catch (e) {
          console.error("扫描项目 skills 目录失败:", pDir, e);
        }
      }
    }
    return list;
  }

  private async buildSkillsCommandEnv(cwd?: string): Promise<NodeJS.ProcessEnv> {
    const env: NodeJS.ProcessEnv = { ...process.env };
    await applyPiSystemProxy(env, cwd || process.cwd());
    if (env.HTTPS_PROXY && !env.npm_config_https_proxy && !env.NPM_CONFIG_HTTPS_PROXY) {
      env.npm_config_https_proxy = env.HTTPS_PROXY;
    }
    return env;
  }

  // 异步命令执行安装技能
  private installSkill(pkgName: string, scope: "global" | "project", callback: (err: string | null, output: string) => void): void {
    const adapter = this.app.vault.adapter as any;
    const basePath = adapter.basePath || "";
    const isGlobal = scope === "global";
    void this.buildSkillsCommandEnv(basePath || undefined)
      .then((env) => {
        runSkillsCommand("add", pkgName, { cwd: basePath || undefined, global: isGlobal, env }, (error, stdout, stderr) => {
          if (error) {
            callback(stderr.trim() || error.message || "安装失败", stdout + stderr);
          } else {
            callback(null, stdout);
          }
        });
      })
      .catch((err) => {
        callback(err instanceof Error ? err.message : String(err), "");
      });
  }

  // 异步在线/本地查询技能
  private async searchSkills(query: string): Promise<any[]> {
    const limit = 30;
    const url = `https://skills.sh/api/search?q=${encodeURIComponent(query)}&limit=${limit}`;
    try {
      const res = await requestUrl(url);
      if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
      const data = res.json;
      return (data.skills ?? []).map((s: any) => {
        const name = s.name?.trim();
        const source = s.source?.trim();
        const slug = s.id?.trim();
        const pkg = `${source || slug}@${name}`;
        return {
          package: pkg,
          installs: s.installs || 0,
          url: slug ? `https://skills.sh/${slug}` : ""
        };
      });
    } catch (e) {
      console.warn("skills.sh search failed, falling back to local search:", e);
      const env = await this.buildSkillsCommandEnv();
      return new Promise((resolve) => {
        runSkillsCommand("find", query, { env }, (err, stdout, stderr) => {
          if (err) {
            new Notice(this.plugin.settings.language === "zh"
              ? "技能搜索失败或超时，请稍后重试。"
              : "Skill search failed or timed out; please retry later.");
            resolve([]);
            return;
          }
          const raw = stdout + stderr;
          const ansiEscape = String.fromCharCode(27);
          const clean = raw.replace(new RegExp(`${ansiEscape}\\[[0-9;]*m`, "g"), "");
          const results: any[] = [];
          const lines = clean.split("\n");
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            const pkgMatch = line.match(/^([\w.-]+\/[\w.@:-]+)\s+([\d.,]+[KMB]?\s+installs)$/);
            if (pkgMatch) {
              const urlLine = lines[i + 1]?.trim().replace(/^└\s*/, "");
              results.push({
                package: pkgMatch[1],
                installs: pkgMatch[2],
                url: urlLine?.startsWith("https://") ? urlLine : "",
              });
            }
          }
          resolve(results);
        });
      });
    }
  }

  display(): void {
    this.clearQuotaCalibratedSubscriptions();
    this.renderSeq++;
    const { containerEl } = this;
    const scrollEl = containerEl.closest<HTMLElement>(".vertical-tab-content-container") || containerEl;
    const scroller = /auto|scroll/.test(getComputedStyle(containerEl).overflowY) ? containerEl : scrollEl;
    if (this.renderedSettingsTab && containerEl.childElementCount > 0) {
      this.settingsScrollPositions.set(this.renderedSettingsTab, scroller.scrollTop);
    }
    this.renderedSettingsTab = this.activeSettingsTab;
    containerEl.empty();

    const isZh = this.plugin.settings.language === "zh";

    type Page = PiAgentSettingTab["activeSettingsTab"];
    const addNavButton = (nav: HTMLElement, key: string, label: string, page: Page, selected: boolean) => {
      const button = nav.createEl("button", {
        cls: "pimate-settings-tab-btn",
        text: label,
        attr: { type: "button", "aria-pressed": String(selected), "data-settings-nav": key },
      });
      button.toggleClass("is-active", selected);
      button.onclick = () => {
        if (selected) return;
        this.activeSettingsTab = page;
        if (page !== "general" && page !== "display") this.lastEngineSettingsTab = page;
        this.display();
        containerEl.querySelector<HTMLButtonElement>(`[data-settings-nav="${key}"]`)?.focus({ preventScroll: true });
      };
    };
    const tabBar = containerEl.createDiv({
      cls: "pimate-settings-tabs-header",
      attr: { role: "group", "aria-label": isZh ? "设置分类" : "Settings categories" },
    });
    const active = this.activeSettingsTab;
    const showEngines = active !== "general" && active !== "display";
    addNavButton(tabBar, "engines", isZh ? "智能体" : "Agents", this.lastEngineSettingsTab, showEngines);
    addNavButton(tabBar, "general", isZh ? "通用" : "General", "general", active === "general");
    addNavButton(tabBar, "display", isZh ? "界面与提示词" : "Display & Prompts", "display", active === "display");
    if (showEngines) {
      const engineBar = containerEl.createDiv({
        cls: "pimate-settings-engine-nav",
        attr: { role: "group", "aria-label": isZh ? "选择智能体" : "Choose an agent" },
      });
      addNavButton(engineBar, "pi", "Pi", "pi", active === "pi");
      addNavButton(engineBar, "agy", "Antigravity", "agy", active === "agy");
      addNavButton(engineBar, "dsh", "DSH", "dsh", active === "dsh");
    }

    const pageContent = containerEl.createDiv("pimate-settings-page-content");

    switch (this.activeSettingsTab) {
      case "dsh":
        this.renderDshSettings(pageContent, isZh);
        break;
      case "agy":
        this.renderAgySettings(pageContent, isZh);
        break;
      case "pi":
        this.renderPiSettings(pageContent, isZh);
        break;
      case "general":
        this.renderGeneralSettings(pageContent, isZh);
        break;
      case "display":
        this.renderDisplaySettings(pageContent, isZh);
        break;
    }
    scroller.scrollTop = this.settingsScrollPositions.get(this.activeSettingsTab) ?? 0;
  }

  private createSettingsGroup(parent: HTMLElement, title: string, description?: string): HTMLElement {
    const group = parent.createDiv("pimate-settings-group");
    const heading = new Setting(group).setName(title).setHeading();
    if (description) heading.setDesc(description);
    return group.createDiv("pimate-settings-group-body");
  }

  private renderDshSettings(page: HTMLElement, isZh: boolean): void {
    const configuredPath = this.plugin.settings.dshPath || "dsh";
    let pathChanged = false;
    const { installation } = this.renderCliInstallation(page, isZh, {
      command: "dsh",
      configuredPath,
      inspect: path => DshAgentClient.inspectDshInstallation(path),
      savePath: path => { this.plugin.settings.dshPath = path; },
      onPathChange: () => {
        pathChanged = true;
        this.closeDshManagement();
        modelSummary.setDesc(isZh ? "重新检测后更新模型。" : "Check the CLI again to refresh models.");
        available.hidden = true;
        openButton?.setDisabled(true);
      },
    });

    const modelsGroup = this.createSettingsGroup(page, isZh ? "模型" : "Models");
    const getActiveModel = () => {
      const activeView = this.app.workspace.getActiveViewOfType(PiAgentView);
      const visibleView = activeView ?? this.app.workspace.getLeavesOfType(PI_AGENT_VIEW_TYPE)[0]?.view;
      return visibleView instanceof PiAgentView ? visibleView.getActiveDshModel() : undefined;
    };
    const modelSummary = new Setting(modelsGroup);
    const showModel = (fallback: string, note?: string) => {
      const activeModel = getActiveModel();
      modelSummary.setName(activeModel
        ? (isZh ? "当前会话模型" : "Current session model")
        : (isZh ? "DSH 默认模型" : "DSH default model"));
      const label = activeModel?.name ?? activeModel?.id;
      modelSummary.setDesc(label ? (note ? `${label} · ${note}` : label) : fallback);
    };
    showModel(isZh ? "正在读取…" : "Loading…");
    const available = modelsGroup.createEl("details", { cls: "pimate-dsh-model-list" });
    available.hidden = true;
    const count = available.createEl("summary");
    const modelList = available.createEl("ul");

    const adapter = this.app.vault.adapter;
    const cwd = adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "";
    const management = this.createSettingsGroup(page, "DeepSeek Harness");
    let openButton: import("obsidian").ButtonComponent | undefined;
    new Setting(management)
      .setName(isZh ? "登录与服务商" : "Sign-in and providers")
      .setDesc(isZh ? "在 DSH 网页的设置中管理账号和服务商。" : "Manage accounts and providers in the DSH web settings.")
      .addButton(button => {
        openButton = button;
        button.setButtonText(isZh ? "打开 DSH 网页" : "Open DSH Web")
          .setDisabled(true)
          .onClick(async () => {
            button.setDisabled(true);
            try {
              await this.openDshManagement(configuredPath, cwd, page.ownerDocument);
            } catch {
              if (!pathChanged) new Notice(isZh ? "无法打开 DSH 网页。请检查 DSH 的 Web 配置。" : "Could not open DSH Web. Check the DSH Web profile.");
            } finally {
              if (isCurrent()) button.setDisabled(false);
            }
          });
      });

    const isCurrent = () => page.isConnected && this.activeSettingsTab === "dsh" && !pathChanged;
    void installation.then(async result => {
      if (!isCurrent()) return;
      if (result.state !== "ready" || !cwd) {
        showModel(!cwd ? (isZh ? "DSH 需要本地库。" : "DSH requires a local vault.")
          : (isZh ? "安装 DSH 后可读取模型。" : "Install DSH to see its models."));
        return;
      }
      openButton?.setDisabled(false);
      try {
        const management = this.dshManagement?.path === configuredPath ? this.dshManagement.lease : undefined;
        const { defaultModel, models } = await DshAgentClient.inspectDshModels(configuredPath, cwd, management);
        if (!isCurrent()) return;
        showModel(defaultModel?.name ?? defaultModel?.id ?? (isZh ? "DSH 未返回可用的默认模型。" : "DSH returned no available default model."));
        count.setText(isZh ? `可用模型（${models.length}）` : `Available models (${models.length})`);
        const labelCounts = new Map<string, number>();
        for (const model of models) {
          const name = model.name ?? model.id;
          labelCounts.set(name, (labelCounts.get(name) ?? 0) + 1);
        }
        for (const model of models) {
          const name = model.name ?? model.id;
          const provider = model.id.split("/")[0];
          modelList.createEl("li", { text: (labelCounts.get(name) ?? 0) > 1 ? `${name} · ${provider}` : name });
        }
        if (!models.length) modelList.createEl("li", {
          text: isZh ? "请在 DSH 网页配置账号或服务商。" : "Configure an account or provider in DSH Web.",
        });
        available.hidden = false;
        if (!models.length) available.open = true;
      } catch {
        if (!isCurrent()) return;
        const message = isZh ? "暂时无法读取可用模型" : "Available models could not be loaded";
        showModel(message, message);
      }
    });
  }

  private closeDshManagement(): void {
    const management = this.dshManagement;
    this.dshManagement = undefined;
    void management?.lease.then(lease => lease.release()).catch(() => {});
  }

  private async openDshManagement(configuredPath: string, cwd: string, document: Document): Promise<void> {
    let management = this.dshManagement;
    if (management?.path !== configuredPath) {
      this.closeDshManagement();
      const next = {
        path: configuredPath,
        lease: DshAgentClient.acquireSettingsLease(configuredPath, cwd, true, () => {
          if (this.dshManagement === next) this.closeDshManagement();
        }),
      };
      this.dshManagement = management = next;
    }
    try {
      const lease = await management.lease;
      const web = await lease.ready;
      if (this.dshManagement !== management) return;
      const url = web.getManagementUrl();
      const electron = (document.defaultView as (Window & { require?: NodeRequire }) | null)?.require?.("electron");
      if (electron?.shell?.openExternal) {
        await electron.shell.openExternal(url);
      } else {
        const link = document.createElement("a");
        link.href = url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.click();
      }
    } catch (error) {
      if (this.dshManagement === management) {
        this.closeDshManagement();
      }
      throw error;
    }
  }

  private renderCliInstallation(page: HTMLElement, isZh: boolean, options: {
    command: string;
    configuredPath: string;
    inspect: (path: string) => Promise<AgentCliInstallation>;
    savePath: (path: string) => void;
    onPathChange?: () => void;
  }): { group: HTMLElement; installation: Promise<AgentCliInstallation> } {
    const group = this.createSettingsGroup(page, isZh ? "安装与连接" : "Installation and connection");
    const card = group.createDiv("pimate-cli-installation");
    const status = card.createDiv({ cls: "pimate-cli-installation-status", attr: { role: "status" } });
    const detectedPath = card.createDiv("pimate-cli-installation-path");
    const recheck = card.createEl("button", {
      text: isZh ? "重新检测" : "Check again",
      attr: { type: "button" },
    });
    status.setText(isZh ? "正在检测 CLI…" : "Checking CLI…");
    recheck.disabled = true;
    recheck.onclick = () => this.display();

    const checkedPath = options.configuredPath || options.command;
    let currentPath = checkedPath;
    new Setting(group)
      .setName(isZh ? "CLI 可执行路径" : "CLI executable path")
      .setDesc(isZh
        ? `留空时自动查找 ${options.command}。修改后点击「重新检测」。`
        : `Leave blank to find ${options.command} automatically. Select Check again after editing.`)
      .addText(text => text
        .setPlaceholder(options.command)
        .setValue(options.configuredPath)
        .onChange(async value => {
          const nextPath = value.trim() || options.command;
          if (nextPath === currentPath) return;
          currentPath = nextPath;
          options.savePath(nextPath);
          status.setText(isZh ? "路径已更改，请重新检测。" : "Path updated. Check again to verify it.");
          card.removeAttribute("data-state");
          detectedPath.empty();
          recheck.disabled = false;
          options.onPathChange?.();
          await this.plugin.saveSettings();
        }));

    const installation = Promise.resolve().then(() => options.inspect(checkedPath)).catch((): AgentCliInstallation => ({
      state: "failed", path: checkedPath, failure: "execution",
    }));
    void installation.then(result => {
      if (!card.isConnected || currentPath !== checkedPath) return;
      card.dataset.state = result.state;
      const version = result.version ? ` · v${result.version}` : (isZh ? " · 版本未知" : " · Version unknown");
      if (result.state === "ready") {
        status.setText((isZh ? "已安装" : "Installed") + version);
      } else if (result.state === "missing") {
        status.setText(isZh ? "未找到 CLI" : "CLI not found");
      } else {
        status.setText(result.failure === "timeout"
          ? (isZh ? "CLI 检测超时" : "CLI check timed out")
          : (isZh ? "CLI 无法运行" : "Could not run CLI"));
      }
      detectedPath.setText(result.path);
      detectedPath.title = result.path;
      recheck.disabled = false;
    });
    return { group, installation };
  }

  private renderAgySettings(containerEl: HTMLElement, isZh: boolean): void {
    const configuredPath = this.plugin.settings.agyPath || "agy";
    let connectionNeedsRecheck = false;
    let hideConnectionDetails: (() => void) | undefined;
    const { group: installGroup, installation } = this.renderCliInstallation(containerEl, isZh, {
      command: "agy",
      configuredPath,
      inspect: cliPath => AgyAgentClient.inspectInstallation(cliPath),
      savePath: cliPath => { this.plugin.settings.agyPath = cliPath; },
      onPathChange: () => {
        connectionNeedsRecheck = true;
        hideConnectionDetails?.();
      },
    });

    // 独立总开关：启用 / 关闭 Antigravity CLI 引擎
    new Setting(installGroup)
      .setName(isZh ? "启用 Antigravity" : "Enable Antigravity")
      .setDesc(
        isZh
          ? "开启后，可在聊天底栏选择 Antigravity。"
          : "When enabled, choose Antigravity from the chat footer."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.enableAntigravity !== false)
          .onChange(async (val) => {
            this.plugin.settings.enableAntigravity = val;
            if (!val && this.plugin.settings.defaultEngine === "antigravity") {
              this.plugin.settings.defaultEngine = "pi";
            }
            await this.plugin.saveSettings();
            this.display();

            this.app.workspace.getLeavesOfType(PI_AGENT_VIEW_TYPE).forEach((leaf) => {
              const view = leaf.view as any;
              if (view && typeof view.refreshEngineVisibility === "function") {
                view.refreshEngineVisibility();
              }
            });
          })
      );

    if (this.plugin.settings.enableAntigravity === false) {
      const banner = installGroup.createDiv("agy-disabled-banner");
      banner.setText(
        isZh
          ? "Antigravity 已关闭。"
          : "Antigravity is disabled."
      );
      return;
    }

    const accountGroup = this.createSettingsGroup(
      containerEl,
      isZh ? "账号与额度" : "Account and quota",
      isZh ? "Antigravity 使用 CLI 中已登录的 Google 账号。" : "Antigravity uses the Google account signed in to its CLI."
    );
    const modelGroup = this.createSettingsGroup(containerEl, isZh ? "默认模型" : "Default model");
    const cliGroup = this.createSettingsGroup(containerEl, isZh ? "工具权限" : "Tool permissions");
    new Setting(cliGroup)
      .setName(isZh ? "自动批准所有工具操作" : "Auto-approve all tool actions")
      .setDesc(
        isZh
          ? "高风险：向 agy 追加 --dangerously-skip-permissions，允许其直接执行文件修改与命令。关闭后不追加该参数；最终权限仍会叠加 agy 的用户设置、项目策略和 settings.json。"
          : "High risk: adds --dangerously-skip-permissions so agy can execute file changes and commands without prompting. When off, the flag is omitted; effective permissions still include agy's user settings, project policy, and settings.json."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.agyAutoApproveTools === true)
          .onChange(async (value) => {
            this.plugin.settings.agyAutoApproveTools = value;
            await this.plugin.saveSettings();
          })
      );

    // Start the models probe first so checkAuthStatus coalesces onto the
    // same in-flight `agy models` request instead of spawning a second CLI.
    const renderSeq = this.renderSeq;
    const isCurrentRender = () =>
      renderSeq === this.renderSeq && containerEl.isConnected && !connectionNeedsRecheck;
    const modelsPromise = installation.then(status =>
      status.state === "ready" && isCurrentRender() ? AgyAgentClient.getAvailableModels(configuredPath) : []
    );

    // 动态探测状态卡片
    const agyStatusCard = installGroup.createDiv("agy-status-card");
    const statusHeader = agyStatusCard.createDiv("agy-status-card-header");
    const statusTitle = statusHeader.createDiv("agy-status-card-title");
    statusTitle.setText(isZh ? "等待检查连接…" : "Waiting to check connection…");
    const statusDesc = agyStatusCard.createDiv("agy-status-card-desc");
    const statusActions = agyStatusCard.createDiv("agy-status-card-actions pi-agent-hidden");
    hideConnectionDetails = () => {
      statusTitle.setText(isZh ? "重新检测后可查看连接状态" : "Check again to see connection status");
      statusDesc.empty();
      statusActions.empty();
      modelGroup.parentElement?.addClass("pi-agent-hidden");
    };

    // Reconcile stored AGY activeEmail with live OS/CLI credentials before rendering cards.
    const initialAccountSync = this.syncAgyAccountsWithCurrentCredentials();
    let refreshTopAccountDesc: (() => void) | null = null;

    // 异步探测
    installation.then(async cli => {
      if (!isCurrentRender()) return;
      if (cli.state === "ready") statusTitle.setText(isZh ? "正在检查连接…" : "Checking connection…");
      return AgyAgentClient.checkAuthStatus(configuredPath, { installation });
    }).then((status) => {
      if (!status || !isCurrentRender()) return;
      statusActions.empty();
      if (!status.installed) {
        agyStatusCard.className = "agy-status-card is-not-installed";
        statusTitle.setText(isZh ? "连接尚未检查" : "Connection not checked");
        statusDesc.setText(
          isZh
            ? "CLI 可运行后即可检查账号和模型连接。"
            : "Account and model connectivity can be checked once the CLI runs."
        );
      } else if (status.authenticated) {
        agyStatusCard.className = "agy-status-card is-authenticated";
        const renderAuthenticatedDesc = () => {
          const account = readAgyAccountBridge();
          const synced = this.syncAgyAccountsWithCurrentCredentials();
          const displayEmail = account.email || synced.liveEmail || "";
          const accountSeenAt = account.capturedAt
            ? new Date(account.capturedAt).toLocaleString(isZh ? "zh-CN" : "en-US")
            : "";
          statusDesc.setText(
            displayEmail
              ? (isZh
                ? `AGY 状态栏上次识别的登录账号：${displayEmail}${accountSeenAt ? `（${accountSeenAt}）` : ""}。如已切换账号，请在终端打开 agy 后刷新。`
                : `Account last reported by AGY status line: ${displayEmail}${accountSeenAt ? ` (${accountSeenAt})` : ""}. If you switched accounts, open agy in a terminal and refresh.`)
              : account.enabled
                ? (isZh
                  ? "账号显示已启用。请在终端打开 agy 一次，再点“刷新显示”；AGY 的无界面查询不会返回邮箱。"
                  : "Account display is enabled. Open agy once in a terminal, then refresh; headless AGY queries do not return an email.")
                : account.customStatusLine
                  ? (isZh
                    ? "AGY 可用，但已有自定义状态栏；Pimate 不会覆盖它，因此无法自动显示登录账号。"
                    : "AGY is available, but an existing custom status line prevents automatic account display.")
                  : (isZh
                    ? "AGY 模型列表可用。可启用账号显示，从 AGY 官方状态栏数据中读取登录邮箱。"
                    : "AGY models are available. Enable account display to read the email from AGY's documented status-line data.")
          );
          return account;
        };
        const account = renderAuthenticatedDesc();
        refreshTopAccountDesc = () => {
          if (!isCurrentRender()) return;
          renderAuthenticatedDesc();
        };
        statusTitle.setText(
          isZh
            ? "🟢 AGY 已连接"
            : "🟢 AGY connected"
        );
        statusActions.removeClass("pi-agent-hidden");
        if (account.enabled) {
          const refreshBtn = statusActions.createEl("button", {
            text: isZh ? "刷新显示" : "Refresh",
          });
          refreshBtn.onclick = () => {
            AgyAgentClient.clearModelsCache();
            this.display();
          };
          const removeBtn = statusActions.createEl("button", {
            text: isZh ? "关闭账号显示" : "Disable account display",
          });
          removeBtn.onclick = () => {
            try {
              removeAgyAccountBridge();
              this.display();
            } catch {
              new Notice(isZh ? "关闭失败：请检查 AGY 设置文件的读写权限" : "Could not disable account display; check AGY settings permissions.");
            }
          };
        } else if (!account.customStatusLine) {
          const enableBtn = statusActions.createEl("button", {
            text: isZh ? "启用账号显示" : "Enable account display",
            cls: "mod-cta",
          });
          enableBtn.onclick = () => {
            try {
              installAgyAccountBridge();
              new Notice(isZh
                ? "已启用。请在终端打开 agy 一次，再回到这里刷新显示。"
                : "Enabled. Open agy once in a terminal, then refresh here.");
              this.display();
            } catch (error) {
              new Notice(isZh
                ? `无法启用账号显示：${error instanceof Error ? error.message : "未知错误"}`
                : `Could not enable account display: ${error instanceof Error ? error.message : "unknown error"}`);
            }
          };
        }
      } else if (status.authenticated === false) {
        agyStatusCard.className = "agy-status-card is-unauthenticated";
        statusTitle.setText(
          isZh
            ? "🟡 需要登录 Google 账号"
            : "🟡 Google sign-in required"
        );
        statusDesc.setText(
          isZh
            ? "已找到 agy 工具，但尚未完成 Google 账号授权。只需在系统终端执行一次 agy 并在浏览器完成登录即可。"
            : "agy found, but Google account is not authenticated. Run `agy` in your terminal once to authorize via browser."
        );
        statusActions.removeClass("pi-agent-hidden");
        const copyBtn = statusActions.createEl("button", {
          text: isZh ? "复制登录命令: agy" : "Copy Login Command: agy",
          cls: "mod-cta",
        });
        copyBtn.onclick = () => {
          void navigator.clipboard.writeText("agy").then(() => {
            new Notice(isZh ? "已复制 'agy' 到剪贴板，请在系统终端执行登录" : "Copied 'agy' to clipboard. Run it in your terminal.");
          });
        };
      } else {
        agyStatusCard.className = "agy-status-card is-unknown";
        statusTitle.setText(
          isZh
            ? "🟡 模型列表暂不可用"
            : "🟡 Model list unavailable"
        );
        statusDesc.setText(
          isZh
            ? "暂时无法确认连接。可在聊天中发送一条消息验证。"
            : "Connection could not be verified. You can send a chat message to check."
        );
      }
    }).catch(() => {
      if (!isCurrentRender()) return;
      agyStatusCard.className = "agy-status-card is-not-installed";
      statusTitle.setText(isZh ? "连接检查失败" : "Connection check failed");
      statusDesc.setText(isZh ? "可点击「重新检测」重试。" : "Select Check again to retry.");
    });

    const refreshQuotaCard = this.renderAgyQuotaCard(accountGroup, isZh);
    this.renderAgyAccountsCard(accountGroup, isZh, (force, manual = false) => {
      refreshTopAccountDesc?.();
      const refresh = refreshQuotaCard(force, manual);
      for (const leaf of this.app.workspace.getLeavesOfType(PI_AGENT_VIEW_TYPE)) {
        void (leaf.view as any)?.refreshTopbarQuota?.({ postTurn: true });
      }
      return refresh;
    }, initialAccountSync);

    // agy default model setting
    let loadedAgyModels: PiModel[] = [];
    let loadedAgyFamilies: AgyModelFamily[] = [];
    let effortDropdownRef: import("obsidian").DropdownComponent | null = null;
    let effortSettingRef: Setting | null = null;
    let orchPlannerSettingRef: Setting | null = null;
    let orchPlannerDropdownRef: import("obsidian").DropdownComponent | null = null;
    let orchExecutorSettingRef: Setting | null = null;
    let orchExecutorDropdownRef: import("obsidian").DropdownComponent | null = null;
    let orchExecutorEffortSettingRef: Setting | null = null;
    let orchExecutorEffortDropdownRef: import("obsidian").DropdownComponent | null = null;

    const effortLabelMap: Record<AgyEffortLevel, string> = {
      max: isZh ? "Max (极限思考)" : "Max (Maximum)",
      xhigh: isZh ? "XHigh (极高思考)" : "XHigh (Extra High)",
      high: isZh ? "High (深度思考 - 推荐)" : "High (Deep Thinking - Recommended)",
      medium: isZh ? "Medium (均衡)" : "Medium (Balanced)",
      low: isZh ? "Low (快速)" : "Low (Fast)",
    };
    const displayOrder: AgyEffortLevel[] = ["max", "xhigh", "high", "medium", "low"];

    const syncOrchestratorSettings = (selectedModelOrBaseId: string) => {
      const isOrch = isAgyFixedEffortModel(selectedModelOrBaseId);
      effortSettingRef?.settingEl.toggleClass("pi-agent-hidden", isOrch);
      orchPlannerSettingRef?.settingEl.toggleClass("pi-agent-hidden", !isOrch);
      orchExecutorSettingRef?.settingEl.toggleClass("pi-agent-hidden", !isOrch);
      orchExecutorEffortSettingRef?.settingEl.toggleClass("pi-agent-hidden", !isOrch);
      if (!isOrch) return;

      const plannerFamily = resolveAgyOrchestratorPlannerFamily(selectedModelOrBaseId, loadedAgyModels);
      const execFamilies = getAgyOrchestratorExecutorFamilies(loadedAgyModels);

      if (orchPlannerDropdownRef) {
        orchPlannerDropdownRef.selectEl.empty();
        orchPlannerDropdownRef.addOption("", isZh ? "跟随 CLI 默认" : "CLI default");
        const plannerLevels = plannerFamily?.levels || [];
        for (const level of displayOrder) {
          if (plannerLevels.includes(level)) {
            orchPlannerDropdownRef.addOption(level, effortLabelMap[level]);
          }
        }
        const savedPlanner = this.plugin.settings.agyOrchestratorPlannerEffort || "";
        const validPlanner = savedPlanner && plannerLevels.includes(savedPlanner as AgyEffortLevel) ? savedPlanner : "";
        orchPlannerDropdownRef.setValue(validPlanner);
        orchPlannerDropdownRef.setDisabled(plannerLevels.length === 0);
      }

      const savedExec = this.plugin.settings.agyOrchestratorExecutorModel || "";
      const selectedExecFamily = execFamilies.find(
        (f) => f.baseId === savedExec || f.defaultModelId === savedExec
      );
      if (orchExecutorDropdownRef) {
        orchExecutorDropdownRef.selectEl.empty();
        orchExecutorDropdownRef.addOption("", isZh ? "跟随 CLI 默认" : "CLI default");
        for (const fam of execFamilies) {
          orchExecutorDropdownRef.addOption(fam.baseId, fam.name);
        }
        if (savedExec && !selectedExecFamily) {
          orchExecutorDropdownRef.addOption(
            savedExec,
            `${formatAgyModelDisplayName(savedExec, loadedAgyModels)} (${isZh ? "当前值" : "current"})`
          );
        }
        orchExecutorDropdownRef.setValue(selectedExecFamily?.baseId || savedExec);
        orchExecutorDropdownRef.setDisabled(execFamilies.length === 0);
      }

      if (orchExecutorEffortDropdownRef) {
        orchExecutorEffortDropdownRef.selectEl.empty();
        orchExecutorEffortDropdownRef.addOption("", isZh ? "跟随模型默认" : "Model default");
        const execLevels = selectedExecFamily?.levels || [];
        for (const level of displayOrder) {
          if (execLevels.includes(level)) {
            orchExecutorEffortDropdownRef.addOption(level, effortLabelMap[level]);
          }
        }
        const savedExecEffort = this.plugin.settings.agyOrchestratorExecutorEffort || "";
        const validExecEffort =
          savedExecEffort && execLevels.includes(savedExecEffort as AgyEffortLevel)
            ? savedExecEffort
            : "";
        orchExecutorEffortDropdownRef.setValue(validExecEffort);
        orchExecutorEffortDropdownRef.setDisabled(!selectedExecFamily || execLevels.length === 0);
      }
    };

    const syncEffortDropdownForModel = (
      selectedBaseId: string
    ): { modelId: string; effort: AgyEffortLevel | "" } => {
      const preferredEffort = this.plugin.settings.agyEffort || "high";
      const levels = getAgyModelEffortLevels(selectedBaseId, loadedAgyModels);
      const clamped = clampAgyEffortForModel(
        selectedBaseId,
        preferredEffort,
        loadedAgyModels
      );

      if (effortDropdownRef) {
        effortDropdownRef.selectEl.empty();
        if (levels.length === 0) {
          effortDropdownRef.addOption(
            "",
            isZh ? "固定推理预算（当前模型不可调节）" : "Fixed reasoning budget (not adjustable)"
          );
          effortDropdownRef.setValue("");
          effortDropdownRef.setDisabled(true);
        } else {
          for (const level of displayOrder) {
            if (levels.includes(level)) {
              effortDropdownRef.addOption(level, effortLabelMap[level]);
            }
          }
          const activeEffort = (clamped.effort || levels[0]) as AgyEffortLevel;
          effortDropdownRef.setValue(activeEffort);
          effortDropdownRef.setDisabled(levels.length <= 1);
        }
      }

      syncOrchestratorSettings(clamped.modelId || selectedBaseId);
      return clamped;
    };

    new Setting(modelGroup)
      .setName(isZh ? "默认 Antigravity 模型" : "Default Antigravity Model")
      .setDesc(
        isZh
          ? "选择 Antigravity 的默认模型后，下方会显示该模型支持的思考强度。"
          : "Choose the default model for Antigravity. The available reasoning effort levels update below."
      )
      .addDropdown((dropdown) => {
        const currentVal = this.plugin.settings.agyModel || DEFAULT_AGY_MODEL_ID;
        const currentBaseId = parseAgyModelEffortSuffix(currentVal)?.baseId || currentVal;
        // Until the CLI confirms its catalog, keep the current value but do
        // not offer guesses that might not exist for this installation.
        dropdown.addOption(currentBaseId, formatAgyModelDisplayName(currentVal));
        dropdown.setDisabled(true);

        dropdown.setValue(currentBaseId).onChange(async (selectedBaseId) => {
          const selected = syncEffortDropdownForModel(selectedBaseId);
          this.plugin.settings.agyModel = selected.modelId;
          if (selected.effort) this.plugin.settings.agyEffort = selected.effort;
          await this.plugin.saveSettings();
        });

        const showModelsUnavailable = () => {
          if (!isCurrentRender()) return;
          const current = this.plugin.settings.agyModel || currentVal;
          const base = parseAgyModelEffortSuffix(current)?.baseId || current;
          dropdown.selectEl.empty();
          dropdown.addOption(base, `${formatAgyModelDisplayName(current)} (${isZh ? "模型列表不可用" : "model list unavailable"})`);
          dropdown.setValue(base);
          dropdown.setDisabled(true);
        };
        modelsPromise.then((models) => {
          if (!isCurrentRender()) return;
          if (models.length > 0) {
            loadedAgyModels = models;
            loadedAgyFamilies = groupAgyModelsByFamily(models);
            const selectedBase =
              parseAgyModelEffortSuffix(this.plugin.settings.agyModel || "")?.baseId ||
              this.plugin.settings.agyModel ||
              dropdown.getValue();
            dropdown.selectEl.empty();
            for (const family of loadedAgyFamilies) {
              dropdown.addOption(family.baseId, family.name);
            }
            if (selectedBase && !loadedAgyFamilies.some((f) => f.baseId === selectedBase)) {
              dropdown.addOption(
                selectedBase,
                `${formatAgyModelDisplayName(selectedBase, models)} (当前值 / current)`
              );
            }
            dropdown.setValue(selectedBase);
            dropdown.setDisabled(false);
            syncEffortDropdownForModel(this.plugin.settings.agyModel || selectedBase);
          } else showModelsUnavailable();
        }).catch(showModelsUnavailable);
      });

    // agy reasoning effort
    effortSettingRef = new Setting(modelGroup)
      .setName(isZh ? "默认思考强度档位 (Reasoning Effort)" : "Default Reasoning Effort")
      .setDesc(
        isZh
          ? "当前所选模型支持的思考强度等级。对话底部栏亦可针对当前会话即时调整。"
          : "Reasoning effort tiers supported by the selected model. Can also be adjusted in the chat footer."
      )
      .addDropdown((dropdown) => {
        effortDropdownRef = dropdown;
        const currentVal = this.plugin.settings.agyModel || DEFAULT_AGY_MODEL_ID;
        syncEffortDropdownForModel(currentVal);
        dropdown.onChange(async (val) => {
          if (!val) return;
          const nextEffort = val as AgyEffortLevel;
          this.plugin.settings.agyEffort = nextEffort;
          const activeBase =
            parseAgyModelEffortSuffix(this.plugin.settings.agyModel || "")?.baseId ||
            this.plugin.settings.agyModel ||
            DEFAULT_AGY_MODEL_BASE_ID;
          const family = loadedAgyFamilies.find((f) => f.baseId === activeBase);
          this.plugin.settings.agyModel = family
            ? resolveAgyFamilyVariant(family, nextEffort)
            : clampAgyEffortForModel(this.plugin.settings.agyModel || activeBase, nextEffort, loadedAgyModels).modelId;
          await this.plugin.saveSettings();
        });
      });

    orchPlannerSettingRef = new Setting(modelGroup)
      .setName(isZh ? "Orchestrator 规划器思考强度 (Planner Effort)" : "Orchestrator Planner Effort")
      .setDesc(
        isZh
          ? "按会话通过 --settings 注入，不会修改全局 CLI settings.json。"
          : "Injected per session via --settings; never modifies the global CLI settings.json."
      )
      .addDropdown((dropdown) => {
        orchPlannerDropdownRef = dropdown;
        dropdown.onChange(async (val) => {
          this.plugin.settings.agyOrchestratorPlannerEffort = val || "";
          await this.plugin.saveSettings();
        });
      });

    orchExecutorSettingRef = new Setting(modelGroup)
      .setName(isZh ? "Orchestrator 执行器模型 (Executor Model)" : "Orchestrator Executor Model")
      .setDesc(
        isZh
          ? "从当前账号的 AGY 模型目录动态读取，支持未来新增模型。"
          : "Dynamically populated from the active account's AGY model catalog."
      )
      .addDropdown((dropdown) => {
        orchExecutorDropdownRef = dropdown;
        dropdown.onChange(async (val) => {
          this.plugin.settings.agyOrchestratorExecutorModel = val || "";
          if (!val) {
            this.plugin.settings.agyOrchestratorExecutorEffort = "";
          }
          syncOrchestratorSettings(this.plugin.settings.agyModel || DEFAULT_AGY_MODEL_ID);
          await this.plugin.saveSettings();
        });
      });

    orchExecutorEffortSettingRef = new Setting(modelGroup)
      .setName(isZh ? "Orchestrator 执行器思考强度 (Executor Effort)" : "Orchestrator Executor Effort")
      .setDesc(
        isZh
          ? "留空则使用所选执行器模型的默认档位。"
          : "Leave empty to use the selected executor model's default effort."
      )
      .addDropdown((dropdown) => {
        orchExecutorEffortDropdownRef = dropdown;
        dropdown.onChange(async (val) => {
          this.plugin.settings.agyOrchestratorExecutorEffort = val || "";
          await this.plugin.saveSettings();
        });
      });

    syncOrchestratorSettings(this.plugin.settings.agyModel || DEFAULT_AGY_MODEL_ID);
  }

  private renderAgyAccountsCard(
    containerEl: HTMLElement,
    isZh: boolean,
    onQuotaChanged?: (force: boolean, manual?: boolean) => Promise<void>,
    initialAgySync?: ReturnType<typeof syncAgyAccountsStoreWithSystem>
  ): void {
    const card = containerEl.createDiv("agy-accounts-card");
    const header = card.createDiv("agy-accounts-card-header");
    const titleEl = header.createDiv({ cls: "agy-accounts-card-title" });
    const actionsEl = header.createDiv({ cls: "agy-accounts-card-actions" });
    const feedbackEl = card.createDiv({ cls: "agy-accounts-feedback" });
    feedbackEl.setCssProps({ display: "none" });
    const listEl = card.createDiv({ cls: "agy-accounts-list" });

    let busy = false;
    const initialSynced = initialAgySync || this.syncAgyAccountsWithCurrentCredentials();
    let store: AgyAccountsStore = initialSynced.store;
    let liveActiveEmail = initialSynced.liveEmail;
    let isExternalActive = initialSynced.isExternalActive;

    const maskEmail = (email: string) => {
      const idx = email.indexOf("@");
      if (idx <= 2) return email;
      const local = email.slice(0, idx);
      return `${local.slice(0, 2)}***${local.slice(-2)}${email.slice(idx)}`;
    };

    const setFeedback = (text: string, tone: "info" | "success" | "error" = "info") => {
      if (!text) {
        feedbackEl.setCssProps({ display: "none" });
        feedbackEl.setText("");
        feedbackEl.className = "agy-accounts-feedback";
        return;
      }
      feedbackEl.setCssProps({ display: "block" });
      feedbackEl.setText(text);
      feedbackEl.className = `agy-accounts-feedback is-${tone}`;
    };

    const renderList = () => {
      const emails = Object.keys(store.accounts);
      titleEl.setText(
        isZh
          ? `AGY 账号切换（已登记 ${emails.length} 个）`
          : `AGY Account Switcher (${emails.length} saved)`
      );
      listEl.empty();

      if (isExternalActive && liveActiveEmail) {
        listEl.createDiv({
          cls: "agy-accounts-feedback is-info",
          text: isZh
            ? `系统当前登录账号为 ${maskEmail(liveActiveEmail)}（未加入下方列表，可点击右上角“导入当前”同步加入）`
            : `System active account is ${maskEmail(liveActiveEmail)} (not in this list yet; click Import Current to add it).`,
        });
      }

      if (!emails.length) {
        listEl.createDiv({
          cls: "agy-accounts-empty",
          text: isZh
            ? "暂无已登记账号，可点击“导入当前”或“+ 登录添加”。"
            : "No saved accounts yet. Click Import Current or + Sign In.",
        });
        return;
      }

      const effectiveActiveEmail = isExternalActive ? "" : (liveActiveEmail || store.activeEmail);
      for (const email of emails) {
        const acc = store.accounts[email];
        const isActive = effectiveActiveEmail === email;
        const row = listEl.createDiv({ cls: `agy-account-row${isActive ? " is-active" : ""}` });
        const infoCol = row.createDiv({ cls: "agy-account-info" });
        const nameLine = infoCol.createDiv({ cls: "agy-account-email" });
        nameLine.setText(
          acc.quota?.tierName ? `${maskEmail(email)} · ${acc.quota.tierName}` : maskEmail(email)
        );

        const q = acc.quota;
        const fmtPct = (target: AgyAutoSwitchTarget) => {
          const value = q?.[target];
          if (typeof value !== "number") return "--";
          const pct = Math.round(Math.max(0, Math.min(100, value)));
          const cached = q?.carriedWindows?.includes(target) ? (isZh ? "（缓存或估算）" : " (cached/estimated)") : "";
          return `${pct}%${cached}`;
        };
        const updatedClock = q?.updatedAtMs ? ` · ${new Date(q.updatedAtMs).toLocaleTimeString()}` : "";
        const quotaText = q
          ? `Gemini: 5h ${fmtPct("gemini5h")} / 7d ${fmtPct("gemini7d")} | Claude/3P: 5h ${fmtPct("claude5h")} / 7d ${fmtPct("claude7d")}${updatedClock}`
          : (isZh ? "暂无额度快照（点击“刷新额度”获取）" : "No quota snapshot (click Refresh)");
        infoCol.createDiv({ cls: "agy-account-quota", text: quotaText });

        const rowActions = row.createDiv({ cls: "agy-account-row-actions" });
        if (isActive) {
          rowActions.createSpan({ cls: "agy-account-badge", text: isZh ? "当前" : "Active" });
        } else {
          const switchBtn = rowActions.createEl("button", {
            text: isZh ? "切换" : "Switch",
            cls: "mod-cta",
          });
          switchBtn.disabled = busy;
          switchBtn.onclick = () => void runAction(async () => {
            const res = await switchAgyAccount(email);
            if (res.ok) {
              this.plugin.notifyAgyAccountSwitched(email);
              new Notice(isZh ? `已切换 AGY 账号：${email}` : `Switched AGY account to ${email}`);
              void onQuotaChanged?.(true);
            }
            return res;
          });
        }

        const removeBtn = rowActions.createEl("button", {
          text: isZh ? "移除" : "Remove",
          cls: "agy-account-remove-btn",
        });
        removeBtn.disabled = busy;
        removeBtn.onclick = () => void runAction(async () => {
          const res = await removeAgyAccount(email);
          if (res.ok && isActive) {
            this.plugin.notifyAgyAccountSwitched();
            void onQuotaChanged?.(true);
          }
          return res;
        });
      }
    };

    const runAction = async (fn: () => Promise<{ ok: boolean; error?: string; message?: string; store?: AgyAccountsStore }>) => {
      if (busy) return;
      busy = true;
      setFeedback(isZh ? "正在处理..." : "Processing...", "info");
      renderList();
      try {
        const res = await fn();
        const synced = this.syncAgyAccountsWithCurrentCredentials();
        store = synced.store;
        liveActiveEmail = synced.liveEmail;
        isExternalActive = synced.isExternalActive;
        if (res.ok) {
          setFeedback(res.message || (isZh ? "操作完成" : "Done"), "success");
        } else {
          setFeedback(res.error || (isZh ? "操作失败" : "Action failed"), "error");
        }
      } catch (e) {
        setFeedback(e instanceof Error ? e.message : String(e), "error");
      } finally {
        busy = false;
        renderList();
      }
    };

    const refreshBtn = actionsEl.createEl("button", { text: isZh ? "刷新额度" : "Refresh" });
    refreshBtn.onclick = () => {
      if (busy) return;
      const elapsed = Date.now() - this.lastAccountsManualRefreshAt;
      if (elapsed < AGY_MANUAL_REFRESH_COOLDOWN_MS) {
        const waitSec = Math.ceil((AGY_MANUAL_REFRESH_COOLDOWN_MS - elapsed) / 1000);
        setFeedback(
          isZh ? `刚刚已刷新，请 ${waitSec} 秒后再试` : `Just refreshed; try again in ${waitSec}s`,
          "info"
        );
        return;
      }
      void runAction(async () => {
        const res = await refreshAllAgyAccountQuotas();
        if (res.ok) {
          this.lastAccountsManualRefreshAt = Date.now();
          void onQuotaChanged?.(true, true);
        }
        return res;
      });
    };

    const importBtn = actionsEl.createEl("button", { text: isZh ? "导入当前" : "Import Current" });
    importBtn.onclick = () => void runAction(async () => {
      const res = await importCurrentAgyAccount();
      if (res.ok) void onQuotaChanged?.(true);
      return res;
    });

    const addBtn = actionsEl.createEl("button", {
      text: isZh ? "+ 登录添加" : "+ Sign In",
      cls: "mod-cta",
    });
    addBtn.onclick = () => void runAction(() => startAgyOAuthLogin());

    renderList();

    // 阈值自动切号设置区
    const autoBox = card.createDiv({ cls: "agy-autoswitch-box" });
    const autoHeader = autoBox.createDiv({ cls: "agy-autoswitch-header" });
    autoHeader.createSpan({
      cls: "agy-autoswitch-title",
      text: isZh ? "阈值自动切号" : "Threshold Auto-Switch",
    });
    const autoPill = autoHeader.createSpan({ cls: "agy-autoswitch-pill" });
    const autoSummary = autoBox.createDiv({ cls: "agy-autoswitch-summary" });
    const autoControls = autoBox.createDiv({ cls: "agy-autoswitch-controls" });

    const targetLabels: Record<AgyAutoSwitchTarget, string> = isZh
      ? {
          gemini5h: "Gemini 5 小时额度",
          gemini7d: "Gemini 7 天额度",
          claude5h: "Claude/3P 5 小时额度",
          claude7d: "Claude/3P 7 天额度",
        }
      : {
          gemini5h: "Gemini 5h quota",
          gemini7d: "Gemini 7d quota",
          claude5h: "Claude/3P 5h quota",
          claude7d: "Claude/3P 7d quota",
        };

    const toggleLabel = autoControls.createEl("label", { cls: "agy-autoswitch-toggle" });
    const toggleInput = toggleLabel.createEl("input", { type: "checkbox" });
    toggleLabel.createSpan({ text: isZh ? "开启监控" : "Enable" });

    const targetSelect = autoControls.createEl("select", { cls: "agy-autoswitch-select" });
    for (const key of ["gemini5h", "gemini7d", "claude5h", "claude7d"] as AgyAutoSwitchTarget[]) {
      const opt = targetSelect.createEl("option", { value: key, text: targetLabels[key] });
      opt.value = key;
    }

    const threshWrap = autoControls.createSpan({ cls: "agy-autoswitch-thresh" });
    threshWrap.createSpan({ text: isZh ? "剩余 ≤" : "Rem ≤" });
    const threshInput = threshWrap.createEl("input", {
      type: "number",
      cls: "agy-autoswitch-input",
      attr: { min: "1", max: "95", step: "1" },
    });
    threshWrap.createSpan({ text: "%" });

    const renderAutoSwitch = () => {
      const cfg = store.autoSwitch || { enabled: false, target: "gemini5h" as AgyAutoSwitchTarget, thresholdPct: 10, cooldownSec: 60 };
      toggleInput.checked = cfg.enabled;
      targetSelect.value = cfg.target;
      threshInput.value = String(cfg.thresholdPct);
      autoPill.setText(
        cfg.enabled
          ? (isZh ? "已开启 · 监控中" : "Enabled · Watching")
          : (isZh ? "已关闭" : "Disabled")
      );
      autoPill.toggleClass("is-enabled", cfg.enabled);

      const lastMsg = cfg.lastResult?.atMs
        ? ` · ${cfg.lastResult.ok ? (cfg.lastResult.message || "") : (cfg.lastResult.error || "")}`
        : "";
      autoSummary.setText(
        cfg.enabled
          ? (isZh
              ? `已开启 · 监控中 · ${targetLabels[cfg.target]} · 剩余 ≤ ${cfg.thresholdPct}%${lastMsg}`
              : `Watching · ${targetLabels[cfg.target]} · Remaining ≤ ${cfg.thresholdPct}%${lastMsg}`)
          : (isZh
              ? "AGY 对话后检查实测余量，低于或等于阈值时切换至余量最高的可用备用号"
              : "After AGY turns, switch to the best available backup when measured quota is at or below the threshold")
      );
    };

    const saveAutoPatch = (patch: { enabled?: boolean; target?: AgyAutoSwitchTarget; thresholdPct?: number }) => {
      store = updateAgyAutoSwitchConfig(patch);
      renderAutoSwitch();
    };

    toggleInput.onchange = () => saveAutoPatch({ enabled: toggleInput.checked });
    targetSelect.onchange = () => saveAutoPatch({ target: targetSelect.value as AgyAutoSwitchTarget });
    threshInput.onchange = () => {
      const val = Number(threshInput.value);
      if (Number.isFinite(val)) saveAutoPatch({ thresholdPct: Math.max(1, Math.min(95, Math.round(val))) });
    };

    renderAutoSwitch();

    const silentTimer = setTimeout(() => {
      if (!card.isConnected) return;
      void refreshStaleAgyAccountQuotas().then((res) => {
        if (!card.isConnected || busy) return;
        if (res.refreshedCount > 0) {
          const synced = this.syncAgyAccountsWithCurrentCredentials();
          store = synced.store;
          liveActiveEmail = synced.liveEmail;
          isExternalActive = synced.isExternalActive;
          renderList();
        }
      }).catch(() => { /* silent */ });
    }, 350);
    silentTimer.unref?.();

    const unsubCalib = this.trackQuotaCalibratedSubscription(AgyAgentClient.onQuotaCalibrated(() => {
      if (!card.isConnected) {
        unsubCalib();
        return;
      }
      if (busy) return;
      const synced = this.syncAgyAccountsWithCurrentCredentials();
      store = synced.store;
      liveActiveEmail = synced.liveEmail;
      isExternalActive = synced.isExternalActive;
      renderList();
    }));
  }

  private renderAgyQuotaCard(containerEl: HTMLElement, isZh: boolean): (force: boolean, manual?: boolean) => Promise<void> {
    const card = containerEl.createDiv("agy-quota-card");
    const header = card.createDiv("agy-quota-card-header");
    header.createDiv({
      text: isZh ? "AGY 剩余用量" : "AGY quota remaining",
      cls: "agy-quota-card-title",
    });
    const refreshButton = header.createEl("button", {
      text: isZh ? "刷新" : "Refresh",
      cls: "agy-quota-refresh",
    });
    const content = card.createDiv("agy-quota-card-content");
    const footer = card.createDiv("agy-quota-card-footer");
    let hasRenderedQuota = false;
    let refreshSeq = 0;
    const renderSeq = this.renderSeq;

    const formatResetTime = (resetTime: string | undefined): string => {
      const timestamp = Date.parse(resetTime || "");
      if (!Number.isFinite(timestamp)) return "";
      const remainingMinutes = Math.max(0, Math.ceil((timestamp - Date.now()) / 60_000));
      if (remainingMinutes === 0) return isZh ? "即将刷新" : "Refreshing soon";
      const hours = Math.floor(remainingMinutes / 60);
      const minutes = remainingMinutes % 60;
      const relative = hours > 0
        ? (isZh ? `${hours} 小时 ${minutes} 分钟后重置` : `Resets in ${hours}h ${minutes}m`)
        : (isZh ? `${minutes} 分钟后重置` : `Resets in ${minutes}m`);
      const clock = new Date(timestamp).toLocaleTimeString(undefined, {
        hour: "2-digit",
        minute: "2-digit",
      });
      return `${relative} · ${clock}`;
    };

    const renderQuota = (data: AgyQuotaStatus | null, error?: string, force = false): void => {
      if (!data) {
        if (hasRenderedQuota && !force) {
          footer.setText(
            isZh
              ? `后台刷新失败（${error || "网络异常"}），当前显示为最近一次缓存`
              : `Background refresh failed (${error || "error"}); showing cached quota`
          );
          return;
        }
        content.empty();
        footer.empty();
        card.toggleClass("is-error", true);
        content.createDiv({
          text: isZh
            ? `暂时无法读取 AGY 剩余用量：${error || "未知错误"}`
            : `Unable to read AGY quota: ${error || "Unknown error"}`,
          cls: "agy-quota-error",
        });
        return;
      }

      hasRenderedQuota = true;
      content.empty();
      footer.empty();
      card.toggleClass("is-error", false);

      for (const group of data.groups) {
        const groupEl = content.createDiv("agy-quota-group");
        groupEl.createDiv({ text: group.name, cls: "agy-quota-group-name" });
        for (const bucket of group.buckets) {
          const percentage = Math.round(
            Math.max(0, Math.min(1, bucket.remainingFraction)) * 100
          );
          const row = groupEl.createDiv("agy-quota-row");
          row.createSpan({ text: bucket.name, cls: "agy-quota-bucket-name" });
          const source = bucket.carried ? (isZh ? "（缓存或估算）" : " (cached/estimated)") : "";
          row.createSpan({ text: `${percentage}%${source}`, cls: "agy-quota-bucket-value" });
          const track = groupEl.createDiv("agy-quota-bar");
          const fill = track.createDiv("agy-quota-bar-fill");
          fill.setCssProps({ width: `${percentage}%` });
          fill.toggleClass("is-low", percentage <= 20);
          const resetText = formatResetTime(bucket.resetTime);
          if (resetText) {
            groupEl.createDiv({ text: resetText, cls: "agy-quota-reset" });
          }
        }
      }
      footer.setText(
        isZh
          ? `更新于 ${new Date(data.fetchedAt).toLocaleTimeString()} · 只读查询，不消耗额度、不创建会话`
          : `Updated ${new Date(data.fetchedAt).toLocaleTimeString()} · Read-only; no quota or session consumed`
      );
    };

    const initialCached = AgyAgentClient.getCachedQuotaStatus();
    if (initialCached) {
      renderQuota(initialCached);
    } else {
      content.setText(isZh ? "正在读取 AGY 配额..." : "Reading AGY quota...");
    }

    const refresh = async (force: boolean, manualClick = false): Promise<void> => {
      if (manualClick) {
        const elapsed = Date.now() - this.lastQuotaManualRefreshAt;
        if (elapsed < AGY_MANUAL_REFRESH_COOLDOWN_MS) {
          const waitSec = Math.ceil((AGY_MANUAL_REFRESH_COOLDOWN_MS - elapsed) / 1000);
          footer.setText(
            isZh ? `刚刚已刷新，请 ${waitSec} 秒后再试` : `Just refreshed; try again in ${waitSec}s`
          );
          return;
        }
      }
      const seq = ++refreshSeq;
      const current = () => this.renderSeq === renderSeq && seq === refreshSeq;
      if (force && !AgyAgentClient.getCachedQuotaStatus()) {
        hasRenderedQuota = false;
        content.setText(isZh ? "正在读取 AGY 配额..." : "Reading AGY quota...");
        footer.empty();
      }
      refreshButton.disabled = true;
      refreshButton.setText(isZh ? "查询中..." : "Loading...");
      try {
        const result = await AgyAgentClient.getQuotaStatus(
          this.plugin.settings.agyPath,
          { force, manual: manualClick }
        );
        if (!current()) return;
        if (result.success && manualClick) {
          this.lastQuotaManualRefreshAt = Date.now();
        }
        renderQuota(result.success ? result.data || null : null, result.error, force);
      } catch (err) {
        if (current()) renderQuota(null, err instanceof Error ? err.message : String(err), force);
      } finally {
        if (current()) {
          refreshButton.disabled = false;
          refreshButton.setText(isZh ? "刷新" : "Refresh");
        }
      }
    };

    const unsubQuotaCalibrated = this.trackQuotaCalibratedSubscription(AgyAgentClient.onQuotaCalibrated((data) => {
      if (!card.isConnected) {
        unsubQuotaCalibrated();
        return;
      }
      renderQuota(data);
    }));

    refreshButton.onclick = () => {
      void refresh(true, true);
    };
    void refresh(false);
    return (force: boolean, manual = false) => refresh(force, manual);
  }

  /** A partial model ID or the first digit of a tab limit is not a user choice. */
  private commitText(input: HTMLInputElement, apply: (value: string) => Promise<void>): void {
    let committed = input.value;
    const save = () => {
      if (input.value === committed) return;
      const previous = committed;
      committed = input.value;
      const pending = apply(input.value.trim());
      // A validator may have restored the old value or cleared a password.
      committed = input.value;
      void pending.catch(() => {
        committed = previous;
        new Notice(this.plugin.settings.language === "zh"
          ? "保存或应用设置失败，请检查配置后重试。"
          : "Could not save or apply settings. Check the configuration and retry.");
      });
    };
    input.addEventListener("blur", save);
    input.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      save();
    });
  }

  private addApiKeyInput(
    setting: Setting, id: string, configured: boolean, isZh: boolean, expected: unknown, destination: unknown
  ): void {
    setting.addText(text => {
      text.setPlaceholder(configured ? (isZh ? "输入新密钥以替换..." : "Enter new key to replace...") : "sk-...");
      text.inputEl.type = "password";
      text.inputEl.addClass("pi-agent-input-api-key");
      this.commitText(text.inputEl, async value => {
        if (!value) return;
        this.writeApiKey(id, value, expected, destination);
        text.inputEl.value = "";
        this.temporaryProviders = this.temporaryProviders.filter(pId => pId !== id);
        this.display();
        await this.restartPiTabsInViews();
      });
    });
  }

  private async savePiPreference(kind: "provider" | "model" | "effort"): Promise<void> {
    const { provider, modelId, thinkingLevel } = this.plugin.settings;
    const views = this.app.workspace.getLeavesOfType(PI_AGENT_VIEW_TYPE).map(leaf => {
      const view = leaf.view as unknown as {
        activeTab?: { engine: string };
        tabSwitchSeq?: number;
        updateActiveTabModel(provider: string, modelId: string): Promise<void>;
        updateActiveTabThinkingLevel(level: string): Promise<void>;
      };
      return { leaf, original: leaf.view, view, tab: view?.activeTab, seq: view?.tabSwitchSeq };
    });
    await this.plugin.saveSettings();
    const settings = this.plugin.settings;
    if (kind === "effort") {
      if (thinkingLevel !== settings.thinkingLevel) return;
    } else {
      if (provider !== settings.provider || modelId !== settings.modelId) return;
      if (kind === "provider") this.display();
      if (!provider || !modelId) return;
    }
    await Promise.all(views.map(async ({ leaf, original, view, tab, seq }) => {
      if (tab?.engine !== "pi" || leaf.view !== original ||
          tab !== view.activeTab || seq !== view.tabSwitchSeq) return;
      if (kind === "effort") await view.updateActiveTabThinkingLevel(thinkingLevel);
      else await view.updateActiveTabModel(provider, modelId);
    }));
  }

  private renderPiSettings(page: HTMLElement, isZh: boolean): void {
    this.renderCliInstallation(page, isZh, {
      command: "pi",
      configuredPath: this.plugin.settings.piPath || "pi",
      inspect: cliPath => PiAgentClient.inspectInstallation(cliPath),
      savePath: cliPath => { this.plugin.settings.piPath = cliPath; },
    });
    const modelGroup = this.createSettingsGroup(page, isZh ? "默认模型" : "Default model");
    const credentialsGroup = this.createSettingsGroup(page, isZh ? "账号与凭据" : "Accounts and credentials");

    const authPath = this.getAuthJsonPath();
    const authData = this.readAuthData(authPath);
    const migratedOpenAICodex = migrateLegacyOpenAICodexCredential(
      authData["openai-codex"]
    );
    if (migratedOpenAICodex) {
      authData["openai-codex"] = migratedOpenAICodex;
      try {
        updatePiAuthFile(authPath, current => {
          const migrated = migrateLegacyOpenAICodexCredential(current["openai-codex"]);
          if (migrated) current["openai-codex"] = migrated;
        });
      } catch {
        new Notice(isZh ? "凭证迁移保存失败，原文件已保留。" : "Credential migration could not be saved; the original file was kept.");
      }
    }

    const customProviders = this.readModelsJson();

    // 预设模型映射表，当选择 provider 时可以关联更新 modelId 的 placeholder 和推荐的默认值
    const providerDefaults: Record<string, { model: string; desc: string; placeholder: string }> = {
      "anthropic": {
        model: "claude-sonnet-4-6",
        desc: isZh ? "推荐: claude-sonnet-4-6, claude-opus-4-6, claude-haiku-4-5" : "Recommended: claude-sonnet-4-6, claude-opus-4-6, claude-haiku-4-5",
        placeholder: "claude-sonnet-4-6"
      },
      "openai-codex": {
        model: "gpt-5.5",
        desc: isZh ? "推荐: gpt-5.5, gpt-5.3-codex-spark" : "Recommended: gpt-5.5, gpt-5.3-codex-spark",
        placeholder: "gpt-5.5"
      },
      "openai": {
        model: "gpt-4o",
        desc: isZh ? "推荐: gpt-4o, gpt-4.1, gpt-4.1-mini" : "Recommended: gpt-4o, gpt-4.1, gpt-4.1-mini",
        placeholder: "gpt-4o"
      },
      "deepseek": {
        model: "deepseek-v4-pro",
        desc: isZh ? "推荐: deepseek-v4-pro, deepseek-flash" : "Recommended: deepseek-v4-pro, deepseek-flash",
        placeholder: "deepseek-v4-pro"
      },
      "minimax": {
        model: "MiniMax-M2.7",
        desc: isZh
          ? "内置 MiniMax-M2.7 / M2.7-highspeed。如需 M3，在 ~/.pi/agent/models.json 添加。"
          : "Built-in MiniMax-M2.7 / M2.7-highspeed. Add MiniMax-M3 via ~/.pi/agent/models.json.",
        placeholder: "MiniMax-M2.7"
      },
      "minimax-cn": {
        model: "MiniMax-M2.7",
        desc: isZh
          ? "内置 MiniMax-M2.7 / M2.7-highspeed。已通过 models.json 添加 MiniMax-M3（100 万上下文，支持图像）。"
          : "Built-in MiniMax-M2.7 / M2.7-highspeed. MiniMax-M3 (1M context, image support) added via models.json.",
        placeholder: "MiniMax-M2.7"
      },
      "siliconflow": {
        model: "deepseek-ai/DeepSeek-V3",
        desc: isZh ? "推荐: deepseek-ai/DeepSeek-V3, deepseek-ai/DeepSeek-R1" : "Recommended: deepseek-ai/DeepSeek-V3, deepseek-ai/DeepSeek-R1",
        placeholder: "deepseek-ai/DeepSeek-V3"
      },
      "google": {
        model: "gemini-2.5-flash",
        desc: isZh ? "推荐: gemini-2.5-flash, gemini-2.5-pro" : "Recommended: gemini-2.5-flash, gemini-2.5-pro",
        placeholder: "gemini-2.5-flash"
      },
      "zai": {
        model: "glm-5.2",
        desc: isZh
          ? "推荐: glm-5.2（Z.ai 旗舰, 1M 上下文）。GLM Coding Plan 套餐须走专属端点 https://open.bigmodel.cn/api/coding/paas/v4 —— 通用端点 /api/paas/v4 不抵扣套餐、按量扣费（会报 429 余额不足）。"
          : "Recommended: glm-5.2 (Z.ai flagship, 1M context). GLM Coding Plan MUST use https://open.bigmodel.cn/api/coding/paas/v4 — the generic /api/paas/v4 bypasses the plan and bills per-token (causes 429 balance errors).",
        placeholder: "glm-5.2"
      },
      "zai-coding-cn": {
        model: "glm-5.2",
        desc: isZh
          ? "推荐: glm-5.2。该 provider 使用智谱 Coding Plan 国内套餐专属端点。"
          : "Recommended: glm-5.2. This provider uses the Z.AI Coding Plan China endpoint.",
        placeholder: "glm-5.2"
      }
    };

    new Setting(modelGroup)
      .setName(isZh ? "默认服务商 (Default Provider)" : "Default Provider")
      .setDesc(isZh ? "选择聊天时默认启用的模型服务商。" : "Choose the default model provider for chat sessions.")
      .addDropdown((dropdown) => {
        // 动态构建：内置 provider 清单 + models.json 自定义 provider
        const customProv = customProviders;
        const providers: { id: string; name: string }[] = [];
        // 内置（按清单顺序）
        for (const p of BUILTIN_PROVIDERS) {
          providers.push({ id: p.id, name: p.name });
        }
        // 自定义（models.json 里不在内置清单的）
        for (const id of Object.keys(customProv)) {
          if (!this.isBuiltinProvider(id)) {
            const prov = customProv[id];
            const modelCount = Array.isArray(prov?.models) ? prov.models.length : 0;
            providers.push({ id, name: `${id} (自定义/${modelCount}模型)` });
          }
        }

        for (const p of providers) {
          const nameWithStatus = hasPiCredential(authData[p.id]) ? `${p.name} [已配置 / Active]` : p.name;
          dropdown.addOption(p.id, nameWithStatus);
        }

        dropdown.setValue(this.plugin.settings.provider || "anthropic")
          .onChange(async (value) => {
            this.plugin.settings.provider = value;
            // 联动更新模型ID默认值；若目标厂商无预设推荐模型则清空旧厂商残留 ID，避免跨厂商启动失败
            const def = Object.hasOwn(providerDefaults, value) ? providerDefaults[value] : undefined;
            this.plugin.settings.modelId = def?.model ?? "";
            try { await this.savePiPreference("provider"); }
            catch { new Notice(isZh ? "无法应用默认服务商。" : "Could not apply the default provider."); }
          });
      });

    const currentProvider = this.plugin.settings.provider || "anthropic";
    const defaultInfo = providerDefaults[currentProvider] || { model: "", desc: "", placeholder: "" };

    new Setting(modelGroup)
      .setName(isZh ? "默认模型 ID (Default Model ID)" : "Default Model ID")
      .setDesc(defaultInfo.desc || (isZh ? "当前服务商的模型 ID" : "Model ID for current provider"))
      .addText(text => {
        text.setPlaceholder(defaultInfo.placeholder).setValue(this.plugin.settings.modelId || "");
        this.commitText(text.inputEl, async value => {
          if ((this.plugin.settings.provider || "anthropic") !== currentProvider) return;
          this.plugin.settings.modelId = value;
          await this.savePiPreference("model");
        });
      });

    new Setting(modelGroup)
      .setName(isZh ? "默认思考强度 (Default Effort Level)" : "Default Effort Level")
      .setDesc(isZh ? "作为新 Tab 的默认偏好；当前模型实际支持哪些档位，以聊天页 Effort 弹窗和 Pi 生效结果为准。" : "Default preference for new tabs. The chat Effort popup and Pi's effective state determine which levels the current model actually supports.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("", isZh ? "默认 (Pi Default)" : "Pi Default")
          .addOption("off", isZh ? "关闭 (Off)" : "Off")
          .addOption("minimal", isZh ? "最低 (Minimal)" : "Minimal")
          .addOption("low", isZh ? "较低 (Low)" : "Low")
          .addOption("medium", isZh ? "中等 (Medium)" : "Medium")
          .addOption("high", isZh ? "较高 (High)" : "High")
          .addOption("xhigh", isZh ? "极高 (X-High)" : "X-High")
          .addOption("max", isZh ? "极限 (Max)" : "Max")
          .setValue(this.plugin.settings.thinkingLevel || "")
          .onChange(async (value) => {
            this.plugin.settings.thinkingLevel = value;
            try { await this.savePiPreference("effort"); }
            catch { new Notice(isZh ? "无法应用默认思考强度。" : "Could not apply the default effort."); }
          })
      );

    const containerEl = credentialsGroup;

    const configuredIds = Object.keys(authData).filter(id => hasPiCredential(authData[id]));

    // ─── 栏 1：内置 Provider（配 key 即用）───────────────────────────────
    new Setting(containerEl)
      .setName(isZh ? "内置 Provider（API Key / OAuth）" : "Built-in Providers (API Key / OAuth)")
      .setDesc(isZh
        ? "这些服务商 Pi 原生支持，填入 API Key 或完成 OAuth 即可使用。未列出的内置 provider 也可通过环境变量配置。"
        : "Pi natively supports these providers — just add an API Key or complete OAuth. Other built-in providers can also be used via environment variables.")
      .setHeading();

    // 决定要显示哪些内置 provider：已配置的 + 临时添加的，并集
    const builtinIdsToShow = Array.from(new Set([
      ...BUILTIN_PROVIDERS.map(p => p.id).filter(id => configuredIds.includes(id)),
      ...this.temporaryProviders.filter(id => this.isBuiltinProvider(id))
    ]));

    if (builtinIdsToShow.length === 0) {
      containerEl.createEl("p", {
        text: isZh ? "尚未配置任何内置 provider。在下方选择一个添加。" : "No built-in provider configured yet. Add one below.",
        cls: "setting-item-description"
      });
    } else {
      // 按内置清单顺序渲染
      for (const p of BUILTIN_PROVIDERS) {
        if (!builtinIdsToShow.includes(p.id)) continue;
        this.renderBuiltinCredentialRow(containerEl, p, authData, customProviders[p.id], isZh);
      }
      // 临时添加但不在内置清单里的（理论上不该有，容错）
      for (const id of builtinIdsToShow) {
        if (this.isBuiltinProvider(id)) continue;
        // 极少数情况：temporaryProviders 里混入了未知 id，按自定义样式渲染
      }
    }

    // "+ 添加内置 provider" 下拉：从内置清单里选未显示的
    const unconfiguredBuiltin = BUILTIN_PROVIDERS.filter(p => !builtinIdsToShow.includes(p.id));
    if (unconfiguredBuiltin.length > 0) {
      let selectedBuiltinAdd = unconfiguredBuiltin[0].id;
      new Setting(containerEl)
        .setName(isZh ? "+ 添加内置 Provider" : "+ Add Built-in Provider")
        .setDesc(isZh ? "选择一个未配置的内置服务商并点击添加。" : "Select an unconfigured built-in provider to add.")
        .addDropdown(dropdown => {
          for (const p of unconfiguredBuiltin) {
            dropdown.addOption(p.id, p.name);
          }
          dropdown.setValue(selectedBuiltinAdd).onChange(val => { selectedBuiltinAdd = val; });
        })
        .addButton(btn => {
          btn.setButtonText(isZh ? "添加" : "Add").setCta().onClick(() => {
            this.temporaryProviders.push(selectedBuiltinAdd);
            // 记录刚添加的 id，renderBuiltinCredentialRow 会给该行
            // settingEl 上加 data-just-added 属性
            this.justAddedBuiltinId = selectedBuiltinAdd;
            this.display();
            const settingsRoot = this.containerEl;
            window.setTimeout(() => {
              const target = settingsRoot.querySelector(
                "[data-just-added='true'] input[type='password']"
              ) as HTMLInputElement | null;
              if (target) {
                target.focus();
              } else {
                // 兑底：fall back 到该 setting 里的 input（防止某些 provider
                // 不产生 password input，如 OAuth）
                const anyInput = settingsRoot.querySelector(
                  "[data-just-added='true'] input"
                ) as HTMLInputElement | null;
                if (anyInput) anyInput.focus();
              }
              this.justAddedBuiltinId = null;
            }, 50);
          });
        });
    }

    // ─── 栏 2：自定义 Provider（来自 models.json）─────────────────────────
    new Setting(containerEl)
      .setName(isZh ? "自定义 Provider（来自 models.json）" : "Custom Providers (models.json)")
      .setDesc(isZh
        ? "这些服务商在 ~/.pi/agent/models.json 中定义（如硅基流动、火山引擎等 Pi 不内置的服务）。点击“添加”可使用向导生成配置。"
        : "Defined in ~/.pi/agent/models.json (e.g. SiliconFlow, Volcengine — providers Pi doesn't ship built-in). Use the wizard to add one.")
      .setHeading();

    const customIds = Object.keys(customProviders).filter(id => !this.isBuiltinProvider(id));
    // 也显示已配 key 但未在内置清单里的（可能是用户手动加的自定义 provider）
    const extraConfigured = configuredIds.filter(id => !this.isBuiltinProvider(id) && !customIds.includes(id));
    const allCustomIds = Array.from(new Set([...customIds, ...extraConfigured, ...this.temporaryProviders.filter(id => !this.isBuiltinProvider(id))]));

    if (allCustomIds.length === 0) {
      containerEl.createEl("p", {
        text: isZh ? "暂无自定义 provider。点击下方按钮使用向导添加。" : "No custom providers yet. Use the button below to add one via wizard.",
        cls: "setting-item-description"
      });
    } else {
      for (const id of allCustomIds) {
        this.renderCustomProviderRow(containerEl, id, customProviders, authData, isZh);
      }
    }

    // "+ 添加自定义 provider" 按钮 → 打开向导
    new Setting(containerEl)
      .setName(isZh ? "+ 添加自定义 Provider（向导）" : "+ Add Custom Provider (Wizard)")
      .setDesc(isZh
        ? "打开向导填表生成 models.json 配置，适配硅基流动/火山引擎/OpenAI 兼容端点等。"
        : "Open a wizard to generate models.json config for SiliconFlow/Volcengine/OpenAI-compatible endpoints.")
      .addButton(btn => {
        btn.setButtonText(isZh ? "打开向导" : "Open Wizard").setCta().onClick(() => {
          new CustomProviderWizardModal(this.app, isZh, config =>
            this.applyCustomProviderConfig(config, isZh)).open();
        });
      });

    const skills = page.createEl("details", { cls: "pimate-settings-skills" });
    skills.createEl("summary", { text: isZh ? "技能管理" : "Skills management" });
    const body = skills.createDiv();
    const renderSkills = () => {
      if (skills.open && !body.childElementCount) this.renderSkillsManagement(body, isZh);
    };
    skills.open = this.skillsExpanded;
    renderSkills();
    skills.addEventListener("toggle", () => {
      if (!skills.isConnected) return;
      this.skillsExpanded = skills.open;
      renderSkills();
    });
  }

  private renderDisplaySettings(containerEl: HTMLElement, isZh: boolean): void {
    new Setting(containerEl)
      .setName(isZh ? "界面交互与提示词偏好 (Display & Prompts)" : "Display & Prompts Preference")
      .setDesc(isZh ? "适用于所有智能体的提示词前缀、指令片段、流式打字和显示设置。" : "Prompt defaults, snippets, typewriter rendering, and display options for all agents.")
      .setHeading();

    new Setting(containerEl)
      .setName(isZh ? "系统提示词" : "System prompt")
      .setDesc(
        isZh
          ? "每次普通对话前自动附加的固定要求，例如中文写作风格、语气、工作流规则。"
          : "Optional instruction prepended to each normal Pimate prompt."
      )
      .addTextArea((text) => {
        text
          .setPlaceholder(
            isZh
              ? "例如：你是我的 Obsidian 写作助手，输出中文，风格克制、直接，不要营销感。"
              : "e.g. You are my helpful Obsidian assistant. Keep answers direct and clear."
          )
          .setValue(this.plugin.settings.systemPrompt || "")
          .onChange(async (value) => {
            this.plugin.settings.systemPrompt = value;
            await this.plugin.saveSettings();
          });
        text.inputEl.rows = 5;
        text.inputEl.addClass("pi-agent-textarea-full-width");
      });

    new Setting(containerEl)
      .setName(isZh ? "常用指令片段" : "Snippets")
      .setDesc(
        isZh
          ? "一行一个。支持 标题::提示词 或 分组/标题::提示词，以及变量 {{selection}}, {{current_file}}, {{current_title}}, {{date}}。"
          : "One per line with optional names, groups, and variables. Supports Title::Prompt or Group/Title::Prompt."
      )
      .addTextArea((text) => {
        text
          .setPlaceholder(
            isZh
              ? "改写/克制::请把 {{selection}} 改得更克制，不要营销感\n总结/三点::请总结成 3 个要点\n压缩到 300 字"
              : "Rewrite/Concise::Please rewrite {{selection}} to be more concise\nSummarize/Keypoints::Summarize into 3 key points"
          )
          .setValue((this.plugin.settings.snippets || []).join("\n"))
          .onChange(async (value) => {
            this.plugin.settings.snippets = value
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean);
            await this.plugin.saveSettings();
          });
        text.inputEl.rows = 5;
        text.inputEl.addClass("pi-agent-textarea-full-width");
      });

    // UI Options
    new Setting(containerEl)
      .setName(isZh ? "显示选项" : "Display Options")
      .setHeading();



    new Setting(containerEl)
      .setName(isZh ? "自动滚动" : "Auto-scroll")
      .setDesc(
        isZh
          ? "有新内容时自动滚动到底部。"
          : "Automatically scroll to bottom when new content arrives."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.autoScroll)
          .onChange(async (value) => {
            this.plugin.settings.autoScroll = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(isZh ? "流式渲染模式" : "Streaming render mode")
      .setDesc(
        isZh
          ? "Auto 推荐：短输出保持原来的 Markdown 美观流式，长输出自动切换为极速模式以减少卡顿。"
          : "Auto recommended: pretty Markdown streaming for short output, fast plain streaming for long output."
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOption("auto", isZh ? "自动 Auto（推荐）" : "Auto (recommended)")
          .addOption("pretty", isZh ? "美观 Pretty（原版体验）" : "Pretty (original feel)")
          .addOption("fast", isZh ? "极速 Fast（长输出最快）" : "Fast (best for long output)")
          .setValue(this.plugin.settings.streamingRenderMode || "auto")
          .onChange(async (value) => {
            this.plugin.settings.streamingRenderMode = value as "auto" | "pretty" | "fast";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(isZh ? "显示思考过程" : "Show thinking")
      .setDesc(
        isZh
          ? "在聊天中显示模型 thinking/reasoning 块。"
          : "Display model thinking/reasoning blocks in the chat."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.showThinking !== false)
          .onChange(async (value) => {
            this.plugin.settings.showThinking = value;
            await this.plugin.saveSettings();
            for (const leaf of this.app.workspace.getLeavesOfType(PI_AGENT_VIEW_TYPE)) {
              void (leaf.view as any)?.refreshThinkingVisibility?.();
            }
          })
      );

    new Setting(containerEl)
      .setName(isZh ? "智能审核" : "Smart review")
      .setDesc(
        isZh
          ? "开启后，Agent 会在长任务中自检结果并尝试优化后再输出。"
          : "When enabled, the agent self-checks long tasks and improves the result before replying."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.smartReviewEnabled === true)
          .onChange(async (value) => {
            this.plugin.settings.smartReviewEnabled = value;
            await this.plugin.saveSettings();
            for (const leaf of this.app.workspace.getLeavesOfType(PI_AGENT_VIEW_TYPE)) {
              void (leaf.view as any)?.refreshSmartReviewToggle?.();
            }
          })
      );

    new Setting(containerEl)
      .setName(isZh ? "智能审核最大自动继续次数" : "Smart review max auto-continue")
      .setDesc(
        isZh
          ? "开关开启时，Agent 结束后插件最多自动继续的次数。范围 1-10。"
          : "When smart review is on, max auto-continue turns after the agent ends. Range 1-10."
      )
      .addText((text) =>
        text
          .setPlaceholder("3")
          .setValue(String(this.plugin.settings.smartReviewMaxContinues ?? 3))
          .onChange(async (value) => {
            const num = parseInt(value, 10);
            if (!isNaN(num) && num >= 1 && num <= 10) {
              this.plugin.settings.smartReviewMaxContinues = num;
              await this.plugin.saveSettings();
            }
          })
      );

    new Setting(containerEl)
      .setName(isZh ? "自动起标题" : "Auto-name sessions")
      .setDesc(
        isZh
          ? "开启后，用户首次发送消息时自动为当前 Tab 起一个 4-12 字的标题；AGY 会复用一个隐藏的命名会话，避免每次生成一条新历史。失败时降级为首条消息截断。"
          : "When enabled, the plugin auto-generates a 4-12 char title for the current tab on first user message. AGY reuses one hidden title conversation instead of creating one per request. Falls back to first-message truncation on failure."
      )
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.autoNameSessions !== false)
          .onChange(async (value) => {
            this.plugin.settings.autoNameSessions = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName(isZh ? "最大历史显示数量" : "Max history display")
      .setDesc(
        isZh
          ? "聊天区最多显示多少条消息，旧消息会隐藏。"
          : "Maximum number of messages to show in chat; older messages are hidden."
      )
      .addSlider((slider) =>
        slider
          .setLimits(10, 500, 10)
          .setValue(this.plugin.settings.maxHistoryDisplay)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.maxHistoryDisplay = value;
            await this.plugin.saveSettings();
          })
      );

  }

  private renderGeneralSettings(containerEl: HTMLElement, isZh: boolean): void {
    new Setting(containerEl)
      .setName(isZh ? "通用设置" : "General settings")
      .setHeading();

    // Language selector
    new Setting(containerEl)
      .setName(isZh ? "界面语言 (Language)" : "Language (语言)")
      .setDesc(isZh ? "选择设置界面与交互的显示语言。" : "Choose the display language for the settings interface.")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("zh", "简体中文 (Chinese)")
          .addOption("en", "English")
          .setValue(this.plugin.settings.language)
          .onChange(async (value: string) => {
            this.plugin.settings.language = value as "zh" | "en";
            await this.plugin.saveSettings();
            this.display(); // 即时刷新设置页面
          })
      );

    // Default Agent engine selector
    new Setting(containerEl)
      .setName(isZh ? "默认智能体" : "Default agent")
      .setDesc(
        isZh
          ? "选择新会话使用的智能体，也可以在各会话的聊天底栏切换。"
          : "Choose the agent for new sessions. You can switch agents from each session’s chat footer."
      )
      .addDropdown(dropdown => {
        dropdown.addOption("pi", "Pi Coding Agent").addOption("dsh", "DeepSeek Harness");
        const agyEnabled = this.plugin.settings.enableAntigravity !== false;
        if (agyEnabled) dropdown.addOption("antigravity", "Antigravity CLI");
        const selected = this.plugin.settings.defaultEngine || "pi";
        dropdown.setValue(!agyEnabled && selected === "antigravity" ? "pi" : selected);
        dropdown.onChange(async value => {
          this.plugin.settings.defaultEngine = value as AgentEngine;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(isZh ? "最大会话卡数量" : "Max session tabs")
      .setDesc(
        isZh
          ? "可设置 1 至 20 个会话标签，按回车或离开输入框后生效。"
          : "Choose 1 to 20 tabs. Press Enter or leave the field to apply."
      )
      .addText(text => {
        text.setPlaceholder("3").setValue(String(this.plugin.settings.maxTabs));
        this.commitText(text.inputEl, async value => {
          const previous = this.plugin.settings.maxTabs;
          const limit = Number(value);
          if (!/^\d+$/.test(value) || limit < 1 || limit > 20 || previous === limit) {
            text.inputEl.value = String(previous);
            return;
          }
          this.plugin.settings.maxTabs = limit;
          try {
            await this.plugin.saveSettings();
          } catch (error) {
            if (this.plugin.settings.maxTabs === limit) {
              this.plugin.settings.maxTabs = previous;
              text.inputEl.value = String(previous);
            }
            throw error;
          }
          if (this.plugin.settings.maxTabs !== limit) return;
          await Promise.all(this.app.workspace.getLeavesOfType(PI_AGENT_VIEW_TYPE).map(leaf =>
            (leaf.view as PiAgentView)?.setupStaticTabs?.()));
        });
      });
  }

  private renderSkillsManagement(containerEl: HTMLElement, isZh: boolean): void {
    const skills = this.scanSkills();
    const projectSkills = skills.filter(s => s.scope === "project");
    const globalSkills = skills.filter(s => s.scope === "global");

    if (skills.length === 0) {
      containerEl.createEl("p", {
        text: isZh ? "当前未检测到任何技能扩展 (如 SKILL.md)。可以使用下方输入框安装新技能。" : "No skills detected. You can install new skills below.",
        cls: "setting-item-description"
      });
    } else {
      if (projectSkills.length > 0) {
        new Setting(containerEl)
          .setName(isZh ? "项目本地技能 (Project Skills)" : "Project Skills")
          .setHeading();
        for (const skill of projectSkills) {
          this.createSkillSetting(containerEl, skill, isZh);
        }
      }

      if (globalSkills.length > 0) {
        new Setting(containerEl)
          .setName(isZh ? "全局安装技能 (Global Skills)" : "Global Skills")
          .setHeading();
        for (const skill of globalSkills) {
          this.createSkillSetting(containerEl, skill, isZh);
        }
      }
    }

    // 安装新技能
    let installPkgName = "";
    let installScope: "global" | "project" = "project";

    new Setting(containerEl)
      .setName(isZh ? "+ 安装新技能" : "+ Install New Skill")
      .setDesc(isZh ? "输入 skills.sh 技能包名，选择安装位置并点击安装。" : "Enter package name from skills.sh, select scope and click install.")
      .addText(text => {
        text.setPlaceholder("e.g. brave-search")
          .onChange(val => {
            installPkgName = val.trim();
          });
      })
      .addDropdown(dropdown => {
        dropdown.addOption("project", isZh ? "项目本地 (Project)" : "Project")
          .addOption("global", isZh ? "全局 (Global)" : "Global")
          .setValue(installScope)
          .onChange((val: string) => {
            installScope = val as "global" | "project";
          });
      })
      .addButton(btn => {
        btn.setButtonText(isZh ? "安装" : "Install")
          .setCta()
          .onClick(() => {
            if (!installPkgName) {
              new Notice(isZh ? "请输入技能包名！" : "Please enter package name!");
              return;
            }

            btn.setDisabled(true);
            btn.setButtonText(isZh ? "正在安装..." : "Installing...");
            new Notice(isZh ? `开始安装技能 ${installPkgName}...` : `Starting installation of ${installPkgName}...`);

            this.installSkill(installPkgName, installScope, (err, output) => {
              btn.setDisabled(false);
              btn.setButtonText(isZh ? "安装" : "Install");

              if (err) {
                new Notice(isZh ? `安装失败：${err}` : `Installation failed: ${err}`);
                console.error("技能安装失败：", err, output);
              } else {
                new Notice(isZh ? `技能 ${installPkgName} 安装成功！` : `Skill ${installPkgName} installed successfully!`);
                this.display(); // 刷新渲染
              }
            });
          });
      });
  }

  // 渲染单个内置 provider 的凭证行（复用原有 key 输入/OAuth/断开逻辑）
  private renderBuiltinCredentialRow(
    containerEl: HTMLElement,
    p: BuiltinProvider,
    authData: Record<string, any>,
    destination: unknown,
    isZh: boolean
  ): void {
    const id = p.id;
    const item = authData[id];
    const isConfigured = hasPiCredential(item);
    const isOauth = isConfigured && item?.type === "oauth";

    const setting = new Setting(containerEl)
      .setName(p.name)
      .setDesc(isOauth
        ? (isZh ? "OAuth 已授权 / Connected" : "OAuth Authorized")
        : p.oauth
          ? (isZh ? "等待 Device Code 登录" : "Awaiting Device Code login")
        : (isConfigured
          ? (isZh ? `API 密钥已配置 / Connected${p.envVar ? "  ·  环境变量 " + p.envVar : ""}` : `API Key configured${p.envVar ? "  ·  env " + p.envVar : ""}`)
          : (isZh ? `等待配置 API 密钥${p.envVar ? "  ·  环境变量 " + p.envVar : ""}` : `Awaiting API Key${p.envVar ? "  ·  env " + p.envVar : ""}`)));

    // 如果是刚被点击「添加」的 provider，标记该行以便 display() 后定位
    if (this.justAddedBuiltinId === id) {
      setting.settingEl.dataset.justAdded = "true";
    }

    if (isOauth) {
      setting.addButton(btn => {
        btn.setButtonText(isZh ? "断开连接" : "Disconnect");
        btn.buttonEl.addClass("mod-warning");
        btn.onClick(() => {
          void (async () => {
            await this.removeAuthProvider(id, item);
            this.temporaryProviders = this.temporaryProviders.filter(pId => pId !== id);
            this.display();
            await this.restartPiTabsInViews();
          })().catch((err: unknown) => {
            console.error("[pimate] disconnect provider failed", err);
            new Notice(err instanceof Error ? err.message : String(err));
          });
        });
      });
      return;
    }

    // OAuth 类型（openai-codex）只提供 Device Code 登录，不显示 API Key 输入框。
    if (p.oauth) {
      if (id !== "openai-codex") return;
      setting.addButton(btn => {
        btn.setButtonText(isZh ? "Device Code 登录" : "Device Code Login").setCta().onClick(() => {
          void this.startOpenAICodexDeviceCodeLogin(item, destination).catch((err: unknown) => {
            console.error("[pimate] device-code login failed", err);
            new Notice(err instanceof Error ? err.message : String(err));
          });
        });
      });
      return;
    }

    this.addApiKeyInput(setting, id, isConfigured, isZh, item, destination);

    setting.addButton(btn => {
      btn.setButtonText(isZh ? "断开连接" : "Disconnect");
      btn.buttonEl.addClass("mod-warning");
      btn.onClick(() => {
        void (async () => {
          await this.removeAuthProvider(id, item);
          this.temporaryProviders = this.temporaryProviders.filter(pId => pId !== id);
          this.display();
          await this.restartPiTabsInViews();
        })().catch((err: unknown) => {
          console.error("[pimate] disconnect provider failed", err);
          new Notice(err instanceof Error ? err.message : String(err));
        });
      });
    });
  }

  // 渲染单个自定义 provider 的行（显示模型数量+列表+删除）
  private renderCustomProviderRow(
    containerEl: HTMLElement,
    id: string,
    customProviders: Record<string, any>,
    authData: Record<string, any>,
    isZh: boolean
  ): void {
    const provider = Object.hasOwn(customProviders, id) ? customProviders[id] : undefined;
    const credential = Object.hasOwn(authData, id) ? authData[id] : undefined;
    const prov = provider || {};
    const models: any[] = Array.isArray(prov.models)
      ? prov.models.filter((model: unknown) => typeof model === "string" ||
          (model && typeof model === "object" && "id" in model && typeof model.id === "string"))
      : [];
    const modelCount = models.length;
    const baseUrl = typeof prov.baseUrl === "string" ? prov.baseUrl : "";
    const apiType = typeof prov.api === "string" ? prov.api : "";
    const hasKey = !!(
      hasPiCredential(credential) ||
      (typeof prov.apiKey === "string" && prov.apiKey.trim())
    );

    const descParts: string[] = [];
    if (baseUrl) descParts.push(baseUrl);
    if (apiType) descParts.push(`api: ${apiType}`);
    descParts.push(isZh ? `${modelCount} 个模型` : `${modelCount} model${modelCount === 1 ? "" : "s"}`);
    descParts.push(hasKey ? (isZh ? "key 已配置" : "key set") : (isZh ? "⚠ 未配 key" : "⚠ no key"));

    const setting = new Setting(containerEl)
      .setName(id + (hasKey ? "" : " ⚠"))
      .setDesc(descParts.join("  ·  "));

    // 如果有模型，额外展开模型列表
    if (modelCount > 0) {
      const modelListEl = setting.descEl.createEl("div", { cls: "pi-agent-custom-model-list" });
      for (const m of models) {
        const mid = typeof m === "string" ? m : (m.id || "");
        const mname = typeof m?.name === "string" ? m.name : "";
        const item = modelListEl.createEl("div", { cls: "pi-agent-custom-model-item" });
        item.createEl("span", { cls: "pi-agent-custom-model-id", text: mid });
        if (mname && mname !== mid) {
          item.createEl("span", { cls: "pi-agent-custom-model-name", text: mname });
        }
        if (typeof m === "object" && m.reasoning) {
          item.createEl("span", { cls: "pi-agent-custom-model-tag", text: isZh ? "推理" : "reasoning" });
        }
      }
    }

    this.addApiKeyInput(setting, id, hasKey, isZh, credential, provider);

    // 删除按钮（从 models.json 和 auth.json 同时删除）
    setting.addButton(btn => {
      btn.setButtonText(isZh ? "删除" : "Delete");
      btn.buttonEl.addClass("mod-warning");
      btn.onClick(() => {
        const confirmed = window.confirm(isZh
          ? `确定删除自定义 provider “${id}”？\n将从 models.json 和 auth.json 中移除该 provider。`
          : `Delete custom provider "${id}"?\nIt will be removed from both models.json and auth.json.`);
        if (!confirmed) return;
        void (async () => {
          await this.removeCustomProvider(id, provider, credential);
          this.temporaryProviders = this.temporaryProviders.filter(pId => pId !== id);
          this.display();
          await this.restartPiTabsInViews();
        })().catch((err: unknown) => {
          console.error("[pimate] delete custom provider failed", err);
          new Notice(err instanceof Error ? err.message : String(err));
        });
      });
    });
  }

  private updateCustomProvider(
    id: string, next: Record<string, unknown> | null, previous: Record<string, unknown> | undefined, credential: unknown,
    saveCredential?: () => void
  ): void {
    const models = this.getModelsJsonPath();
    const checkCredentials = () => checkPiCredential(editablePiAuth(this.getAuthJsonPath()).data, id, credential);
    updatePiModelsFile(models, id, next, { expected: previous, checkCredentials });
    if (!saveCredential) return;
    try {
      saveCredential();
    } catch (error) {
      // Never leave the old key pointing to a newly saved endpoint on a write
      // failure. Revert just this provider, only while we still own both values.
      try {
        updatePiModelsFile(models, id, previous ?? null, { expected: next ?? undefined, checkCredentials });
      } catch {
        throw new Error(this.plugin.settings.language === "zh"
          ? "凭据保存失败，无法安全恢复原服务商。请在使用前检查 models.json 和 auth.json。"
          : "Could not save credentials or safely restore the provider. Check models.json and auth.json before use.");
      }
      throw error;
    }
  }

  private async removeCustomProvider(id: string, previous: Record<string, unknown> | undefined, credential: unknown): Promise<void> {
    this.updateCustomProvider(id, null, previous, credential,
      credential === undefined ? undefined : () => this.deletePiCredential(id, credential));
    await this.clearLegacyKey(id);
  }

  // 应用向导生成的自定义 provider 配置（写入 models.json + auth.json）
  private applyCustomProviderConfig(config: CustomProviderConfig, isZh: boolean): boolean {
    const id = config.providerId;
    const providers = this.readModelsJson(true);
    const previous = Object.hasOwn(providers, id) ? providers[id] : undefined;
    const credential = editablePiAuth(this.getAuthJsonPath()).data[id];
    if (this.isBuiltinProvider(id) || credential?.type === "oauth" ||
        (previous === undefined && (credential !== undefined || this.plugin.settings.legacyApiKeyProvider === id))) {
      new Notice(isZh ? "此 ID 已关联已有服务商或凭据，请使用其他 ID。"
        : "This ID already belongs to a provider or login. Choose a different ID.");
      return false;
    }
    if (previous !== undefined && !window.confirm(isZh
        ? `服务商“${id}”已存在。要替换其服务地址和模型列表吗？留空密钥时，新地址会使用原凭据。`
        : `Replace the endpoint and models for "${id}"? A blank key will reuse existing credentials at the new endpoint.`)) {
      return false;
    }
    // 构造 provider 对象
    const prov: Record<string, any> = {
      baseUrl: config.baseUrl.trim(),
      api: config.apiType,
    };
    // API Key：明文密钥仅写入 0o600 权限的 auth.json（Pi 会优先从 auth.json 解析），
    // 不在 models.json 中重复明文落盘；仅保留 $ENV / !command 形式引用。
    const apiKey = config.apiKey.trim();
    if (credential === undefined && (apiKey.startsWith("$") || apiKey.startsWith("!"))) {
      prov.apiKey = apiKey;
    } else if (!apiKey && previous?.apiKey != null) {
      prov.apiKey = previous.apiKey;
    }
    // compat 选项
    if (config.supportsDeveloperRole === false) {
      prov.compat = { ...(prov.compat || {}), supportsDeveloperRole: false };
    }
    // 模型列表
    prov.models = config.models.filter(m => m.id.trim());

    this.updateCustomProvider(id, prov, previous, credential,
      apiKey && !prov.apiKey ? () => this.writeApiKey(id, apiKey, credential, prov) : undefined);

    new Notice(isZh
      ? `已添加自定义 provider “${config.providerId}”到 models.json。重启 Pimate 生效。`
      : `Custom provider "${config.providerId}" added to models.json. Restart Pimate to apply.`);

    this.display();

    // 联动重启 Pi 聊天视图客户端
    void this.restartPiTabsInViews().catch((e: unknown) => console.error("[pimate] restart failed", e));
    return true;
  }

  // 辅助渲染单个技能项目
  private createSkillSetting(containerEl: HTMLElement, skill: DiscoveredSkill, isZh: boolean): void {
    const homeDir = os.homedir();
    let displayPath = skill.filePath;

    if (displayPath.startsWith(homeDir)) {
      displayPath = "~" + displayPath.slice(homeDir.length);
    }

    const adapter = this.app.vault.adapter as any;
    const basePath = adapter.basePath || "";
    if (basePath && displayPath.startsWith(basePath)) {
      displayPath = "." + displayPath.slice(basePath.length);
    }

    const desc = `${skill.description || (isZh ? "无描述" : "No description")}\n(${displayPath})`;

    new Setting(containerEl)
      .setName(skill.name)
      .setDesc(desc)
      .addToggle(toggle => {
        toggle.setValue(!skill.disabled)
          .onChange(async (val) => {
            this.toggleSkill(skill.filePath, !val);
            new Notice(isZh ? `技能已${val ? "启用" : "禁用"}` : `Skill ${val ? "enabled" : "disabled"}`);
          });
      });
  }

  // ─── Device Code Login (OpenAI Codex) ────────────────────────────────
  //
  // Obsidian handles network transport. Only a completed, still-current login
  // writes the Pi-compatible credential, never an intermediate code.
  private async startOpenAICodexDeviceCodeLogin(expected: unknown, destination: unknown): Promise<void> {
    const isZh = this.plugin.settings.language === "zh";
    if (this.deviceLogin && !this.deviceLogin.signal.aborted) return;
    const modal = new OpenAICodexDeviceCodeModal(this.app);
    const controller = this.deviceLogin = new AbortController();
    modal.onCancelSignal = () => controller.abort();

    try {
      modal.open();
      // 1) Request user code
      modal.setProgress(
        isZh ? "正在请求 device code..." : "Requesting device code..."
      );
      const device = await this.requestOpenAICodexUserCode(controller.signal);
      if (controller.signal.aborted) return;
      modal.setDeviceCode({
        userCode: device.userCode,
        verificationUri: OPENAI_CODEX_VERIFICATION_URI,
        intervalSeconds: device.intervalSeconds,
        expiresInSeconds: OPENAI_CODEX_TIMEOUT_SECONDS,
      });

      // 2) Poll for authorization_code
      modal.setProgress(
        isZh ? "等待你在浏览器中完成授权..." : "Waiting for browser authorization..."
      );
      const { authorizationCode, codeVerifier } = await this.pollOpenAICodexDeviceAuth(
        device,
        controller.signal,
        (message) => modal.setProgress(message)
      );

      if (controller.signal.aborted) return;

      // 3) Exchange authorization code for tokens
      modal.setProgress(
        isZh ? "交换 access token..." : "Exchanging authorization code for tokens..."
      );
      const tokens = await this.exchangeOpenAICodexAuthorizationCode(
        authorizationCode,
        codeVerifier,
        controller.signal
      );

      if (controller.signal.aborted) return;

      // 4) Persist the exact OAuth shape expected by Pi/AuthStorage.
      this.writeOAuthCredentials(
        "openai-codex",
        createOpenAICodexOAuthCredentials(tokens),
        expected,
        destination
      );

      modal.closeWithSuccess();
      new Notice(
        isZh ? "OpenAI Codex 订阅登录成功！" : "OpenAI Codex subscription connected!"
      );

      // Refresh settings to show new "已配置" status
      this.display();

      // Restart Pi clients so the new token is used without touching AGY tabs
      try {
        await this.restartPiTabsInViews();
      } catch (err) {
        console.error(
          "[pimate] failed to restart client after OAuth login",
          err
        );
      }
    } catch (err) {
      const message = (err as Error)?.message || String(err);
      if (controller.signal.aborted) return;
      new Notice(
        isZh ? `登录失败：${message}` : `Login failed: ${message}`,
        8000
      );
      modal.closeWithError(message);
    } finally {
      if (this.deviceLogin === controller) this.deviceLogin = undefined;
    }
  }

  // requestUrl has no AbortSignal option. Stop waiting on cancel/unload and
  // discard late results. Do not propagate raw request or response details.
  private async requestCodexLogin(
    signal: AbortSignal,
    request: Parameters<typeof requestUrl>[0],
    timeoutMs = 30_000
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    if (signal.aborted) throw new Error("Login cancelled");
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: () => void;
    const interrupted = new Promise<never>((_, reject) => {
      cancel = () => reject(new Error("Login cancelled"));
      signal.addEventListener("abort", cancel, { once: true });
      timer = setTimeout(() => reject(new Error("Login request timed out")), timeoutMs);
    });
    try {
      const response = await Promise.race([requestUrl(request), interrupted]);
      if (signal.aborted) throw new Error("Login cancelled");
      let json: Record<string, unknown> = {};
      try {
        const body: unknown = response.json;
        if (body && typeof body === "object" && !Array.isArray(body)) json = body as Record<string, unknown>;
      } catch { /* Some pending responses have no JSON body. */ }
      return { status: response.status, json };
    } catch {
      throw new Error(signal.aborted ? "Login cancelled" : "OpenAI Codex login request failed or timed out");
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel!);
    }
  }

  private async requestOpenAICodexUserCode(
    signal: AbortSignal
  ): Promise<{
    deviceAuthId: string;
    userCode: string;
    intervalSeconds: number;
  }> {
    if (signal.aborted) throw new Error("Login cancelled");
    const response = await this.requestCodexLogin(signal, {
      url: OPENAI_CODEX_DEVICE_USER_CODE_URL,
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: OPENAI_CODEX_CLIENT_ID }),
      throw: false,
    });
    if (response.status < 200 || response.status >= 300) {
      if (response.status === 404) {
        throw new Error(
          "OpenAI Codex device code login is not enabled. Please try again later."
        );
      }
      throw new Error(
        `OpenAI Codex device code request failed (HTTP ${response.status})`
      );
    }
    const json = response.json as Record<string, unknown>;
    const deviceAuthId = json.device_auth_id as string | undefined;
    const userCode = json.user_code as string | undefined;
    const rawInterval = json.interval;
    const intervalSeconds =
      typeof rawInterval === "string"
        ? Number(rawInterval.trim())
        : (rawInterval as number);
    if (
      typeof deviceAuthId !== "string" || !deviceAuthId.trim() ||
      typeof userCode !== "string" || !userCode.trim() ||
      typeof intervalSeconds !== "number" ||
      !Number.isFinite(intervalSeconds) ||
      intervalSeconds < 0
    ) {
      throw new Error(
        "Invalid OpenAI Codex device code response"
      );
    }
    return { deviceAuthId, userCode, intervalSeconds };
  }

  private async pollOpenAICodexDeviceAuth(
    device: { deviceAuthId: string; userCode: string; intervalSeconds: number },
    signal: AbortSignal,
    onProgress: (message: string) => void
  ): Promise<{ authorizationCode: string; codeVerifier: string }> {
    const MINIMUM_INTERVAL_MS = 1000;
    const SLOW_DOWN_INCREMENT_MS = 5000;
    const deadline = Date.now() + OPENAI_CODEX_TIMEOUT_SECONDS * 1000;
    let intervalMs = Math.max(
      MINIMUM_INTERVAL_MS,
      Math.floor((device.intervalSeconds || 5) * 1000)
    );
    let attempt = 0;

    while (Date.now() < deadline) {
      if (signal.aborted) {
        throw new Error("Login cancelled");
      }

      attempt++;
      onProgress(
        `Polling… attempt ${attempt} (${Math.round((Date.now() - (deadline - OPENAI_CODEX_TIMEOUT_SECONDS * 1000)) / 1000)}s)`
      );

      let pollResult: {
        status: "complete" | "pending" | "slow_down" | "failed";
        value?: { authorizationCode: string; codeVerifier: string };
        message?: string;
      };

      try {
        const response = await this.requestCodexLogin(signal, {
          url: OPENAI_CODEX_DEVICE_TOKEN_URL,
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            device_auth_id: device.deviceAuthId,
            user_code: device.userCode,
          }),
          throw: false,
        }, Math.max(1, Math.min(30_000, deadline - Date.now())));

        if (response.status >= 200 && response.status < 300) {
          const json = response.json;
          const authorizationCode = json.authorization_code as
            | string
            | undefined;
          const codeVerifier = json.code_verifier as string | undefined;
          if (typeof authorizationCode !== "string" || !authorizationCode.trim() ||
              typeof codeVerifier !== "string" || !codeVerifier.trim()) {
            pollResult = {
              status: "failed",
              message: "Invalid OpenAI Codex device auth response",
            };
          } else {
            pollResult = {
              status: "complete",
              value: { authorizationCode, codeVerifier },
            };
          }
        } else if (response.status === 403 || response.status === 404) {
          // Auth server says: still pending (no body needed)
          pollResult = { status: "pending" };
        } else {
          const error = response.json.error;
          const errorCode = error && typeof error === "object" && "code" in error ? error.code : error;
          if (errorCode === "deviceauth_authorization_pending") {
            pollResult = { status: "pending" };
          } else if (errorCode === "slow_down") {
            pollResult = { status: "slow_down" };
          } else {
            pollResult = {
              status: "failed",
              message: `OpenAI Codex device auth failed (HTTP ${response.status})`,
            };
          }
        }
      } catch (err) {
        if (signal.aborted) throw new Error("Login cancelled");
        // Network blip — treat as pending and back off slightly
        pollResult = { status: "pending" };
        console.warn("[pimate] Device login poll unavailable. Retrying.");
      }

      if (pollResult.status === "complete") {
        return pollResult.value!;
      }
      if (pollResult.status === "failed") {
        throw new Error(pollResult.message || "Login failed");
      }
      if (pollResult.status === "slow_down") {
        // RFC 8628 section 3.5: extend interval by 5s, capped at MINIMUM_INTERVAL_MS
        intervalMs = Math.max(
          MINIMUM_INTERVAL_MS,
          intervalMs + SLOW_DOWN_INCREMENT_MS
        );
        onProgress(
          `Server asked us to slow down. Next poll in ${Math.round(intervalMs / 1000)}s.`
        );
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      await this.sleep(Math.min(intervalMs, remainingMs), signal);
    }
    throw new Error("OpenAI Codex device code timed out");
  }

  private async exchangeOpenAICodexAuthorizationCode(
    authorizationCode: string,
    codeVerifier: string,
    signal: AbortSignal
  ): Promise<OpenAICodexOAuthTokens> {
    if (signal.aborted) throw new Error("Login cancelled");
    const response = await this.requestCodexLogin(signal, {
      url: OPENAI_CODEX_TOKEN_URL,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: OPENAI_CODEX_CLIENT_ID,
        code: authorizationCode,
        code_verifier: codeVerifier,
        redirect_uri: OPENAI_CODEX_DEVICE_REDIRECT_URI,
      }).toString(),
      throw: false,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new Error(
        `OpenAI Codex token exchange failed (HTTP ${response.status})`
      );
    }
    const json = response.json as Record<string, unknown>;
    const access = json.access_token as string | undefined;
    const refresh = json.refresh_token as string | undefined;
    const expiresIn = json.expires_in as number | undefined;
    if (typeof access !== "string" || !access.trim() || typeof refresh !== "string" || !refresh.trim() ||
        typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      throw new Error("OpenAI Codex token exchange response has invalid or missing fields");
    }
    return {
      access,
      refresh,
      expires: Date.now() + expiresIn * 1000,
    };
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("Login cancelled"));
        return;
      }
      const t = window.setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        window.clearTimeout(t);
        reject(new Error("Login cancelled"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

// ─── 自定义 Provider 向导 ────────────────────────────────────────────────────

interface CustomProviderConfig {
  providerId: string;       // 如 "siliconflow"
  displayName?: string;     // 如 "硅基流动"（可选，仅提示用）
  baseUrl: string;          // 如 "https://api.siliconflow.cn/v1"
  apiType: string;          // openai-completions / anthropic-messages / ...
  apiKey: string;           // 可为空
  supportsDeveloperRole?: boolean;  // 默认 true；false 时添加 compat
  models: { id: string; name?: string; reasoning?: boolean }[];
}

class CustomProviderWizardModal extends Modal {
  private isZh: boolean;
  private onSubmit: (config: CustomProviderConfig) => boolean;

  // 表单字段
  private idInput!: HTMLInputElement;
  private nameInput!: HTMLInputElement;
  private baseUrlInput!: HTMLInputElement;
  private apiTypeSelect!: HTMLSelectElement;
  private apiKeyInput!: HTMLInputElement;
  private devRoleCheckbox!: HTMLInputElement;
  private modelsTextarea!: HTMLTextAreaElement;

  constructor(app: App, isZh: boolean, onSubmit: (config: CustomProviderConfig) => boolean) {
    super(app);
    this.isZh = isZh;
    this.onSubmit = onSubmit;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pi-agent-wizard-modal");
    this.titleEl.setText(this.isZh ? "添加自定义 Provider" : "Add Custom Provider");

    const t = (zh: string, en: string) => (this.isZh ? zh : en);

    // 说明
    contentEl.createEl("p", {
      text: t(
        "填写以下字段生成 ~/.pi/agent/models.json 配置。适用于硅基流动、火山引擎、OpenAI 兼容端点等 Pi 不内置的服务商。",
        "Fill in the fields below to generate ~/.pi/agent/models.json config. For providers Pi doesn't ship built-in (SiliconFlow, Volcengine, OpenAI-compatible endpoints, etc.)."
      ),
      cls: "setting-item-description"
    });

    // Provider ID
    this.addField(t("Provider ID", "Provider ID"), t("如 siliconflow（英文标识符）", "e.g. siliconflow"), "text", "siliconflow", el => this.idInput = el as HTMLInputElement);

    // 显示名（可选）
    this.addField(t("显示名（可选）", "Display name (optional)"), t("如 硅基流动", "e.g. SiliconFlow"), "text", "", el => this.nameInput = el as HTMLInputElement);

    // Base URL
    this.addField(t("Base URL", "Base URL"), t("如 https://api.siliconflow.cn/v1", "e.g. https://api.siliconflow.cn/v1"), "text", "https://api.siliconflow.cn/v1", el => this.baseUrlInput = el as HTMLInputElement);

    // API 协议
    const apiRow = contentEl.createDiv({ cls: "pi-agent-wizard-field" });
    apiRow.createEl("label", { text: t("API 协议", "API protocol"), cls: "pi-agent-wizard-label" });
    this.apiTypeSelect = apiRow.createEl("select", { cls: "dropdown pi-agent-wizard-select" });
    const apiTypes = [
      { id: "openai-completions", name: t("OpenAI Chat Completions（最常用）", "OpenAI Chat Completions (most common)") },
      { id: "anthropic-messages", name: t("Anthropic Messages", "Anthropic Messages") },
      { id: "openai-responses", name: "OpenAI Responses" },
      { id: "google-generative-ai", name: "Google Generative AI" },
    ];
    for (const at of apiTypes) this.apiTypeSelect.createEl("option", { value: at.id, text: at.name });
    this.apiTypeSelect.value = "openai-completions";
    apiRow.createEl("div", { text: t("大多数 OpenAI 兼容服务选第一项。", "Most OpenAI-compatible services use the first option."), cls: "setting-item-description" });

    // API Key
    this.addField(t("API Key", "API Key"), t("可留空，稍后在列表里填。", "Optional; can fill in later in the list."), "password", "", el => this.apiKeyInput = el as HTMLInputElement);

    // compat: supportsDeveloperRole
    const compatRow = contentEl.createDiv({ cls: "pi-agent-wizard-field" });
    this.devRoleCheckbox = compatRow.createEl("input", { type: "checkbox" });
    this.devRoleCheckbox.checked = true;
    compatRow.createEl("label", {
      text: t("支持 developer role", "Supports developer role"),
      cls: "pi-agent-wizard-label"
    });
    compatRow.createEl("div", {
      text: t(
        "若服务商不认 OpenAI 的 developer role（如硅基流动会报 400），取消勾选此项。默认勾选。",
        "Uncheck if the provider rejects OpenAI's developer role (e.g. SiliconFlow returns 400). Checked by default."
      ),
      cls: "setting-item-description"
    });

    // 模型列表
    const modelRow = contentEl.createDiv({ cls: "pi-agent-wizard-field" });
    modelRow.createEl("label", {
      text: t("模型列表（每行一个）", "Models (one per line)"),
      cls: "pi-agent-wizard-label"
    });
    this.modelsTextarea = modelRow.createEl("textarea", { cls: "pi-agent-wizard-textarea" });
    this.modelsTextarea.rows = 5;
    this.modelsTextarea.placeholder = t(
      "deepseek-ai/DeepSeek-V4-Flash\nzai-org/GLM-5.2 | GLM-5.2\ndeepseek-ai/DeepSeek-V4-Pro | DeepSeek V4 Pro | reasoning",
      "deepseek-ai/DeepSeek-V4-Flash\nzai-org/GLM-5.2 | GLM-5.2\ndeepseek-ai/DeepSeek-V4-Pro | DeepSeek V4 Pro | reasoning"
    );
    modelRow.createEl("div", {
      text: t(
        "格式：模型ID  或  模型ID | 显示名  或  模型ID | 显示名 | reasoning",
        "Format: model-id  or  model-id | display name  or  model-id | display name | reasoning"
      ),
      cls: "setting-item-description"
    });

    // 按钮
    const btnRow = contentEl.createDiv({ cls: "pi-agent-wizard-buttons" });
    const cancelBtn = btnRow.createEl("button", { text: t("取消", "Cancel") });
    cancelBtn.onclick = () => this.close();
    const submitBtn = btnRow.createEl("button", { text: t("生成配置", "Generate"), cls: "mod-cta" });
    submitBtn.onclick = () => this.handleSubmit();
  }

  private addField(
    label: string,
    placeholder: string,
    type: string,
    defaultValue: string,
    register: (el: HTMLInputElement) => void
  ): void {
    const row = this.contentEl.createDiv({ cls: "pi-agent-wizard-field" });
    row.createEl("label", { text: label, cls: "pi-agent-wizard-label" });
    const input = row.createEl("input", { type, cls: "text-input pi-agent-wizard-input" });
    input.placeholder = placeholder;
    input.value = defaultValue;
    register(input);
  }

  private handleSubmit(): void {
    const id = this.idInput.value.trim();
    const baseUrl = this.baseUrlInput.value.trim();
    const apiType = this.apiTypeSelect.value;
    const apiKey = this.apiKeyInput.value.trim();
    const supportsDeveloperRole = this.devRoleCheckbox.checked;
    const displayName = this.nameInput.value.trim();

    if (!id) {
      new Notice(this.isZh ? "Provider ID 不能为空" : "Provider ID is required");
      this.idInput.focus();
      return;
    }
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
      new Notice(this.isZh ? "Provider ID 只能含字母数字、下划线、连字符" : "Provider ID may only contain letters, digits, _ and -");
      this.idInput.focus();
      return;
    }
    if (!baseUrl) {
      new Notice(this.isZh ? "Base URL 不能为空" : "Base URL is required");
      this.baseUrlInput.focus();
      return;
    }

    // 解析模型列表
    const models: { id: string; name?: string; reasoning?: boolean }[] = [];
    const lines = this.modelsTextarea.value.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    for (const line of lines) {
      const parts = line.split("|").map(s => s.trim());
      const mid = parts[0];
      if (!mid) continue;
      const m: { id: string; name?: string; reasoning?: boolean } = { id: mid };
      if (parts[1]) m.name = parts[1];
      if (parts.includes("reasoning") || parts.includes("推理")) m.reasoning = true;
      models.push(m);
    }
    if (models.length === 0) {
      new Notice(this.isZh ? "至少需要一个模型" : "At least one model is required");
      this.modelsTextarea.focus();
      return;
    }

    try {
      if (this.onSubmit({
        providerId: id,
        displayName: displayName || undefined,
        baseUrl,
        apiType,
        apiKey,
        supportsDeveloperRole,
        models
      })) this.close();
    } catch (error) {
      new Notice(this.isZh ? "保存失败，请检查 models.json 后重试。" : "Save failed; check models.json and retry.");
      console.error("[pimate] custom provider save failed", error);
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}

class OpenAICodexDeviceCodeModal extends Modal {
  private statusEl!: HTMLElement;
  private codeEl!: HTMLElement;
  private linkEl!: HTMLElement;
  private openBtn!: HTMLButtonElement;
  private copyBtn!: HTMLButtonElement;
  private cancelBtn!: HTMLButtonElement;
  private instructionsEl!: HTMLElement;
  private state: "waiting" | "code" | "browser" | "success" | "error" | "cancelled" =
    "waiting";
  public onCancelSignal: (() => void) | null = null;

  constructor(app: App) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("pi-agent-device-code-modal");
    this.titleEl.setText("OpenAI Codex · Device Code");

    this.statusEl = contentEl.createDiv({ cls: "pi-agent-device-code-status" });
    this.statusEl.setText("Requesting device code…");

    this.codeEl = contentEl.createDiv({ cls: "pi-agent-device-code-code" });
    this.codeEl.setText("— — — —");
    this.codeEl.addClass("pi-agent-hidden");

    this.linkEl = contentEl.createEl("a", {
      cls: "pi-agent-device-code-link",
      text: "",
    });
    this.linkEl.setAttribute("target", "_blank");
    this.linkEl.setAttribute("rel", "noopener noreferrer");
    this.linkEl.addClass("pi-agent-hidden");

    this.instructionsEl = contentEl.createDiv({ cls: "pi-agent-device-code-instructions" });
    this.instructionsEl.addClass("pi-agent-hidden");

    const buttonRow = contentEl.createDiv({ cls: "pi-agent-device-code-buttons" });

    this.openBtn = buttonRow.createEl("button", {
      text: "Open verification page",
      cls: "mod-cta",
    });
    this.openBtn.addClass("pi-agent-hidden");
    this.openBtn.onclick = () => {
      if (!this.linkEl.getAttribute("href")) return;
      const url = this.linkEl.getAttribute("href") || "";
      void this.openExternal(url).catch((err: unknown) => {
        console.error("[pimate] open external failed", err);
      });
    };

    this.copyBtn = buttonRow.createEl("button", { text: "Copy code" });
    this.copyBtn.addClass("pi-agent-hidden");
    this.copyBtn.onclick = () => {
      const code = this.codeEl.textContent || "";
      if (!code || code === "— — — —") return;
      void navigator.clipboard.writeText(code).then(() => {
        this.copyBtn.setText("Copied ✓");
        window.setTimeout(() => this.copyBtn.setText("Copy code"), 1500);
      }).catch((err: unknown) => {
        console.error("[pimate] clipboard write failed", err);
      });
    };

    this.cancelBtn = buttonRow.createEl("button", { text: "Cancel" });
    this.cancelBtn.onclick = () => {
      this.cancel();
    };
  }

  onClose(): void {
    if (this.state !== "success" && this.state !== "error" && this.state !== "cancelled") {
      this.state = "cancelled";
      this.onCancelSignal?.();
    }
    this.contentEl.empty();
  }

  setDeviceCode(info: {
    userCode: string;
    verificationUri: string;
    intervalSeconds?: number;
    expiresInSeconds?: number;
  }): void {
    this.state = "code";
    this.statusEl.setText(
      "Open the verification page in your browser and enter the code below:"
    );
    this.codeEl.setText(info.userCode);
    this.codeEl.removeClass("pi-agent-hidden");

    this.linkEl.setText(info.verificationUri);
    this.linkEl.setAttribute("href", info.verificationUri);
    this.linkEl.removeClass("pi-agent-hidden");

    this.openBtn.removeClass("pi-agent-hidden");
    this.copyBtn.removeClass("pi-agent-hidden");

    const minutes = info.expiresInSeconds
      ? Math.round(info.expiresInSeconds / 60)
      : null;
    this.instructionsEl.setText(
      minutes
        ? `Code expires in about ${minutes} minute${minutes === 1 ? "" : "s"}.`
        : "Code expires after a few minutes — finish quickly."
    );
    this.instructionsEl.removeClass("pi-agent-hidden");
  }

  setBrowserAuthUrl(url: string, instructions?: string): void {
    this.state = "browser";
    this.statusEl.setText(
      instructions || "A browser-based login URL is available. Open it to continue:"
    );
    this.linkEl.setText(url);
    this.linkEl.setAttribute("href", url);
    this.linkEl.removeClass("pi-agent-hidden");
    this.openBtn.removeClass("pi-agent-hidden");
  }

  setProgress(message: string): void {
    if (this.state === "success" || this.state === "error" || this.state === "cancelled") {
      return;
    }
    this.statusEl.setText(message);
  }

  closeWithSuccess(): void {
    this.state = "success";
    this.statusEl.setText("✓ Connected. Loading credentials…");
    this.openBtn.addClass("pi-agent-hidden");
    this.copyBtn.addClass("pi-agent-hidden");
    this.cancelBtn.setText("Close");
  }

  closeWithError(message: string): void {
    this.state = "error";
    this.statusEl.setText(`✗ ${message || "Login failed"}`);
    this.openBtn.addClass("pi-agent-hidden");
    this.copyBtn.addClass("pi-agent-hidden");
    this.cancelBtn.setText("Close");
  }

  private cancel(): void {
    if (this.state === "success" || this.state === "error" || this.state === "cancelled") {
      this.close();
      return;
    }
    this.state = "cancelled";
    this.statusEl.setText("Cancelling…");
    this.openBtn.addClass("pi-agent-hidden");
    this.copyBtn.addClass("pi-agent-hidden");
    this.cancelBtn.setText("Close");
    this.onCancelSignal?.();
    this.close();
  }

  private async openExternal(url: string): Promise<void> {
    let opened = false;
    try {
      // electron.remote is deprecated; prefer Electron shell when available
      const electron = (window as any).require?.("electron");
      if (electron?.shell?.openExternal) {
        await electron.shell.openExternal(url);
        opened = true;
      }
    } catch (err) {
      console.warn("[pimate] electron shell.openExternal failed, fallback", err);
    }
    if (!opened) {
      try {
        const a = activeDocument.createElement("a");
        a.href = url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.click();
      } catch (err) {
        console.error("[pimate] fallback anchor click failed", err);
      }
    }
  }
}
