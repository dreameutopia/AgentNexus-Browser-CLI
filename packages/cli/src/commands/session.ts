import { SessionStore } from '@agentnexus/session';
import { color, fail, line, printJson, table } from '../output.js';
import type { CliGlobalOptions } from '../config.js';

export function sessionNew(name: string | undefined, options: { title?: string } & CliGlobalOptions): void {
  const store = new SessionStore();
  const session = store.create(name, options.title);
  if (options.json) {
    printJson({ id: session.meta.id, dir: session.dir, title: session.meta.title });
    return;
  }
  line(`${color.green('✔')} 已创建会话 ${color.bold(session.meta.id)}`);
  line(`  工作区: ${session.dir}`);
  line(`  已自动切换为当前会话`);
}

export function sessionList(options: CliGlobalOptions): void {
  const store = new SessionStore();
  const items = store.list();
  const current = store.currentId();
  if (options.json) {
    printJson(items.map(item => ({ ...item, current: item.id === current })));
    return;
  }
  if (!items.length) {
    line('暂无会话。运行 `anx session new <name>` 创建。');
    return;
  }
  table(
    ['', 'ID', '工作区', '更新时间'],
    items.map(item => [
      item.id === current ? '*' : '',
      item.id,
      item.dir,
      item.updatedAt.replace('T', ' ').slice(0, 19),
    ]),
  );
}

export function sessionUse(id: string, options: CliGlobalOptions): void {
  const store = new SessionStore();
  store.use(id);
  const session = store.get(id);
  if (options.json) {
    printJson({ id, dir: session.dir });
    return;
  }
  line(`${color.green('✔')} 当前会话切换为 ${color.bold(id)}`);
  line(`  工作区: ${session.dir}`);
}

export function sessionCurrent(options: CliGlobalOptions): void {
  const store = new SessionStore();
  const id = store.currentId() ?? 'default';
  const session = store.get(id);
  if (options.json) {
    printJson({ id, dir: session.dir, meta: session.meta });
    return;
  }
  line(`当前会话: ${color.bold(id)}`);
  line(`工作区: ${session.dir}`);
  const stats = session.stats();
  line(`用量: ${stats.entries} 个条目 / ${stats.bytes} 字节`);
}

export function sessionRemove(id: string, options: CliGlobalOptions & { force?: boolean }): void {
  const store = new SessionStore();
  if (!options.force) {
    fail(`删除会话会连同工作区文件一起移除。确认后请加 --force：anx session rm ${id} --force`);
  }
  store.remove(id);
  if (options.json) {
    printJson({ removed: id });
    return;
  }
  line(`${color.green('✔')} 已删除会话 ${id}`);
}
