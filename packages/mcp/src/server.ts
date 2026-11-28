import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { DaemonClient, ensureExecution } from '@agentnexus/bridge';
import {
  CAPABILITY,
  TOOL_WHITELIST,
  TOOL_WHITELIST_SET,
  isSafeToolName,
  needsApproval,
  type Capability,
  type DaemonToolInfo,
} from '@agentnexus/protocol';
import { detectArtifactPaths, detectCitations, localizeScriptPath, WorkspaceMirror, type WorkspaceSession } from '@agentnexus/session';
import { PERMISSIVE_INPUT_SCHEMA, TOOL_DESCRIPTIONS } from './descriptions.js';
import { listResources, readResource } from './resources.js';

export interface McpServerOptions {
  workspace: WorkspaceSession;
  port: number;
  token: string;
  version?: string;
  /** 自动把插件工作区产物拉回本地工作区（默认开启） */
  autoPull?: boolean;
}

const MAX_TEXT_RESULT = 200_000;
const MAX_AUTO_PULL_FILES = 12;
const MAX_AUTO_PULL_BYTES = 64 * 1024 * 1024;

function textResult(text: string, isError = false): { content: Array<{ type: 'text'; text: string }>; isError: boolean } {
  return { content: [{ type: 'text', text }], isError };
}

function stringifyResult(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    const text = JSON.stringify(value, null, 2);
    return text.length > MAX_TEXT_RESULT ? `${text.slice(0, MAX_TEXT_RESULT)}\n\n…（结果已截断）` : text;
  } catch {
    return String(value);
  }
}

/**
 * `anx mcp` 的 stdio MCP 服务。
 *
 * 工具面 = 插件实时注册表 ∩ 23 工具白名单；插件未连接时仍列出白名单工具
 * （宽松 schema），调用时给出明确的连接指引。
 */
export async function startMcpServer(options: McpServerOptions): Promise<{ close: () => Promise<void> }> {
  const { workspace } = options;
  const version = options.version ?? '0.1.0';
  const autoPull = options.autoPull !== false;

  let client: DaemonClient | undefined;

  const connect = async (): Promise<DaemonClient | undefined> => {
    if (client?.isOpen) return client;
    try {
      client = await DaemonClient.connect({ port: options.port, token: options.token, timeoutMs: 3000 });
      return client;
    } catch {
      return undefined;
    }
  };

  const server = new Server(
    { name: 'agentnexus-browse-cli', version },
    { capabilities: { tools: { listChanged: false }, resources: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const daemon = await connect();
    let dynamic: DaemonToolInfo[] = [];
    if (daemon) {
      try {
        dynamic = await daemon.tools(3000);
      } catch {
        dynamic = [];
      }
    }
    const byName = new Map(dynamic.map(tool => [tool.name, tool]));
    const tools = TOOL_WHITELIST.map(name => {
      const remote = byName.get(name);
      return {
        name,
        description: remote?.description || TOOL_DESCRIPTIONS[name] || name,
        inputSchema: remote?.inputSchema ?? PERMISSIVE_INPUT_SCHEMA,
      };
    });
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async request => {
    const name = request.params.name;
    const rawArgs = (request.params.arguments ?? {}) as Record<string, unknown>;

    if (!isSafeToolName(name) || !TOOL_WHITELIST_SET.has(name)) {
      return textResult(`工具不在 CLI 白名单内: ${name}`, true);
    }

    // interact 由 CLI 本地接管：返回结构化「需要用户输入」信号，由宿主 Agent 转述
    if (name === 'interact') {
      return textResult(JSON.stringify({
        needsUserInput: true,
        tool: 'interact',
        arguments: rawArgs,
        hint: '请把该问题转述给用户，拿到答复后继续后续工具调用。',
      }, null, 2));
    }

    if (needsApproval(name)) {
      const approved = rawArgs.confirm === true || process.env.ANX_APPROVE === '1' || process.env.ANX_APPROVE === 'true';
      if (!approved) {
        return textResult(
          `工具 ${name} 属于数据出境/脚本执行动作，需要显式确认：请向用户确认后，在参数中传 confirm=true，或设置环境变量 ANX_APPROVE=1 后重启 MCP。`,
          true,
        );
      }
    }

    const args = { ...rawArgs };
    if (name === 'js_run' || name === 'browser_upload' || name === 'browser_input') delete args.confirm;
    // js_run 允许直接给本地脚本路径：自动复制进工作区并改写为相对路径
    const toolArgs = localizeScriptPath(name, args, workspace).args;

    const daemon = await connect();
    if (!daemon) {
      return textResult(
        '浏览器插件未连接。请先运行 `anx connect`（或 `anx status` 检查 daemon），并在浏览器中安装 AgentNexus 插件。',
        true,
      );
    }

    // 每次调用都确认执行权限：空闲过期后自动重新申请，被其他 CLI 占用则明确拒绝
    let execution;
    try {
      execution = await ensureExecution(daemon, workspace);
    } catch (error) {
      return textResult(error instanceof Error ? error.message : String(error), true);
    }

    const mirror = execution.capabilities.includes(CAPABILITY.WORKSPACE_PULL)
      && execution.capabilities.includes(CAPABILITY.FILE_PUSH)
      ? new WorkspaceMirror(workspace, daemon, execution.sessionId)
      : undefined;
    let before: Awaited<ReturnType<WorkspaceMirror['pushLocalChanges']>>['snapshot'] | undefined;
    if (mirror) {
      try {
        before = (await mirror.pushLocalChanges()).snapshot;
      } catch {
        // 同步失败不阻断工具调用
      }
    }

    let response: { success: boolean; result?: unknown; error?: string; durationMs: number };
    try {
      response = await daemon.call(name, toolArgs, { ...(execution.chatId ? { chatId: execution.chatId } : {}) });
    } catch (error) {
      return textResult(`调用失败：${error instanceof Error ? error.message : String(error)}`, true);
    }

    if (!response.success) {
      return textResult(response.error ?? '工具执行失败', true);
    }

    // 页面引用持久化（本地工作区）
    try {
      for (const citation of detectCitations(response.result).slice(0, 10)) {
        workspace.addCitation({ ...citation, tool: name });
      }
    } catch {
      // 引用落盘失败不影响工具结果
    }

    let syncNote = '';
    if (mirror && before) {
      try {
        const pulled = await mirror.pullRemoteChanges(before);
        if (pulled.pulled.length > 0) {
          syncNote = `\n\n已同步 ${pulled.pulled.length} 个插件工作区文件到本地工作区（${workspace.dir}）。`;
        }
      } catch {
        // 回拉失败不影响工具结果
      }
    } else if (autoPull && execution.capabilities.includes(CAPABILITY.WORKSPACE_PULL)) {
      const paths = [...detectArtifactPaths(response.result)].slice(0, MAX_AUTO_PULL_FILES);
      let pulled = 0;
      let bytes = 0;
      for (const path of paths) {
        if (bytes > MAX_AUTO_PULL_BYTES) break;
        try {
          const data = await daemon.pull(execution.sessionId, path);
          bytes += data.byteLength;
          workspace.saveBinary(path, data, 'pull');
          pulled += 1;
        } catch {
          // 单文件失败不阻断
        }
      }
      if (pulled > 0) {
        syncNote = `\n\n已同步 ${pulled} 个插件工作区文件到本地工作区（${workspace.dir}）。`;
      }
    }

    return textResult(`${stringifyResult(response.result)}${syncNote}`);
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: listResources(workspace),
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async request => {
    const content = readResource(workspace, request.params.uri);
    return { contents: [content] };
  });

  const transport = new StdioServerTransport();
  await server.connect(transport);

  return {
    close: async () => {
      // 不释放执行租约：MCP 进程重启后仍可凭 .anx/lease.json 续接；
      // 空闲 15 分钟后由插件自动过期。
      client?.close();
      await server.close();
    },
  };
}
