# DSH 工具来源与首请求统计研究

本轮核对本机安装的 DSH `0.2.2-rc.5` 及该版本随附包的 `lib/` 产物。用隔离 profile 和 mock 模型适配器分别跑了 Windows MCP direct、lazy 两组夹具，共捕获 22 个实际进入模型适配器的请求。夹具用 Windows MCP `0.2.18`，另对当前 Web profile 安装的 `0.2.19` 核对了注册源码。本轮未重新捕获当前 Web profile 的首请求。[隔离夹具](../integration/dsh-rc5-presets/fixture.mjs#L208)

## 插件能同时提供两类工具

`dsh-windows-mcp@0.2.19` 的 `lib/index.js:997`、`:1318` 直接注册 `windows_desktop`、`windows_mcp_doctor`。同一插件在 `cordis.patch.yml:47` 挂载 DSH 的 MCP 客户端，配置 `windows` 服务。DSH 客户端将服务工具命名为 `mcp__<serverName>__<rawName>`，调用同一套 `ctx.tools.register()`。因此入口和诊断工具归插件，桥接工具按 MCP 服务归类。若界面还需要显示哪个插件部署了桥接，可以记录为附加信息，每项声明仍只归属一次。已安装宿主证据见 `dsh-mcp-client/lib/index.js:441`、`:519` 和 `dsh-tools/lib/index.js:433`。

| 隔离场景 | 在模型侧观察到的 Windows 工具 |
| --- | --- |
| Direct 首请求 | 五个预设都出现插件工具 `windows_mcp_doctor` 和 MCP 工具 `mcp__windows__lookup`、`mcp__windows__search`。 |
| Lazy 首请求 | 五个预设都出现插件工具 `windows_desktop`、`windows_mcp_doctor`。Windows 服务工具尚未声明。 |
| 标准预设调用 `windows_desktop` 后 | 下一步组装同时出现两个插件入口和 `mcp__windows__search`。这一项核对到组装阶段。 |

夹具另设独立的 `fixture_docs` MCP 服务作为对照。DSH Tool Manager 按需组可用 `tool_find` 将成员 schema 放进工具结果，成员是否随后成为请求工具声明，要看后续请求的实际组装。工具结果的消息量和首请求工具声明量分别核算。[夹具断言](../integration/dsh-rc5-presets/fixture.mjs#L339) · [既有按需暴露决定](archive/0.4.0-decisions.md#L78)

## 预设如何组装

DSH 每一步按 Agent scope、模型及当前门控解析 `toolSet`，由生效 executor 生成工具描述。原生和 MCP 注册共享这条路径。预设、插件策略、可用服务、会话授权与延迟暴露可改变当步工具成员。安装包证据见 `dsh-agent-loop/lib/index.js:686`、`:881`、`:1030` 和 `dsh-tools/lib/index.js:418`、`:542`。

| 生效 executor | 夹具中对应的预设 | 统计依据 |
| --- | --- | --- |
| Native | 标准、极简、创造、本次自定义预设 | 请求 `tools[]` 中每项实际发送的 schema。 |
| PTC | PTC | 外层 `run_code` 单独核算。工具和 MCP 的来源数量均按实际系统提示 `TOOLS_SDK` 中声明的底层工具计算。 |

自定义预设遵循自身生效的 executor。该版本的具体投影见 `dsh-tool-executor-native/lib/index.js:12` 和 `dsh-tool-executor-ptc/lib/index.js:1813`、`:1829`。

## 建议如何落地

1. **由请求决定统计对象。** 实际记录以当次最终请求声明为准，预算以相同生效条件下的首请求组装为准。为实际请求在组装时保存当次定义的身份和来源证据，再与请求头中实际发送的 schema、系统提示中的 SDK 声明对齐。先用隔离适配器捕获确认关联点和最终请求形态。现有代码在 `assistant/message` 到达后重读注册表归类，MCP 刷新、同名工具切换或动态注册都可能让当时的定义身份与请求时不同。[当前捕获与落盘](../src/index.js#L127)
2. **用注册证据决定提供者。** 已确认由 DSH MCP bridge 注册的服务工具归到对应 MCP 服务。标准 `mcp__<server>__<tool>` 命名可用于缺少显式元数据且证据无冲突的情况。DSH 随附组件直接提供的工具归内置，独立插件直接注册的工具归插件。`mcp_connector_*` 归 Connector 插件，`list_mcp_resources` 归 DSH 内置。遇到同名时按当次 scope 中生效的定义核对，只有已进入请求且提供者仍无充分证据的工具落入统计中的「其他来源」。[0.4.2 来源分类决定](archive/0.4.2-decisions.md#L16)
3. **索引由能力管理插件保存。** 只读扫描实际运行的 DSH 发行包和 profile 中已加载的插件包。索引把工具名映射到候选提供包及注册证据，当次定义决定采用哪条。宿主索引按 DSH 构建复用，升级或产物变化时重建。插件索引按已加载包及其版本或文件变化失效。之前 Web 复核发现内置组件无法全部从 `listBundles()` 枚举，且当前扫描缓存仅保存在进程内。DSH 内置索引应直接覆盖随宿主发布的相关组件。[当前扫描与缓存](../src/tool-sources.js#L212)
4. **数量与 token 使用同一批声明。** Native 估实际 schema，PTC 估实际 SDK 中对应的片段，SDK 公共说明和 `run_code` 各核算一次。提供商返回的输入 token 是整份请求的用量，分类 token 继续标为估算。对同一份请求改善归因时，总工具数和采用原估算口径的总量应保持一致。[首请求计量](../src/accounting.js#L345) · [估算与提供商用量](../src/measurement.js#L174)

建议验收逐项比对「工具名、来源、提供者、请求呈现位置」，覆盖五个预设、Windows direct/lazy/关闭、同名工具和请求发出后注册变化。将 0.4.2 已人工核对的 40 项历史样本及当前 Web profile 的首请求作为回归对照，逐项说明余下的「其他来源」。本研究支持现已纳入 0.4.3 的待实施决定。[历史分类基线](archive/0.4.2-decisions.md#L5) · [0.4.3 工具来源决定](archive/0.4.3-decisions.md#首请求工具来源识别)
