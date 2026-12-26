// Live per-session `/bridge/kettu` stdio-bridge connections served by ArtifactService.

import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import type { Duplex } from 'node:stream'
import type { McpServer } from '../connection'
import { BRIDGE_ENV } from '../marketplace/servers'
import { BRIDGE_UPGRADE } from '../mcp-router/router'
import { LineTransport } from '../mcp-router/transports'
import { SERVICE_NAME } from '../service-name'
import type { LogFn } from '../storage'

/** Builds Kettu's HTTP or stdio-bridge MCP server entry (URL and token stay strictly in env for stdio). */
export function buildServiceEntry(params: {
  url: string
  token: string
  prompt: string
  autoAllow: string[]
  autoModeAllow: string[]
  toolsRevision: number
  bridge?: { command: string; origin: string } | null
}): McpServer[] {
  const { url, token, prompt, autoAllow, autoModeAllow, toolsRevision, bridge } = params
  if (bridge) {
    return [
      {
        type: 'stdio',
        name: SERVICE_NAME,
        command: bridge.command,
        args: ['mcp', 'connect', SERVICE_NAME],
        env: [
          { name: BRIDGE_ENV.url, value: bridge.origin },
          { name: BRIDGE_ENV.token, value: token },
          ...(toolsRevision > 0
            ? [{ name: 'KETTU_MCP_TOOLS_REVISION', value: String(toolsRevision) }]
            : []),
        ],
        autoAllow,
        autoModeAllow,
        prompt,
        secret: true,
      },
    ]
  }
  return [
    {
      type: 'http',
      name: SERVICE_NAME,
      url,
      headers: [
        { name: 'Authorization', value: `Bearer ${token}` },
        ...(toolsRevision > 0
          ? [{ name: 'X-Kettu-Tools-Revision', value: String(toolsRevision) }]
          : []),
      ],
      autoAllow,
      autoModeAllow,
      prompt,
      secret: true,
    },
  ]
}

interface SessionBridgeConnection {
  readonly grantKey: string
  readonly server: Server
  readonly transport: LineTransport
  readonly at: number
}

export interface OpenSessionBridgeParams {
  socket: Duplex
  head: Buffer
  grantKey: string
  createServer(): Promise<Server>
  isGrantAlive(): boolean
  log: LogFn
  maxPerGrant: number
}

export class SessionBridgePool {
  private readonly connections = new Set<SessionBridgeConnection>()

  async open(params: OpenSessionBridgeParams): Promise<void> {
    const { socket, head, grantKey, createServer, isGrantAlive, log, maxPerGrant } = params
    let cleanup: (() => void) | null = null
    try {
      const server = await createServer()
      if (socket.destroyed || !isGrantAlive()) {
        void server.close().catch(() => {})
        socket.destroy()
        return
      }
      const sameGrant = [...this.connections]
        .filter((item) => item.grantKey === grantKey)
        .sort((a, b) => a.at - b.at)
      for (const stale of sameGrant.slice(0, Math.max(0, sameGrant.length - maxPerGrant + 1))) {
        this.connections.delete(stale)
        void this.closeConnection(stale)
      }
      const transport = new LineTransport(socket)
      const connection: SessionBridgeConnection = {
        grantKey,
        server,
        transport,
        at: Date.now(),
      }
      let cleaned = false
      cleanup = (): void => {
        if (cleaned) return
        cleaned = true
        this.connections.delete(connection)
        void transport.close().catch(() => {})
        void server.close().catch(() => {})
      }
      this.connections.add(connection)
      transport.onclose = cleanup
      transport.onerror = (error) => {
        log('warn', `Session MCP bridge stream error: ${error.message}`)
      }
      await server.connect(transport)
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: ${BRIDGE_UPGRADE}\r\nConnection: Upgrade\r\n\r\n`,
      )
      transport.push(head)
    } catch (error) {
      cleanup?.()
      log('error', `Session MCP bridge failed: ${(error as Error).message}`)
      if (!socket.destroyed) socket.destroy()
    }
  }

  async notifyAll(log: LogFn): Promise<void> {
    await this.notify([...this.connections], log)
  }

  async notifyGrant(grantKey: string, log: LogFn): Promise<void> {
    const targets = [...this.connections].filter((item) => item.grantKey === grantKey)
    await this.notify(targets, log)
  }

  async closeGrant(grantKey: string): Promise<void> {
    const targets = [...this.connections].filter((item) => item.grantKey === grantKey)
    for (const item of targets) this.connections.delete(item)
    await Promise.allSettled(targets.map((item) => this.closeConnection(item)))
  }

  async closeAll(): Promise<void> {
    const live = [...this.connections]
    this.connections.clear()
    await Promise.allSettled(live.map((item) => this.closeConnection(item)))
  }

  private async notify(targets: readonly SessionBridgeConnection[], log: LogFn): Promise<void> {
    if (targets.length === 0) return
    await Promise.allSettled(
      targets.map(async (connection) => {
        try {
          await connection.server.sendToolListChanged()
        } catch (error) {
          log(
            'warn',
            `Could not notify a bridged MCP session of tool list changes: ${(error as Error).message}`,
          )
        }
      }),
    )
  }

  private async closeConnection(connection: SessionBridgeConnection): Promise<void> {
    await Promise.allSettled([connection.transport.close(), connection.server.close()])
  }
}
