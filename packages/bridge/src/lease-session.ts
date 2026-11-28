import { basename } from 'node:path';
import { CAPABILITY, type Capability, type LeaseInfo } from '@agentnexus/protocol';
import { LeaseStore, type WorkspaceSession } from '@agentnexus/session';
import type { DaemonClient } from './client.js';

export interface ActiveExecution {
  /** 插件是否支持执行租约（老插件降级为普通宿主会话） */
  supported: boolean;
  executionId?: string;
  /** 插件侧会话 id（工作区工具的上下文 sessionId） */
  sessionId: string;
  chatId?: string;
  capabilities: Capability[];
  workspaceRoot: string;
  expiresAt?: number;
}

/**
 * 申请/续接执行权限。
 *
 * 语义：
 * - 工作区必须显式绑定（由调用方传入 WorkspaceSession）；
 * - 同一浏览器同时只有一个执行 ID；被其他 CLI 占用时抛 `[LEASE_HELD]`；
 * - 侧边栏有任务运行时抛 `[SIDEPANEL_BUSY]`；
 * - 同一工作区再次调用时携带 `.anx/lease.json` 中的 4 位 ID 续接；
 * - 插件不支持租约时降级为旧的宿主会话（页面工具可用，无遮罩）。
 */
export async function ensureExecution(
  client: DaemonClient,
  workspace: WorkspaceSession,
  options: { title?: string } = {},
): Promise<ActiveExecution> {
  const status = await client.status();
  if (!status.extension.connected) {
    throw new Error('浏览器插件未连接。请确认已安装 AgentNexus 浏览器插件，并运行 `anx connect`。');
  }
  const capabilities = status.extension.capabilities;
  const store = new LeaseStore(workspace.dir);
  const title = options.title ?? `CLI · ${basename(workspace.dir)}`;

  if (!capabilities.includes(CAPABILITY.LEASE)) {
    const sessionId = workspace.meta.id;
    const opened = await client.openSession({
      sessionId,
      title: workspace.meta.title,
      workspaceRoot: workspace.dir,
    });
    return {
      supported: false,
      sessionId,
      ...(opened.chatId ? { chatId: opened.chatId } : {}),
      capabilities,
      workspaceRoot: workspace.dir,
    };
  }

  const stored = store.read();
  const current = await client.leaseStatus();
  if (current) {
    if (!stored || stored.executionId !== current.executionId) {
      throw new Error(
        `[LEASE_HELD] 浏览器已被执行 ${current.executionId} 占用（工作区 ${current.workspaceRoot}）。`
        + '请等待其结束或 15 分钟无活动后自动过期，或运行 `anx lease status` 查看。',
      );
    }
    store.write({
      executionId: current.executionId,
      sessionId: current.sessionId,
      chatId: current.chatId,
      workspaceRoot: current.workspaceRoot,
      expiresAt: current.expiresAt,
    });
    return {
      supported: true,
      executionId: current.executionId,
      sessionId: current.sessionId,
      chatId: current.chatId,
      capabilities,
      workspaceRoot: current.workspaceRoot,
      expiresAt: current.expiresAt,
    };
  }

  const acquired = await client.acquireLease({
    ...(stored?.executionId ? { executionId: stored.executionId } : {}),
    workspaceRoot: workspace.dir,
    title,
  });
  if (!acquired.success || !acquired.lease) {
    throw new Error(`[${acquired.code ?? 'LEASE_DENIED'}] ${acquired.error ?? '申请执行权限失败'}`);
  }
  const lease: LeaseInfo = acquired.lease;
  store.write({
    executionId: lease.executionId,
    sessionId: lease.sessionId,
    chatId: lease.chatId,
    workspaceRoot: lease.workspaceRoot,
    expiresAt: lease.expiresAt,
  });
  return {
    supported: true,
    executionId: lease.executionId,
    sessionId: lease.sessionId,
    chatId: lease.chatId,
    capabilities,
    workspaceRoot: lease.workspaceRoot,
    expiresAt: lease.expiresAt,
  };
}

/** 主动释放当前工作区的执行权限 */
export async function releaseExecution(client: DaemonClient, workspace: WorkspaceSession): Promise<string | undefined> {
  const store = new LeaseStore(workspace.dir);
  const stored = store.read();
  // 没有本地凭证时不释放，避免误伤其他 CLI 的租约
  if (!stored?.executionId) return undefined;
  await client.releaseLease(stored.executionId);
  store.clear();
  return stored.executionId;
}
