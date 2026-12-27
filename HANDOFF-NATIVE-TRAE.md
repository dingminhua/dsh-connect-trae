# 交接说明：Trae 插件 dsh-go 原生入口与 WorkBuddy 风格面板

> 给接手发布/复核的 AI 的一页文件。读完这一份即可知道：这次改了什么、为什么这么改、改了哪些文件、怎么验证、怎么在 GitHub 发布，以及还差什么。
> 本文件不含任何真实账号名、账号 ID、余额、token 或本机私有路径；示例值全部来自 `tools/demo-accounts.ts` 的合成值。

---

## 1. 一句话目标

把 `dsh-connect-trae` 在 dsh-go 手机原生界面里的入口收敛为**一个输入框上方胶囊「Trae」**，并把原生面板改成与 WorkBuddy 一致的积分布局，补上「即将过期」和「今日已用」两项数据。

---

## 2. 改动文件清单（本次改动核心）

| 文件 | 状态 | 作用 |
| --- | --- | --- |
| `src/daily-usage.ts` | **新增** | 今日已用本地记账（138 行） |
| `src/native.ts` | **重写** | 单胶囊 `trae-open` + 状态条 `trae-state` + 面板 `trae-main`（317 行） |
| `tests/native.spec.ts` | **更新** | 4 个原生用例 + 今日已用记账用例 |
| `package.json` | **更新** | `dshGo.contributes` 收敛为 1 胶囊 + 1 状态条 + 1 面板 |
| `src/index.ts` | 未改（已有接线） | 第 2908 行调用 `applyNative(ctx, { usage: () => nativeUsageDeps, webLogin })` |
| `lib/index.js` `lib/index.d.ts` `lib/client.js` | **重新构建** | `pnpm run build` 产物（`link:` 挂载，必须重构建） |

`dshGo.contributes` 的最终形态（发布前核对）：

```json
{
  "composer.actions": [
    { "id": "trae-open", "label": { "zh": "Trae", "en": "Trae" }, "icon": "coin" }
  ],
  "composer.strip": [{ "id": "trae-state", "icon": "coin", "panel": "trae-main" }],
  "panels": [
    { "id": "trae-main", "title": { "zh": "Trae 积分", "en": "Trae credits" },
      "icon": "coin", "placement": ["session.tab", "features"] }
  ]
}
```

已移除的旧贡献：`trae-login`、`open-trae-login`（只剩 `tests/native.spec.ts` 里两条断言确认它们不存在）。

---

## 3. 设计决策与坑（给接手者避坑）

### 3.1 为什么只有一个胶囊
之前拆成「Trae」+「登录」两个胶囊，用户要求「把登录胶囊并入 trae，UI 模仿 WorkBuddy」。现在 `trae-open` 的行为与 WorkBuddy 的 `login` 一致：
- 已登录 → 返回 `{ open: 'panel:trae-main' }`；
- 未登录 → 直接 `webLogin.start(panel)`，返回授权链接并启动 3 秒后台轮询；回调落地后自动 `dshGo.refresh('trae-state')` 与 `dshGo.refresh('trae-main')`。
- 面板内仍保留「网页登录 / 加账号」动作，加账号无需第二个胶囊。

### 3.2 `ctx.inject(['dshGo'], fn)` 传的是子 Context
**不要**在回调里直接调 `nativeCtx.strip(...)` / `nativeCtx.panel(...)`，会抛 `strip is not a function`，宿主半侧加载失败、所有贡献 `ready: false`。正确写法：

```ts
ctx.inject(['dshGo'], (nativeCtx) => {
  const dshGo = (nativeCtx as unknown as { dshGo: unknown }).dshGo as { ... }
  dshGo.strip(...)
})
```

### 3.3 原生侧必须进程内调用，不能走 HTTP
`traeWebUsage(deps.usage(), panel, { detail: 'full' })` 直接调用，与网页设置卡片共用同一个构造器。原生桥接没有 DSH 浏览器会话 cookie，经 webServer 读同一路由会被宿主鉴权挡成 401。测试 `tests/native.spec.ts` 里用 `vi.stubGlobal('fetch', ...)` 断言 `fetch` 一次都没被调用。

另外 `detail='fast'` 不含 `credits`，状态条和面板都要展示实时积分，所以固定传 `detail: 'full'`。

### 3.4 「今日已用」为什么需要本地记账
Trae 上游 `usage_summary.consumed_amount` 是**累计值**，没有「今日消耗」接口；直接显示会把累计当当天。WorkBuddy 也是用本地账本回答「今日已用」。

`src/daily-usage.ts` 的规则：
- 账本路径 `join(process.env.DSH_HOME || join(homedir(), '.dsh'), '.trae-usage.json')`，结构 `days[YYYY-MM-DD][accountId] = { baseline, last, credit, atMs }`，只保留最近 32 天。
- 当天已有记录 → 沿用其 `baseline`；否则用昨天最后一次 `last` 作为基线（中途启动也能算出全天消耗）；若无昨天记录 → 首读值当基线，今日为 0。
- 累计值低于昨天 `last`（月度积分包重置）→ 基线归零，避免负数，`source: 'reset'`。
- 原子写（临时文件 + rename），写失败静默吞掉，遥测账本绝不能影响对话或面板。
- 状态条每 60 秒、面板每 3 秒各记录一次读数，两者共用同一账本；`recordDailyConsumed` 在 `strip` 与 `panel.data` 中都被调用。

### 3.5 「即将过期」口径
直接取 `credits.expiry.within7d`：`${fmt(within7d.total)} 积分 · ${within7d.packs} 个包`；「最早到期」取 `within7d.earliestExpiresAtMs`（`M/D` 显示）。与网页端同口径。

### 3.6 面板结构（`trae-main`）
- 顶部 `actions`：网页登录 / 加账号
- `metric`：剩余积分（`totalText` / `totalTone` / `totalCaption` 账号名）
- `keyValue`：区域、账号、即将过期、最早到期、账号数
- `keyValue`：今日已用、累计消耗
- `list`：积分包（过滤 `remain > 0`，按到期时间升序，最多 8 条）
- `callout`：数据来源提示
- `actions`：刷新、切换国内/国际版、打开授权页
- `callout`：指向网页版「我的 → 设置 → Trae」

所有用户可见文案有中英双语（`isZh(caps)` / `isZh(event)`）。

---

## 4. 验证记录（本机实测）

| 检查 | 结果 |
| --- | --- |
| `pnpm run typecheck` | 通过 |
| `pnpm exec vitest run tests/native.spec.ts` | 4 tests passed |
| `pnpm run test` | 140 文件 / 1798 测试；`tests/card-subscription.spec.tsx` 1 条在并发全量下偶发超时，单独重跑 7/7 通过（与本次改动无关） |
| `pnpm run build` | `lib/index.js` 750.96 kB、`lib/index.d.ts` 258.62 kB，5.0s |
| `pnpm run verify:privacy` | 14 项通过，1 项 OCR `SKIP`（本机无 traineddata；**发布门禁 `DSH_STRICT_PRIVACY=1` 会拒绝 SKIP，需在 CI 或有 traineddata 的环境重跑**） |
| dsh-go 插件检查器 `node ~/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs <dir> --load` | 原生界面显示：胶囊 1 · 状态条 1 · 面板 1；宿主半侧 3 项可用，`issues=[]` |
| 真实手机界面点击 | **未完成**（引擎重启被权限拒绝，待接手者补做） |

> 隐私守则见 `AGENTS.md` 与 `SECURITY.md`：任何离开本机的字节按公开材料对待；截图必须用 `tools/demo-accounts.ts` 的演示数据重出，马赛克不算脱敏；`LICENSE` 版权署名与 `@dmh2002/` 公开 npm scope 必须保留。

---

## 5. GitHub 发布步骤

当前 `package.json` 版本 `4.20.1`，`CHANGELOG.md` 顶部已有 `## 4.20.1 (2026-12-25)`，对应的是上游 UID 融合与 agent-v3 修复，**本次原生入口改动尚未写入 CHANGELOG**。

1. **先定版本**：若本次作为新版本发布，把 `package.json` 的 `version` 升到下一版本（如 `4.20.2`），并在 `CHANGELOG.md` 顶部新增一节，**日期填实际发布日期**（不要留 unreleased）。草稿见第 6 节。
2. **复议隐私**：跑 `pnpm test` 与 `pnpm run verify:privacy`，OCR 不能是 `SKIP`；再 `npm pack --dry-run` 确认清单里没有 `tests/`、`scripts/verify-release.mjs`，`scripts/verify-windows.mjs` 是有意随包的。
3. **独立审查 diff**：确认没有真实账号名/ID/余额/token/个人路径混入（含本文件与注释）。
4. **一次提交 + tag**（版本号、CHANGELOG 日期、README 必须同一个提交）：
   ```sh
   git add -A
   git commit -m "feat(dsh-go): 合并 Trae 登录胶囊为单入口并模仿 WorkBuddy 面板"
   git tag -a v4.20.2 -m "v4.20.2: 原生单入口与 WorkBuddy 风格积分面板"
   git push origin main
   git push origin v4.20.2
   ```
5. **npm publish 由维护者本人执行**（2FA 窗口短，AI 不代跑）；完成后用 `npm view dsh-connect-trae versions` 判成功，别只看 publish 退出码。
6. **GitHub Release**：正文复用 `CHANGELOG.md` 当版一节，附 `v上一版...vX.Y.Z` 比较链接。

完整流程以 `RELEASING.md` 为准。

---

## 6. CHANGELOG 条目草稿

```markdown
## 4.20.2 (YYYY-MM-DD)

### Features

#### dsh-go 原生入口合并为单一 Trae 胶囊，面板模仿 WorkBuddy

此前输入框上方将「Trae」与「登录」拆成两个胶囊，入口冗余且面板信息少于网页版。现在收敛为单一 `trae-open` 胶囊：已登录时直接打开 `trae-main` 积分面板，未登录时直接发起网页登录，登录回调落地后自动刷新状态条与面板；「网页登录 / 加账号」仍保留在面板内，加账号无需第二个胶囊。

`trae-main` 改为 WorkBuddy 风格布局：剩余积分大卡、区域/账号/即将过期/最早到期/账号数、今日已用/累计消耗、积分包列表及刷新/切换区域/打开授权页操作。「即将过期」取 `credits.expiry.within7d`，与网页端同口径。

Trae 上游只提供累计消耗，没有「今日已用」字段。新增 `src/daily-usage.ts` 本地账本（`$DSH_HOME/.trae-usage.json`，按 `日期 × accountId` 记录基线，保留 32 天，原子写）：以昨日最后一次读数为当日基线，月度积分包重置导致累计值回落时基线归零，避免显示负数。状态条每 60 秒、面板每 3 秒采样一次。

验证：`pnpm run check` 与 `tests/native.spec.ts` 通过；dsh-go 检查器报告胶囊 1 · 状态条 1 · 面板 1、`issues=[]`。
```

---

## 7. 交接后仍需完成的动作

1. 把构建产物同步到运行副本：`lib/index.js`、`lib/index.d.ts`、`lib/client.js` → `~/.dsh/profiles/web/node_modules/dsh-connect-trae/lib/`（若用 `link:` 挂载也可直接指向源码树，但必须确认宿主加载的是新 `lib`）。
2. 重启本机引擎让新 `dshGo` 清单生效（之前因权限被拒未完成）。
3. 在手机上实测：输入框上方只有 1 个「Trae」胶囊；点开出现模仿 WorkBuddy 的积分面板，可见「即将过期」与「今日已用」；未登录时点胶囊直接打开授权链接。
4. 若发布到 GitHub，按第 5 节走完版本/CHANGELOG/隐私门禁/提交/tag/Release。
