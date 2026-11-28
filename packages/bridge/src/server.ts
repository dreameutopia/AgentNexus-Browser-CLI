import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket, type RawData } from 'ws';
import {
  PLUGIN_HELLO_TIMEOUT_MS,
  PROTOCOL_VERSION,
  ClientMessageSchema,
  PluginHelloSchema,
  type ClientMessage,
  type DaemonMessage,
  type DaemonStatus,
  type DaemonToolInfo,
} from '@agentnexus/protocol';
import { AuditLogger } from './audit.js';
import { renderConnectPage } from './connect-page.js';
import { ExtensionRegistry, type ExtensionConnection } from './registry.js';
import { BridgeError, RequestRouter } from './router.js';

export interface BridgeServerOptions {
  port: number;
  host?: string;
  token: string;
  version?: string;
  onShutdown?: () => void;
  onError?: (error: Error) => void;
}

interface ClientConnection {
  ws: WebSocket;
  id: string;
  pendingUpload?: { id: string; sessionId: string; path: string; name: string; size: number };
  pendingPull?: { id: string; size: number };
  cancels: Map<string, string>;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function hostnameOf(hostHeader: string | undefined): string {
  if (!hostHeader) return '';
  if (hostHeader.startsWith('[')) return hostHeader.slice(0, hostHeader.indexOf(']') + 1);
  return hostHeader.split(':')[0] ?? '';
}

function isAllowedHost(hostHeader: string | undefined): boolean {
  const hostname = hostnameOf(hostHeader);
  return LOOPBACK_HOSTS.has(hostname);
}

function isAllowedExtensionOrigin(origin: string | undefined): boolean {
  // 扩展 Service Worker 发起 WebSocket 时带扩展 origin；Node 客户端可能不带
  if (!origin) return true;
  if (/^(chrome|moz|safari-web)-extension:\/\//.test(origin)) return true;
  if (origin === 'null') return true;
  try {
    const url = new URL(origin);
    return LOOPBACK_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

function safeEqual(a: string, b: string): boolean {
  const bufferA = Buffer.from(a);
  const bufferB = Buffer.from(b);
  return bufferA.length === bufferB.length && timingSafeEqual(bufferA, bufferB);
}

/**
 * 单实例桥接服务：
 *  - HTTP: /status /connect /shutdown
 *  - WS  : /extension（插件） /client（CLI 与 MCP 进程）
 *
 * 只绑定回环地址；插件通道仅校验 Host/Origin，客户端通道额外校验一次性 token。
 */
export class BridgeServer {
  readonly registry = new ExtensionRegistry();
  readonly router: RequestRouter;
  readonly audit: AuditLogger;

  private readonly httpServer: HttpServer;
  private readonly extensionWss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  private readonly clientWss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024 });
  private readonly clients = new Map<WebSocket, ClientConnection>();
  private readonly hostSessions = new Map<string, string>();
  private startedAt = 0;
  private actualPort = 0;

  constructor(private readonly options: BridgeServerOptions) {
    this.audit = new AuditLogger();
    this.router = new RequestRouter(this.registry, this.audit);
    this.httpServer = createServer((req, res) => this.handleHttp(req, res));
    this.httpServer.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head));
    this.httpServer.on('error', error => this.options.onError?.(error));
  }

  get port(): number {
    return this.actualPort;
  }

  async start(): Promise<number> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException): void => {
        this.httpServer.off('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        this.httpServer.off('error', onError);
        resolve();
      };
      this.httpServer.once('error', onError);
      this.httpServer.once('listening', onListening);
      this.httpServer.listen(this.options.port, this.options.host ?? '127.0.0.1');
    });
    const address = this.httpServer.address();
    this.actualPort = typeof address === 'object' && address ? address.port : this.options.port;
    this.startedAt = Date.now();
    this.audit.log('daemon.start', { port: this.actualPort, version: this.options.version ?? '0.1.0' });
    return this.actualPort;
  }

  async stop(): Promise<void> {
    for (const connection of this.registry.connections()) {
      try {
        connection.ws.close(1001, 'daemon shutdown');
      } catch {
        // 忽略
      }
    }
    for (const client of this.clients.keys()) {
      try {
        client.close(1001, 'daemon shutdown');
      } catch {
        // 忽略
      }
    }
    this.extensionWss.close();
    this.clientWss.close();
    await new Promise<void>(resolve => {
      this.httpServer.close(() => resolve());
      // 兜底：存在长连接时 close 回调可能延后
      setTimeout(resolve, 1500).unref();
    });
    this.audit.log('daemon.stop', {});
  }

  status(): DaemonStatus {
    const extension = this.registry.status();
    return {
      version: this.options.version ?? '0.1.0',
      protocolVersion: PROTOCOL_VERSION,
      port: this.actualPort,
      pid: process.pid,
      startedAt: this.startedAt,
      extension,
      calls: this.router.stats(),
      workspaceSessions: this.hostSessions.size,
      lease: this.router.leaseSnapshot(),
    };
  }

  tools(): DaemonToolInfo[] {
    return this.registry.tools().map(tool => ({
      name: tool.name,
      description: tool.description,
      ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
    }));
  }

  // ───────────────────────── HTTP ─────────────────────────

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    if (!isAllowedHost(req.headers.host)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('forbidden host');
      return;
    }
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);

    if (req.method === 'GET' && url.pathname === '/status') {
      this.json(res, 200, { ok: true, ...this.status() });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/connect') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(renderConnectPage(this.actualPort));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/shutdown') {
      const token = req.headers['x-anx-token'];
      if (typeof token !== 'string' || !safeEqual(token, this.options.token)) {
        this.json(res, 401, { ok: false, error: 'invalid token' });
        return;
      }
      this.json(res, 200, { ok: true });
      this.options.onShutdown?.();
      setTimeout(() => { void this.stop(); }, 50);
      return;
    }
    if (req.method === 'GET' && (url.pathname === '/healthz' || url.pathname === '/')) {
      this.json(res, 200, { ok: true, version: this.options.version ?? '0.1.0' });
      return;
    }
    this.json(res, 404, { ok: false, error: 'not found' });
  }

  private json(res: ServerResponse, statusCode: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(body);
  }

  // ───────────────────────── WebSocket 升级 ─────────────────────────

  private handleUpgrade(req: IncomingMessage, socket: import('node:stream').Duplex, head: Buffer): void {
    if (!isAllowedHost(req.headers.host)) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);

    // 插件中转模式直连 ws://localhost:<port>（路径为 /），同时兼容显式 /extension 与 /api/automation
    if (url.pathname === '/extension' || url.pathname === '/' || url.pathname === '/api/automation') {
      if (!isAllowedExtensionOrigin(req.headers.origin)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      this.extensionWss.handleUpgrade(req, socket, head, ws => this.onExtension(ws));
      return;
    }

    if (url.pathname === '/client') {
      const token = url.searchParams.get('token') ?? '';
      if (!safeEqual(token, this.options.token)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      this.clientWss.handleUpgrade(req, socket, head, ws => this.onClient(ws));
      return;
    }

    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
  }

  private onExtension(ws: WebSocket): void {
    const connection = this.registry.add(ws);
    this.audit.log('plugin.connected', { id: connection.id });

    connection.helloDeadline = setTimeout(() => {
      if (!connection.bound) {
        this.audit.log('plugin.hello.timeout', { id: connection.id });
        try {
          ws.close(1008, 'PLUGIN_HELLO timeout');
        } catch {
          // 忽略
        }
      }
    }, PLUGIN_HELLO_TIMEOUT_MS);
    connection.helloDeadline.unref?.();

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        this.router.handleBinary(connection, Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
        return;
      }
      const text = data.toString();
      // HELLO 由服务端处理（身份绑定），其余交给路由器
      if (this.tryBindHello(connection, text)) return;
      this.router.handleText(connection, text);
    });

    ws.on('close', () => {
      this.audit.log('plugin.disconnected', { id: connection.id, browserUuid: connection.browserUuid });
      this.router.dropConnection(connection);
    });

    ws.on('error', () => {
      this.router.dropConnection(connection);
    });
  }

  private tryBindHello(connection: ExtensionConnection, text: string): boolean {
    if (!text.includes('PLUGIN_HELLO')) return false;
    try {
      const parsed = JSON.parse(text) as { type?: string; payload?: unknown };
      if (parsed.type !== 'PLUGIN_HELLO') return false;
      const hello = PluginHelloSchema.safeParse(parsed.payload);
      if (!hello.success) {
        this.audit.log('plugin.hello.invalid', { id: connection.id });
        return true;
      }
      this.registry.bind(connection, hello.data);
      this.audit.log('plugin.hello', {
        id: connection.id,
        browserUuid: hello.data.browserUuid,
        pluginVersion: hello.data.pluginVersion,
        capabilities: connection.capabilities,
      });
      return true;
    } catch {
      return false;
    }
  }

  // ───────────────────────── 客户端通道 ─────────────────────────

  private onClient(ws: WebSocket): void {
    const client: ClientConnection = {
      ws,
      id: `client-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      cancels: new Map(),
    };
    this.clients.set(ws, client);
    this.sendClient(ws, { type: 'HELLO', protocolVersion: PROTOCOL_VERSION, version: this.options.version ?? '0.1.0', port: this.actualPort });

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        this.handleClientBinary(client, Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
        return;
      }
      void this.handleClientText(client, data.toString());
    });

    ws.on('close', () => {
      this.clients.delete(ws);
      for (const correlationId of client.cancels.values()) this.router.cancel(correlationId);
    });
    ws.on('error', () => this.clients.delete(ws));
  }

  private async handleClientText(client: ClientConnection, raw: string): Promise<void> {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      this.sendClient(client.ws, { type: 'ERROR', error: 'invalid json' });
      return;
    }
    const parsed = ClientMessageSchema.safeParse(json);
    if (!parsed.success) {
      this.sendClient(client.ws, { type: 'ERROR', error: 'invalid message' });
      return;
    }
    const message = parsed.data as ClientMessage;

    switch (message.type) {
      case 'CLIENT_HELLO':
        this.sendClient(client.ws, { type: 'HELLO', protocolVersion: PROTOCOL_VERSION, version: this.options.version ?? '0.1.0', port: this.actualPort });
        return;

      case 'PING':
        this.sendClient(client.ws, { type: 'PONG' });
        return;

      case 'STATUS':
        this.sendClient(client.ws, { type: 'STATUS_RESULT', data: this.status() });
        return;

      case 'TOOLS':
        this.sendClient(client.ws, { type: 'TOOLS_RESULT', tools: this.tools() });
        return;

      case 'CALL': {
        if (!message.tool) {
          this.sendClient(client.ws, { type: 'CALL_RESULT', id: message.id ?? '', success: false, error: 'missing tool', durationMs: 0 });
          return;
        }
        const id = message.id ?? `call-${Date.now()}`;
        const chatId = message.chatId ?? this.currentChatId();
        try {
          const result = await this.router.call(message.tool, message.args ?? {}, {
            ...(message.timeoutMs ? { timeoutMs: message.timeoutMs } : {}),
            ...(chatId ? { chatId } : {}),
            onCorrelation: correlationId => client.cancels.set(id, correlationId),
          });
          client.cancels.delete(id);
          this.sendClient(client.ws, { type: 'CALL_RESULT', id, ...result });
        } catch (error) {
          client.cancels.delete(id);
          this.sendClient(client.ws, {
            type: 'CALL_RESULT',
            id,
            success: false,
            error: error instanceof Error ? error.message : String(error),
            durationMs: 0,
          });
        }
        return;
      }

      case 'CANCEL': {
        const correlationId = message.id ? client.cancels.get(message.id) : undefined;
        if (correlationId) this.router.cancel(correlationId);
        return;
      }

      case 'SESSION_OPEN': {
        if (!message.sessionId) {
          this.sendClient(client.ws, { type: 'SESSION_RESULT', id: message.id ?? '', success: false, error: 'missing sessionId' });
          return;
        }
        try {
          const opened = await this.router.openSession({
            sessionId: message.sessionId,
            ...(message.title ? { title: message.title } : {}),
            ...(message.workspaceRoot ? { workspaceRoot: message.workspaceRoot } : {}),
          });
          this.hostSessions.set(opened.sessionId, opened.chatId);
          this.sendClient(client.ws, {
            type: 'SESSION_RESULT',
            id: message.id ?? '',
            success: true,
            chatId: opened.chatId,
            capabilities: opened.capabilities,
          });
        } catch (error) {
          this.sendClient(client.ws, {
            type: 'SESSION_RESULT',
            id: message.id ?? '',
            success: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }

      case 'SESSION_CLOSE': {
        const sessionId = message.sessionId ?? [...this.hostSessions.keys()][0];
        if (sessionId) {
          try {
            await this.router.closeSession(sessionId);
            this.hostSessions.delete(sessionId);
          } catch {
            // 关闭失败不阻断
          }
        }
        this.sendClient(client.ws, { type: 'SESSION_RESULT', id: message.id ?? '', success: true });
        return;
      }

      case 'LEASE_ACQUIRE': {
        if (!message.workspaceRoot) {
          this.sendClient(client.ws, {
            type: 'LEASE_RESULT',
            id: message.id ?? '',
            success: false,
            error: '必须绑定本地工作区目录',
            code: 'INVALID_WORKSPACE',
          });
          return;
        }
        try {
          const lease = await this.router.acquireLease({
            ...(message.executionId ? { executionId: message.executionId } : {}),
            workspaceRoot: message.workspaceRoot,
            ...(message.title ? { title: message.title } : {}),
          });
          this.sendClient(client.ws, { type: 'LEASE_RESULT', id: message.id ?? '', success: true, lease });
        } catch (error) {
          this.sendClient(client.ws, {
            type: 'LEASE_RESULT',
            id: message.id ?? '',
            success: false,
            error: error instanceof Error ? error.message : String(error),
            ...(error instanceof BridgeError && error.code ? { code: error.code } : {}),
          });
        }
        return;
      }

      case 'LEASE_STATUS': {
        try {
          const lease = await this.router.getLease();
          this.sendClient(client.ws, { type: 'LEASE_STATUS_RESULT', lease });
        } catch {
          this.sendClient(client.ws, { type: 'LEASE_STATUS_RESULT', lease: null });
        }
        return;
      }

      case 'LEASE_RELEASE': {
        try {
          await this.router.releaseLease(message.executionId);
          this.sendClient(client.ws, { type: 'LEASE_RESULT', id: message.id ?? '', success: true });
        } catch (error) {
          this.sendClient(client.ws, {
            type: 'LEASE_RESULT',
            id: message.id ?? '',
            success: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }

      case 'UPLOAD_BEGIN': {
        if (!message.id || !message.name || message.size === undefined) {
          this.sendClient(client.ws, { type: 'UPLOAD_RESULT', id: message.id ?? '', success: false, error: '上传参数不完整' });
          return;
        }
        const sessionId = message.sessionId ?? this.currentSessionId();
        if (!sessionId) {
          this.sendClient(client.ws, { type: 'UPLOAD_RESULT', id: message.id, success: false, error: '尚未打开宿主会话（先执行 SESSION_OPEN）' });
          return;
        }
        const relPath = message.path ?? `inputs/${message.name}`;
        client.pendingUpload = { id: message.id, sessionId, path: relPath, name: message.name, size: message.size };
        return;
      }

      case 'WORKSPACE_LIST': {
        const sessionId = message.sessionId ?? this.currentSessionId();
        if (!sessionId) {
          this.sendClient(client.ws, { type: 'WORKSPACE_LIST_RESULT', id: message.id ?? '', success: false, error: '未指定会话' });
          return;
        }
        try {
          const entries = await this.router.listWorkspace(sessionId);
          this.sendClient(client.ws, { type: 'WORKSPACE_LIST_RESULT', id: message.id ?? '', success: true, entries });
        } catch (error) {
          this.sendClient(client.ws, {
            type: 'WORKSPACE_LIST_RESULT',
            id: message.id ?? '',
            success: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }

      case 'WORKSPACE_PULL': {
        const sessionId = message.sessionId ?? this.currentSessionId();
        if (!sessionId || !message.path) {
          this.sendClient(client.ws, { type: 'WORKSPACE_PULL_RESULT', id: message.id ?? '', success: false, error: '参数不完整' });
          return;
        }
        try {
          const file = await this.router.readWorkspaceFile(sessionId, message.path);
          const id = message.id ?? '';
          this.sendClient(client.ws, { type: 'WORKSPACE_PULL_RESULT', id, success: true, path: message.path, size: file.data.byteLength });
          client.pendingPull = { id, size: file.data.byteLength };
          this.sendClient(client.ws, { type: 'BINARY_BEGIN', id, path: message.path, size: file.data.byteLength });
          client.ws.send(file.data, { binary: true });
        } catch (error) {
          this.sendClient(client.ws, {
            type: 'WORKSPACE_PULL_RESULT',
            id: message.id ?? '',
            success: false,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        return;
      }

      default:
        this.sendClient(client.ws, { type: 'ERROR', error: `unsupported message: ${(message as { type?: string }).type ?? 'unknown'}` });
    }
  }

  private async handleClientBinary(client: ClientConnection, data: Buffer): Promise<void> {
    const upload = client.pendingUpload;
    if (!upload) return;
    client.pendingUpload = undefined;

    if (data.byteLength > upload.size) {
      this.sendClient(client.ws, { type: 'UPLOAD_RESULT', id: upload.id, success: false, error: '上传字节数超出声明大小' });
      return;
    }
    try {
      if (data.byteLength !== upload.size) {
        throw new Error(`上传字节数不匹配（声明 ${upload.size}，实际 ${data.byteLength}）`);
      }
      const result = await this.router.pushFile(upload.sessionId, upload.path, data);
      this.sendClient(client.ws, { type: 'UPLOAD_RESULT', id: upload.id, success: true, path: result.path });
    } catch (error) {
      this.sendClient(client.ws, {
        type: 'UPLOAD_RESULT',
        id: upload.id,
        success: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private currentSessionId(): string | undefined {
    return this.registry.active()?.hostSession?.sessionId ?? [...this.hostSessions.keys()][0];
  }

  private currentChatId(): string | undefined {
    const sessionId = this.currentSessionId();
    return sessionId ? this.hostSessions.get(sessionId) : undefined;
  }

  private sendClient(ws: WebSocket, message: DaemonMessage): void {
    if (ws.readyState !== 1) return;
    try {
      ws.send(JSON.stringify(message));
    } catch {
      // 断开时忽略
    }
  }
}
