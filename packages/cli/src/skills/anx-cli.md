---
name: anx-cli
description: 通过 AgentNexus Browse CLI（anx）在本地工作区与浏览器插件之间执行网页操作、文件上传与数据采集。适用于需要驱动真实浏览器、读写会话工作区、把网页产物落到本地文件的场景。
---

# AgentNexus Browse CLI（anx）

`anx` 是一个本地 CLI + MCP 服务：它把「浏览器插件」暴露的 23 个网页工具接到你的工作区上。
你可以像调用本地命令一样驱动真实浏览器，并把页面内容、下载文件、采集结果落到当前会话目录。

## 1. 核心模型

- **一次会话 = 一个工作区目录**。目录结构固定：

  ```
  <workspace>/
    inputs/       用户给的文件（上传到网页前先放这里）
    outputs/      工具产出的交付物（下载、导出）
    results/      数据采集/脚本抓取的中间结果
    content/      read_website 落盘的网页正文
    references/   参考资料
    scripts/      js_run 保存的脚本
    .anx/         session.json / manifest.json / lease.json / audit.log（不要手改）
    citations.json 页面引用
  ```

- **路径约定**：所有工具参数里的文件路径都是**工作区相对路径**（POSIX 风格，如 `results/page-1.json`），不是宿主机绝对路径。
- **默认会话**：`ANX_HOME/sessions/default`；用 `--workspace <dir>` 把任意目录当成一次独立会话。
- **一次执行 ID = 一次会话**：每个执行 ID 绑定的本地文件夹就是该会话的工作区。

## 2. 执行权限（执行租约）

浏览器同一时刻只接受**一个**执行者，因此每次执行前要先申请执行权限。

- **必须绑定本地工作区**：`anx call` / `anx upload` / `anx pull` / `anx mcp` 都必须显式指定
  `--workspace <dir>` 或环境变量 `ANX_WORKSPACE=<dir>`；目录不存在会自动创建。
- **申请成功返回 4 位执行 ID**（如 `K7M2`，字母表排除 `I/O/0/1`），它就是本次执行的凭证，
  同时持久化在 `<workspace>/.anx/lease.json`，后续命令自动续接同一个执行 ID。
- **单执行者**：若插件侧边栏已有会话任务在运行，或执行权限已被其他 CLI 持有，申请会被拒绝：
  - `SIDEPANEL_BUSY` —— 侧边栏任务运行中，等它结束后再试；
  - `LEASE_HELD` —— 已被其他执行 ID 占用，先让对方 `anx lease release`。
- **15 分钟空闲过期**：最后一次工具调用（含工作区读写）之后超过 15 分钟无任何采集活动，
  执行 ID 自动过期；再次执行会自动重新申请（优先复用原执行 ID）。
- **侧边栏遮罩**：只要 CLI 持有有效执行 ID，打开插件侧边栏会出现遮罩层，显示执行 ID 与过期倒计时，
  用户可点击「解除执行权限」立即回收。

```bash
anx lease status     # 查看当前执行 ID、绑定的工作区与过期剩余时间
anx lease release    # 主动释放本工作区持有的执行权限
anx status           # 也会显示执行租约
```

## 3. 启动与连接

```bash
anx status          # 查看 daemon / 插件连接 / 工具数量 / 执行租约
anx connect         # 打开连接页，让插件切换到本机 daemon（非默认端口时必需）
anx doctor          # 环境自检
anx stop            # 停止后台 daemon
```

插件默认连接 `ws://localhost:52715`。若该端口被占用，daemon 会退到 `52716-52720`，
此时必须运行 `anx connect` 并在浏览器中保持连接页打开几秒。

## 4. 会话与工作区

```bash
anx session new <name>        # 新建并切换
anx session use <id>
anx session list
anx session current
anx session rm <id> --force

anx --workspace ./job-2026-11 ...   # 临时指定工作区（= 一次会话）
```

在 MCP 模式下，工作区由 MCP 配置里的 `ANX_WORKSPACE` 或 `--workspace` 决定，未配置会直接报错退出。

### 本地工作区 ↔ 插件工作区双向镜像

插件里的工具（`xlsx_tool`、`js_run`、`file_util`、`read_website` 等）只能访问插件会话工作区，
而 CLI 的执行 ID 绑定的是**本地文件夹**。CLI 会自动做双向同步，使二者语义等价：

1. **调用前推送**：把本地工作区新增/变更的文件推到插件会话工作区，
   因此 `xlsx_tool` 可以直接用相对路径读你放在 `inputs/` 的 Excel。
2. **调用后回拉**：把工具新产出/修改的文件拉回本地工作区，
   所以生成的结果文件一定能在本地 `outputs/`、`results/` 里找到。

`.anx/`、`citations.json`、`node_modules/`、`.git/` 不参与同步。脚本按 mtime 判断是否变更，
即使改写后字节数相同也会重新推送，避免执行到旧脚本。

## 5. 作为 MCP 使用（推荐给 Agent）

`.mcp.json` / `claude_desktop_config.json` / 其他 MCP 客户端：

```json
{
  "mcpServers": {
    "agentnexus": {
      "command": "npx",
      "args": ["-y", "@agentnexus/browse-cli", "mcp"],
      "env": { "ANX_WORKSPACE": "." }
    }
  }
}
```

MCP 暴露：

- 23 个工具（名称与插件完全一致，见第 7 节）
- Resources：`anx://workspace/<path>`、`anx://artifact/<path>`、`anx://cite/<id>`

`ANX_WORKSPACE` 必须指向本地工作区（`anx init` 会自动写入）。每次工具调用都会确认执行权限：
空闲过期后自动重新申请，被其他 CLI 占用则明确拒绝。
工作区类工具依赖插件「宿主会话」与「执行租约」能力；老插件会降级为纯页面工具，
此时 `read_website`、`file_util`、`js_run` 等会返回 `WORKSPACE_CONTEXT_REQUIRED`。

## 6. CLI 命令

```bash
anx tools                              # 列出 23 个工具及注册状态
anx call <tool> '<json>'               # 直接调用
anx call browser_navigation '{"url":"https://example.com"}'
anx call browser_observe               # 无参数
anx call js_run --args-file ./args.json --yes
# 执行脚本：path 支持工作区相对路径，也直接支持本地 .js 文件（自动复制进 scripts/）
anx call js_run '{"action":"run","path":"scripts/collect.js"}' --yes
anx call js_run '{"action":"run","path":"D:/work/job/collect.js"}' --yes
anx upload ./resume.pdf --as inputs/resume.pdf
anx pull                               # 列出插件工作区文件
anx pull results/data.json             # 拉回本地工作区
anx pull --all
anx cite list | add <url> --title ... | rm <id>
anx tools --json
anx status --json
```

- 需要审批的工具：`browser_upload`、`browser_input`、`js_run`。CLI 需加 `--yes`；
  MCP 需在参数里传 `confirm: true`，或启动时设置 `ANX_APPROVE=1`。
- `anx call` 成功后会**自动**把结果里出现的 `outputs/ results/ content/ ...` 产物拉回本地工作区，
  并记录页面引用到 `citations.json`。可用 `--no-pull` 关闭。

## 7. 23 个工具速查

| 分组 | 工具 |
| --- | --- |
| 观察 | `browser_observe` `browser_get_page_info` `browser_dom_explore` `browser_wait` |
| 操作 | `browser_interact` `browser_navigation` `browser_tabs` `browser_input` |
| 文件/下载 | `browser_download_click` `browser_upload` |
| 检索 | `web_search` |
| 采集 | `browser_network_capture` `browser_network_request` `browser_extract_data` `js_run` |
| 数据治理 | `data_ref_tool` `xlsx_tool` |
| 工作区 | `read_website` `file_util` |
| 协作 | `interact` `plan_tool` `note_tool` `skill_tool` |

`interact` 在 CLI/MCP 中不会真的弹窗，而是返回 `{ needsUserInput: true, ... }`，
由你转述给用户并在拿到答复后继续。

## 8. 标准工作流

1. 绑定工作区：`--workspace` 或 `ANX_WORKSPACE`，并确认 `anx lease status` 拿到 4 位执行 ID。
2. `browser_navigation` 打开目标页。
3. `browser_observe` 看页面（截图/元素 ref/结构摘要）。
4. `browser_interact` 操作（点击/输入/滚动）。
5. 再次 `browser_observe` 验证结果，不要凭猜测继续。
6. 需要正文 → `read_website`（落盘 `content/*.md`）。
7. 需要数据 → 见 `anx-data-harvest` 技能。
8. 需要交付物 → 放到 `outputs/` 并告知用户本地路径。

## 9. 安全与边界

- 只绑定 `127.0.0.1`；客户端通道使用一次性 token（`~/.agentnexus/browse-cli/daemon.json`）。
- 工作区路径会做 realpath 校验，禁止 `..`、盘符、符号链接逃逸。
- 单文件 128 MiB、单会话 256 MiB、最多 2048 条目。
- 数据出境动作（上传/脚本/输入）必须显式确认，不要绕过。
- 执行权限是全局独占的：不要尝试用第二个执行 ID 抢占；需要并行时先结束当前执行。
- 不修改、不删除插件原有 WS 逻辑；CLI 与桌面端可以并存，但同一端口只能有一个监听者。

## 10. 故障排查

| 现象 | 处理 |
| --- | --- |
| `浏览器插件未连接` | `anx status` → `anx connect` → 保持连接页打开 |
| 插件连接的端口不是 daemon 端口 | 运行 `anx connect` 重定向 |
| `必须绑定本地工作区` | 传 `--workspace <dir>` 或设 `ANX_WORKSPACE` |
| `[SIDEPANEL_BUSY]` | 侧边栏有任务在运行，等它结束再执行 |
| `[LEASE_HELD]` | 执行权限被其他 CLI 占用；让对方 `anx lease release` |
| `[LEASE_EXPIRED]` | 空闲超 15 分钟已过期，重新执行即可自动续接 |
| `WORKSPACE_CONTEXT_REQUIRED` | 升级插件到支持 host-session / lease 的版本 |
| `工具未在 CLI 白名单内` | 不在 23 工具集合内，改用白名单内工具 |
| 拉取文件超时 | 文件可能超过 32 MiB；用 `js_run`/`data_ref_tool` 分片产出 |
| daemon 端口冲突 | `anx stop` 后重试，或 `anx serve --port 52800` |

## 11. 输出纪律

- 面向用户的最终答复中，给出**本地工作区文件路径**，而不是插件内部路径。
- 引用网页时保留 URL 与标题；必要时用 `anx cite` 查询。
- 不要编造工具结果；失败时如实说明错误与已完成步骤。
