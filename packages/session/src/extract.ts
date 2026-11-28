import { isWorkspaceRelativePath } from './paths.js';

const ARTIFACT_PATH_RE = /(?:^|[^A-Za-z0-9_.\-/])((?:inputs|outputs|results|content|references|scripts)\/[A-Za-z0-9._%+\-/]+)/g;

/** 从任意结果结构中提取插件工作区相对路径 */
export function detectArtifactPaths(value: unknown, into = new Set<string>()): Set<string> {
  if (typeof value === 'string') {
    for (const match of value.matchAll(ARTIFACT_PATH_RE)) {
      const path = match[1];
      if (path && isWorkspaceRelativePath(path)) into.add(path);
    }
    return into;
  }
  if (Array.isArray(value)) {
    for (const item of value) detectArtifactPaths(item, into);
    return into;
  }
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if ((key === 'path' || key === 'file' || key === 'filePath') && typeof item === 'string' && isWorkspaceRelativePath(item)) {
        into.add(item);
      }
      detectArtifactPaths(item, into);
    }
  }
  return into;
}

export interface ExtractedCitation {
  url: string;
  title?: string;
  quote?: string;
}

/** 从结果中提取页面引用（url/title/quote） */
export function detectCitations(value: unknown, into: ExtractedCitation[] = []): ExtractedCitation[] {
  if (Array.isArray(value)) {
    for (const item of value) detectCitations(item, into);
    return into;
  }
  if (!value || typeof value !== 'object') return into;
  const record = value as Record<string, unknown>;
  if (typeof record.url === 'string' && /^https?:\/\//i.test(record.url)) {
    into.push({
      url: record.url,
      ...(typeof record.title === 'string' ? { title: record.title } : {}),
      ...(typeof record.quote === 'string' ? { quote: record.quote } : {}),
    });
  }
  for (const item of Object.values(record)) {
    if (item && typeof item === 'object') detectCitations(item, into);
  }
  return into;
}
