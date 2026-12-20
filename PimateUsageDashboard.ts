import type { AgyUsageSnapshot, AgyUsageTotals } from "./AgyUsageStore";
import type { DshPerFileMap } from "./DshUsageStore";
import { computeHitRate, isNewPiUsageRecord, type PiUsageRecord } from "./UsageAccounting";
import {
  calculateAgyCost,
  calculateReferenceFallbackCost,
  getAgyAccountingTotal,
} from "./AgyPricing";

export type DashboardEngineScope = "all" | "agy" | "pi" | "dsh";
export type DashboardHeatView = "daily" | "weekly" | "monthly" | "yearly" | "cum";

export const USD_TO_CNY = 6.72;

export interface DailyActivityRecord {
  date: string;
  total: number;
  input: number;
  output: number;
  cache: number;
  costUSD: number;
}

export interface ActivityDashboardDataset {
  engineScope: DashboardEngineScope;
  dailyMap: Record<string, DailyActivityRecord>;
  firstUseDate: string | null;
  grandTotalTokens: number;
  totalUncachedInput: number;
  totalCacheRead: number;
  totalOutput: number;
  totalCostUSD: number;
  todayTokens: number;
  todayCostUSD: number;
  monthTokens: number;
  monthCostUSD: number;
  monthActiveDays: number;
  yearTokens: number;
  yearCostUSD: number;
  yearActiveDays: number;
  totalActiveDays: number;
  totalSessions: number;
  cacheReadPct: number | null;
  hybridFallbackTokens: number;
}

export type PiPerFileMap = Record<
  string,
  {
    records: PiUsageRecord[];
    requestRecords?: Array<[number, string, string, string?]>;
  }
>;

export type AgyDeltaEntry = {
  snapshot: AgyUsageSnapshot;
  delta: AgyUsageTotals;
  baseline: boolean;
};

export type AgyRequestEntry = {
  conversationId: string;
  model: string;
  observedAt: number;
};

export function formatLocalYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function formatDotYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}.${m}.${day}`;
}

export function parseLocalYmd(ymd: string | null | undefined): Date | null {
  if (!ymd || typeof ymd !== "string") return null;
  const m = ymd.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export function addLocalDays(baseDate: Date, deltaDays: number): Date {
  const d = new Date(baseDate.getFullYear(), baseDate.getMonth(), baseDate.getDate());
  d.setDate(d.getDate() + deltaDays);
  return d;
}

export function formatDashTokens(n: number): string {
  const v = Number(n) || 0;
  if (v <= 0) return "0";
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return v.toLocaleString("en-US");
}

export function formatUsdWithCny(usd: number): string {
  const safeUsd = Number.isFinite(usd) && usd > 0 ? usd : 0;
  const cny = Number((safeUsd * USD_TO_CNY).toFixed(2));
  return `≈ $${safeUsd.toFixed(2)} (¥${cny.toFixed(2)})`;
}

export function getHeatLevel(tokens: number): 0 | 1 | 2 | 3 | 4 {
  if (!tokens || tokens <= 0) return 0;
  if (tokens < 30e6) return 1;
  if (tokens < 80e6) return 2;
  if (tokens < 150e6) return 3;
  return 4;
}

export interface TopDailyPeak {
  date: string;
  rank: 1 | 2 | 3;
  total: number;
}

export function computeTopDailyRanks(
  dateKeys: string[],
  dailyMap: Record<string, DailyActivityRecord>,
  limit = 3
): TopDailyPeak[] {
  const uniqueKeys = Array.from(new Set(dateKeys));
  const ranked = uniqueKeys
    .map((date) => ({ date, total: dailyMap[date]?.total || 0 }))
    .filter((item) => item.total > 0)
    .sort((a, b) => (b.total !== a.total ? b.total - a.total : b.date.localeCompare(a.date)))
    .slice(0, limit);
  return ranked.map((item, idx) => ({
    date: item.date,
    rank: (idx + 1) as 1 | 2 | 3,
    total: item.total,
  }));
}

function appendCrownBadge(parent: HTMLElement, rank: 1 | 2 | 3): void {
  const svgNs = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNs, "svg");
  svg.setAttribute("viewBox", "0 0 16 14");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("pimate-dash-crown", `is-rank-${rank}`);
  const path = document.createElementNS(svgNs, "path");
  path.setAttribute("d", "M1.5 11.5h13l1-7.5-4 3.2L8 2 4.5 7.2.5 4l1 7.5z");
  svg.appendChild(path);
  parent.appendChild(svg);
}

function formatRankLabel(rank: 1 | 2 | 3 | undefined, isZh: boolean): string {
  if (!rank) return "";
  const medals: Record<1 | 2 | 3, string> = { 1: "🥇", 2: "🥈", 3: "🥉" };
  return isZh ? `${medals[rank]} 第${rank}峰值 · ` : `${medals[rank]} #${rank} Peak · `;
}

export interface TimelineWindow {
  firstStr: string | null;
  firstDate: Date;
  today: Date;
  winStart: Date;
  winEnd: Date;
  totalDays: number;
  canPrev: boolean;
  canNext: boolean;
}

export function computeDashboardTimelineWindow(
  firstUseDate: string | null,
  todayInput: Date = new Date(),
  pageOffset = 0
): TimelineWindow {
  const today = new Date(todayInput.getFullYear(), todayInput.getMonth(), todayInput.getDate());
  const firstDate = parseLocalYmd(firstUseDate) || today;
  const totalDays = 52 * 7; // 364 days
  const elapsedDays = Math.max(0, Math.floor((today.getTime() - firstDate.getTime()) / 86_400_000)) + 1;

  let winStart: Date;
  let winEnd: Date;
  let canPrev = false;
  let canNext = false;

  if (elapsedDays <= totalDays) {
    winStart = new Date(firstDate.getFullYear(), firstDate.getMonth(), firstDate.getDate());
    winEnd = addLocalDays(winStart, totalDays - 1);
  } else {
    const latestStart = addLocalDays(today, -(totalDays - 1));
    const stepDays = 26 * 7; // 182 days
    let candidateStart = addLocalDays(latestStart, pageOffset * stepDays);
    if (candidateStart.getTime() <= firstDate.getTime()) {
      candidateStart = new Date(firstDate.getFullYear(), firstDate.getMonth(), firstDate.getDate());
    }
    winStart = candidateStart;
    winEnd = addLocalDays(winStart, totalDays - 1);
    canPrev = winStart.getTime() > firstDate.getTime();
    canNext = pageOffset < 0;
  }

  return {
    firstStr: firstUseDate,
    firstDate,
    today,
    winStart,
    winEnd,
    totalDays,
    canPrev,
    canNext,
  };
}

export function buildActivityDashboardDataset(params: {
  piPerFile: PiPerFileMap;
  agyDeltas: AgyDeltaEntry[];
  agyRequests: AgyRequestEntry[];
  dshPerFile?: DshPerFileMap;
  engineScope?: DashboardEngineScope;
  now?: Date;
}): ActivityDashboardDataset {
  const engineScope: DashboardEngineScope = params.engineScope || "all";
  const now = params.now || new Date();
  const todayStr = formatLocalYmd(now);
  const monthPrefix = todayStr.slice(0, 7);
  const yearPrefix = todayStr.slice(0, 4);

  const dailyMap: Record<string, DailyActivityRecord> = {};
  const ensureDay = (dateKey: string): DailyActivityRecord => {
    let rec = dailyMap[dateKey];
    if (!rec) {
      rec = { date: dateKey, total: 0, input: 0, output: 0, cache: 0, costUSD: 0 };
      dailyMap[dateKey] = rec;
    }
    return rec;
  };

  let grandTotalTokens = 0;
  let totalUncachedInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let totalCostUSD = 0;
  let hybridFallbackTokens = 0;
  let piSessions = 0;
  const agySessions = new Set<string>();

  if (engineScope === "all" || engineScope === "pi") {
    const seenUsage = new Set<string>();
    for (const fileEntry of Object.values(params.piPerFile || {})) {
      const records = fileEntry?.records || [];
      const reqs = fileEntry?.requestRecords || [];
      if (records.length > 0 || reqs.length > 0) {
        piSessions += 1;
      }
      for (const r of records) {
        if (!isNewPiUsageRecord(r, seenUsage)) continue;
        const ts = Number(r[0]) || 0;
        const model = String(r[2] || "unknown");
        const input = Math.max(0, Number(r[3]) || 0);
        const output = Math.max(0, Number(r[4]) || 0);
        const cacheRead = Math.max(0, Number(r[5]) || 0);
        const cacheWrite = Math.max(0, Number(r[6]) || 0);
        const uncachedInput = input + cacheWrite;
        const total = Math.max(0, Number(r[7]) || uncachedInput + output + cacheRead);
        let cost = Math.max(0, Number(r[8]) || 0);

        if (cost <= 0 && uncachedInput + cacheRead + output > 0) {
          const est = calculateAgyCost(
            model,
            { input: uncachedInput, output, thinking: 0, cacheRead, total },
            ts || now.getTime()
          );
          if (est !== null) {
            cost = est;
          } else {
            cost = calculateReferenceFallbackCost(
              { input: uncachedInput, output, cacheRead },
              ts || now.getTime()
            );
            hybridFallbackTokens += total;
          }
        }

        grandTotalTokens += total;
        totalUncachedInput += uncachedInput;
        totalCacheRead += cacheRead;
        totalOutput += output;
        totalCostUSD += cost;

        if (ts > 0) {
          const dKey = formatLocalYmd(new Date(ts));
          const rec = ensureDay(dKey);
          rec.total += total;
          rec.input += uncachedInput;
          rec.output += output;
          rec.cache += cacheRead;
          rec.costUSD += cost;
        }
      }
    }
  }

  if (engineScope === "all" || engineScope === "agy") {
    for (const { snapshot, delta, baseline } of params.agyDeltas || []) {
      const uncachedInput = Math.max(0, Number(delta.input) || 0);
      const cacheRead = Math.max(0, Number(delta.cacheRead) || 0);
      const output = Math.max(0, Number(delta.output) || 0);
      const total = getAgyAccountingTotal(delta);
      if (total <= 0 && uncachedInput <= 0 && output <= 0 && cacheRead <= 0) continue;

      let cost = calculateAgyCost(snapshot.model || "unknown", delta, snapshot.observedAt);
      if (cost === null) {
        cost = calculateReferenceFallbackCost(
          { input: uncachedInput, output, cacheRead },
          snapshot.observedAt
        );
        hybridFallbackTokens += total;
      }

      grandTotalTokens += total;
      totalUncachedInput += uncachedInput;
      totalCacheRead += cacheRead;
      totalOutput += output;
      totalCostUSD += cost;
      agySessions.add(snapshot.conversationId);

      // Baseline cumulative snapshots represent pre-existing AGY conversation history;
      // include them in all-time totals without attributing old history to a single day.
      if (!baseline && snapshot.observedAt > 0) {
        const dKey = formatLocalYmd(new Date(snapshot.observedAt));
        const rec = ensureDay(dKey);
        rec.total += total;
        rec.input += uncachedInput;
        rec.output += output;
        rec.cache += cacheRead;
        rec.costUSD += cost;
      }
    }

    for (const req of params.agyRequests || []) {
      if (req.conversationId) agySessions.add(req.conversationId);
    }
  }

  let dshSessions = 0;
  if (engineScope === "all" || engineScope === "dsh") {
    for (const fileEntry of Object.values(params.dshPerFile || {})) {
      const records = fileEntry?.records || [];
      const reqs = fileEntry?.requestRecords || [];
      if (!fileEntry?.isSubagent && (records.length > 0 || reqs.length > 0)) {
        dshSessions += 1;
      }
      for (const r of records) {
        const ts = Number(r[0]) || 0;
        const model = String(r[2] || "unknown");
        const input = Math.max(0, Number(r[3]) || 0);
        const output = Math.max(0, Number(r[4]) || 0);
        const cacheRead = Math.max(0, Number(r[6]) || 0);
        const cacheWrite = Math.max(0, Number(r[7]) || 0);
        const uncachedInput = input + cacheWrite;
        const total = Math.max(0, Number(r[8]) || uncachedInput + output + cacheRead);
        let cost = Number(r[9]);
        if (!Number.isFinite(cost) || cost < 0) {
          cost = calculateReferenceFallbackCost(
            { input: uncachedInput, output, cacheRead },
            ts || now.getTime()
          );
          hybridFallbackTokens += total;
        }
        if (total <= 0 && uncachedInput <= 0 && output <= 0 && cacheRead <= 0) continue;

        grandTotalTokens += total;
        totalUncachedInput += uncachedInput;
        totalCacheRead += cacheRead;
        totalOutput += output;
        totalCostUSD += cost;

        if (ts > 0) {
          const dKey = formatLocalYmd(new Date(ts));
          const rec = ensureDay(dKey);
          rec.total += total;
          rec.input += uncachedInput;
          rec.output += output;
          rec.cache += cacheRead;
          rec.costUSD += cost;
        }
      }
    }
  }

  const activeKeys = Object.keys(dailyMap)
    .filter((k) => dailyMap[k].total > 0)
    .sort();
  const firstUseDate = activeKeys.length > 0 ? activeKeys[0] : null;

  let todayTokens = 0;
  let todayCostUSD = 0;
  let monthTokens = 0;
  let monthCostUSD = 0;
  let monthActiveDays = 0;
  let yearTokens = 0;
  let yearCostUSD = 0;
  let yearActiveDays = 0;

  for (const k of activeKeys) {
    const rec = dailyMap[k];
    if (k === todayStr) {
      todayTokens += rec.total;
      todayCostUSD += rec.costUSD;
    }
    if (k.startsWith(monthPrefix) && k <= todayStr) {
      monthTokens += rec.total;
      monthCostUSD += rec.costUSD;
      monthActiveDays += 1;
    }
    if (k.startsWith(yearPrefix) && k <= todayStr) {
      yearTokens += rec.total;
      yearCostUSD += rec.costUSD;
      yearActiveDays += 1;
    }
  }

  // The dashboard's uncached input already includes cache writes.
  const hitRate = computeHitRate(totalUncachedInput, totalCacheRead);
  const cacheReadPct = hitRate === null ? null : Number((hitRate * 100).toFixed(1));

  return {
    engineScope,
    dailyMap,
    firstUseDate,
    grandTotalTokens,
    totalUncachedInput,
    totalCacheRead,
    totalOutput,
    totalCostUSD,
    todayTokens,
    todayCostUSD,
    monthTokens,
    monthCostUSD,
    monthActiveDays,
    yearTokens,
    yearCostUSD,
    yearActiveDays,
    totalActiveDays: activeKeys.length,
    totalSessions: piSessions + agySessions.size + dshSessions,
    cacheReadPct,
    hybridFallbackTokens,
  };
}

function formatDateLabel(ymd: string, isZh: boolean): string {
  const d = parseLocalYmd(ymd);
  if (!d) return ymd;
  if (!isZh) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

export function renderPimateUsageDashboard(
  container: HTMLElement,
  dataset: ActivityDashboardDataset,
  isZh: boolean
): () => void {
  container.empty();
  const root = container.createDiv("pimate-dash-root");

  // 1. Top 4 Stat Cards
  const cardsEl = root.createDiv("pimate-dash-cards");

  const makeCard = (opts: {
    label: string;
    tag: string;
    tagClass?: string;
    hint?: string;
    value: string;
    valueClass?: string;
    sub: string;
    cost: string;
  }) => {
    const card = cardsEl.createDiv("pimate-dash-card");
    const lblRow = card.createDiv("pimate-dash-card-lbl");
    lblRow.createSpan({ text: opts.label });
    lblRow.createSpan({ text: opts.tag, cls: `pimate-dash-tag ${opts.tagClass || ""}`.trim() });
    if (opts.hint) {
      card.createDiv({ text: opts.hint, cls: "pimate-dash-card-hint" });
    }
    card.createDiv({
      text: opts.value,
      cls: `pimate-dash-card-val ${opts.valueClass || ""}`.trim(),
    });
    card.createDiv({ text: opts.sub, cls: "pimate-dash-card-sub" });
    card.createDiv({ text: opts.cost, cls: "pimate-dash-card-cost" });
  };

  const avgTotalDayCost = dataset.totalCostUSD / Math.max(1, dataset.totalActiveDays);
  const avgMonthTokens = Math.round(dataset.monthTokens / Math.max(1, dataset.monthActiveDays));
  const avgMonthCost = dataset.monthCostUSD / Math.max(1, dataset.monthActiveDays);
  const avgYearCost = dataset.yearCostUSD / Math.max(1, dataset.yearActiveDays);

  makeCard({
    label: isZh ? "累计处理 Token" : "Total Tokens",
    tag: "Total",
    hint: isZh ? "含缓存读取" : "Incl. cache read",
    value: formatDashTokens(dataset.grandTotalTokens),
    valueClass: "is-total",
    sub: `${dataset.grandTotalTokens.toLocaleString("en-US")} Tokens`,
    cost: `${formatUsdWithCny(dataset.totalCostUSD)} · ${isZh ? "日均" : "avg"} $${avgTotalDayCost.toFixed(2)}`,
  });

  makeCard({
    label: isZh ? "今日使用" : "Today",
    tag: "Today",
    tagClass: "is-today",
    value: formatDashTokens(dataset.todayTokens),
    valueClass: "is-today",
    sub: isZh ? `${dataset.totalSessions} 会话实时累加` : `${dataset.totalSessions} sessions tracked`,
    cost: formatUsdWithCny(dataset.todayCostUSD),
  });

  makeCard({
    label: isZh ? "本月使用" : "This Month",
    tag: "Month",
    value: formatDashTokens(dataset.monthTokens),
    sub: isZh ? `日均约 ${formatDashTokens(avgMonthTokens)}` : `~${formatDashTokens(avgMonthTokens)} / active day`,
    cost: `${formatUsdWithCny(dataset.monthCostUSD)} · ${isZh ? "日均" : "avg"} $${avgMonthCost.toFixed(2)}`,
  });

  makeCard({
    label: isZh ? "年度使用" : "This Year",
    tag: "Year",
    value: formatDashTokens(dataset.yearTokens),
    sub: isZh ? `${dataset.yearActiveDays} 天活动记录` : `${dataset.yearActiveDays} active days`,
    cost: `${formatUsdWithCny(dataset.yearCostUSD)} · ${isZh ? "日均" : "avg"} $${avgYearCost.toFixed(2)}`,
  });

  // 2. Cache Read Breakdown Card
  const cacheBar = root.createDiv("pimate-dash-cachebar");
  const totalInputWithCache = dataset.totalUncachedInput + dataset.totalCacheRead;
  const cacheItems: Array<{ lbl: string; val: string; isRatio?: boolean }> = [
    { lbl: isZh ? "新输入未缓存" : "Uncached Input", val: formatDashTokens(dataset.totalUncachedInput) },
    { lbl: isZh ? "缓存读取" : "Cache Read", val: formatDashTokens(dataset.totalCacheRead) },
    { lbl: isZh ? "总输入含缓存" : "Total Input", val: formatDashTokens(totalInputWithCache) },
    { lbl: isZh ? "输出" : "Output", val: formatDashTokens(dataset.totalOutput) },
    {
      lbl: isZh ? "缓存读取占比" : "Cache Ratio",
      val: dataset.cacheReadPct !== null ? `${dataset.cacheReadPct.toFixed(1)}%` : "N/A",
      isRatio: true,
    },
  ];
  for (const item of cacheItems) {
    const it = cacheBar.createDiv(`pimate-dash-tcb-item${item.isRatio ? " is-ratio" : ""}`);
    it.createSpan({ text: item.lbl, cls: "pimate-dash-tcb-lbl" });
    it.createEl("strong", {
      text: item.val,
      cls: `pimate-dash-tcb-val${item.isRatio ? " is-ratio" : ""}`,
    });
  }
  const trackEl = cacheBar.createDiv("pimate-dash-tcb-track");
  const fillEl = trackEl.createDiv("pimate-dash-tcb-fill");
  const pctFill = dataset.cacheReadPct !== null ? Math.max(0, Math.min(100, dataset.cacheReadPct)) : 0;
  fillEl.setCssProps({ width: `${pctFill.toFixed(1)}%` });
  cacheBar.createDiv({
    cls: "pimate-dash-tcb-note",
    text:
      totalInputWithCache <= 0
        ? (isZh ? "当前来源总输入为 0，缓存读取占比不适用。" : "Total input is 0 for active source; cache ratio is N/A.")
        : (isZh ? "按当前来源总缓存读取 / 总输入（未命中缓存输入 + 缓存读取）加权计算。" : "Weighted by total cache read / total input (uncached + cache read)."),
  });

  // 3. Token Activity Heatmap & Sub-views Card
  const heatSec = root.createDiv("pimate-dash-heat-section");
  const heatHeader = heatSec.createDiv("pimate-dash-heat-header");
  const heatLeft = heatHeader.createDiv("pimate-dash-heat-left");
  heatLeft.createDiv({ text: isZh ? "Token 活动" : "Token Activity", cls: "pimate-dash-heat-title" });
  heatLeft.createSpan({
    cls: "pimate-dash-first-badge",
    text: dataset.firstUseDate
      ? (isZh ? `首次使用：${formatDateLabel(dataset.firstUseDate, true)}` : `First use: ${dataset.firstUseDate}`)
      : (isZh ? "首次使用：--" : "First use: --"),
  });

  const navWrap = heatLeft.createDiv("pimate-dash-win-nav");
  const prevBtn = navWrap.createEl("button", { text: "‹", cls: "pimate-dash-nav-btn" });
  const rangeSpan = navWrap.createSpan({ text: "--" });
  const nextBtn = navWrap.createEl("button", { text: "›", cls: "pimate-dash-nav-btn" });

  const tabsBar = heatHeader.createDiv("pimate-dash-heat-tabs");
  const viewTabs: Array<{ id: DashboardHeatView; label: string }> = [
    { id: "daily", label: isZh ? "每天" : "Daily" },
    { id: "weekly", label: isZh ? "每周" : "Weekly" },
    { id: "monthly", label: isZh ? "每月" : "Monthly" },
    { id: "yearly", label: isZh ? "今年" : "Year" },
    { id: "cum", label: isZh ? "累计总量" : "Cumulative" },
  ];

  let activeView: DashboardHeatView = "daily";
  let pageOffset = 0;
  let monthOffset = 0;
  let yearOffset = 0;

  const tabBtns = new Map<DashboardHeatView, HTMLButtonElement>();
  for (const vt of viewTabs) {
    const btn = tabsBar.createEl("button", {
      text: vt.label,
      cls: `pimate-dash-heat-tab${vt.id === activeView ? " is-active" : ""}`,
    });
    btn.onclick = () => {
      activeView = vt.id;
      for (const [id, b] of tabBtns.entries()) {
        b.toggleClass("is-active", id === activeView);
      }
      renderHeatBody();
    };
    tabBtns.set(vt.id, btn);
  }

  const scrollBox = heatSec.createDiv("pimate-dash-heat-scroll");
  const summaryBar = heatSec.createDiv("pimate-dash-summary-bar");
  heatSec.createDiv({
    cls: "pimate-dash-disclaimer",
    text: isZh
      ? "注：按逐轮真实记录入账；部分未匹配到精确价目表的历史/第三方调用按 Gemini 3.8 Flash 标准档估算。"
      : "Note: Aggregated from per-turn records; unpriced third-party or legacy entries fall back to Gemini 3.8 Flash standard rates.",
  });

  const footRow = heatSec.createDiv("pimate-dash-heat-foot");
  footRow.createSpan({ text: isZh ? "点击或悬浮格子查看当日详细 Token 构成" : "Hover or click a cell to inspect daily token breakdown" });
  const legendEl = footRow.createDiv("pimate-dash-legend");
  legendEl.createSpan({ text: isZh ? "少" : "Less" });
  const legendLabels = isZh
    ? ["0", "0 ~ 30M（3000万以下）", "30M ~ 80M（3000万~8000万）", "80M ~ 150M（8000万~1.5亿）", ">= 150M（1.5亿以上）"]
    : ["0", "0 - 30M", "30M - 80M", "80M - 150M", ">= 150M"];
  for (let lvl = 0; lvl <= 4; lvl++) {
    const label = legendLabels[lvl] ?? "";
    legendEl.createSpan({
      cls: `pimate-dash-swatch lvl-${lvl}`,
      attr: { title: label, "aria-label": label },
    });
  }
  legendEl.createSpan({ text: isZh ? "多" : "More" });

  // Floating tooltip popover
  const popover = document.body.createDiv("pimate-dash-popover pi-agent-hidden");
  const popDate = popover.createDiv("pimate-dash-pop-date");
  const popVal = popover.createDiv("pimate-dash-pop-val");
  const popDet = popover.createDiv("pimate-dash-pop-det");

  const hidePopover = () => {
    popover.addClass("pi-agent-hidden");
  };

  const showPopoverAt = (
    targetEl: HTMLElement,
    title: string,
    valText: string,
    detItems?: Array<{ val: string; label: string }>
  ) => {
    popDate.setText(title);
    popVal.setText(valText);
    popDet.empty();
    if (detItems && detItems.length > 0) {
      popDet.removeClass("pi-agent-hidden");
      for (const d of detItems) {
        const col = popDet.createDiv("pimate-dash-pop-col");
        col.createSpan({ text: d.val, cls: "pimate-dash-pop-dval" });
        col.createSpan({ text: d.label, cls: "pimate-dash-pop-dlbl" });
      }
    } else {
      popDet.addClass("pi-agent-hidden");
    }
    const r = targetEl.getBoundingClientRect();
    popover.removeClass("pi-agent-hidden");
    const pr = popover.getBoundingClientRect();
    const margin = 12;
    const popW = pr.width || 220;
    const popH = pr.height || 88;
    const maxLeft = Math.max(margin, window.innerWidth - popW - margin);
    const left = Math.max(margin, Math.min(r.left + r.width / 2 - popW / 2, maxLeft));
    let top = r.top - popH - 8;
    if (top < margin) {
      top = Math.min(r.bottom + 8, Math.max(margin, window.innerHeight - popH - margin));
    }
    popover.setCssProps({
      left: `${Math.round(left)}px`,
      top: `${Math.round(top)}px`,
    });
  };

  const renderSummaryBar = (dateKeys: string[], showTopPeaks = false) => {
    summaryBar.empty();
    const todayStr = formatLocalYmd(new Date());
    let sumTokens = 0;
    let sumCost = 0;
    let pastDays = 0;
    let activeDays = 0;
    for (const k of dateKeys) {
      if (k <= todayStr) pastDays += 1;
      const rec = dataset.dailyMap[k];
      if (rec && rec.total > 0) {
        sumTokens += rec.total;
        sumCost += rec.costUSD;
        activeDays += 1;
      }
    }
    const dailyAvg = sumCost / Math.max(1, pastDays);
    const activeAvg = activeDays > 0 ? sumCost / activeDays : 0;
    const items = [
      { lbl: isZh ? "区间合计:" : "Range total:", val: `${formatDashTokens(sumTokens)} Tokens` },
      { lbl: isZh ? "预估费用:" : "Est. cost:", val: formatUsdWithCny(sumCost) },
      { lbl: isZh ? "折合每天:" : "Per day:", val: `$${dailyAvg.toFixed(2)}` },
      {
        lbl: isZh ? "活跃日均:" : "Active avg:",
        val: `$${activeAvg.toFixed(2)} (${activeDays}${isZh ? "天" : "d"})`,
      },
    ];
    for (const it of items) {
      const box = summaryBar.createDiv("pimate-dash-sum-item");
      box.createSpan({ text: it.lbl, cls: "pimate-dash-sum-lbl" });
      box.createSpan({ text: it.val, cls: "pimate-dash-sum-val" });
    }
    if (showTopPeaks) {
      const topPeaks = computeTopDailyRanks(dateKeys, dataset.dailyMap, 3);
      if (topPeaks.length > 0) {
        const peaksRow = summaryBar.createDiv("pimate-dash-top-peaks");
        peaksRow.createSpan({ text: isZh ? "峰值 Top 3:" : "Top 3 Peaks:", cls: "pimate-dash-sum-lbl" });
        const medals: Record<1 | 2 | 3, string> = { 1: "🥇", 2: "🥈", 3: "🥉" };
        for (const p of topPeaks) {
          const rec = dataset.dailyMap[p.date];
          const chip = peaksRow.createSpan({
            text: `${medals[p.rank]} ${p.date.slice(5)} · ${formatDashTokens(p.total)}`,
            cls: `pimate-dash-peak-chip is-rank-${p.rank}`,
          });
          const popHandler = () => {
            const costStr = rec && rec.costUSD > 0 ? ` · ${formatUsdWithCny(rec.costUSD)}` : "";
            showPopoverAt(
              chip,
              `${formatRankLabel(p.rank, isZh)}${formatDateLabel(p.date, isZh)}`,
              `${formatDashTokens(p.total)} Tokens${costStr}`,
              rec
                ? [
                    { val: `Prompt: ${formatDashTokens(rec.input)}`, label: isZh ? "输入" : "Input" },
                    { val: `Output: ${formatDashTokens(rec.output)}`, label: isZh ? "输出" : "Output" },
                    { val: `Cache: ${formatDashTokens(rec.cache)}`, label: isZh ? "缓存" : "Cache" },
                  ]
                : undefined
            );
          };
          chip.onmouseenter = popHandler;
          chip.onmouseleave = hidePopover;
          chip.onclick = popHandler;
        }
      }
    }
  };

  const renderHeatBody = () => {
    hidePopover();
    scrollBox.empty();
    scrollBox.toggleClass("is-cum-active", activeView === "cum");
    const today = new Date();
    const win = computeDashboardTimelineWindow(dataset.firstUseDate, today, pageOffset);
    const todayStr = formatLocalYmd(win.today);
    const firstKey = win.firstStr || "";

    if (activeView === "monthly") {
      const target = new Date(win.today.getFullYear(), win.today.getMonth() + monthOffset, 1);
      const tYear = target.getFullYear();
      const tMonth = target.getMonth();
      const firstMonthKey = win.firstDate.getFullYear() * 12 + win.firstDate.getMonth();
      const targetMonthKey = tYear * 12 + tMonth;
      prevBtn.disabled = targetMonthKey <= firstMonthKey;
      nextBtn.disabled = monthOffset >= 0;
      rangeSpan.setText(isZh ? `${tYear}年${tMonth + 1}月` : `${tYear}-${String(tMonth + 1).padStart(2, "0")}`);

      const daysInMonth = new Date(tYear, tMonth + 1, 0).getDate();
      const monthGrid = scrollBox.createDiv("pimate-dash-month-grid");
      const keys: string[] = [];
      for (let d = 1; d <= daysInMonth; d++) {
        keys.push(formatLocalYmd(new Date(tYear, tMonth, d)));
      }
      const monthRankMap = new Map(computeTopDailyRanks(keys, dataset.dailyMap, 3).map((p) => [p.date, p.rank]));
      for (let d = 1; d <= daysInMonth; d++) {
        const dt = new Date(tYear, tMonth, d);
        const k = keys[d - 1];
        const isFuture = dt.getTime() > win.today.getTime();
        const isToday = k === todayStr;
        const rec = dataset.dailyMap[k];
        const tokens = rec ? rec.total : 0;
        const isUnactivated = !isFuture && tokens === 0 && Boolean(firstKey && k < firstKey);
        const lvl = getHeatLevel(tokens);
        const rank = monthRankMap.get(k);
        const cell = monthGrid.createDiv(
          `pimate-dash-month-cell lvl-${lvl}${isFuture ? " is-future" : ""}${isUnactivated ? " is-unactivated" : ""}${isToday ? " is-today" : ""}${rank ? ` is-top-${rank}` : ""}`
        );
        cell.createSpan({ text: String(d), cls: "pimate-dash-month-num" });
        if (rank) appendCrownBadge(cell, rank);
        const popHandler = () => {
          const costStr = rec && rec.costUSD > 0 ? ` · ${formatUsdWithCny(rec.costUSD)}` : "";
          showPopoverAt(
            cell,
            `${formatRankLabel(rank, isZh)}${formatDateLabel(k, isZh)}${isToday ? (isZh ? "（今天）" : " (Today)") : ""}`,
            tokens > 0 ? `${formatDashTokens(tokens)} Tokens${costStr}` : (isFuture ? (isZh ? "未来日期" : "Future") : "0 Tokens"),
            rec
              ? [
                  { val: `Prompt: ${formatDashTokens(rec.input)}`, label: isZh ? "输入" : "Input" },
                  { val: `Output: ${formatDashTokens(rec.output)}`, label: isZh ? "输出" : "Output" },
                  { val: `Cache: ${formatDashTokens(rec.cache)}`, label: isZh ? "缓存" : "Cache" },
                ]
              : undefined
          );
        };
        cell.onmouseenter = popHandler;
        cell.onmouseleave = hidePopover;
        cell.onclick = popHandler;
      }
      renderSummaryBar(keys, true);
      return;
    }

    if (activeView === "yearly") {
      const thisY = win.today.getFullYear();
      const thisM = win.today.getMonth();
      const tYear = thisY + yearOffset;
      prevBtn.disabled = tYear <= win.firstDate.getFullYear();
      nextBtn.disabled = yearOffset >= 0;
      rangeSpan.setText(tYear === thisY ? (isZh ? `${tYear}年（至今）` : `${tYear} YTD`) : `${tYear}`);

      const monthsData: Array<{ m: number; label: string; tokens: number; costUSD: number; isFuture: boolean; isCurrent: boolean }> = [];
      const allDates: string[] = [];
      let maxM = 0;
      const shortEn = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      for (let m = 0; m < 12; m++) {
        const dc = new Date(tYear, m + 1, 0).getDate();
        let mTok = 0;
        let mCost = 0;
        for (let d = 1; d <= dc; d++) {
          const k = formatLocalYmd(new Date(tYear, m, d));
          allDates.push(k);
          const rec = dataset.dailyMap[k];
          if (rec) {
            mTok += rec.total;
            mCost += rec.costUSD;
          }
        }
        const isFuture = tYear > thisY || (tYear === thisY && m > thisM);
        if (!isFuture && mTok > maxM) maxM = mTok;
        monthsData.push({
          m,
          label: isZh ? `${m + 1}月` : shortEn[m],
          tokens: mTok,
          costUSD: mCost,
          isFuture,
          isCurrent: tYear === thisY && m === thisM,
        });
      }

      const yearRow = scrollBox.createDiv("pimate-dash-year-row");
      let peakM = -1;
      let peakVal = 0;
      for (const item of monthsData) {
        if (!item.isFuture && item.tokens > peakVal) {
          peakVal = item.tokens;
          peakM = item.m;
        }
      }

      for (const item of monthsData) {
        const col = yearRow.createDiv(`pimate-dash-year-col${item.isFuture ? " is-future" : ""}`);
        const ratio = maxM > 0 && item.tokens > 0 ? Math.sqrt(item.tokens / maxM) : 0;
        const size = item.tokens > 0 ? Math.max(12, Math.round(12 + ratio * 42)) : 8;
        const lvl = item.tokens > 0 ? getHeatLevel(item.tokens / 10) || 1 : 0;
        const bubbleWrap = col.createDiv("pimate-dash-year-bubble-wrap");
        const bubble = bubbleWrap.createDiv(
          `pimate-dash-year-bubble lvl-${lvl}${item.m === peakM && peakVal > 0 ? " is-peak" : ""}${item.isCurrent ? " is-today" : ""}`
        );
        bubble.setCssProps({ width: `${size}px`, height: `${size}px` });
        if (item.m === peakM && peakVal > 0) {
          col.createSpan({ text: "Peak", cls: "pimate-dash-year-peak" });
        }
        col.createSpan({ text: item.label, cls: "pimate-dash-year-lbl" });
        const popHandler = () => {
          showPopoverAt(
            bubble,
            `${tYear} · ${item.label}`,
            item.tokens > 0
              ? `${formatDashTokens(item.tokens)} Tokens · ${formatUsdWithCny(item.costUSD)}`
              : "0 Tokens"
          );
        };
        col.onmouseenter = popHandler;
        col.onmouseleave = hidePopover;
        col.onclick = popHandler;
      }
      renderSummaryBar(allDates);
      return;
    }

    // Daily / Weekly / Cumulative share the 52-week timeline window
    prevBtn.disabled = !win.canPrev;
    nextBtn.disabled = !win.canNext;
    const activeEnd = activeView === "cum" && win.winEnd.getTime() > win.today.getTime() ? win.today : win.winEnd;
    rangeSpan.setText(`${formatDotYmd(win.winStart)} – ${formatDotYmd(activeEnd)}`);

    const windowDates: string[] = [];
    for (let i = 0; i < win.totalDays; i++) {
      windowDates.push(formatLocalYmd(addLocalDays(win.winStart, i)));
    }

    if (activeView === "weekly") {
      const weeklyBox = scrollBox.createDiv("pimate-dash-weekly-box");
      const weeks: Array<{ sDate: Date; eDate: Date; sum: number; cost: number; isFuture: boolean; keys: string[] }> = [];
      let maxW = 0;
      for (let c = 0; c < 52; c++) {
        let sum = 0;
        let cost = 0;
        const wKeys: string[] = [];
        const sDate = addLocalDays(win.winStart, c * 7);
        const eDate = addLocalDays(win.winStart, c * 7 + 6);
        for (let r = 0; r < 7; r++) {
          const k = formatLocalYmd(addLocalDays(win.winStart, c * 7 + r));
          wKeys.push(k);
          const rec = dataset.dailyMap[k];
          if (rec) {
            sum += rec.total;
            cost += rec.costUSD;
          }
        }
        const isFuture = sDate.getTime() > win.today.getTime() && sum === 0;
        if (!isFuture && sum > maxW) maxW = sum;
        weeks.push({ sDate, eDate, sum, cost, isFuture, keys: wKeys });
      }
      const chartH = 92;
      for (const frac of [0.33, 0.66, 1]) {
        const refVal = Math.round(maxW * frac);
        if (refVal > 0) {
          const line = weeklyBox.createDiv("pimate-dash-w-ref");
          line.setCssProps({ bottom: `${Math.round(4 + chartH * frac)}px` });
          line.createSpan({ text: formatDashTokens(refVal), cls: "pimate-dash-w-ref-lbl" });
        }
      }
      for (const w of weeks) {
        const col = weeklyBox.createDiv("pimate-dash-w-col");
        const fill = col.createDiv(`pimate-dash-w-fill${w.sum <= 0 || w.isFuture ? " is-empty" : ""}`);
        if (w.sum > 0 && !w.isFuture) {
          const h = Math.max(4, Math.round((w.sum / Math.max(1, maxW)) * chartH));
          fill.setCssProps({ height: `${h}px` });
        }
        const popHandler = () => {
          showPopoverAt(
            col,
            `${formatDotYmd(w.sDate)} – ${formatDotYmd(w.eDate)}`,
            w.sum > 0 ? `${formatDashTokens(w.sum)} Tokens · ${formatUsdWithCny(w.cost)}` : "0 Tokens"
          );
        };
        col.onmouseenter = popHandler;
        col.onmouseleave = hidePopover;
        col.onclick = popHandler;
      }
      renderSummaryBar(windowDates);
      return;
    }

    if (activeView === "cum") {
      const cumBox = scrollBox.createDiv("pimate-dash-cum-box");
      const activeEndKey = formatLocalYmd(activeEnd);
      const cumKeys = windowDates.filter((k) => k <= activeEndKey);
      let intervalTotal = 0;
      let intervalCost = 0;
      let activeDays = 0;
      const activeEntries: DailyActivityRecord[] = [];
      for (const k of cumKeys) {
        const rec = dataset.dailyMap[k];
        if (rec && rec.total > 0) {
          intervalTotal += rec.total;
          intervalCost += rec.costUSD;
          activeDays += 1;
          activeEntries.push(rec);
        }
      }
      const zeroDays = Math.max(0, cumKeys.length - activeDays);

      const head = cumBox.createDiv("pimate-dash-cum-head");
      const headLeft = head.createDiv("pimate-dash-cum-left");
      headLeft.createSpan({ text: `${formatDashTokens(intervalTotal)} Tokens`, cls: "pimate-dash-cum-big" });
      headLeft.createSpan({
        text: isZh
          ? `${cumKeys.length} 天窗口 · 活跃 ${activeDays} 天 / 零用量 ${zeroDays} 天`
          : `${cumKeys.length}d window · ${activeDays} active / ${zeroDays} idle`,
        cls: "pimate-dash-cum-meta",
      });
      head.createSpan({ text: formatUsdWithCny(intervalCost), cls: "pimate-dash-cum-cost" });

      // Log-scale ruler (100K .. 10B)
      const rulerCard = cumBox.createDiv("pimate-dash-cum-ruler");
      const rulerTop = rulerCard.createDiv("pimate-dash-cum-ruler-top");
      rulerTop.createSpan({ text: isZh ? "跨周期量级尺 (100K – 10B)" : "Log Scale Ruler (100K – 10B)" });
      rulerTop.createSpan({ text: `${formatDashTokens(intervalTotal)} Tokens`, cls: "pimate-dash-cum-ruler-badge" });
      const trackWrap = rulerCard.createDiv("pimate-dash-cum-track-wrap");
      trackWrap.createDiv("pimate-dash-cum-track");
      const ticks = [
        { val: 1e5, lbl: "100K" },
        { val: 1e6, lbl: "1M" },
        { val: 1e7, lbl: "10M" },
        { val: 1e8, lbl: "100M" },
        { val: 1e9, lbl: "1B" },
        { val: 1e10, lbl: "10B" },
      ];
      for (let i = 0; i < ticks.length; i++) {
        const pct = (i / (ticks.length - 1)) * 100;
        const tk = trackWrap.createDiv("pimate-dash-cum-tick");
        tk.setCssProps({ left: `${pct}%` });
        tk.createSpan({ text: ticks[i].lbl, cls: "pimate-dash-cum-tick-lbl" });
      }
      if (intervalTotal > 0) {
        const clampedLog = Math.max(5, Math.min(10, Math.log10(intervalTotal)));
        const markerPct = ((clampedLog - 5) / 5) * 100;
        const marker = trackWrap.createDiv("pimate-dash-cum-marker");
        marker.setCssProps({ left: `${markerPct.toFixed(1)}%` });
        marker.createDiv("pimate-dash-cum-tri");
      }

      // Top peak days
      if (activeEntries.length > 0) {
        const topPeaks = [...activeEntries].sort((a, b) => b.total - a.total).slice(0, 5);
        const chips = cumBox.createDiv("pimate-dash-cum-peaks");
        chips.createSpan({ text: isZh ? "峰值日:" : "Peaks:", cls: "pimate-dash-cum-peak-lbl" });
        for (const p of topPeaks) {
          chips.createSpan({
            text: `${p.date.slice(5)} · ${formatDashTokens(p.total)}`,
            cls: "pimate-dash-cum-chip",
          });
        }
      }

      renderSummaryBar(cumKeys);
      return;
    }

    // Default: Daily 52x7 Heatmap
    const dailyRankMap = new Map(computeTopDailyRanks(windowDates, dataset.dailyMap, 3).map((p) => [p.date, p.rank]));
    const colsBox = scrollBox.createDiv("pimate-dash-grid-cols");
    const monthsBox = scrollBox.createDiv("pimate-dash-months");
    const monthMarkers: Array<{ month: number; colIdx: number }> = [];
    let lastM = -1;
    let lastCol = -10;

    for (let c = 0; c < 52; c++) {
      const col = colsBox.createDiv("pimate-dash-week-col");
      const firstInCol = addLocalDays(win.winStart, c * 7);
      const mNum = firstInCol.getMonth() + 1;
      if (mNum !== lastM) {
        if (c - lastCol >= 3 && 52 - c >= 2) {
          monthMarkers.push({ month: mNum, colIdx: c });
          lastCol = c;
        }
        lastM = mNum;
      }

      for (let r = 0; r < 7; r++) {
        const d = addLocalDays(win.winStart, c * 7 + r);
        const k = formatLocalYmd(d);
        const isFuture = d.getTime() > win.today.getTime();
        const isToday = k === todayStr;
        const rec = dataset.dailyMap[k];
        const tokens = rec ? rec.total : 0;
        const isUnactivated = !isFuture && tokens === 0 && Boolean(firstKey && k < firstKey);
        const lvl = getHeatLevel(tokens);
        const rank = dailyRankMap.get(k);
        const cell = col.createDiv(
          `pimate-dash-cell lvl-${lvl}${isFuture ? " is-future" : ""}${isUnactivated ? " is-unactivated" : ""}${isToday ? " is-today" : ""}${rank ? ` is-top-${rank}` : ""}`
        );
        if (rank) appendCrownBadge(cell, rank);
        const popHandler = () => {
          const costStr = rec && rec.costUSD > 0 ? ` · ${formatUsdWithCny(rec.costUSD)}` : "";
          showPopoverAt(
            cell,
            `${formatRankLabel(rank, isZh)}${formatDateLabel(k, isZh)}${isToday ? (isZh ? "（今天）" : " (Today)") : ""}`,
            tokens > 0
              ? `${formatDashTokens(tokens)} Tokens${costStr}`
              : (isFuture ? (isZh ? "未来日期" : "Future") : (isUnactivated ? (isZh ? "尚未启用" : "Before first use") : "0 Tokens")),
            rec
              ? [
                  { val: `Prompt: ${formatDashTokens(rec.input)}`, label: isZh ? "输入" : "Input" },
                  { val: `Output: ${formatDashTokens(rec.output)}`, label: isZh ? "输出" : "Output" },
                  { val: `Cache: ${formatDashTokens(rec.cache)}`, label: isZh ? "缓存" : "Cache" },
                ]
              : undefined
          );
        };
        cell.onmouseenter = popHandler;
        cell.onmouseleave = hidePopover;
        cell.onclick = popHandler;
      }
    }

    const shortMonthsEn = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    for (const mm of monthMarkers) {
      const lbl = monthsBox.createSpan({
        text: isZh ? `${mm.month}月` : (shortMonthsEn[mm.month - 1] || String(mm.month)),
        cls: "pimate-dash-month-item",
      });
      lbl.setCssProps({ left: `${mm.colIdx * 15}px` });
    }

    renderSummaryBar(windowDates, true);
  };

  prevBtn.onclick = () => {
    if (activeView === "monthly") monthOffset -= 1;
    else if (activeView === "yearly") yearOffset -= 1;
    else pageOffset -= 1;
    renderHeatBody();
  };
  nextBtn.onclick = () => {
    if (activeView === "monthly" && monthOffset < 0) monthOffset += 1;
    else if (activeView === "yearly" && yearOffset < 0) yearOffset += 1;
    else if (pageOffset < 0) pageOffset += 1;
    renderHeatBody();
  };

  renderHeatBody();

  return () => {
    popover.remove();
  };
}
