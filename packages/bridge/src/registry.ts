import type { WebSocket } from 'ws';
import {
  TOOL_WHITELIST_SET,
  normalizeCapabilities,
  type Capability,
  type HostSessionOpenedPayload,
  type ToolDefinition,
} from '@agentnexus/protocol';

export interface ExtensionConnection {
  readonly id: string;
  readonly ws: WebSocket;
  browserUuid?: string;
  pluginVersion?: string;
  capabilities: Capability[];
  tools: ToolDefinition[];
  bound: boolean;
  connectedAt: number;
  lastSeen: number;
  helloDeadline?: NodeJS.Timeout;
  /** 插件侧上报的宿主会话（可选能力） */
  hostSession?: HostSessionOpenedPayload;
}

type Listener = () => void;

/** 插件连接注册表：单实例（同 uuid 新连接顶替旧连接，与桌面端 relay 语义一致） */
export class ExtensionRegistry {
  private readonly bySocket = new Map<string, ExtensionConnection>();
  private readonly listeners = new Set<Listener>();

  onChange(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // 监听器异常不影响主流程
      }
    }
  }

  add(ws: WebSocket): ExtensionConnection {
    const connection: ExtensionConnection = {
      id: `ext-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      ws,
      capabilities: [],
      tools: [],
      bound: false,
      connectedAt: Date.now(),
      lastSeen: Date.now(),
    };
    this.bySocket.set(connection.id, connection);
    this.emit();
    return connection;
  }

  remove(connection: ExtensionConnection): void {
    if (connection.helloDeadline) clearTimeout(connection.helloDeadline);
    this.bySocket.delete(connection.id);
    if (this.activeId === connection.id) this.activeId = undefined;
    this.emit();
  }

  private activeId?: string;

  /** 绑定插件身份；同 uuid 顶替旧连接 */
  bind(connection: ExtensionConnection, hello: {
    browserUuid: string;
    pluginVersion: string;
    capabilities?: unknown;
  }): void {
    connection.browserUuid = hello.browserUuid;
    connection.pluginVersion = hello.pluginVersion;
    connection.capabilities = normalizeCapabilities(hello.capabilities);
    connection.bound = true;
    connection.lastSeen = Date.now();
    if (connection.helloDeadline) {
      clearTimeout(connection.helloDeadline);
      connection.helloDeadline = undefined;
    }

    for (const other of this.bySocket.values()) {
      if (other !== connection && other.browserUuid === hello.browserUuid) {
        try {
          other.ws.close(4001, 'replaced by newer plugin connection');
        } catch {
          // 已断开
        }
        this.remove(other);
      }
    }
    this.activeId = connection.id;
    this.emit();
  }

  touch(connection: ExtensionConnection): void {
    connection.lastSeen = Date.now();
  }

  setTools(connection: ExtensionConnection, tools: ToolDefinition[]): void {
    // 只保留白名单工具，其余丢弃（插件升级新增工具不会自动出现在 CLI 工具面）
    connection.tools = tools.filter(tool => TOOL_WHITELIST_SET.has(tool.name));
    connection.lastSeen = Date.now();
    this.emit();
  }

  setHostSession(connection: ExtensionConnection, session: HostSessionOpenedPayload): void {
    connection.hostSession = session;
    this.emit();
  }

  /** 当前活跃的插件连接 */
  active(): ExtensionConnection | undefined {
    if (!this.activeId) return undefined;
    const connection = this.bySocket.get(this.activeId);
    if (!connection || !connection.bound || connection.ws.readyState !== 1) return undefined;
    return connection;
  }

  connections(): ExtensionConnection[] {
    return [...this.bySocket.values()];
  }

  hasCapability(capability: Capability): boolean {
    return this.active()?.capabilities.includes(capability) ?? false;
  }

  tools(): ToolDefinition[] {
    return this.active()?.tools ?? [];
  }

  status(): {
    connected: boolean;
    browserUuid?: string;
    pluginVersion?: string;
    capabilities: Capability[];
    toolCount: number;
  } {
    const connection = this.active();
    if (!connection) return { connected: false, capabilities: [], toolCount: 0 };
    return {
      connected: true,
      ...(connection.browserUuid ? { browserUuid: connection.browserUuid } : {}),
      ...(connection.pluginVersion ? { pluginVersion: connection.pluginVersion } : {}),
      capabilities: connection.capabilities,
      toolCount: connection.tools.length,
    };
  }
}
