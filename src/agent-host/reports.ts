// Reports from an agent's own commands, for what its connection does not answer itself and ACP
// has no request for: Junie's `/usage`, and the fake agent's `/usage` and `/context` in the format
// claude-agent-acp 0.94 gave Claude Code's. Each runs in a hidden session that Kettu makes for it
// and removes afterwards, so it shows in no thread and stays in none of the agent's history. Each
// runs in the agent itself, without a model call of its own.

import type { AgentId } from '@shared/thread'
import { parseUsageReport } from './acp/claude-reports'
import type { AgentConnection, CollectedTurn } from './connection'
import { HostError } from './errors'
import { t } from './i18n'
import type { VendorUsage } from './vendor-usage/common'
import { JUNIE_USAGE_VERSION, parseJunieUsage } from './vendor-usage/junie'

export const REPORT_TIMEOUT_MS = 60_000

/** The running agent a hidden session is opened in. */
export interface HiddenRuntime {
  connection: AgentConnection
  /** Counts what a hidden session's turn used, for a caller that does not record it itself. */
  used?(turn: CollectedTurn, sessionId: string): void
  /** Its models refused to the account signed in now, for lightweight tasks to leave out. */
  refusedModels?(): Set<string>
}

export interface Report {
  command: string
}

/** The command whose report names an agent's plan limits, and how to read that report. */
export interface LimitsReport extends Report {
  /** The limits and balances in one message of the report; null for a message that is not it. */
  parse(markdown: string, now: number): VendorUsage | null
  /**
   * The version of the agent the report was checked on, as it names it in `initialize`; it is
   * read on that version and newer ones, and a reply it cannot read is a failed read.
   */
  version?: string
}

const CLAUDE_USAGE: LimitsReport = {
  command: '/usage',
  parse: (markdown, now) => {
    const limits = parseUsageReport(markdown, now)
    return limits && { limits, balances: [] }
  },
}

const LIMITS_REPORTS: Partial<Record<AgentId, LimitsReport>> = {
  junie: { command: '/usage', parse: parseJunieUsage, version: JUNIE_USAGE_VERSION },
  'fake-agent': CLAUDE_USAGE,
}

export const CONTEXT_REPORT: Report = { command: '/context' }

export function limitsReport(agentId: AgentId): LimitsReport | null {
  return LIMITS_REPORTS[agentId] ?? null
}

/** Agents with `/context`: the fake agent. Claude Code's connection answers it directly. */
export function hasContextReport(agentId: AgentId): boolean {
  return agentId === 'fake-agent'
}

/**
 * Runs the report's command in the session `open` makes and returns the agent's messages, then
 * removes the session. An agent whose hidden sessions cannot be removed gets no report.
 */
export async function runReport(
  runtime: HiddenRuntime,
  open: () => Promise<string>,
  { command }: Report,
  log: (message: string) => void,
  timeoutMs = REPORT_TIMEOUT_MS,
): Promise<string[]> {
  const { connection } = runtime
  if (!connection.hiddenSessions) {
    log(`${command} not run: the agent's hidden sessions cannot be removed without a trace`)
    return []
  }
  const sessionId = await open()
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    return await Promise.race([
      connection.collect(sessionId, command),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          void connection.cancel(sessionId).catch(() => {})
          reject(
            new HostError(
              'agent_error',
              t('agent.reportTimeout', { command, seconds: String(timeoutMs / 1000) }),
            ),
          )
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
    await connection.removeHidden(sessionId, (message) =>
      log(`Could not remove the session of ${command}: ${message}`),
    )
  }
}
