import { existsSync, readFileSync } from 'node:fs';
import { atomicWriteJson } from './manifest.js';
import { leasePath } from './paths.js';

export interface StoredLease {
  executionId: string;
  sessionId: string;
  chatId: string;
  workspaceRoot: string;
  expiresAt: number;
  updatedAt: string;
}

/**
 * 本地执行凭证持久化：每个 CLI 进程都是短生命周期，
 * 通过工作区 `.anx/lease.json` 把 4 位执行 ID 续接到插件侧租约。
 */
export class LeaseStore {
  constructor(private readonly workspaceDir: string) {}

  read(): StoredLease | null {
    const file = leasePath(this.workspaceDir);
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as StoredLease;
      if (!parsed || typeof parsed.executionId !== 'string' || typeof parsed.sessionId !== 'string') return null;
      return parsed;
    } catch {
      return null;
    }
  }

  write(lease: Omit<StoredLease, 'updatedAt'>): StoredLease {
    const stored: StoredLease = { ...lease, updatedAt: new Date().toISOString() };
    atomicWriteJson(leasePath(this.workspaceDir), stored);
    return stored;
  }

  clear(): void {
    atomicWriteJson(leasePath(this.workspaceDir), {});
  }
}
