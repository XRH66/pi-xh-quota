// starter-slice1/extensions/xh-quota/providers.ts
// 订阅用量：各服务的查询地址、请求头与返回解析（纯函数，不依赖 Pi，便于测试）。
//
// 接口与字段参照两个成熟的 Pi 扩展核对（只取接口事实，代码为本项目自写）：
//   - mtrojnar/pi-usage（MIT）：Claude、ChatGPT（Codex）、Kimi、GLM 的地址与字段；
//   - patrick-lindemann/pi-extensions packages/usage：Copilot、Google AI Ultra 的地址与字段。
// 所有查询只发往下面写死的官方地址；密钥只出现在请求头里，不进任何结果、日志或错误文字。

import * as fs from "node:fs";

/** 一档用量。id 为 rolling / weekly / monthly 时界面用默认名称，其他 id 必须带 label。 */
export interface UsageWindow {
  id: string;
  label?: string;
  short?: string;
  /** 已用百分比，0–100。 */
  percent: number;
  /** 重置时刻（毫秒时间戳），不知道时为 null。 */
  resetsAt: number | null;
  /** 这一档已用完、调用会被拒。 */
  limited: boolean;
}

export interface ParsedUsage {
  windows: UsageWindow[];
  plan?: string;
  note?: string;
}

export type ProviderResult =
  /** stale：最近一次查询失败，这里还是 fetchedAt 时查到的用量；at 是失败的时刻。 */
  | { ok: true; fetchedAt: number; windows: UsageWindow[]; plan?: string; note?: string; stale?: { at: number; error: string } }
  | { ok: false; fetchedAt: number; error: string; blocked?: boolean };

/** Pi 存的凭据里本扩展会看的字段（不含 access 之外的其他秘密）。 */
export interface StoredCredentialInfo {
  type: "oauth" | "api_key" | string;
  /** GitHub Copilot：这里存的是 GitHub 原始令牌（不会被轮换）。 */
  refresh?: string;
  accountId?: string;
}

/** Pi 请求时的凭据：access token / API key，以及服务附加的请求头。 */
export interface RequestAuth {
  token: string;
  headers?: Record<string, string>;
}

export interface ProviderRequest {
  url: string;
  headers: Record<string, string>;
}

export interface ProviderSpec {
  id: string;
  name: string;
  /** 只有用订阅账号登录（oauth）时才查；按量付费的 API Key 不查。 */
  oauthOnly: boolean;
  /** 令牌来源：Pi 请求时的凭据（会由 Pi 负责刷新），或 Pi 存的 GitHub 原始令牌。 */
  tokenFrom: "request-auth" | "stored-refresh";
  buildRequest(token: string, stored: StoredCredentialInfo | undefined, auth: RequestAuth | undefined): ProviderRequest | null;
  parse(body: unknown, now: number): ParsedUsage | null;
}

// ---------------------------------------------------------------------------
// 通用小工具

export function rec(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** 数字或数字字符串 → 有限数字。 */
export function num(value: unknown): number | undefined {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

export function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

/** ISO 时间字符串 / 秒 / 毫秒 → 毫秒时间戳。 */
export function toMs(value: unknown): number | null {
  if (typeof value === "string" && value.trim() !== "" && !/^\d+(\.\d+)?$/.test(value.trim())) {
    const t = Date.parse(value);
    return Number.isNaN(t) ? null : t;
  }
  const n = num(value);
  if (n === undefined || n <= 0) return null;
  // 小于 1e12 的当作秒（2001 年以后的毫秒都大于 1e12）。
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n);
}

/** 截断并去掉控制字符，防止接口返回的文字过长或夹带怪字符。 */
export function cleanText(value: unknown, max = 32): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max);
  return text === "" ? undefined : text;
}

/** 套餐名：下划线换空格、首字母大写，如 individual_pro → Individual pro。 */
function capitalize(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const spaced = text.replace(/_+/g, " ").trim();
  return spaced === "" ? undefined : spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** 按窗口时长归档：≤1 天为 rolling，≤8 天为 weekly，再长为 monthly。 */
export function classifyMinutes(minutes: number): "rolling" | "weekly" | "monthly" {
  if (minutes <= 1440) return "rolling";
  if (minutes <= 11520) return "weekly";
  return "monthly";
}

function window(id: string, percent: number, resetsAt: number | null, extra: Partial<UsageWindow> = {}): UsageWindow {
  const p = clampPercent(percent);
  return { id, percent: p, resetsAt, limited: p >= 100, ...extra };
}

/** JWT 载荷（不校验签名，只读声明）。 */
export function jwtPayload(token: string): Record<string, unknown> | undefined {
  const part = token.split(".")[1];
  if (part === undefined) return undefined;
  try {
    return rec(JSON.parse(Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")));
  } catch {
    return undefined;
  }
}

function headerValue(headers: Record<string, string> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) if (key.toLowerCase() === lower && typeof value === "string" && value.trim() !== "") return value.trim();
  return undefined;
}

// ---------------------------------------------------------------------------
// Claude（Pro / Max）：GET https://api.anthropic.com/api/oauth/usage
// 返回 five_hour / seven_day（及 Max 的 seven_day_opus / seven_day_sonnet），utilization 为 0–100，resets_at 为 ISO 时间。

export const ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

export function parseAnthropicUsage(body: unknown): ParsedUsage | null {
  const data = rec(body);
  if (!data) return null;
  const windows: UsageWindow[] = [];
  const pick = (key: string, id: string, extra: Partial<UsageWindow> = {}): void => {
    const w = rec(data[key]);
    const used = num(w?.utilization);
    if (w === undefined || used === undefined) return;
    windows.push(window(id, used, toMs(w.resets_at), extra));
  };
  pick("five_hour", "rolling");
  pick("seven_day", "weekly");
  pick("seven_day_opus", "weekly-opus", { label: "本周 Opus", short: "Opus" });
  pick("seven_day_sonnet", "weekly-sonnet", { label: "本周 Sonnet", short: "Sonnet" });
  return windows.length > 0 ? { windows } : null;
}

// ---------------------------------------------------------------------------
// ChatGPT（Plus / Pro，Codex 登录）：GET https://chatgpt.com/backend-api/wham/usage
// rate_limit.primary_window / secondary_window：used_percent、limit_window_seconds、reset_at（秒）或 reset_after_seconds。
// 有的套餐只给一档周额度且放在 primary_window，所以按 limit_window_seconds 判断是哪一档，不按先后。

export const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

export function codexAccountId(token: string, stored: StoredCredentialInfo | undefined, auth: RequestAuth | undefined): string | undefined {
  const fromHeader = headerValue(auth?.headers, "chatgpt-account-id");
  if (fromHeader) return fromHeader;
  const claims = rec(jwtPayload(token)?.["https://api.openai.com/auth"]);
  const fromJwt = cleanText(claims?.chatgpt_account_id, 128);
  if (fromJwt) return fromJwt;
  return cleanText(stored?.accountId, 128);
}

export function parseCodexUsage(body: unknown, now: number): ParsedUsage | null {
  const data = rec(body);
  const limit = rec(data?.rate_limit);
  if (!limit) return null;
  const windows: UsageWindow[] = [];
  const seen = new Set<string>();
  for (const key of ["primary_window", "secondary_window"]) {
    const w = rec(limit[key]);
    const used = num(w?.used_percent);
    if (w === undefined || used === undefined) continue;
    const seconds = num(w.limit_window_seconds);
    const minutes = seconds !== undefined && seconds > 0 ? seconds / 60 : key === "primary_window" ? 300 : 10080;
    const id = classifyMinutes(minutes);
    if (seen.has(id)) continue;
    seen.add(id);
    const resetAt = toMs(w.reset_at);
    const after = num(w.reset_after_seconds);
    const resetsAt = resetAt ?? (after !== undefined && after > 0 ? now + after * 1000 : null);
    const extra: Partial<UsageWindow> = {};
    if (id === "rolling" && Math.round(minutes) !== 300) {
      const hours = Math.round(minutes / 60);
      extra.label = hours + " 小时";
      extra.short = hours + "h";
    }
    windows.push(window(id, used, resetsAt, extra));
  }
  if (windows.length === 0) return null;
  // 接口说已触限但没有哪档到 100%：把用得最多的那档标为已用完。
  if (limit.limit_reached === true && !windows.some((w) => w.limited)) {
    windows.reduce((a, b) => (b.percent > a.percent ? b : a)).limited = true;
  }
  const order = { rolling: 0, weekly: 1, monthly: 2 } as Record<string, number>;
  windows.sort((a, b) => (order[a.id] ?? 9) - (order[b.id] ?? 9));
  return { windows, plan: capitalize(cleanText(data?.plan_type)) };
}

// ---------------------------------------------------------------------------
// GitHub Copilot：GET https://api.github.com/copilot_internal/user，Authorization: token <GitHub 原始令牌>
// quota_snapshots.{premium_interactions, chat, completions}：entitlement、remaining、percent_remaining、unlimited；
// 重置日期 quota_reset_date_utc 或 quota_reset_date。

export const COPILOT_USAGE_URL = "https://api.github.com/copilot_internal/user";

const COPILOT_QUOTAS: { key: string; id: string; label: string; short: string }[] = [
  { key: "premium_interactions", id: "monthly", label: "本月高级请求", short: "高级" },
  { key: "chat", id: "monthly-chat", label: "本月对话", short: "对话" },
  { key: "completions", id: "monthly-completions", label: "本月补全", short: "补全" },
];

export function parseCopilotUsage(body: unknown): ParsedUsage | null {
  const data = rec(body);
  const snapshots = rec(data?.quota_snapshots);
  if (!data || !snapshots) return null;
  const resetsAt = toMs(data.quota_reset_date_utc) ?? toMs(data.quota_reset_date);
  const windows: UsageWindow[] = [];
  let unlimited = 0;
  for (const spec of COPILOT_QUOTAS) {
    const q = rec(snapshots[spec.key]);
    if (!q) continue;
    if (q.unlimited === true) {
      unlimited += 1;
      continue;
    }
    const entitlement = num(q.entitlement);
    const remaining = num(q.remaining);
    const percentRemaining = num(q.percent_remaining);
    let used: number | undefined;
    if (entitlement !== undefined && entitlement > 0 && remaining !== undefined) used = ((entitlement - remaining) / entitlement) * 100;
    else if (percentRemaining !== undefined) used = 100 - percentRemaining;
    if (used === undefined) continue;
    windows.push(window(spec.id, used, resetsAt, { label: spec.label, short: spec.short }));
  }
  const plan = capitalize(cleanText(data.copilot_plan));
  if (windows.length === 0) return unlimited > 0 ? { windows: [], plan, note: "额度不限" } : null;
  return { windows, plan };
}

// ---------------------------------------------------------------------------
// Google AI Ultra：GET https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota
// remainingPercentage（剩余百分比）、resetTime（ISO）。只有一档月度总额度。

export const GOOGLE_AI_ULTRA_USAGE_URL = "https://generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota";

export function parseGoogleAiUltraUsage(body: unknown): ParsedUsage | null {
  const data = rec(body);
  if (!data) return null;
  const remaining = num(data.remainingPercentage);
  // 返回 {} 时不编造 0% 或 100%。
  if (remaining === undefined) return { windows: [], note: "暂无用量数据" };
  return { windows: [window("monthly", 100 - remaining, toMs(data.resetTime))], plan: "AI Ultra" };
}

// ---------------------------------------------------------------------------
// Kimi Code：GET https://api.kimi.com/coding/v1/usages
// usage（顶层，按周）与 limits[].{window:{duration,timeUnit}, detail:{limit,used,remaining,resetTime}}，数字多为字符串。

export const KIMI_USAGE_URL = "https://api.kimi.com/coding/v1/usages";

const KIMI_UNIT_MINUTES: Record<string, number> = {
  TIME_UNIT_MINUTE: 1,
  TIME_UNIT_HOUR: 60,
  TIME_UNIT_DAY: 1440,
  TIME_UNIT_WEEK: 10080,
  TIME_UNIT_MONTH: 43200,
};

function kimiDetail(value: unknown): { percent: number; resetsAt: number | null } | undefined {
  const d = rec(value);
  const limit = num(d?.limit);
  if (!d || limit === undefined || limit <= 0) return undefined;
  const used = num(d.used);
  const remaining = num(d.remaining);
  const percent = used !== undefined ? (used / limit) * 100 : remaining !== undefined ? 100 - (remaining / limit) * 100 : undefined;
  if (percent === undefined) return undefined;
  return { percent, resetsAt: toMs(d.resetTime) };
}

export function parseKimiUsage(body: unknown): ParsedUsage | null {
  const data = rec(body);
  if (!data) return null;
  const byId = new Map<string, UsageWindow>();
  for (const entry of Array.isArray(data.limits) ? data.limits : []) {
    const e = rec(entry);
    const w = rec(e?.window);
    const duration = num(w?.duration);
    const unit = typeof w?.timeUnit === "string" ? KIMI_UNIT_MINUTES[w.timeUnit] : undefined;
    const detail = kimiDetail(e?.detail);
    if (duration === undefined || duration <= 0 || unit === undefined || detail === undefined) continue;
    const id = classifyMinutes(duration * unit);
    if (!byId.has(id)) byId.set(id, window(id, detail.percent, detail.resetsAt));
  }
  const top = kimiDetail(data.usage);
  if (top !== undefined && !byId.has("weekly")) byId.set("weekly", window("weekly", top.percent, top.resetsAt));
  const windows = ["rolling", "weekly", "monthly"].map((id) => byId.get(id)).filter((w): w is UsageWindow => w !== undefined);
  return windows.length > 0 ? { windows } : null;
}

// ---------------------------------------------------------------------------
// GLM Coding Plan（Z.AI 国际 / 智谱国内）：GET .../api/monitor/usage/quota/limit，Authorization 直接放密钥（不加 Bearer）。
// data.limits[] 里 type 为 TOKENS_LIMIT 的项带 percentage 与 nextResetTime（毫秒）；
// 顺序不固定，按重置时间先后：先到的是 5 小时，后到的是每周。data.level 为套餐档位。

export const ZAI_USAGE_URL = "https://api.z.ai/api/monitor/usage/quota/limit";
export const BIGMODEL_USAGE_URL = "https://open.bigmodel.cn/api/monitor/usage/quota/limit";

export function parseZaiUsage(body: unknown): ParsedUsage | null {
  const data = rec(rec(body)?.data);
  if (!data) return null;
  const entries = (Array.isArray(data.limits) ? data.limits : [])
    .map(rec)
    .filter((e): e is Record<string, unknown> => e?.type === "TOKENS_LIMIT")
    .map((e) => ({ percent: num(e.percentage), resetsAt: toMs(e.nextResetTime) }))
    .filter((e): e is { percent: number; resetsAt: number | null } => e.percent !== undefined)
    .sort((a, b) => (a.resetsAt ?? 0) - (b.resetsAt ?? 0));
  const plan = capitalize(cleanText(data.level));
  if (entries.length === 0) return null;
  const windows = [window("rolling", entries[0].percent, entries[0].resetsAt)];
  if (entries[1] !== undefined) windows.push(window("weekly", entries[1].percent, entries[1].resetsAt));
  return { windows, plan };
}

// ---------------------------------------------------------------------------
// 服务表

const bearer = (token: string, extra: Record<string, string> = {}): Record<string, string> => ({ Authorization: "Bearer " + token, Accept: "application/json", ...extra });

export const PROVIDERS: ProviderSpec[] = [
  {
    id: "anthropic",
    name: "Claude",
    oauthOnly: true,
    tokenFrom: "request-auth",
    buildRequest: (token) => ({ url: ANTHROPIC_USAGE_URL, headers: bearer(token, { "anthropic-beta": "oauth-2025-04-20", "anthropic-version": "2023-06-01" }) }),
    parse: (body) => parseAnthropicUsage(body),
  },
  {
    id: "openai-codex",
    name: "ChatGPT",
    oauthOnly: true,
    tokenFrom: "request-auth",
    buildRequest: (token, stored, auth) => {
      const accountId = codexAccountId(token, stored, auth);
      return accountId === undefined ? null : { url: CODEX_USAGE_URL, headers: bearer(token, { "ChatGPT-Account-Id": accountId }) };
    },
    parse: (body, now) => parseCodexUsage(body, now),
  },
  {
    id: "github-copilot",
    name: "GitHub Copilot",
    oauthOnly: true,
    tokenFrom: "stored-refresh",
    buildRequest: (token) => ({ url: COPILOT_USAGE_URL, headers: { Authorization: "token " + token, Accept: "application/json", "User-Agent": "x-harness-quota" } }),
    parse: (body) => parseCopilotUsage(body),
  },
  {
    id: "google-ai-ultra",
    name: "Google AI Ultra",
    oauthOnly: true,
    tokenFrom: "request-auth",
    buildRequest: (token) => ({ url: GOOGLE_AI_ULTRA_USAGE_URL, headers: bearer(token) }),
    parse: (body) => parseGoogleAiUltraUsage(body),
  },
  {
    id: "kimi-coding",
    name: "Kimi Code",
    oauthOnly: false,
    tokenFrom: "request-auth",
    buildRequest: (token) => ({ url: KIMI_USAGE_URL, headers: bearer(token) }),
    parse: (body) => parseKimiUsage(body),
  },
  {
    id: "zai",
    name: "GLM（Z.AI）",
    oauthOnly: false,
    tokenFrom: "request-auth",
    buildRequest: (token) => ({ url: ZAI_USAGE_URL, headers: { Authorization: token, Accept: "application/json" } }),
    parse: (body) => parseZaiUsage(body),
  },
  {
    id: "zai-coding-cn",
    name: "GLM（智谱）",
    oauthOnly: false,
    tokenFrom: "request-auth",
    buildRequest: (token) => ({ url: BIGMODEL_USAGE_URL, headers: { Authorization: token, Accept: "application/json" } }),
    parse: (body) => parseZaiUsage(body),
  },
];

/** 一个 models.json 服务条目声明的地址（顶层 baseUrl 与 models[].baseUrl，小写）。 */
function baseUrlsOf(modelEntry: unknown): string[] {
  const entry = rec(modelEntry);
  if (!entry) return [];
  const urls: string[] = [];
  if (typeof entry.baseUrl === "string" && entry.baseUrl.trim() !== "") urls.push(entry.baseUrl.trim().toLowerCase());
  if (Array.isArray(entry.models)) {
    for (const model of entry.models) {
      const m = rec(model);
      if (m && typeof m.baseUrl === "string" && m.baseUrl.trim() !== "") urls.push(m.baseUrl.trim().toLowerCase());
    }
  }
  return urls;
}

/**
 * 按地址识别 models.json 里额外配置的按量 API Key 订阅账号（Kimi Code / GLM）。
 * 已在 PROVIDERS 里的内置 ID 返回 null。
 */
export function matchExtraApiKeySpec(providerId: string, modelEntry: unknown): ProviderSpec | null {
  if (PROVIDERS.some((p) => p.id === providerId)) return null;
  const entry = rec(modelEntry);
  if (!entry) return null;
  const modelName = typeof entry.name === "string" ? entry.name.trim() : "";
  for (const raw of baseUrlsOf(entry)) {
    let host = "";
    try {
      host = new URL(raw).hostname.toLowerCase();
    } catch {
      continue;
    }
    if (host === "api.kimi.com") {
      const base = PROVIDERS.find((p) => p.id === "kimi-coding");
      return base ? { ...base, id: providerId, name: modelName || providerId, oauthOnly: false } : null;
    }
    if (host === "api.z.ai") {
      const base = PROVIDERS.find((p) => p.id === "zai");
      return base ? { ...base, id: providerId } : null;
    }
    if (host === "open.bigmodel.cn") {
      const base = PROVIDERS.find((p) => p.id === "zai-coding-cn");
      return base ? { ...base, id: providerId } : null;
    }
  }
  return null;
}

/** 从 models.json 发现额外账号：去 BOM；文件缺失或 JSON 损坏返回 []，不抛错。 */
export function discoverExtraProviders(modelsPath: string): ProviderSpec[] {
  let text: string;
  try {
    text = fs.readFileSync(modelsPath, "utf8");
  } catch {
    return [];
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const providers = rec(rec(parsed)?.providers);
  if (!providers) return [];
  const out: ProviderSpec[] = [];
  for (const [id, entry] of Object.entries(providers)) {
    const spec = matchExtraApiKeySpec(id, entry);
    if (spec !== null) out.push(spec);
  }
  return out;
}

/** 查询失败时给用户看的原因（不含任何密钥内容）。401 / 403 记为“停用”类问题。 */
export function usageErrorInfo(status: number | null, name: string): { error: string; blocked: boolean } {
  if (status === 401) return { error: "登录已失效，请在设置里重新登录", blocked: true };
  if (status === 403) return { error: "没有可用的订阅，或登录已失效", blocked: true };
  if (status === 429) return { error: "查询太频繁，稍后再试", blocked: false };
  if (typeof status === "number" && status >= 500) return { error: name + " 服务暂时不可用", blocked: false };
  return { error: "查询失败，请检查网络", blocked: false };
}
