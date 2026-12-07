# Campus Agent 直接接入说明

## 数据链

```text
公开检索：DSH → eit_nexus_search → Nexus Searcher
场馆读取：DSH → eit_campus_venue_* → Campus Agent HTTP → 学校场馆平台
```

两条链路都是结构化数据调用，不使用 Nexus chat。Campus Agent 默认地址为 `http://127.0.0.1:8790`，只允许 HTTPS 或回环 HTTP；它不是 Nexus 搜索的替代实现。

## 首批插件工具

- `eit_campus_venue_availability`：按运动、真实日期和可选场馆/时段读取可约信息；
- `eit_campus_venue_slots`：读取一个场馆的日期、场地和时段。

工具只读、可并发，参数和响应均有界。可约查询默认同时核对本人当天课表（`include_schedule=true`），回答必须一并给出冲突课程与无课且可约的开始时间；课表读取失败标记为 `unavailable`，不会当作无课。响应保留学校来源、核对时间和课表提示，不透传 Cookie、内部路径或未知字段。网络失败不自动重试。

## 配置

Plugins 行配置页新增 `campusApiUrl`，与 Nexus `baseUrl` 分离：

- 修改 Campus Agent 地址不改变 Nexus 搜索或登录；
- 地址不能包含用户名、密码、查询串或片段；
- 默认回环服务不需要在插件中保存学校密码；
- 学校登录由本人通过 Campus Agent 提供的官方可见页面完成。

## 当前验收边界

Campus Agent 已在 2026-12-07 通过一次真实只读查询：2026-12-08 羽毛球返回 1 个匹配场馆、6 组可约信息、0 组未核实，chat 请求为 0。详见 `campus-agent/docs/验收报告.md`。

插件接入后仍需分别验证 Host 工具注册、真实只读调用和配置页保存。真实预约 prepare/confirm、撤回以及学长 MCP transport 不在这次只读接入的已完成范围内。

## 插件实测（2026-12-07）

- 插件已重载为 `include:eitagent-nexus` active；Node **301/301**、Campus Agent Python **180/180** 通过。
- 新子会话实际调用 `eit_campus_venue_availability`，返回 1–6 号室内羽毛球场共 6 组可约信息、0 组未核实；再以返回的场馆名 `室内羽毛球` 调用 `eit_campus_venue_slots`，返回 14 段 08:00–22:00 的一小时时段。两次均未重试、未预约，chat=0。
- 配置页增加 `campusApiUrl`，修改不触发 fiber restart；Node 修改文件语法与 npm 边界检查通过。
- `eit_campus_booking_prepare` 已真实生成 6 号室内羽毛球场 2026-12-08 16:00–17:00 pending 卡，课表 `clear`；actionId 持久化且固定 args 未外泄，chat=0、最终确认=0，等待本人点击。
- 真实 confirm/撤回和学长 MCP 联调仍分别待验。

## 重复查询优化

availability 的工具说明与结果约定已明确：一次调用已经包含所有匹配场地及各自 slots/starts，模型应直接整理该结果，禁止再逐场地调用 slots。单馆 slots 只在确实需要补充日历时使用，避免一次用户提问触发六七次学校读取。

## MCP 预留入口

Campus Agent 现支持 `--backend local|mcp`，以及互斥的 `--mcp-command` / `--mcp-url`（或同名环境变量）。stdio 与 streamable HTTP 均由官方 MCP SDK 延迟加载，具备 initialize/call_tool/close 生命周期。查询/prepare 只走六个白名单工具，confirm 默认拒绝且没有配置开关可绕过。真实 MCP transport/schema 仍待学长提供后联调。

## 历史卡与运行方式

Campus Agent 的 SQLite 回执跨 DSH 对话和重启保留，但自动刷新只显示仍可操作的 booking（pending/running/done/unknown）与未结算取消卡；revoked/expired/declined/failed 不再导入新对话。这样保留防重复与撤回能力，而不被历史卡刷屏。

Python 服务只在使用 Campus Agent 工具时需要运行，Nexus 搜索不依赖它。学校会话保存在被 Git 排除的浏览器 profile，重启服务通常不需要重新登录。

`campusAutoStart` 默认开启：调用前先探测服务身份；已健康则直接使用且绝不关闭。只有回环 HTTP 服务不健康时，插件才从 `campus-agent/.venv` 拉起自己的子进程，任务结束在 `finally` 中只关闭该子进程。多个调用串行，失败不重启、不重试同一业务请求；远程地址和 `campusAutoStart=false` 均不拉起。

2026-12-07 实测：8790 无监听时连续 3 次“自动拉起 → 查询 6 组 → 关闭”均成功，结束后监听进程与校园浏览器进程均为 0。手动强停服务后立刻自动拉起曾出现一次校园后端 502；随后手动启动与连续自动启动均成功，判断为浏览器 profile 短暂释放竞争，未把它记为自动生命周期通过前的稳定结论。
