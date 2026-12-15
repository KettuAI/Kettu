// Right-column Task Panel for Home: displays the selected item's task/session goal, project & host,
// status (Waiting on you ONLY when selected item is blocking), started time, steps checklist,
// clickable artifacts (opening in tabs inside the task panel), and prior decided items.

import { lazy, Suspense, useMemo } from 'react'
import {
  Cancel01Icon,
  File01Icon,
  GitPullRequestIcon,
  SidebarRightIcon,
  TaskDaily01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { AgentInboxArtifact } from '@shared/agent-inbox'
import { isWaitingBackground } from '@shared/agent-host'
import { resolveTaskPanelStatus, type HomeTaskPanelStatus } from '@shared/home-inbox'
import { latestPlanInThread } from '@shared/plan-subagents'
import { EmptyState, Icon } from '@renderer/components/affect/app-shell'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { HostIcon } from '@renderer/features/settings/remote-parts'
import { sessionPullRequests } from '@renderer/features/sidebar/session-prs'
import { useOutputs } from '@renderer/features/sidebar/use-outputs'
import { stepTitle } from '@renderer/features/tasks/model'
import { basename, clockTime, daysBefore, longAgo, monthDayTime } from '@renderer/lib/format'
import { hostPath } from '@renderer/lib/host-paths'
import { useNow } from '@renderer/lib/use-now'
import { useHostsStore } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { useLiveSessionViewer, useThreadsStore } from '@renderer/stores/threads'
import { useHostName, useNamesHosts } from '@renderer/stores/window-host'
import { planSteps, replyLine, taskSteps } from './model'

const ArtifactViewer = lazy(() => import('@renderer/features/artifacts/artifact-viewer'))

const NO_SUMMARY = {
  id: '',
  updatedAt: 0,
} as Parameters<typeof useOutputs>[0]

export interface HomeTaskSubject {
  sessionId: string | null
  taskId: string | null
  taskTitle: string
  projectPath: string
  hostId: string | null
  /** True ONLY when the currently selected item is a blocking request. */
  selectedBlocking: boolean
  itemDone?: boolean
  extraGoal?: string
  extraArtifacts?: readonly AgentInboxArtifact[]
  startedAt?: number
}

export interface OpenArtifactTab {
  id: string
  title: string
  projectPath: string | null
}

export interface DecidedTaskItem {
  key: string
  question: string
  label: string
  at: number
}

export interface HomeTaskPanelProps {
  subject: HomeTaskSubject | null
  loading?: boolean
  taskTabOpen: boolean
  openArtifactTabs: readonly OpenArtifactTab[]
  activeTabId: string
  decidedItems: readonly DecidedTaskItem[]
  onSelectTab: (tabId: string) => void
  onCloseTab: (tabId: string) => void
  onFoldPanel: () => void
  onOpenArtifactTab: (artifact: AgentInboxArtifact, projectPath: string | null) => void
  onOpenDone: (key: string) => void
}

function ProgressRing({ value, tone }: { value: number; tone: HomeTaskPanelStatus }) {
  const r = 2
  const c = 2 * Math.PI * r
  const clamped = Math.min(1, Math.max(0, value))
  return (
    <svg
      className="k-home-ring"
      data-tone={tone}
      viewBox="0 0 14 14"
      width="14"
      height="14"
      aria-hidden="true"
    >
      <circle cx="7" cy="7" r="6" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <circle
        cx="7"
        cy="7"
        r={r}
        fill="none"
        stroke="currentColor"
        strokeWidth={r * 2}
        strokeDasharray={`${c * clamped} ${c}`}
        transform="rotate(-90 7 7)"
      />
    </svg>
  )
}

export function HomeTaskPanel({
  subject,
  loading,
  taskTabOpen,
  openArtifactTabs,
  activeTabId,
  decidedItems,
  onSelectTab,
  onCloseTab,
  onFoldPanel,
  onOpenArtifactTab,
  onOpenDone,
}: HomeTaskPanelProps) {
  const { t } = useTranslation('overview')
  const { t: ts } = useTranslation('sidebar')
  const now = useNow()
  const namesHosts = useNamesHosts()
  const hostName = useHostName()
  const hostsStatus = useHostsStore((s) => s.status)

  const sessionSummary = useSessionsStore((s) =>
    subject?.sessionId ? s.byId[subject.sessionId] : undefined,
  )
  const resolvedTaskId = subject?.taskId ?? sessionSummary?.task?.taskId ?? null
  const taskSummary = useTasksStore((s) =>
    resolvedTaskId ? s.summaries[resolvedTaskId] : undefined,
  )
  const taskView = useTasksStore((s) => (resolvedTaskId ? s.views[resolvedTaskId] : undefined))
  useLiveSessionViewer(subject?.sessionId ?? null)
  const replicaState = useThreadsStore((s) =>
    subject?.sessionId ? s.replicas[subject.sessionId]?.state : undefined,
  )
  const outputs = useOutputs(sessionSummary ?? NO_SUMMARY)
  const sessionOutputs = sessionSummary ? outputs : null

  const activeArtifactTab =
    activeTabId !== 'task' ? (openArtifactTabs.find((tab) => tab.id === activeTabId) ?? null) : null

  const status = useMemo<HomeTaskPanelStatus>(() => {
    if (!subject) return 'done'
    return resolveTaskPanelStatus({
      selectedBlocking: subject.selectedBlocking,
      taskStatus: taskSummary?.status ?? null,
      taskError: Boolean(taskSummary?.error),
      sessionStatus: sessionSummary?.status ?? null,
      sessionInterrupted: Boolean(sessionSummary?.interrupted),
      sessionWaitingBg: sessionSummary ? isWaitingBackground(sessionSummary) : false,
      itemDone: subject.itemDone,
    })
  }, [subject, taskSummary, sessionSummary])

  const steps = useMemo(() => {
    if (taskSummary) {
      return taskSteps(taskSummary, (id, fallback) =>
        stepTitle(taskView?.workflow, id, fallback),
      ).map((step) => ({
        id: step.id,
        label: step.name,
        done: step.look === 'done',
        inProgress: step.look === 'running' || step.look === 'you' || step.look === 'error',
      }))
    }
    const livePlanItems = replicaState ? latestPlanInThread(replicaState)?.entry.items : undefined
    const livePlan =
      livePlanItems && livePlanItems.length > 0
        ? livePlanItems.map((item, idx) => ({
            id: String(idx),
            label: item.content,
            done: item.status === 'completed',
            inProgress: item.status === 'in_progress',
          }))
        : null
    if (livePlan) return livePlan
    const fromOutputs = planSteps(
      sessionOutputs,
      subject?.selectedBlocking ? 'you' : status === 'running' ? 'running' : 'ready',
    )
    return (
      fromOutputs?.map((step) => ({
        id: step.id,
        label: step.name,
        done: step.look === 'done',
        inProgress: step.look === 'running' || step.look === 'you',
      })) ?? []
    )
  }, [taskSummary, taskView, replicaState, sessionOutputs, subject?.selectedBlocking, status])

  const artifacts = useMemo<AgentInboxArtifact[]>(() => {
    const map = new Map<string, AgentInboxArtifact>()
    for (const art of subject?.extraArtifacts ?? []) {
      map.set(art.id, art)
    }
    for (const round of taskView?.rounds ?? []) {
      if (round.document) {
        map.set(round.document.artifactId, {
          id: round.document.artifactId,
          title: round.document.title,
        })
      }
    }
    for (const art of sessionOutputs?.artifacts ?? []) {
      if (!map.has(art.id)) {
        map.set(art.id, { id: art.id, title: art.title })
      }
    }
    return [...map.values()]
  }, [subject?.extraArtifacts, taskView, sessionOutputs])

  const pullRequests = useMemo(
    () => (sessionSummary ? sessionPullRequests(sessionSummary) : []),
    [sessionSummary],
  )

  const goal =
    taskView?.text?.trim() ||
    subject?.extraGoal?.trim() ||
    replyLine(sessionOutputs?.reply) ||
    sessionSummary?.lastTurn?.summary ||
    null

  const projectPath =
    subject?.projectPath || taskSummary?.projectPath || sessionSummary?.projectPath || ''
  const projectLabel = sessionSummary?.scratch
    ? ts('project.noProject')
    : projectPath
      ? basename(hostPath(projectPath))
      : ''

  const remoteHostName =
    subject && (namesHosts || subject.hostId !== null) ? hostName(subject.hostId) : null
  const hostPlatform = useMemo(() => {
    if (!subject) return null
    if (subject.hostId === null) return hostsStatus?.self.platform ?? null
    return hostsStatus?.hosts?.find((h) => h.id === subject.hostId)?.platform ?? null
  }, [subject, hostsStatus])

  const startedAt =
    taskSummary?.createdAt ??
    sessionSummary?.createdAt ??
    sessionOutputs?.turnStartedAt ??
    subject?.startedAt ??
    null
  const startedLabel = startedAt
    ? daysBefore(startedAt, now) === 0
      ? t('home.task.todayAt', { time: clockTime(startedAt) })
      : monthDayTime(startedAt)
    : null

  const doneSteps = steps.filter((s) => s.done).length
  const nextStepIdx = steps.findIndex((s) => !s.done)
  const taskTabTitle = (!loading && subject?.taskTitle) || t('home.task.tabTitle')

  const statusText =
    status === 'waiting'
      ? t('home.task.status.waiting')
      : status === 'running'
        ? t('home.task.status.running')
        : status === 'paused'
          ? t('home.task.status.paused')
          : t('home.task.status.done')

  return (
    <aside className="k-home-panel" aria-label={t('home.task.panelAria')}>
      <header className="k-home-panel__head app-region-drag">
        <div className="k-home-panel__tabs app-region-no-drag" role="tablist">
          {taskTabOpen && (
            <div
              role="tab"
              aria-selected={activeTabId === 'task'}
              className="k-home-panel__tab"
              title={taskTabTitle}
              onClick={() => onSelectTab('task')}
            >
              <Icon icon={TaskDaily01Icon} size={13} />
              <span className="k-home-panel__tab-title" dir="auto">
                {taskTabTitle}
              </span>
              <button
                type="button"
                className="k-home-panel__tab-x"
                aria-label={t('home.task.closeTab', { title: taskTabTitle })}
                onClick={(e) => {
                  e.stopPropagation()
                  onCloseTab('task')
                }}
              >
                <Icon icon={Cancel01Icon} size={11} />
              </button>
            </div>
          )}
          {openArtifactTabs.map((tab) => (
            <div
              key={tab.id}
              role="tab"
              aria-selected={activeTabId === tab.id}
              className="k-home-panel__tab"
              title={tab.title}
              onClick={() => onSelectTab(tab.id)}
            >
              <Icon icon={File01Icon} size={13} />
              <span className="k-home-panel__tab-title" dir="auto">
                {tab.title}
              </span>
              <button
                type="button"
                className="k-home-panel__tab-x"
                aria-label={t('home.task.closeTab', { title: tab.title })}
                onClick={(e) => {
                  e.stopPropagation()
                  onCloseTab(tab.id)
                }}
              >
                <Icon icon={Cancel01Icon} size={11} />
              </button>
            </div>
          ))}
        </div>
        <button
          type="button"
          className="k-home-panel__fold app-region-no-drag"
          title={t('home.task.hidePanel')}
          aria-label={t('home.task.hidePanel')}
          onClick={onFoldPanel}
        >
          <Icon icon={SidebarRightIcon} size={15} />
        </button>
      </header>

      {activeArtifactTab ? (
        <div className="k-home-panel__viewer">
          <Suspense
            fallback={
              <div className="k-home-task k-home-task--loading">
                <Skeleton className="h-4 w-40" />
                <Skeleton className="h-32 w-full" />
              </div>
            }
          >
            <ArtifactViewer
              key={activeArtifactTab.id}
              where="panel"
              id={activeArtifactTab.id}
              panel={`home:${subject?.sessionId ?? activeArtifactTab.id}`}
              projectPath={activeArtifactTab.projectPath}
              maximized={false}
            />
          </Suspense>
        </div>
      ) : loading ? (
        <div className="k-home-task k-home-task--loading" aria-busy="true">
          <Skeleton className="h-4 w-4/5" />
          <Skeleton className="h-4 w-3/5" />
          <div className="k-home-task__skel-props">
            <Skeleton className="h-3.5 w-36" />
            <Skeleton className="h-3.5 w-28" />
            <Skeleton className="h-3.5 w-32" />
          </div>
          <Skeleton className="h-24 w-full" />
        </div>
      ) : !subject ? (
        <div className="k-home-center">
          <EmptyState bare title={t('home.task.emptyTitle')} text={t('home.task.emptyText')} />
        </div>
      ) : (
        <div className="k-home-panel__scroll">
          <div className="k-home-task" aria-label={subject.taskTitle}>
            {goal && (
              <p className="k-home-task__goal" dir="auto">
                {goal}
              </p>
            )}

            <dl className="k-home-task__props">
              <div>
                <dt>{t('home.task.statusLabel')}</dt>
                <dd>
                  {status === 'done' ? (
                    <span className="k-home-task__status-icon" data-tone="done">
                      <Icon icon={Tick02Icon} size={14} />
                    </span>
                  ) : (
                    <ProgressRing
                      value={
                        steps.length > 0
                          ? doneSteps / steps.length
                          : status === 'waiting'
                            ? 0.5
                            : 0.35
                      }
                      tone={status}
                    />
                  )}
                  <span data-status={status}>{statusText}</span>
                  {steps.length > 0 && (
                    <span className="k-home-num k-home-task__faint">
                      {doneSteps}/{steps.length}
                    </span>
                  )}
                </dd>
              </div>

              {(projectLabel || remoteHostName) && (
                <div>
                  <dt>{t('home.task.projectLabel')}</dt>
                  <dd>
                    {projectLabel && (
                      <span dir="auto" title={projectLabel}>
                        {projectLabel}
                      </span>
                    )}
                    {projectLabel && remoteHostName && (
                      <span className="k-home-task__faint" aria-hidden="true">
                        ·
                      </span>
                    )}
                    {remoteHostName && (
                      <span className="k-home-task__host" title={remoteHostName}>
                        {hostPlatform && (
                          <HostIcon platform={hostPlatform} className="size-3 shrink-0" />
                        )}
                        <span>{remoteHostName}</span>
                      </span>
                    )}
                  </dd>
                </div>
              )}

              {startedLabel && (
                <div>
                  <dt>{t('home.task.startedLabel')}</dt>
                  <dd>
                    <span>{startedLabel}</span>
                  </dd>
                </div>
              )}
            </dl>

            {steps.length > 0 && (
              <section className="k-home-task__section" aria-label={t('home.task.stepsLabel')}>
                <h3 className="k-home-task__label">{t('home.task.stepsLabel')}</h3>
                <ol className="k-home-steps">
                  {steps.map((step, i) => {
                    const state = step.done
                      ? 'done'
                      : i === nextStepIdx || step.inProgress
                        ? subject.selectedBlocking
                          ? 'you'
                          : 'now'
                        : 'later'
                    return (
                      <li key={step.id} className="k-home-step" data-state={state}>
                        <span className="k-home-step__mark" aria-hidden="true">
                          {step.done && <Icon icon={Tick02Icon} size={10} stroke={2.6} />}
                        </span>
                        <span className="k-home-step__label" dir="auto" title={step.label}>
                          {step.label}
                        </span>
                        {state === 'you' && (
                          <span className="k-home-step__note">{t('home.task.needsYouStep')}</span>
                        )}
                      </li>
                    )
                  })}
                </ol>
              </section>
            )}

            {(artifacts.length > 0 || pullRequests.length > 0) && (
              <section className="k-home-task__section" aria-label={t('home.task.artifactsLabel')}>
                <h3 className="k-home-task__label">
                  {t('home.task.artifactsLabel')}
                  <span className="k-home-num k-home-task__faint">
                    {artifacts.length + pullRequests.length}
                  </span>
                </h3>
                <div className="k-home-artifacts">
                  {artifacts.map((art) => (
                    <button
                      key={art.id}
                      type="button"
                      className="k-home-artifact-chip"
                      title={art.title}
                      onClick={() => onOpenArtifactTab(art, projectPath || null)}
                    >
                      <Icon icon={File01Icon} size={13} />
                      <span dir="auto">{art.title}</span>
                    </button>
                  ))}
                  {pullRequests.map((pr) => (
                    <a
                      key={pr.url}
                      className="k-home-artifact-chip"
                      {...sessionLinkProps(pr.url, subject.sessionId)}
                    >
                      <Icon icon={GitPullRequestIcon} size={13} />
                      <span>#{pr.number}</span>
                    </a>
                  ))}
                </div>
              </section>
            )}

            {decidedItems.length > 0 && (
              <section className="k-home-task__section" aria-label={t('home.task.decidedLabel')}>
                <h3 className="k-home-task__label">{t('home.task.decidedLabel')}</h3>
                <ul className="k-home-decided">
                  {decidedItems.slice(0, 3).map((d) => (
                    <li key={d.key}>
                      <button
                        type="button"
                        className="k-home-decided__row"
                        onClick={() => onOpenDone(d.key)}
                      >
                        <Icon icon={Tick02Icon} size={14} />
                        <span className="k-home-decided__text">
                          <span className="k-home-decided__q" dir="auto" title={d.question}>
                            {d.question}
                          </span>
                          <span className="k-home-decided__a" dir="auto">
                            {d.label} · {longAgo(d.at, now)}
                          </span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        </div>
      )}
    </aside>
  )
}
