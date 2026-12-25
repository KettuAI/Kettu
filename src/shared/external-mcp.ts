// 对外开放 Kettu 内置 MCP 的共享契约：配置、状态、归属标识与端口校验常量。

import { CLI_AGENTS_STARTER } from './cli-agents'

/** 外部 MCP 客户端通过 `kettu mcp connect kettu` 连接时使用的保留服务器名。 */
export const EXTERNAL_MCP_SERVER_NAME = 'kettu'

/** 跨连接稳定的归属标识，写入外部 MCP 创建会话的 `startedBy`，用于严格归属校验。 */
export const EXTERNAL_MCP_STARTER = 'external:mcp'

/** 单个外部 MCP 连接的临时资源隔离 ID 前缀（断连后自动清理浏览器标签、设备租约与终端）。 */
export const EXTERNAL_MCP_CONN_PREFIX = 'external:conn:'

/** 外部 MCP 本地 HTTP 端点允许配置的固定端口下限（0 表示自动分配随机端口）。 */
export const EXTERNAL_MCP_PORT_MIN = 1024

/** 外部 MCP 本地 HTTP 端点允许配置的固定端口上限。 */
export const EXTERNAL_MCP_PORT_MAX = 65_535

/** 外部 MCP HTTP 端点可选请求头：指定默认项目或工作目录。 */
export const EXTERNAL_MCP_PROJECT_HEADER = 'x-kettu-project'

/** 外部 MCP HTTP 端点可选请求头：标识客户端名称（用于会话来源显示）。 */
export const EXTERNAL_MCP_CLIENT_HEADER = 'x-kettu-client'

/** 持久化在 settings.json 中 `mcp.kettu.external` 下的外部开放配置。 */
export interface ExternalMcpSettings {
  /** 总开关：是否允许本机外部 Agent 连接 Kettu 内置 MCP（默认关闭）。 */
  enabled: boolean
  /** 本地 Streamable HTTP 端点开关（受总开关门控，默认开启）。 */
  httpEnabled: boolean
  /** 本地 HTTP 端点端口：0 表示自动选择空闲端口，1024-65535 表示固定端口。 */
  port: number
}

export const DEFAULT_EXTERNAL_MCP_SETTINGS: ExternalMcpSettings = {
  enabled: false,
  httpEnabled: true,
  port: 0,
}

/** 外部 MCP 实时运行态与连接指引，随 `mcp.status` 及 CLI `kettu mcp status` 返回。 */
export interface ExternalMcpStatus {
  enabled: boolean
  httpEnabled: boolean
  /** 设置中保存的端口值（0 表示自动）。 */
  configuredPort: number
  /** 实际监听的 Streamable HTTP 端点地址，如 `http://127.0.0.1:4568/mcp`；未启动时为 null。 */
  httpUrl: string | null
  /** 实际监听端口；未启动时为 null。 */
  httpPort: number | null
  /** 独立的外部 Bearer Token（保存在 0600 私有文件中，不进 settings.json）；未生成时为 null。 */
  httpToken: string | null
  /** 本地 HTTP 端点启动失败原因（例如固定端口被占用）。 */
  httpError: string | null
  /** stdio 桥接可执行命令（daemon 优先 `kettu`，桌面端为 `kettu-mcp-bridge` 绝对路径）。 */
  bridgeCommand: string | null
  /** stdio 桥接参数列表（通常为 `['mcp', 'connect', 'kettu']`，自定义数据目录时附带 `--data`）。 */
  bridgeArgs: string[]
  /** 对外开放的工具数量。 */
  toolCount: number
  /** 当前活跃的外部连接数（含 stdio 桥接与有状态 HTTP 会话）。 */
  activeConnections: number
  /** True when settings were saved while the agent host was not ready yet and will apply on startup. */
  pending?: boolean
}

/** 判断一个 `startedBy` 或 `sessionId` 是否属于外部调用方（外部 MCP 或本机 CLI）。 */
export function isExternalStarter(value: string | null | undefined): boolean {
  return (
    typeof value === 'string' &&
    (value === EXTERNAL_MCP_STARTER ||
      value === CLI_AGENTS_STARTER ||
      value.startsWith(EXTERNAL_MCP_CONN_PREFIX))
  )
}

/** 校验外部 MCP 端口值是否合法：0 表示自动，1024-65535 表示固定端口。 */
export function isValidExternalMcpPort(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    (value === 0 || (value >= EXTERNAL_MCP_PORT_MIN && value <= EXTERNAL_MCP_PORT_MAX))
  )
}

/** 规范化可能缺失的外部 MCP 配置对象，始终返回包含全部字段的完整配置。 */
export function resolveExternalMcpSettings(
  value?: Partial<ExternalMcpSettings> | null,
): ExternalMcpSettings {
  return {
    enabled:
      typeof value?.enabled === 'boolean' ? value.enabled : DEFAULT_EXTERNAL_MCP_SETTINGS.enabled,
    httpEnabled:
      typeof value?.httpEnabled === 'boolean'
        ? value.httpEnabled
        : DEFAULT_EXTERNAL_MCP_SETTINGS.httpEnabled,
    port: isValidExternalMcpPort(value?.port) ? value.port : DEFAULT_EXTERNAL_MCP_SETTINGS.port,
  }
}
