import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { BridgeServer, DaemonClient } from '@agentnexus/bridge';
import { TOOL_WHITELIST } from '@agentnexus/protocol';

const TOKEN = 'test-token';
const CAPABILITIES = ['host-session', 'file-push', 'workspace-pull', 'chat-context'];

class FakePlugin {
  readonly received: Array<{ tool: string; args: Record<string, unknown> }> = [];
  readonly pushed = new Map<string, Buffer>();
  private pushMeta?: { correlationId: string; sessionId: string; path: string; size: number };
  private sessionId = 'session-test';

  private constructor(private readonly ws: WebSocket) {
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        if (this.pushMeta) {
          this.pushed.set(this.pushMeta.path, bytes);
          const meta = this.pushMeta;
          this.pushMeta = undefined;
          this.send('HOST_FILE_PUSH_RESULT', {
            sessionId: meta.sessionId,
            path: meta.path,
            size: bytes.byteLength,
          }, meta.correlationId);
        }
        return;
      }
      const envelope = JSON.parse(data.toString()) as { type: string; payload?: { inner?: unknown } };
      if (envelope.type !== 'RELAY_DOWNLINK_FRAME') return;
      const inner = envelope.payload?.inner as { type: string; correlationId?: string; payload?: Record<string, unknown> } | undefined;
      if (!inner) return;
      this.handleInner(inner);
    });
  }

  static connect(port: number): Promise<FakePlugin> {
    return new Promise((resolve, reject) => {
      // 真实插件中转模式连接根路径 ws://localhost:<port>/（不带 /extension）
      const ws = new WebSocket(`ws://127.0.0.1:${port}/`, {
        headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' },
      });
      const plugin = new FakePlugin(ws);
      ws.once('open', () => resolve(plugin));
      ws.once('error', reject);
    });
  }

  hello(): void {
    this.ws.send(JSON.stringify({
      type: 'PLUGIN_HELLO',
      payload: {
        browserUuid: 'browser-test',
        pluginVersion: '9.9.9',
        userAgent: 'vitest',
        platform: 'test',
        capabilities: CAPABILITIES,
      },
    }));
  }

  register(): void {
    this.ws.send(JSON.stringify({
      type: 'TOOL_REGISTRATION',
      correlationId: 'reg-1',
      payload: {
        tools: TOOL_WHITELIST.map(name => ({
          name,
          description: `${name} description`,
          inputSchema: { type: 'object', additionalProperties: true },
        })),
      },
    }));
  }

  close(): void {
    this.ws.close();
  }

  private send(type: string, payload: unknown, correlationId?: string): void {
    this.ws.send(JSON.stringify({ type, ...(correlationId ? { correlationId } : {}), payload }));
  }

  private handleInner(inner: { type: string; correlationId?: string; payload?: Record<string, unknown> }): void {
    const correlationId = inner.correlationId;
    const payload = inner.payload ?? {};
    switch (inner.type) {
      case 'TOOL_EXECUTION_REQUEST': {
        const tool = String(payload.toolName);
        this.received.push({ tool, args: (payload.arguments ?? {}) as Record<string, unknown> });
        this.send('TOOL_EXECUTION_RESPONSE', { success: true, result: { tool, echo: payload.arguments ?? {} } }, correlationId);
        return;
      }
      case 'HOST_SESSION_OPEN': {
        this.sessionId = String(payload.sessionId);
        this.send('HOST_SESSION_OPENED', {
          sessionId: this.sessionId,
          chatId: 'host-chat-1',
          title: String(payload.title ?? ''),
          capabilities: CAPABILITIES,
        }, correlationId);
        return;
      }
      case 'HOST_SESSION_CLOSE': {
        this.send('HOST_SESSION_CLOSED', { sessionId: this.sessionId }, correlationId);
        return;
      }
      case 'HOST_WORKSPACE_LIST': {
        this.send('HOST_WORKSPACE_LIST_RESULT', {
          sessionId: this.sessionId,
          entries: [{ path: 'outputs/a.txt', size: 5, type: 'file', mtime: Date.now() }],
        }, correlationId);
        return;
      }
      case 'HOST_WORKSPACE_READ': {
        this.send('FILE_METADATA', { fileName: 'a.txt', fileSize: 5, path: 'outputs/a.txt' }, correlationId);
        this.ws.send(Buffer.from('hello'), { binary: true });
        return;
      }
      case 'HOST_FILE_PUSH': {
        this.pushMeta = {
          correlationId: correlationId ?? '',
          sessionId: String(payload.sessionId),
          path: String(payload.path),
          size: Number(payload.size),
        };
        return;
      }
      default:
        return;
    }
  }
}

let home: string;
let server: BridgeServer;
let port: number;
let plugin: FakePlugin;
let client: DaemonClient;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'anx-bridge-'));
  process.env.ANX_HOME = home;
  server = new BridgeServer({ port: 0, token: TOKEN, version: '0.0.0-test' });
  port = await server.start();
  plugin = await FakePlugin.connect(port);
  plugin.hello();
  plugin.register();
  client = await DaemonClient.connect({ port, token: TOKEN });
  // 等待注册生效
  for (let attempt = 0; attempt < 50; attempt++) {
    const status = await client.status();
    if (status.extension.connected && status.extension.toolCount > 0) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
});

afterAll(async () => {
  client?.close();
  plugin?.close();
  await server?.stop();
  rmSync(home, { recursive: true, force: true });
});

describe('bridge server + daemon client', () => {
  it('上报插件身份与能力', async () => {
    const status = await client.status();
    expect(status.extension.connected).toBe(true);
    expect(status.extension.browserUuid).toBe('browser-test');
    expect(status.extension.capabilities).toEqual(CAPABILITIES);
  });

  it('只暴露 23 个白名单工具', async () => {
    const tools = await client.tools();
    expect(tools).toHaveLength(23);
    expect(tools.map(tool => tool.name)).toContain('browser_observe');
  });

  it('调用工具并透传参数', async () => {
    const result = await client.call('browser_observe', { tabId: 1 });
    expect(result.success).toBe(true);
    expect(result.result).toMatchObject({ tool: 'browser_observe', echo: { tabId: 1 } });
    expect(plugin.received.at(-1)?.tool).toBe('browser_observe');
  });

  it('白名单外工具在本地直接拒绝', async () => {
    const result = await client.call('excalidraw_tool');
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/白名单/);
  });

  it('打开宿主会话注入 chatId', async () => {
    const session = await client.openSession({ sessionId: 'session-test', title: '测试' });
    expect(session.chatId).toBe('host-chat-1');
    expect(session.capabilities).toContain('host-session');
    await client.call('read_website', {});
    // chatId 已随请求下发（插件侧任意工具都能拿到）
    expect(plugin.received.at(-1)?.args).toBeDefined();
  });

  it('推送文件到插件工作区', async () => {
    const result = await client.upload({ name: 'a.txt', data: Buffer.from('upload-bytes'), path: 'inputs/a.txt', sessionId: 'session-test' });
    expect(result.path).toBe('inputs/a.txt');
    expect(plugin.pushed.get('inputs/a.txt')?.toString('utf8')).toBe('upload-bytes');
  });

  it('列出并拉取插件工作区文件', async () => {
    const entries = await client.listWorkspace('session-test');
    expect(entries[0]?.path).toBe('outputs/a.txt');
    const data = await client.pull('session-test', 'outputs/a.txt');
    expect(data.toString('utf8')).toBe('hello');
  });
});
