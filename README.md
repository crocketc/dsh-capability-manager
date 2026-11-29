# Agent能力管理

DeepSeek Harness Web 插件。按 Agent 预设管理新会话的初始工具与技能，从主侧栏打开「Agent能力管理」。

## 安装

已在 DSH 0.2.2-rc.5 上验证。将下面命令中的 `web` 改为目标 Web profile。

```powershell
dsh plugin --profile web add github:crocketc/dsh-capability-manager
dsh --profile web
```

打开面板，选择预设和预算工作区，调整开关并保存。在该预设下新建会话并发送一条消息后，可回到面板核对首请求。PTC 的 `run_code` 是宿主保留的工具入口，始终启用。

首请求预算排除用户消息、会话历史和工作区指令。宿主按会话或模型启用的工具与提示词会造成预算和实际注入的差异。实际记录使用已组装请求的内容估算分项 token，服务商报告的输入量另行展示。月度输入费用差值按每月 1,500 次模型请求和未命中缓存的费率估算。没有适用费率时仍可查看数量和 token 差值。

「发现技能」支持搜索 skills.sh 和查看公开 GitHub 仓库中的技能。GitHub 导入需要本机可运行 `git`。可导入到 DSH 全局目录或当前工作区，导入后的技能默认关闭，可在各预设中开启。

## 开发验证

```powershell
npm test
npm pack --dry-run
```

已确认的范围和计量口径见 [P0 决定](docs/p0.md)。费率目录与对应引擎来自 [DSH Usage](https://github.com/rongyishuaige7/dsh-stats/tree/39bbf3688ac7673b9f5760609f4a910b3f6a3c1b)，上游 MIT 许可随包保留。
