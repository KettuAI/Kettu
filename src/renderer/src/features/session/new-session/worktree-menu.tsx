import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
  type ReactNode,
} from 'react'
import { AnimatePresence, motion, type Variants } from 'motion/react'
import {
  Add01Icon,
  Alert02Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  CloudIcon,
  FolderLinksIcon,
  GitBranchIcon,
  GitCommitIcon,
  LinkSquare02Icon,
  Search01Icon,
  SparklesIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { Trans } from '@renderer/components/trans'
import {
  applyBranchTemplatePrefix,
  branchProblem,
  branchTemplateProblem,
  splitBranchTemplatePrefix,
} from '@shared/branch-name'
import {
  resolveWorktreeBranchActions,
  type DraftWorkspaceWhere,
  type ExistingWorktreeSelection,
  type WorktreeBranchResolution,
} from '@shared/existing-worktree'
import type { BranchInfo, BranchList, GitStatus, ProjectWorktreeSettings } from '@shared/git'
import { createImeCompositionGuard } from '@shared/ime-guard'
import type { WorkspaceWhere } from '@shared/worktree-workspace'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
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
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { Glyph } from '@renderer/features/shell/glyph'
import { basename, shortAgo } from '@renderer/lib/format'
import { attachGlideFill, supportsFineHover, type GlideFillOptions } from '@renderer/lib/glide-fill'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { hostOfPath, hostPath, onHost } from '@renderer/lib/host-paths'
import { glide } from '@renderer/lib/motion'
import { useNow } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { openGitDialog, useGitStore } from '@renderer/stores/git'
import { useHostSupportsExistingWorktree, useTerminalAllowed } from '@renderer/stores/hosts'
import { sameRepoPath } from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { sessionTitle, useSessionsStore } from '@renderer/stores/sessions'
import { openSession } from '@renderer/stores/view'
import { prefersReducedMotion } from '@renderer/stores/settings'
import {
  chooseBase,
  chooseWorktreeRepositories,
  keepDefaultRepositories,
  keepTemplate,
  keepWorktreeSettings,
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
import { currentBase, useGitStatus, useWorktreeStatus } from './worktree-base'
import {
  buildWorktreeBaseGroups,
  resolveSelectedWorktreeRepos,
  resolveWorktreeBaseInfo,
  resolveWorktreeBaseRepo,
  type WorktreeBaseGroup,
  type WorktreeRepoCandidate,
} from './worktree-repos'

type Page = 'home' | 'base' | 'name' | 'branch'
type Where = WorkspaceWhere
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
  where,
  onChangeWhere,
  existingWorktree = null,
  onSelectExistingWorktree,
  onPickExistingWorktree,
  ownerProjectPath,
  multiRepo = false,
  plainRoot = false,
  repoCandidates,
}: {
  projectPath: string
  status: GitStatus | null
  where: DraftWorkspaceWhere
  onChangeWhere: (next: Where) => void
  /** Pre-selected existing live worktree available to switch to or back to in this draft. */
  existingWorktree?: ExistingWorktreeSelection | null
  /** Switches the current draft back to `existingWorktree`. */
  onSelectExistingWorktree?: () => void
  /** Picks a different existing worktree from the local branch switcher. */
  onPickExistingWorktree?: (selection: ExistingWorktreeSelection) => void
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
  const hostSupportsExistingWorktree = useHostSupportsExistingWorktree(hostOfPath(projectPath))
  const template = useWorktreeChoice((s) => s.template[projectPath])
  const userPickedRepos = useWorktreeChoice((s) => s.repositories[settingsPath])
  const defaultRepoSetting = useWorktreeChoice((s) => s.defaultRepositories[settingsPath])
  const runningGit = useGitStore((s) => s.running[projectPath] ?? null)
  const runningLocal = useSessionsStore((s) => runningLocalSessionsCount(s.byId, projectPath))
  const [open, setOpen] = useState(false)
  const [page, setPage] = useState<Page>('home')
  const [into, setInto] = useState(1)
  const [read, setRead] = useState<{ repoPath: string; loaded: Loaded } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [switchingState, setSwitchingState] = useState<{
    projectPath: string
    branch: string
  } | null>(null)
  const [failureState, setFailureState] = useState<{
    projectPath: string
    failure: LocalBranchSwitchFailure
  } | null>(null)
  const [prefixSaveError, setPrefixSaveError] = useState<string | null>(null)
  const openRef = useRef(open)
  const pageRef = useRef(page)
  const saveSeqRef = useRef(0)
  const cancelPrefixEditRef = useRef<(() => boolean) | null>(null)
  const cancelBranchActionRef = useRef<(() => boolean) | null>(null)
  useEffect(() => {
    openRef.current = open
  }, [open])
  useEffect(() => {
    pageRef.current = page
  }, [page])

  const candidates = repoCandidates ?? NO_REPO_CANDIDATES
  const selectedRepos = useMemo(
    () =>
      multiRepo
        ? resolveSelectedWorktreeRepos(candidates, userPickedRepos, defaultRepoSetting)
        : [],
    [multiRepo, candidates, userPickedRepos, defaultRepoSetting],
  )

  const isExisting = where === 'existing' && existingWorktree !== null
  const worktree = where === 'worktree'
  const baseRepoPath = useMemo(
    () => resolveWorktreeBaseRepo({ projectPath, multiRepo, selectedRepos }),
    [projectPath, multiRepo, selectedRepos],
  )
  const hasBaseTarget = multiRepo ? baseRepoPath !== null : status !== null && baseRepoPath !== null
  const storeBaseStatus = useWorktreeStatus(baseRepoPath ?? '')
  const baseStatus =
    !hasBaseTarget || !baseRepoPath
      ? null
      : sameRepoPath(baseRepoPath, projectPath)
        ? (status ?? storeBaseStatus)
        : storeBaseStatus
  const picked = useWorktreeChoice((s) =>
    hasBaseTarget && baseRepoPath ? (s.base[baseRepoPath] ?? null) : null,
  )

  const branchesRepoPath = worktree
    ? hasBaseTarget
      ? baseRepoPath
      : null
    : status
      ? projectPath
      : null
  const branchesStatus = worktree ? baseStatus : status
  const branchesHeadKey = branchesStatus
    ? `${branchesStatus.head.branch ?? ''}\0${branchesStatus.head.oid ?? ''}`
    : ''

  // The last list read stays while it is read again, but never another repository's.
  const loaded =
    branchesRepoPath && read && sameRepoPath(read.repoPath, branchesRepoPath) ? read.loaded : null
  const baseLoaded = worktree ? loaded : null

  const rawLocalStatus = useGitStatus(status ? '' : projectPath)
  const localStatus = status ?? rawLocalStatus
  const localCurrent = status ? currentBase(status) : null
  const baseInfo = useMemo(
    () =>
      hasBaseTarget
        ? resolveWorktreeBaseInfo({
            repoPath: baseRepoPath,
            status: baseStatus,
            candidates,
            list: baseLoaded?.list ?? null,
          })
        : { current: null, detached: false },
    [hasBaseTarget, baseRepoPath, baseStatus, candidates, baseLoaded],
  )
  const worktreeCurrent = baseInfo.current
  const base = picked ?? worktreeCurrent
  const switchingBranch = switchingState?.projectPath === projectPath ? switchingState.branch : null
  const switchError = failureState?.projectPath === projectPath ? failureState.failure : null
  const switchBusy = switchingBranch !== null || runningGit !== null

  useEffect(() => {
    if (!open || !branchesRepoPath) return
    let live = true
    host('git.branches', { projectPath: branchesRepoPath }).then(
      (list) => live && setRead({ repoPath: branchesRepoPath, loaded: { list, error: null } }),
      (error: unknown) =>
        live &&
        setRead({
          repoPath: branchesRepoPath,
          loaded: { list: null, error: errorMessage(error) },
        }),
    )
    return () => {
      live = false
    }
  }, [open, branchesRepoPath, branchesHeadKey, attempt])

  // Read again on each opening, since the project's settings may have changed it; a branch named
  // for the send needs it even while closed.
  const needTemplate = worktree && (open || template === undefined)
  useEffect(() => {
    if (!needTemplate) return
    let live = true
    const seq = saveSeqRef.current
    host('projects.worktreeSettings', { path: settingsPath }).then(
      (settings) => {
        if (!live || saveSeqRef.current !== seq) return
        keepWorktreeSettings(settingsPath, settings)
        keepTemplate(projectPath, settings.branchTemplate)
        if (settingsPath !== projectPath) keepTemplate(settingsPath, settings.branchTemplate)
        keepDefaultRepositories(settingsPath, settings.repositories)
      },
      (error: unknown) =>
        live && saveSeqRef.current === seq && templateFailed(projectPath, errorMessage(error)),
    )
    return () => {
      live = false
    }
  }, [needTemplate, projectPath, settingsPath])

  const handleSaveTemplate = useCallback(
    async (nextTemplate: string): Promise<boolean> => {
      const store = useWorktreeChoice.getState()
      const prevTemplate = store.template[projectPath]
      if (nextTemplate === prevTemplate) return true
      const seq = ++saveSeqRef.current
      const projectFolders = useProjectsStore
        .getState()
        .projects.find((item) => item.path === settingsPath)?.folders
      const applyLocalTemplate = (value: string) => {
        keepTemplate(projectPath, value)
        if (settingsPath !== projectPath) keepTemplate(settingsPath, value)
        for (const folder of projectFolders ?? []) {
          keepTemplate(folder, value)
        }
      }
      applyLocalTemplate(nextTemplate)
      setPrefixSaveError(null)
      try {
        const baseSettings: ProjectWorktreeSettings =
          store.settings[settingsPath] ??
          (await host('projects.worktreeSettings', { path: settingsPath }))
        const nextSettings: ProjectWorktreeSettings = {
          ...baseSettings,
          branchTemplate: nextTemplate,
        }
        await host('projects.setWorktreeSettings', { path: settingsPath, settings: nextSettings })
        if (saveSeqRef.current === seq) {
          keepWorktreeSettings(settingsPath, nextSettings)
          applyLocalTemplate(nextSettings.branchTemplate)
        }
        return true
      } catch (failure) {
        if (saveSeqRef.current !== seq) return false
        if (prevTemplate !== undefined) applyLocalTemplate(prevTemplate)
        const message =
          errorCode(failure) === 'forbidden'
            ? t('worktree.prefixForbidden')
            : t('worktree.prefixSaveFailed', { message: errorMessage(failure).split('\n')[0] })
        if (openRef.current && pageRef.current === 'name') {
          setPrefixSaveError(message)
        } else {
          toast(message, undefined, { tone: 'warning' })
        }
        return false
      }
    },
    [projectPath, settingsPath, t],
  )

  const go = (next: Page) => {
    setInto(next === 'home' ? -1 : 1)
    setPage(next)
  }
  const localLabel = (value: string | null): string =>
    localStatus && value && value === localStatus.head.oid && !localStatus.head.branch
      ? shortOid(value)
      : (value ?? '')
  const localBranch = localStatus ? localLabel(currentBase(localStatus)) : ''
  const localDetached = Boolean(
    localStatus && !localStatus.head.branch && (localStatus.head.detached || localStatus.head.oid),
  )
  const localIcon = localDetached ? GitCommitIcon : GitBranchIcon
  const baseLabel = (value: string | null): string =>
    baseStatus && value && value === baseStatus.head.oid && !baseStatus.head.branch
      ? shortOid(value)
      : (value ?? '')
  const activePage: Page =
    page === 'branch' && !status
      ? 'home'
      : page === 'base' && (!hasBaseTarget || !baseRepoPath)
        ? 'home'
        : page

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

  return (
    <Popover
      open={open}
      onOpenChange={(next, details) => {
        if (!next && details.reason === 'escape-key' && page !== 'home') {
          details.cancel()
          if (page === 'name' && cancelPrefixEditRef.current?.()) {
            return
          }
          if (page === 'branch' && cancelBranchActionRef.current?.()) {
            return
          }
          go('home')
          return
        }
        if (next) {
          setPage('home')
          setInto(1)
          setFailureState(null)
          setPrefixSaveError(null)
        }
        setOpen(next)
      }}
    >
      <PopoverTrigger
        render={
          <button
            type="button"
            aria-label={t('worktree.where')}
            data-existing-worktree={isExisting ? '' : undefined}
            className="ui-as-tray-link kettu-tray-link--branch"
          />
        }
      >
        <Glyph icon={isExisting || worktree ? WORKTREE_ICON : localIcon} size={13} />
        <span className="kettu-tray-link__text">
          {isExisting ? (
            <Trans
              t={t}
              i18nKey="worktree.existingTrigger"
              values={{ branch: existingWorktree.branch }}
              components={{ name: <span className="font-mono" /> }}
            />
          ) : worktree && multiRepo ? (
            t('worktree.newMultiTrigger', { count: selectedRepos.length })
          ) : worktree && status ? (
            <Trans
              t={t}
              i18nKey="worktree.newTrigger"
              values={{ branch: baseLabel(base) }}
              components={{ name: <span className="font-mono" /> }}
            />
          ) : localBranch ? (
            <span className="font-mono">{localBranch}</span>
          ) : (
            t('worktree.local')
          )}
        </span>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="center"
        sideOffset={8}
        collisionPadding={12}
        className="w-85 max-w-[calc(100vw-24px)] gap-0 p-0"
      >
        <Pages page={activePage} into={into}>
          {activePage === 'home' ? (
            <Home
              projectPath={projectPath}
              status={status}
              where={where}
              existingWorktree={existingWorktree}
              hasBaseTarget={hasBaseTarget}
              baseStatus={baseStatus}
              baseCurrent={worktreeCurrent}
              baseDetached={baseInfo.detached}
              base={base}
              localBranch={localBranch}
              localIcon={localIcon}
              localLabel={localLabel}
              baseLabel={baseLabel}
              loaded={baseLoaded}
              showBaseOid={!multiRepo || selectedRepos.length <= 1}
              runningLocal={runningLocal}
              switchingBranch={switchingBranch}
              multiRepo={multiRepo}
              plainRoot={plainRoot}
              candidates={candidates}
              selectedRepos={selectedRepos}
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
                onChangeWhere(next)
              }}
              onSelectExistingWorktree={
                onSelectExistingWorktree
                  ? () => {
                      setFailureState(null)
                      onSelectExistingWorktree()
                    }
                  : undefined
              }
              onPage={(next) => {
                if (next === 'branch') setFailureState(null)
                if (next === 'name') setPrefixSaveError(null)
                go(next)
              }}
            />
          ) : activePage === 'branch' && status ? (
            <LocalBranchPage
              projectPath={projectPath}
              status={status}
              loaded={loaded}
              runningLocal={runningLocal}
              switchingBranch={switchingBranch}
              busy={switchBusy}
              switchError={switchError}
              hostSupportsExistingWorktree={
                hostSupportsExistingWorktree && onPickExistingWorktree !== undefined
              }
              cancelActionRef={cancelBranchActionRef}
              onRetry={() => {
                setRead(null)
                setAttempt((n) => n + 1)
              }}
              onBack={() => {
                setFailureState(null)
                go('home')
              }}
              onSwitch={(branch, create) => void handleLocalSwitch(branch, create)}
              onPickExistingWorktree={(selection) => {
                onPickExistingWorktree?.(selection)
                setFailureState(null)
                go('home')
              }}
              onOpenWorktreeSession={(sessionId, sessionProjectPath) => {
                setOpen(false)
                openSession(sessionId, sessionProjectPath)
              }}
              onUseWorktree={() => {
                if (switchError && !switchError.create) {
                  chooseBase(
                    projectPath,
                    switchError.branch === localCurrent ? null : switchError.branch,
                  )
                }
                setFailureState(null)
                onChangeWhere('worktree')
                go('home')
              }}
              onShowLog={() => {
                setOpen(false)
                openGitDialog(projectPath, { kind: 'log' })
              }}
            />
          ) : activePage === 'base' && hasBaseTarget && baseRepoPath ? (
            <BasePage
              current={worktreeCurrent}
              detached={baseInfo.detached}
              base={base}
              loaded={baseLoaded}
              label={baseLabel}
              onRetry={() => {
                setRead(null)
                setAttempt((n) => n + 1)
              }}
              onBack={() => go('home')}
              onChoose={(value) => {
                chooseBase(baseRepoPath, value === worktreeCurrent ? null : value)
                go('home')
              }}
            />
          ) : (
            <NamePage
              projectPath={projectPath}
              settingsPath={settingsPath}
              saveError={prefixSaveError}
              onClearSaveError={() => setPrefixSaveError(null)}
              onSaveTemplate={handleSaveTemplate}
              cancelPrefixRef={cancelPrefixEditRef}
              onBack={() => go('home')}
            />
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
  existingWorktree,
  hasBaseTarget,
  baseStatus,
  baseCurrent,
  baseDetached,
  base,
  localBranch,
  localIcon,
  localLabel,
  baseLabel,
  loaded,
  showBaseOid,
  runningLocal,
  switchingBranch,
  multiRepo,
  plainRoot,
  candidates,
  selectedRepos,
  onToggleRepo,
  onSelectAllRepos,
  onClearRepos,
  onChangeWhere,
  onSelectExistingWorktree,
  onPage,
}: {
  projectPath: string
  status: GitStatus | null
  where: DraftWorkspaceWhere
  existingWorktree: ExistingWorktreeSelection | null
  hasBaseTarget: boolean
  baseStatus: GitStatus | null
  baseCurrent: string | null
  baseDetached: boolean
  base: string | null
  localBranch: string
  localIcon: IconSvgElement
  localLabel: (value: string | null) => string
  baseLabel: (value: string | null) => string
  loaded: Loaded
  showBaseOid: boolean
  runningLocal: number
  switchingBranch: string | null
  multiRepo: boolean
  plainRoot: boolean
  candidates: readonly WorktreeRepoCandidate[]
  selectedRepos: readonly string[]
  onToggleRepo: (repoPath: string, checked: boolean) => void
  onSelectAllRepos: () => void
  onClearRepos: () => void
  onChangeWhere: (next: Where) => void
  onSelectExistingWorktree?: () => void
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
  const kind = hasBaseTarget ? baseKind(base, baseCurrent, baseDetached, loaded) : 'branch'
  const oid = hasBaseTarget ? baseOid(base, baseStatus, loaded) : null
  const frame = template === undefined ? null : slugFrame(template)
  const invalid = !!branch && branchProblem(branch) !== null

  const localOptionLabel = localBranch || t('worktree.local')
  const isExisting = where === 'existing' && existingWorktree !== null

  return (
    <>
      <SegmentedControl<DraftWorkspaceWhere>
        aria-label={t('worktree.where')}
        variant="tray"
        fullWidth
        value={where}
        onChange={(next) => {
          if (next === 'local' || next === 'worktree') onChangeWhere(next)
        }}
        options={[
          {
            value: 'local',
            label: (
              <span className="block min-w-0 truncate" title={localOptionLabel}>
                {localOptionLabel}
              </span>
            ),
            icon: <Glyph icon={localIcon} size={15} />,
          },
          {
            value: 'worktree',
            label: t('worktree.new'),
            icon: <Glyph icon={WORKTREE_ICON} size={15} />,
          },
        ]}
      />
      {existingWorktree && onSelectExistingWorktree && (
        <button
          type="button"
          data-slot="existing-worktree-row"
          data-active={isExisting ? '' : undefined}
          aria-pressed={isExisting}
          onClick={onSelectExistingWorktree}
          className={cn(
            'mt-1.5 flex w-full min-w-0 cursor-default items-center gap-2 rounded-lg px-2.5 py-2 text-left transition-colors outline-hidden select-none',
            isExisting
              ? 'bg-(--control-on-tint) text-(--control-on)'
              : 'text-primary shadow-card hover:bg-hover focus-visible:bg-hover',
          )}
        >
          <Glyph
            icon={WORKTREE_ICON}
            size={14}
            className={cn('shrink-0', isExisting ? 'text-(--control-on)' : 'text-icon')}
          />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate font-mono text-code font-medium">
                {existingWorktree.branch}
              </span>
              <span
                className={cn(
                  'shrink-0 text-caption',
                  isExisting ? 'text-(--control-on) opacity-85' : 'text-tertiary',
                )}
              >
                {t('worktree.existingBadge')}
              </span>
            </span>
            <span
              className={cn(
                'truncate font-mono text-caption',
                isExisting ? 'text-(--control-on) opacity-75' : 'text-tertiary',
              )}
              title={hostPath(existingWorktree.path)}
            >
              {basename(hostPath(existingWorktree.path))}
            </span>
          </span>
          {isExisting && (
            <Glyph icon={Tick02Icon} size={14} className="shrink-0 text-(--control-on)" />
          )}
        </button>
      )}
      {isExisting ? (
        <p className="px-1.5 pt-2 pb-0.75 text-meta text-tertiary">{t('worktree.existingHint')}</p>
      ) : where === 'local' ? (
        <>
          {status && (
            <div
              ref={attachWorktreeRowsGlide}
              className="relative isolate mt-1.5 overflow-hidden rounded-lg shadow-card [--glide-fill-bg:var(--bg-hover)]"
            >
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
                <TruncatedTooltipText
                  text={localLabel(currentBase(status))}
                  mono
                  className="min-w-0 truncate font-mono text-code"
                />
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
            <WorktreeRepoChecklist
              candidates={candidates}
              selectedRepos={selectedRepos}
              onToggleRepo={onToggleRepo}
              onSelectAllRepos={onSelectAllRepos}
              onClearRepos={onClearRepos}
              className="mt-1.5"
            />
          )}
          <div
            ref={attachWorktreeRowsGlide}
            className="relative isolate mt-1.5 overflow-hidden rounded-lg shadow-card [--glide-fill-bg:var(--bg-hover)]"
          >
            {hasBaseTarget && (
              <Row
                label={t('worktree.basedOn')}
                dataSlot="worktree-base-row"
                onClick={() => onPage('base')}
              >
                <Glyph icon={KIND_ICONS[kind]} size={13} className="shrink-0 text-icon" />
                <TruncatedTooltipText
                  text={baseLabel(base)}
                  mono
                  className="min-w-0 truncate font-mono text-code"
                />
                {showBaseOid && oid && kind !== 'commit' && (
                  <span className="shrink-0 font-mono text-code text-tertiary">
                    {shortOid(oid)}
                  </span>
                )}
              </Row>
            )}
            <Row
              label={t('worktree.branch')}
              dataSlot="worktree-name-row"
              onClick={() => onPage('name')}
              divided={hasBaseTarget}
            >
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
                  {frame && (frame.before || frame.after('')) ? (
                    <span className="min-w-0 truncate font-mono text-code text-tertiary">
                      {frame.before}…{frame.after('')}
                    </span>
                  ) : (
                    <span className="min-w-0 truncate text-meta text-tertiary">
                      {t('worktree.autoHint')}
                    </span>
                  )}
                </>
              )}
            </Row>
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

/** 仅在单行文本实际发生省略截断时弹出应用内 Tooltip，避免未截断短文本悬停出现多余浮层。 */
function TruncatedTooltipText({
  text,
  className,
  dataSlot,
  mono = false,
}: {
  text: string
  className?: string
  dataSlot?: string
  mono?: boolean
}) {
  const ref = useRef<HTMLSpanElement>(null)
  const [open, setOpen] = useState(false)
  return (
    <Tooltip
      open={open}
      onOpenChange={(next) => {
        const el = ref.current
        // 留 1px 容差，避免亚像素渲染下未截断文本误弹出浮层。
        setOpen(next && !!el && el.scrollWidth > el.clientWidth + 1)
      }}
    >
      <TooltipTrigger render={<span ref={ref} data-slot={dataSlot} className={className} />}>
        {text}
      </TooltipTrigger>
      <TooltipContent side="top">
        <span className={cn('break-all', mono && 'font-mono')}>{text}</span>
      </TooltipContent>
    </Tooltip>
  )
}

const WORKTREE_REPO_LIST_GLIDE: GlideFillOptions = {
  resolve: (target) => target.closest('[data-slot="worktree-repo-row"]') ?? undefined,
  followFocus: true,
}

const WORKTREE_ROWS_GLIDE: GlideFillOptions = {
  resolve: (target) => {
    const row = target.closest(
      '[data-slot="local-branch-row"], [data-slot="worktree-base-row"], [data-slot="worktree-name-row"]',
    )
    if (row) return row.matches(':disabled') ? null : row
    return undefined
  },
  followFocus: true,
}

const WORKTREE_ACTIONS_GLIDE: GlideFillOptions = {
  resolve: (target) =>
    target.closest('[data-slot="worktree-action-open"], [data-slot="worktree-action-new"]') ??
    undefined,
  followFocus: true,
}

function attachWorktreeActionsGlide(el: HTMLDivElement | null): (() => void) | void {
  if (!el || !supportsFineHover()) return
  return attachGlideFill(el, WORKTREE_ACTIONS_GLIDE)
}

function attachWorktreeRepoListGlide(el: HTMLDivElement | null): (() => void) | void {
  if (!el || !supportsFineHover()) return
  return attachGlideFill(el, WORKTREE_REPO_LIST_GLIDE)
}

function attachWorktreeRowsGlide(el: HTMLDivElement | null): (() => void) | void {
  if (!el || !supportsFineHover()) return
  return attachGlideFill(el, WORKTREE_ROWS_GLIDE)
}

/** Shared multi-repository checklist used by WorktreeMenu and workflow suggestion cards. */
export function WorktreeRepoChecklist({
  candidates,
  selectedRepos,
  onToggleRepo,
  onSelectAllRepos,
  onClearRepos,
  className,
}: {
  candidates: readonly WorktreeRepoCandidate[]
  selectedRepos: readonly string[]
  onToggleRepo: (repoPath: string, checked: boolean) => void
  onSelectAllRepos: () => void
  onClearRepos: () => void
  className?: string
}) {
  const { t } = useTranslation('session')
  return (
    <div
      data-slot="worktree-repo-picker"
      className={cn('overflow-hidden rounded-lg shadow-card', className)}
    >
      <div className="flex h-7 items-center justify-between gap-2 border-b border-subtle px-2.5 text-hint font-semibold text-tertiary">
        <span className="min-w-0 truncate">{t('worktree.reposHeading')}</span>
        <span className="flex shrink-0 items-center gap-2 font-normal">
          {candidates.length > 1 && (
            <button
              type="button"
              onClick={() =>
                selectedRepos.length === candidates.length ? onClearRepos() : onSelectAllRepos()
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
      <div
        ref={attachWorktreeRepoListGlide}
        className="relative isolate max-h-44 overflow-x-hidden overflow-y-auto overscroll-contain p-1 [--glide-fill-bg:var(--bg-hover)]"
      >
        {candidates.map((repo) => {
          const checked = selectedRepos.some((item) => sameRepoPath(item, repo.path))
          return (
            <WorktreeRepoRow
              key={repo.path}
              repo={repo}
              checked={checked}
              cwdSuffix={t('worktree.cwdSuffix')}
              onToggle={(next) => onToggleRepo(repo.path, next)}
            />
          )
        })}
      </div>
      <div className="flex items-center justify-between gap-2 border-t border-subtle px-2.5 py-1.25 text-caption text-tertiary">
        <span className="min-w-0 truncate">{t('worktree.defaultLimitHint')}</span>
        <span className="shrink-0">{t('worktree.sameBranch')}</span>
      </div>
    </div>
  )
}

/** 多仓库工作树选择行：保障左侧项目名与当前目录标记优先展示，右侧 HEAD 分支名可控截断并在省略时弹出完整提示。 */
function WorktreeRepoRow({
  repo,
  checked,
  cwdSuffix,
  onToggle,
}: {
  repo: WorktreeRepoCandidate
  checked: boolean
  cwdSuffix: string
  onToggle: (checked: boolean) => void
}) {
  const branchName = repo.branch ?? 'HEAD'
  return (
    <label
      data-slot="worktree-repo-row"
      className="flex h-7.5 w-full min-w-0 cursor-pointer items-center gap-2 rounded-md px-1.75 text-control text-primary select-none hover:bg-hover"
    >
      <Checkbox checked={checked} onCheckedChange={(next) => onToggle(Boolean(next))} />
      <span data-slot="worktree-repo-identity" className="flex min-w-0 flex-1 items-center gap-1">
        <TruncatedTooltipText
          text={repo.name}
          dataSlot="worktree-repo-name"
          className={cn('min-w-0 truncate', repo.isCwd && 'font-medium')}
        />
        {repo.isCwd && (
          <span
            data-slot="worktree-repo-cwd"
            className="shrink-0 font-mono text-caption text-tertiary"
          >
            {cwdSuffix}
          </span>
        )}
      </span>
      <TruncatedTooltipText
        text={branchName}
        dataSlot="worktree-repo-branch"
        mono
        className="min-w-0 max-w-[40%] shrink-0 truncate font-mono text-hint text-tertiary"
      />
    </label>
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

function PageHeader({ title, onBack }: { title: string; onBack: () => void }) {
  const { t } = useTranslation('session')
  return (
    <div className="mb-0.5 grid h-8 grid-cols-[28px_1fr_28px] items-center">
      <Button variant="ghost" size="icon-sm" aria-label={t('worktree.back')} onClick={onBack}>
        <Glyph icon={ArrowLeft01Icon} size={15} />
      </Button>
      <span className="truncate text-center text-menu font-medium">{title}</span>
    </div>
  )
}

function LocalBranchPage({
  projectPath,
  status,
  loaded,
  runningLocal,
  switchingBranch,
  busy,
  switchError,
  hostSupportsExistingWorktree,
  cancelActionRef,
  onRetry,
  onBack,
  onSwitch,
  onPickExistingWorktree,
  onOpenWorktreeSession,
  onUseWorktree,
  onShowLog,
}: {
  projectPath: string
  status: GitStatus
  loaded: Loaded
  runningLocal: number
  switchingBranch: string | null
  busy: boolean
  switchError: LocalBranchSwitchFailure | null
  hostSupportsExistingWorktree: boolean
  cancelActionRef: RefObject<(() => boolean) | null>
  onRetry: () => void
  onBack: () => void
  onSwitch: (branch: string, create: boolean) => void
  onPickExistingWorktree: (selection: ExistingWorktreeSelection) => void
  onOpenWorktreeSession: (sessionId: string, projectPath: string) => void
  onUseWorktree: () => void
  onShowLog: () => void
}) {
  const { t } = useTranslation('session')
  const { t: tg } = useTranslation('git')
  const now = useNow()
  const { contains } = useComboboxFilter()
  const [query, setQuery] = useState('')
  const [pickedWorktree, setPickedWorktree] = useState<{
    branch: BranchInfo
    resolution: WorktreeBranchResolution
  } | null>(null)
  const input = useRef<HTMLInputElement>(null)
  const list = loaded?.list ?? null
  const hostId = hostOfPath(projectPath)
  const pickedWorktreeRef = useRef(pickedWorktree)
  useLayoutEffect(() => {
    pickedWorktreeRef.current = pickedWorktree
  }, [pickedWorktree])

  useEffect(() => {
    cancelActionRef.current = () => {
      if (pickedWorktreeRef.current === null) return false
      setPickedWorktree(null)
      return true
    }
    return () => {
      cancelActionRef.current = null
    }
  }, [cancelActionRef])

  // Focused without scrolling, since the page is still sliding into the clipped popover.
  useEffect(() => {
    if (list && pickedWorktree === null) input.current?.focus({ preventScroll: true })
  }, [list, pickedWorktree])

  const model = useMemo(
    () => (list ? buildLocalBranchModel(list, status, query) : null),
    [list, status, query],
  )
  const openSessionId = pickedWorktree?.resolution.openSession?.id ?? null
  const openSessionSummary = useSessionsStore((s) =>
    openSessionId ? s.byId[openSessionId] : undefined,
  )

  if (pickedWorktree) {
    const openTarget = pickedWorktree.resolution.openSession
    const newTarget = pickedWorktree.resolution.newSessionTarget
    const openLabel = openSessionSummary
      ? sessionTitle(openSessionSummary)
      : (openTarget?.title ?? null)
    const rawFolder = pickedWorktree.branch.worktree ? hostPath(pickedWorktree.branch.worktree) : ''
    return (
      <>
        <PageHeader title={pickedWorktree.branch.name} onBack={() => setPickedWorktree(null)} />
        {rawFolder && (
          <p className="mb-1 truncate px-2 font-mono text-caption text-tertiary" title={rawFolder}>
            {rawFolder}
          </p>
        )}
        <div
          ref={attachWorktreeActionsGlide}
          data-slot="local-branch-worktree-actions"
          className="relative isolate flex flex-col gap-0.5 pb-0.5 [--glide-fill-bg:var(--bg-hover)]"
        >
          <button
            type="button"
            autoFocus={Boolean(openTarget)}
            disabled={!openTarget}
            data-slot="worktree-action-open"
            onClick={() => {
              if (openTarget) onOpenWorktreeSession(openTarget.id, openTarget.projectPath)
            }}
            className="flex h-8 w-full min-w-0 cursor-default items-center gap-2 rounded-lg px-2 text-left text-control text-primary outline-hidden select-none focus-visible:bg-hover disabled:pointer-events-none disabled:opacity-45"
          >
            <Glyph icon={LinkSquare02Icon} size={14} className="shrink-0 text-secondary" />
            <span className="shrink-0">{tg('switcher.openWorktreeSession')}</span>
            {openLabel && (
              <span className="ml-auto min-w-0 truncate pl-2 text-hint text-tertiary">
                {openLabel}
              </span>
            )}
          </button>
          <button
            type="button"
            autoFocus={!openTarget}
            disabled={!newTarget}
            data-slot="worktree-action-new"
            onClick={() => {
              if (newTarget) {
                onPickExistingWorktree({
                  path: newTarget.worktreePath,
                  branch: newTarget.branch,
                })
              }
            }}
            className="flex h-8 w-full min-w-0 cursor-default items-center gap-2 rounded-lg px-2 text-left text-control text-primary outline-hidden select-none focus-visible:bg-hover disabled:pointer-events-none disabled:opacity-45"
          >
            <Glyph icon={Add01Icon} size={14} className="shrink-0 text-secondary" />
            <span className="min-w-0 truncate">{tg('switcher.newSessionInWorktree')}</span>
          </button>
        </div>
      </>
    )
  }

  return (
    <>
      <PageHeader title={t('worktree.switchBranch')} onBack={onBack} />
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
            const picked = model.byName.get(value)
            if (picked?.worktree) {
              if (!hostSupportsExistingWorktree) return
              const resolution = resolveWorktreeBranchActions({
                branchName: picked.name,
                qualifiedWorktreeFolder: onHost(hostId, picked.worktree),
                sessions: Object.values(useSessionsStore.getState().byId),
                hostSupportsExistingWorktree,
              })
              if (resolution.mode === 'actions') {
                setPickedWorktree({ branch: picked, resolution })
              }
              return
            }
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
                        const actionableWorktree =
                          occupied &&
                          hostSupportsExistingWorktree &&
                          Boolean(
                            branch?.worktree &&
                            resolveWorktreeBranchActions({
                              branchName: branch.name,
                              qualifiedWorktreeFolder: onHost(hostId, branch.worktree),
                              sessions: Object.values(useSessionsStore.getState().byId),
                              hostSupportsExistingWorktree,
                            }).mode === 'actions',
                          )
                        const at = branch?.committedAt ?? null
                        return (
                          <ComboboxItem
                            key={name}
                            value={name}
                            disabled={(occupied && !actionableWorktree) || busy}
                            title={
                              branch?.worktree
                                ? t('worktree.checkedOutIn', {
                                    branch: name,
                                    folder: branch.worktree,
                                  })
                                : name
                            }
                            className={cn(
                              'h-7.5 gap-2 text-control',
                              occupied && !actionableWorktree && 'data-disabled:opacity-65',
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

function BasePage({
  current,
  detached,
  base,
  loaded,
  label,
  onRetry,
  onBack,
  onChoose,
}: {
  current: string | null
  detached: boolean
  base: string | null
  loaded: Loaded
  label: (value: string | null) => string
  onRetry: () => void
  onBack: () => void
  onChoose: (value: string) => void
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

  const times = useMemo(() => {
    const map = new Map<string, number | null>()
    for (const b of list?.branches ?? []) map.set(b.name, b.committedAt)
    for (const b of list?.remoteBranches ?? []) map.set(b.name, b.committedAt)
    return map
  }, [list])
  const groups = useMemo(
    () => (list ? buildWorktreeBaseGroups(list, current, base) : []),
    [list, current, base],
  )

  return (
    <>
      <PageHeader title={t('worktree.basedOn')} onBack={onBack} />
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
            {(group: WorktreeBaseGroup) =>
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
                      const commit = detached && name === current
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
                          <span
                            className="min-w-0 truncate font-mono text-code"
                            title={label(name)}
                          >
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

function NamePage({
  projectPath,
  settingsPath,
  saveError,
  onClearSaveError,
  onSaveTemplate,
  cancelPrefixRef,
  onBack,
}: {
  projectPath: string
  settingsPath: string
  saveError: string | null
  onClearSaveError: () => void
  onSaveTemplate: (nextTemplate: string) => Promise<boolean>
  cancelPrefixRef: RefObject<(() => boolean) | null>
  onBack: () => void
}) {
  const { t } = useTranslation('session')
  const slug = useWorktreeChoice((s) => s.slug)
  const template = useWorktreeChoice((s) => s.template[projectPath])
  const failed = useWorktreeChoice((s) => s.templateError[projectPath] ?? null)
  const remote = hostOfPath(settingsPath) !== null
  const allowed = useTerminalAllowed(settingsPath) || !remote
  const input = useRef<HTMLInputElement>(null)
  const prefixInput = useRef<HTMLInputElement>(null)
  const parts = useMemo(
    () => (template === undefined ? null : splitBranchTemplatePrefix(template)),
    [template],
  )
  const canEditPrefix = Boolean(parts?.editable && !failed && allowed)
  const [prefixDraft, setPrefixDraft] = useState(() => parts?.prefix ?? '')
  const [prefixDirty, setPrefixDirty] = useState(false)
  const [ime] = useState(createImeCompositionGuard)
  const mountedRef = useRef(true)
  const displayedPrefix = prefixDirty ? prefixDraft : (parts?.prefix ?? '')

  const effectiveTemplate = useMemo(() => {
    if (template === undefined) return undefined
    if (!canEditPrefix || !prefixDirty) return template
    return applyBranchTemplatePrefix(template, displayedPrefix)
  }, [template, canEditPrefix, prefixDirty, displayedPrefix])

  const frame = effectiveTemplate === undefined ? null : slugFrame(effectiveTemplate)
  const prefixInvalid =
    canEditPrefix &&
    prefixDirty &&
    effectiveTemplate !== undefined &&
    branchTemplateProblem(effectiveTemplate) !== null
  const branch = slug && frame !== null ? frame.before + slug + frame.after(slug) : null
  const slugInvalid = !!branch && branchProblem(branch) !== null
  const invalid = prefixInvalid || slugInvalid
  const example = frame ? frame.before + EXAMPLE_SLUG + frame.after(EXAMPLE_SLUG) : EXAMPLE_SLUG

  const commitStateRef = useRef({
    dirty: prefixDirty,
    canEdit: canEditPrefix,
    template,
    persistedPrefix: parts?.prefix ?? '',
    draft: displayedPrefix,
    onSaveTemplate,
  })
  useLayoutEffect(() => {
    commitStateRef.current = {
      dirty: prefixDirty,
      canEdit: canEditPrefix,
      template,
      persistedPrefix: parts?.prefix ?? '',
      draft: displayedPrefix,
      onSaveTemplate,
    }
  }, [prefixDirty, canEditPrefix, template, parts?.prefix, displayedPrefix, onSaveTemplate])

  const commitPrefix = useCallback(() => {
    const state = commitStateRef.current
    if (!state.dirty || !state.canEdit || state.template === undefined) return
    if (state.draft === state.persistedPrefix) {
      commitStateRef.current.dirty = false
      setPrefixDirty(false)
      return
    }
    const nextTemplate = applyBranchTemplatePrefix(state.template, state.draft)
    if (branchTemplateProblem(nextTemplate) !== null) return
    const attemptedPrefix = state.draft
    commitStateRef.current.dirty = false
    setPrefixDirty(false)
    void state.onSaveTemplate(nextTemplate).then((ok) => {
      if (!ok && mountedRef.current) {
        setPrefixDraft(attemptedPrefix)
        setPrefixDirty(true)
      }
    })
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      commitPrefix()
    }
  }, [commitPrefix])

  useEffect(() => {
    cancelPrefixRef.current = () => {
      if (!commitStateRef.current.dirty) return false
      commitStateRef.current.dirty = false
      setPrefixDirty(false)
      onClearSaveError()
      return true
    }
    return () => {
      cancelPrefixRef.current = null
    }
  }, [cancelPrefixRef, onClearSaveError])

  useEffect(() => {
    const element = input.current
    if (!element) return
    element.focus({ preventScroll: true })
    element.setSelectionRange(element.value.length, element.value.length)
  }, [])

  const focusSlugAtStart = () => {
    const slugEl = input.current
    if (!slugEl) return
    slugEl.focus({ preventScroll: true })
    slugEl.setSelectionRange(0, 0)
  }

  const focusPrefixAtEnd = () => {
    const prefixEl = prefixInput.current
    if (!prefixEl) return
    prefixEl.focus({ preventScroll: true })
    const end = prefixEl.value.length
    prefixEl.setSelectionRange(end, end)
  }

  return (
    <>
      <PageHeader
        title={t('worktree.branchName')}
        onBack={() => {
          commitPrefix()
          onBack()
        }}
      />
      <div className="flex flex-col gap-2 px-0.5 pt-0.5 pb-1">
        <InputGroup className="h-8.5 has-[[data-slot][aria-invalid=true]]:shadow-none">
          {canEditPrefix ? (
            <>
              <span
                data-slot="worktree-prefix-field"
                className={cn(
                  'ml-1.75 inline-grid max-w-[48%] shrink-0 items-center rounded-sm px-1 py-0.5 font-mono text-code transition-colors',
                  'hover:bg-accent focus-within:bg-accent',
                )}
              >
                <span
                  aria-hidden="true"
                  className={cn(
                    'invisible col-start-1 row-start-1 pr-px whitespace-pre',
                    !displayedPrefix && 'font-sans',
                  )}
                >
                  {displayedPrefix || t('worktree.prefixPlaceholder')}
                </span>
                <input
                  ref={prefixInput}
                  type="text"
                  size={1}
                  data-slot="input-group-control"
                  value={displayedPrefix}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  maxLength={100}
                  aria-label={t('worktree.branchPrefix')}
                  aria-invalid={prefixInvalid || undefined}
                  title={t('worktree.prefixHint')}
                  placeholder={t('worktree.prefixPlaceholder')}
                  onChange={(event) => {
                    onClearSaveError()
                    setPrefixDirty(true)
                    setPrefixDraft(event.target.value.trim())
                  }}
                  onBlur={() => {
                    ime.reset()
                    commitPrefix()
                  }}
                  onCompositionStart={() => ime.onCompositionStart()}
                  onCompositionEnd={() => ime.onCompositionEnd()}
                  onKeyDown={(event) => {
                    if (ime.isComposingKeyDown(event)) return
                    if (event.key === '/') {
                      event.preventDefault()
                      commitPrefix()
                      focusSlugAtStart()
                      return
                    }
                    if (
                      event.key === 'ArrowRight' &&
                      event.currentTarget.selectionStart === event.currentTarget.value.length &&
                      event.currentTarget.selectionEnd === event.currentTarget.value.length
                    ) {
                      event.preventDefault()
                      focusSlugAtStart()
                      return
                    }
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      if (!invalid) {
                        commitPrefix()
                        onBack()
                      }
                    }
                  }}
                  className={cn(
                    'col-start-1 row-start-1 w-0 min-w-full bg-transparent font-mono text-code outline-none placeholder:font-sans placeholder:text-tertiary/65',
                    prefixInvalid
                      ? 'text-danger'
                      : 'text-secondary hover:text-primary focus:text-primary',
                  )}
                />
              </span>
              <span
                aria-hidden="true"
                onMouseDown={(event) => {
                  event.preventDefault()
                  focusSlugAtStart()
                }}
                className={cn(
                  'shrink-0 px-0.5 font-mono text-code transition-colors select-none',
                  displayedPrefix ? 'text-tertiary' : 'text-tertiary/45',
                )}
              >
                /
              </span>
              {parts?.literalBeforeSlug && (
                <span className="shrink-0 font-mono text-code text-tertiary select-none">
                  {parts.literalBeforeSlug}
                </span>
              )}
            </>
          ) : (
            frame?.before && (
              <InputGroupAddon className="pr-0 font-mono text-code font-normal text-tertiary">
                {frame.before}
              </InputGroupAddon>
            )
          )}
          <InputGroupInput
            ref={input}
            value={slug ?? ''}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            maxLength={100}
            aria-label={t('worktree.branchName')}
            aria-invalid={slugInvalid || undefined}
            placeholder={t('worktree.namedForYou')}
            onChange={(event) => writeSlug(event.target.value.trim())}
            onBlur={() => ime.reset()}
            onCompositionStart={() => ime.onCompositionStart()}
            onCompositionEnd={() => ime.onCompositionEnd()}
            onKeyDown={(event) => {
              if (ime.isComposingKeyDown(event)) return
              if (
                canEditPrefix &&
                (event.key === 'Backspace' || event.key === 'ArrowLeft') &&
                event.currentTarget.selectionStart === 0 &&
                event.currentTarget.selectionEnd === 0
              ) {
                event.preventDefault()
                focusPrefixAtEnd()
                return
              }
              if (event.key !== 'Enter') return
              event.preventDefault()
              if (!invalid) {
                commitPrefix()
                onBack()
              }
            }}
            className={cn(
              'font-mono text-code placeholder:font-sans',
              canEditPrefix ? 'pl-1!' : frame?.before && 'pl-0!',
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
        ) : saveError ? (
          <p role="alert" className="text-meta text-danger" title={saveError}>
            {saveError}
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

function baseKind(
  base: string | null,
  current: string | null,
  detached: boolean,
  loaded: Loaded,
): BaseKind {
  if (base && detached && base === current) return 'commit'
  if (base && loaded?.list?.remoteBranches.some((b) => b.name === base)) return 'remote'
  return 'branch'
}

/** The base's commit: the checked-out one's from the status, another's from the branch list. */
function baseOid(base: string | null, status: GitStatus | null, loaded: Loaded): string | null {
  if (!base) return null
  if (status && base === currentBase(status)) return status.head.oid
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
  where,
  existingWorktree = null,
  multiRepo = false,
  selectedRepoCount = 0,
}: {
  projectPath: string
  status: GitStatus | null
  where: DraftWorkspaceWhere
  existingWorktree?: ExistingWorktreeSelection | null
  multiRepo?: boolean
  selectedRepoCount?: number
}) {
  const { t } = useTranslation('session')
  const picked = useWorktreeChoice((s) => s.base[projectPath] ?? null)
  const branch = useWorktreeChoice((s) => namedBranch(s, projectPath))
  if (where === 'existing' && existingWorktree) {
    return (
      <p className={NOTE}>
        <Glyph icon={WORKTREE_ICON} size={12} className="shrink-0 text-icon" />
        <span className="min-w-0 truncate">
          {t('worktree.inWorktree', { branch: existingWorktree.branch })}
        </span>
      </p>
    )
  }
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
