import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { BridgeServer, DaemonClient, ensureExecution, releaseExecution } from '@agentnexus/bridge';
import { LEASE_TTL_MS } from '@agentnexus/protocol';
import { LeaseStore, WorkspaceSession } from '@agentnexus/session';

const TOKEN = 'lease-token';
const CAPABILITIES = ['host-session', 'file-push', 'workspace-pull', 'chat-context', 'lease'];

interface FakeLease {
  executionId: string;
  sessionId: string;
  chatId: string;
  title: string;
  workspaceRoot: string;
  acquiredAt: number;
  lastActivityAt: number;
  expiresAt: number;
  ttlMs: number;
}

class LeasePlugin {
  lease: FakeLease | null = null;
  busy = false;
  readonly files = new Map<string, Buffer>();
  private pendingPush?: { correlationId?: string; path: string; size: number };

  private constructor(private readonly ws: WebSocket) {
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        const pending = this.pendingPush;
        if (pending) {
          this.pendingPush = undefined;
          this.files.set(pending.path, bytes);
          this.send('HOST_FILE_PUSH_RESULT', { sessionId: this.lease?.sessionId ?? '', path: pending.path, size: bytes.byteLength }, pending.correlationId);
        }
        return;
      }
      const envelope = JSON.parse(data.toString()) as { type?: string; payload?: { inner?: unknown } };
      if (envelope.type !== 'RELAY_DOWNLINK_FRAME') return;
      const inner = envelope.payload?.inner as { type: string; correlationId?: string; payload?: Record<string, unknown> } | undefined;
      if (inner) this.handle(inner);
    });
  }

  static connect(port: number): Promise<LeasePlugin> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/extension`, {
        headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' },
      });
      const plugin = new LeasePlugin(ws);
      ws.once('open', () => resolve(plugin));
      ws.once('error', reject);
    });
  }

  hello(): void {
    this.ws.send(JSON.stringify({
      type: 'PLUGIN_HELLO',
      payload: { browserUuid: 'browser-lease', pluginVersion: '1.0.0', capabilities: CAPABILITIES },
    }));
  }

  expire(): void {
    if (this.lease) this.lease.expiresAt = Date.now() - 1;
  }

  close(): void {
    this.ws.close();
  }

  private send(type: string, payload: unknown, correlationId?: string): void {
    this.ws.send(JSON.stringify({ type, ...(correlationId ? { correlationId } : {}), payload }));
  }

  private leaseOrNull(): FakeLease | null {
    if (this.lease && this.lease.expiresAt <= Date.now()) this.lease = null;
    return this.lease;
  }

  private handle(inner: { type: string; correlationId?: string; payload?: Record<string, unknown> }): void {
    const payload = inner.payload ?? {};
    const cid = inner.correlationId;
    switch (inner.type) {
      case 'HOST_LEASE_ACQUIRE': {
        const current = this.leaseOrNull();
        const requested = typeof payload.executionId === 'string' ? payload.executionId : undefined;
        if (current && current.executionId !== requested) {
          this.send('HOST_LEASE_DENIED', { code: 'LEASE_HELD', message: '已被占用', holder: current }, cid);
          return;
        }
        if (!current && this.busy) {
          this.send('HOST_LEASE_DENIED', { code: 'SIDEPANEL_BUSY', message: '侧边栏任务运行中' }, cid);
          return;
        }
        if (!current) {
          const now = Date.now();
          const executionId = requested ?? 'AB23';
          this.lease = {
            executionId,
            sessionId: executionId,
            chatId: `anx-host-${executionId}`,
            title: String(payload.title ?? ''),
            workspaceRoot: String(payload.workspaceRoot ?? ''),
            acquiredAt: now,
            lastActivityAt: now,
            expiresAt: now + LEASE_TTL_MS,
            ttlMs: LEASE_TTL_MS,
          };
        }
        this.send('HOST_LEASE_ACQUIRED', { ...this.lease, capabilities: CAPABILITIES }, cid);
        return;
      }
      case 'HOST_LEASE_STATUS':
        this.send('HOST_LEASE_STATUS_RESULT', { lease: this.leaseOrNull() }, cid);
        return;
      case 'HOST_LEASE_RELEASE': {
        const current = this.leaseOrNull();
        const requested = typeof payload.executionId === 'string' ? payload.executionId : undefined;
        if (current && requested && current.executionId !== requested) {
          this.send('HOST_LEASE_DENIED', { code: 'LEASE_HELD', message: '凭证不匹配', holder: current }, cid);
          return;
        }
        this.lease = null;
        this.send('HOST_LEASE_RELEASED', {}, cid);
        return;
      }
      case 'TOOL_EXECUTION_REQUEST': {
        const chatId = typeof payload.chatId === 'string' ? payload.chatId : undefined;
        const current = this.leaseOrNull();
        if (chatId && current?.chatId !== chatId) {
          this.send('TOOL_EXECUTION_RESPONSE', { success: false, error: '[LEASE_EXPIRED] 已过期' }, cid);
          return;
        }
        if (current) {
          current.lastActivityAt = Date.now();
          current.expiresAt = Date.now() + LEASE_TTL_MS;
        }
        this.send('TOOL_EXECUTION_RESPONSE', { success: true, result: { ok: true } }, cid);
        return;
      }
      case 'HOST_WORKSPACE_LIST': {
        this.send('HOST_WORKSPACE_LIST_RESULT', {
          sessionId: String(payload.sessionId ?? ''),
          entries: [...this.files.entries()].map(([path, data]) => ({ path, size: data.byteLength, type: 'file', mtime: 1000 })),
        }, cid);
        return;
      }
      case 'HOST_WORKSPACE_READ': {
        const path = String(payload.path ?? '');
        const data = this.files.get(path);
        if (!data) {
          this.send('ERROR', { message: `missing ${path}` }, cid);
          return;
        }
        this.send('FILE_METADATA', { fileName: path, fileSize: data.byteLength, path }, cid);
        this.ws.send(data, { binary: true });
        return;
      }
      case 'HOST_FILE_PUSH':
        this.pendingPush = { correlationId: cid, path: String(payload.path ?? ''), size: Number(payload.size ?? 0) };
        return;
      default:
        return;
    }
  }
}

let home: string;
let server: BridgeServer;
let port: number;
let plugin: LeasePlugin;
let client: DaemonClient;
let workspaceDir: string;
let workspace: WorkspaceSession;

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'anx-lease-home-'));
  workspaceDir = mkdtempSync(join(tmpdir(), 'anx-lease-ws-'));
  process.env.ANX_HOME = home;
  workspace = WorkspaceSession.open(workspaceDir, { id: 'lease-demo' });
  server = new BridgeServer({ port: 0, token: TOKEN, version: '0.0.0-test' });
  port = await server.start();
  plugin = await LeasePlugin.connect(port);
  plugin.hello();
  client = await DaemonClient.connect({ port, token: TOKEN });
  for (let attempt = 0; attempt < 50; attempt++) {
    const status = await client.status();
    if (status.extension.connected) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
});

afterAll(async () => {
  client?.close();
  plugin?.close();
  await server?.stop();
  rmSync(home, { recursive: true, force: true });
  rmSync(workspaceDir, { recursive: true, force: true });
});

beforeEach(async () => {
  plugin.busy = false;
  plugin.files.clear();
  if (plugin.lease) await client.releaseLease(plugin.lease.executionId).catch(() => undefined);
  new LeaseStore(workspaceDir).clear();
});

describe('执行租约', () => {
  it('申请后返回 4 位执行 ID，并把凭证写入本地工作区', async () => {
    const execution = await ensureExecution(client, workspace);
    expect(execution.supported).toBe(true);
    expect(execution.executionId).toMatch(/^[A-Z2-9]{4}$/);
    expect(execution.sessionId).toBe(execution.executionId);
    expect(execution.chatId).toBe(`anx-host-${execution.executionId}`);
    const stored = JSON.parse(readFileSync(join(workspaceDir, '.anx', 'lease.json'), 'utf8'));
    expect(stored.executionId).toBe(execution.executionId);
  });

  it('同一工作区再次申请会续接同一执行 ID', async () => {
    const first = await ensureExecution(client, workspace);
    const second = await ensureExecution(client, workspace);
    expect(second.executionId).toBe(first.executionId);
  });

  it('其他 CLI（不同执行 ID）会被拒绝', async () => {
    const first = await ensureExecution(client, workspace);
    expect(first.executionId).toBeDefined();
    // 模拟另一个工作区：删除本地凭证后申请
    new LeaseStore(workspaceDir).clear();
    await expect(ensureExecution(client, workspace)).rejects.toThrow(/LEASE_HELD/);
  });

  it('侧边栏有任务运行时拒绝申请', async () => {
    plugin.busy = true;
    await expect(ensureExecution(client, workspace)).rejects.toThrow(/SIDEPANEL_BUSY/);
  });

  it('工具调用会刷新过期时间', async () => {
    const execution = await ensureExecution(client, workspace);
    const before = (await client.leaseStatus())?.expiresAt ?? 0;
    plugin.lease!.expiresAt = Date.now() + 1000;
    await new Promise(resolve => setTimeout(resolve, 20));
    const result = await client.call('browser_observe', {}, { chatId: execution.chatId });
    expect(result.success).toBe(true);
    const after = (await client.leaseStatus())?.expiresAt ?? 0;
    expect(after).toBeGreaterThan(Date.now() + 10_000);
    expect(before).toBeGreaterThan(0);
  });

  it('过期后凭证失效，工具调用被拒绝', async () => {
    const execution = await ensureExecution(client, workspace);
    plugin.expire();
    expect(await client.leaseStatus()).toBeNull();
    const result = await client.call('browser_observe', {}, { chatId: execution.chatId });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/LEASE_EXPIRED/);
  });

  it('释放后可被新的执行 ID 申请', async () => {
    const first = await ensureExecution(client, workspace);
    const released = await releaseExecution(client, workspace);
    expect(released).toBe(first.executionId);
    expect(await client.leaseStatus()).toBeNull();
    const second = await ensureExecution(client, workspace);
    expect(second.supported).toBe(true);
    expect(second.executionId).toMatch(/^[A-Z2-9]{4}$/);
  });
});
