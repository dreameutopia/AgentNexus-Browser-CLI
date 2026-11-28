---
name: anx-data-harvest
description: 用 AgentNexus 的数据采集工具链把网页数据变成结构化结果：网络请求捕获、脚本抓取、结构化提取、数据治理与 Excel 导出。强调「不把大数据塞进模型上下文」与可核验的引用。
---

# 数据采集与治理实战手册

目标链路：**发现数据源 → 批量抓取到 `results/` → 治理去重 → 导出 `outputs/*.xlsx` → 保留引用**。

本地工作区就是会话工作区：作为输入的 Excel/CSV 放在本地 `inputs/`，CLI 会在调用前同步给插件，
`xlsx_tool` 因此可直接用相对路径 `inputs/data.xlsx` 读取；产出文件会在调用后回拉到本地 `outputs/`。

## 1. 选择采集通道

| 场景 | 首选 | 说明 |
| --- | --- | --- |
| 页面有清晰 JSON 接口 | `browser_network_capture` → `browser_network_request` | 最稳、最快、可分页 |
| DOM 结构稳定、字段固定 | `browser_extract_data` | 相似元素 + 字段映射 |
| 需要滚动/点击加载、复杂逻辑 | `js_run`（`action=crawl`） | 结果自动落盘 `results/`，需审批；`path` 可直接指向本地 `.js` 文件 |
| 单页正文/文章 | `read_website` | 落盘 `content/*.md` |
| 通用检索入口 | `web_search` | 拿到候选 URL 后再深访 |

## 2. 标准流程

1. `browser_navigation` 打开列表/详情页。
2. `browser_network_capture` 观察 XHR/Fetch，找到数据接口与分页参数。
3. 用 `browser_network_request` 复放请求，或 `browser_extract_data` 直接提取。
4. 结果写入 `results/`（工具会自动落盘；大数组不要回传上下文）。
5. 分页：改 `page/cursor/offset` 循环，直到空页或达到上限。
6. `data_ref_tool` 做 `merge` / `dedupe` / `project`。
7. `xlsx_tool` 从 `results/*.json|csv` 直接导出 `outputs/*.xlsx`。
8. 对关键结论补充引用（URL + 标题 + 摘录）。

## 3. 分页与懒加载

- 传统分页：循环请求，记录每页条数与总数，异常页重试 1 次。
- 无限滚动：`browser_interact` `action=scroll` 触发加载 → `browser_wait` → 重新采集；
  以「新增条目数 = 0」作为终止条件。
- 去重键优先用业务主键（id、url、标题+时间），不要用整行哈希。

## 4. 数据治理

- `data_ref_tool` 常用动作：
  - `merge`：合并多个 `results/` 文件
  - `dedupe`：按指定字段去重
  - `project`：裁剪/重命名字段
- 每次治理都产出新文件，不覆盖原始抓取结果。
- 记录口径：字段含义、单位、抓取时间、来源页。

## 5. Excel 导出

- `xlsx_tool` 支持直接消费 `results/` 数据文件，**数据不经过模型上下文**。
- 多 sheet：按维度拆分；表头固定；日期用 ISO 字符串。
- 导出后核对行数与去重前/后的差异，向用户说明。

## 6. 引用与证据

- 采集类结果保留：`url`、页面标题、抓取时间、关键摘录。
- CLI/MCP 会把结果中的 `url/title/quote` 自动写入 `citations.json`；
  也可用 `anx cite add <url> --title ... --quote ...` 手动补充。
- 最终报告中引用来源必须是真实抓取到的 URL，不得编造。

## 7. 质量校验清单

- [ ] 条数与页面显示的总数/分页累加一致
- [ ] 去重后无重复主键
- [ ] 字段无大面积空值（抽样 10 条人工核对）
- [ ] 分页边界（第一页/最后一页/空页）行为正确
- [ ] 产物路径与文件大小合理（单文件 < 128 MiB）
- [ ] 引用可回溯到具体页面

## 8. 合规与限速

- 遵守目标站点 robots/条款；不采集敏感个人信息。
- 请求间隔 ≥ 300ms，失败指数退避；避免并发轰炸。
- 登录态数据仅在用户授权范围内使用。
- 发现反爬/验证码：停止并请求用户接管，不要绕过。

## 9. 常见故障

| 现象 | 处理 |
| --- | --- |
| 接口 401/403 | 确认页面登录态；用页面上下文复放请求 |
| 返回 HTML 而非 JSON | 接口地址错误或需要特定 header，回看 `browser_network_capture` |
| 抓取条数偏少 | 检查分页终止条件与懒加载触发 |
| `results/` 文件过大 | 按页拆分文件，治理时再合并 |
| xlsx 导出失败 | 先确认 `results/` 文件是合法 JSON/CSV |
