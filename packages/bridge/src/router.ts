import { randomUUID } from 'node:crypto';
import {
  CAPABILITY,
  EXTENSION_MESSAGE,
  MAX_CONCURRENT_TOOL_CALLS,
  PLUGIN_MESSAGE,
  RELAY_DOWNLINK_FRAME,
  TOOL_TIMEOUT_MS,
  TOOL_WHITELIST_SET,
  EnvelopeSchema,
  FileMetadataSchema,
  HostFilePushResultSchema,
  HostSessionOpenedSchema,
  HostWorkspaceListResultSchema,
  LeaseInfoSchema,
  ToolExecutionResponseSchema,
  ToolRegistrationSchema,
  buildToolExecutionRequest,
  normalizeCapabilities,
  isSafeToolName,
  isTextFrameAllowed,
  type FileMetadataPayload,
  type HostFilePushPayload,
  type HostFilePushResultPayload,
  type HostSessionOpenPayload,
  type HostSessionOpenedPayload,
  type HostWorkspaceEntry,
  type HostWorkspaceListResultPayload,
  type LeaseAcquirePayload,
  type LeaseDeniedPayload,
  type LeaseInfo,
  type ToolDefinition,
} from '@agentnexus/protocol';
import { AuditLogger } from './audit.js';
import { ExtensionRegistry, type ExtensionConnection } from './registry.js';

export interface CallOptions {
  timeoutMs?: number;
  chatId?: string;
  /** 关联 id 回调（供上层实现取消） */
  onCorrelation?: (correlationId: string) => void;
}

export interface CallResult {
  success: boolean;
  result?: unknown;
  error?: string;
  durationMs: number;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingControl {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingBinary {
  meta?: FileMetadataPayload;
  resolve: (value: { meta: FileMetadataPayload; data: Buffer }) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface QueuedCall {
  run: () => void;
}

const CONTROL_TIMEOUT_MS = 30_000;
const FILE_TIMEOUT_MS = 180_000;

/** 带错误码的桥接错误（租约拒绝等需要 CLI 精确区分） */
export class BridgeError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    readonly holder?: LeaseInfo,
  ) {
    super(message);
    this.name = 'BridgeError';
  }
}

/** 工具调用 + 宿主会话通道的路由器（单插件连接） */
export class RequestRouter {
  private readonly pendingCalls = new Map<string, PendingCall>();
  private readonly pendingControl = new Map<string, PendingControl>();
  private readonly pendingBinary = new Map<string, PendingBinary>();
  private readonly inflight = new Set<string>();
  private readonly queue: QueuedCall[] = [];
  private completed = 0;
  private failed = 0;
  private lease: LeaseInfo | null = null;

  constructor(
    private readonly registry: ExtensionRegistry,
    private readonly audit = new AuditLogger(),
    private readonly defaults: { timeoutMs?: number; maxConcurrent?: number } = {},
  ) {}

  // ───────────────────────── 工具调用 ─────────────────────────

  async call(tool: string, args: Record<string, unknown> = {}, options: CallOptions = {}): Promise<CallResult> {
    if (!isSafeToolName(tool)) throw new Error(`非法工具名: ${tool}`);
    if (!TOOL_WHITELIST_SET.has(tool)) {
      throw new Error(`工具未在 CLI 白名单内: ${tool}（仅暴露两个预置智能体的 23 个工具）`);
    }
    const connection = this.requireConnection();

    const startedAt = Date.now();
    const correlationId = `anx-${randomUUID()}`;
    const timeoutMs = Math.min(options.timeoutMs ?? this.defaults.timeoutMs ?? TOOL_TIMEOUT_MS, TOOL_TIMEOUT_MS);
    const payload = {
      ...buildToolExecutionRequest(
        tool,
        args,
        connection.capabilities.includes(CAPABILITY.CHAT_CONTEXT) ? options.chatId : undefined,
      ),
      correlationId,
    };

    const { digest, bytes } = this.audit.describeArgs(args);
    this.audit.log('tool.call', { tool, correlationId, digest, argBytes: bytes, timeoutMs });

    return new Promise<CallResult>(resolve => {
      const finish = (result: CallResult): void => {
        this.inflight.delete(correlationId);
        if (result.success) this.completed += 1;
        else this.failed += 1;
        this.audit.log('tool.result', {
          tool,
          correlationId,
          success: result.success,
          durationMs: result.durationMs,
          error: result.error?.slice(0, 500),
        });
        this.pump();
        resolve(result);
      };

      const start = (): void => {
        this.inflight.add(correlationId);
        options.onCorrelation?.(correlationId);
        const timer = setTimeout(() => {
          this.pendingCalls.delete(correlationId);
          this.sendCancel(correlationId);
          finish({ success: false, error: `工具执行超时（${timeoutMs}ms）`, durationMs: Date.now() - startedAt });
        }, timeoutMs);

        this.pendingCalls.set(correlationId, {
          timer,
          resolve: value => {
            const response = ToolExecutionResponseSchema.safeParse(value);
            if (!response.success) {
              finish({ success: false, error: '插件返回了无效的响应结构', durationMs: Date.now() - startedAt });
              return;
            }
            finish({
              success: response.data.success,
              ...(response.data.result !== undefined ? { result: response.data.result } : {}),
              ...(response.data.error ? { error: response.data.error } : {}),
              durationMs: Date.now() - startedAt,
            });
          },
          reject: error => finish({ success: false, error: error.message, durationMs: Date.now() - startedAt }),
        });

        if (!this.sendDownlink(connection, payload)) {
          const pending = this.pendingCalls.get(correlationId);
          if (pending) clearTimeout(pending.timer);
          this.pendingCalls.delete(correlationId);
          finish({ success: false, error: '插件连接已断开', durationMs: Date.now() - startedAt });
        }
      };

      if (this.inflight.size >= (this.defaults.maxConcurrent ?? MAX_CONCURRENT_TOOL_CALLS)) {
        this.queue.push({ run: start });
      } else {
        start();
      }
    });
  }

  cancel(correlationId: string): void {
    const pending = this.pendingCalls.get(correlationId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingCalls.delete(correlationId);
    this.sendCancel(correlationId);
    pending.reject(new Error('调用已取消'));
  }

  stats(): { inflight: number; completed: number; failed: number } {
    return { inflight: this.inflight.size + this.queue.length, completed: this.completed, failed: this.failed };
  }

  private pump(): void {
    const max = this.defaults.maxConcurrent ?? MAX_CONCURRENT_TOOL_CALLS;
    while (this.inflight.size < max && this.queue.length) {
      this.queue.shift()?.run();
    }
  }

  private sendCancel(correlationId: string): void {
    const connection = this.registry.active();
    if (!connection) return;
    this.sendDownlink(connection, { type: PLUGIN_MESSAGE.TOOL_EXECUTION_CANCEL, correlationId, payload: {} });
  }

  // ───────────────────────── 宿主会话（可选能力） ─────────────────────────

  async openSession(payload: HostSessionOpenPayload, timeoutMs = CONTROL_TIMEOUT_MS): Promise<HostSessionOpenedPayload> {
    const connection = this.requireCapability(CAPABILITY.HOST_SESSION, '宿主会话');
    const correlationId = `anx-open-${randomUUID()}`;
    const promise = this.waitControl<HostSessionOpenedPayload>(correlationId, timeoutMs, value => {
      const parsed = HostSessionOpenedSchema.safeParse(value);
      if (!parsed.success) throw new Error('插件返回的会话信息无效');
      return { ...parsed.data, capabilities: normalizeCapabilities(parsed.data.capabilities) };
    });
    this.sendDownlink(connection, { type: PLUGIN_MESSAGE.HOST_SESSION_OPEN, correlationId, payload });
    const opened = await promise;
    this.registry.setHostSession(connection, opened);
    this.audit.log('host.session.open', { sessionId: opened.sessionId, chatId: opened.chatId });
    return opened;
  }

  async closeSession(sessionId: string, timeoutMs = CONTROL_TIMEOUT_MS): Promise<void> {
    const connection = this.registry.active();
    if (!connection || !connection.capabilities.includes(CAPABILITY.HOST_SESSION)) return;
    const correlationId = `anx-close-${randomUUID()}`;
    const promise = this.waitControl(correlationId, timeoutMs, value => value);
    this.sendDownlink(connection, { type: PLUGIN_MESSAGE.HOST_SESSION_CLOSE, correlationId, payload: { sessionId } });
    await promise;
    this.audit.log('host.session.close', { sessionId });
  }

  // ───────────────────────── 执行租约 ─────────────────────────

  /** 申请/续接执行租约（4 位执行 ID） */
  async acquireLease(payload: LeaseAcquirePayload, timeoutMs = CONTROL_TIMEOUT_MS): Promise<LeaseInfo> {
    const connection = this.requireCapability(CAPABILITY.LEASE, '执行租约');
    const correlationId = `anx-lease-${randomUUID()}`;
    const promise = this.waitControl<LeaseInfo>(correlationId, timeoutMs, value => {
      const parsed = LeaseInfoSchema.safeParse(value);
      if (!parsed.success) throw new Error('插件返回的执行租约无效');
      return parsed.data;
    });
    this.sendDownlink(connection, {
      type: PLUGIN_MESSAGE.HOST_LEASE_ACQUIRE,
      correlationId,
      payload,
    });
    const lease = await promise;
    this.lease = lease;
    this.audit.log('lease.acquire', {
      executionId: lease.executionId,
      workspaceRoot: lease.workspaceRoot,
      expiresAt: lease.expiresAt,
    });
    return lease;
  }

  async getLease(timeoutMs = CONTROL_TIMEOUT_MS): Promise<LeaseInfo | null> {
    const connection = this.registry.active();
    if (!connection || !connection.capabilities.includes(CAPABILITY.LEASE)) return null;
    const correlationId = `anx-lease-status-${randomUUID()}`;
    const promise = this.waitControl<{ lease: LeaseInfo | null }>(correlationId, timeoutMs, value => {
      const record = value as { lease?: unknown };
      if (record?.lease === null || record?.lease === undefined) return { lease: null };
      const parsed = LeaseInfoSchema.safeParse(record.lease);
      return { lease: parsed.success ? parsed.data : null };
    });
    this.sendDownlink(connection, {
      type: PLUGIN_MESSAGE.HOST_LEASE_STATUS,
      correlationId,
      payload: {},
    });
    const result = await promise;
    this.lease = result.lease;
    return result.lease;
  }

  async releaseLease(executionId?: string, timeoutMs = CONTROL_TIMEOUT_MS): Promise<void> {
    const connection = this.registry.active();
    if (!connection || !connection.capabilities.includes(CAPABILITY.LEASE)) return;
    const correlationId = `anx-lease-release-${randomUUID()}`;
    const promise = this.waitControl(correlationId, timeoutMs, value => value);
    this.sendDownlink(connection, {
      type: PLUGIN_MESSAGE.HOST_LEASE_RELEASE,
      correlationId,
      payload: executionId ? { executionId } : {},
    });
    await promise;
    this.lease = null;
    this.audit.log('lease.release', executionId ? { executionId } : {});
  }

  leaseSnapshot(): LeaseInfo | null {
    return this.lease;
  }

  async listWorkspace(sessionId: string, timeoutMs = CONTROL_TIMEOUT_MS): Promise<HostWorkspaceEntry[]> {
    const connection = this.requireCapability(CAPABILITY.WORKSPACE_PULL, '工作区读取');
    const correlationId = `anx-list-${randomUUID()}`;
    const promise = this.waitControl<HostWorkspaceListResultPayload>(correlationId, timeoutMs, value => {
      const parsed = HostWorkspaceListResultSchema.safeParse(value);
      if (!parsed.success) throw new Error('插件返回的工作区列表无效');
      return parsed.data;
    });
    this.sendDownlink(connection, {
      type: PLUGIN_MESSAGE.HOST_WORKSPACE_LIST,
      correlationId,
      payload: { sessionId },
    });
    const result = await promise;
    return result.entries;
  }

  async readWorkspaceFile(
    sessionId: string,
    path: string,
    timeoutMs = FILE_TIMEOUT_MS,
  ): Promise<{ meta: FileMetadataPayload; data: Buffer }> {
    const connection = this.requireCapability(CAPABILITY.WORKSPACE_PULL, '工作区读取');
    const correlationId = `anx-read-${randomUUID()}`;
    const promise = this.waitBinary(correlationId, timeoutMs);
    this.sendDownlink(connection, {
      type: PLUGIN_MESSAGE.HOST_WORKSPACE_READ,
      correlationId,
      payload: { sessionId, path },
    });
    return promise;
  }

  async pushFile(
    sessionId: string,
    path: string,
    data: Buffer,
    timeoutMs = FILE_TIMEOUT_MS,
  ): Promise<HostFilePushResultPayload> {
    const connection = this.requireCapability(CAPABILITY.FILE_PUSH, '文件上传');
    const correlationId = `anx-push-${randomUUID()}`;
    const payload: HostFilePushPayload = { sessionId, path, size: data.byteLength, name: path.split('/').pop() };
    const promise = this.waitControl<HostFilePushResultPayload>(correlationId, timeoutMs, value => {
      const parsed = HostFilePushResultSchema.safeParse(value);
      if (!parsed.success) throw new Error('插件返回的上传结果无效');
      return parsed.data;
    });
    this.sendDownlink(connection, { type: PLUGIN_MESSAGE.HOST_FILE_PUSH, correlationId, payload });
    // 二进制必须紧随 JSON 帧（插件按到达顺序配对 correlationId）
    connection.ws.send(data, { binary: true });
    const result = await promise;
    this.audit.log('host.file.push', { sessionId, path, size: data.byteLength });
    return result;
  }

  // ───────────────────────── 入站消息 ─────────────────────────

  handleText(connection: ExtensionConnection, raw: string): void {
    if (!isTextFrameAllowed(raw)) {
      this.audit.log('plugin.frame.too_large', { bytes: Buffer.byteLength(raw) });
      return;
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      this.audit.log('plugin.frame.invalid_json', {});
      return;
    }
    const envelope = EnvelopeSchema.safeParse(json);
    if (!envelope.success) return;
    const message = envelope.data;
    const correlationId = message.correlationId;
    this.registry.touch(connection);

    switch (message.type) {
      case EXTENSION_MESSAGE.HEARTBEAT:
        return;

      case EXTENSION_MESSAGE.TOOL_REGISTRATION: {
        const parsed = ToolRegistrationSchema.safeParse(message.payload);
        if (!parsed.success) {
          this.audit.log('plugin.registration.invalid', {});
          return;
        }
        this.registry.setTools(connection, parsed.data.tools as ToolDefinition[]);
        this.audit.log('plugin.tools.registered', { count: connection.tools.length });
        return;
      }

      case EXTENSION_MESSAGE.TOOL_EXECUTION_RESPONSE: {
        if (!correlationId) return;
        const pending = this.pendingCalls.get(correlationId);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pendingCalls.delete(correlationId);
        pending.resolve(message.payload);
        return;
      }

      case EXTENSION_MESSAGE.FILE_METADATA: {
        if (!correlationId) return;
        const parsed = FileMetadataSchema.safeParse(message.payload);
        if (!parsed.success) return;
        const pending = this.pendingBinary.get(correlationId);
        if (pending) pending.meta = parsed.data;
        return;
      }

      case EXTENSION_MESSAGE.HOST_SESSION_OPENED:
      case EXTENSION_MESSAGE.HOST_SESSION_CLOSED:
      case EXTENSION_MESSAGE.HOST_WORKSPACE_LIST_RESULT:
      case EXTENSION_MESSAGE.HOST_FILE_PUSH_RESULT:
      case EXTENSION_MESSAGE.HOST_LEASE_ACQUIRED:
      case EXTENSION_MESSAGE.HOST_LEASE_RELEASED:
      case EXTENSION_MESSAGE.HOST_LEASE_STATUS_RESULT: {
        if (!correlationId) return;
        this.resolveControl(correlationId, message.payload);
        return;
      }

      case EXTENSION_MESSAGE.HOST_LEASE_DENIED: {
        if (!correlationId) return;
        const denied = message.payload as LeaseDeniedPayload | undefined;
        this.rejectControl(
          correlationId,
          new BridgeError(denied?.message ?? '执行租约被拒绝', denied?.code, denied?.holder),
        );
        return;
      }

      case EXTENSION_MESSAGE.ERROR: {
        if (!correlationId) return;
        const errorPayload = message.payload as { message?: unknown; error?: unknown } | undefined;
        const text = typeof errorPayload?.message === 'string'
          ? errorPayload.message
          : typeof errorPayload?.error === 'string'
            ? errorPayload.error
            : '插件返回错误';
        this.rejectControl(correlationId, new Error(text));
        this.rejectBinary(correlationId, new Error(text));
        return;
      }

      default:
        return;
    }
  }

  /** 二进制帧：只交付已收到 FILE_METADATA 的请求 */
  handleBinary(_connection: ExtensionConnection, data: Buffer): void {
    for (const [correlationId, pending] of this.pendingBinary) {
      if (!pending.meta) continue;
      clearTimeout(pending.timer);
      this.pendingBinary.delete(correlationId);
      pending.resolve({ meta: pending.meta, data });
      return;
    }
    this.audit.log('plugin.binary.unexpected', { bytes: data.byteLength });
  }

  private waitBinary(correlationId: string, timeoutMs: number): Promise<{ meta: FileMetadataPayload; data: Buffer }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingBinary.delete(correlationId);
        reject(new Error('等待插件文件超时'));
      }, timeoutMs);
      this.pendingBinary.set(correlationId, { resolve, reject, timer });
    });
  }

  private rejectBinary(correlationId: string, error: Error): void {
    const pending = this.pendingBinary.get(correlationId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingBinary.delete(correlationId);
    pending.reject(error);
  }

  private waitControl<T>(correlationId: string, timeoutMs: number, map: (value: unknown) => T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingControl.delete(correlationId);
        reject(new Error('等待插件响应超时'));
      }, timeoutMs);
      this.pendingControl.set(correlationId, {
        timer,
        resolve: value => {
          try {
            resolve(map(value));
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        },
        reject,
      });
    });
  }

  private resolveControl(correlationId: string, value: unknown): void {
    const pending = this.pendingControl.get(correlationId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingControl.delete(correlationId);
    pending.resolve(value);
  }

  private rejectControl(correlationId: string, error: Error): void {
    const pending = this.pendingControl.get(correlationId);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingControl.delete(correlationId);
    pending.reject(error);
  }

  private sendDownlink(connection: ExtensionConnection, inner: unknown): boolean {
    if (connection.ws.readyState !== 1) return false;
    try {
      connection.ws.send(JSON.stringify({ type: RELAY_DOWNLINK_FRAME, payload: { inner } }));
      return true;
    } catch {
      return false;
    }
  }

  private requireConnection(): ExtensionConnection {
    const connection = this.registry.active();
    if (!connection) {
      throw new Error('浏览器插件未连接。请确认已安装 AgentNexus 浏览器插件，并运行 `anx connect` 触发连接。');
    }
    return connection;
  }

  private requireCapability(
    capability: (typeof CAPABILITY)[keyof typeof CAPABILITY],
    label: string,
  ): ExtensionConnection {
    const connection = this.requireConnection();
    if (!connection.capabilities.includes(capability)) {
      throw new Error(`当前插件版本不支持${label}（缺少能力 ${capability}）。请升级浏览器插件。`);
    }
    return connection;
  }

  /** 插件断开时清理所有挂起请求；租约状态以插件为准，断开后本地缓存失效 */
  dropConnection(connection: ExtensionConnection): void {
    this.lease = null;
    for (const [correlationId, pending] of this.pendingCalls) {
      clearTimeout(pending.timer);
      this.pendingCalls.delete(correlationId);
      pending.reject(new Error('插件连接已断开'));
    }
    for (const [correlationId, pending] of this.pendingControl) {
      clearTimeout(pending.timer);
      this.pendingControl.delete(correlationId);
      pending.reject(new Error('插件连接已断开'));
    }
    for (const [correlationId, pending] of this.pendingBinary) {
      clearTimeout(pending.timer);
      this.pendingBinary.delete(correlationId);
      pending.reject(new Error('插件连接已断开'));
    }
    if (connection.helloDeadline) clearTimeout(connection.helloDeadline);
    this.registry.remove(connection);
  }
}
