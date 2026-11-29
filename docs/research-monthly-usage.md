# Coding agent 月调用量与包月口径（研究中）

> 状态：研究笔记，供估算 DSH 首次请求注入能力的成本与用量口径；不是产品规格或验收决定。数据口径、产品套餐和价格会变化，引用来源核对日期：2026-11-29。

## 可用证据

- Requesty 对其网关在 2026 年 4 月观测到的编码 Agent 用户统计：Claude Code 平均每用户每月 1,549 次 API calls，Roo Code 437 次，Cline 214 次。论文称 Claude Code 约为每日 50 次；它是供应商网关样本，并非全体用户或 DSH 基准。[论文 §5.1](https://www.requesty.ai/papers/coding-agents/The-Coding-Agent-Economy.pdf)
- FreeInference 论文分析 3.7 个月的生产流量，包含约 1.2 万个会话、13 种 harness；样本明确排除单次 API 流量和 benchmark replay。§4.1 报告每会话 LLM steps 中位数为 42、工具 steps 中位数为 36、用户 steps 中位数为 4。它刻画的是会话内部迭代，不能直接乘成月请求量；这里的 LLM step 近似一次模型请求。[论文 §4.1、数据集说明](https://data.agentic-system.org/pdf/paper/from-requests-to-sessions.pdf)
- 包月额度的产品口径差异明显。阿里云百炼 Coding Plan Pro 文档列出 ¥200/月、每 5 小时 6,000 次、每周 45,000 次、每月 90,000 次上限；额度按“模型调用次数”消耗，页面给出的简单提问约 5–10 次、复杂任务约 10–30+ 次，且受任务难度、上下文和工具影响。[套餐文档](https://help.aliyun.com/zh/model-studio/coding-plan) 这说明一次用户提问并不等于一次模型调用。套餐口径不应与原始 API request 或用户回合混为一谈。
- GitHub Copilot Pro 当前官方计划页列出每月 1,000 base credits，并另有 500 flex credits（合计最高 1,500 credits），而非固定 API 调用次数；credits 会受所选模型/使用规则影响，不能当作 1,500 个模型请求。[计划页](https://docs.github.com/en/copilot/get-started/plans)
- Claude 付费计划按滚动 5 小时 session limit 和 weekly limit 管理用量；官方说明用量受对话长度与复杂度、功能、模型和 effort 等影响，并未给出可直接折算的固定月请求数。[Claude 使用限制说明](https://support.claude.com/en/articles/11647753-how-do-usage-and-length-limits-work)
- DeepSeek API 按 token 计费，适合将请求量与上下文规模分开估算。当前官方页列出 Flash 输入未缓存 ¥1/¥2 每百万 tokens（空闲/高峰）、输出 ¥4/¥8；Pro 输入未缓存 ¥4.5/¥9、输出 ¥13.5/¥27。缓存命中输入另有更低单价，时段和价格规则见官方页。[模型与价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)

## 对 DSH 费用情景的估算启发

1. 月调用量只能作使用强度参照：Requesty 样本中，Cline、Roo Code、Claude Code 分别观测到 214、437、1,549 次 API calls/用户/月。这些是不同产品各自的样本均值，不能视为 DSH 的低、中、高活跃档，也不能宣称为普遍基线或包月套餐额度。
2. 用量单位应拆开记录：用户发起的任务/回合、Agent 的 LLM 请求（steps/API calls）、工具调用、以及套餐 credits。FreeInference 的 4 个用户 steps 对应中位 42 个 LLM steps，直观说明混用这些单位会产生数量级误差。
3. [P0 费用情景](p0.md#月度费用估算)固定按每月 1,500 次模型请求折算，假设同一能力注入差值在每次请求中都出现。实际注入观测仍以新会话首请求为范围。月度金额取决于选用的模型、输入费率和缓存情景。
4. 示例中每次请求少注入 3,000 个输入 token，1,500 次请求累计少注入 450 万 token。使用 DeepSeek 官价作为例子，按未命中缓存输入费率，Flash 约少 ¥4.50–¥9.00，V4 Pro 约少 ¥20.25–¥40.50，区间端点对应空闲和高峰时段。[模型与价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)

## 未覆盖与后续核验

公开样本和官方套餐示例可作为理解调用量级的参照。DSH 用户的实际月度调用分布待有数据后验证，产品中的 1,500 次为固定估算情景。


