import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import {
  BridgeServer,
  DaemonClient,
  ensureExecution,
  releaseExecution,
  type CallResult,
} from '@agentnexus/bridge';
import { TOOL_DESCRIPTIONS } from '@agentnexus/mcp';
import {
  CAPABILITY,
  DEFAULT_RELAY_PORT,
  PROTOCOL_VERSION,
  PORT_FALLBACK_END,
  PORT_FALLBACK_START,
  TOOL_WHITELIST,
  TOOL_WHITELIST_SET,
  needsApproval,
  type Capability,
  type DaemonStatus,
} from '@agentnexus/protocol';
import {
  detectArtifactPaths,
  detectCitations,
  isWorkspaceRelativePath,
  LeaseStore,
  localizeScriptPath,
  WorkspaceMirror,
  type WorkspaceSession,
} from '@agentnexus/session';
import {
  connectDaemon,
  ensureDaemon,
  fetchStatus,
  isPortFree,
  openBrowser,
  stopDaemon,
} from '../daemon/manager.js';
import {
  isProcessAlive,
  newToken,
  readLock,
  removeLock,
  writeLock,
  type CliGlobalOptions,
} from '../config.js';
import { color, fail, formatBytes, formatDuration, line, ok, printJson, table, warn } from '../output.js';
import { isWorkspaceContextError, resolveWorkspace } from '../session-context.js';

export const VERSION = '0.1.0';

// ───────────────────────── serve ─────────────────────────

export interface ServeOptions {
  port?: number;
  daemon?: boolean;
  token?: string;
}

export async function serveCommand(options: ServeOptions): Promise<void> {
  const existing = readLock();
  if (existing && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
    const status = await fetchStatus(existing.port);
    if (status.ok) {
      fail(`daemon 已在运行：端口 ${existing.port}（pid ${existing.pid}）。如需重启请先 anx stop。`);
    }
    removeLock(existing.port);
  }

  const token = process.env.ANX_DAEMON_TOKEN || options.token || newToken();
  const candidates = [
    ...(options.port ? [options.port] : []),
    DEFAULT_RELAY_PORT,
    ...Array.from({ length: PORT_FALLBACK_END - PORT_FALLBACK_START + 1 }, (_, index) => PORT_FALLBACK_START + index),
  ];

  let server: BridgeServer | undefined;
  let port = 0;
  for (const candidate of [...new Set(candidates)]) {
    if (!(await isPortFree(candidate))) continue;
    const instance = new BridgeServer({
      port: candidate,
      token,
      version: VERSION,
      onError: error => {
        if (!options.daemon) warn(`daemon 错误: ${error.message}`);
      },
      onShutdown: () => {
        removeLock(candidate);
      },
    });
    try {
      port = await instance.start();
      server = instance;
      break;
    } catch {
      continue;
    }
  }
  if (!server) fail('无法启动 daemon：所有候选端口均不可用。');

  writeLock({ port, token, pid: process.pid, version: VERSION, startedAt: Date.now() });

  if (!options.daemon) {
    ok(`anx daemon 已启动`);
    line(`  HTTP:      http://127.0.0.1:${port}/status`);
    line(`  插件通道:  ws://127.0.0.1:${port}/extension`);
    line(`  客户端:    ws://127.0.0.1:${port}/client`);
    line(`  连接页:    http://127.0.0.1:${port}/connect`);
    if (port !== DEFAULT_RELAY_PORT) {
      line(color.yellow(`  插件默认端口为 ${DEFAULT_RELAY_PORT}，当前使用 ${port}。运行 \`anx connect\` 让插件切换端口。`));
    }
    line(color.dim('按 Ctrl+C 停止。'));
  }

  const shutdown = async (): Promise<void> => {
    removeLock(port);
    await server.stop();
    process.exit(0);
  };
  process.once('SIGINT', () => { void shutdown(); });
  process.once('SIGTERM', () => { void shutdown(); });
  process.once('SIGHUP', () => { void shutdown(); });
}

// ───────────────────────── status / doctor ─────────────────────────

function renderStatus(status: DaemonStatus): void {
  line(color.bold('AgentNexus Browse CLI'));
  line(`  版本:      ${status.version} (protocol ${status.protocolVersion})`);
  line(`  daemon:    http://127.0.0.1:${status.port}  pid ${status.pid}`);
  line(`  运行时长:  ${formatDuration(Date.now() - status.startedAt)}`);
  if (status.extension.connected) {
    line(`  插件:      ${color.green('已连接')}  ${status.extension.pluginVersion ?? ''}`);
    line(`  浏览器:    ${status.extension.browserUuid ?? '-'}`);
    line(`  能力:      ${status.extension.capabilities.join(', ') || color.dim('（无，老插件降级模式）')}`);
    line(`  工具:      ${status.extension.toolCount} / ${TOOL_WHITELIST.length}`);
  } else {
    line(`  插件:      ${color.red('未连接')}`);
    line(color.dim('           安装 AgentNexus 浏览器插件后运行 `anx connect`。'));
  }
  line(`  调用:      进行中 ${status.calls.inflight} / 成功 ${status.calls.completed} / 失败 ${status.calls.failed}`);
  if (status.lease) {
    line(`  执行租约:  ${color.cyan(status.lease.executionId)}  ${status.lease.workspaceRoot}`);
    line(`  过期时间:  ${new Date(status.lease.expiresAt).toLocaleTimeString()}（剩余 ${formatDuration(Math.max(0, status.lease.expiresAt - Date.now()))}）`);
  } else {
    line(`  执行租约:  ${color.dim('无')}`);
  }
}

export async function statusCommand(options: CliGlobalOptions): Promise<void> {
  const { client } = await connectDaemon({ quiet: true });
  try {
    const status = await client.status();
    // daemon 缓存可能滞后，直接向插件确认租约
    try {
      status.lease = await client.leaseStatus();
    } catch {
      // 插件未连接时保留 daemon 视图
    }
    if (options.json) printJson(status);
    else renderStatus(status);
  } finally {
    client.close();
  }
}

export async function doctorCommand(options: CliGlobalOptions): Promise<void> {
  const checks: Array<{ name: string; ok: boolean; detail: string; hint?: string }> = [];
  const major = Number(process.versions.node.split('.')[0]);
  checks.push({
    name: 'Node.js',
    ok: major >= 20,
    detail: process.version,
    ...(major < 20 ? { hint: '需要 Node.js 20 及以上' } : {}),
  });
  checks.push({ name: '平台', ok: true, detail: `${process.platform} ${process.arch}` });

  let lock = readLock();
  let status: DaemonStatus | undefined;
  if (lock) {
    const fetched = await fetchStatus(lock.port);
    if (fetched.ok) status = fetched.data;
    else {
      lock = null;
      removeLock();
    }
  }
  checks.push({
    name: 'daemon',
    ok: Boolean(status),
    detail: status ? `端口 ${status.port}，pid ${status.pid}` : '未运行',
    ...(!status ? { hint: '运行任意命令会自动启动，或手动 `anx serve`' } : {}),
  });
  checks.push({
    name: '浏览器插件',
    ok: Boolean(status?.extension.connected),
    detail: status?.extension.connected
      ? `${status.extension.pluginVersion ?? '未知版本'} / ${status.extension.toolCount} 个工具`
      : '未连接',
    ...(!status?.extension.connected ? { hint: '打开浏览器插件并运行 `anx connect`' } : {}),
  });
  const capabilities = (status?.extension.capabilities ?? []) as Capability[];
  checks.push({
    name: '宿主会话能力',
    ok: capabilities.includes(CAPABILITY.HOST_SESSION),
    detail: capabilities.length ? capabilities.join(', ') : '不可用（老插件）',
    ...(!capabilities.includes(CAPABILITY.HOST_SESSION)
      ? { hint: '工作区类工具需要支持 host-session 的新版插件' }
      : {}),
  });

  const workspace = resolveWorkspace(options);
  const stats = workspace.stats();
  checks.push({
    name: '工作区',
    ok: true,
    detail: `${workspace.dir}（${stats.entries} 条目 / ${formatBytes(stats.bytes)}）`,
  });

  if (options.json) {
    printJson({ checks, workspace: workspace.dir });
  } else {
    line(color.bold('环境自检'));
    for (const check of checks) {
      const mark = check.ok ? color.green('✔') : color.yellow('!');
      line(`  ${mark} ${check.name.padEnd(14)} ${check.detail}`);
      if (!check.ok && check.hint) line(color.dim(`      ${check.hint}`));
    }
  }
}

// ───────────────────────── tools ─────────────────────────

export async function toolsCommand(options: CliGlobalOptions): Promise<void> {
  const { client } = await connectDaemon({ quiet: true });
  try {
    const status = await client.status();
    if (!status.extension.connected) {
      warn('插件未连接，展示 23 个白名单工具（schema 需插件注册后可用）。');
    }
    const remote = await client.tools().catch(() => []);
    const byName = new Map(remote.map(tool => [tool.name, tool]));
    const items = TOOL_WHITELIST.map(name => {
      const tool = byName.get(name);
      return {
        name,
        description: tool?.description || TOOL_DESCRIPTIONS[name] || '',
        inputSchema: tool?.inputSchema,
        registered: Boolean(tool),
      };
    });
    if (options.json) {
      printJson(items);
      return;
    }
    table(['工具', '状态', '说明'], items.map(item => [
      item.name,
      item.registered ? color.green('已注册') : color.dim('未注册'),
      (item.description || '').replace(/\s+/g, ' ').slice(0, 80),
    ]));
    line();
    line(color.dim(`共 ${items.length} 个；已注册 ${items.filter(item => item.registered).length} 个。`));
  } finally {
    client.close();
  }
}

// ───────────────────────── call ─────────────────────────

export interface CallCommandOptions extends CliGlobalOptions {
  args?: string;
  argsFile?: string;
  timeout?: number;
  yes?: boolean;
  pull?: boolean;
}

function parseArgs(options: CallCommandOptions, inline?: string): Record<string, unknown> {
  let raw: string | undefined;
  if (options.argsFile) {
    const file = resolve(options.argsFile);
    if (!existsSync(file)) fail(`参数文件不存在: ${file}`);
    raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } else {
    raw = options.args ?? inline;
  }
  if (!raw || !raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    fail(`参数不是合法 JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    fail('参数必须是 JSON 对象，例如 \'{"url":"https://example.com"}\'');
  }
  return parsed as Record<string, unknown>;
}

async function syncArtifacts(
  client: DaemonClient,
  workspace: WorkspaceSession,
  sessionId: string,
  result: unknown,
  options: { json?: boolean; limit?: number; totalBytes?: number },
): Promise<string[]> {
  const paths = [...detectArtifactPaths(result)].slice(0, options.limit ?? 12);
  const saved: string[] = [];
  let bytes = 0;
  for (const path of paths) {
    if (!isWorkspaceRelativePath(path)) continue;
    try {
      const data = await client.pull(sessionId, path);
      bytes += data.byteLength;
      if (bytes > (options.totalBytes ?? 64 * 1024 * 1024)) break;
      workspace.saveBinary(path, data, 'pull');
      saved.push(path);
    } catch {
      // 单文件失败不阻断
    }
  }
  return saved;
}

export async function callCommand(tool: string, inlineArgs: string | undefined, options: CallCommandOptions): Promise<void> {
  if (!TOOL_WHITELIST_SET.has(tool)) {
    fail(`工具不在白名单内: ${tool}\n可用工具见 \`anx tools\`。`);
  }
  if (needsApproval(tool) && !options.yes && process.env.ANX_APPROVE !== '1') {
    fail(`工具 ${tool} 属于数据出境/脚本执行动作，确认后请加 --yes（或设置 ANX_APPROVE=1）。`);
  }
  const workspace = resolveWorkspace(options, { requireExplicit: true });
  // js_run 允许直接给本地脚本路径：自动复制进工作区并改写为相对路径
  const localized = localizeScriptPath(tool, parseArgs(options, inlineArgs), workspace);
  const args = localized.args;
  if (needsApproval(tool)) delete args.confirm;

  const { client } = await connectDaemon({ quiet: true });
  try {
    const execution = await ensureExecution(client, workspace);
    const mirror = execution.capabilities.includes(CAPABILITY.WORKSPACE_PULL)
      && execution.capabilities.includes(CAPABILITY.FILE_PUSH)
      ? new WorkspaceMirror(workspace, client, execution.sessionId)
      : undefined;

    // 工具调用前：本地工作区 -> 插件会话工作区（脚本/Excel 等按相对路径读取）
    let before: Map<string, import('@agentnexus/protocol').HostWorkspaceEntry> | undefined;
    if (mirror) {
      try {
        const pushed = await mirror.pushLocalChanges();
        before = pushed.snapshot;
        if (pushed.skipped.length && !options.json) {
          warn(`有 ${pushed.skipped.length} 个文件未能同步到插件工作区（超过 32 MiB 或不可读）`);
        }
      } catch (error) {
        if (!options.json) warn(`工作区同步失败，继续执行工具：${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const result: CallResult = await client.call(tool, args, {
      ...(execution.chatId ? { chatId: execution.chatId } : {}),
      ...(options.timeout ? { timeoutMs: options.timeout } : {}),
    });

    // 引用与产物落盘（本地工作区）
    let saved: string[] = [];
    if (result.success) {
      try {
        for (const citation of detectCitations(result.result).slice(0, 10)) {
          workspace.addCitation({ ...citation, tool });
        }
      } catch {
        // 忽略
      }
      if (mirror && before) {
        // 工具调用后：插件会话工作区 -> 本地工作区（增量）
        try {
          const pulled = await mirror.pullRemoteChanges(before);
          saved = pulled.pulled;
        } catch (error) {
          if (!options.json) warn(`回拉产物失败：${error instanceof Error ? error.message : String(error)}`);
        }
      } else if (options.pull !== false && execution.capabilities.includes(CAPABILITY.WORKSPACE_PULL)) {
        saved = await syncArtifacts(client, workspace, execution.sessionId, result.result, { json: options.json });
      }
    }

    if (options.json) {
      printJson({ tool, ...result, ...(saved.length ? { synced: saved } : {}), ...(localized.imported ? { script: localized.imported } : {}) });
    } else if (result.success) {
      ok(`${tool} 完成（${formatDuration(result.durationMs)}）`);
      if (localized.imported) line(color.dim(`已导入本地脚本 -> ${localized.imported}`));
      const text = typeof result.result === 'string' ? result.result : JSON.stringify(result.result, null, 2);
      line(text.length > 200_000 ? `${text.slice(0, 200_000)}\n…（已截断）` : text);
      if (saved.length) {
        line();
        line(color.dim(`已同步 ${saved.length} 个工作区文件: ${saved.join(', ')}`));
      }
    } else {
      const message = result.error ?? '工具执行失败';
      if (isWorkspaceContextError(message)) {
        fail(`${message}\n提示：该工具需要宿主会话能力，请升级浏览器插件（需支持 host-session / chat-context）。`);
      }
      fail(message);
    }
    if (!result.success) process.exitCode = 1;
  } finally {
    client.close();
  }
}

// ───────────────────────── upload ─────────────────────────

export interface UploadCommandOptions extends CliGlobalOptions {
  as?: string;
}

export async function uploadCommand(file: string, options: UploadCommandOptions): Promise<void> {
  const source = resolve(file);
  if (!existsSync(source)) fail(`文件不存在: ${source}`);
  const stat = statSync(source);
  if (!stat.isFile()) fail(`不是文件: ${source}`);

  const workspace = resolveWorkspace(options, { requireExplicit: true });
  // 先落到本地工作区 inputs/（幂等复制），再推送到插件工作区
  const rel = options.as && isWorkspaceRelativePath(options.as)
    ? (options.as.startsWith('inputs/') ? options.as : `inputs/${options.as}`)
    : `inputs/${basename(source)}`;
  const artifact = workspace.uploadFile(source, rel);
  const data = readFileSync(source);

  const { client } = await connectDaemon({ quiet: true });
  try {
    const execution = await ensureExecution(client, workspace);
    if (!execution.capabilities.includes(CAPABILITY.FILE_PUSH)) {
      fail('当前插件不支持文件推送（缺少 file-push 能力），请升级插件。');
    }
    await client.upload({
      name: basename(rel),
      data,
      path: rel,
      sessionId: execution.sessionId,
    });
    if (options.json) {
      printJson({
        uploaded: rel,
        local: artifact.path,
        bytes: data.byteLength,
        workspace: workspace.dir,
        executionId: execution.executionId ?? null,
      });
      return;
    }
    ok(`已上传 ${rel} -> 插件工作区（${formatBytes(data.byteLength)}）`);
    line(color.dim(`本地工作区: ${workspace.dir}（该文件夹即本次执行会话工作区）`));
  } finally {
    client.close();
  }
}

// ───────────────────────── pull ─────────────────────────

export interface PullCommandOptions extends CliGlobalOptions {
  all?: boolean;
}

export async function pullCommand(path: string | undefined, options: PullCommandOptions): Promise<void> {
  const workspace = resolveWorkspace(options, { requireExplicit: true });
  const { client } = await connectDaemon({ quiet: true });
  try {
    const execution = await ensureExecution(client, workspace);
    if (!execution.capabilities.includes(CAPABILITY.WORKSPACE_PULL)) {
      fail('当前插件不支持工作区读取（缺少 workspace-pull 能力），请升级插件。');
    }
    const mirror = new WorkspaceMirror(workspace, client, execution.sessionId);

    if (!path) {
      const entries = await client.listWorkspace(execution.sessionId);
      if (options.json && !options.all) {
        printJson(entries);
        return;
      }
      if (!options.all) {
        table(['类型', '路径', '大小'], entries.map(entry => [
          entry.type === 'dir' ? 'DIR' : 'FILE',
          entry.path,
          entry.type === 'dir' ? '-' : formatBytes(entry.size),
        ]));
        line();
        line(color.dim('使用 `anx pull <path>` 拉取单个文件，或 `anx pull --all` 拉取全部文件。'));
        return;
      }
      const result = await mirror.pullRemoteChanges(new Map());
      const bytes = result.pulled.reduce((sum, file) => sum + (workspace.manifest.find(file)?.size ?? 0), 0);
      if (options.json) {
        printJson({ pulled: result.pulled.length, bytes, workspace: workspace.dir, skipped: result.skipped });
      } else {
        ok(`已拉取 ${result.pulled.length} 个文件（${formatBytes(bytes)}）到 ${workspace.dir}`);
        if (result.skipped.length) warn(`跳过 ${result.skipped.length} 个超大/不可读文件`);
      }
      return;
    }

    if (!isWorkspaceRelativePath(path)) fail(`非法工作区路径: ${path}`);
    const data = await client.pull(execution.sessionId, path);
    workspace.saveBinary(path, data, 'pull');
    if (options.json) {
      printJson({ path, bytes: data.byteLength, workspace: workspace.dir });
      return;
    }
    ok(`已拉取 ${path}（${formatBytes(data.byteLength)}）`);
    line(`  本地路径: ${workspace.resolve(path)}`);
  } finally {
    client.close();
  }
}

// ───────────────────────── connect / stop ─────────────────────────

// ───────────────────────── lease ─────────────────────────

export async function leaseStatusCommand(options: CliGlobalOptions): Promise<void> {
  // 查询是只读操作，不强制要求显式绑定工作区（仅用于读取 .anx/lease.json 对照）
  const workspace = resolveWorkspace(options);
  const { client } = await connectDaemon({ quiet: true });
  try {
    const lease = await client.leaseStatus();
    const stored = new LeaseStore(workspace.dir).read();
    if (options.json) {
      printJson({ lease, local: stored, workspace: workspace.dir });
      return;
    }
    if (!lease) {
      line('当前没有执行租约。运行 `anx call <tool>` 会自动申请。');
      return;
    }
    line(`执行 ID:   ${color.cyan(lease.executionId)}`);
    line(`工作区:    ${lease.workspaceRoot}`);
    line(`会话:      ${lease.sessionId} (chat ${lease.chatId})`);
    line(`过期时间:  ${new Date(lease.expiresAt).toLocaleTimeString()}（剩余 ${formatDuration(Math.max(0, lease.expiresAt - Date.now()))}）`);
    if (stored?.executionId === lease.executionId) {
      line(color.dim('本地工作区持有该凭证（.anx/lease.json）'));
    } else {
      line(color.yellow('该凭证不属于当前工作区'));
    }
  } finally {
    client.close();
  }
}

export async function leaseReleaseCommand(options: CliGlobalOptions): Promise<void> {
  const workspace = resolveWorkspace(options, { requireExplicit: true });
  const { client } = await connectDaemon({ quiet: true });
  try {
    const executionId = await releaseExecution(client, workspace);
    if (!executionId) fail('当前工作区没有执行凭证（.anx/lease.json 不存在）。');
    if (options.json) {
      printJson({ released: executionId });
      return;
    }
    ok(`已释放执行权限 ${executionId}`);
  } finally {
    client.close();
  }
}

export async function connectCommand(options: { noOpen?: boolean; json?: boolean }): Promise<void> {
  const lock = await ensureDaemon({ quiet: true });
  const url = `http://127.0.0.1:${lock.port}/connect`;
  const opened = options.noOpen ? false : openBrowser(url);
  if (options.json) {
    printJson({ port: lock.port, url, opened });
    return;
  }
  ok(`daemon 正在端口 ${lock.port} 监听`);
  if (lock.port !== DEFAULT_RELAY_PORT) {
    line(color.yellow(`插件默认连接 ${DEFAULT_RELAY_PORT}；需要通过连接页把插件重定向到 ${lock.port}。`));
  }
  line(`连接页: ${color.cyan(url)}`);
  line(opened ? '已在默认浏览器中打开连接页。' : '请手动在浏览器打开上面的连接页。');
  line(color.dim('保持该页面打开几秒，插件会自动切换到本机 daemon；随后运行 `anx status` 确认。'));
}

export async function stopCommand(): Promise<void> {
  const stopped = await stopDaemon();
  if (!stopped) {
    line('daemon 未在运行。');
    return;
  }
  ok('daemon 已停止');
}

export function versionCommand(): void {
  printJson({
    name: '@agentnexus/browse-cli',
    version: VERSION,
    protocolVersion: PROTOCOL_VERSION,
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
  });
}
