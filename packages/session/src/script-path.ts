import { existsSync, statSync } from 'node:fs';
import { basename, isAbsolute } from 'node:path';
import { isWorkspaceRelativePath, toWorkspaceRelative } from './paths.js';
import type { WorkspaceSession } from './workspace.js';

const SCRIPT_TOOL = 'js_run';
const SCRIPT_FILE = /\.(?:js|mjs|cjs)$/i;

export interface LocalizedScriptArgs {
  args: Record<string, unknown>;
  /** 从外部本地文件导入时为导入后的工作区相对路径 */
  imported?: string;
}

/**
 * `js_run` 的 `path` 只接受会话工作区相对路径。这里额外支持直接指向本地脚本：
 * - 工作区内的绝对路径：换算成相对路径；
 * - 工作区外的本地 .js/.mjs/.cjs：复制到 `scripts/<文件名>` 后改写；
 * - 相对路径：原样返回（由工作区镜像在调用前推送给插件）。
 */
export function localizeScriptPath(
  tool: string,
  args: Record<string, unknown>,
  workspace: WorkspaceSession,
): LocalizedScriptArgs {
  if (tool !== SCRIPT_TOOL) return { args };
  const raw = args.path;
  if (typeof raw !== 'string' || !raw.trim()) return { args };
  const value = raw.trim();

  if (isWorkspaceRelativePath(value)) return { args };

  if (!isAbsolute(value)) {
    // 兼容 ./scripts/collect.js 这类写法
    const normalized = value.replace(/\\/g, '/').replace(/^\.\//, '');
    return isWorkspaceRelativePath(normalized) ? { args: { ...args, path: normalized } } : { args };
  }

  if (!SCRIPT_FILE.test(value) || !existsSync(value) || !statSync(value).isFile()) return { args };

  try {
    // 已在工作区内：只换算，不复制
    return { args: { ...args, path: toWorkspaceRelative(workspace.dir, value) } };
  } catch {
    // 工作区外：复制进 scripts/，后续由镜像同步到插件工作区
  }
  const rel = `scripts/${basename(value)}`;
  workspace.uploadFile(value, rel);
  return { args: { ...args, path: rel }, imported: rel };
}
