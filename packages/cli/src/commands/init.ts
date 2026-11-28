import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SKILLS } from '../skills/index.js';
import { line, ok, printJson, warn, color } from '../output.js';

export interface InitOptions {
  force?: boolean;
  workspace?: string;
  json?: boolean;
}

function agentsTemplate(workspace: string): string {
  return `# Agent 工作约定（AgentNexus Browse CLI）

本项目通过 \`anx\`（@agentnexus/browse-cli）驱动真实浏览器，并把产物落到本地工作区。

## 可用技能

- \`.claude/skills/anx-cli/SKILL.md\` —— CLI / MCP / 工作区 / 23 工具总览
- \`.claude/skills/anx-browser-automation/SKILL.md\` —— 网页自动化闭环
- \`.claude/skills/anx-data-harvest/SKILL.md\` —— 数据采集与治理

## MCP

已在 \`.mcp.json\` 注册 \`agentnexus\`，工作区为：

\`\`\`
${workspace}
\`\`\`

工具面固定为 23 个（文本通用助手 + 数据采集助手），不暴露插件内部的实验性工具。

## 执行权限（执行租约）

- 每次执行前必须先拿到**执行权限**，它绑定上面的本地工作区；成功返回 4 位**执行 ID**（如 \`K7M2\`）。
- **单执行者**：侧边栏任务运行中（\`SIDEPANEL_BUSY\`）或已被其他 CLI 持有（\`LEASE_HELD\`）时申请会被拒绝。
- 最后一次工具调用后 **15 分钟**无采集活动，执行 ID 自动过期；再次执行会自动续接。
- CLI 持有有效执行 ID 时，插件侧边栏会显示遮罩层（执行 ID + 过期倒计时）。
- 工作区必须显式绑定；MCP 场景已通过 \`ANX_WORKSPACE\` 注入。

## 工作区约定

- 所有工具参数使用**工作区相对路径**（如 \`results/page-1.json\`）。
- 用户文件放 \`inputs/\`，交付物放 \`outputs/\`，采集中间结果放 \`results/\`。
- 本地工作区与插件会话工作区**双向镜像**：调用前推送本地文件、调用后回拉产物，
  因此 Excel 等文件可直接按相对路径读取，工具结果也会落回本地工作区。
- 大内容先落盘，再用 \`file_util\` 分段读取；不要把整页 HTML 塞进上下文。
- 引用写入 \`citations.json\`，最终回答给出本地文件路径。

## 安全

- \`browser_upload\` / \`browser_input\` / \`js_run\` 属数据出境或脚本执行动作，必须显式确认。
- 不绕过登录/验证码；需要人工接管时调用 \`interact\` 返回 \`needsUserInput\`。
- 不编造工具结果；失败时报告错误原文与已完成步骤。

## 常用命令

\`\`\`bash
anx status
anx connect
anx tools
anx lease status
anx lease release
anx call browser_navigation '{"url":"https://example.com"}'
anx pull --all
\`\`\`
`;
}

interface McpConfig {
  mcpServers?: Record<string, unknown>;
  [key: string]: unknown;
}

function writeMcpConfig(dir: string, workspace: string): 'created' | 'merged' | 'skipped' {
  const file = join(dir, '.mcp.json');
  const entry = {
    command: 'npx',
    args: ['-y', '@agentnexus/browse-cli', 'mcp'],
    env: { ANX_WORKSPACE: workspace },
  };
  if (!existsSync(file)) {
    writeFileSync(file, `${JSON.stringify({ mcpServers: { agentnexus: entry } }, null, 2)}\n`, 'utf8');
    return 'created';
  }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as McpConfig;
    const servers = parsed.mcpServers ?? {};
    if (servers.agentnexus) return 'skipped';
    parsed.mcpServers = { ...servers, agentnexus: entry };
    writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
    return 'merged';
  } catch {
    return 'skipped';
  }
}

/** 写入技能 / AGENTS.md / MCP 配置 */
export function initCommand(target: string | undefined, options: InitOptions): void {
  const dir = resolve(target ?? '.');
  const workspace = resolve(options.workspace ?? dir);
  mkdirSync(dir, { recursive: true });

  const written: string[] = [];
  const skipped: string[] = [];

  for (const skill of SKILLS) {
    const skillDir = join(dir, '.claude', 'skills', skill.name);
    const file = join(skillDir, 'SKILL.md');
    if (existsSync(file) && !options.force) {
      skipped.push(file);
      continue;
    }
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(file, skill.content, 'utf8');
    written.push(file);
  }

  const agentsFile = join(dir, 'AGENTS.md');
  if (existsSync(agentsFile) && !options.force) {
    skipped.push(agentsFile);
  } else {
    writeFileSync(agentsFile, agentsTemplate(workspace), 'utf8');
    written.push(agentsFile);
  }

  const mcpState = writeMcpConfig(dir, workspace);
  if (mcpState === 'skipped') skipped.push(join(dir, '.mcp.json'));

  if (options.json) {
    printJson({ dir, workspace, written, skipped, mcp: mcpState });
    return;
  }

  ok(`已初始化 ${dir}`);
  line(`  工作区: ${workspace}`);
  for (const file of written) line(`  ${color.green('+')} ${file}`);
  for (const file of skipped) line(`  ${color.dim('=')} ${file}${color.dim('（已存在，--force 覆盖）')}`);
  if (mcpState === 'skipped') {
    warn('.mcp.json 已存在且包含 agentnexus 配置或无法解析，未修改。');
  }
  line();
  line(color.dim('下一步：在 MCP 客户端启用 agentnexus，或运行 `anx status` 检查连接。'));
}
