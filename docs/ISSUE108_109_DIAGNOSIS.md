# issue #108 / #109 诊断：`4001` 的两种成因，都不是「缺 v2 协议字段」

> 取证时间 2026-12-01，CN 账号，插件 4.19.5。
> 复现脚本：`node scripts/probe-issue108-109.mjs`（**零额度**，只读名册与 remote 目录）。

两个 issue 由同一作者在同一天提报，都是 `4001 config_name rejected`，但结论互相冲突：
#108 说 Seed-Code 换到 `chat_v3` 就好了，#109 说 qwen3.8-flash 换 `chat_v3` / `solo_agent`
仍然 4001。所以先把「同一个 `chat_v3`，一个说好用、一个说没用」这件事分开验证。

## 一、实测结果

### 1.1 wire 名册（`get_detail_param`，零额度）

| 通道 | 行数 |
|---|---|
| `solo_work_remote` | 56 |
| `solo_work_lite` | 45 |
| `solo_agent_remote` | 53 |
| `chat_v3` | 52 |
| `solo_coder` | 44 |

目标模型出现在哪些通道：

| config_name | 出现于 |
|---|---|
| `Doubao-Seed-Code` | `solo_agent_remote`、`chat_v3`、`solo_coder` |
| `Doubao_1_6` | 同上（同名列的另一个 config） |
| `qwen3.8-flash` | **一个都没有** |

### 1.2 实际调用（每行一次最小 `ping`，有额度消耗）

| 模型 | solo_agent_remote | chat_v3 | solo_coder | solo_work_lite |
|---|---|---|---|---|
| `Doubao-Seed-Code` | **OK** | **OK** | **OK** | — |
| `qwen3.8-flash` | 4001 | 4001 | — | 4001 |

**#108 被证伪**：Seed-Code 在当前版本下，插件默认走的 `solo_agent_remote` 本来就通，
根本不需要改 `chat_v3`。报告者看到的 4001 不是通道归属造成的（详见 1.4）。

**#109 的根因不是协议版本**：`qwen3.8-flash` 在所有通道都 4001，而它在**任何 wire 名册里
都不存在**——插件送出的 `config_name=qwen3.8-flash` 上游根本不认识。这是**名册 join-miss**。

### 1.3 v2 协议字段实验（证伪 #109 的假设）

对 `qwen3.8-flash` 试了 8 个变体，**全部 4001**：

| 变体 | 结果 |
|---|---|
| baseline（插件现状） | 4001 |
| `+ use_v2_process: true` | 4001 |
| `+ is_new_pe: true` | 4001 |
| `+ native_function_call: true` | 4001 |
| 三个一起（顶层） | 4001 |
| 三个一起（放进 `extra_info`） | 4001 |
| `+ chat_process_version: "v4"` | 4001 |
| 三个 + `chat_process_version` | 4001 |

报告者从 `state.vscdb` 读到的 `custom_config` 是**客户端自己的配置**，不等于
`llm_utils_chat` 接受的请求字段。把这些开关塞进请求体没有任何效果——因为失败发生在
更早的一步：`config_name` 校验就没过。

### 1.4 阳性对照（证明不是环境问题）

| 模型 | 通道 | 结果 |
|---|---|---|
| `qwen3.8-max` | `solo_work_remote` | OK |
| `qwen-3.7-plus` | `solo_work_remote` | OK |
| `qwen-3.5` | `solo_agent_remote` | OK |
| `qwen3.8-flash` | `solo_agent_remote` | 4001 |
| `Qwen3.8-Flash`（大小写变体） | `solo_agent_remote` | 4001 |

同一账号、同一时段、同一套 headers，`qwen3.8-max` 通而 `qwen3.8-flash` 不通，所以不是
凭据、不是网络、不是限流，就是这个名字上游不认。

## 二、结论

| issue | 主张 | 判定 |
|---|---|---|
| #108 | Seed-Code 被错误归到 `solo_agent_remote`，应改 `chat_v3` | **证伪**。`solo_agent_remote` 本来就能调通，`chat_v3` 也能，问题不在通道 |
| #109 | qwen3.8-flash 需要 v2 协议字段（`use_v2_process` 等） | **证伪**。8 个变体全 4001；真因是 `config_name` 不在任何 wire 名册里 |

**`qwen3.8-flash` 属于「IDE 有、SOLO 没有」那一批**（同 `glm-5.3-flash`、
`kimi-k2.8-preview`，见 `docs/CODEC_CHANNEL_FEASIBILITY.md`）。它只出现在 remote 目录里，
而 remote 目录的 `function` 字段描述的是**客户端**的分组，不代表 `llm_utils_chat` 能调。

## 三、建议

- **#108**：不改代码。请报告者提供 4.19.5 下的实际报错与操作路径，确认是否另有原因
  （可能是旧版本缓存、或走的不是 `solo_agent_remote`）。
- **#109**：不改代码。要真正支持 `qwen3.8-flash` 需要接入 IDE 的 `create_agent_task`
  通道（有状态会话协议，成本高，见 `CODEC_CHANNEL_FEASIBILITY.md`），不是加几个请求字段。
  建议在卡片上把它标为「当前通道不支持」，与另外两个模型一致。
