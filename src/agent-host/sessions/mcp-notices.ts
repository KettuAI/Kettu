// What the user and the agent are told of MCP servers, or tools of theirs, the agent does not have:
// a notice in the thread, and a note the thread does not show with the next prompt. Each once.

import { harnessOf } from '@shared/agents'
import type { StopReason } from '@shared/thread'
import type { McpProblem } from '../host/mcp-problems'
import { t } from '../i18n'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'

export interface McpNotice {
  severity: 'warning'
  title: string
  description: string
}

const NAMES_SHOWN = 8

function problemNotice(problem: McpProblem, agent: string): McpNotice {
  const { server, why } = problem
  switch (why) {
    case 'held': {
      const { tools } = problem
      const more = tools.length > NAMES_SHOWN ? ', …' : ''
      const names = tools.slice(0, NAMES_SHOWN).join(', ') + more
      return {
        severity: 'warning',
        title: t('notice.mcp.held.title', { server, count: tools.length }),
        description: problem.project
          ? t('notice.mcp.held.project', { names })
          : t('notice.mcp.held.description', { names }),
      }
    }
    case 'copy':
      return {
        severity: 'warning',
        title: t('notice.mcp.copy.title', { agent, server }),
        description: t('notice.mcp.copy.description', {
          agent,
          server,
          names: problem.names.join(', '),
        }),
      }
    case 'failed':
      return {
        severity: 'warning',
        title: t('notice.mcp.failed', { server }),
        description: problem.reason,
      }
    case 'key':
    case 'sign-in':
      return {
        severity: 'warning',
        title: t('notice.mcp.missing', { server }),
        description: t(why === 'key' ? 'notice.mcp.key' : 'notice.mcp.signIn'),
      }
  }
}

const problemKey = (problem: McpProblem): string =>
  JSON.stringify([
    problem.server,
    problem.why,
    problem.why === 'held' ? [problem.project, [...problem.tools].sort()] : null,
    problem.why === 'copy' ? [...problem.names].sort() : null,
  ])

const PLAIN_NAME = /^[A-Za-z0-9_.:/-]{1,64}$/

/** What servers say of themselves stays out: only names that cannot be read as a sentence go in. */
function problemLine(problem: Exclude<McpProblem, { why: 'copy' }>): string {
  const server = JSON.stringify(problem.server.replace(/[<>\n\r]/g, ' ').slice(0, 64))
  switch (problem.why) {
    case 'held': {
      const plain = problem.tools.filter((name) => PLAIN_NAME.test(name)).slice(0, NAMES_SHOWN)
      const names = plain.length > 0 ? ` (such as ${plain.join(', ')})` : ''
      const where = problem.project
        ? "via Review under MCP servers in this session's context usage panel"
        : 'on its page in the Marketplace'
      return `${server}: ${problem.tools.length} of its tools${names} are held back, as the server changed or added them. The user has to accept them ${where}.`
    }
    case 'failed':
      return `${server}: it did not connect. Its page in the Marketplace says why.`
    case 'key':
      return `${server}: a value it needs, such as a key, is not filled in on its page in the Marketplace.`
    case 'sign-in':
      return `${server}: the user has to sign in on its page in the Marketplace.`
  }
}

/**
 * The note for the agent on what it lacks and was not told of. A turn that sends its prompt again
 * gets the same one.
 */
export function mcpNote(
  live: Live,
  turnId: string,
  deps: Pick<SessionManagerDeps, 'mcp'>,
): string | null {
  const lines: string[] = []
  for (const problem of deps.mcp?.problems?.(live.id) ?? []) {
    if (problem.why === 'copy') continue
    const key = `${live.record.acpSessionId} ${problemKey(problem)}`
    const told = live.mcpTold.get(key)
    if (told !== undefined && told !== turnId) continue
    live.mcpTold.set(key, turnId)
    lines.push(problemLine(problem))
  }
  if (lines.length === 0) return null
  return [
    '<kettu-mcp>',
    'A note from Kettu, not from the user: you do not have these MCP servers or tools now:',
    ...lines,
    'If the work needs one, tell the user which and why. Do not look for it or reach the server another way. Otherwise do not mention this note.',
    '</kettu-mcp>',
  ].join('\n')
}

/** The notices the thread lacks as a turn starts, with `stopReason` null, or ends. */
export function mcpNotices(
  live: Live,
  stopReason: StopReason | null,
  deps: Pick<SessionManagerDeps, 'mcp' | 'agents' | 'diagnostics'>,
  options?: { fellBackToStdio?: boolean },
): McpNotice[] {
  const out: McpNotice[] = []
  // Pi says itself which servers it did not reach.
  const saysFailed = harnessOf(live.record.agentId) === 'pi'
  for (const problem of deps.mcp?.problems?.(live.id) ?? []) {
    if (problem.why === 'failed' && saysFailed) continue
    if (problem.why === 'held') {
      const { serverId, batch } = problem
      const seen = live.record.heldMcpNotices
      if (seen && Object.hasOwn(seen, serverId) && seen[serverId] === batch) continue
      live.record.heldMcpNotices = { ...seen, [serverId]: batch }
    } else {
      const key = problemKey(problem)
      if (live.mcpNoticed.has(key)) continue
      live.mcpNoticed.add(key)
    }
    out.push(problemNotice(problem, deps.agents.name(live.record.agentId)))
  }
  const workflowFallback = workflowFallbackNotice(live, stopReason, deps, options?.fellBackToStdio)
  if (workflowFallback) return [...out, workflowFallback]
  const blocked = agyBlockedNotice(live, stopReason, deps)
  return blocked ? [...out, blocked] : out
}

const WORKFLOW_MCP_FALLBACK_KEY = 'kettu-workflow-mcp-fallback'

/**
 * Surfaces a clear notice when a workflow step session completed a turn without connecting to
 * Kettu HTTP MCP and triggered the stdio bridge fallback for future opens.
 */
function workflowFallbackNotice(
  live: Live,
  stopReason: StopReason | null,
  deps: Pick<SessionManagerDeps, 'agents'>,
  fellBackToStdio: boolean | undefined,
): McpNotice | null {
  if (!fellBackToStdio) return null
  if (stopReason !== 'end_turn' && stopReason !== 'max_tokens') return null
  if (live.record.origin !== 'task' || live.stepStructuredReport) return null
  if (live.mcpNoticed.has(WORKFLOW_MCP_FALLBACK_KEY)) return null
  live.mcpNoticed.add(WORKFLOW_MCP_FALLBACK_KEY)
  const agent = deps.agents.name(live.record.agentId)
  return {
    severity: 'warning',
    title: t('notice.mcp.workflowFallback.title', { agent }),
    description: t('notice.mcp.workflowFallback.description', { agent }),
  }
}

/**
 * A one-time warning when Google Antigravity completes a turn without ever connecting to the local
 * Kettu HTTP MCP server it was handed (e.g. when Google Workspace Admin Controls silently disable
 * MCP servers for the signed-in account).
 */
function agyBlockedNotice(
  live: Live,
  stopReason: StopReason | null,
  deps: Pick<SessionManagerDeps, 'mcp' | 'agents' | 'diagnostics'>,
): McpNotice | null {
  if (stopReason !== 'end_turn' && stopReason !== 'max_tokens') return null
  const { agentId } = live.record
  if (harnessOf(agentId) !== 'antigravity') return null
  if (live.agyMcpNoticeAgentId === agentId) return null
  if (deps.mcp?.hasConnected?.(live.id) !== false) return null
  live.agyMcpNoticeAgentId = agentId
  const agent = deps.agents.name(agentId)
  deps.diagnostics.log(
    'warn',
    `Session ${live.id} (${agentId}): Antigravity completed a turn without connecting to Kettu HTTP MCP`,
  )
  return {
    severity: 'warning',
    title: t('antigravity.mcpBlocked.title', { agent }),
    description: t('antigravity.mcpBlocked.description', { agent }),
  }
}
