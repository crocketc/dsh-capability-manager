# 06: 让首请求会话选择器与 DSH 侧栏一致

**What to build:** 核对首请求的会话选择器与 DSH 侧栏展示同一组会话、标题和当前会话，并读取所选会话的真实首请求记录。

**Blocked by:** None (can start immediately).

**Status:** complete

- [x] 选项遵循侧栏可见性、归档状态、会话归属和标题规则；侧/子会话按侧栏规则解析到上级会话。
- [x] 默认选中与当前侧栏视图对应的会话，不用目录名或会话 ID 替代标题。
- [x] 切换选项后展示对应会话首请求；切换预算/实际视图不改变所选会话。

**验证记录：** npm test 31/31 通过，git diff --check 通过。另核对了 DSH 0.2.2-rc.5 发布包 @deepseek-ai/dsh-client-ui-slots、@deepseek-ai/dsh-client-ui-workspace 和 @deepseek-ai/dsh-client-store：实现可从 sidebar.workspaces 注册项读取并订阅 WorkspaceBrowser 使用的同一 live store，精确版本未发现结构不兼容。访问依赖 DSH 私有 slot 注册形态及 persist key，未来内部重构仍有兼容风险。
