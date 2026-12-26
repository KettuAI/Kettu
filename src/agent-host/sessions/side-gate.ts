// What a side chat that only looks lets its agent use: files, searches, the web and commands that
// change nothing. It answers as each tool is called and takes none away, since the tools are part
// of the prompt its session's cache holds.

import { harnessOf } from '@shared/agents'
import { KETTU_SERVER, mcpCallsOf } from '@shared/mcp-call'
import type { AgentId, ToolEntry } from '@shared/thread'
import type { PermissionRequest } from '../connection'
import { readOnlyCommand } from '../read-only-command'

/** `go`: as the agent's own mode has it; `run`: without asking; `stop`: not at all. */
export type SideVerdict = 'go' | 'run' | 'stop'

/** Claude Code's tools that change nothing; what a subagent uses passes here as well. */
const CLAUDE_LOOKS = new Set(
  (
    'Read Glob Grep LS NotebookRead LSP ToolSearch ListMcpResourcesTool ReadMcpResourceTool ' +
    'ReadMcpResourceDirTool TaskOutput AgentOutputTool BashOutput Skill TodoWrite TaskCreate ' +
    'TaskUpdate TaskList TaskGet AskUserQuestion'
  ).split(' '),
)

function commandVerdict(tool: ToolEntry | undefined, shell: PermissionRequest['shell']) {
  const command = tool?.rawInput ?? tool?.title
  return command !== undefined && readOnlyCommand(command, shell) ? 'run' : 'stop'
}

/** Whether a call is of one of Kettu's own tools, which Kettu's server looks at itself. */
function isKettuCall(tool: ToolEntry | undefined, request: PermissionRequest): boolean {
  if (request.mcpTool) return request.mcpTool.server === KETTU_SERVER
  if (request.mcpTool === null || request.toolName) return false
  const calls = tool?.toolKind === 'execute' ? null : mcpCallsOf(tool?.title ?? '')
  return calls?.every((call) => call.server === KETTU_SERVER) ?? false
}

export function sideVerdict(
  agentId: AgentId,
  tool: ToolEntry | undefined,
  request: PermissionRequest,
): SideVerdict {
  if (isKettuCall(tool, request)) return 'go'
  if (request.mcpTool !== undefined) return 'stop'
  if (harnessOf(agentId) === 'claude-code') {
    const name = request.toolName ?? ''
    if (CLAUDE_LOOKS.has(name)) return 'go'
    if (name === 'WebFetch' || name === 'WebSearch') return 'run'
    if (name === 'Bash' || name === 'PowerShell') return commandVerdict(tool, request.shell)
    // A subagent only looks as well, while a worktree of its own would be a change.
    if (name === 'Agent' || name === 'Task') return request.isolated ? 'stop' : 'go'
    return 'stop'
  }
  switch (tool?.toolKind) {
    case 'read':
    case 'search':
      return 'go'
    case 'fetch':
      return 'run'
    case 'execute':
      return commandVerdict(tool, request.shell)
    default:
      return 'stop'
  }
}

/** What the agent reads in place of the result of a tool that was stopped. */
export const SIDE_STOPPED =
  'Not run: this side chat may only look. Reading files, searching, the web and commands that ' +
  'change nothing are fine, one plain command at a time, without redirections into files, ' +
  'substitutions or scripts. Do not look for a way around it. When something has to be changed or ' +
  'run, say what and how; the user can allow changes here or ask for it in the main conversation.'
