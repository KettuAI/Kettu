import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import { canRestartWithAgent, hostRestartsSessions } from '@shared/session-restart'
import { create } from 'zustand'
import { newSession } from '@renderer/app/actions'
import { emitAppEvent } from '@renderer/app/events'
import { toast } from '@renderer/components/ui/toast'
import {
  evaluateSessionsForComposer,
  findFrontComposer,
} from '@renderer/features/session/composer/composer-targets'
import { errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { agentName, agentsOn, useAgentsStore } from '@renderer/stores/agents'
import { useBotWorkVisibility } from '@renderer/stores/bots'
import { hostOfSession } from '@renderer/stores/sessions'
import { terminalsOf, useTerminalsStore } from '@renderer/stores/terminals'
import { useProjectHostVersion } from './project-menu-model'
import { runningWorkOf, workItems, type WorkItem } from './running-work'
import { isRunning } from './session-menu-model'

/** What the menus offer: a restart, taking back one that waits, or why there is none. */
export type RestartOption =
  | { state: 'offered' | 'waiting' | 'running' }
  /** `agent`: a new session can go on in its place; `host`: the computer's Kettu is too old. */
  | { state: 'refused'; by: 'agent' | 'host'; reason: string }

export interface RestartQuestion {
  summary: SessionSummary
  /** A turn runs or waits for an answer, so the restart can wait for its end. */
  turn: boolean
  /** What the restart stops besides the turn. */
  items: WorkItem[]
  /** What runs could not be read. */
  unverified: boolean
  /** The session's open terminals, which go on. */
  terminals: number
  /** Why it cannot restart, when the question is what to do instead. */
  refused?: string
}

export const useRestartQuestion = create<{ question: RestartQuestion | null }>(() => ({
  question: null,
}))

/** The session's restart option; null for one that has none, as a subagent's. */
export function useRestartOption(
  summary: Pick<
    SessionSummary,
    'id' | 'agentId' | 'projectPath' | 'origin' | 'bot' | 'archivedAt' | 'restart'
  > | null,
): RestartOption | null {
  const { t } = useTranslation('sidebar')
  const hostId = summary ? hostOfSession(summary) : null
  const version = useProjectHostVersion(hostId)
  const visibility = useBotWorkVisibility(summary)
  const agent = useAgentsStore((s) =>
    summary ? agentsOn(s, hostId).byId[summary.agentId] : undefined,
  )
  const name = summary ? agentName(summary.agentId, hostId) : ''
  // A Bot's private work is the Bot's to run.
  const none =
    !summary ||
    summary.origin === 'subagent' ||
    summary.archivedAt != null ||
    (summary.origin === 'bot_work' && visibility !== 'project')
  const known = hostRestartsSessions(version)
  const under = summary?.restart
  const able = !agent || canRestartWithAgent(agent.capabilities)
  return useMemo((): RestartOption | null => {
    if (none) return null
    if (!known) return { state: 'refused', by: 'host', reason: t('restart.oldHost') }
    if (under) return { state: under }
    if (able) return { state: 'offered' }
    return { state: 'refused', by: 'agent', reason: t('restart.unsupported', { agent: name }) }
  }, [none, known, under, able, name, t])
}

export function restartSession(sessionId: string, when: 'now' | 'afterTurn'): void {
  void host('sessions.restart', { sessionId, when }).catch((error: unknown) =>
    toast(errorMessage(error), undefined, { tone: 'warning' }),
  )
}

export function cancelRestart(sessionId: string): void {
  void host('sessions.cancelRestart', { sessionId }).catch((error: unknown) =>
    toast(errorMessage(error), undefined, { tone: 'warning' }),
  )
}

/** Restarts the session, asking first when that would stop something. */
export async function askRestart(summary: SessionSummary): Promise<void> {
  const { id } = summary
  const { sessions, failures } = await runningWorkOf([id])
  // Its sub-sessions have agents of their own, which go on.
  const work = sessions.find((item) => item.sessionId === id)
  const turn = work ? work.turn || work.waiting > 0 : failures.length > 0 && isRunning(summary)
  const items = work ? workItems(work, true) : []
  const unverified = failures.length > 0
  if (!turn && !unverified && items.length === 0) return restartSession(id, 'now')
  const terminals = terminalsOf(useTerminalsStore.getState().byId, id).length
  useRestartQuestion.setState({ question: { summary, turn, items, unverified, terminals } })
}

/** What choosing the option from the command palette does. */
export function runRestartOption(summary: SessionSummary, option: RestartOption): void {
  if (option.state === 'offered') void askRestart(summary)
  else if (option.state === 'waiting') cancelRestart(summary.id)
  else if (option.state === 'refused') {
    if (option.by === 'host') return toast(option.reason)
    useRestartQuestion.setState({
      question: {
        summary,
        turn: false,
        items: [],
        unverified: false,
        terminals: 0,
        refused: option.reason,
      },
    })
  }
}

/** How many frames New session may take to show its composer. */
const COMPOSER_FRAMES = 60

/** Opens New session in the session's place, with the session mentioned for the agent to read. */
export function continueInNewSession(summary: SessionSummary): void {
  newSession(summary.scratch ? null : summary.projectPath, summary.scratch, hostOfSession(summary))
  let frames = 0
  const mention = (): void => {
    const composer = findFrontComposer()
    if (!composer || composer.sessionId !== null) {
      if (++frames < COMPOSER_FRAMES) requestAnimationFrame(mention)
      return
    }
    const found = evaluateSessionsForComposer([summary], composer, (key, options) =>
      String(i18n.t(key as never, options as never)),
    )
    if (!found.ok) return toast(found.message)
    emitAppEvent({
      kind: 'session-into-composer',
      draft: composer.draft,
      paneId: composer.paneId,
      sessions: found.refs,
    })
  }
  requestAnimationFrame(mention)
}
