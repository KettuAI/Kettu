import { useEffect, useMemo, useState, type RefObject } from 'react'
import type { TFunction } from 'i18next'
import {
  Add01Icon,
  ArrowLeft01Icon,
  FolderLinksIcon,
  GitBranchIcon,
  LinkSquare02Icon,
  Search01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  resolveWorktreeBranchActions,
  type WorktreeBranchResolution,
} from '@shared/existing-worktree'
import type { BranchInfo, BranchList, GitStatus } from '@shared/git'
import { openNewSessionInWorktree } from '@renderer/app/actions'
import { Button } from '@renderer/components/ui/button'
import {
  Combobox,
  ComboboxCollection,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxSeparator,
  useComboboxFilter,
} from '@renderer/components/ui/combobox'
import { InputGroupAddon } from '@renderer/components/ui/input-group'
import { Popover, PopoverContent } from '@renderer/components/ui/popover'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { Glyph } from '@renderer/features/shell/glyph'
import { shortAgo } from '@renderer/lib/format'
import { attachGlideFill, supportsFineHover, type GlideFillOptions } from '@renderer/lib/glide-fill'
import { errorMessage, host } from '@renderer/lib/host'
import { hostOfPath, hostPath, onHost } from '@renderer/lib/host-paths'
import { menuCollisionPadding } from '@renderer/lib/platform'
import { sessionFolder } from '@renderer/lib/session-folder'
import { useNow } from '@renderer/lib/use-now'
import { openGitDialog } from '@renderer/stores/git'
import { useHostSupportsExistingWorktree } from '@renderer/stores/hosts'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { openSession } from '@renderer/stores/view'
import { runStep } from './steps'
import { isBranchName, recentBranches, sameFolder } from './switcher-model'

// The New branch item's value, which no branch name can take.
const NEW_BRANCH = '\0new-branch'

interface Group {
  value: 'session' | 'recent' | 'new'
  items: string[]
}

type Loaded = { list: BranchList; error: null } | { list: null; error: string } | null

interface PickedWorktreeBranch {
  branch: BranchInfo
  resolution: WorktreeBranchResolution
}

const WORKTREE_ACTIONS_GLIDE: GlideFillOptions = {
  resolve: (target) => {
    const row = target.closest('[data-slot^="worktree-action-"]')
    if (row) return row.matches(':disabled') ? null : row
    // The gap between the two actions belongs to the list itself; the header above does not.
    return target.matches('[data-slot="worktree-branch-actions"]') ? undefined : null
  },
  followFocus: true,
}

function attachWorktreeActionsGlide(el: HTMLDivElement | null): (() => void) | undefined {
  return el && supportsFineHover() ? attachGlideFill(el, WORKTREE_ACTIONS_GLIDE) : undefined
}

/**
 * Switches the session's branch: a search field over the branches, this session's first, the
 * rest by their last commit, and New branch from here…. A branch checked out in another worktree
 * offers opening its session or starting a new session there on supported hosts.
 */
export function BranchSwitcher({
  status,
  open,
  anchor,
  onOpenChange,
}: {
  status: GitStatus
  open: boolean
  anchor: RefObject<HTMLElement | null>
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation('git')
  const now = useNow()
  const { contains } = useComboboxFilter()
  const [loaded, setLoaded] = useState<Loaded>(null)
  const [query, setQuery] = useState('')
  const [pickedWorktree, setPickedWorktree] = useState<PickedWorktreeBranch | null>(null)
  const { projectPath } = status
  const hostId = hostOfPath(projectPath)
  const hostSupportsExistingWorktree = useHostSupportsExistingWorktree(hostId)
  const current = status.head.detached ? null : status.head.branch
  const { defaultBranch } = status

  useEffect(() => {
    if (!open) return
    let live = true
    host('git.branches', { projectPath }).then(
      (list) => live && setLoaded({ list, error: null }),
      (error: unknown) => live && setLoaded({ list: null, error: errorMessage(error) }),
    )
    return () => {
      live = false
    }
  }, [open, projectPath])

  const byName = useMemo(
    () => new Map((loaded?.list?.branches ?? []).map((b) => [b.name, b])),
    [loaded],
  )
  const groups = useMemo((): Group[] => {
    const branches = loaded?.list?.branches ?? []
    return [
      { value: 'session', items: current ? [current] : [] },
      {
        value: 'recent',
        items: recentBranches(
          branches.map((b) => b.name),
          current,
          defaultBranch,
        ),
      },
      { value: 'new', items: [NEW_BRANCH] },
    ]
  }, [loaded, current, defaultBranch])

  const typed = query.trim()
  const creates = typed !== '' && !byName.has(typed) && isBranchName(typed)

  const closeAll = () => {
    setQuery('')
    setPickedWorktree(null)
    onOpenChange(false)
  }

  const choose = (value: string | null): void => {
    if (!value) return
    if (value === NEW_BRANCH) {
      closeAll()
      if (creates) void runStep(projectPath, { kind: 'switch', branch: typed, create: true })
      else openGitDialog(projectPath, { kind: 'newBranch' })
      return
    }
    if (value === current) {
      closeAll()
      return
    }
    const branch = byName.get(value)
    if (branch?.worktree) {
      const resolution = resolveWorktreeBranchActions({
        branchName: branch.name,
        qualifiedWorktreeFolder: onHost(hostId, branch.worktree),
        sessions: Object.values(useSessionsStore.getState().byId),
        hostSupportsExistingWorktree,
      })
      if (resolution.mode === 'actions') {
        setPickedWorktree({ branch, resolution })
        return
      }
      closeAll()
      openWorktree(branch, projectPath, t)
      return
    }
    closeAll()
    void runStep(projectPath, { kind: 'switch', branch: value, create: false })
  }

  const side = (name: string): string | null => {
    if (name === current) {
      const ahead = status.upstream?.ahead ?? 0
      return ahead > 0 ? `↑${ahead}` : null
    }
    const branch = byName.get(name)
    if (!branch) return null
    if (branch.worktree) return t('switcher.inWorktree')
    if (branch.name === status.defaultBranch) return t('switcher.default')
    return branch.committedAt ? shortAgo(branch.committedAt, now) : null
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next, details) => {
        if (!next && details.reason === 'escape-key' && pickedWorktree !== null) {
          details.cancel()
          setPickedWorktree(null)
          return
        }
        onOpenChange(next)
        if (!next) {
          setQuery('')
          setPickedWorktree(null)
        }
      }}
    >
      <PopoverContent
        anchor={anchor}
        side="bottom"
        align="start"
        // Clears the top bar's edge by 6px, as the branch popover does.
        sideOffset={17}
        collisionPadding={menuCollisionPadding}
        className="w-75 gap-0 p-1.25"
      >
        {pickedWorktree ? (
          <WorktreeBranchActions
            picked={pickedWorktree}
            onBack={() => setPickedWorktree(null)}
            onOpenSession={() => {
              const target = pickedWorktree.resolution.openSession
              closeAll()
              if (target) openSession(target.id, target.projectPath)
            }}
            onNewSession={() => {
              const target = pickedWorktree.resolution.newSessionTarget
              closeAll()
              if (target) {
                openNewSessionInWorktree(target.projectPath, {
                  path: target.worktreePath,
                  branch: target.branch,
                })
              }
            }}
          />
        ) : (
          <Combobox
            inline
            open
            autoHighlight
            items={groups}
            value={null}
            inputValue={query}
            onInputValueChange={setQuery}
            onValueChange={(value: string | null) => choose(value)}
            onOpenChange={(next, details) => {
              if (!next && details.reason === 'escape-key') closeAll()
            }}
            itemToStringLabel={(value: string) => (value === NEW_BRANCH ? '' : value)}
            filter={(value: string, search: string) =>
              value === NEW_BRANCH || contains(value, search)
            }
          >
            <ComboboxInput
              showTrigger={false}
              autoFocus
              placeholder={t('switcher.search')}
              aria-label={t('switcher.searchLabel')}
              spellCheck={false}
              className="mb-1 h-8 rounded-md border-0 bg-subtle shadow-none has-[[data-slot=input-group-control]:focus-visible]:shadow-none"
            >
              <InputGroupAddon>
                <Glyph icon={Search01Icon} className="size-3.5" />
              </InputGroupAddon>
            </ComboboxInput>
            <ComboboxList className="max-h-[min(--spacing(90),calc(var(--available-height)---spacing(12)))] p-0">
              {(group: Group) =>
                group.value === 'new' ? (
                  <ComboboxGroup key={group.value} items={group.items}>
                    <ComboboxSeparator className="mx-0.75 my-1.25" />
                    <ComboboxCollection>
                      {(value: string) => (
                        <ComboboxItem key={value} value={value} className={ITEM}>
                          <span className="flex w-4 justify-center text-secondary">
                            <Glyph icon={Add01Icon} className="size-3.5" />
                          </span>
                          <span className="min-w-0 truncate">
                            {creates
                              ? t('switcher.create', { name: typed })
                              : t('switcher.newBranch')}
                          </span>
                        </ComboboxItem>
                      )}
                    </ComboboxCollection>
                  </ComboboxGroup>
                ) : (
                  group.items.length > 0 && (
                    <ComboboxGroup key={group.value} items={group.items}>
                      <ComboboxLabel className="h-6.5 text-small">
                        {t(group.value === 'session' ? 'switcher.thisSession' : 'switcher.recent')}
                      </ComboboxLabel>
                      <ComboboxCollection>
                        {(name: string) => {
                          const branch = byName.get(name)
                          const note = side(name)
                          return (
                            <ComboboxItem
                              key={name}
                              value={name}
                              className={ITEM}
                              title={branch?.worktree ?? undefined}
                            >
                              <span className="flex shrink-0 gap-2">
                                <span className="flex w-4 justify-center text-primary">
                                  {name === current && (
                                    <Glyph icon={Tick02Icon} className="size-3" />
                                  )}
                                </span>
                                <span className="flex w-4 justify-center text-secondary">
                                  {branch?.worktree ? (
                                    <Glyph icon={FolderLinksIcon} className="size-3.5" />
                                  ) : (
                                    <Glyph icon={GitBranchIcon} className="size-3.5" />
                                  )}
                                </span>
                              </span>
                              <span className="min-w-0 truncate">{name}</span>
                              {note && (
                                <span className="ml-auto shrink-0 pl-4 text-hint text-tertiary tabular">
                                  {note}
                                </span>
                              )}
                            </ComboboxItem>
                          )
                        }}
                      </ComboboxCollection>
                    </ComboboxGroup>
                  )
                )
              }
            </ComboboxList>
            {loaded === null && (
              <div className="flex flex-col gap-2 px-2 py-2">
                <Skeleton className="h-3 w-40" />
                <Skeleton className="h-3 w-28" />
              </div>
            )}
            {loaded?.error && (
              <p className="px-2 py-1.5 text-small text-danger" title={loaded.error}>
                {loaded.error.split('\n')[0]}
              </p>
            )}
          </Combobox>
        )}
      </PopoverContent>
    </Popover>
  )
}

function WorktreeBranchActions({
  picked,
  onBack,
  onOpenSession,
  onNewSession,
}: {
  picked: PickedWorktreeBranch
  onBack: () => void
  onOpenSession: () => void
  onNewSession: () => void
}) {
  const { t } = useTranslation('git')
  const { branch, resolution } = picked
  const session = resolution.openSession
  const fullSession = useSessionsStore((s) => (session ? s.byId[session.id] : undefined))
  const openLabel = fullSession ? sessionTitle(fullSession) : (session?.title ?? null)
  const rawFolder = branch.worktree ? hostPath(branch.worktree) : ''

  return (
    <div
      ref={attachWorktreeActionsGlide}
      data-slot="worktree-branch-actions"
      className="relative isolate flex flex-col gap-0.5 [--glide-fill-bg:var(--bg-hover)]"
    >
      <div className="mb-0.5 flex h-7.5 items-center gap-1.5 pr-1.5">
        <Button variant="ghost" size="icon-sm" aria-label={t('switcher.back')} onClick={onBack}>
          <Glyph icon={ArrowLeft01Icon} size={14} />
        </Button>
        <Glyph icon={FolderLinksIcon} size={14} className="shrink-0 text-secondary" />
        <span className="min-w-0 truncate font-mono text-code font-medium text-primary">
          {branch.name}
        </span>
      </div>
      {rawFolder && (
        <p className="mb-1 truncate px-2 font-mono text-caption text-tertiary" title={rawFolder}>
          {rawFolder}
        </p>
      )}
      <button
        type="button"
        autoFocus={Boolean(session)}
        disabled={!session}
        data-slot="worktree-action-open"
        onClick={onOpenSession}
        className="flex h-8 w-full min-w-0 cursor-default items-center gap-2 rounded-lg px-2 text-left text-control text-primary outline-hidden select-none focus-visible:bg-hover disabled:pointer-events-none disabled:opacity-45"
      >
        <Glyph icon={LinkSquare02Icon} size={14} className="shrink-0 text-secondary" />
        <span className="shrink-0">{t('switcher.openWorktreeSession')}</span>
        {openLabel && (
          <span className="ml-auto min-w-0 truncate pl-2 text-hint text-tertiary">{openLabel}</span>
        )}
      </button>
      <button
        type="button"
        autoFocus={!session}
        disabled={!resolution.newSessionTarget}
        data-slot="worktree-action-new"
        onClick={onNewSession}
        className="flex h-8 w-full min-w-0 cursor-default items-center gap-2 rounded-lg px-2 text-left text-control text-primary outline-hidden select-none focus-visible:bg-hover disabled:pointer-events-none disabled:opacity-45"
      >
        <Glyph icon={Add01Icon} size={14} className="shrink-0 text-secondary" />
        <span className="min-w-0 truncate">{t('switcher.newSessionInWorktree')}</span>
      </button>
    </div>
  )
}

const ITEM = 'h-7.5 gap-2.25 px-2 pr-2 text-control'

/** Opens the latest session in the worktree that has the branch, or says where it is. */
function openWorktree(branch: BranchInfo, projectPath: string, t: TFunction<'git'>): void {
  const folder = branch.worktree!
  const hostId = hostOfPath(projectPath)
  const sessions = Object.values(useSessionsStore.getState().byId)
    .filter(
      (s) =>
        s.archivedAt === null &&
        s.origin !== 'subagent' &&
        sameFolder(sessionFolder(s), onHost(hostId, folder)),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const session = sessions[0]
  if (session) {
    openSession(session.id, session.projectPath)
    return
  }
  toast(t('switcher.checkedOutIn', { branch: branch.name, folder }), undefined, { tone: 'info' })
}
