import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { mkdirSync } from 'node:fs';
import { manifestPath, SESSION_SCHEMA_VERSION } from './paths.js';

export type ArtifactSource = 'tool' | 'upload' | 'pull' | 'cite' | 'script';

export interface ArtifactEntry {
  id: string;
  path: string;
  size: number;
  sha256?: string;
  mime?: string;
  createdAt: string;
  source: ArtifactSource;
  tool?: string;
}

export interface ManifestData {
  version: number;
  sessionId: string;
  updatedAt: string;
  entries: ArtifactEntry[];
}

export function sha256(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

/** 原子写 JSON：先写 .tmp 再 rename，避免中途崩溃留下半截文件 */
export function atomicWriteJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

export class ManifestStore {
  constructor(
    private readonly workspaceDir: string,
    private readonly sessionId: string,
  ) {}

  read(): ManifestData {
    const file = manifestPath(this.workspaceDir);
    if (!existsSync(file)) {
      return { version: SESSION_SCHEMA_VERSION, sessionId: this.sessionId, updatedAt: new Date().toISOString(), entries: [] };
    }
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as ManifestData;
      if (!parsed || !Array.isArray(parsed.entries)) throw new Error('manifest 结构无效');
      return { ...parsed, sessionId: this.sessionId, entries: parsed.entries };
    } catch {
      return { version: SESSION_SCHEMA_VERSION, sessionId: this.sessionId, updatedAt: new Date().toISOString(), entries: [] };
    }
  }

  /** 记录产物（同路径覆盖为最新条目） */
  record(entry: Omit<ArtifactEntry, 'id' | 'createdAt'> & { createdAt?: string }): ArtifactEntry {
    const manifest = this.read();
    const artifact: ArtifactEntry = {
      id: randomUUID(),
      createdAt: entry.createdAt ?? new Date().toISOString(),
      ...entry,
    };
    manifest.entries = manifest.entries.filter(item => item.path !== artifact.path);
    manifest.entries.push(artifact);
    manifest.updatedAt = new Date().toISOString();
    atomicWriteJson(manifestPath(this.workspaceDir), manifest);
    return artifact;
  }

  list(source?: ArtifactSource): ArtifactEntry[] {
    const entries = this.read().entries;
    return source ? entries.filter(item => item.source === source) : entries;
  }

  find(path: string): ArtifactEntry | undefined {
    return this.read().entries.find(item => item.path === path);
  }
}
