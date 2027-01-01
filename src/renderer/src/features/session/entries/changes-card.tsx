import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown01Icon,
  Book02Icon,
  BrowserIcon,
  File01Icon,
  Folder01Icon,
  FolderOpenIcon,
  Link01Icon,
  LinkSquare02Icon,
  Undo02Icon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { ProjectRepository } from '@shared/agent-host'
import { changedFileCount, type GitStatus, type RepositorySummary } from '@shared/git'
import { planCommitActions, type CommitAction } from '@shared/git-commit'
import {
  isDiffContentItem,
  toolContentItems,
  type ThreadEntry,
  type ToolEntry,
} from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { Button } from '@renderer/components/ui/button'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@renderer/components/ui/collapsible'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import { Spinner } from '@renderer/components/ui/spinner'
import { relativeToRoot } from '@renderer/features/files/file-location'
import { FileTypeIcon } from '@renderer/features/files/file-type-icon'
import { isHtmlFile, previewHtml, useHtmlPreview } from '@renderer/features/files/html-preview'
import { OpenInEditorMenu } from '@renderer/features/files/open-in-editor-menu'
import {
  copyFilePathText,
  isLocalProject,
  openFileInDefaultApp,
  showFileInManager,
} from '@renderer/features/files/operations'
import { useLocalWslDistroForPath } from '@renderer/features/files/wsl-local'
import { openGitPane } from '@renderer/features/git/pane/open-pane'
import { commitActionLabel } from '@renderer/features/git/parts/commit-action-meta'
import { CommitSplitButton } from '@renderer/features/git/parts/commit-split-button'
import { LineCounts } from '@renderer/features/git/parts/counts'
import { findBotWorkSessionForRepo } from '@renderer/features/bots/bot-open-targets'
import { useDeletedGitPaths, useRepoChangesMap } from '@renderer/features/git/use-git-data'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import type { PartName } from '@renderer/features/shell/parts'
import { relativePath } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath, onHost } from '@renderer/lib/host-paths'
import { fileManagerName } from '@renderer/lib/platform'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { cn } from '@renderer/lib/utils'
import { useBotsStore, useBotWorkReadOnly } from '@renderer/stores/bots'
import { openDiff, openFile } from '@renderer/stores/files'
import {
  ghStateOf,
  glabStateOf,
  refreshGitProject,
  useCommitAction,
  useGitStore,
} from '@renderer/stores/git'
import {
  findProjectForRepoPath,
  normalizeRepoPathKey,
  repoPathBasename,
} from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { loadFullEntry, useThreadsStore } from '@renderer/stores/threads'
import { isBotBoardPanel, useViewStore } from '@renderer/stores/view'
import { turnChanges, type TurnChange } from '../turn-work'
import {
  buildGitStatusHints,
  evaluateTurnChangeGroupDirtyState,
  groupTurnChanges,
  matchLiveGitStatus,
  resolveFileOpenTarget,
  resolveTurnChangeGroupActions,
  resolveTurnUndoCardState,
  type GitStatusHint,
  type GroupedTurnChange,
  type TurnChangeCommitAction,
  type TurnChangeGroupDirtyState,
  type TurnChangeGroupGitLiveState,
  type TurnChangeOpenFileAction,
  type TurnChangePrimaryAction,
  type TurnChangeRepoGroup,
} from './change-groups'
import { changeRowMenuModel, isChangeDeleted, type ChangeRowMenuModel } from './change-row-menu'
import { DiffBlock } from './diff-block'
import { PANEL } from './helpers'
import { ThemedChanges } from './themed-changes'
import { cachedStats, diffsSettled, useDiffStats } from './use-diff-stats'
import { rowGlide } from '@renderer/lib/row-glide'

const TurnUndoDialog = lazyPart(() =>
  import('./turn-undo-dialog').then((module) => ({ default: module.TurnUndoDialog })),
)

// A file with a Preview button is one row with it.
const glideFiles = rowGlide(
  '.ks-file-row, .ks-file:not(.ks-file-row > *)',
  '[data-panel-open], [data-popup-open], :has(> .ks-file[data-panel-open])',
)

/** Files listed before the rest are folded away. */
const SHOWN = 3

/** The files with the most changed lines first, the turn's order among equals. */
function byChangedLines(changes: TurnChange[]): TurnChange[] {
  const lines = (change: TurnChange): number => {
    const stats = cachedStats(change.diffs)
    return stats ? stats.insertions + stats.deletions : 0
  }
  return changes
    .map((change) => ({ change, lines: lines(change) }))
    .sort((a, b) => b.lines - a.lines)
    .map(({ change }) => change)
}

/** Made apart from the card, whose first render, and so its first diffs, it would keep. */
function repoKeyOn(hostId: string | null): (raw: string) => string {
  return (raw) => (hostId !== null && hostOfPath(raw) === null ? onHost(hostId, raw) : raw)
}

const EMPTY_ENTRIES: (ThreadEntry | undefined)[] = []
const EMPTY_STRINGS: string[] = []

function useToolEntries(
  sessionId: string,
  toolIds: readonly string[],
): (ThreadEntry | undefined)[] {
  const cache = useRef<{
    sessionId: string
    toolIds: readonly string[]
    entries: (ThreadEntry | undefined)[]
  } | null>(null)
  return useThreadsStore((s) => {
    if (toolIds.length === 0) return EMPTY_ENTRIES
    const byId = s.replicas[sessionId]?.state?.byId
    const prev = cache.current
    if (prev && prev.sessionId === sessionId && prev.toolIds.length === toolIds.length) {
      let same = true
      for (let i = 0; i < toolIds.length; i++) {
        const id = toolIds[i]!
        if (prev.toolIds[i] !== id || prev.entries[i] !== byId?.[id]) {
          same = false
          break
        }
      }
      if (same) return prev.entries
    }
    const entries = toolIds.map((id) => byId?.[id])
    cache.current = { sessionId, toolIds, entries }
    return entries
  })
}

interface ChangesCardProps {
  sessionId: string
  projectPath: string
  toolIds: string[]
  className?: string
}

function sameChangesCardProps(a: ChangesCardProps, b: ChangesCardProps): boolean {
  return (
    a.sessionId === b.sessionId &&
    a.projectPath === b.projectPath &&
    a.className === b.className &&
    a.toolIds.length === b.toolIds.length &&
    a.toolIds.every((id, i) => id === b.toolIds[i])
  )
}

/** A turn's recorded diffs, with repository actions for its current worktree. */
export const ChangesCard = memo(function ChangesCard({
  sessionId,
  projectPath,
  toolIds,
  className,
}: ChangesCardProps) {
  const { t } = useTranslation('session')
  const themed = useThemeComponent('thread.changes')
  const entries = useToolEntries(sessionId, toolIds)
  const sessionStatus = useThreadsStore((s) => s.replicas[sessionId]?.state?.session.status)
  const changes = useMemo(() => turnChanges(entries), [entries])
  const all = useMemo(() => changes.flatMap((change) => change.diffs), [changes])
  const totals = useDiffStats(all)
  const counted = totals !== null
  // The rows keep their place unseen until the lines are counted, so they never move once shown.
  const settled = counted || diffsSettled(all)
  const ordered = useMemo(() => (counted ? byChangedLines(changes) : changes), [changes, counted])
  const [allShown, setAllShown] = useState(false)
  const [cardOpen, setCardOpen] = useState(true)
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({})
  const [openRows, setOpenRows] = useState<Record<string, boolean>>({})
  const [undoOpen, setUndoOpen] = useState(false)
  const [undoneLocally, setUndoneLocally] = useState(false)
  const syncedSummaryRef = useRef<Record<string, string>>({})
  const origin = useSessionsStore((s) => s.byId[sessionId]?.origin)
  const botId = useSessionsStore((s) => s.byId[sessionId]?.bot?.botId ?? null)
  const botRole = useSessionsStore((s) => s.byId[sessionId]?.bot?.role)
  const botVisibility = useSessionsStore((s) => s.byId[sessionId]?.bot?.visibility)
  const botSummary = useMemo(
    () =>
      origin === 'bot_work'
        ? {
            origin,
            bot:
              botId !== null && botRole !== undefined
                ? { botId, role: botRole, visibility: botVisibility }
                : null,
          }
        : null,
    [origin, botId, botRole, botVisibility],
  )
  const botWork = useBotWorkReadOnly(botSummary)
  const sidePanelAvailable = useViewStore(
    (s) => s.main.kind !== 'bot' && !isBotBoardPanel(s, sessionId),
  )
  const activeBotId = useViewStore((s) =>
    s.main.kind === 'bot' ? s.main.botId : (s.botPagePanel?.botId ?? botId),
  )
  const allProjects = useProjectsStore((s) => s.projects)
  const canCommitRepo = (repoRoot: string | null): boolean => {
    if (!repoRoot) return false
    if (sidePanelAvailable) return true
    if (findProjectForRepoPath(allProjects, repoRoot) !== undefined) return true
    if (!activeBotId) return false
    return (
      findBotWorkSessionForRepo(
        activeBotId,
        repoRoot,
        useBotsStore.getState().requestsById,
        useSessionsStore.getState().byId,
      ) !== null
    )
  }
  const hasWorktree = useSessionsStore((s) => Boolean(s.byId[sessionId]?.worktree))
  const worktreePath = useSessionsStore((s) => s.byId[sessionId]?.worktree?.path ?? null)
  const worktreeCwd = useSessionsStore((s) => s.byId[sessionId]?.worktree?.cwd ?? null)
  const worktreeBranch = useSessionsStore((s) => s.byId[sessionId]?.worktree?.branch ?? null)
  const worktreeRepoPathsKey = useSessionsStore(
    (s) => s.byId[sessionId]?.worktree?.repositories?.map((entry) => entry.path).join('\0') ?? '',
  )
  const projectOwner = useSessionsStore((s) => s.byId[sessionId]?.projectOwner)
  const rawFoldersKey = useSessionsStore((s) => {
    const folders = s.byId[sessionId]?.folders
    if (folders === undefined) return null
    return folders.length === 0 ? '' : `\0${folders.join('\0')}`
  })
  const worktreeRepos = useMemo(
    () =>
      worktreeRepoPathsKey ? worktreeRepoPathsKey.split('\0').map((path) => ({ path })) : undefined,
    [worktreeRepoPathsKey],
  )
  const isTaskFolderWorktree = Boolean(worktreeRepos && worktreeRepos.length > 0)
  const ownerProject = useProjectsStore((s) =>
    hasWorktree ? undefined : findProjectForRepoPath(s.projects, projectOwner ?? projectPath),
  )
  const rawFolders = useMemo(
    () =>
      rawFoldersKey === null
        ? undefined
        : rawFoldersKey === ''
          ? EMPTY_STRINGS
          : rawFoldersKey.slice(1).split('\0'),
    [rawFoldersKey],
  )
  const sessionFolders = useMemo(() => {
    if (!hasWorktree) return rawFolders
    if (!worktreeRepos || worktreeRepos.length === 0) return undefined
    const cwd = worktreeCwd ?? worktreePath
    return cwd ? [cwd, ...worktreeRepos.map((entry) => entry.path)] : undefined
  }, [hasWorktree, rawFolders, worktreeRepos, worktreeCwd, worktreePath])
  const ownerRepos = ownerProject?.repositories
  const projectRepositories = useMemo((): readonly ProjectRepository[] | undefined => {
    if (!hasWorktree) return ownerRepos
    if (!worktreeRepos || worktreeRepos.length === 0) return undefined
    return worktreeRepos.map((entry) => ({
      path: entry.path,
      name: repoPathBasename(entry.path),
      git: true,
      source: 'discovered',
    }))
  }, [hasWorktree, ownerRepos, worktreeRepos])
  const repoSummaries = useGitStore((s) => {
    if (isTaskFolderWorktree && worktreePath) {
      return s.repositories[worktreePath]
    }
    return ownerProject && !hasWorktree ? s.repositories[ownerProject.path] : undefined
  })
  const projectHostId = hostOfPath(projectPath)
  const qualifyRepoKey = useMemo(() => repoKeyOn(projectHostId), [projectHostId])
  const statusKeys = useMemo(() => {
    const keys = new Set<string>([projectPath])
    const add = (raw: string | null | undefined) => {
      if (!raw) return
      keys.add(qualifyRepoKey(raw))
    }
    for (const folder of sessionFolders ?? []) add(folder)
    for (const repo of projectRepositories ?? []) {
      if (!repo.missing) add(repo.path)
    }
    for (const item of repoSummaries ?? []) {
      add(item.root)
    }
    return [...keys]
  }, [projectPath, sessionFolders, projectRepositories, repoSummaries, qualifyRepoKey])
  const liveStatuses = useGitStore(
    useShallow((s) => {
      const out: Record<string, (typeof s.status)[string]> = {}
      const allStatuses = Object.values(s.status)
      for (const key of statusKeys) {
        const direct = s.status[key]
        if (direct) {
          out[key] = direct
          continue
        }
        const normalizedTarget = normalizeRepoPathKey(key)
        for (const candidate of allStatuses) {
          const candidateHostId = hostOfPath(candidate.projectPath)
          if (candidateHostId !== projectHostId) continue
          if (normalizeRepoPathKey(candidate.projectPath) === normalizedTarget) {
            out[key] = candidate
            break
          }
          if (candidate.repo?.root) {
            const candidateRoot =
              candidateHostId !== null && hostOfPath(candidate.repo.root) === null
                ? onHost(candidateHostId, candidate.repo.root)
                : candidate.repo.root
            if (normalizeRepoPathKey(candidateRoot) === normalizedTarget) {
              out[key] = candidate
              break
            }
          }
        }
      }
      return out
    }),
  )
  const statusHints = useMemo(
    (): Record<string, GitStatusHint> =>
      buildGitStatusHints(
        liveStatuses,
        isTaskFolderWorktree && hasWorktree
          ? { branch: worktreeBranch || null, repositories: worktreeRepos ?? [] }
          : null,
      ),
    [liveStatuses, isTaskFolderWorktree, hasWorktree, worktreeBranch, worktreeRepos],
  )
  const root = statusHints[projectPath]?.root ?? null
  const gitDeleted = useDeletedGitPaths(projectPath)
  const local = isLocalProject(projectPath)
  const previewable = useHtmlPreview(sessionId, projectPath)
  const undoneFromEntries = useMemo(() => {
    const diffTools = entries.filter(
      (entry): entry is ToolEntry =>
        entry?.kind === 'tool' &&
        entry.status === 'completed' &&
        toolContentItems(entry).some(isDiffContentItem),
    )
    return diffTools.length > 0 && diffTools.every((entry) => entry.undone === true)
  }, [entries])
  const grouping = useMemo(
    () =>
      groupTurnChanges({
        changes: ordered,
        projectPath,
        sessionFolders,
        repositories: projectRepositories,
        repositorySummaries: repoSummaries,
        gitStatuses: statusHints,
      }),
    [ordered, projectPath, sessionFolders, projectRepositories, repoSummaries, statusHints],
  )
  const summaryByNormalizedRoot = useMemo(() => {
    const map = new Map<string, RepositorySummary>()
    for (const item of repoSummaries ?? []) {
      if (item.root) map.set(normalizeRepoPathKey(qualifyRepoKey(item.root)), item)
    }
    return map
  }, [repoSummaries, qualifyRepoKey])
  const groupStatusMatches = useMemo(() => {
    const out: Record<
      string,
      { status: GitStatus | null; summary: RepositorySummary | null; targetPath: string | null }
    > = {}
    for (const group of grouping.groups) {
      if (!group.git || group.gitRoot === null) continue
      const status = matchLiveGitStatus(group, liveStatuses, projectPath)
      const targetPath = group.repoRoot ?? group.gitRoot
      const summary =
        summaryByNormalizedRoot.get(normalizeRepoPathKey(qualifyRepoKey(group.gitRoot))) ??
        (group.repoRoot
          ? summaryByNormalizedRoot.get(normalizeRepoPathKey(qualifyRepoKey(group.repoRoot)))
          : undefined) ??
        null
      out[group.key] = { status, summary, targetPath }
    }
    return out
  }, [grouping.groups, liveStatuses, projectPath, summaryByNormalizedRoot, qualifyRepoKey])
  const missingStatusTargetsKey = useMemo(() => {
    const targets: string[] = []
    for (const group of grouping.groups) {
      const match = groupStatusMatches[group.key]
      if (!match || !match.targetPath) continue
      if (!match.status) {
        targets.push(match.targetPath)
      }
    }
    return targets.join('\n')
  }, [grouping.groups, groupStatusMatches])
  useEffect(() => {
    if (!missingStatusTargetsKey) return
    for (const target of missingStatusTargetsKey.split('\n')) {
      if (target) refreshGitProject(target)
    }
  }, [missingStatusTargetsKey])
  const divergedSummarySync = useMemo(() => {
    const syncs: { targetPath: string; sig: string }[] = []
    for (const group of grouping.groups) {
      const match = groupStatusMatches[group.key]
      if (!match?.status || !match.summary || match.summary.failed || match.status.stale) continue
      const statusDirty = changedFileCount(match.status.changes)
      if (match.summary.changed !== statusDirty) {
        syncs.push({
          targetPath: match.status.projectPath,
          sig: `${match.summary.changed}:${match.status.updatedAt}`,
        })
      }
    }
    return syncs
  }, [grouping.groups, groupStatusMatches])
  useEffect(() => {
    for (const item of divergedSummarySync) {
      if (syncedSummaryRef.current[item.targetPath] === item.sig) continue
      syncedSummaryRef.current[item.targetPath] = item.sig
      refreshGitProject(item.targetPath)
    }
  }, [divergedSummarySync])
  const repoChangeTargets = useMemo(() => {
    const targets: { key: string; projectPath: string }[] = []
    for (const group of grouping.groups) {
      const status = groupStatusMatches[group.key]?.status
      if (status?.repo) targets.push({ key: group.key, projectPath: status.projectPath })
    }
    return targets
  }, [grouping.groups, groupStatusMatches])
  const repoChangesByGroup = useRepoChangesMap(repoChangeTargets)
  const groupLiveStates = useMemo(() => {
    const out: Record<string, TurnChangeGroupGitLiveState> = {}
    for (const group of grouping.groups) {
      const match = groupStatusMatches[group.key]
      if (!match) continue
      const loadedChanges = repoChangesByGroup[group.key]
      out[group.key] = {
        status: match.status,
        changes: loadedChanges?.data ?? null,
        changesError: loadedChanges?.error !== null && loadedChanges?.error !== undefined,
        summary: match.summary,
      }
    }
    return out
  }, [grouping.groups, groupStatusMatches, repoChangesByGroup])
  const groupDirtyStates = useMemo(() => {
    const out: Record<string, TurnChangeGroupDirtyState> = {}
    for (const group of grouping.groups) {
      if (!group.git || group.gitRoot === null) continue
      out[group.key] = evaluateTurnChangeGroupDirtyState(group, groupLiveStates[group.key])
    }
    return out
  }, [grouping.groups, groupLiveStates])
  const undoCardState = useMemo(
    () => resolveTurnUndoCardState(grouping.groups, groupDirtyStates),
    [grouping.groups, groupDirtyStates],
  )
  const orderedPaths = useMemo(() => ordered.map((change) => change.path), [ordered])
  const undone = undoneLocally || undoneFromEntries
  const busy =
    sessionStatus === 'running' ||
    sessionStatus === 'awaiting_permission' ||
    sessionStatus === 'starting'
  if (changes.length === 0) return null
  const showUndo = !botWork && undoCardState.visibility !== 'hidden'
  const undoPartiallyCommitted = undoCardState.visibility === 'disabled'
  const undoDisabled = busy || undone || undoPartiallyCommitted
  const undoLabel = undone ? t('changes.undone') : t('changes.undo')
  const undoTitle = undone
    ? t('changes.alreadyUndone')
    : undoPartiallyCommitted
      ? t('changes.undoPartiallyCommitted')
      : busy
        ? t('changes.undoBusy')
        : t('changes.undo')

  const deletedOf = (change: TurnChange, repoRoot: string | null = root): boolean =>
    isChangeDeleted({
      changeDeleted: change.deleted,
      path: change.path,
      projectPath,
      repoRoot,
      gitDeleted,
    })

  const page = (change: TurnChange): (() => void) | null => {
    if (deletedOf(change)) return null
    const file = previewable ? relativeToRoot(change.path, projectPath) : null
    return file === null || !isHtmlFile(file) ? null : () => void previewHtml(sessionId, file)
  }
  // Every row keeps the room of a Preview button when one has it, so the counts stay in a column.
  const pages = ordered.some((change) => page(change) !== null)

  const cardToggleLabel = cardOpen ? t('changes.collapseCard') : t('changes.expandCard')

  const setRowOpen = (rowKey: string, nextOpen: boolean): void => {
    setOpenRows((prev) => (prev[rowKey] === nextOpen ? prev : { ...prev, [rowKey]: nextOpen }))
  }

  const runPrimaryAction = (action: TurnChangePrimaryAction): void => {
    if (action.kind === 'recorded-diff') {
      setCardOpen(true)
      if (grouping.grouped) {
        setCollapsedGroups((prev) =>
          prev[action.groupKey] ? { ...prev, [action.groupKey]: false } : prev,
        )
      }
      const targetGroup = grouping.groups.find((group) => group.key === action.groupKey)
      const firstItem = targetGroup?.items[0]
      if (firstItem) {
        const rowKey = `${action.groupKey}\0${firstItem.change.path}`
        setRowOpen(rowKey, true)
      }
      return
    }
    if (action.kind === 'diff') {
      openDiff(
        projectPath,
        {
          path: action.path,
          oldPath: null,
          ref: null,
          projectFile: action.projectFile,
          ...(action.repoPath ? { repoPath: action.repoPath } : {}),
        },
        { preview: true },
      )
      return
    }
    openFile(projectPath, action.path, null, {
      preview: true,
      ...(action.root ? { root: action.root } : {}),
    })
  }

  const runCommitAction = (action: TurnChangeCommitAction, commitAction: CommitAction): void => {
    openGitPane(projectPath, {
      tab: 'changes',
      ...(action.repoRoot ? { repoRoot: action.repoRoot } : {}),
      commit: { only: action.only, action: commitAction },
      panel: sessionId,
    })
  }

  const dialog = !botWork && (showUndo || undoOpen) && (
    <PartBoundary>
      <TurnUndoDialog
        open={undoOpen}
        onOpenChange={setUndoOpen}
        sessionId={sessionId}
        projectPath={projectPath}
        toolIds={toolIds}
        onApplied={() => setUndoneLocally(true)}
      />
    </PartBoundary>
  )
  // What a theme's card has in either layout.
  const drawn = {
    files: changes.length,
    totals,
    undone,
    open: cardOpen,
    onToggle: () => setCardOpen((open) => !open),
    undo: showUndo
      ? {
          label: undoLabel,
          tip: undoTitle,
          disabled: undoDisabled,
          onPress: () => setUndoOpen(true),
        }
      : null,
    listRef: glideFiles,
    dialog,
    className,
  }

  if (grouping.grouped) {
    const groups = (
      <div className="ks-changes__groups">
        {grouping.groups.map((group) => {
          const groupOpen = expandedGroups[group.key] === true
          const groupCollapsed = collapsedGroups[group.key] === true
          const actions = resolveTurnChangeGroupActions({
            group,
            projectPath,
            projectGitRoot: root,
            canCommitRepo,
            isDeleted: deletedOf,
            grouped: true,
            gitLiveState: groupLiveStates[group.key],
          })
          const statusPath = groupStatusMatches[group.key]?.status?.projectPath ?? null
          return (
            <ChangeGroupSection
              key={group.key}
              group={group}
              sessionId={sessionId}
              projectPath={projectPath}
              settled={settled}
              pages={pages}
              groupOpen={groupOpen}
              groupCollapsed={groupCollapsed}
              onToggleAllShown={() =>
                setExpandedGroups((prev) => ({ ...prev, [group.key]: !groupOpen }))
              }
              onToggleCollapsed={() =>
                setCollapsedGroups((prev) => ({ ...prev, [group.key]: !groupCollapsed }))
              }
              openRows={openRows}
              onRowOpenChange={setRowOpen}
              primaryAction={actions.primary}
              commitAction={actions.commit}
              commitStatusPath={statusPath}
              onPrimaryAction={runPrimaryAction}
              onCommitAction={runCommitAction}
              deletedOf={deletedOf}
              page={page}
            />
          )
        })}
      </div>
    )
    const own = (
      <section
        aria-label={t('changes.label')}
        data-changes-grouped=""
        data-changes-collapsed={cardOpen ? undefined : ''}
        ref={glideFiles}
        className={cn('ks-changes ks-changes--grouped', className)}
      >
        <div className="ks-changes__head">
          <button
            type="button"
            className="ks-changes__toggle focus-ring"
            aria-expanded={cardOpen}
            aria-label={cardToggleLabel}
            title={cardToggleLabel}
            data-changes-toggle=""
            onClick={() => setCardOpen((open) => !open)}
          >
            <span
              className={cn('ks-changes__chevron', !cardOpen && 'ks-changes__chevron--closed')}
              aria-hidden="true"
            >
              <Icon icon={ArrowDown01Icon} size={14} />
            </span>
            <b>{t('changes.files', { count: changes.length })}</b>
            {grouping.repositoryCount > 0 && (
              <span className="ks-changes__repos">
                · {t('changes.repositories', { count: grouping.repositoryCount })}
              </span>
            )}
            {totals && <LineCounts insertions={totals.insertions} deletions={totals.deletions} />}
            {undone && <span className="ks-changes__undone">{t('changes.undone')}</span>}
          </button>
          {showUndo && (
            <span className="ks-changes__actions">
              <Button
                variant="outline"
                className="ks-btn"
                disabled={undoDisabled}
                aria-label={undoLabel}
                title={undoTitle}
                data-changes-undo=""
                onClick={() => setUndoOpen(true)}
              >
                <Icon icon={Undo02Icon} size={14} />
                <span className="ks-btn__label">{undoLabel}</span>
              </Button>
            </span>
          )}
        </div>

        <Collapsible open={cardOpen}>
          <CollapsibleContent className={PANEL} keepMounted={false} data-changes-body="">
            {groups}
          </CollapsibleContent>
        </Collapsible>

        {dialog}
      </section>
    )
    if (!themed) return own
    return (
      <ThemedChanges
        {...drawn}
        of={themed}
        repositories={grouping.repositoryCount}
        list={groups}
        fallback={own}
      />
    )
  }

  const singleGroup = grouping.groups[0]!
  const singleActions = resolveTurnChangeGroupActions({
    group: singleGroup,
    projectPath,
    projectGitRoot: root,
    canCommitRepo,
    isDeleted: deletedOf,
    grouped: false,
    gitLiveState: groupLiveStates[singleGroup.key],
  })
  const hidden = ordered.length - SHOWN
  const primaryAction = singleActions.primary
  const commitAction = singleActions.commit
  const singleCommitRepo =
    groupStatusMatches[singleGroup.key]?.status?.projectPath ??
    commitAction?.repoRoot ??
    projectPath
  const list = (
    <div className="ks-changes__list">
      {(allShown ? ordered : ordered.slice(0, SHOWN)).map((change) => {
        const rowKey = `${singleGroup.key}\0${change.path}`
        return (
          <ChangeRow
            key={change.path}
            sessionId={sessionId}
            change={change}
            projectPath={projectPath}
            panelProjectPath={projectPath}
            groupRoot={singleGroup.repoRoot}
            contextPaths={orderedPaths}
            local={local}
            deleted={deletedOf(change, singleGroup.gitRoot)}
            counting={!settled}
            open={openRows[rowKey] === true}
            onOpenChange={(nextOpen) => setRowOpen(rowKey, nextOpen)}
            onPage={page(change)}
            pages={pages}
          />
        )
      })}
      {hidden > 0 && (
        <button
          type="button"
          className={cn('ks-file ks-changes__more focus-ring', !settled && 'invisible')}
          aria-expanded={allShown}
          onClick={() => setAllShown(!allShown)}
        >
          <Icon icon={ArrowDown01Icon} size={16} />
          {allShown ? t('changes.fewer') : t('changes.more', { count: hidden })}
        </button>
      )}
    </div>
  )

  const own = (
    <section
      aria-label={t('changes.label')}
      data-changes-collapsed={cardOpen ? undefined : ''}
      ref={glideFiles}
      className={cn('ks-changes', className)}
    >
      {/* In a narrow column the buttons keep only their icons. */}
      <div className="ks-changes__head">
        <button
          type="button"
          className="ks-changes__toggle focus-ring"
          aria-expanded={cardOpen}
          aria-label={cardToggleLabel}
          title={cardToggleLabel}
          data-changes-toggle=""
          onClick={() => setCardOpen((open) => !open)}
        >
          <span
            className={cn('ks-changes__chevron', !cardOpen && 'ks-changes__chevron--closed')}
            aria-hidden="true"
          >
            <Icon icon={ArrowDown01Icon} size={14} />
          </span>
          <b>{t('changes.files', { count: changes.length })}</b>
          {totals && <LineCounts insertions={totals.insertions} deletions={totals.deletions} />}
          {undone && <span className="ks-changes__undone">{t('changes.undone')}</span>}
        </button>
        <span className="ks-changes__actions">
          {showUndo && (
            <Button
              variant="outline"
              className="ks-btn"
              disabled={undoDisabled}
              aria-label={undoLabel}
              title={undoTitle}
              data-changes-undo=""
              onClick={() => setUndoOpen(true)}
            >
              <Icon icon={Undo02Icon} size={14} />
              <span className="ks-btn__label">{undoLabel}</span>
            </Button>
          )}
          {primaryAction && (
            <Button
              variant="outline"
              className="ks-btn"
              aria-label={
                primaryAction.kind === 'open-file' ? t('changes.openInFiles') : t('changes.review')
              }
              title={
                primaryAction.kind === 'open-file' ? t('changes.openInFiles') : t('changes.review')
              }
              data-opens={partOfAction(primaryAction)}
              onClick={() => runPrimaryAction(primaryAction)}
            >
              <Icon icon={primaryAction.kind === 'open-file' ? File01Icon : ViewIcon} size={14} />
              <span className="ks-btn__label">
                {primaryAction.kind === 'open-file'
                  ? t('changes.openInFiles')
                  : t('changes.review')}
              </span>
            </Button>
          )}
          {commitAction && (
            <CardCommitButton
              repoPath={singleCommitRepo}
              action={commitAction}
              onCommit={runCommitAction}
            />
          )}
        </span>
      </div>
      <Collapsible open={cardOpen}>
        <CollapsibleContent className={PANEL} keepMounted={false} data-changes-body="">
          {list}
        </CollapsibleContent>
      </Collapsible>
      {dialog}
    </section>
  )
  if (!themed) return own
  const reviewLabel = t(
    primaryAction?.kind === 'open-file' ? 'changes.openInFiles' : 'changes.review',
  )
  return (
    <ThemedSingleChanges
      drawn={drawn}
      of={themed}
      review={
        primaryAction && {
          label: reviewLabel,
          onPress: () => runPrimaryAction(primaryAction),
          more: { 'data-opens': partOfAction(primaryAction) },
        }
      }
      commitRepoPath={singleCommitRepo}
      commitAction={commitAction}
      onCommit={runCommitAction}
      list={list}
      fallback={own}
    />
  )
}, sameChangesCardProps)

/** What an action needs the code of; a recorded change opens in the card itself. */
function partOfAction({ kind }: TurnChangePrimaryAction): PartName | undefined {
  if (kind === 'recorded-diff') return undefined
  return kind === 'diff' ? 'pane:diff' : 'pane:files'
}

function ThemedSingleChanges({
  drawn,
  of,
  review,
  commitRepoPath,
  commitAction,
  onCommit,
  list,
  fallback,
}: {
  drawn: Omit<Parameters<typeof ThemedChanges>[0], 'of' | 'review' | 'commit' | 'list' | 'fallback'>
  of: Parameters<typeof ThemedChanges>[0]['of']
  review: Parameters<typeof ThemedChanges>[0]['review']
  commitRepoPath: string
  commitAction: TurnChangeCommitAction | null
  onCommit: (action: TurnChangeCommitAction, commitAction: CommitAction) => void
  list: Parameters<typeof ThemedChanges>[0]['list']
  fallback: Parameters<typeof ThemedChanges>[0]['fallback']
}) {
  const { t } = useTranslation('git')
  const status = useGitStore((s) => s.status[commitRepoPath] ?? null)
  const pr = useGitStore((s) => s.currentPr[commitRepoPath] ?? null)
  const hostId = hostOfPath(commitRepoPath)
  const gh = useGitStore((s) => ghStateOf(s, hostId))
  const glab = useGitStore((s) => glabStateOf(s, hostId, status?.remote?.gitlab))
  const remembered = useCommitAction(commitRepoPath)
  const plan = useMemo(
    () => planCommitActions({ status, pr, gh, glab, remembered }),
    [status, pr, gh, glab, remembered],
  )
  return (
    <ThemedChanges
      {...drawn}
      of={of}
      review={review}
      commit={
        commitAction && {
          label: commitActionLabel(plan.active, plan.prKind, t, true),
          onPress: () => onCommit(commitAction, plan.active),
          more: { 'data-opens': 'pane:git' },
        }
      }
      list={list}
      fallback={fallback}
    />
  )
}

function CardCommitButton({
  repoPath,
  action,
  inRow = false,
  ariaLabel,
  onCommit,
}: {
  repoPath: string
  action: TurnChangeCommitAction
  inRow?: boolean
  ariaLabel?: string
  onCommit: (action: TurnChangeCommitAction, commitAction: CommitAction) => void
}) {
  const status = useGitStore((s) => s.status[repoPath] ?? null)
  const pr = useGitStore((s) => s.currentPr[repoPath] ?? null)
  const hostId = hostOfPath(repoPath)
  const gh = useGitStore((s) => ghStateOf(s, hostId))
  const glab = useGitStore((s) => glabStateOf(s, hostId, status?.remote?.gitlab))

  useEffect(() => {
    if (!status) refreshGitProject(repoPath)
  }, [repoPath, status])

  return (
    <CommitSplitButton
      projectPath={repoPath}
      status={status}
      pr={pr}
      gh={gh}
      glab={glab}
      variant="open"
      primary
      inRow={inRow}
      ariaLabel={ariaLabel}
      onMenuOpen={() => {
        if (!status) refreshGitProject(repoPath)
      }}
      onAction={(chosen) => onCommit(action, chosen)}
      onSelect={(chosen) => onCommit(action, chosen)}
    />
  )
}

function ChangeGroupSection({
  group,
  sessionId,
  projectPath,
  settled,
  pages,
  groupOpen,
  groupCollapsed,
  onToggleAllShown,
  onToggleCollapsed,
  openRows,
  onRowOpenChange,
  primaryAction,
  commitAction,
  commitStatusPath,
  onPrimaryAction,
  onCommitAction,
  deletedOf,
  page,
}: {
  group: TurnChangeRepoGroup
  sessionId: string
  projectPath: string
  settled: boolean
  pages: boolean
  groupOpen: boolean
  groupCollapsed: boolean
  onToggleAllShown: () => void
  onToggleCollapsed: () => void
  openRows: Readonly<Record<string, boolean>>
  onRowOpenChange: (rowKey: string, nextOpen: boolean) => void
  primaryAction: TurnChangePrimaryAction | null
  commitAction: TurnChangeCommitAction | null
  commitStatusPath: string | null
  onPrimaryAction: (action: TurnChangePrimaryAction) => void
  onCommitAction: (action: TurnChangeCommitAction, commitAction: CommitAction) => void
  deletedOf: (change: TurnChange, repoRoot: string | null) => boolean
  page: (change: TurnChange) => (() => void) | null
}) {
  const { t } = useTranslation('session')
  const groupDiffs = useMemo(() => group.items.flatMap((item) => item.change.diffs), [group.items])
  const groupPaths = useMemo(() => group.items.map((item) => item.change.path), [group.items])
  const groupTotals = useDiffStats(groupDiffs)
  const visible: GroupedTurnChange[] = groupOpen ? group.items : group.items.slice(0, SHOWN)
  const hiddenInGroup = group.items.length - SHOWN
  const rowProjectPath = group.repoRoot ?? projectPath
  const groupTitle = group.name ?? t('changes.otherGroup')
  const repoKey = group.name ?? 'other'
  const groupToggleLabel = groupCollapsed
    ? t('changes.expandGroup', { name: groupTitle })
    : t('changes.collapseGroup', { name: groupTitle })

  return (
    <div
      className="ks-changes__group"
      data-changes-repo={repoKey}
      data-changes-group-collapsed={groupCollapsed ? '' : undefined}
    >
      <div className="ks-changes__repo-head">
        <button
          type="button"
          className="ks-changes__repo-toggle focus-ring"
          aria-expanded={!groupCollapsed}
          aria-label={groupToggleLabel}
          title={groupToggleLabel}
          data-changes-repo-toggle={repoKey}
          onClick={onToggleCollapsed}
        >
          <span
            className={cn(
              'ks-changes__chevron ks-changes__chevron--repo',
              groupCollapsed && 'ks-changes__chevron--closed',
            )}
            aria-hidden="true"
          >
            <Icon icon={ArrowDown01Icon} size={13} />
          </span>
          <Glyph
            icon={group.git ? Book02Icon : Folder01Icon}
            size={13}
            className="shrink-0 text-tertiary"
          />
          <span className="ks-changes__repo-name" title={groupTitle}>
            {groupTitle}
          </span>
          {group.branch && (
            <span className="ks-changes__repo-branch font-mono" title={group.branch}>
              {group.branch}
            </span>
          )}
          {groupCollapsed && (
            <span className="ks-changes__repo-summary" data-changes-repo-summary="">
              <span className="ks-changes__repo-count">
                · {t('changes.groupFiles', { count: group.items.length })}
              </span>
              {groupTotals && (
                <LineCounts insertions={groupTotals.insertions} deletions={groupTotals.deletions} />
              )}
            </span>
          )}
        </button>
        <span className="ks-changes__repo-actions">
          {primaryAction && (
            <Button
              variant="outline"
              className="ks-btn ks-btn--repo"
              aria-label={
                primaryAction.kind === 'open-file'
                  ? t('changes.openGroupInFiles', { name: groupTitle })
                  : t('changes.reviewRepo', { repo: groupTitle })
              }
              title={
                primaryAction.kind === 'open-file' ? t('changes.openInFiles') : t('changes.review')
              }
              data-opens={partOfAction(primaryAction)}
              onClick={() => onPrimaryAction(primaryAction)}
            >
              <Icon icon={primaryAction.kind === 'open-file' ? File01Icon : ViewIcon} size={13} />
              <span>
                {primaryAction.kind === 'open-file'
                  ? t('changes.openInFilesShort')
                  : t('changes.review')}
              </span>
            </Button>
          )}
          {commitAction && (
            <CardCommitButton
              repoPath={commitStatusPath ?? commitAction.repoRoot ?? rowProjectPath}
              action={commitAction}
              inRow
              ariaLabel={t('changes.commitRepo', { repo: groupTitle })}
              onCommit={onCommitAction}
            />
          )}
        </span>
      </div>

      <Collapsible open={!groupCollapsed}>
        <CollapsibleContent className={PANEL} keepMounted={false} data-changes-repo-body={repoKey}>
          <div className="ks-changes__group-body">
            {visible.map((item) => {
              const rowKey = `${group.key}\0${item.change.path}`
              return (
                <ChangeRow
                  key={item.change.path}
                  sessionId={sessionId}
                  change={item.change}
                  projectPath={rowProjectPath}
                  panelProjectPath={projectPath}
                  groupRoot={group.repoRoot}
                  contextPaths={groupPaths}
                  displayPath={item.displayPath}
                  local={isLocalProject(rowProjectPath)}
                  deleted={deletedOf(item.change, group.gitRoot)}
                  counting={!settled}
                  open={openRows[rowKey] === true}
                  onOpenChange={(nextOpen) => onRowOpenChange(rowKey, nextOpen)}
                  onPage={page(item.change)}
                  pages={pages}
                />
              )
            })}

            {hiddenInGroup > 0 && (
              <button
                type="button"
                className={cn('ks-file ks-changes__more focus-ring', !settled && 'invisible')}
                aria-expanded={groupOpen}
                onClick={onToggleAllShown}
              >
                <Icon icon={ArrowDown01Icon} size={16} />
                {groupOpen ? t('changes.fewer') : t('changes.more', { count: hiddenInGroup })}
              </button>
            )}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </div>
  )
}

/**
 * A changed file; a left click unfolds its diffs under it and a right click offers file actions
 * (open in Files, open in an external editor, reveal in the file manager, and copy path). An HTML
 * file's page has a Preview at its end, whose room the other rows keep while `pages`.
 */
function ChangeRow({
  sessionId,
  change,
  projectPath,
  panelProjectPath,
  groupRoot,
  contextPaths,
  displayPath,
  local,
  deleted,
  counting,
  open,
  onOpenChange,
  onPage,
  pages,
}: {
  sessionId: string
  change: TurnChange
  projectPath: string
  panelProjectPath: string
  groupRoot: string | null
  contextPaths?: readonly string[]
  displayPath?: string
  local: boolean
  deleted: boolean
  counting: boolean
  open: boolean
  onOpenChange: (nextOpen: boolean) => void
  onPage: (() => void) | null
  pages: boolean
}) {
  const { t } = useTranslation(['files', 'common'])
  const [loadError, setLoadError] = useState<{ attempt: number; message: string } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const needsFull = change.diffs.some((diff) => diff.type === 'digest')
  useEffect(() => {
    if (!open || !needsFull) return
    let active = true
    void Promise.all(change.entryIds.map((id) => loadFullEntry(sessionId, id))).catch(
      (error: unknown) => {
        if (active) setLoadError({ attempt, message: errorMessage(error) })
      },
    )
    return () => {
      active = false
    }
  }, [open, needsFull, sessionId, change.entryIds, attempt])
  const activeError = loadError?.attempt === attempt ? loadError.message : null
  const stats = useDiffStats(change.diffs)
  const shown = displayPath ?? relativePath(change.path, projectPath)
  const cut = shown.lastIndexOf('/') + 1
  const wslDistro = useLocalWslDistroForPath(projectPath)
  const menu = useMemo(
    () => changeRowMenuModel({ projectPath, path: change.path, local, wslDistro, deleted }),
    [projectPath, change.path, local, wslDistro, deleted],
  )
  const fileOpenTarget = useMemo(
    () => (deleted ? null : resolveFileOpenTarget(change.path, panelProjectPath, groupRoot)),
    [deleted, change.path, panelProjectPath, groupRoot],
  )
  const trigger = (
    <CollapsibleTrigger
      className={cn('ks-file focus-ring', counting && !pages && 'invisible')}
      title={shown}
    >
      <FileTypeIcon
        path={change.path}
        projectPath={projectPath}
        contextPaths={contextPaths}
        className="size-4"
      />
      <span className="ks-file__name">
        <span className="ks-file__dir">{shown.slice(0, cut)}</span>
        {shown.slice(cut)}
      </span>
      {stats && <LineCounts insertions={stats.insertions} deletions={stats.deletions} columns />}
    </CollapsibleTrigger>
  )
  const row = pages ? (
    <div className={cn('ks-file-row', counting && 'invisible')}>
      {trigger}
      {onPage ? (
        <button
          type="button"
          className="ks-page-btn focus-ring"
          title={t('files:htmlPreview.inKettu')}
          data-opens="pane:browser"
          onClick={onPage}
        >
          <Icon icon={BrowserIcon} size={13} />
          {t('files:htmlPreview.preview')}
        </button>
      ) : (
        <span aria-hidden className="ks-page-btn invisible">
          <Icon icon={BrowserIcon} size={13} />
          {t('files:htmlPreview.preview')}
        </span>
      )}
    </div>
  ) : (
    trigger
  )
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <ContextMenu>
        <ContextMenuTrigger render={row} />
        <ChangeRowMenu
          panelProjectPath={panelProjectPath}
          menu={menu}
          fileOpenTarget={fileOpenTarget}
        />
      </ContextMenu>
      <CollapsibleContent className={PANEL} keepMounted={false}>
        <div
          className="flex flex-col gap-2 px-1.5 pt-1 pb-2"
          data-holds-steps={JSON.stringify(change.entryIds)}
        >
          {needsFull ? (
            activeError ? (
              <div className="flex items-center gap-2 px-2 py-1 text-xs text-muted-foreground">
                <span className="min-w-0 truncate" title={activeError}>
                  {activeError}
                </span>
                <Button size="xs" variant="outline" onClick={() => setAttempt((n) => n + 1)}>
                  {t('common:actions.retry')}
                </Button>
              </div>
            ) : (
              <div className="flex items-center justify-center py-3">
                <Spinner className="size-4 text-muted-foreground" />
              </div>
            )
          ) : (
            change.diffs.map((diff, index) =>
              diff.type === 'diff' ? (
                <DiffBlock key={index} diff={diff} projectPath={projectPath} />
              ) : null,
            )
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

function ChangeRowMenu({
  panelProjectPath,
  menu,
  fileOpenTarget,
}: {
  panelProjectPath: string
  menu: ChangeRowMenuModel
  fileOpenTarget: TurnChangeOpenFileAction | null
}) {
  const { t } = useTranslation(['session', 'files'])
  const hasOpenActions = fileOpenTarget !== null || menu.localTarget !== null
  return (
    <ContextMenuContent className="min-w-56">
      {fileOpenTarget !== null && (
        <ContextMenuItem
          data-opens="pane:files"
          onClick={() =>
            openFile(panelProjectPath, fileOpenTarget.path, null, {
              preview: true,
              ...(fileOpenTarget.root ? { root: fileOpenTarget.root } : {}),
            })
          }
        >
          <MenuGlyph icon={File01Icon} />
          {t('session:changes.openInFiles')}
        </ContextMenuItem>
      )}
      {menu.localTarget !== null && (
        <>
          <ContextMenuItem onClick={() => openFileInDefaultApp(menu.localTarget!)}>
            <MenuGlyph icon={LinkSquare02Icon} />
            {t('files:preview.openWithDefault')}
          </ContextMenuItem>
          <OpenInEditorMenu path={menu.localTarget} />
          <ContextMenuItem onClick={() => showFileInManager(menu.localTarget!)}>
            <MenuGlyph icon={FolderOpenIcon} />
            {t('files:preview.showIn', { name: fileManagerName() })}
          </ContextMenuItem>
        </>
      )}
      {hasOpenActions && <ContextMenuSeparator />}
      <ContextMenuItem onClick={() => copyFilePathText(menu.copyPath)}>
        <MenuGlyph icon={Link01Icon} />
        {t('files:tree.copyPath')}
      </ContextMenuItem>
      {menu.copyRelativePath !== null && (
        <ContextMenuItem onClick={() => copyFilePathText(menu.copyRelativePath!)}>
          <MenuGlyph icon={Link01Icon} />
          {t('files:tree.copyRelativePath')}
        </ContextMenuItem>
      )}
    </ContextMenuContent>
  )
}
