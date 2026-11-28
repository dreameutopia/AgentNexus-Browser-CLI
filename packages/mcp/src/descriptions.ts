/**
 * 23 个工具的中文说明（插件未连接时的兜底描述）。
 * 插件连接后以插件 TOOL_REGISTRATION 的 description/inputSchema 为准。
 */
export const TOOL_DESCRIPTIONS: Record<string, string> = {
  browser_observe: '观察当前页面：截图/结构摘要/可交互元素清单。操作前先观察，操作后再观察确认。',
  browser_interact: '在当前页面执行点击、输入、选择、滚动等交互（按 ref 或选择器定位）。',
  browser_download_click: '点击触发下载的链接/按钮，下载文件会落到当前会话工作区（outputs/）。',
  browser_dom_explore: '探索 DOM 结构：查找相似元素、提取选择器、查看元素属性，用于构造结构化采集。',
  browser_tabs: '管理标签页：列出、新建、切换、关闭、刷新，以及窗口树枚举。',
  browser_navigation: '导航到指定 URL，或后退/前进/刷新。',
  browser_get_page_info: '读取页面标题、URL、加载状态、诊断信息（不含正文）。',
  web_search: '通用网页搜索（bing/baidu），返回结果列表；需要打开结果时用 browser_navigation。',
  browser_wait: '等待页面元素出现、网络空闲或固定时长，用于异步渲染与懒加载。',
  browser_network_capture: '被动捕获页面网络请求（CDP Network 域），用于发现数据接口。',
  browser_extract_data: '按结构化规则从页面批量提取数据（相似元素 + 字段映射）。',
  browser_network_request: '直接发起 HTTP 请求（复用页面上下文），适合已知 JSON 接口的数据采集。',
  data_ref_tool: '数据治理：merge / dedupe / project / 排序等，产物写入 results/，不经过模型上下文。',
  xlsx_tool: '读写 Excel：将 results/ 中的数据集直接导出为 .xlsx，或读取用户上传的表格。',
  interact: '向用户发起交互征询（选择/确认/补充信息）。在 CLI 中会返回 needsUserInput，由宿主 Agent 转述给用户。',
  read_website: '读取当前页面正文并落盘为 content/*.md（单页 3000 字符，续读用 file_util action=read）。',
  plan_tool: '维护任务计划：创建/更新步骤与状态，适合多步自动化任务。',
  note_tool: '记录工作笔记：关键发现、待办、数据口径，随会话持久化。',
  file_util: '工作区文件操作：读/写/列目录/追加/查找替换，路径为工作区相对路径。',
  js_run: '在页面执行 JavaScript（run/crawl），结果自动落盘 results/；适合批量抓取。',
  skill_tool: '加载/查询会话技能（SKILL.md）。',
  browser_input: '向页面输入文本/快捷键/剪贴板粘贴，是“把数据写进目标页面”的终局动作。',
  browser_upload: '把工作区 inputs/ 中的文件上传到网页文件选择框（set_files）。属数据出境动作，需要显式确认。',
};

/** 无 schema 时的宽松入参定义（插件连接后会被真实 schema 替换） */
export const PERMISSIVE_INPUT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
} as const;
