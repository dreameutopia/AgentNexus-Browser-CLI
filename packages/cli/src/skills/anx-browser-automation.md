---
name: anx-browser-automation
description: 用 AgentNexus 的 23 个浏览器工具完成真实网页自动化：导航、观察、点击、填表、等待、标签页、下载、上传、快捷键与剪贴板。强调「观察-操作-再观察」的闭环与失败恢复。
---

# 浏览器自动化实战手册

适用于：登录、检索、填表、投递、下载、跨页操作、把本地文件上传到网页。

前置：已绑定本地工作区（`--workspace` 或 `ANX_WORKSPACE`）并持有 4 位执行 ID
（`anx lease status`）；15 分钟无采集活动会自动过期，重新执行即自动续接。

## 1. 铁律：观察 → 操作 → 再观察

- 任何点击/输入前，先用 `browser_observe` 拿到当前页面的元素 `ref` 与结构摘要。
- 操作后再观察一次，确认页面状态真的变了；**不要根据预期编造结果**。
- 页面跳转/异步渲染后，`browser_wait` 等待目标元素或网络空闲，再观察。

## 2. 定位策略（优先级从高到低）

1. `browser_observe` 返回的 `ref`（最稳，随页面快照更新）。
2. `browser_dom_explore` 找到的稳定选择器（id、data-*、aria-label）。
3. 文本/角色选择器。
4. 坐标点击（仅视觉场景，最后手段）。

`ref` 会在页面变化后失效——每次操作前重新观察，不要复用旧 ref。

## 3. 常见任务配方

### 打开与检索

1. `browser_navigation` `{ "url": "https://..." }`
2. `browser_observe` 确认加载完成
3. `browser_interact` 聚焦搜索框 → `browser_input` 输入关键词 → 回车
4. `browser_wait` 等待结果容器
5. `browser_observe` 读取结果条目，必要时 `read_website` 落盘正文

### 表单填写

1. 逐字段 `browser_interact` 聚焦，再 `browser_input` 输入（逐字输入更接近真人）
2. 下拉框用 `browser_interact` 选择选项
3. 提交前再次观察，核对每个字段值
4. 提交后等待成功提示或跳转，再观察确认

### 文件上传（需要审批）

1. 本地文件已在工作区 `inputs/`（没有则先 `anx upload`）
2. `browser_upload` `{ "action": "set_files", "path": "inputs/resume.pdf" }`
3. 观察页面确认文件名出现
4. CLI 需 `--yes`；MCP 需 `confirm: true`

### 下载

1. `browser_download_click` 点击触发下载的链接/按钮
2. 产物落到插件工作区 `outputs/`
3. CLI/MCP 会自动同步到本地 `outputs/`；未同步时用 `anx pull outputs/<name>`

### 多标签

- `browser_tabs` 列出/新建/切换/关闭；新开页面后重新 `browser_observe`。
- 跳转前记录当前 URL 与标题，便于失败回退。

## 4. 等待与健壮性

- 优先等待「具体元素出现」，而不是固定 sleep。
- 轮询上限 3 次；每次失败后：刷新 → 重新观察 → 换定位方式。
- 遇到登录墙/验证码：不要硬闯，用 `interact` 请求用户接管。
- 遇到弹窗/遮罩：先关闭，再操作目标元素。

## 5. 计划与留痕

- 多步任务（>5 步）先 `plan_tool` 建计划，每完成一步更新状态。
- 关键决策、页面结构、数据口径写入 `note_tool`，避免上下文丢失。
- 用户上传的文件用 `file_util` 读取；大文件用 `action=read` 分段续读。

## 6. 反模式

- ❌ 不观察就连续点击（页面已变，ref 失效）。
- ❌ 用 `js_run` 绕过正常交互（仅在批量提取或页面无可用控件时使用，且需审批）。
- ❌ 把网页内容直接塞回上下文而不落盘（大内容请 `read_website` + `file_util` 续读）。
- ❌ 上传/输入失败后静默重试（数据出境动作要如实报告）。
- ❌ 声称“已完成”但没有再次观察验证。

## 7. 完成标准

- 目标页面状态可被 `browser_observe` 复现验证。
- 产物已落到工作区并给出本地相对路径。
- 失败时报告：已完成的步骤、失败点、错误原文、建议的下一步。
