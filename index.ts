// starter-slice1/extensions/xh-quota/index.ts
// 订阅用量扩展（Pi 1.10+，Win11 x64）。
//
// - 对用订阅账号登录的服务（Claude、ChatGPT、GitHub Copilot、Google AI Ultra，以及 Kimi Code、GLM Coding Plan）
//   查官方用量，结果写到 <piAgentRoot>/xh-quota/usage.json，供网关 /api/x-harness/quota 合并显示。
// - 凭据一律经 Pi 取：请求时凭据用 ctx.modelRegistry.getProviderAuth()（过期时由 Pi 自己带锁刷新），
//   凭据类型用 readStoredCredential() 看（不触发刷新）。本扩展从不自己刷新令牌，也不写 auth.json。
// - 结果里只有百分比、重置时间、套餐名和中文错误原因；密钥、接口原文都不落盘。
// - 查询临时失败（限流、断网等）时保留上次查到的用量和时间，另记 stale；登录失效这类（blocked）照常改记错误。
// - 触发：会话启动后、每轮回复结束后（同一服务 2 分钟内不重复）、每 10 分钟；
//   网关收到“刷新”时写 xh-quota/refresh-request.json，本扩展看到后立即重查（同一服务 15 秒内不重复）。
// - 一个进程里不管开了几个会话，只有一份定时器和监视器。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PROVIDERS, discoverExtraProviders, rec, usageErrorInfo, type ProviderResult, type ProviderSpec, type RequestAuth, type StoredCredentialInfo } from "./providers.ts";

export const SNAPSHOT_DIR = "xh-quota";
export const SNAPSHOT_FILE = "usage.json";
export const REFRESH_REQUEST_FILE = "refresh-request.json";
export const FETCH_TIMEOUT_MS = 8_000;
export const AFTER_TURN_MIN_AGE_MS = 2 * 60 * 1000;
export const TIMER_INTERVAL_MS = 10 * 60 * 1000;
export const TIMER_MIN_AGE_MS = 9 * 60 * 1000;
export const REQUEST_MIN_AGE_MS = 15 * 1000;
export const START_DELAY_MS = 4_000;
export const AFTER_TURN_DELAY_MS = 3_000;

export interface UsageSnapshot {
  version: 1;
  updatedAt: number;
  providers: Record<string, ProviderResult>;
}

export interface CollectDeps {
  /** Pi 存的凭据（不触发刷新）。 */
  readCredential(providerId: string): StoredCredentialInfo | undefined | Promise<StoredCredentialInfo | undefined>;
  /** Pi 请求时的凭据（过期时由 Pi 刷新）。 */
  getRequestAuth(providerId: string): Promise<RequestAuth | undefined>;
  fetchJson(url: string, headers: Record<string, string>): Promise<{ status: number; body: unknown }>;
  now(): number;
  providers?: ProviderSpec[];
}

export function snapshotPaths(piAgentRoot: string): { dir: string; snapshot: string; request: string } {
  const dir = path.join(piAgentRoot, SNAPSHOT_DIR);
  return { dir, snapshot: path.join(dir, SNAPSHOT_FILE), request: path.join(dir, REFRESH_REQUEST_FILE) };
}

export function readSnapshot(file: string): UsageSnapshot {
  try {
    const raw = rec(JSON.parse(fs.readFileSync(file, "utf8")));
    const providers = rec(raw?.providers);
    if (raw?.version === 1 && providers) return { version: 1, updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0, providers: providers as Record<string, ProviderResult> };
  } catch {
    // 没有或坏了都当空快照。
  }
  return { version: 1, updatedAt: 0, providers: {} };
}

let tmpCounter = 0;
export function writeSnapshotAtomic(file: string, snapshot: UsageSnapshot, extraProviderIds: string[] = []): boolean {
  const tmp = file + "." + process.pid + "." + ++tmpCounter + ".tmp";
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const document = extraProviderIds.length > 0 ? { ...snapshot, extraApiKeyProviders: extraProviderIds } : snapshot;
    fs.writeFileSync(tmp, JSON.stringify(document, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // 尽力清理。
    }
    return false;
  }
}

/** 上一次写快照时记录过的额外账号 ID（用于账号从 models.json 删掉后清理旧条目）。 */
function readTrackedExtraProviderIds(file: string): string[] {
  try {
    let text = fs.readFileSync(file, "utf8");
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const ids = rec(JSON.parse(text))?.extraApiKeyProviders;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/** models.json 里这个服务是否配置了非空 apiKey（可以是 $ENV_VAR 模板）。 */
function hasConfiguredApiKey(modelsPath: string, providerId: string): boolean {
  let text: string;
  try {
    text = fs.readFileSync(modelsPath, "utf8");
  } catch {
    return false;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try {
    const providers = rec(rec(JSON.parse(text))?.providers);
    const entry = rec(providers?.[providerId]);
    return typeof entry?.apiKey === "string" && entry.apiKey.trim() !== "";
  } catch {
    return false;
  }
}

const BUILT_IN_PROVIDER_IDS = new Set(PROVIDERS.map((p) => p.id));

/**
 * 读 Pi 存的凭据里本扩展要用的三个字段：type、refresh（Copilot 的 GitHub 原始令牌）、accountId。
 * 与 Pi 的 readStoredCredential 一样只读文件、不触发刷新；其余字段（access、key 等）不取。
 */
export function readStoredCredentialInfo(authPath: string, providerId: string): StoredCredentialInfo | undefined {
  let text: string;
  try {
    text = fs.readFileSync(authPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
    throw err;
  }
  const cred = rec(rec(JSON.parse(text))?.[providerId]);
  if (!cred || typeof cred.type !== "string") return undefined;
  return {
    type: cred.type,
    ...(typeof cred.refresh === "string" ? { refresh: cred.refresh } : {}),
    ...(typeof cred.accountId === "string" ? { accountId: cred.accountId } : {}),
  };
}

/** 把 Pi 的请求时凭据收成 token + 附加请求头；令牌可能放在 Authorization 头里。 */
export function toRequestAuth(result: unknown): RequestAuth | undefined {
  const auth = rec(rec(result)?.auth);
  if (!auth) return undefined;
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(rec(auth.headers) ?? {})) if (typeof value === "string") headers[key] = value;
  const fromHeader = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization")?.[1]?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  const token = (typeof auth.apiKey === "string" && auth.apiKey.trim() !== "" ? auth.apiKey.trim() : undefined) ?? fromHeader;
  return token === undefined ? undefined : { token, headers };
}

const CREDENTIAL_UNREADABLE = "暂时读不到登录信息，请稍后再试";

/** 一个服务：有凭据才查；返回 null 表示这个服务不该出现在快照里（没登录、不是订阅）。 */
export async function collectOne(spec: ProviderSpec, deps: CollectDeps): Promise<ProviderResult | null> {
  let stored: StoredCredentialInfo | undefined;
  try {
    stored = await deps.readCredential(spec.id);
  } catch {
    // 读不出来（文件正在写）不等于退出登录。
    return { ok: false, fetchedAt: deps.now(), error: CREDENTIAL_UNREADABLE, blocked: false };
  }
  if (stored === undefined) return null;
  if (spec.oauthOnly && stored.type !== "oauth") return null;

  const fetchedAt = deps.now();
  let token: string | undefined;
  let auth: RequestAuth | undefined;
  if (spec.tokenFrom === "stored-refresh") {
    token = typeof stored.refresh === "string" && stored.refresh.trim() !== "" ? stored.refresh.trim() : undefined;
  } else {
    try {
      auth = await deps.getRequestAuth(spec.id);
    } catch {
      // Pi 刷新令牌失败：可能是网络问题，也可能登录已被撤销，不能断定。
      return { ok: false, fetchedAt, error: "暂时取不到登录凭据，请稍后再试或重新登录", blocked: false };
    }
    token = auth?.token;
  }
  if (token === undefined) return { ok: false, fetchedAt, error: "登录已失效，请在设置里重新登录", blocked: true };

  const request = spec.buildRequest(token, stored, auth);
  if (request === null) return { ok: false, fetchedAt, error: "登录信息不完整，请重新登录", blocked: true };

  let status: number;
  let body: unknown;
  try {
    ({ status, body } = await deps.fetchJson(request.url, request.headers));
  } catch {
    return { ok: false, fetchedAt, ...usageErrorInfo(null, spec.name) };
  }
  if (status < 200 || status >= 300) {
    // 按量付费的 Key（Kimi / GLM）查不到套餐用量很正常：不进快照，界面继续按本机估算显示。
    if (!spec.oauthOnly && (status === 401 || status === 403 || status === 404)) return null;
    return { ok: false, fetchedAt, ...usageErrorInfo(status, spec.name) };
  }
  const parsed = spec.parse(body, fetchedAt);
  if (parsed === null) return spec.oauthOnly ? { ok: false, fetchedAt, error: "返回格式无法识别", blocked: false } : null;
  return { ok: true, fetchedAt, windows: parsed.windows, ...(parsed.plan !== undefined ? { plan: parsed.plan } : {}), ...(parsed.note !== undefined ? { note: parsed.note } : {}) };
}

/**
 * 查一轮并合并进快照。minAgeMs 内查过的服务跳过（沿用旧结果）；没登录的服务从快照里删掉。
 * 返回新快照。
 */
export async function refreshSnapshot(file: string, deps: CollectDeps, minAgeMs: number): Promise<UsageSnapshot> {
  const specs = deps.providers ?? PROVIDERS;
  const before = readSnapshot(file);
  const now = deps.now();
  const results = await Promise.all(
    specs.map(async (spec) => {
      const old = before.providers[spec.id];
      // 按最近一次尝试算间隔，失败后保留的旧结果不会让每次触发都重查。
      const triedAt = old?.ok === true ? (old.stale?.at ?? old.fetchedAt) : old?.fetchedAt;
      if (old !== undefined && typeof triedAt === "number" && now - triedAt < minAgeMs && now >= triedAt) {
        // 还新鲜，但要确认仍然登录着（退出登录后立刻从界面上消失）。
        let stored: StoredCredentialInfo | undefined;
        try {
          stored = await deps.readCredential(spec.id);
        } catch {
          return [spec.id, old] as const;
        }
        return [spec.id, stored === undefined ? null : old] as const;
      }
      return [spec.id, await collectOne(spec, deps)] as const;
    }),
  );
  // 写之前再读一次，尽量不覆盖别的进程刚写进来的服务。
  const latest = readSnapshot(file);
  const trackedExtraIds = new Set(readTrackedExtraProviderIds(file));
  const specIds = new Set(specs.map((s) => s.id));
  const providers: Record<string, ProviderResult> = {};
  for (const [id, value] of Object.entries(latest.providers)) {
    if (specIds.has(id) || trackedExtraIds.has(id)) continue;
    providers[id] = value;
  }
  for (const [id, result] of results) {
    if (result === null) continue;
    const last = latest.providers[id];
    // 连有没有登录都不知道，原来也没有记录，就不凭空加一条。
    if (last === undefined && result.ok === false && result.error === CREDENTIAL_UNREADABLE) continue;
    providers[id] = result.ok === false && result.blocked !== true && last?.ok === true ? { ...last, stale: { at: result.fetchedAt, error: result.error } } : result;
  }
  const next: UsageSnapshot = { version: 1, updatedAt: deps.now(), providers };
  const extraProviderIds = specs.filter((spec) => !BUILT_IN_PROVIDER_IDS.has(spec.id)).map((spec) => spec.id);
  writeSnapshotAtomic(file, next, extraProviderIds);
  return next;
}

async function defaultFetchJson(url: string, headers: Record<string, string>): Promise<{ status: number; body: unknown }> {
  const res = await fetch(url, { method: "GET", headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

// ---------------------------------------------------------------------------
// 扩展接线：一个进程一份调度状态。

interface Scheduler {
  /** 开着的会话各自的模型注册表，最近用过的排在最后。 */
  registries: Map<object, ExtensionContext["modelRegistry"]>;
  running: Promise<unknown> | null;
  pendingMinAge: number | null;
  delayTimer: ReturnType<typeof setTimeout> | null;
  /** delayTimer 到点后按多久以内算新鲜；几次触发合并时取最短的。 */
  delayMinAge: number;
  interval: ReturnType<typeof setInterval> | null;
  watcher: fs.FSWatcher | null;
  lastRequestMtime: number;
}

const SCHEDULER_KEY = Symbol.for("x-harness.xh-quota.scheduler");

function unref(handle: { unref?: () => unknown } | null): void {
  try {
    handle?.unref?.();
  } catch {
    // 某些替身计时器没有 unref。
  }
}

function stopBackground(state: Scheduler): void {
  if (state.delayTimer !== null) clearTimeout(state.delayTimer);
  if (state.interval !== null) clearInterval(state.interval);
  state.watcher?.close();
  state.delayTimer = state.interval = state.watcher = state.pendingMinAge = null;
}

/** 测试用：停掉本进程的定时器与监视器并清空调度状态。 */
export function resetXhQuotaScheduler(): void {
  const g = globalThis as unknown as Record<symbol, Scheduler | undefined>;
  const state = g[SCHEDULER_KEY];
  if (state) stopBackground(state);
  g[SCHEDULER_KEY] = undefined;
}

/** 测试用：等本进程正在进行的那一轮查询结束。 */
export async function waitXhQuotaIdle(): Promise<void> {
  const g = globalThis as unknown as Record<symbol, Scheduler | undefined>;
  while (g[SCHEDULER_KEY]?.running) await g[SCHEDULER_KEY]?.running;
}

export interface QuotaExtensionDeps {
  piAgentRoot?: string;
  fetchJson?: CollectDeps["fetchJson"];
  readCredential?: CollectDeps["readCredential"];
  now?: () => number;
  providers?: ProviderSpec[];
}

export function createXhQuota(pi: ExtensionAPI, deps: QuotaExtensionDeps = {}): void {
  const isNodeTestRunner = typeof process.env.NODE_TEST_CONTEXT === "string" && process.env.NODE_TEST_CONTEXT !== "";
  const piAgentRoot = deps.piAgentRoot ?? (isNodeTestRunner ? path.join(os.tmpdir(), "xh-quota-node-test-" + process.pid) : path.join(os.homedir(), ".pi", "agent"));
  const paths = snapshotPaths(piAgentRoot);
  const now = deps.now ?? Date.now;
  const authPath = path.join(piAgentRoot, "auth.json");
  const modelsPath = path.join(piAgentRoot, "models.json");

  const g = globalThis as unknown as Record<symbol, Scheduler | undefined>;
  const state: Scheduler = (g[SCHEDULER_KEY] ??= { registries: new Map(), running: null, pendingMinAge: null, delayTimer: null, delayMinAge: 0, interval: null, watcher: null, lastRequestMtime: 0 });

  async function readCredential(providerId: string): Promise<StoredCredentialInfo | undefined> {
    if (deps.readCredential) return deps.readCredential(providerId);
    const stored = readStoredCredentialInfo(authPath, providerId);
    if (stored !== undefined) return stored;
    return hasConfiguredApiKey(modelsPath, providerId) ? { type: "api_key" } : undefined;
  }

  const session = {};
  function useRegistry(registry: ExtensionContext["modelRegistry"]): void {
    state.registries.delete(session);
    state.registries.set(session, registry);
  }

  function run(minAgeMs: number): void {
    const registry = [...state.registries.values()].at(-1);
    if (registry === undefined) return;
    if (state.running !== null) {
      state.pendingMinAge = Math.min(state.pendingMinAge ?? minAgeMs, minAgeMs);
      return;
    }
    const collectDeps: CollectDeps = {
      readCredential,
      getRequestAuth: async (providerId) => toRequestAuth(await registry.getProviderAuth(providerId)),
      fetchJson: deps.fetchJson ?? defaultFetchJson,
      now,
      providers: deps.providers ?? [...PROVIDERS, ...discoverExtraProviders(modelsPath)],
    };
    state.running = refreshSnapshot(paths.snapshot, collectDeps, minAgeMs)
      .catch((err: unknown) => console.warn("[xh-quota] 用量快照没写成：" + (err instanceof Error ? err.message : String(err))))
      .finally(() => {
        state.running = null;
        const pending = state.pendingMinAge;
        state.pendingMinAge = null;
        if (pending !== null) run(pending);
      });
  }

  function schedule(delayMs: number, minAgeMs: number): void {
    if (state.delayTimer !== null) clearTimeout(state.delayTimer);
    state.delayMinAge = state.delayTimer === null ? minAgeMs : Math.min(state.delayMinAge, minAgeMs);
    state.delayTimer = setTimeout(() => {
      state.delayTimer = null;
      run(state.delayMinAge);
    }, delayMs);
    unref(state.delayTimer);
  }

  function checkRefreshRequest(): void {
    let mtime = 0;
    try {
      mtime = fs.statSync(paths.request).mtimeMs;
    } catch {
      return;
    }
    if (mtime <= state.lastRequestMtime) return;
    state.lastRequestMtime = mtime;
    schedule(200, REQUEST_MIN_AGE_MS);
  }

  function ensureBackground(): void {
    if (state.interval === null) {
      state.interval = setInterval(() => {
        checkRefreshRequest();
        run(TIMER_MIN_AGE_MS);
      }, TIMER_INTERVAL_MS);
      unref(state.interval);
    }
    if (state.watcher === null) {
      try {
        fs.mkdirSync(paths.dir, { recursive: true });
        try {
          state.lastRequestMtime = fs.statSync(paths.request).mtimeMs;
        } catch {
          state.lastRequestMtime = 0;
        }
        state.watcher = fs.watch(paths.dir, (_event, name) => {
          if (name === null || String(name) === REFRESH_REQUEST_FILE) checkRefreshRequest();
        });
        unref(state.watcher);
        state.watcher.on("error", () => {
          state.watcher?.close();
          state.watcher = null;
        });
      } catch {
        state.watcher = null;
      }
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    useRegistry(ctx.modelRegistry);
    if (isNodeTestRunner && deps.piAgentRoot === undefined) return;
    ensureBackground();
    schedule(START_DELAY_MS, AFTER_TURN_MIN_AGE_MS);
  });

  pi.on("agent_end", async (_event, ctx) => {
    useRegistry(ctx.modelRegistry);
    if (!isNodeTestRunner || deps.piAgentRoot !== undefined) ensureBackground();
    schedule(AFTER_TURN_DELAY_MS, AFTER_TURN_MIN_AGE_MS);
  });

  pi.on("session_shutdown", async () => {
    // 关掉的会话的模型注册表不再拿来用，改用还开着的会话的；都关了就停掉定时器和监视器。
    state.registries.delete(session);
    if (state.registries.size === 0) stopBackground(state);
  });
}

export default function xhQuota(pi: ExtensionAPI): void {
  createXhQuota(pi);
}
