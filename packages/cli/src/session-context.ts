import { openSession, type WorkspaceSession } from '@agentnexus/session';
import type { CliGlobalOptions } from './config.js';

export function resolveWorkspace(options: CliGlobalOptions, mode: { requireExplicit?: boolean } = {}): WorkspaceSession {
  // 显式 --workspace 优先，其次 MCP 配置注入的 ANX_WORKSPACE，最后具名/当前会话
  const workspace = options.workspace ?? (process.env.ANX_WORKSPACE?.trim() || undefined);
  if (mode.requireExplicit && !workspace && !options.session) {
    throw new Error(
      '必须绑定本地工作区后再执行。\n'
      + '  anx --workspace <文件夹> call <tool>\n'
      + '或设置环境变量 ANX_WORKSPACE=<文件夹>。\n'
      + '文件夹不存在会自动创建，该文件夹即本次执行的会话工作区。',
    );
  }
  return openSession({
    ...(workspace ? { workspace } : {}),
    ...(options.session ? { session: options.session } : {}),
  });
}

export function isWorkspaceContextError(message: string | undefined): boolean {
  return Boolean(message && /WORKSPACE_CONTEXT_REQUIRED|工作区/.test(message));
}
