import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HostWorkspaceEntry } from '@agentnexus/protocol';
import { WorkspaceMirror, WorkspaceSession, type WorkspaceTransport } from '@agentnexus/session';

class FakeTransport implements WorkspaceTransport {
  readonly files = new Map<string, { data: Buffer; mtime: number }>();
  pulls = 0;

  async listWorkspace(): Promise<HostWorkspaceEntry[]> {
    return [...this.files.entries()].map(([path, value]) => ({
      path,
      size: value.data.byteLength,
      type: 'file' as const,
      mtime: value.mtime,
    }));
  }

  async pull(_sessionId: string, path: string): Promise<Buffer> {
    this.pulls += 1;
    const file = this.files.get(path);
    if (!file) throw new Error(`missing ${path}`);
    return file.data;
  }

  async upload(input: { name: string; data: Buffer; path: string }): Promise<{ path: string }> {
    this.files.set(input.path, { data: input.data, mtime: Date.now() });
    return { path: input.path };
  }

  writeRemote(path: string, content: string, mtime = Date.now()): void {
    this.files.set(path, { data: Buffer.from(content), mtime });
  }
}

let dir: string;
let workspace: WorkspaceSession;
let transport: FakeTransport;
let mirror: WorkspaceMirror;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'anx-mirror-'));
  workspace = WorkspaceSession.open(dir, { id: 'mirror' });
  transport = new FakeTransport();
  mirror = new WorkspaceMirror(workspace, transport, 'mirror');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('本地工作区 <-> 插件工作区镜像', () => {
  it('调用前把本地文件推送到插件工作区', async () => {
    workspace.writeFile('inputs/table.xlsx', Buffer.from('excel-bytes'));
    const result = await mirror.pushLocalChanges();
    expect(result.pushed).toContain('inputs/table.xlsx');
    expect(transport.files.get('inputs/table.xlsx')?.data.toString()).toBe('excel-bytes');
  });

  it('调用后把插件新增/变更文件拉回本地', async () => {
    const pushed = await mirror.pushLocalChanges();
    transport.writeRemote('outputs/result.json', '{"rows":1}', Date.now() + 1000);
    const pulled = await mirror.pullRemoteChanges(pushed.snapshot);
    expect(pulled.pulled).toContain('outputs/result.json');
    expect(existsSync(join(dir, 'outputs', 'result.json'))).toBe(true);
    expect(workspace.readFile('outputs/result.json').toString()).toBe('{"rows":1}');
  });

  it('未变化的远端文件不会重复拉取', async () => {
    const pushed = await mirror.pushLocalChanges();
    transport.writeRemote('outputs/result.json', '{"rows":1}', 2000);
    const first = await mirror.pullRemoteChanges(pushed.snapshot);
    expect(first.pulled).toHaveLength(1);
    const second = await mirror.pullRemoteChanges(first.snapshot);
    expect(second.pulled).toHaveLength(0);
  });

  it('本地再次修改同路径文件会重新推送', async () => {
    workspace.writeFile('inputs/a.txt', 'v1');
    await mirror.pushLocalChanges();
    transport.files.get('inputs/a.txt')!.mtime = 1000;

    workspace.writeFile('inputs/a.txt', 'version-2');
    const result = await mirror.pushLocalChanges();
    expect(result.pushed).toContain('inputs/a.txt');
    expect(transport.files.get('inputs/a.txt')?.data.toString()).toBe('version-2');
  });

  it('同大小但本地更新过的脚本会重新推送', async () => {
    workspace.writeFile('scripts/run.js', 'return "aaa";');
    await mirror.pushLocalChanges();
    // 远端记录的 mtime 早于本地改写时间，且字节数完全相同
    transport.files.get('scripts/run.js')!.mtime = 1000;
    workspace.writeFile('scripts/run.js', 'return "bbb";');

    const result = await mirror.pushLocalChanges();
    expect(result.pushed).toContain('scripts/run.js');
    expect(transport.files.get('scripts/run.js')?.data.toString()).toBe('return "bbb";');
  });

  it('citations.json 与 .anx 不参与镜像', async () => {
    workspace.addCitation({ url: 'https://example.com' });
    await mirror.pushLocalChanges();
    expect(transport.files.has('citations.json')).toBe(false);
    expect([...transport.files.keys()].some(path => path.startsWith('.anx/'))).toBe(false);
  });
});
