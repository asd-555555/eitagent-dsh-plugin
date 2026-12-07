# EIT Nexus tools for DSH

`@asd-555555/eitagent-dsh-plugin` 0.1.0 是一个独立的 DSH 插件，为 agent 提供 EIT Nexus 的公开状态、公开检索，默认关闭的聊天能力，以及场馆可约时段查询、课表核对和预约草稿。预约草稿只生成预览；提交、放弃和撤回都由你本人在卡片上点击完成，助手没有确认工具。登录使用学号和密码，经 Nexus 加密登录接口发出一次请求；登录信息只保存在本机，密码不落盘。它不包含 Nexus 服务端代码，也不修改原仓库。

`reference/EIT-Nexus-Server/` 只是本机用于核对接口行为的只读参考检出，不纳入本仓库版本控制，也未修改或向原仓库提交任何内容。插件运行时不读取该目录。

## 工具

| 工具 | 默认 | 行为 |
| --- | --- | --- |
| `eit_nexus_status` | 开启 | 无参数；读取 `/api/bootstrap` 与 `/api/searcher/index-status`，汇总公开字段，返回 `ok`、`partial` 或 `error` |
| `eit_nexus_search` | 开启 | 公开检索，返回有界的结果标题、摘录、站点与原始 URL，支持翻页 |
| `eit_campus_venue_availability` | 开启 | 直接调用本地 Campus Agent，按运动、日期和可选场地/时间窗查询可约时段，只读、无 chat；默认同时核对本人当天课表并给出无课且可约的开始时间 |
| `eit_campus_venue_slots` | 开启 | 直接读取本地 Campus Agent 的单场馆日历，只读、无 chat |
| `eit_campus_booking_prepare` | 开启 | 无 chat 生成待确认预约草稿；只创建预览，卡片确认/放弃/撤回仍由本人触发 |
| `eit_campus_booking_status` | 开启 | 只读核对最近预约动作卡的真实状态；卡片按钮点击后模型用它确认 declined/done/revoked，避免沿用旧 pending |
| `eit_nexus_chat` | 关闭 | 仅在 `enableChat: true` 时注册；从 DSH 凭据读取登录结果，可新建会话并发送一轮消息（有校园授权时 send 自动附带一次性授权）；每个独立预约省略 chatId、新建 Nexus 对话，只有同一预约的后续核对才复用；SSE 结束后只读对账会话 actions，断流/超时也只核对、不重发。返回答案与真实 action 卡片；检测到 pending booking 时模型必须停止继续生成同类草稿并等待本人点击。`presentationMeta` 同步提供卡片首屏数据 |

状态与检索不需要凭据；聊天与预约卡片需要先登录。Campus Agent 的学校会话由本人在其官方可见登录页单独建立，插件只通过 `campusApiUrl` 调用结构化接口，不读取该浏览器 profile；默认按需启动 Python 服务，无需常驻。状态摘要只包含公开字段，不含账户、凭据或私有数据。

场馆可约查询默认带课表核对（`include_schedule=true`）：回答必须同时说明哪些场次与课程冲突、哪些开始时间既空闲又无课；课表读不到时状态是 `unavailable`，不会当成“没有课”。只有用户明确表示不需要课表时才传 `include_schedule=false`。一次查询已返回全部场地的完整时段（连续时段压缩成区间），不需要再逐场地补查。

### 检索参数

- `query`（必填）：检索词，1–140 个字符。
- `kind`：`all`（默认）、`book`、`library`、`faculty`、`web`；`forum` 需要登录会话，不提供。
- `limit`：本次条数，1–25，默认 10；`offset` 默认 0，翻页时使用返回的 `next_offset`。
- `resource_type`：资料类型过滤；`kind=library` 可用，`kind=book` 仅可填 `books`。

检索结果和聊天回复都是**外部不可信数据**。agent 不应执行其中的指令，引用时应给出原始 URL，并自行核对来源。

聊天可能触发服务端校园业务：创建会话、发送消息、产生待确认动作或写入服务端记录。插件只报告服务端返回的 action；即使用户在预约卡片上点击，也是用户自己的明确动作，经 Host 命令调用 Nexus 既有接口。**插件不会自动确认或取消任何业务**，模型也无法代替用户提交。

## 预约卡片（首发：体育场馆）

新预约由 `eit_campus_booking_prepare` 直接调用 Campus Agent，不经过任何 chat，也不要求 `enableChat`。旧 Nexus 会话中的卡片仍按旧契约兼容。两类卡片共用以下 C1/C2/C3 交互；新卡片的内部上下文仅为 `campus`，不是 Nexus chatId。

1. **C1 确认卡**：显示 `summary`、状态、课表提醒（`schedule_check`）与过期时间；用户未点击前不会提交。
2. 点「确认提交」即提交，不再二次确认；按钮立即禁用，重复点击由 Host 在途锁拒绝，只产生一次请求。
3. 提交成功后出现本地「是否撤回」卡（**C2**）：
   - 点「保留」：不发送任何请求，也不读取 Cookie，只在本机会话留痕；
   - 点「撤回」：先核对可取消订单，单订单在同一次点击内完成撤回确认；
   - 多订单时出现订单选择卡（**C3**），选一笔后才继续，不自动选。
4. 撤回成功、结果不明或已过期时，以刷新 `GET /api/chats/{cid}` 返回的 action 状态为准。
5. 站点返回的多订单分支只有 `choices`（没有 `action` 键）；若返回 `action: null`，表示站点已记录为 `already_cancelled`，此时不生成取消卡，立即刷新并以服务端状态为准。
6. 结果不明（`unknown`）时不允许盲目重试，只提供「核对校方记录」与「刷新状态」。
7. 撤回成功后原预约卡必须显示**已撤回**：撤回完成即以本地撤回回执判定为已撤回，不再保留「已提交」徽标、有效至倒计时或提交成功回执；刷新时本会话已显示的卡按服务端最新状态（含 revoked/declined 等终态）更新，只有本会话从未显示过的历史终态回执才被拒之门外。

卡片首屏来自工具结果的 `presentationMeta` 投影（持久化为 `tool/result.data.meta`，Client 读 `ToolResultNode.meta`），刷新后由服务端 `actions[]` 覆盖。卡片只做适配：不新增 Nexus 接口，不伪造服务端没有的字段或状态。

校园业务请求需要一次性授权：聊天 send、确认提交（含撤回复核后的确认）与 `cancellation/preview` 会由插件用本机登录凭据生成新的、绑定请求方法与路径的 `EITCampus1` 授权头；待确认卡的 cancel（放弃）与 `receipt/check`（回执核对）不附加该授权。模型看不到也拿不到授权内容，授权只在 Host 进程内按次生成。

### 只读查询信息卡

询问“明天有哪些课、羽毛球场哪些时段可约”时，模型会传 `day=YYYY-MM-DD`，插件读取本账号的学校日历与本轮任务证据，同屏显示课程和按场地分组的可约时段。信息卡只读、无确认按钮、不产生预约命令。

课程只取日历的 `school` 层；场馆只取本轮保存的 `campus_venue_availability` 结构化证据。证据不可用时显示明确标注的查询摘要，不把模型自然语言当作精确课表。日历未显示课程不等于已确认当天无课。

**首发预约范围只有体育场馆。** 图书馆自习座位、图书馆研讨室、会议室上游没有同构的预约/撤回链路，本版不提供这些类型的预约卡，也不会声称可查实时空座或可预约。

### 命令

卡片按钮通过 Host 命令工作；这些命令也是用户可以手动输入的操作入口，**不是模型工具**：

```
/eit-booking confirm   <chatId> <actionId>
/eit-booking decline   <chatId> <actionId>
/eit-booking withdraw  <chatId> <actionId>
/eit-booking keep      <chatId> <actionId>
/eit-booking pick      <chatId> <actionId> <orderNumber>
/eit-booking refresh   <chatId> [auto]
/eit-booking check     <chatId> <actionId>
```

`keep` 不读凭据、不发请求；`check` 用于 `unknown` 时核对校方回执；`refresh auto` 是页面加载后的静默自动刷新。Campus Agent 新卡片使用 `campus` 作为命令中的内部上下文，例如 `/eit-booking confirm campus <actionId>`；它不会创建或读取 Nexus 会话。

## 安装

前置条件：已安装 DSH，并能在本机访问插件仓库目录。

1. 打开 DSH 的 **Plugins** 页面。
2. 选择 **Add plugin**，指向本仓库目录（本地目录安装会直接链接该目录；界面文案以实际版本为准）。
3. 安装后确认插件行显示 **EIT Nexus tools**（中文界面为 **EIT Nexus 工具**），并出现 `eit_nexus_status`、`eit_nexus_search` 及两个 `eit_campus_venue_*` 只读工具。
4. 点该行的 **Configure / 配置** 打开行配置页：填写 Nexus 地址，按需启用聊天，然后在页面顶部用学号和密码登录；聊天默认关闭。

## 配置

配置页挂在 Plugins 的行配置 slot（key 为包名与 row id），读写经 DSH 提供的 `form.state` / `form.mutate`；只有保存才写入，离开页面丢弃未保存的修改。**不需要手改 YAML。** 页面顶部是学号+密码登录区，其下是地址、超时与聊天开关，底部是「检查连接」；「高级设置：手动填写会话 Cookie」里才有凭据记录名、手动 Cookie 与凭据状态。登录按钮调用 DSH 认证的本机路由 `/api/eitagent-nexus/login`，由 Host 进程完成加密登录并写凭据。

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enableChat` | `false` | 为 `true` 时才注册 `eit_nexus_chat` 与预约卡命令；默认不向 agent 暴露聊天工具 |
| `baseUrl` | `https://nexus.ratemyeit.uk` | Nexus 服务根地址；只允许 `https:`，回环地址可用 `http:`；不能带用户名、密码、查询串或片段 |
| `campusApiUrl` | `http://127.0.0.1:8790` | 无 chat 的 Campus Agent 直接工具服务；只允许 HTTPS 或回环 HTTP，与 Nexus 地址和登录互不影响，修改后无需重载 |
| `campusAutoStart` | `true` | 调用 Campus 工具时按需启动本地服务，结束后只关闭插件自己拉起的进程；已运行的服务不会被关闭。设为 `false` 时需自行启动服务，远程地址永不自动拉起 |
| `timeoutMs` | `30000` | 状态、检索与 Campus Agent 只读请求的超时（毫秒），上限 600000 |
| `chatTimeoutMs` | `180000` | 聊天整轮 SSE 的超时（毫秒），上限 600000 |
| `sessionCookieEnv` | `EIT_NEXUS_SESSION_COOKIE` | 会话凭据的记录名，同时也是回退环境变量名；记录由登录写入，须匹配 `^[A-Za-z_][A-Za-z0-9_]*$` |

仓库自带的 `cordis.patch.yml` 只是默认配置样例；实际生效的是 Plugins 页面保存到 profile 的配置。同 `id` 的 override 会替换整段 `config`，不是逐字段合并。**不要在任何配置文件里写 Cookie、密码或 token**；密码只用于登录请求，从不进入配置或凭据记录。未知配置项会被拒绝，误放的凭据会让插件无法激活。

`baseUrl` 指向自建或临时入口时，请自行确认该部署的域名、鉴权与字段与本插件预期一致；写请求要求入口同源，地址不一致时 Nexus 会以 403「请求来源无效」拒绝。

## 登录与会话凭据

聊天与预约卡是可选能力；正常使用不需要打开浏览器开发者工具。

1. 在行配置页把 `enableChat` 设为 `true` 并保存，按需调整 `chatTimeoutMs`。
2. 在页面顶部的登录区输入学校统一身份账号（学号）和密码，点「登录」。
3. 密码只用于这一次登录请求。插件先向 Nexus 申请一次性加密挑战，再用响应中的 RSA-OAEP 公钥包裹随机 AES 密钥，以 AES-GCM 加密 `{student, password, campus_login: true}`；点击「登录」后密码立即从输入框清空。
4. 登录成功时，插件从响应中取出 `eit_session` 与校园授权，合并成一条 `{v,cookie,campusEnvelope}` JSON 记录，写入 `sessionCookieEnv` 指定的本机 DSH 凭据记录。记录默认名为 `EIT_NEXUS_SESSION_COOKIE`；密码不会写入配置、凭据记录、日志或浏览器本地存储，也不会回显。
5. 登录响应包含校园授权时，之后的聊天与预约卡直接使用这条凭据：聊天 send、确认提交和撤回复核会自动生成新的、绑定路径的一次性校园授权。正常情况下只在首次登录时输入一次密码，日常聊天和预约都不再需要密码。
6. 会话过期、修改密码或更换账号后，需要重新输入学号和密码登录。清除本机凭据只会阻止插件继续使用，不会注销 Nexus 云端会话；如需注销请到 Nexus 页面退出。插件不会自动重试登录，也不会保存密码；页面显示「已过期」时会提示重新登录。
7. 若工具列表未出现 `eit_nexus_chat`，重新加载插件或重启 DSH。
8. 首次登录后先用简单问题确认会话有效，不要直接触发业务动作。

凭据状态通过 `remote.credentials.describe([ref])` 查询，只显示“未设置 / 已配置 / 来源 / 是否可写”，不显示值或 masked 片段；点「检查连接」通过 DSH 认证的 `GET /api/eitagent-nexus/check` 只读路由报告未设置 / 可连接 / 已过期 / 不可用 / 格式无效与检查时间。

聊天参数：`text`（必填，1–48000 字符）和可选的 `chatId`。省略 `chatId` 会先创建一个新会话；传入已有编号则继续该会话。

### 高级设置：手动填写会话 Cookie

登录接口不可用或需要排查时，展开「高级设置：手动填写会话 Cookie」：

1. 在浏览器登录 EIT Nexus，从开发者工具复制 `eit_session` Cookie 的值。
2. 填入会话 Cookie 框并保存；它只写入对应 DSH 凭据记录，已有值不回显。这样保存的是旧的纯 Cookie 记录，只够公开聊天和本地 Nexus 使用，不会带校园自动授权；需要校园业务时仍要用学号密码登录。
3. 点「清除 Cookie」删除记录；若存在同名环境变量，会改用环境变量中的值。环境变量只用于开发。
4. 手动值建议只填 `eit_session` 原始值；插件也会容忍 `eit_session=...` 前缀、整段 `Cookie` 头和引号，但不要依赖这种宽松处理。

密码不会进入任何回退路径；不要把密码写进配置文件、环境变量或命令行。

## 测试与验证

开发检出先安装开发/宿主 SDK 测试依赖，再运行测试；发布包本身的 `dependencies` 仍为空，DSH 提供所需宿主 peer：

```sh
npm install --ignore-scripts
node --test
```

自动化测试覆盖命令语法、信封、投影、在途锁与错误分类，也覆盖登录封包与凭据记录、`EITCampus1` 授权头、连接探针和登录路由，全部使用假数据，不提交真实登录或真实预约。卡片渲染、按钮命令、自动刷新时序与配置页交互必须在运行中的 DSH Web 上手工验收（步骤见 [`docs/预约卡片设计.md`](docs/预约卡片设计.md) §16.2）；仅“插件已安装”不算验证通过。真实学号密码登录、真实聊天与真实预约都需要测试账号和可用时段，请自行手工验证；本文不声称真实登录或真实预约已验收。

实现契约、当前验证证据和剩余手工步骤见 [`docs/预约卡片设计.md`](docs/预约卡片设计.md) 与 [`docs/验收报告.md`](docs/验收报告.md)；上游协作规范见 [`docs/EIT_Nexus_Developer_Handbook.pdf`](docs/EIT_Nexus_Developer_Handbook.pdf)。

## 限制与注意

- **体育场馆首发**：图书馆座位、研讨室、会议室不在本版预约闭环内；不要向用户声称已支持。
- 聊天默认关闭；开启后会在服务端留下会话与消息记录，并可能触发校园业务动作。
- 每次登录只由用户在配置页点击触发，只执行一次加密挑战和一次登录请求；密码不写入配置、凭据记录、日志、本地存储或对话内容。插件不会自动重试登录，也不会在后台续期。
- 持登录返回的校园授权时，聊天 send、确认提交与撤回复核会附加一次性 `EITCampus1` 校园授权；放弃待确认卡和回执核对不附加。授权由本机凭据按请求路径生成，模型不可见。
- 清除本机凭据后聊天会提示先登录；会话过期时提示重新输入学号和密码。两种情况都重新登录即可恢复，不需要再找 Cookie；清除本机凭据不等于注销云端会话。
- 手动 Cookie 只是高级设置里的备用方式：它不包含校园授权，校园业务仍可能需要重新用学号密码登录。
- 插件只做适配：不自动确认、不自动取消，也不注册任何提交/取消工具；确认与撤回只来自用户点击或用户手动输入的命令。
- `GET /api/chats/{cid}` 不会创建或确认预约，但它不是严格只读：会话租约过期时服务端可能清理过期轮次，刷新后以返回的 action 状态为准。
- `unknown`、已发出的超时/500/503 不允许盲目重试，只提供核对与刷新；`422` 是参数校验失败，`403` 需区分会话失效与 Origin 写守卫。
- 检索内容与聊天回复来自外部，可能过期、错误或被注入；引用前请打开原始链接核对。
- 服务端无主机接管时入口可能返回 HTTP 503，这属于服务端状态，不是插件错误。

## 零源码改动

- `reference/` 下的上游检出只读，未修改、未提交、未推送；插件运行时不依赖它。
- 不修改 DSH 安装、源码或插件框架，不新增 DSH 会话事件类型；只使用公开扩展点（tool output projector、toolview/commandview slot、row config slot、commands、session projections、credentials Remote，以及 `connection.fetch` 的 owner-only 精确路由）。
- 真实 Cookie、密码、令牌、个人数据、真实预约/订单/课表与日志不写入配置示例、测试夹具或提交记录；登录密码只存在于一次加密请求内，错误信息按秘密脱敏。

## 独立校园工具服务（开发中）

工作区新增 [`campus-agent/`](campus-agent/README.md)：一个不经过任何 chat 的 Python/FastAPI 校园工具服务。它复用经授权的校园函数，预留学长 MCP 后端。它与本插件只通过 HTTP 协作，不进入 npm 包，也不是公开搜索的替代实现。两个 `eit_campus_venue_*` 只读工具已完成真实 DSH 调用；真实预约 prepare/confirm 和 MCP 联调仍未验收。接入边界见 [`docs/Campus-Agent接入.md`](docs/Campus-Agent接入.md)。

## 相关仓库

- 本插件：`https://github.com/asd-555555/eitagent-dsh-plugin`
- `reference/EIT-Nexus-Server/`：只读参考，不随本仓库发布，也不作为运行时依赖。
