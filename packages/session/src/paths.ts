import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { WORKSPACE_MAX_FILE_BYTES, WORKSPACE_MAX_ENTRIES, WORKSPACE_MAX_TOTAL_BYTES } from '@agentnexus/protocol';

export { WORKSPACE_MAX_FILE_BYTES, WORKSPACE_MAX_ENTRIES, WORKSPACE_MAX_TOTAL_BYTES };

export const WORKSPACE_DIRS = ['inputs', 'outputs', 'results', 'content', 'references', 'scripts'] as const;
export type WorkspaceDir = (typeof WORKSPACE_DIRS)[number];

export const SESSION_SCHEMA_VERSION = 1;

/** `ANX_HOME` 可覆盖（测试与多实例隔离） */
export function anxHome(): string {
  const override = process.env.ANX_HOME;
  return resolve(override && override.trim() ? override : join(homedir(), '.agentnexus', 'browse-cli'));
}

export function sessionsDir(): string {
  return join(anxHome(), 'sessions');
}

export function currentPointerPath(): string {
  return join(anxHome(), 'current.json');
}

export function daemonLockPath(): string {
  return join(anxHome(), 'daemon.json');
}

export function auditLogPath(sessionDir: string): string {
  return join(sessionDir, '.anx', 'audit.log');
}

export function sessionMetaPath(sessionDir: string): string {
  return join(sessionDir, '.anx', 'session.json');
}

export function manifestPath(sessionDir: string): string {
  return join(sessionDir, '.anx', 'manifest.json');
}

export function citationsPath(sessionDir: string): string {
  return join(sessionDir, 'citations.json');
}

export function leasePath(sessionDir: string): string {
  return join(sessionDir, '.anx', 'lease.json');
}

/** 会话 id 只允许安全字符（同时是目录名） */
export function isSessionId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id) && !id.includes('..');
}

export function assertSessionId(id: string): string {
  if (!isSessionId(id)) throw new Error(`非法会话 id: ${JSON.stringify(id)}（允许字母、数字、. _ -，最长 64）`);
  return id;
}

/** 工作区相对 POSIX 路径：拒绝绝对路径、盘符、..、反斜杠、控制符 */
export function isWorkspaceRelativePath(path: string): boolean {
  if (!path || path.length > 1024) return false;
  if (path.startsWith('/') || /^[A-Za-z]:/.test(path)) return false;
  return path.split('/').every(segment =>
    segment !== '' && segment !== '.' && segment !== '..' &&
    !segment.includes('\\') && !/[\u0000-\u001f\u007f]/.test(segment),
  );
}

export function assertWorkspaceRelativePath(path: string): string {
  if (!isWorkspaceRelativePath(path)) throw new Error(`非法工作区路径: ${JSON.stringify(path)}`);
  return path;
}

/** 绝对路径 -> 工作区相对路径（POSIX 分隔符）；越界抛错 */
export function toWorkspaceRelative(workspaceDir: string, absolutePath: string): string {
  const root = realpathSync(workspaceDir);
  const abs = resolve(absolutePath);
  const rel = relative(root, abs);
  if (!rel || rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`路径不在工作区内: ${absolutePath}`);
  }
  return rel.split(sep).join('/');
}

/** 找到最近的已存在祖先（用于 realpath 校验尚未创建的文件） */
function nearestExisting(path: string): string {
  let current = path;
  for (;;) {
    if (existsSync(current)) return current;
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

/**
 * 工作区相对路径 -> 本地绝对路径。
 * 通过 realpath 校验最近存在祖先，阻断符号链接逃逸；不存在的中间目录按字面拼接。
 */
export function resolveInWorkspace(workspaceDir: string, relPath: string): string {
  assertWorkspaceRelativePath(relPath);
  const root = realpathSync(workspaceDir);
  const abs = join(root, ...relPath.split('/'));
  const existing = nearestExisting(abs);
  const realExisting = realpathSync(existing);
  const realRoot = root.endsWith(sep) ? root : root + sep;
  if (realExisting !== root && !(realExisting + sep).startsWith(realRoot)) {
    throw new Error(`路径越界（符号链接逃逸）: ${relPath}`);
  }
  return abs;
}

/** 确保工作区骨架目录存在 */
export function ensureWorkspaceLayout(workspaceDir: string): void {
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(join(workspaceDir, '.anx'), { recursive: true });
  for (const dir of WORKSPACE_DIRS) mkdirSync(join(workspaceDir, dir), { recursive: true });
}

export interface QuotaSnapshot {
  entries: number;
  bytes: number;
  largestFile: number;
}

/** 递归统计工作区用量（跳过 .anx 与 node_modules） */
export function measureWorkspace(workspaceDir: string): QuotaSnapshot {
  const snapshot: QuotaSnapshot = { entries: 0, bytes: 0, largestFile: 0 };
  const walk = (dir: string): void => {
    let items: import('node:fs').Dirent[];
    try {
      items = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (item.name === '.anx' || item.name === 'node_modules' || item.name === '.git') continue;
      const full = join(dir, item.name);
      snapshot.entries += 1;
      if (item.isDirectory()) {
        walk(full);
        continue;
      }
      try {
        const size = statSync(full).size;
        snapshot.bytes += size;
        snapshot.largestFile = Math.max(snapshot.largestFile, size);
      } catch {
        // 并发删除时忽略
      }
    }
  };
  walk(workspaceDir);
  return snapshot;
}

/** 写入前配额校验（文件级 + 总量 + 条目数）；覆盖已有文件时扣除旧体积 */
export function assertQuotaForWrite(workspaceDir: string, incomingBytes: number, replacingBytes = 0): void {
  if (incomingBytes > WORKSPACE_MAX_FILE_BYTES) {
    throw new Error(`单文件超过 128 MiB 上限: ${incomingBytes}`);
  }
  const current = measureWorkspace(workspaceDir);
  if (current.bytes - replacingBytes + incomingBytes > WORKSPACE_MAX_TOTAL_BYTES) {
    throw new Error(`工作区总量将超过 256 MiB 上限（当前 ${current.bytes}）`);
  }
  if (current.entries + 1 > WORKSPACE_MAX_ENTRIES) {
    throw new Error('工作区条目数将超过 2048 上限');
  }
}

export function workspaceDisplayName(dir: string): string {
  return basename(dir);
}
