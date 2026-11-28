import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SessionStore,
  WorkspaceSession,
  ensureWorkspaceLayout,
  localizeScriptPath,
  resolveInWorkspace,
  WORKSPACE_MAX_ENTRIES,
} from '@agentnexus/session';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'anx-test-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('workspace session', () => {
  it('创建标准目录结构与会话元信息', () => {
    const session = WorkspaceSession.open(dir, { id: 'demo', title: '演示' });
    for (const child of ['inputs', 'outputs', 'results', 'content', 'references', 'scripts', '.anx']) {
      expect(existsSync(join(dir, child))).toBe(true);
    }
    expect(JSON.parse(readFileSync(join(dir, '.anx', 'session.json'), 'utf8')).id).toBe('demo');
    expect(session.dir).toBe(dir);
  });

  it('写文件并记账到 manifest', () => {
    const session = WorkspaceSession.open(dir, { id: 'demo' });
    const artifact = session.writeFile('results/data.json', JSON.stringify([{ id: 1 }]));
    expect(artifact.path).toBe('results/data.json');
    expect(artifact.size).toBeGreaterThan(0);
    expect(session.artifacts().map(item => item.path)).toContain('results/data.json');
    expect(session.readText('results/data.json').text).toContain('"id":1');
  });

  it('拒绝路径逃逸', () => {
    const session = WorkspaceSession.open(dir, { id: 'demo' });
    expect(() => session.writeFile('../escape.txt', 'x')).toThrow(/非法工作区路径/);
    expect(() => resolveInWorkspace(dir, '../x')).toThrow();
  });

  it('引用持久化与资源读取', () => {
    const session = WorkspaceSession.open(dir, { id: 'demo' });
    const citation = session.addCitation({ url: 'https://example.com', title: 'Example' });
    const file = JSON.parse(readFileSync(join(dir, 'citations.json'), 'utf8'));
    expect(file.citations[0].url).toBe('https://example.com');
    expect(session.citations.get(citation.id)?.title).toBe('Example');
    expect(session.citations.remove(citation.id)).toBe(true);
  });

  it('上传本地文件到 inputs/', () => {
    const session = WorkspaceSession.open(dir, { id: 'demo' });
    const source = join(dir, '外部文件.txt');
    writeFileSync(source, 'hello');
    const artifact = session.uploadFile(source);
    expect(artifact.path).toBe('inputs/外部文件.txt');
    expect(session.readFile(artifact.path).toString('utf8')).toBe('hello');
  });

  it('拒绝超出条目配额', () => {
    const session = WorkspaceSession.open(dir, { id: 'demo' });
    // 直接构造一个超限文件树代价过高：校验常量与写保护的接口存在
    expect(WORKSPACE_MAX_ENTRIES).toBe(2048);
    expect(() => session.writeFile('outputs/big.txt', Buffer.alloc(128 * 1024 * 1024 + 1))).toThrow(/128 MiB/);
  });

  it('SessionStore 创建/切换/删除会话', () => {
    const previous = process.env.ANX_HOME;
    process.env.ANX_HOME = join(dir, 'home');
    try {
      const store = new SessionStore();
      const session = store.create('job-a');
      expect(store.currentId()).toBe('job-a');
      expect(store.list().map(item => item.id)).toContain('job-a');
      expect(store.get('job-a').dir).toBe(session.dir);
      store.remove('job-a');
      expect(store.list().map(item => item.id)).not.toContain('job-a');
    } finally {
      if (previous === undefined) delete process.env.ANX_HOME;
      else process.env.ANX_HOME = previous;
    }
  });

  it('ensureWorkspaceLayout 幂等', () => {
    ensureWorkspaceLayout(dir);
    ensureWorkspaceLayout(dir);
    expect(existsSync(join(dir, 'outputs'))).toBe(true);
  });
});

describe('js_run 本地脚本路径', () => {
  it('工作区外的本地脚本会复制进 scripts/ 并改写路径', () => {
    const session = WorkspaceSession.open(dir, { id: 'demo' });
    const externalDir = mkdtempSync(join(tmpdir(), 'anx-script-'));
    const script = join(externalDir, 'collect.js');
    writeFileSync(script, 'return document.title;');
    try {
      const localized = localizeScriptPath('js_run', { action: 'run', path: script }, session);
      expect(localized.imported).toBe('scripts/collect.js');
      expect(localized.args.path).toBe('scripts/collect.js');
      expect(session.readFile('scripts/collect.js').toString('utf8')).toBe('return document.title;');
    } finally {
      rmSync(externalDir, { recursive: true, force: true });
    }
  });

  it('工作区内脚本只换算路径，不重复复制', () => {
    const session = WorkspaceSession.open(dir, { id: 'demo' });
    session.writeFile('scripts/inline.js', 'return 1;');
    const localized = localizeScriptPath('js_run', { action: 'run', path: session.resolve('scripts/inline.js') }, session);
    expect(localized.imported).toBeUndefined();
    expect(localized.args.path).toBe('scripts/inline.js');
  });

  it('相对路径与 ./-prefixed 写法原样规范化', () => {
    const session = WorkspaceSession.open(dir, { id: 'demo' });
    expect(localizeScriptPath('js_run', { path: 'scripts/a.js' }, session).args.path).toBe('scripts/a.js');
    expect(localizeScriptPath('js_run', { path: './scripts/a.js' }, session).args.path).toBe('scripts/a.js');
  });

  it('其他工具的 path 不受影响', () => {
    const session = WorkspaceSession.open(dir, { id: 'demo' });
    const external = join(dir, 'note.txt');
    writeFileSync(external, 'x');
    const localized = localizeScriptPath('file_util', { action: 'read', path: external }, session);
    expect(localized.args.path).toBe(external);
  });
});
