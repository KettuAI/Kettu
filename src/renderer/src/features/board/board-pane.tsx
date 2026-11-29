import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import { DashboardSquare02Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { BOARD_STATUS_DEFAULT_LIMIT, type BoardSectionId } from '@shared/board'
import type { BackgroundTaskView } from '@shared/thread'
import { subagentRunning, useSubagentDigests } from '@renderer/features/session/subagent/progress'
import { PaneBody, PaneEmpty, PaneIcon } from '@renderer/features/shell/panel-button'
import { SortableList } from '@renderer/features/sidebar/sortable-list'
import { useOutputs } from '@renderer/features/sidebar/use-outputs'
import { sessionFolder } from '@renderer/lib/session-folder'
import { artifactListShown, artifactStanding, useArtifactsStore } from '@renderer/stores/artifacts'
import {
  clearBoardFocusRequest,
  moveBoardSection,
  setBoardHistoryOpen,
  toggleBoardSection,
  useBoardStore,
} from '@renderer/stores/board'
import { issueOf, pullRequestOf, stackOf, useGitStore } from '@renderer/stores/git'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { ArtifactRow } from './artifact-row'
import {
  backgroundOrder,
  boardChildren,
  boardSubagents,
  subagentFailed,
  threadArtifacts,
  threadReferences,
  type BoardArtifact,
} from './board-model'
import { EndedAgent, EndedTask } from './earlier'
import { AgentLive, TaskLive } from './live-rows'
import { ProjectCard } from './project-card'
import { BoardSection } from './section-shell'
import { collectBoardStatus } from './status-model'
import { BoardStatusRow } from './status-section'
import './board.css'

const NO_ARTIFACTS: BoardArtifact[] = []
const NO_TASKS: BackgroundTaskView[] = []
// Past this many live rows, those that do not wait for the user keep one line.
const ROOMY = 6

export type BoardLayoutMode = 'side' | 'floating'

/**
 * The session's Board content, shared identically across two shells:
 * - `'side'`: Pinned project card + flat divider-separated sections inside the side panel.
 * - `'floating'`: Transparent outer rail with independent elevated cards beside the thread.
 */
export function BoardContent({
  sessionId,
  layout = 'side',
}: {
  sessionId: string
  layout?: BoardLayoutMode
}) {
  const { t } = useTranslation('board')
  const summary = useSessionsStore((s) => s.byId[sessionId])
  const tasks = useThreadsStore((s) => s.replicas[sessionId]?.state?.session.background ?? NO_TASKS)
  const children = useSessionsStore(useShallow((s) => boardChildren(s.byId, sessionId)))
  const written = useThreadsStore((s) => {
    const state = s.replicas[sessionId]?.state
    return state ? threadArtifacts(state) : NO_ARTIFACTS
  })
  const liveThreadRefs = useThreadsStore(
    useShallow((s) => {
      const state = s.replicas[sessionId]?.state
      return state ? threadReferences(state) : []
    }),
  )
  const artifacts = useArtifactsStore(
    useShallow((s) => written.filter((a) => artifactStanding(s, a.artifactId) === 'live')),
  )
  const outputs = useOutputs(summary)

  const sectionOrder = useBoardStore((s) => s.sectionOrder)
  const sectionOpen = useBoardStore((s) => s.sectionOpen)
  const historyMap = useBoardStore((s) => s.historyOpen[sessionId])
  const focusRequest = useBoardStore((s) => s.focusRequest)

  const hostId = summary ? hostOfSession(summary) : null
  const workFolder = summary ? sessionFolder(summary) : null
  const branchPr = useGitStore((s) =>
    workFolder
      ? (s.currentPr[workFolder] ?? s.currentPr[summary?.projectPath ?? ''] ?? null)
      : null,
  )
  const byHost = useGitStore((s) => s.byHost)

  useEffect(() => {
    artifactListShown(true)
    return () => artifactListShown(false)
  }, [])

  const sectionRefs = useRef<Partial<Record<BoardSectionId, HTMLElement | null>>>({})
  useEffect(() => {
    if (!focusRequest || focusRequest.sessionId !== sessionId) return
    const target = sectionRefs.current[focusRequest.section]
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }
    clearBoardFocusRequest(focusRequest.seq)
  }, [focusRequest, sessionId])

  const subagents = boardSubagents(children)
  const idKey = subagents.map((child) => child.id).join(' ')
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the key stands for the ids
  const ids = useMemo(() => subagents.map((child) => child.id), [idKey])
  const digests = useSubagentDigests(ids)

  const liveAgents = subagents.filter(subagentRunning)
  const endedAgents = subagents.filter((child) => !subagentRunning(child))
  const orderedTasks = backgroundOrder(tasks)
  const liveTasks = orderedTasks.filter((task) => task.status === 'running')
  const endedTasks = orderedTasks.filter((task) => task.status !== 'running')
  const live = liveAgents.length + liveTasks.length
  const compact = live > ROOMY

  const statusPartition = useMemo(
    () =>
      collectBoardStatus({
        summary,
        outputs,
        threadRefs: liveThreadRefs,
        branchPr,
        pullRequestByUrl: (url) => pullRequestOf({ byHost }, hostId, url),
        issueByUrl: (url) => issueOf({ byHost }, hostId, url),
        stackByUrl: (url) => stackOf({ byHost }, hostId, url),
        limit: BOARD_STATUS_DEFAULT_LIMIT,
      }),
    [summary, outputs, liveThreadRefs, branchPr, byHost, hostId],
  )

  const visibleArtifacts = artifacts.slice(0, BOARD_STATUS_DEFAULT_LIMIT)
  const foldedArtifacts = artifacts.slice(BOARD_STATUS_DEFAULT_LIMIT)

  const failedFirst = <T,>(items: T[], failed: (item: T) => boolean) => [
    ...items.filter(failed),
    ...items.filter((item) => !failed(item)),
  ]

  const hasSectionContent: Record<BoardSectionId, boolean> = {
    agents: subagents.length > 0,
    terminals: orderedTasks.length > 0,
    status: statusPartition.all.length > 0,
    artifacts: artifacts.length > 0,
  }

  const visibleSections = sectionOrder.filter((id) => hasSectionContent[id])
  const empty = visibleSections.length === 0

  const renderSection = (id: BoardSectionId, index: number): ReactNode => {
    const open = sectionOpen[id]
    const setSectionRef = (el: HTMLElement | null) => {
      sectionRefs.current[id] = el
    }

    if (id === 'agents') {
      const waitingCount = liveAgents.filter(
        (child) => child.status === 'awaiting_permission',
      ).length
      const runningCount = liveAgents.length - waitingCount
      const failedEnded = endedAgents.filter(subagentFailed).length
      const drawerOpen = historyMap?.agents ?? (liveAgents.length === 0 && endedAgents.length > 0)
      const rollupParts: ReactNode[] = []
      if (waitingCount > 0) {
        rollupParts.push(
          <span key="wait" className="kb-rollup--warn">
            {t('section.rollupNeeds', { count: waitingCount })}
          </span>,
        )
      }
      if (runningCount > 0) {
        rollupParts.push(t('section.rollupRunning', { count: runningCount }))
      }
      if (rollupParts.length === 0 && endedAgents.length > 0) {
        rollupParts.push(t('section.rollupEnded', { count: endedAgents.length }))
      }
      return (
        <BoardSection
          key={id}
          id={id}
          index={index}
          title={t('sections.agents')}
          open={open}
          onToggleOpen={() => toggleBoardSection(id)}
          rollup={joinRollup(rollupParts)}
          rollupDot={waitingCount > 0 ? 'live' : runningCount > 0 ? 'green' : null}
          remainingCount={endedAgents.length}
          remainingHasFailure={failedEnded > 0}
          drawerOpen={drawerOpen}
          onToggleDrawer={() => setBoardHistoryOpen(sessionId, id, !drawerOpen)}
          sectionRef={setSectionRef}
          sortableDisabled={visibleSections.length <= 1}
          drawerContent={
            endedAgents.length > 0 ? (
              <div className="kb-ended">
                {failedFirst(endedAgents, subagentFailed).map((child) => (
                  <EndedAgent
                    key={child.id}
                    child={child}
                    digest={digests[child.id]?.digest ?? null}
                  />
                ))}
              </div>
            ) : undefined
          }
        >
          {liveAgents.map((child) => (
            <AgentLive
              key={child.id}
              child={child}
              digest={digests[child.id]?.digest ?? null}
              compact={compact}
            />
          ))}
        </BoardSection>
      )
    }

    if (id === 'terminals') {
      const failedEnded = endedTasks.filter((task) => task.status === 'failed').length
      const drawerOpen = historyMap?.terminals ?? (liveTasks.length === 0 && endedTasks.length > 0)
      const rollup =
        liveTasks.length > 0
          ? t('section.rollupRunning', { count: liveTasks.length })
          : t('section.rollupEnded', { count: endedTasks.length })
      return (
        <BoardSection
          key={id}
          id={id}
          index={index}
          title={t('sections.terminals')}
          open={open}
          onToggleOpen={() => toggleBoardSection(id)}
          rollup={rollup}
          rollupDot={liveTasks.length > 0 ? 'green' : null}
          remainingCount={endedTasks.length}
          remainingHasFailure={failedEnded > 0}
          drawerOpen={drawerOpen}
          onToggleDrawer={() => setBoardHistoryOpen(sessionId, id, !drawerOpen)}
          sectionRef={setSectionRef}
          sortableDisabled={visibleSections.length <= 1}
          drawerContent={
            endedTasks.length > 0 ? (
              <div className="kb-ended">
                {failedFirst(endedTasks, (task) => task.status === 'failed').map((task) => (
                  <EndedTask key={task.id} sessionId={sessionId} task={task} />
                ))}
              </div>
            ) : undefined
          }
        >
          {liveTasks.map((task) => (
            <TaskLive key={task.id} sessionId={sessionId} task={task} compact={compact} />
          ))}
        </BoardSection>
      )
    }

    if (id === 'status') {
      const { visible, folded, liveCount, attentionCount, backlogCount, settledCount } =
        statusPartition
      const drawerOpen = historyMap?.status ?? false
      const rollupParts: ReactNode[] = []
      if (liveCount > 0) rollupParts.push(t('section.rollupLive', { count: liveCount }))
      if (attentionCount > 0) {
        rollupParts.push(
          <span key="att" className="kb-rollup--warn">
            {t('section.rollupAttention', { count: attentionCount })}
          </span>,
        )
      }
      if (backlogCount > 0) rollupParts.push(t('section.rollupBacklog', { count: backlogCount }))
      if (rollupParts.length === 0 && settledCount > 0) {
        rollupParts.push(t('section.rollupSettled', { count: settledCount }))
      }
      return (
        <BoardSection
          key={id}
          id={id}
          index={index}
          title={t('sections.status')}
          open={open}
          onToggleOpen={() => toggleBoardSection(id)}
          rollup={joinRollup(rollupParts)}
          rollupDot={attentionCount > 0 ? 'live' : liveCount > 0 ? 'green' : null}
          remainingCount={folded.length}
          remainingHasFailure={statusPartition.foldedHasAttention}
          drawerOpen={drawerOpen}
          onToggleDrawer={() => setBoardHistoryOpen(sessionId, id, !drawerOpen)}
          sectionRef={setSectionRef}
          sortableDisabled={visibleSections.length <= 1}
          drawerContent={
            folded.length > 0 ? (
              <>
                {folded.map((entry) => (
                  <BoardStatusRow
                    key={entry.key}
                    sessionId={sessionId}
                    hostId={hostId}
                    entry={entry}
                  />
                ))}
              </>
            ) : undefined
          }
        >
          {visible.map((entry) => (
            <BoardStatusRow key={entry.key} sessionId={sessionId} hostId={hostId} entry={entry} />
          ))}
        </BoardSection>
      )
    }

    const drawerOpen = historyMap?.artifacts ?? false
    return (
      <BoardSection
        key={id}
        id={id}
        index={index}
        title={t('sections.artifacts')}
        open={open}
        onToggleOpen={() => toggleBoardSection(id)}
        rollup={t('section.rollupArtifacts', { count: artifacts.length })}
        remainingCount={foldedArtifacts.length}
        drawerOpen={drawerOpen}
        onToggleDrawer={() => setBoardHistoryOpen(sessionId, id, !drawerOpen)}
        sectionRef={setSectionRef}
        sortableDisabled={visibleSections.length <= 1}
        drawerContent={
          foldedArtifacts.length > 0 ? (
            <>
              {foldedArtifacts.map((artifact) => (
                <ArtifactRow
                  key={artifact.artifactId}
                  sessionId={sessionId}
                  entryId={artifact.entryId}
                  artifactId={artifact.artifactId}
                />
              ))}
            </>
          ) : undefined
        }
      >
        {visibleArtifacts.map((artifact) => (
          <ArtifactRow
            key={artifact.artifactId}
            sessionId={sessionId}
            entryId={artifact.entryId}
            artifactId={artifact.artifactId}
          />
        ))}
      </BoardSection>
    )
  }

  const handleMove = (from: number, to: number) => {
    const movedId = visibleSections[from]
    const targetId = visibleSections[to]
    if (!movedId || !targetId) return
    const fullFrom = sectionOrder.indexOf(movedId)
    const fullTo = sectionOrder.indexOf(targetId)
    if (fullFrom >= 0 && fullTo >= 0) moveBoardSection(fullFrom, fullTo)
  }

  if (layout === 'floating') {
    if (!summary && empty) return null
    return (
      <aside className="kb-floating-rail" aria-label={t('title')}>
        <div className="kb-float-stack">
          {summary && <ProjectCard sessionId={sessionId} summary={summary} />}
          {!empty && (
            <SortableList className="kb-float-sections" onMove={handleMove}>
              {visibleSections.map((id, index) => renderSection(id, index))}
            </SortableList>
          )}
        </div>
      </aside>
    )
  }

  return (
    <PaneBody className="kb-pane" aria-label={t('title')}>
      {summary && <ProjectCard sessionId={sessionId} summary={summary} />}
      <div className="kb-body">
        {empty ? (
          <PaneEmpty
            icon={<PaneIcon icon={DashboardSquare02Icon} size={20} />}
            title={t('empty.title')}
            text={t('empty.text')}
          />
        ) : (
          <div className="kb-scroll">
            <SortableList onMove={handleMove}>
              {visibleSections.map((id, index) => renderSection(id, index))}
            </SortableList>
          </div>
        )}
      </div>
    </PaneBody>
  )
}

/** Side-panel lazy entrypoint preserved for `SidePanelArea` and `board-pane.test.ts`. */
export default function BoardPane({ sessionId }: { sessionId: string }) {
  return <BoardContent sessionId={sessionId} layout="side" />
}

/** Independent multi-card rail mounted beside the thread when `boardPlacement === 'floating'`. */
export function FloatingBoardRail({ sessionId }: { sessionId: string }) {
  return <BoardContent sessionId={sessionId} layout="floating" />
}

function joinRollup(parts: ReactNode[]): ReactNode {
  if (parts.length === 0) return null
  return parts.map((part, index) => (
    <span key={index} className="kb-rollup-part">
      {index > 0 && ' · '}
      {part}
    </span>
  ))
}
