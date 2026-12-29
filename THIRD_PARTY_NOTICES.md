# 第三方开源声明（Third-Party Notices）

> 本文件只记录与 Trae 接入直接相关的开源项目及其许可证，确保符合各上游项目的开源许可要求（署名保留、许可文本随分发携带等）。通用平台与构建依赖（`@deepseek-ai/*`、`react`、`typescript`、`tsdown`、`vitest` 等）的许可证随各自 npm 包自动携带，不属于本文档记录范围。若你对本文件的完整性有疑问或发现遗漏，请提交 issue 或 PR。

## 与 Trae 接入相关的参考项目

本项目在设计与实现过程中参考了以下与 Trae 接入直接相关的开源项目，主要用于**架构模式与上游协议研究**。其中 `dsh-trae-api` 与 `laojichao/trae-local-api` 仅作为协议调研线索；`trae2api-hub` 的 agent-v3 实现与 `magpie-community/opencode-trae-auth` 的 agent-v5 实现由本项目适配为 TypeScript，并按下方 MIT 许可保留版权与许可文本。除这些明确标注的适配部分外，本项目代码不构成对参考项目源码的再分发。

| 参考项目 | 仓库 | 参考内容 | 许可证 |
| --- | --- | --- | --- |
| `dsh-trae-api` | <https://github.com/Wang-JQ77/dsh-trae-api> | Trae 上游协议（认证、会话、模型目录）的参考与失败样本分析（见 `docs/ANALYSIS.md`、`docs/ANALYSIS_CONCLUSION.md`、`docs/SOLO_ROUTE_DECISION.md`） | MIT |
| `trae2api-hub` | <https://github.com/shuishuipingan/trae2api-hub> | CN agent-v3 `create_agent_task` 的公开协议实测记录（issue #35）与实现；`src/agent-v3.ts` 为其 TypeScript 适配/移植 | MIT |
| `magpie-community/plugins`（`@magpie-community/opencode-trae-auth`） | <https://github.com/magpie-community/plugins>（`packages/trae`） | Trae CN agent-v5 `POST /api/agent/v5/generate` 的请求体模板、加密请求头字段与 ToolSearch / DeferExecuteTool 内部续轮协议；`src/agent-v5.ts` 与 `src/agent-v5-template.ts` 为其 TypeScript 适配 | MIT |
| `laojichao/trae-local-api` | <https://github.com/laojichao/trae-local-api> | `dsh-trae-api` 的直接上游，仅作为 Trae 协议调研线索，本项目未复用其代码（见 `docs/SOLO_ROUTE_DECISION.md`） | 未声明（保留所有权利） |

## 合规说明

缓存字段兼容处理参考了 `rockswang/wild-work` 的字段归一化思路，由本项目独立实现；该处理不推断缺失计数，也不将缓存统计直接认定为实际扣费。

- `dsh-trae-api` 使用 **MIT** 宽松许可，与项目自身的 MIT 许可证兼容；`laojichao/trae-local-api` 未声明许可证（保留所有权利），本项目仅将其作为协议调研线索，未复制、修改或分发其代码。
- MIT 许可要求保留上游版权声明。`dsh-trae-api` 与 `laojichao/trae-local-api` 仅作为协议调研线索，未复制、修改或分发其代码；`trae2api-hub` 的 agent-v3 适配部分与 `magpie-community/opencode-trae-auth` 的 agent-v5 适配部分按下方 MIT 许可分发，版权与许可文本随包保留。
- 若后续引入新的与 Trae 接入相关的依赖或复用其他项目的代码，必须在引入时同步更新本文件，并遵守对应许可证的署名与声明要求。

## trae2api-hub MIT License

Copyright (c) 2026 Trae2API-Hub contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## magpie-community/plugins MIT License

Copyright (c) 2026 magpie-community contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
