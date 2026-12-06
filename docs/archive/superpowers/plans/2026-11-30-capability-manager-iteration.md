# Agent 能力管理迭代 Implementation Plan

> **For agentic workers:** Implement each task in this plan in order. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 实施能力来源、列表信息层级、刷新行为、预算布局及费用币种展示五项已确认迭代决策。

**Architecture:** 保持现有 DSH 插件接口和预算数据流。宿主适配层只根据 MCP 名称、内置工具规则及定义上显式来源归类；客户端刷新仍调用 `state`，携带草稿，并从返回快照更新展示和预算。

**Tech Stack:** DSH Cordis Web 插件、React-compatible `createElement`、原生 CSS、Node.js ES modules。

**Spec:** `docs/archive/superpowers/specs/2026-11-30-capability-manager-iteration-design.md`

## Global Constraints

- 不修改 DSH 源码或依赖其私有注册表/Fiber 内部结构。
- 工具注册插件 ID 在当前 DSH API 中不可准确获取；不能可靠识别的工具归入“其他来源”。
- 保留现有策略存储、开关、预算计量、费用公式及月度 1,500 次请求情景。
- 侧栏插件入口图标调整仍待确认，不纳入本轮。

## Review Focus

- MCP 工具名不含有效服务段或只有不完整 `mcp__` 前缀时，不应产生空来源；归类规则需保持可预测。
- 显式插件元数据字段缺失或为空时，应落入“其他来源”，而非生成空的插件来源标签。
- 刷新与切换/开关触发的延迟预算请求并发时，不得用旧快照覆盖新草稿或丢失未保存调整。
- 无适用费率时只显示状态文字；已定价金额必须以规则币种代码显示且不做汇率换算。
- PTC 类别增加或窄屏换行时，顶部明细卡需保持统计卡同高且不出现内部滚动条。

---

### Task 1: 统一工具来源归类与预算标签

**Files:**
- Modify: `src/host.js`
- Modify: `src/client.js`（分类名称及预算明细文案）
- Modify: `src/accounting.js`（预算明细分类文案）

**Interfaces:**
- `groupForDefinition(definition)` 继续返回 `builtin | mcp | plugin | unknown`。
- 来源标签由同一条工具定义推导；MCP 显示名称中的服务段，显式插件元数据显示提供者，其他来源使用“来源未知”。
- `budgetRows()` 的兜底分类文案使用“其他来源工具”，tab 使用“其他来源”。

- [x] **Step 1: 更新工具来源识别**

在 `src/host.js` 保留内置与 MCP 识别；为 MCP 名称解析服务段并校验非空；读取 `source.kind === 'plugin'`、可用插件标识或现有 `plugin` 字段作为显式插件来源；未知工具归类为 `unknown`，显示来源未知文案。

- [x] **Step 2: 更新预算与工具分类可见文案**

在 `src/client.js` 把所有用户可见的“未归因”改为“其他来源”或“其他来源工具”，保持预算 `unknown-tools` key 与 accounting 数据结构不变。

- [x] **Step 3: 静态检查归类调用路径**

检查预览预算与首请求记录仍共享 `groupForDefinition`/来源映射，确认 unknown bucket 只进入能力小计一次。

**Deliverable:** MCP、显式插件、内置和未知来源按决策一致归类，预算文案不再显示“未归因”。

### Task 2: 实施清单刷新与紧凑列表/费用展示

**Files:**
- Modify: `src/client.js`

**Interfaces:**
- Refresh 使用当前预设、工作区及 `draft` 调用现有 `state` action；状态接口无需新增。
- 列表条目保留现有 `name`, `description`, `source`, `tokens`, `enabled` 字段和开关行为。
- 费用 `pricing.currency` 作为数值旁的 ISO 币种代码；没有 `minimum`/`maximum` 时不渲染币种。

- [x] **Step 1: 重排头部和操作区**

将标题与预设/工作区选择器排入同一头部行，保持 30px 左右视觉间隔并允许窄屏换行；在保存按钮左侧添加紧凑刷新图标按钮、`aria-label` 和 tooltip。

- [x] **Step 2: 实现刷新状态与草稿保留**

增加刷新中的状态与短暂成功反馈；刷新调用 `state` 并传入当前选择及草稿，不重置 `draft`/`savedPolicy`；处理与 debounce 刷新请求的竞态，确保最新响应生效；刷新失败显示现有错误提示。

- [x] **Step 3: 将来源移到名称同行**

工具和技能清单移除行内重复类别标签；名称后按需渲染浅灰、小字号来源；没有来源时不渲染空元素；描述保留在下一行。类别 tab、token 和开关继续工作。

- [x] **Step 4: 调整上方统计和注入明细布局**

让整体统计内容决定 summary 高度，注入明细卡与其等高；明细条目按总数动态计算均衡两列和行数，以可用高度调节紧凑字号/行高；禁用明细卡内部滚动；Agent 能力小计字号与初始注入总量一致且加粗，保留总量分隔线。

- [x] **Step 5: 拆分金额和币种代码**

费用以当前本地化数字格式显示数值，正负号与精度沿用当前行为；数值后另行显示浅灰 `pricing.currency`。价格上下限共享币种；状态文案不显示币种。

- [x] **Step 6: 检查代码路径与差异**

检查刷新前后草稿和统计口径、无来源列表渲染、PTC 大类别数布局、无费率分支以及桌面/窄屏 CSS。不得运行或新增测试，除非用户另行要求。

**Deliverable:** 面板交互与视觉符合已确认原型，能力刷新不丢失未保存开关，费用币种明确。
