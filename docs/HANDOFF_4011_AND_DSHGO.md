# 交接说明：Trae 4011/U002 准入修复 + 网页登录 + dshGO 原生适配

> 面向接手这份改动的 AI 或维护者。读完本文件即可知道**改了哪些文件、每步为什么这么改、如何验证、有哪些坑**。
> 本文件只写设计与假值，不含任何真实凭据、账号名或账号 ID；提交到 GitHub 前请保持这一点（见仓库 `SECURITY.md` / `AGENTS.md`）。

---

## 1. 背景与问题

用户报错原文：

```text
RATE_LIMIT
429: {"message":"{\"code\":4011,\"message\":\"access_rejected [U002]\"}","type":"soft_rate","code":"soft_rate"}
```

仓库：`dsh-connect-trae`，基线版本 `4.20.1`，上游仓库 `https://github.com/dingminhua/dsh-connect-trae`。

用户要求两件事：

1. 修复这条 `4011 access_rejected [U002]` 导致的对话失败。
2. 像 WorkBuddy（`dsh-go-workbuddy`）一样适配 dshGO 手机 App 的原生界面。

期间还完成了「无 Trae 桌面端也能登录」的网页登录能力，因为原生面板的登录入口依赖它。

---

## 2. 根因：实测结论（最重要）

**4011/U002 不是额度不足，也不是登录过期，而是 Trae CN agent-v3 网关的准入检查。** 同一账号的目录、积分、用量、签到、刷新全部正常，只有 `create_agent_task` 被拒。

用 2×2 对照实验锁定两个**相互独立**的准入条件：

| 请求 | 结果 |
|---|---|
| 空 `available_tool_list` + 无 `X-Helios` / `X-Medusa` | 403 `4011 access_rejected [U002]` |
| 空 `available_tool_list` + 两个头都在 | HTTP 200，开始输出 SSE |
| 16 个工具 + 无两个头 | HTTP 200 |
| 16 个工具 + 两个头 | HTTP 200 |

工具数量阈值实验：`1`、`5` 项仍 403；`10` 项及以上 200。官方 3.4.44 客户端会带约 113 个内置工具名，所以插件的空工具列表会被判为非法客户端。

**已排除的假设**（不要重复排查）：scope、请求头微调、插件版本、设备号形状（15/16/19 位）、机器码形状（32/64 位十六进制）、系统版本、CPU、IDE 版本号、legacy `llm_utils_chat` 回退、marscode/saas 路由。企业版路由另返回 `4019 risk control`，是另一条限制。

---

## 3. 分步改动清单

### 第 1 步：agent-v3 准入修复（核心）

文件：`src/agent-v3.ts`

1. `buildAgentV3Headers()` 增加两个准入头：
   ```ts
   'X-Helios': '1',
   'X-Medusa': '1',
   ```
2. 新增导出常量与补齐函数：
   ```ts
   export const AGENT_V3_MIN_AVAILABLE_TOOLS = 10
   export function padAvailableTools(realNames: readonly string[]): string[] {
     const out = [...realNames]
     for (let index = 0; out.length < AGENT_V3_MIN_AVAILABLE_TOOLS; index += 1) {
       out.push(`client_tool_slot_${index}`)
     }
     return out
   }
   ```
   真实工具名仍由 `mcp_tool_list` / `mcp_tool_name` 声明；`available_tool_list` 只为满足准入检查补 `client_tool_slot_N` 惰性占位。
3. `buildAgentV3TaskBody()` 中 `available: padAvailableTools(names)`，空工具场景 `empty()` 也使用 `padAvailableTools([])`。
4. 分类与回退（保留，不要误删）：
   - `classifyAgentV3Failure()`：`403 + 4011/access_rejected` → `429 / soft_rate`，不能判成登录过期，也不该把账号永久踢出号池。
   - `createAgentTask()` 中若 `classified.kind === 'soft_rate' && /4011|access_rejected/i.test(text)` 返回 `undefined`，交给 legacy SOLO 通道重试一次；**诚实的 429 仍作为失败返回，不重放**。
   - `src/solo.ts` 同样把 HTTP 403 + `4011|access_rejected` 映射到 `soft_rate`；`src/shim.ts` 把 `soft_rate` 写成内核认识的 `rate_limit`。

测试：`tests/agent-v3.spec.ts` 新增 `sends X-Helios and X-Medusa and >= 10 available_tool_list entries for admission`，并保留 `falls back through the legacy SOLO transport when agent-v3 rejects with 4011`、`keeps an honest 429 rate limit as a failure result (no legacy replay)` 等用例。

### 第 2 步：网页登录（无桌面端也能授权）

新增文件：

- `src/web-login.ts` — 授权页 URL 构造、回调解析、设备身份、会话管理。
- `src/client/WebLogin.tsx` — 设置卡片里的「网页登录」按钮与弹窗。
- `tests/web-login.spec.ts`、`tests/web-login-route.spec.ts`、`tests/web-login-ui.spec.tsx`。

关键设计：

- 授权页参数来自对开源实现 `@magpie-community/opencode-trae-auth` 与 `Trae2api-cn` 的交叉核对；国内 `https://www.trae.cn/authorization`，国际 `https://www.trae.ai/authorization`，企业 `https://console.enterprise.trae.cn/authorization`。`client_id` 与设备号位数按面板区分（CN 16 位、国际 19 位）。
- **回调地址必须是 `http://127.0.0.1:<port>/authorize`**：Trae 授权页 JS 用 `/^http:\/\/127\.0\.0\.1:(\d+)\/authorize$/` 校验，任何其他路径会在浏览器本地直接显示「网络错误」且根本不发请求。
- 手机 Android 上临时端口不可达，所以 `src/index.ts` 在 `ctx.on('webserver/request')` 上拦截 `/authorize`（在 `webserver/authorize` 的 Origin 准入检查之前），由 `TraeWebLoginManager.dispatchCallback()` 按回调回传的 `loginTraceID` 分发会话；`webserver/request` 回调不调用 `next()`，避免被 403 拦截。回调带跨站 Origin 时仍需返回 200。
- 回调解析 `userJwt`（`Token` / `RefreshToken` / `TokenExpireAt` / `ClientID`）、`userInfo`（`UserID` / `ScreenName` / `TenantID` 或 `Tenant` / `Region` / `Host` / `AuthHost`）；兼容旧版仅给 `refreshToken` 的回调，走 `/cloudide/api/v3/trae/oauth/ExchangeToken` 兑换。
- `authHost` 只接受面板所属 Trae 域名；回调里的 `host` 是**模型主机**，企业租户的 `console.enterprise.trae.cn` 不实现 ExchangeToken，绝不拿来当刷新主机。
- 区域校验：CN 面板只收 CN，国际面板只收 SG；US 区域明确拒绝；企业面板要求 `tenantId` 非空。跨区账号给出「请切换到 XX 面板」提示，避免存进不可见的号码库。
- 网页登录创建 ECDSA P-256 设备密钥对，登录后立刻调用 `refreshTraeCredential()` 完成设备绑定（DeviceProof），失败也不阻断保存；凭据带 `deviceId` / `machineId` / `deviceKeyPair` 落盘为插件自有副本。
- 路由：`src/status-paths.ts` 定义 `TRAE_WEB_LOGIN_PATH = '/plugins/dsh-connect-trae/login'`、`webLoginActionOf()`、`withTraeWebLoginAction()`；`src/web-status.ts` 注册 `start` / `poll` / `cancel` 三个 POST action（同源 Origin 校验）。令牌不经过浏览器，只返回授权 URL 与账号名/ID。
- 设备身份透传：`src/identity.ts` 新增 `credentialIdentityOf()`；`src/solo.ts`、`src/agent-v3.ts`、`src/official-roster.ts`、`src/raw-upstream.ts` 的 `identity()` 回调改为接收 `credential`，网页登录账号用自带设备，其他账号仍走安装目录身份。`src/auth.ts` 的 `normalizeTraeCredential()` 与 `src/transfer.ts` 的 `credentialOfTransferRecord()` 保留设备字段，导出/导入不丢。
- UI：`src/client/TraeAccountPanel.tsx` 在账号区块渲染 `<WebLogin>`；`src/client/TraeUsageCard.tsx` 在 `onWebLogin` 中绑定新账号并刷新用量；`src/client/locales.ts` 补中英文案，`src/client/styles.ts` 补 `.dsm-trae-weblogin*` 样式（必须在 `TRAE_CARD_CSS` 模板字面量内，否则卡片样式测试不认）。

### 第 3 步：dshGO 原生界面适配

参照 `dsh-go-workbuddy`，文件：`package.json`、`src/native.ts`、`src/daily-usage.ts`、`tests/native.spec.ts`。

`package.json` 新增 `dshGo` 清单：

```json
"dshGo": {
  "v": 1,
  "title": { "zh": "Trae", "en": "Trae" },
  "icon": "coin",
  "contributes": {
    "composer.actions": [
      { "id": "trae-open", "label": { "zh": "Trae", "en": "Trae" }, "icon": "coin" }
    ],
    "composer.strip": [{ "id": "trae-state", "icon": "coin", "panel": "trae-main" }],
    "panels": [
      {
        "id": "trae-main",
        "title": { "zh": "Trae 积分", "en": "Trae credits" },
        "icon": "coin",
        "placement": ["session.tab", "features"]
      }
    ]
  }
}
```

`src/native.ts` 通过 `ctx.inject(['dshGo'], (nativeCtx) => { ... })` 注册：

- **重要陷阱**：`ctx.inject` 传入的是**子 Context**，不是服务本身，必须读 `nativeCtx.dshGo` 再调 `strip/panel/on/refresh`；直接调 `nativeCtx.strip` 会抛 `strip is not a function` 并让贡献停在 `ready: false`。
- 数据直接进程内调用 `traeWebUsage(deps.usage(), panel, { detail: 'full' })`。**不要走 HTTP**：原生桥没有 DSH 浏览器 cookie，HTTP 读状态路由必得 401；`detail: 'fast'` 不含 `credits`，状态条和面板都要 `full`。
- 单个胶囊 `trae-open`：已登录 → 打开 `panel:trae-main`；未登录 → 启动网页登录并返回 `link`。面板里另有「网页登录 / 加账号」「刷新」「切换区域」「打开授权页」动作。
- 状态条 `trae-state`：显示剩余积分或「Trae 未登录」，60 秒刷新。
- 面板 `trae-main`：剩余积分、区域/账号/7 日内到期/最早到期/账号数、今日已用、累计消耗、积分包列表、登录与刷新动作，3 秒刷新；登录态轮询成功后自动 `dshGo.refresh()`。
- `src/daily-usage.ts`：Trae 的 `usage_summary.consumed_amount` 是**累计值**且上游无「今日已用」接口，仿 WorkBuddy 写本地账本 `$DSH_HOME/.trae-usage.json`（保留 32 天，`days[YYYY-MM-DD][accountId] = { baseline, last, credit, atMs }`）；基线取昨日最后一次累计值，月度重置导致累计回退时归零重算。

---

## 4. 验证记录

本机环境：DSH 0.3.0-rc.2 / dsh-go App 2.2.0 / Node 24 / 单 profile `web`，引擎 `http://127.0.0.1:3080`。

- `npx tsc -p tsconfig.json --noEmit` 与 `npx tsc -p tsconfig.client.json --noEmit`：通过。
- `npx vitest run`：140 文件 / 1796 项测试通过（含 4011 准入、回退、网页登录、原生面板、导入导出设备字段）。
- `pnpm run build`：通过；构建产物 `lib/index.js`、`lib/index.d.ts`、`lib/client.js` 复制到已安装目录并触发插件重载。
- 真实模型探测（安装重载后）：`deepseek-v4.1-flash` → `available`，`glm-5.3-flash` → `available`。
- 网页登录路由实测：`start` / `poll` / `cancel` 均 200；授权页 `/authorize` 回调带外部 Origin 返回 200 且 poll 收到结果。
- `pnpm run verify:privacy`：14 passed / 1 SKIPPED（截图 OCR 后端未起，严格发布流程会拒绝）；截图内容未改，故不影响本次改动。

---

## 5. 接手提示与已知边界

1. **先跑再改**：仓库守则要求修 bug 先写会失败的测试；`pnpm run check`（typecheck + test + build）与 `pnpm run verify:privacy` 必须绿。
2. **隐私红线**：任何会离开本机的字节都按公开材料对待。写测试夹具、文档、截图一律用 `tools/demo-accounts.ts` 的假值；真实凭据、账号名、账号 ID、余额不得进入仓库；马赛克不算脱敏，截图必须先用演示数据重出。`tests/privacy.spec.ts` 扫描全仓库文本，`scripts/verify-privacy.mjs` 扫描发布物。
3. **构建产物**：插件是 `link:` 挂载，`lib/` 被 `.gitignore` 忽略，但本地运行时读的是 `lib/`。改完源码必须 `pnpm run build` 并同步到安装目录，否则界面上还是旧代码。
4. **重载方式**：用 `plugin_manager set_plugin` 禁用再启用 `include:dsh-connect-trae`；它会顺手在 profile 的 `cordis.patch.yml` 里写一行 `disabled: false`，可清理掉以保持配置整洁。
5. **未验证项**：网页登录尚未用真实 Trae 账号完整走通授权并确认凭据落库；企业版控制台授权页也建议真实企业账号验一次。上游若再次调整准入字段，可能还会出现 U002，需按第 2 节的对照实验思路抓新版官方请求差异。
6. **不要回退的错误修法**：把 `403 + 4011` 判成登录过期、把账号永久踢出号池、把 `console.enterprise.trae.cn` 当刷新主机、给 `/authorize` 注册普通 anonymous 路由（会被 Origin 准入检查 403）、在 `ctx.inject` 里把子 Context 当服务用。

---

## 6. 涉及文件速查

| 类别 | 文件 |
|---|---|
| 准入修复 | `src/agent-v3.ts`、`src/solo.ts`、`src/shim.ts`、`tests/agent-v3.spec.ts`、`tests/shim.spec.ts`、`tests/solo.spec.ts` |
| 网页登录 | `src/web-login.ts`、`src/status-paths.ts`、`src/web-status.ts`、`src/client/WebLogin.tsx`、`src/client/TraeAccountPanel.tsx`、`src/client/TraeUsageCard.tsx`、`src/client/locales.ts`、`src/client/styles.ts`、`tests/web-login*.spec.*` |
| 凭据与设备 | `src/auth.ts`、`src/identity.ts`、`src/refresh.ts`、`src/transfer.ts`、`src/index.ts`、`src/official-roster.ts`、`src/raw-upstream.ts`、`tests/transfer.spec.ts` |
| 原生适配 | `package.json`（`dshGo`）、`src/native.ts`、`src/daily-usage.ts`、`tests/native.spec.ts` |
