# 03: 按单项 Schema 展示和管理 MCP 工具

**What to build:** 管理者能从运行时已发现的 MCP 工具目录逐项查看工具及所属服务，并为可挂载工具切换请求注入状态。

**Blocked by:**
- 01: 展示按预设筛选的 Agent 工具目录.
- 02: 让工具开关控制请求组装和执行.

**Status:** complete

- [x] 每项运行时 MCP Schema 独立显示工具名和服务名，清单随 DSH 工具注册表变化刷新。
- [x] MCP 清单不根据客户端配置文件或服务连接状态推断工具 Schema。
- [x] 可挂载 MCP 工具的 ON/OFF 同时控制实际请求声明和执行入口。
- [x] 受 Computer Use 会话门控、延迟暴露或按需工具组约束且无法满足开关契约的工具不作为可切换项。
- [x] 使用至少含两个 Schema 的隔离 MCP 夹具验证目录、刷新及各预设 ON/OFF；覆盖 stdio 注册/移除通知、PTC 与原生请求、门控和延迟 Schema。
