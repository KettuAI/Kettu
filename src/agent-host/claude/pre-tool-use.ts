// The hooks Kettu gives Claude Code to run before a tool: which tools they see, and the commands
// that ask although a rule Claude Code saved allows them.

import { exceedsRule } from '../command-rules'
import type { McpServer } from '../connection'
import { SERVICE_NAME } from '../service-name'
import type { PreToolUseHook } from './sdk'

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Regex matcher scoping `PreToolUse` only to MCP servers with auto-allowed tools or Kettu's gateway. */
export function mcpPreToolUseMatcher(servers: readonly McpServer[]): string | null {
  const names = [
    ...new Set(
      servers.flatMap((server) =>
        server.type !== 'stdio' &&
        ((server.autoAllow?.length ?? 0) > 0 || server.name === SERVICE_NAME)
          ? [server.name]
          : [],
      ),
    ),
  ]
  if (names.length === 0) return null
  return names.length === 1
    ? `^mcp__${escapeRegExp(names[0]!)}__`
    : `^mcp__(?:${names.map(escapeRegExp).join('|')})__`
}

/**
 * Asks for a command with an option that forces a write, writes to a file or loads code, before
 * Claude Code applies its own rules: `git diff:*`, saved now or earlier, covers only reading.
 * Full access asks for nothing.
 */
export function writeOptionHook(mode: () => string): {
  matcher: string
  hooks: PreToolUseHook[]
} {
  return {
    matcher: '^(?:Bash|PowerShell|Monitor)$',
    hooks: [
      async ({ tool_name, tool_input }) => {
        const command = (tool_input as { command?: unknown } | null)?.command
        if (typeof command !== 'string' || mode() === 'bypassPermissions') return {}
        if (!exceedsRule(command, tool_name === 'PowerShell' ? 'powershell' : 'posix')) return {}
        return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } }
      },
    ],
  }
}
