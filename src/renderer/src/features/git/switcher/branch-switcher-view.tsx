import '@renderer/styles/git.css'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type RefObject,
} from 'react'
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
  type BranchFromCommit,
} from './switcher-subviews'

export type { BranchFromCommit } from './switcher-subviews'

/** Initial step when opening `BranchSwitcherPanel` or `BranchSwitcherPopover`. */
export type BranchSwitcherInitialMode =
  | { kind: 'list' }
  | {
      kind: 'create'
      initialName?: string
      /** Cuts the new branch from this commit instead of HEAD. */
      fromCommit?: BranchFromCommit
      /** Back/Escape closes the popover directly instead of stepping back to the branch list. */
      standalone?: boolean
    }

type SwitcherStep =
  | { kind: 'list' }
  | {
      kind: 'create'
      initialName: string
      fromCommit?: BranchFromCommit
      standalone?: boolean
    }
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
      returnToCreate?: { fromCommit?: BranchFromCommit; standalone?: boolean }
    }

function initialStepOf(mode?: BranchSwitcherInitialMode): SwitcherStep {
  if (mode?.kind === 'create') {
    return {
      kind: 'create',
      initialName: mode.initialName ?? '',
      ...(mode.fromCommit ? { fromCommit: mode.fromCommit } : {}),
      ...(mode.standalone ? { standalone: true } : {}),
    }
  }
  return { kind: 'list' }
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
  initialMode,
  onClose,
  stepBackRef,
}: {
  status: GitStatus
  open: boolean
  /** True when mounted inside an outer popover surface so width follows the host container. */
  embedded?: boolean
  /** Optional initial step (e.g. open directly on New branch from detached HEAD or a commit). */
  initialMode?: BranchSwitcherInitialMode
  onClose: () => void
  /**
   * Populated with a function that steps back one subview (returning true when handled, false on
   * the root list) so an outer popover can intercept Escape cleanly.
   */
  stepBackRef?: RefObject<(() => boolean) | null>
}) {
  const { t } = useTranslation(['git', 'common'])
  const { projectPath } = status
  const { data: list, error: loadError, key: repoKey } = useBranches(projectPath, open)
  const loading = list === null && loadError === null
  const hostId = hostOfPath(projectPath)
  const hostSupportsExistingWorktree = useHostSupportsExistingWorktree(hostId)
  const currentBranch = status.head.detached ? null : status.head.branch
  const hasChanges = status.changes.staged + status.changes.unstaged + status.changes.untracked > 0
  const unborn = status.head.oid === null

  const [query, setQuery] = useState('')
  const [step, setStep] = useState<SwitcherStep>(() => initialStepOf(initialMode))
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
      ? initialStepOf(initialMode)
      : step

  const goBackToList = useCallback(() => {
    setError(null)
    setStep({ kind: 'list' })
    setFocusToken((n) => n + 1)
  }, [])

  const leaveOverwrite = useCallback(
    (overwriteStep: Extract<SwitcherStep, { kind: 'overwrite' }>) => {
      setError(null)
      if (overwriteStep.returnToCreate) {
        setStep({
          kind: 'create',
          initialName: overwriteStep.target.branch,
          ...(overwriteStep.returnToCreate.fromCommit
            ? { fromCommit: overwriteStep.returnToCreate.fromCommit }
            : {}),
          ...(overwriteStep.returnToCreate.standalone ? { standalone: true } : {}),
        })
        return
      }
      goBackToList()
    },
    [goBackToList],
  )

  useEffect(() => {
    if (!stepBackRef) return
    stepBackRef.current = () => {
      if (activeStep.kind === 'list') return false
      if (activeStep.kind === 'create' && activeStep.standalone) return false
      if (!busy) {
        if (activeStep.kind === 'overwrite') leaveOverwrite(activeStep)
        else goBackToList()
      }
      return true
    }
    return () => {
      stepBackRef.current = null
    }
  }, [stepBackRef, activeStep, busy, goBackToList, leaveOverwrite])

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
      options?: {
        stashFirst?: boolean
        includeUntracked?: boolean
        returnToCreate?: { fromCommit?: BranchFromCommit; standalone?: boolean }
      },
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
            ...(options?.returnToCreate ? { returnToCreate: options.returnToCreate } : {}),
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
          fromCommit={activeStep.fromCommit}
          cancelLabel={activeStep.standalone ? t('common:actions.cancel') : undefined}
          hasChanges={hasChanges}
          unborn={unborn}
          canCreateWorktree={hostSupportsExistingWorktree}
          busy={busy}
          error={error}
          onBack={activeStep.standalone ? onClose : goBackToList}
          onSubmit={({ branch, bringChanges, newWorktree }) =>
            void runSwitch(
              {
                branch,
                create: true,
                ...(activeStep.fromCommit ? { from: activeStep.fromCommit.oid } : {}),
                bringChanges,
                newWorktree,
              },
              activeStep.fromCommit || activeStep.standalone
                ? {
                    returnToCreate: {
                      ...(activeStep.fromCommit ? { fromCommit: activeStep.fromCommit } : {}),
                      ...(activeStep.standalone ? { standalone: true } : {}),
                    },
                  }
                : undefined,
            )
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
          onCancel={() => leaveOverwrite(activeStep)}
          onStashAndSwitch={() =>
            void runSwitch(activeStep.target, {
              stashFirst: true,
              includeUntracked: activeStep.hasUntracked,
              ...(activeStep.returnToCreate ? { returnToCreate: activeStep.returnToCreate } : {}),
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
  initialMode,
  side = 'bottom',
  align = 'start',
  sideOffset = 6,
  onOpenChange,
}: {
  status: GitStatus
  open: boolean
  anchor: ComponentProps<typeof PopoverContent>['anchor']
  initialMode?: BranchSwitcherInitialMode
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
            key={
              initialMode?.kind === 'create'
                ? `create:${initialMode.fromCommit?.oid ?? ''}`
                : 'list'
            }
            status={status}
            open={open}
            initialMode={initialMode}
            onClose={() => onOpenChange(false)}
            stepBackRef={stepBackRef}
          />
        )}
      </PopoverContent>
    </Popover>
  )
}
