import { z } from 'zod';
import {
  MAX_TEXT_FRAME_BYTES,
  PLUGIN_MESSAGE,
  TOOL_WHITELIST_SET,
  APPROVAL_REQUIRED_TOOLS,
  CAPABILITY,
  type Capability,
} from './constants.js';

/** 通用信封：{type, correlationId?, payload}，与插件原始上行结构一致 */
export const EnvelopeSchema = z.object({
  type: z.string().min(1).max(128),
  correlationId: z.string().min(1).max(256).optional(),
  payload: z.unknown().optional(),
}).passthrough();

export type Envelope = z.infer<typeof EnvelopeSchema>;

export const PluginHelloSchema = z.object({
  browserUuid: z.string().min(1).max(256),
  pluginVersion: z.string().min(1).max(64),
  userAgent: z.string().max(2048).optional(),
  platform: z.string().max(256).optional(),
  capabilities: z.array(z.string().max(64)).max(32).optional(),
});

export const ToolDefinitionSchema = z.object({
  name: z.string().min(1).max(128),
  description: z.string().max(20_000).default(''),
  parameters: z.array(z.object({
    name: z.string(),
    type: z.string(),
    description: z.string().optional(),
    required: z.boolean().optional(),
  })).optional(),
  inputSchema: z.record(z.unknown()).optional(),
  source: z.object({
    key: z.string(),
    version: z.string(),
    publisher: z.string(),
    digest: z.string(),
  }).optional(),
});

export const ToolRegistrationSchema = z.object({
  tools: z.array(ToolDefinitionSchema).max(500),
});

export const ToolExecutionResponseSchema = z.object({
  success: z.boolean(),
  result: z.unknown().optional(),
  error: z.string().max(20_000).optional(),
});

export const FileMetadataSchema = z.object({
  fileName: z.string().min(1).max(255),
  fileSize: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  path: z.string().max(1024).optional(),
  mime: z.string().max(256).optional(),
});

export const HostSessionOpenedSchema = z.object({
  sessionId: z.string().min(1).max(256),
  chatId: z.string().min(1).max(255),
  title: z.string().max(512).default(''),
  capabilities: z.array(z.string().max(64)).max(32).default([]),
});

export const HostWorkspaceListResultSchema = z.object({
  sessionId: z.string().min(1).max(256),
  entries: z.array(z.object({
    path: z.string().min(1).max(1024),
    size: z.number().int().nonnegative(),
    mtime: z.number().optional(),
    type: z.enum(['file', 'dir']),
  })).max(4096),
});

export const HostFilePushResultSchema = z.object({
  sessionId: z.string().min(1).max(256),
  path: z.string().min(1).max(1024),
  size: z.number().int().nonnegative(),
});

export const LeaseInfoSchema = z.object({
  executionId: z.string().regex(/^[A-HJ-NP-Z2-9]{4}$/),
  sessionId: z.string().min(1).max(64),
  chatId: z.string().min(1).max(255),
  title: z.string().max(512).default(''),
  workspaceRoot: z.string().min(1).max(4096),
  acquiredAt: z.number(),
  lastActivityAt: z.number(),
  expiresAt: z.number(),
  ttlMs: z.number().int().positive(),
});

export const ClientMessageSchema = z.object({
  type: z.string().min(1).max(64),
  id: z.string().min(1).max(128).optional(),
  tool: z.string().max(128).optional(),
  args: z.record(z.unknown()).optional(),
  timeoutMs: z.number().int().positive().max(600_000).optional(),
  chatId: z.string().max(255).optional(),
  name: z.string().max(255).optional(),
  size: z.number().int().nonnegative().optional(),
  sessionId: z.string().max(256).optional(),
  executionId: z.string().max(16).optional(),
  path: z.string().max(1024).optional(),
  title: z.string().max(512).optional(),
  workspaceRoot: z.string().max(4096).optional(),
  client: z.string().max(128).optional(),
  version: z.string().max(64).optional(),
}).passthrough();

/** 文本帧大小守卫：插件侧 2 MiB 上限，超出直接拒绝而不是让插件静默断开 */
export function isTextFrameAllowed(text: string): boolean {
  return Buffer.byteLength(text, 'utf8') <= MAX_TEXT_FRAME_BYTES;
}

/** 只暴露白名单工具 */
export function isToolExposed(name: string): boolean {
  return TOOL_WHITELIST_SET.has(name);
}

/** 需要显式审批的工具 */
export function needsApproval(name: string): boolean {
  return APPROVAL_REQUIRED_TOOLS.has(name);
}

/** 校验下行工具名（防注入：不允许路径/控制字符） */
export function isSafeToolName(name: string): boolean {
  return /^[a-z][a-z0-9_]{0,127}$/i.test(name);
}

/** 校验下行路径：工作区相对 POSIX 路径，拒绝绝对路径与 .. */
export function isSafeRelativePath(path: string): boolean {
  if (!path || path.length > 1024) return false;
  if (path.startsWith('/') || path.startsWith('\\') || /^[A-Za-z]:/.test(path)) return false;
  return path.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..' && !segment.includes('\\') && !/[\u0000-\u001f\u007f]/.test(segment));
}

/** 解析能力列表并去重（老插件无该字段 => 空数组） */
export function normalizeCapabilities(raw: unknown): Capability[] {
  if (!Array.isArray(raw)) return [];
  const known = new Set<Capability>(Object.values(CAPABILITY));
  return [...new Set(raw.filter((item): item is Capability => typeof item === 'string' && known.has(item as Capability)))];
}

export function hasCapability(capabilities: readonly Capability[], capability: Capability): boolean {
  return capabilities.includes(capability);
}

/** 下行请求必须包在 RELAY_DOWNLINK_FRAME 里（与桌面端 local-server 同形） */
export function wrapDownlink(inner: unknown): string {
  return JSON.stringify({ type: 'RELAY_DOWNLINK_FRAME', payload: { inner } });
}

export function buildToolExecutionRequest(
  toolName: string,
  args: Record<string, unknown>,
  chatId?: string,
): { type: string; payload: Record<string, unknown> } {
  return {
    type: PLUGIN_MESSAGE.TOOL_EXECUTION_REQUEST,
    payload: {
      toolName,
      arguments: args ?? {},
      ...(chatId ? { chatId } : {}),
    },
  };
}
