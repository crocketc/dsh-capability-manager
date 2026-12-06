# 03: 让 PTC 预算匹配实际 SDK 声明

**What to build:** 能力管理用户在 PTC 模式下看到的首请求预算，与该请求实际注入的 SDK 底层工具声明一致，并能单独识别固定的 `run_code` 入口。

**Blocked by:**
- 01: 准确识别并分类工具来源.
- 02: 让原生模式预算匹配真实请求.

**Status:** in-progress (implementation committed; real-host Web/Desktop PTC capture pending)

- [x] PTC 工具数量按实际注入的 SDK 底层声明统计，并逐项与同条件请求的 SDK 内容核对。
- [x] 固定 `run_code` 入口单独计数；SDK 底层工具关闭后不再计入其声明或可执行绑定。
- [x] SDK 共享声明计入 Agent 能力小计一次；每项工具的 token 归因不导致 SDK 总量重复累加。
- [x] PTC 下 `tool_list`、`tool_find` 仅在目标 Agent 预设满足对应暴露条件时计入；出现时仍按工具管理插件来源分类。
- [x] 相同隔离 rc.5 Agent/profile/工作区/模型/预设条件下，预算工具集合与同一请求的 SDK 底层声明及 `run_code` 入口相符；服务商报告输入量独立展示。
- [ ] 桌面与 Web 分别和各自的 PTC 请求对齐，不为让两端数量相同而删去真实宿主工具。

> 隔离 rc.5 Agent 夹具验证并逐项比较了前五项；真实 Web/Desktop profile 的 PTC 请求捕获仍未取得，最后一项保持未完成。
