# Changelog

## 4.20.10 (2027-01-02)

### Fixes

#### CN agent-v5 延迟工具协议修复空 toolUse（issue #187 / PR #188）

4.20.9 把真实工具直接放进 `available_tool_list`，但 Trae v5 对该模型只允许直接调用
`ToolSearch` / `DeferExecuteTool`，真实工具必须经两步延迟调用。模型裸调 `run_code` 时网关会
丢弃调用，却仍返回 `finish_reason: "tool_calls"`，DSH 于是收到一段计划文字后正常结束。

现在 `available_tool_list` 只广告两个发现工具并补足 10 槽，真实工具仍以原名声明在
`mcp_tool_names` / `mcp_tools`；提示词在预算裁剪前预留空间，再加入两步调用规则，4026 的
半预算重试也不会因规则再次超限。若上游仍报告 `tool_calls` 却没有任何调用帧，插件发
`V5_EMPTY_TOOL_CALL` 可重试错误，不再静默完成。真实 CN 验证：`deepseek-v4.1-flash-1214`
与 `DeepSeek-V4-Pro-Official` 的 subagent 委派均首轮返回真实 `tool_calls`。

#### 删除账号墓碑识别桌面端重新登录（issue #191）

墓碑过去只保存账号 id 与删除时间。Trae 桌面端仍登录着该账号时，用户在插件里反复重新登录
也不会清掉墓碑，账号镜像一直被压制。现在删除时保存本次桌面会话的 SHA-256 指纹（只存哈希，
不存 token）；refresh token 轮换代表新会话，会自动清除对应墓碑并重新镜像。同一会话仍被压制，
旧版本没有指纹的墓碑会在首次读取时记录当前会话指纹但仍保持压制，后续重新登录即可自动清除，
避免升级后误复活账号。

#### 长会话输入风控给出可读恢复路径（issue #189）

上游在推理前返回 `finish_reason: "input_sensitive_content"` 时，插件不再只把原始 reason 丢给
DSH，而是提示先 fork 会话再 compact，或开新会话并粘贴当前任务摘要。README 中英说明同步补充：
这是上游输入侧审查，不是插件解析、账号或工具定义故障。

#### 保留 v5 → v3 → legacy 的回退原因，4001 提示刷新目录（issue #191）

CN 聊天在 v5 / v3 都返回 `403 4011 U002` 后，legacy 仍会把最终错误归类为 429；现在错误文本保留
`channel fallback: v5 … -> v3 …` 的原始拒绝原因，避免只看到被改写的限流结论。`4001`
`config_name rejected` 的可读提示也补充「刷新模型目录」，覆盖上游轮换模型 id 的情况。

#### 超过 128 KiB 的 CN v5 请求实测通过（issue #192）

4.20.9 已包含 v5 10 槽准入与 v3 256 KiB 传输副本压缩。本次用 143,364 字符的提示词真实调用
`deepseek-v4.1-flash-1214`，返回 `pong` / `stop`，未再触发 U002。因此不增加报告者建议的 128 KiB
启发式截断；该阈值不是当前 v5 通道的限制。

### Features

#### 每条回复下方显示本轮消耗的 Trae 积分

**背景。** 积分此前只有两个读数：输入框旁的余额、以及设置卡里的用量概览。两者都说「账户还剩多少」，没有一处回答「刚才这一轮花了多少」——而 Trae 是按请求计费的，一轮里工具往返会让模型重入好几次，余额差值既被别的会话污染，也看不到单轮的量级。

**踩过的坑：积分不能挂在 pi-ai 的 usage 上。** 最直接的做法是把积分当 `usage` 的额外字段，随 `token_usage` 帧一起走。实测走不通：`dsh-llm-pi-ai` 的 `mapUsage`（`node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js:1530`）按字段重建 usage，只保留它点名的六个 token 计数，`credits` 这类未知键**必然**被丢掉，到不了助手消息。

**做法。** 分两层：

1. **关联**：`src/turn-credits.ts` 用 `AsyncLocalStorage` 存当前请求的关联 id，`withCreditHeader`（`src/adapter.ts:615`）把它写进本次请求的 `model.headers`——目标是本插件自己的 loopback shim，这个头不出机器，兄弟插件 `dsh-connect-workbuddy` 也用同一招。
2. **回填**：`src/shim.ts` 的 `sseCreditTap`（`:227`）旁路读 SSE 的 `data:` 行，抓出 `usage` 里的积分写进注册表，转发字节不变、异常吞掉；`captureTraeCredits`（`src/adapter.ts:650`）在内核 `StreamChunk` 层把数字补到 `usage.traeCredits` 上。落点是内核的 chunk，不是 pi-ai 的 usage——内核 `dsh-llm/lib/index.js:1047` 是直接赋值 `this._usage = chunk.usage`、`:1147` 原样返回，未知键能一路到会话节点。

**为什么两处都要包。** 内核派发请求有两条路：`prepareCall(...).stream(...)` 与直接 `adapter.stream(...)`。`prepareCall` 返回的 `stream` 走 `streamWithSnapshot`（`:2258-2266`），**不经过** `this.stream`，所以两处都包不会双层，但漏一处就会让数字随宿主走哪条路时隐时现。

**客户端。** `src/client/TurnCredits.tsx` 注册在 `conversation.chat.assistant-actions`（与 workbuddy 同一座位，`order: 36` 紧跟它的 35）。按 `turn` 跨消息累加——一轮里多个请求各自计费，只显示最后一条会把片段当总量。归属判定**不读** `modelSelection` 投影：`traeCredits` 只有本插件写，它的存在本身就是证据；用投影判会在用户切走供应方后把历史轮次全部误藏。三种快照形状（`legacy.nodes`、`nodes.values()`、`nodes` + `order`）都读。文案三态：完整「本轮消耗」、有洞「本轮已报」、上游报 0 单独一句「实际扣费未确认」。小于 0.001 显示 `<0.001` 而不是 `0`。

**测试。** `tests/card-turn-credits.spec.tsx` 16 条：同轮累加、跨轮隔离、`assistant-step` 形态、运行中不渲染、中断转「已报」、非数字算洞、报 0 专用文案、无积分键不渲染、未知消息不渲染、老宿主无 `useChat` 返回 null、小于 0.001 显示 `<0.001`、三种快照形状、累加器共享。

#### 同一轮混用多个渠道时各自分别渲染本渠道积分

**根因（宿主 `0.4.0-rc.2` 实机与会话落盘取证）。** `conversation.chat.assistant-actions` 是 `list` 槽位，宿主在每轮 `turn/end` 投影出 `turn-tail` 后调用一次 `renderSlot('conversation.chat.assistant-actions', { messageId: closing.finalNode.messageId })`，各注册项经 `display: contents` 锚点并排平铺在 `MessageIconActions` 的 flex 行里。两边各自只读自己 adapter 写入的 `usage` 键（本插件 `traeCredits`、兄弟插件 `workbuddyCredits`）时，各自渲染互不争格。实测「同轮用了两个渠道却只显示一个渠道积分」来自两处：

1. **扁平 `assistant` 节点字段位置读错（前端组件 bug）。** 宿主扁平 `AssistantMessageNode`（`dsh-client-ui-conversation` `src/client/contract/records.ts`）把 `messageId` / `turn` / `usage` / `interrupted` 放在节点根上、没有 `data` 字段，而本插件 `assistantOf` 对 `kind === 'assistant'` 只读 `data['turn']` 与 `data['usage']`，导致 `turn` 为 `undefined`、所有扁平节点被整批跳过——即便 `traeCredits` 明明在节点上，Trae 积分也完全不渲染，只剩兄弟插件的读数。
2. **该轮部分 Trae step 的 `usage.traeCredits` 缺失（运行现场）。** 本机 CN 主链路优先走 `agent-v5`（`src/solo.ts`），其上游 `token_usage` 不带积分，需要 `get_session_usage` 按 `history.session_id` 结算。已提交的 `27b31fe` 修复了 `session_id` 来源，但实机会话日志里混用轮次的 `agent-v5` 步骤仍无 `traeCredits` 时，汇总只能是「未知」而不显示；根因是带工具时的多轮续轮结算口径不一致，见下一节，已在本分支一并修复。

**修法。**
- `assistantOf` 统一按「节点根字段优先、`data` 回退」读取扁平 `assistant` 与包裹形态，并检查根上 `status` / `interrupted`；`assistant-step` 的 `turn` 增加 `final.turn` 回退。
- 中断步骤在 `reported === undefined` 提前 `continue` 之前就标记 `incomplete`：请求中断导致积分帧未到时，`amount` 仍如实显示「本轮已报」而不是伪装成完整总量；仅有其它渠道积分键的步骤依旧不写入 `amount`。
- 页脚样式对齐到与兄弟插件一致的 `12px / 18px`、`tabular-nums` 并加 `flex:none`，两个渠道读数在同一 flex 行里并排时字号、数字宽度一致且互不挤压。
- 不读其它插件的注册或组件，仍只在原槽位保留单条注册（`id: dsh-connect-trae-turn-credits`、`order: 36`）。

**测试。** 新增 `tests/multi-channel-turn-credits.spec.tsx`（修复前 3 条失败、修复后全过）：扁平 `AssistantMessageNode` 根字段读取、`assistant-step` 跨渠道累加且只算 `traeCredits`、closing `messageId` 属于另一渠道时同样渲染、跨轮切 provider 各自只显示本轮、包裹节点与 `final.turn` 回退、无积分键的中断步骤转「本轮已报」。

#### agent-v5 多轮续轮时按账单的累计 token 口径结算积分

**现象。** 同一轮里用 Trae 模型（如 `deepseek-v4.1-flash`）跑了一步，回复下方没有 Trae 读数，只剩兄弟渠道的 WorkBuddy 读数。会话落盘显示该 step 的 `usage` 只有 `inputTokens` / `outputTokens` / `totalTokens`，没有 `traeCredits`；前端在无积分键时按既有规则不渲染。

**定位。** `src/agent-v5.ts` 的 `addUsage` 把展示用 `prompt_tokens` 按各轮**最大值**聚合（`Math.max`），`completion_tokens` 按各轮**累加**；而 `settleCreditsOnUsage` 直接把展示聚合值当作 `inputTokens` / `outputTokens` 去调 `settleSessionCredits`。`parseSessionUsageCredits`（`src/session-credits.ts:93`）要求账单 `extra_info.input_token` 与 `output_token` 和传入值严格相等。

**原因。** 只要一次聊天携带客户端工具（DSH 一轮通常有上百个），v5 会走 `ToolSearch` → `DeferExecuteTool` 的内部发现续轮：同一 `session_id` 下每个 HTTP 轮各发一条 `token_usage`，`get_session_usage` 返回的 `extra_info.input_token` / `output_token` 是**各轮之和**。真实探针中两轮工具请求的 `input_token` 恰等于两轮 `prompt_tokens` 之和、`output_token` 恰等于两轮 `completion_tokens` 之和；展示聚合的 `prompt_tokens` 只是最后一轮的最大值，于是严格相等校验必然失败，重试 4 次后仍为 `undefined`，`credits` 不写入，前端自然没有可渲染的 Trae 积分。不带工具的请求只有一轮，所以单轮探测始终正常。

**修法。** `src/agent-v5.ts` 新增独立的账单累计量 `billingInputTokens` / `billingOutputTokens`，在 `addUsage` 里逐轮累加每条 `token_usage` 的 `prompt_tokens` / `completion_tokens`（兼容 `input_tokens` / `output_tokens` 别名），只用于 `settleSessionCredits` 的匹配；展示用的 `prompt_tokens`（max）与 `completion_tokens`（sum）保持原样。4026 预算重试丢弃旧流时同步清零这两个累计量，避免把失败尝试的用量算进新会话的账单匹配。严格相等校验不变——仍按 `session_id` 与完整累计 token 精确归属。

**测试。** `tests/turn-credits-settlement.spec.ts` 新增两条：两轮 ToolSearch 续轮（1000/20、1150/30，账单 2150/50）修复前 `credits` 为 `undefined`、修复后为 `0.0388` 且展示 token 仍是 `1150 / 50`；4026 预算重试后仅按重试后的两轮（200/1、220/2，账单 420/3）结算，不带入被丢弃轮的 100/5。

#### 浏览器授权登录：不依赖本机 Trae 桌面端已登录，直接在浏览器里加账号

**背景。** 取账号原本只有两条路：读本机 Trae 桌面客户端的加密凭据，或读 `traecli` 的登录态。两条都要求本机已经有一个登录好的 Trae，换机器、或者桌面端掉登录之后想临时补一个账号就没有入口。现在账号区多一个「用浏览器登录」：Host 起一次性 `127.0.0.1` loopback server，浏览器完成扫码 / 手机号授权，回调带回 `authCode` 后走 `ExchangeToken` + `GetUserInfo` 换凭据，写进插件自己的凭据存储。

**踩过的坑一：`GetUserInfo` 带错头恒定 401。** 最初按网页端拦截器的写法发了 `Authorization: Cloud-IDE-JWT` 与 `X-User-Region`，实测每次都是 HTTP 401，看起来像 token 无效。官方 `getUserInfo` 的 `getHeaders(token)` 只发 `Content-Type: application/json` 与 `x-cloudide-token`；改成这两行之后 200，`identityHeaders` 里的设备标识头反而一个都不能带。

**踩过的坑二：同一份应答有两套形状在同时使用。** 官方 iCube / SaaS 分支读嵌套的 `Result.Data.UserInfo`，marscode 分支把 `Result` 本身当用户信息读（`UserID` / `ScreenName` / `NonPlainTextEmail` / `AIRegion` / `UIDFusionInfo`）。只硬读嵌套那套时，走到平铺分支上会变成「HTTP 200 但账号名与 userId 全空」，凭据存下来没人认得。现在两套都读、嵌套优先，平铺形状由 `tests/oauth.spec.ts` 用例锁住。

**做法。** `src/oauth.ts` 新增 PKCE S256、per-attempt state、设备 EC P-256 keypair、授权 URL 拼装、回调解析、`start` / `poll` / `cancel` / `dispose` 状态机与 30 分钟超时；`src/status-paths.ts` / `src/web-status.ts` / `src/index.ts` 加 `POST ?action=start`、`GET ?action=poll`、`POST ?action=cancel` 三个路由与单实例服务；`src/client/OAuthSignIn.tsx` 在用户手势内同步打开占位标签页（否则弹窗被拦）、2 秒轮询、可取消、被拦时给手动打开链接，并且**挂在账号池条件之外**——已登录且带账号池时仍然渲染。远程 Web 连接隐藏该入口并说明改用桌面端 / CLI，因为浏览器里的 `127.0.0.1` 不是 DSH Host。

**安全与资源清理。** 回调校验 state（常量时间比较），错误 state 不终结会话；成功页转义上游账号名并加 CSP；取消会 Abort 正在进行的 token exchange，超时进入 5 分钟保留期后删除；并发 start 用 reservation 限制为 4。插件登记的私钥原子写入 `$DSH_HOME/.trae-oauth-device.json`（0600，含 edition / device / machine 元数据），首次生成受文件锁单飞保护，并由 identity 合并进刷新签名，浏览器-only 登录不会退回到无设备证明的旧刷新协议。

**测试。** `tests/oauth.spec.ts` 覆盖 PKCE、state、授权 URL 全字段、回调解析降级、真 loopback 往返、`ExchangeToken` 请求体与 PEM、`GetUserInfo` 请求头断言、平铺应答形状、XSS、失败 / 无码 / 跨面板 / 取消 / 并发上限 / 未接线区域 / keypair 刷新合并；`tests/oauth-route.spec.ts` 锁住方法与 Origin 门禁；`tests/oauth-signin.spec.tsx` 覆盖远程判定、点击取消、卸载与迟到 start 响应的取消、Host 拒绝；`tests/card-styles.spec.tsx` 验证登录区块与账号池共存。

### Fixes

#### 修复「本轮消耗的 Trae 积分」一直不显示（上游根本不报积分字段）

**症状。** 每条 Trae 回复下方都不出现积分读数；本机会话记录里 21 条真实 Trae 助手消息的 `usage` 全部只有 `inputTokens / outputTokens / totalTokens`（而同机 WorkBuddy 正常落 `workbuddyCredits`）。

**根因。** 用真实 CN 账号抓包 agent-v5（`/api/agent/v5/generate`）发现：上游 `token_usage` 只发 token 与缓存计数，**从不携带 `credits / credit / original_credits`**，整条流里也没有 `fee_usage` 事件（`fee_usage` 只用于用量上限告警）。因此原先「从 `token_usage` 拷贝积分键」的分支永远触发不了，shim 的 `sseCreditTap` 自然抓不到数。官方客户端也不从 `token_usage` 读积分（它的 `transformTokenUsage` 只映射 token 计数），而是在回合结束后调 `POST /api/v1/commercial/get_session_usage`、以 `history.history.session_id` 为 `session_id` 查 `user_usage_group_by_session`（官方 `getCnSessionUsage`）。

**做法（不动 shim / adapter / 卡片链路）。**
1. `src/agent-v5.ts` 从 `history` 事件记下 `history.session_id`（真实 agent-v5 的 `metadata` 帧不带 `session_id`），并附到转发出的 `metadata` 帧上供下游读取；只在拿到该 id 且 `token_usage` 未报积分时，在发出最终 `token_usage` / `done` 前调用结算。
2. 新增 `src/session-credits.ts`：只读查询 `get_session_usage`，最多 4 次尝试、总预算 2.5 秒，4xx 立即放弃、网络/超时/5xx/未结算错误按 500ms 间隔重试，异常一律静默回退。只接受 `session_id` 与 `extra_info.input_token / output_token` 同时与本轮 SSE 计数完全相等的记录，杜绝把别的请求或上一轮的账算到本轮。
3. 精度取舍：账单里的 `credits_float` 是四舍五入到两位小数的展示值（实测 `0.03880` 显示成 `0.04`、`0.00640` 显示成 `0.01`），而 `usage_group_details[].credits_by_source` 是精确值，与积分包 `consumedCredits` 实扣差值分毫不差。因此优先汇总 `credits_by_source`（保留到小数点后 6 位去掉浮点噪声），缺失时才回退 `credits_float`。积分作为 `credits` 写进 `token_usage`，经既有 `normalizeUsageCache` → shim `sseCreditTap` → `captureTraeCredits` 落到 `usage.traeCredits`，不受用户「缓存用量回填」开关影响。

**实测。** 同一 CN 账号最小真实请求经完整链路（`TraeSoloUpstreamClient → TraeSoloBridge → createTraeShim → createTraeAdapter`）跑通：内核 usage chunk 为 `{ inputTokens: 3039, outputTokens: 2, totalTokens: 3041, traeCredits: 0.0064 }`，与积分包真实扣减差值 `0.00640` 完全一致，全程约 1.7 秒无额外可感延迟。回归测试见 `tests/turn-credits-settlement.spec.ts` 与 `tests/turn-credits-loopback.spec.ts`。

#### 浏览器登录区块上方多出一块白色长方形

**症状。** 浅色主题下，「用浏览器登录」按钮上方凭空多出一条白底矩形，比相邻卡片更亮，横向铺满整个面板宽度。

**定位。** `src/client/OAuthSignIn.tsx` 的 `section.dsm-trae-oauth` 挂在账号 section **之外**（见 `src/client/TraeAccountPanel.tsx` 的挂载注释），是 `.dsm-trae-panel` 的直接子节点；相邻的 `.dsm-trae-transfer` 则嵌在 `.dsm-trae-accounts` 卡片里。而 `.dsm-trae-oauth` 只写了一条 `border-top`、没有 `background` —— 那 10px `padding-top` 与 12px `margin-top` 露出的是父级原始表面。浅色主题下父级是纯白、相邻卡片是浅灰，这点亮度差就把露出的面积读成一个「白色长方形」。

**做法。** 不再用分隔线，改成与 `.dsm-trae-accounts` / `.dsm-trae-pool-card` 一致的外壳：`border:1px solid var(--dsw-alias-border-l2)` + `border-radius:14px` + `background:var(--dsw-alias-bg-layer-2)`，`padding` 写全 `12px 14px`。同时给 `.dsm-btn` 补 `background:transparent`：它原本只声明 `border:1px solid transparent`，没命中 `.dsm-btn-primary` / `.dsm-btn-outline` 变体时会落到浏览器默认按钮底色，浅色主题下同样是白块。

**踩到的陷阱。** 这段注释位于 `src/client/styles.ts` 的 CSS 模板字面量内部，第一版在注释里用反引号包了类名，直接把字符串提前闭合，`styles.ts` 变成非法 TS，`tests/card-styles.spec.tsx` 当场报 `PARSE_ERROR`。注释里不留反引号；该文件已有截断守卫。

## 4.20.9 (2027-01-01)

### Fixes

#### CN agent-v3：`user_input` 超过 256 KiB 时只压传输副本，长对话不再被误报为 429 限流

**症状。** 国内版走 `POST /api/agent/v3/create_agent_task` 时，同一会话一旦变长，后续每一步都在几百毫秒内回 HTTP 403 `{"code":4011,"message":"access_rejected [U002]"}`，没有 SSE。`classifyAgentV3Failure` 把 403 + 4011 归为 `soft_rate` 并改写为 429，DSH 把它当作限流按退避策略连续重试，日志最后停在 `429: {"message":"{\"code\":4011,...}","type":"soft_rate","code":"soft_rate"}` / `RATE_LIMIT`。账号、额度、模型都正常；同一会话换别的 provider 立刻能继续，所以看起来像随机限流，其实是请求体大小触发的拒绝。

**依据。** 把回收站里失败会话第 2 轮第 2 步按 4.20.7 的 `buildAgentV3TaskBody` 重放：旧逻辑算出的 `user_input` 序列化后是 262,842 字节，同会话前一步成功的只有 205,028 字节。阈值是 **256 KiB = 262,144 字节**（`user_input` 的 JSON UTF-8 长度；magpie 0.2.115 的记录是 262,143 通过、262,147 被拒）。提示词在 `user_input.messages[].text_content` 和 `user_input.query` 里各放一份，所以约 120 KiB 的对话记录就会触线。

**做法。** `src/agent-v3.ts` 新增 `AGENT_V3_USER_INPUT_MAX_BYTES = 256 * 1024`、`AGENT_V3_SHORT_TAIL_CHARS = 1000`、`agentV3UserInputBytes`、`shortOfAgentV3Prompt`，并把重复出现两次的 `query` 拼装收进 `agentV3Query`。`buildAgentV3TaskBody` 先按原样把请求体构造完；只有 `user_input` 超过上限时才动它，未超限的请求与之前同形。超限时取提示词末尾 1,000 个 UTF-16 码元（若首字符是孤立低代理项就丢掉，避免切断 emoji），只替换被计入上限的传输副本：顶层 `query`、`user_input.query`、`user_input.messages[0].text_content`；`user_input.messages` 里当前轮的图片条目仍按上传顺序原样保留。`render_context.variables` 的 `input`、`raw_input`、`user_input` 三份和 `raw_rules` 都不动，仍是完整提示词。短尾之后仍超限（当前轮图片条目多到自己撑破上限）则抛出 `agent-v3 user_input exceeds 256 KiB even with the short tail`，不再发出注定被拒的请求。

**为什么三份变量一个字都不截。** 最初的做法是把 `variables` 里的 `raw_input` / `user_input` 也换成短尾，只留 `input` 全文；真机暗号实验证明这样会丢上下文。实验在 170,909 字符的对话开头埋两个仓库批号，中间是大量工具输出，末尾问开头提到的两个批号：只留 `variables.input` 全文时上游 HTTP 200，但模型答不出，说开头没有这句话、只能看到尾部 fixture 行；单独把 `variables.raw_input` 恢复全文仍答不出（HTTP 200，2,077 ms）；单独把 `variables.user_input` 恢复全文即答对两个批号（HTTP 200，2,362 ms）。这三份都在 `render_context.variables` 里，不在 `user_input` 的 256 KiB 计量范围内，所以现在一份也不截。

**测试。** `tests/agent-v3.spec.ts` 新增 7 例：20 万字符单轮被压到上限以内且 `variables.input` / `raw_input` / `user_input` 都是全文；13 万字符（未超限）保持全文；恰好 262,144 字节不截，再多一个字符（两份副本各多一字节，落在 262,146 字节）才截；尾部遇 emoji 不留孤立低代理项；工具结果续轮超限后仍保留 `## Conversation Transcript` 结构且三份变量完整；带两个当前轮图片的超限请求截短后 `messages` 与 `query` 仍按 `image-one`、`image-two` 的顺序保留图片条目；4,000 个当前轮图片条目单独超限时抛出上述明确错误。后三例先在未改源码上跑出失败，再改到全绿。

**验证。** `pnpm run check`（typecheck + 全量测试 + build）通过：138 个测试文件、1,875 个测试全过；`pnpm run verify:privacy` 通过。重建 `lib` 后真机复测（2026-12-31）：同一份 170,909 字符负载，修复后 `user_input` 2,269 字节、`variables` 三份均 170,909 字符、`text_content` 为末尾 1,000 字符，上游 HTTP 200、1,970 ms、答对两个批号；对照未压缩全文时 `user_input` 376,644 字节，上游 HTTP 403 `4011 access_rejected [U002]`、444 ms。重启后的 DSH 进程内再走 Trae 通道跑了一场含 5 次超长工具输出的长对话，各步 `user_input` 依次为 466 → 116,284 → 216,645 → 317,006 → 417,367 → 517,728 字节，全程正常完成，最终答对开头埋的两个批号。
#### 同账号优先保留可刷新的自有凭据，而不是到期更晚的 CLI token

本地 `traecli` 登录与插件自有副本属于同一账号时，`readAll()` 过去只比较 `expiresAtMs`，
把到期更晚的 CLI JWT 当成唯一副本。CLI token 不带 refresh token；即使插件手里还有尚未过期、
可刷新的自有凭据，也会被它盖掉。结果下一次请求拿到的是无法续期的 CLI 登录，可能被上游以
HTTP 401 / code 1001 拒绝，而同一账号的自有凭据仍能正常完成请求。

现在，同一账号的候选里只要带仍有效的 `refreshToken` 的自有凭据（`source: 'dsh'`），
就优先于 CLI；access token 已过期但 refresh token 仍有效时也会先走自有凭据刷新。refresh
token 已过期或不存在时回退 CLI；纯 CLI 登录不受影响；到期更晚的桌面登录仍优先。自有
刷新失败且 CLI 仍有效时，`resolveOne()` 回退到该 CLI 副本。修复 Own 文件读写端
`refreshExpiresAtMs` / `refreshExpiredAtMs` 键名不一致，避免刷新到期元数据丢失。

#### CN agent-v5 补齐 10 槽准入并修复工具参数/续轮（issue #184 / PR #183）

v5 的 `available_tool_list` 少于 10 项会被上游以 HTTP 403 `4011 U002` 拒绝，4.20.8 在
无工具时只广告 0 项、带工具时只广告 2 个发现工具，因此极小请求也会失败并回退到 v3。
现在广告 `ToolSearch`、`DeferExecuteTool`、全部真实 `client_<name>` 工具，不足 10 项时
才补 `__trae_client_tool_slot_N`；真实工具不截断。响应侧过滤合成槽，兼容 `mcp__server__`、
`client_`、`client.` 命名空间，未知工具报错带具体名字且不做子串模糊匹配。

嵌套 `arguments_delta` 按数组下标深合并，缩短的累计快照会替换旧尾部；ToolSearch 续轮
为每个 source call 返回恰好一条结果，包括未知/占位/无名调用，避免 `5300001`。参数解析
拒绝数组、null、标量与 `__proto__` / `constructor` / `prototype` 危险键，防止误执行和
原型污染。subagent 委派任务在 v5 首轮即可正常返回 `subagent` 工具调用（issue #181）。

#### CN 启动模型 ID 与 live 目录对齐（issues #180 / #182 / PR #186）

`FALLBACK_TRAE_MODELS` 原先混用 wire config_name 与 remote id，且包含会被官方名册隐藏的
`glm-5.2` / `kimi-k2.6`；DSH pin 的 fallback id 在 live discovery 落地后可能变成
`UNKNOWN_MODEL`。现在 CN 启动项改为实测同时存在于 Remote、`solo_agent` wire 与官方可见
名册的四个 id，并显式标注 `solo_agent`。企业面板共享 CN 凭据但走 legacy `llm_utils_chat`，
因此其 fallback 会移除 `solo_agent` 标记，使用正常 legacy 函数选择。已保存的旧 id 需要
手动重选一次，插件不会静默把旧模型替换成另一个模型。

验证：`pnpm run check` 138 个文件 / 1904 个测试通过；真实 CN v5 无工具请求返回
`pong`，`subagent` 委派在 `deepseek-v4.1-flash` 与 `DeepSeek-V4-Pro-Official` 均首轮
返回 `tool_calls`。

## 4.20.8 (2026-12-31)

### Fixes

#### keep-alive socket 不再累积 close 监听器（issue #172 / PR #175）

loopback shim 过去在每个聊天请求上注册 `req.socket.once('close', abort)`，但响应结束
后没有移除。Node 的 keep-alive 连接会复用同一个 socket，连续 11 个请求后触发
`MaxListenersExceededWarning`，并让各请求的 `AbortController` 闭包一直存活。现在响应
`close` 时会同时移除 socket 的 `close` 与 request 的 `aborted` 监听器；请求在途时
客户端中止/断连仍会 abort 上游。新增 25 次串行 keep-alive 复用回归测试。

#### 流内服务端失败带 502 前缀，DSH 可正确重试（issue #173）

agent-v3 空响应、v5 stall、v5 流错误与 v5 续轮 5xx 在 SSE 头部已经发出后，只能依靠
错误文案把状态传给 pi-ai/DSH。4.20.7 的内部 `502/server` 分类没有进入文案，DSH 的
文本分类器会把它们误判为不可重试的 `PI_AI_ERROR`。现在这些服务端失败统一以
`502: ` 开头，命中 DSH 的 `SERVER` 分类；插件内部仍保持最多一次静默重发，不会无限
重放。已经输出 reasoning 的回合不会在插件内二次重放，避免重复思考内容，而是交给
DSH 的重试策略处理。

#### transport 失败不再把账号标记为“不可用”（issue #174）

过去 v3/v5/legacy/raw 的 `fetch` rejection 统一返回 `status:0, kind:'server'`，shim
会把它当作账号级 5xx，写入号池 `unavailable` 探针并最多轮换 3 个账号；一次 DNS、
代理或网络故障就能让整个池子冷却 30 分钟。现在新增独立的 `transport` 类别：对客户端
仍返回 502 可重试错误，但不会写账号探针、不会触发换号。覆盖首请求、ToolSearch 续轮、
流读取与图片上传；v3/v5 同时接入 `describeFetchError()`，保留 `[ENOTFOUND]` /
`[ECONNRESET]` 等原因码。批量“测试全部账号”遇到 transport 也会跳过探针写入。真实
上游 500 仍按原策略记录并换号。

### Docs

- 同步 #168 的后续归因：无错误“已完成”截图仍保留为待复测项；已观察到的空响应与
  socket 监听器问题分别由 #173 与本版 #172 修复覆盖。

验证：`pnpm run check` 138 个文件 / 1868 个测试通过，typecheck 与 build 通过。

## 4.20.7 (2026-12-30)

### Fixes

#### v5 的 403 U002 拒绝回退 agent-v3（issue #170）

同一账号、同一 token、同一模型在 `agent-v5/generate` 返回 `403 4011
access_rejected [U002]`、但 `agent-v3/create_agent_task` 返回 200 时，4.20.6 会把
v5 的拒绝当成最终 `429 soft_rate`，没有尝试 v3。现在 403 U002 视为该通道不可用，
继续走 v3 / legacy；真正的 HTTP 429 仍是最终限流失败，不会重放。若 v3 与 legacy
也都拒绝，最终仍如实报告 `429 soft_rate`，账号不会被标成凭据失效。

#### ToolSearch 与真实工具同轮不再整轮丢弃（issue #169）

v5 偶尔会在同一轮同时返回 `ToolSearch` 与已声明工具的真实调用。4.20.6 的
`V5_MIXED_TOOL_CALL` 守卫会丢弃整轮，导致网页搜索等任务必失败。现在真实工具调用
正常下发；同轮 ToolSearch 只作为发现步骤跳过，不再发起额外的内部续轮。DSH 的
下一次请求本来就会用完整 transcript 新建 v5 请求，因此不会复用这个被放弃的
短期服务端 context，也不会留下悬空的 ToolSearch 回执。`finish_reason=stop` 但
确有真实工具调用时仍按 `tool_calls` 下发，避免静默丢活。

#### 过滤 v5 内部子智能体事件（issue #168）

v5 会把内部子智能体的 `history`、正文、工具调用与 `request_completion` 复用父级
SSE。4.20.6 会把这些帧一并转发，既可能把子任务内容混进主任务，也可能用子任务
history 污染父级工具/context 记账。现在除聚合 `token_usage` 外，所有带
`parent_agent_run_id` 的内部事件都跳过，只把父级 run 的正文、工具与终态交给 DSH。

### Docs

- 明确 `cache_read_token` / `cache_read_input_tokens` 为 0 时不能仅凭扣费金额推断
  缓存命中；插件只报告上游权威计数，不按价格差估算（issue #167）。

验证：`pnpm run check` 138 个文件 / 1845 个测试通过；真实 CN v5 文本与工具调用
冒烟通过。

## 4.20.6 (2026-12-29)

### Features

#### CN 主对话接入 agent-v5，企业目录支持消费端故障回退

Trae CN 3.4.44 的官方主对话已迁移到加密的 `POST /api/agent/v5/generate`。现在国内版
优先走 v5，端点不存在或模型不在该 agent 提供时才回退 agent-v3 / legacy；企业版与
国际版聊天路径不变。v5 的 `ToolSearch` / `DeferExecuteTool` 内部续轮会使用服务端在
`history` 事件里返回的 `conversation_id` 与 `agent_run_id`，否则工具调用会被上游以
`5100013 context scope does not match the request` 拒绝。

企业租户凭据刷新模型目录时，如果消费端目录与镜像均返回 5xx，现在会把企业版目录
`console.enterprise.trae.cn` 作为回退候选；消费端健康时仍保持「消费端主目录 + 企业
目录并集」。 remembered host 按凭据资格过滤，个人账号不会复用企业账号的目录主机。

### Fixes

#### 4011 不再把账号永久拉黑（issues #160 / #163 / #166）

`4011 access_rejected [U002]` 即使被旧路径误标为 `authentication`，现在也按可恢复的
`rate-limited` 写入号池；历史落盘的 `credential-rejected` 记录在读取时自动纠正。
真实 429 不会被重放，403 的 4011 才会交回 legacy 通道。

#### v5 工具链与计费修正

- 请求头从零构建，避免 `X-Ide-Token` / `x-ide-token` 重复后变成两个 token。
- 严格丢弃未声明工具与参数不完整的工具调用；`network_error` / `length` 不再升级成
  `tool_calls`。
- 消费者取消会取消上游 reader 并中止续轮请求；流内 4026 重发前清空旧 context、
  history 与 usage。
- 转发 `metadata` / `timing_cost` 和 cache usage 字段，保留 DSH 的缓存计费回填。
- 工具结果后的 transcript 明确要求从最新工具输出继续，避免重复调用同一工具。

#### agent-v3 空响应静默重试一次（issue #165）

peek 阶段发现 `task_completion=false` 且没有任何正文/工具调用时，桥接层用同一份
`prepared` 静默重发一次；第二次仍失败才返回错误。已经输出 reasoning/正文/工具调用的
流不会重放，`content_filter` 也不会重试。

#### 多账号签到状态读取失败可见（issue #161）

逐账号 `/account-status` 读取失败不再被吞掉：账号行与池行会显示内联错误，而不是一个
没有原因的禁用签到按钮。共享设备每日一次的既有规则不变；需要逐账号领取时仍须显式
开启「为每个账号使用独立的签到设备号」。

### Docs

- `THIRD_PARTY_NOTICES.md` 补充 `magpie-community/opencode-trae-auth` 的 MIT 声明。

验证：`pnpm run check` 138 个文件 / 1834 个测试通过；真实 CN v5 文本、ToolSearch、
DeferExecuteTool 与 DSH 两轮工具循环均冒烟通过。

## 4.20.5 (2026-12-27)

### Fixes

#### 同步 DSH 0.4 的 pi-ai 1.12 类型契约

DSH 0.4.0-rc.1 自带 pi-ai 1.12.0，而插件 devDependency 仍钉在 1.9.0；两套依赖树
解析到不同 pi-ai 拷贝时，`TranscriptContext` 的品牌身份不同，运行时可用但用 0.4
依赖执行 typecheck 会失败。现在将 devDependency 更新到 1.12.0 并同步锁文件，peer
范围仍保持 `>=0.85.1 <2.0.0`，不排除旧宿主。主树与临时 DSH 0.4.0-rc.1 依赖环境
均通过 typecheck，运行时插件加载、设置页/输入框插槽与真实模型调用也已复核。

## 4.20.4 (2026-12-27)

### Fixes

#### 兼容 DSH 0.4.0-rc.1（issue #158）

DSH 0.4.0-rc.1 发布后，插件因 peerDependencies 上界 `<0.4.0-0` 被宿主整体拒绝加载，
表现为模型与设置卡片全部消失。SemVer 中 `0.4.0-rc.1` 高于 `0.4.0-0`，因此旧边界
会排除整个 0.4 prerelease 线。现在将 DSH 系列 peer 上界放宽到 `<0.5.0-0`，并补充
0.4.0-rc.1 / 0.4.0 必须 admit、0.5.0 必须 reject 的回归断言。

## 4.20.3 (2026-12-26)

### Fixes

#### 流空闲超时与重试策略可配置（issue #154）

`trae-enterprise` 等由插件直接注册的 provider 过去固定使用 300 秒流空闲超时和 DSH
默认重试策略，网络拥塞时主 agent 会长时间空等。现在设置中新增
`streamIdleTimeoutMs`（1–1800 秒）与 `retryPolicy`（normal/always、最大重试次数、
可重试错误码、退避与抖动）；配置变更后 adapter 会重建 profile，无需重启插件。

#### agent-v3 空收尾保留终态并视为可重试服务端失败（issue #155）

上游间歇返回只有 thought、随后 `task_completion=false` 且无正文/工具调用时，错误
现在保留 `finish_reason` 与 `task_completion`，主文案改为「Trae returned an incomplete
response」，并映射为 `502 server`，让 DSH 的重试/换号策略继续处理，而不是统一变成
不可重试的 `400 client`。没有任何正文/工具调用的 generic no-content 终态也同样按
可重试服务端失败处理。

验证：`pnpm run check` 136 个文件 / 1789 个测试通过，typecheck 与 build 通过。

## 4.20.2 (2026-12-26)

### Fixes

#### Trae CN 更新后 available_tool_list 少于 10 项触发 4011（PR #152 / issues #150、#153）

Trae CN 2026-12-26 更新后，`create_agent_task` 对 `available_tool_list` 增加数量校验：
真实 CN 账号对照中 0/9 项均返回 HTTP 403，10/16 项均返回 HTTP 200。现在保留真实
DSH 工具的 `client_*` 名称，并用唯一槽位补足到 16 项；响应侧拒绝
`__trae_client_tool_slot_*` 和任何未声明工具，避免占位名被当成可执行工具下发。
真实账号使用 16 项 + echo MCP 工具正常返回 `echo` tool_call，未出现占位名调用。

#### UID 融合后的旧墓碑不再永久屏蔽重新登录（issue #151）

墓碑升级为 v2，保留 `ids` 兼容并记录 `entries[].recordedAtMs`。读到旧 v1 单别名墓碑，
而当前融合凭证具有完整 old/new/business UID 别名族时，迁移清除该旧墓碑；完整别名墓碑
仍保持阻止。清理 mtime 超过 60 秒且内容不是数字 PID 的孤儿墓碑锁，避免锁超时被静默
吞掉。同一账号重新登录后，桌面凭据过期时间严格更新时替换插件旧副本；插件刷新得到
的更久副本仍保留。

验证：`pnpm run check` 136 个文件 / 1783 个测试通过；真实 CN 账号完成
`available_tool_list` 0/9/10/16 项对照与 MCP 工具调用验证。

## 4.20.1 (2026-12-25)

### Fixes

#### CN UID 融合后不再绑定到过期账号副本（issue #148）

Trae CN 的 `uidFusionInfo` 把旧 UID 与新 UID 标识为同一个账号，但插件过去只按
`credential.userId` 计算账号 ID，导致设置里保存的新 UID 绑定命中过期副本，而持有
有效 token 的旧 UID 桌面登录态被当成另一个账号，模型目录因此返回 401 并退回 4 个
兜底模型。

现在保留并规范化 `uidFusionInfo`：旧/新 UID 归到同一个 canonical account ID，旧的
pre-fusion 绑定仍可解析；镜像凭据副本时会补写融合信息并按过期时间保留最新副本。
账号池旧成员 ID 与探测记录通过别名迁移到 canonical ID，导出/导入文件也保留
`uidFusionInfo`，避免跨机导入后再次分裂。
切换账号绑定后会防抖刷新模型目录，运行中每 5 分钟核对所选凭据变化，登录态刷新或
UID 融合信息出现时自动重新发现目录；所有目录发现请求按面板串行，慢请求不会用旧账号
的 wire map 覆盖新账号结果。

验证：`pnpm run check` 136 个文件 / 1768 个测试通过，`pnpm run verify:privacy`
17 项通过且无 SKIP。

#### CN agent-v3 支持当前轮图片上传（issue #147）

4.20.0 对带图请求明确返回 `501`，因为当时只接了文本与工具调用。现在补上官方 IDE
资源上传三步：`get_resource_upload_url` → 带 `Content-CRC32` 的 PUT →
`commit_resource_upload_result`，再把返回的 `image_id` 放进 `create_agent_task` 的
`user_input.messages` 与 `query`。只上传末尾连续 user 消息段中的当前轮图片，历史图片
继续只保留文字占位，避免多轮重复上传和误导模型。

## 4.20.0 (2026-12-25)

### Fixes

#### CN SOLO 主对话切到 agent-v3 `create_agent_task`（issue #149）

Trae CN 3.4.42/3.4.44 将官方主对话从 `llm_utils_chat` 移到
`api/agent/v3/create_agent_task`，并要求 harness 请求头与 masticate
AES-256-GCM 请求体。旧入口继续发送明文 JSON，因而出现
`4011 access_rejected [U002]` / `1001`，但同账号的目录、用量、签到和刷新仍正常。

CN 消费面板的主对话、号池 failover 与账号探测现在走 agent-v3，模型目录也改为
官方 `solo_agent` 名册，避免把 `chat_v3` / `solo_coder` 专属模型送进不支持的
`solo_agent` 通道。请求体按
`x-request-pin` 派生密钥、以 `x-requested-at` 为 AAD 加密，`thought` /
`tool_call` / `token_usage` / `turn_completion` 转回现有 SOLO 桥接事件。工具声明、
参数分片合并、`run_mcp` 解包和工具结果续轮均已覆盖离线回归。协议密钥保留
`TRAE_AGENT_V3_BASE_KEY` 覆盖入口，便于上游轮换时无需改代码。

`HTTP 403 + 4011/access_rejected` 现在映射为 `429 soft_rate`，不再误判为登录凭据
失效并把账号永久排除；`1001 not able to authenticate` 则映射为
`401 authentication`，触发刷新或换号。非 CN 与企业版保留原路径；当前轮带图请求
在图片上传管道接入前明确返回 `501`，不再悄悄走已知会被拒的旧 CN 入口。

#### 国际版 Free 账号的 remote 套餐门禁回退到 lite

国际版目录优先把同时出现在多个通道的模型归到 `solo_work_remote`，但 Free 账号
在该通道会收到 `1005`，同一模型在 `solo_work_lite` 却能正常回答。现在仅对国际版
消费池的 `solo_work_remote + HTTP 402/1005` 重试一次 `solo_work_lite`；CN、企业版
和其他错误码不重试。实测国际版 Free 账号的 `gpt-5.2` 可正常返回。

验证：`pnpm run check` 135 个文件 / 1748 个测试通过，`pnpm run verify:privacy`
17 项通过且无 SKIP；真实 CN 与国际版账号均完成最小对话冒烟测试。

## 4.19.26 (2026-12-22)

### Fixes

#### 企业版租户池使用已实测的 CN 版本码（issue #143）

企业版凭据的 edition 虽然是 `cn` / `solo`，但 4.19.25 仍按 route 强制发送 `20260716`，导致 `deepseek-v4.1-flash-1214` 等模型在企业池中不可达。

同版本码对照已确认企业池使用 `20261124` 后新增 15 个可达模型，且 1214 与 `doubao-seed-2.2-turbo` 可正常回复。现在企业版租户池与 CN 消费池一样使用 `20261124`；只有尚无实测的 SG 国际版继续保留 `20260716`。

## 4.19.25 (2026-12-20)

### Fixes

#### CN 消费池使用当前 Trae CN 版本码，恢复 1214 等模型（PR #141 / issue #135）

Trae CN 3.4.38 的 `get_detail_param` 按 `x-app-version-code` / `x-ide-version-code` 返回不同名册：旧值 `20260716` 只有 50 个 config，`20261124` 有 81 个，并新增 `deepseek-v4.1-flash-1214` 与 `doubao-seed-2.2-turbo`。

现在 `cn` / `solo` 凭据的消费池使用 `20261124`；`sg` / `solo-sg` 与企业版租户池继续使用 `20260716`，避免未实测区域继承 CN 行为。纯数字构建号仍原样发送。

## 4.19.24 (2026-12-20)

### Features

#### 账号行积分可查看积分包明细（PR #140）

点击账号池成员行的通用积分数字即可打开明细弹窗，按通用 / 工作 / 其他分组，组内按到期时间从近到远稳定排序，并显示每个包的剩余与总额。数据通过 `poolCreditsOf` 与 `creditPacks` 复用同一次余额读数，不额外请求；旧 Host 没有包数据时显示空状态。

弹窗具备初始焦点、Tab / Shift+Tab 焦点包含、Escape / 遮罩 / 关闭按钮关闭，以及关闭后焦点恢复。

## 4.19.22 (2026-12-16)

### Fixes

#### 模型只吐 DSML 工具调用标记时静默重试一轮（PR #134 / issue #118）

SOLO 桥在 `writeHead` 之前识别「有 tools、无工具调用、只有 DSML 标记、已 done」的响应，丢弃后重试一次。真实分块、usage-before-done、tool-call-only、reasoning-only、带属性开标签均有回归；健康流仍在首个有效 delta 立即放行，不等待整条流结束。

#### 历史 reasoning 镜像到网关实际读取的字段（issue #137）

CN 网关会转发 `reasoning_content`，但模型在四臂对照中只回忆 `reasoning` 字段。现在 SOLO 请求在发送前把历史 assistant 的 `reasoning_content` 镜像到缺失的 `reasoning`；已有值（包括空串、null、非字符串）不覆盖，非 assistant 与空 reasoning 不处理。

### Docs

#### 说明带日期后缀 Remote 快照模型的限制（issue #135）

Remote 目录可见不代表 v3 SOLO 有独立 `config_name`。插件不会把 `deepseek-v4.1-flash-1214` 静默别名到 base，以免选择器显示 1214、实际却运行 base 权重；README 记录了显式绕过与真正支持所需条件。

## 4.19.23 (2026-12-17)

### Fixes

#### 缓存命中恒为 0 时，可由计费记录回填（issue #136，默认关闭）

**症状。** 长会话里 Trae 的 `cacheReadTokens` 始终为 0；同一 `session_id` 的 SSE `token_usage` 报 `prompt_tokens=5120`、`cache_read_input_tokens=0`，而 `get_session_usage` 的 `extra_info` 是 `input_token=5120`、`output_token=8`、`cache_read_token=4096`（以上为合成数值，形状与实测一致）。缓存确实命中，是 SSE 漏报；`prompt_cache_pool_record: null` 不能证明没有缓存。

**做法。** 新增可选 `Config.cacheUsageBackfill`（默认关闭，设置页「能力」区可切换）。开启后，只有当 SSE `usage` 存在、`prompt_tokens_details.cached_tokens === 0` 且流里带有 `metadata.session_id` 时，桥接层才在发出 final usage chunk 前调用 `TraeSoloUpstreamClient.sessionUsage()`：查询 CN 个人账号的 `POST /api/v1/commercial/get_session_usage`，严格校验 `input_token` / `output_token` 与 SSE 的 `prompt_tokens` / `completion_tokens` 完全一致，并且不覆盖任何非零缓存计数。最多 2 次尝试、总预算 1.5 秒；超时、字段不一致、非 CN 路由或接口失败都静默保留 SSE 原始值。未开启时零额外请求。

**测试。** 新增 `tests/cache-backfill.spec.ts` 12 例：匹配回填、保留非零读/写、无 session id、token 不一致重试、请求失败与超时失败开放、开关默认关闭、被 #118 判定为残留丢弃的响应不触发回填、客户端解析与 CN-only 限制；`tests/card-cache-backfill-switch.spec.tsx` 2 例覆盖设置页开关与落盘。`pnpm run typecheck`、`build` 通过；全量 `vitest run` 133 文件 / 1714 例通过；`verify:privacy` 17 项通过。

## 4.19.21 (2026-12-14)

### Fixes

#### 热升级后提示 Host/Client 版本不一致（issue #131）

插件目录被替换后，Client bundle 可能已经热更新，但 Host 进程仍运行启动时加载的旧模块。模型面板读新的 `lastCatalog`，对话区仍用旧 `catalog.current()`，用户看不到原因。

现在用量文档携带 Host 侧 `runtimeVersion`，Client 与自身构建版本比较；不一致或 Host 未返回版本时，卡片直接提示“插件文件已更新，但宿主仍在运行旧版本，请完全退出 DSH 后重新打开”。版本常量由测试钉住与 `package.json` 一致。

#### single 槽胜者委托外来行装饰，不再静默吞掉其它插件（issue #132）

`conversation.input.model.label` 是 `single` 槽，Trae 以 `-102` 胜出后，原来对外来 provider 只能还原“名字 + `model.badge`”。像 dsh-amd-model-load 这种装饰非自有 provider 的插件无法发布 `model.badge`，其 chip 会随槽位落败而消失。

现在 Trae 在 single 槽上把外来行委托给优先级排在自己之后的第一条**非连接器**注册，合并该 entry 自己的零参数 `inject()` 后再渲染；keyed 宿主不委托。需要框架合成 locale/store/位置参数的 entry 不委托，避免手工渲染时丢 props。委托组件抛错或渲染空内容时自动回退到宿主名字与 badge，并在后续渲染恢复后重新展示委托内容，避免整行永久空白。

## 4.19.20 (2026-12-13)

### Fixes

#### 适配 DSH 0.3.0-rc.1（issues #129 / #130）

**症状。** 桌面端升级到 `0.3.0-rc.1` 后，`dsh-connect-trae` 与同系列插件被宿主整体拒绝；旧 peer 上界 `<0.3.0-0` 把 0.3 预发布线排除在外。

**依赖与工具链同步。**

- DSH 包对齐 `0.3.0-rc.1`，`@earendil-works/pi-ai` 对齐 `1.9.0`，Cordis 对齐 `4.2.0`；
- 客户端构建与测试对齐 React `19.3.1`；React peer 同时保留 `^18.2.0 || ^19.3.1`，旧宿主仍可安装；
- peer 上界改为 `<0.4.0-0`，`MUST_ADMIT` 增加 0.3.0-alpha.1 / rc.1，`MUST_REJECT` 改为 0.4 线。

**API 适配。**

- 删除已退役的 `@deepseek-ai/dsh-client-ui-settings-plugins` 类型 import、client roster 与构建 external；设置页早已迁到 `settings.section`；
- `ui-slots` / `ui-primitives` 改为动态 Client 包，类型 import 与 `LocaleNamespaceMap` 扩展迁到 `/client`；Node 测试通过 Vitest alias 使用真实源码，避免浏览器模块加载器入口在 Node 中执行；
- `ResolvedPiAiProviderProfile` 不再包含 `requestImageMaxBytes`：类型只采用 `maxImageBytes`，运行时仍同时保留两个拼写，兼容新旧宿主；
- React 19 测试改为等待逐账号状态落地，不再依赖 React 18 的同步渲染时序；`JSX` 显式从 `react` 导入。

**验证。** `pnpm run check` 126 文件 / 1646 例全过；隐私 17 项通过；bundle manager 已接受 `dsh-connect-trae`。实际挂载需重启 DSH 进程后确认。

## 4.19.19 (2026-12-11)

### Fixes

#### 模型面板的保存栏按钮贴到页面底边，与账号面板不一致

**症状。** 4.19.18 让「模型」面板的保存栏常驻底部之后，它的「鼓励一下 ★ / 放弃修改 / 保存」
直接压在可视底边上；隔壁「账号」面板的同一排按钮下方却留着一截空隙。同一张卡片、同一个高度，
两种收尾，看起来仍然像没对齐。

**根因。** 两个保存栏的内边距不对称。账号栏那条规则带 `padding-bottom: 12px`（吸底后按钮下方
留出的就是它），模型栏那条只写了 `padding-top: 12px`。

**修法。** 在 `.dsm-trae-section .dsm-trae-usage .dsm-trae-model-actions` 上补
`padding-bottom: 12px`，与账号栏对齐。不改偏移、不改结构。

**测试。** `tests/card-panels.spec.tsx` 的 sticky 用例加第四条断言钉住这个声明。变异验证：
撤掉它，该用例变红（1 failed | 15 passed）。

实测（无头 Edge，1000×900，滚到底，同一视口）：

```text
                      bar.top–bottom   buttons.top–bottom   buttons→bar.bottom
账号面板                   743–800           756–788                12px
模型面板（修复前）          743–800           756–788                 0
模型面板（修复后）          743–800           756–788                12px
```

#### 实时目录的 Max 数值变化不再让保存的上下文预算静默失效（issue #128）

**症状。** 「整区切到 Max」保存后，重启时上下文仍回到 dev 窗口。实测同一模型的 Max 在不同
目录分组中可以是 `1000000` 或 `1064000`，保存值写进 `contextBudgets` 后，下一次启动的实时目录
返回另一个数值；旧逻辑要求精确匹配，于是静默丢弃预算。

**根因。** `applyContextBudgets()` 只检查保存值是否精确出现在当前模型的选项里，没有利用
`lastCatalog` 证明该数值上次就是该模型的 Max。上游 Max 数值变化后，用户意图仍明确是 Max，
但数字对不上就被当成非法值。

**修法。** 当前选项精确匹配优先；只有保存值等于上一次目录中同一模型的 `maxContextWindow`，
且当前模型仍提供 Max 时，才把预算重映射到当前 Max。任意接近 Max 的伪造值、Max 缩水后失效的
500K 仍按原规则拒绝。重映射时记录一条模型级 warning，不再静默。

**测试。** 新增 4 条回归：旧 Max `1000000` → 实时 Max `1064000`、MiMo 的 `981504` →
`1045504`、任意 `999999` 仍拒绝、重映射回调上报；`deriveCatalog` 透传上一次目录。变异验证：
关闭重映射 guard，3 条断言同时变红。

## 4.19.18 (2026-12-10)

### Fixes

#### 设置页「账号」面板的保存栏贴住页面底边

**症状。** 账号池滚到底时保存栏停在可视底边上方 28px，下方缝隙里露出活动记录的内容，
看起来像浮在页面上，而不是钉在底部。

**根因。** 两处叠加：

1. `position: sticky` 只能在包含块内滑动。保存栏的包含块是账号池区块，而活动记录渲染在它
   **之后**，区块底边比滚动列底边高约 80px，保存栏最多只贴到那里；
2. `bottom: 0` 相对滚动列的 content box 计算：外壳 `.options` 列带 24px `padding-bottom`，
   卡片 `.dsm-trae-usage` 再带 4px。

**修法。** 把活动记录移到保存栏之前，让保存栏成为区块的最后一个子元素——sticky 走不出自己的
包含块，顺序就是修复本身；再在 `.dsm-trae-section` 作用域内补两条偏移（区块
`margin-bottom: -28px`、保存栏 `bottom: -24px`）抵消外壳与卡片的内边距。卡片与整页 surface
的既有规则不动。

**测试。** `tests/card-pool.spec.tsx` 新增 2 条：一条钉住保存栏是区块最后一个子元素，一条钉住
两条 section 作用域规则。实测（无头 Edge，滚到底）：修复前 `bar.bottom=772`、
`scrollColumn.bottom=800`；修复后两者均为 `800`。

#### 「模型」面板的保存栏不再随内容滚走

**症状。** 设置页「模型」面板底部的「鼓励一下 ★ / 放弃修改 / 保存」只有滚到列表最末尾才看得见。
模型多的时候要滚好几屏才知道改动怎么提交，看着像保存按钮不见了。

**根因。** 这条保存栏此前是 `position: static`——它只是模型列表的最后一行，跟着内容一起滚。
同一张卡片的「账号」面板保存栏早已 `position: sticky`，于是两个面板在同一位置给出了两种行为。

**修法。** 复用账号面板那套几何，不新造机制：

- `.dsm-trae-model-actions` 改 `position: sticky`，并显式给背景——它是普通 div，不是卡片层，
  透明会让下面的模型行透出来；
- 包含块 `.dsm-trae-models` 负 `margin-bottom: -28px`，把区块底边推到可视底边；
- 保存栏 `bottom: -24px`，越过外壳 `.options` 列的 24px 内边距。

两个偏移与账号面板一致，因为 28px = 外壳 24px + 卡片 4px 是同一个算式。**只改设置页
（section）**：侧栏整页（page）里账号面板没有保存栏，没有可对齐的基准，而且 page 的
`padding-bottom` 是 48px 不是 24px。照抄 `-48px` 实测滚到底仍差 57px，所以那条规则撤了
——没在浏览器里量过的偏移不写进样式。

**测试。** `tests/card-panels.spec.tsx` 新增 2 例：一条钉住生成 CSS 里的三条声明，一条确认这些 trae section 偏移不会泄漏到 workbuddy CSS。断言写在 CSS 上
而不是布局上：jsdom 不算几何，渲染断言只能把 `position:sticky` 从样式对象里再读一遍。真实几何
在浏览器里量过：滚到 400px 时保存栏 `755–800`，与滚动列底边 `800` 重合；修复前同一位置是
`1159–1204`，完全在视口外。变异验证：撤掉这三条规则，该断言变红。

## 4.19.17 (2026-12-10)

### Fixes

#### 开启识图后积分读数消失

**症状。** 勾上识图（Vision Router）后，输入框旁的积分读数整个消失；关掉识图又回来。插件升级后也会复现。

**根因。** 识图开启时 Vision Router 会把当前会话的 provider 切到 `<provider>-vision` 孪生路由（`trae` → `trae-vision`，`trae-global` → `trae-global-vision`）。积分读数是按 provider 归属的：`selectedProviderOf()` 原样返回 provider，`composerPointsRegionOf()` 再查 `TRAE_COMPOSER_PROVIDERS`——孪生名不在表里，返回 `undefined`，整个 gate 不渲染。不是用量接口或设置开关的问题，是归属判定落空。手动账号模式下的积分窗口账号切换也复用同一个 provider 判定，因此同样受益。

**修法。** 在 `selectedProviderOf()` 里把 `<provider>-vision` 回剥到源路由，只剥一层、不递归（源路由本身可能以 `-vision` 结尾，重复剥会制造 `-vision-vision` 嵌套）。其余语义（next 优先于 lastUsed、空值/非字符串判无选择）不变。

**测试。** `tests/composer-points.spec.tsx` 新增一条：两个孪生名分别解析回源路由，`-vision-vision` 只剥一层。变异验证：去掉回剥即变红。`pnpm run check` 绿，privacy 两道门禁通过。

#### 没有免费模型时，不再连带禁用签到与删除（issue #114）

**症状。** 账号池显示「本面板暂无免费模型」时，逐账号的「签到 +100」按钮也变灰；悬停仍显示
「每日 100 积分」，说明签到本身可用，但按钮被另一个条件拦住。

**根因。** `targetModelSource === 'none'` 被塞进了 MemberRow 的共享 `disabled` 标志，而该标志
同时控制测试、删除、签到和成员勾选。没有免费模型只意味着「不能测速」，不应该让整行失去操作能力。

**修法。** 共享 `disabled` 只表示忙碌或设置不可写；Test 按钮单独追加 `noTargetModel` 条件。
签到、删除、成员勾选不再受免费模型是否存在影响。回归测试钉住：无模型时 Test 禁用，签到与删除
仍可点；变异验证会把共享标志重新塞回 `noTargetModel`，断言随即变红。

#### 手动账号切换移入积分窗口（issue #121 反馈）

**改动。** 移除输入框工具栏上独立的切号下拉。账号池开启且「自动选择账号」关闭时，直接点击
积分窗口里的账号行即可切换；窗口底部显示手动模式提示。自动选择开启时表格仍只读，避免出现
“写了绑定但计费不变”的假控制。写入仍走共享 `accounts[panel]` 合并与回读验证。

## 4.19.16 (2026-12-10)

### Fixes

#### 签到按钮在账号池状态缺失时仍误用「共享设备」规则（issue #114）

**症状。** 开启「为每个账号使用独立的签到设备号」后，签到按钮仍显示 `签到 +100` 但灰色不可点；
4.19.14 / 4.19.15 继续复现。删副本重建只能暂时恢复。

**根因。** 4.19.14 只从 `status.pool.perAccountCheckinDevice` 读这个偏好，但 `pool` 是
best-effort 区块：成员读取失败、旧 Host 未返回或绑定账号失效时都可能缺失。区块一旦缺失，
卡片就把偏好当成 `false`，继续执行「一台设备每天只能签一个账号」的共享设备门；与此同时，
逐账号状态仍返回 `didCheckedIn: true`，于是可签的按钮被无理由禁用。

**修法。** 偏好有两个独立来源，且优先级明确：

1. **设置镜像里的保存值优先**，包括显式 `false`；
2. 设置尚未填充时，才回退到用量文档顶层字段，再回退到 `pool` 字段；
3. 宿主在 signed-in 与 signed-out 文档上都附带顶层 `perAccountCheckinDevice`，不再依赖
   `pool` 是否组装成功。

优先级用 `??` 而不是 `||`：显式关闭必须能覆盖一份在设置更新前发出、仍写着 `true` 的旧状态
文档。独立审查抓住了这一点，并补了对应回归测试。

**测试。** 新增/扩展 3 条回归：状态文档缺少 `pool` 时仍尊重设置里的 `true`；signed-out 文档
仍携带偏好；显式 `false` 覆盖陈旧 `true`。变异验证：把设置读取改成无条件 `false`、或让显式
`false` 退化成 `undefined`，两条断言分别变红。

#### 账号池支持「手动指定账号」，输入框工具栏可直接切换（issue #121）

**需求。** 给自动选号加开关；关闭后只使用用户指定账号，并允许在输入框工具栏手动切换。

**实现。**

- 新增 `pool.autoSelect`，默认 `true`，旧配置行为不变；
- 关闭并保存后，`applyPoolSelection()` 清除轮转 override，请求只走保存的绑定账号；
- `failoverClientFor()` 与 `poolShortfallOf()` 同时禁用自动换号，避免“准备阶段不换、失败阶段偷偷换”；
- 账号池设置新增「自动选择账号」开关；
- 输入框工具栏新增「切换 Trae 账号」下拉，仅在该面板账号池开启且自动选择关闭时出现；
- 下拉写入与设置卡相同的 `accounts[panel]` 字段，合并保留其他地区绑定，并验证写入被接受及回读成功；
- 成员管理、批量测速、每日签到不受手动模式影响。

**测试。** 纯规则测试钉住默认开启/显式关闭；卡片测试钉住开关保存不丢成员；组合框测试覆盖手动
写入、拒绝写入、自动模式隐藏、其他供应商不渲染。宿主三处 guard 经独立审查确认一致。

## 4.19.15 (2026-12-09)

### Fixes

#### 刷新失败的错误提示补上「切换账号」这一条出路（issue #120）

**症状。** 用户保存了账号 A 的绑定 → 在 Trae 里退出 A、登录 B → 插件能检测到 B、能显示 B 的积分，
但底部报错 `token refresh failed and access token is expired ... sign in again in Trae`，面板显示未登录。

**根因不是 B 坏了，是绑定还指着 A。** 「显示谁的积分」和「用谁计费」是两件事：B 是当前登录、
能查到余额；但计费绑定仍是 A，插件拿 A 的旧凭据去刷新，而 A 的 token 已随登出被吊销 → 401。

插件**有意不自动切换绑定**——代码注释写明「你明确选了 A，就不能偷偷改成 B 计费」。这是对的。
问题在于错误提示只给了一种出路：`sign in again in Trae`。**这对切换账号场景是误导的**——
用户会去 Trae 重新登录 A（那个已经登出、且他并不想用的账号），陷入无效的重登循环。

**修法。** 两处刷新失败错误的引导语补上第二条出路：

```
sign in again in Trae, or if you switched Trae accounts,
select the current account in the plugin account list and save
```

措辞刻意覆盖两种情况，且不误导：token 被吊销时「重新登录」是对的；账号切走时
「在插件账号列表改选当前账号」才是对的。不猜测是哪一种，把两条都摆出来让用户选。

**测试。** `tests/refresh-error-hint.spec.ts` 1 例：刷新失败的错误必须同时提到
`select the current account`。变异验证：把两处引导语都改回原样，该断言变红
（`expected ... to throw matching /select the current account/`）。

## 4.19.14 (2026-12-08)

### Fixes

#### 开启「独立签到设备号」后，一个账号签到会禁掉其他账号的按钮（issue #114）

**症状。** 用户在账号池里开启「为每个账号使用独立的签到设备号」（`pool.perAccountCheckinDevice: true`），
第一个账号签到成功后，**其余账号的签到按钮全部变灰不可点**，而按钮上仍写着 `签到 +100`：

```
未知  签到 +100   ← 灰的，点不了
```

`+100` 说明插件已算出「这个账号能签、奖励 100」，只是按钮不肯给。

**根因。** Trae 的规则是「一台设备每天只能签到一个账号」（业务码 `9074`），所以卡片上有一道
「共享设备已用掉」的门：一旦某个账号今天签过，其余账号的按钮就变灰——因为再点也必然失败。

这道门本身是对的。**但它在 `perAccountCheckinDevice` 开启时不该触发**：该选项为每个账号派生
独立的 16 位签到设备号，各签各的、互不影响，「共用一台设备」这个前提根本不成立。

旧代码无条件计算这道门：

```ts
const deviceClaimedToday = (() => {
  for (const state of ...) if (state?.checkin?.didCheckedIn === true) return true
  ...
})()
```

于是第一个账号签到 → 第二个账号被无理由禁用。

**修法。** 把判断抽成纯函数 `sharedDeviceSpent()`（`src/client/checkin-gate.ts`），开头加一条短路：

```ts
// 每个账号有独立设备号时，没有任何东西是「共用」的，
// 也就谈不上「已用掉」——这道门必须不触发。
if (input.perAccountCheckinDevice) return false
```

卡片改为调用它，并把 `status.pool.perAccountCheckinDevice` 传进去。该字段只在保存的配置里
显式写了才下发（`web-status.ts` 的既有约定），所以老配置读到 `false`、行为与修复前一致。

**测试。** `tests/checkin-gate.spec.ts` 6 例：共享设备已签到时为 `true`、**独立设备号时即使
一个账号已签也为 `false`**（直接复现报告场景）、无人签到为 `false`、本地记录 `deviceSpent`
生效、池名单 `deviceCheckedIn` 生效、池名单缺失视为「无证据」。

变异验证：删掉那行短路，`is NOT spent when each account has its own device, even if one claimed`
立刻变红（`expected true to be false`）。

## 4.19.13 (2026-12-08)

### Docs

#### 更正 `maxRequestImageBytes` 注释里被证伪的假设（issue #116）

**没有行为变更**，只改注释——但改的是一段会误导后人的注释，所以单独发一版。

`src/adapter.ts` 里企业路由 8 MiB 图片预算的说明原本写着：

> 8 MiB leaves 2 MiB of envelope, which the measured requests did not come close to (tool declarations ~49 KB).

**这个推理是错的。** 工具声明是**固定**开销，而信封的真实占用是**随会话增长的文本**。用固定项去代表整体，结论只在短会话成立。

实测反例（issue #116，45 张图的企业版长会话）：

| 项 | 值 |
| --- | --- |
| 图片 base64 | 8,220,408 B（低于 8 MiB 预算 **164 KiB**） |
| `requiredImageOffload()` | **0** → 卸载不触发 |
| 文本侧（正文 + 工具参数 + 声明 + 系统提示 + JSON 开销） | ≈ 2.13 MiB |
| 合计 | **≈ 9.97 MiB**，距 10 MiB 网关只差 30 KiB |

图片"装得下"→ 宿主照发 → openresty 按 body 体积拒 → 每轮重发同一份 → **永久 413**。

**为什么不是「把 8 MiB 调小」就能解决。** 任何固定信封都会输给无界增长的文本，调小只是把悬崖推远。真正的缺陷是：`maxRequestImageBytes` 约束的是**部分**，而网关约束的是**整个 body**；`/compact` 也救不了，因为它为复用 KV cache 而重放同一前缀，请求体永远不小于失败的那个。

已在注释里写清这三点，并指向上游报告：
https://github.com/deepseek-ai/deepseek-harness/discussions/15155

并明确加了一句 `Do NOT read this constant as a safety guarantee for long sessions.`——防止下一个读者（包括未来的我）再把它当成保证。

## 4.19.12 (2026-12-08)

### Fixes

#### 企业版「未登录」：凭据不再带顶层 `host` 时仍能刷新（issue #115）

**症状。** Trae CN 3.4.28 上，企业/团队版面板恒显示「未登录」，重新登录无效：

```
trae: token refresh failed and access token is expired
(Error: Trae token refresh failed —
  /trae/api/v3/oauth/ExchangeToken: Trae refresh host is missing;
  /cloudide/api/v3/trae/oauth/ExchangeToken: Trae refresh host is missing);
sign in again in Trae
```

`GET /usage?region=enterprise` 返回 `status: "signed-out"`，`searched` 非空——凭据文件找到了，不是路径问题。

**根因。** Trae CN 3.4.28 不再写解密后凭据的**顶层** `host` 字段。企业版把端点挪到了
`account.saasBootConfig`，`storage.json` 里另有明文 `iCubeHostInfo`。而
`normalizeTraeCredential()` 只读顶层：

```ts
host: optionalString(value['host']) ?? '',
```

于是 `credential.host === ''`，`refresh.ts` 的 `normalizeHost('')` 对**当前契约和旧契约两条路**
都抛 `Trae refresh host is missing`。重新登录救不回来，因为新凭据同样不带顶层 `host`。

**两层修法，各自有测试守着。**

1. **`normalizeTraeCredential()` 补 host 来源**：顶层缺失时读
   `account.saasBootConfig.apiHost`。`credential.host` 不再是空串，`regionOfHost()` 也能把企业凭据
   判回 `cn`（此前 `host: ''` 时只能退到 `regionOfEdition`，靠运气才对）。

   **只取 `apiHost`，刻意不取 `consoleHost`**——这是实测选择，不是偏好。报告者用**故意无效的
   refresh token** 探测（不消耗真实凭据与额度）：

   | host | `ExchangeToken` |
   | --- | --- |
   | `api.trae.cn` | 401 `20101 refresh token is invalid`（端点存在） |
   | `console.enterprise.trae.cn` | **404 Not Found** |
   | `work.enterprise.trae.cn` | 405 |

   退回 `consoleHost` 会把「host 缺失」变成「404」——后者更糟，因为它看起来像真端点的真回答，
   会把下一个读代码的人引向错误的问题。

2. **`refreshTraeCredential()` 加按 region 的 host 兜底**：磁盘上**已经存成 `host: ''`** 的凭据
   （报告者本机 17 份全是）不必等重新登录。新增 `DEFAULT_REFRESH_HOST`，只收录**经过实测**的条目：

   ```ts
   cn: 'https://api.trae.cn', solo: 'https://api.trae.cn'
   ```

   `sg` / `solo-sg` **故意不收录**——它们的 OAuth host 未在 `docs/INTL_SG_EVIDENCE.md` 中验证，
   猜一个等于把诚实的「host 缺失」换成打向可能不存在的 host 的请求。表里没有的 edition 继续
   大声失败。

   这也解释了为什么按 **edition** 而非 chat host 建表：CN 安装的 OAuth 端点在 `api.trae.cn`，
   与该账号的 chat 走哪个网关无关——企业号 chat 走 `console.enterprise.trae.cn`，刷新仍在这里。

**测试（先红后绿 + 变异验证）。** `tests/credential-host.spec.ts` 6 例：企业版无顶层 `host`
时回退 `apiHost`、有顶层时优先顶层、**不得回退 `consoleHost`**、什么都声明时保持空串（诚实失败）、
空 host 的 CN 凭据刷新打到 `api.trae.cn`、未验证的 edition 继续抛
`refresh contract is not verified`。

把两层修复分别改回原样做变异，`falls back to account.saasBootConfig.apiHost` 与
`refreshes a CN credential against api.trae.cn when host is empty` 同时变红，且后者的失败原文
就是报告者贴的那句 `Trae refresh host is missing`。

## 4.19.11 (2026-12-07)

### Fixes

#### 设置命名空间不再被同装插件的名字抢走（issue #113）

**症状。** 同时安装 `dsh-connect-trae-models` 时，「Trae 积分与模型」设置页点保存报
`settings field "accounts" was not persisted by the settings write (the Host refused the write)`，
面板同时显示「本面板暂无可用免费模型」——而插件诊断页一切正常。

**根因。** 客户端绑定 settings 命名空间用的是贪婪子串匹配：

```ts
namespaces.find(entry => entry.ns === 'trae' || /trae/i.test(entry.ns))
```

`/trae/i` 会命中**另一个插件**的命名空间——`dsh-connect-trae-models` 的条目是
`llm-connect-trae-models`，同样含 `trae`。当它在 describe 列表里排在前面，`find()` 就返回它，
卡片绑到别人的命名空间上，写入被 Host 按对方 schema 校验后拒绝。

**比「找不到」更糟的是绑错。** 找不到时 scope 报 `writable: false`，卡片是只读的、行为诚实；
绑错时 scope 报 `writable: true`，控件可点，唯一症状是保存被拒——这就是报告者看到「诊断页正常、
卡片却存不了任何东西」的原因。

**改法。** 新增 `src/client/settings-namespace.ts` 的 `pickSettingsNamespace()`，按序：

1. 自己的条目 id 精确匹配（`dsh-connect-trae`）；
2. 含 `trae` 且**不是兄弟插件**的命名空间（排除 `models` / `workbuddy`）；
3. 声明的兜底 `trae`；
4. 仍排除兄弟插件的模糊匹配，让非常规挂载名仍能绑上。

第 4 步刻意保留：本模块的职责是绑上一个能用的命名空间，但**绑错比不绑更糟**，所以兜底也不碰
兄弟插件——宁可如实报「没有命名空间」让卡片只读，也不写进不属于自己的命名空间。

**测试（先红后绿 + 变异验证）。** `tests/settings-namespace.spec.ts` 7 例，覆盖报告者给出的
具体顺序（models 条目在前）、`include:` 前缀挂载、仅有兄弟插件时不得绑定、兜底与模糊匹配。
把规则改回原来的贪婪 `find` 做变异，4 条断言同时变红，并直接复现报告者的现象
（`expected 'llm-connect-trae-models' to be 'dsh-connect-trae'`）。

## 4.19.10 (2026-12-05)

### Tests

#### 源码守卫：客户端 fetch 必须先看 `response.ok` 再读 body

**为什么加。** #112 带进来一个真实缺陷：卡片里单账号「测试」那一处 `fetch` 是全卡唯一不看
`response.ok` 的调用。Host 明明回了 `409 {reason:'no-target-model'}`（一个说得清清楚楚的 JSON 拒绝），
代码却把它交给 `testLinesOf()` 当 SSE 流解析，产不出行，最后报「批量操作失败：账号池未返回可用的
结果」——一个缺失的模型换来三句错话，而**没有任何东西报错**：请求成功、body 能解析，只是 UI 说了假话。

行为测试挡不住这一类——它需要「恰好在那一刻发生一次拒绝」。源码守卫能，因为「这处调用看没看 `.ok`」
是代码的性质，不是某次运行的性质。

**做法。** `tests/client-refusal-guard.spec.ts` 扫描 6 个客户端模块的每处 `fetch(`，在 `fetch(` 之后
1400 字符内必须有 `.ok` 读取。命中时**报出文件与行号**，不是只给个计数。窗口有界，是为了让「后一个
请求的 `.ok`」不能替前一个作保——有断言钉住这条。

**不做的部分。** 不机械扫描「`undefined` 同时表示『没有』和『失败』」（#112 的另一半）。那是语义判断，
只有人能说清某个 `undefined` 承载哪个含义；机械规则要么漏掉，要么把真实命中淹在误报里。

**变异验证。** 从 `AccountPool.tsx` 真实删掉一处 `response.ok` 检查，守卫立刻变红并指名
`AccountPool.tsx:437`。另有两例用源码文本复现「拒绝被当流读」的原始形状，确认规则对**真实缺陷**成立、
而不只是对当前代码成立。

## 4.19.9 (2026-12-05)

### Fixes

#### 反代子路径下请求丢前缀导致 502（issue #112，@IosephusChen 贡献）

**症状。** DSH 通过飞牛 NAS 的统一网关挂在子路径下（`https://<域名>:2639/app/Harness/dsh/`）时，
卡片数字全部停在「请求失败」，点「导入账号」报
`Unexpected token '<', "<html>..." is not valid JSON`。直连 `127.0.0.1:13080` 完全正常。

**根因。** 前端把路由写死成绝对路径 `fetch("/plugins/dsh-connect-trae/...")`。在 `/app/Harness/dsh/`
下，开头的 `/` 让它相对**站点根**解析，挂载前缀丢了；网关的 `location /p`（相册的前缀匹配）接住了
这个请求，转发到没在跑的 socket（`connect() to unix:/var/run/trim_photos.sock failed`），回 502 HTML。
**请求根本没到 DSH。**

**改法。** 新增 `src/client/request-url.ts` 的 `resolveRequestUrl()`，按 `document.baseURI` 解析——
这正是 DSH 自己（`stream-client.ts` / `socket.ts`）处理同一问题的做法。6 个客户端模块、19 处 fetch
全部包一层。`src/status-paths.ts` 的常量**一行未动**：服务端路由必须保持绝对路径（Host 在站点根
注册），只有浏览器半边需要改写。

三条安全性质都有断言钉住：只返回 origin-relative 的 `pathname + search`（origin 永不改变，
`credentials: 'same-origin'` 语义不变）；在 `/` 与桌面 `dsh-app://app/` 下结果与旧 URL **字节级相同**；
无 `document` 或不可解析时回退原路径。

#### 单账号测试的「没有可用模型」不再报成「账号不存在」

`testOne` 在找不到可测模型时返回 `undefined`，路由把它读成「未知账号」并回 404——用户会去翻账号
列表，而问题在模型目录里。改为 **409 + `reason: 'no-target-model'`**，与批量路由同一套词表。
顺带确认原 404 分支是不可达死代码（账号不存在会抛错走 500），有测试钉住免得以后改回去。

#### 客户端不再吞掉拒绝原因

`test` 是 `AccountPool.tsx` 里唯一不检查 `response.ok` 的请求，服务端明明回了 409
`no free model is available to test against`，客户端却报「批量操作失败：账号池未返回可用的结果」。
新增 `poolFailureText()` 的三层规则：已知 reason 本地化 → 未知 reason 用 Host 原文 → 无 reason 时
按 status 给文案。中文 UI 里不再冒出英文句子。

**一处重构（维护者补）。** 上述纯函数原本写在 `AccountPool.tsx` 里，而
`tests/pool-failure-text.spec.ts` 从 `.tsx` 导入它——根 `tsconfig.json` exclude 了 `src/client`
且未开 `jsx`，`tsc` 报 `TS6142`。vitest 有自己的 jsx 配置所以测试能过、typecheck 过不了，CI 会拦下。
已挪到 `src/client/pool-failure.ts`（纯 `.ts`，不依赖 React），与 `checkin-error.ts` /
`request-url.ts` 的既有惯例一致。

**测试。** PR 自带 16 例（`request-url.spec.ts` 7 + `pool-failure-text.spec.ts` 9），含两条源码守卫：
每个客户端模块的每处 `fetch(` 第一个实参必须是 `resolveRequestUrl(`（跨行也能抓到），服务端常量必须
保持绝对路径且该模块不得出现 `document` / `window`。守卫经变异验证：解开一处包装后能指名文件变红。

## 4.19.8 (2026-12-04)

### Improvements

#### 签到状态文件记录「本轮实际做了什么」（issue #106 可观测性）

**背景。** 报告者核实 4.19.4 修复时发现：`failures: 0` 无法区分「本轮真的签成了」和「这个账号今天
早已领过、本轮只是幂等返回 0」——两种情况都让它归零。他只能靠 usage 接口里奖励包是否真实存在
来交叉确认（两账号各到账 100 积分），并指出状态文件本身应该能回答这个问题。

**改法。** `AutoCheckinState` 新增可选字段 `lastRound: { claimed, already, failed }`，由
`foldCheckin` 按本轮每个账号的最终状态计数：

- `claimed` — 本轮真正领到奖励的账号数；
- `already` — 今天早些时候已领、本轮幂等的账号数；
- `failed` — 真正失败、会重试的账号数。

`device-already` **不计入** `claimed`——它是拒绝，把它算成「领到了」正好会重新制造这个字段要
消除的混淆。

**兼容性。** 字段可选：老状态文件没有它，读取方按「未知」处理，绝不当作「什么都没发生」。
`auto-checkin-store.ts` 的整体校验不需要改（可选字段自动透传）。

**测试（先红后绿 + 变异验证）。** `tests/auto-checkin.spec.ts` 新增 3 例：claimed 轮、
幂等轮（`failures` 为 0 但 `claimed` 为 0）、混合轮（含 failed / device-already / disabled）。
把 `already` 的计数改成统计 `claimed` 做变异，3 条断言同时变红。

## 4.19.7 (2026-12-04)

### Fixes

#### 请求体恒带 `session_id`，新用户推广型号不再恒报 2001（issue #111）

**症状。** `minimax-m4` 出现在目录里（`solo_work_remote`、300k 上下文、multimodal），但**每一次**
对话调用都被上游拒：`{"code":2001,"message":"missing new user promo request identity"}`。一键
测试把它报成 `unsupported · Trae has not published its function config for this route`，
读起来像「上游没发布、等一等就好」，实际等多久都不会自愈。

**根因。** 该型号的 `display_contact_config.new_user_promo.enable` 是 `true`（倍率 0，原价 0.37，
活动期 2026-12-03 → 12-07），上游对这类**新用户推广**型号额外要求请求体带会话身份。而
`prepareSoloBody()` 只在 **enterprise** 分支补 `session_id`，消费网关路径从来不补。

**改法。** `session_id` 从 enterprise 分支提到 `prepareSoloBody()` 的通用路径：调用方传了就用
调用方的，否则每次生成一个新 uuid。同时更正 `src/solo.ts` 里那句被实测证伪的注释
（「消费网关拒绝带 session_id 的请求体，会回 4001」）。

**为什么现在敢对所有路由都加。** 报告者给了对照实验，我独立复跑确认：消费网关**不拒绝**
`session_id`——`glm-5.3` / `minimax-m3` / `DeepSeek-V4-Flash-Official` / `kimi-k3` /
`qwen3.8-max` / `minimax-m2.7` 六个型号，带与不带都正常流式应答；Trae IDE 自己也每次都带。
`session_id` 是**必要且充分**：只加这一个字段 `minimax-m4` 就通，`chat_session_id` /
`user_message_id` 单独加无效。

**顺带修的一处误导。** `2001` 这一个 code 承载两种完全不同的情况：issue #39 的
`no function config found for appId=…`（名册暂时为空，等一等会自愈）和本次的
`missing new user promo request identity`（请求体缺字段，永远不会自愈）。`describeTraeFailure`
现在按上游 message 分流，后者报「请求体缺少会话身份，不是上游故障」，不再把可修问题说成上游条件。

**测试（先红后绿 + 变异验证）。** 新增 5 例：`tests/solo.spec.ts` 3 例（恒带 session_id、
尊重调用方传入、每次不同）＋ `tests/solo-bridge.spec.ts` 2 例（两种 2001 message 分流）。实现前
确认失败，实现后全绿；删掉 `session_id` 那一行做变异，4 条断言同时变红。

**改动到的既有断言。** `tests/solo.spec.ts` 的精确 `toEqual` 改为 `toMatchObject` + 显式
`session_id` 断言（uuid 无法钉字面量）；`tests/enterprise-provider.spec.ts` 里
「消费路由不带 session_id」改为「消费路由也带，且每次不同」——那条断言的旧前提已被实测推翻。

## 4.19.6 (2026-12-01)

### Fixes

#### 卡片标出「当前通道不支持」的模型，不再让它们看起来可用（issue #108 / #109）

`qwen3.8-flash` 这类模型：Trae 的 Remote 目录里有它，但**五个聊天通道的
`get_detail_param` 名册里一个都没有**。插件此前把它们当普通行呈现，用户点了发现
4001，读到的是「插件坏了」而不是「上游不提供」。

现在这类行（`unreachable: true`）在模型名旁标出「当前通道不支持」，鼠标悬停给出
原因。行**仍然可见**（名册沉默不等于不存在，账号档位不同的用户可能能调），只是
不再读作可用。

两个 issue 的根因主张都被实测证伪，取证记在 `docs/ISSUE108_109_DIAGNOSIS.md`：

- **#108 说 Seed-Code 应改走 `chat_v3`**：实测 `solo_agent_remote` / `chat_v3` /
  `solo_coder` 三个通道**全部 OK**，插件当前的归属本来就是对的，不需要改。
- **#109 说 qwen3.8-flash 缺 v2 协议字段**：给请求加 `use_v2_process` /
  `is_new_pe` / `native_function_call`（顶层与 `extra_info` 两种位置，8 种组合）
  **全部仍是 4001**。真因是 `config_name` 不在任何名册里——校验失败发生在协议
  版本判断之前。
- **阳性对照**：同账号同时段 `qwen3.8-max` / `qwen-3.7-plus` / `qwen-3.5` 均正常，
  排除凭据、网络、限流。

复现脚本 `node scripts/probe-issue108-109.mjs`（零额度，只读名册与 remote 目录）。

## 4.19.5 (2026-11-30)

### Fixes

#### 传输层失败保留 error.cause 短码，502 消息不再同形（issue #107）

**症状。** Node 的 `fetch`（undici）不管底层是 DNS 失败、连接被拒、连接重置还是代理掐断，抛的都是同一个 `TypeError: fetch failed`，真正原因挂在 `error.cause`。三处传输 catch 用 `String(error)` 把它丢了，用户拿到的 502 全是同一句 `transport error: TypeError: fetch failed`，无法定位。报告者实测同一网关、只改 DNS 结果顺序：默认 AAAA 优先时 `ECONNRESET`，ipv4first 时 HTTP 200——cause 里明明写着 `ECONNRESET`，却被吞掉。

**改法。** 新增 `src/fetch-error.ts` 的 `describeFetchError()`：沿一层 `error.cause` 取短码拼在 `fetch failed` 后面（有 `code` 取 `code`，否则退化到 cause 的构造器名），只拼短码不拼整段原因（卡片理由行有 72 字上限，长文本会被截断反而更难读）。接入三处传输 catch：`src/solo.ts:487`（SOLO 对话）、`src/solo-bridge.ts:665`（SSE 流读取）、`src/raw-upstream.ts:102`（Raw Chat v2）。

**兼容边界（都没碰）。** 保留 `transport error: ` 前缀且 `[CODE]` 拼在 `fetch failed` 之后，所以 pi-ai 按 `transport error` 判可重试、`/transport error:.*fetch failed/iu` 的判别、`classifyTraeFailure`、`raw-capability` 与 `model-probe` 的 `status === 0`、账号池按 kind 分类的逻辑全部不变。只改报错文本，不动 kind / status。IPv6 不可达属于环境问题，没有在插件里设 `dns.setDefaultResultOrder("ipv4first")`（进程级副作用），受影响用户自行用 Node 的 `--dns-result-order=ipv4first`。

**测试（先红后绿 + 变异验证）。** 新增 `tests/issue107-fetch-error-cause.spec.ts` 7 例：helper 5 例（ENOTFOUND、refused/reset/timeout、无 code 退化、cause-less 不变、正则仍匹配）＋ 三处接线各 1 例。实现前确认失败，实现后 7/7 通过；把三处接线逐个改回 `String(error)` 做变异验证，每次对应用例立刻红。

## 4.19.4 (2026-11-29)

### Fixes

#### 修复每账号签到设备号的形状，恢复独立签到（issue #106）

**根因与依据。** 4.19.0 引入的 `pool.perAccountCheckinDevice` 把 SHA-256 的前 32 个十六进制字符
直接当作 `x-device-id`，但桌面客户端真实的 `iCubeAuthInfo://icube-dc:<digits>` 设备号是 16 位
纯数字。issue #106 用同一账号、同一时段做紧接对照：旧哈希形状 0/8 成功，数字形状 1/2 成功；
三天累积为旧形状 0/18、数字形状 5/11。换盐只能换值，不能换形状，因此 4.19.2 / 4.19.3 的
`9074` 换号重试也一直沿用同一个错误形状。

**改法。** 稳定号与 `9074` 重试号统一经过 `numericCheckinDeviceIdOf()`：保留原来的种子
（本机号、账号、attempt、round），取 SHA-256 前 64 位映射到 `[10^15, 10^16)`，输出 16 位
纯数字。稳定性、按账号/机器/轮次分离的性质不变；开关关闭时仍发送本机真实设备号，行为逐字节
不变。

**边界。** 这里恢复的是「每个账号各自一份」的独立签到，不让同一账号领取多份；同一账号仍按
「账号 × 自然日」去重。没有增加重试次数，也没有把设备号写入磁盘或用于聊天路径。

**测试（先红后绿）。** identity 的稳定号与重试号、account-pool 的跨轮次重试号都新增 16 位
数字形状断言；实现前确认 3 条失败，实现后聚焦测试 89/89 通过。完整验证：
`pnpm run check`（118 个测试文件 / 1554 例通过，双 tsconfig 与构建通过）、
`pnpm run verify:privacy`（17 项通过，无 SKIP）。

## 4.19.3 (2026-11-26)

4.19.2 之后的两批改动：**补上 schema 补根修复漏掉的三格**（同一个 `400` 还在的
形状）、**9074 重试号按轮次换新**（当天第二轮不再重发已被拒的号）、把**真实积分
数值**从仓库里清掉，以及一批文档与脚本的准确性修正。另外补记 4.19.2 漏写的
PR #104。

### 一、补 4.19.2 漏记的一项：自动签到的 9074 换号重试

4.19.2 的发布说明只写了 issue #98（schema 补 object 根），但同一版**还**包含了
PR #104 的三处用户可见改动，双语 README 都已描述，CHANGELOG 与 GitHub Release
却一字未提。按「CHANGELOG 记结论与依据」的要求补记在这里：

| 改动 | 内容 |
| --- | --- |
| 首发错开 | 新的一天首次尝试落在启动后 0～20 分钟（`FIRST_ATTEMPT_SPREAD_MS`），窗口写入状态文件，重启不重掷 |
| 退避抖动 | 在基准步长上随机加 0～20%（`RETRY_SPREAD_RATIO`），**只加不减**，不会把退避变成热循环 |
| 换号重试 | 每个账号在 `9074` 后多两次机会（2 次 / 间隔 5 秒），每次换一个派生号（`checkinRetryDeviceIdOf`）；`attempt 0` 仍是当天那个稳定号 |

**关于「这是不是绕过活动规则」——4.19.0 里写过「不做轮换、不重试」，4.19.2 反着做了，
所以理由必须写下来。** 4.19.0 拒绝的是「靠大量设备号把一个账号的额度刷多份」。
issue #103 的实测排除了这个方向：换 `x-machine-id`、换 UA、换设备号**形状**全部无效，
说明 `9074` 不是指纹或风控判断，是名额挤兑；而且发放侧按「账号 × 自然日」去重，
同一账号换号重复 claim 是幂等成功——**换号重试不产生多一份奖励**，只是让「被挤兑撞掉的
那一次」还有机会重来。上限刻意很小（2 次、5 秒），不是对抗端点。

**审计后补修：重试号现在按「轮次」换新（本次已修）。** 4.19.2 那版把盐写成
「本机号 + 账号 + attempt」，**不含日期也不含轮次**——于是每一天每一轮算出的
`attempt 1` / `attempt 2` 都是同样两个号。自动签到每 30 分钟跑一轮，某天第一轮三个号
全被 `9074` 拒掉之后，当天剩下的十九轮重发的还是那三个已被拒的号：等于把「结构上不可能」
推迟了一轮，没有消除。

现在盐里多了当天已失败批次数（`state.failures`）：`checkinRetryDeviceIdOf` 接受
`round` 参数，`AutoCheckinDeps.run` 把它传出去，经由 `poolDepsOf` →
`claimCheckinOf` → `checkinDeviceIdFor` 一路落到派生函数。**`round` 为 0 时哈希串与
改动前逐字节相同**，所以一天里没撞过第二次 `9074` 的批次行为完全不变；手动签到走的是
不带 `round` 的 3 参调用，仍是当天那个稳定号。

刻意不用时间戳当盐：重启会从状态文件读回同一个 `failures`，同一轮内算出的号依然可复现
（同一天里「第 N 轮的第 M 次尝试」是确定的），不会因为重启就变成一批新设备号。

### 二、schema 补根修复的三个缺口（同一 seam）

issue #98 的修复（随 4.19.2 发布）覆盖了报告里那个形状，但代码审计发现它漏了三格，
都是同一个「映射表没被编译」的问题：

1. **参数名撞 schema 关键字时完全不生效。** 第一版按**键名**判断「这像不像映射表」，
   于是参数名叫 `type` / `name` / `description` / `title` / `enum` / `const` / `strict`
   的映射表被误判成 schema，包裹分支直接跳过——那正是本 issue 要修的 400。
   DSH 的参数名不受限制，`rename({name:{type:'string'}})` 完全合法。
   **改法**：判断依据从「键名」换成「值的形状」——schema 的 `type` 是字符串，
   而叫 `type` 的参数映射到的是对象。只有 `properties` / `parameters` 两个容器键
   仍然无条件排除（它们的值形状重叠到无法区分）。
2. **空映射表 `parameters: {}` 不被包裹。** 无参工具在 DSL 里就是 `{}`，
   `defineTool()` 把它编译成 `{ type: 'object', properties: {} }`。留空同样是缺根 400。
3. **DSH 的 `type: 'json'` 叶子原样出去。** JSON Schema 里「任意 JSON 值」是没有
   `type` 的 schema，`json` 不是合法类型值，同一个严格后端会拒。现在编译成 `{}`。

**边界（仍然不改）**：其它畸形 schema（属性里写 `required: 5`、`type` 拼错、
`required` 列了不存在的字段）照样会把整轮打挂——这是 seam 守卫，不是 schema 编译器，
替调用方静默改写语义比报错更糟。`properties` 容器内部的值不参与判断：合法 DSL 的嵌套
对象必须是 `{type:'object',properties}`，手写 DSL 的畸形嵌套不在兜底范围内。

### 三、把真实积分数值从仓库里清掉（隐私）

4.19.1 的 CHANGELOG 写了两个账号的**真实**积分（并自述「两个数都是真的」），
同一组数字还进了 `src/account-pool.ts` 的注释与 `tests/account-pool.spec.ts` 的夹具。
`tools/demo-accounts.ts` 自己写着「a balance is as identifying as the account name」，
这条正是它禁止的事；而这些文件里 CHANGELOG 随 npm 包分发，属于「发出去就收不回来」。

**改法**：CHANGELOG 改成量级描述（「千级与百级」），源码注释与测试夹具换成编造的数值。
历史不重写（既有决定），4.19.1 那一节保持原样不动，只在此说明。

**为什么两道门禁都没拦住**：`tests/privacy.spec.ts` 的 `FORBIDDEN_HASHES` 只哈希账号名 /
id / 本机路径，`verify:privacy` 只看 PNG 字节、OCR 文本与版权署名——**没有一条检查看
数值型余额**。「17 项全过」是真的，泄露也是真的。

### 四、文档与脚本的准确性修正

- `docs/ISSUE98_*`、`docs/RELEASE_NOTES_v4.19.2.md` 里引用的 `@deepseek-ai/dsh-tools`
  行号是错的（写成 `800-809` / `2762-2770`，实际 `274-283` / `433-445`，`defineTool()`
  在 `:320` 调用）。已更正并标注以 `0.2.2-rc.5` 为准。
- `docs/ISSUE98_DIAGNOSIS.md` 把「required 提升分支」误称为「包裹逻辑」——那个分支当时
  只提升 required，从不包裹。措辞已改。
- `@local/dsh-modes-pack` 的行号由报告者提供，本机未安装该插件、未复核，已在文中标明。
- `src/account-pool-run.ts` 把实测间隔写成「five-minute gaps」，与 issue #103 的
  「间隔 5 秒」差 60 倍，同一批改动的 `src/auto-checkin.ts` 写的是 5s。已对齐。
- `docs/PENDING_0.2.3.md` 写「五条写入 POST 路由」，实际列了六条。已改。
- `RELEASING.md` 说 `verify:release`「共 20 项检查」，实际随包文件数变化（22～23 项）。
  改成不写死数字。
- `scripts/verify-release.mjs` 在没有随包文件改动时把「tag 之后的提交」打印成「无」，
  读起来像「没有任何提交」，会掩盖 tag 不是分支顶端这件事。改成报文件数。
- `AGENTS.md` 第 4 节说 pack 清单不该有 `scripts/`，但 `scripts/verify-windows.mjs`
  是在 `files` 白名单里**有意**随包的。措辞收紧到 `scripts/verify-release.mjs`。

### 测试与验证

`tests/raw-chat.spec.ts` 净增 3 条（参数名撞关键字、空映射表、`json` 叶子），
**先确认三条全红**（`Tests 3 failed | 14 passed`）再实现到通过。另外把一条既有断言
按新语义修正：`normalizeTraeToolSchema({})` 现在返回 `{ type: 'object', properties: {} }`，
因为该入口收到的值就是 `parameters`，`{}` 在那里只有一个读法。

`tests/account-pool.spec.ts` 净增 3 条（派生函数按轮次换号、runner 把轮次传到位、
以及「轮次必须从 deps 读」的守卫），先确认失败（`expected 2 to be 4`——两轮算出的号
确实是同一组）再实现；并分别做了变异验证：把盐里的轮次去掉、或让 runner 不传轮次，
对应用例立刻红。另按新签名更新一条既有断言（`run` 现在收到 `(done, round)`，第二轮是 `1`）。

**接线时踩到一个只有人眼能发现的坑，记在这里**：第一版只把 `round` 写成
`claimCheckinOf` 的**默认参数**（`round = checkinRound`），却忘了把 `checkinRound`
放进 `TraePoolRunnerDeps`——于是 `deps.checkinRound` 恒为 `undefined`，runner 把它
归一化成 0，**每个轮次又退回同一个号**。`tsc` 完全看不见这件事：默认参数让字段缺失
也能编译通过，测试也会绿。补上字段后又加了一条守卫用例，专门只设 deps 字段、忽略
第三参数来读，把这条断掉的线钉住。

全仓 118 文件 / 1554 例全过；typecheck 双 tsconfig 0 error；`verify:privacy` 17 项全过、
无 SKIP；`verify:release` 对已发布的 4.19.2 仍报 23 项一致（本节属于 4.19.2 之后的改动，
不影响已发布产物）。

## 4.19.2 (2026-11-26)

修掉 issue #98：在会话里挂上 `mode_prompt` 这个工具后，走 Trae 的每一轮都 `400`，
报 `tools.15.function.parameters must be a JSON Schema of type object`。换成别的
provider 同一套工具就正常——不是账号、凭据或网络的问题。

### 根因：一个「属性映射表」被当成了 schema 发出去

`mode_prompt` 由第三方插件 `@local/dsh-modes-pack` 注册，它直接调
`ctx.tools.register()` 并传入 DSH 的**简写参数 DSL**：

```json
{ "mode":   { "type": "string", "required": true, "enum": ["project","creator-plus"] },
  "action": { "type": "string", "required": true, "enum": ["read","write"] },
  "text":   { "type": "string" } }
```

这不是 JSON Schema。把它编译成 `{ type: "object", properties, required }` 的是
`defineTool()`；而 `tools.register()` **只校验 `output.schema`，不看
`definition.parameters`**。于是这份映射表被原样塞进 `tools[15].function.parameters`，
Trae 的 DeepSeek 后端在入口处要求每个工具的 `parameters` 是 object 根，且 `tools.N`
**整批一起校验**，一个不合法就整轮 400。多数 provider 对 schema 宽松，所以只有
Trae 爆。

### 插件侧的防守：补一个 object 根，别让上游替调用方判死

`normalizeTraeToolSchema`（issue #49 加的那条）只做一件事——把属性内的 draft-3
`required: true` 提升成父级数组，**不补根级 `type: "object"`**，所以救不了这个形状。
本版补上第二个半边：

- 认出一个「裸属性映射表」并把它包成 `{ type: "object", properties, required }`，
  与 `defineTool()` 的产物一致——**不加 `additionalProperties: false`**，
  DSL 编译器本来也不加，加了会反过来禁止工具真正要收的参数。
- 判断范围刻意收窄。只在两个位置尝试包裹：`normalizeTraeToolSchema` 的直接入参，
  以及任何 `parameters` 键的值。**`properties` 容器本身不参与判断**——它也是
  「名字 → schema」的映射，按形状猜会把每个合法 schema 的属性再包一层，
  产生 `{ type: "object", properties: { properties: … } }`。
- 空对象、只含 `type` 的叶子、工具记录都不会被误包。

### 测试（先红后绿，净增 3 条）

`tests/raw-chat.spec.ts` 新增：裸映射表长出 object 根；修复穿到 raw-chat draft
而合法的 schema 逐字节不变；不是映射表的东西不被乱包。先确认前两条失败
（`Tests 2 failed | 12 passed`）再实现到通过。用变异验证过它们真能抓回归：
把包裹分支关掉，这两条立刻红。

验证：`pnpm test` 118 文件 / 1548 例全过（原 1545 + 新 3）；typecheck 双 tsconfig
0 error；build 完成；`verify:privacy` 17 项全过、无 SKIP。

### 边界（写下来免得被当成已保证）

- 这只修「缺 object 根」这一种不合法。**其它**畸形 schema（属性里写 `required: 5`、
  `type` 拼错、`required` 列了不存在的字段）仍然会把整轮打挂——插件不是 schema
  校验器，也不该替调用方静默改写语义。
- 注册侧的正解在 `modes-pack`：用 `defineTool()` 包裹，或把 `parameters` 换成
  原始 JSON Schema。本版是插件侧的最后一道防线，不是替代品。
- 这条修复只在 Trae 的两条请求路径上跑（raw-chat 与 SOLO）。其它 provider 不经手。

## 4.19.1 (2026-11-25)

修掉 issue #102：账号池开着时，「N 积分将在 7 天内过期」会在两个账号的数之间反复横跳，看起来像读数坏了。两个缺陷叠加：

### 一、提示没说它是「谁」的

`credits.expiry` 由 `web_user_ent_usage` 的一次快照算出，而那次读用的是账号池轮换后**当前计费**的账号——这是 issue #95 时刻意做对的语义（id、名字、到期、余额必须说的是同一个账号）。但提示文案只报数字，不说账号名，于是换人计费时同一个提示就换了数：1,143 与 143 两个数都是真的，只是属于两个账号。

**改法**：四条 `row.expiryWarning*` 中英文案统一加「账号 {account}：」前缀，卡片与 composer 浮层两个渲染点都传 `signedIn.accountName`。两处仍共用 `expiry-ladder.ts` 的同一套 key，不会再次各自漂移。

### 二、池的排序键看不见 7 天桶（真正的 bug）

`poolCreditsOfAccount()` 的 `expiringSoon` / `nearestExpiryMs` 取自 `within3d`，而提示报的是最紧的非空档（常常是 `within7d`）。实测两个账号 `within3d` 都是 0、但 7 天内到期分别 1,143.70 与 142.77：两边 `expiringSoon` 都是 0，`rankPool()` 的「快过期的先花」这条规则**从未触发**，排序直接落到总积分——两个账号余额常年只差 0.1~0.9 分，每扣一轮分就换人计费。这与 `rankPool` 注释里记的 workbuddy issue #70 是同一个 bug 形状，只是在 3 天/7 天这一层重现。

**改法**：把投影抽成纯函数 `poolCreditsOf()`（`src/account-pool.ts`）并改用 `within7d`，`src/index.ts` 调用它。7 天桶是累积嵌套的，它的 `earliestExpiresAtMs` 与 24 小时桶是同一时刻，所以读宽档**不会**丢失紧急度，只是不再忽略 3–7 天之间那笔钱。字段注释里的「3 days」同步改成「7 days」。

**测试（先红后绿，净增 6 条）**：`poolCreditsOf` 4 条——7 天桶可见、累积桶不丢最早到期时刻、无到期数据时为 0、端到端排序把 7 天风险账号排在余额更高的账号之前；composer 与卡片各 1 条——提示带账号名。全部先确认失败再实现到通过。

验证：`pnpm run check`（双 tsconfig、118 文件 / 1537 例、构建完成）、`pnpm run verify:privacy`（17 项全过，无 SKIP）。

## 4.19.0 (2026-11-25)

### 可选「每个账号一个签到设备号」：多账号不再只领一份（issue #100 / PR #101）

**症状。** 国内版账号池放多个账号在一台机器上，每天签到只有排在最前面的那个到账，其余
拿业务码 `9095`。实测 `checkin_credits/status` 的 `did_checked_in` 对三个账号全为 `true`
（该字段按 `x-device-id` 回答），而 `checked_in` 只有第一个为 `true`——Trae 把每日签到名额
记在**安装级**的 `x-device-id` 上，一台机器只有一份。

**边界先说清楚，避免被当成别的东西。** #64 / #92 里已经确认过「一台设备每天只能签一个账号」，
并明确拒绝过「补 IDE 指纹头」「设备号轮换重试」——后者等于绕过活动规则，且「同账号 × 大量
设备号」正是风控最易识别的形态。本版**不做轮换、不重试、不伪造指纹**：每个账号只有一个
稳定的派生号。发放侧按「账号 × 北京自然日」去重，同一账号换设备号重复 `claim` 是幂等成功，
当天仍只产生一个签到包——所以能做到的是「每个账号各自拿到本来就该有的一份」，做不到让
一个账号领多份。`9074`「当前参与用户太多」是频次限制而非设备限制，换设备号后仍可能遇到，
本版不解它，也没有拿它做重试循环。

**改法。** 新增**默认关闭**的账号池开关 `pool.perAccountCheckinDevice`（设置里叫「为每个账号
使用独立的签到设备号」）。打开后，仅签到两条路由（`checkin_credits/status`、`claim`）改用
按 `sha256('trae-checkin\0' + 本机 deviceId + '\0' + 账号 id)` 前 32 位派生的设备号；聊天、
用量、刷新路径一个字节不变。`9095` 在开启时不再中止整批，也不再把自动签到的当天封盘——它
只说明「这一个账号自己的名额用完了」。关闭时每个请求发的 `x-device-id` 与改动前逐字节一致，
单账号用户零变化。卡片读数与 `checkinState` 走同一派生，避免「卡片说本机已签、批量已各签完」
的自相矛盾。Host 未声明该字段时卡片隐藏整行，防止 newer card 写出被旧 schema 丢掉的开关。

**测试（先红后绿）。** 新增 6 条用例：account-pool「遇 9095 不中止整批」、auto-checkin
「9095 算账号做完而非整机」、identity 派生稳定性/互异性/跨机器不碰撞、card-pool 隐藏/草稿/
放弃修改。全部在实现前先确认失败，再实现到通过。原有「遇 9095 中止整批」用例保留不动，
测的是默认路径。

验证：`pnpm run check`（两个 tsconfig 零错误、118 文件 / 1531 例、构建完成）、
`pnpm run verify:privacy`（17 项全过，无 SKIP）均通过。

## 4.18.8 (2026-11-24)

修掉 issue #96：**在 DSH 0.2.3 上，会话里只要出现过一张图，此后每一次请求都失败**，报
`Image request maxImageBytes must be a positive integer.`

### 手搓的 profile 少了一个 0.2.3 新增的必填字段

DSH 0.2.3 对**解析后**的 provider profile 做了两件与图像有关的事：

| 字段 | 0.2.2 | 0.2.3 |
| --- | --- | --- |
| `requestImageMaxBytes` | 必填 | **已删除**（改名为 `maxImageBytes`） |
| `maxImageBytes` | 不存在 | 可选（解析后的新名字） |
| `requestImageBudgetCount` | 不存在 | **必填**（字节预算的除数） |

这两件事都由宿主的 `resolveProfiles()` 完成——而**本插件从不走那条路**，它从活的 Trae
目录手搓 `ResolvedPiAiProviderProfile` 字面量。于是 0.2.3 的改名和默认值对这两条路由都
没有发生，`REQUEST_IMAGE_BUDGETS` 还停在 0.2.2 的五个字段。

### `NaN` 骗过了宿主的守卫

缺了除数，0.2.3 的 `resolveImageRequestBudget()` 逐行推下去：

```text
floor(20_971_520 / undefined / 4) * 3   → NaN
Math.min(NaN, 1_048_576)                → NaN
if (NaN < 1) throw INVALID_CONFIG       → NaN < 1 是 false，守卫不触发
requestImageTarget() 把它写成 maxImageBytes → NaN
附件层 checkedInteger() 拒绝            → INVALID_ATTACHMENT_REF
```

最关键的是第三步：守卫本该报出可读的 `INVALID_CONFIG`（「图像字节预算配错了」），实际报的
却是 `INVALID_ATTACHMENT_REF`（「附件引用不对」），把人往完全错误的方向带。

### 一张图毒掉整个会话，且不会自愈

0.2.2 的 stream 直接把 profile 上的两个数传给附件层，从不调用 `resolveImageRequestBudget()`，
所以缺字段无害。0.2.3 改成提前解析，而触发条件是 `options.messages.some(contentHasImage)`
——扫的是**整个请求的历史**，不是这一轮新加的消息。

实测（真实 `0.2.3-alpha.2` 包，修复前的 profile）：

```text
[1 pure-text                  ] OK
[2 text turn, image in history] THROW INVALID_ATTACHMENT_REF
```

所以：会话里从没出现过图片 → 正常；出现过一张图 → **此后每一轮都失败，包括纯文字轮次**，
而且不会自愈（历史里的图不会消失）。这解释了报告者的「0 次工具调用、378 毫秒」：第一张图
进来之后，那条会话就废了。

而用户躲不开：图片勾选框对 Trae 标了 `multimodal` 的模型是**勾中且只读**的（issue #16 的
既定设计），报告者确认「无法勾选掉」。

### 修法：两个拼写都写，除数按路由给

peer 范围同时覆盖 0.2.2 与 0.2.3，所以**一个对象要同时满足两条线**：0.2.2 读
`requestImageMaxBytes`，0.2.3 读 `maxImageBytes`，各自忽略对方不认识的那个 key。
不需要版本分支，也**不能删旧拼写**——删了 0.2.2 那条线就退回它自己的默认值。

除数是这次真正的取舍。解析后的上限是 `min(份额, 显式上限)`，所以除数一旦让份额掉到 1 MiB
以下，**真正决定上限的就变成了份额**，那个显式写着的 1 MiB 成了摆设：

| 除数 | 消费者 20 MiB 份额 | 企业 8 MiB 份额 | 显式 1 MiB 上限是否生效 |
| --- | --- | --- | --- |
| **14** | 1,123,473 | 449,388 | 仅消费者路由 |
| **5** | 3,145,728 | 1,258,290 | 两条都生效 |
| 6 | 2,621,439 | 1,048,575（**差 1 字节**） | 仅消费者路由 |
| 20（宿主默认） | 786,432 | 314,571 | 都不生效 |

`floor(20_971_520 / 14 / 4) * 3 = 1_123_473`，**15 就掉到 1_048_575——差一个字节**；企业
路由 8 MiB 同理，5 给 1_258_290，6 给 1_048_575。所以取**消费者 14、企业 5**，每条路由都
是「份额仍高于 1 MiB」的最大除数。若图省事全用 14，企业路由的每图上限会被悄悄压到
449,388 字节（显式声明值的 43%）——那正是这个 bug 的另一种形态。

### 为什么类型检查没拦住

`devDependencies` 钉在 `0.2.2-rc.5`，所以类型环境里的 `ResolvedPiAiProviderProfile` 根本
没有 `maxImageBytes` 和 `requestImageBudgetCount`，直接写进 `Pick<>` 会报 TS2344。改用本地
接口 `PiAiImageBudgetFields023` 与 `Pick<>` 相交，让 0.2.2 的类型环境也能编译，且不假装
0.2.2 有这两个字段。

**根本修法是把 devDependency 提到 0.2.3 并让测试跑在 0.2.3 上**——本版先让代码在两条线上
都正确，那一步单独做。

### 验证

新增 `tests/adapter-image-budget-023.spec.ts`，6 条断言**先红后绿**（修复前 5 条失败）。
断言的是**值**不是「字段存在」：重算 0.2.3 的真实公式要求解析后上限 `=== 1_048_576`，
要求每条路由的份额**严格大于** 1 MiB，并钉住每条路由的除数与份额具体数字——这样「把除数
改成宿主默认 20」或「全用 14」都会被挡下。

端到端用**构建产物 `lib/` 里真实的 profile** 跑真实 0.2.3 适配器，三条路由的文本轮次与
带图轮次全部通过：

```text
[trae]            count=14 share=1123473 resolvedCap=1048576
[trae-enterprise] count=5  share=1258290 resolvedCap=1048576
[trae-global]     count=14 share=1123473 resolvedCap=1048576
```

详细推导与实测记录见 [`docs/ISSUE96_DIAGNOSIS.md`](docs/ISSUE96_DIAGNOSIS.md)。

## 4.18.7 (2026-11-22)

修掉 issue #95：**输入框工具栏的积分读数与弹出浮层里的积分读数不同步**——同一屏上、同一个账号，
出现两个余额。

### 一个账号、一个数、一次读

两处读数来自**两次互不知情的读**：

| 位置 | 数据来源 | 何时读 |
| --- | --- | --- |
| 输入框工具栏的读数 | 用量文档的 `credits.generalAvailable` | 挂载时 + 每 5 分钟一次 |
| 浮层表格里那一行 | 逐账号余额路由（`account-credits`） | **浮层打开时** |

浮层打开时**不**重读用量文档。于是工具栏的数是上一次轮询时的余额，浮层的数是打开那一刻的
余额——报告者那次差 3 分：轮询之后又跑了一轮对话，扣了 3 分。同一块屏幕把一个余额的两个时刻
当成两个数展示，而用户无从分辨。

第二层更隐蔽：**用量文档里的 `accountId` 与它携带的积分不是同一个账号**。`accountId` 取自账号
列表的 `selected`（**保存的绑定**），积分却读自 `store.resolve()`——而 `resolve()` 认账号池的
轮换。池开着时两者不是同一个账号，那份文档就变成一件同时描述两个账号的东西：id 是 A 的，名字、
到期时间、积分是 B 的。

而且**顺序本身**就是坑：账号池的选择是在**组装池小节时**跑的（`applyPoolSelection()`），而池
小节在文档的后半段才组装。于是即使把 `accountId` 改成「凭据自己的 id」，它读到的仍是**请求刚
开始时**轮换指向的账号——而积分读的是**池选完之后**那个账号。改一处不改顺序，文档照样同时描述
两个账号。

本机实测（池开着、两个成员都在池里），两条路由对着打：

```text
usage           → { accountId: <绑定账号>, accountName: <池选中账号>, credits: <池选中账号的余额> }
account-credits → [ { id: <绑定账号>,   selected: true,  generalAvailable: <绑定账号的余额> },
                    { id: <池选中账号>, selected: false, generalAvailable: <池选中账号的余额> } ]
```

浮层那一行（带 `selected`）是**绑定**账号，它的余额与工具栏上那个数根本不是同一个账号的余额；
而浮层自己又用 `selected` 找「当前行」，于是把工具栏的数安到了**另一个账号**的行上。

没有账号池时 `resolve()` 就是绑定账号，两者合一——所以这不是「开了池才有」的毛病，而是**平时
不显形、开了就显形**。

五处改动，缺一不可：

1. **文档的身份必须在池说话之后才读**（`src/web-status.ts`）：池小节（也就是池的选择跑的地方）
   先组装，**然后**才从 store 重新读一次身份。于是 id、名字、到期时间、积分说的是**同一个**
   账号——池挑了谁就是谁。账号列表里的 `selected` 保持原义：它是保存的绑定，卡片的「保存当前
   选中账号」读的是它。
2. **当前行是「正在计费」的那个账号**（`src/client/ComposerPoints.tsx`）：先看账号池小节的
   `current` 标记（「当前计费：X」那个口径——它指的正是携带余额的那个账号），再看文档自己的
   `accountId`，最后才是表格的 `selected`。池的标记排在前面是有意的：**插件两半不同步时它仍然
   正确**——客户端包从磁盘提供，浏览器刷新可能拿到新的客户端而宿主进程里跑的还是旧模块。
3. **当前行的数字就是工具栏那个数字**：浮层里「当前」那一行不再另读一份余额；**其它账号的行
   仍各自读自己的余额**——文档只知道一个账号。
4. **打开浮层重读用量文档**：打开浮层就是「现在还剩多少」的提问，于是工具栏的数也在那一刻变
   新，两处从此取自同一时刻。浮层脚注的「最近刷新」也从此与工具栏那个数、当前行那一格同源。
5. **打开浮层的那次重读不会被在途的轮询读吞掉**（`src/client/ComposerPoints.tsx`）：原来的
   `inFlight` 是个布尔量，轮询正在读时浮层的那次读会被**直接丢掉**——于是浮层又读到一份比工具栏
   新的余额，正是本版要消掉的那种不一致。现在在途的读是**被等待**，不是被跳过。

另有一处**行为变化**：**账号池开着的时候，浮层不再提供「点行切换账号」**。点行写的是保存的绑定，
而池开着时计费账号由池挑——那个按钮按下去什么也改不了，所以不画了（账号池卡片本身是同一套
做法：池开着时它只写「当前计费：X」，不画手动选择器）。浮层里保留账号名与圆点，并在底部写明
原因。

### Tests

- `tests/composer-points.spec.tsx` 新增 **6 例**（先写会红的）：① 工具栏的数与浮层当前行必须
  相等——同一账号的余额不许出现两个数；② 当前行认**正在计费**的账号，不是表格 `selected` 说的
  （池轮换时不会把数安到别的账号行上）；③ 池的「当前计费」标记优先于文档的 `accountId`（插件
  两半不同步时也不会安错行）；④ 打开浮层会重读用量文档（两处读的是同一时刻）；⑤ **轮询正在
  在途时那次重读不会被吞掉**；⑥ 池在挑人时不提供切换按钮（不画一个按下去什么也改不了的控件）。
- `tests/web-status.spec.ts` 新增 **2 例**：① 用量文档的 `accountId` 是它**读**的账号，不是保存
  的绑定；② 池在文档组装中途挑了另一个账号时，文档报的是**池挑的那个**（顺序回归）。顺带把该
  文件的夹具改成**真的**由凭据推导账号 id（`traeAccountId`），而不是手写的 `'account-1'`——
  夹具与生产同源，才谈得上「文档说的是它读的那个账号」。
- `tests/issue77-fast-first-paint.spec.ts` 的一处计数断言随「身份读两次」更新（首屏读的仍是
  **本地**凭据，`resolve()` 仍然是 0 次——首屏不许由一次令牌刷新决定何时出现，这条没动）。
- 全仓 **117 文件 / 1518 例**通过；typecheck 与构建通过。

### 已知的边界（写下来免得被当成已保证）

- **「最近刷新」描述的是用量文档的读数时刻**，也就是工具栏那个数（以及当前行那一格）的时刻。
  浮层里**其它**账号的余额是逐账号路由另外读的，两者相差一两秒；它们本来就不是同一个账号，
  差一个时刻不影响任何一个数。
- **账号池开着时，浮层不再能切换绑定账号**。绑定在池里其实是兜底（成员全都不可用时才轮到
  绑定），要换绑定请到设置页——那里的账号池卡片同样在池开着时不提供手动选择器。
- **浮层的行仍然列出本区域的全部账号**（不只是池成员），非池成员的余额照常显示，只是那个
  账号此刻不在计费。
- **账号池卡片自己的「当前账号」与「积分汇总」仍然是两处来源**：卡片表格里每行的余额是逐账号
  读出来的，汇总那一块是宿主计费账号的积分。本版只修输入框这一侧；卡片那一侧要合并，得先决定
  「卡片上那个总数该是哪个账号的」，那是另一个决定。

## 4.18.6 (2026-11-22)

> **补记（2026-11-22 发布后实测）**：本节下面「输出上限本身」那一段关于 `max_tokens` 的
> 说法**不成立**，据实更正——**请求里从来就没有 `max_tokens`**：活着的 SOLO 通道
> （`llm_utils_chat`）按设计丢弃这个字段（`prepareSoloBody` 只构造已证实的信封，
> `tests/solo.spec.ts` 已钉住；会转发它的 Raw Chat 通道是 `enabled: false` 的）。
> 实测（CN 实时凭据，三次真实生成）：上游按**模型自己公布的 `max_tokens`** 截断
> （`deepseek-v4.1-flash` = 32000，三次都精确停在 32000），与请求里写没写无关；
> 而且上游到上限时给的是 `finish_reason: "stop"`，**不是 `"length"`**。
>
> 两条后果：① issue #93 原先建议的「只保留上游真实原因」**救不了报告者那一例**（上游说的是
> `stop`），真正承重的是本版那条**结构性**判据（参数没闭合 → 报 `length`）；
> ② 报告者的截断成因是**推理与答案共用同一个 32000 上限**（他用 `reasoningEffort: high`），
> 不是「条目没配 `max_tokens`」。**插件侧没有旋钮能抬高上限**——能用的是降 reasoning effort、
> 拆小工具调用、或换一个公布上限更大的配置。完整实测见
> [`docs/ISSUE94_DIAGNOSIS.md`](https://github.com/dingminhua/dsh-connect-trae/blob/main/docs/ISSUE94_DIAGNOSIS.md)。

修掉 issue #93：上游把工具参数**截断**了，桥接层却报 `tool_calls`，下游把一次可恢复的截断
升级成整轮失败的协议错误（`Tool call "run_code": Unexpected end of JSON input`，
`MALFORMED_RESPONSE`，工具根本没执行）。

### 不再用 `sawToolCalls` 覆盖上游的真实 `finish_reason`

`src/solo-bridge.ts` 旧代码用一个布尔量决定结尾的 `finish_reason`：只要流里出现过**任意一个**
`tool_calls` 增量，就把上游真实的原因改写成 `tool_calls`——上游明确说了 `length`（输出被
上限截断）也一样。两种完全不同的情况因此被抹成同一个值，**截断信号完全丢失**：

- 上游发 `finish_reason: "length"` → 被改写成 `tool_calls`；
- 上游连接中途断开、`done` 根本没到 → 兜底也写成 `tool_calls`。

下游只认一个理由：`dsh-llm-pi-ai` 在 `toStreamChunks()` 里写死了
`if (argumentsError !== void 0 && event.message.stopReason !== "length") throw new LlmError(…, "MALFORMED_RESPONSE")` ——
**只有 `length` 才容忍残缺工具参数**（丢弃这次不完整的调用，让模型重来）。`stopReason` 一旦
被伪造成 `toolUse`，残缺参数就被当作「完整但畸形」的响应，整轮失败。

改法有两条，缺一不可：

1. **上游给的原因属于「非正常结束」时直接采纳**（`length` / `content_filter` /
   `network_error`）；桥接层只在**普通结束**（`stop` / `end` / 没有）且工具调用完整时才
   升级成 `tool_calls`。
2. **上游没给原因时（EOF 兜底）桥接层自己判断工具调用是否完整**：参数文本里还有没闭合的
   `{` / `[`，或停在未闭合的字符串里（issue 的现场就是这一种），就是被切断的，报 `length`。

第 2 条刻意**不**用「`JSON.parse` 失败」当判据：那是「畸形」不是「截断」，下游对畸形参数的
报错比这里猜出来的更准确，伪装成 `length` 只会把一次清晰的失败变成一次静默重试。
**闭合但非法**的参数仍旧原样交给下游。工具调用**没有名字**也算被切断——下游无法调用一个
没有名字的工具。

### 事后能分辨「上游截断」与「连接断开」

issue 指出这两种原因事后完全不可分辨。现在桥接层在「有工具调用、且结尾报 `length`」时打一条
warn，带上**已收到的参数长度**（不是参数本身——那是用户自己的代码）、上游原始原因与缺陷类型
（`arguments` / `name`）：上游说了 `length` 是一种形态，流在 `done` 之前就断了是另一种。

### Tests

- 新增 `tests/issue93-truncated-tool-call.spec.ts`（13 例），其中两例**回放真实下游**：用真实的
  pi-ai 客户端读桥接产物，断言 `stopReason === "length"` 且 pi-ai 确实报了 `argumentsError`
  （参数确实是坏的，但结束原因是唯一能容忍它的那个）；另一例把**修复前的产物**
  （`finish_reason: "tool_calls"`）喂给同一个客户端，断言 `stopReason === "toolUse"`——
  这就是 issue 里 `MALFORMED_RESPONSE` 的来处。
- 其余用例覆盖：上游 `length` 被保留、EOF 无 `done` 时自判、参数没闭合时即便上游说 `stop`
  也报 `length`、完整调用（整体到达 / 分片到达 / EOF 到达）仍然是 `tool_calls`、没有工具调用
  时上游原因原样透传、warn 的字段、以及「完整调用不打 warn」。
- 全仓 **117 文件 / 1510 例**通过；typecheck 与构建通过；
  `DSH_STRICT_PRIVACY=1 verify:privacy` 17 项无跳过。
- 新增 `docs/ISSUE93_DIAGNOSIS.md`：现象、根因、三段下游实现（pi-ai / `dsh-llm-pi-ai` /
  `dsh-llm`）逐条引用、判据取舍、验证方式与已知边界。

### 已知的边界（写下来免得被当成已保证）

- **「闭合但非法」的参数不会被本版兜住**：模型写坏 JSON 时，报错仍来自下游，本版不把它
  伪装成截断。
- **截断点恰好落在一个完整 JSON 值之后**（本该 `{"a":1,"b":2}` 却只收到 `{"a":1}`）时，
  结构判据看不出异常；只有上游自己说了 `length` 才能识破。
- **上游模型条目没配 `max_tokens`** 是 issue 记录的复现条件之一。本版修的是「截断被升级成
  协议错误」这件事；输出上限本身仍走上游默认值，配置侧要不要显式配 `max_tokens` 不在本版
  范围内。
- `src/raw-chat.ts` 那条原生 raw 通道原样保留上游的 `finish_reason`，没有 `sawToolCalls`
  这一层覆盖，**没有**同一个缺陷，本版未改。

## 4.18.5 (2026-11-18)

> 本节在上版发布说明之外补记两件事：issue #92 的多 icube-dc 键修复（代码已随上一个
> commit 进入工作树，此前漏记），以及对齐宿主 DSH 0.2.2-rc.5 的版本锚点同步。
> 两者都不改变插件对外契约。**rc.5 锚点同步本身零代码改动**，以 4.18.5 的 `src/` 构建，
> 产物与已发布的 4.18.5 逐字节相同；但 issue #92 改了 `src/identity.ts`，
> **当前（4.18.6 起）随包产物不再与 4.18.5 逐字节相同**。

### 多 icube-dc 键时选数字设备号，并与签名密钥同源（issue #92）

一台 Trae 安装可以同时存在多个 `iCubeAuthInfo://icube-dc:<id>` 键：除数字的 did/rdid
外还有一个 `aha-` 前缀的 ldid。旧实现要求**恰好一个**键，两个并存时返回 `undefined`，
调用方于是退回遥测 UUID——那不是上游认识的设备号，正确账号签到时被判成 `9074`。

`src/identity.ts` 改为按形状选唯一数字后缀作为 device id（不猜位数：线上见过 16 位），
不再用 `.find()` 随便抓一个键。更关键的是把设备号与签名密钥**绑到同一个条目**：
刷新请求体同时带 `DeviceInfo.DeviceID` 和 `DevicePublicKey`，若数字 id 配了 aha 条目的
密钥，上游会回 `20403 Token device not match`；现在解析一次条目、两处共用。
选择规则刻意保守——只有一个任意形状的键时维持旧行为，避免让只持有单个 aha 条目的机器
丢失其 keypair。**新增测试**覆盖「数字 + aha 并存选数字」「设备号与 keypair 同源」。

### 适配：DSH 0.2.2-rc.5（零代码改动）

宿主从 `0.2.2-rc.3` 推进到 `0.2.2-rc.5`（经停 rc.4）。逐包比对 npm 三个 tag 的结果：
**rc.4 只给 `dsh-llm` 的错误码表新增了 `CONTENT_REFUSED` 一个成员**（对应官方
`v0.2.2-rc.3`「内容拒答错误码」指南），rc.5 本身对插件消费的 13 个包**零改动**；
卡槽目录 rc.3 / rc.4 / rc.5 均 116、零变化，`cordis` / `schemastery` / `pi-ai` 未动。

两条新增官方升级指南都**不击中**本插件：本仓库说的 "refusal" 全是 Trae 上游业务拒绝
（HTTP 200 + 非零 `code`，自有 `classifyTraeFailure` 分类），不是 DSH 的 LLM 错误终止块，
也没有 `MALFORMED_RESPONSE` 字面量；插件不设置 `web.searchProvider`、不提供搜索 provider，
搜索默认值改动与它无关。故**无需迁移**。

- **开发树同步**：13 个 `@deepseek-ai/dsh-*` devDependency → `0.2.2-rc.5`，
  `pnpm-lock.yaml` 重新生成（rc.3 条目 0 处 → rc.5 161 处）。`cordis` / `schemastery` /
  `pi-ai` 与 peerDependencies **零改动**：rc.4 / rc.5 已被 `>=0.1.7-rc.1 <0.3.0-0` 放行。
- `tests/dsh-peer-range.spec.ts` 的 `MUST_ADMIT` 补入 `0.2.2-rc.4` / `0.2.2-rc.5`，
  实测过的宿主现在覆盖 rc.1–rc.5 五版。
- `pnpm-workspace.yaml` 的 override 注释版本号 rc.3 → rc.5（值不变）。
- **本次 rc.5 锚点同步本身不产生任何产物差异**：以 4.18.5 的 `src/` 构建，
  `lib/index.js` / `index.d.ts` / `client.js` 的 SHA-256 不变，这比「类型能过」更强：
  新增的错误码成员落在插件从未 import 的表上。（issue #92 改了 `src/identity.ts`，
  4.18.6 的产物因此不再与 4.18.5 逐字节相同——那不是本次同步带来的。）
- 新增 `docs/DSH_0.2.2_RC5_SYNC.md`：结论、逐包比对、槽表核对、两条指南的排除理由；
  中英 README 的兼容表与同步结论补 rc.5 一节。

### Tests

- 全仓 **116 文件 / 1497 例**通过（issue #92 的新增用例计入；上一版 1494 例）；
  typecheck 与构建通过；`DSH_STRICT_PRIVACY=1 verify:privacy` 17 项无跳过。

### 已知的边界（写下来免得被当成已保证）

- `CONTENT_REFUSED` 是 DSH 自己对新拒答流的分类，本插件不消费该错误码；若将来接入
  DSH 的 LLM 错误终止块分类，需要再评估是否要单独呈现「提供方已拒答」。
- issue #92 的选择规则只解决「数字 did + aha ldid 并存」这一实测形态；若上游出现
  多个数字 did 且无唯一解，仍退回既有遥测 fallback，与修复前一致。

修掉 issue #89「点签到没反应」的体验问题。插件本身没有坏：排查确认上游 Trae 会把
正常的临时状态用 **HTTP 200 + 非零业务码** 返回，最典型的是 `9074`「当前参与用户
太多，请稍后再试」（服务端瞬时拥挤/活动名额）。旧版把这类码一律当成硬失败，只在账号
行下方渲染一行 11px 红字「签到失败：Trae 拒绝了本次签到（业务码 9074）」——不弹窗、
不 toast、按钮状态也不变，盯着按钮看就像「点了没反应」。另一个形态是签到请求没有超时：
上游挂住时按钮永远停在「领取中…」。两者都不是插件故障，但都表现成假死，所以这一版
只改**呈现方式与等待边界**，不动签到协议。

### 9074 按「临时拥挤」呈现，不再冒充插件失败

- 新增纯函数模块 `src/client/checkin-error.ts`：把 claim 回答分成三类——`9074` 是
  transient busy（友好文案 + 更醒目的暖色提示）、其他非零码是真实拒绝（保留原文 verbatim）、
  `9095`/已领取/设备已签等状态仍走各自既有分支。
- 中英文各加两条文案：`row.checkinBusy`（「Trae 当前签到人数过多，本次未领取成功，
  请几分钟后再试。」）、`row.checkinTimeout`（「签到请求超时，没有收到服务器回复，
  请再试一次。」）。
- `busy` / `timeout` 用 12px 暖色（warning）而非 11px 红色（error）渲染，并把
  `role` 从 `alert` 改成 `status`——它是需要留意的上游状态，不是报错。

### 签到请求加上 30 秒超时

- `claimFor` 的 `fetch` 现在带 `AbortController`，30 秒内没有回答就中止并显示
  `row.checkinTimeout`，不再无限期停在「领取中…」。生产用固定常量
  `CHECKIN_TIMEOUT_MS = 30_000`；测试通过仅测试用的 `setCheckinTimeoutForTest` 缩短等待，
  不引入 fake timer。
- 这条与 `9074` 同属 issue #89 报告的「签到中- 然后没有任何日志输出」形态：一个是
  上游明确拒绝但提示看不见，一个是上游根本不回。现在两者都有明确、可读的结局。

### Tests

- 新增 `tests/checkin-error.spec.ts`（4 例）：钉住 9074→busy、其他码（9004/9095/0/undefined）
  不被误判为 busy、超时有独立文案、真实拒绝保持 verbatim。
- `tests/card-checkin.spec.tsx` 新增 2 例：走真实点击，验证 9074 呈现为 busy 且不再出现
  `签到失败：…9074`；验证挂起的 claim 在超时后显示 `row.checkinTimeout`。两例都是先写成
  失败测试（前者断言 busy 文案不存在、后者直接超时 20s），再修到通过。
- 全仓 **116 文件 / 1494 例**通过（上一版 1488 例 + 本版 6 例）；typecheck 与构建通过；
  `DSH_STRICT_PRIVACY=1 verify:privacy` 17 项无跳过。

### 已知的边界（写下来免得被当成已保证）

- 自动签到连续失败 6 次后仍按 `min(30min, 30s·2^n)` 退避，退避期内后台不会再试；
  这属于设计行为，本次没有改。用户在退避期手动点「签到」会真实发出一次 claim，
  若上游已恢复即可成功，但界面没有单独提示「正在退避」。
- `9074` 的具体文案/时长由 Trae 服务端决定，插件只能呈现它，无法缩短或绕过；
  用户遇到时等几分钟再点即可。

## 4.18.4 (2026-11-16)

这一版修掉一个把「限流」误读成「请求写错」、又在流中途把原因弄丢的问题（issue #85），
并顺带把积压的 DSH 0.2.2-rc.3 同步一并记进来——那份同步本身零代码改动，`src/` 一个
字节都没动。

**它还包含 4.18.3 的全部内容**，并修掉那一版里的一个缺陷：中途失败回写号池时少了
`FAILOVER_KINDS` 守卫，一次「请求形状」的中途错误会把健康账号冻 30 分钟。4.18.3 的
tag 已推送、包**从未发布**，按 `RELEASING.md`「已推送的 tag 是历史锚点」不移动它，
于是把修复随这个版本发出；4.18.3 那一节保留在下方，原样不动，并注明它没发布。

### 中途失败的号池回写补上 FAILOVER_KINDS 守卫

4.18.3 让「中途失败也回写号池」是对的，但它只判断了 `accountId` / `pool` 是否存在，
对 `kind` 不做过滤——而**同一个文件里开流前的路径**早就有这道守卫，注释也写明了理由
（「a bad model id is not evidence that the account cannot serve」）。

中途失败的 `kind` 可以是 `client`：`classifyTraeFailure` 对未列入的码、以及**没有数值
code 的 `error` 事件**都返回 `{ 400, client }`。链路是 `kind=client` →
`POOL_OUTCOME_BY_KIND.client='failed'` → 写入不带 `retryAtMs` 的探针 →
`exclusionOf` 的 `'failed'` 分支 → `atMs + POOL_UNKNOWN_COOLDOWN_MS`（**30 分钟**）。

后果按池的形态不同：双账号池里，这半小时的请求被记到另一个账号（**动了计费归属**）；
单账号池里 `pickAccount` 返回 `undefined`、轮换静默停摆，界面上没有任何提示。而起因
只是一个请求形状的中途错误。`soft_rate` 本就在 `FAILOVER_KINDS` 里，所以 #85 真正要
兜住的限流场景不受影响。

顺带两个稳健性缺口：

- `traeFailureOf` 原先只认 `typeof code === 'number'`。上游哪天把 `3004` 发成字符串
  `"3004"`，修复会**静默失效**并退回 `client`，日志里看不出原因。新增 `traeCodeOf`
  同时接受数字与纯数字字符串——本仓库别处已经在处理这种不一致（`extra` 就是 JSON
  字符串）。
- peek 里「a silent upstream must still fail fast」这句注释不实：第一读是无超时
  `await`，真正兜底的是调用方的 abort signal。改成它实际保证的窄范围——不额外授予预算。

### Tests

- 新增「请求形状的中途失败不该惩罚账号」一例：摘掉 `FAILOVER_KINDS` 守卫立刻红，
  `log` 变成 `['prepare','failed:account-a:client']`。
- 新增「`3004` 是数字还是 JSON 字符串都同样分类」一例：去掉字符串分支立刻红 ——
  `expected { code: 'client', status: 400 } to deeply equal { code: 'soft_rate', status: 429 }`。
- 4.18.3 的用例全部保留，见下方那一节的 Tests。
- 全仓 **115 文件 / 1488 例**通过；typecheck 与构建通过；
  `DSH_STRICT_PRIVACY=1 verify:privacy` 17 项无跳过（不是 SKIP —— 发布门禁要求）。

### 已知的未做项（写下来免得被当成已保证）

`3004` 是否会被内核真正判成 `RATE_LIMIT` 而不是 `QUOTA`，取决于内核的额度措辞正则，
而它在宿主 `app.asar` 里、本仓库读不到。本版的依据是「文案里不出现 quota」这一条
可复核的事实，而不是在真宿主上打日志确认过。要钉死这一条，只能在真宿主上对一次
3004 抓日志。

## 4.18.3 (2026-11-16) —— **未发布，被 4.18.4 取代**

> **这一版没有发布到 npm。** tag `v4.18.3` 已推送到 `3f9dc0e`，但发布前的独立审查
> 拦下了它（中途失败的号池回写少了守卫，见 4.18.4 一节）。按 `RELEASING.md`，已推送
> 的 tag 不移动，修复随 4.18.4 发出。本节的代码内容全部包含在 4.18.4 里，保留原文
> 只为让历史可回溯。

3004 不再被读成「请求写错」：限流在流中途丢了码，也让号池白白重试同一个号

Trae 的共享队列限流用 `code: 3004` 上报，原文是 `your requests have exceeded the
rate limit`。它此前落到 `classifyTraeFailure` 的默认分支（`400` / `client`），
`TRAE_ERROR_HINTS` 里也没有它的文案——于是「上游限流」被报成「你这个请求有问题」
（issue #85）。这与 #33 里 `4011` 的错法是同一种：**Trae 自己的原文说明是限流，
插件却按不可重试的报文错误读它。**

更麻烦的是它**到得晚**。Trae 先发 `request_wait_in_queue` / `progress_notice`，再发
3004；而 peek 的「已受理」判定把 `queue` / `progress` 也算作答，于是 peek 早停一步，
3004 变成「中途中断」而不是「开流前就被拒」，进不了真 HTTP 错误路径。接着
`src/shim.ts` 的 `body.on('error')` 只写本地日志然后裸 `res.end()`，消息在环回边界
被丢掉；内核只能看到「200 的流提前结束」，判 `TRANSPORT` 并重试 2–3 次，每次再撞同一堵墙。
**一个账号事实被当成了报文事实和网络故障。**

四处改动，各自解决问题的一半：

1. `classifyTraeFailure` 把 `3004` 并入限流档（`429` / `soft_rate`），并补上可读文案。
   `soft_rate` 本来就在 `FAILOVER_KINDS` 里，所以这是**换账号**而不是重放同一个号。
   文案里刻意不出现「quota」：内核先查额度措辞、后查限流措辞，一个错字就会把限流
   误判成 `QUOTA`。
2. peek 的「已受理」收紧到 `delta` / `usage` / `done`。`queue` / `progress` 只说明
   「进了队列」，不说明「有答案要来」——3004 恰恰紧跟在它们之后。缓冲与重放逻辑不变，
   所以被真正排队的请求仍原样流出去。
   **代价必须封顶**：真排队的请求要等几分钟，而环回应答 200 正是内核空闲计时的起点。
   所以额外等待是一个预算（`PEEK_SETTLE_MS` = 2.5s），而且只在 Trae **已经确认**过
   请求之后才启用（一个什么都没说的上游仍然立刻失败）。超时的那次 `reader.read()`
   不能取消（取消就是取消整个 body），所以它连同 promise 一起移交给重放流：字节晚到，
   但不会丢。这条单独有测试——摘掉交接，队列后的第一个 chunk 就消失。

   **预算必须是截止时间，不是「每次 read 的预算」。** 第一版写成后者，独立审查把它
   揪了出来：Trae 排队期间每隔几秒发一条 `progress_notice`，每条都会重置计时器，于是
   这个「2.5s 封顶」在最需要它的场景里形同虚设。实测（每秒一条 progress）响应头被
   扣住 **6.0s**，而按 `PEEK_MAX_CHUNKS × PEEK_SETTLE_MS` 算最坏是 **约 160s**——
   正好是这次改动要消除的那种干等。现在改为 Trae 首次确认请求时**只盖一次**绝对
   截止时间，之后按剩余时间等；同一场景回到 2.5s。新增用例把它钉住（变异回旧写法
   立刻红：`expected 6365 to be less than 6000`）。
3. 中途失败改成带类型的 `TraeStreamFailure`（`kind` / `status` / `traeCode`）。状态行
   已经发出去了，HTTP 码再也改不了，但 **SSE body 还开着**：shim 现在写一帧 OpenAI
   形状的 `data: {"error":{...}}`，`openai` SDK 会把它抛成 `APIError`，内核按文案
   认出 `RATE_LIMIT`。这是「消息能活着到内核」的唯一通道。刻意不带 `[DONE]`——失败
   不是完成，紧跟一个终止哨兵会让只看哨兵的客户端当成正常结束。
4. 中途失败也回写号池。此前池只从「开流前就失败」里学习，于是一个「200 之后才限流」
   的账号在池里仍是健康的，下一个请求立刻又被排到它。**这条不修，前三条只是把报错
   文案改好，重试照旧。**

`traeFailureOf` 顺带把「已知码表」并进无名字事件的识别条件（原先只认 `4xxx` 错误带，
`3004` 在带外）。用已知码集合而不是 `>= 3000`：随便一个正常载荷上的低位 `code` 不能
因此变成错误。

### 适配：DSH 0.2.2-rc.3（零代码改动）

宿主从 `0.2.2-rc.2` 推进到 `0.2.2-rc.3`，这一版比上次还要轻：插件消费的 **13 个宿主包
的运行时 `lib/**/*.js` 逐字节完全相同**，全部 README 未变，随包的 `cordis@4.1.0` /
`schemastery@3.19.0` / `ai-pi@1.3.0` 三个依赖也都没动。官方升级指南同样**没有为 rc.3
新增条目**（最新一节仍是 `v0.2.2-rc.1`）。

- **唯一的类型面变化不击中**：只有 `dsh-client-ui-primitives` 多了
  `IconUploadOutlineRegular` / `IconUploadOutlineMedium` 两个图标。本插件不 import 该包
  （`src/client/popover.ts` 写明了自实现锚定与外点关闭的理由），只把它列在 `tsdown` 的
  externals 里，所以连打包产物都不受影响。
- **槽位目录 114 → 116，只增不减**：新增 `sidebar.session.action`（`hoc`）与
  `workspace.picker.directoryFlow`（`single`），本插件都不注册。**零移除、零 kind 变化**；
  本插件注册的 7 个槽连 `ownerProps` 都逐字相同。
- **构建产物与已发布的 4.18.2 逐字节相同**——这是本次最强的证据：没有任何一个被消费的
  类型或运行时文件变过，所以连 dts 输出都不变。
- **顺带核对过的仓包**：`dsh-client-ui-settings-general` 的唯一实质差异是把「当前版本」
  文案里的版本号换成 rc.3；`model-selection` / `plugin-manager` / `deepseek-account`
  只有 `package.json`；`cordis-client-runner` 的 `slot-catalog.ts` 变化 = 上述 2 个新槽
  + 源码行号漂移。
- **开发树同步**：13 个 `@deepseek-ai/dsh-*` devDependency → `0.2.2-rc.3`，
  `pnpm-lock.yaml` 重新生成（rc.2 条目 242 处 → rc.3 242 处）。`cordis` / `schemastery` /
  `pi-ai` 与 peerDependencies **零改动**：`0.2.2-rc.3` 已被 `>=0.1.7-rc.1 <0.3.0-0` 放行。
- `tests/dsh-peer-range.spec.ts` 的 `MUST_ADMIT` 补入 `0.2.2-rc.3`。现在这份「必须放行的
  版本」清单里同时有 rc.1 / rc.2 / rc.3 三个**实测过**的宿主，任何一次范围误收窄都会变红。

### 未采纳（记录理由，免得下次重新讨论）

- `sidebar.session.action`（`hoc`）：rc.3 新增的侧栏「新建会话」行包装层，本插件不涉及。
- `workspace.picker.directoryFlow`（`single`）：本插件不注册工作区选择器。
- `IconUploadOutline*`：本插件不 import `dsh-client-ui-primitives`。
- `settings.launcher` 的带参 `openSettings(sectionId)`：仍是 rc.2 起就存在的可选优化项，
  理由见 `docs/DSH_0.2.2_RC2_SYNC.md` 第七节。

### Tests

- `tests/solo-bridge.spec.ts` 新增 5 例：`3004` 的文案（含「不得出现 quota」）、
  queue 之后到达的 `3004` → `429` / `soft_rate`、queue 事件不再让 peek 提前受理
  （同一例还钉住健康流仍被原样重放）、「先出字后限流」时抛出的确实是
  `TraeStreamFailure` 且带 `kind`、等待预算封顶且**不丢字节**、以及「排队期间持续滴答
  时预算仍然到期」。
- `tests/shim.spec.ts` 新增 2 例：失败进入已开的流时客户端收到 SSE 错误帧（含
  `trae_code`，且没有 `[DONE]`）；非上游证书的普通中断仍静默关闭，不凭空造错误帧。
- `tests/account-pool-failover.spec.ts` 新增 1 例：`200` 之后才失败的请求会被记到
  出事的账号上，且**不触发第二次上游调用**（客户端已经拿到 200，再发就是为没人读的
  答案二次计费）。
- 变异验证，六处各自都能单独变红：把 `3004` 从限流档摘掉 → 2 例；恢复 peek 的旧判定
  → 1 例；去掉 SSE 错误帧 → 1 例；去掉号池回写 → 1 例；去掉超时读的交接 → 1 例；
  关掉等待预算 → 该例挂到测试超时（正是它要防的症状）；把截止时间改回「每次 read
  的预算」→ 1 例（6.4s vs 6.0s 上限）。
- 适配侧另有既有测试兜底：`tests/dsh-peer-range.spec.ts` 逐条断言 peer 范围必须放行
  0.1.7 与 0.2 两条线、必须挡住 0.3 线。
- 全仓 **115 文件 / 1485 例**通过；`pnpm run build` 通过；`verify:privacy` 17 项无跳过。
  （这是 4.18.3 当时的数字。4.18.4 的实际数字见本节上方。）
- 真实宿主 0.2.2-rc.3：`GET /plugins/dsh-connect-trae/usage` → 200 / `signed-in` /
  33 个模型 / 2 个账号。

### Docs

- 新增 `docs/DSH_0.2.2_RC3_SYNC.md`：结论、逐包运行时/类型面比对表、槽位目录增量、
  官方指南缺席的说明、验证结果。
- 中英 README 的兼容表与「同步结论」补 rc.3 一节。

## 4.18.2 (2026-11-13)

### 同步 DSH 0.2.2-rc.2：零代码改动

宿主从 `0.2.2-rc.1` 推进到 `0.2.2-rc.2`。这一版对插件**没有任何接口破坏**，所以本次
只动版本锚点，`src/` 下一个字节都没改——这与 rc.1 那次不同，那次必须补两个必填字段。

判据不是「看起来没坏」，而是三件可复核的事实：随包的 `cordis@4.1.0` /
`schemastery@3.19.0` / `@earendil-works/pi-ai@1.3.0` 三个都停在原版本；`docs/upgrade-guide/`
里**没有 `v0.2.2-rc.2` 一节**（最新仍是 `v0.2.2-rc.1` 那 19 条，逐条对过，本插件涉及的
服务/API 一个都没碰）；13 个宿主包里 6 个有 `.d.ts` 变化、7 个逐字节相同。

**`pnpm run build` 的产物与 rc.1 开发树逐字节相同**，这比「类型能过」更强：`tsdown` 的
dts 输出对类型变化是敏感的，产物不变就意味着那 6 个包的 `.d.ts` 变化没有一个落进本插件
的消费面。

三处语义级变化，逐条确认不击中：

- **错误基类搬家**：`HarnessError` 从 `dsh-llm` 搬进新包 `@deepseek-ai/dsh-error`
  （`dsh-llm` 仍重新导出，两条 import 路径是同一个类），`AttachmentError` 顺带改成真的
  继承它。本插件只用 `AttachmentStore` 的**类型**，从不构造或捕获这两类错误。
  `LlmError` 构造器同时收窄为只接受内置码（其余走新增的 `fromFailure()`），本插件从不
  构造 `LlmError`。
- **签名 thinking 的前缀绑定**：`dsh-llm-pi-ai` 新增的 `prefix-binding` 只在
  `api === 'anthropic-messages'` 时生效，本插件每一行都钉在 Trae 的 `openai-completions`
  上，进函数就原样返回。新增的 `prefixDigest` / `onThinkingOmitted` 都是可选的尾部参数，
  不传即旧行为。
- **`SlotKind` 多了 `'hoc'`**：但只在 `conversation.chat.markdown.fence` 与
  `conversation.hero.frame` 两处声明，本插件都不碰。活宿主检视确认本插件注册的 7 个槽
  kind 一个没变（`single` ×1、`list` ×5、`keyed` ×1）。

`window-drag-regions` 那条看似会击中「浮层」，实则不：它只影响覆盖 `data-window-drag`
页头行的自定义浮层，而本插件两个 `position: fixed` 元素（积分弹出面板、忙碌遮罩）都不
覆盖页头行，`src/client/**` 里也没有任何 `app-region` / `no-drag` 依赖。

**开发树同步**：13 个 `@deepseek-ai/dsh-*` devDependency → `0.2.2-rc.2`，`pnpm-lock.yaml`
重新生成（rc.1 条目 200 处 → rc.2 242 处）。`peerDependencies` **零改动**：`0.2.2-rc.2`
已被 `>=0.1.7-rc.1 <0.3.0-0` 放行。

### 未采纳（记录理由，免得下次重新讨论）

- **`settings.launcher` 的带参 `openSettings(sectionId)`**：rc.2 给了官方入口，本插件仍走
  「读 `sidebar.settings` 的 store seat 调 `openSection(id)`」。换过去可以去掉对别的
  bundle 私有 store 形状的依赖（`src/client/settings-route.ts` 里「No other id-targeted
  seam exists」这句依据在 rc.2 已不成立），但要为 0.1.7–0.2.2-rc.1 那批宿主保留能力探测，
  属于下一版的可选优化，不是本次同步的必需项。
- 其余新增能力（`Modal.tone`、`Menu` 子菜单交互、`FenceCodeBlock` / `FenceMathBlock`、
  Gemini 模型发现、`onThinkingOmitted` 观测点）本插件都用不到。

### Tests

- `tests/dsh-peer-range.spec.ts` 的 `MUST_ADMIT` 补入 `0.2.2-rc.2`，并把「current host」
  注释挪过去——这份清单此前漏过「当前正在使用的版本」，那样范围被误收窄也不会变红。
  变异验证：把上界临时改成 `<0.2.2-rc.2`，该文件立刻 9 例变红，报错原文正是
  「must admit DSH 0.2.2-rc.2, but the host would SKIP the whole bundle」。
- 全仓 **115 文件 / 1476 例**通过；`pnpm run build` 产物与 rc.1 开发树逐字节相同。

### Docs

- 新增 `docs/DSH_0.2.2_RC2_SYNC.md`：结论、逐包 `.d.ts` 变化、19 条官方指南的逐条排除
  理由、验证结果、未采纳项。
- 中英 README 的兼容表与「同步结论」补 rc.2 一节。

## 4.18.1 (2026-11-10)

### SOLO 的账号级错误交还号池：4008 与 4017 不再被当成请求写错

号池的 `FAILOVER_KINDS` 只认 `authentication` / `hard_credit` / `soft_rate` /
`server`。而 `4008`（账号 SOLO 额度用完）与 `4017`（账号被风控临时限制）原先都被
`classifyTraeFailure` 归成 `client`——于是「这个账号不行了」被报成「你这个请求有
问题」：不换号，失败也只记在当前账号上，然后就没有下文了。

现在 `4008` → `402` / `hard_credit`、`4017` → `429` / `soft_rate`，走的是号池既有的
冷却与换号路径。这两条都是**账号事实**，不是报文事实：换一条路由重放同一个账号既不会
把额度变回来，也不会解除风控，所以它们能落到 `FAILOVER_KINDS` 里正是要点。

补了 `4017` 的可读文案。此前它没有 entry，用户只能看到「Trae refused the request」
加一个裸码，看不出是风控。

### 缓存用量改成一份共享归一化，并容忍非对象载荷

除 `cache_read_input_tokens` / `cache_creation_input_tokens` 之外，还接受
`prompt_cache_hit_tokens`、`input_tokens_details`、裸 `cached_tokens` 等写法，
统一投影到 pi-ai 读的 `prompt_tokens_details.cached_tokens` / `.cache_write_tokens`，
同时**保留上游原始字段**。两个入口（SSE 解码与 SOLO 流转发）共用同一份实现，避免两处
各写一份而漂移。

优先级上，规范字段里的**显式 0 优先于回退候选**：0 是「这次确实没命中」，与「上游没说」
是两件事，后者不用于推断计费折扣。负数、NaN、Infinity 与字符串一律丢弃，缺失保持缺失。

**合并时修掉一个该 PR 引入的回归。** `normalizeUsageCache` 收的是刚 `JSON.parse` 出来的
载荷，却按 `Record` 用；整包归一化之后，`token_usage` 若是 `null`，会在流的 `start()` 里抛
`Cannot read properties of null`，把**已经开始输出**的回答打死——数组形态还会被展开成
`{"0":1,"1":2}` 当成 usage 发出去。已发布的 4.18.0 只逐个读类型收窄过的字段，同一输入
能正常跑完，所以这是新引入的。参数已收成 `unknown`、入口归一化。

### Tests

- `tests/cache-compat.spec.ts`（5 例）：规范字段优先级（含显式 0）、别家字段族、
  非法计数过滤、缺失保持缺失，以及**非对象载荷**（`null` / `[1,2]` / `"foo"` / `42` /
  `true`）下流仍能跑完且 usage 为 `{}`。后者换回原实现立刻红。
- `tests/account-pool-failover.spec.ts` 新增 2 例：构造真实 SSE error 帧，经桥接层与
  本地 shim，验证 `4008` / `4017` 会切到第二个账号、且失败记录归属第一个账号。
- 全仓 **115 个文件 / 1476 条测试**通过。

## 4.18.0 (2026-11-09)

### 企业面板的发现层收录租户自配模型（`config_source: 2`）

企业租户可以在 Trae 企业控制台配置自己的模型。Trae 自己的选择器能看到它们，插件的企业
面板一直不列——这批行由企业侧 `get_detail_param` 返回（`config_source: 2` +
`usage: 'chat_completion'`），**不在**企业侧 Remote 目录里，所以只有「wire 提升」一条路
能看见它们；而提升门槛只接受 `config_source === 1`，又拒绝「`display_name` 等于
`config_name`」的行——那恰好是租户配置模型的常见形态。两条门槛各自都足以挡掉它们。

**改法。** 提升门槛接受 `2`，且这类行允许用 `config_name` 当显示名。提升改为 **opt-in**
（`mergeTraeModelSources(..., { allowTenantConfigured })`），**只有企业面板传 `true`**：
这些行计费落在租户池，放进消费面板等于让用户选到一个不属于自己计费面的模型。另外两条
区域本来也取不到它们——它们的 wire 客户端钉在消费网关，那批行只出现在企业网关的名册里。

**这批模型现在调用不通，这是刻意不做的部分。** 租户配置的模型属于
`custom_openai_compatible`、客户端直连（`use_remote_service: false`、自带 base_url），
插件没有对应传输通道，实测走 `llm_utils_chat` 返回 `4001`。本次只修发现层，通道另开
issue 讨论——不做「静默假设能调」这种事。真要选中时，拿到的是桥接层翻译过的可读错误
（`4001` → 该 SOLO function 不提供此模型），不是一次空白回复。

### 企业版图片请求预算降到 8 MiB：网关只有 10 MiB，图文长任务不再 413

**症状。** 企业版跑带图的多步任务，跑到某一步整轮失败：

```
400: {"message":"<html>...<title>413 Request Entity Too Large</title>...openresty/1.27.1.2...",
      "type":"client","code":"client"}
```

换模型、重试、少给几张图都没用——任务只要「长到某个长度」就必然挂。实测一次真实会话：
15 张图、base64 合计 **12.32 MB**，在第 20 步被拒。

**根因。** `maxRequestImageBytes` 不是口味设置，它决定宿主要不要走「卸掉最老的图、重发」
那条路：DSH 拿它和请求里**所有图片的 base64 总量**比较，超了就抛 `IMAGE_OFFLOAD_REQUIRED`，
由 `dsh-compaction-image-offload` 写占位符重试。**这条链路只有在预算低于网关实测上限时才成立**；
预算高于上限，宿主认为「装得下」，请求照发，被网关拍死在传输层——没有模型回复，无从恢复。

而 `REQUEST_IMAGE_BUDGETS` 把**所有区域**都钉在宿主默认的 20 MiB，注释理由是「对齐宿主默认值」。
那个理由对计数字段（`maxRequestImages` / `imageOffloadCountQuantum`，确是宿主契约）成立，
对**字节上限**不成立：字节上限要对齐的是**网关**，而三个网关差 2.5 倍。

**实测（2026-11-09，未鉴权探针）。** openresty 在**鉴权之前**就按 body 体积拒绝，所以状态码本身就是
上限，且不消耗任何凭据或积分：

| 网关 | 10,485,758 字节 | 10,485,762 字节 | 结论 |
| --- | --- | --- | --- |
| `console.enterprise.trae.cn`（`create_agent_task`） | `401` | **`413`** | 上限 10 MiB |
| `console.enterprise.trae.cn`（`llm_utils_chat`） | `401` | **`413`** | 上限 10 MiB |
| `trae-api-cn.mchost.guru` | `401`（测到 48 MiB） | — | 未触顶 |
| `coresg-normal.trae.ai` | `401`（测到 20 MiB） | — | 未触顶 |

**修复。** 只有企业版降到 **8 MiB**，另外两条区域保持 20 MiB：

| 区域 | 改前 | 改后 |
| --- | --- | --- |
| `trae-enterprise` | 20 MiB | **8 MiB** |
| `trae`（CN） | 20 MiB | 20 MiB |
| `trae-global`（国际） | 20 MiB | 20 MiB |

**为什么是 8 而不是 10。** 预算只管图片，请求还要带系统提示、工具声明和消息文本。8 MiB 留 2 MiB
信封，而实测请求远没到这个量级（工具声明约 49 KB）。**为什么不干脆把三条都降下来**：CN 与国际
网关实测 48 MiB / 20 MiB 都收，降它们只会白白卸掉用户本来能看到的图——那是静默的质量回退，
不是修复。

用那次失败会话的同一批图片跑宿主真实的卸载算法（`imageOffloadCountQuantum: 10`，超额按 10 的
整数倍卸）：

| | 改前（20 MiB） | 改后（8 MiB） |
| --- | --- | --- |
| 卸载是否触发 | 从不 | 第 13 张图时 |
| 卸载数量 | 0 / 15 | 5 / 15 |
| 实际发出 | ≈11.92 MiB → **413** | ≈7.99 MiB → 通过 |

**没选的做法。** ① 改宿主默认值——那是所有 provider 共享的契约，不该为一个网关让步。② 直接把
`imageOffloadCountQuantum` 调小——卸载粒度变细会增加重试轮次，而这次的问题是预算根本没触发
卸载，与粒度无关。③ 只发占位符不重试——用户会永久失去图片内容，而重试路径本来就是为此设计的。

### Tests

- 新增 `tests/adapter-image-budget.spec.ts`（3 例）：企业版预算**严格小于**实测 10 MiB 上限；
  CN 与国际**仍是**宿主默认 20 MiB；三条区域的计数上限都保持 50 / 10。
  第一例在修复前失败（`expected 20971520 to be less than 10485760`），修复后通过。
  另外两例钉住「不要把三条一起降下来」这条回退路径。
- **合并时补了一条下界**（≥ 5 MiB，即实测上限的一半）：「小于 10 MiB」是个**任何更小的数**
  都满足的断言——改成 1 MiB 也照样绿，而那会把网关收得下的图白白卸掉，正是另外两条区域
  被保护着不许犯的那个错，只是从保守那一侧犯。实测把常量改成 `1_048_576` 会红
  （`expected 1048576 to be greater than or equal to 5242880`）。
- `tests/catalog.spec.ts` 新增 4 例（租户自配模型）：被提升（含 `config_name` 当显示名的形态）；
  未 opt-in 时一行都不出（缺省与显式 `false` 两路）；`usage` 非 `chat_completion` 仍被拒；
  空名与 `-` 仍被拒。变异验证：删掉 `allowTenantConfigured` 门控 → 第二例立刻变红。
- 全仓 **114 个文件 / 1469 条测试**通过。

## 4.17.0 (2026-11-09)

### 自动刷新改为可选项：整个插件一个节奏，默认 5 分钟

改动前，插件对**同两条只读上游路由**用了**两个硬编码节奏**：卡片每 **60 秒**重读一次用量
文档，输入框读数每 **5 分钟**一次。取哪个取决于你正好在看哪个界面，两个都改不了。而每次
用量读取是**两次上游请求**，所以「正在看卡片」这件事本身就悄悄把后台流量翻了几倍。

现在是一个字段 `refreshIntervalMinutes`，一处 UI（「设置 → Trae → **能力**」里的
「自动刷新」），可选 **1 / 5 / 10 / 30 / 60 分钟**，**默认 5**。默认值选 5 是因为它正是
输入框读数原本的节奏——升级不改变任何人的观感，而卡片的 60 秒被拉到同一个值上。

**为什么是「整个插件一个值」而不是每面板一个。** 它配的是插件的后台噪声，不是某个区域的
数据：两处打的是同两条路由、同样的代价。按面板存会让同一块屏幕出现两个节奏，而这正是这次
要消灭的东西。

**写读链路，以及为什么不是简单的 `setInterval` 换个数。**

| 环节 | 做法 | 不做会怎样 |
| --- | --- | --- |
| schema | `z.union([1,5,10,30,60])`，默认 5 | 手改文件写个 `7` 会被接受，得到一个没人选过的节奏 |
| 读取 | `refreshIntervalMinutesOf()`，非集合内一律回落默认 | 认不出的值让刷新**静默停止**，症状只是数字悄悄变旧 |
| 写入 | `writeSettingsField` 读回校验，比的是**解析后的分钟数** | 写入被接受但没落地时，选择器显示新值而定时器还是旧的 |
| 定时器 | 间隔进 effect 依赖，cleanup 先清旧定时器、中止在途请求 | 改一次间隔就多一个循环并跑，上游请求翻倍且界面看不出来 |
| 共享 | 卡片与输入框读数读**同一个** reader | 两个界面漂回两个节奏，正是本版要修的缺陷 |

选项列表本身是**共享常量** `TRAE_REFRESH_INTERVAL_MINUTES`，schema 与选择器都从它渲染：
两处各写一份字面量，就会出现「选择器给得出、写入拒绝」的选项。

**输入框读数补了一次设置订阅。** 它挂在 gate 之下，而 gate 订阅的是自己的两个开关——
子组件不会因为父组件订阅了而重渲染。没有这次订阅，改了间隔要等到下一次无关渲染才生效。

### Tests

- 新增 `tests/refresh-interval.spec.tsx`（16 例）：读取器的默认/全集/回落/`{get()}` 实时引用；
  schema 接受五个值、拒绝 `7` 与 `0`；选择器在「能力」分栏、显示存储值、只写一个字段、
  只读时拒写；**卡片按存储间隔读**（10 分钟时 1 分钟处零请求、10 分钟处恰好一次）；
  **改间隔会替换定时器**（旧 60 分钟 → 新 1 分钟，一分钟处恰好一次读）；**输入框读数用同一
  字段**（1 分钟处就有读，不等旧的 5 分钟常量）。
- **变异验证 4 次全部被抓**：卡片定时器改回固定 60s → 1 例失败；输入框读数改回自己的常量
  → 1 例失败；读取器接受任意数字 → 1 例失败；（另有一次改动由既有 `card-styles` 的
  「每个渲染出来的类都要有规则」守卫抓出，补了 `.dsm-trae-refresh-interval` 的样式）。
- 全仓 1446 → **1462**。

### 顺带

`styles.ts` 的注释里曾写了一个反引号包住的类名——那个模板字符串会当场截断，整份样式表变成
语法碎片，而 typecheck 与 build 都不报错。`card-styles` 的「顶层语句只能是变量声明」守卫
当场抓到，改回普通文字。这个坑本仓库文档里已经记过一次（workbuddy 的 busy veil）。

## 4.16.0 (2026-11-08)

### 模型标签槽：按宿主的声明注册，为 `keyed` 做好准备

`conversation.input.model.label` 的 kind 写在宿主包里（`ui-model-selection`）。
在它改口之前是 `single`：只有一格，三家连接器只能按 `-101` / `-102` / `-105`
互相压价。目标形态是 `keyed`——每个 `options.key` 自成一格，宿主按 `provider.id`
派发 `{ entryKey }`，没人贡献的 provider 落回宿主自己的 fallback。

**本版做的是一件插件侧唯一该做的事：注册几条跟着宿主声明的 kind 走。**

- 新增 `src/client/model-label-seat.ts`：运行时读 `ctx.slots.spec(key)?.kind`，
  `keyed` 就为 `trae` / `trae-enterprise` / `trae-global` 各注册一格，其余情况
  （含读不到）保持历史上的单条。**一个构建同时服务两条宿主线**，宿主改口那天
  不需要重新发版。
- `registerSlotEntry` 现在接受「多个 disposer」，并把它们合成一个按**反序**释放的
  组合 disposer：注册是一条命，拆开释放会留下「某几格还占着、兄弟格已消失」的半死状态。

**为什么不能只改宿主。** 两个方向都会**静默**失败，而本仓库的注册路径把一个
try/catch 包在回调里（issue #74 的修复），于是它们都变成一行 `console.error`：

| 情况 | 结果 |
| --- | --- |
| keyed 的两条打到 `single` 宿主 | 第二条抛 `already has a registration`，第一条已落地 → 半注册 |
| 无 key 的一条打到 `keyed` 宿主 | 抛 `keyed slot … requires options.key` → 标签消失 |

`keyed` **强制要求 `key`**，这是上游提案里没写的第一道陷阱：**此前已发布**的本族每个
版本都注册一条无 key 的条目，只改宿主声明会让它们一起失效（本版之后的新构建会跟着
声明走，所以受影响的是「已经装在用户机器上」的那些版本）。第二道陷阱见下一节。

**改声明不够：宿主还必须传 `entryKey`。** 复核实机产物
（`ui-model-selection@0.2.2-rc.1`）发现，渲染该槽只有一个调用点，第三个参数只有
`fallback`、**没有 `entryKey`**；而 keyed 分支是
`find(e => e.options.key === opts?.entryKey)`——`undefined` 匹配不到任何条目，于是
**每一行**都落到 fallback。本插件的注册会成功、回调也跑、无异常无日志，只是组件再也
不被调用。上游的最小改动是**两处**：声明 + 调用点补 `{ entryKey: provider.id }`。

`MODEL_LABEL_PRIORITY = -102` 不改。keyed 下它不再决定可见性，只剩「同一格内谁先」；
三家之间不再有压制关系——停战靠的是换槽的基数，不是再压一次价。

外来行分支保留：keyed 下运行时走不到，但一个构建要同时服务两种宿主，而 `single`
宿主上它就是整行文字。它同时也是最便宜的哨兵——自己的行若走进那一支，说明 `key` 写错了。

## 4.15.0 (2026-11-08)

### 新增：模型选择器里的胶囊，改成「谁都能显示」

按同族插件的做法（`dsh-connect-workbuddy` 的 `docs/MODEL-LABEL-SPEC.md`）补完两件事。
两件是**同一条链的两头**，缺一头都不成立。

**背景一句话**：`conversation.input.model.label` 是 `single` 槽，只渲染一条注册，
而赢家的组件会被**所有** provider 的行走一遍。所以：

| 位置 | 谁能画 | 靠什么 |
| --- | --- | --- |
| 自己的行 | 自己的组件 | 自己判定的促销胶囊（时钟判定，已有） |
| 别人的行 | **槽位赢家** | 只有 `model.badge`——别人**发布过**的东西 |

4.8.1 只做了下半张表（赢家复现别人的 `badge`），本版补上半张：**本插件也开始发布**。
不发布的话，一旦 qoder / workbuddy 抢先占了那格，本插件的行就什么装饰都没有——
这正是那两家各自胶囊消失时看到的现象。

**一、adapter 发布 `badge`（`src/model-badge.ts` + `src/adapter.ts`）**

覆盖 `listModels()`，只挂 `badge`，别的一个字段都不动：

```ts
const now = new Date()   // ONE clock for the whole catalog
return models.map((model) => {
  const badge = this.badgeOf(model.id, now)
  return { ...model, ...(badge === undefined ? {} : { badge }) }
})
```

三条都是踩过的坑，写死在测试里：

1. **必须用展开（`...`）而不是字面量直写 `badge`。** 0.1.x 的 `LlmModelInfo` 没有这个
   字段，字面量会被 tsc 判为未知属性；展开一个变量不受这条检查约束，同一份代码在两个
   宿主线上都能编译（已用 0.2.2-rc.1 的类型实测）。旧宿主会在注册表里**静默丢掉**它，
   不报错、不崩，行退化成原来的名字。
2. **「没有 badge」是 `undefined`，不是 `null`。** 注册表对传入值直接做 `badge.text`，
   `null` 会在 `listModels` 里抛错，而那个错误是**按 provider 的**——`trae` 的**全部**
   模型会一起从目录消失（进 `failures`），不只是带胶囊那一行。
3. **文案 ≤ 12 个 grapheme、`tone` 只能用四个字面量、翻译表必须含 `en`。** 这条链上
   没有任何一步校验它们：注册表只做规范化，宿主的 `Tag` 只把 tone 写成 `data-tone`。
   写错的后果都是**安静的**——缺 `en` 是一枚空胶囊，错的 tone 是一枚没有配色的胶囊。

**说的是哪一件事：此刻正在跑的促销。** 与卡片上、与自己行上画的那枚胶囊**同一份数据、
同一个判定**（`selectTraePromoBadge`）——`5 折` / `闲时 5 折` / `限时 5 折`，中文照上游
的「折」，英文改写成百分比（英文没有「折」）。`subsidy` / `limited` 落 `warning`，
`offPeak` 落 `info`，与 `PROMO_TONES` 一致。

**时钟在 `listModels()` 里读，这是规范说的「where it is drawn」那一刻**，而**不是**
把促销冻进目录：`activityDiscount` 一直是以未判定的形态挂在模型条目上的，判定发生在
画的那一刻，窗口一关就不再出现。整个目录**只取一次时间**——否则一次刷新期间窗口边界
落下，同一张菜单里会有一行带胶囊、隔壁那行不带。

**这一版推翻了两小时前的一稿，原因值得记下来。** 第一稿放的是「免费」
（`creditMultiplier === 0` → `Free`/`免费`，`success`），理由是「badge 是目录数据，
不该装随时钟变的东西」。两处都错：

| 错在哪 | 实测 |
| --- | --- |
| **那个判据根本不可达** | 两条解析路径都把上游的 `consumption_rate` 过一遍 `finitePositive`（`src/solo.ts:103`、`src/model-metadata.ts:54`），它要求 `> 0`，所以 `rate: 0` 进来是 `undefined`。`creditMultiplier` 恰好为 `0` 只能来自**已保存的** `lastCatalog`，永远不来自实时目录。喂 `rate: 0` / `0.0` / `'0'` 给真实解析器，三个都是 `undefined` |
| **我把规范的边界读反了** | 规范「三个已知边界」第 2 条反对的是**分钟级负载态**（负载等级、剩余积分、队列长度），促销恰恰是第 1 步 ✅ 示例的头一项；而 workbuddy 自己的 `resolveModelBadge` 放的就是 `selectPromoBadge(info.promos, Date.now())` |

第一稿能活下来，是因为**夹具是我手写的** `creditMultiplier: 0`——一个没有任何解析
路径能产生的值。测试因此全绿，功能其实一行都不会显示。现在补了一条守卫直接喂真实
解析器（`tests/model-badge.spec.ts` 的 `why a price-derived badge is impossible`），
把这条不可达性钉住。

**英文措辞按最坏情况定的。** 12 grapheme 的上限要按 `percent = 100` 检查，不是按好看的
`50`：`Off-peak 100% off` 是 17，会撑破一行；`Offpeak 100%` 正好 12。测试专门构造了
100% 的夹具，只测 50 会漏掉真实的溢出。

**二、别人的行：按宿主的样子复现（`src/client/TraeModelLabel.tsx`）**

非本插件的行本来就会复现 `badge`（4.8.1），本版按宿主真值校正了三处，并让这一支
**对任何形状都不抛**：

- **顺序**：`trigger` 时胶囊在**前**、名字在后；`menu` / `option` 时名字在前、胶囊在
  后。`selected` 不参与。
- **配色**：`info` 是 `state-business-primary`（不是 `brand-primary`）、`warning` 是
  `state-warn-primary`（不是 `state-warn-secondary`），底色是各自颜色 10%（`warning`
  12%）的 `color-mix`，**没有描边**。原来的实现这两个 token 都抄错了，而且加了描边。
  差一个 token 仍然「看着像蓝的」，所以这种错能活过一次 review——但同一行两颗胶囊是
  并排比较的。
- **几何**：`padding: 1px 8px`、`font-size: 11px`、`line-height: 17px`、`999px` 圆角，
  且**不截断**（原来加了 `max-width` + 省略号，宿主不截断，截了反而在同宽度下显示成
  「限时免…」）。
- **不抛**：`null`、未知 tone、非字符串 `text`、根本不是对象的 `badge`，一律退化成
  纯名字。这一支崩了不是丢一枚胶囊——`entriesOfSlot` 会把**整个组件**从那一格摘掉，
  于是选择器里**每一行**的模型名都跟着没。

这一支仍然是纯函数：不发请求、不读快照、不起定时器（一个菜单可能同时有二十行别家的
模型）。

**没改的**：`model.name` 一个字符都没动。名字还被宿主用作菜单 `title`、触发器的
`aria-label` 和搜索排序键，把胶囊语法塞进去会从这三个地方漏出来。

### 修复：面板里那个空框

积分面板的表格和「最近刷新」之间会画出一个**空白的框**——有边框、有高度，里面一个字
都没有。截图报告的正是它。

**根因是守卫问错了问题。** 渲染条件是 `signedIn?.credits?.expiry !== undefined`，只要
上游把四个桶发下来就成立；而真正决定「有没有话说」的是 `expiryNotice()`，它在四个桶
**全部 `packs: 0`** 时返回 `undefined`——没有时间范围、没有金额、也没有包数可报。
两层判断不一致，于是 `<div class="dsm-trae-expiry">` 照样渲染，里面那个 `<span>` 是
空的，边框用的还是 `tone ?? 'lapsed'` 的兜底值：

```
<div ...><span></span></div>      ← 测试里真实拿到的东西
```

**这个形状不是异常数据。** `/usage` 返回一个 `expiry` 块、而所有包要么不在 7 天窗口内
要么已经用尽，是普通账号的常态——每个这样的账号都会顶着一个空框。

**修法**：把「取 notice」收成一个函数 `expiryNoticeOf()`，渲染条件直接读它的返回值。
这样「有没有框」和「有没有句子」是同一个布尔值，不可能再对不上。卡片那侧的
`TraeAccountPanel` 本来就是对的（`notice === undefined` 直接 `return null`），所以这次
只动了面板一处；两处共用的层级判定仍在 `expiry-ladder.ts`。

**测试**：先写了一条会失败的用例（`expiry` 对象在、四个桶全空 → 断言
`.dsm-trae-expiry` 为 `null`），确认它在修之前红，输出就是上面那个空 div。修完转绿，
同时断言 `.dsm-trae-composer-panel-foot` 仍在——证明是「框没了」，不是「整个面板没渲染」。

### 测试

全仓 **110 个测试文件 / 1425 例**通过（新增 2 个文件 / 36 例）。

- `tests/model-badge.spec.ts`（15 例）：促销行带 badge、无促销行**连键都没有**
  （`'badge' in model`）、名字不变、`en` 必填、tone 在四个字面量内、时钟判定（窗口内
  有、窗口外没有）、与卡片措辞一致；**并按最坏情况（`percent = 100`）**断言 12 grapheme
  上限——只测 50 会漏掉 `Off-peak 100% off` 那个真实的溢出。
  另有一条 `why a price-derived badge is impossible`：喂真实解析器 `rate: 0` / `0.0` /
  `'0'`，断言三者都解析成 `undefined`。这是这次翻车的那条路，留着防止有人再回头用它。
  还有一条守着「英文**故意**比卡片短」：把卡片那句 `Off-peak 100% off` 拿来断言它确实
  超过 12，再断言 badge 的英文不是它——将来谁想「统一」两处文案，会先在这里失败。
- `tests/composer-points.spec.tsx` 新增 1 例（空桶不画框，见上）。
- `tests/model-label-host-badge.spec.tsx`（19 例）：三种 placement 的顺序与那个空格、
  四个 tone 的 token、无描边、宿主几何、不截断、未知 tone 落 `neutral`，以及 `null` /
  非对象 / 非字符串 `text` / 空白串全部退化成纯名字且**不抛**、别家行不发请求不起定时器。
- `tests/settings-integration.spec.ts` 新增 1 例端到端：经**真实**的 `LlmRuntime` 走一遍
  设置 schema → 目录 → `listModels()`，断言促销行拿到 badge、普通行没有这个键。
- 反向验证（不是只在修好之后断言，六次全部被抓）：`placement` 两个分支对调 → 6 例红；
  `badge` 改成 `null` → 1 例红；展开写法改成 `{ ...model, badge }` → 2 例红；忽略传入的
  时钟（写死一个日期）→ 1 例红；去掉 `en` → 4 例红；`offPeak` 的 tone 改成 `brand` →
  1 例红。
- **一次没抓住的变异，记在这里**：把 `promoZhe` 的 `Number.isInteger(zhe) ? String(zhe)
  : zhe.toFixed(1)` 改成 `String(zhe)`，14 例全绿。实测 `percent` 取遍 1–100，两种写法
  的输出**完全相同**，所以任何断言都抓不到它。这一条不是测试不够，是该分支在当前取值
  域里等价；注释里已写明这个重复实现为什么不会漂移。

## 4.14.3 (2026-11-07)

### 修复：CI 连续 8 次失败——两处都是配置，与代码无关

`main` 上从 4.13.0 起连续 8 个提交 CI 全红（ubuntu + windows 同时），但
`pnpm test` 本地一直是绿的。两处原因都在安装阶段，代码从未被跑到。

**第一处：pnpm 11 把「忽略构建脚本」当成错误。**

CI 用 pnpm 11，本地用 pnpm 10。同一个 `pnpm install --frozen-lockfile`：

| 版本 | 遇到未声明的构建脚本 |
| --- | --- |
| pnpm 10（本地） | 只警告，继续装 |
| pnpm 11（CI） | `ERR_PNPM_IGNORED_BUILDS`，**exit 1** |

`pnpm-workspace.yaml` 里的 `allowBuilds` 从初始提交起就有，但只列了
`@google/genai` 和 `protobufjs`，没列 `tesseract.js`。现在显式写 `false`：
它的 postinstall 只是 `opencollective-postinstall`（捐款横幅），OCR 不需要它。

**为什么本地永远复现不出来**：pnpm 版本不同。这条教训值得记住——本地绿不等于
CI 绿，而这里的差异来自**包管理器版本**，不是代码。

**第二处：CI 的 OCR 语言包用了会崩的版本。**

修好安装后，隐私门禁会立刻暴露出下一个问题。CI 下载的是
`4.0.0_best/eng.traineddata.gz`，tesseract.js 7 加载它直接 abort：

```
Aborted(missing function: _ZN9tesseract13DotProductSSEEPKfS1_i)
```

换成 `4.0.0`（tesseract.js 自己会去取的那个版本）就正常。实测对比：

| 文件 | 大小 | 结果 |
| --- | --- | --- |
| `4.0.0_best` | 12,821,300 | abort，门禁记 SKIP |
| `4.0.0` | 10,923,060 | OCR 正常，读出 768 字符 |

这个 SKIP 是个陷阱：`verify-privacy.mjs` 把后端失败记成「无法验证」而不是
「通过」，所以它不会误报绿——但会挡住发布，且提示语指向 `DSH_TESSDATA`，
容易让人以为是本地环境问题而不是数据文件问题。

### 验证

在临时副本里用 **pnpm 11.28.11** 复刻 CI 全流程（不是本地 pnpm 10）：

- `pnpm install --frozen-lockfile` → 通过（去掉 `tesseract.js: false` 立刻复现
  `ERR_PNPM_IGNORED_BUILDS`，证明这条是必需的）
- `typecheck` / `test`（108 文件 1389 例）/ `build` → 全部通过
- `verify:privacy` + `DSH_TESSDATA` → 17 项，**无 SKIP**

两处修复分别单独验证过：缺任一条，对应的步骤就失败。

## 4.14.2 (2026-11-07)

### 修复：非 loopback 绑定下，同源请求被当成外站（issue #78）

用 `dsh web --host 100.64.0.2` 这类**具体 LAN 地址**启动时，浏览器里所有写操作都
返回 `403 origin-not-trusted`：刷新账号、签到、导入导出、模型刷新、模型测试、账号池
写入。页面本身能打开，一点按钮就失败。

**根因**：`loopbackOrigin()` 只认 loopback 主机名，于是把「同源」判成了「外站」。
浏览器对同源 POST **一定**带 `Origin`，这个值就是页面自己的地址；而 host 信任层
（`--trusted-host`）早就接受了同一个地址。两层判断割裂：host 层放行、插件层拒绝。

**为什么一直没被发现**：`curl` 和插件自身的 `fetch` 都不发 `Origin`，走的正是
`origin === undefined` 那条放行分支。**故障只在真实浏览器里出现**——这也解释了它
为什么能躲过当时的测试。9 条路由共用这一个判定，所以一处坏、九处全坏。

**修法**：判定从「是不是 loopback」改成「是不是同一个源」，按三种拼写接受——
loopback、与 `Host` 头主机名相同、与 `req.socket.localAddress` 相同。只比主机名
不比端口，所以反向代理换端口不受影响。

比同生态的 dsh-connect-workbuddy 5.13.1 多出「命中 `Host` 头」这一条：反向代理
可能把 `Host` 改写成另一个已受信拼写，此时 `Origin` 与 `localAddress` 都不一定
同拼写。issue 作者已在本机验证过这个组合。

**比较用精确相等，不用 `endsWith`/`startsWith`**：前缀比较会放过
`100.64.0.20`，后缀比较会放过 `evil-100.64.0.2`。测试里这两条都钉住了。

### 修复：刷新账号失败时误报「设置未能保存」

同一次 403 会同时打出两条错误，其中 `row.settingsWriteFailed` 渲染成
「设置未能保存：…」——但这条路径**根本没有写设置**，它刷新的是账号列表。
issue 作者自述先跑去确认 settings 持久化，然后才回头找到真正的原因。
现在这条路径只更新 `rescanNote`；`writeError` 留给真正会写的路由。

### 验证

- 全仓 **108 文件 / 1389 例**通过（新增 7 例）。
- 新增测试按 issue 的行为矩阵逐条覆盖：LAN 同源放行、代理改写 `Host` 放行、
  三种 loopback 拼写放行、无 `Origin` 放行；外站、前缀欺骗、后缀欺骗、
  `Origin: null`、非法 `Origin` 一律拒绝。
- **先写测试并确认它失败**（3 例红：两条 LAN 同源、一条空 `Origin`），再修到全绿。

### 未做

issue 备注里提到的第二处差异——trae 的 web 路由没有 `Host` 校验（workbuddy 是
Host + Origin 双闸）——**按 issue 作者的建议没有捆绑**。加 Host 闸会改变行为，
前置代理改写 Host 的用户会被拒，应当单独评估。

## 4.14.1 (2026-11-07)

### 变更

**图标样式移进「能力」分栏；默认改回本插件自己的图标。**

两处都关于「这个选项该待在哪」。

**位置**：它原先挂在账号池设置的标题行里，也就是「账号」分栏。那是错误的分类——
旁边每一样东西都在讲**哪些账号在供能**（谁进了池、草稿保存后会怎样），而这个开关
改的是插件**长什么样**，与账号无关。它也不需要保存，所以更不该待在一条写着
「点保存才生效」的区块里。

现在它是「能力」的第四行，排在三个开关之后：上面三条改行为，这一条改一张图。

**默认值**：原先未设置时读作 `claude`，意味着每个新用户**什么都没选**就先看到一枚
重绘的剪影，而插件自己的图标成了需要主动去找的选项。一个「未设置 = 非默认」的
偏好是糟糕的默认值——它把产品自己的身份变成了要用户opt-in的东西。

现在未设置读作 `original`（本插件图标）。存储里明确写过 `claude` 的仍然保持
Claude 风格，**只有「从未设置」这一种情况变了**。

### 细节

- `.dsm-trae-prefs .dsm-icon-preference{padding:0}`：这个组件在独立摆放时自带
  12px 块内边距，放进 14px 间距的偏好列表后会让这一行明显偏离它的三个邻居
  （那三条都是无内边距的裸行）。只在能力分栏里抹掉，独立场景的间距仍然正确。
- `.dsm-trae-prefs .dsm-icon-preference-copy{min-width:0}`：原先的 180px 下限是
  按英文短词定的，中文提示句在 564px 列里会把它撑出去，而不是换行。

### 测试

全仓 **108 个测试文件 / 1382 例**通过（新增 2 例）。

`tests/plugin-icon.spec.tsx` 的三条按新默认值重写，其中「存储被拒」那条现在选的是
**非默认项**——如果拒绝后回落到默认值，旧写法会把它读成成功，测试绿着而图标已经
悄悄变回去了。新增 `tests/card-panels.spec.tsx` 一例：图标选择必须在「能力」里、
不在「账号」里，且是偏好列表的最后一行。

## 4.14.0 (2026-11-07)

### 合并 PR #79（作者 @kiwaro）

自动签到（默认关闭）、图标样式选择、同系列布局统一。

**合并时发现并修掉的两处特异性冲突**——这是本次最值得记下来的部分。PR 引入的
`series-layout.ts` 把规则**追加在样式表末尾**，而它用的选择器（`.dsm-trae-usage X`）
与本仓库既有规则**同权重（0,2,0）**，靠源码顺序取胜。表现是「测试全绿、界面已坏」：

| 现象 | 实测 | 原因 |
| --- | --- | --- |
| 分栏条不再吸附 | `top` 从 `-1px` 变 `0px`，多出 8px 上内边距 | 被 `.dsm-trae-usage .dsm-trae-panels` 覆盖 |
| 两行布局退回 flex | 行高 75 → 111px，签到掉回第二行 | 被 `.dsm-trae-usage .dsm-trae-pool-row{display:flex}` 覆盖 |

第二处尤其隐蔽：网格的**列**规则仍然生效（`grid-template-columns` 还是三列），
只有 `display` 变回 flex，所以看起来像内边距问题而不是层叠问题。

修法都是给既有选择器补上 `.dsm-trae-usage` 这一跳，把权重提到 0,3,0。测试也一并
改成**断言这一跳本身**——原来只断言声明文本存在，覆盖发生时它们仍然全绿，这是
1380 条测试没能发现布局被改坏的原因。


- 统一同系列功能说明与账号池布局，增加本地保存的图标样式选择。顶部页签与保存栏仅在吸附时展开边界，底部背景覆盖滚动视口内边距。保留 Trae 的共享凭据和设备限额差异。

- 新增默认关闭的国内个人账号池每日自动签到，保存后按所选成员运行，失败退避重试，并保存当天进度以便重启恢复。领取沿用已有串行流程；成功领取或设备已领取响应会终止当天后台领取，避免将设备限额误当作所有账号均已领取。
- 当天已确认完成后，重新打开页面不再查询绑定账号的签到状态，也不会把查询失败显示为领取失败。跨天后恢复资格查询。

## 4.13.1 (2026-11-07)

### 修复

**模型选择器里的胶囊一直不显示——不是样式问题，是座位优先级被压住了。**

`conversation.input.model.label` 是宿主的 **single** 槽位：只渲染**优先级最低**的
那一条注册。三个连接器插件的实际取值（从各自源码读出，不是凭记忆）：

| 插件 | 优先级 | 结果 |
| --- | --- | --- |
| dsh-connect-qoder | `-101` | 渲染 |
| dsh-connect-workbuddy | `-100` | 不渲染 |
| dsh-connect-trae | `-0.25` | **永远不渲染** |

本插件是三家里优先级**最高**的，所以胶囊组件和样式都没问题，只是轮不到它画。

根因是一段**读到过时信息的注释**：代码里写的是「qoder `-1`、workbuddy `-0.5`，
`-0.25` 夹在中间所以不冲突」。两个数字都已过时——两家各自往下挪了一百，而这段
注释还在描述它们离开时的站位。这种错误能活过一次 review，是因为它写得很有把握。

现在改为 **`-102`**，比 qoder 低一格。

**为什么不取一个更极端的数（比如 `-1000`）**：只需要这一个座位，而一个没必要的
极端值会把将来任何选了合理数字的插件永久压到身后。qoder 当时也是这么做的——
它取 `-101` 也只是贴在 workbuddy 的 `-100` 之下。

### 代价（已写进代码注释）

抢到 single 槽位意味着**败者在这里完全不渲染**：本插件注册后，qoder 自己的胶囊会
从选择器里消失。这是该槽位记录在案的取舍，不是 bug——也正因为如此，
`TraeModelLabel` 对**非本插件的模型行必须原样复现宿主的呈现**（目录名 + 该模型
自带的徽标），而不是什么都不画。一整个选择器因为某个连接器赢了座位而丢掉每一行
的模型名，比丢一个促销胶囊要糟得多。

### 测试

全仓 **105 个测试文件 / 1369 例**通过。新增一条守卫：优先级必须低于 qoder 的
`-101` 与 workbuddy 的 `-100`，必须高于 `-200`（只争一格），且不能与任何一家相等
（同优先级会让宿主**抛异常**，那是 issue #74 报过的现象）。

## 4.13.0 (2026-11-07)

### 变更

**账号池每行收敛为 2 行，签到回到第一行。**

布局从 flex-wrap 改成**显式两行网格**：

```
第一行   [勾选 · 账号名 · 标签]        [签到状态 + 按钮]   [积分]
第二行   [状态 · 测得时间 · 来源]                          [测速] [删除]
```

### 为什么不用 flex-wrap

两个目标都关于**位置**，而 flex-wrap 由内容决定位置：账号名短的时候签到会飘到自己的
一行；账号名长的时候积分落到行中间（实测 x=588，而邻居是 773）。同一张表里三行分别
占了 4 / 4 / 3 个纵向位置，看起来像三种不同的行。

网格把每个事实钉在格子里，于是无论账号名多长：

- 积分永远停在同一右缘（实测三行全部 773）；
- 签到永远和名字同一行；
- 状态与按钮永远在第二行。

列的定义：`1fr` 会伸缩的那一列（账号名、状态），`auto` 给签到（宽度由文字决定：
「已签到」「未签到」「本设备今日已用」），`auto` 给积分（贴右缘、`flex:none`
不许压缩）。数字用等宽字形，小数点因此也对齐。

行高 **92px → 76px**（第三行 74px，那一行没有签到按钮）。

### 测试

全仓 **105 个测试文件 / 1369 例**通过。

`tests/settings-section.spec.tsx` 里那条锁定布局的用例重写了：它原先钉的是 flex
实现（`flex:1 1 auto` + auto 外边距），现在钉网格——行必须是 `display:grid` 且
`grid-template-columns:minmax(0,1fr) auto auto`，账号/签到/积分必须 `grid-row:1`，
状态与按钮必须 `grid-row:2`，按钮要 `grid-column:2/-1` 才能贴到积分下方。

## 4.12.2 (2026-11-07)

### 变更

**「能力」分栏移到「模型」之后。** 分栏顺序由「账号 / 能力 / 模型 / 诊断」改为
「账号 / 模型 / 能力 / 诊断」。

这不是随手对调，而是让阅读顺序合成一条线：**谁在服务 → 能服务什么 → 插件可以拿它
做什么 → 排障要看的事实**。「能力」里那三个开关（输入框读数、显示位置、侧边栏行）
作用于「模型」启用出来的东西，放在它前面等于先讲用法再讲对象。

### 测试

全仓 **105 个测试文件 / 1368 例**通过。新增一条用例把顺序钉住，断言取的是**分栏 id**
而不是标签文字——标签是本地化文本，一条顺序测试不该在还没发布的语言下失败。
## 4.12.1 (2026-11-07)

### 修复

**账号池的积分改成独立右对齐。** 余额是这一行里唯一会被**跨行横向比对**的数字
（「哪个账号还剩得多」），而它原先紧跟在账号名后面按内容摆放——三行的积分分别落在
x=593 / 614 / 498，眼睛没法竖着扫。

改法：账号行吃掉剩余宽度，积分以 `flex:none` + 自动外边距被推到该行末端。实测三行
全部落在右缘 773，与账号名同处第一行；数字用等宽字形（`tabular-nums`），小圆点因此
在竖向上也对齐。

状态 / 签到 / 按钮三样整体移到第二行：它们讲的是「能不能用」，与「还剩多少」不是
同一个问题，全挤进第一行只会把账号名压窄。

行高 71px → 92px。这是这次改动**唯一的代价**，换来的是一个可以纵向扫描的余额列。

### 过程中的一个错误

第一版我给积分加了 `order:-1`，本意是让它「独立」成列，实际把它排到了行首
（左缘 235）。是浏览器实测的坐标抓到的——截图里积分看着确实「变整齐了」，但它们
整齐地待在**左边**。已移除该属性，只保留自动外边距。

### 测试

全仓 **105 个测试文件 / 1367 例**通过。`tests/settings-section.spec.tsx` 新增一条
用例锁定这次布局：积分必须 `flex:none` + `text-align:right` + `tabular-nums`，
账号行必须是 `flex:1 1 auto`（不能是 `100%`，否则旁边没有空间给积分），
且状态块必须 `flex:1 1 100%` 独占第二行。

## 4.12.0 (2026-11-07)

### 新增

**「能力」分栏：三个偏好开关从账号分栏里搬出来。** 参考同族 `dsh-connect-workbuddy`
的 `panelCapabilities`。

卡片的分栏从「账号 / 模型 / 诊断」变成「账号 / 能力 / 模型 / 诊断」。

理由是这三个开关回答的问题和账号分栏不是同一个：「在输入框工具栏显示积分读数」
「显示位置」「在侧边栏显示 Trae」讲的是**插件可以替你做什么**，而账号分栏讲的是
**现在是谁在服务、还剩多少**。混在一起时，用户读余额要越过三条设置往下滚；
而这三条设置又夹在账号列表和账号池之间，两边都不是它们的归属。

分栏顶部有一行说明（「这些开关点一下立即生效 —— 开关没有保存按钮」）：一个放着
设置却没有保存按钮的分区，是读者第一个会怀疑的地方。

**实现上复用同一个组件。** `TraeAccountPanel` 新增 `section` 属性，`'prefs'` 只渲染
开关块，`'accounts'` 跳过它，`'all'`（默认）两者都给——卡片与侧边栏整页没有分栏导航，
在那里拆开会把开关藏进一个无法抵达的位置。

### 修复

**账号池每行的按钮不再独占一行。** 参考 workbuddy 的同位做法。

窄列下账号池每行是折行的 flex 行，而按钮块原先带 `flex:1 1 100%`，所以它必定换到
下一行、靠左，整行因此多出一行高度。workbuddy 的解法是让按钮**跟着名称行走**：
名称行本来就是行内最短的一行，右侧总有空位。

- 基础规则加 `margin-inline-start:auto`（推到该行末端）与 `flex:none`（按钮可以被
  挤到折行，但不能被压窄到点不动）。
- 窄列里账号行从 `flex:1 1 100%` 改成 `flex:0 1 auto`，把右侧空间让给按钮。

实测：单行高度 **102px → 71px**，按钮落到账号行右端、与「已签到」同排。
内容特别长的行仍会折到第二行——这是正确的：按钮不压缩，宁可折行。

### 测试

全仓 **105 个测试文件 / 1367 例**通过。

新增用例锁定分栏边界：开关必须在「能力」页、**不在**账号页，且能力页没有保存页脚。
同时修掉一个真实缺陷——第一版只把开关块用条件包起来，账号表与签到块仍在渲染，
于是能力页出现**第二份账号列表**，12 个测试报「Found multiple elements with the
text: demo-user」。改成 `section: 'prefs'` 时提前 return，只渲染开关块。

`tests/sidebar-panel-optin.spec.tsx` 的 6 条用例改为先打开「能力」页再到找那个开关：
开关从默认分栏不可达，正是这次搬家的目的，不是搬家带来的副作用。

## 4.11.0 (2026-11-07)

### 修复

**积分浮层的「设置」按钮在老外壳上会停在错误的分栏。** 参考同族 `dsh-connect-workbuddy`
5.20.4 的做法，改成两条路径。

原实现只有一条路：读设置外壳发布在 `sidebar.settings` 上的 store 座位，调
`create().actions.openSection(id)`。这条路在当代外壳上是对的，但它对**只有 `open()`
没有 `openSection()` 的旧外壳**处理错了——调用 `open()` 打开面板后**直接返回 `true`**，
于是按钮报告成功，用户却停在设置面板的默认分栏（第一个），而不是本插件那一页。
按钮说的事和它做的事不一致，而且没有任何提示。

现在按优先级两条路：

1. **座位** —— 一次调用，无重试、无文案依赖、不会先停在错误页面再跳。
2. **驱动 chrome** —— 点宿主的设置入口，等面板挂载，再按**标签文字**点本插件那一行。

座位只有 `open()` 时，仍调 `open()` 打开面板，然后**继续走第 2 条**去点本插件那一行，
所以在老外壳上按钮也会落到名字所指的那一页。第 2 条保留而不是删掉：本插件声明的宿主
版本跨度里可能有更早的外壳没有座位，删掉等于拿一个可用的兜底换一个空。

### 新增

- **`onGiveUp` 兜底回调**：宿主完全没有设置面板（或侧边栏收成 rail）时，
  不再留一个按了没反应的按钮，而是交给调用方一个兜底落点。
- **重试预算 5 次约 300ms**：面板是同步挂载的，但导航行的标签要等一次 locale 快照，
  同帧查询常常早一拍。早于预算耗尽就放弃，会把「正在渲染」误判成「没有这一行」。

### 细节

- **按**精确等值**匹配导航行，不是包含匹配**：「模型」是「模型与预设」的子串，
  松匹配会点错行，用户会莫名其妙落到别人的页面。
- **标签是 thunk，每次按下重新求值**：注册时捕获的字符串在用户切换语言后就再也对不上；
  这与 `settings.section` 注册里 `label: () => t('nav.panel')` 用的是同一个键。
- **已展开的入口不会去点**：点一个 `aria-expanded="true"` 的入口会**关闭**面板，
  那会读成"设置窗口闪一下就没了"。
- **永不抛出**：每条路都跑在渲染路径的点击处理里，抛异常会带走整块读数而不只是一个按钮，
  所以每一段都自吞失败。

### 测试

全仓 **105 个测试文件 / 1366 例**通过。`tests/composer-settings-route.spec.tsx` 重写为
两条路各一组，新增覆盖：旧外壳上仍落到正确页面、精确等值匹配、已展开入口不点、
`onGiveUp` 在**最后一次**重试之后才触发、标签每次重新求值、以及一个会抛异常的
`Document` 不会让按钮崩掉。


## 4.10.1 (2026-11-06)

### 安全

**README 产品图中的真实账号标识已清除，并补上发布前的隐私门禁。**
三条产品图里，`docs/assets/dsh-connect-trae-sidebar-page.png` 与
`dsh-connect-trae-composer-credits.png` 以**明文**渲染了两个真实的 Trae 账号名
（一个数字账号 id 与一个昵称）；`dsh-connect-trae-usage-card.png` 给昵称打了马赛克，
但账号名旁边就是真实余额。同一条字符串也躺在生成这些图的 `tools/*-shot.tsx` 夹具里，
所以它们随 GitHub、第三方市场与已发布的 npm 版本一起分发了。

- **根因是夹具，不是图片。** 图片是产物，`tools/` 里的 demo 数据是原因；只涂图片的话，
  下次重出图会把同一个名字原样带回来。现在真实账号名集中替换为
  `tools/demo-accounts.ts` 导出的 `DEMO_NUMERIC_ID` / `DEMO_NICKNAME`，六个 shot 脚本
  全部改为引用它——保持与真实数据同量级的长度，因为那些图是用来量版式的。
- **余额也一并换成编造值。** 只换账号名是不够的：余额能把一个具体账号钉在一个具体时刻，
  所以它与账号名同属可识别信息。首版修复只改了名字，六个夹具里的余额仍是原样，`684`/`784`
  这类数字紧挨着账号名出现在重出的图里——本版把它们全部换掉。
  `tools/demo-accounts.ts` 里那份「编造的」余额当时其实也是真值，一并纠正。
- **测试夹具里的真实昵称同样清掉了**（约 115 处，29 个 spec）。它们不进 npm 包，但在公开仓库里，
  而且与图片泄露的是同一类关联信息。本机用户路径 `/Users/<name>/` 一并换成 `/Users/<user>/`。
- **三张产品图已重出。** 首图同时升级到当前 UI（原图还是 v1.1.0 时期的界面，已落后
  约 80 个版本），并改为 2x 渲染。
- **两道自动检查，都是新增的**：
  - `tests/privacy.spec.ts`（单测）：夹具里的 `accountName` 字面量必须是 `DEMO_*` 或
    明显的合成形状；`CHANGELOG.md` 不得含真实账号 id。
  - `scripts/verify-privacy.mjs`（`pnpm run verify:privacy`，并挂在 `prepublishOnly`）：
    检查**发布用 PNG 的字节流与渲染文本**、随包文本，以及版权署名是否仍在。
    像素 OCR 对旧图实测能准确报出两个账号名（数字 id 与昵称各一）；对重出的图全部通过。
    没有 OCR 后端时它**明确打印 SKIP 并计为缺口**，不会静默算作通过。
- **首个版本起就存在的残留**：改动只作用于当前树（HEAD）与之后的版本。已发布的 80 个
  版本、历史 tag 与 fork 无法回收，本项目**不重写历史**——重写会让这些 tag 失去意义，
  而泄露的是账号名与余额，不是凭据。此前版本中的同名内容按此如实记录。
- **文档**：新增 [`SECURITY.md`](SECURITY.md) 说明「什么不能进入仓库与发布物」，
  [`RELEASING.md`](RELEASING.md) 新增第 1.5 节把这条规则定为**发布阻断项**。
- **规则落到入口层**：新增 [`AGENTS.md`](AGENTS.md)。此前这条纪律只写在
  `SECURITY.md`（参考文档）与 `DEVELOPMENT.md`（开发说明）里，都需要"有人主动去读"；
  AI 助手进仓库时按惯例先读的是 `AGENTS.md`，而本仓库此前没有这个文件（同目录其他
  项目都有）。规则写在没人会先打开的地方，等于没有规则。
- **守卫文件自己曾带明文。** `tests/privacy.spec.ts` 的注释里举了真实值当"粘连形态
  的例子"，包括那个 9 位账号 id 与另一个账号名——哈希表本身是干净的，但注释把黑名单
  的原文摆在了旁边。已改为不含值的描述。写 `AGENTS.md` 时又踩了同一个坑：在「必须
  保留署名」一节直接写出了那个昵称，被 `tests/privacy.spec.ts` 当场判为泄露（这正是
  它该做的事），改为指代 `LICENSE` 的版权行。
- **已知的检查盲区**（实测确认，不是推测）：按值哈希挡不住 Base64 编码、全角数字、
  数字间插空格三种形态；OCR 对低对比度与异常字距会漏。这三类都需要"新写入"或
  "OCR 异常"才会出现，不是仓库里已存在的泄露，但新增图片与文本时不能只依赖门禁。

> 顺带：`usage-card` 从 v1.0.0 起就在包里，`sidebar-page` 从 v4.7.0 起。
> `pnpm run verify:privacy` 现在是发布流程第 1 步的一部分，不再是可选项。

## 4.10.0 (2026-11-06)

### 变更

**模型行的「上下文预算」从一组单选圆点改成下拉框。** 界面行为与写入口径完全不变
（同一个 `contextBudgets` 字段、同一套 `contextBudgetOptions` 判定、同一个「保存」），
只换了控件的形态。

理由是两个实测问题，都来自「每行一个控件组」这个形态：

- **行高会随选项数变化。** 一个模型可能有 1 个、2 个或 3 个可选窗口（开发窗口 /
  500K / Max，`maxContextWindow` 是否够宽决定后两个）。圆点组把 1-3 个
  「圆点 + 文字」并排放到行的右边缘，模型名、图片勾选框、圆点组三者争同一行；
  在 564px 的设置面板列里，圆点组会被挤到模型名下方另起一行，行就长高了。
  实测下拉框在 1/2/3 个选项下宽高恒为 96×24，行高恒为 68px。
- **列表看起来参差不齐。** 圆点组是内容撑宽的，3 个选项的行比 1 个选项的行宽，
  18 行的列表因此有肉眼可见的锯齿。

下拉框还把「当前窗口」变成了一个**值**而不是「一堆圆点里被选中的那个」，这与它
下方那行「最大上下文 1M / 400K / 200K」读的是同一件事。

没有 Max 窗口的模型保持原来的只读形态：下拉框只有一项、已选中、禁用——控件仍然
**显示**窗口，而不是消失。

## 4.9.1 (2026-11-06)

### 修复

**4.9.0 的两条样式规则漏了作用域，在卡片与整页上造成回归。** 补丁号发布。

4.9.0 给设置面板加了两个调整，写法是**无作用域**的全局选择器：

- `.dsm-trae-tab-hint` —— 把供应商行的说明视觉隐藏，省下 36px；
- `.dsm-trae-panels` —— 把分栏条改成 `position:sticky` 并加一层 layer-2 底色。

这两个元素是**三个界面共用**的：输入框卡片、侧边栏整页、设置面板画的是同一棵树。
写的时候只想着设置面板那一列（564px、外壳自带滚动），忘了另外两个界面也会吃到。

实测到的两个回归：

| 界面 | 回归 | 原因 |
| --- | --- | --- |
| 卡片 / 整页 | 「企业版与国内版共用同一份 Trae CN 登录」那句话消失 | 卡片本身有 726px 宽、没有纵向空间压力，这句说明不该被裁掉 |
| 卡片 | 分栏条下方压出一条浅色带 | `position:sticky` 在没有滚动祖先时不生效，但底色留下了；底色取 layer-2，卡片本身是 layer-3 |

两条规则现在都限定在 `.dsm-trae-section` 之下——那是"只在设置面板里生效"的结构标记，
也是这些改动的唯一理由所在（外壳的滚动列与 564px 的宽度）。卡片与整页恢复原样。

实测三界面（修复后）：

| 界面 | 说明行 | 分栏条 |
| --- | --- | --- |
| 卡片 | 726×18px，可见 | `static`，无底色 |
| 整页 | 710×18px，可见 | `static`，无底色 |
| 设置面板 | 1×1px，视觉隐藏（读屏保留） | `sticky`，layer-2 底色 |

新增两条用例**双向**锁定：设置页下必须命中，且无作用域的基础规则必须**不带**
`position:sticky` / `background` / `clip`——只测前者的话，下次再漏作用域仍然会绿。

## 4.9.0 (2026-11-06)

### 变更

- **配置入口从「插件详情页的卡片」搬到「设置」侧边栏的独立页面**。原来这张卡片注册在
  插件市场的 `plugins.bundle.config` / `plugins.row.config` 槽位，也就是插件详情页里、
  README 下方——那一页的职责是介绍和安装一个包，把配置也塞进去，用户得先划过一整篇说明
  才能找到一个勾选框。现在改注册 `settings.section`（DSH 0.2.1-rc.5 起的槽位），入口在
  设置面板左侧导航里，与宿主自己的「账号 / 通用 / 模型 / 插件 / 智能体预设」并列。
  - 页面 id 用包名 `dsh-connect-trae`，`order: 30`（排在宿主的 `account -10`、`general 0`、
    `models 10`、`plugins 15`、`agent-presets 20` 之后，不与任何内置项冲突）。
  - 同时注册 `settings.section.icon`，**id 与页面完全相同**：宿主按 `{ only: row.id }` 过滤
    图标，id 不匹配时图标不显示、默认齿轮静默留下——这类失配在界面上没有任何报错。
  - 页面与图标在**同一个 `inject` 回调**里注册、disposer 成对返回：图标只在页面的 id 存在时
    才有意义，把配对做成结构而不是约定。图标自带独立 `inject` 与 catch——宿主没声明该槽位时
    丢的是图标，不是配置页。
  - **不做能力探测**。`slots.inject()` 本身就是探测：槽位已声明就立即执行回调，未声明就等待，
    宿主永远不声明则什么都不做。外面再套一层 `typeof` 判断只会新增一条「注册永远不发生且无声」
    的失败路径（同族 `dsh-subagent-default-model` 的 2.1.16/2.1.17 就是这么丢过一整页）。
- **输入框积分浮层恢复「设置」按钮，指路改到设置面板的分栏定位**。上一轮曾把按钮删掉，
  理由写成「宿主没有任何公开的客户端服务能打开设置面板并定位到某个 section」——**这个理由是
  错的**，本轮已撤销。宿主确实没有这样的*服务*，但设置面板把自己的 store 座位钉死在注册声明上
  （`shellStore.create: () => shellInstance`），所以
  `slots.entries('sidebar.settings')[0].store.create().actions.openSection(id)` 是一条真实可用的
  路径，宿主自己的测试就是这么驱动那个对话框的。「刷新」（账号池测试）保留。
  - 探测放在**按下那一刻**而不是注册时：`entries('sidebar.settings')` 在
    `whenAccess('settings/describe')` 通过之前是空的，注册时探测会永久拿到空数组。
  - `.store` 缺失、没有 `create`、或拿到的 `create()` 不带 `actions.openSection`，三者都视为
    「没有这条路」：按钮照常画出，按下后显示一行失败说明，而不是画一个必然失败的按钮。
  - 这是读另一个 bundle 声明的 store 座位，不是宿主发布的插件 API（见 `settings-route.ts` 的
    JSDoc）；接口变了，最坏结果是那行失败提示出现，不会崩。
- **「账号」分栏重新设计，纵向空间还给内容**（参考同族 `dsh-connect-workbuddy` 5.19.0 的
  同一次迁移，它踩过完全一样的坑）。
  - **不接管滚动**。设置面板的 `.options` 列本来就负责滚动，本插件在里面再套一层
    `overflow:auto` 就是两根滚动条。所以既不写 `height:100%`，也不写 `overflow`。
  - **分栏条改为 `position:sticky`**（`top:-1px`，带外壳 layer-2 底色与 `z-index:2`）。
    账号池在折叠线以下，原来滚到那里时「模型 / 诊断」已经跟着滚出视野，想切分栏只能把整页
    滚回顶部。
  - **页头压成两行网格**：标题 18px→15px/22px，简介 13px→12px/18px，行距由 `row-gap:2px`
    精确控制，页头 70px→60px。面板自己已有一层标题栏，这里不需要第二层大标题。
  - **供应商芯片行的说明行视觉隐藏**（`clip` 而非 `display:none`，读屏仍可读到）：它是三个
    芯片的注解，独占 36px，只在同时启用两个供应商时才有用，而那正是用户在看芯片的场景。
  - 实测：首个可点控件从 y=351 上移到 y=287。
- **账号池表格在窄列下改为堆叠卡片**（`@container (max-width:700px)`）。
  - 根因：本文件所有 `@media` 断点测的都是**视口**，而设置面板的内容列只有 564px，视口媒体
    查询在那里永不触发——五列表格被塞进 564px，固定轨道 `128+96+128` 加上四条 10px 间隙与
    两倍 14px 内边距后，两条弹性轨道只剩约 144px，**账号名列实测被压到 76px**，
    一个 9 位数字账号名被截成只剩前 5 个字符。
  - 用 `container-type:inline-size` 让断点改测**表格自身**的宽度。特意放在表格上而不是祖先上：
    `container-type` 会让该元素成为 `position:fixed` 后代的包含块，而忙碌遮罩
    `.dsm-trae-veil` 与账号导入对话框都是这张表的**兄弟**节点，放在表格上让它们继续相对视口
    定位。表格内部只有表头与成员行，没有 fixed 后代。
  - **一个阈值，不是两个**：中间再插一档「稍微窄一点就少一列」没有价值——设置面板那一列正好
    落在中档里，用户会拿到表头对不上的 2×2 网格。要么放得下这些列，要么放不下。
  - 放不下时每行变成三行堆叠卡片：账号与操作各占满一行，中间三个事实共享一行。整体
    `flex-direction:column` 会把每个单元格推成独立一行，行高翻倍且读起来像表单。
  - **折叠的是内层单元格，不只是行包装**。这是本轮最容易漏的一处：第一版只把
    `.dsm-trae-pool-row` 改成可换行的 flex 行，但真正竖排的是更里层——
    `.dsm-trae-pool-probe-cell` 自己带 `flex-direction:column`，`.dsm-trae-pool-account`
    自己是三行网格。它们不改，状态列仍然是「正常 / 测得 3 天前 / 来自测速 /
    upstream answered」四行，账号名反而被挤成前几个字符——行更高且更窄。
    （这个缺陷是用户截图发现的：本地 fixture 里三个账号的探针都是「尚未测速」，
    只渲染一行，正好把问题掩盖掉了。fixture 已补上真实探针记录。）
  - 实测：账号名列 76px → 517px，不再截断；状态列 4 行 → 1 行（17px）；
    账号池表格 412px → 304px，单行高度 138px → 102px。
- README 中英文同步更新配置位置说明。

## 4.8.1 (2026-11-05)

### 适配

- **DSH 0.2.2-rc.1 同步**。宿主这一版随包换代到 `cordis@4.1.0`、`schemastery@3.19.0`、
  `@earendil-works/pi-ai@1.3.0`，插件消费的 13 个宿主包里有 8 个带实质变化。
  - **唯一的契约破坏**：`ResolvedPiAiProviderProfile` 新增两个必填字段
    `maxRequestImages` / `imageOffloadCountQuantum`。本插件从实时目录手工构造这个 profile，
    升级依赖后 `pnpm typecheck` 报 `TS2739`；已在 `REQUEST_IMAGE_BUDGETS` 补上宿主默认值
    `50 / 10`（旧宿主忽略多余键，0.2.1 线仍类型通过）。
  - **运行期无需适配**：4.8.0 在 0.2.2-rc.1 上照常工作——宿主只在配置解析路径给这两个字段
    兜底，手写 profile 传 `undefined` 时 0.2.2 走「不限制张数」分支（本机实测：usage 路由
    200、已登录）。本版把这两个字段显式声明，图像张数超限的流程才跟着宿主一起生效。
  - **目录变化公告**：区域目录变化时按 provider 发一次 `llm/models-updated`（0.2.2 新增）。
    `llm/adapters-updated` 只在路由拓扑变化时发，覆盖不到「同一路由换了 roster」；签名去重
    保证一次设置写入重建出相同行时不会惊动选择器。旧宿主上这是无人监听的未知事件。
  - **模型标签补回别人的 badge**：`conversation.input.model.label` 是 `single` 槽，本插件
    占住后宿主的「名字 + `model.badge`」内置渲染对所有 provider 都不再生效。现在非 Trae 行
    按宿主顺序补回 badge（trigger 在前、菜单在后）并做语言回退；本插件自己的行行为不变。
  - 不采纳：新语言 ja/es/fr/de/ru/pt（只维护 zh/en）、`settings.section.icon`（不拥有
    `settings.section`）、`llm-pi-ai/request-headers`、`supportsMidConvoEffort`。
  - 三大价值（双区域供应商 / 用量积分 / 每日签到）不受影响，对应测试全绿。
- **开发树同步**：13 个 `@deepseek-ai/dsh-*` devDependency → `0.2.2-rc.1`，`cordis` →
  `^4.1.0`，`schemastery` → `3.19.0`（含 `pnpm-workspace.yaml` override），`pi-ai` →
  `1.3.0`；`pnpm-lock.yaml` 重新生成。peerDependencies 零改动。
- `tests/dsh-peer-range.spec.ts` 的 `MUST_ADMIT` 补入 `0.2.2-rc.1`；新增目录公告与
  badge 渲染用例（103 文件 / 1335 用例全绿）。

## 4.8.0 (2026-11-05)

> **从 npm 升级的用户，这一版把 v4.7.0 也一起带上了。** v4.7.0 的 tag 与 GitHub
> Release 在 11-01 就已存在，但那次 npm 发布从未成功——11-05 核查 registry：最新仍
> 是 4.6.12，既没有 4.7.0，也没有撤回痕迹。所以「可选侧边栏整页面板」是随本版第一次
> 到达 npm 的，完整说明见下方 4.7.0 一节。

### 修复

- **积分浮层里两个账号显示同一个数字**（用户报告，2026-11-03）。截图里
  两个账号都显示 647，而它们在上游其实是两个不同的余额。
  - **根因：表格里「已选中」那一行走的是共享客户端**，而共享客户端读的是
    `store.resolve()` —— 也就是**当前绑定的账号**，不是这一行自己的账号。于是这一行
    报出的是另一个账号的数字。实测复现：两个账号都显示 `644.2932`，而上游按 id 读
    分别是 `678.5424` 与 `643.9992`。
  - 这个分支原本有正当理由：绑定账号存的 token 通常已过期，而
    `creditsOfAccount` 当时是**纯查表**、会把过期 token 原样递出去。**`126faa9`
    （2026-10-18）已经把这个理由消掉了** —— 它让 `creditsOfAccount` 先刷新再读。
    之后再留着那条分支，就只剩下「可能报错账号」这一个后果。
  - **现在每一行都按 account id 读**（含绑定账号），行与行之间互相独立：每个请求
    点名自己的账号，没有哪一行能被别的行的凭证回答。
  - **保留了一处回退**：宿主完全没有 `creditsOfAccount` 时，绑定账号仍从共享客户端
    读——那种宿主上共享客户端必然读的就是绑定账号，所以对这一行它不是谎话，而是唯一
    来源。它是回退，不再是规则。
  - 测试：改写三条钉住旧约定的用例（它们断言的正是「绑定行走共享客户端」，而那个
    前提已经不存在），新增一条**断言共享客户端被调用 0 次**——一次调用就是一次把
    绑定账号的数字贴到别的行上的机会。变异验证：把分支改回旧形状 → 绑定账号那一行
    变成共享客户端的 `9999`，`expected 9999 to be 3392`。

- **重启后首次加载的未捕获错误：`single slot "conversation.input.model.label"`
  重复注册（issue #74）**。用户报告的是 Windows 上重启 DSH 后第一次渲染抛错、
  点一次重新加载就好，而且这条错误在三次**不同原因**的崩溃日志里都出现——说明它
  不是某次崩溃的副产物，而是启动/重建路径上稳定出现的注册冲突。
  - **根因有两个，不是一个。** 报错文本说的是「priority 0 上已经有一个由
    `dsh-connect-trae-client` 注册的条目」，也就是这个插件**撞上了自己**，不是撞上
    别的插件。两条独立路径都能造成：
    1. **同一个 client 被 `apply` 两次**（重载/重建路径），前一次的注册还活着。
    2. **`inject` 的回调会重跑**：`slots.inject()` 在插槽尚未声明时**不立即执行**
       回调，而是订阅声明变化、稍后再跑。等它真的抛错时，renderer 自己的 `changed()`
       会把它从 `queueMicrotask` 里**重新抛出去**——调用点的 `try/catch` 够不着，
       所以它表现为页面上的 uncaught error。
  - **修法 1：优先级不再是默认的 0。** 新增导出的 `MODEL_LABEL_PRIORITY = -0.25`。
    现场实测（0.2.1-rc.5 桌面端）这个 `single` 槽已经是三方共用：
    `dsh-connect-qoder-client` 占 -1、`dsh-connect-workbuddy-client` 占 -0.5、
    本插件占 0。**-1 和 -0.5 是那两个兄弟插件的座位，不能用**；-0.25 夹在中间，
    合法且互不相撞。它刻意**不**去读插槽账本、也不和其它插件协商——这是本仓库
    的 §零 不变量，宿主自己那个 1017 徽章包的 README 也给出同样结论（同优先级冲突
    的官方解法是配置决策，不是运行时握手）。
  - **修法 2：注册走统一的 `registerSlotEntry`**，它在**每次注册前先释放自己**持有的
    上一个条目（`single` 槽不接受同优先级的第二个，而这一个是我们自己造成的、可以
    自己修），并且**把 catch 放进 `inject` 的回调内部**——这是唯一能拦住上面那条
    `queueMicrotask` 逃逸的位置。于是任何拒绝都降级成一行日志，与本文件其余部分
    「降级、绝不把页面拖下水」的契约一致。
  - **代价说明（写在这里，不是缺陷）**：该槽是 `single`，本插件占住时，其它注册者
    在**本插件认领的那些行**上的装饰不会被组合。这是记录在案的取舍，也正是组件对
    非本插件的 provider 返回纯目录名的原因——那是槽自己的最低要求。
  - 测试：`tests/client-activation.spec.tsx` 新增两例，一例把同一个 entry 跑两次
    `apply`（真实重建形状），断言**每个座位只有一条**而不是两条；另一例用**延迟
    回调**的槽替身复现 renderer 的真实行为，断言拒绝被记成日志、且**其它座位照常
    注册**（一个被拒的座位不能连累其余）。两条变异都验证过：去掉「先释放」
    → `expected [...9 items] to deeply equal [...5 items]`；去掉回调内的 catch
    → 直接抛出 `Error: single slot "conversation.input.model.label" ...`。

### 变更

- **积分浮层的头部加回「刷新」按钮（在「设置」左边）**（m02091，m02421 改名）——
  把本面板账号池里**勾选的成员**逐个问一遍「能不能应答」，结果报在浮层底部。
  - **标签按主人的说法叫「刷新」，但这个按钮要做两件事是标签说不出的**，两件都
    挪进了悬停提示与结果行：**范围**（测的是池里勾选的成员，不是表里每行）和
    **代价**（它是本插件里唯一消耗额度的操作，每个成员一条最小 `ping`）。
    一个光秃秃的「刷新」读起来是免费的，而这个不是——所以 tooltip 与结果行都要
    在场，不能因为标签变短就把说明删掉。
  - **造型按参考图改成「幽灵控件」**（m02477）：无边框、无底色、图标 + 文字，
    底色**只在悬停时**出现。第一版是**带 1px 描边的胶囊**，问题是静止时读起来像
    卡片里的 `dsm-btn-outline`（保存/取消那种控件），而 248px 的头部里放两个
    有边框或有底色的形状会读成一枚分段控件，而不是两个不同的动作。现在两者的
    区别是**语义**的：设置是**导航**（带品牌色填充的胶囊），刷新是**就地重跑一批**
    （安静的幽灵控件）。图标是**环形箭头**而不是齿轮——同族不同动词。
  - **交互对齐同族 `dsh-connect-workbuddy` 的同一功能**（m02610），三处都是「按下之后
    看不见反应」的补漏，不是造型：
    1. **跑起来时图标转**（900ms 一圈）。禁用按钮配一个不动的图标读起来像坏了，而这批
       是串行的——最慢的账号决定它什么时候结束，所以「我这一下到底按上了吗」是个真问题，
       而且在整个面板开着的时间里都成立。`prefers-reduced-motion` 下**动画关掉但状态
       信号不能跟着消失**：图标保持变暗，标签本来也会变成「刷新中…」——否则箭头会冻在
       某个随机角度，读起来就是一枚静止图标，正是旋转要修的那种沉默。
    2. **`aria-label` 用完整的提示语**。标签是一个词，说不清作用域和代价；`title` 对
       屏幕阅读器**不是**名字，旁边又有个「设置」，两个都念成光秃秃一个词时正是提示语
       要消除的歧义。
    3. **提示语写明代价**：「会消耗少量积分，最长约一分钟」。标签叫「刷新」听起来是免费
       重读，而这个控件底下是一批真实的探测。让人意外掏钱的控件，比标签长一点的控件更糟。
  - **顺带修掉一个真 bug**：批次结束后的重读原本只读 `/usage`，而表里的**数字**来自
    `/account-credits`——于是按下「刷新」之后，表里显示的仍是这批要推翻的那些旧数字。
    现在两个文档一起重读。这条是**变异验证发现的**：把重读改回只读 `/usage`，新用例
    居然还是绿的，追下去才发现 `fetchAccountPlans` 把 `usage` 当 `useCallback` 依赖，
    每轮轮询都拿到新对象身份、于是每轮都重读一遍全部账号状态——那条泄漏让同一个请求
    从另一条路径补上了。新增 `usageRef` 把它稳定住，并写了 `tests/composer-poll-identity.spec.tsx`
    钉死「轮询不重读账号状态」。
  - **因此浮层从 248px 加宽到 264px**。加了图标之后英文那行放不下了：实测
    `Trae credits` + `Refresh` + `Settings` 需要 233px 内容宽，而 248px 的面板
    只剩 222px，设置胶囊**溢出 11px**。两个更糟的替代方案都否决了——改主人的措辞
    （「刷新」是点名要的），或去掉图标（正是它让两个控件读成一家）。加宽之后
    中英文都 `FITS`（内容右端 271 = 头部右端 271）。这个数字连同它的推导写进了
    用例，将来加第三个控件时该动的就是这个值。
  - **它测的是账号池的成员，不是表里每个账号**。这条路由
    （`POST …/pool?region=<panel>&action=test`）本来就只认 `effectiveMemberAccountIds`；
    表里那些没进池的账号不在里面。所以标签不写「测速账号池」——**实测放不下**：
    头部内宽 222px，标题加两枚胶囊在英文下要 229px，「设置」会被挤出自己的行。
    短标签不是妥协而是唯一能站住的选择，改由**悬停提示**与**结果行**（`账号池已测 · …`）
    说清楚。这条是**量出来的**，不是估的：同一份 headless Chrome 实测在中英文下都
    确认 `FITS`、控件右端 255 = 头部右端 255、间隙 6px。改成「刷新」/`Refresh` 之后
    又重新量了一遍：中文 40×24、英文 57×24，两语都 `FITS`、`overflowX` 为 0。
  - **按账号计数，不按行**。这条路由的回包是 NDJSON，**末尾还会再发一行
    `{rows}` 把前面每一行重复一遍**（真机上实测：2 行 `{row}` + 1 行 `{rows}`）。
    照行数数会得到 `4 of 2` 这种自相矛盾的汇总，所以用一个以 **accountId** 为键的
    `Map` 去重，最后报的是账号数。这条有专门的用例守着，并且**用故意改坏的方式验过**
    （改成按行计数会红，打印 `expected 'ok=2,total=4' to be 'ok=1,total=2'`）。
  - **没有账号池就不画这个按钮**：路由在那时会 503/409，画一个按下去必然报错的控件
    不如不画——与「没有路线时不画设置按钮」同一条规则。
  - **180 秒是截止时间，超时被当成「放弃」而不是「失败」**：`AbortController` 到点
    abort，catch 里判 `signal.aborted` 走 `composer.testTimedOut`，而不是含混的
    「测试失败」。一个批次跑三分钟还没回来，读者要的是「太久了我停了它」，不是
    「坏了」。按钮到点恢复可用——超时后永远灰着的控件读起来像卡死。
    **用例用假计时器驱动这个 180 秒**，不是为了快，而是因为等三分钟不叫测试。
  - **200 但解析出零行，不谎报成功**：`sawAny` 为假就抛，走失败行。一个空回包
    不能读作「全都没问题」。
  - **测完重读一次用量**：这是插件里唯一消耗额度的操作（每条最小 `ping`），测完
    积分会变，所以 `await fetchUsage()`。与账号池分栏里那个按钮的行为一致。
  - **逻辑抽到共享模块**（`src/client/pool-test.ts`）：`applyTestLine` / `testLinesOf` /
    `outcomeLabel` / `POOL_TEST_TIMEOUT_MS` 从 `AccountPool.tsx` 搬出来，两处共用。
    回包是 NDJSON 且**有重复行**这件事，只该在一个地方被知道——否则两个调用点
    会各自解出不同的答案。
  - **样式与「设置」同几何、但不填品牌色**：`Test` 是次要动作，抢走品牌色的强调
    会让主要的那个（去改设置）看起来一样重。hover/active/focus-visible/disabled
    四态齐全，`prefers-reduced-motion` 关过渡。
- **输入框积分浮层的「刷新积分」按钮换成「设置」按钮**（m01198）—— 一点就打开
  本插件自己的设置页，浮层同时关闭。
  - **样式照抄同族的同一个控件**（m01930）：`dsh-connect-workbuddy` 在同一个位置
    解过同一个问题，所以这边用**同一枚胶囊**——齿轮 + 文字、`border-radius:999px`、
    品牌色 10% 淡底、11px/500、hover 加深、`active`/`focus-visible` 三态齐全、
    `prefers-reduced-motion` 关掉过渡。不是「照着感觉做」：最初这里是**带边框的
    按钮**，再早同族那版是**下划线链接**，两个都被否掉是同一个理由——静止时**没有
    形状**，而可供性要在指针到达之前就成立。标题同时改成 `flex:none;white-space:nowrap`，
    因为控件一挤进那一行标题就会折成两行（同族在真机上量到过）；右侧再包一层
    `-actions` 拿 `margin-left:auto`，这样「没有按钮」时头部也不会重排。
  - **为什么换掉而不是并排放两个**：这个浮层的读者此刻的问题是「这数字去哪改」，
    而原来的答案要求先关浮层、再在插件页里找到这一行。积分本身不需要按钮——
    **打开浮层、切换账号、每 5 分钟**都会重新读一次，刷新按钮提供的那个动作
    本来就已经在别处发生了。两个短标签并排不是排不下（浮层宽 248px，标题加
    两个按钮仍有余量），而是**其中一个是多余的**：浮层的头部只该有一个控件，
    而它应该是那个浮层自己答不出来的问题。
  - **走宿主的 `pluginNavigation.openBundle`，不是自己拼路由**。这台宿主上
    插件设置不在「设置」页里，而在**插件页**的 bundle 页——`plugins.bundle.config`
    / `plugins.row.config` 就是配置面；「设置」只留只读的内置清单。所以「打开
    插件设置」= 「在插件页上打开这个 bundle」，官方口子就是那个服务。
  - **按精确包名，且只试一个名字**：`openBundle` 拿 `pkg.name` 做**全等**比较，
    Loader 的条目 id（`include:dsh-connect-trae`）永远匹配不上。也**不**退化成
    「多试几个拼写」——目标未知时页面会渲染成**列表**，第二个名字会把第一个的
    导航撤销掉。
  - **回退到 `layout.selectPanel('plugins')`**：`pluginNavigation` 由插件页那个
    bundle 提供，不是外壳。profile 可以不含它，而且**加载顺序不是本插件能假设
    的**——所以探测放在**按下时**而不是 `apply` 时：在 `apply` 里探一次会把
    `undefined` 永久记下来，按钮从此在整个会话里都是死的。回退是**回退**：
    `'plugins'` 是另一个包的私有 key，而 `openBundle` 才是它公开的口子；
    `selectPanel` 在 key 没注册时会**抛**，所以调用点是 guard 而不是信任。
  - **打不开就说出来，不装死**：`false` 落到浮层自己的错误行（`composer.openSettingsFailed`），
    而且浮层**不关**——按一下屏幕上什么都没变，与「按钮坏了」无法区分。
    它有自己的 state，不与「读上游失败」共用一个标志：两句话说的不是一件事，
    共用标志会让一次点击抹掉另一次的说明。
  - **没有路线时不画这个按钮**：与页面标题栏的返回按钮同一条规则——做不了事的
    控件不画。
  - **路由单独成模块**（`src/client/settings-route.ts`）：客户端入口导入的是浏览器
    专用包，Node 测试环境装不进来，值得断言的东西必须落在入口之外——与
    `panel-switch.ts` 是同一个缝。判定住在那里，按钮住在组件里。

### 修复（积分座位注册的契约类型）

- **`registerPointsSlot` 的 `inject` 契约类型改对了**：它原来把注入体写成
  `TraeUsageCardInjected`，而实际注入的是 `{ t, settingsScope, position }`——
  多出来的 `position` 之所以没报错，靠的是对象字面量的多余属性检查没有触发，
  而不是类型正确。现在写成 gate 自己的 `ComposerPointsGateProps`，两个多出来的
  属性是**契约的一部分**，不是意外。

### 文档

- README / README.en 的「输入框读数」一段改为「设置」按钮，并说明积分本身为什么
  不再需要刷新按钮。
- README / README.en 的「输入框读数」一段同时说明「刷新」与「设置」两枚胶囊，
  以及「刷新测的是池里的成员、并且会消耗额度」这两点。
- **重画 `docs/assets/dsh-connect-trae-composer-credits.png`**（第二次：造型改成幽灵
  控件、浮层加宽到 264px，截图尺寸变 560×412，README 里的 `width` 同步改）：旧图里右上角还是
  「刷新积分」，若不换，README 的配图会与界面不一致。新图由新增的
  `tools/composer-shot.tsx` 生成（真实 zh 文案 + headless Chrome 实拍，536×412）。

### 测试

- 新增 `tests/composer-settings-route.spec.tsx`（22 例），五组：
  - **路由**：`openBundle` 按精确包名优先、`pluginNavigation` 缺席时回退到
    `selectPanel('plugins')`、两者都没有时返回 `false` 而不抛、`openBundle` 抛时
    仍回退、**两者都抛时返回 `false`**、以及**每次调用都重新探测**（后出现的服务
    要能找到）。
  - **按钮**：有路线时画出来、按下后**关掉浮层**、**国际版面板同样有它**（那条报告
    说的就是国际版）、无路线时不画、打不开时显示错误行且**浮层不关**、错误行与
    「读上游失败」互不覆盖。
  - **穿过 gate**：把路线接到 `ComposerPointsGate` 上真的能按到——否则路线可以
    接进入口却被 gate 丢掉，而上面每一条断言都还是绿的。
  - **没留下残骸**：两个字典里的 `composer.refresh` / `composer.refreshing`
    都已删除；新 class 有规则、旧 class 的规则**也已删除**（防止后来者以为它还在用）。
  - **胶囊样式**（结构断言，CSS 字符串在 jsdom 里不过级联）：`999px` 圆角、
    `1px solid transparent` 边框（不是带边框按钮、也不是下划线）、品牌色 10% 淡底、
    `font-weight:500`、三态齐全、reduced-motion 关过渡、齿轮 `aria-hidden`、
    齿轮与文字都 `flex:none`（否则窄浮层里齿轮会被压成椭圆）、标题 `nowrap`、
    以及**没有按钮时 `-actions` 包装层仍在**。
- `tests/composer-styles.spec.tsx` 补一条**只在渲染设置按钮时才有效**的类覆盖用例：
  原来那条是在**没有路线**的情况下渲染的，所以按钮、包装层、齿轮、文字这四个 class
  从来没被守卫看一眼——正是这个文件存在的意义所在的那类洞。新用例先断言这四个 class
  **确实出现**，再断言每个都有规则。
- `tests/composer-points.spec.tsx` 里那条「行内没有刷新按钮、刷新在浮层里」的用例
  在原处改写为「行内没有自己的控件」，并显式断言**浮层里也不再有任何刷新按钮**
  （`.dsm-trae-composer-panel-refresh` 为 null）与「没有路线时不画设置按钮」。
  这条用例原来锁的规则正是被替换掉的那条，所以**在原处改**而不是删掉：它同时
  守着「行内只有一个触发器」这个没变的不变量。
- 新增 `tools/composer-shot.tsx` 并注册进 `vitest.card.config.ts`。它暴露了两个
  这个仓库已经踩过一次的坑，都写进了文件注释：**浮层是 portal 到 `document.body`
  的**，只序列化渲染容器会得到一个空浮层（第一版就是这样，AUDIT 全部 null）；
  **jsdom 的盒子全是 0**，所以锚定定位会把浮层放到视口外，预览里必须用
  `!important` 钉住位置才拍得到。
- 新增 `tests/composer-pool-test.spec.tsx`（15 例），守着上面每一条：
  - **位置**：`[刷新, 设置]` 的 DOM 顺序、同一个父节点——顺序错了「设置左边」就不成立。
  - **造型**：静止无边框无底色、圆角 999px、`inline-flex` + `gap:4px`、hover 不带
    品牌色、图标与文字都 `flex:none`（否则窄浮层里 12px 箭头被压成椭圆）、
    以及**面板宽度 264px** 这条带推导注释的断言。
  - **不画的条件**：Host 没报 `pool` 时按钮为 null。
  - **打到哪儿**：POST 到精确地址（含 `region` 与 `action=test`）。
  - **数的是什么**：回包里 `{row}` 行 + 重复的 `{rows}` 汇总，只算 **2** 个账号。
  - **测完重读**：结束后重新 GET 一次 usage。
  - **超时**：假计时器推过 180 秒，断言走 `timedOut` 行、且按钮恢复可用。
  - **不并发**：连点两下只发一次请求。
  - **不谎报**：200 空解析走失败行。
- 三条**故意改坏**的变异验证，确认这些用例真的在看代码而不是在陪跑：按行计数→红
  （`expected 'ok=2,total=4' to be 'ok=1,total=2'`）；删掉 `if (!sawAny)` 守卫→红；
  把「没 pool 就不画」改成无条件画→红。
- `tests/composer-settings-route.spec.tsx` 里对 `-actions` 的整串断言改为按**规则体**
  断言：加了 `gap` 之后，把整条声明串原样匹配的写法会无意义地失败。
- 全仓 **103 个文件 / 1332 例**通过；两个 tsconfig 分别 typecheck 通过；构建通过
  （`lib/client.js` 493.85 kB）。

### 新增

- **每个模型的思考强度可以自己选了，而且默认档不再显示成 `Default`**
  （用户要求，2026-11-03：「需要一个默认的思考强度设置，整体做法学习 qoder」）。
  - **原来的问题**：Trae 的目录一直在发布每个模型自己的默认档
    （`reasoning_effort_config.default_level`，实测 `deepseek-v4.1-flash` 是 `high`、
    `glm-5.3` 是 `xhigh`），插件也一直把它解析进了目录 —— 但**适配器从未把它报给
    宿主**。于是 DSH 的模型选择器只能说 `Default`：既不知道这个模型会跑哪一档，
    也没法固定成别的档。
  - **现在**：适配器把默认档作为 `reasoning.defaultEffort` 报上去，宿主会把它
    **物化进每一个没有指名档位的请求**，DSH 的选择器也从同一份元数据取「当前档位」。
    卡片上每个声明了档位的模型多一个下拉：第一项写的是**它实际会跑的档**（例如
    「默认（high）」），其余是该模型自己声明的档位。
  - **取值优先级**：用户显式选过的档 > 上游声明的默认档 > 该模型自己声明的中档。
    选「默认」是**删除**这个键，而不是存一个恰好等于今天默认值的档 —— 后者看起来
    一样，却把选择钉死了，上游改默认时这个模型就不再跟随。
  - **绝不与档位表矛盾**：保存的档位若已不在该模型当前的档位表里（目录刷新会撤回
    档位），它会被忽略而不是发出去 —— 发出去会被宿主以
    `UNSUPPORTED_REASONING_EFFORT` 拒掉，那比「显示 Default」糟得多。
  - 这是**纯增量**的：不选任何东西时行为与之前完全一致（请求仍跑上游默认档），
    只是界面上第一次能看见它是哪一档。
  - 涉及：新增 `src/default-effort.ts`；`src/adapter.ts` 的 `DefaultEffortAdapter` 与
    `defaultEfforts` 选项；`src/index.ts` 的 `thinkingEfforts` 配置项、
    `thinkingEffortsOf()` 读取函数与接线；`src/client/TraeUsageCard.tsx` 的
    `effortPicker`、草稿与保存载荷；`src/client/locales.ts` 三条文案；
    `src/client/styles.ts` 的 `.dsm-trae-model-effort*`。
  - 测试：`tests/default-effort.spec.ts`（20 例，含**真实目录行形状**的适配器验证与
    三条变异验证：换回普通 `PiAiAdapter` → 5 条红；删掉 schema 声明 → 类型校验失效）
    与 `tests/card-thinking-effort.spec.tsx`（7 例，含「选回默认必须删除键」与
    「档位要穿过保存」两条，变异验证：从保存载荷里删掉字段 → 2 条红）。


## 4.7.0 (2026-11-02)

> **Trae 现在可以放进侧边栏了 —— 可选，默认关闭。** 学同族
> `dsh-connect-workbuddy` 的做法（其 PR #188）：在卡片「设置」区多一个
> 「在侧边栏显示 Trae」勾选框，勾上之后 DSH 侧边栏出现一个 Trae 行，点开是
> **同一张卡片的整页版**。

### 变更

- **可选侧边栏面板**（`Config.sidebarPanel`，`src/index.ts` / `src/client/`）。
  - **默认关闭，理由不是保守而是知情**：侧边栏的全局行（`sidebar.panellist`）
    是宿主自己的页面，这一行占的是**所有已安装插件共用**的座位；而「插件」页
    本来就能看到同样的卡片。一行没人要求的导航会改变一个插件并不拥有的界面，
    所以它必须是用户点出来的，不是升级带上来的。
  - **注册与注销，而不是渲染成 null**：侧边栏的导航行是从**插槽条目元数据**
    生成的（`options.label` + `renderSlot(...)` 作图标），组件返回 `null`
    只会留下一个空白但仍可点击的按钮。所以开关驱动的是注册/注销本身：
    `panel-switch.ts` 里的模块级 store，`apply()` 订阅它并 reconcile。
  - **不需要刷新页面**：卡片在写入被读回确认之后才 `setSidebarPanelWanted()`，
    行随即出现或消失。页面开着时关掉，中心栏由宿主的 `layout` 自动回到会话
    （`retainMainPanels` 会丢弃已不存在的 `main` key）。
  - **开机时以宿主答案为准**：开关的种子取自状态文档上的 `sidebarPanelEnabled`，
    而不是设置镜像——这个命名空间的浏览器镜像是**已知会在受影响的 0.1.7 部署上
    过期**的，在这里过期的 `false` 意味着「行永远不出现」，且没有任何后续事件会
    纠正它（镜像报的是命名空间边，不是值变化）。
  - **整页版复用同一份 body**：`TraeUsageCard` 新增 `surface: 'page'` 与
    `backToConversation`，两处渲染的是同一棵组件树（地区页签、分栏、轮询、
    草稿、账号池日志），只有外层卡片框换成页面标题栏——复制一份组件树就是复制
    一处将来会漂移的代码。返回按钮走宿主 `layout.selectPanel(null)`，宿主没有
    这个服务时**不画**，而不是画一个点不动的。
  - **新增文案 4 条**（`nav.panel` / `row.pageBack` / `row.sidebarPanelLabel` /
    `row.sidebarPanelHint`），中英各一份。
- **配图**：新增 `docs/assets/dsh-connect-trae-sidebar-page.png`（整页版真实渲染，
  由 `tools/page-shot.tsx` 生成、headless Chrome 实测），中英 README 各挂一张。
- **测试**：新增 `tests/sidebar-panel-optin.spec.tsx`（17 条）钉住四件事——
  默认关闭（schema 与两个读取点）、关闭时不注册任何行/页、开关能来回切而不刷新、
  卡片与宿主状态文档两侧都落实；`tests/client-activation.spec.tsx` 增加一条用
  **真实 `apply()`** 驱动 store 并观察插槽注册表（含注销）的用例——为此把该文件
  里的 `Slots` 替身改成**忠实返回 disposer**（替身若只 push，会让「关掉之后」
  和「从未注册」无法区分，而这正是这个开关要区分的东西）；`tests/web-status.spec.ts`
  增加「两个形状都带这个字段，且只有显式 true 才算开」的用例。

## 4.6.12 (2026-10-31)

> **4.6.11 的上下文窗口守卫补上了第二条出口。** issue #72 指出：#70 把兜底做进了
> `toPiModel`（适配器出口），但 `registerModelDiscovery` 回调——模型发现走向 DSH 的
> 另一条出口——仍把 `contextWindow` 原样透出，而宿主对发现行**不做任何校验**。一条
> 畸形的目录行因此能绕过 #70。

### 变更

- **发现回调永远发出正整数窗口**（issue #72 的主点，`src/index.ts`）。
  - **问题**：宿主 `discoverModels()` 只按 id 去重，`contextWindow`/`maxTokens`
    原样透传；模型管理界面把发现行**逐字**采纳进 `models` 配置项，而那一项的 schema
    要求 `step(1).min(1)`。所以原样透出意味着两件事之一：畸形值被带进下游，或者
    （目录省略窗口时）行以「无窗口」抵达 DSH——正是 #70 的故障形态，只是绕开了
    适配器。症状同为一条坏行 ⇒ `INVALID_MODEL_CONTEXT` ⇒ 整个区域离线。
  - **改法**：回调改为永远发出 `contextWindow: servedContextWindow(model)`——
    与适配器出口同一条规则、同一个兜底值（200 000）。两条「字段缺失即不发」的
    分支合并成一条恒发字段，两个出口对同一行给出的值因此不可能分叉。
- **目录层把「在场但畸形」归一化（三处），「省略」依旧合法**（issue #72 的后半 +
  评审判断，`src/catalog.ts`）。
  - `mergeTraeModelSources` 的目录分支、`mergeTraeModelSources` 的 wire 提升分支、
    `discoveredCatalog` 各加一条 `servedContextWindow` 归一化：窗口缺失仍按缺失
    上报（`tests/catalog.spec.ts` 里钉住这条既有契约的用例保持绿），但**在场**的
    值必须是正整数，否则换成兜底。
  - **为什么目录层也值得补**：上游解析门 `finitePositive` 只查 `isFinite && > 0`，
    所以 `200000.5` 能活着走完解析；一个分数窗口若跟着目录行存进 `lastCatalog`，
    会让**整次设置写入**被 schema 拒绝（`modelConfig` 的 `step(1).min(1)`）。
    归一化留在生产侧，坏值就永远进不了持久化。
  - **评审修正**：报告者建议 wire 提升分支不打守卫，理由是其上游
    （`get_detail_param`）「结构上产不出畸形值」。核对该分支的取值链
    `contextWindow = prompt_max_tokens ?? context_window_tokens.dev`——两个来源
    都出自 `finitePositive`，分数值（如 `300000.5`）**能**从那里活着到达。
    故本次三个出口一起补；`FALLBACK_CONTEXT_WINDOW` 与 `servedContextWindow`
    自 `src/adapter.ts` 移入 `src/catalog.ts` 导出（无循环依赖），两处出口共用。
  - **`maxTokens` 有意不动**：宿主对发现行的 `maxTokens` 同样不校验，但它的
    校验发生在 `normalizeModelInfo`（`INVALID_MODEL_MAX_TOKENS`，适配器路径，
    #70 已覆盖）；目录行里 `maxTokens` 畸形只影响「最大输出」展示，没有
    `INVALID_*` 硬失败面。与 #70 的口径保持一致：本补丁只管上下文窗口。
  - **未采纳（留待单独评估）**：把 `finitePositive` 收紧为 `finitePositiveInteger`
    ——报告者自己标注的行为变更，会同时改变目录解析与 wire 解析的入站语义，
    不适合作为一个守卫补丁的顺车。

### 测试

- 新增 **6** 例（1240 总例，较 4.6.11 净增 6）：
  - **真实路径**（`tests/discovery-context-window.spec.ts`，5 例）：与
    `tests/settings-integration.spec.ts` 同款宿主挂具（`LlmRuntime` +
    0.1.7 形状的内存 settings + 临时 DSH_HOME + 临时 storage.json 凭据，含
    `readTraeIdentity` 要求的 `telemetry.*` 身份字段），`vi.stubGlobal('fetch')`
    桩出目录 / wire 花名册 / IDE 花名册三个端点，走
    `ctx.llm.discoverModels(TRAE_SETTINGS_NS, { provider: 'trae' })` 断言宿主
    **读回**的行：分数目录行 → 兜底、省略窗口行 → **显式**兜底（`Object.hasOwn`
    钉住「恒发字段」）、正常 168 000 原样保留（兜底是背板不是钳位）、wire 提升
    行的分数 `prompt_max_tokens` → 兜底、以及一条「所有行都是正整数」的全量扫描。
  - **目录单元**（`tests/catalog.spec.ts`，1 例，覆盖
    分数/0/负数/NaN × 三处出口 + 正常值不动）。
- **变异验证**：把发现回调改回原样透出 → 真实路径 5 例中 2 例转红（全量扫描、
  省略窗口）；把 `src/catalog.ts` 三处守卫改回原样 → 目录单元例转红。恢复守卫后
  全绿。
- 全仓 **1240** 例通过（97 文件），双 tsconfig 类型检查通过。

## 4.6.11 (2026-10-30)

> **英文界面下的「最近刷新」不再显示成中文式的时间。** issue #71 里顺带提到的那点：
> `formatClock` 把 locale 硬编码成 `'zh-CN'`，所以英文界面印的是 `23:59` 而不是
> `11:59 PM`。

### 变更

- **`formatClock` 不再硬编码 locale**（issue #71 的第 1 节「顺带一提」）。
  - **问题**：`formatClock` 写死 `'zh-CN'`，于是英文界面按中文习惯排 24 小时制，
    显示 `23:59` 而不是 `11:59 PM`。同一文件里的 `formatDateTime` 用的是
    `undefined`（跟随读者语言）——两个函数对「按谁的格式」各说各话。
  - **改法**：`toLocaleTimeString('zh-CN', …)` → `toLocaleTimeString(undefined, …)`，
    与 `formatDateTime` 对齐。
  - **影响面**：`formatClock` 现在只剩一个调用点——`composer.lastRefresh`
   （「最近刷新」）。到期时刻早已改用 `formatDateTime`（4.6.7），所以本次**不影响**
    到期提示的渲染。
  - **姊妹插件暂未同步**：`dsh-connect-workbuddy` 与 `@dmh2002/dsh-connect-qoder`
    各自的 `formatClock` 里也有同样的硬编码（`ComposerCredits.tsx`），但它们不在
    issue #71 的范围内，故本次**只改 trae**。三家的差异见下。

### 测试

- 新增 **2** 例（1234 总例，较 4.6.10 净增 2）：
  - **源码级**：`formatClock` 不得再出现硬编码的 locale。这一条不依赖测试环境的
    locale——行为级断言在 zh-CN 环境下会因两种写法结果相同而失效，源码级不会。
  - **行为级**：渲染出的「最近刷新」戳必须等于**读者 locale** 对该时刻的写法。
    `composer.lastRefresh` 是「最近一次刷新的时刻」（即当前时间），所以期望值取
    渲染前后两个瞬间，容许跨过一分钟边界。
- **变异验证**：把 locale 改回 `'zh-CN'`，两条用例**同时**转红（源码级点名
  「still pins a locale」，行为级报出实际渲染值 `19:31` 与期望的 `07:31 PM`）。
- 全仓 **1234** 例通过（96 文件），双 tsconfig 类型检查通过。

## 4.6.10 (2026-10-30)

> **到期提示加了一档「3 天内」。** 一个两天后过期的套餐，之前显示的是「7 天内过期」
> ——话没错，但粗了三倍，而这句通知唯一的职责就是告诉你**还剩多久**。上游一直有
> `within3d` 这个桶，插件却没用它。

### 变更

- **到期提示新增「3 天内」一档**（issue #71 的第三条建议）。
  - **动机**：档位只有 24 小时和 7 天两档，而上游的桶是三个。两天后到期的积分
    落进 7 天桶，于是被报成「7 天内过期」——真话，但粗了三倍。要么现在用掉这个
    桶，要么永远让「还剩多久」这件事只能精确到 24 小时或 7 天这种量级。
  - **口径：累积，每档报自己那个桶。** 上游的三个桶是**嵌套且累积**的
    （`within24h` ⊆ `within3d` ⊆ `within7d`），所以每一档报的
    「N 天内过期的总额」单独看都是真的；而且**同一时刻只显示一档**，读者永远
    不需要把两个数字相加。
  - **为什么不报排他金额**：曾考虑让 3 天档只报「1~3 天那一段」的金额，好处是
    各档互不重叠、可相加。但那会与现有两档的语义**不一致**（7 天档报的一直是
    `within7d.total` 这种累积额），而且平白多出一个数据字段和一处「档位顺序 +
    档位口径」要同时维护的地方。累积口径下每句话单独成立，更简单也更不容易错。
  - **数据层零改动**：`within3d` 桶本来就在上游摘要里算好了，本次只是把它接进
    阶梯。`src/web-status.ts` 的取数逻辑一行未动。
  - **文案**：新增 `row.expiryWarningDays`（中英各一条）。
    「24 小时内」「3 天内」「7 天内」三档读起来是同一套量词，不引入新的说法。
  - **语气**：新增 `dsm-trae-expiry-days`，视觉上**介于另外两档之间**——保留警示
    边框（三天内到期不该被一眼扫过去），但不要警示底色（三天的量级不是 24 小时
    那种急事）。于是四档从急到缓是：soon（警示底色）→ days（警示边框）→
    week（普通）→ lapsed（更淡）。

### 顺带修掉的两处结构性隐患

**一、卡片与面板现在共用同一个阶梯**（新增 `src/client/expiry-ladder.ts`）。

两处渲染的是**同一批 locale key**（`row.expiryWarning*`、`row.expiryEarliest`）、
同一份上游桶，却各自写了一套档位判断。这正是 4.6.7 那个 bug 的根源——那张卡上
写 `2026/10/31 23:59`、面板写 `23:59`，**差了一整天**，而当时没有一个测试
失败。现在档位由一个模块选出（`expiryNotice`），两处都调用它，并且新增一条
测试**从源码层面**钉住这件事：两个界面都不得直接读 `expiry.within24h` /
`within3d` / `within7d` / `expired`，必须走共享阶梯。变异验证：让卡片私自读一个
桶，该用例立刻红并点名是哪个界面读的哪个桶。

**二、卡片的样式表缺一条守卫**。

面板侧有「面板渲染的每个 class 都得有规则」的守卫（`composer-styles.spec.tsx`），
卡片侧**没有**对应的——而卡片渲染的是同一批 `dsm-trae-expiry-*` class，规则却在
另一个常量 `TRAE_CARD_CSS` 里。实测：删掉卡片的 `dsm-trae-expiry-days` 规则，
全仓测试依然全绿。现补一条守卫覆盖卡片的四个语气 class 与两条共享规则。

### 测试

- 新增 **8** 例（1232 总例，较 4.6.9 净增 8）：
  - 24 小时 / 3 天 / 7 天三档各自被选中，且报的是**自己那个桶**的金额与份数
    （不是更宽的桶的数字）；
  - 3 天档的「最早到期」报的是该档自己的时刻；
  - 卡片与面板共用阶梯的**源码级**守卫；
  - 卡片样式表覆盖四个语气 class 的守卫。
- **变异验证**（每一项都确认会转红）：
  - 删掉 3 天档的分支 → 档位测试红；
  - 让卡片私自读一个桶 → 一致性守卫红并点名；
  - 删掉面板侧的 `dsm-trae-expiry-days` 规则 → 面板样式守卫红；
  - 删掉卡片侧的同一条规则 → 新增的卡片样式守卫红。
- 全仓 **1232** 例通过（96 文件），双 tsconfig 类型检查通过。

## 4.6.9 (2026-10-30)

> **三家插件的积分读数现已统一在 `conversation.input.right`（模型选择器左边）。**
> 4.6.8 只迁了 trae 一家，另两家当时仍在左侧——现在 workbuddy 5.15.1 与
> qoder 1.16.2 已同步，**位置分叉的中间状态结束**。

### 文档

- **更正 4.6.8 里那句已过时的说明**：4.6.8 发布时写的是「本版只改 trae 一家……
  另两家仍在左侧。这是已知且有意的中间状态；同步改动待单独发布」。现在同步
  已完成，那句「分叉」不再成立。
- **为什么不直接改 4.6.8 的 CHANGELOG**：`CHANGELOG.md` 是随包文件，已发布的
  tag 是不可变的历史锚点；改它会让 `verify:release` 对 v4.6.8 正确地报「tag
  之后改动了发布内容」。更正随新版本发布，这是本仓库既有的做法。

### 同步结果

| 插件 | 版本 | 座位 |
| --- | --- | --- |
| `dsh-connect-trae` | 4.6.8 | `conversation.input.right` |
| `dsh-connect-workbuddy` | 5.15.1 | `conversation.input.right` |
| `@dmh2002/dsh-connect-qoder` | 1.16.2 | `conversation.input.right` |

- 三个发布包内的 `lib/client.js` 均已核对：`conversation.input.right` 出现，
  `conversation.input.left` 零出现。
- 两个姊妹仓库各自补了一条**真正的座位断言**（此前都没有）：
  workbuddy 补的是「`inject()` 的座位名与 `register({ name })` 必须相等」
  （只改后者时原守卫全绿，而 `name` 才是注册表实际索引的字段）；
  qoder 补的是「`input.right#…` 在册，且 `input.left#` 前缀不存在」
  （此前该文件完全没有座位断言）。

### 测试

- 本版仅更正文档，**插件代码零改动**。
- 全仓 **1224** 例通过（96 文件），双 tsconfig 类型检查通过。

## 4.6.8 (2026-10-30)

> **积分读数从「权限切换器旁边」挪到「模型选择器左边」。** 两者原本相隔 8px 且都是
> 可点元素——想去点「完全权限」，结果点到读数、弹出积分浮层。读数不是操作按钮，
> 紧贴操作按钮只会制造误触。宿主的 `conversation.input.right` 正是渲染在模型选择器
> 之前的座位，迁过去即可，宿主无需改动。

### 变更

- **积分读数改挂 `conversation.input.right`**（#71 第二条建议）。
  - **动机**：`conversation.input.left` 渲染在 `div.tools` 的**最末尾**，紧挨
    `div.modes` 里的权限选择器，间距只有 8px。两个都是可点元素，误触后弹出的是
    积分浮层——一个纯读数被当成了操作目标。
  - **新位置**：宿主把 `conversation.input.right` 渲染在 `div.trailing` 的
    `standardControls` 内、`conversation.input.model`（模型选择器）**之前**，
    引用 `dsh-client-ui-conversation` 的 `InputBar` 结构：
    `standardControls: [ renderSlot("conversation.input.right"), renderSlot("conversation.input.model") ]`。
    迁过去后与权限选择器之间隔开整段空白。
  - **宿主不需要改**：`conversation.input.right` 早已是 `kind: list` / `scope: session`
    的现成座位。
  - **老 profile 无需迁移**：`creditPosition` 的两个取值（`composer` / `stats`）、
    设置名、`order: 4` 全部不变。`composer` 的含义是「带模型选择器的那一行」，
    而 `input.right` 渲染的正是那一行——所以已保存的设置照旧生效。
  - **「输入框下方」那一档不受影响**：`stats` 仍挂 `conversation.composer.dock`，
    未改动。
  - **文案不改（重要，且与 issue 的建议相反）**：设置里的 `row.creditPositionComposer`
    值是「输入框工具栏」，hint 写的是「与模型选择同一行」——描述的是**整行**，
    不是行内某个位置。迁移后读数仍在「与模型选择同一行」，文案依然准确。
    这一条是核对原文后确认的，不是想当然。

### 说明：本版只改 trae 一家

`dsh-connect-workbuddy` 与 `dsh-connect-qoder` 目前仍注册在
`conversation.input.left`。三家同步是 issue #71 的第三条建议，但本版刻意只做
trae 一家，原因：

- 先在单仓验证视觉效果与挤占情况，回退成本最低（一家的包 vs 三家的包）；
- 那两个仓库当时工作树不干净（workbuddy 有未提交改动、qoder 有 `.tmp-restore/`），
  在其上改位置会让问题归因变难。

**因此本版发布后，同一台机器上三个插件的读数位置是分叉的**——trae 在右侧，
另两家仍在左侧。这是已知且有意的中间状态；同步改动待单独发布。

### 测试

- `tests/client-activation.spec.tsx` 的座位名单断言与座位过滤条件同步改为
  `conversation.input.right`。
- **变异验证**：把注册改回 `conversation.input.left`，该用例立刻转红
  （完整名单 `toEqual` 不等），证明守卫真的锁住了座位。
- 全仓 **1224** 例通过（96 文件），双 tsconfig 类型检查通过。
- 实测：构建后宿主进程存活（无 `DEVELOPMENT.md` 记录的渲染进程崩溃），
  `lib/client.js` 中只剩一处座位注册且指向 `conversation.input.right`。

## 4.6.7 (2026-10-30)

> **「最早到期：23:59」是明天晚上，不是今晚。** 输入框积分面板用一个只输出时分的
> 格式化函数渲染「未来某天」的到期时刻，于是 36 小时后的到期被显示成今晚——整整差一天，
> 而这句文案的全部价值就在「还剩多久」。同一个插件里，同一句文案在卡片中用另一套格式化，
> 渲染出的是带日期的正确结果。

### 修复

- **积分面板的「最早到期」补上日期**（#71，报告人
  [@ManYue259](https://github.com/ManYue259)）。
  - **现象**：国内版输入框积分面板显示
    `有 164 积分将在 7 天内过期（1 个套餐）` / `最早到期：23:59`，读起来是「今晚 23:59」。
    实际那一包是 **明天** 23:59 到期（取样时刻 2026-10-30 11:26 +08:00，
    `earliestExpiresAtMs = 1793462399000` → `2026-10-31 23:59:59`，距取样 36.6 小时）。
  - **根因**：`ComposerPoints.tsx` 用 `formatClock` 渲染到期时刻，而 `formatClock` 只为
    **同一天内**的时刻而写（`composer.lastRefresh` 也在用它，那个用途是对的）。它被顺手
    复用到「未来某天」的到期上，于是丢掉日期这一半。更糟的是它把 locale 硬编码成
    `'zh-CN'`，英文界面下仍按中文习惯排。
  - **修法**：该处改用 `display.ts` 早已导出、卡片就在用的 `formatDateTime`（跟随读者
    locale，年月日时分）。`formatClock` 保留，但补上注释说明它只可用于同一天的即时时刻，
    并写明被误用过一次、造成什么后果。
  - **为什么这是缺陷而非取舍**：同一个 locale key `row.expiryEarliest` 在同一个插件里有
    两套渲染粒度——卡片 `TraeAccountPanel.tsx` 走 `formatDateTime`（`最早到期：2026/10/31 23:59`），
    面板走 `formatClock`（`最早到期：23:59`）。同一个 key 不该有两种含义。
  - **不变的部分**：文案 key 与全部文案原样不动；「最近刷新」仍是纯时分（它永远是当天）；
    卡片的渲染路径未改；`soonestExpiryOf` 的取值逻辑未改。

### 测试

- 新增 **2** 例 `tests/composer-points.spec.tsx`：
  - **到期行必须带日期**：用 issue 给出的真实样本，断言渲染文本包含 `formatDateTime` 的结果
    与一个四位年份，并且**不等于**旧代码产出的那个字符串。此前全仓对到期渲染**没有任何断言**
    （该文件 24 例中零命中），格式化走偏无人挡。
  - **同一行的「最近刷新」仍是纯时分**：防止修复越界，把 `lastRefresh` 也改成带日期而撑宽
    窄面板的底部。
- **变异验证**：把该处改回 `formatClock`，新增用例立刻转红（1 failed / 25 passed）。
- 全仓 **1224** 例通过（96 文件，较 4.6.6 净增 2 例，已用 `git stash` 基线对拍确认），
  双 tsconfig 类型检查通过，构建通过。

### 说明

- 本版**不含** issue #71 的另外两条位置建议（积分读数从 `conversation.input.left` 挪到
  `conversation.input.right`、以及三姊妹插件同步），那是视觉/交互口径变更而非缺陷，
  待单独决策后处理。
- issue 提到的 `within3d` 桶未参与 `soonestExpiryOf`／文案阶梯一事，经核对**结论正确**
  （`within7d ⊇ within3d`，且 24h 桶为空时两桶取到同一个最小 `earliestExpiresAtMs`），
  但「2 天后到期显示 7 天内」属产品口径，留待单独 issue。

## 4.6.6 (2026-10-30)

> **对齐宿主 DSH 0.2.1-rc.5（经停 rc.4）：纯版本推进，插件代码零改动。**
> 两版之间 13 个提交里约 240 个文件只是各包 `package.json` 的版本号行，有实质代码的
> 只有四处——而四处都不落在本插件消费的面上。插件消费的 13 个宿主包在
> rc.3→rc.5 之间**逐字节相同**。

### 变更

- **对齐宿主 DSH 0.2.1-rc.5**：13 个 `@deepseek-ai/dsh-*` devDependency 从 `0.2.1-rc.3`
  推进到 `0.2.1-rc.5`。`cordis`（`4.0.5`）/ `schemastery`（`3.18.5`）/ `pi-ai`（仍 `1.1.0`）
  均未变——宿主 `app.asar` 实测随包的 pi-ai 仍是 `1.1.0`，3.4.2 起的双向适配结论原样成立。
- **peer 范围无需改动**：`0.2.1-rc.4` / `0.2.1-rc.5` 对 `>=0.1.7-rc.1 <0.3.0-0` 已判通过。

### 已核对确认无变化

- 逐字节比对 npm 上 `0.2.1-rc.3` 与 `0.2.1-rc.5` 两版的全量文件树（`lib/**.js` 汇总哈希，
  忽略 `package.json` 的版本号行）：插件消费的 13 个包——`dsh-llm`、`dsh-llm-pi-ai`、
  `dsh-settings`、`dsh-host-webserver`、`dsh-atomic-write`、`dsh-home-paths`、`dsh-attachment`、
  `dsh-client-ui-renderer`、`dsh-client-ui-settings`、`dsh-client-ui-settings-plugins`、
  `dsh-client-ui-slots`、`dsh-client-locale`、`dsh-client-ui-primitives`——**全部逐字节相同**。
  （rc.3 时唯一有代码变化的是 `dsh-client-ui-primitives`；本版它停住了。）
- 本插件注册的 5 个槽位（`plugins.bundle.config`、`plugins.row.config`、
  `conversation.input.left`、`conversation.composer.dock`、`conversation.input.model.label`）
  在 rc.5 中**仍然存在且契约未变**。
- 浏览器外壳的 `staticModules` 白名单（`dsh-web-frontend` 的 `index-*.js`）在 rc.3 与 rc.5
  之间**文件哈希相同**；本插件 bundle 实际 `require` 的 `react` / `react-dom` /
  `react/jsx-runtime` 全部在表内。

### rc.4 的两处行为变化为什么不击中本插件

- **`conversation.chat.reasoning.body` 新增 `rawText`，`text` 改为显示用文本**（会剥掉
  `<signature>…</signature>` 前缀），上游专门发了升级指南。本插件全仓不注册、不消费任何
  `conversation.chat.*` 槽位（`grep -rn "conversation.chat" src tests` 零命中），也不包装
  reasoning 渲染。
- **把目录加载的诊断从 stdout 改到 stderr**（理由是「ACP 保留 stdout」）。本插件宿主侧
  从不用 stdout：`grep` `console.log|info|debug` 与 `process.stdout` 在 `src` 与
  `lib/index.js` 中均零命中，诊断走卡片自己的诊断面板（`raw-diagnostic.ts`）。这条修复
  对本插件是**已满足的前提**，不是需要跟随的范式。

### 测试

- `tests/dsh-peer-range.spec.ts` 的 `MUST_ADMIT` 补入 `0.2.1-rc.4` / `0.2.1-rc.5`——
  保持「当前正在使用的宿主版本必须在放行清单里」这条不变量。
- 双 tsconfig 类型检查通过，全仓 **1222** 例测试全绿（96 文件），`tsdown` 构建通过；
  重建后 `lib/client.js` 的 `require` 仍只有 react / react-dom / react/jsx-runtime，
  宿主进程存活（无渲染进程崩溃）。

### 文档

- 新增 `docs/DSH_0.2.1_RC1_SYNC.md` 第十一节：`0.2.1-rc.5` 复核记录（取证、上游改动、
  契约面、槽位核对、外壳共享模块表、peer 门禁）。
- `README.md` / `README.en.md` 的宿主版本结论推进到 `0.2.1-rc.5`，并新增
  「`0.2.1-rc.5` 同步结论」小节。

## 4.6.5 (2026-10-30)

> **一条没带上下文窗口的目录行，会让整个 `trae` 区域不可用。** 失效的不是
> 那条模型，而是**整条路由**——DSH 逐模型校验，且校验失败是 provider 级的。
> 插件早就写好了 `FALLBACK_CONTEXT_WINDOW` 作为「最后防线」，但它被赋给了一个
> 本插件**从不会走**的字段，于是从未生效过。这一版把回退落到模型行本身。

### 修复

- **一条没带上下文窗口的目录行不再拖垮整个区域**（#70，贡献者
  [@beibing173](https://github.com/beibing173)）。
  - **现象**：模型选择器里 `trae` 整个区域加载失败，报
    `adapter returned invalid context metadata for provider "trae" model "doubao_1.8"`。
    失败粒度是 **provider 级**，不是单模型级。
  - **根因**：`FALLBACK_CONTEXT_WINDOW` 只被赋给 profile 的
    `defaultContextWindow`，而那个字段由**内核自己的目录解析步骤**读取——本插件
    从不走那条路径。它用 `createProvider({ models })` 手工装配 pi-ai provider，
    `Models.getModel()` 直接返回 `toPiModel` 产出的原始行，**不做任何补默认值**；
    而 `toPiModel` 在 `contextWindow === undefined` 时**省略**该字段。于是
    `PiAiAdapter.modelInfo()` 解析出 `context: { contextWindow: undefined }`，
    DSH 拒绝，且拒绝的是整条路由。常量写了，没有生效点。
  - **修法**：把回退**落到行本身**。新增 `servedContextWindow()`，`toPiModel`
    现在**总是**输出 `contextWindow`：行自己的正整数窗口原样保留，其余一切
    （缺失、`NaN`、`0`、负数、小数）回退到 `FALLBACK_CONTEXT_WINDOW`——因为
    DSH 只接受正整数。profile 上的 `defaultContextWindow` 保留（内核路径仍会读），
    但注释改成与事实一致：真正的保证在 `toPiModel`，那只是保险带。
  - **为什么小数也要回退**：目录解析器的 `finitePositive` 只校验 `isFinite` 与
    `> 0`，所以上游若发布 `context_window_tokens.dev = 200000.5`，它会原样进到
    适配器；DSH 对非整数的拒绝与缺失完全相同。这条此前没有任何用例锁住。
  - **测试**：`tests/context-window-fallback.spec.ts` 走宿主的真实路径
    （`adapter.current()` → `profiles` → `models.getModel()`，以及
    `adapter.resolveModel()`），覆盖未定尺寸行、混合目录逐行可解析、行自带窗口
    不被覆盖，以及小数/零/负数/NaN 四种畸形窗口一律回退。
    **变异验证**：把 `toPiModel` 的改动回退，8 例中 7 例转红。
  - **不变的部分**：不改变任何已有窗口的行；不改变名称、reasoning、图像能力、
    计费倍率等元数据；兜底目录本身仍然每行手写真实窗口（`tests/catalog.spec.ts`
    继续锁这个不变量）。本修复只是让「万一漏了一条」退化成一条保守尺寸的模型，
    而不是死掉一个区域。

## 4.6.4 (2026-10-28)

> **缓存命中恒为 0% 不是插件丢了数字，是上游没有分配缓存池。** Trae 的
> `metadata` 事件里 `prompt_cache_pool_record` 非空才代表这次请求挂了前缀
> 缓存池；实测 CN/AI 双区、4 个账号、7 个模型、4 种 function，该字段
> **100% 为 `null`**。没有池，`cache_read_input_tokens` 只能是 0 —— 0% 是
> 正确读数。本版把这个事实变成可观测的，用户不必再怀疑插件吞了数据。

### 修复

- **上游的缓存池事实与管线名不再被丢弃**（#67）。
  - **现象**：无论简单还是复杂提问，缓存命中恒为 0%，十个会话一致；
    同时 tps 在 60–80 之间浮动。
  - **根因**：不是插件。issue #10 的转发修复仍在（`lib/index.js` 含
    `cached_tokens`，同版本下 `workbuddy`/`dsh-opencode-go` 命中显示正常），
    是上游 `llm_utils_chat` 改由 `llm_raw_chat_v2` 管线、火山方舟 `ep-…`
    端点承载后，不再为这些请求分配前缀缓存池。当初产出 5248/9216 的
    `scripts/probe-cache-convention.mjs` 原样重跑，现在三轮全是 0。
  - **修法**：`sse.ts` 新增 `diagnostic` 事件类型，解码 `metadata`
    （`prompt_cache_pool_record`）与 `timing_cost`（`name` 管线名、
    `provider_model_name`）；`solo-bridge.ts` 通过可选 `log` 上报
    `promptCachePoolRecord` / `pipeline` / `providerModelName`；
    `index.ts` 四个 `TraeSoloBridge` 构造点接入 `ctx.logger.warn`。
    诊断事件不进答案文本、不改 usage 映射，**对外行为不变**。
  - **为什么区分 `null` 与「字段不存在」**：`null` 是上游明确表示「没挂池」，
    字段缺失只是没这条信息；两者混为一谈就又回到「看不出是谁的问题」。

### 修复（顺带守住一个回归）

- **`metadata` 不能被 peek 当成「上游已应答」**。它现在是被认识的事件类型，
  若据此停止 peek，紧跟其后的拒绝（如 `1005` 未订阅）会退化成截断的 200 流
  —— 正是 issue #19 的故障形态。`openTraeSource` 显式把 `diagnostic` 排除在
  「已应答」之外。

### 测试

- `tests/sse.spec.ts`：`metadata` / `timing_cost` 解码为 `diagnostic`，
  保留 `prompt_cache_pool_record: null`，且区分字段缺失。
- `tests/solo-bridge.spec.ts`：诊断事实上报（含 `null` 原样保留、事件不泄漏进
  答案）；`metadata` 之后紧跟的 `1005` 仍转成 402 `hard_credit`。

### 说明

- 诊断细节与完整证据链见 `docs/ISSUE67_DIAGNOSIS.md`（不随 npm 包发布）。
- 上游若开始分配缓存池，`cached_tokens` 会自动恢复显示，插件侧无需再改。

## 4.6.3 (2026-10-27)

> **国际版美国区账号不会再被当成新加坡区。** 它的凭据明明写着
> `host = https://grow-normal.traeapi.us`、`userRegion = "US"`，插件却因为
> 「不认识 US」回落到 edition 标签（`sg → ai`），把 US token 发去 `*.trae.ai`
> ——那边只会回 401；刷新模型拿到的 401 又被路由包成 500。用户看到的是
> 「拉模型失败，请重新登录」，而重登拿到的还是同一份 US 凭据，于是无限循环。

### 修复

- **美国区成为显式区域，不再静默回退成新加坡区**（#66）。
  - **现象**：`pay_status` 401；「刷新模型」500
    `{"error":"SOLO remote models returned HTTP 401"}`；宿主日志
    `live ai model directory unavailable; serving the configured catalog`。
  - **根因**：`regionOfUserRegion` 只认 CN/SG、`regionOfHost` 只认
    `.trae.ai`/`.trae.cn`，两级都落空后由 `regionOfEdition("sg")` 决定——
    US 被判定为 `ai`。而 `REGION_GATEWAYS` 只有 cn/ai 两个键，于是「查不到」
    变成了「拿另一个区的网关」。
  - **修法**：新增 `TraeServiceRegion = 'cn' | 'ai' | 'us'`；`TraeRegion`
    （存储/路由桶）仍是 `cn | ai`。`assertSupportedRegion()` 是唯一从区域
    身份进到路由桶的入口，US 在**选择网关之前**抛
    `TraeUnsupportedRegionError`。所有读网关的客户端（用量、SOLO wire、远程
    目录、Raw Chat、IDE 名册）都走这一道，注入 `baseUrl` 的测试/诊断路径也
    不例外。
  - **为什么不是一行 `us → ai` 映射**：`ai` 的网关/目录/chat 契约都是按新加坡
    实测出来的，而报告里的 US 实测恰好相反（远程目录 404、`llm_utils_chat`
    403 `40006`、`create_agent_task` 的 config 绑定未知）。映射过去只是换一种
    方式发错请求。**美国区本身仍未接入**，本版只保证它不再被误路由。

- **上游 401/403 不再被包成 500**（#66）。
  - 新增 `src/failure.ts`：`TraeHttpError` 携带上游状态，`httpFailureOf()` 把
    401/403 映射为原状态 + `code: authentication`，本地「区域不支持」映射为
    501 + `code: unsupported-region`，真正没有状态可言的失败仍 500。状态、
    额度、账号表、模型刷新、模型测速、签到与账号池签到/测速这些路由全部改用
    它。
  - 卡片改为显示**服务端原文**（账号刷新、模型刷新、状态读取），不再只打印
    `HTTP 401`——「网关拒绝了你」和「插件坏了」从此可以分辨。

- **US 凭据不可选中、不计费，但会被点名**（#66）。
  - `readAll()` 过滤掉本版本不服务的区域（作用域与无作用域 store 都过滤），
    因此它不会被 refresh、不会进账号表、不会发出任何请求；
    `unsupportedCredentials()` 单独把它读出来给卡片点名。
  - 未登录态显示「美国区（US）暂不支持」并列出账号名，写明请求不会发往新加坡
    网关、重新登录没有变化；诊断面板多一行「未支持的区域」。
  - `resolve()` 在「只有 US 凭据」时抛明确错误，而不是笼统的
    `no signed-in account found`；导入的区域门控同步把 `us` 当外区跳过。

### 测试

- `tests/issue66-us-region.spec.ts`（23 例）：US 的三条解析路径（claim / host /
  完整凭据）都得到 `us` 而不是 `ai`；`payStatus` / 远程目录 / wire 名册 /
  Raw Chat / chat 面对 US 凭据**零 `fetch` 调用**（含注入 `baseUrl` 的两例）；
  作用域与无作用域 store 都不解析它、但都能点名；401/403/404/US/普通异常的
  状态映射；模型刷新路由逐条断言 401、501、500；状态文档携带通告且不重复英文
  异常文本。
- `tests/issue66-card-us-notice.spec.tsx`（2 例）：未登录文档带
  `unsupportedRegion` 时卡片点名账号；失败请求显示服务端 `error` 原文而非
  `HTTP 401`。
- **变异验证**：去掉 `regionOfUserRegion` 的 US 分支 → 2 例转红；刷新路由的
  `failJson()` 改回 500 → 2 例转红；删掉 `readAll()` 的区域守卫 → 1 例转红。
- 全量 **95 files / 1211 tests** 通过（原 93 / 1186 + 新增 2 files / 25 例）。

### 说明

- **没有对 US 网关发过真机请求**：开发机没有美国区凭据。结论来自报告人给出的
  实测对照（同一 token 打 US 200、打 SG 401）与代码路径；测试断言的是「不会
  发出请求」，不是模拟 US 响应。
- 美国区的目录与 chat 仍待接入：目录需要 `get_detail_param` 的 `function`
  单数 + `agent_type: null` 形态，chat 需要一次 IDE 侧的 `/api/agent/*`
  实抓。拿到报文后即可按现有 `REGION_GATEWAYS` 的形状补齐。
- 诊断与取舍全文见仓库内 `docs/ISSUE66_DIAGNOSIS.md`（该文档不随包发布）。

## 4.6.2 (2026-10-27)

> **从插件市场装完，重启后插件不会再消失。** 安装其实失败了，但失败发生在
> 「已提升到 live」之后的一行——用户看到的是「装好了」，下一次启动才发现插件没了。

### 修复

- **`@earendil-works/pi-ai` 改标为可选 peer，安装不再被 generation 校验拦下**（#65）。
  - **现象**：从 DSH 插件市场安装后，日志先报
    `generation-install: promoted to dsh-connect-trae+4.6.1+…`，紧接着报
    `generation-install: generation peer validation failed: @earendil-works/pi-ai
    does not resolve from the generation or installation closure`。这次安装因此
    `exit=1`、**不登记进持久化清单**（`.generations/desired.json`、
    `desktop-workbenches/market-installs.json`）；DSH 下次启动按清单重建
    `.generations/live`，未登记的 generation 被清掉（`logs/harness.log`:
    `swept 3 unreferenced plugin generation(s)`）——表现为「装完没问题，重启后消失」，
    重装必然复现。
  - **根因不是 pi-ai 特殊，而是宿主核心包的判定方式是包名前缀。** 插件市场
    （`dshmarket` 的 `corePackageNames()`）从 DSH 安装目录的 `node_modules` 反推核心包集合，
    规则是 `/^(?:dsh|cordis)/` 匹配于 `@deepseek-ai/` 之下；命中者的 peer 允许从**宿主锚点**
    解析，未命中者必须出现在插件自己的安装闭包里。`@earendil-works/pi-ai` 两个前缀都不匹配，
    而 DSH 只在运行时注入它，闭包里从来没有——于是必然失败。
  - **修法**：进 `peerDependenciesMeta` 标 `optional`（同作者的 `dsh-connect-workbuddy`
    早就是这个写法，本仓库是漏了，不是设计如此）。**peer 范围保留不动**
    （`>=0.85.1 <2.0.0`）：它编码的是适配器能吃哪几代 pi-ai（见 `src/pi-ai-runtime.ts`
    与 issue #27），与「装不装」是两件事，删范围会丢掉代际判据。
  - **为什么这次专门加测试**：修复是纯声明式的，构建期没有任何东西会察觉——`tsc` 只看到
    字符串；`devDependencies` 里有实体 pi-ai，本地每次测试都能解析成功；CI 照常绿。
    故障只在用户机器上、重启之后才出现。故新增 `tests/peer-optional.spec.ts`（6 例）
    直接读随包 manifest 断言该标记，并把规则推广为「任何不在 `@deepseek-ai/{dsh,cordis}`
    前缀下、却由宿主提供的 peer 都必须 optional」，避免下一个宿主依赖重开同一个洞。
  - 贡献者：[@674830790](https://github.com/674830790)（issue #65，附完整日志与因果链）。

### 测试

- `tests/peer-optional.spec.ts` 6 例：pi-ai 必须 `optional: true`；非核心前缀的宿主提供 peer
  一律 optional；`optional` 必须是字面量 `true`（`"yes"`/`1` 之类 npm 不认，改了看着像修好
  其实没修）；`peerDependenciesMeta` 不得出现未声明的 peer；pi-ai 仍须被 `devDependencies`
  钉住。**变异验证**：删掉 `peerDependenciesMeta` 后该文件 2 例转红，确认守卫不是恰好绿。
- 全量 **93 files / 1186 tests** 通过（原 1180 + 新增 6）。

### 说明

- 本次修复的判据来自插件市场的源码规则与同类插件的既有写法，**未在真机上复现那条
  generation 校验**（开发机为 0.2.1-rc.3、报告人用 rc.2，该校验器的报错串不在本机应用包内）。
  若 4.6.2 在报告人机器上仍复现，则说明该校验器不认 `optional` 标记而要求闭包里存在实体
  文件，届时应改走「把 pi-ai 移出 peer 名单、改为运行时软探测」。

## 4.6.1 (2026-10-26)

> **4.6.0 说「图片字节插件拿不到」，这一版把这句话纠正过来。** 那条按
> `?prompt=&image_size=` 再打一次 GET 的路确实不是取图、而是**又一次生成**，但
> 「uri → 字节」不是没有通道，只是请求体形态特殊。现在图片会被取回来、落成会话文件、
> 直接显示在聊天里。

### 修复

- **文生图把图片真的取回来了**。
  - **取图通道**：`POST /api/ide/v1/get_resource_url`，body 必须正是
    `{"uri_list":["<tos key>"]}`——`{uri}`/`{path}`/`{resource_uri}`/`{uris:[…]}`/
    `{resources:[…]}`/`{scene:'report',uri}` 以及 GET `?uri=` 统统只回 200 + 空
    `url_map`（不报错、也不给地址）。应答是
    `{"url_map":{"<key>":"<byteimg 签名 URL>"}}`，再直接 GET 那个签名地址（**不带任何
    Trae 头**，签名在 query 里）即得字节——实测 `image/jpeg`、1,155,578 字节、头
    `ffd8ffe0`。对已有 key 这一步**零成本**，不会重新生成。
  - **图片落成会话文件并直接显示**：`generate` 返回 `{url, credit?, bytes, mimeType}`，
    `execute` 把字节写进 `<session cwd>/trae-images/trae-YYYYMMDD-HHMMSS-<hex>.<ext>`
    （扩展名跟 mime 走），`output.schema` 恢复 `path` 并进 `required`，`render` 输出
    `![Trae 文生图](trae-images/…)`。DSH 的聊天按 session cwd 解析相对路径、再过宿主的
    `api/file` 鉴权路由取字节，所以图真的显示出来，不需要用户去 Trae 客户端翻历史。
  - **失败语义**：图已生成、积分已扣、但字节取不回来（`url_map` 里没有这个 key / CDN 非
    2xx / 0 字节 / 落盘失败）→ `IMAGE_UNAVAILABLE`，进 30 秒冷却，文案明说「积分已经扣了」
    并给出对象 key 供排障，要求模型**不要重试**。
  - 改图与文生视频仍然**不做**，也不留半截入口。
- **图片现在落在会话目录，不再落到宿主进程的 cwd**。
  - 用户在实际 web 会话里跑了一次：工具返回 `trae-images/trae-20261026-034146-1c0a91.jpg`，
    聊天里却显示「图片无法预览」。文件确实生成了（789,453 字节真 JPEG），但落在**启动 DSH
    的那个目录**里，而不是会话目录。
  - 根因：宿主的 `ToolExecution` 不带会话目录。`cwd` 字段 4.15.x 仍标 `Reserved`（不填），
    `agent.session.cwd` 这个字段不存在，`agent.session.header.cwd` 又只是**创建时**目录
    （`/cd` 之后就不对）。插件此前只能回退到 `process.cwd()`。
  - 现在照宿主自己的 `dsh-tool-*` 取法：`ctx.inject(['workingDirectory'])` 后调
    `workingDirectory.ensure(exec.agent, exec.signal)`（它读 session projection
    `workingDirectory`，即实时目录，并确认目录还在）。阶梯：宿主 service →
    `agent.session.header.cwd` → `process.cwd()`。`TraeImageToolDeps` 新增可选
    `directoryOf`，service 读取放在 `src/index.ts` 注入，`image-tool` 保持纯函数可单测。
- **取图那一跳的 HTTP 错误不再谎报成因**。
  - 此前它复用生图那套状态码映射，取图接口回 403 会报 `AUTH`（「上游拒绝了凭据」）、回
    429 会报 `RATE_LIMIT`——可这时图早已生成、积分早已扣掉，用户照这句话去重新登录，
    钱花了图还是拿不到。
  - 现在取图阶段（解析地址、下载字节）的 HTTP 失败一律归 `IMAGE_UNAVAILABLE`，文案保留
    状态码与上游原文、附上对象 key。冷却判据只看 code，`IMAGE_UNAVAILABLE` 仍在冷却集合里，
    不会因此变成可重试。
- **下载回来的东西必须是图片**。签名地址过期时 CDN 常拿 `200` 回一页 HTML，而
  `content-type` 可能仍写着 `image/jpeg`。现在按字节魔数判定
  （JPEG/PNG/GIF/WebP/BMP），认不出就如实报 `IMAGE_UNAVAILABLE`（带前 4 字节），
  不再落一个打不开的 `.jpg`。

### 变更

- **删掉已证明是「又一次生成」的配套代码**：`src/image-gen-trae.ts` 里的
  `traeImageFetchUrl()`、`computeTraeIdeSign()`、`traeImageSignFields()` 与
  `TRAE_IMAGE_SIGN_SALT` 全部移除（连同它们的测试）。取图跟 prompt 没有任何关系，
  留着只会诱导后人再打一次那条会再扣费的 GET。

### 测试

- `tests/image-tool-download.spec.ts` 5 例：stub fetch 断言**三跳**（POST 生图 →
  POST `get_resource_url` → GET 签名地址），且**没有任何**带 `image_size=` 的请求；
  `uri_list` 请求体；CDN 请求不带 `Authorization`、只带 `Accept: image/*`；
  空 `url_map` → `IMAGE_UNAVAILABLE`；取图跳回 401/403/429/500/502 一律
  `IMAGE_UNAVAILABLE`（断言文案含状态码与对象 key，且**不含**「拒绝了凭据」「限流」）；
  取图跳回 `200` 但字节不是图片（HTML 错误页）→ `IMAGE_UNAVAILABLE`。
- `tests/image-gen-trae.spec.ts` 21 例：新增 `buildTraeResourceUrlBody`（只产出
  `uri_list`、去空白、空 uri → `INVALID_ARGS`）、`parseTraeResourceUrlMap`（去空白、
  坏形状回空表、丢弃非字符串/空串）、`signedTraeResourceUrl`（取到地址、缺 key 即
  `IMAGE_UNAVAILABLE` 并带 key）三组纯函数单测。
- `tests/image-tool-render.spec.ts` 12 例：字节真落盘、文件名与后缀、markdown 用相对路径
  且不含 key、credit 回显、写盘失败即 `IMAGE_UNAVAILABLE`、`IMAGE_UNAVAILABLE` 进冷却而
  `INVALID_ARGS` 不进；以及会话目录阶梯三条——只有 `agent.session.header.cwd` 时写进它、
  实时 `workingDirectory` 优先于创建时目录、`directoryOf` 注入（`index.ts` 接 projection
  的方式）优先于两者。
- 全量 **92 files / 1180 tests** 通过（16 个 live 探针被 `TRAE_LIVE` 跳过且未提交，
  跑一次烧一次积分）；CI 在 `ubuntu-latest` 与 `windows-latest` 双平台通过。
- 真机（零成本，复用既有 key）：签名 → 1,155,578 字节 JPEG → 落盘同样字节 →
  render 输出 markdown 图片，整条链路跑通。除 POST 之外整条链路都在真账号上验过。

### 文档

- `README.md` / `README.en.md` 的「文生图」条目与协议表改成「两步取图 + 落盘 + 相对
  路径显示」，并保留「那条 GET 是又一次生成」的实测记录作为反面证据。

## 4.6.0 (2026-10-26)

> **文生图先只在国内版面世，并且必须由用户亲手勾选。** 企业版的租户网关是另一条
> 计费面，国际版按另一套套餐计费，两者的生图行为都没有测过——所有取证都在
> `trae-api-cn.mchost.guru` 上做的。

### 新增

- **文生图接进会话：`trae_draw_image`**（`feat(tools)`）。
  - 用登录账号画一张图，返回 Trae 的**图片对象 key**（形如 `tos-cn-i-…/cn/<uid>/gen_image/…`，
    图在 Trae 客户端的历史里能看到；字节插件拿不到，见下）。默认关闭、**按面板单独开**：
    卡片模型栏勾上「允许模型自主生图」（`drawImageEnabled`）该面板才注册这个工具，
    取消勾选立即撤下。
  - **协议是实测出来的，不是从二进制里猜的**：`POST /api/ide/v1/tool_text_to_image`
    （另有 SSE 变体），请求体**只认** `{prompt, image_size?}`——多带 `mode_type`/`session_id`/
    `image_urls` 之类的已知字段直接 400 空 body，未知字段反被忽略；成功响应是**扁平**的
    `{"message":"success","uri":"tos-cn-i-…"}`，没有 `{code,msg,data}` 信封。模型 `seedream_5`。
  - **尺寸边界**：总像素必须落在 **3686400 ~ 16777216**（`1024x1024` 报
    `image size must be at least 3686400 pixels`、`4608x4608` 报 at most，两者都**不扣费**）；
    预设 `2k`/`3k`/`4k` 可用，缺省 `1920x1920`。
  - **计费口径写进工具文案**：实测 `1920x1920` 一张约 **8.8 积分**（国内版价），上游不回传
    扣费数字。失败后加 **30 秒冷却**（按张计费，不过冷却的重试等于再买一张）。
  - **不取图，只回 key**：同路径的 GET 不是取图，**是又一次生成**。决定性探针（CN 个人版）：
    POST 拿到 `…/1792954795741_44f94116_jpeg_1920x1920` 之后，用同一 `(prompt, size)` 带
    全套网关头 + `x-ide-sign` 打 GET，回来的是**另一个** uri
    （`…/1792954810505_b107ac11_jpeg_1920x1920`），耗时 27 秒、**一个像素都没有**——等于又画
    一张、又扣一次（两次共约 17.6）。非法尺寸探针（`100x100`）同样印证：报错直接来自 Ark 的
    `[callArkImageGeneration]`。所以发版代码**不再发这条 GET**：`generate` 只发一次 POST，
    返回 `{url, credit?}`，渲染层把 key 显示成**行内代码**并注明「不能直接打开」，绝不拼进
    `![](...)`（key 不是路径，拼进去只会得到以当前目录为基准的碎图标）。要真正把 uri 变成
    字节，需要另一条通道（iCube material 的 `get_url` + `x-icube-token`，基址来自运行时
    boot config），目前**没有打通**，代码里也不留假装能取的入口。
    两例 `tests/image-tool-render.spec.ts` 与两例 `tests/image-tool-download.spec.ts`
    （现已改名口径）用 stub fetch 断言**每次生成只发一次请求**。
  - **只有国内版面板提供**（`DRAW_IMAGE_PANELS = ['cn']`，见 `src/status-paths.ts`）。
    企业版走租户网关、国际版按另一套套餐计费，两者的生图行为都**没有测过**：企业版原先
    就因为这一点被拒绝，国际版没有理由凭「面板是消费者版」放行——而且工具文案里的
    8.8 积分是国内价，放到国际版就是错的。两处的勾选框都**置灰并写明原因**（不隐藏：
    隐藏会让人以为插件漏了这个功能），理由与「加进白名单必须先补实测证据」写在同一处注释里。
  - **注册开关是一个可测的纯函数**：`drawImagePanelsOf()` 三道门——面板在白名单内、
    该面板的 provider 开着（opt-out 语义，旧配置仍算开）、用户显式勾选（**只认字面量
    `true`**，`'yes'`、`1` 之类的手改值不算同意）。企业版即使被勾上也**结构性**拒绝，
    不靠白名单列表的书写顺序。首版把这条规则写在 `apply()` 的闭包里，只能靠读代码确认，
    现在由 `tests/image-tool-optin.spec.ts` 的 12 例钉住（缺省/非法形状/非布尔真值/关掉的
    provider/企业版/国际版/多面板顺序/整段 section 与裸 `regions` map 同答）。
  - **开关就在卡片里，不是一个只有 schema 的字段**：真值是 `regions.<panel>.drawImageEnabled`
    （Host 的工具解析按面板读它，所以写的是 `regions` 而不是顶层设置键）。勾选即写、不经过
    「保存」，写后**回读文档**核对——一个谎报授权的勾选框会让「工具没出现」看起来像 bug。
    4 例卡片测试 `tests/card-draw-image-switch.spec.tsx` 断言写入字段是 `regions`、该槽位的
    模型目录/图片模型/上下文预算/账号池一个都不能丢。
  - **范围**：改图（需先走 TOS 上传预签名）与文生视频（异步素材轮询）**不做**，也不留半截入口。

### 文档

- `README.md` / `README.en.md` 新增「文生图」一节与功能列表条目：开关语义（含只有国内版
  提供）、实测协议表、计费，以及为什么那条「取图」GET **是又一次生成**、插件只回 key。

## 4.5.2 (2026-10-25)

> **思考档位不再被吞，也不再被谎报。** 插件原先只认识三档，未知档位一律按 `high`
> 发出去——用户选 Max、实际收到 high，无报错也无日志。这一版把词表与 Trae 客户端
> 对齐（`low / medium / high / extra_high / max`），并把「不认识的档位」从谎报改成
> 丢弃，让上游用它自己的默认值。
>
> 词表变宽，**声称没变**：能选哪些档位仍然只取决于上游为该模型实际下发的
> `options`，所以今天只发三档的模型不会凭空多出 Max。

### 修复

- **思考档位词表配平，未知档位不再静默降档成 high**（#60）。
  - **三处吞档位**：解析侧 `EFFORT_MAP` / `TRAE_REASONING_EFFORTS` 缺 `medium` 与
    `max`；`toPiModel` 的 `thinkingLevelMap` 把 `minimal / medium / max` 硬编码成
    `null`；反向映射写成三元链
    `effort === 'low' ? 'light' : effort === 'xhigh' ? 'extra_high' : 'high'`。
  - **最坏的是第三处**：任何未预期档位都被映射成 `high` 发给上游。Trae 客户端自己
    认识五档（`reasoning_effort.{low,medium,high,extra_high,max}`），并按 agent model
    灰度下发，所以上游哪天发 `max`，用户选 Max 就会被静默降成 high。**静默降档比
    不给选择器更坏**——它给出一个便宜了、但用户没要的答案。
  - **改法**：反向映射抽成 `WIRE_EFFORT_MAP` 查表 + `wireEffortsOf()`，三处调用点
    统一走它（报告人点到两处，第三处在 wire 行提升的分支里，一起改才不会有同一份
    目录两种行为）。查不到即**丢弃**，而不是猜一个默认值。
  - **实测**（2026-10-25，本机 CN 凭据，98 行目录）：当前 `options` 只有
    `["light","high"]`、`["high","extra_high"]`、`["light","high","extra_high"]`
    三种，`max` 尚未下发——所以这是「今天就备好、明天才用上」，不是伪造档位。
  - 测试：新增 10 例（词表、丢弃未知档位、既有三档逐字不变、`discoveredCatalog`
    同步、不伪造档位、`thinkingLevelMap` 按模型而非硬编码）。三处均做变异验证：
    恢复旧映射 → 5 例红；恢复硬编码 `null` → 1 例红；去掉解析侧新键 → 1 例红。
  - 贡献者：[@ahian-lee](https://github.com/ahian-lee)（issue #60，附诊断与补丁）。

### 文档

- **卡片模型栏写明「上下文预算只影响 DSH 侧」**（#60 的顺带问题）。
  - 每行显示的是 Trae 自己公布的最大窗口，而下面的预算单选只写 DSH 的本地预算；
    请求体里既没有窗口字段、也没有 `max_mode`，所以把预算提到 1M 并不会让上游按
    1M 服务。原先的标签读起来像「已经放开到 1M」。
  - 上游是否接受 `v2_max_mode_enabled` 这类字段**尚未取证**，所以这次不动请求体
    （乱加字段可能让每次请求 400），只把事实说出来：常驻说明，不用悬停提示。

## 4.5.1 (2026-10-25)

> **只在租户池上架的模型不再隐形。** 插件的模型目录只问了 `solo.trae.cn` 一处，
> 而它并不发布租户池的完整名单——`DeepSeek-V4.1-Flash-1017` 就在其中。这一版把
> `console.enterprise.trae.cn` 的目录**并入**主目录，两个池的模型都保留。
>
> 成因不是合并层丢行，而是**读错了 host**：目录基址循环在第一个答非空的 host 就
> `return`，而主目录总会答——所以只在租户池上架的模型，即便拿着租户凭据也永远看不到
> （#46）。

### 修复

- **模型目录并入租户池，只在租户侧上架的模型不再隐形**（#46）。
  - **实测**（2026-10-24，真实 CN 租户凭据）：`solo.trae.cn` 答 36 个 id、**没有**
    `DeepSeek-V4.1-Flash-1017`；`console.enterprise.trae.cn` 答 24 个、**有**。
    4.4.7 与 4.5.0 表现一致，所以升级修不了。
  - **并集而非替换**：两侧没有一方包含另一方——主目录的 36 个里有 **19** 个不在租户
    应答中，其中就包括 `deepseek-v4.1-flash`。换 host 等于用 1 个模型换掉 19 个。
  - **也不能做成兜底候选**：基址循环在第一个答非空的 host 就返回，而主目录总会答，
    候选恰好在唯一会出错的情形下被跳过。因此额外 host 单独读取后再并入
    （`TraeSoloRemoteCatalogOptions.unionBaseUrls`）。
  - **冲突保留主目录的拼写**，按不区分大小写比较。这里不能用 `preferStrongerRow`
    打擂台：`deriveCatalog` 用 `enabled.has(model.id)` **精确匹配**，改名会让用户
    已存进 `enabledModelIds` 的那一项静默失配、模型从选择里消失。
  - **逐 host 尽力而为**：传输失败、非 2xx、响应体读不出、应答为空，都记日志后跳过，
    只有调用方 abort 才向上抛。某个额外 host 坏掉，损失的是它的模型，而不是整份目录。
  - **门控按凭据、不按面板**：只登录租户账号的机器，在 Trae（消费端）面板下
    `store.resolve()` 依然会返回租户凭据（`offered()` 是「藏光了就回退」），所以按
    面板判会漏掉这类用户。现在判「解析出的凭据 `tenantId` 非空」，个人凭据在发出请求
    前就跳过。
  - **`unionRegion` 挡住跨区域请求**：`DSH_TRAE_TENANT_IN_CONSUMER` 是环境变量、不分
    区域，原先国际版面板也会挂上 CN 租户 host（用 SG 凭据实测确实发出、拿 401 后被
    跳过）。现在区域不符即跳过。
  - **额外 host 有负缓存**：`discoverModels()` 不传 signal、超时回落到 30 秒，原先企业
    host 不可达时每次刷新都要多等。失败后与主 host 同款冷却 5 分钟。
  - **它不是别名**：用插件自己的 bridge 驱动真实网关，两个 id 派往不同后端
    （`DeepSeek-V4.1-Flash-1017` → `deepseek-v4.1-flash-economic-ark`，
    `DeepSeek-V4.1-Flash` → `deepseek-v4.1-flash-ark`）。
  - 测试：`tests/solo-remote.spec.ts` 新增 8 例，覆盖并集、仅大小写不同的冲突、
    额外 host 不可达/被拒/应答为空、个人凭据跳过、跨区域跳过、冷却、已经是主 host 时
    不重复请求，以及未配置 `unionBaseUrls` 时行为与改动前完全一致。
  - 贡献者：[@yuantao313](https://github.com/yuantao313)（PR #59）。

## 4.5.0 (2026-10-24)

> **宽窗模型多一个 500K 上下文中间档。** Trae 每个模型公布两个窗口——默认（dev）档和
> Max 档——从 200K 直接跳到 1M 是 5 倍，而 1M 的计费并不是每个会话都用得上。这一版在两者
> 之间加了一个本地的半步。
>
> 500K **不是上游公布的窗口**，所以它有门槛、也有校验：只有当模型的 Max 真的够宽、500K
> 又确实落在它的两个窗口之间时才出现；落盘校验用同一条规则，旧值撑不破模型的真实窗口。

### 新增

- **宽窗模型多一个 500K 上下文中间档（国内版 / 国际版都有）**。
  - Trae 每个模型公布两个窗口：默认（dev，实测 200K / 256K / 272K 三种）与 Max
    （实测 1M，MiMo 为 981504）。从默认直接跳到 Max 是 5 倍，而 1M 的计费并不是每个
    会话都用得上——所以加一个 500K 的半步。
  - **500K 不是上游公布的窗口**，是本地的选择，因此有门槛：只有当该模型的
    `maxContextWindow >= 500000`、且 500K 严格宽于它的 dev 窗、又严格窄于它的 Max
    时才出现（`contextBudgetOptions`）。dev 本身已是 500K、或 Max 正好 500K 时不会
    出现重复选项。
  - **落盘校验用的是同一条规则**：`applyContextBudgets` 只接受该模型可选窗口里的值，
    所以旧配置里留下的 500K 在某模型 Max 被上游调小之后会安静失效、退回 dev 档，
    而不是把模型撑到它没有的窗口。
  - 卡片每行因此可能是 1 / 2 / 3 个单选（无 Max 的行仍是一个只读选项）；新增整区按钮
    「整区切到 500K」，只作用于 Max ≥ 500K 的行，写入值与逐行单选完全一致。
  - 测试：`tests/context-budget.spec.ts`（9 例，含「Max 不足 500K 不出现」「Max 正好
    500K 不重复」「Max 调小后旧 500K 失效」）与 `tests/card-context-500k.spec.tsx`
    （3 例，含「只给合格行第三个单选」「整区按钮只写合格行」「逐行与整区落盘一致」）。
    两组均做过变异验证：去掉 500K 档 → 5 例红；放宽接受规则 → 3 例红。

### 修复

- **发布核验不再重建工作树，宿主不再被核验动作掀翻**（`fix(scripts)`）。
  - **事故**（2026-10-24 14:40:08 / 14:41:01 / 14:42:16）：桌面版渲染进程连崩三次
    （`EXC_BREAKPOINT`/`SIGTRAP`），应用白屏，最后要人工重启。取证在
    `~/Library/Logs/DiagnosticReports/DeepSeek Harness Helper (Renderer)-*.ips`。
  - **成因**：开发者常态是把 bundle 以**软链**装进 profile
    （`node_modules/dsh-connect-trae -> <本仓库>`），于是运行中的 DSH 宿主服务的正是本仓库
    `lib/` 的字节；而 `scripts/verify-release.mjs` 的第 4 步（确定性重建比对）原本
    **在工作树里**跑 `npm run build`——等于当着活着的宿主改写它正在服务的客户端 bundle，
    宿主重新 import，渲染进程崩。
  - **修法**：重建改到**临时 worktree**（`git worktree add --detach <tag>` + 软链
    `node_modules`）里做，工作树的 `lib/` 一个字节都不动；`git worktree remove` 在收尾时
    清理。用 worktree 而不是 `git archive | tar -x`，是因为测试机上的 PATH 上有**假的
    `tar`**（发布测试用它冒充 registry），走 tar 会解出错的树。
  - **守卫**：`tests/verify-release.spec.ts` 新增一例「工作树不被重建」。变异验证：把重建
    改回 `cwd: repo` → 该例立刻变红（fixture 的 build 会真的写 `lib/`）。
- **构建前会提醒「这次会改写正在被宿主服务的字节」**（`chore(scripts)`）。
  新增 `scripts/warn-live-host.mjs`，接到 `prebuild` 钩子：检查「有没有 profile 软链到本仓库」
  且「有没有活着的宿主进程」，两者同时成立就打印警告。**它从不失败构建**——热更新的正当
  流程必须还能走；崩了重启应用即可。

### 文档

- `DEVELOPMENT.md` 新增首节「危险动作：不要在宿主运行时重建 `lib/`」：讲清软链装法、
  事故时间线与三种场景下该怎么做（不开了随便构建 / 只验证发布用 `verify:release` /
  要热更新就接受代价 / 发版前先关宿主）。
- `RELEASING.md` 第 8 步补一句：第 4 步的重建在临时 worktree 里做，理由与对策指向上面那节。
- **在核心位置写明「不做插件之间的联动」这条边界**。
  - `README.md` 开头加一条醒目的边界声明，并新增 `## 与其它插件的关系` 一节（英文版同步）：
    不共享状态、不做跨插件的账号/额度调度、不协商槽位、不共享开关，以及立这条边的理由。
  - `src/index.ts` 的**模块头**加 SCOPE BOUNDARY 注释：本模块只与 DSH Host 和 Trae 上游
    两方对话，不读写任何其它插件的文件或状态。
  - 补一条区分：同一族插件之间**互相学习**（workbuddy 的教训被写进本仓库的注释与测试），
    但**不互相调用**——学习是编译期的事，联动是运行时的事。

## 4.4.7 (2026-10-24)

> **4.4.6 把「读不出来的账号副本」改名留住了，但这件事一直是静默的——现在卡片会把它点名，
> 包括未登录那一屏。被顶掉的账号「去哪了」，从此不必再去 `~/.dsh` 里翻文件名。**
>
> 这一版不改任何账号、刷新、镜像的行为：读不懂的文件依然被隔离、依然不被覆盖。
> 改的是**看得见**：隔离发生的证据本来就在磁盘上，只是没人告诉用户它在那儿。

### 新增

- **隔离过的账号副本会被点名**（`feat(card)`）。
  - 宿主侧新增 `TraeCredentialStore.quarantinedCopies()`：**扫描**副本文件旁边的
    `.corrupt-*` 兄弟文件——不另设一本账，**证据本身就是证据**，用户删掉留存文件，提示也就跟着
    消失，没有第二处状态要清理。报告内容是它原来的路径、现在的路径、字节数，以及
    **能读成 JSON 时的账号数**（读不成就不猜：一个猜错的账号数比没有更糟）。
  - 状态文档新增 `quarantined` 字段，**signed-in 与 signed-out 两种形状都带**。
  - 卡片「诊断」栏新增一行「损坏副本留存」，点名那份留存文件。
  - **未登录那一屏也显示同一条通知**：账号消失之后用户落地的正是那一屏，而那一屏根本不渲染分栏，
    诊断栏根本看不到——只把通知放进诊断栏，等于没做。
  - 一台健康的机器上什么都不显示：没有通知，也没有空盒子。

### 测试

- 新增 **9** 例：`tests/auth.spec.ts`（2 条——报告隔离文件、用户删掉后通知随之消失）、
  `tests/web-status.spec.ts`（2 条——signed-out 与 signed-in 文档都带上通知）、
  `tests/card-quarantine.spec.tsx`（5 条——诊断栏点名、未登录屏可见、账号数可读/不可读、健机器保持沉默）。
- 全仓 **1093** 例 / 85 个测试文件通过，双 tsconfig 类型检查通过。

### 文档

- `README.md` / `README.en.md` 的诊断栏说明补上这一行新事实，以及「未登录那一屏也会显示」。

> **给 #56 报告人的补充**：4.4.6 的隔离是静默的，所以「出现过隔离文件」这件事过去只能靠翻目录发现。
> 4.4.7 之后，卡片会直接把那份文件指给你——如果你的 `~/.dsh` 下已经有 `.corrupt-*` 文件，
> 升级后打开设置页就能看到它曾经存在，不必再自己找。
## 4.4.6 (2026-10-24)

> **对齐宿主 DSH 0.2.1-rc.3（纯版本推进，插件代码零改动），并修掉账号链路上三处
> 会静默丢数据的问题——其中一处可能正是 #56「被顶掉的账号若干时间后消失」的成因。**
>
> 宿主这一版只落地 5 个提交：三个是「导航项自定义」（面板固定/取消固定、More 菜单、埋点），
> 一个是 DeepSeek API-key 通道改走官方 `/models` 目录，一个是版本号——**均与本插件不相干**。
> 插件消费的 13 个宿主包里只有 `dsh-client-ui-primitives` 有代码变化，且全是新增，
> 而本插件对它只有类型层引用，因此**不需要任何适配**。
>
> 真正的风险在插件自己身上：一份读不懂的副本文件会被当成「一个账号都没有」，
> 而三条合并写路径又以它为基底——一次损坏读 + 一次刷新 = 其余账号的副本被无声抹掉。

### 修复

- **副本文件损坏不再清掉全部账号**（`fix(auth)`，PR #58）。
  `parseOwn` 此前对「无法解析的文件」（半截写入、手改损坏、未知版本）一律返回空数组，而镜像 /
  刷新 / 导入三条合并写路径都以它的结果为合并基底——一次损坏读 + 下一次刷新 = **其余全部账号的
  副本被无声抹掉**，账号行随下一个轮询消失，且因为异常全被吞掉，日志里什么都看不到。
  - `parseOwn` 改为三态（合法 / 合法空 / **无法解析返回 `undefined`**），新增 `readOwnForMerge`
    收口三条写路径：遇到无法解析的文件先隔离为 `.corrupt-<时间戳>`（字节保留、可找回），
    再从干净文件开始；**隔离失败则放弃本次写入，绝不覆盖读不懂的字节**。
  - `deleteAccount` 对不可解析文件**拒绝**而非当空。
  - 这可能是 #56（被顶掉的账号若干时间后消失）的一种成因——值得让报告者检查
    `$DSH_HOME/.trae-auth.cn.json` 及其同目录的 `.corrupt-*` 隔离文件。
- **墓碑读-改-写收进一把锁**（`fix(auth)`，PR #58）。墓碑文件被两个并发流读改写：镜像
  （清失效墓碑）与删除（加墓碑），此前都是锁外读、锁内写，丢更新的两个方向都疼——丢一个墓碑＝
  已删账号在下一轮镜像复活；丢一次清理＝墓碑永久残留，该账号之后永远无法再被镜像。
  收口为锁内 `updateTombstones(mutator)`。
- **池测量的删除不再丢并发写入**（`fix(pool)`，PR #58）。`dropTraePoolProbe` 的读取挪进锁内
  （对齐同文件 `writeTraePoolProbes` 的范式）：此前锁外读的快照会把并发批次刚写入的测量覆盖掉。

### 变更

- **对齐宿主 DSH 0.2.1-rc.3**：13 个 `@deepseek-ai/dsh-*` devDependency 从 `0.2.1-rc.2`
  推进到 `0.2.1-rc.3`。`cordis`（`4.0.5`）/ `schemastery`（`3.18.5`）/ `pi-ai`（仍 `1.1.0`）
  均未变——宿主 `app.asar` 实测随包的 pi-ai 仍是 1.1.0，3.4.2 起的双向适配结论原样成立。
- **peer 范围无需改动**：`0.2.1-rc.3` 对 `>=0.1.7-rc.1 <0.3.0-0` 已判通过（实测）。
- **插件代码零改动**：rc.3 对本插件消费的 13 个宿主包里，只有 `dsh-client-ui-primitives`
  存在代码变化，且全部是**新增**（`TooltipSide` 增加 `'left'` 并改用实测边框盒换边放置、
  `MenuItemButton` 增加 `current`、`Menu` 增加 `minWidthFromAnchor`、新增 `IconAppsAddOutline*`）。
  本插件对 `dsh-client-ui-primitives` 只有**类型层引用**（`import type {} from ...`），
  运行时不消费这些组件，故无需适配。

### 已核对确认无变化

- 逐字节比对 npm 上 `0.2.1-rc.2` 与 `0.2.1-rc.3` 两版的全量文件树：
  `dsh-llm`、`dsh-llm-pi-ai`、`dsh-settings`、`dsh-host-webserver`、`dsh-atomic-write`、
  `dsh-home-paths`、`dsh-attachment`、`dsh-client-ui-renderer`、`dsh-client-ui-settings`、
  `dsh-client-ui-settings-plugins`、`dsh-client-ui-slots`、`dsh-client-locale`
  ——**除 package.json 的版本号与内部依赖号外逐字节相同**。
- 本插件注册的 5 个槽位（`plugins.bundle.config`、`plugins.row.config`、`conversation.input.left`、
  `conversation.composer.dock`、`conversation.input.model.label`）在 rc.3 中**仍然存在且契约未变**；
  宿主新增的 `conversation.session.header.views.actions` 等槽位与本插件无交集。
- rc.3 宿主上实测：宿主侧 Config 条目 `include:dsh-connect-trae` 在册，客户端
  `plugins.bundle.config` / `plugins.row.config` / `conversation.input.left` 三处注册均 active。

### 测试

- PR #58 新增回归用例：损坏副本文件被隔离且字节保留、合法文件中坏一行只丢该行、
  隔离失败时放弃写入且原字节不动、墓碑并发删除/写入序列化冒烟、池测量的 drop 与 write 不互相覆盖。
- `tests/dsh-peer-range.spec.ts` 的 `MUST_ADMIT` 补入 `0.2.1-rc.3`——此前这份「必须放行的版本」
  清单里没有当前正在使用的版本，范围若被误收窄到当前宿主之外，测试仍会全绿。
- 全仓 **1084** 例通过（84 个测试文件），双 tsconfig 类型检查通过。

### 文档

- 新增 `docs/DSH_0.2.1_RC1_SYNC.md` 第十节：`0.2.1-rc.3` 复核记录（取证、依赖面、契约面、
  槽位核对、peer 门禁）。
- `README.md` / `README.en.md` 的宿主版本结论推进到 `0.2.1-rc.3`，并新增
  「`0.2.1-rc.3` 同步结论」小节。
## 4.4.5 (2026-10-23)

> **模型列表不再倒出官方已下架的历史配置：按 Trae IDE 名册退役 12 行、改钉 6 行，
> 剩下的按通道分组、固定顺序、默认只看常用通道。**
>
> 合并自 PR #55，修 issue #52。报告人问「为啥 trae 的模型数量这么爆炸」并提醒「拿 code 的
> 模型请求 solo 的潜在风险」——查下来是同一个洞：插件列的是 12 个目录 function 的**并集**
> （46 行），而 Trae 客户端**一次只渲染一个 function**（14–24 行）。本版接入第三条上游信号
> （IDE 名册的 `is_invisible_to_user`），把「官方还展不展示」这个问题交回上游自己回答，
> 目录 **46 → 34 行**（本机 CN 账号实测），一行都没删错、一次都没猜。

### 修复

- **模型列表不再把官方已下架的历史配置倒出来，并把钉错通道的行改回官方通道**（`fix(catalog)`，issue #52）。
  报告人问「为啥 trae 的模型数量这么爆炸」，同时提醒「拿 code 的模型请求 solo」。查下来是**同一个洞**：
  插件列的是 12 个目录 function 的**并集**（46 行），而 Trae 客户端**一次只渲染一个 function**（14–24 行）；
  #46 为了让带日期的快照可见，给「能调但骨架没收录」的行开了提升通道，而这条通道**没有上限** ——
  `isPromotableWireModel` 只问「能不能调、有没有真名字」，不问「官方还展不展示」。
  - **接入了第三条上游信号**：`batch_get_detail_param`（IDE 选择器渲染的那份名册）里的
    `is_invisible_to_user`。端点与请求体本来就为 #46 备好了（`src/model-detail.ts`），缺的只是一个
    client 与解析器 —— 现在在 `src/official-roster.ts`。
  - **它是逐 (config, function) 的「模式名册」，不是生命周期标记**。实测 2026-10-23：
    `DeepSeek-V4-Pro` 在 `solo_work_remote` 下被隐藏（那个模式展示的是 `-Official` 那份），
    但在 `chat_v3` / `solo_coder` 下是可见的；`glm-5` 在 `solo_work_remote` / `solo_agent_remote`
    隐藏、在 `solo_work_lite` / `solo_coder` 可见。把它读成「模型下架了」会**误删 6 个在用模型**，
    所以判定分三种：
    - **退役**：所有 `llm_utils_chat` 接受的 function 都隐藏它（`glm-4.7` 只在
      `code_review_summary` 可见 —— 那是代码评审的助手配置，不是对话通道）。这类共 **12 行**，
      正是截图里「尾部整屏的老模型」。
    - **改钉**：自己的通道隐藏、但别的对话通道展示。改用官方自己那个通道，而不是我们先前猜的
      并集首个 —— 这正好回答「拿 code 的模型请求 solo」：`Doubao-Seed-2.0-Code` / `glm-5.1` /
      `qwen-3.5` 落到 `solo_coder`，`glm-5` / `DeepSeek-V4-Flash` / `DeepSeek-V4-Pro` 落到
      `solo_work_lite`（按 `TRAE_DIRECTORY_FUNCTIONS` 的优先级选，不按文档顺序，所以两次刷新结果一致）。
      共 **6 行**。
    - **保留**：名册没提到这个 config（实测 `kimi-k2.8-preview`、`qwen3.8-flash` 只存在于 Remote
      目录的 `chat_v3` 分组）、只把它当工具配置、或压根没有对话通道能判 —— **沉默不是判决**。
  - **默认开启而且是 fail-open 的**，这是敢不设开关的理由：名册读不到（受限网络、没有 `X-Ide-Token`
    的设备身份、超时、HTTP 非 2xx、文档为空）就返回 `undefined`，一行都不动。它只是给一次**已经成功**
    的刷新做减噪，永远不会把刷新搞失败。名册成功读一次缓存 10 分钟，失败也缓存同样时长，
    避免每次刷新都赔一个超时。
  - **`config_switch` 只记录不判决**：这个字段的语义没实测过，拿它删模型风险太大。
  - **实测**（本机 CN 账号，只读探针，零额度）：名册 105 configs / 544 pairs，耗时 343 ms；
    `46 → 34`（退役 12、改钉 6），通道分布 `solo_work_remote=20  solo_coder=7  solo_work_lite=3
    chat_v3=2  solo_agent_remote=1  默认=1`。
  - **测试**：`tests/official-roster.spec.ts`（23 条）覆盖解析器容错、三种判决、按通道优先级选目标、
    `wireConfigName` 而非显示 id 取值、大小写不敏感、工具配置不算模型、fail-open、缓存窗口，
    以及一条走真实 `mergeTraeModelSources` 的端到端；全量 `1042 条 / 82 文件` 通过。

- **模型区按通道分组、可搜索、顺序固定**（`feat(client)`，issue #52 P0）。
  上一段修的是「多出来的行」，这一段修的是「剩下的行怎么摆」。报告里那半句「一屏平铺、顺序乱」
  有两个独立的成因：
  - **顺序原本不是排出来的，是到达顺序**。旧卡片直接渲染合并结果的顺序，而 `src/solo-remote.ts`
    自己写着分组顺序**每次调用都可能不同** —— 同一个账号刷新两次，同样的行可以排出两个样子。
    现在顺序是**行的集合的纯函数**：先按区域自己的通道优先级（`solo_work_remote` →
    `solo_work_lite` → `solo_agent_remote` → `chat_v3` → `solo_coder`），组内按显示名排序
    （大小写不敏感，内嵌版本号按**数字**比较，所以 `GLM-5.10` 排在 `GLM-5.9` 之后），
    同名再按 id 兜底 —— 因此结果是全序，与到达顺序无关。
  - **「一屏」看不出这是一份并集**。现在每行归到**它会被调用的那个通道**下，表头写明是哪个模式、
    有多少行：本机 CN 账号实测 34 行 → 6 组（`solo_work_remote` 20 / `solo_coder` 7 /
    `solo_work_lite` 3 / `chat_v3` 2 / `solo_agent_remote` 1 / 未标注 1），
    而不是 34 行平铺。分组用小 `<details>`，默认全开 —— 默认折叠会把用户特意来找的模型藏起来。
  - **搜索框**匹配显示名、id 与 **config_name**（排查 `4001 config_name rejected` 的人手上拿的是
    上游名，而它正好在 `DeepSeek-V4-Flash` 这类行上与屏幕上的名字不同）。搜索**只是视图**：
    「测试所有模型」与批量上下文按钮仍然作用于**整个目录**，不会因为搜索框里有字而悄悄缩小范围
    （那是要花额度的动作）。开始搜索会把折起来的组重新展开一次。
  - **排序写在两处，各管一半**：发现流程排一次（`lastCatalog` 因此有序，DSH 自己的模型选择器
    按目录顺序渲染，也一并变稳），卡片再排一次（升级前保存的目录同样被扶正，不必先刷新一次）。
  - 通道优先级表从 `solo.ts` 搬到纯模块 `src/model-order.ts` 并**由 `solo.ts` 反向重新导出** ——
    卡片要 import 它，而 `solo.ts` 带着 `node:crypto`。两份拷贝会让「线上先问哪个通道」与
    「界面上先画哪个通道」悄悄分叉，而分叉是不可见的。
  - **测试**：`tests/model-order.spec.ts`（21 条：通道优先级、组内排序、版本号数字比较、
    无通道行排最后、未知通道归位、与到达顺序无关、同名兜底、不改入参、分组不丢不重、搜索三种匹配）
    与 `tests/card-model-groups.spec.tsx`（7 条：渲染顺序、组头计数、搜索计数、按 config_name 命中、
    无匹配提示、**搜索时「测试所有」仍覆盖全量**、折叠与搜索重新展开）。全量 `1070 条 / 84 文件` 通过。

- **模型列表默认只看「常用通道」，并把藏起来的已启用模型说出来**（`feat(client)`，issue #52 P2）。
  诊断里设想的是三档（`当前通道 / 常用通道组 / 全部`），P1 落地后重新数一遍只剩两档站得住：
  - **「常用通道组」= 全部**。P1 已经退役了所有「任何对话通道都不展示」的 config，剩下的每一行
    都至少有一个对话通道在展示它，这一档没有内容。
  - **「当前通道」= 20 行，会藏掉在用的 `glm-5`**。它的真实含义是「只留第一优先的
    `solo_work_remote`」；`glm-5` 只由 `solo_work_lite` 提供，不是 `-Official` 那份的影子。
    为了「看起来像客户端」而把在用的模型从默认视图里拿掉，不划算。

  所以是两档，默认 **24**（`solo_work_remote` + `solo_work_lite` + 未标注行），「全部」**34**
  （再加 `solo_coder` 7 / `chat_v3` 2 / `solo_agent_remote` 1）。24 同时落在客户端「每个模式
  展示 14–24 个」的上沿 —— 默认视图第一次和报告人拿来比较的那个列表是同一个量级，而**一行都没删**。
  - **视图只影响绘制**：「一键测试所有」「整区切到 Max」「全部恢复默认上下文」仍作用于完整目录。
    这些动作花额度或改设置，若因为屏幕少了 10 行就缩小范围，用户会以为「都测过了」。
  - **被藏起来的「已启用」行必须说出来**：默认视图藏 10 行，用户之前勾选过的那些勾选框就不在
    屏幕上了。保存路径本来就安全（写的是 state 里的 `activeEnabledIds`，不是从渲染出的 checkbox 读），
    但不说的话，数一遍勾选框只会得出「那些模型被关了」。列表下方固定一行
    「另有 N 个已启用的模型不在此视图内 —— 查看全部」。
  - **搜索不撒谎**：搜索在视图内进行（全局搜索会和眼前的组头矛盾），所以空结果分两种 ——
    「没有匹配」与「常用通道内没有，全部目录里有 N 个」+ 一键切过去。搜 `kimi` 时
    `kimi-k2.5` 就在 `solo_coder` 组里，混成一句是搜索框最不该犯的错。
  - **视图控件只在真有行被排除时才渲染**：一个能在两个相同列表之间切换的开关，比没有更糟。
  - **按下态用 `bg-layer-3` 压在 `bg-layer-2` 轨道上**。第一版写的是 `bg-layer-1`，
    `card-styles.spec.tsx` 立刻拒了 —— 那不是 DSH 定义的 token，回退值会在两个主题里同时生效，
    正是这个测试存在的理由。
  - **顺带**：`row.modelsChannelDefault` 字样改成「未标注模式（走 solo_work_lite）」，把这行的
    真实调用路径写出来，而不是含糊的「默认通道」。
  - **实测截图**（真机 34 行目录、真卡片组件、中文文案）：默认态 20+3+1 三组 24 行，
    「另有 1 个已启用的模型不在此视图内」；切到全部后按下态与组数一同变化。
  - **测试**：`tests/model-order.spec.ts` +5 条（`solo_work_*` 保留、未标注行按默认通道归入常用、
    `all` 保持顺序且返回副本、按 region 判定、常用通道必须是该 region 优先级表的子集）与
    `tests/card-model-groups.spec.tsx` +5 条（默认范围与计数、切换与 `aria-pressed`、
    视图外命中提示与跳转、已启用行被藏时的提示与勾选状态、无可排除行时不渲染控件）；
    原有 7 条按默认范围调整（涉及专用通道的断言先切「全部」）。全量 `1080 条 / 84 文件` 通过。
  - **体积实测**（发版时在 main 基线上对照，更正 PR 描述里「与 4.4.4 一致」的说法）：
    client 387.12 → **412.87 kB**、index 438.67 → **457.48 kB** —— 增长来自两个新模块与
    分组 UI，属预期。

## 4.4.4 (2026-10-23)

> **同价的会员分支不再被读成第二重折扣；顺手补上官方客户端渲染链路的取证。**
>
> 合并自 PR #53。真机截图比对时发现：同一个 `deepseek-v4.1-flash`，插件胶囊写「闲时 5 折」、
> 官方客户端写「会员 5 折」、详情栏又并排列出两段一模一样的 5 折——查下来不是渲染错，
> 是我们把**同一个折后价的两条资格路径**讲成了两层折扣。

### 修复

- **不再把「同价的会员分支」说成第二重折扣**（`fix(promo)`，真机截图比对时发现）。
  `deepseek-v4.1-flash` 的活动 `off_peak_member_discount_18_9` 里，`member` 与 `off_peak` 是
  **同一个折后价的两条资格路径**（实测 2026-10-23：两者都是 `0.12 → 0.06, discount 50`；
  会员全天可享，非会员只在闲时窗口内可享）。旧悬停无条件引用 `member` 并写「会员价另有 5 折」，
  读起来就是 0.06 再打五折 = 0.03 —— 上游从来没有这个价。现在 `badgeOf()` 比较两条分支的
  **折后价**，只有 `member.rate < 现价` 才带会员价，且文案改成给绝对数
  （`会员价 0.06 积分/百万 token（5 折）` / `subscription price is 0.06 credits/Mtoken (50% off)`）；
  等值时整句不出现。
  **顺带**：`current` 判定出来的「闲时」徽标，若本地时钟确认某个窗口正开着，现在会把该窗口
  （起止 + 时区）挂上去 —— 以前只有本地窗口算出来的徽标带时段，于是有「写着闲时 5 折、
  悬停却说不出时段」的形状。时钟与上游不一致时不补，宁可少说。
  **取证**：官方客户端同一行显示「会员 5 折」、详情栏并排列出两段 5 折，是因为它读的是服务端
  下发的渲染配置（`featureOrder` + Jexl + `tag`/`tooltip.sections`），不是自己判折扣；
  链路与实测写入 `docs/PROMO_CLIENT_RENDER.md`，`docs/PROMO_BADGE.md` §3/§4 同步补注。
  **测试**：`promo.spec.ts` 新增「同价会员分支不引用」「上游闲时判定补时段」「时钟不认时不补」
  三条；`card-promo.spec.tsx` 与 `model-label-slot.spec.tsx` 各新增一条悬停断言。
  **验证**：`tsc` 两端静默；`vitest run` **81 文件 / 1019 条全过**（4.4.3 基线 1014 + 新增 5，
  合并后 main 上复核实测）；`tsdown` 两个 build 通过，体积与 4.4.3 持平。

## 4.4.3 (2026-10-23)

> **模型选择器里也看得见活动优惠；账号池信息架构对齐 workbuddy；顺带修一个会让已保存设置
> 读回空值的区域映射缺陷，和三处「写了等于没写」的样式。**
>
> 合并自 PR #51（issue #50 的落实）。两条从姊妹插件 `dsh-connect-workbuddy` 搬来的账：
> **模型的活动优惠该在「挑模型的地方」就看得见**，以及一个会让**已保存的设置读回空值**的
> 区域映射缺陷。搬的是结论与陷阱，不是代码 —— 两边的促销协议不同（Trae 发 `activity_discount`
> 规则，WorkBuddy 发 `badge` + `displayMode`），所以只有「怎么判、什么时候判、显示几个数字」
> 这三件事是共通的。

### 新增

- **模型选择器里也画活动优惠胶囊**（`feat(client)`，移植自 workbuddy 的 #120）。
  DSH 的模型选择器由宿主编排，插件能塞进去的只有一个字符 —— 而字符的颜色由 emoji 字体决定，
  不是我们能定的。宿主为此留的唯一缝隙是 `conversation.input.model.label` 插槽（契约原文：
  「渲染非交互的内联内容，例如带颜色的名称或徽标」，官方自己就用它挂 DeepSeek 的发布徽标）。
  插件在该插槽注册 `TraeModelLabel`：
  - **只显示一个倍率**。`traeModelDisplayName` 已经把目录倍率拼进名字（`Kimi-K2 · x0.55`），
    宿主原样渲染该字符串，所以插槽若再追加一个倍率就会印成 `· x0.55 · x0.55` —— 这正是
    workbuddy 的 #120 回归。现在后缀被**按形状**拆回名字之外（`/ · x(\d+(?:\.\d+)?)$/`），
    再画在那个能承载折后价的 span 里：有折扣时显示折后价，没有时显示目录价，**永远只有一个数字**，
    且是此刻成立的那个。
  - **在渲染时刻判定，不在解析时刻**。判据是钟点（闲时窗口开合、活动到期），所以快照只取一次、
    胶囊每次渲染现算，并挂一只**共享的分钟定时器**（20 行标签只花一个 interval）；夜间折扣不会
    在第二天早上继续挂着。
  - **取数走 `detail=fast`**（issue #77）。插槽在卡片之外，读不到卡片的 React state，只能自己问
    宿主；用的是卡片轮询的同一个 `/usage` 路由，但取**首屏文档**：模型名册、`creditMultiplier`
    与未解析的 `activityDiscount` 都是本地已知的，所以**打开选择器不会触发一次上游读**。
    结果缓存 60 秒。
  - **归属按 provider 判**：`panelOfProvider`（`src/region.ts`）把 `trae` / `trae-enterprise` /
    `trae-global` 映射到各自的 panel，**企业版读自己的名册**（同一凭据、不同计费池、不同阵容）；
    别人的 provider 一个徽标都不画、**连请求都不发**。
  - **语言不靠注入的 `t`**：插槽拿不到卡片的 `t`，所以直接读浏览器语言并查同一张
    `locales.ts` 表（中文「5 折」/ 英文「50% off」，两个占位符都传，各自取用的那个）。
  - 关键样式内联兜底：插槽渲染在卡片之外，卡片样式表不一定在位（从未打开过卡片的页面），
    所以胶囊的颜色/边框/圆角由组件自带，与 `.dsm-trae-model-promo-*` 同源同值。
  - **测试**：`tests/model-label-slot.spec.tsx`（13 条）覆盖「拆后缀」「折扣优先于名字里的倍率」
    「按形状而非数值拆」「`detail=fast` 与 panel 路由」「无价格就不画」「别人的 provider 不 fetch」
    与「中文文案」；`tests/client-activation.spec.tsx` 的注册计数 4 → 5。

### 修复

- **三处新样式被后定义的基础类吃掉**（`fix(styles)`，真机截图比对时发现）。
  这三个元素都同时挂两个类，而修饰类的规则写在基础类**之前** —— 特异性相同时后定义者胜，于是
  「写了的样式」在页面上等于「没写」：
  - `.dsm-trae-pool-modebar`（462 行）被 `.dsm-trae-pool-settings`（518 行）的
    `padding:0` / `border` / `background` 抹平，蓝色描边与淡蓝渐变全部消失，模式条塌成一条普通分隔行；
  - 免费模型缺失的警示语 `.dsm-trae-pool-serving-note`（471 行）被 `.dsm-trae-pool-note`（501 行）
    的 tertiary 灰覆盖，该显示橙色的地方显示成灰；
  - 账号下拉 `.dsm-trae-pool-account-select`（511 行）的 `max-width:min(320px,50%)`
    被 `.dsm-trae-select`（600 行）的 `max-width:220px` 覆盖，框比设计值窄。

  三处都改成双类选择器（`.a.b`，特异性 0-2-0），与规则顺序解耦。姊妹插件 `promo` 没有这个问题
  —— 是搬样式时把新规则插错位置的连带伤。
  **验证**：写脚本扫两端 JSX 里全部 33 组多类组合，按「交集属性 + 定义行号」判定谁覆盖谁，
  Trae 修完 0 处、promo 本来 0 处；`tsc` 两端静默，`vitest run` 81 文件 / 1014 条全过。

- **`regionsMapOf` 不再跳到过期的同名区域**（`fix(region)`，已单独提交，移植自 workbuddy 的 5.5.x）。
  旧规则是「有 `regions` 键就往下跳」，但 **`regions` map 自己也可能带 `regions` 键** —— 早期构建
  往 map 里写过旧兄弟字段（真实 profile 里 `accounts` / `regions` / `cliBridge` 就并排躺在
  `cn` 旁边）。跳下去读到的是**同一 panel 的另一份更旧的拷贝**，于是已保存的开关/手动排序读回空值，
  表现为「设置没保存」，而文件里其实还在。
  - 新规则按**形状**判定：外层只要含 panel id（`cn` / `enterprise` / `ai`）就是 map，不跳；
    否则才视为整段设置文档。
  - **变异验证**：把判定改回旧行为，新增用例必红（实测 1 条失败）；恢复后 22 条全绿。

### 重构

- **「更多设置」下面三段说明收进折叠块**（`refactor(pool)`，与 workbuddy 的「本池如何挑选账号」同形）。
  副本路径、保存规则、删除行为三段原本平铺，在标题下占掉八行，把两个真正的控件（目标测速模型、
  测试请求体积）顶出首屏。改用 `<details>/<summary>`：键盘可操作、展开状态对屏幕阅读器原生可见，
  不需要拿按钮和 state 去追 DOM；`open` 受控，因为这张卡片每次轮询都会重渲染，非受控会在用户
  刚点开时把它收回去。文案一字未删，副本路径那句照样在（「插件留了真副本」是主张，「这两个 id
  此刻就在这个文件里」是用户能打开来核对的事实）。顺带删掉从未写过样式的死类名
  `dsm-trae-pool-copyfile`。新增双语 key `row.poolMoreRulesTitle`。

- **账号池的信息架构重排**（`refactor(pool)`，结论移植自 workbuddy 的 5.4.0，代码按 Trae 的结构重写）。
  这一批不是改功能，是改**同一件事说几次、在哪里说**。十条原则里 Trae 欠九条，逐条落地：
  1. **总开关移到标题下方**。它原本是「账号池设置」框的最后一行，被它控制一切的成员表在它上方
     一百多行；池开/池关意味着「未入池」这一列**有没有意义**，所以选模式的控件必须排在
     依赖模式的控件之前。开关那一行同时给出**运行中的模式**（自动挑号 / 手动选号）——
     读的是已保存的值而不是草稿，因为开关本身已经显示待保存的编辑，旁边的「未保存」胶囊
     说明这件事，模式胶囊因此可以回答另一个问题：池此刻在做什么。
  2. **手动选号搬进标题行**。原来它自己占一整块，重复写着账号名。现在它与「当前计费：X」
     徽标**共用一个槽位**：池关闭且有绑定路由时是选择器（控件自带名字），否则是徽标。
     一个控件回答一个问题，不并存。
  3. **「派单中」不再与「未入池」同框**。这两件事正交：Host 在池里没有可用成员时会回退到
     已保存的选择，于是「正在计费的账号」完全可能不在池中。同一行还顶着「已选 0 / 1」，
     正确状态因此读起来像 bug。现在行内只留成员关系（且跟随**草稿**而非已保存列表），
     谁在计费由标题回答；两者真的冲突时，模式条下方给**一句话**解释。整行着色保留，
     计费行仍然一眼可辨。
  4. **批量按钮搬进成员区**。顺序改为「先声明范围（已选 N / M · 全部 / 清空）→ 再给动作
     （一键测试 / 重新检测）→ 再列账号」。它原先是整块页头工具条，按钮在问「对哪些账号下手」
     时，回答这个问题的控件还在一整块之外。「为什么按钮是灰的」紧贴动作行，不再隔一屏。
  5. **保存条 sticky**。两个生效按钮原本在整页最底部：改完一行偏好，按钮在视口之外。
  6. **「账号池设置」降级为「更多设置」**，它是「剩下那些」而不是页面主标题，不该与顶部的
     「账号池」争主次。
  7. **账号导入/导出搬到「更多设置」之上**。它们点一下立即生效，而它们下方那句提示写的是
     「点保存才生效」——立即生效的动作不能住在只承诺保存的区块里。
  8. **测试模型只说一遍**。设置区「目标测速模型」、表头「目标模型」、行尾各说一次，
     同一个名字在一屏里出现三遍。表头改为「**状态**」（它描述的是结果），行尾仅在
     **实际测的模型 ≠ 本池保存的模型**时才点名——那才是看着像 bug 而其实不是的情形。
     来源（实时请求 / 批量测试）仍然保留，它不在这两个地方说过。
  9. 顺带删掉因此变死的两条规则（`.dsm-trae-pool-bind`、`.dsm-trae-pool-tag-current`）
     与一个死键（`row.poolCurrentBadge`）；`row.poolCurrentHeader` 原本已定义却从未使用，
     这次终于用上。
- **测试相应重写**：`「派单中」 names only the pool's own answer` 那组改为断言**信息搬到了哪里**
  ——标题行的计费账号、池外旁注、以及池关闭时槽位里是选择器而不是徽标。新增三组共 10 条
  结构断言：开关在成员表之前且标签读运行态；批量按钮在「已选」之后、表格之前；保存条
  `position:sticky`；表头是「状态」、相同模型不复述而不同模型必点名。
  - **变异验证**（通过 ≠ 有效）：把 `modelDiffers` 改回「有模型就显示」→ **2 条必红**；
    把动作条移出成员区 → **1 条必红**；恢复后 50 条全绿。

### 验证

- `tsc -p tsconfig.json` 与 `tsc -p tsconfig.client.json` 均无输出。
- `vitest run` **81 文件 / 1014 条全过**（合并后 main 上复核实测；PR 写作过程中为 1007，末两个提交又加了 7 条）。
- `tsdown` 两个 build 通过。

## 4.4.2 (2026-10-23)

> **带工具的对话在 deepseek-v4.1-flash 上整轮 400/4027 拒绝。这个版本在两个工具出口
> 把 draft-3 风格的 `required: true` 归一化为 draft-4。**
>
> 接 issue #48 的后续证据（issue #49）：上游校验**分后端**。同一凭证、同一 SOLO 出口、
> 同一工具 schema，`glm-5.2`（智谱后端）放行属性内的 `required: true`，而
> `deepseek-v4.1-flash` 按 JSON Schema draft-4+ 严校验，直接回
> `4027 … tools.N.function.parameters/properties/X/required: invalid JSON Schema` ——
> 且 `tools.N` 是**按批校验**，一个不合格即全挂，所以「带工具必 400」。
> 之前 #48 判「上游已放行」是因为只在宽松的智谱后端上试过。

### 修复

- **工具 schema 出口统一归一化为 draft-4**（`fix(protocol)`，issue #49）。
  DSH schemastery 生成的工具参数是 draft-3 风格 —— `required: true` 写在属性**内部**：

  ```json
  { "type": "object", "properties": { "tool": { "type": "string", "required": true } } }
  ```

  JSON Schema draft-4 起已把 per-property boolean `required` 移除，改为父级字符串数组
  `{ "required": ["tool"] }`。deepseek-v4.1-flash 这类严校验后端对前者直接判
  `invalid JSON Schema`，整请求被拒。由于模型路由到哪个后端由上游决定、随 config 变化，
  凡带工具的请求都必须是 draft-4 干净的，与探针上次试过后端无关。
  - 新增 `normalizeTraeToolSchema` / `normalizeTraeToolSchemas`（`src/raw-chat.ts`）：
    递归把属性内 boolean `required` 提升到父级 `required` 数组（与既有数组去重合并）后
    删除 boolean；覆盖 `items` / `anyOf` / `oneOf` / `allOf` 等任意嵌套。**幂等** ——
    已是 draft-4 的 schema 原样返回（同一对象，零拷贝），不改变合法载荷。
  - **两个工具出口都套上归一化**：`prepareSoloBody`（SOLO `llm_utils_chat` 主路径，
    `parameters` 在 `JSON.stringify` 前归一化）与 `buildTraeRawChatDraft`（raw chat 路径，
    `structuredClone` 后的 `tools` 归一化）。纯本地、不碰凭据、不改调用方入参。
  - 归一化后的载荷形态与 issue #49 的 D3 对照实验（draft-4 提升后经
    deepseek-v4.1-flash 后端 200 正常 SSE）一致。

### 测试补强

- **989 例测试全绿**（`pnpm run test`），新增 **7 例**：draft-3 提升、嵌套
  `items`/`anyOf` 递归、与既有 `required` 数组合并、draft-4 幂等（字节不变）、
  `properties` 之外的 boolean `required` 与 `required: false` 不误伤、调用方 `tools`
  不被原地修改、SOLO 信封 wire 载荷为 draft-4。

### 已知边界

- 归一化只处理 draft-3 boolean `required` 这一种已实测命中的非法形态；上游若日后
  收紧到拒绝更多 draft-3 残留（如属性内其他 boolean 关键字），需另行取证后处理。
- 本次修复未经本机真实凭据实测（修复者无 Trae 凭据）；上游行为依据 issue #49 报告人
  的三步对照实验（D1 无工具 200 / D2 draft-3 4027 / D3 draft-4 200）。本地验证为
  单测 + 构造载荷核验。

## 4.4.1 (2026-10-22)

> **4.4.0 的修复自己藏掉了 `kimi-k2-0905`。这个版本把它捞回来，并补上 4.4.0 缺的实测。**
>
> 一条自我纠正。4.4.0 发布后作者对提升的模型做了**真实调用**实测，实测把 4.4.0 的
> 一个缺陷暴露出来：为了防止重名孪生行，4.4.0 加了「显示名已被占用就跳过」的规则 ——
> 这条规则把 `kimi-k2-0905` 也丢掉了，而它**是另一个真模型**（168K 上下文，实测可调用）。
> 于是报告人 `yuantao313` 抱怨的那一类「带日期的快照 ID」在 `kimi-k2-0905` 上**依然拿不到** ——
> 成因从「合并只遍历骨架」换成了「去重按名字判断」，**症状没变**。
> 详见 [`docs/ISSUE46_DIAGNOSIS.md`](https://github.com/dingminhua/dsh-connect-trae/blob/main/docs/ISSUE46_DIAGNOSIS.md) 第 9 节。

### 修复

- **重名判断改为「能力测试」而非「名字测试」**（`fix(catalog)`，issue #46）。
  `claimedNames` 记录每个显示名下**最大的**上下文窗口；一个重名行只有在**严格更大于**
  该最大值时才提升，并被追加 id 以便区分（两行都渲染成 `Kimi-K2-0905` 的 picker 是在撒谎）。
  - **实测依据**（2026-10-22，CN 凭据）：`kimi-k2` 是 28000 而 `kimi-k2-0905` 是 168000，
    名字相同、能力差 6 倍，且 `kimi-k2-0905` 在 `solo_coder` 与 `chat_v3` 下**都能调用**。
  - 反面对照：`glm-4.7` 与 `glm-4.7-auto` 元数据**完全相同**（100000/16000/`chat_v3`），
    是真重复，仍然只留一行；`glm-5.2_advisor_default`（168000）比 skeleton 的 `glm-5.2`
    （200000）**更小**，是内部改道，仍被排除。
  - **实测结果**：目录 **42 → 46 行**，提升行 7 → 11。新增
    `kimi-k2-0905`、`minimax-m2-auto`、`minimax-m2.1-auto`、`glm-4.6-auto`
    （全部为 168K / `solo_coder`，显示名形如 `MiniMax-M2 (minimax-m2-auto)`）。
  - 比较基准是**最强的占用者**，因此与 wire 名单的顺序无关（有回归测试钉住）。

### 测试补强

- **982 例测试全绿**（`pnpm run test`），新增 **4 例**：重名但更强者被提升且名字带 id、
  重名且相等/更弱者仍被排除、`-auto` 孪生按能力取舍、比较基准取最强占用者。

### 实测记录（4.4.0 遗留边界现已关闭）

`4.4.0` 的 CHANGELOG 曾记「新提升的 7 个模型未逐个实测可调用性」。现已实测，**全部通过**
（真调用，走插件自己的 bridge，每个一次最小 `ping`）：

| 模型 | function | 结果 |
| --- | --- | --- |
| `seed-code-pro-0430` / `glm-5-turbo` | `solo_work_remote` | AVAILABLE |
| `glm-4.7` / `glm-4.6` / `minimax-m2` / `minimax-m2.1` / `qwen3-coder` | `chat_v3` | AVAILABLE |
| `kimi-k2` | `inline_chat` · `chat_v3` · `solo_work_remote` | 三个 function 全部 AVAILABLE |
| 4.4.1 新增的 4 行 | `solo_coder` | 全部 AVAILABLE |

合计 21 次真实调用，消耗 **约 11 额度**（约 0.43/次）。
因此 `4.4.0` 中「`kimi-k2` 归属 `inline_chat`、可调用性尚未取证」这条边界**一并关闭**。

### 已知边界

- fix A 多问 function 带出的 `doubao_1_8`（`Doubao-Seed-1.8`）**实测 4001 拒绝**：它没有
  `wireFunction`、也没有上下文与输出元数据，是条残缺的骨架行。按 issue #19「全部呈现 +
  如实报错」的策略这是合规行为（选中会得到明确的上游原文错误），但它确实是一条新增的、
  调不通的行 —— 记在这里，不假装它可用。
- 取证仍在维护者本机的 CN 账号上完成。报告人账号上是否真有
  `deepseek-v4.1-flash-1017` 这一行，仍需他升级后确认（本机 roster 上无此行）。

## 4.4.0 (2026-10-22)

> **模型表不再系统性排除「带日期的快照配置」；账号池开关不再被模型目录的保存冲掉。**
>
> 两条都来自 [issue #46](https://github.com/dingminhua/dsh-connect-trae/issues/46)
> （yuantao313：「模型列表不对齐，无法获取DeepseekV4.1 Flash 1017模型ID · 插件中无法获取Trae的1017模型，
> 只能使用正式版」）。诊断见 [`docs/ISSUE46_DIAGNOSIS.md`](https://github.com/dingminhua/dsh-connect-trae/blob/main/docs/ISSUE46_DIAGNOSIS.md)。
> 版本号取 **minor**：模型名录的行为变了（多出一批此前拿不到的模型），接口与配置项零变更。

### 修复

- **模型表补齐 wire 名单里有、Remote 目录里没有的模型**（`fix(catalog)`，issue #46）。
  - 目录是「Remote 骨架 × wire 名单」两张表 join 出来的，而 `mergeTraeModelSources()`
    **只遍历骨架** —— wire 有、骨架没有的行被整体丢掉。这不是零星遗漏，而是**一整类别的系统性缺失**：
    **实测**本机 CN 账号上，Remote 骨架里带日期的 config_name **一个都没有**（`kimi-k2-0905`、
    `seed-code-pro-0430`、`search_agent_qwen_fast-0710` 全在 wire 名单里），于是**每一个带日期的
    模型插件都拿不到**。这正是报告人「IDE 有 `DeepSeek-V4.1-Flash-1017`、插件没有」的直接成因。
  - 提升**不是无条件的**：`isPromotableWireModel()` 要求四个上游信号同时成立 ——
    `usage === 'chat_completion'`（真模型，不是 IDE 的工具配置也不是账号的自定义模型）、
    `config_source === 1`（Trae 预设，不是用户自己的 custom model）、
    显示名是**真名字**（非空、非上游占位符 `-`、非 config 标识符、且不等于自己的 id）、
    显示名**未被已存在的行占用**（否则同一模型会以两个 id 出现两次）。
    **实测**：50 行 wire-only 收敛为 7 个真模型，其余 43 行（工具配置 / 自定义模型 / 别名 /
    `-auto` 孪生行 / codename config）仍被正确排除。
  - 被提升的行是**完整的目录行**：带自己的 id（那就是它的 `config_name`，所以不产生
    `wireConfigName`）、所属 function、上下文窗口、输出上限、倍率与促销规则。

- **Remote 目录多问几个 function**（`fix(solo-remote)`，issue #46）。
  `TRAE_REMOTE_DIRECTORY_FUNCTIONS` 增加 `chat`、`inline_chat`、`solo_agent_lite`、
  `solo_design_lite`、`solo_design_remote`。`kimi-k2` 在 Remote 侧**只**归属 `inline_chat`，
  而插件没问它 —— 这就是 `Kimi-K2-0905` 那一族拿不到的原因。
  **实测**：Remote 骨架 33 → 35 行，新增 `kimi-k2`（`Kimi-K2-0905`）与 `doubao_1_8`
  （`Doubao-Seed-1.8`）。问网关不提供的 function 无害（未知名字被忽略，不报错）。

- **账号池开关不再被「保存模型列表」冲掉**（`fix(client)`）。
  插件有 4 处写 `regions`，其中 3 处都**先展开旧 slot 再覆盖自己管的字段**；只有
  「保存模型列表」那处是**从零重建整个 region slot** 的，而它并不知道 slot 里还有 `pool`
  这个字段 —— 整体替换把账号池偏好冲掉了。症状：**开账号池 → 保存模型列表 → 池被关掉 →
  重开插件显示「未保存」**。
  修法：新增 `nextRegionDirectory()`（`src/status-paths.ts`），展开旧 slot 再用目录字段覆盖。
  **顺带修掉**同一处的另一个受害者：`creditPosition`（积分读数的座位）也一直被冲掉，
  保存模型列表会把读数重置回默认位置。
  > 这与 issue #42 记录的 `wireConfigName` 丢失是**同一类缺陷**：整块替换 slot 时，
  > 保存方不知道的字段就消失了。#42 丢的是 `wireConfigName`（每次保存都 4001），
  > 这次丢的是 `pool` 与 `creditPosition`。

- **同一模型在不同 function 下发布不同显示名时，取最充实的那一份**（`fix(solo)`）。
  上游对同一个 config 在不同 function 下发布不同的 `display_name`（实测：`doubao-for-auto`
  在 `chat_v3` 下为空、在 `solo_coder` 下是 `Seed-Code`），而插件的 wire client 是**先到先得**，
  于是「拥有它的 function 恰好不知道名字」的模型在插件里显示成 config id 本身。
  现在**行归拥有者**（function 决定可调用性，必须不动）、**名字取最充实的那一份**。
  上游对无名字 config 发布的占位符 `-` 不算真名字。

### 行为说明

- **显示名仍以 Remote 目录为准，刻意没有改成 wire 名单的**（issue #46）。
  最初的方案是「以 wire 为准，因为 IDE 渲染的是 wire 的 `display_name`」——
  **这个假设被实测否掉了**：wire 名单与 IDE 名单**32/81 行不一致**，而 Remote 骨架只有 **3/33**。
  原因是 wire 名单**按 function 分片**，插件的 wire client 读的是聊天 function，
  常落在 IDE 选择器并不渲染的那个名字上。代码与回归测试里把这个**被否掉的结论**钉住了，
  以免日后凭「听起来合理」再改回去。

### 测试

- **978 例测试全绿**（`pnpm run test`），其中新增 **17 例**：
  - `tests/catalog.spec.ts`（+6）：显示名保持骨架（钉住被否掉的方案）、提升 wire-only 模型、
    不提升工具/自定义/别名、别名不重复、`isPromotableWireModel` 的五种边界。
  - `tests/solo.spec.ts`（+4）：读 `usage` / `config_source`、上游没说时保持 undefined、
    跨 function 取最充实的名字。
  - `tests/issue46-regressions.spec.ts`（+5，**新文件**）：账号池开关与积分座位在
    每一种写入后都还在、模型目录多问 function、wire-only 模型被提升、
    工具/自定义/别名仍被排除。
  - `tests/solo-remote.spec.ts`：5 处硬编码的 function 列表 URL 改为引用常量。

### 文档

- 新增 [`docs/ISSUE46_DIAGNOSIS.md`](https://github.com/dingminhua/dsh-connect-trae/blob/main/docs/ISSUE46_DIAGNOSIS.md)
  与 [`docs/ISSUE46_REPLY_DRAFT.md`](https://github.com/dingminhua/dsh-connect-trae/blob/main/docs/ISSUE46_REPLY_DRAFT.md)。
- 新增三个只读探针（`scripts/probe-issue46-*.mjs`），只读、零额度，输出诊断与修复后验证的全部结论；
  `scripts/decrypt-block.js` 是从 `probe-toolcalls.mjs` 原样抽出的解密例程，供各探针共用。

### 已知边界

- **取证在维护者本机的 CN 账号上完成。** 名单按账号/套餐裁剪，报告人账号上很可能**真的有**
  `deepseek-v4.1-flash-1017` 这一行（本机没有）—— 它正好落在「骨架排除、wire 有」这一类，
  **修复后应当会出现**，但需报告人升级后确认。
- **新提升的 7 个模型未逐个实测可调用性**（调用会产生额度消耗）。按 issue #19 的既定原则
  「名单的沉默不能证明模型不可调用」，缺的是证据而不是行；但「能否真的调用」仍需实测。
- `kimi-k2` 归属 `inline_chat`，而可调用 function 列表里没有它 —— 它的可调用性尚未取证。

## 4.3.0 (2026-10-22)

> **设置卡片按「账号 / 模型 / 诊断」分栏，模型栏改回全部铺开。**
>
> 卡片原来是一列长页，把两类互不相干的事情混排在一起：运维账号（谁在服务、还剩多少、签到、
> 账号池及其日志）与编辑目录（勾模型、图片输入、上下文预算）。两者连提交语义都不同——账号改动
> 点一下即生效，目录改动是草稿、必须点「保存」——于是保存按钮常常离它要保存的东西隔着三屏。
> 学自同族 `dsh-connect-workbuddy` 的分栏实现。版本号取 **minor**：新增界面与一个只读栏，
> 接口、配置项与请求结构零变更。

### 新增

- **设置卡片按「账号 / 模型 / 诊断」分栏**（`feat(client)`）。
  - 顶部地区那排仍是**作用域**（这张卡片讲的是哪个供应商）；其下新增分栏 tablist（账号 / 模型 /
    诊断），三者共享同一个地区作用域。两排视觉上明确区分：地区是带开关的方框 chip，分栏是设置窗
    口那种下划线 strip——两排方框会被读成一个六选一。
  - 非活动栏用 `hidden` 留在页面里：切栏不重新拉取、不丢未保存的模型草稿、账号池日志不重建；
    `hidden` 同时让非活动栏退出无障碍树，这正是 `role="tabpanel"` 要的语义。
  - 新增只读「诊断」栏：面板名、供应商 id、服务账号（按名字，不打印 id）、访问令牌与重新登录两个
    到期时间、目录模型数与已启用数、账号池与签到支持与否、Raw 会话通道状态，以及上游最近一次错误
    **的原文**（原样引用，不翻译、不概括）。这一栏没有任何会改设置的控件，存在的唯一理由是被整段
    贴进反馈。
  - 签出态不画分栏：那一段说明不会被一个看不见的 tab 藏起来。
  - 文案同时补 en/zh（`row.panel*` / `row.diag*`）；样式新增 `.dsm-trae-panels` /
    `.dsm-trae-panel-tab` / `.dsm-trae-panel` / `.dsm-trae-diag*`。

- **模型栏把所有模型全部铺开，没有内层滚动条**（`feat(client)`）。
  - `.dsm-trae-model-list` 不设 `max-height`，`overflow-y` 也不是 `auto`：唯一滚动是卡片自己的
    页滚。`overflow: hidden` 保留，只为圆角描边——纵向不裁任何内容。
  - **实测**（`tools/panels-shot.tsx`，30 个模型的目录）：`scrollHeight == clientHeight == 1889`、
    `clipped: false`、`max-height: none`、面板内自带滚动元素 `0` 个，保存栏落在页面末尾。

### 重构

- **账号栏抽成 `src/client/TraeAccountPanel.tsx`**（520 行），`TraeUsageCard.tsx` 从 2354 行
  降到 1981 行。拆分是「笨」的那一半：所有判定仍留在卡片里（谁在服务、每行值多少、能不能签到、
  读数放哪儿），账号栏只接收算好的行视图；这样账号表与账号池表读的是同一份判定，不会各说各话。
- 卡片与账号栏共用的格式化/判定（`formatNumber` / `formatDateTime` / `dotStyle` /
  `refreshTokenWarning`）下沉到 `src/client/display.ts`，避免两处各写一份而漂移。

### 修复

- **诊断栏的「每日签到」不再依赖账号池**。原先读 `pool.checkinSupported`，而账号池是**可选功能**，
  没开池的国内账号会显示「本面板不提供」——恰好与事实相反。改为先读签到文档（`status.checkin`）。

### 测试

- `tests/card-panels.spec.tsx`（10 条，新增）：默认落在账号栏、点模型/诊断可切换、非活动栏仍挂载
  （草稿不丢）、恰好一个 `aria-selected`、tab 与 tabpanel 互相指向、切栏不改地区作用域、诊断栏无
  任何可交互控件、签出态无分栏；另加两条：30 个模型全部渲染且列表样式里没有 `max-height` /
  `overflow-y:auto`，「每日签到」按签到文档而非账号池判定。
- 顺带修好受影响的既有卡片测试（`card-test-models` / `card-context-bulk` / `card-promo` 的
  `renderOpen` 先点开模型栏），因为模型控件现在确实在那一栏里。
- 新增 `tools/panels-shot.tsx` + `pnpm panels:shot`：把三个分栏各自渲染成
  `/tmp/panels-preview-<section>.html`（真实中文文案、30 模型目录），页面里的 `#audit` 给出
  面板盒、分栏下划线与模型列表 `scrollHeight`/`clientHeight` 的实测值，用 `--dump-dom` 读回，
  用来证明「没有内滚」而不是靠肉眼。
- 全量 `vitest run` = 79 文件 / 961 测试全绿；两份 tsconfig 均 exit 0；`tsdown` 构建成功。

### 文档

- README / README.en 的卡片特性列表补上分栏一节（含「为什么分栏 = 提交语义不同」与「模型全部铺开」）。

## 4.2.0 (2026-10-21)

> **模型行显示活动优惠徽标：只在上游此刻真在打折时出现。**
>
> Trae 把促销放在模型目录的同一次响应里——remote 目录的 `features.activity_discount`、wire 名单的
> `display_contact_config.activity_discount`（都是 JSON 字符串）。上游发的是**规则**（折扣比例、原价、
> 闲时时段与命名时区），不是文案。插件解析规则、在卡片**每次渲染时**按当前时钟判定，在模型名旁边画一枚
> 胶囊：`5 折` / `闲时 5 折` / `限时 5 折`，悬停给出原价→现价与时段。请求数、请求身份、积分语义全部不变。
>
> 判定放在渲染时刻而不是解析时刻，是因为 `time_windows` 是「Asia/Shanghai 周一到周五 00:00–09:00、
> 12:00–14:00、18:00–24:00，周末全天」这种墙钟时段：若在解析时挑定结论，夜里读到的「闲时 5 折」会在
> 第二天早上继续挂着。实测同一份规则，时钟平移 +0/6/12/24/36h 分别画出 3/5/5/3/5 枚（2026-10-21 18:16）。

### 新增

- **模型行显示活动优惠徽标**（`feat(model)`）。解析 Trae 目录里的 `activity_discount` 规则，按渲染时刻判定后
  在模型名旁边画一枚胶囊：`5 折` / `闲时 5 折` / `限时 5 折`，悬停给出原价→现价、时段与时区。
  - 解析层只留规则、不挑徽标；规则随 `lastCatalog` 持久化，判定在卡片每次渲染时做，胶囊随窗口自动出现和消失。
  - **先信上游的 `current`**（服务端算好的「此刻状态」）：`discount_type !== 'none'` 且折后价真比折前低才显示；
    只有它报「没打折」时才用 `off_peak.time_windows` 按模型声明的时区自己算（跨零点不推断、`start` 含 `end` 不含）。
  - 文案只认上游明说的：只有 `limited_discount` 写「限时」，其余按「补贴 / 闲时」；颜色是插件自己的选择。
  - **不从倍率反推折扣**：那一行本来就显示 `x0.40`，再挂「5 折」是同一句话说两遍。
  - 纯提示：不新增请求、不改计费语义；国际区（订阅制）目录里没有这份数据，显示路径同一条、上游补齐即生效。
  - 详见 `docs/PROMO_BADGE.md`；复算脚本 `scripts/probe-promo.mjs`（只读，不消耗积分）。

### 修复

- **跨 group 去重不再丢促销规则**（`fix(solo-remote)`）。同一次目录响应里，同一个模型在部分 group 带
  `activity_discount`、在部分 group 完全没有，而 group 顺序每次调用都可能不同（issue #23 的同一现象）。
  `preferStrongerRow` 原先只按容量选行（等容量时先到先得），会把带规则的那一行丢掉，导致同一份上游数据
  相邻两次调用一次 1 枚徽标、一次 0 枚。现在选行仍按容量，但把另一行携带的规则**并到赢家身上**；
  没有改成「选带规则的行」，因为那会丢掉 1M Max 档——徽标不能以用户失去上下文预算为代价。
- **活动徽标的两处边界收紧**（`fix(promo)`）。
  - 两条规则评分并列（都没有 `current`、各 1 个窗口）时，原先留先到的那条，今晚有没有徽标就取决于网关的
    分组顺序；改按规则内容的规范化 JSON（键名排序）取定，任意分组顺序结果一致。
  - 上游 `time_zone` 写坏时，判定退回账号时区但悬停仍报那个读不出来的名字；改为报**实际用于判定的**时区。

### 文档

- 新增 `docs/PROMO_BADGE.md`（两处字段位置、逐字抓包、判定规则、与 WorkBuddy #91 的能力对照、实机复核输出）。
- README / README.en 功能列表各加一条「活动优惠徽标」。
- `docs/PROMO_BADGE.md` 按 2026-10-21 17:14 复测校正：wire 侧实测 214 行 / 26 行带规则 / 9 个模型
  （旧记 54 行 / 8 行 / 3 行在打折）；补记判不了的窗口直接丢弃（不推断「全天」或跨零点）、
  `limited` 分支的 `end_at` 未被读取（实测限时活动 `current` 报 `none`，所以「限时」暂不会真的出现）。

### 测试

- 新增 `tests/promo.spec.ts`（20 例）：`enable: false` 丢弃、JSON 字符串形态、两段价格字段（`consumption_rate` /
  `after_consumption_rate`）、窗口过滤与丢弃（缺周几、空区间、越界）、时区判定、坏时区退回账号时区、
  跨零点不外推、`current` 优先、非 `limited` 不写「限时」、无数字不画、以及「同一份规则在框内/框外判定不同」。
- 新增 `tests/card-promo.spec.tsx`（6 例）：胶囊渲染在模型名旁边、三种类型的颜色类、悬停数字、无规则不渲染、
  窗口外不渲染。
- `tests/solo-remote.spec.ts` 补跨 group 去重 4 例：容量与规则并存、评分排序、并列按内容取定、
  同一份数据换 group 顺序结果不变。
- 全仓 **78 文件 951 例**通过；`tsc` 两个工程干净；`build` 通过（CJS 344.00 kB / ESM 426.33 kB）；
  CI（ubuntu + windows）全绿。

## 4.1.0 (2026-10-21)

> **受限网络（企业网只放行少数域名）下「刷新模型 500 / 聊天 4001」的完整修复。**
>
> 链路是三段式的：`solo.trae.cn` 的 CONNECT 被代理拒绝（403）→ 目录 `fetch failed`（刷新 500）→
> 模型丢失 `wireFunction` → 聊天按默认 `solo_work_lite` 发请求 → 模型不在该 function 的 config 名单里就
> 4001 `config_name rejected`。本版对三段各有一处改动：目录 host 回退到聊天网关的同路径（带冷却重试）、
> 目录分组的 function 兜底 `wireFunction`（只认可聊分组）、bridge 对「只带 function」的目录行保留
> resolver 的 `config_name` 大小写（issue #38 的坑）。
>
> 合并 PR #43 前做了对抗性复现，修掉了四处会伤到真实用户的回归——**最关键的一处**：原实现把功能名
> 属于 `solo_agent`/`builder_v3` 的目录行整行丢弃，而受限网络下那正是 9 个只在 `solo_agent` 分组里
> 出现的模型（`gpt-5.5`、`gpt-5.6-*`、`gpt-6-astra`、`glm-5.2`、`kimi-k2.7-code`、`Dola-Seed-2.0-Code`、
> `deepseek-v4-flash-0731`），它们正是 issue #19 修复要暴露的那批、且实测在默认 chat function 下
> 都能正常应答。现在只把非可聊 function **降级清空**，行保留。

### 修复

- **受限网络下模型目录走聊天网关备用 host，目录分组 function 兜底 `wireFunction`**（`fix(cn)`）。修复分三层：
  - **目录 host 回退**：官方 remote host 网络错误 / 超时 / 5xx 时，按序尝试聊天网关的同一路径
    （CN 为 `trae-api-cn.mchost.guru/api/remote/v1`，实测同路径同响应结构）；401/403/404 等语义性拒绝**不回退**。
    进程内记住最近一次**给出了非空目录**的 host。官方 host 失败后进入 5 分钟冷却：冷却期内先走记住的备用
    host、官方 host 排在链尾（备用也挂了时仍有一次机会），冷却到期后官方 host 重新排第一 —— 只把官方 host
    「排在第二」并不能让它被重试，因为循环在第一个成功处返回，所以必须显式冷却重试，恢复的网络才会在
    一个冷却窗口内重新接管。空目录（200-but-empty）既不算成功（不记忆）也不终止链路（继续试下一个 base），
    否则一个还没同步的镜像会永久堵死官方 host。回退只作用于 remote/v1 目录这一个 base；
    `get_detail_param`、`llm_utils_chat` 照旧走各自原有 host。
  - **目录分组 function 归因**：`fetchModels` 不再丢弃 `data.list[].function`——解析时把**可聊**分组的 function
    附到每个模型（同一模型出现于多个分组时按 `TRAE_DIRECTORY_FUNCTIONS` 的实测优先级取，而非请求参数
    `functions=` 的顺序；后者是历史列表，与 wire roster 自己的收集顺序不同，混用会让同一模型在「roster 有没有
    返回」两种网络下拿到不同 function，`solo_agent_remote` 在 Remote 付费门后，优先它会多出 1005）。
    `mergeTraeModelSources` 的 `wireFunction` 优先取 `get_detail_param` 的结论，目录分组兜底（roster 知道
    账号的付费/可用状态，目录不知道）。同一 function 名重复出现时按名分桶保留全部，不再只留最后一组。
  - **非可聊 function 只降级、不丢行**：`solo_agent`、`builder_v3` 是 IDE/Remote-agent roster，聊天通道实测
    4011/4001，所以**不把这两个 function 写进 `wireFunction`**；模型本身**保留**，改由默认 chat function
    调用。把它们整行丢掉等于在本次修复针对的受限网络里重新藏起 issue #19 的成果（详见上方导语）。
    仅带 `wireFunction`（无 `wireConfigName`）的目录行，聊天请求会带上该 function，但 `config_name` 仍由
    resolver 提供（目录 id 只是展示名，网关 `config_name` 大小写敏感，见 issue #38）。默认 function 与
    fallback 模型常量未动。
  - 已知取舍：模型被目录放在 `chat_v3` 分组下、但实际不可聊时，插件仅凭目录数据无法区分，仍会展示，
    聊天失败走现有 4001 提示翻译（诊断入口见 `docs/ISSUE19_DIAGNOSIS.md`）。

### 测试

- 回归用例：host 回退（官方网络错误 → 备用 host 同路径同查询；401 不回退；5xx 回退；**空目录继续尝试下一个
  base 且不被记住**；记住最近成功 host；**冷却到期后官方 host 重新排第一**；显式 baseUrl 钉住单 host）、
  分组 function 归因（可聊分组优先；**同一 function 名重复出现时不丢模型**；容量来自后分组时保留先到先得的
  function）、合并兜底与 `withChatCallableFunctions` 的**降级而非丢弃**、bridge 对 wireFunction-only 目录行
  保留 resolver 的 `config_name`（大小写）、以及受限网络端到端（wire roster 为空时 9 个 `solo_agent`-only
  模型仍然在目录里）。
- 全仓 **921** 例通过，0 skipped；`tsc` 两个工程干净；`build` 通过；CI（ubuntu + windows）全绿。

## 4.0.1 (2026-10-19)

> CN 区模型卡「最大输出」整列空白（issue #42）修复：上游**是**发布输出上限的——`get_detail_param` 的
> CN 80 个 config **80/80** 都带 `model_detail_list[].max_tokens`——但目录合并 `mergeTraeModelSources()`
> 把 wire 侧的 `maxTokens` 丢掉了。这个字段从合并函数诞生那天（1.1.0）起就没被复制过，卡片、
> `/models/refresh` 与 DSH 模型注册因此永远收到「未知」。附带落地同一 issue 的批量请求：整区上下文
> 一键切换两个按钮。

### 修复

- **目录合并带上 wire 的 `max_tokens`**（`fix(catalog)`）。合并时其余字段（contextWindow / maxContextWindow /
  倍率 / reasoning / multimodal / config_name）一路都复制了，唯独漏了 `maxTokens` 一行。修复后 CN 实测
  32 行目录 30 行带值；**仍空白的行是诚实的**——`kimi-k2.8-preview`、`qwen3.8-flash` 这类 TraeCode 通道行
  在 SOLO 名单里没有对应 config，拿不到候选值，宁空白不编造。取值链其余部分不动：`collectModels` 读
  `model_detail_list[0]` 实测无损（71/80 config 的双项 `__dev`/`__max` 上限恒等）。该值是**元数据**，
  请求体照旧不下发 `max_tokens`（上限由 Trae 服务端决定），行为无变化。
- 报告人「想确认的一点」（输出上限是否挂在后面的 detail 项或别的键）已逐项 dump 排除，全文见
  `docs/ISSUE42_DIAGNOSIS.md`，取证脚本 `scripts/probe-cn-maxtokens.mjs`（只读，随仓库提交）。

### 新增

- **卡片模型管理区两个批量上下文按钮**（`feat(card)`，issue #42 附带需求）：「**整区切到 Max**」给本区
  每个带 Max 档的模型一次性写入其 `maxContextWindow`（正是 `applyContextBudgets` 认的精确值），
  没有 Max 档的行不动、已有手动预算保留；「**全部恢复默认上下文**」清空本区预算。二者作用于草稿、
  按「保存」生效，落盘形状与逐行单选完全一致——因此**没有**新增 `contextBudgetMode` 配置键，
  运行时零新分支、旧配置零迁移。报告人数的 18 次点击现在是一次。
- README 新增「最大输出与上下文预算」一节（issue #42 建议 1 换内容采纳：事实已变，文档写明上游发布该值、
  空白行另有其因）。

### 测试

- 新增合并回归用例（修复前必红：wire 行带 `maxTokens` → 合并行必须保留；join-miss 行必须缺席）与
  5 例卡片用例（批量按钮的落盘内容、既有手动预算的保留、两按钮各自禁用条件）。
- 全仓 **901** 例通过，0 skipped；`tsc` 两个工程干净；`build` 通过。修复前后各跑一次实时探针对照
  （0/32 → 30/32）。

## 4.0.0 (2026-10-19)

> 移除 issue #29 的「跟随 Trae 桌面端当前登录」整套机制，连同它派生的两处 UI。
>
> **原因：账号池功能无法兼容原需求。** #29 要的是「插件始终跟着 App 当前的登录走」，而账号池要的是
> 「每个账号都能被长期保留、随时选中、按可用性换号」——池里选中的账号往往正是那个已经不在 App 里
> 登录的账号，它必须照常可用。「跟随当前登录」与「账号池」是互斥的两条规则，只能是后者。
>
> 这是**大版本**：一个配置字段与两处界面被移除。

### 移除

- **设置卡片里的「跟随 Trae 当前登录的账号」开关**。连带删除 `Config.followAppLogin` 字段、每次设置
  生效时的自动重绑、以及启动时的那次跟随。插件不再有「不点也会自己换绑计费账号」的路径。
  该开关默认关闭，所以从未打开过它的用户没有任何行为变化；存过 `true` 的旧配置里的这个键会被忽略。
- **账号区上方的「Trae 已登录 X，但本插件绑定的是 Y。改用 Y」提示条**。连带删除 Host 侧
  `TraeCredentialStore.liveLogin()`、usage 文档的 `appLogin` 字段及其读取路径、`TraeWebAppLogin` 类型。
  usage 文档不再携带这个字段。
- **账号池设置里的「每登录一个账号，就刷新一次」黄色警告框**。账号副本是每次读取就补齐一次的，
  这句「没刷新就换号，上一个账号不会被保存」与实现不符。
- 顺带清掉只服务于跟随开关的 Host 侧 `writeSettings` 写入通道（`settings.update` + revision 冲突重试），
  它的唯一消费者就是那个开关。

### 不变

- **没有显式选择账号时，仍然默认使用 App 当前登录的账号**（`preferred()` 对 `source === 'desktop'`
  的凭据优先）。这是本次移除后仍然保留的「跟随」行为，且不需要任何开关。
- **账号副本机制不变**：本机每个 Trae 登录都会被复制成自己的一份（`~/.dsh/.trae-auth.<region>.json`），
  换号不会顶掉任何账号，之前的账号仍可被重新选回来。

### 测试

- 删掉随功能退役的用例：`auth.spec.ts` 的 `liveLogin()` 三态、`web-status.spec.ts` 整个
  `app sign-in follow hint (issue #29)` describe、`card-accounts-table` 的提示条两条、`card-pool` 的
  警告框一条。`card-styles` 的遮罩用例改用 `showPointsInMainUi` 开关驱动。
- 全仓 **895** 例通过，0 skipped；`tsc` 两个工程干净；`build` 通过。

## 3.10.2 (2026-10-19)

> 设置页的账号列表**先出、积分后补**。打开卡片原本要等**一整份**用量文档组装完才画第一笔：那份文档的
> 尾巴上挂着「逐账号读上游余额」和「逐账号读签到状态」，每个账号一次网络往返，单次超时 30 秒、没有重试，
> 上游一慢就层层等待——这正是兄弟插件 dsh-connect-workbuddy 的 issue #77（实测 30–60 秒才看到账号）。
> Trae 这边同一份文档里 `poolMembersOf` 甚至被调了 **4 次**（`members`、`effectiveMemberAccountIds`、
> `memberNames`、`otherAccounts` 各一次），签到那条路还要再触发一次，所以同样的机器上比 workbuddy 更慢。
> 本版把首屏与「测量」拆开：首屏只用本机已存的东西，测量结果随后补上。

### 修复

- **账号列表不再等上游余额**。`GET /usage?region=…&detail=fast` 返回一份只用本机状态的「首屏文档」：
  `store.current()` 读已存凭据（不做网络刷新）、账号行来自新增的 `localMembers`（就是请求路径本来就在用的
  `localPoolMembers`，零上游调用）、签到状态来自本进程已测过的缓存。**实测 0 次上游请求**，本机 1.3 秒的
  完整文档变成毫秒级首屏。
- **卡片分两笔画**：先请求 `detail=fast` 上屏，再请求完整文档补齐积分/签到/模型探测结果。首屏文档**永不
  覆盖**已经在屏的完整文档——否则每次轮询都会把积分闪回「—」。
- **首屏之前不再谎称「未登录」**。旧代码在 `statusByRegion` 里预置了一份 `signed-out` 占位文档并直接渲染，
  于是整段等待时间里已登录的用户看到的是「去登录」引导；现在状态表初始为空，未拿到任何文档时显示新增的
  「正在加载账号…」，真正的 `signed-out` 文档到了才显示登录引导。
- **完整文档故意保持不变**：`detail` 缺省、或值不是精确的 `fast`（比如大小写写错、拼成 `fastest`）时一律
  退回完整文档——宁可慢一会儿，也不能给出一份更空的卡片。
- Host 侧配套：`TraePoolDeps` 新增可选 `localMembers` / `cachedCheckinState`，`src/index.ts` 里分别接到
  `localPoolMembers` 与新增的签到状态缓存（`CHECKIN_CACHE_MS = 10 * 60_000`）。老版本 Host 没有这两个
  dep 时，首屏文档**省略** pool 段而不是回头去付那次昂贵读取。

### 测试

- 新增 `tests/issue77-fast-first-paint.spec.ts`（11 例）：首屏文档的上游调用数为 0、用的是 `current()`
  而不是 `resolve()`、缺 dep 时省略 pool 段、`detail` 缺省/拼错一律退回完整文档。
- 新增 `tests/issue77-card-first-paint.spec.tsx`（3 例）：完整文档还在路上时账号行已经上屏、未拿到任何
  文档时显示「正在加载账号」而不是「未登录」引导、迟到的首屏文档不会覆盖已在屏的完整文档。
- 全仓 **902** 例通过，0 skipped。

## 3.10.1 (2026-10-19)

> 「一键签到所有账号」下线。Trae 限制**每台设备每天只能签到一次**：本机任一账号签过之后，这个按钮
> 对整批账号在当天剩余时间里只能是灰的——一个永远点不动的控件，还得在下方专门写一句话解释它为什么灰。
> 单账号签到仍在名册表里，那才是能真正执行的入口。

### 变更

- **移除账号池动作行里的「一键签到所有账号」按钮**，动作行现在只剩「一键测试所有账号」。连带移除
  批量签到的请求逻辑（`runCheckin`）、`busy` 的 `checkin` 态、签到进行中的状态行，以及只服务于这个
  按钮的 8 个文案键（中英各一份：`poolCheckinAll` / `poolCheckingIn` / `poolLogCheckinStart` /
  `poolLogCheckinClaimed` / `poolLogCheckinAlready` / `poolLogCheckinFailed` / `poolLogCheckinDone` /
  `poolActionNoteCheckinDevice`），并删掉卡片里已不可达的 `checkin-unsupported` 409 分支。
- **单账号签到不受影响**：名册表（「Trae 账号」表格）的签到列仍按账号逐个签到，签到列的状态文字与
  本机设备限制提示照旧。
- Host 侧 `?action=checkin` 路由与 `checkinSupported` 字段保留不删：浏览器里可能还有旧的 client
  bundle 在调它，删掉会让它们直接 503。新卡片不再调用该 action。

### 测试

- `card-pool` 的批量签到用例改为断言按钮缺席：不再渲染 `poolCheckinAll`、不再出现「本机今日的签到
  已用掉」提示行；同时保留「成员为空」「面板无免费模型」两条原因断言，确保这次删除没有顺带删掉测试
  按钮的说明。全仓 **888** 例通过，0 skipped。

## 3.10.0 (2026-10-18)

> 本版把「账号在本机到底存了几份、删一个账号到底删掉了什么」讲清楚并做对：本机每个 Trae 登录都会
> 自动变成插件的一份副本，卡片只显示、也只使用副本；「删除」现在也真的落到 Trae 应用本身（连同它在
> `storage.json` 里的登录一起注销，改写前留备份、应用运行中则拒绝并点名）。另外修掉了一批让测速与
> 池子「看起来坏了」的问题：目标模型不在已启用列表时的假 4001、重启后立刻测速的 4001、一处点击
> 两条日志、一次整批等待才上屏。默认测试套件不再有 skipped。

### 新增

- **本机每个 Trae 登录都会自动变成插件的一份副本，卡片只显示、也只使用副本。** Trae 应用只有一个
  登录槽，下次登录就把上一个覆盖掉；插件改为每次刷新（读账号列表）时把本机现有登录**镜像**成自己的
  副本，因此换号不再丢号：已有副本的账号**不动**（副本里可能是插件刷新过、比应用更新的令牌）；没有
  副本的本机登录**补建**一份，写进该区域自己的凭据文件；卡片与账号池只列副本，来源统一显示「插件副本」。
  镜像在插件加载时就跑一遍（三个面板各一次），不必等用户点开那个面板。
- **一张卡片上同时支持多号**：登录 A 号后刷新 → 生成 A 副本；在 Trae 里换 B 号后刷新 → A 的副本仍在、
  B 也生成副本，池子里两个号都能用。
- **设置区写明了「登录一个号就刷新一次」这条规则。** 卡片顶部的账号说明与账号池设置区都提示：Trae 只有
  一个登录位，登录任意账号后要刷新一次（打开卡片或点「重新检测账号」），插件才会把这次登录保存成副本；
  没刷新就换号，上一个账号不会被保存——它会被 Trae 里的新登录覆盖。设置区是一条警示框，因为漏掉这一步
  的代价是静默丢号。
- **导出 / 导入也只针对副本。** 导出写出去的是**插件自己保存的副本**令牌（`copyOf`），不再从合并视图里
  取 Trae 应用那一份；导入的账号一律作为**插件副本**写入本区域的凭据文件，不触碰 Trae 的
  `storage.json`。界面文案同步写明「账号副本」。
- **账号池的每一行只有一个销毁动作：「删除」。** 原来的「移除」被整体撤掉——它只改成员草稿、不动本机
  凭据，和「删除」并排出现时是同一个坑的两条岔路，用户反复把它当成「删不掉」。删除 = 插件副本 +
  Trae 应用登录一起清（见下一条）。路由 `?action=remove` 与 `removeOne` 仍保留不删：浏览器里可能还有
  旧的 client bundle 在调它，删掉会让它们 503；新卡片不再使用。

### 变更

- **「删除」现在也落到本机：连 Trae 自己那份登录一起注销，并留备份。** 上一版只删插件自己写的
  `~/.dsh/.trae-auth.*.json`，可账号同时也登录在 Trae 应用里（桌面 `storage.json` 的
  `iCubeAuthInfo://icube.cloudide`），Trae 每次都会把它再报上来，于是行永远回来。现在 `deleteAccount`
  先删自己那几份，再改写各版本 `storage.json`（删掉该键、从 `iCubeAuthInfo://usertag` 里摘掉该
  userId、其余键原样保留），为此 `decrypt.ts` 补了 `encryptTraeStorageValue` / `traeStorageValueType`
  （同一套固定盐值 AES-128-CBC，与解密器互为逆运算）。
  - **应用开着就不写**：Trae 把 `storage.json` 放在内存里、退出时回写，运行中改写一定会被覆盖。新增
    `src/trae-process.ts` 的 `probeRunningTraeApps`（macOS/Linux 读 `ps`，Windows 读 `tasklist` 保守判定），
    运行中的版本进 `blockedApps`，卡片写明「先完全退出 X 再删」——这是用户能自己执行的下一步，而不是
    一个读不懂的失败。进程名互为前缀（`Trae` vs `Trae CN`），匹配按最长优先并消费已匹配项，否则只开
    Trae CN 时会误报国际版在运行。
  - **可回退**：改写前在同目录留 `storage.json.dsh-backup-<时间戳>`，写后回读校验，`encoded` 还在就
    视为失败（可能被别的写入者覆盖）。
  - 返回值扩展为 `{deleted, stillSignedIn, hadCopy, signedOutApps, blockedApps}`；`deleted` 的语义从
    「插件不再持有」升级为「**本机任何地方都不再持有**」。`stillSignedIn:true` 时卡片不再谎报成功，
    而是按 `hadCopy` 区分「已删副本但仍登录在 Trae 里」与「本来就没有副本，只存在于应用登录」。
  - 删除的进行中态是瞬时 in-flight 集合（沿用「成功后按钮不能一直转圈」的教训）；设置落盘失败时报错且
    **不**写成功日志——否则下一次刷新就把账号带回来，与日志互相打脸。
- **成员关系只有一个写者：卡片。** Host 侧的 `removeOne` 只忘掉这条测速记录（成员关系不在它那里），
  卡片负责把 `regions.<面板>.pool.memberAccountIds` 落盘，写完读回校验；开关 / 目标模型 / 测试体积
  一律按**已保存值**原样写回（它们是「改完要保存」的偏好，不该被一次移除顺带提交）。草稿的重置从
  「整份设置一变就全量回滚」拆成**按字段**重置，因此这次落盘不会把用户正在编辑、尚未保存的开关或
  目标模型悄悄改回去。
- **「派单中」只在池开启且这一行确实是池成员时显示。** 池子被清空时 Host 会故意回退到面板绑定的账号
  继续计费，于是那个账号的 `current` 仍为 `true`，卡片照旧给它打上「派单中」，与同一屏上方「尚未勾选
  任何池成员」互相打脸。手动模式（池关闭）下绑定就是答案，徽标照常显示。
- **无副本的残留成员行不再冒充正常账号。** 设置里仍保存、但本机已没有任何登录的成员（`reachable:false`）
  原来有绿点和空白说明，读起来像「插件没建副本」。现在名字回退成 id、点变灰、带「本机无副本」标签
  （`row.poolNoCopyTag`），一眼能认出是残留并点删除清掉。

### 修复

- **池子的「目标模型」不在已启用模型列表里时，测速会假报「上游不提供」。** Trae 把它答成
  `4001 config_name rejected`，卡片再把它渲染成「所有已选成员当前均不可用」，于是每个账号都像是坏的。
  根因是同一个模型在两套目录里各取一半：目标模型的下拉来自**完整**目录，而请求走的是**已启用**子集
  （`enabledModelIds`）——子集里没有该模型的行，桥接层就拿不到它所属的 SOLO function，只能按默认
  `solo_work_lite` 发送；`Doubao-Seed-Code` 只被 `solo_agent_remote` 收录，于是稳定的 4001。现在启动时的
  wire 解析表**登记合并目录里的每一行**（`configName = wireConfigName ?? id`，并带上 `wireFunction`），
  不再只登记「wire 名与显示 id 不同」的行；显示名回退按**先到先得**，避免同名（`Seed-Code`）互相覆盖。
  桥接层另外在目录行只带 config_name、不带 function 时**从解析表借用 function**——仅当两边 config_name
  一致，不一致时保留目录答案。
- **重启后立刻点测速不再 4001。** wire 表要等宿主刷新模型列表才会填上，这段时间里探针仍然只能按默认
  function 发送。池子的「测速 / 一键测试」与「测试模型」现在在 wire 表未解析时先补一次目录发现：失败
  不阻断，探针照旧报告上游的真实答案。
- **测速不再「卡住」：按行流式读取 + 3 分钟硬超时。** Host 的 `action=test` 本来就是一行一个账号的
  NDJSON，卡片原来 `await response.text()` 才解析，等于整批跑完才一次性上屏；改 `testLinesOf()` 用
  `response.body.getReader()` 边到边解析，每个账号测完立刻出现，`response.body` 缺失时回退 `text()`。
  另外加 `TEST_TIMEOUT_MS = 180_000` + `AbortController`：连接被重启/断流吊住时（Host 重启后旧页面
  开着的请求就是这种）按钮原来会永久禁用、只能刷新页面；现在到点自动取消、按钮恢复，日志给出
  `row.poolLogTimeout`。
- **一次点击只记一条测速日志。** Host 的 `test` 流先逐账号推 `{row}`，末尾再推一份 `{rows}` 汇总重复
  同样的行；卡片把两处都当新结果，于是一次点击出现两条「某账号：正常。」。现在按 `accountId` 去重，
  第二次只刷新单元格、不再记日志（单号测速路径同样去重）。
- **移除之后按钮不再永远停在「移除中…」。** 移除成功后写下的标记，与按钮显示「移除中…」读的是同一个
  状态，于是按钮从此一直是转圈的禁用态——点成功了也长得像点坏了。现在进行中的账号只在一个集合里停留
  到本次请求结束，结束后按钮恢复。
- **幽灵成员没有存名字时不再渲染成空行。** 行名回退到它在设置里被索引的 id，用户才能找到并删掉那份副本。

### 构建

- **默认测试套件不再有 skipped。** 旧的 `tests/card-shot.spec.tsx` 是 `CARD_SHOT=1` 才跑的手动截图工具
  （写 `/tmp/card-preview.html`、要靠 headless Chrome 量几何）。它被默认 glob 收集，导致 `pnpm test`
  永远报 **1 skipped**，「全绿」因此不再等价于「全都跑了」。现移到 `tools/card-shot.tsx`（不匹配
  `tests/**/*.spec.*`）、去掉 `describe.skipIf`、新增 `vitest.card.config.ts` 与 `pnpm card:shot`；
  `tools/**/*.tsx` 纳入 `tsconfig.client.json`，仍受 typecheck 保护。

### 测试

- `auth` 两例锁定删除语义：① 「连应用登录一起删（并留下备份）」——断言 `signedOutApps:['cn']`、
  插件副本与桌面登录都不再含该账号、目录里恰有一份 `dsh-backup`、之后再登录会被重新镜像；② 「应用
  运行中拒绝并点名」——断言 `deleted:false` / `blockedApps:['cn']`、桌面文件原样、无备份、插件副本仍被删。
- 新增 `trae-process` 4 例覆盖进程名前缀歧义（只开 `Trae CN` 不误报国际版、只开 `Trae` 不误报 CN 等）。
- `solo-bridge` 3 例锁定 wire 表：给**每一行**都登记 function（含 id 即 config_name 的 `Doubao-Seed-Code`）、
  同名显示名先到先得、目录行缺 function 时借用解析表的 function 且 config_name 不一致时不借。
- `card-pool` 覆盖：删除语义 9 例（无 `deleteSupported` 时不渲染删除、成功落盘与日志、`hadCopy` 两种
  措辞、运行中提示退出应用且不写设置不刷新）、成员移除 6 例、徽标语义 3 例、流式与超时 2 例、日志去重、
  幽灵成员名字回退、无副本行的标签。
- 全仓 **889** 例通过，0 skipped。

## 3.9.2 (2026-10-18)

### 新增

- **批量按钮被禁用时在行内说明原因**：「一键签到所有账号」「一键测试所有账号」变灰时，动作行下方
  直接写出为什么——本机今日已签到 / 面板里没有可解析出的目标模型 / 一个成员都没勾。此前只是一个
  不可点的按钮，看不出缘由。

### 修复

- **签到列不再渲染永远点不动的按钮**：已领取 / 本设备今日已用原本各带一个灰色死按钮，现在只留状态
  文字；账号名册表同样处理（不可再签时渲染文字而不是禁用按钮），信息不丢。
- **池工具行与导入 / 导出区不再各印一遍标题**：两处原本都写了「导入 / 导出账号」，现在是同一行一个
  标题加两个按钮，并去掉多余的分隔线。
- **放弃 / 保存的按钮尺寸**：不再套用行内小按钮的紧凑内边距，显式声明为与卡片其它按钮一致（高度
  32px、13px 字），不再依赖某条规则「缺席」才正确。

### 变更（卡片外观）

- 池成员表下的勾选说明句删除；卡头补回 12px 下边距，表格分隔线不会贴着标题。
- 保存条改与模型区底部同款：左侧「鼓励一下 ★」，右侧放弃 / 保存；其下的面板说明文字删除（三面板
  tab 已写明各自独立）。

### 测试

- 全仓 **849** 例通过（另有 1 例是 `CARD_SHOT=1` 才跑的截图用例，默认跳过）。新增：批量按钮禁用
  原因 3 例、死按钮移除 7 例（断言「按钮缺席 + 状态文字在场」，含名册与池两张表），`card-checkin`
  的 5 例改写为同样的断言方向。

## 3.9.1 (2026-10-18)

> **3.9.0 从未发布到 npm**（发版时卡在 OTP 认证），本版本是同一套账号池功能加上 tag 之后
> 的十三处修正与重排。功能面见下面的 3.9.0 段；这里只列 3.9.0 tag 之后的改动。

### 新增

- **测试请求体积**（`regions.<面板>.pool.probeInputTokens`，默认 `0`）：测速时向上游发多少
  文本。`0` 是**一个词的最小探针**，其余选项 1 万 / 2 万 / 3 万 / 5 万 / 10 万 token。默认
  保持最小而不是「像真实对话」——填多少就扣多少积分，插件没有证据说明 Trae 在小请求上会
  误判，就不该让默认值替你花钱。老 Host 不认识这个字段时，卡片**不渲染这一行**（否则保存
  必然读回失败）。
- **读余额前按需刷新 token**：单个账号的凭证过期后，读它的余额/签到/探针会先刷新一次
  （同一账号并发只刷一次，失败时不重试而是返回旧凭证让上游如实 401）。此前只有「当前
  绑定」的账号会被刷新，池里其他账号过期后余额永远是空的；现在读不到余额的行会明确标
  「登录已失效」，而不是只显示一个 `—`。

### 修复

- **「本机今日已签到」是设备级事实，不是账号级**：Trae 的每日签到绑在 `x-device-id` 上，
  同一台机器第二次签到必被 9095 拒。此前按账号记账，于是池表里第二个账号照样给一个「签到」
  按钮——点了注定失败。现在任一账号当日已领即视为整台机器已用：其余行的按钮禁用、状态写
  「本设备今日已用」，「一键签到所有账号」同样禁用并说明「一台设备一天一次」。
- **无签到面板的行列数错位**：表格换成四列时，行里仍渲染五个格子，动作按钮被挤到第二行。
- **绑定下拉里列出幽灵账号**：设置里存着、本机已无登录的账号没有凭证，选中后什么都不会
  发生；现在从「手动选择计费账号」里剔除（仍留在成员表里可移除）。
- **刷新失败改为五分钟退避**：被吊销的账号每轮轮询都触发两次注定失败的上游刷新。
- **`tokenExpired` 只在真的读不到余额时上报**：不再出现「登录已失效」与有效余额并排。
- **药丸开关只作用于设置行**：它曾被写成全局 `.dsm-trae-switch input`，导致面板 tab 里的
  开关也长成药丸；配色也改用能分清明暗的令牌（此前取到的 `brand-primary` 在浅色主题里近黑）。

### 变更（卡片外观）

- **池区块按参考卡片重排**：顶部只留动作行（一键签到 / 一键测试 / 重新检测），成员表自成
  一张卡（卡头装「已选 N / M」+ 全选 / 清空），每格都是「主行 + 灰副行」，账号管理控件放进
  虚线工具区，保存行移出设置盒并与「鼓励一下」同排。不再有第二张账号表重复同样的名字、
  积分和签到状态。
- **一套尺度**：内边距 14 / 10，圆角 14（面）、10（面内的盒）、999（药丸），字阶 10–14，
  区块用分隔线而不是再套一层框，同一行各格首行对齐。
- **成员状态写成字**：「已在池中」/「未入池」不再只靠勾选框表达；勾选框的 label 只包 input，
  点账号名不会改计费对象。

### 测试

- 全仓 **841** 例通过（3.9.0 tag 时为 809）。新增：`tests/card-shot.spec.tsx`（用真实组件
  渲染成静态页 + 几何审计 + Chrome headless 截图，`CARD_SHOT=1` 才跑，CI 零副作用）、
  尺度守卫（间距变量、圆角白名单）、设备级签到的三条断言（含反向验证：改回按账号即失败）。

## 3.9.0 (2026-10-18)

> **账号池：多账号不再只是「列出来让你手点」。** 本机读完几个账号之后，可以打开一个
> **按规则自动选号、请求失败自动换号**的池（默认关闭）。此前多账号的全部能力止步于
> 「卡片把还有额度的账号列出来，你自己点一下切过去」——额度耗尽发生在一次对话中途时，
> 你只会看到一条失败，然后回去点按钮、再重发。这个版本把「谁付钱」变成一条可以委托给
> 插件的规则，同时**不偷偷替你换计费对象**：池默认关闭，打开它本身就是一次显式选择。

### 新增

- **账号池（逐面板，默认关闭）**：`enabled` / `targetModelId` / `memberAccountIds` 三个字段
  落在 `regions.<面板>.pool`。名单是**显式 opt-in**（默认空，空名单意味着「谁都不服务」，
  而不是「全员」）。

  | 规则 | 为什么是这个顺序 |
  | --- | --- |
  | 先排除不可用 | `credential-rejected` / `plan-gated` / `not-found` 永久出池（这三种都不是「等一会儿就好」）；`rate-limited` / `out-of-credit` / `unavailable` / `failed` 在重试时间后回池；`model-busy` 用 2 分钟短时钟 |
  | 再优先快到期 | 同样是额度，先花掉 3 天内会过期的那部分，否则它过期后等于没拿到 |
  | 然后比可用额度、token 新鲜度 | 额度高者先；同额度取 token 更新者 |
  | 最后按账号 id 兜底 | 排序必须是**全序**，否则卡片与路由器会在两行之间来回抖 |

- **失败换号（真实请求路径）**：一次请求最多试 3 个账号。只有**账号级**失败才换号
  （`authentication` / `hard_credit` / `soft_rate` / `server`）；`not_found` / `client`
  不换——模型 id 写错换号只会把同一个错误烧两遍，还会冤枉一个没机会服务的账号。换号
  仍然失败时，错误消息尾部会带一句**为什么没有别的账号能接**（全部试过 / 剩余全被排除
  + 原因），而不是只留一个裸的上游错误。
- **实盘失败落盘**：换号过程中学到的结论以 `live-request` 探针写进
  `$DSH_HOME/.trae-pool.<面板>.json`（0o600、原子写、永不抛错、**不存任何凭证**），
  卡片能分辨「批量测出来的」与「真实流量告诉我的」。
- **卡片上的池区块**：成员表（草稿勾选框、状态点、当前计费徽标、在池标记、排除原因、
  **通用积分**列并标注 Work 不可花、探针结论 + 相对时间 + 模型作用域、签到列只在支持的
  面板出现、行内测速/移除）、幽灵成员（设置里存着但本机已无登录，仍渲染成可移除的行）、
  「全部签到」与「全部测速」（NDJSON **逐行**返回，跑一个显示一个）、目标模型选择
  （`''` = 自动挑免费模型；已下架的模型单独成一个选项并给「切回自动」按钮）、保存/放弃
  草稿与未保存徽标、活动日志。
- **三条路由**：`POST /plugins/dsh-connect-trae/pool?action=checkin|test|remove`
  （`test` 走 `application/x-ndjson`）。守卫：仅 POST（405）、仅环回来源（403）、池不可用
  （503）、`action` 必须可解析（400）、`accountId` 必须是 24 位十六进制（400，且**在任何
  写入或上游调用之前**校验——这个 id 会进文件名与凭证查找）、空池 409 区分 `no-members`
  与 `no-live-members`、签到不支持的面板 409 `checkin-unsupported`（**在花掉一次只能失败
  的请求之前**）。

### 修复

- **`checkinSupported` 按面板判定**：只有国内版有个人签到活动（国际版与企业版网关直接
  404）。此前没有任何地方表达这件事，卡片只能靠「请求失败」来发现。
- **`toCredits` 补 `endpoint`**：Trae 的额度分 General（SOLO 聊天实际扣的）与 Work（够不到）
  两个桶。池的排序与卡片显示统一用 **General**，此前只能拿到两桶之和——一个 Work 余额很
  大、General 已空的账号会排在一个真能服务的账号前面。

### 测试

- 新增 **5 个文件 / 112 例**：`tests/account-pool.spec.ts`（56：排序全分支、出池规则、
  冷却时钟、`billableMembers`、`resolveTargetModel` 的 stale 不给 id、批处理串行与流式、
  9095 中止整批、落盘合并规则、`parseUpstreamResetAt` 无时区一律 undefined）、
  `tests/account-pool-store.spec.ts`（20：往返/合并/按面板隔离/坏 JSON/版本不符/读时修补/
  文件不含凭证/池文档组装与幽灵成员）、`tests/account-pool-route.spec.ts`（14：五种拒绝、
  坏 id 时上游调用次数为 0、NDJSON 三行、409 两种空池、签到不支持时零次 claim）、
  `tests/account-pool-failover.spec.ts`（12：轮转压倒绑定、清空恢复绑定、**refresh 落在被
  轮转的账号上**、企业店拒绝个人轮转、shim 只在账号级失败换号、三次上限 + shortfall 文本、
  池 hook 抛异常仍正常作答）、`tests/card-pool.spec.tsx`（10：草稿勾选→写 `regions`、
  放弃还原、stale 目标、签到列按能力隐藏、NDJSON 增量渲染、幽灵成员可移除、**以及「区块里
  每个 class 都真有样式规则」**——这条守卫此前只覆盖输入框读数，池区块曾在零 CSS 的情况下
  通过全部行为断言）。
- 全仓 **823** 例通过（3.8.1 为 711）。

## 3.8.1 (2026-10-18)

> **signed-out 不再吞掉账号列表。** 2026-10-18 的现场报告是「本地突然刷不出账号了」：
> 绑定的账号 access token 过期、refresh 被上游 401，这本身是要重登的凭据问题；真正致命的是
> 卡片在 `signed-out` 状态下把整张账号表藏起来、只留一行状态——明明列表里还有一个可用账号，
> 屏幕上却一个都看不见，而唯一能自救的那一下点击（改绑另一个账号）在界面上不存在。
> 本版修复这条恢复路径。3.8.0 从未发布到 npm，所以本版即「3.8.0 全部内容 + 本修复」。

### 修复

- **账号面板 signed-out 时仍列出账号名册**（`src/client/TraeUsageCard.tsx`）：渲染门控从
  `status !== 'signed-in' || accounts.length === 0` 改为 `status !== 'error' && accounts.length > 0`。
  Host 在「有名册但绑定的账号用不了」时回的就是 `signed-out` + 原因 + 名册——三者同一条响应，
  此前名册被状态丢弃。改绑完成后原因仍单独显示在表格下方一行，不再连带吞掉账号行。

### 测试

- 新增 1 例（`tests/card-accounts-table.spec.tsx`）：断言 signed-out 时原因可见、表头与两行都渲染、
  已绑定行标为当前且不重复给按钮、**另一行的绑定按钮点击后确实写入 `accounts.cn`**。
  变异验证：把门控还原成 `=== 'signed-in'`，恰好只有这一例变红。
- 全仓 **711** 例通过（710 + 1）。

## 3.8.0 (2026-10-18)

> **本版未发布到 npm**（tag `v3.8.0` 与 GitHub Release 已建、不可移动；发布被 npm 2FA 的
> PUT 401 挡住）。其全部内容随 3.8.1 一起上线，以下保留原文。

> **国内区多了一个面板：企业版。** 同一张 CN 凭据若属于 `tob_online` 租户，会被两个网关
> 同时服务——消费池扣个人积分，租户池扣企业额度。同一模型、两种付费方，所以「谁付钱」
> 必须由你选，不能由插件猜。同时修好 `config_name` 大小写导致的 `4001`，以及企业网关
> 用 HTTP 200 + `event:error` 拒绝时被当成「这轮助手什么都没说」的问题。

### 新增

- **卡片新增「企业版」面板**：供应商开关从「按区域」改为「按面板」，国内版、企业版、
  国际版三者并列，各有**独立开关、独立账号绑定、独立模型选择**。

  | 面板 | provider | 默认开关 |
  |---|---|---|
  | 国内版 | `trae` | 开 |
  | 企业版 | `trae-enterprise` | **关**（原来两个面板的用户不受影响） |
  | 国际版 | `trae-global` | 开 |

  关掉企业版不会影响国内版；两个 CN 池的模型选择也不再互相覆盖。企业版默认关闭，
  因为纯个人账号用不了企业池——默认放开等于给所有人塞一条一用就失败的 provider。

- **`trae-enterprise`（显示名「Trae 企业版」）**：现在 `cn` 区并列发布两个 provider：

  | provider | 计费池 | 说明 |
  |---|---|---|
  | `trae` | 消费 SOLO | 行为与此前完全一致，永不碰企业网关 |
  | `trae-enterprise` | 企业租户 | **不回落**，失败如实报错 |

  `TRAE_PROVIDER_IDS` 描述每个区发布哪些 id，`routeOfTraeProvider` 把 id 映射到计费池；
  **路由在构建 provider 的客户端时固定**，不存在「按调用猜一次」。shim 为每个 provider
  提供一条 bearer 路由并按 bearer 分派，未知 token 直接 401，不会退回第一条路由。

### 修复

- **计费账号与卡片显示可能不是同一个（本版最重要的一个）**：`accounts()` 从**已经为展示
  过滤过**的列表推导 `selected`，而 `current()` 从**全量**登录里解析真正计费的凭据。
  开着 `hideTenantAccounts` 且企业号排序在前时，两者分歧——卡片高亮个人号，聊天扣企业池，
  而卡片里的 `rescanAccounts` 还会把这个错误绑定**存下来**。现在 `inUse` 拆成两个入参：
  显式绑定走全量（展示过滤不得缩小「用户选的号」的查找范围），无绑定时默认值走过滤后列表
  （隐藏企业号是计费决定，不是展示细节）；`current()` 与 `accounts()` 传同一对参数，
  结构上不可能再分歧，正在计费的账号也永不会被从列表里隐藏。

- **`deepseek-v4.1-flash` 等模型报 `4001`（`param is invalid`）**：网关的 `config_name`
  **区分大小写**，而 Remote 目录给的是小写、网关只认 `DeepSeek-V4.1-Flash`。三处一起修：

  1. `modelConfig` 补上 `wireConfigName`。DSH 设置通道用它重建文档，未声明的字段会在
     **每次保存时被丢掉**——映射一丢，该模型就要等到下一次发现才能用。
  2. `fetchModels` 改为从**客户端所钉的那条网关**读名录。两个池的名录不同
     （`DeepSeek-V4.1-Flash` 只有企业池列），原本钉在企业池的客户端去读消费池名录，
     永远发现不了自己池的独占模型。
  3. `TraeSoloBridge` 查表改为大小写不敏感，映射都落空时退回目录行自己的 id。

- **企业网关的拒绝形态**：它是 **HTTP 200**，但首帧是 `event:error`（`code 4001`）。
  现在会被转成真正的客户端错误，正常流则逐字节重放给调用方——否则拒绝会表现成
  「这一轮助手什么都没说」。

- **企业网关要求每次调用带 `session_id`**，而消费网关会拒绝带它的请求体，所以只在该路由上加。

### 自测

- 企业版相关新增 **38** 项（`enterprise-provider` 17、`card-enterprise-panel` 9、auth 租户
  作用域 4、web-status 过滤 3、catalog 费率 1、solo-bridge 错误码 1……详见 PR 描述第 3 节）。
  覆盖按 bearer 分派、`session_id` 只在该路由、200/`event:error` 识别、流原样透传、
  名录按路由读取、大小写映射与 schema 往返、租户账号作用域、4222 可读等。
- 计费一致性新增 2 例：`accounts()` 里 `selected` 的那一行必须就是 `current()` 计费的那个账号；
  被隐藏的账号正在计费时仍须留在列表里。两例在修复前均变红（`expected 'tenant-user' to be 'personal-user'`）。
- 用真实 `tob_online` 帐号实测：企业路由返回 PONG、带 `session_id`、个人 `consumed_amount` 不变。
- 全仓 **710** 例通过，双 tsconfig 类型检查通过。

## 3.7.1 (2026-10-18)

> **对齐 DSH 0.2.1-rc.2，并把发布后核验收敛为一条命令。** 宿主 rc.1 → rc.2 对本插件消费的
> API 是**零变化**（逐字节核对确认），所以本版没有行为改动——它做的是两件事：把开发树钉到
> 用户实际运行的那份宿主上，以及让「npm 上的包是否等于 tag 指向的源码」不再依赖手工核对。

### 变更

- **对齐宿主 DSH 0.2.1-rc.2**：13 个 `@deepseek-ai/dsh-*` devDependency 从 `0.2.1-rc.1`
  推进到 `0.2.1-rc.2`。`cordis` / `schemastery` / `pi-ai`（仍 `1.1.0`）均未变。
- **peer 范围无需改动**：`0.2.1-rc.2` 对 `>=0.1.7-rc.1 <0.3.0-0` 已判通过（实测）。

### 新增

- **`pnpm run verify:release`**（`scripts/verify-release.mjs`）：把 RELEASING.md 第 8 步
  从手工核验变成一条命令，21 项检查一次做完 —— tag 版本、tag 之后的提交、工作树状态、registry 收录、
  `latest` 指向、**发布包每一个文件**与 tag 逐字节比对、`lib/` 由 tag 源码重建后比对。
  退出码即结论：`0` 一致 / `1` 不一致 / `2` 前置条件不满足。

  > 手工版本的三个已知盲点被闭合：核对清单只写了 8 个文件而发布包有 15 个
  > （`icons/`、`docs/assets/`、`scripts/verify-windows.mjs` 从未被核对）；
  > 拿本地 `lib/` 当基准会掩盖「构建自未提交工作树」；`git show` 默认按 UTF-8 解码，
  > 把 PNG 当文本会得到假的不一致 —— 本脚本第一版就踩了这个坑，三个图片文件全部误报。

### 文档

- RELEASING.md 第 8 步改为脚本优先，手工等价步骤保留在折叠区并注明其局限。
- **新增 `docs/PENDING_CHANGELOG.md` 暂存机制**：`CHANGELOG.md` 是随包文件，在已发布的 tag
  之后改动它会让 `verify:release` 正确地报「tag 之后改动了发布内容」。未发布版本的条目因此
  暂存在 `docs/`（`docs/*.md` 不进包），发版时并入 CHANGELOG 再删除。RELEASING.md 第 3 步
  已加入对应指引。

### 测试

- `tests/dsh-peer-range.spec.ts` 的 `MUST_ADMIT` 补入 `0.2.1-rc.1` / `0.2.1-rc.2` / `0.2.1`。
  此前这份「必须放行的版本」清单里**没有当前正在使用的版本**——范围若被误收窄到
  当前宿主之外，测试仍会全绿。变异验证：把上界改到 `<0.2.1-rc.2` → 对应用例立刻变红。
- 新增 7 例（`tests/verify-release.spec.ts`），用 PATH 上的假 `npm`/`tar` 提供受控发布包，
  子进程跑**真脚本**：一致→0、篡改→1、多出文件→1、无 tag→2、未发布→2、二进制逐字节比对、
  tag 之后有提交仍→0。
- **变异验证**：把 `git show` 改回 UTF-8 解码 → 2 例变红；让比对恒返回「一致」→ 1 例变红。
- 全仓 **670** 例通过。

### 已核对确认无变化

- 逐字节比对插件消费的宿主包（`.d.ts` 与 `lib/*.js`）——`dsh-llm`、`dsh-llm-pi-ai`、
  `dsh-settings`、`dsh-host-webserver`、`dsh-atomic-write`、`dsh-home-paths`、
  `dsh-attachment`、`dsh-client-ui-renderer`，以及 `dsh-app-boot` 的 peer 门禁：**全部相同**。
- pi-ai 仍为 `1.1.0`，`openai-completions.js` 与 `utils/transcript.js` 未变，
  上一轮的双向适配结论原样成立。
- 线上请求体探针在真实 rc.2 栈上复跑，结果与 rc.1 一致。

## 3.7.0 (2026-10-17)

> **对齐 DSH 0.2.1-rc.1。** 宿主把 `@earendil-works/pi-ai` 从 `^0.85.1` 抬到 `^1.1.0`，
> 这是 0.2 线里唯一有行为影响的变更。本插件的请求体**没有**回归——但那是靠 3.4.2 的双向适配
> 兜住的，本版把这条结论从「推理」变成「被测住的对照」。

### 变更

- **开发树对齐宿主实际随包版本**：13 个 `@deepseek-ai/dsh-*` devDependency 固定为 `0.2.1-rc.1`，
  `cordis` → `^4.0.5`，`schemastery` → `3.18.5`（`pnpm-workspace.yaml` 的 override 同步抬升），
  `@earendil-works/pi-ai` → **`1.1.0`（精确固定，不用 `^`）**，使本地 typecheck 与测试
  跑在与用户**字节一致**的契约上。
- **`@earendil-works/pi-ai` peer 上界收窄为 `<2.0.0`**：原先 `>=0.85.1` 无上界，会默默放行
  未审阅的 2.x。两端均已实测（0.85.1 ✅、1.1.0 ✅、1.3.0 ✅、2.0.0 ❌）。

### 修复

- **pi-ai 1.1.0 的类型契约**：1.1.0 把 `ProviderStreams` 的第二参改成带 `unique symbol`
  品牌标记的 `TranscriptContext`，只有 `normalizeContext()` 能产出，于是 `withContextAdaptation`
  在两处调用点报 `TS2345`（升级后才暴露，0.85.1 下类型可通）。适配层本来就在归一化器
  **下方**、且旧代分支**必须**产出无品牌形状，所以在这唯一一条边界上做显式转型，
  并在 `src/adapter.ts` 与测试侧 `send()` helper 处写明理由。

### 测试

- 新增 **线上请求体矩阵**（`tests/pi-ai-context.spec.ts`）：起一个真实 SSE 端点，走
  `createProvider` + 真实 `openAICompletionsApi()`，断言线上 body 里 `roles[0] === 'system'`、
  system 文本等于原提示、`tools` 长度为 1；并覆盖「已归一化输入不二次包裹」的幂等性。
- 新增 **反向对照**：**不**套适配器时，现代副本会把提示与工具全部丢光（`roles: ["user"]`、
  `system: null`、`tools: 0`，且**不报错**）——这条钉住适配器为什么是承重的。
- 全仓 **663** 例测试通过（原 660 + 3），双 tsconfig 类型检查通过，构建通过。

### 已核对、无需改动

- **peer 范围**：DSH 用 `satisfies(runtime, range, { includePrerelease: true })` 求值且只校验
  `@deepseek-ai/dsh*`，`0.2.1-rc.1` 对 `>=0.1.7-rc.1 <0.3.0-0` 已判通过（实测）。预发布悬崖
  只在**默认选项**下成立，不适用于本插件的门禁。
- **宿主 API**：`dsh-llm` / `dsh-settings` / `dsh-host-webserver` / `dsh-llm-pi-ai` 消费点签名未变。
- **客户端外壳**：产物仍只 `require` react / react-dom / react/jsx-runtime，槽位与主题令牌未变。

## 3.6.1 (2026-10-16)

> **「自动续期」不再是一句没有期限的承诺。** 卡片现在会告诉你**刷新令牌**何时到期 ——
> 在那之前访问令牌会自动续期，在那之后自动续期就彻底停了，必须重新登录一次 Trae。

### 修复

- **刷新令牌的到期时间对用户完全不可见（issue #37 追问引出）**：
  - **问题**：卡片一直只写「访问令牌 {时间} 过期（自动续期）」。这句话是对的，
    而且一直对 —— 直到**刷新令牌**到期的那个瞬间，自动续期就永久停止了。
    一个读了几个月「自动续期」的用户，没有任何理由预期这件事。
  - **根因**：刷新令牌的到期时间**被解析了、也被存下来了，但从来没送到浏览器** ——
    状态接口里根本没有这个字段，所以卡片无从显示。
  - **现在**：状态接口暴露刷新令牌到期时间，卡片**按账号**在临近到期时给出一行提示：
    - 剩余 **30 天**以内 → 提醒（警告色），写明**到期时间**与**还剩几天**；
    - **已到期** → 明确说明「自动续期已停止」，并给出恢复方式（重新登录一次 Trae）；
    - **还很久 / 没有该字段**（CLI 凭据本身不带）→ **不显示任何东西**。
      健康的令牌不该在每一行都占一行文字，伪造的期限比不显示更糟。

  > 这条不是理论问题：我们在排查 `#38` 时**亲身遇到过** —— 某区域插件自存的凭据访问令牌已过期，
  刷新也返回 401，而卡片上一直写着「自动续期」。当时只能靠人肉发现。

### 测试

- 新增 5 例覆盖三种状态与两个边界（健康不显示、临近显示截止日与剩余天数、已过期显示错误态、
  无该字段不伪造、最后一天仍算「未过期」）。
- **变异验证**：去掉 30 天提醒窗口 → 2 例变红；在缺少字段时伪造一个期限 → 1 例变红。
- 全仓 **660** 例测试通过，类型检查通过。

## 3.6.0 (2026-10-16)

> **多个账号可以并存了。** 本版新增**账号导入 / 导出**：不再需要每次把某台机器的登录凭据
> 手工写进默认路径来顶掉上一个账号 —— 导出一份 JSON、在另一处导入即可。同时补上
> `#39` 那条诊断：上游没下发 function 配置时，报错不再读起来像本地故障。

这是一次 **minor** 升级（新增用户可见的界面与能力）。

### 新增

- **账号导入 / 导出（issue #37）**：账号区新增一行「导入 / 导出账号」，
  - **导出**：勾选若干账号 → 下载一个 JSON 文件（`trae-accounts-YYYY-MM-DD.json`）；
  - **导入**：选择文件 → **脱敏预览**（只显示账号标识与「是否有 Token」，不显示凭据）→ 勾选 → 导入；
  - 文件格式与同族 `dsh-connect-workbuddy` **互通**（顶层 snake_case：`access_token` / `refresh_token` /
    `uid` / `nickname` / `domain` / `expiresAt`(毫秒) / `refreshExpiresAt` / `auth_raw`），
    所以两边导出的文件可以互相导入。
  - **顺带把存储升级成多账号**：本插件原先每个区域只保存**一个**凭据，导入的第二个账号无处可放。
    现改为**每区域一个文件保存凭据数组**（格式版本 1→2），**旧文件仍可读**、在下一次写入时自动升级。
  - 导入按钮在**未登录时也可用** —— 一台从没登录过的机器，正是最需要导入别处导出的文件的时候。

  > **区域门禁是正向匹配**：导入文件里的 `domain` 是文件作者可控的值，而本插件「认不出就当作国内版」
  > 的规则对**上游下发**的数据是对的、对**导入文件**是危险的（伪造域名会被塞进国内版）。
  > 因此导入走一条**只认正向识别**的通道：空值、认不出的值、以及明确属于另一区域的值一律**跳过并计数**，
  > 绝不静默落库。国内版与国际版是两个并行的供应商栈，跨区导入会导致跨区计费。

### 修复

- **修复一个会导致账号丢失的写入缺陷（本次实现导入功能时发现）**：本插件的刷新路径原先把
  「刚刷新好的那一个凭据」当作**整个文件**写回。在单凭据时代这没问题；一旦一个区域能保存多个账号
  （正是导入带来的），**刷新一个账号就会把同区域的其他账号全部删掉**。
  已改为**读-改-写**：只替换被刷新账号自己那一条，其余条目原样保留。回归测试专门钉住了这一点。

- **上游未下发 function 配置时，报错读起来不再像本地故障（issue #39）**：
  - 报告者遇到的现象是每次调用都返回 `2001 no function config found for appId=…`，
    他据此排查了一圈本地凭据与插件版本，最后才发现问题在服务端 —— 上游的
    `get_detail_param` 当时对**每个** SOLO function 都返回空的 `config_info_list`，随后**自行恢复**。
  - 现在（a）`2001` 有了明确文案：**「上游尚未下发本通道的 function 配置（这是上游侧的状态，
    不是本地凭据或配置问题）」**；（b）当**所有** function 都返回 200 却一条配置都没有时，
    目录读取会抛出专用的 `TraeEmptySoloDirectory`，把「上游没下发」与「所有 function 都请求失败」
    区分开。两者都不暗示需要重新登录，因为这个条件是**会自行恢复**的。

### 测试

- 新增 4 个测试文件、共 34 例：导入导出格式（解析 / 脱敏预览 / 往返 / 区域门禁）、
  导入路由（HTTP 边界上的伪造区域拒绝、导入前重新解析文件而非信任预览）、
  存储升级与**刷新不吞账号**、以及端到端的「一处导出 → 另一处导入」。
- 区域门禁做了**变异验证**：把门禁改成 fail-open（正是同族插件 `#42` 修过的那个缺陷）后，
  格式层与路由层**各有用例变红**；把毫秒单位改成错误的换算同样被抓住。
- 全仓 **655** 例测试通过，类型检查通过。

## 3.5.1 (2026-10-16)

> **DeepSeek-V4 四个模型行不再必然报 4001。** 本版修一处 wire 名单合并的方向错误：
> 同名的多行里，旧代码让**最后**一行取胜，于是一个元数据残缺的小写尾行抢走了展示名，
> 桥接层把 `config_name` 改写成了上游不认的小写拼写。改为**每张映射表先到先得**后，
> 规范行留在原位，不再发生任何改写。

### 修复

- **DeepSeek-V4 四行（`DeepSeek-V4-Flash` / `-Flash-Official` / `-Pro` / `-Pro-Official`）选中发送必报 4001**（issue #38）：
  - **上游名单的形状**：CN 区 wire（`get_detail_param`）把同一族列了**三行**，共享同一个展示名，其中尾行是
    元数据残缺的小写行 —— `DeepSeek-V4-Flash` 展示名同时对应 `DeepSeek-V4-Flash-Official`、
    `DeepSeek-V4-Flash`、`deepseek-v4-flash` 三个 id；`DeepSeek-V4-Pro` 完全同构。
  - **改坏它的那一步**：`mergeTraeModelSources` 用 `wireByName.set(...)` / `wireById.set(...)`
    **无条件写入**，所以后到的那一行会覆盖先到的同名键。尾行的 `name` 正好是小写 id，
    于是 `displayKey("DeepSeek-V4-Flash")` 被它抢占，桥接层据此把 `config_name` 改写成
    `deepseek-v4-flash`，上游回 `4001 the param is invalid`。
  - **为什么 `-Official` 行也一起废**：`TraeSoloBridge` 在 catalog 取不到 `wireConfigName` 时
    会退回 `wireResolver(entry?.name)`，而 `entry.name` 同样是 `DeepSeek-V4-Flash`，
    于是又落到那一行上 —— **两行一起废**。
  - **修法**：两张映射表都改成**先到先得**（`if (!map.has(key)) map.set(...)`）。
    `displayKey("DeepSeek-V4-Flash")` 于是命中 id 完全相同的规范行，该行的 `config_name`
    本就是 `DeepSeek-V4-Flash`（与展示名一致），**不再发生改写**。
  - **本机 CN 实测**（插件真实请求形状 `{messages, model, config_name, function, stream}`）：
    - 修前：`DeepSeek-V4-Flash` → 发出 `deepseek-v4-flash` → 流内 `4001`；`DeepSeek-V4-Pro` 同；
    - 修后：四行发出 `DeepSeek-V4-Flash` / `DeepSeek-V4-Pro`（`-Official` 两行发出自身 id）→ **HTTP 200 + 完整正文**；
    - 对照探测：大写能通、小写必 `4001`，`glm-5.2` 作基线正常 —— 证实「号码牌本身是好的，是被改写坏的」。

  > 注意：`4001` 是**流内** `event:error`（外层 HTTP 仍是 200），所以只看状态码会把它误判成成功。

### 测试

- 新增 2 例回归：`mergeTraeModelSources` 在「同名 + 尾行小写」的 wire 上必须让规范行取胜；
  以及「按展示名 join」在改为先到先得后仍然生效（防止过度修正）。
  两例在旧代码上均失败、在新代码上通过。
- 全仓 **619** 例测试通过。

## 3.5.0 (2026-10-14)

> **积分读数不再只有一个固定位置。** 本版向同族 `dsh-connect-workbuddy` 学来它的 issue #62
> 修法：把「读数显示在哪里」做成每个区域一个选项，默认值与升级前完全一致。

### 新增

- **输入框读数的显示位置可选：输入框工具栏 / 输入框下方**（学自 `dsh-connect-workbuddy` issue #62）：
  - **为什么需要**：那个位置本身是脆的。`conversation.input.left`（输入框工具栏）是一个**共享的 list 插槽**，
    外壳自己的控件和**任何其他 bundle** 都注册在那里，而 list 插槽**无法保证每个占用者都可见** ——
    同族的报告者装了第三方插件（`dsh-auto-continue`）之后，积分读数就**整个消失了**。
    本插件其实已经因为这个原因丢过一次这行读数：它早年放在**侧边栏底部**，那是一个共享的**根级行**，
    与 `dsh-connect-workbuddy` 的两行并排时被挤成只剩一个「Tr」的残片（2.12.0 才迁到输入框工具栏）。
    **同一个坑踩了两次，这次把位置交给用户。**
  - **两个席位**：
    - `composer`（**默认**）—— 输入框工具栏 `conversation.input.left`，与模型选择同一行，即现在的样子；
    - `stats` —— 输入框下方 `conversation.composer.dock`，外壳自己渲染「轮次 / 步数 · tok/s · token ·
      缓存命中」那一行；`order: 10` 排在 shell 统计**之后**，所以官方那几颗统计仍在最左，读数是**追加**而不是顶替。
  - **判定顺序：归属 → 区域开关 → 显示开关 → 席位。** 席位排在**最后**，所以一个被关掉的区域在
    **两个席位都不渲染**，而不是先在非当前席位画一帧再被拒。

### 修复

- **区域被关闭后，它的积分读数仍在输入框工具栏里渲染**（本次移植时由新守卫发现）：
  - 把某个区域的供应商关掉时，Host 会把该区域的 adapter 路由与可配置供应商条目**一并撤下**，
    模型选择器里也不再有它 —— 但 gate 只检查了「显示积分」那个开关，**从未检查区域开关**。
    于是一个已被关闭的区域只要模型投影还指着它的 provider，读数就会继续画在那里，
    并且它的取数请求注定失败。
  - 现按 Host 的同一套 opt-out 规则（`regionEnabledOf`：只有显式 `false` 才算关闭）在 gate 里补上这一判。
    这与卡片上那个区域开关**用的是同一个 reader**，所以卡片和 gate 不可能对「这个区域开没开」产生分歧。
  - 同族的 gate 一直有这一判，是本插件漏了。

### 设计取舍（两条，都写下来免得后人改回去）

- **两个席位都无条件注册，决定权在 gate 里一处**（席位不符就 `return null`）。
  若改成「按设置只注册当前席位」，则每次改设置都要**重新注册插槽** —— 而本仓库的文件头已经写明
  这种绑定是脆的（rc.6→rc.7 的 `id`/`order` → `key`/`priority` 改名就是同类问题），
  且用户是「一边看着结果一边改」的。现在改设置只是一次 settings 写入。
- **卡片控件读的是设置文档，不是 Host 的 usage 应答**（这里**故意与同族不同**）。
  同族那样做是因为它的 0.1.7 部署上浏览器设置镜像**实测是过期的那份**；本仓库没有复现到这种过期，
  而读镜像才能让控件**首帧就是对的** —— 只靠 usage 文档喂值的控件会先停在默认值上等一次网络往返，
  这正是「看起来没生效」的观感。这一点有守卫钉住（见下）。

### 测试

- **+19**（全仓 **598 → 617**）：
  - `tests/credit-position.spec.tsx`（新增 13 例）：默认 `composer`（含设置存在之前的 profile、
    手改的未知值 `'sidebar'`）；**按区域**而非全局读取；整段设置与裸 `regions` 映射两种入参都接受
    （传错形状在本卡片上真的出过货）；写入只改该区域该字段（模型列表 / 预算 / enabled / 兄弟区域都不动）；
    席位与两个开关相互独立；gate 在**指定席位渲染 / 另一席位渲染 0 个 / 两个席位都不渲染（隐藏或区域关闭）/
    别的 provider 两个席位都不渲染 / 按会话所指区域取席位（CN 与 AI 各在各自席位）**；
    以及 Host 侧 `creditPosition()` 与浏览器侧 `regionCreditPositionOf()` **两边答案一致**（含 schema 默认值）。
  - `tests/card-composer-credits-switch.spec.tsx`（新增 6 例）：控件默认值、**跟随标签页切换**
    （按区域而非一个全局值）、写入是**整槽合并**（不丢模型选择、不动另一个区域）、
    区域关闭时**禁用而不是隐藏**（控件消失会读成功能没了）、与显示开关相互独立（隐藏后仍保留所选席位）、
    只读 scope 拒绝写入。
  - `tests/client-activation.spec.tsx`（更新 2 处 + 新增 1 条断言）：插槽清单由 3 个变 4 个，
    并**钉住两个席位的 slot id 互不相同** —— 两个注册共用一个 id 会让后一个静默替换前一个，
    于是设置能选到一个已不在册的席位、读数反而彻底消失（正是本特性要修的那个缺陷）。
    测试替身原先只认 `key` 字段，现在同时认 `id`/`key`（真实的 0.1.7 注册表两者都用），
    否则一条关于 slot 身份的新断言会静默读到 `undefined` 而假绿。
  - **变异验证**（各自变红后恢复）：删掉 gate 的席位判定 → 4 例红；把读取的默认值去掉（升级前的 profile
    读成 `undefined`）→ 4 例红；只注册一个席位 → 2 例红；控件不读所存席位 → 2 例红。
  - 构建产物核对：`lib/client.js` 内两个插槽名与两个 slot id 均在。

## 3.4.3 (2026-10-13)

> **保存模型列表时终于有了「正在进行」的反馈。** 本版对齐同族 `dsh-connect-workbuddy` 4.4.2
> 对忙碌遮罩做的修正（该处修的是同族共有的缺陷），并把当初核实过的依据一并带过来。

### 新增

- **保存 / 写设置时有一层忙碌遮罩**（新增 `src/client/BusyOverlay.tsx`，共用组件）：
  - **此前完全没有。** 保存状态只表现为控件变灰加按钮文案从「保存」变「保存中…」——
    用户盯着某个具体行等它落地时，屏幕上没有任何「正在进行」的迹象。
  - 遮罩由卡片的**两条**写路径共同驱动：`saveModels` 的 `saving`（保存模型列表）与
    `writePreference` 的 `savingSettings`（跟随登录 / 输入框读数两个开关）。
  - 遮罩在该写路径的 `finally` 里随忙碌标记一起落下，也就是 **Host 重读落地的时刻**——
    延迟从「看不见」变成「看着它发生」。

### 修复

- **遮罩的配色与动效改用宿主自己的令牌与节奏**（对齐同族 workbuddy 4.4.2）：
  - **遮罩卡片底色**若沿用同族的旧值 `--dsw-alias-bg-primary`，那个变量**在宿主令牌集里根本不存在**
    （实测宿主 bundle 零命中；宿主只有 `bg-base` / `bg-layer-1..3` / `bg-module-platform` / `bg-overlay` 等），
    于是一路回退到写死的近黑 —— 卡片变成一块黑板子，上面的字看不清。现改用宿主给弹层用的
    `--dsw-alias-bg-layer-2`，亮暗两套主题各自成立；阴影也从手写的 drop shadow 换成宿主的
    `--dsw-elevation-prominent`。
  - **遮罩底色**原写死 `rgba(0,0,0,.38)`，既不跟随主题、也没有宿主的模糊。改用宿主自己遮罩用的
    `--dsw-alias-bg-mask-1`（亮 `.24` / 暗 `.5`）+ `--dsw-mask-blur`，与外壳里其他遮罩一致。
  - **提示行**用 `label-secondary` —— 原先的 `label-tertiary` 是宿主最暗的一档
    （亮 `neutral-bluish-600`、暗 `neutral-bluish-400`），给元数据用的，不该承载一句要等的人必须读的话。
  - **spinner 换成宿主同款弧线**。此前那种 18px 的 CSS border 环、`.7s` 匀速转，比宿主自己的状态
    转圈（`_dsh-state-dot-spin`：SVG 弧线 + dash 呼吸、`1.5s`）快了近一倍 —— 比起形状本身，
    **这个速度差才是它看着廉价的主因**。现按宿主 bundle 实测到的几何逐条对齐：
    `viewBox 0 0 20 20`、`r=8`、`stroke-width 2`、track `opacity .25`、弧线 `stroke-dasharray 12 150`
    与 dash 呼吸、`1.5s`、`currentColor` 继承所在层级；reduced-motion 降级为**静态弧线**
    （与宿主降级方式一致），并补 `aria-hidden`，免得 `role="status"` 之外多报一次。

### 测试

- **+4**（`tests/card-styles.spec.tsx` 5 → 9，全仓 **594 → 598**）：
  - 遮罩选择器守卫：逐条钉住五个遮罩规则，且要求整条 `{` 结尾匹配，避免改名前缀后被子串误判为存在。
  - 弧线节奏守卫：钉住 `dsm-trae-veil-dash` 关键帧与 reduced-motion 降级，防止退回到自绘 border 环。
  - **渲染守卫（唯一能证明「遮罩真的出现」的断言）**：jsdom 不做层叠，前几条都只证明样式表里有这些
    名字。这条在 `scope.set` 挂起的条件下点「跟随 Trae 当前登录的账号」，断言遮罩确实进 DOM
    （`role=status` / `aria-busy=true` / `aria-live=polite`）、文案为 `row.veilSaving`、弧线与卡片都在，
    写盘落地后卸载。
  - 令牌白名单补三条（`--dsw-alias-bg-mask-1` / `--dsw-mask-blur` / `--dsw-elevation-prominent`），
    三者均经宿主 bundle 实测存在。白名单断言「大小必须等于实际用到的令牌数」，遮罩引入新令牌后必须同步补齐。
  - 变异验证（各自变红后恢复）：把 `.dsm-trae-veil{` 改成 `.dsm-trae-veilz{` → 仅选择器守卫变红；
    把 `visible={saving || savingSettings}` 改成 `visible={false}` → 仅渲染守卫变红。
  - **一处诚实记录，不夸大守卫能力**：本仓库的 `vite/oxc` 与 `tsdown` 比 workbuddy 严格，模板字符串被
    反引号截断后会**直接报解析错误**（构建同样失败），所以「顶层语句数」那条截断守卫在本仓库
    不会比它们更早报警。真正拦不住截断的是 `tsc`（实测被截断的文件 `tsc` 仍 `exit 0`）——
    这正是同族当初能静默中招的原因。那条守卫作为「解析器不再拦时的兜底」保留。

### 文档

- 无。本版只含上述新增、修复与配套测试。

## 3.4.2 (2026-10-13)

> **插件现在与它自己解析到的那份 `@earendil-works/pi-ai` 代数对齐了**——这是 [issue #27](https://github.com/dingminhua/dsh-connect-trae/issues/27)
> 的修复。起因是报告人用任意模型都拿到 `PI_AI_ERROR / Cannot read properties of undefined (reading 'length')`，
> 且 usage 恒为 0：崩溃发生在**请求发出之前**的本地 token 估算里，所以既与模型无关，也看不到任何 HTTP 痕迹。
> 取证见 `docs/ISSUE27_DIAGNOSIS.md`。

### 修复

- **插件现在会在两种上下文形状之间双向适配，而不是把宿主的形状原样交给自己的 api**（issue #27）：
  - **原行为**：`createTraeAdapter` 把 `openAICompletionsApi()` 直接交给 `createProvider`，没有任何适配层。
    插件声明 pi-ai 为 peer（`>=0.85.1`），所以它解析到哪一份**由安装环境决定**，未必是宿主那一份。
  - **为什么这是必崩**：pi-ai **0.86 起**在每个公开入口调一次 `normalizeContext()`，于是 provider 收到的是
    *归一化 transcript*：`{ messages: [ { role:'system', content:<字符串>, toolsAdded }, … ] }`——系统提示与工具声明
    **只**挂在这条 system 消息上，顶层 `systemPrompt` / `tools` 已被删除。而 ≤0.85 的 `estimateMessageTokens`
    **没有 `role === 'system'` 分支**：它 `for (const block of message.content)` 迭代一个**字符串**，逐字符拿到
    `block`，再读 `block.name.length` → `TypeError`。因为这一步位于 `buildBaseOptions` 内、早于任何 HTTP 构造，
    所以现象就是「105ms 内本地崩溃 + usage 恒 0 + 换模型无效」。
  - **两个方向都要修**，因为 **DSH 自己也横跨两代**（`dsh-llm-pi-ai` ≤0.2.0-rc.1 声明 `^0.85.1`，0.2.0-rc.2 起声明
    `^0.87.1`，0.2.1-alpha.2 已到 `^1.0.2`），而本插件声明支持 `>=0.1.7-rc.1 <0.3.0-0`：
    - **新宿主 + 旧库**（issue #27 本尊）：必崩。
    - **旧宿主 + 新库**：不崩，但现代 api 只从 system 消息读提示与工具，顶层字段被**静默忽略** → 系统提示与
      **全部工具声明**丢失（模型永远不会产生 toolCall）。只修前者会把一个响亮的故障换成一个安静的故障。
  - **改后**：新增 `withContextAdaptation(api, generation)`，按**本插件自己解析到的那一代**决定折返方向；
    两个适配函数都以**形状**做幂等短路（普通路径返回同一个对象，零分配）。
    - `adaptLegacyPiAiContext`（transcript → 旧形状）：把 system 文本提升为 `systemPrompt`，并把
      `toolsRemoved`/`toolsAdded` **按序回放**成顶层 `tools`——工具那一步不能省，`normalizeContext` 之后它是
      工具声明的**唯一**载体。
    - `adaptModernPiAiContext`（旧形状 → transcript）：把 `systemPrompt`/`tools` 提到一条首部 system 消息上，
      并移除顶层字段，避免后续的形状判据误判。
  - **提示文本的三条载体都要搬，`sections` 不能漏**：新代 `SystemMessage` 的提示文本有 `content` 与
    `sections` 两条载体（`Record<string, string | null>`），库自己的 `getSystemMessageText` 是
    「`content` + 全部非 null section」按空行连接。只读 `content` 会让以 section 形态到达的提示整体折成
    `undefined`——与该适配器要防的「静默丢失」完全同类。现已逐字对齐库的语义（`content` 在前、
    按声明顺序接 section、跳过 `null`）。
  - **折上的语义与 `normalizeContext` 逐字对齐，包括「混合形状」**：当上下文**同时**带顶层字段和
    system 消息时（部分归一化的宿主），pi-ai 自己的做法是**前插**（于是有两条 system 消息，provider 再按
    空行折叠），本插件因此同样前插。实测该输出经真实 0.87.1 的 `resolveTranscript` 折叠后，与
    `normalizeContext` 的结果**逐字相同**。早先版本在混合形状下直接原样返回，会静默丢掉顶层提示与其
    工具——这条是评审的变异测试暴露的（见「测试」）。
- **代际判据落在 0.86，不是 0.87**（issue #27）：
  - 报告与兄弟插件的既有实现都按 `>= 0.87 → modern` 划分。实测**真实边界是 0.86.0**——
    `dist/utils/transcript.js`、`normalizeContext`、估算器的 system 分支、以及「不再读 `systemPrompt`/`tools`」
    四件事**同时**出现在 0.86.0。
  - **为什么这个偏差有害**：若插件解析到 **0.86.x**，`>= 0.87` 的判据会把它当旧代而执行折返，而 0.86+ 的 api
    根本不读顶层字段 → 系统提示与全部工具被静默丢弃。即「照抄现成实现」反而会引入一个新的静默故障。
- **新增 `src/pi-ai-runtime.ts`：世代探测不依赖版本号字符串**（issue #27）：
  - 主判据是解析到的那份包 manifest 的版本，用**数值**比较（`major > 0` 或 `minor >= 86` 即现代），
    因此 `0.9.0` 不会被误判为高于 `0.86.0`，已发布的 `1.x` 也无需改动即可正确归类。
  - 版本读不到时退化为**包布局**判据（`dist/utils/transcript.js` 是否存在）。
  - **刻意不使用 `import.meta.resolve()` 做能力探测**：bundler 风格的解析器（vite，以及在它之上的 vitest）
    会把 exports map 里的 `"./utils/*"` 通配符展开成路径**并直接返回，不检查文件是否存在**，于是对 0.85.1
    也回答「有」——实测该假阳性会把 0.85.1 判成 modern，从而**在声称按能力判断的同时放过 issue #27**。
    读包目录则不会被这样骗过。
  - 解析不到 pi-ai（宿主外探测的市场安装）时取 `modern` 透传：每个做归一化的宿主都同时提供现代代，
    且透传不可能破坏一个本来就正确的上下文。

### 诊断

- **启动时打印解析到的 pi-ai 版本与代数**（issue #27）：混代安装是「安静坏掉」的那一类，日志里一行
  `dsh-connect-trae: pi-ai 0.85.1 (legacy generation)` 让它在下次出现时立刻可见，而不是只表现为一次崩溃。

### 测试

- **全仓 549 → 594（+45）**：
  - `tests/pi-ai-context.spec.ts`（38 例）：代际判定（含 0.86/0.87 边界、数值排序、`1.x`、不可读版本）、
    `decidePiAiGeneration` 的三条分支（含本机**永不可达**的「什么都没探测到」——市场安装的默认答案，
    必须显式钉住）、折返（提示提升、**工具提升**、`toolsRemoved`/`toolsAdded` 顺序回放、既有顶层 `tools`
    权威、空文本 system 消息只丢文本不丢工具、文本块、**`sections` 三条载体**、混合形状、畸形输入）、
    折上（提升、移除顶层字段、幂等、空提示、**混合形状前插**）、
    `withContextAdaptation`（两个入口都适配、同形状透传为**同一对象**、保留 `fetchDeferred` 等其余字段），
    以及**对真实解析到的那份 pi-ai 的集成对拍**：`estimateContextTokens` 不抛错、`convertMessages` 后
    `messages[0].role === 'system'` 且 `tools` 仍在。
  - `tests/pi-ai-adapter-wiring.spec.ts`（7 例）：**接线层**用例。上面那批函数级用例在把适配层从工厂里删掉后
    **依然全绿**（已用变异验证），正是「函数没问题、只是没人调用」这一原始缺陷的形状；本文件 mock 掉
    `openai-completions.lazy`，经 `adapter.current() → piProvider → streamSimple` 走真实装配路径断言交付给
    api 的形状。
  - **变异验证 8 次，8 次全部被抓**（①–⑤ 为自查，⑥–⑧ 由独立评审提出）：
    ① 工厂里移除适配层 → 5 例失败；② 折返只搬 prompt 不搬 tools → 6 例失败；③ 边界写成 `>= 87` →
    1 例失败；④ 折上时不移除顶层字段 → 2 例失败；⑤ 折返不做幂等短路 → 5 例失败；
    **⑥ 折返忽略 `sections` → 2 例失败**；**⑦ 折上跳过多 system 消息的混合形状 → 1 例失败**；
    **⑧ 不可探测时默认 `legacy` → 1 例失败**。恢复后 57 文件 594 例全绿。
  - 确认新增用例真的在跑：改动前基线 **549**、改动后 **594**，净增 45，与新增用例数一致。

### 独立评审

发布前由独立评审对 diff 做了对抗性复核（真实发布包 + 真实 api 模块），确认：双向四组合均不丢提示、
不丢工具、不重复 system 消息；**0.86 边界**在 0.85.1/0.86.0/0.86.1/0.87.1/1.0.2 五个真实 tarball 上
逐项复核成立；**`import.meta.resolve` 的假阳性被独立复现**（该模块在 0.85.1 磁盘上不存在，vite 仍返回
其 URL）；接线层用例确实覆盖工厂路径。

评审同时提出 **3 条有效缺陷**，均已修复并补上用例（即上表 ⑥⑦⑧）：`sections` 载体被漏读、
混合形状下折上会静默丢弃顶层提示与工具、以及不可探测分支的默认值无任何用例约束。

### 文档

- `docs/ISSUE27_DIAGNOSIS.md`：对外部报告的逐条核验——链路 6 跳的取证、双向错配四组合矩阵的实测结果、
  DSH 各版本与 pi-ai 代数对照，并明确指出该报告的 **3 处硬错误**（代际边界实为 0.86 而非 0.87；
  CASE B 实测为 `{"tokens":25}` 而非 `15`；`undefined maxTokens` 实为 `NaN` 而非「夹回正整数」）
  与 **2 处需修正的修复建议**（「收紧 peer 即可在安装期被拒」不成立——DSH 内核预检
  `evaluatePluginCompatibility` 只覆盖 `@deepseek-ai/dsh*`，pi-ai 不在其中，报告引用的 `install-compat`
  告警来自 dshmarket 社区插件且属只告警不阻止的 `soft-incompatible`；以及「升级 DSH」解决不了问题，
  报告人本就在最新的 0.2.0-rc.2 上，而升级只会把他更牢地留在「新宿主」一侧）。

## 3.4.1 (2026-10-12)

> **`4011` 的含义改正了：它是 Trae 对 SOLO 通道的限流，不是「该 function 不提供此模型」。**
> 起因是 [issue #33](https://github.com/dingminhua/dsh-connect-trae/issues/33)：报告人用 `GLM-5.3` 拿到
> `Trae code 4011`，报文原文写着 `your requests have exceeded the rate limit`，而他额度充足、
> Trae 客户端的 SOLO 里同一模型正常。**两边都没错**——Trae 把「额度」和「限流」分成两个码，
> 插件此前把限流读成了「function 归属错误」，于是用一个与上游原文矛盾的结论来解释，用户只能来问。
> 取证过程见 `docs/ISSUE33_DIAGNOSIS.md`。

### 修复

- **`4011` 的文案不再断言一个与上游原文矛盾的原因**（issue #33）：
  - **原行为**：`TRAE_ERROR_HINTS[4011]` 写死为「Trae refused this model under the SOLO function the request used」，并把 Trae 自己的原文降级成 `· upstream:` 后缀。用户看到的主句是「模型/function 错了」，于是按那个方向去查。
  - **为什么那个断言站不住**：本机 CN 实时凭据上跑 **22 个 function × 6 个模型**的最小请求矩阵，
    「模型不在该 function 名单里」**无一例外回 `4001`**（`the param is invalid`）——22 个 function 全部如此，**没有一次回 4011**；而报告人用的 `glm-5.3` 归属的正是 `solo_work_remote`（插件本来就发这个 function），同一份请求体**正常出字**。也就是说「function 选错」这个条件已经被 `4001` 占用了，4011 不可能是它。
  - **改后**：`4011` 如实描述为「Trae 限流了这条 SOLO 通道（是限流，不是余额）」，Trae 原文照旧附在后面。
- **`4011` 的 HTTP 状态改为 `429`（`soft_rate`），让状态码、文案与内核判定三者一致**：
  - **原行为**：4011 被归类为 `400 / client`（按本插件 `fallback-upstream.ts` 的语义，`client` 属于「可换通道重放」的一类，绝不是「等一下再来」的一类）。但内核 `@deepseek-ai/dsh-llm-pi-ai` 是**按消息文本**分类的（`/\b429\b|rate.?limit/i` → `RATE_LIMIT`），而 `RATE_LIMIT` 在 `DEFAULT_RETRYABLE_CODES` 里、`maxRetries = 5`。
  - **后果（issue #33 截图逐项吻合）**：失败的 4011 被内核当限流重试——`已重试模型请求 (5/5)`、重试延迟 7328 毫秒、右侧 `RATE_LIMIT` 徽标；而同一行正文却说「该 function 不提供此模型」。**被限流的通道 8 秒内又挨了 5 发请求。**
  - **改后**：4011 → `429 / soft_rate`，三处判定不再打架；`soft_rate` 也正是 `fallback-upstream` 拒绝换通道重放的类别（限流不是通道兼容性问题，是对的）。
- **一键测试不再把「被限流」判成「上游不提供」**（issue #33）：
  - `UNSUPPORTED_CODES` 此前是 `{4001, 4011}`，于是 4011 会得到 `unsupported`——卡片文案「上游不提供」，是一个**永久性的负面结论**。这与该模块自己写在文件头的原则直接冲突（「the verdict must never turn an inconclusive answer into "unavailable"」）。报告人用一键测试时会被告知一个能用的模型已经死了。
  - **改后**：4011 归入 `rate_limited`（卡片「被限流」），`unsupported` 只由 `4001` 产生。
  - **顺带把「一个码只能有一个 verdict」变成结构性约束**：原来每个 verdict 一个 `Set`，一个码同时出现在两个集合里时，结果取决于分支书写顺序——实测把 4011 加回「unsupported」集合**所有测试都过**。现在改成单一 `CODE_VERDICTS` 映射表 + 加载期唯一性断言，并补了交叉断言用例钉住它。
- **登记两个此前不认识的错误码**：
  - **`4008` = 额度/配额耗尽**（原文 `Your requests have exceeded the quota.`）。它与 `4011` **是两个不同的码**：Trae 把「额度用完」和「被限流」分开报，所以 issue #33 里「我额度还有很多」与「我被 4011 拦住」可以同时成立。只登记文案与分类，**不改它的既有语义**（仍 `400 / client`）。本机只在国际版账号上观察到（该账号当前对多数模型都回 4008），CN 未触发——属**未验证项**。
  - **`4023` = 模型名不存在**（原文 `the model is unknown`）。
  - 一键测试里 `4008` 归入 `unknown`：它是**账号级**状态，不能变成对某个**模型**的判决。

### 测试

- **全仓 541 → 549（+8）**：
  - `tests/solo-bridge.spec.ts`：4011 文案改为「限流」并保留 Trae 原文、`4008` 与 `4011` 文案分开、`4023` 命名、未登记码回退；`bridgeTraeSoloStreamOrFail` 的 4011 用例改为断言 `429 / soft_rate`；`4008` 的既有用例改为断言新文案。
  - `tests/model-probe.spec.ts`：4011 → `rate_limited`（含「消息里只有码、没有 429 状态」的路径与「流中拒绝」路径）、`4008` → `unknown`、`4001` → `unsupported`，以及一条**表级交叉断言**（每个已知码都只映射到一个 verdict）——它正是为上面那个「顺序依赖」缺陷加的。
  - **变异验证 6 次，6 次全部被抓**：① 去掉 4011 的 429 映射 → 1 例失败；② 恢复旧 4011 文案 → 2 例失败；③ 把 4011 在映射表里改回 `unsupported` → 4 例失败（**这条在改造前是抓不到的**）；④ 去掉 4008 的 `unknown` 映射 → 2 例失败；⑤ 删除「表内唯一性」的交叉断言依赖的行为 → 2 例失败；⑥ 其余组合。恢复后 55 文件 549 例全绿。
- 确认新增用例真的在跑：改动前基线 **541**、改动后 **549**，净增 8，与新增用例数一致。

### 文档

- `docs/ISSUE33_DIAGNOSIS.md`：完整取证——`4008`/`4011`/`4001`/`4023`/`1001`/`1005` 的码→语义对照、
  22 function × 6 模型的调用矩阵、`glm-5.3` 的归属验证、本机 30 并发未触发限流的对照，以及内核
  `dsh-llm-pi-ai` 按文本分类 + `DEFAULT_RETRYABLE_CODES` 的证据链（为什么截图里是 5/5 与 7328 毫秒）。
  同时明确列出**未证实项**（4011 的粒度是「通道」还是「账号」、`4008` 的边界与恢复时间、CN 是否也用 4008）。

## 3.4.0 (2026-10-12)

### 新增

- **积分即将过期时给出提醒**（贡献者 [JeffTsuiCUG](https://github.com/JeffTsuiCUG)，PR [#32](https://github.com/dingminhua/dsh-connect-trae/pull/32)）。剩余额度只回答「还有多少」，回答不了「**哪一笔先到期**」，而后者才是「该先用哪个」的依据。此前一个 1 小时后过期的包和一个下个月才过期的包在界面上看起来完全一样，只盯总额的用户会毫无察觉地丢掉最先到期的那个。
  - **数据在上一版（3.3.0，PR #31）已就绪**：`credits.accounts[].expiresAtMs` 已逐包携带到期时刻；本版在其之上加提醒 UI，**不新增任何上游读、卡片也不因此多一次请求**。原始起因见 [issue #26](https://github.com/dingminhua/dsh-connect-trae/issues/26)（DSH 主界面侧边栏显示积分状态的长期目标；`credits.expiry` 这份数据将来做 #26 可直接复用，同一个计费请求的结果）。
  - **`toCredits` 按到期时刻把有余额的积分包分桶汇总为 `credits.expiry`**：`within24h` / `within3d` / `within7d` / `expired` 四桶，每桶带金额合计、套餐数量与最早到期时间。
    - 只统计**正余额**的包：已用尽的包即使今天到期也不计入，否则长命账号会看起来永远「迫在眉睫」。
    - 已过期的包**单独计桶**，不进入前瞻窗口——剩余毫秒数为负时会满足所有前瞻条件（`end - now < 24h`），混在一起会让一个早就死掉的包看起来永远临近。
    - 抽出 `usableExpiry()` 谓词（`> 0` 且有限），与每包投影共用同一判断，两者不可能对同一批数据得出矛盾结论。`0` 与 `NaN`/`Infinity` 均被排除。
  - **`TraeWebCreditExpiry` / `TraeWebExpiringCredits` 仅当有包携带可用到期时间时才存在**——「没拿到数据」不得渲染成「没有要过期的」，这与 #31 里 `expiresAtMs` 缺省即省略的设计一致。
  - **两处 UI 不再一视同仁**：使用量标签页新增到期提示条，按 **7 天 → 24 小时 → 已过期**逐级加重，写明金额、套餐数和最早到期时间；输入框下面的积分面板（真正常驻看额度的地方）同样渲染提示条。仅国内版：国际版是订阅制（`payStatus`），没有逐包到期数据。
  - 中英双语文案（`row.expiryWarningSoon` / `row.expiryWarningWeek` / `row.expiryWarningLapsed` / `row.expiryEarliest`）。
  - 新增测试覆盖分桶边界、正余额排除、已过期/未到期分离、最早到期选取、非有限值与 `0` 的处理，以及「无数据」与「没有要过期的」这两个必须区分的状态。

### 测试

- `tests/composer-styles.spec.tsx` 的 fixture 补上带 `expiry` 的数据，让输入框面板的到期提示条真正被渲染并接受「每个渲染出的 class 在样式表里有规则」的守卫检查；并做了负向验证——临时删掉一条样式规则，测试精确报出缺失的 class（`dsm-trae-expiry-detail`），确认守卫是真的在覆盖而不是假通过。
- `tests/web-status.spec.ts` 新增 `expiry summary` 一组，钉住分桶与两种状态的区分。

## 3.3.0 (2026-10-11)

### 新增

- **一键测试所有模型**：模型区在「一键测试启用模型」旁新增「一键测试所有模型」，对当前 region 的**全部可见模型**发起可用性探测。两个按钮共用同一套探测路径，唯一区别是提交的 id 集合（勾选的行 / 全部可见行）。
- **`/usage` 的每个积分包携带自己的到期时刻**（`credits.accounts[].expiresAtMs`）。剩余额度只回答「还有多少」，回答不了「哪一笔先到期」，而后者才是「该先用哪个」的依据。上游本来就在 `user_entitlement_pack_list[].entitlement_base_info.end_time` 里逐包给出该时刻，这里只是把它投影进卡片文档——**不新增任何上游读**，卡片自身也不因此多一次请求。没有可用时刻的包**不带该字段**（而不是给 0）：0 是 1970，会排在所有真实日期之前，读起来像「早已过期」。

### 新增（国际版的输入框读数）

- **输入框工具栏读数扩展到国际版**（用户反馈「国际版也要这个显示，现在没有」）。此前只有国内版显示「Trae CN · <积分>」，选中国际版模型时整块读数消失。
  - 原限制是**数据决定的**，不是偏好：国际版的用量文档由 `payStatus` 构建，从不带 `credits`（`webStatusFor` 对 `region === 'ai'` 提前返回），把订阅制成的东西套进数字槽位只会渲染一个破折号。但正确的修法是**渲染那一边真正有的东西**，而不是什么都不渲染——所以国际版显示**套餐**（`Pro` / `Free`），与卡片账号行的额度列同源。
  - 三处文案随之区域化：产品名（`Trae CN` / `Trae 国际版`）、面板标题（`Trae 积分` / `Trae 国际版套餐`）、列头（`通用积分` / `套餐`）。在国际版面板里写「通用积分」而下面是 `Pro`，是在命名一个不存在的量。
  - 面板的**逐账号套餐**走的是卡片名册用的那条**账号状态路由**（它对 ai 返回 `payStatus`），而不是积分路由——后者是 CN 形状的（它调用积分快照）。仍然**只在面板打开时读**，5 分钟周期不为它付费。
  - 顺带把套餐判定抽成 `src/client/plan-text.ts`：卡片账号行的额度列、这里现在共用一个实现。此前卡片里另有一个独立订阅框与账号行各读各的源，正因如此才对同一账号给出不同档位（该框已删除，见下）。

### 修复（「刷新账号与 Token」显示已绑定，设置里却是空的）

- **刷新账号后显示的账号，就是真正被写进设置的账号**。报告的现象是：刷新后提示「找到 1 个账号 · 仍绑定 demo-user」，而设置文档里 `accounts.cn` **一直是空的**。
  - 根因是把路由的 `selected` 标志读成了「已经绑定过」。该标志回答的是「**哪个账号正在使用**」，而不是「哪个账号被显式保存过」：没有保存过绑定时，存储层会用**探测到的默认值**（Trae App 当前登录的那个）来回答。于是「从未显式绑定」被读成「检测到的默认值正在使用，无需写入」——刷新恰好**什么都没保存**，而卡片却把它显示成已绑定；下一次存储重建（重启、或 Trae 换登录）就静默改回别的账号。
  - 现在按「**这个区域实际在用的账号**（存储层的裁决，也正是卡片显示的那个）写盘」，仅在路由完全没给出裁决时才退回该区域自己的名册；**已经是保存中绑定**的行不重复写——一次点击不该为无变化重写设置文档（那会触发 `loader/volatile-update`、重跑 `applySelection` 并重建两个存储）。
  - 提示语随之区分两件事：`已绑定 X`（这次真的写入了）与 `仍绑定 X`（这次没写，X 是既有绑定）。旧措辞把「保存了」和「本来就没动」压成同一句话，正是这个缺口看不见的原因。
- `tests/card-accounts-rescan.spec.tsx`（新增 6 条）钉住不变式：**刷新后卡片显示为在用的账号，必须就是设置文档记录的账号**——显示一个、保存零个是 bug，而它在截图里完全看不出来。覆盖：未绑定时必须写入、必须携带另一区域的绑定（不能把国内版的选择刷掉）、已是保存绑定时不得重写、路由未标 `selected` 时仍绑定它、只读 scope 不写且如实报告、以及提示语必须区分「已绑定」与「仍绑定」。

### 新增（输入框读数开关扩展到国际版）

- **「在输入框工具栏显示积分读数」不再只在国内版出现**。该开关此前是 CN 专属，理由是它背后的读数只服务国内版；读数扩展后它服务**两条供应商路由**（`trae` 上显示余额、`trae-global` 上显示套餐），继续藏起开关等于让国际版的读数**从任何入口都够不着**。
  - 仍是**同一个设置、同一次写入**，不是第二个开关——按区域各存一份会让读数与设置它的 tab 对不上。
  - 提示文案按所在 tab 取值（新增 `row.showPointsInMainUiHintAi`）：原提示一句话描述了两个区域（「…国内版为…，国际版为…」），那是它只在一个 tab 上渲染时写的；现在两个 tab 都渲染，提示只说自己这一边，勾之前就能知道会得到什么。

### 移除（国际版独立的「订阅状态」框）

- **卡片里那个独立的「订阅状态」框已删除**，订阅档位**只由账号表「额度」列渲染**。
  - 它当初是为了补「国际版没有那个积分框」的不对称而恢复的（595e01e），但账号表的额度列此后已经吸收了同一个数字，于是它**直接重复了正上方那一行**。同一份裁决有两个渲染器正是 `plan-text.ts` 存在要防的漂移，而该框能说的永远只是被标为「当前使用」的那行已经说过的内容。
  - `tests/card-subscription.spec.tsx` 的三条框测试替换为**反向守卫**：国际版 tab 上不得再出现 `row.subscriptionLabel` / `row.payStatusUnknown`，包括**读失败**这一路也不得把它以降级形态复活。

### 界面重做（用户反馈「现在的样式太难看了，而且内容也复杂」）

- **账号区改为定宽网格表格**（用户反馈「选择的样式……都和 WorkBuddy 有区别」，随后确认推翻上一版的列表要求）。每账号一行，四列：**账号 / 额度 / 签到 / 操作**，上方带表头行。
  - 「Token 到期」整列不再保留：它独占一列却没有人据此做决策。
  - 同一信息原本出现三次（状态点、名字旁的徽标、操作列又写一遍「当前使用」），现在只保留名字旁一个标记；当前绑定账号不再渲染任何动作按钮。
  - 国内版额度（积分）与国际版订阅（套餐）落在**额度列**，不再各占一个独立统计块。
  - **列宽用容器的分数**（`grid-template-columns:1.7fr 1.1fr 1fr 1.1fr`），这是关键：上一版四列各自按内容撑开，列与列在行间对不齐，才是「表格难看」的真正原因；定宽后可以沿列向下读。国际版没有签到列（该 region 无签到接口），列数降为 3，让出的宽度给账号名。
  - 当前使用中的行用**左侧强调竖条 + 淡色底**标记：只有 7% 透明度底色时，长表格里它会被误读成斑马纹的隔行底色。
  - 行内「切换」按钮改用共享的 `dsm-btn dsm-btn-outline` 原语并缩小，不再自造一套按钮。
- **设置区改为裸行开关、即点即存**（同一轮对齐）。去掉边框盒子、标题与「保存 / 放弃修改」按钮，两个开关各自成为一行带复选框的 `<label>`，**点击即写**。见下方「刻意改变的决定」。
- **签到按钮并入账号行**，奖励直接写在按钮上（`签到 +150`），因此删掉了旁边单独一行的「每日 150 积分」说明。见下方「刻意改变的决定」。
- **开关统一为平台原生复选框**（同一轮对齐）。tab 切换与设置项都改为 `<input type="checkbox">` + `accent-color`，撤销本次重做里自绘的圆钮开关。原委见下方「刻意改变的决定」。
- **文案精简**：tab 提示、设置说明、账号说明、两个开关说明、供应商关闭提示等 15 处长段落各压缩为一行，关键信息不丢。完整解释移入 `title` 提示。

### 修复（三处静默失效，任何行为测试都测不到）

- **`TraeUsagePack.endTimeMs` 装的是秒，不是毫秒**（外部贡献，PR #31 by [@welsongit](https://github.com/welsongit)）。该字段直接取自上游的 `entitlement_base_info.end_time`（`src/usage.ts`），而 Trae 给出的 `end_time` 是**秒**：对照真机 CN 账号，`1788340660` 是 2026-09-02；按毫秒读则是 1970-01-21。字段名写的是 `Ms`，于是任何照名字取用的调用方都会得到一个 1970 的日期——它排在所有真实日期之前，读起来像「早已过期」。
  - 该字段此前**没有任何读取方**（全仓只有写入点、没有一处消费），所以这个错误没有表现，也就没被发现。
  - 现在在解析处按量级归一（`> 1e12` 视为毫秒、否则按秒换算），与 `src/auth.ts` 对存储过期字段的既有判定一致；上游若某天改用毫秒也不会被乘成公元 57000 年。
  - `tests/web-status.spec.ts` 新增用例钉住这条契约：到期时刻必须成为毫秒，且「上游没给」时字段**缺席**而不是 0。

- **游离的右括号吞掉了一整条规则**：`.dsm-trae-models-actions` 之后有一个孤立的 `}`（全文 193 个 `{` 对 194 个 `}`）。它让紧随其后的 `.dsm-trae-usage-alternative` **完全不生效**——积分耗尽提示框因此没有琥珀底、没有边框，按钮被挤到文字下方（flex 失效）而不是并排。jsdom 不做层叠计算，一个没样式但类名与文本都正确的元素能通过任何行为断言，所以这个 bug 骗过了当时全部 517 个测试。
- **6 个 DSH 并不存在的 token**：`--dsw-alias-bg-layer-4`、`--dsw-alias-state-warning-bg/-border/-primary`、`--dsw-state-warning`、`--dsw-state-success`。`var(--nope, #333740)` 是合法 CSS，**看起来已被兜底处理**，但兜底值会在**两个主题下都生效**：
  - 那个 hover 因此长期是深色 `#333740`：浅色主题下按钮底色本是白的，一 hover 变成深炭色而文字仍是近黑 `#0f1115`，**几乎看不见**；深色主题下 `#353638 → #333740` 每个通道只差 2，**等于没有反馈**。改用 DSH 真正为此提供的 `--dsw-alias-interactive-bg-hover`（半透明叠加层，自适应任何底色且文字始终可读）。
  - 警告类 token 改用真实名称 `state-warn-primary/-secondary/-tertiary`，其中 `-tertiary` 本身按主题取值（浅色 amber-100 / 深色 amber-900），警告框从此随主题正确显示。
- **开关打开态的旋钮在深色主题下不可见**：旋钮硬编码 `#fff`，而轨道用 `--dsw-alias-brand-primary`——该 token 不是蓝色，而是**反差色**（浅色近黑 / 深色近白）。深色主题下即白旋钮配近白轨道。旋钮改用 `--dsw-alias-bg-layer-1`（与轨道在两个主题下都相反）。
- **「仍绑定在上一个账号」提示看不懂**。该提示只在 App 登录与插件绑定确实不一致时出现（`liveLogin()` 在 `liveId === this.accountId` 时返回 `undefined`），事实没错，但措辞有三个问题：只点名 App 登录的账号、把绑定账号写成**「上一个账号」**（而这条提示存在的意义恰恰是省掉去列表里找这一步）；用「当前登录」与列表里绑定账号的**「当前使用」**徽标撞车，两个「当前」指向不同账号，读起来像自相矛盾；且「上一个」断言了插件无从得知的顺序。现改为同时点名两个账号（`Trae 已登录 X，但本插件绑定的是 Y。`），按钮也改为点明目标（`改用 X`）。

### 测试

- `tests/card-styles.spec.tsx` 新增两组**结构性**防线，各对应一个已发生的真实故障：
  - **括号平衡**：失效时报出偏移量（`expected -1 to be 1` 说不出任何有用信息）。
  - **token 白名单**：15 个 token 全部逐一对照过 DSH；新增 token 必须人工加入白名单——那正是该去 `grep` 一遍 DSH、而不是「编一个看起来合理的名字」的时刻。该白名单同时校验**不得成为无人清理的超集**，删掉圆钮开关后 `--dsw-alias-bg-layer-1` 就此暴露并移除。
  - 同时**刻意没有**加「所有 `var()` 必须带兜底值」这条：本次 bug 恰恰是**错误兜底值**造成的，裸 `var()` 会明显失效，而错误的兜底值只会静默变色。
- `tests/card-accounts-table.spec.tsx` 新增「过期绑定提示」两条：句子必须同时包含绑定账号名与 App 登录账号名；按钮文案必须包含要切过去的账号名。该提示此前**零测试覆盖**，旧文案才能一直躺在那里。
- `tests/card-checkin.spec.tsx` 新增一条：一次签到必须**重读该 region 的每一行**，而不只是被点的那一行（见下）。
- `tests/card-composer-credits-switch.spec.tsx` 随「即点即存」改写：原来断言「点开关不写、按保存才写、放弃修改不写」的三条，改为断言**点击即产生一次且仅一次写入**、且**只写被点的那个字段**（另一开关已在文档中为 true 时不得被这次点击覆盖）、写入落定后方框显示提交值且页面上不存在任何「未保存」标记。
- 开关的可访问名随 `<label>` 包裹提示文字而变化（由 `row.showPointsInMainUi` 变为 `row.showPointsInMainUi row.showPointsInMainUiHint`），测试改为**锚定前缀**而不是要求整串相等。
- `tests/card-accounts-table.spec.tsx` / `card-checkin.spec.tsx` 的行定位从 `li` / `role=listitem` 改为 `role=row` 与 `.dsm-trae-account-row`；行数断言由 2 变 3，并把**表头行必须存在**写成契约的一部分——表头正是「能沿列读下去」的前提。
- 全量 `pnpm run check`（typecheck × 2 + 534 测试 + build）通过（本节各轮次累计后的当前值）。

### 刻意改变的决定（国际版读数显示套餐，而不是隐藏整块）

原实现**刻意**把 `trae-global` 排除在 `TRAE_COMPOSER_PROVIDERS` 之外，理由写在注释里：国际版没有可比的余额，映射过去会渲染「Trae CN」标签配一个破折号——一个没有数字的数字槽位。那个判断对了一半：**标签硬编码确实是错的**，但结论不该是整块消失。

- 现在两个 provider 路由都映射，读数按区域决定显示什么：CN 显示通用积分，ai 显示套餐名。`composer.points` 也从硬编码的 `Trae CN` 改为按区域取（新增 `composer.pointsGlobal`）。
- 对国际版用户来说，此前这个功能的实际行为是「打开开关，什么都没有」；现在至少回答「这个账号是什么档位」。

### 刻意改变的决定（设置区去掉草稿式保存，改为即点即存）

3.2.0 把设置区做成**草稿式保存**：「点『保存』才生效」，两个开关先写进本地草稿，由「保存」统一落盘，「放弃修改」丢弃草稿。本次改为**点击即写**，删除「保存 / 放弃修改」「设置」标题与整个边框盒子。

- **理由**：它保护的只有两个布尔值。让用户为两个布尔值记住「还要按一下保存」，成本大于收益；而同一张卡片里，tab 栏的供应商开关本来就是即点即写——卡片内部因此有**两套提交模型**。改为一套后，用户不必分辨哪个开关需要保存。
- **不丢的那点保护**：写入本身仍是**乐观更新 + 以宿主为准**——点击先立即反映在方框上，写入完成后撤掉乐观值，改读已提交的文档。写失败时方框会**弹回宿主的值**，而不是继续显示一个从未落盘的状态。两个写入者由 `savingSettings` 串行化，因为它们写同一份设置文档。
- **只写被点的那一个字段**：不发整个对象，避免一次点击用陈旧快照覆盖另一个开关在别处发生的改动。

### 刻意改变的决定（撤销本次重做里的圆钮开关）

本次界面重做把 tab 切换与设置项做成了**自绘圆钮开关**（34×20 轨道 + 14px 旋钮），理由写在当时的 CSS 注释里：「让 tab 栏和设置区看起来是同一个产品，而不是旁边放一个原生复选框」。用户看到 WorkBuddy 卡片后指出「选择的样式……都和 WorkBuddy 有区别」，现全部改回**平台原生复选框 + `accent-color`**。

- **原设计有两个说不通的地方。** 其一，同一个插件里的**输入框工具栏开关**（`.dsm-trae-mainui-switch-label`）一直就是原生 checkbox + `accent-color`，圆钮只出现在卡片里，插件自己就不统一；其二，圆钮的选中色用 `--dsw-alias-brand-primary`，而该 token 是 DSH 的**反差色**（浅色 `#0f1115` / 深色 `#f9fafb`），不是强调色——于是「打开」渲染成一枚**纯黑大胶囊**，比卡片里任何元素都重，且和两步之外的原生复选框毫无关系。
- **原生复选框顺带解决主题与可访问性**：勾选态、深色模式、键盘焦点环、高对比度模式全部交给宿主，插件不再维护旋钮几何。行为不变（仍是同一个 `type="checkbox"`，`aria-label` / `aria-labelledby` 与写设置路径都没动），因此行为测试全绿。
- **测试同步改写**：原来锁死旋钮的断言（`dsm-trae-switch-track`、`input:checked+track`、`::after`）改为锁**反向不变式**——必须存在 `accent-color` 规则，且**不得**再出现手绘轨道或 `clip:rect` 隐藏原生框的写法，防止圆钮被无意间改回来。

### 刻意改变的决定（取代 3.2.0 中「不提供逐账号签到」）

3.2.0 明确写过「**账号表格里不提供任何签到操作**，签到按钮仍只有全卡唯一一个」，理由是 Trae 的签到按**每台设备每天一次**计，批量签到只会制造一排假失败。本次改为**每行各带一个按钮**，理由与边界如下：

- **仍然没有「一键全签」**：一次点击只发一次 claim，只针对该行账号；测试继续断言不存在批量控件。3.2.0 反对的是**批量遍历**，不是「让用户自己选哪个账号」。
- **每行如实显示设备级状态**：可领 → `签到 +150`；该账号当天已领 → `已领取`；**本机额度已用但该账号没领** → `本机已签`（绝不显示成「已领取」）。设备额度用完后按钮**直接禁用**，而不是留给用户点一次再吃 9095。
- **新增：一次签到后重读所有行**。设备额度被本次签到花掉后，其它行从「可签到」变为「本机已签」；只刷新被点的那一行会让兄弟行继续展示一个只可能被 9095 拒绝的按钮——正是 3.2.0 想避免的「一排假失败」的弱化版。改为**重读服务端状态**而不是前端猜测：本次签到若并未花掉设备额度（该账号在别处已领），兄弟行照旧保留可签按钮。
## 3.2.0 (2026-10-11)

### 设置与账号区按 WorkBuddy 的组织方式重做

用户反馈「没看到设置菜单变化，WorkBuddy 里设置菜单变化挺大的」。对齐 WorkBuddy 卡片的组织方式后，本插件的设置与账号区从「散落的裸复选框 + 一个下拉框」变成两个有标题、有说明、有明确提交边界的区块：

- **「设置」区块（新）**：标题 + 说明 + 每项一行「标签 + 说明 + 开关」。
  - 两项偏好（`followAppLogin` 跟随 Trae 登录、`showPointsInMainUi` 输入框积分读数）改为**草稿式提交**：改动先留在卡片里，出现「有未保存的修改」提示，点「保存」才写入，点「放弃修改」还原为已保存的值。
  - 保存**只写被改动的那一项**——另一项若在别处（DSH 设置表单、另一个窗口）被改过，不会被本次保存用卡片里的旧值覆盖。写入仍走原有回读校验（`set()` 返回成功不算落地，必须读回一致），失败照旧显示错误行而不是静默回滚。
  - 开关是真正的开关样式（含键盘焦点环），不再是一个贴在右下角、没有任何说明的裸复选框。
- **「Trae 账号」区块（新）**：下拉框换成表格，列为 **账号 / 通用积分 / Token 到期 / 操作**。
  - 每行显示账号名、**产品名**（Trae / Trae 国际版 / TRAE SOLO / TRAE SOLO 国际版——不再是难以辨认的 `solo` 原始标记）、region、来源（桌面端 / Trae CLI / 插件副本）、Token 到期时间。
  - 当前绑定账号带「当前使用」标记且该行操作禁用；点击其它行的「切换」即换绑。切换**只写本 region 的槽位**，另一 region 的绑定原样保留（两个供应商并行时的既有约定，issue #11）。
  - 余额列**按需读取**：点「读取各账号余额」才发请求（该路由每账号一次上游读取，因此**绝不在卡片打开时自动读**，否则看一眼卡片就要为整个账号列表付费）；绑定账号的余额直接来自用量文档，不额外发请求。读取失败会**报错且不清空账号列表**，未知余额显示 `—` 而不是 `0`。

### 刻意不做的事（与 3.1.1 一致，这里再次钉死）

- **没有一键签到、没有逐账号签到**。签到仍是当前账号的单次点击：Trae 的签到按**每台设备每天一次**计（2026-10-11 本机实测：`did_checked_in` 随 `x-device-id` 变化而翻转），设备额度用完后其它账号 claim 只会被 `9095` 拒绝，批量只会制造一排假失败。账号表格里**不提供**任何签到操作，签到按钮仍只有全卡唯一一个；测试直接断言这一点。
- **没有「隐藏/删除账号」**。WorkBuddy 有这项是因为它有宿主侧的隐藏名单（`.dismissed.json`）；Trae 侧没有这套持久化，本次是纯前端重组与交互补齐，不假装提供该能力。

### 测试

- `tests/card-composer-credits-switch.spec.tsx`：两个开关的断言从「点击即写」改为**保存流**——点开关**不产生任何写入**、出现「有未保存的修改」、「保存」后才写入且提示消失、「放弃修改」丢弃草稿且零写入、一次保存只写被改动的那一项、只读 scope 下仍不可写。
- `tests/card-accounts-table.spec.tsx`（新增 7 条）：账号表格渲染与产品名/来源；当前账号被标记且无操作、其它账号可切换；切换只写本 region 槽位并保留另一 region；**打开卡片不读余额**而按需点击才读（且只读一次、带 region 参数）；余额读取失败报错但名单保留；**全卡只有一个签到按钮且不在账号表格内**（禁止逐账号/批量签到的防回归）。
- 全量 `pnpm run check`（typecheck × 2 + 507 测试 + build）通过。

## 3.1.1 (2026-10-11)

### 签到与多账号切换的边界（验证后说明）

- **多账号切换沿用 WorkBuddy 同款用法**：卡片顶部账号下拉切换当前绑定账号、跟随 Trae 当前登录（issue #29）、积分耗尽时提示可切换的其它账号（issue #25）——**切到哪个账号，积分读数与签到就属于哪个账号**。
- **刻意不做「一键签到」**：签到按钮只对当前选中的账号生效，点击一次只发一次 claim 请求（防回归测试见下），**不会**遍历本机其它账号逐个签到。理由是本机实测的 Trae 规则：
  - **Trae 的签到按「每台设备每天一次」计，不按账号**（2026-10-11 本机实测：同一 CN 账号同一天，带本机 `x-device-id` 读签到状态得 `did_checked_in: true`——本机额度已用；去掉该请求头再读同一时刻变 `false`——设备级键控坐实）。
  - 「账号未领、设备已签」（`checked_in: false, did_checked_in: true`）正是**切换账号后的常态**：新账号今天在本机领不到，claim 只会被业务码 `9095`（"该设备今日已参与签到"）拒绝。所以**一键全签没有意义**——只有第一个账号能成功，其余全部被拒，只会制造一排虚假的「签到失败」。
- 行为不变，只是把上述边界写进文档并钉死：设备已签时宿主路由**先读状态、不发 claim**（测试断言 upstream 调用数为 0），把 `9095` 呈现为「本机今日已签到，可换设备或明天」的说明而非错误。

### 测试

- `tests/card-checkin.spec.tsx` 新增：**多账号在场（含跨 region 账号）时，点击签到仍只产生一次 claim POST**，不向其它账号扩散——防止未来把单账号签到改成批量签到。
- 全量 `pnpm run check`（typecheck × 2 + 497 测试 + build）通过。

## 3.1.0 (2026-10-11)

### 修复

- **适配 Trae 新版刷新契约（`DeviceProof` 签名），国内版与国际版一并支持**。原报告「国际版 token 获取不到」的表象是国际版 tab 恒报 `trae: token refresh failed … (http 401); sign in again in Trae`，根因有**两层**：

  1. **表层——绑定了失效账号。** `accounts.ai` 指向的账号来自本机已卸载的 **TRAE SOLO 国际版**，其 access token 已于 2026-10-09 过期；同区域另一个有效账号（Trae 国际桌面版）就在旁边，但 `current()` 刻意不回退（避免静默换人计费），于是整个区域显示未登录。用配置里的账号下拉切一次即可恢复。

  2. **深层——刷新契约已换代（本次修复的主体）。** 官方客户端（Trae CN 3.4.2 / Trae 国际 3.6.2）已从 `/cloudide/api/v3/trae/oauth/ExchangeToken` 换到 **`/trae/api/v3/oauth/ExchangeToken`**，并**强制要求 `DeviceProof`**：

     - `DeviceProof.Signature` = 用**本机 ECDSA P-256 私钥**对 `["POST", 路径, ClientID, RefreshToken, 时间戳秒, nonce]` 做 SHA-256 签名（base64）。**六个字段用换行符连接**——官方 bundle 是 `.join("\n")`，用空格连接会被拒为 `20403 Token device not match`，表现与「密钥不对」**完全一致**，极易误诊。
     - 私钥就存在 `storage.json` 的 `iCubeAuthInfo://icube-dc:<deviceId>` 里，与凭证同一套 AES 加密，**用现有的 `decryptTraeStorageValue` 即可解出**（四版通吃）——不需要 keychain。
     - ClientID **按「是否 SOLO 包」分叉，不按 region**：桌面（cn/sg）→ `ono9krqynydwx5` + `IDE_PC`；SOLO（**solo 与 solo-sg**）→ `en1oxy7wnw8j9n` + `SOLO_PC`。**旧的「SOLO CN 用桌面 ClientID」在新契约下会得到 `10101 无效参数`**——这正是旧 `REFRESH_CONTRACT` 表的失效点。

  实现：`src/refresh.ts` 重写为「当前契约（带签名）优先、旧契约回退」，`src/identity.ts` 新增 `deviceKeyPairOf()` 读出 keypair 并补 `DeviceName`/`DeviceModel`，宿主把 keypair 随 DeviceInfo 传入。**没有 keypair 时（CLI-only 或旧安装）直接走旧契约**，不发送注定被 `20405 Device proof required` 拒绝的请求。

- **顺带修掉一个更隐蔽的老 bug：旧契约的 ClientID 一直用错。** 实测四个 edition 在旧 `/cloudide` 路径上**都能刷新成功**，但**必须用各自对应的 ClientID**（用错 → `10101 refresh token is not matched to the client`）。这说明该分叉**属于 OAuth client，不属于 endpoint**，而 3.1.0 之前插件在旧路径上**写死桌面 ClientID**，所以 **`solo` 与 `solo-sg` 的旧路径一直是 400**——国际 SOLO 账号一旦过期就再也刷不回来，正是本次报告的现象。现在两条路径共用同一张按 edition 分叉的 ClientID 表，四个 edition 在**两条路径上均实测 200**。

- 错误码语义已实测归档（`docs/INTL_SG_EVIDENCE.md` §2.2.1）：`20405` 完全没带 proof、`20403` proof 对不上、`10101` ClientID 用错、`20101` refresh token 本身失效。

### 证据

- 两条独立来源交叉：**读客户端 bundle**（`NPe()` 签名函数、`$v()` ClientID 分支、`m(t)` 请求头）+ **读 App 自己写的请求日志**（`[exchangeTokenByRefreshToken] request …` / `[exchangeToken] response success`），再用**四个 edition 实测**验证：cn / sg / solo / solo-sg **全部 HTTP 200**。
- `DeviceInfo` 必填梯度实测：`DeviceID` + `PlatformCode` + `DeviceType` 必填（去掉 `DeviceType` → `20403`），`MachineID` / `ClientVersion` / `DevicePublicKey` 可省（实现仍带全，与官方同形）。
- 成功响应新增记录 `RefreshExpireAt`（此前被丢弃）。

### 测试

- `tests/refresh.spec.ts` 重写：四 edition 的路径/ClientID/PlatformCode、proof 用**真实 P-256 密钥**签发并按换行消息验签（并断言空格连接必然验签失败）、无 keypair 降级、当前契约被拒后回退、两条路径失败都进错误信息。
- 全量 `pnpm run check`（typecheck × 2 + 495 测试 + build）通过；并用**构建产物 `lib/index.js`** 对四个 edition 做了端到端实测。

## 3.0.1 (2026-10-10)

### 修复

- **跟随 Trae 当前登录的账号（issue #29）**。在 Trae 桌面端**退出换登录**后，插件此前一直绑定**换号前**的账号继续计费，而同族插件 `dsh-connect-workbuddy` 会自动跟随 App 的新登录；报告人需要每次手动打开账号下拉切一次。根因是两处：`TraeCredentialStore.preferred()` 只取 `credentials[0]`（**不认哪个来源是 App 的 live 登录**），`current()` 在 `accountId` 有值时**严格绑定、find 不命中也不回退**（刻意为之，见 `src/auth.ts` 的注释——避免悄悄给用户换一个计费账号）。

  分两条路径修，**都不改变未勾选用户的任何行为**：

  1. **`preferred()` 改为 live 登录优先**（`source === 'desktop'` 的凭据先于插件自己的刷新副本）。只改**排序**、不改 `readAll()` 的取值去重——同一账号仍保留更长寿的副本，否则会退回「有效 token 在隔壁文件却读成过期」的旧问题（`src/auth.ts:371-384` 的注释）。这修好「从未显式选择」的默认路径，与 workbuddy 对齐。
  2. **显式绑定的跟随**：新增只读方法 `liveLogin()` 报告「App 当前登录 ≠ 绑定账号」的**不一致**（纯读，绝不静默换绑）；卡片在账号下拉旁给出**提示行 + 一键切换**（复用与下拉相同的 `switchAccount` 写入，保持单一写入路径）；新增配置字段 `followAppLogin`（volatile，默认**关闭**）让宿主在每次配置生效时自动重绑——**默认关**是因为自动换绑意味着换人计费，必须由用户主动勾选，未勾选时提示行就是手动通道。

  配套：usage 文档新增 `appLogin` 字段（仅在不一致时携带，健康文档不加字段、扫描失败也不拖垮整个文档），双语文案 `row.appLoginMismatch` / `row.appLoginFollow` / `row.followAppLogin`，README「多账号切换」补充该行为说明。

### 测试

- 新增 5 个：`preferred()` 优先 App 登录（旧 own 副本仍列出但不默认选中）、`liveLogin()` 三种不一致/一致状态、usage 文档 `appLogin` 的携带/省略/扫描失败降级；集成测试的 `MemorySettings` 补上 `revision` 冲突门（建模真实 `SettingsConflictError`）与新 volatile 字段 `followAppLogin`。
- `pnpm run check`（typecheck + 全量测试 + build）通过。

## 3.0.0 (2026-10-07)

> **积分从「侧边栏常驻一行」改为「输入框工具栏的按供应商读数 + 账号表格浮层」。**
>
> 这是一次**大版本**，因为它含一处功能移除与一处行为变更：
>
> - **侧边栏积分行已移除**（2.13.0）。它与同族插件 `dsh-connect-workbuddy` 争同一条共享行，实测被挤成裁切的碎片；现在积分只在输入框工具栏出现，且**只在选中的模型属于本插件时**出现。
> - **`showPointsInMainUi` 重新生效**：2.11.0–2.13.2 期间读数无视该字段、始终渲染；现在重新遵守它（**默认关闭**）。字段为 `true` 的用户读数保留。
>
> npm 上的 `latest` 此前是 **2.10.0**——2.11.0 至 2.14.0 **均未发布**，因此从 npm 升级会一次性拿到下面全部内容。

### 自 2.10.0 以来的变化

**新增**

- 输入框工具栏积分读数（2.11.0）：`Trae CN · <数值>`，5 分钟自动刷新，**仅当选中本插件模型时出现**。
- 读数整块可点击 → 锚定浮层（2.12.0），`Esc` 或点击外部关闭。
- **浮层改为账号表格**（2.14.0）：本区域每个账号一行、**只列通用积分**、**点行即切换账号**，手动刷新按钮在浮层内。
- 卡片恢复「在输入框工具栏显示积分读数」开关（2.13.3），并只出现在**国内版**面板（2.13.4）。

**移除 / 行为变更**

- 侧边栏积分行及其行内 `×` 关闭按钮已移除（2.13.0）。
- 读数限定国内版（2.13.4）：国际版是订阅制，其用量文档不含 `credits` 字段。
- `showPointsInMainUi` 重新生效，**默认关闭**。

**修复**

- 与 `dsh-connect-workbuddy` 侧边栏行重叠、被挤成裁切（2.10.3）。
- 读数字号过大、颜色过深（2.13.6）。
- composer 整段样式丢失导致默认按钮方框、浮层不显示（2.13.5）。
- 客户端整半无法加载：`react-dom` 被内联，`process.env` 在浏览器抛错（2.13.2）。
- 账号表格：绑定账号无数字、切换账号后另一账号丢失积分（本版）。

### Fixes

- **切换账号后，另一个账号不再丢失积分**。真机复现：绑定账号切换到 B 后，A 那行变成「—」。

  根因是 `readAll()` 的副本合并规则——**桌面副本先入，own 副本同 id 即跳过**，于是插件自己刷新出来的有效凭据被丢弃，账号永远「token 过期」，而有效 token 就在隔壁文件里：

  | | 访问 token |
  | --- | --- |
  | `~/.dsh/.trae-auth.cn.json`（15:08 刚写入） | **有效到 2026-10-14** ✅ |
  | `credentialOf()` 实际取到的桌面副本 | 过期于 **2026-09-27** ❌ |

  修复：**按账号归并，同一 id 保留访问 token 更长寿的副本**。插入顺序仍跟随桌面列表，因此「选哪个账号」不变——只改「同一账号取哪份副本」。这也解释了为何该 bug 只在**切换之后**出现：`ownAuthPath()` 每区域一个文件，绑定账号刷新会覆盖它。

- **绑定账号的取数改走会刷新 token 的路径**（`/account-credits` 端点）。它的存储 token 是已过期状态，而 `creditsOfAccount` 是纯查找、按设计原样返回过期 token（`creditAlternatives` 因此专门排除选中账号）；表格不排除，故改用与用量接口同一条 `deps.client(region)` 路径，并在客户端用量文档兜底——同一屏上读数与表格不能对同一账号给出两个答案。

- **积分浮层表格样式**：统一行高与首列对齐（按钮承担全部左右内边距并回拉，使标签与表头对齐）、表头细分割线、当前账号加粗与绿点、悬停只作用于可点的按钮。

### Screenshot

本图为修复后的实际呈现——两个账号各有数字，输入框读数与选中账号一致：

<img src="docs/assets/dsh-connect-trae-composer-credits.png" width="536" alt="Trae credits panel: a table of accounts with their general balance, and the composer readout below" />

## 2.14.0 (2026-10-07)

> **积分浮层改为表格：本区域每个账号一行、只列通用积分、点行即可切换账号。**

### Features

- **浮层改成一张表格**：表头「账号 | 通用积分」，**本区域有几个账号就显示几行**。
- **只列通用积分**，去掉 Work 积分那一栏。表格里放两列数字是噪音，而 Work 积分本来就不参与消耗——明细该去卡片看。
- **点行直接切换账号**。当前账号那行标记为当前（绿色圆点）且**禁用**（点了是无效写入）；其余行可点。
- 刷新按钮保留在浮层里。

### 切换的正确性

`accounts` 是**共享字段**，卡片和这个表格是它的**两个写入者**。因此把 `configuredAccountsOf`（深解包 + 合并规则）从卡片私有**提到 `status-paths.ts` 共用**：两个写入者必须共用同一条合并规则，否则会分叉。这条规则本身是踩出来的——`{ ...configured, [region]: id }` 若不解包会把 `{get()}` 引用散播进配置文档，**丢掉另一个区域的选择并把函数泄漏进去**。

写入仍然**读后校验**：`set()` resolve 不等于落库，读回不是目标值就报错，而不是把标记画在一个从未被选中的账号上。

### 新端点：`/plugins/dsh-connect-trae/account-credits`

返回本区域**每个账号的通用积分**。三个取舍：

1. **只在浮层打开时才取**（每账号 1 次上游读）。5 分钟的读数**不按账号数量翻倍**——健康余额不该为一张没人看的表付费，这与 `creditAlternatives` 只在余额归零时才触发是同一条原则。有测试锁住这一点。
2. **不排除已选账号、不排除 0 余额账号**。`creditAlternatives` 的那两条排除是为「你可以切过去的账号」设计的，而这张表是「**这里有什么**」的清单，两条都不适用。
3. **读失败的账号仍在表里**（只是没有数字）——面板的目的是**看见有哪些账号并切过去**，一个过期 token 不该让它从表里消失。

未提供 `creditsOfAccount` 的宿主也会列出账号（无数字）。

### Tests

- 全仓 476 → **480**。
- **客户端**（新增 4 例）：只在**浮层打开**时取账号积分（锁住成本决策）；当前行禁用、其余行可点；切换写入 `accounts` 且**保留另一个区域**的选择；按当前账号行不产生任何写入。
- **宿主**（新增 4 例）：列出**全部**账号（含已选、含 0 余额）；读失败的账号保留但无数字；无 `creditsOfAccount` 时仍列账号；**不混入其它区域的账号**。
- **变异验证 4+1 次全部被抓**：合并丢掉另一区域 → 1 例；表格不显示数值 → 1 例；打开前就取积分 → 2 例；当前行不禁用 → 3 例；像 alternatives 那样过滤 0 余额 → 1 例。
- 顺带修复测试桩：stub 之前对**所有** URL 返回用量文档，会把新端点的 `accounts` 填成 `[]`，使表格为空——测试会因**错误的原因**通过/失败。现已按 URL 分流应答。

## 2.13.6 (2026-10-07)

> **输入框积分读数：字号 12px、颜色改为浅一级的 `label-tertiary`。**

### 变更

2.13.5 把触发器改成了纯文本外观，但用了 `font: inherit` / `color: inherit`——**继承了输入框正文自己的字号与正文色**，于是读数比旁边的权限/专家/模型控件更醒目，用户反馈「字太大了，颜色也深」。

积分是**次要信息**，不该抢眼。改成显式值：

| | 之前 | 现在 |
| --- | --- | --- |
| 字号 | `inherit`（输入框正文，约 14–15px） | **`12px`**（本插件 2.11.x 的原设计值） |
| 颜色 | `inherit`（正文色，深） | **`--dsw-alias-label-tertiary`**（浅一级） |

参照的是 shell 自己的同排控件 `ContextMeter`——它用的正是 `label-tertiary`，本行的读数与它并排，口径一致。

顺带删掉多余的 `font: inherit`：一旦 `font-size` / `line-height` 是显式的，它既多余又会与之后的声明争夺层叠顺序。

### Tests

- 全仓 472 保持通过；守卫测试补上这两条断言（`font-size:12px` 与 `label-tertiary`），使这次的反馈不会再被后续改动悄悄退回。
- **变异验证**：改回 `14px` + `inherit` → 1 例失败。

## 2.13.5 (2026-10-07)

> **修复：输入框积分读数完全没有样式——丑按钮方框、点开没有账号面板，是同一个原因。**

### 根因

**composer 的样式根本没有被注入。** 2.12.0 我把 `.dsm-trae-composer-*` 写进了 `TRAE_SIDEBAR_CSS` 那个模板里，而 2.13.0 移除侧边栏时把整个常量删掉——**连带删掉了 composer 的样式**。此后（2.13.0–2.13.4）这个组件渲染时没有任何规则可用：

- 触发器 → 退回浏览器**默认按钮样式**，于是变成截图里那个带边框的方块；
- 浮层 → 没有 `position: fixed`，内联的 `left/top` 因此**被忽略**，它落在文档流里、根本不在触发器附近——所以你**看不到账号面板**。

两件事是同一个原因。

### 修复

- 新增**独立**的 `COMPOSER_POINTS_CSS`，由 `ComposerPoints` 在**模块加载时注入 `<head>`**（与卡片同一套幂等模式，重复渲染不会重复插入）。
- **触发器改为纯文本外观**：`border:0`、`background:transparent`、`color/font: inherit`——静止时和周围的输入框文字完全一致，只有 `padding` 提供点击区域，悬停时才有底色提示可点。即「保留之前的样式，只加一个点击区域」。
- **浮层恢复 `position: fixed` + `z-index`**，材质取自 shell 的 `--dsw-*` 令牌（跟随主题，不再硬编码明暗值）。
- 浮层的刷新按钮**不再依赖 `.dsm-btn`**（那个类在只随卡片注入的 `TRAE_CARD_CSS` 里，composer 永远拿不到），改为自带样式。

### 防复发

新增 **`tests/composer-styles.spec.tsx`**（5 例），把这次漏掉的东西变成断言：

- 组件确实在 `<head>` 写入了样式标签，且**重复渲染只写一次**；
- **组件渲染的每一个 `dsm-*` 类，在它注入的样式表里都必须有规则**；
- 浮层规则必须含 `position:fixed`（这一个属性的缺失就是面板消失的原因）；
- 触发器必须 `border:0` + 透明背景，且存在 `:hover` 状态。

**变异验证 4 次全部被抓**：构造了 `<style>` 却不挂进 `<head>`、触发器规则丢失、浮层改为 `absolute`、触发器改回带边框——各 1 例失败。

之所以必须写成这种结构断言：jsdom **不做布局、不参与层叠**，所以「样式被整个删掉」在原有 460+ 个测试里一条都不会红。这已经是本次会话里第三类「注释/删块副作用导致的静默破坏」，现在有了针对它的守卫。

### Tests

- 全仓 467 → **472**。

## 2.13.4 (2026-10-07)

> **修正积分开关的位置：它是国内版专属，却放在了卡片顶部，看起来对两个区域都生效。**

### 变更

- **开关移入「国内版」面板**，紧邻它的账号区，不再挂在卡片顶部：位置本身就是一种声明——放在顶部意味着它对两个 tab 都成立。
- **读数限定国内版**。这是一处**潜在 bug 的修复**，不只是配合开关：国际版的用量文档是由 `payStatus` 构建的，**根本不带 `credits` 字段**（宿主 `webStatusFor` 对 `region === 'ai'` 提前返回），因为国际版是订阅制、没有可比余额。此前 `trae-global` 也被映射到读数上，于是选中**国际版模型**时会渲染出 `Trae CN · —`——一个写死「CN」的标签配一个空数字。
- **开关放在「已登录」子树之外**。它关联的积分数字确实只在已登录时才有，但把开关嵌在那里会导致**未登录的用户恰恰找不到它**——而「找不到这个开关」正是上一个版本要解决的问题。

### Tests

- 全仓 466 → **467**。
- 新增「**国际版 tab 上开关不存在**，切回国内版又出现」的用例——这是本次修正的核心契约。
- 把「国际版也渲染并抓取财务数据」的旧用例反转为「**国际版不渲染、不抓取**」，并注明这是**数据决定**而非供应商决定（该用例传入的是**已开启**的开关，以证明拦下它的是区域规则）。
- **变异验证 2 次全部被抓**：去掉「仅国内版」限制 → 1 例失败；把国际版映射加回读数 → 2 例失败。

## 2.13.3 (2026-10-07)

> **把「显示积分」开关加回设置卡片，这次控制的是输入框的积分读数。**

### 背景

2.13.0 移除侧边栏积分行时，我把卡片里那两处「在DSH主界面显示积分状态」复选框一并删了——理由是输入框读数会自动出现、不需要开关。用户随后去找这个开关，发现没有了。

用户是对的：**输入框工具栏是与 shell 自己的权限/专家/模型控件共享的一行**，那里的读数应当由用户主动开启，而不是默认塞进去。2.13.0 到 2.13.2 之间它是无条件渲染的。

### 变更

- **恢复开关**：卡片顶部一个复选框「在输入框工具栏显示积分读数」（英文 `Show credits in the composer row`），带说明性 tooltip。
- **字段复用 `showPointsInMainUi`**，而不是新建一个：已经把它设为 `true` 的用户（例如为了旧侧边栏行开启过的人）升级后**读数直接保留**，不会发现它悄悄关掉了。
- **默认关闭**（与之前对侧边栏行声明的偏好一致）。因此：字段为 `true` 的用户保持显示；字段缺失或为 `false` 的用户在 2.11.0–2.13.2 期间**曾看到过**读数，升级后不再看到，需要勾选开启。
  - 这一条是**行为变更**，明确记录在此：2.11.0 起读数无视该字段、始终渲染；现在它重新遵守这个字段所表达的用户意图。
- 开关是**唯一写入者**：读数本身不带控件。写入沿用卡片其余设置同样的「写后读回校验」，避免出现渲染了却存不下去的假开关。

### 实现

- `ComposerPointsGate` 接收注入的 `settingsScope`，订阅它，只在 `showPointsInMainUi === true` **且**当前模型属于本插件（`trae`/`trae-global`）时渲染。两个条件相互独立，任一不满足即零 DOM、零请求。
- 客户端入口把 `settingsScope` 一并注入 `conversation.input.left` 槽位。

### Tests

- 全仓 461 → **466**（+5 卡片开关测试，gate 测试从 5 → 8）。
- **刻意修正了一处会“假通过”的测试**：`renders nothing while ANOTHER provider is selected` 与新开关叠加后，会因为「开关关闭」而不是「供应商不匹配」通过——即那条断言会失去意义。现在它显式传入**已开启**的 scope，确保仍在验证供应商判断。同理处理「投影尚未就绪」那条。
- 新增卡片测试直接点击**真实复选框**并断言 `scope.set('showPointsInMainUi', …)`：本插件曾出过「复选框渲染了但存不下去」的假开关，所以断言写在该字段上，且控件按**标签**选取而非位置（卡片里还有两个区域开关）。
- **变异验证 4 次全部被抓**：缺失即视为开启 → 1 例失败；完全不理会开关 → 4 例；复选框点了不写入 → 2 例；字段名大小写写错 → 2 例。

## 2.13.2 (2026-10-07)

> **修复 2.12.0 起客户端整半无法加载。2.13.1 的归因是错的，这一版是真正的原因。**
>
> ```
> web boot: 1 entry did not activate
> dsh-connect-trae: import failed
> ```
>
> 受影响版本：**2.12.0、2.13.0、2.13.1**。

### 真正的根因

2.12.0 为积分浮层引入了 `import { createPortal } from 'react-dom'`。**`react-dom` 不在 `tsdown.config.ts` 的 `CLIENT_EXTERNALS` 名单里，于是被内联打包**，其 CJS 构建开头就是：

```js
if (process.env.NODE_ENV !== "production") { … }
```

浏览器里没有 `process` → 模块**求值时**抛 `ReferenceError: process is not defined` → 整个客户端半边 import 失败。

证据链：

| | |
| --- | --- |
| 产物里 `process.env` 出现次数 | 2.13.1 为 **5**，修复后为 **0** |
| 产物体积 | 2.13.1 为 **1,072,561 B**（含内联 react-dom），修复后 **119,427 B** |
| 宿主是否注册 `react-dom` | 是（`staticModules` 里有 `"react-dom":Rf,"react-dom/client":Df`） |
| 同族插件 `dsh-better-sidebar` | 产物为 `require("react-dom")`（外部化），因此正常 |

### 修复

- `react-dom` 与 `react-dom/client` 加入 `CLIENT_EXTERNALS`，改为向 shell 的模块加载器 `require`，不再内联。

### 2.13.1 的归因错在哪（保留记录）

2.13.1 判定原因是「值导入了 `@deepseek-ai/dsh-client-ui-primitives`，浏览器无法解析」。**这是错的**：我把宿主的前端 bundle 反出来看了它的模块加载器，`staticModules` 明确注册了该包：

```js
{ react, "react/jsx-runtime", "react-dom", "react-dom/client",
  "@deepseek-ai/cordis", "@deepseek-ai/dsh-client-store",
  "@deepseek-ai/dsh-client-ui-slots",
  "@deepseek-ai/dsh-client-ui-primitives",   // ← 注册了
  "@deepseek-ai/dsh-client-ui-dockkit" }
```

我当时只对比了「2.11.1 有两个 require、2.12.0 有三个」，看到多的那个就下了结论，**没有去验证那个 require 在浏览器里到底能不能解析**。真正变化的是 `createPortal` 带来的 react-dom 内联，证据（`process.env`、1MB 体积）一直都在产物里。

2.13.1 顺带把两个浮层 hook 改成了本地实现（`src/client/popover.ts`）。这个改动本身是好的（少一个运行时依赖、测试无需 mock），因此**保留**；但它的注释里那段错误归因已改正。

### 防止复发（这一版的重点）

`tests/client-runtime-imports.spec.ts` 重写为两条**真正的不变量**——之前的版本禁止一切 DSH 值导入，那是基于错误前提的：

1. **凡值导入必须已外部化**。若一个 shell 已提供的包没进 `CLIENT_EXTERNALS`，它就会被内联——这正是 react-dom 事故。
2. **凡外部化的导入必须是 shell 注册过的模块**，否则产出的 `require(...)` 解析不到。

宿主注册表在测试里以常量记录，来源已在注释里写明（前端 bundle 的 `staticModules`）。

- **已验证能抓住真实事故**：把 `react-dom` 移出 `CLIENT_EXTERNALS`（即还原 2.12.0 的状态）→ 2 例失败；导入一个未注册的包 → 1 例失败。
- 该守卫跑在常规测试里、**不需要构建产物**，在引入问题的那一行就失败。
- 附带修掉一个解析 bug：解析 `CLIENT_EXTERNALS` 时注释里的撇号（`shell's`）会骗过引号匹配、把注释文本当成条目，现改为先剥离注释再按行匹配。

### Tests

- 全仓 455 → **457**。

## 2.13.1 (2026-10-07)

> **紧急修复：2.12.0 引入的客户端整半无法加载。**
>
> ```
> web boot: 1 entry did not activate
> dsh-connect-trae: import failed
> ```
>
> 受影响版本：**2.12.0、2.13.0**。2.11.1 及更早不受影响。

### 根因

2.12.0 为积分浮层加了锚定定位，为此在客户端入口**值导入**了 `@deepseek-ai/dsh-client-ui-primitives`。

插件的客户端 bundle 由 shell 的模块加载器载入（`window.__ModuleLoader__.load({ factory: (require) => … })`），它只注册了极少数模块名。tsdown 会把该值导入转成一个外部 `require(...)`，而浏览器无法解析它——**整个客户端半边因此加载失败**。

**这个不变量一直写在仓库里**：`tests/client-activation.spec.tsx` 明确记录「入口的运行时依赖只有 React 和本地文件——所有 DSH 包都是 type-only 导入、编译期被擦除」。2.12.0 破坏了它，而且**所有测试依然全绿**：测试里该包被 mock、Node 也能从 node_modules 解析它，**问题只存在于浏览器中**。

### 修复

- 两个 hook（`useAnchoredPosition` / `useDismissOnOutsidePointer`）**改为本地实现**，新增 `src/client/popover.ts`，零 DSH 导入。行为对齐 shell 版本：同一套上/下放置与视口夹取、同一套滚动（capture）/缩放/浮层尺寸变化时重测、同一条「按下位置既不在触发区也不在浮层内则关闭」规则。
- 移除入口的 primitives 值导入，以及为此引入的依赖注入绕路。
- 产物恢复为**只有 `react` 与 `react/jsx-runtime` 两个 require**——即 2.11.1 那个已验证可用的状态。

### 防止复发

- **新增 `tests/client-runtime-imports.spec.ts`**：静态扫描 `src/client/**`，**若有任何 DSH 包的值导入即失败**（`import type` 允许，编译期被擦除）。这条守卫**已验证能抓住 2.12.0 的那个错误**。它跑在常规测试里、不需要构建产物，**在引入问题的那一行就失败，而不是等到启动时**。
- 新增 `tests/popover.spec.tsx`（14 例）覆盖本地 hook 的真实几何与关闭规则。

### Tests

- 全仓 438 → **455**。**变异验证 5 次全部被抓**：定位忘记减去浮层高度 → 2 例；`align=end` 失效 → 1 例；去掉水平夹取 → 2 例；点浮层自身被当成外部点击 → 1 例；关闭状态下仍挂监听 → 1 例。
- 另：`client-activation.spec.tsx` 中 2.12.0 为此加的 primitives mock **已删除**——该测试恢复为「加载真实入口、零 mock」。

### 教训

「所有测试全绿」不能证明插件能加载。这个仓库的测试把 DSH 包都 mock 掉了（Node 需要），因此**构建产物里出现什么 require，测试看不见**。现在这条静态守卫补上了这个盲区。

## 2.13.0 (2026-10-07)

> **移除侧边栏积分行。侧边栏不再有任何本插件的痕迹，积分只在输入框工具栏、且仅在选用本插件模型时出现。**

### 变更

- **删除侧边栏积分行**（`sidebar.footer.action` 槽位已不再注册）。侧边栏底部是**一条根级共享行**，两个连接器插件各占一行必然互相挤压——2.10.3 的修复只是让本插件的行不被裁切，位置依然各占一行。现在积分只在输入框工具栏出现，而那里是**按会话、按供应商**的，同一时刻只有一个插件的额度是相关的。
- **删除卡片里两处「在DSH主界面显示积分状态」复选框**：它们控制的侧边栏行已不存在，留着就是死开关。
- 删除随之无用的代码：`SidebarPoints.tsx`、`SidebarPointsGate.tsx`、`TRAE_SIDEBAR_CSS` 全部侧边栏样式、12 个仅服务于该行的文案键（`sidebar.*` 与 `row.showPointsInMainUi*`）、以及 `togglingMainUi` 状态。

### 关于配置字段 `showPointsInMainUi`

**保留在 schema 中，但已废弃、不再被读写。** 用户可能已经保存了这个字段的值；从 schema 里删掉一个已持久化的配置字段，会让那份数据对宿主设置存储变成未知键。保留一个死字段的代价，远小于数据变动。字段描述已改为说明它已废弃。

### Tests

- 全仓 49 → **47** 个文件、450 → **438** 个测试（删除 `sidebar-points` 10 例、`card-mainui-switch` 2 例——它们测的正是被删掉的功能）。
- 槽位断言更新为三个（`plugins.bundle.config`、`plugins.row.config`、`conversation.input.left`）。
- **过程中的一个真实错误**：用脚本按注释边界删除侧边栏注册块时，把紧邻其后的 composer 注册块**一起吞掉了**（两块的结束边界重叠）。是激活测试的槽位数量断言立刻发现的（注册数从 3 少到 2）——这正是那条断言存在的价值。已恢复 composer 块。

## 2.12.0 (2026-10-07)

> **输入框积分读数改为可点击：整块点击打开浮层，浮层内显示账号与积分，手动刷新按钮移入浮层。**

### Features

- **整块可点击**：`Trae CN · 3,392` 本身就是一个按钮（`aria-haspopup="dialog"`），**行内不再有刷新按钮**。这一行与权限/专家/模型控件共享，必须保持窄；而把操作收进浮层，正好与旁边的「专家」控件是同一套交互。
- **点击弹出锚定浮层**（浮现在控件上方，`Esc` 或点击外部关闭），内含：
  - **账号**（回答「这是谁的额度」）
  - **Work 积分** 与 **通用积分** 两个桶，各自数值
  - **最近刷新时间**
  - **手动刷新按钮**（从行内移到这里）
  - 刷新失败时在浮层底部报错；未登录时显示「未登录」
- 沿用宿主原语 `useAnchoredPosition` + `useDismissOnOutsidePointer`，与 shell 其它浮层（ContextMeter 等）行为一致。

### 依赖注入的架构决定

浮层所需的那两个 hook **由客户端入口注入**，组件本身不 import `@deepseek-ai/dsh-client-ui-primitives`。原因：该包是浏览器 bundle（自身 `import '*.module.css'`，并依赖 `clsx`/`mdast-util-*` 等 Node 无法解析的传递依赖），组件一旦 import 它，Node 测试环境就无法加载它。

- 组件对 `popover` 缺省时使用**惰性桩**（不定位、不自动关闭），保证两个 hook **每次渲染都被调用**——条件调用会改变 hook 数量、违反 hooks 规则。
- 组件测试因此无需 mock 任何东西即可渲染。
- `client-activation.spec.tsx`（该测试要加载**真实入口**）沿用本仓库既有约定 mock primitives——与 `card-*.spec.tsx`、`sidebar-points.spec.tsx` 一致；mock 的是第三方 UI 库，不影响它验证的 `inject` 数组。

### Tests

- 全仓 449 → **450**（+1）：新增「`Esc` 关闭浮层」用例。
- 补强了浮层内容断言：此前只断言了字段名存在，**没验证数值**；现在断言账号名与两个桶的**具体数值**（fixture 中 work=1,777 / general=3,392，两者互不相同，避免「两个桶显示同一个数」这种错误不被发现）。
- **变异验证 6 次全部被抓**：去掉圆点 → 2 例失败；去掉 `aria-haspopup` → 1 例；点击不再打开浮层 → 1 例；浮层不显示 Work 积分数值 → 1 例；浮层不显示账号 → 1 例；`Esc` 不再关闭 → 1 例。
  - 其中「浮层不显示 Work 积分数值」与「`Esc` 不再关闭」**最初都没被抓到**：前者因为断言只看字段名、不看值；后者因为根本没测。两处已补。

## 2.11.1 (2026-10-07)

### 变更

- **输入框积分读数去掉「积分」二字，改用中心圆点分隔**：由 `Trae CN 积分 3,392` 改为 **`Trae CN · 3,392`**（英文同样是 `Trae CN · 3,392`）。
  - 这一行与权限/专家/模型控件共享空间，必须保持窄；圆点与旁边模型选择器的写法（`DeepSeek-V4.1-Flash · x0.08`）属于同一套视觉语言。

### Tests

- 全仓 447 → **449**：新增「真实文案断言」——直接对**打包的中英文文案表**断言（`Trae CN`、无 `积分`/`credits`），并用真实中文 `t` 渲染断言文本恰为 `Trae CN · 3,392`。
- 之所以加这条：组件测试里的 `t` 返回的是**键名**，因此「真实文案里又混回 `积分`」这种改动永远不会让组件测试变红——必须直接断言文案表本身。
- **变异验证 2 次全部被抓**：圆点换成空格 → 1 例失败；真实文案里加回 `积分` → 1 例失败。

## 2.11.0 (2026-10-07)

> **新增：在输入框工具栏显示「Trae CN 积分」——只在当前模型属于本插件时出现。**
>
> 这样两个连接器插件不再争同一个位置：侧边栏底部是**一条共享的根级行**，两个插件各放一行就会互相挤压（实测结果是本插件的行被压成裁切的「Tr」，见 2.10.3）；而输入框工具栏是**按会话、按供应商**的，同一时刻只有一个插件的额度是相关的。

### Features

- **输入框工具栏的积分读数**（`conversation.input.left` 槽位，位于「专家」与模型选择器之间）：
  - 显示 `Trae CN 积分 <数值>` + **一个刷新图标按钮**——不占标签、不放第二个按钮，因为这一行与权限/专家/模型控件共享，必须保持窄。
  - **按供应商显示**：读宿主自己的 `modelSelection` 投影，只有当前模型的 provider 是 `trae` / `trae-global` 时才渲染。选其它供应商的模型时**完全不渲染**（无 DOM、无请求）。
  - `next` 优先于 `lastUsed`：已经切换但尚未发送的选择，才是输入框上显示给用户看的那个。
  - 5 分钟自动刷新；点击图标可手动刷新；失败保留上次数值。
  - 数值为**通用积分**（`credits.generalAvailable`），与卡片上那一栏口径一致。

### 为什么用投影而不是插件自己的状态

`modelSelection` 投影是**模型选择器写入、下一次请求实际使用**的那个值，因此读数不可能与生效的模型不一致。

### 为什么改到输入框工具栏

侧边栏底部（`sidebar.footer.action`）是**根级共享行**：它按横向 flex 排列 shell 自己的按钮与所有插件的贡献，两个插件各占一行就会互相挤压。输入框工具栏是**会话作用域**且能读到当前供应商，因此天然只显示相关的那一个——**这是「各自占位置」问题的结构性解法，而不是把行做窄一点**。

### Tests

- 全仓 435 → **446**（+11）：`selectedProviderOf` 的四种退化输入；**另一个供应商时零渲染零请求**；投影未就绪时零渲染；`trae` → CN 区域、`trae-global` → 国际区域；**直接以非本插件 provider 渲染组件时零渲染零请求**；读数取通用积分而非汇总；行内**只有 1 个按钮**且是刷新图标。
- **变异验证 3 次全部被抓**：忽略 `next` 只看 `lastUsed` → 1 例失败；改回汇总口径 `available` → 2 例失败；去掉组件内层的归属守卫 → 1 例失败。
  - 其中「去掉归属守卫」最初**没被抓到**：外层 Gate 已经过滤，组件内层守卫是纵深防御，两条都被删也不会红。为此补了一条**直接以外部 provider 渲染组件**的用例——这个盲区正是「冗余守卫无人覆盖」的典型。

## 2.10.3 (2026-10-07)

> **修复：与同族插件 `dsh-connect-workbuddy` 的积分行重叠，我们的行被挤成裁切的一小条。**

### 问题

侧边栏底部同时显示两个插件的积分时，实际呈现是：

```
WB CN 积分： 3,392   刷新
WB AI 积分： 0      刷新
Tr                        ← 我们的行只剩开头两个字母
```

根因：**shell 把 `sidebar.footer.action` 渲染成一个横向 flex 行**（它自己的按钮 + 每个插件的贡献都在同一行）。我们的行容器**没有声明占满整行宽度**，于是被排到其他行旁边、挤进剩余空间里。

### 修复

- 行容器加上 **`flex: 0 0 100%` 与 `min-width: 0`**，声明独占整行宽度——这样无论 footer 里有多少其他贡献，本行都占满一行而不是被挤压。
- 这与 `dsh-connect-workbuddy` 的做法一致：它在自己的 Gate 注释里记录过同一问题（「fragment 让两行成为横向 flex 的兄弟节点，两行被并排挤在一起，用户报告不可读」），并同样用「声明宽度」解决。

### Tests

- 全仓 435 保持通过。这一处是**纯布局**问题：jsdom 不做布局计算，因此**单元测试无法覆盖**——判断依据是真实界面截图与两处 CSS 的逐行对比。这一点如实记录，避免留下「测试全绿所以没问题」的错觉。

## 2.10.2 (2026-10-07)

### 变更

- **侧边栏标签改为 `Trae CN 积分`**（英文 `Trae CN credits`），对齐同族插件 `dsh-connect-workbuddy` 的呈现格式（`WB CN 积分： 3,392`）——即「**产品缩写 + 区域 + 积分**」。
  - 上一版是 `Trae通用积分`，没有区域标记。加上 `CN` 后，与 workbuddy 的两行（`WB CN 积分` / `WB AI 积分`）在视觉上属于同一套语言。
  - 数值仍是**通用积分**（`credits.generalAvailable`），未改动。

## 2.10.1 (2026-10-07)

> **对齐 `dsh-connect-workbuddy` 的侧边栏积分呈现方式：去掉行内开关，默认不显示。**

### 变更

- **默认不显示**（`showPointsInMainUi` 默认 `false`）。侧边栏底部与 shell 自己的控件共享空间，一行常驻信息应当是用户主动要来的，而不是升级后自动出现的。开关在卡片里——**和它控制的设置（账号、模型）待在一起**。
- **去掉积分行里的 `×` 关闭按钮**。行内不再有任何控件，只有数值与「刷新」。理由有两条，都是同族插件 `dsh-connect-workbuddy` 先踩到并记录下来的：
  1. 行内的 `scope.set()` 是**同一个字段的第二个写入者**，而它的成功判定比卡片的「写入后读回校验」弱——**同一个设置存在两条可以互相矛盾的写入路径**；
  2. 它和「让这一行保持清爽」的目标相冲突。
- 随之删除不再使用的样式（`.dsm-trae-sidebar-points-hide`）与文案键（`sidebar.hide`）。

### 保留不变

- **关闭后整行彻底消失**（无 DOM、无残迹），轮询一并停止。
- **侧边栏收起（56px 导轨）时整行不渲染**。
- **5 分钟**刷新间隔；开启后先立即抓取一次，完成后再启动定时器。
- 显示**通用积分**（`credits.generalAvailable`）——对齐卡片上真实存在的「通用积分」那一栏。卡片没有「合计」栏，所以不采用 workbuddy 的 `credits.total`（否则侧边栏的数字在卡片上找不到对应）。
- 卡片里**两处**复选框（卡片顶部 + 模型区标题旁）保留，作为唯一的开关入口。

### Tests

- 全仓 435：`sidebar-points` 的用例改写为新契约——**「字段缺失即关闭」**（原先断言「缺失即开启」）、**「行内不携带任何控件」**（断言行内**只有 1 个按钮**且是刷新、且不产生任何写入）、**「关闭后容器内无 DOM」**。
- **变异验证 2 次全部被抓**：改回「缺失即开启」→ 1 例失败；行内多出一个按钮 → 1 例失败。

### 致谢

同族插件 **dsh-connect-workbuddy** 在它的 `SidebarCreditsGate.tsx` 里明确记录了「行内 `×` 作为第二个写入者曾导致关不掉」这一结论，本版据此对齐。

## 2.10.0 (2026-10-07)

> **新增：在 DSH 主界面侧边栏常驻一行「Trae通用积分」**（[#26](https://github.com/dingminhua/dsh-connect-trae/issues/26)，**实现由报告人 JiewiW 贡献**）。
>
> 看积分原先必须打开插件设置卡片、展开、找到额度区。现在侧边栏底部（工作区列表下方、设置上方）常驻一行「Trae通用积分：<数值>」与刷新按钮，**默认显示**，每 5 分钟自动更新，也可手动刷新。

> 这是 2.9.0 起五个版本合并后的首个公开版本：npm 上的 `latest` 此前仍是 2.8.0，因此**从 2.8.0 升级会一次拿到下面全部内容**。

### Features

- **侧边栏积分行**：在 `sidebar.footer.action` 槽位渲染「Trae通用积分：<数值>」+ 「刷新」按钮。
  - **默认显示**（opt-out）：`showPointsInMainUi` 默认 `true`。
  - **关闭即彻底消失**：行内的 `×` 或卡片里的复选框都能关闭，关闭后**侧边栏不留任何 DOM**，轮询一并停止。
  - 开启后**先立即抓取一次，完成后再启动 5 分钟周期**的定时器，不叠加；关闭或卸载即清除定时器并中止在途请求。
  - 抓取失败保留上一次数值并提示；刷新进行中忽略重复点击。
  - 显示的是**通用积分**（`credits.generalAvailable`，SOLO 聊天实际消耗的那个池子），与卡片上的数字口径一致。
  - 侧边栏收起（56px 导轨）时整行不渲染；国际版为订阅制、无可比数字，因此不显示。
- **开关在三处，写同一个字段**（`showPointsInMainUi`），永不冲突：侧边栏那一行的 `×`、卡片顶部、卡片「模型」区标题旁（在「从 Trae 刷新」「一键测试启用模型」左侧）。

### 为什么不只用插件卡片里的复选框

第一版把开关**只**放在插件卡片里，结果在装了 **dshmarket** 的宿主上等于不存在：市场插件接管了插件页，而它的 UI **完全不渲染插件自带的配置卡片**（其客户端 bundle 里 `plugins.row.config` / `plugins.bundle.config` **0 处引用**）。于是积分行被挡住、开关又在打不开的页面里。现在把开关同时放在**模型区**（用户管理模型时视线所在）与**积分行本身**，并默认显示——不再依赖任何一个可能不可达的页面。

### 修复（本版合并的 2.9.1–2.9.4）

- **2.9.1**：积分行默认显示，关闭入口移到行内（原为默认关闭 + 开关藏在插件卡片）。
- **2.9.2**：标签由「通用积分」改为「**Trae通用积分**」，避免与侧边栏里其他插件的数字混淆。
- **2.9.3**：**补上复选框缺失的 CSS**——移植贡献者实现时只搬了侧边栏积分行的样式，漏掉了卡片里复选框的样式，导致它一直在渲染但**没有布局与配色、等同于不可见**；同时在「模型」区标题旁加了同一个复选框。
- **2.9.4**：关闭后**彻底不显示**，不再残留「积分」小按钮（回到开关的路已在卡片两处）。

### Tests

- 全仓 423 → **435**：开关默认即显示；关闭后容器内**无任何 DOM**（`container.innerHTML === ''`）且轮询停止；行内 `×` 与卡片两处复选框**写同一字段、互相同步**；`preferStrongerRow` 等既有用例不变。
- **变异验证多次全部被抓**：关闭时残留元素 → 2 例失败；去掉模型区的复选框 → 2 例失败；「缺失即开启」改回「必须显式 true」→ 1 例失败；收起态不退出 → 1 例失败。

### 致谢

报告人 **JiewiW** 独立完成了实现、430 个测试（含假定时器），并在独立 DSH 实例上做了端到端验证——包括「关闭开关后跨越两个应触发周期点无任何请求」这类定时器泄漏检查，还明确声明未改动版本号与无关代码。他当初在说明里提醒的「该 rc.2 宿主未内联挂载插件配置面板」后来被证明是真实的坑，本版据此把开关放到了可达位置。

## 2.9.4 (2026-10-07)

### 变更

- **关闭积分显示后，侧边栏彻底不留任何东西**（`×` 或取消勾选都是如此）。之前关闭后会在原位置留一个「积分」小按钮，理由是可以随时找回开关；但 2.9.3 已经把同一个复选框放进卡片**两处**（卡片顶部 + 模型区），回到开关的路本来就在配置它的地方。**用户要的是清干净，残留一个按钮仍然占着他们想腾空的位置。**
- 随之删除不再使用的样式（`.dsm-trae-sidebar-points-off` / `-show`）与文案键（`sidebar.show` / `sidebar.showHint`）。

### Tests

- `sidebar-points` 的用例改为断言**关闭后容器里没有任何 DOM**（`container.innerHTML === ''`），而不是「还剩一个可恢复的入口」；并断言轮询也随之停止。行内 `×` 的用例同样断言完全清空。
- **变异验证被抓**：关闭时改为残留一个元素 → 2 例失败。

## 2.9.3 (2026-10-07)

> **修复：「显示积分」复选框实际上看不见**——它一直在卡片里渲染，但**没有任何 CSS**，所以读起来像是不存在。

### 问题

2.9.0 移植贡献者的实现时，我只搬了侧边栏积分行的样式，**漏掉了卡片里那个复选框的样式**（`.dsm-trae-mainui-switch*`）。复选框本身渲染了，但没有布局、没有间距、没有配色——在卡片里等同于不可见。用户因此反复找不到「在DSH主界面显示积分状态」这个开关。

### 修复

- **补上缺失的样式**（`.dsm-trae-mainui-switch` / `-label` / `input`），复选框现在正常显示、可点、有品牌色。
- **在「模型」区标题旁再加一个同样的复选框**（就在「从 Trae 刷新」「一键测试启用模型」两个按钮的左侧）。理由：管理模型时视线就在那里，而**需要用户去找的设置等于没有设置**——这正是这个开关此前丢失的原因。两处写**同一个字段**，永不冲突；顶部的那个也保留。

### Tests

- 全仓 435（用例数不变，但 `card-mainui-switch` 的两条被**加强**）：现在断言卡片里**两处都有**复选框、默认都未勾选、且**勾任意一处另一处同步**（共享字段）；「配置已开启」的用例也改为断言**两处都是勾选态**。
- **变异验证被抓**：删掉模型区那一个复选框 → 2 例失败。

## 2.9.2 (2026-10-07)

### 变更

- **侧边栏积分行的标签改为「Trae通用积分」**（英文 `Trae credits`）。原先只写「通用积分」，而侧边栏底部可能同时出现其他插件的数字，读者无法确定这个余额属于谁。加上产品名前缀后一眼可辨。

## 2.9.1 (2026-10-07)

> **修复：积分行默认不显示，而它的开关在一个部分宿主上根本打不开。**

### 问题

2.9.0 把积分行做成 **opt-in**（`showPointsInMainUi` 默认 `false`），开关只放在插件卡片里。这在部分宿主上等于**功能不存在**：

- 用户装了 **dshmarket**，插件页默认停在市场的 tab，而市场 UI **完全不渲染插件自带的配置卡片**（我在它的客户端 bundle 里搜 `plugins.row.config` / `plugins.bundle.config`，**0 处引用**；它只注册自己的卡片，key 是 `dshmarket`）。
- 于是积分行被 Gate 挡住不渲染，而唯一能打开它的开关在用户到不了的页面里 —— 既看不到功能，也找不到开关。

**根因是我把「可关闭」实现成了「默认关闭」**：用户的原话是「**如果要加这个显示**，再加一个开关让不想显示的用户可以关闭」——那本该是**默认显示 + 可关闭**。

### 修复

- **`showPointsInMainUi` 默认改为 `true`**（opt-out）。侧边栏底部直接显示通用积分。
- **关闭开关移到积分行自己身上**：积分行右侧多一个 `×`，点一下即隐藏；隐藏后**同一位置留一个极小的「积分」按钮**，一点即恢复。
  - 两个控件写的是**同一个字段**（`showPointsInMainUi`），因此与插件卡片里的复选框永不冲突。
  - 关键点：**控制入口和功能渲染在同一处**，所以「宿主能画这一行」就等于「用户能控制它」，不再依赖任何设置页。
- 侧边栏收起（56px 导轨）时仍然整行不渲染：收起态塞不下标签+数值+按钮，会变成「积…」。

### 兼容性说明

- 之前**明确关闭过**该开关的用户不受影响（显式 `false` 仍是关闭）；「字段缺失」现在按**开启**处理（原先按关闭），所以升级后会直接看到积分行。
- 插件卡片里的复选框**保留**：在能渲染卡片的宿主上（如内置插件管理器），它依然可用。

### Tests

- 全仓 433 → **435**：新增「默认即显示」「关闭后留下可恢复的入口」「行内关闭按钮写入共享字段」；并把原「关闭时不渲染任何 DOM」的用例改写为**「关闭时仍留一个可操作入口」**——那条旧断言正是把这次的问题固化下来的地方。
- **变异验证 2 次全部被抓**：把「缺失即开启」改回「必须显式 true」→ 1 例失败；关闭时改为不渲染入口 → 1 例失败。

## 2.9.0 (2026-10-06)

> **可选：在 DSH 主界面侧边栏常驻一行通用积分**（[#26](https://github.com/dingminhua/dsh-connect-trae/issues/26)，**由报告人 JiewiW 提交实现**）。
>
> 看积分原先必须打开插件设置卡片、展开、找到额度区；现在勾一个开关，侧边栏底部（工作区列表下方、设置上方）常驻一行「通用积分：<数值>」与刷新按钮。

### Features

- **侧边栏积分行**（开关 `showPointsInMainUi`，**默认关闭**）：在 `sidebar.footer.action` 槽位渲染「通用积分：<数值>」+ 「刷新」按钮；`title` 显示最近刷新时间；抓取失败保留上一次数值并提示；刷新进行中忽略重复点击。
  - 开关关闭时**不渲染任何 DOM**（不是隐藏），因此不产生任何请求；关闭开关或插件卸载即清除定时器并中止在途请求。
  - 开启后**先立即抓取一次，完成后再启动 5 分钟周期**的定时器，不叠加。

### 合入时相对贡献者实现的三处调整

1. **数字口径：`credits.generalAvailable`（通用积分），不是 `credits.available`。** `available` 是上游汇总（`summary.totalAmount - consumedAmount`），而卡片展示的是按额度包分出的 Work / 通用两桶；汇总**不保证**等于任一桶。一个用户在侧边栏找不到对应数字的余额，比没有数字更糟。通用桶也正是 SOLO 聊天路径消耗的那个。
2. **轮询 60s → 5 分钟。** 卡片的轮询本身就是 60s，而每次 usage 读取会打**两个**上游请求；积分以「模型调用」而非秒为单位变化，60s 的边际价值很低。
3. **侧边栏收起时整行不渲染**（`wide === false` → `null`）。宿主 CSS 并**不会**在收起时隐藏底部区域，而是把它压成 56px 居中窄条（`SidebarRoot.module.css` 的 `.collapsed .footerActions`）；标签 + 余额 + 按钮塞进 56px 会被裁成「积…」。而**收起正是长时间工作的常态**——这个功能最需要成立的时刻不能是它最坏看的时刻。提前退出也意味着收起期间不启动抓取循环。

### Tests

- 全仓 423 → **433**：移植贡献者的 7 例（开关默认关闭/持久化/读回/回显；挂载即抓取、首次抓取后启定时器、卸载即清除；失败保留上次数值；进行中点击被忽略；Gate 关闭时零 DOM），并新增 3 例锁定上述调整。
- **测试加固**：贡献者的 fixture 让 `available` 与 `generalAvailable` **恰好相等**，所以换成哪个字段测试都过——这正是能悄悄退回汇总口径的盲区。现已让两者**不相等**，字段选错会立刻失败。
- 同时把 `card-region-switch` 的取元素方式从「按下标取前两个 checkbox」改为**按 aria-label 精确匹配区域开关**：新开关让卡片多了第三个 checkbox，按下标会开始断言到错误的控件。
- **变异验证 3 次全部被抓**：收起态不再退出 → 1 例失败；取字段改回 `available` → 3 例失败；轮询改回 60s → 1 例失败。

### 致谢

报告人 **JiewiW** 独立完成了实现、430 个测试（含假定时器）、并在独立 DSH 实例上做了端到端验证（含「关闭开关后跨越两个应触发周期点无任何请求」这类定时器泄漏检查），还明确声明未改动版本号与无关代码。

## 2.8.0 (2026-10-06)

> **绑定账号额度耗尽时不再是一块没有解释的空面板**（[#25](https://github.com/dingminhua/dsh-connect-trae/issues/25)，报告人 JiewiW）。
>
> 账号选择是**持久化**的：你一旦把某个账号绑上去，它就长期生效。于是「绑定的那个账号额度用尽」在卡片上表现为**一个永远为 0 的面板，没有任何解释**；而「刷新账号与 Token」会返回 200 和同一份账号列表，看起来和失败一模一样。报告人遇到的正是这个：TRAE SOLO CN 卸载后其凭据仍留在 `%APPDATA%`，CN 区一直绑着那个已耗尽的残留账号，而他以为绑的是自己正在用的 Trae CN。

### Features

- **「刷新账号与 Token」现在会报告结果**（`rescanAccounts`）：成功后显示「找到 N 个账号 · 仍绑定 X」，失败时显示原因并保留原错误。用户从此能区分「刷新成功但无变化」与「刷新失败」。
- **绑定账号额度耗尽且本机另有可用账号时，卡片给出明确提示并支持一键切换**（仅国内版，额度接口只存在于 CN）：
  - 仅当**已选账号自身额度为 0** 时才去查其他账号，账号健康时**不产生任何额外请求**；
  - 提示里带上可用账号的名字、产品与可用积分数，一键写入绑定并立即刷新；
  - 其他账号同样为空、或来自另一区域（国际版）的，一律不提示——避免给出「切过去也用不了」或「数字不适用本区」的建议。
- **账号下拉显示可读的产品名**：`Trae` / `Trae 国际版` / `TRAE SOLO` / `TRAE SOLO 国际版`，取代原先裸露的 `cn` / `sg` / `solo` 标记——正是这个标记让报告人分不清哪个凭据来自已卸载的产品。

### Implementation notes

- 新增只读的 `TraeCredentialStore.credentialOf(accountId)`：查某个**指定**账号的凭据而不改绑。原先只能靠 `selectAccount` 切换来读，而那会与共用同一 store 的在途聊天请求竞争，并持久化一次用户并未做出的选择。这个方法是纯查询：只读、无刷新副作用、`accountId` 不变。
- 探测其他账号的额度用一个**临时** usage client，并复用与绑定账号**完全相同**的 `toCredits`（Work/general 分桶），避免出现「提示里的数字和旁边显示的数字算法不一致」。

### Tests

- 全仓 419 → **423**（+4）：绑定账号为空时才出现替代账号；账号健康时**一次都不探测**（断言探测次数为 0）；同样为空、以及**跨区域**的账号既不被提示也不被探测；单个账号探测抛错时安全降级。
- **变异验证 3 次全部被抓**：永不触发探测 → 1 例失败；去掉「无额度」过滤（空账号也会被当作出路）→ 1 例失败；去掉区域限制（会去探测国际版账号）→ 1 例失败。

## 2.7.2 (2026-10-05)

> **补完 #23 的确定性**：2.7.1 修好了 Max 档随机丢失，但**在 max 相等时仍保留了先到者**，于是 **dev 基础窗口**还会随货架顺序漂移。报告人 JiewiW 在 Windows 复测时发现并给了修法（`glm-5.2`：`chat_v3` 的 dev=116000 与 `solo_agent_remote` 的 dev=200000 都带 max=1000000，谁先到就取谁）。

### Bug Fixes

- **择强规则改为逐级比较到底（字典序），不再在「max 相等」处停止**（`preferStrongerRow`）：
  - ① 带 Max 的行优先 → ② Max 更大者胜 → ③ **max 相等（或都无 Max）时比 dev，取更宽者** → ④ 完全相等才保留先到者。
  - **为什么第 ③ 步不是多余的**：2.7.1 在 max 相等时直接保留先到者，导致**未配置预算的模型**其默认窗口仍是一次抛硬币——本机 CN 30 个模型里有 9 个如此（`glm-5.2` 就是其一）。配了 1M 预算时最终仍恒为 1M，所以用户不易察觉；但「默认窗口」决定 DSH 的显示与压缩基准，正是 #23 要消除的同一类缺陷。
  - **实测（本机 CN，连刷 8 次）**：修复后**整目录指纹 8/8 完全一致**（含每个模型的 dev 与 max，30 个模型）；`glm-5.2` 稳定为 `dev=200000 / max=1000000`。修复前同一份数据的两种货架顺序分别得到 dev=116000 与 dev=200000。

### Tests

- **全仓 417 → 419**：新增 2 例（max 相等时按 dev 取宽、且与顺序无关；带 Max 的行仍胜过 dev 更宽的无 Max 行）。同时把原有的「6 种货架排列」用例的**数据改成「max 相等但 dev 不等」**——正是报告人指出的形态，断言全部排列落到同一个 dev；这条用例此前只覆盖了 dev 相同的情形，所以没能发现该问题。
- **变异验证 2 次全部被抓**：把规则退回「max 相等即保留先到者」→ 2 例失败；去掉「带 Max 优先于 dev 更宽」→ 2 例失败。

### 致谢

报告人 **JiewiW** 在 Windows 上完成了三项预期验证，并额外指出 `preferStrongerRow` 在 max 相等时的残留不确定性，连修法（「在 max 相等时继续落到 dev 取更宽」）一并给出——本版照此实现。

## 2.7.1 (2026-10-05)

> **修复「Max 档随机丢失、同一模型上下文窗口在多次刷新间漂移」**（[#23](https://github.com/dingminhua/dsh-connect-trae/issues/23)，报告人 JiewiW）。
>
> 这是 **2.6.0 引入/放大的缺陷**：那一版把发现侧从 2 个货架扩到 7 个，却保留了「先到先得」去重——而同一个模型在多个货架里的**容量并不相同**，货架顺序又**每次调用都不同**。结果同一模型这次是 `116000`、下次是 `256000`、再下次才带 1M Max，用户配置的 1M 预算被随机忽略。

### Bug Fixes

- **跨货架去重改为「保留容量最强的行」**（`TraeSoloRemoteCatalogClient.fetchModels`）：
  - **根因**：remote `/models` 按 function 分组，同一模型 id 出现在多个组里，各组报告不同容量。实测（本机 CN 凭证，2026-10-05）同一次响应里 `Doubao-Seed-2.1-Pro` 的各组值：`builder_v3` → `116000`/无 Max；`solo_work_remote` / `solo_work_lite` → `256000`/无 Max；`chat_v3` / `solo_agent` / `solo_agent_remote` → `256000`/**`1000000`**（`max_mode: true`）。
  - **为什么旧写法必错**：原来的去重是 `seen` Set 的「第一次遇到就锁定」，而我当时的代码注释还写着「保持网关自己的组顺序稳定」——**那个假设是错的**：连打 5 次实测得到 **5 种不同的组顺序**。于是容量的发布值取决于哪一组恰好先回来。`applyContextBudgets` 只能在 `maxContextWindow` 存在时升窗，所以丢失该字段会让配置了 1M 的模型被静默压到 256K 或更低，DSH 因此在远早于用户设定的阈值处反复压缩。
  - **修法**：按 ① 带 Max 档优先 ② 都有 Max 取更大 ③ 都无 Max 取更宽的 dev 窗口 的顺序择强；平手保留先到者（模型顺序仍由网关决定）。同一 id 的各行在 `multimodal` / `reasoning` / 积分倍率上完全一致（同日实测逐字段核对），因此按容量择强不会丢失能力信息。
  - **实测对比**（本机 CN，连打 6 次实时目录，同一预算配置）：
    | | 修复前 | 修复后 |
    | --- | --- | --- |
    | `Doubao-Seed-2.1-Pro` 的取值 | `116000/无`、`256000/1000000`、`256000/无` **三种漂移** | 6/6 稳定 **`256000/1000000`** |
    | 整目录带 Max 的模型数 | 11 → 26 **随机** | 6/6 稳定 **26** |

### Tests

- **全仓 413 → 417**：新增 4 例（`preferStrongerRow` 的三条择强分支 + 平手保留先到；以及**同一组数据在全部 6 种货架排列下产出完全相同的目录**——这条直接锁住了「结果不得依赖网关顺序」）。
- **变异验证 3 次全部被抓**：改回「先到先得」→ 1 例失败；去掉 Max 档优先 → 2 例失败；把平手规则从 `>` 改成 `>=`（后到者胜）→ 1 例失败。
  - 其中第 3 次最初**没被抓到**：我原来的平手用例只覆盖了「都无 Max」的情况，没覆盖「两个相等的 Max」。补齐用例后才抓住——这本身说明那条断言当时的覆盖是假的。

### 致谢

报告人 **JiewiW** 给出的定位（跨组容量不一致 + 组顺序不稳定）与实测数据表完全正确，并附了可直接套用的补丁思路；本版按其方向实现，并补上了「结果与顺序无关」的回归测试。

## 2.7.0 (2026-10-02)

> **新增「一键测试启用模型」**：给每个已启用的模型发一条最小消息，看哪些**真的能应答**。
>
> 起因是 issue #19 留下的那个问题——目录里有一些模型拿不到调用 id，而**能不能调用取决于账号档位**，本地任何检查都判断不了（本机只有免费账号，测不出付费账号的真实现状）。既然无法代替用户判断，就把判断交给上游，让用户一键问一次。

### Features

- **一键测试启用模型**（卡片模型区新增按钮）：
  - 对**已启用**的每个模型发一条最小的聊天请求（一句 `ping`、不带工具，花费降到最低），逐个给出结论：
    | 结论 | 含义 |
    | --- | --- |
    | **可用** | 上游正常应答 |
    | **需要更高档位** | `1005`：当前套餐不覆盖该模型（报告人 Pro 账号能用的模型，免费账号会看到这一条） |
    | **上游不提供** | `4001` / `4011`：没有任何 SOLO function 服务这个 config_name |
    | **被限流** | 上游限流，本次未测出 |
    | **登录凭据被拒** | 凭据失效；整轮测试立即停止（否则后续每个模型都只会重复同一句） |
    | **本次未测出** | 超时、连接中断、代理、5xx——**一律不算「不可用」** |
  - **`本次未测出` 是一等公民**：把限流或断连显示成「不可用」，用户会去删掉一个其实能用的模型。只有上游明确的拒绝才算负面结论。
  - **这是插件里唯一消耗额度的操作**（另一个是签到，改变的是账号状态）。因此：只由用户点击触发、没有定时也没有启动时自动跑；按钮带说明；一次测试发送的提示词固定为一句「ping」且不带工具。
  - **逐个请求、串行执行**：Trae 对突发请求限流明显，并发探测会自己制造出「被限流/未测出」；每测完一个立刻更新该行徽标，所以不是空等一分钟。
  - **结果只在会话内存里**：不写进设置——某个模型「上游不提供」是某一刻、某个账号的事实，持久化下来只会在上游改主意后继续误报。
  - **路由守卫**：POST + 回环来源 + 区域参数；待测 id 必须存在于该区域的实时目录（不能拿任意的上游 config 名去消耗额度），数量上限 64。

### Tests

- **全仓 395 → 413（+18）**：
  - `tests/model-probe.spec.ts`（新增 16 例）：分类规则的每一个分支，重点是「不许把不确定判成不可用」——超时、断连、5xx、无输出的 200 流全部保持 `unknown`；`1005` → `gated`、`4001/4011` → `unsupported`、401 → `auth`、429 → `rate_limited`；流中途抛出的拒绝**带错误码时仍要分类**（不能退回 unknown）；串行顺序与「认证失败即停止」；探测请求体是最小的 `ping` 且不含 `tools`。
  - `tests/web-status.spec.ts`（+2 例）：新路由把 id 交给**该区域**的探测实现并回传结论；方法/来源/请求体不合法时**一次调用都不发出**（用探测调用次数断言，而不是只看状态码），以及超过上限的列表被拒。
- **变异验证 3 次全部被抓**：把「不确定」改成负面结论 → 1 例失败；去掉认证失败即停止 → 1 例失败；不识别 `1005` 门禁码 → 2 例失败。恢复后 46 文件 413 例全绿。
- **真机验证（本机免费账号，国际版）**：`gpt-5.4` / `kimi-k3` → 可用；`gpt-6-luna` → 需要更高档位（`1005`）；`gpt-6-astra` / `gpt-5.6-sol` / `glm-5.2` → 上游不提供。三种结论都在真实链路上得到验证。

## 2.6.0 (2026-10-02)

> **包含仍未发布的 2.5.1。** 2.5.1（补问 `chat_v3`，国际版目录 11 → 17）只打了 tag、未推 npm，因此没有用户拿到过它；2.6.0 在同一棵树上带上它。
>
> 本版做了一件**行为上的反转**：目录里拿不到调用 id 的模型**不再被隐藏，而是照常显示**，调用失败时给出可读的上游错误。起因是 issue #19 的讨论——可调用名单是**按账号档位**下发的，用免费账号测不到，不能推出付费账号用不了；**隐藏用户自己 IDE 里有的模型，比让他看到一条明确的错误更糟**。

### Features

- **模型列表改为「全部呈现」：不再隐藏拿不到调用 id 的模型**（issue #19）：
  - **原行为**：`mergeTraeModelSources` 会剔除「目录里有、但任何 function 的可调用名单里都没有」的行（2026-08-30 的结论：这类模型发出去必然 `4001 param is invalid`，所以不该暴露）。
  - **为什么反转**：那个结论把**账号范围的事实**当成了**普遍事实**。可调用名单按账号档位下发，本机免费账号问不到不等于付费账号没有——报告人是 Pro，他的账号能正常调用本机免费账号被门禁（`1005`）挡住的模型。插件隐藏了他 Trae IDE 里明明有的模型，这才是更糟的结果。
  - **现在的行为**：这些行照常出现在列表与勾选界面里；因为没有 wire 目标，调用会走显示 id + 默认 function，上游拒绝时由 2.5.0 引入的错误翻译如实转述，用户看到的是：
    ```
    Trae does not serve this model under the SOLO function the request used
    (config_name rejected) · Trae code 4001 · upstream: We're sorry, the param is invalid…
    ```
    而不是「模型不见了」或一句像网络故障的提示。
  - **实测（本机实时凭据 + 插件自身代码路径）**：国际版目录 **17 → 22**（新增 `gpt-6-astra`、`gpt-5.6-sol/terra/luna`、`glm-5.2` 这 5 个无调用目标的行）；国内版目录 **19 → 30**。无调用目标的行会随上游开放 SOLO 通道而自动变得可调用——判据就是能不能 join 到调用 id，无需再改插件。

### Bug Fixes

- **国内版目录补齐：读全 7 个货架，新增 11 个模型**（issue #19 跟进）：
  - 国内版的发现名单此前只有 `solo_agent_remote` + `solo_work_remote`，把 `solo_coder`（12 个）、`chat_v3`（18 个）、`solo_agent`（18 个）、`solo_work_lite`（15 个）等组全部漏读——与国际版此前那个缺口形状相同。现在两个区域使用同一份组名单。
  - 调用名单同步补上 `solo_agent_remote` / `chat_v3` / `solo_coder`（都在最后，只补缺口）：实测国内版新增可见 `Doubao-Seed-Code`、`Doubao-Seed-2.0-Code`、`glm-5.1`、`glm-5`、`glm-5v-turbo`、`DeepSeek-V4-Pro`、`DeepSeek-V4-Flash`、`kimi-k2.5`、`qwen-3.5`、`minimax-m2.7`、`qwen-3.6-plus` 等。
  - **纠正一处我自己的测量错误**：2.5.1 曾记「CN 的 `solo_coder` 组里 3 个模型任何 function 都 4001，所以不能扩大 CN」——那是**探测脚本的 bug**：调用时用了展示名而不是该 function 返回的 `config_name`。用正确的 config_name 重测，`doubao-seed-2.0-code`、`deepseek-v4-pro`、`deepseek-v4-flash` 在 `solo_coder` / `chat_v3` 等下**全部正常出字**。（同一个坑在同一轮里踩了两次，见 `docs/RELEASE_EXPERIENCE.md` 的教训类型。）

### Tests

- **全仓 395 → 395**（改写 4 条既有断言为新的行为契约）：merge 保留无 wire 目标的行且不伪造 `wireConfigName` / `wireFunction`；国内版发现名单必须含 `solo_coder` / `chat_v3` / `solo_work_lite`；国内版调用名单的顺序与内容。
- **变异验证 3 次全部被抓**：把 merge 改回「丢弃无线行」→ 2 例失败；把国内版调用名单改回两项 → 1 例失败；把国内版发现名单改回两项 → 2 例失败。恢复后 45 文件 395 例全绿。

### Docs

- README（中英）「暂不支持」一节改写：这类模型**会显示**，选中后得到明确的上游拒绝错误，并说明「按账号档位下发、免费账号测不到不等于付费不可用」的新策略。

## 2.5.1 (2026-10-02)

> **补上一个 2.5.0 没修完的缺口**：国际版模型目录仍比应有的少。报告人升级 2.5.0 后反馈「pro 状态 PASS、调用 PASS，但模型数量还是没取全」——复测确认，并定位到插件**从未请求过的那个 function**。

### Bug Fixes

- **国际版模型目录 11 → 17：`chat_v3` 是一个从未被请求的宽名单**（issue #19 跟进）：
  - **现象**：2.5.0 之后报告人仍看不到 `Dola-Seed-2.0-Code`、`kimi-k2.7-code`、`deepseek-v4-flash-0731` 等模型。
  - **根因**：2.5.0 只扩大了**发现侧**（remote 目录读全部组），而**最终目录 = 发现 ∩ wire**（`mergeTraeModelSources` 会剔除 join 不到 `config_name` 的模型——这是防止「显示了但一点就 4001」的保护，本身正确）。问题是插件的 wire 名单只问过 `solo_work_remote` / `solo_work_lite` / `solo_agent_remote`，而 **`chat_v3` 从未被请求**——它恰恰是名单最宽的一个：ai 区域 40 个 `config_name`（仅次于不可用于聊天的 `solo_agent` 的 43 个），并且列着一批别的 function 都没有的模型。
  - **实测（本机实时凭据，AI 区域）**：把 `chat_v3` 加入 wire 名单（**放在最后**，因此只会补缺口、不改变任何既有模型的 function 归属）后，用插件自身代码路径（`TraeSoloRemoteCatalogClient` + `TraeSoloUpstreamClient` + `mergeTraeModelSources`）跑实时上游：发现 22 → wire 51 → **最终目录 11 → 17**。新增的 6 个全部挂在 `chat_v3`：`Dola-Seed-2.0-Code`、`deepseek-v4-flash-0731`、`kimi-k2.7-code`、`deepseek-v3.2`、`gemini-3-flash-premium`、`gemini_2.5_flash_premium`；每个都用插件自己的 `prepareSoloBody` 信封逐个验证**可正常出字**（同一模型在 `solo_agent_remote` 下回 `4001 param is invalid`）。
  - **发现侧同步**：`deepseek-v3.2`、`gemini-3-flash-premium`、`gemini_2.5_flash_premium` 只出现在 `chat_v3` 组，因此 remote 目录也补问该组（否则它们根本不会被发现）。
  - **仍然不显示的**：`gpt-6-astra`、`gpt-5.6-Sol/Terra/Luna`、`glm-5.2` —— 它们在**任何** function 的 wire 名单里都不存在，对 `llm_utils_chat` 每个通道都返回 `4011`/`4001`。它们属于 Trae IDE 的内置通道，不是插件能走的 SOLO 通道；merge 剔除它们是**正确行为**（宁可没有，也不放一个点了就报错的模型）。另外 `gpt-5.5` 现在可以显示了（它在 `solo_work_remote` 的 wire 名单里，此前只是被发现侧漏读）。
  - **CN 区域故意未动**：CN 的 `solo_coder` 组确实还藏着模型（`glm-5`、`glm-5.1`、`qwen-3.5` 可调用），但它与另外三个「任何 function 都 4001」的模型（`doubao-seed-2.0-code`、`deepseek-v4-pro`、`deepseek-v4-flash`）**混在同一组**，而 merge 无法按 function 区分它们。扩大 CN 发现等于把它们一起暴露出来——正是这条 join 规则要防的事，因此留待逐个模型定出可用 function 后再做。

### Tests

- **全仓 392 → 395**：新增「ai wire 名单把 `chat_v3` 排在最后（且断言它必须是最后一位，防止将来被挪到前面抢走既有模型的 config）」、「ai 发现名单请求 `chat_v3`」、以及一条**守护 CN 不被顺手扩大**的断言（CN 名单既不含 `chat_v3` 也不含 `solo_coder`）。
- **变异验证 3 次全部被抓**：把 `chat_v3` 挪到名单最前（优先级被夺）→ 3 例失败；从 ai 发现名单去掉 `chat_v3` → 2 例失败；顺手扩大 CN 发现名单 → 2 例失败。恢复后 45 文件 395 例全绿。

### Docs

- `docs/MODEL_MANAGEMENT_DESIGN.md` 更正一处结论：2026-08-30 记的「`Doubao-Seed-Code` 不是任何 `config_name`、必须剔除」只对**当时问过的 function** 成立——它的 `config_name` 在 `chat_v3` 里且可正常调用。join 规则不变，变的是「有没有 wire」必须建立在**完整的 function 名单**上。

## 2.5.0 (2026-10-01)

> **国际版（AI 区域）三条用户可见故障的修复**，全部来自 [issue #19](https://github.com/dingminhua/dsh-connect-trae/issues/19) 的报告与
> 在真实 SG 凭据上的逐条实测（取证过程见 `docs/ISSUE19_DIAGNOSIS.md`，档位接口探索见 `docs/INTL_PAID_TIER_PROBE.md`）。

### Features

- **国际版模型目录改为读取全部组并集——此前只读 `solo_agent_remote` 一个组，另外 9 个模型从未出现**（issue #19 症状一）：
  - Trae 的 remote `/models` 答复**按 function 分组**，且组间不是互替关系：实测 `solo_agent` 组 19 个模型、`solo_agent_remote` 组 10 个。旧代码请求 `solo_agent_remote,solo_work_remote` 后**只遍历 preferred 一个组**，报告人 Trae IDE 里能看到、插件里却没有的 `GPT-6-Astra`、`GPT-5.6-Sol/Terra/Luna`、`GPT-5.5`、`GLM-5.2` 等**恰好全部在没读的 `solo_agent` 组里**。
  - 现在 `TRAE_REMOTE_DIRECTORY_FUNCTIONS` 按区域声明要请求的组（AI 区域三个全取），**每个返回的组都并入目录**，同一模型先出现者胜、只发一次。请求一个网关不认识的组是无害的（未知组名被忽略而非拒绝）。
  - **发现面变宽，调用面反而收窄**：目录 union 让模型「可见」，但模型**只能通过列出它的那个 function 调用**。实测 `get_detail_param` 对 `solo_agent` 有求必应地返回 43 条，而 `llm_utils_chat` 对**所有**以 `function: "solo_agent"` 发出的模型一律回 `code 4011`——所以 wire 函数表 `TRAE_DIRECTORY_FUNCTIONS.ai` 从 `['solo_agent','solo_work_remote','solo_work_lite']` 改为 `['solo_work_remote','solo_work_lite','solo_agent_remote']`：让目录可见的新模型仍通过真正可调用的 function 去调，`solo_agent_remote` 放最后，使两个 function 都列出的模型保持无 Remote 门禁的 IDE function。CN 区域未重新测量，维持原列表不变（union 会保留网关返回的任何组）。

### Bug Fixes

- **国际版订阅状态显示错误——Pro 会员被显示为「暂无有效套餐」**（issue #19 症状二）：
  - 卡片的判据只有 `has_package`，但那个字段回答的是「是否存在套餐权益对象」，不是「账号处于什么档位」——付费会员可以持有档位而没有套餐行，报告人的账号正是如此。
  - Trae 同时返回的**权威档位字段** `user_pay_identity` / `user_pay_identity_str`（实测免费账号为 `0` / `"Free"`）此前在插件源码里**零引用**，被直接丢弃。
  - 现在 `payStatus()` 完整保留两个档位字段（缺失时省略，不伪造），卡片判定改为 `has_package ∪ 档位非 Free`，并把档位名渲染进套餐行：「已有有效套餐 · Pro」/「暂无有效套餐 · Free」——免费用户看到**为什么**没有套餐，而不是只看到一个布尔。
  - **只有精确的 `Free`（大小写不敏感）算免费**：未知或未来的档位名按付费处理。把付费会员错标成免费，比把免费账号显示成未知档位，是伤害更大的那个错误。
- **订阅门禁错误被吞成「Stream ended without finish_reason」**（issue #19 症状三）：
  - **现象**：免费/低档位账号选中需订阅的模型（如 `GPT-6-Sol`），得到的是一句像网络故障的报错，且会被重试多次。Trae 实际返回的是 **HTTP 200** + `event:error {"code":1005,"extra":"{\"plan\":N}"}`（`extra` 是 wire 上的 JSON **字符串**，订阅门禁只体现在 `extra.plan`）。
  - **根因**：旧实现把上游答复原样以 200 转发，中途 `controller.error()` 截断流——HTTP 头已按 200 发出，`code 1005` 与 `plan` 在 HTTP 边界处丢失，pi-ai 只看到「流没给 finish_reason 就断了」，按传输故障处理。
  - **修法**：`bridgeTraeSoloStreamOrFail` 在转发前**窥探流头**——任何输出开始之前的拒绝被翻译成真实的错误结果：`1005` → `402 hard_credit`（携带 plan 与「需要付费档」的文案，`hard_credit` 是让客户端停止而非重试的语义，402 是如实的状态码），`4011` / `4001` / 未知码 → `400 client`。code、plan、以及 Trae 那句与 code 相矛盾的原文（如 4011 自称"rate limit"）**全部保留在 message 里**。
  - 输出已开始后到来的拒绝（拒绝打断正在进行的回答）：流以翻译后的可读错误终止，而不是裸截断。
  - **窥探不伤健康流**：被窥探消费的头部字节逐字节重放；队列/进度/输出等任何 Trae 自有事件即触发直通，缓冲不超过首个事件。排队事件、分片工具调用等既有行为不变。
  - **顺带登记两个此前不认识的错误码**（`grep` 证实源码与测试均零命中）：`1005` = 订阅门禁（档位不够，`extra.plan` 指明所需档位）；`4011` = 该 function 不提供此模型（其自报文案声称 rate limit，具有误导性）。已知的 `4001` = `config_name` 不被该 function 接受，语义不变。

### Tests

- **全仓 373 → 392（+19），含 5 次变异验证全部被抓**：
  - `tests/solo-bridge.spec.ts` **+11**：`describeTraeFailure` 文案 5 例（1005 带 plan、4011 用 hint 而把误导原文降级为 detail、未知码回退、无 code 事件不虚构后缀、已解包的 extra 对象也能读 plan）；`bridgeTraeSoloStreamOrFail` 策略 5 例（1005→402 `hard_credit`、4011→400 `client`、无名事件经错误码带识别、健康流含排队事件直通且头部重放逐字节不丢、输出先行后拒绝的流中场景以可读 message 终止）；`TraeSoloBridge` 端到端 1 例（完整链路上订阅门禁成为错误结果而非被截断的 200 流）。其中「流中拒绝」用分块流构造：单块 body 会被窥探一起解码，无法测到该路径。
  - `tests/card-subscription.spec.tsx` **新文件 5 例**：渲染真实卡片断言档位行——Pro 从档位单独判定、无档位时套餐行仍工作、Free 命名而非只报布尔、试用窗口优先于档位文案，及 `traePlanIsPaid` 判据表（只有精确 Free 算免费，未知档位按付费）。一例说明：无档位字符串时 badge 与 value 渲染同一裸标签，`getByText` 会命中多个元素，须用 `getAllByText`——这例测试在上一会话中断前正以多元素匹配失败，本次接续修复。
  - `tests/usage.spec.ts` **+2**：档位字段与 `has_package` 分开保留；上游不带档位时省略而非伪造。
  - `tests/solo-remote.spec.ts` **+1**、`tests/solo.spec.ts` 改写既有断言：目录 union 行为、AI 区域 function 顺序（`solo_agent` 必须绝迹）。
  - **变异验证**（确认测试有约束力，5 次全部被抓）：① 分类忽略 1005 → 2 例失败；② plan 提取禁用 → 4 例失败；③ 窥探失效（打回旧行为，即本次要修的 bug）→ 4 例失败；④ 档位恒判免费 → 2 例失败；⑤ union 退回单组 → 3 例失败。恢复后 45 文件 392 例全绿。

### Docs

- `docs/ISSUE19_DIAGNOSIS.md`（随 2.4.0 后的 `009d9a7` 提交）：三个症状的完整取证——remote 目录两组的差集与报告人 IDE 的模型逐一吻合、`user_pay_identity_str` 零引用的 grep 证据、以真实上游字节喂给 bridge 复现「截断的 200」。
- `docs/INTL_PAID_TIER_PROBE.md`（`d76800d`）：付费账号是否有专属接口的探索结论——**没有**，免费/付费同端点同目录，差别在调用时授权；含 `1005` / `4011` 的对照实验记录。

## 2.4.0 (2026-09-29)

> **包含仍未发布的 2.3.2。** 2.3.2 的 peer 范围修复（`>=0.1.7-rc.1 <0.2.0-0` → `<0.3.0-0`，见下一节）
> 只提交到 git、未推送也未发 npm，因此**没有用户拿到过 2.3.2**；2.4.0 在同一棵树上，同时带上该修复。
> 若你希望「先单独发一个只含关键修复的补丁版」，就先推 2.3.2 的 tag 并 `npm publish`，再把本节改号为 2.4.0。

### Features

- **识图能力改为跟随 Trae 自身的 `multimodal` 标注，不再要求逐一手勾**（issue #16）：
  - **原来的行为**：插件唯一决定是否给某个模型开图片输入的入口是 `applyImageSelection()`，判据只有用户手动勾选的 `imageModelIds`；上游 `multimodal` 字段虽然在 `parseTraeRemoteModel` 里被解析出来，但**从不进入 `TraeModelInfo`**，等于被丢弃。于是 Trae 自己标为多模态的模型，在这里也必须手动勾一次才认图。
  - **改后的判据**：`你手动勾选的 ∪ Trae 标注 multimodal=true 的`（新增 `traeModelAcceptsImage()` 作为唯一判据函数，`applyImageSelection()` 走它）。
  - **为什么是并集而不是"只信上游"**：上游标注是**建议**而非契约——`llm_utils_chat` 是轻量 SOLO 通道，本插件历史上多次被 `4001 param is invalid` 坑过。所以上游标注**只决定图片输入，从不决定模型可用性**：模型能否出现在目录里仍只由 wire（`get_detail_param` 的 `config_name`）join 决定，标注不会把一个不可调用的模型放进来。
  - **为什么也不"只信手动"**：Trae IDE 自己的附图按钮就是纯粹由 `capabilities.vision` 驱动的，没有任何用户开关。厂商已声明的能力还要用户再勾一次，只有本插件这一处。
  - **缺失或为 false 一律按纯文本**：`multimodal` 缺失（旧版本保存的目录、静态兜底目录）或明确 `false` 都不自动开。宁可不发，也不对能力不确定的模型谎报"支持"——一旦声明 `image`，DSH 会把图片原样发出而不是降级成文字。
  - **自动开启 ≠ 自动发图**：它只是让 DSH 允许给该模型附图；图片始终由你在对话里自己贴，插件不会替你发送任何东西。
  - **卡片同步**：被自动开启的行显示为**已勾选且只读**并带说明（新增 `row.modelImageAuto`）。并集语义下取消勾选会被立刻重新加上，给它一个可点的框是在撒谎。目前**不提供**单个模型"强制关闭"的出口（那需要额外的 opt-out 状态）；如需请在该 issue 下提出。
  - **实测结果**（本机 CN 账号，实时目录 15 个模型，用户零勾选）：8 个自动获得图片输入（`Doubao-Seed-Evolving`、`Doubao-Seed-2.1-Pro`、`Doubao-Seed-2.1-Turbo`、`deepseek-v4.1-flash`、`kimi-k3`、`minimax-m3`、`qwen3.8-max`、`qwen-3.7-plus`）；Trae 明确标 `false` 的 4 个（`glm-5.3`、`glm-5.2`、`DeepSeek-V4-Flash-Official`、`DeepSeek-V4-Pro-Official`）**正确地保持纯文本**；目录未标注的 3 个同样保持纯文本。
  - **文档**：`docs/MODEL_MANAGEMENT_DESIGN.md` 里「仅展示，不作为图片授权依据」的描述随此改动失效（该字段现在确实参与授权，但**不**决定可用性）；README 新增「图片输入（识图）」一节说明完整语义（中英同步）。

### Bug Fixes

- **`multimodal` 必须随 `lastCatalog` 一起持久化，否则"自动识图"会在保存/重启后失效**：运行时目录每次保存与启动都从 `lastCatalog` 重新推导（`derive()` → `applyImageSelection()`）。若 schema 不声明该字段，它被剥掉后自动开图会立刻退回手动。已在 `modelConfig`（`src/index.ts`）显式声明 `multimodal: z.boolean()`，并在卡片保存处显式带上——卡片原本会强制把 `input` 写回 `['text']`（这是对的，`input` 由宿主推导），但 `multimodal` 是上游事实，不能跟着一起丢。
- **README「暂不支持」表格过期**：`deepseek-v4.1-flash` 已从该表移除。`docs/DS41_CALLABILITY.md`（2026-09-15）取证时 8 个 SOLO function 全部返回 `4001`，但**上游后来把它开放到了 SOLO 通道**——当前实时目录里它带 `wireFunction: solo_work_remote`，已实测刷新确认可调用。表内其余 3 个（`glm-5.3-flash`、`kimi-k2.8-preview`、`qwen3.8-flash`）实测仍不在目录里，保留在表中。

### Tests

- **新增 6 例**（全仓 367 → 373），覆盖并集的四个方向：标注 true 自动开、标注 false 不开、缺失按不开、手动勾选永不撤销（含上游后来不再标注的情况），以及"别的模型的勾选不得串到本行"。
- **新增 2 例端到端**（走真实插件 + `ctx.llm.listModels()`）：零勾选时标注为 true 的模型 `inputModalities === ['text','image']`；标注 false 的模型仍为 `['text']`。后者同时证明**手动勾选路径没被破坏**，且旧形状（不带 `multimodal` 的 `lastCatalog` 行）仍能通过 schema 校验。
- **变异验证**（确认测试有约束力，3 次全部被抓）：① 把并集改回"仅手动勾选" → 3 例失败（含端到端那例）；② 让 schema 不声明 `multimodal` → 无法编译（弱信号，已改写为更真实的形式）；③ 在 `derive` 里于 `applyImageSelection` 之前剥掉该字段 → 端到端那例精确失败。恢复后 44 文件 373 例全绿。

## 2.3.2 (2026-09-29)

### Bug Fixes

- **插件在 DSH 0.2.0-rc.1 上整个不加载——peer 上界 `<0.2.0-0` 把 0.2.0 的预发布线一起挡掉了**（用户升级宿主后发现，2.3.1 的实际故障）：
  - **现象**：升级到 0.2.0-rc.1 后插件「凭空消失」——模型选择器里没有 `trae` / `trae-global`，插件设置卡片不见，用量路由 `/plugins/dsh-connect-trae/usage` 返回 **404**。不是某个功能坏掉，是 bundle 从未挂载。
  - **根因**：DSH 自 0.1.7-rc.1 起有一道 **bundle 级 peer 门禁**（`@deepseek-ai/dsh-app-boot` 的 `evaluatePluginCompatibility`）：`loadProfileDirectory()` 逐条比对 bundle 自己声明的 DSH peer，任一条不满足就**抛错并整体跳过该 bundle**，只往 stderr 写一行 `skipping profile bundle ...`。本插件 8 条范围写的是 `>=0.1.7-rc.1 <0.2.0-0`，而 **SemVer 里 `0.2.0-rc.1 < 0.2.0-0`**——`-0` 这个上界本意是「排除 0.2.0 正式版」，实际却把**整个 0.2.0 预发布线**也排除了。宿主的判定是 `semver.satisfies(runtime, range, {includePrerelease: true})`，在这条范围下对 `0.2.0-rc.1` 返回 `false`。
  - **不是 0.2.0 破坏了契约**：逐符号核对确认本插件消费的 API 在 0.2.0-rc.1 上**全部未变**（`resolveRetryPolicy`、`PiAiAdapter`、`ResolvedPiAiProviderProfile`、`withFileLock`、`writeFileAtomic`、`resolveDshHome`、`AttachmentStore` 的声明逐字一致；插件触及的 `dsh-atomic-write` / `dsh-home-paths` / `dsh-attachment` / `dsh-settings` / `dsh-host-webserver` / `dsh-client-ui-slots` 源码**逐字节相同**）。同级 `dsh-connect-workbuddy` 2.1.1 写的是 `<0.2.0`——**放行 0.2.0 预发布、只挡正式版**，因此照常加载；本插件用的 `-0` 是同一意图下多写了一个 `-0`，恰好把预发布线也挡在门外。差别只在这一个字符。
  - **也不是本插件独有的现象**：本机 profile 的 19 个 bundle 里有 **5 个**同时被这道门禁拒绝（本插件、`@changfenhuang/dsh-genui`、`dsh-better-reasoning-effort`、`dsh-free-search`、`dsh-rewind-plugin`）。用宿主自带的门禁逐条判定，这 5 个全部不在挂载行里、其余全部 `active`——判定与观测逐一吻合，排除了「判定模型与宿主不一致」。
  - **修法**：8 条 peer 上界改为 `>=0.1.7-rc.1 <0.3.0-0`——放行 0.1.7 与 0.2 两条线（含各自的 alpha/rc），仍挡住未审查的 0.3 线。用宿主自己发行的门禁代码复验：0.1.7-rc.1 / 0.1.7-rc.2 / 0.2.0-alpha.1 / 0.2.0-rc.1 / 0.2.0 / 0.2.9 全部放行，0.3.0-rc.1 / 0.3.0 / 1.0.0 仍被拒绝。
  - **`devDependencies` 一并升到 0.2.0-rc.1**：否则本地 typecheck / 测试验的是 0.1.7 的契约，而用户跑的是 0.2.0——「开发树与用户解析不一致」正是上一轮 `pnpm-workspace.yaml` 里为 schemastery 写过的那类隐患。
  - **为什么 CI 全绿却漏掉了**：范围写错不会让任何断言变红——`tsc` 通过（范围只是字符串）、345 条单测通过（插件自身代码没动）、`pnpm install` 通过（devDependency 钉的版本满足那段写错的范围）、CI 通过。**只有真实宿主会拒绝加载**。这个缺口已由下面的回归测试补上。

### Tests

- **新增 `tests/dsh-peer-range.spec.ts`（+22 例，全仓 345 → 367）**：把「peer 范围必须覆盖哪些运行时」变成可执行的断言，而不只是一句文档。
  - **逐条范围断言四个边界**：**必须放行** 0.1.7-rc.1 / 0.1.7-rc.2 / 0.1.9 / **0.2.0-alpha.1** / 0.2.0-rc.1 / 0.2.0 / 0.2.9；**必须拒绝** 0.3.0-rc.1 / 0.3.0 / 1.0.0。只断言「0.2.0-rc.1 能过」是不够的——那样把范围放宽成完全没有上界的 `>=0.1.7-rc.1` 也会通过。
  - **镜像宿主而不是自创判定**：宿主用 `semver.satisfies(runtime, range, {includePrerelease: true})`，本测试用同一选项，并**单独断言该选项确实是必需的**（同一条范围在默认选项下会拒绝 `0.2.0-rc.1`）——否则将来 semver 语义一变，断言会静默地不再测宿主真正做的事。
  - **点名禁止 `<0.2.0-0` 回归**：把这次故障的写法单独钉死，因为它在「整理版本范围」时很容易被误改回去。
  - **守护开发树一致性**：断言每个声明了 peer 范围的包都在 `devDependencies` 里有钉住的版本、且该版本落在自己声明的范围内；另断言 `dsh.client.inject` 里的每个客户端包都有 devDependency 钉版本。（客户端 roster 那 5 个包没有 peer 范围——宿主从自己的图解析它们，因此只断言「有钉版本」，不虚构范围。）
  - **变异验证**（确认测试真的有约束力，不是空转）：把范围改回 `<0.2.0-0` → **10 例失败**；改成无上界的 `>=0.1.7-rc.1` → **8 例失败**；把 peer 下界抬到 `>=0.2.0-rc.1` 但留下 0.1.7 的 devDependency 钉 → **8 例失败**。三次变异全部被抓住，恢复后 22 例全绿。

### Docs

- **新增 `docs/DSH_0.2.0_RC1_IMPACT_CHECK.md`**：0.1.7-rc.2 → 0.2.0-rc.1 的完整影响面核对（261 提交 / 1109 文件 / 0 处破坏性提交；插件触及的包逐字节比对；类型级与运行时值级符号核对各 0 处移除；端到端类型验证）。含方法论备注：宿主 `app.asar` 内的 payload 基准在本机实测为 `8 + headerSize`（不是常见的 `16 + headerSize`），需用条目 `integrity.hash` 做 SHA256 校验后定位，否则会读出错位数据。
- **README（中英）新增「peer 上界为什么不写 `<0.2.0`」**：给出三种写法的对照表与故障成因，说明该类错误为什么没有 CI 能拦、只能靠专门的测试。

## 2.3.1 (2026-09-26)

### Features

- **Windows 真机验证脚本 `scripts/verify-windows.mjs`**：把「Windows 上到底能不能读到 Trae 登录」从一串手工步骤变成**一条命令给出结论**。
  - **跑的是插件自己的构建产物**（`lib/`），不是重写一份逻辑——单元测试只能证明「代码在 Windows 上不崩」，因为 CI 的 windows-latest 上并没有装 Trae；真机验证要回答的是「这台机器上的 Trae 登录文件，插件读不读得到」，只有把真机文件交给真代码才成立。
  - 报告四项：① 它在这台机器上探测的**每条路径 + 文件是否存在**；② 真实账号解析解出了几个账号；③ 即将发给 Trae 的设备指纹（`x-device-type` / `x-os-version` / `x-device-id` / `x-app-version`）；④ 全部通过 / 几项未通过的结论。
  - **输出默认脱敏，可直接贴公开 issue**：Windows 用户名替换为 `<user>`（`C:\Users\<真名>\...`）、账号名与设备号只报**形态**（长度 / 是否纯数字）。脱敏而非全删是关键——`Trae CN` vs `trae-cn` 这个目录拼写正是报告唯一要查的东西，抹掉它报告就没价值。
  - 脱敏规则抽到 `src/redact.ts`（`maskUserPath` / `describeNameShape` / `describeIdShape`）并由脚本从插件导出中取用，避免「两处各写一版、改一处漏一处」。**+11 条单元测试**，既断言敏感值必须消失，也断言目录拼写/形态信息必须保留（只测「名字没了」的话，一个恒返回 `<redacted>` 的实现在测试下也会通过）。
  - 随 npm 包分发（`files` 白名单新增该单文件 8.8KB）：README 指引用户运行它，不随包则 npm 用户根本执行不了这一步。
  - **非 Windows 平台会显式说明**：脚本在 macOS / Linux 上也能跑，但会标注「当前平台非 Windows，平台相关的失败属预期」，避免被误读成兼容性缺陷。

### Bug Fixes

- **验证脚本在 Windows 上启动即崩，一条检查都跑不到**（在 Windows 真机上实测发现）：`scripts/verify-windows.mjs` 的 `loadPlugin()` 写的是 `import(join(here, '..', 'lib', 'index.js'))`，把**路径**当成 **URL** 传给了 `import()`。Node 把 `C:\...` 解析成 scheme 为 `c:` 的 URL，抛 `ERR_UNSUPPORTED_ESM_URL_SCHEME`（"On Windows, absolute paths must be valid file:// URLs"）——**恰好在这个脚本唯一存在的目的平台上崩**。修法：改用 `pathToFileURL(local).href`。
  - **为什么 CI 没拦住**：`.github/workflows/ci.yml` 只跑 typecheck / test / build，**从不执行这个脚本**；而 `tests/verify-windows.spec.ts` 测的是 `src/`，脚本是个独立的 `.mjs` 入口——「代码正确」与「入口能跑起来」是两件事，这条缝隙正好够一个致命启动错误通过。这不是笔误而是覆盖盲区：对**以单文件入口形式交付**的产物，测它所调用的库不等于测它本身。
  - **回归测试**（+1 例，全仓 337 → 338）：把脚本**复制到临时目录**并配一个桩 `lib/index.js`（令 `existsSync(local)` 为真，从而精确命中崩掉的那个分支），再以**子进程**执行它，断言 ① 不出现 `ERR_UNSUPPORTED_ESM_URL_SCHEME`、② 输出走到了「结论：」而非死在加载器里。用桩而非本仓 `lib/` 是刻意的：`lib/` 不进版本库，且 CI 在**测试之后**才构建，测试不能依赖产物已存在。
  - **变异验证**：把脚本退回 `import(local)` → 该用例失败（`stdout` 为空）；确认两条 stderr 断言也真的有约束力（同一变异下 `stderr` 确实含该错误码），不是空转。
- **`[2]` 段把「已成功解出账号的那个文件」报成 `invalid`**（同一轮真机演练发现）：`TraeCredentialStore` 绑定单个 `storagePath` 时，会把该路径**同时当作桌面 `storage.json` 和 CLI token 文件各探一次**（覆盖路径的形态事先不可知，见 `candidates()`），因此直接打印 `diagnose()` 的 `failures` 会导致：① 每条路径重复出现两遍；② **刚刚成功解出账号的那个文件**被列为 `invalid`——一次按「不是存储文档」、一次按「不是 CLI token」。一台**唯一凭证已被成功找到**的机器，报告读起来却像有故障。修法：两段合并为**一次遍历**（`accounts()` 与 `diagnose()` 读同一批文件，探两遍纯属重复劳动），按路径**合并成一个结论**，命中账号的路径记为「已解出」；失败原因优先取更具体的一项（`missing` 是两种形态对不存在的文件的共同答案，非 `missing` 才说明读到了内容但被拒）。
  - 实测修正前后：`invalid [solo] ...TRAE SOLO CN\...` + 每行重复两遍 → `已解出 [solo] ...TRAE SOLO CN\...  (桌面)`，与「解出至少一个账号」的结论一致。

- **Windows 上只探测单一目录名，且这条路径从未在真机验证过**（"项目要支持 Windows"）。Trae 是 VS Code 系 Electron 应用，其每用户数据目录由安装器注册的产品名决定；插件此前在 Windows 上只按 macOS 的名字（`Trae CN` / `TRAE SOLO CN`）各探一条路径，猜错就直接「未登录」，而 `docs/WINDOWS_TOKEN_PROBE.md` 自己就写着「目录名是从 macOS 抄过来的，Windows 上实际名称未经确认」——即这条主路径从未验证，且失败时用户只看到「未登录」。
  - **依据（2026-09-26 实测 macOS 包）**：`product.json` 的 `win32DirName` 才是 Windows 侧目录名的权威字段——`Trae CN` 为 `Trae CN`（`applicationName: trae-cn`）、`TRAE SOLO CN` 为 `TRAE SOLO CN`（`applicationName: trae-solo-cn`）。因此 macOS 拼写大概率正确，但同一产品族在 Linux 用的是小写 `applicationName` 拼写，Windows 实际写哪个未验证。
  - **修法**：新增 `traeWindowsAppNames()`，Windows 侧改为**多候选并列探测**（`Trae CN` + `trae-cn`、`TRAE SOLO CN` + `trae-solo-cn`），与 Linux 侧既有的 `LINUX_APP_NAMES` 处理方式对齐；`src/identity.ts` 读 `product.json` 也共用同一份拼写表，避免「一个文件认这个名字、另一个不认」的不对称。**不再列出仅大小写不同的重复项**——Windows 文件系统不区分大小写，`trae cn` 与 `Trae CN` 是同一个目录，列两遍只会让探测清单和卡片上的「已检查的路径」重复一倍。
  - **明确未解决的部分**：Windows 真机上的实际目录名**仍然没有验证**（本机为 macOS，无 Windows 环境）。多候选只是把「猜错即失败」降级为「多一次失败的 `readFile`」，并不是验证。`docs/WINDOWS_TOKEN_PROBE.md` 保留为待真机回报的清单，并把「第二步：确认数据目录名」标为仍需执行。
  - **回归测试**（+2 例，全仓 319 → 322）：`paths.spec.ts`「探测 Windows 两种拼写」「不列出仅大小写不同的重复项」；`identity.spec.ts`「备用拼写（`trae-solo-cn`）下也能读到 `product.json`」。变异验证：`paths.ts` 退回单一目录名 → 1 条失败；`identity.ts` 退回单一拼写 → 1 条失败。

- **`src/model-cache.ts` 的缓存路径与凭据路径各自为政，在真机上指向一个不存在的目录**（Windows 真机适配检查时发现，属**潜伏缺陷**）：
  - **症状**：该模块把 `state.vscdb` 路径**硬编码为单一拼写 `Trae CN`**（macOS 与 Windows 两分支都写死这一个名字），而 `paths.ts` 早已是**多候选拼写**探测（`Trae CN` / `trae-cn`、`TRAE SOLO CN` / `trae-solo-cn`）。它**自己重算了一遍目录**，没有复用 `traeStorageCandidates`——即 2.3.1 修「多候选」时只修了登录路径，漏了这个兄弟模块。
  - **真机证据**（Windows 10.0.22621 + TRAE SOLO CN）：真实数据目录是 `TRAE SOLO CN`，而旧代码拼出的是 `%APPDATA%\Trae CN\User\globalStorage\state.vscdb` —— **该文件根本不存在**（实测 `existsSync` 为 false，而 `TRAE SOLO CN\...\state.vscdb` 存在）。**即便装了 `sqlite3` 也读不到**，与「装了 `sqlite3` 且小写拼写才失效」的初步判断相比，实际失效面**更大**：只要装的不是目录名恰好为 `Trae CN` 的版本就一定失败。
  - **为什么一直没被发现**：Windows 上 `sqlite3` 通常不存在，该调用**必然**先抛 `ENOENT`；调用方 `.catch(() => undefined)` 兜底后功能退化为「无缓存」，于是**一个错误的路径被另一个看似合理的错误（依赖缺失）掩盖**。这类「两个错误互相掩护」的情形，单看错误码永远排查不到——只有把期望的路径与磁盘实际路径对照才暴露。
  - **修法**：不再拼写目录，改为**从凭据路径推导**——`state.vscdb` 与 `storage.json` 同在 `globalStorage`，故同一个候选目录既管登录也管缓存；`traeStateDatabaseCandidates()` 复用 `traeStorageCandidates()`（单一事实来源），`raw-resolver.ts` 把命中的候选传下去。**明确带 `candidate` 时只看该 edition**：多版本共存时读另一个安装的数据库会拿到**别的账号**的模型表。选择顺序是「先看存在的，都不存在才用最可能的那条」，这样 `sqlite3` 缺失时调用方仍能看到**真实**失败，而不是被换成一个猜出来的错误。
  - **回归测试**（+7 例，全仓 338 → 345）：① 每个凭据候选的兄弟 `state.vscdb` 都必须可探测（**断言「与凭据表同源」而非硬编码期望字符串**——跟着写死拼写的测试会与 bug 一致地通过）；② Windows 上必须能找到 `TRAE SOLO CN`（旧的写死实现永远够不到）；③ 带 `candidate` 时它排第一且不越出自己的 edition；④ 大小写不同不重复列；⑤ macOS / Linux 也从各自凭据表推导；⑥ **选中的路径真的传给了执行器**（用注入的 `runSqlite` 断言 argv，否则「列表正确但查错条目」无法被发现）；⑦ 全都不存在时仍发起一次查询以暴露真实失败。
  - **变异验证**：把实现退回「硬编码单一拼写」→ **9 条中 5 条失败**；恢复后全绿。（首版变异脚本因文件是 CRLF 而静默未生效，导致测试「通过」——已加断言令变异未落地时**直接报错**，否则这种假阴性会被误读成「测试抓不到这个 bug」。）
  - **顺带修掉一个测试自身的问题**：⑥ 首版用 `path.includes('Library/Application Support')` 断言 macOS 路径，而 `join()` 在 Windows 上产出反斜杠——该测试在作者机器（macOS）通过而会在 CI 的 `windows-latest` 上失败。现先归一化分隔符再断言，这正是本项目「Windows 必须真机/win runner 验证」这条约定要防的错。

- **切换账号后无法领取签到：把「本机已签到」误判成「该账号已领取」**（用户上报）。2.3.0 的卡片与路由把 `checked_in` 与 `did_checked_in` **一并**当作「今日已领取」，于是切换账号后新账号显示「今日已领取」、按钮置灰、点不动。
  - **根因（2026-09-26 实测，两个 CN 账号 + 同一台机器 + 同一北京日）**：两个字段判定维度不同——`checked_in` 是**账号**口径（该账号今天的奖励包已存在），`did_checked_in` 是**设备**口径（这台机器的今日名额已用掉，由 `x-device-id` 决定，与是哪个账号用的无关）。切换账号后正是后者：设备名额已用，而当前账号**没有拿到任何奖励**——此时说「今日已领取」把「没领到」说成了「已领到」。（详见 `docs/USAGE_API_RESEARCH.md` 新增的「决定性修正」一节，含四组请求头对照表。）
  - **实测要点**：账号 A（当天已领取）与账号 B（当天未领取，无 `checkin_20260926_*` 奖励包）带**同一真实设备号**读状态，两者都返回 `did_checked_in:true`；不带该头、带合成号、或带本机另一安装的设备号，两者都返回 `false`；同一合成号连读三次也不会变 `true`（所以它不是「读过就算」的标记）。账号 B 带真实设备号 `claim` → `{"code":9095,"message":"当前设备今日已经签到，请明日再来哦～"}`，**未发放**，且 `total/consumed` 前后逐字节相同（`1900 / 1522.85`）。官方 NLS 文案 `2345 -> 该设备今日已参与签到` 亦为设备口径。
  - **修法**：`checked_in` 成为唯一的「今日已领取」（账号口径）判据——已领取才直接返回 `alreadyCheckedIn` 且不发请求；`did_checked_in` 且未领取时，路由返回新的 `deviceCheckedIn: true`（不再谎报 `alreadyCheckedIn`），卡片保持按钮禁用但改说「本机今日的签到已用掉」并说明可换设备 / 明天再来；上游以 `9095` 拒绝时（窗口竞争）同样按 `deviceCheckedIn` 处理，**不当成失败**——那是一条上游规则，不是插件故障。
  - **回归测试**（+4 例，全仓 316 → 319）：路由侧「设备已签但账号未领 → 不发请求且返回 `deviceCheckedIn:true` / `alreadyCheckedIn:false` / `code:9095`」「上游 9095 → 按设备已满上报而非错误」，卡片侧「设备已签不显示『今日已领取』且显示设备说明」「路由回 9095 时显示设备说明而非『签到失败』」。做过**变异验证**：把路由的 `checkedIn || didCheckedIn` 复原 → 1 条失败；把卡片的两个字段合并 → 1 条失败；删掉路由的设备守卫（照发请求）→ 1 条失败。

### Tests

- **Windows 真机验证脚本的三处可用性缺陷**（在真正按「Windows 用户拉代码 → 跑脚本」的流程演练时发现，全部是脚本自身的问题）：
  - **空机器误报「解出 1 个账号」**（最严重）：`TraeCredentialStore` 不传 `storagePath` 时会按 `process.platform` 扫描**宿主**目录，于是在一个刻意清空的 HOME 上，脚本从开发者本机解出了凭证——即「断言在一台没有任何 Trae 的机器上找到了 Trae」。这是本脚本可能产出的最误导性结果，因为它恰好会被读成「Windows 能用了」。修法：每个候选都**绑定到它自己的路径**，绝不回退到宿主扫描；并新增 4 条回归测试（`tests/verify-windows.spec.ts`）锁死该性质，变异验证：让 store 忽略固定路径 → 2 条失败。
  - **`[1]` 与 `[2]` 可能描述不同机器**：`[1]` 列的是 win32 候选，`[2]` 却扫宿主平台目录。现在两段同源，且 `[2]` 逐候选诊断并给出**命中路径**归属。
  - **未构建时的报错不可用**：`lib/` 不进版本库，拉代码后直接跑脚本会撞 `ERR_MODULE_NOT_FOUND` 堆栈。现在明确提示「这是源码 checkout、需要先 `pnpm install && pnpm run build`」，并以退出码 1 结束（实测）。
- **CLI-only 场景的两处误判**：① 身份解析误把 CLI token 当 `storage.json` 解析而抛 JSON 错——`resolveTraeIdentity` 的 CLI 兜底**只在文件不存在时**触发，故 CLI 候选改用 `readTraeCliIdentity` 直连；② `x-app-version` 缺失被计为失败，但那只是少一个请求头（登录/聊天/签到均不受影响），会让一台完全可用的机器报「未通过」，现改为 `[INFO]`，并对 CLI 候选改用不同措辞（CLI 从 `ide_version.json` 取版本，而非 `product.json`）。
- **修复 Windows CI 的冷启动超时抖动**（CI #60 失败，同一份代码在 #59 / #61 通过）。`windows-latest` 上每个测试文件的**第一个**用例会吃到一次性的模块转换成本，超过 vitest 默认的 5000ms：
  - 实测（#60，该次仅改 `.md`，代码与通过的那次逐字节相同）：`identity.spec.ts` 首个用例 5179ms 超时、同文件后续用例 6–60ms；`card-checkin.spec.tsx` 首个用例 9435ms 超时、后续 50–196ms；该次总计 `transform 17.71s / import 24.28s`。
  - **判定为抖动而非缺陷的依据**：只有每个文件的第一个用例受影响，同文件其余用例均在毫秒级；且同一份代码在前后两次 CI 均通过。
  - **修法**：`vitest.config.ts` 设 `testTimeout: 20_000`，**不动任何断言**。已验证超时机制仍生效（用一个必然挂起的探测用例确认仍会失败，探测文件随后删除）。
  - **明写在配置注释里**：不得用「放宽断言」的方式消除超时——若某个原本很快的用例在**所有**平台上都开始超时，那是真实回归，改这个数字不是答案。

### Docs

- **Windows 真机验证取得首个通过结果，README / 验证指引的「未验证项」措辞随之收敛**：此前 README（中英双语）与 `docs/WINDOWS_VERIFY_GUIDE.md` 都以「Windows 上 Trae 数据目录的实际名称尚未在真机确认过」为前提写成，而现在已有真机证据，把这句话留着就是反向的失真（本项目对「未验证项不得写成既成事实」有明确要求，反过来把**已验证项**写成未验证同样会误导）。
  - **实测结果**（Windows 10.0.22621 + TRAE SOLO CN，`node scripts/verify-windows.mjs` 退出码 0）：命中 `%APPDATA%\TRAE SOLO CN\User\globalStorage\storage.json`；解出 1 个账号（`solo`/`cn`）；`x-device-type: windows`；`x-os-version: Windows 10.0.22621`；`x-device-id` 为 16 位纯数字（来自数据目录，**非**兜底哈希）；`x-app-version: 0.1.56`（取自 `%LOCALAPPDATA%\Programs\TRAE SOLO CN\resources\app\product.json`）。
  - **确认的是**：`product.json` 的 `win32DirName` 作为 Windows 目录名依据**是对的**——`TRAE SOLO CN` 确实是真机上的实际目录名；安装路径推导与设备指纹四个字段也都成立。即「Windows 上插件读得到 Trae 登录」由真机证据支持，不再是推断。
  - **仍然未验证的是**：`Trae CN` / `trae-cn`（中国版）两个拼写——那台机器只装了 SOLO 版。README 与验证指引都**明确保留**这一条并说明「它在此机器上不存在只反映本机没装该版本，不代表拼写有误」，避免读者把「本机没命中」误读成「拼写错了」。
  - 因此平台支持表的 Windows 行由「目录名见下方『未验证项』」改为「**已在一台真机通过验证**」，并新增「真机验证结果」小节逐项列出实测值；`docs/WINDOWS_VERIFY_GUIDE.md` 删去「本机（macOS）无法执行这一步」的旧前提，改为状态节 + 实测输出样例；`docs/WINDOWS_TOKEN_PROBE.md` 文首改用状态更新说明，并在第二节与「已知问题」逐条标注哪些已由真机确认。
  - `docs/WINDOWS_VERIFY_GUIDE.md` 的样例输出**改为真实输出的形态**（含 `[2]` 段一行一个候选的写法与退出码 0/1/2 的含义），此前的样例是示意性的，与实际输出格式已有偏差。
- **验证脚本的检查范围被明确划出，并补跑脚本之外的主流程实测**：`verify-windows.mjs` 的六项**只覆盖路径探测与设备指纹**，把它读成「整个插件在 Windows 上没问题」是过度外推。因此同一台真机上另外直接调用 `lib/` 导出跑了主流程：
  - `TraeCredentialStore.resolve()` ✅ 返回凭据（host `https://api.trae.cn`）；`identityHeaders()` ✅ 10 个请求头全部生成；只读用量查询 ✅ 9 个积分包（总额 2050 / 已用 1522.85）；只读模型目录 ✅ **42 个模型**；`writeFileAtomic` ✅ 写入回读一致；并发 `withFileLock` ✅ **8 并发串行化且无丢失更新**（此前 README 只写「宿主原生处理 Windows 独占创建语义」，现改为**实测成立**）；`SSE` 解码 ✅ 按 `\r?\n` 切分，CRLF 与分块均支持。
  - **实测确认了一处已知限制的真实行为**：`model-cache` 的 `sqlite3` 在本机不存在，抛 `ENOENT`（`spawn sqlite3 ENOENT`），调用方 `.catch(() => undefined)` 正确兜底，主流程不受影响——README 原写「会失败并安全回退」，现补上错误码作为依据。
  - **顺带发现并修掉一处真实精度缺口**（详见下方 Bug Fixes）：`src/model-cache.ts` 在 Windows 上把 `state.vscdb` 路径**硬编码为单一拼写 `Trae CN`**（`paths.ts` 是多候选 `Trae CN` / `trae-cn`），且该模块自己重算了一遍目录而没复用 `traeStorageCandidates`。本机真实目录名是 `TRAE SOLO CN`，旧代码指向的 `...\Trae CN\...\state.vscdb` **根本不存在**；只因 `sqlite3` 缺失、该调用必然失败并兜底，才把一个**错误的路径**藏在「依赖缺失」这个看似合理的错误后面。
  - 以上「脚本之外」的实测结果同时写入 README（中英）与 `docs/WINDOWS_VERIFY_GUIDE.md`，与脚本自身那六项**分表列出**，不让读者混淆两者的证据强度。
- **`docs/WINDOWS_TOKEN_PROBE.md` 的「已知的其他 Windows 问题」整节已过期**：其中两条（`product.json` 硬编码 macOS 路径、`osVersion` 拼成 `win32 <release>`）**在代码里早已修复**，文档却仍写成未解决的缺陷——按它排查会把 Windows 用户引向错误方向。已复核并改写为「已处理 + 当前实现」，同时补上「Windows 安装/数据目录名仍未验证」这一条真实缺口，以及 `mode: 0o600` 在 Windows 被忽略属已知无害。
  - 该文档**改为「先跑脚本」**：手工五步降级为「脚本跑不起来时的备选路径」，并把第二步（数据目录名）更新为当前的**多候选拼写**清单与依据，明确「这一条是本次要查的核心」。
- **README 明确 Windows 支持，并把「以后都要考虑 Windows」固化为开发约定**（"我们的项目要支持 Windows 的" / "之后都要考虑对 Windows 的影响"）。
  - README（中英双语）新增**平台支持表**（macOS ✅ 完全支持 / Windows ✅ 支持 / Linux ✅ 支持），并在开头段落明示「支持 macOS、Windows 与 Linux」+ CI 双平台矩阵，让 Windows 支持成为对外可见的承诺而非隐含行为。
  - 「Windows 说明」节**改写为与代码逐条对应**：账号目录（多候选拼写探测 + 与安装目录无关）、应用版本头（含 `LOCALAPPDATA` 回退）、设备指纹（`x-device-type: windows`、`Windows <release>`）、文件锁（宿主原生处理）、Raw Chat 的 `sqlite3` 限制、权限位被忽略。**每条都核对了代码位置后写入**。
  - **删掉一句未经验证的断言**：原文写「目录名与 macOS 一致，**无需额外配置**」——而 `docs/WINDOWS_TOKEN_PROBE.md` 自己就说该目录名从未在真机确认。这正是本项目反复强调的「不得把未验证项写成既成事实」，故改为「未验证项（欢迎回报）」小节，说明依据是 `product.json` 的 `win32DirName`、兜底是 `applicationName` 拼写，并给出回报路径与 `authFile` 临时绕法。
  - `DEVELOPMENT.md` 新增「**多平台要求（Windows 为长期支持目标）**」一节：给出平台相关面/无关面的分区表（路径解析与设备指纹为相关面，其余共用），以及 6 条改动强制检查项——新增路径必须带平台分支且多候选、不得用仅大小写不同的重复候选、新增外部命令依赖须确认 Windows 行为并登记限制、CI 必须在 `windows-latest` 通过、平台结论必须区分已验证/未验证、文档同步。这条约定使「考虑 Windows 影响」成为可执行的检查项而非口头要求。
  - **顺带修掉一处链接会在 npm 页 404 的问题**：本次新增的「未验证项」指引用户去看 `docs/WINDOWS_TOKEN_PROBE.md`，但 `package.json` 的 `files` 白名单（`RELEASING.md` 有明确记载，属有意的包体控制）只放行 `docs/assets/` 下那张截图，**所有 `docs/*.md` 都不进 npm 包**——写成相对 Markdown 链接会在 npm 页面上 404。既有引用（`docs/IMPLEMENTATION_PLAN.md` 等）用的是反引号纯文本故不受影响，本次改为指向 GitHub 的绝对链接（实测 HTTP 200）。
  - `RELEASING.md` 的打包内容清单同步更新（新增 `scripts/verify-windows.mjs`），并记下两条纪律：该脚本必须随包（否则用户无法执行验证步骤）、`docs/*.md` 不进包故 README 引用必须用绝对链接。

## 2.3.0 (2026-09-25)

### Breaking Changes

- **只支持 DSH 0.1.7-rc.1 及以上，不再支持 0.1.7 之前的宿主**。2.2.0 用「双线 + 运行期能力探测」同时服务 0.1.5 与 0.1.7；0.1.5 线的设置面（`installSection` / `settingsScope` / `settings.plugin.item` / 非 volatile 写入）与 0.1.7 的新模型**互不相交**，保留它意味着每条路径都要背两套契约。从本版起删除全部 0.1.5 分支，`peerDependencies` 与 `devDependencies` 一并收窄到 `>=0.1.7-rc.1` / `0.1.7-rc.1`（`cordis >=4.0.4`、`schemastery >=3.18.4`）。做法对齐同级 `dsh-connect-workbuddy`（其 2.1.0 起的 0.1.7-only 改造）。

### Bug Fixes

- **0.1.7 上 provider 被判「未配置」——命名空间必须用宿主服务的那个**（对齐 workbuddy 2.0.16 的实测）。0.1.7 的 `SettingsForms.describe()` 以 **Loader 条目 id** 为键，harness 对 provider 的命名空间做**精确匹配**查表（`namespaces.get(entry.settingsNs)`）。此前硬编码 `settingsNs: 'trae'`，而桌面宿主实际以 `dsh-connect-trae`（或 `include:dsh-connect-trae`）挂载条目，于是查表落空、provider 读作「未配置」，**配置入口与模型发现静默失效**、不报错。
  - **修法**：新增 `settingsNamespaceOf(ctx)`，采用一线插件（`dsh-llm-pi-ai`）的权威范式 `const settingsNs = ctx.fiber.entry?.options.id ?? TRAE_SETTINGS_NS`，`registerConfigurableProviders` 与 `registerModelDiscovery` 全部改用解析值；`ctx.fiber.entry` 由 Loader 注入（非 Cordis 公共类型），保留探测 + 回落到 `'trae'`。
  - **回归测试**（`tests/settings-integration.spec.ts`，+4 例）：采纳 Loader 条目 id、无条目/空 id/非字符串时回落、以及**目录实际宣告的就是解析值**（断言目录条目而非常量，否则恒过）。
- **移除宿主端 `installSection` 双路径，`configure({auto}, owner)` 成为唯一路径**（对齐 workbuddy 的 0.1.7-only 写法）。0.1.7 的 `SettingsForms` 删除了 `installSection`；2.2.0 按能力探测两条路径，本版起无条件调用 `configure`，且把返回的 disposer 挂进 `ctx.effect()`——否则展示策略泄漏到插件销毁之后（一线插件同款：`child.effect(() => child.settings.configure({ auto: false }, …))`）。随 `installSection` 一起删除 `legacyInstallSettingsSection` / `sectionHooks` 及其对 `@deepseek-ai/dsh-settings` 命名空间的依赖。
- **客户端设置面只走 `configForms`**（对齐 workbuddy 的 0.1.7-only 写法）：删除 `settingsScope.bind` 回退分支与 `settings.plugin.item` 槽位注册，只保留 `configForms.get(entryId)` + `plugins.bundle.config` / `plugins.row.config` 两个槽位。`inject` 维持 `['slots', 'locale']`，设置面仍经 `ctx.get()` 软探测。
- **卡片的 `view` 行为不再按双线区分**：`page` 视图默认展开、无 `view` 默认折叠；`set()` 契约收窄为 `Promise<boolean>`（0.1.7 表单返回显式布尔，`false` 即拒绝）。
- **区域开关等设置保存被宿主拒绝（`No configurable plugin entry "trae"`）——客户端命名空间绑定必须跟随 describe 镜像**。卡片此前在 `apply()` 时**一次性**解析命名空间：describe 镜像异步加载，且在运行中的 profile 里新增插件条目（本插件正是这种场景）时，镜像首次 describe 可能早于条目出现；`/trae/i` 匹配落空就**永久**回落到声明的 `'trae'`。`configForms.get('trae')` 把表单控制器永久绑到该 ns——宿主 `configEditor.entries()` 里没有 `options.id === 'trae'` 的条目，每次写入都抛 `No configurable plugin entry "trae"` 被拒；而控件仍可点（controller 对「ns 不在镜像」的派生沿用全局 `writable=true`），表现为「开关翻过去又弹回」。
  - **修法**：设置面改为**可重绑代理**——`getSnapshot` / `set` 转发到「当前」控制器；别名解析（`served.ns`，`/trae/i` 匹配）在 apply 时尝试一次，并订阅镜像（`describe().subscribe`）在每次变化后重绑；镜像已就绪但缺条目时**一次性**触发 `describe().load()` 补拉（此后宿主 `settings/document-updated` 事件保持新鲜）。绑定前代理返回 `writable: false`，卡片只读而非提供必定失败的控件。
  - **回归测试**（+3 例）：激活测试的镜像桩改为真实形状（`ns: 'dsh-connect-trae'`，即 patch id，非声明的 fallback），断言绑定到 `dsh-connect-trae`；新增「镜像在 apply 后才出现条目 → 重绑到正确 ns」与「一次性 nudge 补拉镜像」两例。测试桩此前的 `ns: 'trae'` 恰好把 fallback 当成了正解，是这条缺陷没被 CI 拦住的原因之一。
- **插件管理页 / 市场页的 logo 显示不对**（默认占位/空白，对齐 workbuddy 2.0.17 的实测）。0.1.7 的插件管理页从插件包 `package.json` 的 `icon` 字段读图标（`dsh-client-ui-plugin-manager` 渲染 `row.meta?.icon`），此前没有声明该字段 → 宿主无图可用。
  - **修法**（照同级 `dsh-connect-workbuddy` 的做法）：新增 `icons/` 目录（64px + 128px 真实 PNG，其中 64px 与既有卡片内嵌 base64 逐字节一致——同族 LD logo），`package.json` 声明 `"icon": "icons/dsh-connect-trae-128.png"`，并把 `icons` 加入 `files` 白名单随包分发。
  - **验证**：`npm pack --dry-run` 确认两个 PNG 进包（12 → 14 文件）。
- **模型倍率改回「wire 权威、Remote 兜底」，恢复折后价显示**（回归：b8f09bc 重构时误删 1.4.2 的 `display_contact_config` 解析）。`get_detail_param` 每行的 `display_contact_config`（第二层 JSON）里的 `consumption_rate.data.rate` 才是 Trae IDE 渲染的**折后价**；Remote 目录的 `consumption_rate` 在限时折扣下会报**未折价**（Seed-2.1-Pro：IDE `x0.08` vs Remote `0.80`，差 10 倍）。b8f09bc 改成多 function 并集时把这个解析连带删掉，倍率从此退化成 Remote 值。
  - **修法**：`solo.ts` 恢复 `wireCreditMultiplier()`（读 `display_contact_config.consumption_rate.data.rate`，`enable` 为真且为正有限数时取值，缺失/损坏留空不虚构），`TraeSoloModel` / `TraeWireModel` 增列 `creditMultiplier`；`mergeTraeModelSources` 合并时 **wire 优先、Remote 兜底**（wire 未提供才用 Remote）。
  - **国际版（ai）区域**：实测（2026-09-25 只读探测）国际版上游任何目录都不含 `consumption_rate`（订阅制，只有 `cost` 标签与 `manual_usage: 0|1`，官方 App 也只渲染「Lite-friendly」这类标签而非数值倍率），因此 ai 模型行按「解析不出则留空」保持不显示倍率——不虚构数值。
  - **回归测试**（+2 例）：`solo.spec.ts` 断言 wire 解析出折后价、缺失时不虚构；`catalog.spec.ts` 断言合并时 wire 优先、Remote 兜底、双缺留空。变异验证：把合并改回只读 Remote → 新用例立即失败。

### Dependencies

- `peerDependencies`：全部 `@deepseek-ai/dsh-*` 收窄为 `>=0.1.7-rc.1 <0.2.0-0`；`@deepseek-ai/cordis` 收窄为 `>=4.0.4 <5.0.0`；`@deepseek-ai/schemastery` 收窄为 `>=3.18.4 <4.0.0`（`volatile()` 自 3.18.3 起才有）。
- `devDependencies`：全部 `@deepseek-ai/dsh-*` 与 `cordis` / `schemastery` 升到 0.1.7-rc.1 线，开发树与用户解析一致。
- `tests/settings-integration.spec.ts` 的 settings 测试替身改为 **0.1.7 形状**（`SettingsForms` 语义的内存服务：`configure` + `describe` + 只写 volatile 字段的 `update` + `loader/volatile-update`），插件以**活引用配置**（volatile 字段 = `{get(): T}` 指向同一份文档）挂载，模拟真实宿主的写入→重放路径；原先写非 volatile 扁平字段（`lastCatalog` / `imageModelIds` / `enabledModelIds`）的用例改为写 `regions.cn` 槽位——正是 0.1.7 写入门接受且卡片实际采用的形状。

### Tests

- 310 → 316。移除 0.1.5 形态用例（client-activation 的 `settingsScope` 宿主、client-fallback 的 `settingsScope.bind` 回退、card-region-switch 的 void 返回契约），新增 4 例 `settingsNamespaceOf`、3 例命名空间重绑/补拉、2 例 wire 倍率解析与合并优先级。`pnpm run check`（typecheck + test + build）全绿。

## 2.2.0 (2026-09-24)

### Bug Fixes

- **支持 DSH 0.1.7 线，且同一个构建同时服务 0.1.5 与 0.1.7**（修复 [issue #13](https://github.com/dingminhua/dsh-connect-trae/issues/13)）。这不是「多支持一个版本」的可选增强——**在 0.1.7 上插件的浏览器半侧此前根本不激活**：

  ```
  web boot: 1 entry did not activate
  dsh-connect-trae: pending (waiting for service: settingsScope)
  ```

  - **根因：`settingsScope` 被整个移除，而 Cordis 的依赖闸门是硬闸。** DSH **0.1.7-alpha.1** 起客户端设置服务换成 `configForms`，`settingsScope` **不再存在**（不是弃用、没有兼容层；0.1.6-alpha.2 还有，0.1.7-alpha.1 起包内已无此符号）。插件 `inject` 里仍声明它，于是 fiber 永远停在 `PENDING`——**不是某个功能坏掉，是整个客户端插件不激活**，因此「重新登录」「重装插件」一概无效。修法与 workbuddy 一致：`inject` 收窄为两条线都有的 `['slots', 'locale']`，设置面改由 `ctx.get()` **按能力软探测**（属性访问会抛 `cannot get property X without inject`，`?.` 挡不住；`ctx.get` 对缺失服务返回 `undefined`）。
  - **0.1.7 上另有三处断裂，issue 只报了第一处。** 逐项对照 workbuddy 的实测（该仓库已用同一套适配跑通 0.1.7）：

    | # | 位置 | 0.1.5 | 0.1.7 |
    |---|---|---|---|
    | 1 | 客户端设置服务 | `settingsScope` | `configForms` |
    | 2 | 客户端槽位名 | `settings.plugin.item` | `plugins.bundle.config` / `plugins.row.config` |
    | 3 | 宿主端注册 | `installSection()` | `configure({auto}, owner)` |
    | 4 | schema 可写声明 | 无需 | 必须标 `volatile()` |
    | 5 | primitives 图标名 | `…Outline14` | `…OutlineRegular` |

  - **第 2 条（槽位名）最容易被漏掉**：两条线声明的槽位集合**互不相交**（0.1.5 只有 `settings.plugin.item`；0.1.7 只有 `plugins.*`）。就算设置服务改对了，槽位名不改卡片依然渲染不出来。现在三个槽位**各自独立 try/catch** 逐个注册——一条线上不存在的槽位不能把另一条线的注册一起带走。
  - **第 3 条（宿主端）在 0.1.7 上是静默失败**：`installSection` 被 `SettingsForms.configure()` 取代。由于该调用位于嵌套的 `ctx.inject` 回调内，抛出的 `installSection is not a function` 落在**那个子 fiber** 上——外层插件照常加载、两个 provider 照常注册，**但 `trae` 设置命名空间从未注册**，表现为卡片设置区无声消失。现在按能力探测：有 `configure` 走 `configure`，否则回落 `installSection`。
  - **第 4 条（易失声明）**：0.1.7 的 settings 写入门要求插件 schema 把可写字段标为 volatile，否则**写入被直接拒绝**（`Plugin entry "trae" has no volatile fields`），而 `scope.set()` 却正常 resolve——用户会看到开关翻过去又静默复原。新增 `asVolatile()`：运行时探测 `schema.volatile()`，**有则调用、无则退化为 identity no-op**（`volatile()` 自 schemastery 3.18.3 起才有，0.1.5 线锁在 3.18.2）。**故意不手写 `meta.volatile = true`**——那会绕过 schemastery 自身的 `validateVolatileSchema` 校验，产出一个它自己都不认的 schema。
  - **0.1.7 以「活引用」交付配置值。** 该线把 volatile 字段以 `{get(): T}` 形式交给消费方；不解包则 `config.regions`、`value.accounts[region]`、`config.authFile` 静默变成对象或 `undefined`，表现为「设置明明写了却读不到」。更隐蔽的是**展开一个活引用得到的是 `{get: <function>}` 而不是值**——卡片「写一个区域、保留另一个」的合并会因此**丢掉兄弟区域并把函数泄进设置文档**。新增 `unwrapVolatile()` / `unwrapVolatileDeep()` 并在所有读取与合并路径上解包，同时监听 `loader/volatile-update` 在每次写入后重读选择。
  - **第 5 条（图标）会让整个客户端包挂掉**：两条线 primitives 的图标名不重叠（`IconChevronDownOutline14` vs `IconChevronDownOutlineRegular`），**没有任何一个静态 import 能同时服务两边**——静态导入 0.1.5 的名字会让 0.1.7 上的客户端包解析失败，整个卡片随之消失。折叠箭头改为**纯 CSS caret**（`border` + `rotate`），与版本无关。
  - **设置写入改为「写入后回读校验」**：`set()` 的 promise resolve **不代表值已落盘**（0.1.7 上被拒绝的写入会重新加载 Host 状态然后正常返回，0.1.5 上则可能被文件占用丢弃）。四处写入（账号选择、账号重扫、区域开关、模型目录）统一走 `writeSettingsField()`：写入后回读，未落盘即抛错并在卡片上明确显示，而不是「点了没反应」。0.1.7 的 `set()` 还会返回显式布尔值，`false` 同样按拒绝处理。
  - **卡片的 `view` 属性**：0.1.7 的插件管理器通过 owner props 向每个配置条目索取两种视图（`summary` 一句话简介 / `page` 带保存控件的完整表单）。卡片接受该属性并在 `page` 下默认展开——否则在 0.1.7 的插件页里卡片会是折叠的一行。
  - **开发环境的 schemastery 从 3.18.2 提到 3.18.4**（`pnpm-workspace.yaml` 的 override，与 `devDependencies` 对齐）。此前 dev 树锁在 3.18.2，那里没有 `volatile()`，`asVolatile()` 退化为 no-op——**于是 volatile 真正生效的那条路径（每个 0.1.7 用户都会走的那条）在本地从未被执行过**，这类缺陷可以同时躲过评审与 CI。这与 workbuddy 记录的教训同源。

### Tests

测试总数 282 → 310。

- **新增 `tests/client-activation.spec.tsx`（3 例，本次最关键的一组）**：用真实的 cordis `Context` **启动真实的客户端入口模块**，分别对 0.1.7 形态（有 `configForms`、**无** `settingsScope`）、0.1.5 形态（有 `settingsScope`、无 `configForms`）、以及**两者都没有**的形态断言 fiber 到达 `ACTIVE`、槽位注册齐全、scope 取自正确的服务。之所以能直接导入真实入口，是因为它运行期只依赖 React 与本地文件，所有 DSH 包都是**类型导入**、构建时即被擦除。
  - 此前 `client-fallback.spec.ts` 抓不到这个缺陷：它**手工镜像**入口函数体，因此验证的是「思路」而**从不执行真实的 `inject` 数组**——而恰恰是那个数组让 fiber 卡在 PENDING。
  - **变异验证**：把 `inject` 改回 `['slots','locale','settingsScope']`，0.1.7 与「无设置面」两例立即变红（fiber 停在 0/1，永远到不了 `ACTIVE`），0.1.5 那例仍绿——精确复现了 issue 报的现象。
- **新增 `tests/dsh-017-compat.spec.ts`（13 例）**：活引用的单层/深层解包、数组与嵌套、**不就地改写调用方对象**；`regionEnabledOf` / `regionStateOf` / `regionEnabled` 穿透活引用读值；合并时**保留兄弟区域且不泄露函数**；`asVolatile()` 的两条分支按运行时能力确定性断言；以及**宿主端 `configure()` 优先于 `installSection()`**（用一个只有 `configure` 的真 Service 装配，断言走的是 `configure({auto:true})` 且没有 `installSection` 报错）。
  - **变异验证**：把 `configure` 探测改回无保护裸调 `installSection` → 1 条立即变红；把 `nextRegionSlots` 的深解包去掉 → 1 条立即变红。
- `client-fallback.spec.ts` 的镜像同步更新，并补 2 例：**两条线都提供时 `configForms` 优先**（0.1.7 的写入闸门只认它），以及 **`configForms` 缺席时回落 `settingsScope.bind()`**。
- **`card-region-switch.spec.tsx` 新增 8 例**（渲染真组件、点真按钮）：穿透活引用读区域开关；合并时**保留兄弟区域且不泄露函数**；Host 明确拒绝（`set()` 返回 `false`）与**「接受了但没落盘」**（`set()` 返回 `true` 而文档未变）两种失败都必须显式报错；0.1.5 的 `void` 返回视为成功；`view: 'page'` 时默认展开、无 `view` 时默认折叠；无设置面时渲染为只读。
  - **变异验证**：去掉 `regionsMapOf` 的解包 → 1 条失败；去掉 `view` 判断 → 1 条失败；去掉 `false` 判断 → 0 条失败（回读校验兜住了，说明两层防护确实互补）；去掉回读校验 → 1 条失败；**两层都去掉 → 1 条失败**。
  - 顺带移除了该文件对 `dsh-client-ui-primitives` 的整包 `vi.mock`：图标已改纯 CSS，不再需要这个桩。

**双版本验证**：同一份代码在 schemastery **3.18.4**（volatile 生效）与 **3.18.2**（no-op 分支）下**均为 310 通过**。

## 2.1.0 (2026-09-24)

### Features

- **新增「每日签到领取」**（对齐 `dsh-connect-workbuddy` 的签到能力）：
  - **交互**：国内版卡片在积分面板下方多一行签到：显示每日奖励（基础 + 额外，本机实测 `150 + 50`）与一个「立即领取」按钮；领取中显示「领取中…」，当日已领取显示「今日已领取」并禁用。国际版没有签到活动，因此**不显示该行**。
  - **这是插件里唯一的写操作**，也是唯一会改变账号状态的调用（`POST /trae/api/v2/ug/checkin_credits/claim`）；其余查询全部只读。README 顶部与特性列表都按此措辞改写，不再把整个用量面板称为「只读」。
  - **根因级发现：缺 `x-device-id` 会被静默拒绝**。同一份 Authorization，只加这一个头，结果从「HTTP 200 + 业务码 `9004`（The submitted order parameters are incorrect）」变成「`code: 0`，奖励到账」——**HTTP 状态始终是 200**，只看状态码会把它误判为成功。设备号取自本机 `iCubeAuthInfo://icube-dc:<id>`，即 `identity.ts` 里聊天通道同源的那个 `deviceId`（官方客户端在 `main.js` 的 `fb(headers)` 里给每个 ug 请求都补上它）。`deviceId` 由 `index.ts` 惰性注入；读不到时降级为不发该头——**只影响领取，不影响状态查询**（状态接口两种情况下都正常返回）。
  - **领取前的守卫比上游更强**：路由 `POST /plugins/dsh-connect-trae/checkin` 仅接受 POST、仅接受回环来源、仅服务 `cn` 区域，并且**先读状态**——已领取（`checked_in` 或 `did_checked_in` 任一为真）就直接返回 `alreadyCheckedIn` 且**根本不发领取请求**；活动关闭答 409。国际版直接答 404 并说明原因，而不是把上游的 HTML 404 当成网络故障抛给用户。
  - **已实测上游按北京自然日幂等**：重复领取仍回 `code: 0`，而权益总额（`total=1600, consumed=390.8`）逐字节不变，**不会重复发放**。插件仍然自行守卫——「不会重复发放」是上游的行为，不是插件可以依赖的保证。
  - **业务拒绝不当成故障**：`claimed: false` + 原始业务码与 message 原样回给卡片并显示出来，而不是包成 500。否则用户只会看到「领取失败」，而丢掉唯一能解释原因的 `9004`。
  - **对齐官方客户端的状态判定**：`checked_in` 与 `did_checked_in` 是两个独立字段，官方在「今日已领取」判定上也参考后者，插件据此保持按钮禁用。~~插件在卡片与路由两侧都按同一规则判定~~ —— **注：这里的口径在 2.3.1 被修正**。当时把两者一并当作「今日已领取」是**错的**：`did_checked_in` 实际是**设备**口径（`x-device-id`），不是账号口径，切换账号后会谎报「已领取」。以 2.3.1 为准；`extra_credits` 的展示（避免把当天实际到账的 200 说成 150）保持不变。
  - 卡片新增 8 条真实点击测试（`tests/card-checkin.spec.tsx`，渲染**真组件**、`fireEvent.click` 真按钮、断言真发出去的请求），`usage.spec.ts` 补 6 条、`web-status.spec.ts` 补 7 条，共 21 条新测试（全仓 261 → 282）。做过**变异验证**：去掉路由的 `did_checked_in` 守卫 → 2 条失败；去掉卡片的同款判定 → 1 条失败；把卡片的 `POST` 改成 `GET` → 1 条失败；删掉「已领取则不发请求」的守卫 → 2 条失败。（其中针对 `did_checked_in` 的两条断言在 2.3.1 按其真实语义重写。）
  - 取证与接口契约：`docs/USAGE_API_RESEARCH.md` 新增「每日签到领取」一节（含决定性请求头对照表、幂等性实测表、区域限制与官方字段语义）。

## 2.0.6 (2026-09-22)

### Features

- **新增「可单独关闭任一版本的供应商」**（issue #11：用户问「能禁用国际版或国内版吗，有没有配置的地方」——「比如说我根本用不到国际版」）：
  - **此前确实无解，而且最容易被误用的那条路走不通**：`edition` 配置只收窄**凭据扫描范围**（找账号用），不参与 provider 注册；`src/index.ts` 的注册循环对 `REGION_KEYS = ['cn','ai']` 是无条件注册的，所以设 `edition: "cn"` 之后 `trae-global` 依旧出现在模型选择器里。卸载国际版 App 同理——无账号时该区域回落到**插件内置的兜底目录**（Gemini / GPT / MiniMax / Kimi 共 7 条），这些模型一个都调不通，却和可用模型并排显示（这正是 issue #8 的成因）。DSH 侧也没有「停用某供应商」的入口。
  - **交互**：设置卡片两个 tab 各带一个勾选，**默认都勾选**（老用户零感知）；取消勾选即关闭该供应商，重新勾选即恢复。
  - **关闭是「真撤掉」，不是「藏 tab」**：抽掉 adapter 路由（`AdapterRegistrationHandle.replace([])`）——这是让模型**从 DSH 模型选择器消失**的那一步；同时抽掉供应商目录条目（`DirectoryRegistrationHandle.replace([])`），否则「设置 → 模型」仍会列出它。DSH 的类型契约明确允许持零路由而保持注册（"An empty array is legal here ... unlike an empty initial registration"），因此实现是**先正常注册、再 `replace([])`**，两步在同一同步段内完成，无可观测的路由空窗，且开关**立即生效、无需重启**。
  - **顺带消掉一个失败面**：关闭的区域连启动时的模型目录拉取都跳过，不再发任何 Remote/SOLO 请求——「没装国际版每次启动报一次错」那类噪音一并消失。
  - **状态不丢**：开关写入只改目标槽位的 `enabled` 一个字段，该区域的目录 / 勾选 / 图片开关 / 上下文预算与另一区域的整个槽位原样带过，所以「关掉 → 再打开」能完整恢复。配套地在卡片保存模型目录时**回写 `enabled`**——那次写入会替换整个槽位，漏掉它就会「保存一次模型列表 = 悄悄重新打开已关闭的供应商」。
  - **已知代价（明确提示而非静默失败）**：若某会话此前选中了被关闭供应商的模型，路由撤掉后再调用会报 `NO_ADAPTER`；这是「彻底移除」的必然结果，卡片在该 tab 上给出明确文案说明设置均已保留、勾选即可恢复。
  - **两侧读同一条规则**：Host 的 `regionEnabled()` 与卡片的 `regionEnabledOf()` 共用「仅显式 `false` 关闭」的判定，回归测试用 8 种正常/畸形形状交叉比对二者，锁定永不分歧；卡片另读 Host 随文档下发的 `enabled`（signed-in / signed-out 两个分支都带），因为**未登录的区域恰恰是用户最想关掉的那一个**。
  - **修复开发期发现的「勾选点了没反应」**：卡片把**整个 settings 段**传给了只接受 **`regions` 子对象**的判定函数，于是它去查 `section['cn']`（不存在）并**永远返回 `true`**——复选框恒定显示为勾选、点击看起来毫无变化；而**写入其实已经成功**（设置里确实落下了 `enabled: false`），Host 侧路由也确实撤掉了，问题只在卡片的读取。修复方式不是「把参数改对」了事，而是让 `regionsMapOf()` 统一收口、**同时接受整段与子对象两种入参**，使传错一半在结构上不再可能静默返回 `true`；并补 2 条回归测试覆盖「整段入参」与「返回值必须是 `regions` 子对象」（把拆包逻辑改回原样，这 2 条立刻失败，已实测）。
  - **补齐「真实点击」测试，堵住让该 bug 溜过的结构性缺口**：此前 `vitest.config.ts` 只收 `tests/**/*.spec.ts` 且 `environment: 'node'`，**根本无法渲染 React 组件**——仓库里唯一的客户端测试还是自己标注了 DRIFT WARNING 的「手工镜像副本」，不是产品代码，所以「点一下复选框」从来没有被自动化验证过（这正是 bug 能发布出去的原因）。现在 `tests/card-region-switch.spec.tsx` 在 jsdom 里渲染**真组件**、`fireEvent.click` 真实 `<input type="checkbox">`，断言 settings 落值与勾选态翻转，8 条用例覆盖空配置/已关闭/点击写入/重新启用保留选择/点第二个框/不切 tab/关闭态文案/不可写禁用。**变异验证**：把拆包逻辑改回出 bug 的样子，4 条立刻失败（含「存了 false 却显示已勾选」这一条，与用户症状一致）。配套：放开 `.spec.tsx`、`tsconfig` 分派、新增 `jsdom` / `@testing-library/react` / `@testing-library/dom` / `react-dom@18` 四个 devDependencies；`dsh-client-ui-primitives` 因带浏览器专用 CSS modules 在测试中整体 mock（产品依赖契约不变）。
  - 新增 10 条回归测试（区域开关判定与两侧一致性、整段/子对象双入参、开关往返不丢状态、关闭后 `listProviders()` 与目录条目同步消失且不影响另一侧、**模型选择器分组也消失**、重启后仍生效、两个都关仍可恢复、旧配置两边都开、`enabled` 在两种文档分支都下发）。开发中做过**变异验证**：把「抽掉路由」改成「照常注册」（即只隐藏 tab 的假实现），集成测试立刻失败；把目录 `replace` 改回按区域调用，4 条测试失败；把整段入参的拆包逻辑去掉，2 条测试失败——测试确实咬得住。
  - 取证与回复草稿：`docs/ISSUE11_DIAGNOSIS.md`、`docs/ISSUE11_REPLY_DRAFT.md`。

## 2.0.5 (2026-09-22)

### Fixes

- **修复「缓存统计一直是 0」**（issue #10：用户反馈「我测试了一下一直0缓存」，并猜测是接口原因或 Trae 本身不缓存）：
  - **根因在插件自己这一层**：Trae 上游**确实有前缀缓存、也确实在报**（实测逐字节相同的长 prompt 连发，第二次起 `cache_read_input_tokens` 从 0 升到 5248、9216），但插件解码 `token_usage` 事件时**只搬了 4 个计数器**（`prompt_tokens` / `completion_tokens` / `total_tokens` / `reasoning_tokens`），`cache_read_input_tokens` 与 `cache_creation_input_tokens` 被直接丢弃；`TraeStreamEvent.usage` 在**类型层就无法表达**这两个值，转发层自然也无从搬运。
  - **不是「放行」就够，必须做字段名映射**：`dsh-llm-pi-ai` 只在 `usage.cacheRead > 0` 时写入 `cacheReadTokens`，而 pi-ai 的 `parseChunkUsage` 只识别 `prompt_tokens_details.cached_tokens` / `prompt_cache_hit_tokens` / `cached_tokens` 三种拼写——Trae 的原生字段名不在其中，原样透传依然读不到。现在映射为规范的 `prompt_tokens_details.cached_tokens` / `.cache_write_tokens`。
  - **先确认了语义再动手**：pi-ai 会做 `input = prompt_tokens - cacheRead - cacheWrite`，该减法仅在「`prompt_tokens` 包含缓存量」（OpenAI 口径）时成立。实测同一份 prompt 的 `prompt_tokens` 恒为 9224 而 `cache_read` 从 5248 涨到 9216，若为 Anthropic 的排除口径则同一输入的实际规模会在 14472 → 18440 之间跳变，不可能——据此确认 Trae 用包含口径。端到端复核账目守恒：`8 + 9216 + 0 = 9224`，与 `prompt_tokens` 完全相等，无重复扣减。
  - **`src/raw-chat.ts` 存在同一类缺口**（Raw Chat 通道将来启用时会踩同一个坑）：`RawChatDelta.usage` 补上缓存字段，并同时接受 OpenAI 嵌套拼写与 DeepSeek/Kimi 的顶层拼写。两个通道均保证「上游没报缓存时 wire 形状不变」，不产生空 `prompt_tokens_details`。
  - 新增 4 个回归测试，其中 bridge 用例直接以真机捕获的 `token_usage` 事件原文作为输入。
  - 取证与复现脚本：`docs/ISSUE10_DIAGNOSIS.md`、`scripts/probe-cache-convention.mjs`。
  - **说明**：修复只保证「上游报了缓存就如实上报」。新会话/新前缀的第一轮必然 `cache_read=0`（冷启动），第二轮起才有值；实测 Trae 当前只报读不报写（`cache_creation_input_tokens` 恒为 0）。

## 2.0.4 (2026-09-16)

### Fixes

- **修复「某个区域没有实时模型目录时，该区域的 provider 整个加载失败」**（issue #8：未安装国际版的用户看到 `Trae Global 加载失败：adapter returned invalid context metadata for provider "trae-global" model "gemini-3.1-pro"`）：
  - **根因**：两个区域的内置兜底目录里，每个模型都缺少 `contextWindow`。DSH 要求它必须是正整数（`INVALID_MODEL_CONTEXT`），而 `dsh-llm-pi-ai` 的回退链是 `entry.contextWindow → 已安装 catalog → request.defaultContextWindow`——本插件既没传 `defaultContextWindow`，兜底模型也不在已安装 catalog 里，三条全空，于是校验失败。
  - **失败粒度是 provider 级**：不是丢单个模型，而是**整个区域不可用**。触发场景包括未安装该区客户端、未登录、目录拉取失败（该端点有已知的间歇性 401）、以及首次安装尚未刷新过目录。因此这不是「没装国际版拖累国内版」，而是**两个区域各自独立地有这个缺陷**。
  - **修复**：(1) 兜底目录补上实测 `contextWindow`——国际版依据 2026-09-15 实测目录（`gemini-3.1-pro`/`gemini-3-flash-solo`/`minimax-m3`/`minimax-m2.7`/`kimi-k2.5` = 200000，`gpt-5.4`/`gpt-5.2` = 272000），国内版依据 SOLO 通道实测（200000）；(2) adapter 传 `defaultContextWindow` 作为最终防线，将来任何来源的条目不慎缺字段时降级为「一个保守尺寸的模型」而非「整区不可用」。
  - 新增不变量测试：**两个区域的兜底行都必须带正整数 `contextWindow`**。原先有一条测试断言「兜底条目没有 `contextWindow`」——它固化的正是这个 bug，已改正。

## 2.0.3 (2026-09-16)

### Fixes

- **修复内置兜底目录里存在「不可调用模型」的问题**——插件在首次实时刷新落地前会先提供一份内置兜底模型列表，且这份列表**故意不经过「死 config_name」过滤**（过滤依赖实时目录，会把兜底本身误删）。因此它的 id 必须在源头就是正确的 `llm_utils_chat` config_name，而它此前不是：
  - `auto` 不是任何 Trae 的 config_name，选中后会以 `4001` 失败——已移除。该条目会在「尚未刷新目录」时（未登录 / 网络抖动 / 卡片未刷新）被真正提供给用户，因此并非理论问题。
  - `DeepSeek-V4-Flash` / `DeepSeek-V4-Pro` 缺少 `-Official` 后缀，不是真实 wire id——已更正为 `DeepSeek-V4-Flash-Official` / `DeepSeek-V4-Pro-Official`（依据 2026-09-15 实测目录，`docs/DS41_CALLABILITY.md`）。
  - 新增回归测试锁定三条不变量：兜底 id 必须是真实 config_name（显式禁 `auto` 与裸名）、两个区域的兜底都不得出现 TraeCode 独占模型、`mergeTraeModelSources` 确实丢弃无 wire 匹配的目录行。

### Docs

- **README 新增「模型覆盖范围」一节（中英同步）**——说明插件提供的是 Trae SOLO 通道的模型，而 TraeCode 通道的 4 个模型（`deepseek-v4.1-flash`、`glm-5.3-flash`、`kimi-k2.8-preview`、`qwen3.8-flash`）尚未开放到 SOLO 通道，因此暂不支持，**需要等官方开放到 SOLO 后才能支持**；并区分了 `GLM-5.3`（支持）与 `glm-5.3-flash`（不支持）。
- 新增 TraeCode / agent-task 通道与 TraeCLI 的可行性取证（`docs/CODEC_CHANNEL_FEASIBILITY.md`、`docs/TRAECLI_FEASIBILITY.md`、`docs/TRAE_ECOSYSTEM_RESEARCH.md`）：四条路径逐一实测均不通，且阻塞原因互相独立（协议 / 配额 / 同机 / 登录态与 agent 归属），据此确认这批模型属上游授权边界而非插件可绕过的技术问题。

## 2.0.2 (2026-09-15)

### Fixes

- **修复「Trae 目录里有、插件列表里没有」的整类问题**（issue #7：GLM-5.3 缺失）——根因是**模型调用的 `function` 选错了**，不是目录读取有误：
  - Trae 把可调用目录**分散在多个 SOLO 模式 function 下**，且一个模型**只能通过列出它的那个 function 调用**。插件此前固定用 `solo_work_lite` 取目录与发请求，而 `glm-5.3` 只存在于 **`solo_work_remote`**：用前者调用会被上游拒绝（`4001 param is invalid`），用后者则正常流式返回（2026-09-15 受控实测，同一份请求体，仅 function 不同）。
  - **目录发现改为多 function 并集**：CN 依序请求 `solo_work_remote` → `solo_work_lite`，国际请求 `solo_agent` → `solo_work_remote` → `solo_work_lite`；同一个 config 由**先列出的 function 拥有**（顺序即优先级）。某个 function 失败不再影响其它 function 的目录。
  - **聊天请求按模型回放其来源 function**：每个模型随目录记下 `wireFunction`（并纳入设置 schema 持久化，重启后仍生效），调用时写回请求体——`glm-5.3` 因而会走 `solo_work_remote`。
  - 顺带确认：CN 的两个登录（Trae CN IDE 与 TRAE SOLO CN）在同一 function 下拿到**完全相同**的列表，因此该修复对两者一致生效；国际版覆盖最全的仍是 `solo_agent`。
  - 新增 4 个回归测试（多 function 并集、来源 function 标记、优先级归属、显式 function 覆盖默认值），230/230 全绿。
- **目录拉取失败时重试一次**——Trae 的目录端点存在间歇性 401/限流（实测同一凭证数秒前 200、随后 401）。启动时若恰好撞上，live 目录会拉取失败并**静默回退到上次保存的快照**，从而丢掉自那次保存以来的所有新模型（本版要放出的 glm-5.3 就在其中，实测复现）。现在合并骨架（remote 目录）失败会先重试一次（800ms 间隔）再降级。

## 2.0.1 (2026-09-15)

### Fixes

- **修复纯 CLI 环境（WSL2 等）下「账号已识别但模型目录拉不出来、聊天也全部失败」**（issue #5 后续反馈）——1.4.2 让凭据层认得了 `traecli` 的裸 JWT，但**身份层只认桌面版 `storage.json`**：只装 CLI 的机器上没有任何桌面安装，`x-machine-id` / `x-device-id` 的来源解析直接抛「Trae storage was not found」，而目录查询与聊天请求的构造都需要它，于是模型目录永远停在兜底列表、选中模型也无法对话。现在身份解析在「桌面安装全部不存在」时降级到 **CLI 家目录自身的持久化标识**：
  - `~/.trae-cn/argv.json` 的 `crash-reporter-id`（CLI 首次运行时写入的稳定 UUID）作为设备 ID；
  - `~/.trae-cn/builtin/ide_version.json` 的 `version` 作为 `x-app-version`；
  - 由设备 ID + 主机名 + 用户名做 SHA-256 得到 64 字符 `x-machine-id`（与官方客户端形态一致）。
  全部取自 CLI 自己写下的稳定值，**不是每次请求随机生成**（延续本项目既有红线）；有桌面安装时仍优先使用桌面 `machineid` / `telemetry.machineId`。文件存在但内容损坏时依旧暴露真实解析错误，不被降级掩盖。
- 修复 CI 在 ubuntu-latest 上的测试失败：`auth.spec.ts` 的 edition 收窄用例断言了候选数量为 1，而 Linux 会对每个 edition 并列探测多个目录拼写（`trae-solo` / `TRAE SOLO`），候选数为 2 —— 该多候选是 1.4.2 为 Linux 特意加的设计。测试改为断言收窄语义本身（候选数 > 0 且全部属于该 edition 的桌面安装），并已对 darwin / linux / win32 三平台逐一验证。

## 2.0.0 (2026-09-15)

### Breaking Changes

- **为什么是 2.0.0**：本版在「国际版支持」之上完成架构级变更——插件由「单 provider 单活区域」变为「双 provider 并行」，运行形态与外部可见契约均有变化，按语义化版本升主版本号：
  - **运行形态**：插件现在注册两个 provider 路由（`trae` + `trae-global`）并打开**两个**回环端口（原先各一个）。下游脚本若假定「只存在一个 trae provider」，需适配新增的 `trae-global`。
  - **设置 schema 扩展**：新增 `accounts.{cn,ai}` 每区域账号选择。旧的单 `accountId` 仍被读取并按其账号实际区域自动归位（软迁移，非硬破坏）；`regions` 分槽结构不变。
  - **CLI 不可见面**：卡片路由全部按 `?region=cn|ai` 参数化（未知区域 400）；这是 host↔卡片之间的私有契约，对用户透明。

### Features

- **🆕 国内版与国际版拆分为两个并行供应商，可同时使用**——此前一个 provider 一次只能活一个区域（选哪个账号整个 `trae` 就服务于哪个区域，切账号 = 翻转整个运行时目录）。现在两侧是两套完全独立的实例，**互不干扰**：

  - **双 provider 注册**：国内版保持 `trae`（老 id 不变，存量会话的默认模型与已保存选择全部继续有效），国际版新增 `trae-global`（displayName `Trae Global`）。**两边模型同时出现在 DSH 模型选择器里**——不同会话 / 子代理可以各选一边，互不干扰。
  - **每个区域一套完整运行时栈**：凭据 store、模型 catalog、wire 映射（display id/name → `llm_utils_chat` config_name）、Remote/SOLO 客户端、回环 shim、adapter 各一份。store 按凭据自带的区域声明过滤可见账号，两个区域的账号可同时在线。
  - **插件卡片 tab 化**：设置卡片顶部新增「国内版 / 国际版」tab 栏（带各自登录状态圆点）。每个 tab 有独立的账号选择、用量/订阅概览与模型管理；**切 tab 不丢另一侧未保存的草稿**（模型勾选 / 图片开关 / 上下文预算的草稿按区域隔离保存）。
  - **「减少刷新变化」**：一个 tab 里切账号、刷新模型、轮询用量，完全不触碰另一边的运行时目录——绑定另一边模型的进行中会话不受任何影响（单 provider 架构做不到这一点）。
  - **账号选择按区域独立**：配置新增 `accounts.{cn,ai}`，每个 tab 各选各的账号。旧的单 `accountId` 在启动时按其实际所属区域归位（另一区域保持「首个发现账号」的默认，绝不静默继承错区域的选中账号）。
  - **凭据刷新副本按区域分文件**：`$DSH_HOME/.trae-auth.cn.json` 与 `.trae-auth.ai.json`，双账号同时在线互不覆盖（此前单文件只存一个账号的刷新结果，后写者赢）；旧单文件 `.trae-auth.json` 作为迁移来源保留读取（只被其凭据所属的区域采纳），`logout` 清除全部。
  - **身份解析按区域收窄**：机器/设备 identity 的候选安装先按区域过滤，国内栈不会去读国际安装的 identity（反之亦然），避免跨安装取错 deviceId/machineId。
  - **Raw Chat 探测仅在国内栈**：探测模型 `qwen-3.7-plus` 仅国内可用，且该路径本就 `enabled: false`；国际栈固定报告 `disabled`，不再触碰 raw 端点。

- **国际版支持（国内与国际账号对等）**——沿用本版已完成的区域化工作，**零配置、零开关**：

  > **🆕 正式支持 Trae 国际版（www.trae.ai）**——国内版与国际版账号在本插件中获得完全对等的支持：

- **怎么用**：在插件卡片对应区域的 tab 里选账号（Trae / TRAE SOLO 国际版安装的登录即国际版；Trae CN / TRAE SOLO CN 即国内版）。区域判定完全跟随凭证自带的 `userRegion` 声明（`SG` → 国际，`CN` → 国内，host 后缀与 edition 标签兜底），无需任何手动设置。
- **国际账号可用的完整功能**（目录/网关/订阅状态均经 2026-09-15 实测取证，见 `docs/INTL_SG_EVIDENCE.md`）：
  - **模型接入**：聊天与目录请求自动走国际网关 `https://coresg-normal.trae.ai`；国际版 remote 目录（Gemini-3.1-Pro / Gemini-3-Flash / MiniMax-M3 / M2.7 / Kimi-K2.5 / GPT-5.4 / GPT-5.2）进入 DSH 模型选择器；CN 版解析器直通国际响应（`wireConfigName` 机制命中 `gemini-3.1-pro → custom_model_gemini`）。
  - **订阅状态**：国际账号无 Work 积分包（订阅制），卡片显示订阅/试用状态（`ide_user_pay_status`，官方 App 同款端点）。
  - **请求头零分叉**：CN 版整套请求头（`x-app-id`、identity 头、`Cloud-IDE-JWT`）被国际网关原样接受；`storage.json` 解密器四版通用。
- **目录与勾选按区域隔离（国内 / 国际各一套）**：`regions.cn` / `regions.ai` 两套独立槽位（目录、勾选、图片开关、上下文预算各一份），切换账号互不干扰；旧的扁平字段保留为**国内区域的迁移来源**（区域拆分前的配置一律来自国内端点），国际区域绝不继承。
- **凭证层**：四个桌面版安装（Trae CN / Trae / TRAE SOLO CN / TRAE SOLO）全部纳入账号扫描；国际 CLI（`~/.trae`）因默认 host 未验证暂不支持（给出可诊断错误而非静默误路由）。
- **refresh 契约按 edition 分叉**：TRAE SOLO 国际版走 `/trae/api/v3/oauth/ExchangeToken` + ClientID `en1oxy7wnw8j9n` + DeviceInfo（官方 App 日志直证）；其余三版维持 `/cloudide/api/v3/trae/oauth/ExchangeToken` + `ono9krqynydwx5`。
- **端到端实测（2026-09-15）**：SOLO 国际版有效凭证经本项目正式代码路径（`prepareSoloBody` + `buildTraeHeaders` + `REGION_GATEWAYS.ai.chat`）发最小 `solo_work_lite` 请求：`gpt-5.4` 走 `coresg-normal.trae.ai` 返回 HTTP 200 + 完整 SSE（`output("OK")` / `usage` / `done`），`SseDecoder` 原样可用。账号扫描实测：`edition: auto` 下四版安装共发现 5 个账号（含 2 个国际版，region 正确标 `ai`）。
- 测试：region 判定（userRegion 大小写不敏感/host 后缀/edition 三级兜底）、regionStateOf 迁移语义（扁平读作 cn、ai 绝不继承、显式槽优先）、fallback 目录区域隔离与实测快照、solo/remote/usage 的 ai 网关路由断言、refresh 四版契约断言、web-status 的 ai 分派与降级、nextRegionSlots 保存合并语义。220/220 全绿（含双 provider 注册、跨区域隔离、区域路由分派、区域化 store 与旧副本迁移）。

## 1.4.2 (2026-09-14)

> **版本号说明**：`v1.4.1` ~ `v1.4.4` 四个 git tag 曾推送到远端，但对应代码已整体回档到 `1.4.0`、
> 从未发布到 npm。发布前已删除这四个废弃 tag（备份见 `backup/abandoned-v1.4.1-v1.4.4` 分支
> 及 `abandoned-tags-v1.4.1-4.bundle`）。
>
> 本次实际使用 `1.4.2` 而非 `1.4.1`：`1.4.1` 在 npm 上处于 **staged 状态**
> （由一次未完成的发布预占，`npm view` 查不到该版本，但 `npm publish` 报
> `E409 Cannot publish over previously staged version`），该编号已无法复用。

### Fixes

- 修复 CLI 登录（`traecli`）不被识别、插件恒显「未登录」的问题（issue #5，WSL2 用户报告）。插件此前只认桌面版 Electron 的 `globalStorage/storage.json`（加密值 `iCubeAuthInfo://icube.cloudide`），而 `traecli` 把登录信息写在自己的家目录里、内容是**未加密的裸 JWT**（实测 macOS 上是 `~/.trae-cn/trae-jwt-token`）；纯 CLI 环境（WSL2 常见）根本没有 `storage.json`，因此永远解析不出账号。现在：
  - 凭据来源扩展为 `desktop` / `cli` 两类，`TraeStorageCandidate` 新增 `source` 字段；新增 `parseTraeCliToken()` 直接解析裸 JWT（取 `data.user_id` 与 `exp`），不走 AES 解密链路。CLI token 不含 host 声明，统一补 CN 主机 `https://api.trae.cn`，避免空字符串变成不可用的 base URL。
  - CLI 候选路径在 macOS / Windows / Linux 三平台都会探测（`~/.trae-cn/`、`~/.trae/`）。
  - Linux 桌面版目录名改为**多候选并列探测**（`trae-cn` 与 macOS 拼写 `Trae CN` 都试）。此前只认从 macOS 抄来的 `Trae CN`，而 Linux 上 Electron 应用通常用小写无空格目录名；该拼写从未在 Linux 真机验证过。多探测保证猜错也不会漏掉真实安装。
- 把 `readDesktopAll()` 里的静默 `catch { continue }` 改为记录失败原因，新增 `TraeCredentialStore.diagnose()`：返回探测过的每个路径及其失败类型（`missing` / `unreadable` / `invalid`）。未登录时卡片新增可折叠的「已检查的路径」列表。此前无论路径不存在、key 缺失还是加密头不支持，用户都只看到「未登录」三个字，无从自助定位——`docs/WINDOWS_TOKEN_PROBE.md` 整篇文档的存在本身就是这个可观测性缺口的补丁。诊断内容只含路径与固定原因文案（错误消息不回显输入），不携带任何 token 材料，并有专门测试守住这一点。

## 1.4.0 (2026-09-10)

### Changes

- 对齐 DSH 内核 `0.1.2-rc.1` → `0.1.5-rc.2`（桌面 `dsh-plugin-desktop` 2.0.9 所捆绑通道；`0.1.5-rc.1` 为 npm `latest`，`rc.2` 在 `next`）：
  - `ResolvedPiAiProviderProfile` 在 0.1.5 新增**必填**字段 `modelErrors`：`PiAiAdapter` 现在按模型查此表，命中即以 `INVALID_CONFIG` 拒绝请求；`piProvider` 同时由必填改为可选。本插件是手工构造 profile（不走内核目录解析，故该表不会被子系统填充），补 `modelErrors: new Map()` 表达「所服务的模型全部可用」这一事实。不补则本插件在 0.1.5 宿主上**无法通过类型检查**（`TS2741`）。
  - devDependencies 升级至 `@deepseek-ai/dsh-*@0.1.5-rc.2`，`@earendil-works/pi-ai` 由 `0.84.2` 升至 `^0.85.1`：`dsh-llm-pi-ai@0.1.5-rc.2` 要求 `pi-ai@^0.85.1`，版本不一致会在 `node_modules` 里留下两份互不兼容的 `pi-ai`，导致 `Provider<Api>` 结构不匹配的编译错误。
  - `peerDependencies` 的 `@deepseek-ai/dsh-*` 由 `>=0.1.2-0` 抬到 `>=0.1.5-0`（`modelErrors` 为编译期硬依赖，0.1.2 宿主无法满足），`@earendil-works/pi-ai` 抬到 `>=0.85.1`。仍按范围声明、不锁死补丁版本，与内核 `next` 通道继续前进保持一致。
  - 经核实本次不受文档列出的其余破坏项影响：未使用 `dsh-session` / `dsh-session-persistence` / `dsh-persona` / `dsh-system-prompt` / `dsh-message-feedback` / `dsh-subagent`；未读取 `DSH_SESSION_JSONL`、未调用已移除的 `locate()` / `readRaw()`；`AttachmentStore` 仅作类型引用，`IconChevronDownOutline14` 与客户端 `dsh.client.inject` 六个包在 0.1.5 均仍存在。会话格式 v3 与 persona 段改名对本插件不适用。

### Fixes

- 修复内置回退模型表被实时线路映射过滤、导致真实安装上模型几乎全部消失的问题：`FALLBACK_TRAE_MODELS` 是本插件自带的静态兜底表，其中每个 id 都**从未**由 Trae Remote 目录公布，因此永远不会出现在 `callableKeys` 里。此前 `configuredModels` / `derive` 把这张表也交给 `dropDeadModels` 过滤，只要实时目录只返回一部分模型（账号权限、版本或网络给出的子集），过滤就会把「这次没被提到的」回退模型一并删掉——本机实测在无凭据环境下只剩 `glm-5.2` / `kimi-k2.6` 两个模型可用。现在回退表不再参与线路过滤，并以 `wireResolved` 标志取代「`callableKeys` 非空」作为「线路目录已解析」的判据，避免空目录被误读为「没有模型可用」。新增回归测试覆盖该路径；该缺陷在本仓库 1.3.0 上本来就会失败（与内核升级无关），修复后 `pnpm run test` 首次达到 157/157 全绿（此前 154/156）。

## 1.3.0 (2026-09-08)

### Changes

- 模型名称内嵌积分倍率，与 Trae 自身模型菜单的显示格式一致（如 `GLM-5.2 · x0.79`）：DSH 模型选择器中由本插件注册的模型名在 Trae 公布 `consumption_rate` 时带上 `· x倍率` 后缀，倍率随目录刷新更新，未公布倍率的模型保持原名；模型 id 与内部目录仍用原始名称（不影响 wire 解析与已保存的选择）。插件设置卡片模型行的倍率同步改为 `· x0.79` 内联显示；`lastCatalog` 设置模式新增 `creditMultiplier` 字段声明，保证倍率跨重启持久化。

## 1.2.0 (2026-09-04)

### Changes

- 适配 DSH v0.1.2-rc.1 上游重构（`dsh-plugin-desktop` 2.0.5），同一份构建继续兼容 0.1.1 宿主：
  - `@deepseek-ai/dsh-settings` 在 0.1.2 的 npm 包中移除了 `settingsNamespace` / `installSettingsSection` 自由函数（桌面宿主内置兼容垫片，npm 安装没有；缺失导出会在 ESM 链接期直接报错）。设置接线改为双轨：从模块命名空间读取旧自由函数，存在则使用（0.1.1 宿主与带垫片的 0.1.2 桌面宿主），否则回退 `settings` 服务的 `installSection` 方法（无垫片的 0.1.2 npm 环境）；`TRAE_SETTINGS_NS` 改为字面量 `'trae'`。
  - `@deepseek-ai/dsh-client-runtime` 包在上游被拆分删除：客户端入口的 `ClientContext` 类型改从 `@deepseek-ai/cordis` 导入，`slots` / `settingsScope` / `locale` 服务类型分别通过 `dsh-client-ui-renderer/client`、`dsh-client-ui-settings/client`、`dsh-client-locale/client` 的类型增广获得；`package.json` 的 `dsh.client.inject` 相应把 `@deepseek-ai/dsh-client-runtime` 替换为 `@deepseek-ai/dsh-client-ui-renderer`（0.1.2 中 `slots` 服务的提供方，该包在 0.1.1 中同样存在）。
  - `llm.registerModelDiscovery` 的取消信号从 `request.signal` 移到回调第二个参数：发现回调改用 `(request, signal)` 签名并透传给 Trae 发现请求，修复 0.1.2 宿主下取消不再传播的问题；0.1.1 宿主回退读取 `request.signal`。
- devDependencies 升级至 `@deepseek-ai/dsh-*@0.1.2-rc.1`、`cordis@^4.0.2`、`schemastery@3.18.2`、`pi-ai@0.84.2`（新增 `dsh-client-ui-renderer`、`dsh-client-ui-settings`，移除已删除的 `dsh-client-runtime`），`pnpm run check` 现在直接面向 0.1.2 类型与运行时验证；`peerDependencies` 维持 `>=0.1.2-0 <0.2.0-0` 不变。

## 1.1.2 (2026-08-31)

### Fixes

- 对齐 DSH 宿主（`dsh-plugin-desktop`）实际提供的依赖版本，修正 `peerDependencies` 范围：`@deepseek-ai/dsh-*` 由 `^0.1.1-rc.2` 改为 `>=0.1.2-0 <0.2.0-0`（覆盖宿主 `0.1.2-alpha.1` 及 npm 预发布线），`@earendil-works/pi-ai` 由精确 `0.82.1` 放宽为 `>=0.82.1`（宿主为 `0.84.3`）。修复旧范围按 node-semver 预发布元组规则静默排除宿主版本、安装时报 `ERESOLVE` 的问题。

## 1.1.1 (2026-08-31)

### Fixes

- 修复身份解析在 Windows 等只安装部分 Trae 版本（如仅 SOLO）的机器上读取不存在的存储文件而抛 `ENOENT`、导致刷新与聊天请求全部失败的问题：现在按「第一个实际存在的 CN/SOLO 存储候选」解析 Trae identity，与凭据存储的跳过缺失语义保持一致。

## 1.1.0 (2026-08-30)

### Fixes

- 保持 `llm_utils_chat` / `solo_work_lite` 为模型调用主路径，继续保留 Trae 原生结构化 `tool_calls`，避免模型无法调用 DSH 本地 `read` / `write` / `bash` 工具。
- 删除只提取最终文本、无法返回 DSH `tool_calls` 的 `TraeSoloRemoteBridge` 及 Remote 会话调用逻辑；保留独立、只读的 `TraeSoloRemoteCatalogClient` 用于刷新完整模型能力目录，类型上不提供聊天方法，防止再次误接为模型调用主路径。
- 收紧 SOLO 请求为实证字段 allowlist，过滤会触发 `param is invalid` 的 OpenAI 可选字段；推理档位完成 DSH canonical → Trae wire 转换。
- 修复 `get_detail_param` 解析器字段名：上下文窗口改读 `model_detail_list[].prompt_max_tokens`（回退 `context_window_tokens.dev`）、最大输出改读 `model_detail_list[].max_tokens`。原代码读不存在的 `max_input_tokens` / `max_output_tokens`，导致每个模型的 contextWindow / maxTokens 恒为 undefined。
- 模型发现合并时剔除「Remote 目录有、但 `get_detail_param` 无对应 `config_name`」的不可调用模型（`Doubao-Seed-Code`、`glm-5.3` 均属此类，发往 `llm_utils_chat` 必返回 `4001 param is invalid`）；`FALLBACK_TRAE_MODELS` 移除已下线的 `Doubao-Seed-Code`。
- 账号选择改为严格绑定用户显式选择：删除启动时按通用积分自动挑选账号的逻辑，未选号时仅用第一个发现的账号；账号失效时不再静默切换到其他账号，而是报「未登录」让用户重新选择，避免账单落到用户未选择的账号上。

### Changes

- 模型管理体验与 `dsh-connect-workbuddy` 对齐：一个上游模型只对应一个 DSH 模型 id，移除运行时 `@1m` 变体，改用逐模型 `contextBudgets` 在 Trae 公布的默认 / Max 窗口之间选择。
- 未勾选任何模型时按完整目录提供模型，避免初次配置或旧设置迁移后 provider 目录为空；旧配置中的 `@1m` 行会被自动过滤。
- 模型卡片改为右侧上下文预算单选或固定窗口值，并统一显示多模态标记与原始推理档位 `low / high / xhigh`。
- 模型发现草稿补充与适配器目录一致的 `inputModalities`；当前 DSH 版本可能在核心规范化阶段丢弃该扩展字段，但正式 PiAiAdapter 模型元数据与图片请求链路保持完整。
- Trae SOLO 请求改为按已验证字段构造 `llm_utils_chat` envelope，过滤 OpenAI 可选参数以避免 `param is invalid`；同时将 DSH 推理档位映射为模型声明的 Trae wire value，并继续规范化 `developer` 为 `system`。
- 模型发现以 Remote `/models` 目录为骨架，用 `get_detail_param` 补充 `wireConfigName`（`llm_utils_chat` 真正接受的 `config_name`），按 `config_name == id` 优先、`display_name == name` 次之两级 join；join 不到 wire 行的 remote 模型（不可调用）会被剔除，修复 Seed-Code 等模型因展示名与 wire id 不一致导致的 `param is invalid`。

### Docs

- 更新 README 顶部插件卡片截图（账号选择、积分卡片与模型列表的当前界面）。
- 移除仓库内开发期的一次性探测脚本（`scripts/probe-*.mjs`、`scripts/inspect-raw-chat-log.mjs`）及其只读脚本内容断言测试，保持仓库与发布包聚焦产品代码；`lib/`、`tests/` 与 `node_modules/` 依旧不进入发布包。

## 1.0.1 (2026-08-31)

### Changes

- 将 Cordis 插件运行 ID 从 `llm-trae` 统一调整为 `dsh-connect-trae`，与 npm 包名保持一致。已有 1.0.0 本地安装升级后如保留旧配置条目，需移除旧的 `llm-trae` 实例，避免重复加载。

### Windows support

- `src/identity.ts` 现按平台读取 `product.json`：macOS 保持原路径，新增 Windows 路径 `<LOCALAPPDATA>\Programs\<AppName>\resources\app\product.json`（缺失时回退 `<home>\AppData\Local`），Windows 上 `appVersion` 不再恒为 `undefined`，会随请求头发送 `x-app-version` / `x-ide-version`。
- `src/identity.ts` 的 `osVersion` 在 Windows 上由 `win32 <release>` 规范化为 `Windows <release>`。
- `src/identity.ts` / `src/model-cache.ts` 路径推导参数化（`platform` / `home` / `env` 可选注入，默认取真实环境），便于跨平台测试；所有平台判断统一使用同一平台源，避免 `x-device-type` 与 `x-os-version` 自相矛盾。
- `src/model-cache.ts` 的 `state.vscdb` 路径按平台推导；该模块依赖 `sqlite3` 命令行，Windows 默认未安装，Raw Chat 探测会失败并安全回退（Raw Chat 默认关闭，不影响主流程），详见 README「Windows 说明」。
- 新增 Windows / Linux / `sg` / `solo-sg` 的 identity 测试用例；修复 `tests/identity.spec.ts` 中依赖测试机平台类型的断言（现显式注入平台，Windows 真机与 CI 均可通过）。

## 1.0.0 (2026-08-30)

### Features

- 首个稳定版本：将本机当前登录的 Trae 中国区模型接入 DSH，并通过安全 loopback shim 提供模型调用。
- 接入 `llm_utils_chat` 原生函数调用通道，将 Trae `function_call` 转换为 DSH 可执行的 OpenAI `tool_calls`，支持工具结果回传与连续 Agent 循环。
- 自动发现 Trae CN / TRAE SOLO CN 本地登录账号，支持刷新 Token 列表、选择账号，并优先使用具有通用积分的账号。
- 提供 DSH Connect Trae 插件卡片，分别展示 Work 积分与 DSH 可使用的通用积分，并支持模型目录刷新和启用选择。
- 支持 DeepSeek-V4-Flash 等 Trae 模型、只读用量接口及中英文界面。

### Fixes

- 凭据选择优先使用可供 `llm_utils_chat` 计费的通用积分账号；单个损坏、过期或已退出的本地凭据不会阻断其他账号。
- 规范化 DSH 的 `developer` 消息角色为 Trae 接受的 `system`，避免模型请求持续 400 重试。
- 正确处理 Trae 流式错误事件，配额错误不再被误报为 `EMPTY_RESPONSE`。

### Docs

- 发布元数据、双语 README、发布流程、第三方 Trae 相关项目声明与 npm 打包白名单均已补齐。
- 项目以 MIT 许可证发布，版权归属明确为 `Copyright (c) 2026 LaoDing`。

## 0.1.0-dev.1 (2026-08-28)

### Features

- **新版 SOLO 远程会话通道**：`TraeSoloRemoteClient` + `TraeSoloRemoteBridge`，把 `solo.trae.cn/api/remote/v1/chat_sessions` 的轮询结果转换为 OpenAI SSE，接入安全 loopback shim，成为第一可用上游路线。
- **本地模型目录**：`DeepSeek-V4-Flash` / `DeepSeek-V4-Pro` / `Doubao_1_6` / `kimi-k2.6` / `qwen-3.6-plus` / `glm-5.1` / `minimax-m2.7`。
- **只读用量概览**：`TraeUsageClient` 查询总可用额度、积分来源、每日签到与奖励活动（`web_user_ent_usage` / `checkin_credits/status` / `activity/info`），只读、不消耗积分。
- **插件设置卡片**（对齐 `dsh-subagent-default-model` 外部形象）：在 `settings.plugin.item` 注册折叠卡片（key `trae`），带 LD 品牌图标与 `dsm-plugin-card` 卡片外壳，展开后展示总可用/已消耗、各项积分进度条、每日签到与奖励活动；Host 侧通过 `webServer` 只读路由 `/plugins/dsh-connect-trae/usage` 提供脱敏数据。
- **SSE 扩展**：解析 `token_usage` 与 `tool_calls` 事件。
- **安全骨架**：随机 loopback 端口、进程内随机 secret、Host/Origin/Content-Type 校验、请求取消、body 上限。

### Docs

- 新增 `docs/SOLO_ROUTE_DECISION.md`、`docs/USAGE_API_RESEARCH.md`、`docs/HANDOFF.md`。
- README 中英双语双文件，对齐插件外部形象标准。
- 新增 `THIRD_PARTY_NOTICES.md` 第三方开源声明：只记录与 Trae 接入直接相关的架构/协议参考项目及其许可证与合规说明；README 增加对应章节，发布包 `files` 白名单纳入该文件。
