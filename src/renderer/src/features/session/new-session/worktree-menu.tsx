import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { AnimatePresence, motion, type Variants } from 'motion/react'
import {
  Add01Icon,
  Alert02Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  CloudIcon,
  Folder01Icon,
  FolderLinksIcon,
  GitBranchIcon,
  GitCommitIcon,
  Search01Icon,
  SparklesIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { Trans, useTranslation } from 'react-i18next'
import { branchProblem } from '@shared/branch-name'
import type { BranchList, GitStatus } from '@shared/git'
import { FolderMark } from '@renderer/components/affect/assistant-home'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { useRefresh, type RefreshPhase } from '@renderer/components/refresh'
import { RefreshIcon } from '@renderer/components/refresh-icon'
import { Button } from '@renderer/components/ui/button'
import { Checkbox } from '@renderer/components/ui/checkbox'
import {
  Combobox,
  ComboboxCollection,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
  ComboboxSeparator,
  useComboboxFilter,
} from '@renderer/components/ui/combobox'
import { InputGroup, InputGroupAddon, InputGroupInput } from '@renderer/components/ui/input-group'
import { Popover, PopoverContent, PopoverTrigger } from '@renderer/components/ui/popover'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Switch } from '@renderer/components/ui/switch'
import { toast } from '@renderer/components/ui/toast'
import { BranchRefreshPartialError, refreshBranchList } from '@renderer/features/git/steps'
import { Glyph } from '@renderer/features/shell/glyph'
import { shortAgo } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { glide } from '@renderer/lib/motion'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { openGitDialog, useGitStore } from '@renderer/stores/git'
import { sameRepoPath } from '@renderer/stores/project-repos'
import { useSessionsStore } from '@renderer/stores/sessions'
import { prefersReducedMotion } from '@renderer/stores/settings'
import {
  chooseBase,
  chooseSyncBase,
  chooseWhere,
  chooseWorktreeRepositories,
  keepDefaultRepositories,
  keepTemplate,
  namedBranch,
  slugFrame,
  templateFailed,
  useWorktreeChoice,
  writeSlug,
} from '@renderer/stores/worktree-choice'
import { shortOid, WORKTREE_ICON } from '../worktree/worktree-icon'
import {
  buildLocalBranchModel,
  LOCAL_NEW_BRANCH,
  runningLocalSessionsCount,
  switchLocalBranch,
  type LocalBranchGroup,
  type LocalBranchSwitchFailure,
} from './local-branch'
import { currentBase } from './worktree-base'
import { resolveSelectedWorktreeRepos, type WorktreeRepoCandidate } from './worktree-repos'

type Page = 'home' | 'base' | 'name' | 'branch'
type Where = 'local' | 'worktree'
type Loaded = { list: BranchList; error: null } | { list: null; error: string } | null

const NO_REPO_CANDIDATES: readonly WorktreeRepoCandidate[] = []

// A page pushes the one before aside; going back pushes it in again. `custom` is 1 going in.
const SLIDE: Variants = {
  enter: (into: number) => ({ x: into * 28, opacity: 0 }),
  center: { x: 0, opacity: 1 },
  exit: (into: number) => ({ x: into * -28, opacity: 0 }),
}

/**
 * New session's place to work, in the tray where the branch was: Local, the project folder (with
 * immediate local branch switching), or a new worktree, whose base and branch name each open a
 * page of their own. Remembered per project.
 */
export function WorktreeMenu({
  projectPath,
  status,
  ownerProjectPath,
  multiRepo = false,
  plainRoot = false,
  repoCandidates,
}: {
  projectPath: string
  status: GitStatus | null
  /** Primary project path when `projectPath` is a secondary folder or sub-repo. */
  ownerProjectPath?: string
  /** True for multi-repo or plain-folder projects using task-folder worktrees. */
  multiRepo?: boolean
  /** True when the project root itself is a plain folder rather than a Git repository. */
  plainRoot?: boolean
  /** Valid Git repositories eligible for a multi-repo worktree. */
  repoCandidates?: readonly WorktreeRepoCandidate[]
}) {
  const { t } = useTranslation('session')
  const { t: tg } = useTranslation('git')
  const settingsPath = ownerProjectPath ?? projectPath
  const where = useWorktreeChoice((s) => s.where[projectPath] ?? 'local')
  const picked = useWorktreeChoice((s) => s.base[projectPath] ?? null)
  const syncBase = useWorktreeChoice((s) => s.syncBase?.[projectPath] ?? true)
  const template = useWorktreeChoice((s) => s.template[projectPath])
  const userPickedRepos = useWorktreeChoice((s) => s.repositories[settingsPath])
  const defaultRepoSetting = useWorktreeChoice((s) => s.defaultRepositories[settingsPath])
  const runningGit = useGitStore((s) => s.running[projectPath] ?? null)
  const runningLocal = useSessionsStore((s) => runningLocalSessionsCount(s.byId, projectPath))
  const [open, setOpen] = useState(false)
  const [page, setPage] = useState<Page>('home')
  const [into, setInto] = useState(1)
  const [read, setRead] = useState<{ projectPath: string; loaded: Loaded } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [switchingState, setSwitchingState] = useState<{
    projectPath: string
    branch: string
  } | null>(null)
  const [failureState, setFailureState] = useState<{
    projectPath: string
    failure: LocalBranchSwitchFailure
  } | null>(null)
  const refresh = useRefresh({ busy: runningGit?.kind === 'fetch' })
  const openRef = useRef(open)
  const projectRef = useRef(projectPath)
  useEffect(() => {
    openRef.current = open
  }, [open])
  useEffect(() => {
    projectRef.current = projectPath
  }, [projectPath])

  const candidates = repoCandidates ?? NO_REPO_CANDIDATES
  const selectedRepos = useMemo(
    () =>
      multiRepo
        ? resolveSelectedWorktreeRepos(candidates, userPickedRepos, defaultRepoSetting)
        : [],
    [multiRepo, candidates, userPickedRepos, defaultRepoSetting],
  )

  const current = status ? currentBase(status) : null
  const base = picked ?? current
  const worktree = where === 'worktree'
  // The last list read stays while it is read again, but never another project's.
  const loaded = read?.projectPath === projectPath ? read.loaded : null
  const switchingBranch = switchingState?.projectPath === projectPath ? switchingState.branch : null
  const switchError = failureState?.projectPath === projectPath ? failureState.failure : null
  const switchBusy = switchingBranch !== null || runningGit !== null

  useEffect(() => {
    if (!open || !status) return
    let live = true
    host('git.branches', { projectPath }).then(
      (list) => live && setRead({ projectPath, loaded: { list, error: null } }),
      (error: unknown) =>
        live && setRead({ projectPath, loaded: { list: null, error: errorMessage(error) } }),
    )
    return () => {
      live = false
    }
  }, [open, projectPath, status, attempt])

  // Read again on each opening, since the project's settings may have changed it; a branch named
  // for the send needs it even while closed.
  const needTemplate = worktree && (open || template === undefined)
  useEffect(() => {
    if (!needTemplate) return
    let live = true
    host('projects.worktreeSettings', { path: settingsPath }).then(
      (settings) => {
        if (!live) return
        keepTemplate(projectPath, settings.branchTemplate)
        keepDefaultRepositories(settingsPath, settings.repositories)
      },
      (error: unknown) => live && templateFailed(projectPath, errorMessage(error)),
    )
    return () => {
      live = false
    }
  }, [needTemplate, projectPath, settingsPath])

  const go = (next: Page) => {
    setInto(next === 'home' ? -1 : 1)
    setPage(next)
  }
  const label = (value: string | null): string =>
    status && value && value === status.head.oid && !status.head.branch
      ? shortOid(value)
      : (value ?? '')

  const handleLocalSwitch = async (branch: string, create: boolean) => {
    if (switchBusy) return
    setFailureState(null)
    setSwitchingState({ projectPath, branch })
    try {
      const outcome = await switchLocalBranch(projectPath, branch, create)
      if (outcome.ok) {
        setAttempt((n) => n + 1)
        toast(
          tg(outcome.created ? 'result.created' : 'result.switched', { branch: outcome.branch }),
          undefined,
          { tone: 'success' },
        )
        if (openRef.current) go('home')
      } else if (openRef.current) {
        setFailureState({ projectPath, failure: outcome })
      } else {
        toast(
          outcome.message,
          outcome.log
            ? {
                label: tg('failure.showLog'),
                onClick: () => openGitDialog(projectPath, { kind: 'log' }),
              }
            : undefined,
          { tone: 'warning' },
        )
      }
    } finally {
      setSwitchingState((prev) => (prev?.projectPath === projectPath ? null : prev))
    }
  }

  const toggleRepo = (repoPath: string, checked: boolean) => {
    const next = checked
      ? [...selectedRepos.filter((p) => !sameRepoPath(p, repoPath)), repoPath]
      : selectedRepos.filter((p) => !sameRepoPath(p, repoPath))
    chooseWorktreeRepositories(settingsPath, next)
  }

  const refreshBusy = refresh.phase === 'turning' || runningGit !== null
  const refreshBranches = () => {
    if (!status || refreshBusy) return
    const targetProject = projectPath
    const hasRemote = Boolean(status.remote || (loaded?.list?.remotes.length ?? 0) > 0)
    void refresh
      .run(async () => {
        try {
          const list = await refreshBranchList(targetProject, hasRemote)
          if (projectRef.current === targetProject) {
            setRead({ projectPath: targetProject, loaded: { list, error: null } })
          }
        } catch (error) {
          if (error instanceof BranchRefreshPartialError) {
            if (projectRef.current === targetProject) {
              setRead({ projectPath: targetProject, loaded: { list: error.list, error: null } })
            }
          } else if (projectRef.current === targetProject) {
            setRead({
              projectPath: targetProject,
              loaded: { list: null, error: errorMessage(error) },
            })
          }
          throw error
        }
      })
      .catch(() => {})
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next, details) => {
        if (!next && details.reason === 'escape-key' && page !== 'home') {
          details.cancel()
          go('home')
          return
        }
        if (next) {
          setPage('home')
          setInto(1)
          setFailureState(null)
        }
        setOpen(next)
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={t('worktree.where')}
            className="ui-as-tray-link kettu-tray-link--branch"
          />
        }
      >
        <Glyph
          icon={
            worktree
              ? WORKTREE_ICON
              : !status
                ? Folder01Icon
                : status.head.branch
                  ? GitBranchIcon
                  : GitCommitIcon
          }
          size={13}
        />
        <span className="kettu-tray-link__text">
          {worktree && multiRepo ? (
            t('worktree.newMultiTrigger', { count: selectedRepos.length })
          ) : !status ? (
            t('worktree.local')
          ) : (
            <Trans
              t={t}
              i18nKey={worktree ? 'worktree.newTrigger' : 'worktree.localTrigger'}
              values={{ branch: label(worktree ? base : current) }}
              components={{ name: <span className="font-mono" /> }}
            />
          )}
        </span>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" sideOffset={8} className="w-85 gap-0 p-0">
        <Pages page={page} into={into}>
          {page === 'home' ? (
            <Home
              projectPath={projectPath}
              status={status}
              where={where}
              base={base}
              syncBase={syncBase}
              label={label}
              loaded={loaded}
              runningLocal={runningLocal}
              switchingBranch={switchingBranch}
              multiRepo={multiRepo}
              plainRoot={plainRoot}
              candidates={candidates}
              selectedRepos={selectedRepos}
              onToggleSyncBase={(next) => chooseSyncBase(projectPath, next)}
              onToggleRepo={toggleRepo}
              onSelectAllRepos={() =>
                chooseWorktreeRepositories(
                  settingsPath,
                  candidates.map((item) => item.path),
                )
              }
              onClearRepos={() => chooseWorktreeRepositories(settingsPath, [])}
              onChangeWhere={(next) => {
                setFailureState(null)
                chooseWhere(projectPath, next)
              }}
              onPage={(next) => {
                if (next === 'branch') setFailureState(null)
                go(next)
              }}
            />
          ) : page === 'branch' && status ? (
            <LocalBranchPage
              status={status}
              loaded={loaded}
              runningLocal={runningLocal}
              switchingBranch={switchingBranch}
              busy={switchBusy}
              switchError={switchError}
              refreshPhase={refresh.phase}
              refreshBusy={refreshBusy}
              onRefresh={refreshBranches}
              onRetry={() => {
                setRead(null)
                setAttempt((n) => n + 1)
              }}
              onBack={() => {
                setFailureState(null)
                go('home')
              }}
              onSwitch={(branch, create) => void handleLocalSwitch(branch, create)}
              onUseWorktree={() => {
                if (switchError && !switchError.create) {
                  chooseBase(
                    projectPath,
                    switchError.branch === current ? null : switchError.branch,
                  )
                }
                setFailureState(null)
                chooseWhere(projectPath, 'worktree')
                go('home')
              }}
              onShowLog={() => {
                setOpen(false)
                openGitDialog(projectPath, { kind: 'log' })
              }}
            />
          ) : page === 'base' && status ? (
            <BasePage
              status={status}
              base={base}
              loaded={loaded}
              label={label}
              refreshPhase={refresh.phase}
              refreshBusy={refreshBusy}
              onRefresh={refreshBranches}
              onRetry={() => {
                setRead(null)
                setAttempt((n) => n + 1)
              }}
              onBack={() => go('home')}
              onChoose={(value) => {
                chooseBase(projectPath, value === current ? null : value)
                go('home')
              }}
            />
          ) : (
            <NamePage projectPath={projectPath} onBack={() => go('home')} />
          )}
        </Pages>
      </PopoverContent>
    </Popover>
  )
}

/** The pages, each sliding in from the side it lies on, with the popover's height following. */
function Pages({ page, into, children }: { page: Page; into: number; children: ReactNode }) {
  const inner = useRef<HTMLDivElement>(null)
  const [height, setHeight] = useState<number | 'auto'>('auto')
  const reduce = prefersReducedMotion()

  useLayoutEffect(() => {
    const element = inner.current
    if (!element) return
    const observer = new ResizeObserver(() => setHeight(element.offsetHeight))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  return (
    <motion.div
      initial={false}
      animate={{ height }}
      transition={reduce ? { duration: 0 } : glide}
      className="overflow-hidden"
    >
      <div ref={inner} className="relative">
        <AnimatePresence initial={false} mode="popLayout" custom={into}>
          <motion.div
            key={page}
            custom={into}
            variants={SLIDE}
            initial="enter"
            animate="center"
            exit="exit"
            transition={reduce ? { duration: 0 } : glide}
            className="flex flex-col p-1.5"
          >
            {children}
          </motion.div>
        </AnimatePresence>
      </div>
    </motion.div>
  )
}

function Home({
  projectPath,
  status,
  where,
  base,
  syncBase,
  label,
  loaded,
  runningLocal,
  switchingBranch,
  multiRepo,
  plainRoot,
  candidates,
  selectedRepos,
  onToggleSyncBase,
  onToggleRepo,
  onSelectAllRepos,
  onClearRepos,
  onChangeWhere,
  onPage,
}: {
  projectPath: string
  status: GitStatus | null
  where: Where
  base: string | null
  syncBase: boolean
  label: (value: string | null) => string
  loaded: Loaded
  runningLocal: number
  switchingBranch: string | null
  multiRepo: boolean
  plainRoot: boolean
  candidates: readonly WorktreeRepoCandidate[]
  selectedRepos: readonly string[]
  onToggleSyncBase: (syncBase: boolean) => void
  onToggleRepo: (repoPath: string, checked: boolean) => void
  onSelectAllRepos: () => void
  onClearRepos: () => void
  onChangeWhere: (next: Where) => void
  onPage: (page: Page) => void
}) {
  const { t } = useTranslation('session')
  const slug = useWorktreeChoice((s) => s.slug)
  const branch = useWorktreeChoice((s) => namedBranch(s, projectPath))
  const template = useWorktreeChoice((s) => s.template[projectPath])
  const uncommitted = status
    ? status.changes.staged +
      status.changes.unstaged +
      status.changes.untracked +
      status.changes.conflicted
    : 0
  const kind = status ? baseKind(base, status, loaded) : 'branch'
  const oid = status ? baseOid(base, status, loaded) : null
  const frame = template === undefined ? null : slugFrame(template)
  const invalid = !!branch && branchProblem(branch) !== null

  return (
    <>
      <SegmentedControl<Where>
        aria-label={t('worktree.where')}
        variant="tray"
        fullWidth
        value={where}
        onChange={onChangeWhere}
        options={[
          { value: 'local', label: t('worktree.local'), icon: <FolderMark /> },
          {
            value: 'worktree',
            label: t('worktree.new'),
            icon: <Glyph icon={WORKTREE_ICON} size={15} />,
          },
        ]}
      />
      {where === 'local' ? (
        <>
          {status && (
            <div className="mt-1.5 overflow-hidden rounded-lg shadow-card">
              <Row
                label={t('worktree.branch')}
                dataSlot="local-branch-row"
                disabled={switchingBranch !== null}
                onClick={() => onPage('branch')}
              >
                <Glyph
                  icon={status.head.branch ? GitBranchIcon : GitCommitIcon}
                  size={13}
                  className="shrink-0 text-icon"
                />
                <span className="min-w-0 truncate font-mono text-code">
                  {label(currentBase(status))}
                </span>
                {switchingBranch !== null ? (
                  <span className="shrink-0 text-hint text-tertiary">
                    {t('worktree.switching')}
                  </span>
                ) : (
                  status.head.oid &&
                  status.head.branch && (
                    <span className="shrink-0 font-mono text-code text-tertiary">
                      {shortOid(status.head.oid)}
                    </span>
                  )
                )}
              </Row>
            </div>
          )}
          {runningLocal > 0 && status && (
            <p
              data-slot="local-running-warning"
              className="flex items-start gap-1.75 px-1.5 pt-2.25 text-meta text-warning"
            >
              <Glyph icon={Alert02Icon} size={13} className="mt-px shrink-0" />
              <span className="min-w-0">
                {t('worktree.localRunningWarning', { count: runningLocal })}
              </span>
            </p>
          )}
          <p className="px-1.5 pt-2 pb-0.75 text-meta text-tertiary">{t('worktree.localHint')}</p>
        </>
      ) : (
        <>
          {multiRepo && candidates.length > 0 && (
            <div
              data-slot="worktree-repo-picker"
              className="mt-1.5 overflow-hidden rounded-lg shadow-card"
            >
              <div className="flex h-7 items-center justify-between border-b border-subtle px-2.5 text-hint font-semibold text-tertiary">
                <span>{t('worktree.reposHeading')}</span>
                <span className="flex items-center gap-2 font-normal">
                  {candidates.length > 1 && (
                    <button
                      type="button"
                      onClick={() =>
                        selectedRepos.length === candidates.length
                          ? onClearRepos()
                          : onSelectAllRepos()
                      }
                      className="text-hint font-medium text-secondary hover:text-primary"
                    >
                      {selectedRepos.length === candidates.length
                        ? t('worktree.clearRepos')
                        : t('worktree.selectAllRepos')}
                    </button>
                  )}
                  <span className="tabular">
                    {t('worktree.reposCount', {
                      selected: selectedRepos.length,
                      total: candidates.length,
                    })}
                  </span>
                </span>
              </div>
              <div className="max-h-44 overflow-y-auto overscroll-contain p-1">
                {candidates.map((repo) => {
                  const checked = selectedRepos.some((item) => sameRepoPath(item, repo.path))
                  return (
                    <label
                      key={repo.path}
                      className="flex h-7.5 cursor-pointer items-center gap-2 rounded-md px-1.75 text-control text-primary select-none hover:bg-hover"
                    >
                      <Checkbox
                        checked={checked}
                        onCheckedChange={(next) => onToggleRepo(repo.path, Boolean(next))}
                      />
                      <span className={cn('min-w-0 truncate', repo.isCwd && 'font-medium')}>
                        {repo.name}
                      </span>
                      <span className="ml-auto shrink-0 font-mono text-hint text-tertiary">
                        {repo.branch ?? 'HEAD'}
                        {repo.isCwd ? ` ${t('worktree.cwdSuffix')}` : ''}
                      </span>
                    </label>
                  )
                })}
              </div>
              <div className="flex items-center justify-between border-t border-subtle px-2.5 py-1.25 text-caption text-tertiary">
                <span>{t('worktree.defaultLimitHint')}</span>
                <span>{t('worktree.sameBranch')}</span>
              </div>
            </div>
          )}
          <div className="mt-1.5 overflow-hidden rounded-lg shadow-card">
            {status && (
              <Row label={t('worktree.basedOn')} onClick={() => onPage('base')}>
                <Glyph icon={KIND_ICONS[kind]} size={13} className="shrink-0 text-icon" />
                <span className="min-w-0 truncate font-mono text-code">{label(base)}</span>
                {oid && kind !== 'commit' && (
                  <span className="shrink-0 font-mono text-code text-tertiary">
                    {shortOid(oid)}
                  </span>
                )}
              </Row>
            )}
            <Row label={t('worktree.branch')} onClick={() => onPage('name')} divided={!!status}>
              {slug ? (
                <span
                  className={cn('min-w-0 truncate font-mono text-code', invalid && 'text-danger')}
                >
                  <span className={invalid ? undefined : 'text-tertiary'}>{frame?.before}</span>
                  {slug}
                  <span className={invalid ? undefined : 'text-tertiary'}>
                    {frame?.after(slug)}
                  </span>
                </span>
              ) : (
                <>
                  <span className="inline-flex shrink-0 items-center gap-1 text-meta font-medium text-primary">
                    <Glyph icon={SparklesIcon} size={12} className="text-send" />
                    {t('worktree.auto')}
                  </span>
                  <span className="min-w-0 truncate text-meta text-tertiary">
                    {t('worktree.autoHint')}
                  </span>
                </>
              )}
            </Row>
            {(status || (multiRepo && candidates.length > 0)) && (
              <label
                data-slot="worktree-sync-row"
                className="grid min-h-9.5 w-full cursor-pointer grid-cols-[62px_minmax(0,1fr)_auto] items-center gap-2 border-t border-subtle pr-2.5 pl-2.75 text-left select-none hover:bg-accent"
              >
                <span className="truncate text-meta text-tertiary">{t('worktree.syncBase')}</span>
                <span className="min-w-0 truncate text-meta text-secondary">
                  {t('worktree.syncBaseHint')}
                </span>
                <Switch
                  size="sm"
                  checked={syncBase}
                  onCheckedChange={(next) => onToggleSyncBase(Boolean(next))}
                />
              </label>
            )}
          </div>
          {multiRepo && selectedRepos.length === 0 && (
            <p className="flex items-start gap-1.75 px-1.5 pt-2 text-meta text-warning">
              <Glyph icon={Alert02Icon} size={13} className="mt-px shrink-0" />
              <span className="min-w-0">{t('worktree.selectAtLeastOneRepo')}</span>
            </p>
          )}
          {multiRepo && plainRoot && (
            <p className="px-1.5 pt-2 pb-0.5 text-meta text-tertiary">
              {t('worktree.plainFolderShareHint')}
            </p>
          )}
          {uncommitted > 0 && (
            <p className="flex items-start gap-1.75 px-1.5 pt-2.25 pb-0.75 text-meta text-warning">
              <Glyph icon={Alert02Icon} size={13} className="mt-px shrink-0" />
              <span className="min-w-0">{t('worktree.uncommitted', { count: uncommitted })}</span>
            </p>
          )}
        </>
      )}
    </>
  )
}

/** A setting of the session's place to work: its name, its value and the way to its page. */
function Row({
  label,
  divided,
  disabled,
  dataSlot,
  onClick,
  children,
}: {
  label: string
  divided?: boolean
  disabled?: boolean
  dataSlot?: string
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      data-slot={dataSlot}
      onClick={onClick}
      className={cn(
        'grid min-h-9.5 w-full cursor-default grid-cols-[62px_minmax(0,1fr)_14px] items-center gap-2 pr-2.5 pl-2.75 text-left outline-hidden select-none hover:bg-accent focus-visible:bg-accent disabled:pointer-events-none disabled:opacity-50',
        divided && 'border-t border-subtle',
      )}
    >
      <span className="truncate text-meta text-tertiary">{label}</span>
      <span className="flex min-w-0 items-center gap-1.5 text-ui">{children}</span>
      <Glyph icon={ArrowRight01Icon} size={13} className="text-tertiary" />
    </button>
  )
}

function PageHeader({
  title,
  onBack,
  action,
}: {
  title: string
  onBack: () => void
  action?: ReactNode
}) {
  const { t } = useTranslation('session')
  return (
    <div className="mb-0.5 grid h-8 grid-cols-[28px_1fr_28px] items-center">
      <Button variant="ghost" size="icon-sm" aria-label={t('worktree.back')} onClick={onBack}>
        <Glyph icon={ArrowLeft01Icon} size={15} />
      </Button>
      <span className="truncate text-center text-menu font-medium">{title}</span>
      {action ?? <span aria-hidden />}
    </div>
  )
}

function RefreshBranchesButton({
  phase,
  busy,
  onRefresh,
}: {
  phase: RefreshPhase
  busy: boolean
  onRefresh: () => void
}) {
  const { t } = useTranslation('session')
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={t('worktree.refreshBranches')}
      aria-busy={phase === 'turning'}
      title={t('worktree.refreshBranches')}
      disabled={busy}
      onClick={onRefresh}
    >
      <RefreshIcon phase={phase} className="size-3.5" />
    </Button>
  )
}

function LocalBranchPage({
  status,
  loaded,
  runningLocal,
  switchingBranch,
  busy,
  switchError,
  refreshPhase,
  refreshBusy,
  onRefresh,
  onRetry,
  onBack,
  onSwitch,
  onUseWorktree,
  onShowLog,
}: {
  status: GitStatus
  loaded: Loaded
  runningLocal: number
  switchingBranch: string | null
  busy: boolean
  switchError: LocalBranchSwitchFailure | null
  refreshPhase: RefreshPhase
  refreshBusy: boolean
  onRefresh: () => void
  onRetry: () => void
  onBack: () => void
  onSwitch: (branch: string, create: boolean) => void
  onUseWorktree: () => void
  onShowLog: () => void
}) {
  const { t } = useTranslation('session')
  const now = useNow()
  const { contains } = useComboboxFilter()
  const [query, setQuery] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const list = loaded?.list ?? null

  // Focused without scrolling, since the page is still sliding into the clipped popover.
  useEffect(() => {
    if (list) input.current?.focus({ preventScroll: true })
  }, [list])

  const model = useMemo(
    () => (list ? buildLocalBranchModel(list, status, query) : null),
    [list, status, query],
  )

  return (
    <>
      <PageHeader
        title={t('worktree.switchBranch')}
        onBack={onBack}
        action={
          <RefreshBranchesButton phase={refreshPhase} busy={refreshBusy} onRefresh={onRefresh} />
        }
      />
      {runningLocal > 0 && (
        <p
          data-slot="local-running-warning"
          className="mb-1.5 flex items-start gap-1.75 rounded-lg bg-warning-tint px-2 py-1.5 text-meta text-warning"
        >
          <Glyph icon={Alert02Icon} size={13} className="mt-px shrink-0" />
          <span className="min-w-0">
            {t('worktree.localRunningWarning', { count: runningLocal })}
          </span>
        </p>
      )}
      {switchError && (
        <div
          role="alert"
          data-slot="local-switch-error"
          className="mb-1.5 flex flex-col gap-1.5 rounded-lg border border-danger-border bg-danger-tint px-2.25 py-2 text-meta"
        >
          <p className="text-danger">{switchError.message}</p>
          {switchError.suggestWorktree && (
            <p className="text-secondary">{t('worktree.switchWorktreeHint')}</p>
          )}
          {(switchError.suggestWorktree || switchError.log) && (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              {switchError.suggestWorktree && (
                <Button variant="outline" size="xs" onClick={onUseWorktree}>
                  {t('worktree.useNewWorktree')}
                </Button>
              )}
              {switchError.log && (
                <Button variant="ghost" size="xs" onClick={onShowLog}>
                  {t('worktree.showLog')}
                </Button>
              )}
            </div>
          )}
        </div>
      )}
      {loaded?.error ? (
        <div className="flex flex-col items-start gap-2 px-1.5 pt-1 pb-1.5">
          <p className="text-meta text-danger" title={loaded.error}>
            {t('worktree.branchesFailed', { message: loaded.error.split('\n')[0] })}
          </p>
          <Button variant="outline" size="sm" onClick={onRetry}>
            {t('worktree.retry')}
          </Button>
        </div>
      ) : !model ? (
        <div aria-busy className="flex flex-col gap-3 px-2 pt-3 pb-2.5">
          <Skeleton className="h-3 w-44" />
          <Skeleton className="h-3 w-32" />
          <Skeleton className="h-3 w-52" />
          <Skeleton className="h-3 w-36" />
        </div>
      ) : (
        <Combobox
          inline
          open
          autoHighlight
          items={model.groups}
          value={model.current}
          inputValue={query}
          onInputValueChange={setQuery}
          onValueChange={(value: string | null) => {
            if (busy) return
            if (value === null || value === model.current) {
              onBack()
              return
            }
            if (value === LOCAL_NEW_BRANCH) {
              if (model.createName) onSwitch(model.createName, true)
              return
            }
            if (model.byName.get(value)?.worktree) return
            onSwitch(value, false)
          }}
          onOpenChange={(next, details) => {
            if (!next && details.reason === 'escape-key') onBack()
          }}
          itemToStringLabel={(value: string) => (value === LOCAL_NEW_BRANCH ? '' : value)}
          filter={(value: string, search: string) =>
            value === LOCAL_NEW_BRANCH || contains(value, search)
          }
        >
          <ComboboxInput
            ref={input}
            showTrigger={false}
            disabled={busy}
            placeholder={t('worktree.findOrCreateBranch')}
            aria-label={t('worktree.findOrCreateBranch')}
            spellCheck={false}
            className="mb-1 h-8 rounded-none border-0 border-b border-subtle bg-transparent shadow-none has-[[data-slot=input-group-control]:focus-visible]:border-subtle has-[[data-slot=input-group-control]:focus-visible]:shadow-none"
          >
            <InputGroupAddon>
              <Glyph icon={Search01Icon} size={14} className="text-icon" />
            </InputGroupAddon>
          </ComboboxInput>
          <ComboboxEmpty className="flex justify-center px-2 py-4 text-ui text-tertiary empty:hidden">
            {t('worktree.noBranchMatch', { query: query.trim() })}
          </ComboboxEmpty>
          <ComboboxList className="max-h-72 p-0 data-empty:hidden">
            {(group: LocalBranchGroup) =>
              group.value === 'new' ? (
                <ComboboxGroup key={group.value} items={group.items}>
                  <ComboboxSeparator className="mx-0.75 my-1.25" />
                  <ComboboxCollection>
                    {(value: string) => (
                      <ComboboxItem
                        key={value}
                        value={value}
                        disabled={busy}
                        className="h-7.5 gap-2 text-control"
                      >
                        <Glyph icon={Add01Icon} size={14} className="text-icon" />
                        <span className="min-w-0 truncate">
                          {t('worktree.createBranch', { name: model.createName ?? '' })}
                        </span>
                      </ComboboxItem>
                    )}
                  </ComboboxCollection>
                </ComboboxGroup>
              ) : (
                group.items.length > 0 && (
                  <ComboboxGroup key={group.value} items={group.items}>
                    <ComboboxLabel>{t('worktree.localBranches')}</ComboboxLabel>
                    <ComboboxCollection>
                      {(name: string) => {
                        const branch = model.byName.get(name)
                        const occupied = Boolean(branch?.worktree)
                        const at = branch?.committedAt ?? null
                        return (
                          <ComboboxItem
                            key={name}
                            value={name}
                            disabled={occupied || busy}
                            title={
                              branch?.worktree
                                ? t('worktree.checkedOutIn', {
                                    branch: name,
                                    folder: branch.worktree,
                                  })
                                : undefined
                            }
                            className={cn(
                              'h-7.5 gap-2 text-control',
                              occupied && 'data-disabled:opacity-65',
                            )}
                          >
                            <Glyph
                              icon={occupied ? FolderLinksIcon : GitBranchIcon}
                              size={14}
                              className="text-icon"
                            />
                            <span className="min-w-0 truncate font-mono text-code">{name}</span>
                            {name === model.current && (
                              <span className="shrink-0 rounded-sm bg-muted px-1.25 text-caption font-medium text-secondary">
                                {t('worktree.current')}
                              </span>
                            )}
                            {switchingBranch === name ? (
                              <span className="ml-auto shrink-0 pl-3 text-hint text-tertiary">
                                {t('worktree.switching')}
                              </span>
                            ) : occupied ? (
                              <span className="ml-auto shrink-0 rounded-sm bg-muted px-1.25 text-caption font-medium text-tertiary">
                                {t('worktree.inWorktreeBadge')}
                              </span>
                            ) : (
                              at !== null && (
                                <span className="ml-auto shrink-0 pl-3 text-hint text-tertiary tabular">
                                  {shortAgo(at, now)}
                                </span>
                              )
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
        </Combobox>
      )}
    </>
  )
}

interface BaseGroup {
  value: 'local' | 'remote'
  items: string[]
}

function BasePage({
  status,
  base,
  loaded,
  label,
  refreshPhase,
  refreshBusy,
  onRefresh,
  onRetry,
  onBack,
  onChoose,
}: {
  status: GitStatus
  base: string | null
  loaded: Loaded
  label: (value: string | null) => string
  refreshPhase: RefreshPhase
  refreshBusy: boolean
  onRefresh: () => void
  onRetry: () => void
  onBack: () => void
  onChoose: (value: string) => void
}) {
  const { t } = useTranslation('session')
  const now = useNow()
  const { contains } = useComboboxFilter()
  const [query, setQuery] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const current = currentBase(status)
  const list = loaded?.list ?? null

  // Focused without scrolling, since the page is still sliding into the clipped popover.
  useEffect(() => {
    if (list) input.current?.focus({ preventScroll: true })
  }, [list])

  const times = useMemo(() => {
    const map = new Map<string, number | null>()
    for (const b of list?.branches ?? []) map.set(b.name, b.committedAt)
    for (const b of list?.remoteBranches ?? []) map.set(b.name, b.committedAt)
    return map
  }, [list])
  const groups = useMemo((): BaseGroup[] => {
    if (!list) return []
    // The current branch or commit first, then the others by their last commit.
    const local = list.branches.map((b) => b.name).filter((name) => name !== current)
    if (current) local.unshift(current)
    if (base && base !== current && !times.has(base)) local.push(base)
    const remote = list.remoteBranches.map((b) => b.name).filter((name) => !local.includes(name))
    return [
      { value: 'local', items: local },
      { value: 'remote', items: remote },
    ]
  }, [list, current, base, times])

  return (
    <>
      <PageHeader
        title={t('worktree.basedOn')}
        onBack={onBack}
        action={
          <RefreshBranchesButton phase={refreshPhase} busy={refreshBusy} onRefresh={onRefresh} />
        }
      />
      {loaded?.error ? (
        <div className="flex flex-col items-start gap-2 px-1.5 pt-1 pb-1.5">
          <p className="text-meta text-danger" title={loaded.error}>
            {t('worktree.branchesFailed', { message: loaded.error.split('\n')[0] })}
          </p>
          <Button variant="outline" size="sm" onClick={onRetry}>
            {t('worktree.retry')}
          </Button>
        </div>
      ) : !list ? (
        <div aria-busy className="flex flex-col gap-3 px-2 pt-3 pb-2.5">
          <Skeleton className="h-3 w-44" />
          <Skeleton className="h-3 w-32" />
          <Skeleton className="h-3 w-52" />
          <Skeleton className="h-3 w-36" />
        </div>
      ) : (
        <Combobox
          inline
          open
          autoHighlight
          items={groups}
          value={base}
          inputValue={query}
          onInputValueChange={setQuery}
          onValueChange={(value: string | null) => value && onChoose(value)}
          onOpenChange={(next, details) => {
            if (!next && details.reason === 'escape-key') onBack()
          }}
          itemToStringLabel={(value: string) => label(value)}
          filter={(value: string, search: string) => contains(label(value), search)}
        >
          <ComboboxInput
            ref={input}
            showTrigger={false}
            placeholder={t('worktree.findBranch')}
            aria-label={t('worktree.findBranch')}
            spellCheck={false}
            className="mb-1 h-8 rounded-none border-0 border-b border-subtle bg-transparent shadow-none has-[[data-slot=input-group-control]:focus-visible]:border-subtle has-[[data-slot=input-group-control]:focus-visible]:shadow-none"
          >
            <InputGroupAddon>
              <Glyph icon={Search01Icon} size={14} className="text-icon" />
            </InputGroupAddon>
          </ComboboxInput>
          <ComboboxEmpty className="flex justify-center px-2 py-4 text-ui text-tertiary empty:hidden">
            {t('worktree.noBranchMatch', { query: query.trim() })}
          </ComboboxEmpty>
          <ComboboxList className="max-h-72 p-0 data-empty:hidden">
            {(group: BaseGroup) =>
              group.items.length > 0 && (
                <ComboboxGroup key={group.value} items={group.items}>
                  <ComboboxLabel>
                    {t(
                      group.value === 'local'
                        ? 'worktree.localBranches'
                        : 'worktree.remoteBranches',
                    )}
                  </ComboboxLabel>
                  <ComboboxCollection>
                    {(name: string) => {
                      const at = times.get(name) ?? null
                      const commit = name === status.head.oid && !status.head.branch
                      return (
                        <ComboboxItem key={name} value={name} className="h-7.5 gap-2 text-control">
                          <Glyph
                            icon={
                              group.value === 'remote'
                                ? CloudIcon
                                : commit
                                  ? GitCommitIcon
                                  : GitBranchIcon
                            }
                            size={14}
                            className="text-icon"
                          />
                          <span className="min-w-0 truncate font-mono text-code">
                            {label(name)}
                          </span>
                          {name === current && (
                            <span className="shrink-0 rounded-sm bg-muted px-1.25 text-caption font-medium text-secondary">
                              {t('worktree.current')}
                            </span>
                          )}
                          {at !== null && (
                            <span className="ml-auto shrink-0 pl-3 text-hint text-tertiary tabular">
                              {shortAgo(at, now)}
                            </span>
                          )}
                        </ComboboxItem>
                      )
                    }}
                  </ComboboxCollection>
                </ComboboxGroup>
              )
            }
          </ComboboxList>
        </Combobox>
      )}
    </>
  )
}

function NamePage({ projectPath, onBack }: { projectPath: string; onBack: () => void }) {
  const { t } = useTranslation('session')
  const slug = useWorktreeChoice((s) => s.slug)
  const branch = useWorktreeChoice((s) => namedBranch(s, projectPath))
  const template = useWorktreeChoice((s) => s.template[projectPath])
  const failed = useWorktreeChoice((s) => s.templateError[projectPath] ?? null)
  const input = useRef<HTMLInputElement>(null)
  const frame = template === undefined ? null : slugFrame(template)
  const invalid = !!branch && branchProblem(branch) !== null
  const example = frame ? frame.before + EXAMPLE_SLUG + frame.after(EXAMPLE_SLUG) : EXAMPLE_SLUG

  useEffect(() => {
    const element = input.current
    if (!element) return
    element.focus({ preventScroll: true })
    element.setSelectionRange(element.value.length, element.value.length)
  }, [])

  return (
    <>
      <PageHeader title={t('worktree.branchName')} onBack={onBack} />
      <div className="flex flex-col gap-2 px-0.5 pt-0.5 pb-1">
        <InputGroup className="h-8.5">
          {frame?.before && (
            <InputGroupAddon className="pr-0 font-mono text-code font-normal text-tertiary">
              {frame.before}
            </InputGroupAddon>
          )}
          <InputGroupInput
            ref={input}
            value={slug ?? ''}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            maxLength={100}
            aria-label={t('worktree.branchName')}
            aria-invalid={invalid || undefined}
            placeholder={t('worktree.namedForYou')}
            onChange={(event) => writeSlug(event.target.value.trim())}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229)
                return
              event.preventDefault()
              if (!invalid) onBack()
            }}
            className={cn(
              'font-mono text-code placeholder:font-sans',
              frame?.before && 'pl-0!',
              frame && slug && frame.after(slug) && 'pr-0!',
            )}
          />
          {frame && slug && frame.after(slug) && (
            <InputGroupAddon
              align="inline-end"
              className="pl-0 font-mono text-code font-normal text-tertiary"
            >
              {frame.after(slug)}
            </InputGroupAddon>
          )}
        </InputGroup>
        {failed ? (
          <p className="text-meta text-danger" title={failed}>
            {t('worktree.templateFailed', { message: failed.split('\n')[0] })}
          </p>
        ) : invalid ? (
          <p className="text-meta text-danger">{t('worktree.branchInvalid')}</p>
        ) : (
          <p className="text-meta text-tertiary">
            <Trans
              t={t}
              i18nKey="worktree.nameHelp"
              values={{ example }}
              components={{ code: <span className="font-mono text-code" /> }}
            />
          </p>
        )}
      </div>
    </>
  )
}

const EXAMPLE_SLUG = 'fix-rss-feed-dates'

type BaseKind = 'branch' | 'remote' | 'commit'

const KIND_ICONS: Record<BaseKind, IconSvgElement> = {
  branch: GitBranchIcon,
  remote: CloudIcon,
  commit: GitCommitIcon,
}

function baseKind(base: string | null, status: GitStatus, loaded: Loaded): BaseKind {
  if (base && base === status.head.oid && !status.head.branch) return 'commit'
  if (base && loaded?.list?.remoteBranches.some((b) => b.name === base)) return 'remote'
  return 'branch'
}

/** The base's commit: the checked-out one's from the status, another's from the branch list. */
function baseOid(base: string | null, status: GitStatus, loaded: Loaded): string | null {
  if (!base) return null
  if (base === currentBase(status)) return status.head.oid
  const list = loaded?.list
  return (
    list?.branches.find((b) => b.name === base)?.oid ??
    list?.remoteBranches.find((b) => b.name === base)?.oid ??
    null
  )
}

// One line, cut short when it doesn't fit: the popover holds the whole of it.
const NOTE = 'flex h-5 min-w-0 items-center gap-1.5 px-2.75 text-xs text-secondary'

/**
 * Under the tray while New worktree is chosen: the base it is cut from and the branch it starts
 * on, or that Kettu names it when the message is sent.
 */
export function WorktreeNote({
  projectPath,
  status,
  multiRepo = false,
  selectedRepoCount = 0,
}: {
  projectPath: string
  status: GitStatus | null
  multiRepo?: boolean
  selectedRepoCount?: number
}) {
  const { t } = useTranslation('session')
  const where = useWorktreeChoice((s) => s.where[projectPath] ?? 'local')
  const picked = useWorktreeChoice((s) => s.base[projectPath] ?? null)
  const branch = useWorktreeChoice((s) => namedBranch(s, projectPath))
  // The line stays while Local is chosen, so switching never moves the centered composer.
  if (where !== 'worktree') return <p aria-hidden className={NOTE} />

  const named = !!branch && branchProblem(branch) === null
  const code = (text: string) => <b className="font-mono text-code font-normal">{text}</b>

  if (multiRepo) {
    if (selectedRepoCount === 0) {
      return (
        <p className={cn(NOTE, 'text-warning')}>
          <Glyph icon={Alert02Icon} size={12} className="shrink-0" />
          <span className="min-w-0 truncate">{t('worktree.selectAtLeastOneRepo')}</span>
        </p>
      )
    }
    return (
      <p className={NOTE}>
        <Glyph icon={WORKTREE_ICON} size={12} className="shrink-0 text-icon" />
        <span className="min-w-0 truncate">
          <Trans
            t={t}
            i18nKey={named ? 'worktree.noteMultiNamed' : 'worktree.noteMultiAuto'}
            count={selectedRepoCount}
            components={{ branch: code(named ? branch : '') }}
          />
        </span>
      </p>
    )
  }

  if (!status) return <p aria-hidden className={NOTE} />
  const current = currentBase(status)
  const base = picked ?? current
  if (!base) return <p aria-hidden className={NOTE} />
  // Only the current branch's or commit's oid is known here.
  const oid = base === current ? status.head.oid : null
  const detached = !status.head.branch && base === status.head.oid
  const key = named
    ? oid && !detached
      ? 'worktree.noteNamedAt'
      : 'worktree.noteNamed'
    : oid && !detached
      ? 'worktree.noteAutoAt'
      : 'worktree.noteAuto'
  return (
    <p className={NOTE}>
      <Glyph icon={WORKTREE_ICON} size={12} className="shrink-0 text-icon" />
      <span className="min-w-0 truncate">
        <Trans
          t={t}
          i18nKey={key}
          components={{
            base: detached ? code(shortOid(base)) : <b className="font-medium">{base}</b>,
            oid: code(oid ? shortOid(oid) : ''),
            branch: code(named ? branch : ''),
          }}
        />
      </span>
    </p>
  )
}
