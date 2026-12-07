# EIT Campus Agent 子项目约定

- 这是随插件分发的 Python 校园工具服务，不是聊天机器人。禁止新增 `/chat`、SSE Agent 对话或调用 Nexus Agent。
- 与 DSH 插件只通过版本化 HTTP API 协作。Nexus Searcher 的公开搜索仍由现有插件直接调用，不在本项目重复实现。
- `../reference/` 只读；复制适配后的代码必须能在没有 reference 的环境运行，并在 NOTICE 记录来源。
- 首发只实现场馆查询、预约预览、用户确认、撤回预览/确认及回执核对。不得扩展打印、报名、发帖等其他写业务。
- 模型可调用查询与 prepare，最终 confirm/decline 只能由 DSH 人工命令触发。confirm 只接受 actionId，固定参数必须读自已持久化草稿。
- prepare 不得点击学校最终确认；结果不明时禁止自动重试业务提交，只允许读取订单核对。
- 默认单账号、回环地址。真实 Cookie、密码、验证码、学号、订单和浏览器 profile 不得进入源码、测试、日志或 Git。
- 测试使用假浏览器、假后端和临时数据库。真实查询、prepare 与确认必须分别由用户显式验收；不得用单元测试声称真实链路通过。
- 完成后运行 `python -m unittest discover -s tests -v`、Python 编译检查及根项目 Node 回归；根代理复核后再提交。
