import { Command } from 'commander';
import { startMcpServer } from '@agentnexus/mcp';
import { pickGlobalOptions } from './config.js';
import { resolveWorkspace } from './session-context.js';
import { ensureDaemon } from './daemon/manager.js';
import { VERSION, callCommand, connectCommand, doctorCommand, leaseReleaseCommand, leaseStatusCommand, pullCommand, serveCommand, statusCommand, stopCommand, toolsCommand, uploadCommand, versionCommand } from './commands/runtime.js';
import { initCommand } from './commands/init.js';
import { sessionCurrent, sessionList, sessionNew, sessionRemove, sessionUse } from './commands/session.js';
import { citeAdd, citeList, citeRemove } from './commands/cite.js';
import { fail } from './output.js';

const program = new Command();

program
  .name('anx')
  .description('AgentNexus Browse CLI —— 从本地工作区直接驱动浏览器插件')
  .version(VERSION)
  .option('-w, --workspace <dir>', '工作区目录（= 一次会话）')
  .option('-s, --session <id>', '具名会话 id')
  .option('--json', '以 JSON 输出');

const globals = (command: Command): ReturnType<typeof pickGlobalOptions> =>
  pickGlobalOptions(command.optsWithGlobals());

program
  .command('init [dir]')
  .description('写入技能、AGENTS.md 与 .mcp.json')
  .option('--force', '覆盖已存在的文件')
  .action((dir: string | undefined, options: { force?: boolean }, command: Command) => {
    const all = command.optsWithGlobals();
    initCommand(dir, {
      force: Boolean(options.force ?? all.force),
      workspace: all.workspace,
      json: Boolean(all.json),
    });
  });

program
  .command('mcp')
  .description('以 stdio MCP 服务运行（供 Agent 客户端调用）')
  .action(async (_options, command: Command) => {
    const global = globals(command);
    let lock;
    try {
      lock = await ensureDaemon({ quiet: true });
    } catch (error) {
      process.stderr.write(`[anx] daemon 启动失败: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    }
    let workspace;
    try {
      // 执行权限必须绑定一个本地工作区：--workspace 或 ANX_WORKSPACE
      workspace = resolveWorkspace(global, { requireExplicit: true });
    } catch (error) {
      process.stderr.write(`[anx] ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    }
    // MCP 使用 stdout 传输协议帧，任何日志必须走 stderr
    process.stderr.write(`[anx] mcp ready  workspace=${workspace.dir}  daemon=${lock.port}\n`);
    await startMcpServer({ workspace, port: lock.port, token: lock.token, version: VERSION });
  });

program
  .command('serve')
  .description('前台/后台运行桥接 daemon')
  .option('-p, --port <port>', '优先监听端口', value => Number(value))
  .option('--daemon', '后台模式（由 CLI 自动拉起时使用）')
  .option('--token <token>', '固定客户端 token（默认随机生成）')
  .action(async (options: { port?: number; daemon?: boolean; token?: string }) => {
    await serveCommand(options);
  });

program
  .command('status')
  .description('查看 daemon 与插件连接状态')
  .action(async (_options, command: Command) => {
    await statusCommand(globals(command));
  });

program
  .command('doctor')
  .description('环境自检')
  .action(async (_options, command: Command) => {
    await doctorCommand(globals(command));
  });

program
  .command('tools')
  .description('列出 23 个白名单工具及注册状态')
  .action(async (_options, command: Command) => {
    await toolsCommand(globals(command));
  });

program
  .command('call <tool> [args]')
  .description('调用一个工具（args 为 JSON 对象）')
  .option('--args <json>', 'JSON 参数（与位置参数二选一）')
  .option('--args-file <path>', '从文件读取 JSON 参数')
  .option('--timeout <ms>', '超时毫秒', value => Number(value))
  .option('--yes', '放行需要审批的工具')
  .option('--no-pull', '不自动同步工作区产物')
  .action(async (tool: string, args: string | undefined, options: Record<string, unknown>, command: Command) => {
    await callCommand(tool, args, {
      ...globals(command),
      ...(typeof options.args === 'string' ? { args: options.args } : {}),
      ...(typeof options.argsFile === 'string' ? { argsFile: options.argsFile } : {}),
      ...(typeof options.timeout === 'number' ? { timeout: options.timeout } : {}),
      ...(options.yes === true ? { yes: true } : {}),
      pull: options.pull !== false,
    });
  });

program
  .command('upload <file>')
  .description('把本地文件推送到插件工作区 inputs/')
  .option('--as <path>', '工作区内目标相对路径')
  .action(async (file: string, options: { as?: string }, command: Command) => {
    await uploadCommand(file, {
      ...globals(command),
      ...(options.as ? { as: options.as } : {}),
    });
  });

program
  .command('pull [path]')
  .description('从插件工作区拉取文件到本地工作区')
  .option('--all', '拉取全部文件')
  .action(async (path: string | undefined, options: { all?: boolean }, command: Command) => {
    await pullCommand(path, {
      ...globals(command),
      ...(options.all ? { all: true } : {}),
    });
  });

program
  .command('connect')
  .description('打开连接页，把插件重定向到本机 daemon')
  .option('--no-open', '不自动打开浏览器')
  .action(async (options: { open?: boolean }, command: Command) => {
    const global = globals(command);
    await connectCommand({ noOpen: options.open === false, ...(global.json ? { json: true } : {}) });
  });

program
  .command('stop')
  .description('停止后台 daemon')
  .action(async () => {
    await stopCommand();
  });

const session = program.command('session').description('管理会话工作区');
session
  .command('new [name]')
  .description('新建并切换会话')
  .option('--title <title>', '会话标题')
  .action((name: string | undefined, options: { title?: string }, command: Command) => {
    sessionNew(name, {
      ...globals(command),
      ...(options.title ? { title: options.title } : {}),
    });
  });
session.command('list').description('列出会话').action((_options, command: Command) => sessionList(globals(command)));
session.command('use <id>').description('切换当前会话').action((id: string, _options, command: Command) => sessionUse(id, globals(command)));
session.command('current').description('显示当前会话').action((_options, command: Command) => sessionCurrent(globals(command)));
session
  .command('rm <id>')
  .description('删除会话（含工作区文件）')
  .option('--force', '确认删除')
  .action((id: string, options: { force?: boolean }, command: Command) => {
    sessionRemove(id, { ...globals(command), ...(options.force ? { force: true } : {}) });
  });

const lease = program.command('lease').description('查看/释放 CLI 执行权限（4 位执行 ID）');
lease.command('status').description('查看当前执行租约与过期时间').action(async (_options, command: Command) => {
  await leaseStatusCommand(globals(command));
});
lease.command('release').description('释放当前工作区持有的执行权限').action(async (_options, command: Command) => {
  await leaseReleaseCommand(globals(command));
});

const cite = program.command('cite').description('管理页面引用');
cite.command('list').description('列出引用').action((_options, command: Command) => citeList(globals(command)));
cite
  .command('add <url>')
  .description('添加引用')
  .option('--title <title>')
  .option('--quote <quote>')
  .action((url: string, options: { title?: string; quote?: string }, command: Command) => {
    citeAdd(url, { ...globals(command), ...options });
  });
cite.command('rm <id>').description('删除引用').action((id: string, _options, command: Command) => citeRemove(id, globals(command)));

program
  .command('version')
  .description('打印版本信息')
  .action(() => versionCommand());

program.parseAsync(process.argv).catch(error => {
  fail(error instanceof Error ? error.message : String(error));
});
