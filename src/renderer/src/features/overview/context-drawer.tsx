// On-demand 380px right Context Preview Drawer for Overview's Decision Desk (collapsed by default).
// Lets the user inspect Changes Diff, Artifact Preview, and Recent Thread / Task Steps in place
// without leaving the review stage.

import { useEffect, useMemo } from 'react'
import {
  ArrowUpRight01Icon,
  Cancel01Icon,
  CodeIcon,
  Comment01Icon,
  File01Icon,
  GitBranchIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import type { AgentInboxArtifact } from '@shared/agent-inbox'
import { latestPlanInThread } from '@shared/plan-subagents'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { openGitPane } from '@renderer/features/git/pane/open-pane'
import { useOutputs } from '@renderer/features/sidebar/use-outputs'
import { stepTitle } from '@renderer/features/tasks/model'
import { longAgo } from '@renderer/lib/format'
import { useNow } from '@renderer/lib/use-now'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { useLiveSessionViewer, useThreadsStore } from '@renderer/stores/threads'
import { openArtifact, openSession } from '@renderer/stores/view'
import { planSteps, replyLine, taskSteps } from './model'
import {
  extractDiffFiles,
  extractRecentMessages,
  NO_OUTPUTS_SUMMARY,
  type ContextDrawerSubject,
  type ReviewContextChipsData,
} from './use-context-drawer'
import type { ContextDrawerTab } from './use-overview'

const ArtifactViewer = lazyPart(() => import('@renderer/features/artifacts/artifact-viewer'))

/** Clickable context chips rendered at the bottom of the review stage body. */
export function ReviewContextChips({
  chips,
  onOpenDiff,
  onOpenArtifact,
  onOpenThread,
}: {
  chips: ReviewContextChipsData
  onOpenDiff: () => void
  onOpenArtifact: (artifactId: string) => void
  onOpenThread: () => void
}) {
  const { t } = useTranslation('overview')
  if (chips.diffFileCount === 0 && chips.artifacts.length === 0 && !chips.hasThread) {
    return null
  }
  return (
    <div className="k-ov-ctx-chips">
      {chips.diffFileCount > 0 && (
        <button type="button" className="k-ov-ctx-chip" onClick={onOpenDiff}>
          <Icon icon={CodeIcon} size={14} />
          <span>{t('workbench.stage.ctxDiffFiles', { count: chips.diffFileCount })}</span>
          {(chips.diffAdded > 0 || chips.diffRemoved > 0) && (
            <span className="k-ov-ctx-chip__stats k-ov-mono">
              {chips.diffAdded > 0 && <span className="k-ov-diff-plus">+{chips.diffAdded}</span>}
              {chips.diffRemoved > 0 && (
                <span className="k-ov-diff-minus">−{chips.diffRemoved}</span>
              )}
            </span>
          )}
        </button>
      )}
      {chips.artifacts.slice(0, 2).map((art) => (
        <button
          key={art.id}
          type="button"
          className="k-ov-ctx-chip"
          title={art.title}
          onClick={() => onOpenArtifact(art.id)}
        >
          <Icon icon={File01Icon} size={14} />
          <span className="truncate">{t('workbench.stage.ctxArtifact', { title: art.title })}</span>
        </button>
      ))}
      {chips.artifacts.length > 2 && (
        <button
          type="button"
          className="k-ov-ctx-chip"
          onClick={() => onOpenArtifact(chips.artifacts[0]!.id)}
        >
          <Icon icon={File01Icon} size={14} />
          <span>{t('workbench.stage.ctxArtifacts', { count: chips.artifacts.length })}</span>
        </button>
      )}
      {chips.hasThread && (
        <button type="button" className="k-ov-ctx-chip" onClick={onOpenThread}>
          <Icon icon={Comment01Icon} size={14} />
          <span>{t('workbench.stage.ctxThread')}</span>
        </button>
      )}
    </div>
  )
}

export interface ContextDrawerProps {
  open: boolean
  subject: ContextDrawerSubject | null
  activeTab: ContextDrawerTab
  selectedArtifactId: string | null
  onSelectTab: (tab: ContextDrawerTab) => void
  onSelectArtifact: (id: string) => void
  onClose: () => void
}

export function ContextDrawer({
  open,
  subject,
  activeTab,
  selectedArtifactId,
  onSelectTab,
  onSelectArtifact,
  onClose,
}: ContextDrawerProps) {
  const { t } = useTranslation('overview')
  const now = useNow()

  const targetSessionId = subject?.workSessionId ?? subject?.sessionId ?? null
  useLiveSessionViewer(open ? targetSessionId : null)

  const sessionSummary = useSessionsStore((s) =>
    targetSessionId ? s.byId[targetSessionId] : undefined,
  )
  const resolvedTaskId = subject?.taskId ?? sessionSummary?.task?.taskId ?? null
  const taskSummary = useTasksStore((s) =>
    resolvedTaskId ? s.summaries[resolvedTaskId] : undefined,
  )
  const taskView = useTasksStore((s) => (resolvedTaskId ? s.views[resolvedTaskId] : undefined))
  const replicaState = useThreadsStore((s) =>
    targetSessionId ? s.replicas[targetSessionId]?.state : undefined,
  )
  const outputs = useOutputs(sessionSummary ?? NO_OUTPUTS_SUMMARY)
  const sessionOutputs = sessionSummary ? outputs : null

  const diffFiles = useMemo(
    () =>
      open && subject ? extractDiffFiles(replicaState, subject.projectPath, subject.entryId) : [],
    [open, subject, replicaState],
  )

  const artifacts = useMemo<AgentInboxArtifact[]>(() => {
    if (!subject) return []
    const map = new Map<string, AgentInboxArtifact>()
    for (const art of subject.extraArtifacts ?? []) map.set(art.id, art)
    for (const round of taskView?.rounds ?? []) {
      if (round.document) {
        map.set(round.document.artifactId, {
          id: round.document.artifactId,
          title: round.document.title,
        })
      }
    }
    for (const art of sessionOutputs?.artifacts ?? []) {
      if (!map.has(art.id)) map.set(art.id, { id: art.id, title: art.title })
    }
    return [...map.values()]
  }, [subject, taskView, sessionOutputs])

  const activeArtifact = useMemo(() => {
    if (artifacts.length === 0) return null
    if (selectedArtifactId) {
      const match = artifacts.find((a) => a.id === selectedArtifactId)
      if (match) return match
    }
    return artifacts[0]!
  }, [artifacts, selectedArtifactId])

  const recentMessages = useMemo(
    () => (open ? extractRecentMessages(replicaState) : []),
    [open, replicaState],
  )

  const steps = useMemo(() => {
    if (!open) return []
    if (taskSummary) {
      return taskSteps(taskSummary, (id, fallback) =>
        stepTitle(taskView?.workflow, id, fallback),
      ).map((step) => ({
        id: step.id,
        label: step.name,
        done: step.look === 'done',
        active: step.look === 'running' || step.look === 'you',
      }))
    }
    const livePlan = replicaState ? latestPlanInThread(replicaState)?.entry.items : undefined
    if (livePlan && livePlan.length > 0) {
      return livePlan.map((item, idx) => ({
        id: String(idx),
        label: item.content,
        done: item.status === 'completed',
        active: item.status === 'in_progress',
      }))
    }
    const fromOutputs = planSteps(sessionOutputs, 'running')
    return (
      fromOutputs?.map((step) => ({
        id: step.id,
        label: step.name,
        done: step.look === 'done',
        active: step.look === 'running' || step.look === 'you',
      })) ?? []
    )
  }, [open, taskSummary, taskView, replicaState, sessionOutputs])

  const goal =
    taskView?.text?.trim() ||
    replyLine(sessionOutputs?.reply) ||
    sessionSummary?.lastTurn?.summary ||
    null

  const hasDiff =
    diffFiles.length > 0 || Boolean(subject?.delivery && (subject.delivery.files ?? 0) > 0)
  const hasArtifact = artifacts.length > 0

  useEffect(() => {
    if (!open || !subject) return
    if (activeTab === 'diff' && !hasDiff && hasArtifact) onSelectTab('artifact')
  }, [open, subject, activeTab, hasDiff, hasArtifact, onSelectTab])

  return (
    <aside
      className="k-ov-drawer"
      data-open={open || undefined}
      aria-label={t('workbench.drawer.aria')}
      aria-hidden={!open}
    >
      <div className="k-ov-drawer__inner">
        <header className="k-ov-drawer__head">
          <div className="k-ov-drawer__tabs" role="tablist">
            {(['diff', 'artifact', 'thread'] as const).map((tabKey) => {
              const available =
                (tabKey === 'diff' && hasDiff) ||
                (tabKey === 'artifact' && hasArtifact) ||
                tabKey === 'thread'
              return (
                <button
                  key={tabKey}
                  type="button"
                  role="tab"
                  aria-selected={activeTab === tabKey}
                  className="k-ov-drawer__tab"
                  data-dim={!available || undefined}
                  onClick={() => onSelectTab(tabKey)}
                >
                  {t(`workbench.drawer.tabs.${tabKey}`)}
                </button>
              )
            })}
          </div>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t('workbench.drawer.close')}
            title={`${t('workbench.drawer.close')} (Esc)`}
            onClick={onClose}
          >
            <Icon icon={Cancel01Icon} size={14} />
          </Button>
        </header>

        <div className="k-ov-drawer__body">
          {!open || !subject ? null : activeTab === 'diff' ? (
            diffFiles.length > 0 ? (
              <div className="k-ov-drawer__stack">
                {diffFiles.map((file) => (
                  <div key={file.path} className="k-ov-diff-file">
                    <div className="k-ov-diff-file__head k-ov-mono">
                      <span className="truncate" title={file.displayPath}>
                        {file.displayPath}
                      </span>
                      {(file.added > 0 || file.removed > 0) && (
                        <span className="k-ov-diff-file__stats">
                          {file.added > 0 && <span className="k-ov-diff-plus">+{file.added}</span>}
                          {file.removed > 0 && (
                            <span className="k-ov-diff-minus">−{file.removed}</span>
                          )}
                        </span>
                      )}
                    </div>
                    {file.lines.length > 0 && (
                      <div className="k-ov-diff-lines k-ov-mono" data-selectable="">
                        {file.lines.map((line, idx) => (
                          <div key={idx} className="k-ov-diff-line" data-kind={line.kind}>
                            {line.text}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
                {targetSessionId && subject.projectPath && (
                  <Button
                    variant="outline"
                    size="xs"
                    className="self-start"
                    onClick={() => {
                      openSession(targetSessionId, subject.projectPath)
                      openGitPane(subject.projectPath, {
                        tab: subject.delivery ? 'history' : 'changes',
                        panel: targetSessionId,
                      })
                    }}
                  >
                    <Icon icon={GitBranchIcon} size={13} />
                    <span>{t('workbench.drawer.openGitChanges')}</span>
                  </Button>
                )}
                <p className="k-ov-drawer__hint">{t('workbench.drawer.diffHint')}</p>
              </div>
            ) : subject.delivery && (subject.delivery.files ?? 0) > 0 ? (
              <div className="k-ov-drawer__stack">
                <div className="k-ov-surface-box">
                  <div className="k-ov-drawer__delivery-stats">
                    <span className="k-ov-mono">
                      <span className="k-ov-diff-plus">+{subject.delivery.added ?? 0}</span>{' '}
                      <span className="k-ov-diff-minus">−{subject.delivery.removed ?? 0}</span>
                    </span>
                    <span className="k-ov-muted">
                      {t('workbench.stage.botDeliveryFiles', {
                        count: subject.delivery.files ?? 0,
                      })}
                    </span>
                  </div>
                  {subject.delivery.base && (
                    <p className="k-ov-drawer__hint">
                      {t('workbench.stage.botDeliveryBase')}:{' '}
                      <code className="k-ov-inline-code">{subject.delivery.base}</code>
                    </p>
                  )}
                  {targetSessionId && subject.projectPath && (
                    <Button
                      variant="outline"
                      size="xs"
                      className="self-start"
                      onClick={() => {
                        openSession(targetSessionId, subject.projectPath)
                        openGitPane(subject.projectPath, {
                          tab: 'history',
                          panel: targetSessionId,
                        })
                      }}
                    >
                      <Icon icon={GitBranchIcon} size={13} />
                      <span>{t('workbench.drawer.openGitChanges')}</span>
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              <p className="k-ov-drawer__empty">{t('workbench.drawer.noDiff')}</p>
            )
          ) : activeTab === 'artifact' ? (
            activeArtifact ? (
              <div className="k-ov-drawer__artifact">
                {artifacts.length > 1 && (
                  <div className="k-ov-drawer__art-pills">
                    {artifacts.map((art) => (
                      <button
                        key={art.id}
                        type="button"
                        className="k-ov-filter-pill"
                        data-active={art.id === activeArtifact.id || undefined}
                        onClick={() => onSelectArtifact(art.id)}
                      >
                        {art.title}
                      </button>
                    ))}
                  </div>
                )}
                <div className="k-ov-drawer__art-bar">
                  <span className="truncate font-medium" title={activeArtifact.title}>
                    {activeArtifact.title}
                  </span>
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={() => openArtifact(activeArtifact.id)}
                  >
                    <span>{t('workbench.drawer.openFullViewer')}</span>
                    <Icon icon={ArrowUpRight01Icon} size={12} />
                  </Button>
                </div>
                <div className="k-ov-drawer__viewer">
                  <PartBoundary
                    fallback={
                      <div className="flex flex-col gap-2.5 p-3">
                        <Skeleton className="h-4 w-36" />
                        <Skeleton className="h-40 w-full" />
                      </div>
                    }
                  >
                    <ArtifactViewer
                      key={activeArtifact.id}
                      where="panel"
                      id={activeArtifact.id}
                      panel={`overview:${targetSessionId ?? activeArtifact.id}`}
                      projectPath={subject.projectPath || null}
                      maximized={false}
                    />
                  </PartBoundary>
                </div>
              </div>
            ) : (
              <p className="k-ov-drawer__empty">{t('workbench.drawer.noArtifact')}</p>
            )
          ) : (
            <div className="k-ov-drawer__stack">
              {goal && (
                <div className="k-ov-drawer__section">
                  <h4 className="k-ov-drawer__label">{t('workbench.drawer.goal')}</h4>
                  <p className="k-ov-drawer__goal" dir="auto">
                    {goal}
                  </p>
                </div>
              )}

              {steps.length > 0 && (
                <div className="k-ov-drawer__section">
                  <h4 className="k-ov-drawer__label">{t('workbench.drawer.steps')}</h4>
                  <ol className="k-ov-drawer__steps">
                    {steps.map((step) => (
                      <li
                        key={step.id}
                        className="k-ov-drawer__step"
                        data-done={step.done || undefined}
                        data-active={step.active || undefined}
                      >
                        <span className="k-ov-drawer__step-mark" aria-hidden="true">
                          {step.done && <Icon icon={Tick02Icon} size={10} stroke={2.5} />}
                        </span>
                        <span className="truncate" title={step.label} dir="auto">
                          {step.label}
                        </span>
                      </li>
                    ))}
                  </ol>
                </div>
              )}

              {recentMessages.length > 0 ? (
                <div className="k-ov-drawer__thread">
                  {recentMessages.map((msg) => (
                    <div key={msg.id} className="k-ov-thread-msg">
                      <div className="k-ov-thread-msg__who">
                        <span>
                          {msg.role === 'user'
                            ? t('workbench.drawer.you')
                            : t('workbench.drawer.agent')}
                        </span>
                        {msg.at !== null && <span>{longAgo(msg.at, now)}</span>}
                      </div>
                      <p className="k-ov-thread-msg__text" dir="auto">
                        {msg.text}
                      </p>
                    </div>
                  ))}
                </div>
              ) : (
                !goal &&
                steps.length === 0 && (
                  <p className="k-ov-drawer__empty">{t('workbench.drawer.noThread')}</p>
                )
              )}
            </div>
          )}
        </div>
      </div>
    </aside>
  )
}
