# pi-xh-quota

> 查询订阅账号用量（5 小时 / 每周 / 每月），写成快照文件供 Oxherd 显示。
>
> Subscription usage (5h / weekly / monthly) for Claude, ChatGPT, Copilot, Google AI Ultra, Kimi and GLM, written to a JSON snapshot.

本扩展是 Oxherd 桌面应用（基于 Pi 的 Windows 桌面端）的一部分：它把结果写成文件，由 Oxherd 的网关读取并在界面上显示。单独安装也能运行，但只会生成文件，终端里没有可见效果。

## 功能

- 支持：Claude Pro/Max、ChatGPT Plus/Pro（Codex 登录）、GitHub Copilot、Google AI Ultra、Kimi Code、GLM Coding Plan（Z.AI / 智谱）。
- 多账号：除内置 ID 外，`models.json` 里另起的账号只要地址主机是 `api.kimi.com`、`api.z.ai` 或 `open.bigmodel.cn`，会按地址识别并各自查询、分别写入快照（例如 `kimi-coding-2`、`zai-2`、`zai-coding-cn-2`）；账号从配置里删掉后自动从快照移除。
- 凭据一律经 Pi 取：请求时凭据用 `ctx.modelRegistry.getProviderAuth()`，令牌过期由 Pi 自己带锁刷新；本扩展从不刷新令牌，也不写 `auth.json`。
- 只在用订阅账号登录时才查；按量付费的 Key 查不到套餐用量时不记录。
- 结果写到 `~/.pi/agent/xh-quota/usage.json`，只含百分比、重置时间、套餐名和中文错误原因，不含任何密钥或接口原文。
- 查询临时失败（限流、断网等）时保留上次查到的用量，`fetchedAt` 仍是那次的时间，另记 `stale`（失败时刻和原因）；登录失效、订阅停用等仍记为错误。
- 查询时机：会话启动后、每轮回复结束后（同一服务 2 分钟内不重查）、每 10 分钟；`xh-quota/refresh-request.json` 被改写时立即重查。

## 安装

```bash
pi install git:github.com/XRH66/pi-xh-quota
```

更新：`pi update git:github.com/XRH66/pi-xh-quota`。改动见 [CHANGELOG.md](CHANGELOG.md)。

需要 Pi（`@earendil-works/pi-coding-agent`）1.10 或更高版本。在 Windows 11 x64 上开发与测试。

## 开发与测试

用 Node.js 24 自带的测试运行器（直接运行 TypeScript，无需安装依赖）：

```bash
npm test
```

## 致谢

各服务的接口地址与字段参照 [mtrojnar/pi-usage](https://github.com/mtrojnar/pi-usage)（MIT）和 [patrick-lindemann/pi-extensions](https://github.com/patrick-lindemann/pi-extensions) 的 usage 包核对；代码为本项目自写。

## 许可证

[MIT](LICENSE) © 2026 XRH66
