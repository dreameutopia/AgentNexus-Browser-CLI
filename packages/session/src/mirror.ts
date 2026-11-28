import { basename } from 'node:path';
import type { HostWorkspaceEntry } from '@agentnexus/protocol';
import type { WorkspaceSession } from './workspace.js';

/** DaemonClient 的结构子集（避免 session -> bridge 的反向依赖） */
export interface WorkspaceTransport {
  listWorkspace(sessionId: string): Promise<HostWorkspaceEntry[]>;
  pull(sessionId: string, path: string): Promise<Buffer>;
  upload(input: { name: string; data: Buffer; path: string; sessionId: string }): Promise<{ path: string }>;
}

export interface MirrorOptions {
  /** 单文件上限（插件 WS 单帧 32 MiB） */
  maxFileBytes?: number;
  /** 单次同步最多处理的文件数 */
  maxFiles?: number;
}

export interface PushResult {
  pushed: string[];
  skipped: string[];
  /** 推送完成后的远端快照，作为调用后 diff 的基线 */
  snapshot: Map<string, HostWorkspaceEntry>;
}

export interface PullResult {
  pulled: string[];
  skipped: string[];
  snapshot: Map<string, HostWorkspaceEntry>;
}

const DEFAULT_MAX_FILE_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_FILES = 300;
const EXCLUDED_PATHS = new Set(['citations.json', '.anx', 'node_modules', '.git']);

function toSnapshot(entries: HostWorkspaceEntry[]): Map<string, HostWorkspaceEntry> {
  return new Map(entries.filter(entry => entry.type === 'file').map(entry => [entry.path, entry]));
}

/**
 * 本地工作区 <-> 插件会话工作区 双向镜像。
 *
 * 插件的工具只能读写 IndexedDB 会话工作区，而 CLI 的工作区是本地文件夹。
 * 每次工具调用前后各做一次增量同步：
 *   1. 调用前：本地新增/变更文件推送到插件（保证 excel 等按相对路径能读到）；
 *   2. 调用后：以调用前的远端快照为基线，把插件新增/变更文件拉回本地。
 */
export class WorkspaceMirror {
  private readonly maxFileBytes: number;
  private readonly maxFiles: number;

  constructor(
    private readonly workspace: WorkspaceSession,
    private readonly transport: WorkspaceTransport,
    private readonly sessionId: string,
    options: MirrorOptions = {},
  ) {
    this.maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    this.maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  }

  /** 本地 -> 插件：只推送远端缺失或大小不同的文件 */
  async pushLocalChanges(): Promise<PushResult> {
    const remote = toSnapshot(await this.transport.listWorkspace(this.sessionId));
    const pushed: string[] = [];
    const skipped: string[] = [];

    const localFiles = this.workspace.list().filter(entry =>
      entry.type === 'file'
      && !EXCLUDED_PATHS.has(entry.path)
      && !entry.path.split('/').some(segment => EXCLUDED_PATHS.has(segment)));

    for (const file of localFiles) {
      if (pushed.length >= this.maxFiles) {
        skipped.push(file.path);
        continue;
      }
      if (file.size > this.maxFileBytes) {
        skipped.push(file.path);
        continue;
      }
      const existing = remote.get(file.path);
      // 远端比本地新（大小一致且 mtime 不早于本地）才跳过；这样「同大小改写」的脚本也会重新推送
      if (
        existing
        && existing.size === file.size
        && (!file.mtime || !existing.mtime || existing.mtime >= file.mtime)
      ) continue;
      try {
        const data = this.workspace.readFile(file.path);
        await this.transport.upload({
          name: basename(file.path),
          data,
          path: file.path,
          sessionId: this.sessionId,
        });
        pushed.push(file.path);
      } catch {
        skipped.push(file.path);
      }
    }

    const snapshot = toSnapshot(await this.transport.listWorkspace(this.sessionId));
    return { pushed, skipped, snapshot };
  }

  /** 插件 -> 本地：以调用前快照为基线，拉取新增/变更文件 */
  async pullRemoteChanges(before: Map<string, HostWorkspaceEntry>): Promise<PullResult> {
    const after = await this.transport.listWorkspace(this.sessionId);
    const pulled: string[] = [];
    const skipped: string[] = [];

    for (const entry of after) {
      if (entry.type !== 'file') continue;
      if (EXCLUDED_PATHS.has(entry.path)) continue;
      if (entry.path.split('/').some(segment => EXCLUDED_PATHS.has(segment))) continue;

      const previous = before.get(entry.path);
      const changed = !previous
        || previous.size !== entry.size
        || previous.mtime !== entry.mtime;
      if (!changed) continue;

      if (entry.size > this.maxFileBytes) {
        skipped.push(entry.path);
        continue;
      }
      try {
        const data = await this.transport.pull(this.sessionId, entry.path);
        this.workspace.saveBinary(entry.path, data, 'pull');
        pulled.push(entry.path);
      } catch {
        skipped.push(entry.path);
      }
    }

    return {
      pulled,
      skipped,
      snapshot: toSnapshot(await this.transport.listWorkspace(this.sessionId)),
    };
  }
}
