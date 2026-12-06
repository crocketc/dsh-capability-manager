# 04: 按预设范围管理技能和正文加载

**What to build:** 技能目录仅呈现当前 Agent 预设可发现并可注入的技能，开关同时控制请求目录和正文加载。

**Blocked by:** None (can start immediately).

**Status:** complete

- [x] 技能目录按当前预设能力范围过滤；极简预设列表为空、数量为 0，并显示不支持添加或注入技能的说明。
- [x] 开启技能出现在 `skill-catalog`，关闭技能不能通过 `skill` 工具或 `/技能名` 加载正文。
- [x] 支持技能的标准、PTC、创造预设分别验证目录与开关行为。
