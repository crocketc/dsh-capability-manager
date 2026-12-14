# GLM-5.3-Flash 计价资料

> 核对日期：2026-11-30。本文记录官方公开资料及其对 DSH 价格目录的适用范围；套餐价格和活动会变化。

## 结论

- 可以把 GLM-5.3-Flash 加入价格目录，供标准 Z.AI API 接入按 token 估算：输入 `$0.15`、缓存输入 `$0.03`、输出 `$0.50`，单位均为每百万 tokens，币种 USD。[Z.AI 官方价格表](https://docs.z.ai/guides/overview/pricing)
- 截图显示计价模型为 `zai-coding-cn / glm-5.3-flash`。官方模型代码是 `glm-5.3-flash`；`zai-coding-cn` 是接入/服务商标识，不是另一个模型代码。[模型说明](https://docs.z.ai/guides/vlm/glm-5.3-flash)
- 不能把上述 API 单价用于 Coding Plan。官方 Coding Plan 按 credits/points 和额度扣减；模型按输入、缓存输入、输出分别乘积分倍率，再受峰谷时段和活动规则影响，没有可直接用于插件月度 token 单价的固定现金费率。[Coding Plan 使用规则](https://docs.z.ai/devpack/overview) [API Key 与端点说明](https://docs.z.ai/devpack/notice/api-key-management)
- 因而插件价格目录新增的是 `zai` 标准 API 的 GLM-5.3-Flash 规则。截图的 `zai-coding-cn` 仍应显示「暂无适用费率」，符合 [P0 月度费用规则](../p0.md#月度费用估算) 对订阅和 Token Plan 的处理。

## 官方价格与缓存字段

| 计费项 | 官方价格 | 目录处理 |
| --- | ---: | --- |
| 未缓存输入 | `$0.15 / 1M tokens` | `uncached: 0.15` |
| 缓存输入 | `$0.03 / 1M tokens` | `cacheRead: 0.03` |
| 输出 | `$0.50 / 1M tokens` | `output: 0.5` |
| 缓存存储 | 限时免费 | 未折算为每 token 的 `cacheWrite` 费率，保持未知 |

插件的月度费用预览按 P0 使用未命中缓存的输入单价，因此这个模型能用于标准 API 的能力注入费用估算。缓存存储价格是限时优惠，且计费口径不同于逐 token 的缓存写入费率，不应把它永久记为零。

## 接入类型区分

Z.AI 官方资料区分标准 API 与 Coding Plan：标准 API 通常使用 `https://api.z.ai/api/paas/v4`；Coding Plan 也有专用端点。对 2026-10-16 后创建的 key，key 类型决定标准 API 计费或 Coding Plan 扣额，切换端点不会改变 key 类型；一部分旧的 Compatible key 则需结合端点和账号状态判断。[API Key 与端点说明](https://docs.z.ai/devpack/notice/api-key-management) 价格目录按 `zai` 标准 API 记录 token 单价；能力管理页遇到 provider 名称包含 `coding` 时沿用现有排除规则，不引用这条 API 价格。

## 已写入项目的数据

- 价格目录增加 `zai/glm-5.3-flash@2026-11-30`，匹配 `glm-5.3-flash` 与 `z-ai/glm-5.3-flash`。
- 未缓存输入、缓存输入和输出分别采用官方单价；缓存写入及存储保留未知标记。
- 月度价格预览金额基于未缓存输入 `$0.15 / MTok`。如果 DSH 当前默认模型还是截图中的 `zai-coding-cn / glm-5.3-flash`，预览不会错误地套用此 API 价格。

