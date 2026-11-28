import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { CitationStore, type Citation } from './citations.js';
import { ManifestStore, atomicWriteJson, sha256, type ArtifactEntry } from './manifest.js';
import {
  assertQuotaForWrite,
  assertWorkspaceRelativePath,
  auditLogPath,
  citationsPath,
  ensureWorkspaceLayout,
  isWorkspaceRelativePath,
  manifestPath,
  measureWorkspace,
  resolveInWorkspace,
  sessionMetaPath,
  SESSION_SCHEMA_VERSION,
  toWorkspaceRelative,
  WORKSPACE_DIRS,
} from './paths.js';

export interface SessionMeta {
  id: string;
  name: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  schemaVersion: number;
}

export interface WorkspaceFileInfo {
  path: string;
  type: 'file' | 'dir';
  size: number;
  mtime?: number;
}

const MIME_BY_EXT: Record<string, string> = {
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json',
  '.csv': 'text/csv; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.zip': 'application/zip',
};

export function guessMime(path: string): string {
  return MIME_BY_EXT[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

export interface WriteOptions {
  source?: ArtifactEntry['source'];
  tool?: string;
  mime?: string;
  /** 覆盖已有文件（默认允许，产物通道语义） */
  overwrite?: boolean;
}

/**
 * 一个会话 = 一个工作区目录。
 *
 * 目录结构与插件会话工作区同构：inputs/ outputs/ results/ content/
 * references/ scripts/，另有 .anx/ 存放会话元信息、manifest 与审计日志。
 */
export class WorkspaceSession {
  readonly dir: string;
  readonly meta: SessionMeta;
  readonly manifest: ManifestStore;
  readonly citations: CitationStore;

  private constructor(dir: string, meta: SessionMeta) {
    this.dir = dir;
    this.meta = meta;
    this.manifest = new ManifestStore(dir, meta.id);
    this.citations = new CitationStore(dir);
  }

  /** 打开（必要时创建）一个工作区目录 */
  static open(dir: string, options: { id?: string; name?: string; title?: string } = {}): WorkspaceSession {
    const absolute = resolve(dir);
    ensureWorkspaceLayout(absolute);
    const metaFile = sessionMetaPath(absolute);
    const now = new Date().toISOString();
    let meta: SessionMeta;
    if (existsSync(metaFile)) {
      try {
        meta = JSON.parse(readFileSync(metaFile, 'utf8')) as SessionMeta;
        meta.id = options.id ?? meta.id;
        meta.name = options.name ?? meta.name ?? meta.id;
      } catch {
        meta = WorkspaceSession.freshMeta(absolute, options, now);
      }
    } else {
      meta = WorkspaceSession.freshMeta(absolute, options, now);
    }
    meta.updatedAt = now;
    atomicWriteJson(metaFile, meta);

    // 保证 manifest 与 citations 文件存在（首次打开即落盘，便于外部工具消费）
    if (!existsSync(manifestPath(absolute))) {
      atomicWriteJson(manifestPath(absolute), {
        version: SESSION_SCHEMA_VERSION,
        sessionId: meta.id,
        updatedAt: now,
        entries: [],
      });
    }
    if (!existsSync(citationsPath(absolute))) {
      atomicWriteJson(citationsPath(absolute), { version: 1, citations: [] });
    }

    const session = new WorkspaceSession(absolute, meta);
    session.audit('session.open', { id: meta.id, dir: absolute });
    return session;
  }

  private static freshMeta(dir: string, options: { id?: string; name?: string; title?: string }, now: string): SessionMeta {
    const id = options.id ?? options.name ?? 'default';
    return {
      id,
      name: options.name ?? id,
      title: options.title ?? id,
      createdAt: now,
      updatedAt: now,
      schemaVersion: SESSION_SCHEMA_VERSION,
    };
  }

  toRelative(absolutePath: string): string {
    return toWorkspaceRelative(this.dir, absolutePath);
  }

  resolve(relPath: string): string {
    return resolveInWorkspace(this.dir, relPath);
  }

  audit(action: string, data?: Record<string, unknown>): void {
    try {
      appendFileSync(auditLogPath(this.dir), `${JSON.stringify({ ts: new Date().toISOString(), action, ...data })}\n`, 'utf8');
    } catch {
      // 审计日志失败不影响主流程
    }
  }

  touch(): void {
    this.meta.updatedAt = new Date().toISOString();
    atomicWriteJson(sessionMetaPath(this.dir), this.meta);
  }

  /** 写文件并按 manifest 记账 */
  writeFile(relPath: string, data: Buffer | string, options: WriteOptions = {}): ArtifactEntry {
    assertWorkspaceRelativePath(relPath);
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    const target = this.resolve(relPath);
    if (existsSync(target) && options.overwrite === false) {
      throw new Error(`文件已存在: ${relPath}`);
    }
    const replacingBytes = existsSync(target) && statSync(target).isFile() ? statSync(target).size : 0;
    assertQuotaForWrite(this.dir, bytes.byteLength, replacingBytes);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    const entry = this.manifest.record({
      path: relPath,
      size: bytes.byteLength,
      sha256: sha256(bytes),
      mime: options.mime ?? guessMime(relPath),
      source: options.source ?? 'tool',
      ...(options.tool ? { tool: options.tool } : {}),
    });
    this.audit('workspace.write', { path: relPath, size: bytes.byteLength, source: entry.source });
    this.touch();
    return entry;
  }

  readFile(relPath: string): Buffer {
    const target = this.resolve(relPath);
    if (!existsSync(target)) throw new Error(`文件不存在: ${relPath}`);
    const stat = statSync(target);
    if (!stat.isFile()) throw new Error(`不是文件: ${relPath}`);
    return readFileSync(target);
  }

  readText(relPath: string, maxChars = 200_000): { text: string; truncated: boolean } {
    const raw = this.readFile(relPath).toString('utf8');
    if (raw.length <= maxChars) return { text: raw, truncated: false };
    return { text: raw.slice(0, maxChars), truncated: true };
  }

  /** 本地文件 -> 工作区（默认落在 inputs/） */
  uploadFile(sourcePath: string, targetRel?: string): ArtifactEntry {
    const absolute = resolve(sourcePath);
    if (!existsSync(absolute)) throw new Error(`源文件不存在: ${sourcePath}`);
    const stat = statSync(absolute);
    if (!stat.isFile()) throw new Error(`不是文件: ${sourcePath}`);
    const rel = targetRel ?? `inputs/${absolute.split(/[\\/]/).pop()}`;
    assertWorkspaceRelativePath(rel);
    const target = this.resolve(rel);
    const replacingBytes = existsSync(target) && statSync(target).isFile() ? statSync(target).size : 0;
    assertQuotaForWrite(this.dir, stat.size, replacingBytes);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(absolute, target);
    const entry = this.manifest.record({
      path: rel,
      size: stat.size,
      sha256: sha256(readFileSync(target)),
      mime: guessMime(rel),
      source: 'upload',
    });
    this.audit('workspace.upload', { from: absolute, path: rel, size: stat.size });
    this.touch();
    return entry;
  }

  /** 保存二进制产物（插件下发的文件） */
  saveBinary(relPath: string, data: Buffer, source: ArtifactEntry['source'] = 'pull'): ArtifactEntry {
    return this.writeFile(relPath, data, { source });
  }

  list(prefix = ''): WorkspaceFileInfo[] {
    const results: WorkspaceFileInfo[] = [];
    const walk = (relDir: string): void => {
      const absolute = relDir ? this.resolve(relDir) : this.dir;
      if (!existsSync(absolute)) return;
      for (const item of readdirSync(absolute, { withFileTypes: true })) {
        if (item.name === '.anx' || item.name === 'node_modules' || item.name === '.git') continue;
        const rel = relDir ? `${relDir}/${item.name}` : item.name;
        if (item.isDirectory()) {
          results.push({ path: rel, type: 'dir', size: 0 });
          walk(rel);
        } else {
          let size = 0;
          let mtime: number | undefined;
          try {
            const stat = statSync(join(absolute, item.name));
            size = stat.size;
            mtime = stat.mtimeMs;
          } catch {
            // 并发删除
          }
          results.push({ path: rel, type: 'file', size, ...(mtime !== undefined ? { mtime } : {}) });
        }
      }
    };
    if (prefix && !isWorkspaceRelativePath(prefix)) throw new Error(`非法前缀: ${prefix}`);
    walk(prefix);
    return results;
  }

  stats(): { entries: number; bytes: number; largestFile: number } {
    return measureWorkspace(this.dir);
  }

  addCitation(input: Omit<Citation, 'id' | 'capturedAt'> & { id?: string }): Citation {
    const citation = this.citations.add(input);
    this.audit('citation.add', { id: citation.id, url: citation.url });
    return citation;
  }

  artifacts(): ArtifactEntry[] {
    return this.manifest.list();
  }

  /** 工作区标准子目录（用于提示与补全） */
  static readonly dirs = WORKSPACE_DIRS;
}

export type { ArtifactEntry };
