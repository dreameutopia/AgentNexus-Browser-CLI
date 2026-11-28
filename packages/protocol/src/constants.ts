/**
 * 协议常量：端口、消息类型、工具白名单。
 *
 * 本文件是 CLI 与插件之间的唯一契约来源。插件侧新增能力一律「可选」：
 * 老插件忽略未知上行消息、CLI 在缺少能力时自动降级。
 */

export const PROTOCOL_VERSION = '1.0.0';

/** 插件默认中转端口（与桌面端 Electron browserProxyPort 一致） */
export const DEFAULT_RELAY_PORT = 52715;

/** 默认端口被占用时的候选范围（闭区间） */
export const PORT_FALLBACK_START = 52716;
export const PORT_FALLBACK_END = 52720;

/** 插件单次工具执行超时（插件侧硬编码 600s，这里略短以便拿到结构化错误） */
export const TOOL_TIMEOUT_MS = 600_000;

/** 插件并发上限（与 ToolExecutor 保持一致） */
export const MAX_CONCURRENT_TOOL_CALLS = 4;

/** 单帧文本消息上限：2 MiB（插件侧限制） */
export const MAX_TEXT_FRAME_BYTES = 2 * 1024 * 1024;

/** 二进制帧上限：32 MiB（桌面端限制） */
export const MAX_BINARY_FRAME_BYTES = 32 * 1024 * 1024;

/** 工作区配额（与插件 Workspace 保持一致） */
export const WORKSPACE_MAX_FILE_BYTES = 128 * 1024 * 1024;
export const WORKSPACE_MAX_TOTAL_BYTES = 256 * 1024 * 1024;
export const WORKSPACE_MAX_ENTRIES = 2048;

/** 插件握手超时 */
export const PLUGIN_HELLO_TIMEOUT_MS = 10_000;

/** 执行租约：最后一次工具调用/采集后 15 分钟无活动即过期 */
export const LEASE_TTL_MS = 15 * 60 * 1000;

/** 执行凭证：4 位短 ID（排除易混淆字符） */
export const EXECUTION_ID_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const EXECUTION_ID_LENGTH = 4;

export function isExecutionId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length === EXECUTION_ID_LENGTH
    && [...value].every(char => EXECUTION_ID_ALPHABET.includes(char));
}

export function generateExecutionId(random: () => number = Math.random): string {
  let id = '';
  for (let index = 0; index < EXECUTION_ID_LENGTH; index += 1) {
    id += EXECUTION_ID_ALPHABET[Math.floor(random() * EXECUTION_ID_ALPHABET.length)];
  }
  return id;
}

/** 插件心跳（HELLO）周期 */
export const PLUGIN_HEARTBEAT_MS = 30_000;

/**
 * 两个预置智能体（文本通用助手 + 数据采集助手）暴露的工具全集，
 * 共 23 个。与插件 utils/tools/tool-presets.ts 的 automation + 核心层
 * + dataHarvest 增量严格同源；插件升级导致注册表变化时按交集收敛。
 */
export const TOOL_WHITELIST = [
  // ── 文本通用助手（automation 场景） ──
  'browser_observe',
  'browser_interact',
  'browser_download_click',
  'browser_dom_explore',
  'browser_tabs',
  'browser_navigation',
  'browser_get_page_info',
  'web_search',
  'browser_wait',
  // ── 会话核心层（无条件注入） ──
  'interact',
  'read_website',
  'plan_tool',
  'note_tool',
  'file_util',
  'js_run',
  'skill_tool',
  'browser_input',
  'browser_upload',
  // ── 数据采集助手增量 ──
  'browser_network_capture',
  'browser_extract_data',
  'browser_network_request',
  'data_ref_tool',
  'xlsx_tool',
] as const;

export type WhitelistedTool = (typeof TOOL_WHITELIST)[number];

export const TOOL_WHITELIST_SET: ReadonlySet<string> = new Set(TOOL_WHITELIST);

/**
 * 需要「用户在场审批」的工具：CLI 默认 fail-closed，
 * 只有显式 `--yes` 或 MCP 侧 `approved: true` 才放行。
 */
export const APPROVAL_REQUIRED_TOOLS: ReadonlySet<string> = new Set([
  'browser_upload',
  'browser_input',
  'js_run',
]);

/** 插件（服务端）-> CLI 的原始上行消息类型（插件侧已存在） */
export const EXTENSION_MESSAGE = {
  TOOL_REGISTRATION: 'TOOL_REGISTRATION',
  TOOL_EXECUTION_RESPONSE: 'TOOL_EXECUTION_RESPONSE',
  VISION_ACTION_RESPONSE: 'VISION_ACTION_RESPONSE',
  FILE_METADATA: 'FILE_METADATA',
  HEARTBEAT: 'HEARTBEAT',
  PLUGIN_HELLO: 'PLUGIN_HELLO',
  // 新增（可选能力）
  HOST_SESSION_OPENED: 'HOST_SESSION_OPENED',
  HOST_SESSION_CLOSED: 'HOST_SESSION_CLOSED',
  HOST_WORKSPACE_LIST_RESULT: 'HOST_WORKSPACE_LIST_RESULT',
  HOST_FILE_PUSH_RESULT: 'HOST_FILE_PUSH_RESULT',
  HOST_LEASE_ACQUIRED: 'HOST_LEASE_ACQUIRED',
  HOST_LEASE_DENIED: 'HOST_LEASE_DENIED',
  HOST_LEASE_RELEASED: 'HOST_LEASE_RELEASED',
  HOST_LEASE_STATUS_RESULT: 'HOST_LEASE_STATUS_RESULT',
  ERROR: 'ERROR',
} as const;

/** CLI -> 插件的下行消息类型（绝大多数包在 RELAY_DOWNLINK_FRAME.inner 中） */
export const PLUGIN_MESSAGE = {
  TOOL_EXECUTION_REQUEST: 'TOOL_EXECUTION_REQUEST',
  TOOL_EXECUTION_CANCEL: 'TOOL_EXECUTION_CANCEL',
  // 新增（可选能力）
  HOST_SESSION_OPEN: 'HOST_SESSION_OPEN',
  HOST_SESSION_CLOSE: 'HOST_SESSION_CLOSE',
  HOST_WORKSPACE_LIST: 'HOST_WORKSPACE_LIST',
  HOST_WORKSPACE_READ: 'HOST_WORKSPACE_READ',
  HOST_FILE_PUSH: 'HOST_FILE_PUSH',
  HOST_LEASE_ACQUIRE: 'HOST_LEASE_ACQUIRE',
  HOST_LEASE_TOUCH: 'HOST_LEASE_TOUCH',
  HOST_LEASE_RELEASE: 'HOST_LEASE_RELEASE',
  HOST_LEASE_STATUS: 'HOST_LEASE_STATUS',
} as const;

/** 中转下行包装（与桌面端 local-server 完全一致） */
export const RELAY_DOWNLINK_FRAME = 'RELAY_DOWNLINK_FRAME';
export const RELAY_REQUEST_REREGISTER = 'RELAY_REQUEST_REREGISTER';

/** 插件可选能力标识；CLI 据此决定启用哪些工作区通道 */
export const CAPABILITY = {
  HOST_SESSION: 'host-session',
  FILE_PUSH: 'file-push',
  WORKSPACE_PULL: 'workspace-pull',
  CHAT_CONTEXT: 'chat-context',
  /** 执行租约：4 位执行凭证 + 15 分钟空闲过期 + 侧边栏遮罩 */
  LEASE: 'lease',
} as const;

export type Capability = (typeof CAPABILITY)[keyof typeof CAPABILITY];

/** CLI 侧认为可用的能力集合（老插件无 capabilities 字段） */
export const BASELINE_CAPABILITIES: readonly Capability[] = [];
