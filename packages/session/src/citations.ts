import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { atomicWriteJson } from './manifest.js';
import { citationsPath } from './paths.js';

export interface Citation {
  id: string;
  url: string;
  title?: string;
  quote?: string;
  capturedAt: string;
  tool?: string;
  /** 关联的本地产物（工作区相对路径） */
  artifact?: string;
}

interface CitationFile {
  version: 1;
  citations: Citation[];
}

/** 页面引用持久化：与插件侧「引用随会话落库」对齐，但存本地工作区 */
export class CitationStore {
  constructor(private readonly workspaceDir: string) {}

  private read(): CitationFile {
    const file = citationsPath(this.workspaceDir);
    if (!existsSync(file)) return { version: 1, citations: [] };
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as CitationFile;
      if (!parsed || !Array.isArray(parsed.citations)) throw new Error('citations 结构无效');
      return parsed;
    } catch {
      return { version: 1, citations: [] };
    }
  }

  list(): Citation[] {
    return this.read().citations;
  }

  get(id: string): Citation | undefined {
    return this.read().citations.find(item => item.id === id);
  }

  add(input: Omit<Citation, 'id' | 'capturedAt'> & { id?: string; capturedAt?: string }): Citation {
    const file = this.read();
    const citation: Citation = {
      id: input.id ?? randomUUID(),
      capturedAt: input.capturedAt ?? new Date().toISOString(),
      url: input.url,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.quote !== undefined ? { quote: input.quote } : {}),
      ...(input.tool !== undefined ? { tool: input.tool } : {}),
      ...(input.artifact !== undefined ? { artifact: input.artifact } : {}),
    };
    file.citations = file.citations.filter(item => item.id !== citation.id);
    file.citations.push(citation);
    atomicWriteJson(citationsPath(this.workspaceDir), file);
    return citation;
  }

  remove(id: string): boolean {
    const file = this.read();
    const before = file.citations.length;
    file.citations = file.citations.filter(item => item.id !== id);
    if (file.citations.length === before) return false;
    atomicWriteJson(citationsPath(this.workspaceDir), file);
    return true;
  }
}
