# EIT Campus Agent

随插件一起分发的单账号校园工具服务，通过 FastAPI 暴露结构化 HTTP 接口，不经过对话。本地后端复用经授权的 EIT Nexus 校园函数，未来可切换到 MCP 后端。DSH 插件只负责工具调用、卡片和用户点击。

> 2026-12-07 已完成一次真实只读场馆查询：2026-12-08 羽毛球返回 1 个匹配场馆、6 组可约信息、0 组未核实，chat 调用为 0。离线测试与其他真实操作仍是不同验收层级；预约预览和提交尚未验收。

## 边界

- 不包含 `/chat`，不运行 LLM，不把自然语言问题交给另一个 Agent。
- 公开信息搜索继续由 DSH 插件直接调用 Nexus Searcher。
- 首发仅包含场馆查询、预约预览、人工确认、撤回预览/确认及回执状态。
- 模型不得调用最终 confirm；确认只接受持久化 actionId，不能改写场地、日期、时段或订单。
- 真实密码、Cookie、验证码、学号、订单、浏览器 profile 和运行日志不进入 Git。

## 安装

需要 Windows、Python 3.11–3.14 和本机 Microsoft Edge。在本目录执行：

```bat
setup.bat
```

脚本会创建 `.venv` 并安装依赖，重复运行安全；默认源失败时改用清华镜像重试。需要可选的 MCP 客户端时执行 `setup.bat --with-mcp`。等价的手动步骤：

```powershell
py -3.11 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e .
```

所有依赖安装在 `campus-agent/.venv`，不修改系统 Python。插件按需启动本服务时使用的就是 `.venv\Scripts\python.exe`；未安装时插件会提示运行 `setup.bat`，不会自动安装。

## 启动

```powershell
.\.venv\Scripts\python.exe -m eit_campus --host 127.0.0.1 --port 8790
```

首版只允许监听回环地址。**使用 Campus Agent 查询或预约时需要保持该 Python 服务运行；不使用时可以关闭，Nexus 搜索不受影响。**学校会话保存在本机浏览器 profile，重启服务通常不需要重新登录。所有 `/api/v1/` 的 POST 请求必须携带精确标头 `X-EIT-Client: eit-campus-agent`，缺失或错误会在读取请求体、修改草稿或调用学校后端之前被拒绝。访问日志默认关闭，避免把可确认的 actionId 写入日志。运行状态位于被 Git 排除的 `state/`；学校认证通过官方页面的可见浏览器窗口由用户完成，不通过聊天或插件日志传递密码。

## API

| 方法 | 路径 | 权限与用途 |
| --- | --- | --- |
| GET | `/api/v1/health` | 本地健康状态，不访问学校 |
| GET | `/api/v1/venue/availability` | 按运动、日期等查询可约时段 |
| GET | `/api/v1/venue/slots` | 查询单场馆日历 |
| POST | `/api/v1/booking/prepare` | 生成预约预览，不提交订单 |
| POST | `/api/v1/cancellation/prepare` | 核对撤回预览或返回订单候选 |
| GET | `/api/v1/actions/{actionId}` | 读取本地草稿和回执 |
| POST | `/api/v1/actions/{actionId}/confirm` | 仅供 DSH 人工命令；按固定草稿确认 |
| POST | `/api/v1/actions/{actionId}/decline` | 放弃本地草稿，不调用学校 |
| POST | `/api/v1/actions/{actionId}/receipt/check` | 回执核对能力；未实现时明确返回 unsupported |

成功查询保留学校 `source` 和有界结构化字段。业务错误使用 `{code,error}`，不把浏览器堆栈或凭据回传给调用方。

## 显式只读实测

首次使用时，在真实终端打开学校官方登录页，由用户只在浏览器中输入凭据：

```powershell
.\.venv\Scripts\python.exe checks\school_login.py
```

该脚本只打开并重新核对官方场馆页面，不选择场地、不生成预约。完成后启动服务并运行：

```powershell
.\.venv\Scripts\python.exe checks\live_read.py --sport 羽毛球 --day YYYY-MM-DD
```

脚本只请求 health 与 venue availability，不调用 prepare、confirm 或 chat。真实日期必须显式核对；未运行该脚本不得声称实校查询通过。

## 后端切换

统一后端接口位于 `src/eit_campus/backends/`。本地后端直接调用学校函数；MCP 后端使用白名单工具名和独立确认能力。默认 `local` 不加载 MCP SDK。预留配置：

```powershell
# stdio（参数仅示例，等待实际启动命令）
.\.venv\Scripts\python.exe -m pip install -e ".[mcp]"
.\.venv\Scripts\python.exe -m eit_campus --backend mcp --mcp-command "<command>"

# 或 streamable HTTP（等待实际 URL）
.\.venv\Scripts\python.exe -m eit_campus --backend mcp --mcp-url "http://127.0.0.1:<port>/mcp"
```

也可使用 `EIT_CAMPUS_BACKEND / EIT_CAMPUS_MCP_COMMAND / EIT_CAMPUS_MCP_URL`。两种 MCP endpoint 互斥；SDK 延迟导入，调用超时和关闭由服务生命周期管理。查询/prepare 走六个白名单工具，确认默认拒绝且没有配置开关可绕过。

尚未取得实际的 MCP transport/schema，因此目前只完成离线假 MCP 验收，真实 MCP 接入需另行联调。

## 测试

```powershell
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
.\.venv\Scripts\python.exe -m compileall -q src checks tests
```

测试使用假后端、假 MCP 和临时 SQLite，不访问学校。当前插件仍需另行运行 `node --test` 和 npm 打包检查。

## 来源

复用来源与发布限制见 [NOTICE](NOTICE)，架构和验收分层见 [docs/architecture.md](docs/architecture.md)。参考检出只读，不是运行时依赖。本项目未获得公开开源许可，保持私有。
