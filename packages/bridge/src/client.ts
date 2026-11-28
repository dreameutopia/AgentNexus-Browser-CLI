import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type {
  Capability,
  ClientMessage,
  DaemonMessage,
  DaemonStatus,
  DaemonToolInfo,
  HostWorkspaceEntry,
  LeaseInfo,
} from '@agentnexus/protocol';

export interface DaemonClientOptions {
  port: number;
  token: string;
  host?: string;
  timeoutMs?: number;
}

interface PendingRequest {
  resolve: (message: DaemonMessage) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface PendingBinary {
  resolve: (data: Buffer) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/** CLI / MCP 进程使用的 daemon 客户端（HTTP 之外的长连接通道） */
export class DaemonClient {
  private readonly ws: WebSocket;
  private readonly pending = new Map<string, PendingRequest>();
  private readonly waiters = new Map<string, PendingRequest[]>();
  private readonly pendingBinary = new Map<string, PendingBinary>();
  private readonly binaryHeader = new Map<string, { id: string; path: string; size: number }>();
  private heartbeat?: NodeJS.Timeout;
  private closed = false;

  private constructor(
    ws: WebSocket,
    private readonly options: DaemonClientOptions,
  ) {
    this.ws = ws;
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        this.onBinary(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
        return;
      }
      this.onText(data.toString());
    });
    ws.on('close', () => this.failAll(new Error('daemon 连接已断开')));
    ws.on('error', () => this.failAll(new Error('daemon 连接异常')));

    this.heartbeat = setInterval(() => {
      if (this.ws.readyState === 1) this.ws.ping();
    }, 25_000);
    this.heartbeat.unref?.();
  }

  static connect(options: DaemonClientOptions): Promise<DaemonClient> {
    const host = options.host ?? '127.0.0.1';
    const url = `ws://${host}:${options.port}/client?token=${encodeURIComponent(options.token)}`;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { handshakeTimeout: options.timeoutMs ?? 5000 });
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error(`连接 daemon 超时（${url}）`));
      }, options.timeoutMs ?? 5000);
      ws.once('open', () => {
        clearTimeout(timer);
        ws.send(JSON.stringify({ type: 'CLIENT_HELLO', client: 'anx', version: '0.1.0' } satisfies ClientMessage));
        resolve(new DaemonClient(ws, options));
      });
      ws.once('error', error => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  close(): void {
    this.closed = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    try {
      this.ws.close();
    } catch {
      // 忽略
    }
    this.failAll(new Error('客户端已关闭'));
  }

  get isOpen(): boolean {
    return !this.closed && this.ws.readyState === 1;
  }

  private onText(raw: string): void {
    let message: DaemonMessage;
    try {
      message = JSON.parse(raw) as DaemonMessage;
    } catch {
      return;
    }

    if (message.type === 'BINARY_BEGIN') {
      this.binaryHeader.set(message.id, { id: message.id, path: message.path, size: message.size });
      return;
    }

    if (message.type === 'HELLO' || message.type === 'PONG' || message.type === 'STATUS_RESULT' ||
        message.type === 'TOOLS_RESULT' || message.type === 'LEASE_STATUS_RESULT' || message.type === 'EVENT') {
      const queue = this.waiters.get(message.type);
      const waiter = queue?.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(message);
        return;
      }
      if (message.type === 'HELLO' || message.type === 'EVENT' || message.type === 'PONG') return;
    }

    const id = 'id' in message && typeof message.id === 'string' ? message.id : undefined;
    if (!id) return;
    const pending = this.pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(id);
    if (message.type === 'CALL_RESULT' || message.type === 'UPLOAD_RESULT' ||
        message.type === 'WORKSPACE_LIST_RESULT' || message.type === 'WORKSPACE_PULL_RESULT' ||
        message.type === 'SESSION_RESULT' || message.type === 'LEASE_RESULT') {
      pending.resolve(message);
    } else if (message.type === 'ERROR') {
      pending.reject(new Error(message.error));
    }
  }

  private onBinary(data: Buffer): void {
    const header = [...this.binaryHeader.values()][0];
    if (!header) return;
    this.binaryHeader.delete(header.id);
    const pending = this.pendingBinary.get(header.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingBinary.delete(header.id);
    pending.resolve(data);
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const queue of this.waiters.values()) {
      for (const waiter of queue) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
      }
    }
    this.waiters.clear();
    for (const pending of this.pendingBinary.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingBinary.clear();
  }

  private send(message: ClientMessage): void {
    if (!this.isOpen) throw new Error('daemon 连接已断开');
    this.ws.send(JSON.stringify(message));
  }

  private waitFor<T extends DaemonMessage['type']>(type: T, timeoutMs: number): Promise<Extract<DaemonMessage, { type: T }>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待 daemon ${type} 超时`)), timeoutMs);
      const queue = this.waiters.get(type) ?? [];
      queue.push({
        resolve: message => resolve(message as Extract<DaemonMessage, { type: T }>),
        reject,
        timer,
      });
      this.waiters.set(type, queue);
    });
  }

  private request<T extends DaemonMessage>(
    message: ClientMessage & { id: string },
    timeoutMs: number,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(message.id);
        reject(new Error(`等待 daemon 响应超时（${message.type}）`));
      }, timeoutMs);
      this.pending.set(message.id, {
        resolve: response => resolve(response as T),
        reject,
        timer,
      });
      try {
        this.send(message);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(message.id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async status(timeoutMs = 5000): Promise<DaemonStatus> {
    const promise = this.waitFor('STATUS_RESULT', timeoutMs);
    this.send({ type: 'STATUS' });
    const response = await promise;
    return response.data;
  }

  async tools(timeoutMs = 5000): Promise<DaemonToolInfo[]> {
    const promise = this.waitFor('TOOLS_RESULT', timeoutMs);
    this.send({ type: 'TOOLS' });
    const response = await promise;
    return response.tools;
  }

  async call(
    tool: string,
    args: Record<string, unknown> = {},
    options: { chatId?: string; timeoutMs?: number } = {},
  ): Promise<{ success: boolean; result?: unknown; error?: string; durationMs: number }> {
    const id = `call-${randomUUID()}`;
    const response = await this.request<Extract<DaemonMessage, { type: 'CALL_RESULT' }>>(
      {
        type: 'CALL',
        id,
        tool,
        args,
        ...(options.chatId ? { chatId: options.chatId } : {}),
        ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      },
      (options.timeoutMs ?? 600_000) + 5_000,
    );
    return {
      success: response.success,
      ...(response.result !== undefined ? { result: response.result } : {}),
      ...(response.error ? { error: response.error } : {}),
      durationMs: response.durationMs,
    };
  }

  async openSession(input: {
    sessionId: string;
    title?: string;
    workspaceRoot?: string;
    timeoutMs?: number;
  }): Promise<{ chatId?: string; capabilities: Capability[] }> {
    const id = `session-${randomUUID()}`;
    const response = await this.request<Extract<DaemonMessage, { type: 'SESSION_RESULT' }>>(
      {
        type: 'SESSION_OPEN',
        id,
        sessionId: input.sessionId,
        ...(input.title ? { title: input.title } : {}),
        ...(input.workspaceRoot ? { workspaceRoot: input.workspaceRoot } : {}),
      },
      input.timeoutMs ?? 30_000,
    );
    if (!response.success) throw new Error(response.error ?? '打开宿主会话失败');
    return {
      ...(response.chatId ? { chatId: response.chatId } : {}),
      capabilities: response.capabilities ?? [],
    };
  }

  /** 申请/续接 4 位执行租约；失败时返回 code 供 CLI 精确提示 */
  async acquireLease(input: {
    executionId?: string;
    workspaceRoot: string;
    title?: string;
    timeoutMs?: number;
  }): Promise<{ success: boolean; lease?: LeaseInfo; error?: string; code?: string }> {
    const id = `lease-${randomUUID()}`;
    const response = await this.request<Extract<DaemonMessage, { type: 'LEASE_RESULT' }>>(
      {
        type: 'LEASE_ACQUIRE',
        id,
        workspaceRoot: input.workspaceRoot,
        ...(input.executionId ? { executionId: input.executionId } : {}),
        ...(input.title ? { title: input.title } : {}),
      },
      input.timeoutMs ?? 30_000,
    );
    return {
      success: response.success,
      ...(response.lease ? { lease: response.lease } : {}),
      ...(response.error ? { error: response.error } : {}),
      ...(response.code ? { code: response.code } : {}),
    };
  }

  async leaseStatus(timeoutMs = 10_000): Promise<LeaseInfo | null> {
    const promise = this.waitFor('LEASE_STATUS_RESULT', timeoutMs);
    this.send({ type: 'LEASE_STATUS' });
    const response = await promise;
    return response.lease;
  }

  async releaseLease(executionId?: string): Promise<void> {
    const id = `lease-${randomUUID()}`;
    const response = await this.request<Extract<DaemonMessage, { type: 'LEASE_RESULT' }>>(
      { type: 'LEASE_RELEASE', id, ...(executionId ? { executionId } : {}) },
      15_000,
    );
    if (!response.success) throw new Error(response.error ?? '释放执行租约失败');
  }

  async closeSession(sessionId?: string): Promise<void> {
    const id = `session-${randomUUID()}`;
    await this.request<Extract<DaemonMessage, { type: 'SESSION_RESULT' }>>(
      { type: 'SESSION_CLOSE', id, ...(sessionId ? { sessionId } : {}) },
      15_000,
    );
  }

  async listWorkspace(sessionId?: string): Promise<HostWorkspaceEntry[]> {
    const id = `list-${randomUUID()}`;
    const response = await this.request<Extract<DaemonMessage, { type: 'WORKSPACE_LIST_RESULT' }>>(
      { type: 'WORKSPACE_LIST', id, ...(sessionId ? { sessionId } : {}) },
      30_000,
    );
    if (!response.success) throw new Error(response.error ?? '读取插件工作区失败');
    return response.entries ?? [];
  }

  async pull(sessionId: string | undefined, path: string, timeoutMs = 180_000): Promise<Buffer> {
    const id = `pull-${randomUUID()}`;
    const binary = new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingBinary.delete(id);
        reject(new Error('等待文件内容超时'));
      }, timeoutMs);
      this.pendingBinary.set(id, { resolve, reject, timer });
    });
    const response = await this.request<Extract<DaemonMessage, { type: 'WORKSPACE_PULL_RESULT' }>>(
      { type: 'WORKSPACE_PULL', id, path, ...(sessionId ? { sessionId } : {}) },
      timeoutMs,
    );
    if (!response.success) {
      const pending = this.pendingBinary.get(id);
      if (pending) clearTimeout(pending.timer);
      this.pendingBinary.delete(id);
      throw new Error(response.error ?? '拉取文件失败');
    }
    return binary;
  }

  async upload(input: {
    name: string;
    data: Buffer;
    path?: string;
    sessionId?: string;
    timeoutMs?: number;
  }): Promise<{ path: string }> {
    const id = `upload-${randomUUID()}`;
    const responsePromise = this.request<Extract<DaemonMessage, { type: 'UPLOAD_RESULT' }>>(
      {
        type: 'UPLOAD_BEGIN',
        id,
        name: input.name,
        size: input.data.byteLength,
        ...(input.path ? { path: input.path } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      },
      input.timeoutMs ?? 180_000,
    );
    this.ws.send(input.data, { binary: true });
    const response = await responsePromise;
    if (!response.success) throw new Error(response.error ?? '上传失败');
    return { path: response.path ?? input.path ?? `inputs/${input.name}` };
  }
}
