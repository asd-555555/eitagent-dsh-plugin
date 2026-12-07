# Campus Agent 架构边界

## 数据流

- 公开搜索：DSH → Nexus Searcher HTTP API，不经过 Campus Agent。
- 校园工具：DSH → Campus Agent HTTP API → 可切换 Backend。
- `local` 后端直接调用适配后的校园函数；`mcp` 后端将来调用学长提供的 MCP。
- 本项目没有聊天路由、模型提供方或自然语言 Agent 循环。

## 安全边界

查询和 prepare 可以由模型调用；confirm/decline 是 DSH 人工命令。prepare 只生成预览，确认请求只能引用持久化 actionId，不能重写学校参数。学校提交后的不明结果只允许读取订单核对。

FastAPI 首版仅允许绑定回环地址。所有 POST 要求精确 `X-EIT-Client: eit-campus-agent` 标头；访问日志关闭，避免 actionId 落日志。浏览器 profile、SQLite 状态与日志均位于被 Git 排除的运行目录。测试只使用假后端和临时数据库。

## 验收分层

1. 离线单元测试证明参数、状态机和权限边界。
2. 显式 `checks/live_read.py` 证明只读 HTTP 链路。
3. 用户另行确认 prepare 不产生订单。
4. 用户另行选择测试时段并点击确认，才可证明真实提交。
5. 取得学长实际 MCP transport/schema 后才进行 MCP 联调。

不同层级不得互相冒充。
