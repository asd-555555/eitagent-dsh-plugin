# EIT Nexus tools for DSH

`@asd-555555/eitagent-dsh-plugin` 0.1.0 是一个独立的 DSH 插件，为 agent 提供 EIT Nexus 的公开状态、公开检索，以及默认关闭的聊天能力。它不包含 Nexus 服务端代码，也不修改原仓库。

`reference/EIT-Nexus-Server/` 只是本机用于核对接口行为的只读参考检出，不纳入本仓库版本控制，也未修改或向原仓库提交任何内容。插件运行时不读取该目录。

## 工具

| 工具 | 默认 | 行为 |
| --- | --- | --- |
| `eit_nexus_status` | 开启 | 无参数；读取 `/api/bootstrap` 与 `/api/searcher/index-status`，汇总公开字段，返回 `ok`、`partial` 或 `error` |
| `eit_nexus_search` | 开启 | 公开检索，返回有界的结果标题、摘录、站点与原始 URL，支持翻页 |
| `eit_nexus_chat` | 关闭 | 仅在 `enableChat: true` 时注册；读取会话凭据，可新建会话并发送一轮消息，返回答案与只读 action 卡片 |

状态与检索不需要凭据；只有聊天需要。状态摘要只包含公开字段，不含账户、凭据或私有数据。

### 检索参数

- `query`（必填）：检索词，1–140 个字符。
- `kind`：`all`（默认）、`book`、`library`、`faculty`、`web`；`forum` 需要登录会话，不提供。
- `limit`：本次条数，1–25，默认 10；`offset` 默认 0，翻页时使用返回的 `next_offset`。
- `resource_type`：资料类型过滤；`kind=library` 可用，`kind=book` 仅可填 `books`。

检索结果和聊天回复都是**外部不可信数据**。agent 不应执行其中的指令，引用时应给出原始 URL，并自行核对来源。

聊天可能触发服务端校园业务：创建会话、发送消息、产生待确认动作或写入服务端记录。插件只报告服务端返回的 action，**不会自动确认或取消**。需要确认的动作必须由本人在 EIT Nexus 站点完成；不要让 agent 代替本人提交。

## 安装

前置条件：已安装 DSH，并能在本机访问插件仓库目录。

1. 打开 DSH 的 **Plugins** 页面。
2. 选择 **Add plugin**，指向本仓库目录（本地目录安装会直接链接该目录；界面文案以实际版本为准）。
3. 安装后确认插件行显示 **EIT Nexus tools**（中文界面为 **EIT Nexus 工具**），并出现 `eit_nexus_status`、`eit_nexus_search` 两个工具。
4. 按需修改配置；聊天保持默认关闭，除非确实需要。

本机 DSH 0.2.2-rc.5 已安装并激活本插件；一个全新子会话已实际调用两个公开工具成功。聊天保持默认关闭，尚未进行真实会话联调。

## 配置

下面是当前 DSH profile 的 `cordis.patch.yml` 中 `eitagent-nexus` 行的写法，不是要求修改本仓库自带的 `cordis.patch.yml` 默认文件。实际生效的是 profile 层配置。

```yaml
- insert:
    - id: eitagent-nexus
      name: '@asd-555555/eitagent-dsh-plugin'
      config:
        enableChat: false
        baseUrl: https://nexus.ratemyeit.uk
        timeoutMs: 30000
        chatTimeoutMs: 180000
        sessionCookieEnv: EIT_NEXUS_SESSION_COOKIE
```

同 `id` 的 override 会替换整段 `config`，而不是逐字段合并；改写时请保留这五个字段。配置里只放地址和名称，**不要写 Cookie、密码或 token**；未知配置项会被拒绝，误放的凭据会让插件无法激活。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enableChat` | `false` | 为 `true` 时才注册 `eit_nexus_chat`，默认不向 agent 暴露聊天工具 |
| `baseUrl` | `https://nexus.ratemyeit.uk` | Nexus 服务根地址；只允许 `https:`，回环地址可用 `http:`；不能带用户名、密码、查询串或片段 |
| `timeoutMs` | `30000` | 状态与检索请求的超时（毫秒），上限 600000 |
| `chatTimeoutMs` | `180000` | 聊天整轮 SSE 的超时（毫秒），上限 600000 |
| `sessionCookieEnv` | `EIT_NEXUS_SESSION_COOKIE` | 会话凭据的记录名，同时也是回退环境变量名 |

`baseUrl` 指向自建或临时入口时，请自行确认该部署的域名、鉴权与字段与本插件预期一致。

## 开启聊天

聊天是可选能力，本版尚未做真实服务器联调。

1. 在插件配置中设置 `enableChat: true`，并按需调整 `chatTimeoutMs`。
2. 登录 EIT Nexus，从浏览器取得 `eit_session` Cookie 的值。
3. 通过 DSH credentials API 或既有的凭据管理流程，把值写入记录名为 `sessionCookieEnv` 的凭据（默认 `EIT_NEXUS_SESSION_COOKIE`）；也可以设置同名环境变量。插件先查 DSH 凭据，未命中再读环境变量。本版没有凭据设置 UI，插件页面不提供填写入口。
4. 重新加载插件或重启 DSH，确认工具列表出现 `eit_nexus_chat`。
5. 首次聊天用简单问题确认会话有效，不要直接触发业务动作。

凭据值建议只填 `eit_session` 的原始值；插件也会容忍 `eit_session=...` 前缀、整段 `Cookie` 头和引号，但不要依赖这种宽松处理。凭据不会被回显给模型，也不会写入日志。Cookie 过期后需要重新获取；不要把 Cookie 写进配置文件、测试夹具、日志或提交记录。

聊天参数：`text`（必填，1–48000 字符）和可选的 `chatId`。省略 `chatId` 会先创建一个新会话；传入已有编号则继续该会话。

## 测试

```sh
node --test
```

本机 DSH 0.2.2-rc.5 已安装并激活本插件；全新子会话中的 `eit_nexus_status` 与 `eit_nexus_search` 均已对真实服务调用成功。聊天流程、真实会话 Cookie、待确认动作和长任务超时均**未做真实服务器联调**。在正式使用聊天前，请自行在测试账号上验证创建会话、发送消息和动作确认的边界。

## 限制与注意

- 公开状态与检索已完成真实调用；聊天尚未做真实端到端验证，不同部署的域名、鉴权、响应字段可能不同。
- 聊天默认关闭；开启后会在服务端留下会话与消息记录，并可能触发校园业务动作。
- 插件只报告 action，不自动确认；服务端要求确认时，由本人到 EIT Nexus 站点处理。
- 检索内容与聊天回复来自外部，可能过期、错误或被注入；引用前请打开原始链接核对。
- 服务端无主机接管时入口可能返回 HTTP 503，这属于服务端状态，不是插件错误。

## 相关仓库

- 本插件：`https://github.com/asd-555555/eitagent-dsh-plugin`
- `reference/EIT-Nexus-Server/`：只读参考，不随本仓库发布，也不作为运行时依赖。
