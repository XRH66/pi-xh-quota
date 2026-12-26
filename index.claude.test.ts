// xh-quota：各服务解析、单服务查询、快照合并与扩展接线。运行：node --test index.claude.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  codexAccountId,
  parseAnthropicUsage,
  parseCodexUsage,
  parseCopilotUsage,
  parseGoogleAiUltraUsage,
  parseKimiUsage,
  parseZaiUsage,
  PROVIDERS,
  toMs,
  ANTHROPIC_USAGE_URL,
  CODEX_USAGE_URL,
  COPILOT_USAGE_URL,
  KIMI_USAGE_URL,
  ZAI_USAGE_URL,
  BIGMODEL_USAGE_URL,
  discoverExtraProviders,
  matchExtraApiKeySpec,
  usageErrorInfo,
  type StoredCredentialInfo,
} from "./providers.ts";
import {
  collectOne,
  createXhQuota,
  readSnapshot,
  readStoredCredentialInfo,
  refreshSnapshot,
  resetXhQuotaScheduler,
  snapshotPaths,
  toRequestAuth,
  waitXhQuotaIdle,
  START_DELAY_MS,
  TIMER_INTERVAL_MS,
  type CollectDeps,
} from "./index.ts";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const SECRET = "sk-ant-oat-SECRET-never-in-output-42";
const spec = (id: string) => PROVIDERS.find((p) => p.id === id)!;

function jwt(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return b64({ alg: "none" }) + "." + b64(claims) + ".sig";
}

// --- 解析 --------------------------------------------------------------------

test("toMs：ISO、秒、毫秒、坏值", () => {
  assert.equal(toMs("2026-12-20T15:00:00Z"), Date.parse("2026-12-20T15:00:00Z"));
  assert.equal(toMs(1797800000), 1797800000000);
  assert.equal(toMs("1797800000"), 1797800000000);
  assert.equal(toMs(1797800000123), 1797800000123);
  assert.equal(toMs("不是时间"), null);
  assert.equal(toMs(0), null);
  assert.equal(toMs(null), null);
});

test("Claude：5 小时、7 天两档；Max 的 Opus / Sonnet 周额度带自己的名称；用满标已用完", () => {
  const parsed = parseAnthropicUsage({
    five_hour: { utilization: 37.5, resets_at: "2026-12-20T15:00:00Z" },
    seven_day: { utilization: 100, resets_at: "2026-12-24T00:00:00Z" },
    seven_day_opus: { utilization: "12", resets_at: null },
    seven_day_sonnet: null,
    extra_usage: { is_enabled: false },
  });
  assert.deepEqual(parsed?.windows, [
    { id: "rolling", percent: 37.5, resetsAt: Date.parse("2026-12-20T15:00:00Z"), limited: false },
    { id: "weekly", percent: 100, resetsAt: Date.parse("2026-12-24T00:00:00Z"), limited: true },
    { id: "weekly-opus", percent: 12, resetsAt: null, limited: false, label: "本周 Opus", short: "Opus" },
  ]);
  assert.equal(parseAnthropicUsage({ five_hour: null, seven_day: {} }), null);
  assert.equal(parseAnthropicUsage("x"), null);
});

test("ChatGPT：按窗口时长认档，不按先后；reset_at 是秒；只有 reset_after 时按现在推算", () => {
  const parsed = parseCodexUsage({
    plan_type: "plus",
    rate_limit: {
      primary_window: { used_percent: 70, limit_window_seconds: 604800, reset_at: 1798000000 },
      secondary_window: { used_percent: 40, limit_window_seconds: 18000, reset_after_seconds: 3600 },
    },
  }, NOW);
  assert.equal(parsed?.plan, "Plus");
  assert.deepEqual(parsed?.windows, [
    { id: "rolling", percent: 40, resetsAt: NOW + 3_600_000, limited: false },
    { id: "weekly", percent: 70, resetsAt: 1798000000000, limited: false },
  ]);
});

test("ChatGPT：只有一档周额度时不编造 5 小时；非 5 小时的短窗口写出实际时长；触限但没到 100% 时标最满的一档", () => {
  const weeklyOnly = parseCodexUsage({ rate_limit: { primary_window: { used_percent: 20, limit_window_seconds: 604800 } } }, NOW);
  assert.deepEqual(weeklyOnly?.windows.map((w) => w.id), ["weekly"]);
  const odd = parseCodexUsage({ rate_limit: { limit_reached: true, primary_window: { used_percent: 96, limit_window_seconds: 10800 }, secondary_window: { used_percent: 50, limit_window_seconds: 604800 } } }, NOW);
  assert.equal(odd?.windows[0].label, "3 小时");
  assert.equal(odd?.windows[0].limited, true);
  assert.equal(odd?.windows[1].limited, false);
  assert.equal(parseCodexUsage({ rate_limit: {} }, NOW), null);
});

test("ChatGPT 账号号：请求头优先，其次令牌里的声明，最后 Pi 存的 accountId", () => {
  const token = jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-jwt" } });
  assert.equal(codexAccountId(token, { type: "oauth", accountId: "acct-stored" }, { token, headers: { "ChatGPT-Account-Id": "acct-header" } }), "acct-header");
  assert.equal(codexAccountId(token, { type: "oauth", accountId: "acct-stored" }, { token }), "acct-jwt");
  assert.equal(codexAccountId("not-a-jwt", { type: "oauth", accountId: "acct-stored" }, undefined), "acct-stored");
  assert.equal(codexAccountId("not-a-jwt", { type: "oauth" }, undefined), undefined);
});

test("Copilot：高级请求按 entitlement / remaining 算；只有 percent_remaining 时也能算；全部不限量时给说明", () => {
  const parsed = parseCopilotUsage({
    copilot_plan: "individual_pro",
    quota_reset_date_utc: "2027-01-01T00:00:00Z",
    quota_snapshots: {
      premium_interactions: { entitlement: 300, remaining: 75, unlimited: false },
      chat: { unlimited: true },
      completions: { percent_remaining: 90, unlimited: false },
    },
  });
  assert.equal(parsed?.plan, "Individual pro");
  assert.deepEqual(parsed?.windows.map((w) => [w.id, w.percent, w.label]), [["monthly", 75, "本月高级请求"], ["monthly-completions", 10, "本月补全"]]);
  assert.equal(parsed?.windows[0].resetsAt, Date.parse("2027-01-01T00:00:00Z"));
  const unlimited = parseCopilotUsage({ quota_snapshots: { premium_interactions: { unlimited: true }, chat: { unlimited: true } } });
  assert.deepEqual(unlimited, { windows: [], plan: undefined, note: "额度不限" });
  assert.equal(parseCopilotUsage({}), null);
});

test("Google AI Ultra：剩余 62.5% 记为已用 37.5%；返回 {} 时不编造数字", () => {
  const parsed = parseGoogleAiUltraUsage({ remainingPercentage: 62.5, resetTime: "2027-01-05T00:00:00Z", modelUsages: [{ modelId: "gemini-3-pro", usedPercentage: 80 }] });
  assert.deepEqual(parsed?.windows, [{ id: "monthly", percent: 37.5, resetsAt: Date.parse("2027-01-05T00:00:00Z"), limited: false }]);
  assert.deepEqual(parseGoogleAiUltraUsage({}), { windows: [], note: "暂无用量数据" });
});

test("Kimi：数字是字符串；300 分钟的子窗口是 5 小时；顶层 usage 是每周", () => {
  const parsed = parseKimiUsage({
    usage: { limit: "100", used: "25", remaining: "75", resetTime: "2026-12-27T00:00:00Z" },
    limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { limit: "100", remaining: "40", resetTime: "2026-12-20T14:00:00Z" } }, { window: { duration: 0, timeUnit: "TIME_UNIT_HOUR" }, detail: { limit: "1", used: "1" } }],
  });
  assert.deepEqual(parsed?.windows.map((w) => [w.id, w.percent]), [["rolling", 60], ["weekly", 25]]);
  assert.equal(parseKimiUsage({ usage: { limit: "0", used: "1" } }), null);
});

test("GLM：TOKENS_LIMIT 顺序不定，按重置时间先后认 5 小时和每周；其他类型忽略", () => {
  const parsed = parseZaiUsage({
    data: {
      level: "pro",
      limits: [
        { type: "TOKENS_LIMIT", percentage: 30, nextResetTime: NOW + 6 * 86_400_000 },
        { type: "TIME_LIMIT", percentage: 99 },
        { type: "TOKENS_LIMIT", percentage: 80, nextResetTime: NOW + 2 * 3_600_000 },
      ],
    },
  });
  assert.equal(parsed?.plan, "Pro");
  assert.deepEqual(parsed?.windows.map((w) => [w.id, w.percent]), [["rolling", 80], ["weekly", 30]]);
  assert.equal(parseZaiUsage({ data: { limits: [] } }), null);
});

// --- 单服务查询 -------------------------------------------------------------

function deps(over: Partial<CollectDeps> & { creds?: Record<string, StoredCredentialInfo> } = {}): CollectDeps & { calls: { url: string; headers: Record<string, string> }[]; authCalls: string[] } {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const authCalls: string[] = [];
  const creds = over.creds ?? {};
  return {
    calls,
    authCalls,
    readCredential: (id) => creds[id],
    getRequestAuth: over.getRequestAuth ?? (async (id) => { authCalls.push(id); return { token: SECRET }; }),
    fetchJson: async (url, headers) => { calls.push({ url, headers }); return over.fetchJson ? over.fetchJson(url, headers) : { status: 200, body: { five_hour: { utilization: 10, resets_at: "2026-12-20T15:00:00Z" } } }; },
    now: () => NOW,
    providers: over.providers,
  };
}

test("没登录不查；订阅类服务用的是按量 API Key 时也不查", async () => {
  const d = deps({ creds: { anthropic: { type: "api_key" } } });
  assert.equal(await collectOne(spec("anthropic"), d), null);
  assert.equal(await collectOne(spec("openai-codex"), d), null);
  assert.equal(d.calls.length, 0);
});

test("Claude 订阅：经 Pi 取令牌，只发往官方地址，结果里没有令牌", async () => {
  const d = deps({ creds: { anthropic: { type: "oauth" } } });
  const result = await collectOne(spec("anthropic"), d);
  assert.deepEqual(d.authCalls, ["anthropic"]);
  assert.equal(d.calls[0].url, ANTHROPIC_USAGE_URL);
  assert.equal(d.calls[0].headers.Authorization, "Bearer " + SECRET);
  assert.equal(result?.ok, true);
  assert.ok(!JSON.stringify(result).includes(SECRET));
});

test("Copilot 用 Pi 存的 GitHub 原始令牌，不走请求时凭据（不会触发刷新）", async () => {
  const d = deps({ creds: { "github-copilot": { type: "oauth", refresh: "gho_GITHUB_TOKEN" } }, fetchJson: async () => ({ status: 200, body: { quota_snapshots: { premium_interactions: { entitlement: 300, remaining: 300 } } } }) });
  const result = await collectOne(spec("github-copilot"), d);
  assert.equal(d.authCalls.length, 0);
  assert.equal(d.calls[0].url, COPILOT_USAGE_URL);
  assert.equal(d.calls[0].headers.Authorization, "token gho_GITHUB_TOKEN");
  assert.equal(result?.ok, true);
  assert.ok(!JSON.stringify(result).includes("gho_GITHUB_TOKEN"));
});

test("ChatGPT 没有账号号时不发请求，提示重新登录", async () => {
  const d = deps({ creds: { "openai-codex": { type: "oauth" } }, getRequestAuth: async () => ({ token: "not-a-jwt" }) });
  const result = await collectOne(spec("openai-codex"), d);
  assert.deepEqual(result, { ok: false, fetchedAt: NOW, error: "登录信息不完整，请重新登录", blocked: true });
  assert.equal(d.calls.length, 0);
  const ok = deps({ creds: { "openai-codex": { type: "oauth", accountId: "acct-1" } }, getRequestAuth: async () => ({ token: "not-a-jwt" }), fetchJson: async () => ({ status: 200, body: { rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 18000 } } } }) });
  await collectOne(spec("openai-codex"), ok);
  assert.equal(ok.calls[0].url, CODEX_USAGE_URL);
  assert.equal(ok.calls[0].headers["ChatGPT-Account-Id"], "acct-1");
});

test("反向：401 标停用；500 / 网络异常 / Pi 取凭据出错不标停用；接口原文不外传", async () => {
  const cases: [Partial<CollectDeps>, string, boolean][] = [
    [{ fetchJson: async () => ({ status: 401, body: { error: SECRET } }) }, "登录已失效，请在设置里重新登录", true],
    [{ fetchJson: async () => ({ status: 503, body: null }) }, "Claude 服务暂时不可用", false],
    [{ fetchJson: async () => { throw new Error("ECONNRESET " + SECRET); } }, "查询失败，请检查网络", false],
    [{ getRequestAuth: async () => { throw new Error("refresh failed " + SECRET); } }, "暂时取不到登录凭据，请稍后再试或重新登录", false],
    [{ getRequestAuth: async () => undefined }, "登录已失效，请在设置里重新登录", true],
    [{ fetchJson: async () => ({ status: 200, body: { hello: SECRET } }) }, "返回格式无法识别", false],
  ];
  for (const [over, error, blocked] of cases) {
    const result = await collectOne(spec("anthropic"), deps({ ...over, creds: { anthropic: { type: "oauth" } } }));
    assert.equal(result?.ok, false, error);
    if (result?.ok === false) {
      assert.equal(result.error, error);
      assert.equal(result.blocked, blocked);
    }
    assert.ok(!JSON.stringify(result).includes(SECRET));
  }
});

test("按量 Key（Kimi）查不到套餐用量时不进快照，界面继续按本机估算", async () => {
  for (const reply of [{ status: 401, body: null }, { status: 404, body: null }, { status: 200, body: { nothing: true } }]) {
    const d = deps({ creds: { "kimi-coding": { type: "api_key" } }, fetchJson: async () => reply });
    assert.equal(await collectOne(spec("kimi-coding"), d), null);
    assert.equal(d.calls[0].url, KIMI_USAGE_URL);
  }
});

test("toRequestAuth：apiKey 优先；没有时从 Authorization: Bearer 头里取", () => {
  assert.deepEqual(toRequestAuth({ auth: { apiKey: " k1 ", headers: { "X-A": "1" } } }), { token: "k1", headers: { "X-A": "1" } });
  assert.deepEqual(toRequestAuth({ auth: { headers: { authorization: "Bearer k2" } } }), { token: "k2", headers: { authorization: "Bearer k2" } });
  assert.equal(toRequestAuth({ auth: {} }), undefined);
  assert.equal(toRequestAuth(undefined), undefined);
});

// --- 快照 ---------------------------------------------------------------------

function tmpRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "xh-quota-test-"));
}

test("快照：只写已登录的服务；新鲜的沿用不重查；退出登录的删掉；不认识的条目保留；文件里没有令牌", async () => {
  const root = tmpRoot();
  const file = snapshotPaths(root).snapshot;
  try {
    const creds: Record<string, StoredCredentialInfo> = { anthropic: { type: "oauth" } };
    const d = deps({ creds });
    const first = await refreshSnapshot(file, d, 60_000);
    assert.deepEqual(Object.keys(first.providers), ["anthropic"]);
    assert.equal(d.calls.length, 1);
    assert.ok(!fs.readFileSync(file, "utf8").includes(SECRET));

    // 别的进程写进来一个本扩展不认识的条目：保留。
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    raw.providers["future-thing"] = { ok: true, fetchedAt: NOW, windows: [] };
    fs.writeFileSync(file, JSON.stringify(raw));

    await refreshSnapshot(file, d, 60_000);
    assert.equal(d.calls.length, 1, "60 秒内不重查");
    assert.ok(readSnapshot(file).providers["future-thing"]);

    delete creds.anthropic;
    const after = await refreshSnapshot(file, d, 60_000);
    assert.equal(after.providers.anthropic, undefined, "退出登录后立刻删掉");
    assert.equal(d.calls.length, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("快照反向：文件损坏或版本不对都当空快照", () => {
  const root = tmpRoot();
  const file = snapshotPaths(root).snapshot;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{坏");
    assert.deepEqual(readSnapshot(file), { version: 1, updatedAt: 0, providers: {} });
    fs.writeFileSync(file, JSON.stringify({ version: 2, providers: { a: {} } }));
    assert.deepEqual(readSnapshot(file).providers, {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// --- 扩展接线 -----------------------------------------------------------------

test("接线：会话启动后延时查询一轮，凭据经模型注册表取；关掉的会话的注册表不再使用", async (t) => {
  resetXhQuotaScheduler();
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const root = tmpRoot();
  const handlers: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {};
  const pi = { on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<void>) => { handlers[name] = fn; } };
  const authCalls: string[] = [];
  const registry = { getProviderAuth: async (id: string) => { authCalls.push(id); return { auth: { apiKey: SECRET } }; } };
  try {
    createXhQuota(pi as never, {
      piAgentRoot: root,
      readCredential: (id) => (id === "anthropic" ? { type: "oauth" } : undefined),
      fetchJson: async () => ({ status: 200, body: { five_hour: { utilization: 42, resets_at: "2026-12-20T15:00:00Z" } } }),
      now: () => NOW,
    });
    await handlers.session_start({}, { modelRegistry: registry });
    t.mock.timers.tick(START_DELAY_MS);
    await waitXhQuotaIdle();
    const snap = readSnapshot(snapshotPaths(root).snapshot);
    assert.equal(snap.providers.anthropic?.ok, true);
    assert.deepEqual(authCalls, ["anthropic"]);

    await handlers.session_shutdown({}, { modelRegistry: registry });
    fs.rmSync(snapshotPaths(root).snapshot);
    await handlers.agent_end({}, { modelRegistry: { getProviderAuth: async () => ({ auth: { apiKey: "other" } }) } });
    t.mock.timers.tick(5_000);
    await waitXhQuotaIdle();
    assert.equal(readSnapshot(snapshotPaths(root).snapshot).providers.anthropic?.ok, true, "别的会话触发时换成它的注册表");
  } finally {
    resetXhQuotaScheduler();
    t.mock.timers.reset();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("读 Pi 存的凭据：只取 type / refresh / accountId，不取 access 与 key；缺项或没有文件返回 undefined，文件读坏抛错", () => {
  const root = tmpRoot();
  const authPath = path.join(root, "auth.json");
  try {
    fs.writeFileSync(authPath, JSON.stringify({
      "github-copilot": { type: "oauth", refresh: "gho_x", access: "tid_SECRET", expires: 1 },
      "openai-codex": { type: "oauth", access: "SECRET", accountId: "acct-9" },
      deepseek: { type: "api_key", key: "sk-SECRET" },
      broken: { refresh: "x" },
    }));
    assert.deepEqual(readStoredCredentialInfo(authPath, "github-copilot"), { type: "oauth", refresh: "gho_x" });
    assert.deepEqual(readStoredCredentialInfo(authPath, "openai-codex"), { type: "oauth", accountId: "acct-9" });
    assert.deepEqual(readStoredCredentialInfo(authPath, "deepseek"), { type: "api_key" });
    assert.equal(readStoredCredentialInfo(authPath, "broken"), undefined);
    assert.equal(readStoredCredentialInfo(authPath, "missing"), undefined);
    fs.writeFileSync(authPath, "{坏");
    assert.throws(() => readStoredCredentialInfo(authPath, "deepseek"));
    assert.equal(readStoredCredentialInfo(path.join(root, "none.json"), "deepseek"), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("查询失败保留上次查到的用量和时间并注明原因；按失败时刻限频；登录失效照常改记错误", async () => {
  const root = tmpRoot();
  const file = snapshotPaths(root).snapshot;
  try {
    let clock = NOW;
    let status = 200;
    let calls = 0;
    const d = deps({
      creds: { anthropic: { type: "oauth" } },
      fetchJson: async () => {
        calls++;
        if (status === 0) throw new Error("offline");
        return { status, body: { five_hour: { utilization: 10, resets_at: "2026-12-20T15:00:00Z" } } };
      },
    });
    d.now = () => clock;
    const good = (await refreshSnapshot(file, d, 60_000)).providers.anthropic;
    for (const [code, error] of [[429, "查询太频繁，请稍后再试"], [0, "查询失败，请检查网络"]] as const) {
      status = code;
      clock += 120_000;
      const kept = (await refreshSnapshot(file, d, 60_000)).providers.anthropic;
      assert.deepEqual(kept, { ...good, stale: { at: clock, error: usageErrorInfo(code || null, "Claude").error } }, error);
    }
    const before = calls;
    clock += 30_000;
    await refreshSnapshot(file, d, 60_000);
    assert.equal(calls, before, "刚失败过，不马上重查");

    status = 200;
    clock += 120_000;
    assert.deepEqual((await refreshSnapshot(file, d, 60_000)).providers.anthropic, { ...good, fetchedAt: clock });

    status = 401;
    clock += 120_000;
    assert.equal((await refreshSnapshot(file, d, 60_000)).providers.anthropic?.ok, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("多个会话只查一份；最近用过的关掉后别的会话照常定时查；全关掉后不留定时器", async (t) => {
  resetXhQuotaScheduler();
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const root = tmpRoot();
  let clock = NOW;
  const used: string[] = [];
  const open = async (name: string) => {
    const handlers: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {};
    createXhQuota({ on: (event: string, fn: (event: unknown, ctx: unknown) => Promise<void>) => { handlers[event] = fn; } } as never, {
      piAgentRoot: root,
      readCredential: (id) => (id === "anthropic" ? { type: "oauth" } : undefined),
      fetchJson: async () => ({ status: 200, body: { five_hour: { utilization: 1, resets_at: "2026-12-20T15:00:00Z" } } }),
      now: () => clock,
    });
    await handlers.session_start({}, { modelRegistry: { getProviderAuth: async () => { used.push(name); return { auth: { apiKey: SECRET } }; } } });
    return () => handlers.session_shutdown({}, {});
  };
  const pass = async () => {
    clock += TIMER_INTERVAL_MS;
    t.mock.timers.tick(TIMER_INTERVAL_MS);
    await waitXhQuotaIdle();
  };
  try {
    const closeA = await open("a");
    const closeB = await open("b");
    await pass();
    await pass();
    assert.deepEqual(used, ["b", "b"], "两个会话，每个周期只查一次（启动那次与第一个周期合并）");
    await closeB();
    await pass();
    assert.deepEqual(used, ["b", "b", "a"]);
    await closeA();
    fs.writeFileSync(snapshotPaths(root).request, "{}");
    await pass();
    await pass();
    assert.equal(used.length, 3);
  } finally {
    resetXhQuotaScheduler();
    t.mock.timers.reset();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("登录信息一时读不出来不当成退出登录；原来没有记录的服务也不凭空加一条", async () => {
  const root = tmpRoot();
  const file = snapshotPaths(root).snapshot;
  try {
    let clock = NOW;
    let broken = false;
    const d = deps({ creds: {}, fetchJson: async () => ({ status: 200, body: { five_hour: { utilization: 10, resets_at: "2026-12-20T15:00:00Z" } } }) });
    d.now = () => clock;
    d.readCredential = (id) => {
      if (broken) throw new SyntaxError("half written");
      return id === "anthropic" ? { type: "oauth" } : undefined;
    };
    const good = (await refreshSnapshot(file, d, 60_000)).providers.anthropic;
    broken = true;
    clock += 1_000;
    assert.deepEqual((await refreshSnapshot(file, d, 60_000)).providers, { anthropic: good });
    clock += 120_000;
    const kept = (await refreshSnapshot(file, d, 60_000)).providers;
    assert.deepEqual(Object.keys(kept), ["anthropic"]);
    assert.equal((kept.anthropic as { stale?: { at: number } }).stale?.at, clock);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("手动刷新等着的时候，回合结束的触发不会把它降成“2 分钟内查过就跳过”", async (t) => {
  resetXhQuotaScheduler();
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const root = tmpRoot();
  let calls = 0;
  let clock = NOW;
  const handlers: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {};
  try {
    createXhQuota({ on: (event: string, fn: (event: unknown, ctx: unknown) => Promise<void>) => { handlers[event] = fn; } } as never, {
      piAgentRoot: root,
      readCredential: (id) => (id === "anthropic" ? { type: "oauth" } : undefined),
      fetchJson: async () => { calls++; return { status: 200, body: { five_hour: { utilization: 1, resets_at: "2026-12-20T15:00:00Z" } } }; },
      now: () => clock,
    });
    const ctx = { modelRegistry: { getProviderAuth: async () => ({ auth: { apiKey: SECRET } }) } };
    await handlers.session_start({}, ctx);
    t.mock.timers.tick(60_000);
    await waitXhQuotaIdle();
    const before = calls;
    assert.ok(before > 0);
    fs.writeFileSync(snapshotPaths(root).request, "{}");
    const scheduler = (globalThis as unknown as Record<symbol, { delayTimer: unknown }>)[Symbol.for("x-harness.xh-quota.scheduler")];
    for (let i = 0; i < 2000 && scheduler.delayTimer === null; i++) await new Promise((resolve) => setImmediate(resolve));
    assert.notEqual(scheduler.delayTimer, null, "刷新请求已被监视到");
    clock += 60_000;
    await handlers.agent_end({}, ctx);
    t.mock.timers.tick(60_000);
    await waitXhQuotaIdle();
    assert.equal(calls, before + 1);
  } finally {
    await handlers.session_shutdown?.({}, {});
    resetXhQuotaScheduler();
    t.mock.timers.reset();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("额外账号：按地址识别 Kimi / GLM 多号，内置 ID 与未知地址跳过；BOM / 缺失 / 损坏不崩", () => {
  for (const id of PROVIDERS.map((p) => p.id)) assert.equal(matchExtraApiKeySpec(id, { baseUrl: "https://api.kimi.com" }), null, id);

  const kimi = matchExtraApiKeySpec("kimi-coding-2", { name: " Kimi 小号 ", baseUrl: "https://API.KIMI.COM/coding/v1" });
  assert.equal(kimi?.id, "kimi-coding-2");
  assert.equal(kimi?.name, "Kimi 小号");
  assert.equal(kimi?.oauthOnly, false);
  assert.equal(kimi?.tokenFrom, "request-auth");
  assert.equal(kimi?.buildRequest("tok", undefined, undefined)?.url, KIMI_USAGE_URL);
  assert.deepEqual(kimi?.parse({ usage: { limit: "10", used: "5" } }, NOW)?.windows.map((w) => w.id), ["weekly"]);
  assert.equal(matchExtraApiKeySpec("kimi-coding-2", { baseUrl: "https://api.kimi.com" })?.name, "kimi-coding-2", "没起名用 ID");

  const zai = matchExtraApiKeySpec("zai-2", { models: [{ id: "glm-5", baseUrl: "https://api.z.ai/api/paas/v4" }] });
  assert.equal(zai?.id, "zai-2");
  assert.equal(zai?.name, "GLM（Z.AI）");
  assert.equal(zai?.buildRequest("tok", undefined, undefined)?.url, ZAI_USAGE_URL);
  const bigmodel = matchExtraApiKeySpec("zai-coding-cn-2", { baseUrl: "https://open.bigmodel.cn/api/paas/v4" });
  assert.equal(bigmodel?.id, "zai-coding-cn-2");
  assert.equal(bigmodel?.name, "GLM（智谱）");
  assert.equal(bigmodel?.buildRequest("tok", undefined, undefined)?.url, BIGMODEL_USAGE_URL);
  assert.equal(matchExtraApiKeySpec("other", { baseUrl: "https://api.example.com" }), null);
  assert.equal(matchExtraApiKeySpec("other", { baseUrl: "not a url" }), null);
  assert.equal(matchExtraApiKeySpec("other", null), null);

  const root = tmpRoot();
  const modelsPath = path.join(root, "models.json");
  try {
    assert.deepEqual(discoverExtraProviders(modelsPath), [], "缺失文件返回空");
    fs.writeFileSync(modelsPath, "\uFEFF" + JSON.stringify({
      providers: {
        "kimi-coding": { baseUrl: "https://api.kimi.com/coding/v1" },
        "kimi-coding-2": { name: "Kimi 小号", baseUrl: "https://api.kimi.com/coding/v1" },
        "zai-2": { baseUrl: "https://api.z.ai/api/paas/v4" },
        "zai-coding-cn-2": { models: [{ id: "glm-5", baseUrl: "https://open.bigmodel.cn/api/paas/v4" }] },
        other: { baseUrl: "https://api.example.com" },
      },
    }));
    assert.deepEqual(discoverExtraProviders(modelsPath).map((p) => [p.id, p.name]), [
      ["kimi-coding-2", "Kimi 小号"],
      ["zai-2", "GLM（Z.AI）"],
      ["zai-coding-cn-2", "GLM（智谱）"],
    ]);
    fs.writeFileSync(modelsPath, "{坏");
    assert.deepEqual(discoverExtraProviders(modelsPath), [], "损坏 JSON 不崩");
    fs.writeFileSync(modelsPath, JSON.stringify({ providers: [] }));
    assert.deepEqual(discoverExtraProviders(modelsPath), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("多号快照：Kimi / GLM 额外账号各自查询写入；删号后从快照清除，保留仍存在与不认识的条目", async () => {
  const root = tmpRoot();
  const file = snapshotPaths(root).snapshot;
  const modelsPath = path.join(root, "models.json");
  const writeModels = (providers: Record<string, unknown>) => fs.writeFileSync(modelsPath, "\uFEFF" + JSON.stringify({ providers }));
  const kimiBody = { usage: { limit: "100", used: "25", resetTime: "2026-12-27T00:00:00Z" } };
  const zaiBody = (percent: number) => ({ data: { level: "pro", limits: [{ type: "TOKENS_LIMIT", percentage: percent, nextResetTime: NOW + 3_600_000 }] } });
  const creds: Record<string, StoredCredentialInfo> = {
    "kimi-coding-2": { type: "api_key" },
    "zai-2": { type: "api_key" },
    "zai-coding-cn-2": { type: "api_key" },
  };
  const fetchJson = async (url: string) => {
    if (url === KIMI_USAGE_URL) return { status: 200, body: kimiBody };
    if (url === ZAI_USAGE_URL) return { status: 200, body: zaiBody(30) };
    if (url === BIGMODEL_USAGE_URL) return { status: 200, body: zaiBody(60) };
    throw new Error("unexpected url");
  };
  try {
    writeModels({
      "kimi-coding-2": { name: "Kimi 小号", baseUrl: "https://api.kimi.com/coding/v1" },
      "zai-2": { baseUrl: "https://api.z.ai/api/paas/v4" },
      "zai-coding-cn-2": { models: [{ id: "glm-5", baseUrl: "https://open.bigmodel.cn/api/paas/v4" }] },
    });
    const d1 = deps({ creds, fetchJson, providers: [...PROVIDERS, ...discoverExtraProviders(modelsPath)] });
    const first = await refreshSnapshot(file, d1, 60_000);
    assert.deepEqual(Object.keys(first.providers).sort(), ["kimi-coding-2", "zai-2", "zai-coding-cn-2"]);
    assert.deepEqual(Object.fromEntries(d1.calls.map((c) => [c.url, c.headers.Authorization])), {
      [KIMI_USAGE_URL]: "Bearer " + SECRET,
      [ZAI_USAGE_URL]: SECRET,
      [BIGMODEL_USAGE_URL]: SECRET,
    });
    assert.deepEqual(d1.authCalls.sort(), ["kimi-coding-2", "zai-2", "zai-coding-cn-2"]);
    assert.equal(first.providers["zai-2"].ok && first.providers["zai-2"].windows[0].percent, 30);
    assert.equal(first.providers["zai-coding-cn-2"].ok && first.providers["zai-coding-cn-2"].windows[0].percent, 60);
    assert.equal(first.providers["kimi-coding-2"].ok && first.providers["kimi-coding-2"].windows[0].percent, 25);
    assert.ok(!fs.readFileSync(file, "utf8").includes(SECRET));

    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    raw.providers["future-thing"] = { ok: true, fetchedAt: NOW, windows: [] };
    fs.writeFileSync(file, JSON.stringify(raw));

    writeModels({
      "zai-2": { baseUrl: "https://api.z.ai/api/paas/v4" },
      "zai-coding-cn-2": { models: [{ id: "glm-5", baseUrl: "https://open.bigmodel.cn/api/paas/v4" }] },
    });
    const creds2: Record<string, StoredCredentialInfo> = { "zai-2": { type: "api_key" }, "zai-coding-cn-2": { type: "api_key" } };
    const d2 = deps({ creds: creds2, fetchJson, providers: [...PROVIDERS, ...discoverExtraProviders(modelsPath)] });
    const second = await refreshSnapshot(file, d2, 60_000);
    assert.equal(second.providers["kimi-coding-2"], undefined, "删掉的号从快照清除");
    assert.ok(second.providers["zai-2"]);
    assert.ok(second.providers["zai-coding-cn-2"]);
    assert.ok(second.providers["future-thing"], "不认识的条目保留");

    writeModels({});
    const d3 = deps({ creds: {}, fetchJson, providers: [...PROVIDERS, ...discoverExtraProviders(modelsPath)] });
    const third = await refreshSnapshot(file, d3, 60_000);
    assert.deepEqual(Object.keys(third.providers), ["future-thing"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("接线：未显式传 providers 时动态发现额外账号；models.json 配了 apiKey 视为有凭据，删号后清掉", async (t) => {
  resetXhQuotaScheduler();
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const root = tmpRoot();
  const modelsPath = path.join(root, "models.json");
  const authPath = path.join(root, "auth.json");
  const handlers: Record<string, (event: unknown, ctx: unknown) => Promise<void>> = {};
  const pi = { on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<void>) => { handlers[name] = fn; } };
  const authCalls: string[] = [];
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const registry = { getProviderAuth: async (id: string) => { authCalls.push(id); return { auth: { apiKey: SECRET } }; } };
  try {
    fs.writeFileSync(authPath, "{}");
    fs.writeFileSync(modelsPath, "\uFEFF" + JSON.stringify({
      providers: {
        "kimi-coding-2": { name: "Kimi 小号", baseUrl: "https://api.kimi.com/coding/v1", apiKey: "$KIMI_SECOND_KEY" },
        "zai-2": { baseUrl: "https://api.z.ai/api/paas/v4", apiKey: "sk-literal-$$key" },
      },
    }));
    createXhQuota(pi as never, {
      piAgentRoot: root,
      fetchJson: async (url, headers) => {
        calls.push({ url, headers });
        return url === KIMI_USAGE_URL
          ? { status: 200, body: { usage: { limit: "100", used: "25" } } }
          : { status: 200, body: { data: { limits: [{ type: "TOKENS_LIMIT", percentage: 40, nextResetTime: NOW + 3_600_000 }] } } };
      },
      now: () => NOW,
    });
    await handlers.session_start({}, { modelRegistry: registry });
    t.mock.timers.tick(START_DELAY_MS);
    await waitXhQuotaIdle();
    const first = readSnapshot(snapshotPaths(root).snapshot);
    assert.deepEqual(Object.keys(first.providers).sort(), ["kimi-coding-2", "zai-2"]);
    assert.deepEqual(authCalls.sort(), ["kimi-coding-2", "zai-2"]);
    assert.deepEqual(Object.fromEntries(calls.map((c) => [c.url, c.headers.Authorization])), {
      [KIMI_USAGE_URL]: "Bearer " + SECRET,
      [ZAI_USAGE_URL]: SECRET,
    });

    fs.writeFileSync(modelsPath, JSON.stringify({ providers: { "zai-2": { baseUrl: "https://api.z.ai/api/paas/v4", apiKey: "$ZAI_SECOND_KEY" } } }));
    await handlers.agent_end({}, { modelRegistry: registry });
    t.mock.timers.tick(5_000);
    await waitXhQuotaIdle();
    const second = readSnapshot(snapshotPaths(root).snapshot);
    assert.deepEqual(Object.keys(second.providers), ["zai-2"]);
    assert.equal(second.providers["zai-2"]?.ok, true);
  } finally {
    resetXhQuotaScheduler();
    t.mock.timers.reset();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
