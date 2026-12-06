# 01: 准确识别并分类工具来源

**What to build:** 能力管理用户可以在所选 Agent 预设的工具目录中看清每项 Agent 可调用工具由谁提供、属于哪类来源，以及当前是否可进入请求；来源证据不足时不会看到猜测结论。

**Blocked by:** None (can start immediately).

**Status:** in-progress (implementation merged; real-host capture validation pending)

- [x] 目录只包含目标预设范围内的 Agent 可调用工具，排除仅供 DSH 或插件内部使用的接口。
- [x] 来源类别区分 DSH 内置、MCP、其他插件和「其他来源」；提供者、类别、加载状态及当前请求可调用状态分别表达。
- [x] 仅从当前 profile 中已加载的插件包及 DSH 随附组件建立来源候选；包路径用于定位，工具声明或可信注册证据用于确认归属。
- [x] 覆盖工具在来源观察前已注册、观察后注册、动态卸载、间接声明、同名冲突及证据不足；无法可靠归属时保留「其他来源」。
- [x] 包已安装但未加载、或虽在包中声明但不属于目标 Agent 可调用范围的工具，不作为当前可调用目录项。
- [ ] 以 Connector 删除前的 40 项真实请求回归来源分类：6 项 DSH 内置、34 项插件、0 项 MCP、0 项其他来源。插件细分为 MCP Connector 25 项、`billion-context` 6 项、Skills Manager、Better Sidebar、Windows MCP 各 1 项。
- [ ] 在 Connector 删除后的当前双端请求中分类 Web 15 项和桌面 16 项；将桌面独有的 `load_workspace_dependencies` 归为 DSH 内置工具。
- [ ] 核查当前 82 项工具目录中每项的来源证据；不能确认的条目保留为来源未知，不影响实际请求工具集合。
- [x] 来源定位和分类不改变工具开关、请求声明或可执行集合。

> 决策文档保留了 Connector 删除前 40 项和删除后 Web 15/Desktop 16 项的历史捕获摘要；这些是基线证据，不是对 0.4.2 实现的真实宿主验收。仓库没有可重复回归用的 40 项逐项数据，完整 82 项目录逐项审计也未完成，因此相关验收项保持未完成。
