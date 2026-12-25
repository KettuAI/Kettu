// CLI formatting and execution helpers for `kettu mcp` subcommands.

import {
  resolveExternalMcpSettings,
  type ExternalMcpSettings,
  type ExternalMcpStatus,
} from '@shared/external-mcp'
import type { Platform } from '@shared/platform'
import { formatCommand } from '../agent-host/quote'
import type { Command } from './args'
import type { ControlClient } from './control'

export type ExternalMcpCommand = Extract<
  Command,
  { kind: 'mcp-status' | 'mcp-set' | 'mcp-rotate-token' }
>

export interface ExternalMcpIo {
  write(text: string): void
  error(message: string): void
  platform?: Platform
}

function toPlatform(platform: NodeJS.Platform): Platform {
  if (platform === 'darwin' || platform === 'win32') return platform
  return 'linux'
}

/** Formats the external Kettu MCP status and connection details for terminal output. */
export function externalMcpReport(
  status: ExternalMcpStatus,
  platform: Platform = toPlatform(process.platform),
): string {
  const lines: string[] = []
  lines.push(`External Kettu MCP: ${status.enabled ? 'on' : 'off'}`)
  lines.push(`Tools exposed: ${status.toolCount} (active connections: ${status.activeConnections})`)
  if (!status.enabled) {
    lines.push('Run `kettu mcp on` to enable external local agents to connect.')
    return `${lines.join('\n')}\n`
  }
  const bridgeCmd = formatCommand(
    { command: status.bridgeCommand || 'kettu', args: status.bridgeArgs },
    platform,
  )
  lines.push(`Stdio bridge: ${bridgeCmd}`)
  const portMode = status.configuredPort === 0 ? 'auto' : String(status.configuredPort)
  if (!status.httpEnabled) {
    lines.push(`Local HTTP: off (configured port: ${portMode})`)
  } else if (status.httpUrl) {
    lines.push(`Local HTTP: ${status.httpUrl} (configured port: ${portMode})`)
    if (status.httpToken) {
      lines.push(`Bearer token: ${status.httpToken}`)
    }
  } else if (status.httpError) {
    lines.push(`Local HTTP: failed (${status.httpError})`)
    lines.push(
      status.configuredPort > 0
        ? `Pick another port with \`kettu mcp port <port>\` (or \`kettu mcp port auto\`), or try this one again with \`kettu mcp port ${status.configuredPort}\`.`
        : 'Run `kettu mcp port auto` or `kettu mcp port <port>` to retry.',
    )
  } else {
    lines.push(`Local HTTP: starting (configured port: ${portMode})`)
  }
  return `${lines.join('\n')}\n`
}

/** Executes a `kettu mcp` CLI command against the control client and returns its exit code. */
export async function runExternalMcpCommand(
  client: Pick<ControlClient, 'call'>,
  command: ExternalMcpCommand,
  io: ExternalMcpIo,
): Promise<number> {
  const status =
    command.kind === 'mcp-status'
      ? await client.call('mcp.external.get', undefined)
      : command.kind === 'mcp-set'
        ? await client.call('mcp.external.set', command.patch)
        : await client.call('mcp.external.rotateToken', undefined)
  io.write(externalMcpReport(status, io.platform))
  if (
    command.kind !== 'mcp-status' &&
    status.enabled &&
    status.httpEnabled &&
    !status.httpUrl &&
    status.httpError
  ) {
    io.error(status.httpError)
    return 1
  }
  return 0
}

/**
 * Whether `mcp.external.set` left settings unchanged while requesting an enabled HTTP bind,
 * meaning the host must explicitly retry listening instead of treating the patch as a no-op.
 */
export function shouldRetryExternalMcpBind(
  prevRaw: Partial<ExternalMcpSettings> | null | undefined,
  nextRaw: Partial<ExternalMcpSettings> | null | undefined,
  patch: Partial<ExternalMcpSettings>,
): boolean {
  const prev = resolveExternalMcpSettings(prevRaw)
  const next = resolveExternalMcpSettings(nextRaw)
  const unchanged =
    prev.enabled === next.enabled &&
    prev.httpEnabled === next.httpEnabled &&
    prev.port === next.port
  return (
    unchanged &&
    next.enabled &&
    next.httpEnabled &&
    (patch.port !== undefined || patch.httpEnabled === true || patch.enabled === true)
  )
}
