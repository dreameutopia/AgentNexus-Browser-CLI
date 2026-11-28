import type { Capability } from './constants.js';

// ───────────────────────── 插件侧既有协议 ─────────────────────────

export interface PluginHelloPayload {
  browserUuid: string;
  pluginVersion: string;
  userAgent?: string;
  platform?: string;
  /** 新增可选字段：插件支持的可选通道能力 */
  capabilities?: Capability[];
}

export interface DynamicToolParameter {
  name: string;
  type: string;
  description: string;
  required: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters?: DynamicToolParameter[];
  inputSchema?: Record<string, unknown>;
  source?: { key: string; version: string; publisher: string; digest: string };
}

export interface ToolRegistrationPayload {
  tools: ToolDefinition[];
}

export interface ToolExecutionPayload {
  toolName: string;
  arguments: Record<string, unknown>;
  connectorId?: number;
  connectorWindowId?: number;
  /** 新增可选字段：宿主会话 id（工作区上下文） */
  chatId?: string;
}

export interface ToolExecutionResponsePayload {
  success: boolean;
  result?: unknown;
  error?: string;
}

export interface FileMetadataPayload {
  fileName: string;
  fileSize: number;
  /** 新增可选字段：文件在工作区中的相对路径 */
  path?: string;
  mime?: string;
}

// ───────────────────────── 宿主会话（可选能力） ─────────────────────────

export interface HostSessionOpenPayload {
  sessionId: string;
  title?: string;
  /** 本地工作区绝对路径（仅用于展示与审计，插件不直接访问） */
  workspaceRoot?: string;
}

export interface HostSessionOpenedPayload {
  sessionId: string;
  chatId: string;
  title: string;
  capabilities: Capability[];
}

export interface HostWorkspaceEntry {
  path: string;
  size: number;
  mtime?: number;
  type: 'file' | 'dir';
}

export interface HostWorkspaceListPayload {
  sessionId: string;
}

export interface HostWorkspaceListResultPayload {
  sessionId: string;
  entries: HostWorkspaceEntry[];
}

export interface HostWorkspaceReadPayload {
  sessionId: string;
  path: string;
}

export interface HostFilePushPayload {
  sessionId: string;
  /** 工作区内相对路径，必须落在 inputs/ 下 */
  path: string;
  name?: string;
  size: number;
  mtime?: number;
}

export interface HostFilePushResultPayload {
  sessionId: string;
  path: string;
  size: number;
}

// ───────────────────────── 执行租约 ─────────────────────────

export interface LeaseInfo {
  /** 4 位执行凭证 */
  executionId: string;
  /** 执行 = 会话（插件侧宿主会话 id） */
  sessionId: string;
  chatId: string;
  title: string;
  /** 绑定的本地工作区绝对路径（仅展示与审计，插件不直接访问） */
  workspaceRoot: string;
  acquiredAt: number;
  lastActivityAt: number;
  expiresAt: number;
  ttlMs: number;
}

export interface LeaseAcquirePayload {
  /** 已有执行凭证时携带，用于同会话续接；不同 ID 会被拒绝 */
  executionId?: string;
  workspaceRoot: string;
  title?: string;
}

export interface LeaseTouchPayload {
  executionId?: string;
  chatId?: string;
}

export interface LeaseReleasePayload {
  executionId?: string;
}

export interface LeaseDeniedPayload {
  code: 'LEASE_HELD' | 'SIDEPANEL_BUSY' | 'INVALID_WORKSPACE' | 'UNSUPPORTED';
  message: string;
  holder?: LeaseInfo;
}

// ───────────────────────── CLI <-> daemon 协议 ─────────────────────────

export interface DaemonLock {
  port: number;
  token: string;
  pid: number;
  version: string;
  startedAt: number;
}

export interface DaemonStatus {
  version: string;
  protocolVersion: string;
  port: number;
  pid: number;
  startedAt: number;
  extension: {
    connected: boolean;
    browserUuid?: string;
    pluginVersion?: string;
    capabilities: Capability[];
    toolCount: number;
  };
  calls: {
    inflight: number;
    completed: number;
    failed: number;
  };
  workspaceSessions: number;
  lease: LeaseInfo | null;
}

export interface DaemonToolInfo {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

export type ClientMessage =
  | { type: 'CLIENT_HELLO'; client?: string; version?: string }
  | { type: 'STATUS' }
  | { type: 'TOOLS' }
  | { type: 'CALL'; id: string; tool: string; args?: Record<string, unknown>; timeoutMs?: number; chatId?: string }
  | { type: 'CANCEL'; id: string }
  | { type: 'UPLOAD_BEGIN'; id: string; name: string; size: number; sessionId?: string; path?: string }
  | { type: 'WORKSPACE_LIST'; id: string; sessionId?: string }
  | { type: 'WORKSPACE_PULL'; id: string; sessionId?: string; path: string }
  | { type: 'SESSION_OPEN'; id: string; sessionId: string; title?: string; workspaceRoot?: string }
  | { type: 'SESSION_CLOSE'; id: string; sessionId?: string }
  | { type: 'LEASE_ACQUIRE'; id: string; executionId?: string; workspaceRoot: string; title?: string }
  | { type: 'LEASE_STATUS' }
  | { type: 'LEASE_RELEASE'; id: string; executionId?: string }
  | { type: 'PING' };

export type DaemonMessage =
  | { type: 'HELLO'; protocolVersion: string; version: string; port: number }
  | { type: 'STATUS_RESULT'; data: DaemonStatus }
  | { type: 'TOOLS_RESULT'; tools: DaemonToolInfo[] }
  | { type: 'CALL_RESULT'; id: string; success: boolean; result?: unknown; error?: string; durationMs: number }
  | { type: 'UPLOAD_RESULT'; id: string; success: boolean; path?: string; error?: string }
  | { type: 'WORKSPACE_LIST_RESULT'; id: string; success: boolean; entries?: HostWorkspaceEntry[]; error?: string }
  | { type: 'WORKSPACE_PULL_RESULT'; id: string; success: boolean; path?: string; size?: number; error?: string }
  /** 紧随其后的二进制帧属于该 id */
  | { type: 'BINARY_BEGIN'; id: string; path: string; size: number }
  | { type: 'SESSION_RESULT'; id: string; success: boolean; chatId?: string; capabilities?: Capability[]; error?: string }
  | { type: 'LEASE_RESULT'; id: string; success: boolean; lease?: LeaseInfo; error?: string; code?: string }
  | { type: 'LEASE_STATUS_RESULT'; lease: LeaseInfo | null }
  | { type: 'EVENT'; event: string; data?: unknown }
  | { type: 'PONG' }
  | { type: 'ERROR'; id?: string; error: string };

/** 带二进制载荷的客户端上传帧（JSON 头 + 紧随其后的 binary） */
export interface UploadBinaryFrame {
  type: 'UPLOAD_CHUNK';
  id: string;
  data: Uint8Array;
}
