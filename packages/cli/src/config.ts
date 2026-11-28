import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import type { DaemonLock } from '@agentnexus/protocol';
import { daemonLockPath } from '@agentnexus/session';

export interface CliGlobalOptions {
  workspace?: string;
  session?: string;
  json?: boolean;
}

export function readLock(): DaemonLock | null {
  const file = daemonLockPath();
  if (!existsSync(file)) return null;
  try {
    const lock = JSON.parse(readFileSync(file, 'utf8')) as DaemonLock;
    if (!lock || typeof lock.port !== 'number' || typeof lock.token !== 'string' || !lock.token) return null;
    return lock;
  } catch {
    return null;
  }
}

export function writeLock(lock: DaemonLock): void {
  const file = daemonLockPath();
  mkdirSync(dirname(file), { recursive: true });
  // mode 在 Windows 上会被忽略；在 POSIX 上限制为仅当前用户可读
  writeFileSync(file, `${JSON.stringify(lock, null, 2)}\n`, { mode: 0o600 });
}

export function removeLock(port?: number): void {
  const file = daemonLockPath();
  const current = readLock();
  if (port && current && current.port !== port) return;
  try {
    rmSync(file, { force: true });
  } catch {
    // 忽略
  }
}

export function newToken(): string {
  return randomBytes(32).toString('hex');
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export function pickGlobalOptions(options: Record<string, unknown>): CliGlobalOptions {
  return {
    ...(typeof options.workspace === 'string' ? { workspace: options.workspace } : {}),
    ...(typeof options.session === 'string' ? { session: options.session } : {}),
    ...(options.json === true ? { json: true } : {}),
  };
}

export function workspaceHint(options: CliGlobalOptions): string {
  return options.workspace ? `--workspace ${options.workspace}` : '当前会话';
}
