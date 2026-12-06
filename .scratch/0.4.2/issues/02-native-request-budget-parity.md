# 02: 让原生模式预算匹配真实请求

**What to build:** 能力管理用户在原生模式下看到的首请求工具预算，与同一 Agent、宿主和会话条件下实际交给模型的工具清单逐项一致。

**Blocked by:** 01: 准确识别并分类工具来源.

**Status:** in-progress (implementation merged; Web/Desktop real-host capture pending)

- [x] 预算按目标 Agent 实际有效的请求工具集合计算，不把全局注册目录或预设可见全集当作已注入工具。
- [ ] 同宿主、profile、工作区、模型、预设和会话条件下，预算的工具名集合与实际首请求 `request/header` 完全相等，数量也相等。
- [x] 当前极简样本中不误计 `tool_list`、`tool_find`；有效普通按需组满足条件时计入 `tool_list`，MCP 按需模式满足条件时计入 `tool_find`。两者均归工具管理插件来源，不归 MCP 服务工具。
- [x] 预估无法确定会话授权、按需组状态或延迟暴露时，显示条件状态，不伪报确定数量；请求记录以实际请求为准。
- [ ] 回归 Connector 删除后的真实首请求：隔离 Web 15 项、桌面 16 项，差异仅为桌面随附的 `load_workspace_dependencies`；两端均无 Connector 工具和 MCP 服务工具。
- [x] 关闭的工具不出现在原生请求声明中，也不能执行；来源识别不改变既有开关效果。
- [x] 工具数量按实际工具名精确核对；token 仍按实际注入文本估算，并与服务商报告输入量分开。

> 决策文档记录了 Connector 删除后的 Web 15/Desktop 16 项历史请求捕获；隔离 rc.5 预设夹具也逐项比较了预算与同一 Agent 发给 mock LLM adapter 的请求集合。但尚未在 Web 和 Desktop 安装 0.4.2、保持相同条件，并把预算与实际 `request/header` 逐项比较，因此该验收项保持未完成。
