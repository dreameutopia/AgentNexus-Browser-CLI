import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { atomicWriteJson } from './manifest.js';
import {
  assertSessionId,
  anxHome,
  currentPointerPath,
  ensureWorkspaceLayout,
  isSessionId,
  sessionMetaPath,
  sessionsDir,
} from './paths.js';
import { WorkspaceSession, type SessionMeta } from './workspace.js';

export interface OpenSessionOptions {
  /** 直接指定工作区目录（= 一次会话），优先于 session */
  workspace?: string;
  /** 具名会话 id（ANX_HOME/sessions/<id>） */
  session?: string;
  /** 不存在时是否创建（默认 true） */
  create?: boolean;
  title?: string;
}

export class SessionStore {
  readonly root: string;

  constructor(root = sessionsDir()) {
    this.root = resolve(root);
  }

  private metaOf(dir: string): SessionMeta | null {
    const file = sessionMetaPath(dir);
    if (!existsSync(file)) return null;
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as SessionMeta;
    } catch {
      return null;
    }
  }

  ensureRoot(): void {
    mkdirSync(this.root, { recursive: true });
    mkdirSync(anxHome(), { recursive: true });
  }

  list(): Array<SessionMeta & { dir: string }> {
    this.ensureRoot();
    const items: Array<SessionMeta & { dir: string }> = [];
    for (const name of readdirSync(this.root, { withFileTypes: true })) {
      if (!name.isDirectory() || !isSessionId(name.name)) continue;
      const dir = join(this.root, name.name);
      const meta = this.metaOf(dir);
      if (meta) items.push({ ...meta, dir });
    }
    return items.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  }

  get(id: string): WorkspaceSession {
    assertSessionId(id);
    const dir = join(this.root, id);
    if (!existsSync(join(dir, '.anx', 'session.json'))) {
      throw new Error(`会话不存在: ${id}（可用 anx session list 查看）`);
    }
    return WorkspaceSession.open(dir, { id });
  }

  create(name?: string, title?: string): WorkspaceSession {
    this.ensureRoot();
    const id = name && name.trim() ? name.trim() : `session-${new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14)}-${randomBytes(2).toString('hex')}`;
    assertSessionId(id);
    const dir = join(this.root, id);
    if (existsSync(join(dir, '.anx', 'session.json'))) {
      throw new Error(`会话已存在: ${id}（如需复用请 anx session use ${id}）`);
    }
    ensureWorkspaceLayout(dir);
    const session = WorkspaceSession.open(dir, { id, name: id, title: title ?? id });
    this.use(id);
    return session;
  }

  currentId(): string | undefined {
    const file = currentPointerPath();
    if (!existsSync(file)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { sessionId?: string };
      return parsed.sessionId && isSessionId(parsed.sessionId) ? parsed.sessionId : undefined;
    } catch {
      return undefined;
    }
  }

  use(id: string): void {
    assertSessionId(id);
    if (!existsSync(join(this.root, id, '.anx', 'session.json'))) {
      throw new Error(`会话不存在: ${id}`);
    }
    this.ensureRoot();
    atomicWriteJson(currentPointerPath(), { sessionId: id, updatedAt: new Date().toISOString() });
  }

  remove(id: string): void {
    assertSessionId(id);
    const dir = join(this.root, id);
    if (!existsSync(dir)) throw new Error(`会话不存在: ${id}`);
    rmSync(dir, { recursive: true, force: true });
    if (this.currentId() === id) {
      atomicWriteJson(currentPointerPath(), { sessionId: 'default', updatedAt: new Date().toISOString() });
    }
  }

  /** 默认会话（不存在则创建） */
  default(): WorkspaceSession {
    const dir = join(this.root, 'default');
    if (!existsSync(join(dir, '.anx', 'session.json'))) {
      ensureWorkspaceLayout(dir);
      return WorkspaceSession.open(dir, { id: 'default', name: 'default', title: '默认会话' });
    }
    return WorkspaceSession.open(dir, { id: 'default' });
  }
}

function sanitizeWorkspaceId(dir: string): string {
  const raw = basename(dir).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 48);
  return isSessionId(raw) ? raw : `ws-${randomBytes(4).toString('hex')}`;
}

/** 打开会话：--workspace 优先，其次 --session / ANX_SESSION，最后 current / default */
export function openSession(options: OpenSessionOptions = {}, store = new SessionStore()): WorkspaceSession {
  if (options.workspace) {
    const dir = resolve(options.workspace);
    if (!existsSync(dir) && options.create === false) throw new Error(`工作区不存在: ${dir}`);
    const id = sanitizeWorkspaceId(dir);
    const session = WorkspaceSession.open(dir, {
      id,
      name: id,
      title: options.title ?? basename(dir),
    });
    session.audit('session.open.explicit', { dir });
    return session;
  }

  const candidate = options.session ?? process.env.ANX_SESSION ?? store.currentId();
  if (candidate) {
    try {
      return store.get(candidate);
    } catch (error) {
      if (options.create === false) throw error;
      if (options.session) throw error;
    }
  }
  const fallback = store.currentId();
  if (fallback) {
    try {
      return store.get(fallback);
    } catch {
      // current 指针指向已删除的会话，回落默认
    }
  }
  return store.default();
}
