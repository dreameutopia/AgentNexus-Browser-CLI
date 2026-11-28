import type { CliGlobalOptions } from '../config.js';
import { resolveWorkspace } from '../session-context.js';
import { line, ok, printJson, table, fail } from '../output.js';

export function citeList(options: CliGlobalOptions): void {
  const workspace = resolveWorkspace(options);
  const citations = workspace.citations.list();
  if (options.json) {
    printJson(citations);
    return;
  }
  if (!citations.length) {
    line('暂无引用。');
    return;
  }
  table(['ID', '标题', 'URL', '时间'], citations.map(item => [
    item.id.slice(0, 8),
    (item.title ?? '-').slice(0, 40),
    item.url.slice(0, 70),
    item.capturedAt.slice(0, 19).replace('T', ' '),
  ]));
}

export function citeAdd(url: string, options: CliGlobalOptions & { title?: string; quote?: string }): void {
  if (!/^https?:\/\//i.test(url)) fail('URL 必须以 http:// 或 https:// 开头');
  const workspace = resolveWorkspace(options);
  const citation = workspace.addCitation({
    url,
    ...(options.title ? { title: options.title } : {}),
    ...(options.quote ? { quote: options.quote } : {}),
    tool: 'manual',
  });
  if (options.json) {
    printJson(citation);
    return;
  }
  ok(`已记录引用 ${citation.id}`);
  line(`  ${citation.title ?? citation.url}`);
}

export function citeRemove(id: string, options: CliGlobalOptions): void {
  const workspace = resolveWorkspace(options);
  const removed = workspace.citations.remove(id);
  if (options.json) {
    printJson({ removed, id });
    return;
  }
  if (!removed) fail(`引用不存在: ${id}`);
  ok(`已删除引用 ${id}`);
}
