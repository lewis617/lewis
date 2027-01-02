# @lewis617/feishu-bridge

把飞书私聊/群聊里的文本、图片和文件消息接到 lewis 的 daemon 会话上：每条消息驱动
一个 lewis session，流式把回复（文本增量 + 工具行）发回飞书；新消息会打断正在进行的
回合并立刻执行。也支持 agent 在会话里通过 MCP 工具 `sendFile` 把本地生成的图片/文件
发回当前飞书会话（见「出站图片/文件」）。通过 `lewis --daemon` 的 JSON-RPC
（unix socket / Windows 命名管道）驱动会话，不再每条消息起一个 `lewis -p` 子进程。

这是仓库内的 **私有 workspace 包**，不随 `@lewis617/lewis` 发布。

## 安装（clone 之后）

在仓库根目录执行：

```bash
pnpm install
pnpm run build        # 生成 packages/cli/dist/bundle/lewis.mjs 和 packages/feishu/dist/index.js
```

`packages/cli/bin/lewis.js` 依赖前者，`pnpm --filter @lewis617/feishu-bridge start`
依赖后者（桥通过 `@lewis617/lewis/host` 复用 CLI 的 daemon 客户端，也要求 CLI 已构建）。

## 准备凭据

创建 `~/.lewis/feishu.json`（权限建议 600）：

```bash
cat > ~/.lewis/feishu.json <<'EOF'
{
  "appId": "cli_xxxxxxxxxxxxxxxx",
  "appSecret": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
}
EOF
chmod 600 ~/.lewis/feishu.json
```

可选字段 `workdir` 可作为工作目录的兜底（优先级：`LEWIS_BRIDGE_WORKDIR` > 凭据里的
`workdir` > 默认目录 `~/.lewis/workspace`，不存在时启动自动创建）。默认值不看启动时的
`process.cwd()`：常驻进程从哪儿起都一样，也不会把整个家目录交给会话。要指定仓库就在
env 或凭据里显式写 `workdir`。

飞书应用需要开启「机器人」能力，事件订阅选「使用长连接接收事件」并订阅
`im.message.receive_v1`。出站上传图片/文件还需要应用拥有 `im:resource` 或
`im:resource:upload` 权限（scope）。

## 启动

日常常驻推荐直接用 `node` 起打包后的单文件（只有 1 个 node 进程，无
pnpm/tsx/esbuild 进程链；实测 RSS 约 100 MB，tsx 进程链约 425 MB）：

```bash
# 在仓库根目录
pnpm --filter @lewis617/feishu-bridge build   # 生成 packages/feishu/dist/index.js（首次/改源码后）
node packages/feishu/bin/lewis-feishu-bridge.js   # 薄壳 bin，加载 dist/index.js
node packages/feishu/dist/index.js                # 也可以直接跑构建产物
# 或等价写法
pnpm --filter @lewis617/feishu-bridge start
# 或
cd packages/feishu && pnpm start
```

`main` 指向 `dist/index.js`，`bin` 提供 `lewis-feishu-bridge` 薄壳命令；在
`packages/feishu` 下执行 `pnpm link --global` 后可以把 `lewis-feishu-bridge` 当全局命令用。

`start` 直接执行 `node bin/lewis-feishu-bridge.js`（加载 `dist/index.js`），不会自动重新打包；修改
`packages/feishu/src` 后需重新执行 `pnpm --filter @lewis617/feishu-bridge build`
（在仓库根目录跑 `pnpm run build` 也会一起打包）。临时调试可直接用 tsx 跑源码，
内存占用明显更高，不建议常驻：

```bash
cd packages/feishu && pnpm dev   # tsx src/index.ts
```

启动后飞书长连接就绪，收到的文本、图片和文件消息会映射到
`~/.lewis/feishu-sessions.json` 里的 session（`chat_id -> { sessionId, updatedAt }`）。
如果该文件里已有 chat 对应的 sessionId（例如旧版 spike 桥写下的），会优先按这个
sessionId 恢复已有上下文；恢复失败才新开会话。删除对应条目即可重开会话。

daemon 无需手动启动：第一次需要会话时，桥先把自身 CLI 构建发布到共享副本
`~/.lewis/cli`（桌面端与 `lewis daemon` 用的是同一份），再用托管 Node 运行时
（`~/.lewis/runtime/node-v22.14.0-<platform>`）执行 `~/.lewis/cli/bin/lewis.js --daemon <socket>`
后台拉起 daemon（日志追加到 `~/.lewis/logs/daemon.log`），并复用已有 daemon。
连上后按 daemon 自报的 `version` + `buildId` 校验，不匹配则静默重启一次。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `LEWIS_DAEMON_SOCKET` | `~/.lewis/daemon.sock`（Windows 自动映射为用户级命名管道） | daemon socket 地址 |
| `LEWIS_BIN` | 共享副本 `~/.lewis/cli/bin/lewis.js`（由仓库内 `packages/cli` 发布；向上查找同级的 `packages/cli` / `packages/lewis` 布局） | 自动拉起 daemon 时执行的脚本，设置后跳过共享副本 |
| `LEWIS_BRIDGE_WORKDIR` | `~/.lewis/workspace`（不存在时自动创建） | 会话工作目录 |
| `LEWIS_BRIDGE_PERMISSION_MODE` | `bypassPermissions` | daemon 会话权限模式 |
| `LEWIS_BRIDGE_TIMEOUT_MS` | `0` | 可选的单回合墙钟硬上限（毫秒，默认 0 关闭）；设为非 0 才启用，超时会中断回合并发「lewis 超时（N 秒），已中断」 |
| `LEWIS_FEISHU_CREDS` | `~/.lewis/feishu.json` | 凭据文件路径 |
| `LEWIS_FEISHU_SESSIONS` | `~/.lewis/feishu-sessions.json` | 会话映射文件路径 |
| `LEWIS_FEISHU_MCP_PORT` | `0` | `sendFile` 进程内 MCP 服务固定端口；`0` 表示每次启动随机选空闲端口，非 0 端口被占用时自动回退到 `0` 并打一行 warning |

模型/网关凭据沿用 lewis CLI 自己的配置（例如 `LEWIS_API_KEY`（API key/网关 token）、
`LEWIS_BASE_URL`、`LEWIS_MODEL`、`LEWIS_FAST_MODEL` 等，见 `packages/cli/README.md`），桥本身不读取
也不硬编码 token。启动桥的 shell 里带上这些环境变量即可，桥拉起的 daemon 会继承它们。

## 行为说明

- **入站类型**：支持文本、图片（`image`）和文件（`file`）；其他类型（表情包/音频等）
  不进入会话，该 chat 空闲时回「暂不支持该消息类型（目前支持文本、图片和文件）」。
- **图片与文件下载**：图片和文件通过飞书 `messageResource.get` 下载到
  `os.tmpdir()/lewis-feishu/<chatId>/<messageId>/`（图片按时间戳命名，扩展名从响应
  `Content-Type` 推断；文件保留清洗后的原文件名，去掉路径部分）。图片作为
  `sendMessage.images`（`{ path, mimeType }`）传给 lewis，文件路径会追加到本轮
  `text` 末尾（`附件: <本地路径>`），模型可用工具读取；只有图片/文件没有文本时也会
  开启一轮。daemon 限制单次下载小于 100MB，暂不支持分片下载。下载失败（超限、权限、
  234043 等）不会崩溃，chat 空闲时回一条简短中文说明，日志记录错误码与消息。
  临时文件在回合结束后保留（模型可能继续引用），不会立即删除；目录不会自动清理。
- **回复格式**：优先 `post` + `md`（`zh_cn`），超过 3500 字自动分片；`post` 发送失败
  时退回 `text`。
- **流式推送**：回合输出由 daemon 的 JSON-RPC 通知驱动（`assistantMessageAdded` /
  `assistantContentUpdated` / `toolBlockUpdated` / `noticeAdded` /
  `assistantMessageDiscarded` / `loadingChange`），不再按固定间隔拉取
  `getMessages`；文本增量先缓冲，工具块等到非 streaming 的权威帧（`running` / `end`，
  或非流式路径的 `start`）到达时立即发送工具行并冲掉前置文本，`loadingChange(false)`
  时收尾。
  流式降级作废半截消息（`assistantMessageDiscarded`）时会丢弃该消息尚未发出的缓冲。
- **工具行**：每个工具只发一行 `**<tool>** <摘要>`，不发工具结果。摘要优先用 daemon
  下发的 `compactParams`，没有时回落到参数里的 `description`，两者都没有则只发
  `**<tool>**`。因为 `compactParams` 只在参数收全后随权威帧（`running` / `end`）下发，
  工具行会等这类非 streaming 帧到达后再发（streaming 增量帧不带 `compactParams`）。
  工具行在桥里并不单独发消息，而是并进下面的「过程卡」。
- **过程卡（过程进度）**：一个回合在还没遇到助手文本之前的经过——连续的工具调用，或者只是
  等模型开口——都写在一张飞书交互卡片里（`schema: 2.0`，`update_multi: true`），卡片只有
  一行，用 `im.message.patch` 原地更新，不做流式打字机效果：
  - 运行中：`**<当前工具摘要>** · 用时 12s`；还没有工具进入 `running` / `end` 时显示
    `正在思考 · 用时 12s`；回合里发生压缩时计时前面换成 `**压缩中**`（`**压缩中** · 用时 12s`），
    压缩结束后回到 `正在思考` / 工具行。摘要规则与 CLI focus view 一致：参数里带
    `description` 的工具只显示 `compactParams`（没有则显示 `description`），不显示工具名；
    否则显示 `工具名 + compactParams`；两者都没有就只显示工具名。`start` / `streaming` 阶段
    不会改写这一行；`Poll` 这种只是在等结果的调用也不占行，卡片停在上一个工具上。
  - 一旦出现助手文本（或回合结束 / 被中止，如超时、失联）就结算这张卡并停止计时：
    `4 次工具调用 · 用时 18s`（被中止是 `已中断 · 4 次工具调用 · 用时 18s`），没有工具调用的
    回合是 `思考完成 · 用时 3s`。助手文本作为普通消息单独发送，且卡片的结算一定排在它前面；
    下一段过程会另开一张新卡。卡片在回合开始就备好，但 1s 内就结束、连第一拍都没等到的回合
    不发卡。
  - 压缩在回合内不再单独发「开始压缩」「压缩结束」，只在回合外（没有活动回合）照旧发文本。
  - 更新时机：只有心跳在写卡——每秒一拍（内容没变就跳过，不发请求），第一拍建出消息，
    之后每拍 patch；所以卡片本身、新工具行和「用时」都跟着心跳、最多晚一个节拍出现。
    结算 / 打断 / 桥关闭时停掉心跳。
  - 降级：建卡或 `patch` 失败（含飞书 30KB 卡片上限）后不再更新这张卡，结算摘要改用普通
    文本消息发送。
- **排队（不打断）**：正在回复时又收到新消息不会中止当前回合，每条消息都带自己的
  图片/文件附件、按到达顺序送进 daemon 的队列（`sendMessage { text, images? }`，
  不再传 `force`）：普通文本在当前回合的下一个工具结果边界并入同一回合，斜杠/
  `!` 命令等当前回合结束后再执行。只有回合超时 / daemon 失联才会 `abortMessage`。
- **无活动回合的助手输出（后台任务唤醒）**：聊天没有活动回合时 daemon 自己起的那一轮
  （如 Bash `run_in_background` + `task_notification` 唤醒会话）同样会送到飞书：桥在
  `loadingChange(true)` 且无活动回合时开一个「自动回合」（不发 `sendMessage`、不伪造用户
  消息），其后的 `assistantMessageAdded` / `assistantContentUpdated` / `toolBlockUpdated` /
  `noticeAdded` 照常渲染（有过程卡就照常走卡），`loadingChange(false)` 时正常收尾；自动回合
  没有输出时不发「lewis 没有返回结果」这类兜底文案。已有活动回合时不另开回合，用户
  此时发新消息同样走排队，不会打断自动回合。
- **超时与存活性**：默认不按回合总时长杀回合（`LEWIS_BRIDGE_TIMEOUT_MS=0`），长任务
  可以一直跑，只由 daemon 的真实状态决定是否中断：
  - 链路断开：daemon socket 关闭 / daemon 进程退出时，活动回合立刻结束并提示
    「与 lewis daemon 的连接已断开，本回合已终止」；
  - 假活探测：会话有活动回合期间，桥每 30 秒用轻量无副作用 RPC
    （`listPendingPermissions`，纯内存查询、无需 session，不新增协议）探活一次，
    单次超时 10 秒；只有连续 3 次超时/传输失败才判定 daemon 失联，结束活动回合、
    提示「与 lewis daemon 失去响应，本回合已终止」并尝试 `abortMessage`。探活
    收到任何 JSON-RPC 响应（包括旧 daemon 对未知方法返回的 `-32601`）都算存活，
    不会误报；探活定时器在回合结束、中断和桥 shutdown 时清理，不会残留；
  - 回合总时长硬上限仍可通过 `LEWIS_BRIDGE_TIMEOUT_MS` 显式开启（opt-in）。
- **出站图片/文件（MCP 工具 `sendFile`）**：
  - 桥启动时默认在 `127.0.0.1` 上选一个空闲端口起进程内 MCP HTTP 服务（可用
    `LEWIS_FEISHU_MCP_PORT` 固定端口；端口被占用时回退到随机空闲端口并打一行 warning），
    启动日志会打印
    `feishu sendFile MCP server listening http://127.0.0.1:<port>/mcp/<chatId>`。
    每个 chat 对应一个端点 `/mcp/<chatId>`，chat 上下文由 URL 绑定，模型不需要知道或猜
    chatId。
  - 每个 chat 新建会话以及恢复会话时的 daemon `initialize` 都会带上
    `mcpServers: { feishu: { type: "http", url: "http://127.0.0.1:<port>/mcp/<chatId>" } }`。
    在会话里工具全名是 `mcp__feishu__sendFile`（MCP 服务名 `feishu`，工具名 `sendFile`）。
    需要 daemon 支持 `initialize.mcpServers`（本仓库已支持）。
  - 入参 `filePath: string | string[]`，必须是本机**绝对路径**。逐个校验路径是否绝对、
    是否存在、是否是普通文件/目录；非法路径会被跳过，发送失败不会吞错：工具返回
    `isError: true` 和具体原因，并列出哪些已发送、哪些跳过、哪些失败。多文件按数组顺序
    发送。
  - 分流规则：`.jpg/.jpeg/.png/.webp/.gif/.bmp/.ico/.tif/.tiff/.heic` 走图片消息
    （`POST /open-apis/im/v1/images`，`image_type=message`，≤10MB）；非图片走文件消息
    （`POST /open-apis/im/v1/files`，≤30MB）。图片超过 10MB 但不超过 30MB 时自动回退为
    文件消息（`file_type=stream`）；代码内 `sendFile(chatId, path, { asFile: true })` 可
    强制按文件发送。所有文件都不能是 0 字节，缺失/目录/0 字节/超限都会在本地直接给出
    含路径和原因的中文错误，不会静默失败。
  - 文件 `file_type` 按扩展名映射：`pdf→pdf`、`doc/docx→doc`、`xls/xlsx→xls`、
    `ppt/pptx→ppt`、`mp4→mp4`、`opus→opus`，其余（包括 txt/zip/图片回退等）为
    `stream`。非 OPUS 音频（如 mp3/wav）按 `stream` 发送，不做转码。
  - 上传使用 `fs.createReadStream`；飞书返回 `code !== 0` 或 HTTP 错误时会抛出带
    code/msg 的错误并作为工具失败返回。发送消息复用 `im/v1/messages`：
    `msg_type=image` + `content=JSON.stringify({ image_key })`，或 `msg_type=file` +
    `content=JSON.stringify({ file_key })`。
  - 已知限制：不做图片分辨率本地校验（GIF ≤ 2000x2000、其他 ≤ 12000x12000，超限由飞书
    接口报错）；不做音频转码。端口默认每次启动随机分配；桥重启后恢复/重连仍在 daemon
    内存里的常驻会话时，daemon 会按本次 `initialize` 下发的完整 `mcpServers` 声明对账并
    把变化的 server 断开重连到新地址，无需重建会话。想进一步避免地址变化可设置
    `LEWIS_FEISHU_MCP_PORT` 固定端口。
- **禁用的工具**：桥在每次 `initialize` 都带上 `disallowedTools`（daemon 原样转给
  `Agent.create`，工具管理器建表时就把它剔除，模型看不到也调不到），与 popo-bridge 同一
  策略：`AskUserQuestion`（飞书没有选项对话框，问了没人能答，去掉后模型改用文本提问）、
  `EnterPlanMode` / `ExitPlanMode`（计划模式要宿主审批，聊天会话没有这个界面）、
  `SendUserFile`（只把路径变成本机可点击，飞书里没有作用，发文件请用 MCP 的 `sendFile`）。
  注意会话在 daemon 里还活着时 `initialize` 走复用分支不重建工具表，新的名单要重开会话
  （删 `~/.lewis/feishu-sessions.json` 对应条目）或重启 daemon 才生效。
- **权限**：默认 `bypassPermissions`，正常情况下不会产生待审批请求。若极端情况下
  daemon 里出现挂起的权限请求（`listPendingPermissions` 可见），桥会在工具开始执行
  （`toolBlockUpdated` 的 `running`）时立即并做有限次延迟重查，发现挂起请求就
  **自动拒绝**并在聊天里提示「已自动拒绝权限请求：<工具名>」，不会静默卡住；模型收到
  拒绝理由后可以继续回合。它不是持续轮询 `getMessages`，回合结束或中断会清掉定时器。需要人工审批时请改用 CLI，或设置 `LEWIS_BRIDGE_PERMISSION_MODE` 为其它模式
  并自行处理（注意非 bypass 模式下工具调用会被自动拒绝）。

## 测试

```bash
cd packages/feishu
pnpm type-check
pnpm test
```

测试覆盖平台无关层（`src/bridge/`）与飞书 adapter：渲染/分片/会话映射/打断/权限拒绝/
存活性探测（长回合不误杀、连续探活失败判失联、断连报错、定时器清理）/可选硬超时/
daemon 封装（构造共享客户端、一次身份校验/断连后重验、并发去重、显式 session 透传、
真实 socket 集成：匹配不重启 / 过期重启一次），注入 fake 客户端后的图片/文件
下载与失败分支，出站 `sendImage`/`sendFile`（上传调用、`msg_type` 与 content JSON、
`file_type` 映射、大小/路径/飞书错误码失败分支、图片回退为文件），初始化携带
`mcpServers`（新建与 restore 路径），以及 `sendFile` MCP 工具（单/多路径、按 chat
绑定、图片/文件分流、非法路径与部分失败上报、端口生命周期）；不连接真实飞书或真实模型。
