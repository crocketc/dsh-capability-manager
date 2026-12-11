# AGENTS.md — DSH Agent能力管理（草案）

## 项目目标

- 将 Agent能力管理开发为可插拔的 DeepSeek Harness 插件，按 Agent 预设管理初始技能和工具，并展示实际模型请求的上下文占用。
- 讨论首版范围与验收时，读取 [P0 决定](docs/p0.md)；讨论项目术语时，读取 [术语表](GLOSSARY.md)。
- 判断 DSH 预设能力、MCP 暴露、请求组装或宿主接口行为时，先核对目标 DSH 版本对应的源码；结论附具体文件或调用点，涉及运行时差异时用隔离请求捕获验证。参考资料见[参考轮子清单](docs/参考轮子清单.txt)。

## 协作

- 开始新任务或目标、范围实质变化时，先对齐要解决的问题、原因、方案和验证方式。
- 在已确认的目标、方案和授权范围内持续推进，遇到影响产品边界或验收口径的取舍时请用户决定。
- 默认保留现有内容；删除、隐藏或实质性省略既有内容前，先说明影响并征求用户意见。用户提出澄清问题不等于授权修改；不确定时先答复问题并询问是否要改。
- 对探索类子代理任务显式选用轻量模型，优先使用 Luna，以节省 token。

## 发布与收录

- **发布前验收**默认使用本机系统安装的 DSH CLI，在隔离的 Web profile 中加载插件源码，并从桌面 DSH_HOME 创建验收副本。按当前桌面宿主版本对齐 CLI；使用副本中的工作区、会话和配置检查界面及首请求工具集合。不得让验收 Web 进程写入正在使用的桌面 DSH_HOME。操作步骤见[桌面 profile Web 验收流程](integration/dsh-ui-smoke/README.md)。
- **同步**指将插件源码提交并推送到本项目自己的 GitHub 仓库；常规发布不要求创建 GitHub Release 或 Tag。
- **发布**指升级 npm 包版本并发布到 npm。新功能发布使用预先确定的新版本号；本项目通过 GitHub Actions 的 npm Trusted Publishing（OIDC）发布，publisher 绑定 npm 包、GitHub owner/repository 和 workflow 文件，不在仓库或工作流中保存长期 npm 发布令牌。配置允许直接执行 `npm publish`；默认不授予 `npm dist-tag`，确需由工作流管理 dist-tag 时再单独启用。
- **发布验收**在版本源码提交并同步到 `main` 后触发发布 workflow；workflow 全部成功，且 npm 官方 registry 查询到目标版本、`latest` 指向该版本，才算发布完成。`package.json` 和 README 中的版本号描述源码或包内容，不单独证明已发布。
- **市场收录**指向 `awesome-dsh-plugin` 的 `data/plugins/` 提交插件条目 PR；不要向 `dsh-market` 应用仓库提交插件条目。目录合并后会自动同步到 dsh-market。
- 常规交付顺序：同步源码 → 发布 npm 包 → 提交市场目录 PR。

### 本文维护

- 在阶段验收或长期决定确认时检查本文，只记录会反复影响后续任务的规则。
- 将长期规则变更集中提请用户确认，确认后更新本文及相关文档。
- 在规则提案等待确认时，继续已授权且不受影响的工作。
- 优先修订或合并条目，把功能细节放在按需查阅的文档中。
- 开发文档按目标版本编号：迭代决策记录使用 `docs/<version>-decisions.md`；需要独立实施规格时使用 `docs/<version>-spec.md`。版本发布后，将对应文档归档为 `docs/archive/<version>-decisions.md` 和 `docs/archive/<version>-spec.md`；没有独立规格时只归档决策记录。
- 当前迭代决策文档应链接此前已发布版本的归档；发布后完成归档，并新建下一目标版本的决策文档。
- 首版验收后与用户复核是否需要补充工程与验收约定。

