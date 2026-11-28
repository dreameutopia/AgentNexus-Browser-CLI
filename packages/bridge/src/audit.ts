import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

/** 全局审计日志（不记录参数明文，只记录长度与摘要） */
export class AuditLogger {
  private readonly file: string;

  constructor(homeOverride?: string) {
    const home = homeOverride ?? process.env.ANX_HOME ?? join(homedir(), '.agentnexus', 'browse-cli');
    const dir = resolve(home);
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, 'audit.log');
  }

  log(event: string, data: Record<string, unknown> = {}): void {
    try {
      appendFileSync(this.file, `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`, 'utf8');
    } catch {
      // 审计失败不阻断业务
    }
  }

  describeArgs(args: unknown): { digest: string; bytes: number } {
    const text = JSON.stringify(args ?? {});
    return { digest: createHash('sha256').update(text).digest('hex').slice(0, 16), bytes: Buffer.byteLength(text) };
  }
}
