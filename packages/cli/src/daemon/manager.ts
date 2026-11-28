import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { DaemonClient } from '@agentnexus/bridge';
import {
  DEFAULT_RELAY_PORT,
  PORT_FALLBACK_END,
  PORT_FALLBACK_START,
  type DaemonLock,
  type DaemonStatus,
} from '@agentnexus/protocol';
import { isProcessAlive, newToken, readLock, removeLock } from '../config.js';

export interface EnsureDaemonOptions {
  port?: number;
  timeoutMs?: number;
  quiet?: boolean;
}

function statusUrl(port: number): string {
  return `http://127.0.0.1:${port}/status`;
}

export async function fetchStatus(port: number, timeoutMs = 1500): Promise<{ ok: boolean; data?: DaemonStatus }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(statusUrl(port), { signal: controller.signal });
    if (!response.ok) return { ok: false };
    const data = (await response.json()) as DaemonStatus & { ok?: boolean };
    if (!data || data.ok !== true) return { ok: false };
    return { ok: true, data };
  } catch {
    return { ok: false };
  } finally {
    clearTimeout(timer);
  }
}

export async function isPortFree(port: number): Promise<boolean> {
  return new Promise(resolveFree => {
    const server = createServer();
    server.once('error', () => resolveFree(false));
    server.once('listening', () => {
      server.close(() => resolveFree(true));
    });
    server.listen(port, '127.0.0.1');
  });
}

async function selectPort(preferred?: number): Promise<number> {
  const candidates = [
    ...(preferred ? [preferred] : []),
    DEFAULT_RELAY_PORT,
    ...Array.from({ length: PORT_FALLBACK_END - PORT_FALLBACK_START + 1 }, (_, index) => PORT_FALLBACK_START + index),
  ];
  for (const port of [...new Set(candidates)]) {
    if (await isPortFree(port)) return port;
  }
  throw new Error(`端口 ${candidates.join('/')} 均被占用，无法启动 daemon。请先停止占用进程或使用 --port 指定其他端口。`);
}

function entryScript(): string {
  const script = process.argv[1];
  if (!script) throw new Error('无法定位 CLI 入口脚本（process.argv[1] 为空）');
  return resolve(script);
}

async function waitForDaemon(port: number, timeoutMs: number): Promise<DaemonLock | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const lock = readLock();
    if (lock && lock.port === port) {
      const status = await fetchStatus(port, 800);
      if (status.ok) return lock;
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 120));
  }
  return null;
}

/** 确保后台 daemon 在运行（单实例）；返回锁信息 */
export async function ensureDaemon(options: EnsureDaemonOptions = {}): Promise<DaemonLock> {
  const existing = readLock();
  if (existing && isProcessAlive(existing.pid)) {
    if (!options.port || options.port === existing.port) {
      const status = await fetchStatus(existing.port);
      if (status.ok) return existing;
    }
  }
  if (existing) removeLock(existing.port);

  const port = await selectPort(options.port);
  const token = process.env.ANX_DAEMON_TOKEN ?? newToken();
  const script = entryScript();

  const child = spawn(process.execPath, [script, 'serve', '--daemon', '--port', String(port)], {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      ANX_DAEMON_TOKEN: token,
      ANX_DAEMON_PORT: String(port),
    },
    windowsHide: true,
  });
  child.unref();

  const lock = await waitForDaemon(port, options.timeoutMs ?? 10_000);
  if (!lock) {
    throw new Error(`daemon 启动失败（端口 ${port}）。请运行 \`anx serve --port ${port}\` 查看错误。`);
  }
  if (!options.quiet) {
    // 输出交给调用方决定，这里不打印，避免污染 MCP stdio
  }
  return lock;
}

export async function connectDaemon(options: EnsureDaemonOptions = {}): Promise<{ lock: DaemonLock; client: DaemonClient }> {
  const lock = await ensureDaemon(options);
  const client = await DaemonClient.connect({ port: lock.port, token: lock.token, timeoutMs: 5000 });
  return { lock, client };
}

export async function stopDaemon(): Promise<boolean> {
  const lock = readLock();
  if (!lock) return false;
  try {
    await fetch(`http://127.0.0.1:${lock.port}/shutdown`, {
      method: 'POST',
      headers: { 'x-anx-token': lock.token },
    });
  } catch {
    // 进程可能已退出
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const status = await fetchStatus(lock.port, 400);
    if (!status.ok) break;
    await new Promise(resolveWait => setTimeout(resolveWait, 150));
  }
  removeLock(lock.port);
  return true;
}

/** 打开系统浏览器（用于插件端口诱导页） */
export function openBrowser(url: string): boolean {
  const platform = process.platform;
  const command = platform === 'win32' ? 'cmd' : platform === 'darwin' ? 'open' : 'xdg-open';
  const args = platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
