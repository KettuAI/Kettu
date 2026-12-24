import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useTranslation } from 'react-i18next'
import {
  buildBranchSwitcherModel,
  resolveSwitcherWorktreeActions,
  type SwitcherSelectableItem,
  type SwitcherWorktreeActions,
} from '@shared/branch-switcher-model'
import type { GitStatus } from '@shared/git'
import type { SwitchOverwriteFile } from '@shared/git-switch'
import { newSession, openNewSessionInWorktree } from '@renderer/app/actions'
import { Popover, PopoverContent } from '@renderer/components/ui/popover'
import { toast } from '@renderer/components/ui/toast'
import { hostAt } from '@renderer/lib/host'
import { hostOfPath, hostPath, onHost } from '@renderer/lib/host-paths'
import { menuCollisionPadding } from '@renderer/lib/platform'
import { useHostSupportsExistingWorktree } from '@renderer/stores/hosts'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { openSession } from '@renderer/stores/view'
import { chooseWhere } from '@renderer/stores/worktree-choice'
import { currentRepoKey, useBranches } from '../use-git-data'
import { performBranchSwitch, type SwitchRequestTarget } from './switcher-actions'
import { SwitcherListView } from './switcher-list'
import {
  CreateBranchSubView,
  OverwriteConflictSubView,
  WorktreeBranchSubView,
} from './switcher-subviews'

type SwitcherStep =
  | { kind: 'list' }
  | { kind: 'create'; initialName: string }
  | {
      kind: 'worktree'
      repoKey: string
      branchName: string
      worktreePath: string
      actions: SwitcherWorktreeActions
    }
  | {
      kind: 'overwrite'
      repoKey: string
      target: SwitchRequestTarget
      files: SwitchOverwriteFile[]
      hasUntracked: boolean
    }

const hostHomeDirCache = new Map<string, string>()

/** Resolves the owning project path for a repository folder or linked worktree. */
function ownerProjectOf(projectPath: string): string | null {
  const sessions = Object.values(useSessionsStore.getState().byId)
  for (const session of sessions) {
    if (session.worktree?.path === projectPath || session.worktree?.cwd === projectPath) {
      return session.projectPath
    }
    if (session.projectPath === projectPath) return session.projectPath
  }
  const project = useProjectsStore.getState().projects.find((p) => p.path === projectPath)
  return project?.path ?? projectPath
}

/**
 * Embeddable unified branch switcher and in-place branch creation panel.
 * Can sit directly inside the Branch Popover or inside `BranchSwitcherPopover` anchored to the
 * Git pane header.
 */
export function BranchSwitcherPanel({
  status,
  open,
  embedded = false,
  onClose,
  stepBackRef,
}: {
  status: GitStatus
  open: boolean
  /** True when mounted inside an outer popover surface so width follows the host container. */
  embedded?: boolean
  onClose: () => void
  /**
   * Populated with a function that steps back one subview (returning true when handled, false on
   * the root list) so an outer popover can intercept Escape cleanly.
   */
  stepBackRef?: RefObject<(() => boolean) | null>
}) {
  const { t } = useTranslation('git')
  const { projectPath } = status
  const { data: list, error: loadError, key: repoKey } = useBranches(projectPath, open)
  const loading = list === null && loadError === null
  const hostId = hostOfPath(projectPath)
  const hostSupportsExistingWorktree = useHostSupportsExistingWorktree(hostId)
  const currentBranch = status.head.detached ? null : status.head.branch
  const hasChanges = status.changes.staged + status.changes.unstaged + status.changes.untracked > 0
  const unborn = status.head.oid === null

  const [query, setQuery] = useState('')
  const [step, setStep] = useState<SwitcherStep>({ kind: 'list' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [focusToken, setFocusToken] = useState(0)
  const hostCacheKey = hostId ?? 'local'
  const [loadedHome, setLoadedHome] = useState<{ key: string; dir: string } | null>(null)
  const homeDir =
    hostHomeDirCache.get(hostCacheKey) ?? (loadedHome?.key === hostCacheKey ? loadedHome.dir : null)

  useEffect(() => {
    if (!open || hostHomeDirCache.has(hostCacheKey)) return
    let live = true
    void hostAt(hostId, 'paths.places', undefined)
      .then((places) => {
        if (!places?.home) return
        hostHomeDirCache.set(hostCacheKey, places.home)
        if (live) setLoadedHome({ key: hostCacheKey, dir: places.home })
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [hostCacheKey, hostId, open])

  const activeStep: SwitcherStep =
    (step.kind === 'worktree' || step.kind === 'overwrite') && step.repoKey !== repoKey
      ? { kind: 'list' }
      : step

  const goBackToList = useCallback(() => {
    setError(null)
    setStep({ kind: 'list' })
    setFocusToken((n) => n + 1)
  }, [])

  useEffect(() => {
    if (!stepBackRef) return
    stepBackRef.current = () => {
      if (activeStep.kind === 'list') return false
      if (!busy) goBackToList()
      return true
    }
    return () => {
      stepBackRef.current = null
    }
  }, [stepBackRef, activeStep.kind, busy, goBackToList])

  const model = useMemo(
    () =>
      buildBranchSwitcherModel({
        branches: list?.branches ?? [],
        remoteBranches: list?.remoteBranches ?? [],
        remotes: list?.remotes ?? [],
        currentBranch,
        defaultBranch: status.defaultBranch,
        query,
      }),
    [list, currentBranch, status.defaultBranch, query],
  )

  const openWorktreeSubView = useCallback(
    (branchName: string, rawWorktreePath: string) => {
      const qualifiedWorktreeFolder =
        hostOfPath(rawWorktreePath) === null ? onHost(hostId, rawWorktreePath) : rawWorktreePath
      const actions = resolveSwitcherWorktreeActions({
        branchName,
        qualifiedWorktreeFolder,
        ownerProjectPath: ownerProjectOf(projectPath),
        sessions: Object.values(useSessionsStore.getState().byId),
        hostSupportsExistingWorktree,
      })
      setError(null)
      setStep({
        kind: 'worktree',
        repoKey,
        branchName,
        worktreePath: hostPath(rawWorktreePath),
        actions,
      })
    },
    [hostId, hostSupportsExistingWorktree, projectPath, repoKey],
  )

  const runSwitch = useCallback(
    async (
      target: SwitchRequestTarget,
      options?: { stashFirst?: boolean; includeUntracked?: boolean },
    ) => {
      if (busy || currentRepoKey(projectPath) !== repoKey) return
      setBusy(true)
      setError(null)
      const outcome = await performBranchSwitch(status, target, options)
      setBusy(false)

      switch (outcome.kind) {
        case 'switched': {
          onClose()
          const msg = outcome.stashed
            ? t(outcome.created ? 'result.stashedAndCreated' : 'result.stashedAndSwitched', {
                branch: outcome.branch,
              })
            : t(outcome.created ? 'result.created' : 'result.switched', {
                branch: outcome.branch,
              })
          toast(msg, undefined, { tone: 'success' })
          return
        }
        case 'worktreeCreated': {
          onClose()
          const owner = ownerProjectOf(projectPath)
          if (owner) {
            const qualifiedPath =
              hostOfPath(outcome.worktreePath) === null
                ? onHost(hostId, outcome.worktreePath)
                : outcome.worktreePath
            openNewSessionInWorktree(owner, { path: qualifiedPath, branch: outcome.branch })
          }
          toast(
            t(
              outcome.stashApplyFailed
                ? 'result.worktreeStashApplyFailed'
                : 'result.worktreeCreated',
              { branch: outcome.branch },
            ),
            undefined,
            { tone: outcome.stashApplyFailed ? 'warning' : 'success' },
          )
          return
        }
        case 'overwrite':
          setStep({
            kind: 'overwrite',
            repoKey,
            target,
            files: outcome.files,
            hasUntracked: outcome.hasUntracked,
          })
          return
        case 'usedByWorktree':
          openWorktreeSubView(outcome.branch, outcome.worktree)
          return
        case 'stashedThenFailed':
          setError(
            t('switcher.stashedThenFailed', {
              branch: outcome.branch,
              detail: outcome.detail,
            }),
          )
          return
        case 'failed':
          setError(outcome.detail)
          return
      }
    },
    [busy, hostId, onClose, openWorktreeSubView, projectPath, repoKey, status, t],
  )

  const handleSelectItem = useCallback(
    (item: SwitcherSelectableItem) => {
      if (currentRepoKey(projectPath) !== repoKey) return
      if (item.kind === 'create') {
        setError(null)
        setStep({ kind: 'create', initialName: item.name ?? '' })
        return
      }
      if (item.kind === 'local') {
        if (item.current) {
          onClose()
          return
        }
        if (item.worktree) {
          openWorktreeSubView(item.name, item.worktree)
          return
        }
        void runSwitch({ branch: item.name, create: false })
        return
      }
      void runSwitch({
        branch: item.branch,
        create: false,
        remote: item.remote,
        remoteBranch: item.branch,
      })
    },
    [onClose, openWorktreeSubView, projectPath, repoKey, runSwitch],
  )

  return (
    <div className={embedded ? 'w-full' : 'w-75'}>
      {activeStep.kind === 'list' && (
        <SwitcherListView
          model={model}
          query={query}
          loading={loading}
          loadError={loadError}
          actionError={error}
          busy={busy}
          focusToken={focusToken}
          onQueryChange={(next) => {
            setQuery(next)
            setError(null)
          }}
          onSelectItem={handleSelectItem}
          onEscape={onClose}
        />
      )}

      {activeStep.kind === 'create' && (
        <CreateBranchSubView
          initialName={activeStep.initialName}
          existingBranches={model.localNames}
          hasChanges={hasChanges}
          unborn={unborn}
          canCreateWorktree={hostSupportsExistingWorktree}
          busy={busy}
          error={error}
          onBack={goBackToList}
          onSubmit={({ branch, bringChanges, newWorktree }) =>
            void runSwitch({ branch, create: true, bringChanges, newWorktree })
          }
        />
      )}

      {activeStep.kind === 'worktree' && (
        <WorktreeBranchSubView
          branchName={activeStep.branchName}
          worktreePath={activeStep.worktreePath}
          homeDir={homeDir}
          actions={activeStep.actions}
          onBack={goBackToList}
          onOpenSession={() => {
            const target = activeStep.actions.openSession
            onClose()
            if (target) openSession(target.id, target.projectPath)
          }}
          onNewSession={() => {
            const action = activeStep.actions.newSession
            onClose()
            if (!action) return
            if (action.kind === 'worktree') {
              openNewSessionInWorktree(action.target.projectPath, {
                path: action.target.worktreePath,
                branch: action.target.branch,
              })
            } else {
              chooseWhere(action.projectPath, 'local')
              newSession(action.projectPath)
            }
          }}
        />
      )}

      {activeStep.kind === 'overwrite' && (
        <OverwriteConflictSubView
          branch={activeStep.target.branch}
          files={activeStep.files}
          busy={busy}
          error={error}
          onCancel={goBackToList}
          onStashAndSwitch={() =>
            void runSwitch(activeStep.target, {
              stashFirst: true,
              includeUntracked: activeStep.hasUntracked,
            })
          }
        />
      )}
    </div>
  )
}

/**
 * Standalone popover host for `BranchSwitcherPanel`, opened from the Git pane header, branch chip
 * Alt-click, or Board Git section. Escape steps back one level before closing the popover.
 */
export function BranchSwitcherPopover({
  status,
  open,
  anchor,
  side = 'bottom',
  align = 'start',
  sideOffset = 6,
  onOpenChange,
}: {
  status: GitStatus
  open: boolean
  anchor: RefObject<HTMLElement | null>
  side?: 'top' | 'bottom' | 'left' | 'right'
  align?: 'start' | 'center' | 'end'
  sideOffset?: number
  onOpenChange: (open: boolean) => void
}) {
  const stepBackRef = useRef<(() => boolean) | null>(null)

  return (
    <Popover
      open={open}
      onOpenChange={(next, details) => {
        if (!next && details.reason === 'escape-key' && stepBackRef.current?.()) {
          details.cancel()
          return
        }
        onOpenChange(next)
      }}
    >
      <PopoverContent
        anchor={anchor}
        side={side}
        align={align}
        sideOffset={sideOffset}
        collisionPadding={menuCollisionPadding}
        className="w-75 gap-0 rounded-[11px] p-0"
      >
        {open && (
          <BranchSwitcherPanel
            status={status}
            open={open}
            onClose={() => onOpenChange(false)}
            stepBackRef={stepBackRef}
          />
        )}
      </PopoverContent>
    </Popover>
  )
}
