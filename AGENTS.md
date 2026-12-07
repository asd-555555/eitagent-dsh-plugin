# EIT Agent DSH Plugin 工作区约定

- 当前工作区包含根目录的独立 DSH 插件与 `campus-agent/` 独立 Python 校园工具服务；两者只通过版本化 HTTP API 协作，互不导入运行时代码。插件发布远端仅为 `https://github.com/asd-555555/eitagent-dsh-plugin.git`，Campus Agent 不进入 npm 包，单独发布需用户另行指定私有远端。
- `reference/EIT-Nexus-Server/` 是只读参考检出，不纳入版本控制；不得修改、提交或推送其中的内容。
- 不 fork、不合并参考仓库历史，也不把参考仓库添加为本仓库 remote。
- 插件运行时代码不得依赖参考仓库文件；接口行为以实际源码和测试为依据。
- 真实会话 Cookie、密码、令牌、个人数据和日志不得写入配置示例、测试夹具或提交记录。
- 默认只开放公开状态与公开检索；Campus Agent 新链路不得调用任何 chat。现有 Nexus 聊天只作迁移前旧链路，服务端返回的动作只能报告，不能自动确认；直接工具链路验收后停止注册聊天。
- 完成改动后运行 `node --test`、语法检查和打包清单检查；根代理复核后再提交。
