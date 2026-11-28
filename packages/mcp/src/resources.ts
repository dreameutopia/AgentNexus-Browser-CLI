import { guessMime, isWorkspaceRelativePath, type WorkspaceSession } from '@agentnexus/session';

export interface McpResource {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpResourceContent {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

const TEXT_MIME = /^(text\/|application\/(json|xml|javascript|x-yaml|yaml))/i;

/** 工作区 -> MCP resources：文件、产物、引用 */
export function listResources(workspace: WorkspaceSession): McpResource[] {
  const resources: McpResource[] = [];
  const files = workspace.list().filter(item => item.type === 'file');
  for (const file of files) {
    const uri = `anx://workspace/${encodeURI(file.path)}`;
    const artifact = workspace.manifest.find(file.path);
    resources.push({
      uri,
      name: file.path,
      description: artifact ? `产物（${artifact.source}，${file.size} B）` : `工作区文件（${file.size} B）`,
      mimeType: guessMime(file.path),
    });
  }
  for (const citation of workspace.citations.list()) {
    resources.push({
      uri: `anx://cite/${encodeURIComponent(citation.id)}`,
      name: citation.title ?? citation.url,
      description: `页面引用：${citation.url}`,
      mimeType: 'application/json',
    });
  }
  return resources;
}

function decodePath(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function readResource(workspace: WorkspaceSession, uri: string): McpResourceContent {
  if (uri.startsWith('anx://cite/')) {
    const id = decodePath(uri.slice('anx://cite/'.length));
    const citation = workspace.citations.get(id);
    if (!citation) throw new Error(`引用不存在: ${id}`);
    return { uri, mimeType: 'application/json', text: JSON.stringify(citation, null, 2) };
  }

  const prefix = uri.startsWith('anx://artifact/')
    ? 'anx://artifact/'
    : uri.startsWith('anx://workspace/')
      ? 'anx://workspace/'
      : undefined;
  if (!prefix) throw new Error(`不支持的 resource URI: ${uri}`);

  const path = decodePath(uri.slice(prefix.length));
  if (!isWorkspaceRelativePath(path)) throw new Error(`非法工作区路径: ${path}`);
  const data = workspace.readFile(path);
  const mimeType = guessMime(path);
  if (TEXT_MIME.test(mimeType) || /\.(md|txt|csv|json|html|xml|log)$/i.test(path)) {
    return { uri, mimeType, text: data.toString('utf8') };
  }
  return { uri, mimeType, blob: data.toString('base64') };
}
