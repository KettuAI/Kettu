// A row's facts for every view of the Overview page, read from the stores and its host.

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { SessionOutputs } from '@shared/agent-host'
import { botSessionTitle } from '@shared/bots'
import { toast } from '@renderer/components/ui/toast'
import { openBotChat } from '@renderer/features/bots/open-bot-chat'
import { openActiveRun } from '@renderer/features/routines/actions'
import { backgroundText, hasNamedBackground } from '@renderer/features/sidebar/row-status'
import { sessionPullRequests } from '@renderer/features/sidebar/session-prs'
import { useOutputs } from '@renderer/features/sidebar/use-outputs'
import { stepTitle, stepWord, workflowTitle } from '@renderer/features/tasks/model'
import { basename } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { hostPath } from '@renderer/lib/host-paths'
import { agentName } from '@renderer/stores/agents'
import { useBotChatOfSession } from '@renderer/stores/bot-pages'
import { useBotsStore } from '@renderer/stores/bots'
import { useRoutinesStore } from '@renderer/stores/routines'
import { sessionTitle } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { openRoutine, openSession, openTask } from '@renderer/stores/view'
import { useHostName, useNamesHosts } from '@renderer/stores/window-host'
import { modelWaitText } from './inbox-model'
import {
  formatOverviewSourceLabel,
  frontStep,
  overviewRowSource,
  planSteps,
  replyLine,
  resolveOverviewRowOpenAction,
  sessionBackground,
  taskSteps,
  type OverviewRow,
  type OverviewRowSource,
  type OverviewStep,
} from './model'

export { formatOverviewSourceLabel }

export type RowOutput =
  | { kind: 'artifact'; id: string; title: string }
  | { kind: 'pr'; url: string; number: number; sessionId?: string | null }

export interface RowFacts {
  title: string
  /** 来源标识（定时任务或 Bot），普通会话与工作流任务为 null。 */
  source: OverviewRowSource | null
  /** 面向 UI 展示的来源文案（例如「定时任务 · 每日巡检」或「Bot · 评审助手」）。 */
  sourceText: string | null
  /** The project's folder name, or "No project". */
  project: string
  /** The workflow's name, or the agent's. */
  by: string
  /** The host's name, when the window names hosts. */
  host: string | null
  steps: OverviewStep[] | null
  now: string
  outputs: RowOutput[]
  /** When what it does now started, for a running row. */
  since: number
  /** A session's outputs as read; null for a task or while they are read. */
  read: SessionOutputs | null
  open: () => void
}

const NO_SUMMARY = {
  id: '',
  updatedAt: 0,
} as Parameters<typeof useOutputs>[0]

/** 统一执行某条总览行的打开动作：支持任务、普通会话、定时任务实时运行会话与 Bot 会话一键直达。 */
export function openOverviewRow(row: OverviewRow): void {
  const action = resolveOverviewRowOpenAction(row, {
    requestsById: useBotsStore.getState().requestsById,
  })
  switch (action.kind) {
    case 'task':
      openTask(action.taskId)
      return
    case 'session':
      openSession(action.sessionId, action.projectPath)
      return
    case 'bot_chat':
      openBotChat(action.botId, action.sessionId, action.entryId)
      return
    case 'routine_active_run':
      void openActiveRun(action.routine).catch((error: unknown) => toast(errorMessage(error)))
      return
    case 'routine':
      openRoutine(action.routineId)
      return
  }
}

/** A row's facts; a session's plan and what it made are read from its host. */
export function useRowFacts(row: OverviewRow): RowFacts {
  const { t } = useTranslation('overview')
  const { t: tt } = useTranslation('tasks')
  const { t: ts } = useTranslation('sidebar')
  const { t: tb } = useTranslation('bots')
  const { t: tr } = useTranslation('routines')
  const namesHosts = useNamesHosts()
  const hostName = useHostName()
  const view = useTasksStore((s) => (row.kind === 'task' ? s.views[row.task.id] : undefined))
  const botId =
    row.kind === 'session'
      ? (row.node.summary.bot?.botId ?? null)
      : row.kind === 'routine'
        ? (row.routine.botId ?? row.node?.summary.bot?.botId ?? null)
        : null
  const bot = useBotsStore((s) => (botId ? s.byId[botId] : undefined))
  // A Bot's chat is titled as the Bot has it, which its view may leave out until it is loaded.
  const chatOf = row.kind === 'session' && row.node.summary.origin === 'bot_main' ? row.node : null
  const botChat = useBotChatOfSession(chatOf ? bot : null, chatOf?.summary.id)
  const fallbackRoutineId =
    row.kind === 'session' && row.node.summary.origin === 'routine'
      ? (row.node.summary.routine?.routineId ?? null)
      : null
  const fallbackRoutine = useRoutinesStore((s) =>
    fallbackRoutineId ? s.byId[fallbackRoutineId] : undefined,
  )
  const read = useSessionOutputs(row)
  return useMemo(() => {
    const host = namesHosts ? hostName(row.hostId) : null
    if (row.kind === 'task') {
      const { task } = row
      const steps = taskSteps(task, (id, fallback) => stepTitle(view?.workflow, id, fallback))
      const front = frontStep(steps)
      const source = front ? task.steps.find((step) => step.id === front.id) : undefined
      const asks = task.steps.find((step) => step.question)
      const word = source ? stepWord(source, view) : null
      const documents = new Map<string, RowOutput>()
      for (const round of view?.rounds ?? []) {
        if (round.document) {
          documents.set(round.document.artifactId, {
            kind: 'artifact',
            id: round.document.artifactId,
            title: round.document.title,
          })
        }
      }
      return {
        title: task.title,
        source: null,
        sourceText: null,
        project: basename(hostPath(task.projectPath)),
        by: workflowTitle(task, view),
        host,
        steps,
        now:
          task.status !== 'running'
            ? tt(`ended.${task.status}`)
            : asks?.question
              ? t('now.step', {
                  step: stepTitle(view?.workflow, asks.id, asks.name),
                  state: asks.question,
                })
              : front && word
                ? t('now.step', { step: front.name, state: tt(`state.${word}`) })
                : tt('state.waiting'),
        outputs: [...documents.values()].reverse(),
        since: front?.startedAt ?? task.updatedAt,
        read: null,
        open: () => openOverviewRow(row),
      }
    }

    if (row.kind === 'routine') {
      const summary = row.node?.summary ?? null
      const steps = planSteps(read, row.state)
      const front = frontStep(steps)
      const outputs: RowOutput[] = [
        ...(summary
          ? sessionPullRequests(summary).map((pr): RowOutput => ({
              kind: 'pr',
              url: pr.url,
              number: pr.number,
              sessionId: summary.id,
            }))
          : []),
        ...(read?.artifacts ?? []).map((artifact): RowOutput => ({
          kind: 'artifact',
          id: artifact.id,
          title: artifact.title,
        })),
      ]
      const routineName = row.routine.name.trim() || tr('routine.untitled')
      const sessionCustomTitle = summary?.title?.trim() || ''
      const title = sessionCustomTitle || routineName
      const source = overviewRowSource(row, {
        ...(bot && botId ? { bots: { [botId]: bot } } : {}),
      })
      const sourceText = formatOverviewSourceLabel(source, title, (key, params) => t(key, params))
      const project = summary
        ? summary.scratch
          ? ts('project.noProject')
          : basename(hostPath(summary.projectPath))
        : row.routine.projectPath
          ? basename(hostPath(row.routine.projectPath))
          : tr('routine.noProject')
      const now =
        row.run.status === 'starting' ? tr('state.starting') : (front?.name ?? t('now.working'))
      return {
        title,
        source,
        sourceText,
        project,
        by: agentName(summary?.agentId ?? row.routine.agentId, row.hostId),
        host,
        steps,
        now,
        outputs,
        since: read?.turnStartedAt ?? row.run.startedAt ?? row.updatedAt,
        read,
        open: () => openOverviewRow(row),
      }
    }

    const { summary } = row.node
    const steps = planSteps(read, row.state)
    const front = frontStep(steps)
    const outputs: RowOutput[] = [
      ...sessionPullRequests(summary).map((pr): RowOutput => ({
        kind: 'pr',
        url: pr.url,
        number: pr.number,
        sessionId: summary.id,
      })),
      ...(read?.artifacts ?? []).map((artifact): RowOutput => ({
        kind: 'artifact',
        id: artifact.id,
        title: artifact.title,
      })),
    ]
    const background = row.state === 'waiting' ? sessionBackground(row.node) : null
    const waitingCount =
      summary.origin === 'bot_work' && (summary.directPermissionCount ?? 0) > 0
        ? summary.directPermissionCount!
        : Math.max(1, row.node.permissionCount)
    const now =
      row.state === 'you'
        ? t('now.requests', { count: waitingCount })
        : row.state === 'stopped'
          ? t('now.failed')
          : row.state === 'running'
            ? (modelWaitText(t, summary) ?? front?.name ?? t('now.working'))
            : row.state === 'waiting'
              ? background && hasNamedBackground(background)
                ? t('now.waiting', { work: backgroundText(ts, background) })
                : t('now.waitingBackground')
              : row.state === 'recent'
                ? (replyLine(read?.reply) ??
                  summary.lastTurn?.summary ??
                  (summary.interrupted || summary.lastTurn?.reason === 'cancelled'
                    ? t('now.interrupted')
                    : t('now.finished')))
                : (replyLine(read?.reply) ?? summary.lastTurn?.summary ?? t('now.finished'))
    const isBotMain = summary.origin === 'bot_main'
    const isRoutine = summary.origin === 'routine'
    const rawBotTitle =
      botChat?.title || (botChat?.kind === 'main' ? tb('chats.main') : sessionTitle(summary))
    const title = isBotMain
      ? botSessionTitle(summary.bot, rawBotTitle, bot?.name)
      : isRoutine && !summary.title?.trim() && fallbackRoutine?.name?.trim()
        ? fallbackRoutine.name.trim()
        : sessionTitle(summary)
    const source = overviewRowSource(row, {
      ...(bot && botId ? { bots: { [botId]: bot } } : {}),
      ...(fallbackRoutine && fallbackRoutineId
        ? { routines: { [fallbackRoutineId]: fallbackRoutine } }
        : {}),
    })
    const sourceText = formatOverviewSourceLabel(source, title, (key, params) => t(key, params))
    return {
      title,
      source,
      sourceText,
      project: isBotMain
        ? ''
        : summary.scratch
          ? ts('project.noProject')
          : basename(hostPath(summary.projectPath)),
      by: agentName(summary.agentId, row.hostId),
      host,
      steps,
      now,
      outputs,
      since: read?.turnStartedAt ?? summary.updatedAt,
      read,
      open: () => openOverviewRow(row),
    }
  }, [
    row,
    view,
    bot,
    botChat,
    botId,
    fallbackRoutine,
    fallbackRoutineId,
    read,
    namesHosts,
    hostName,
    t,
    tt,
    ts,
    tb,
    tr,
  ])
}

function useSessionOutputs(row: OverviewRow): SessionOutputs | null {
  const summary =
    row.kind === 'session'
      ? row.node.summary
      : row.kind === 'routine' && row.node
        ? row.node.summary
        : NO_SUMMARY
  const outputs = useOutputs(summary)
  return summary === NO_SUMMARY ? null : outputs
}
