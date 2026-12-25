import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
} from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  CancelCircleIcon,
  CheckmarkCircle02Icon,
  Comment01Icon,
  GitPullRequestDraftIcon,
  LinkSquare02Icon,
  RefreshIcon,
  UserIcon,
  UserRemove01Icon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import {
  isMergeRequest,
  pullRequestNumberPrefix,
  type ChangedFile,
  type CheckRun,
  type GitStatus,
  type GitTools,
  type PullRequest,
} from '@shared/git'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { DiffPreview } from '@renderer/features/files/diff-preview'
import { openSessionLink, useLinkSessionId } from '@renderer/features/session/open-link'
import { Glyph } from '@renderer/features/shell/glyph'
import { shortDuration } from '@renderer/lib/format'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isMod } from '@renderer/lib/platform'
import { useUiScale } from '@renderer/lib/ui-scale'
import { cn } from '@renderer/lib/utils'
import { diffId } from '@renderer/stores/files'
import { sameRepoPath } from '@renderer/stores/project-repos'
import type { DocTab } from '@renderer/stores/view'
import { handOffText } from '../hand-off'
import { asksMergeOptions } from '../next-step'
import { openChangeDiff, repoFileInProject } from '../open-change-diff'
import { GitSection } from '../parts/bar'
import { GitButton } from '../parts/button'
import { GitFileTree } from '../parts/file-tree'
import { buildGitFileTree, flattenGitFileTree } from '../parts/file-tree-model'
import { GitRowMain } from '../parts/list'
import { gitRowsGlide, moveInGitList } from '../parts/list-rows'
import { GitSplitDivider } from '../parts/split-divider'
import { PrIcon } from '../pr-icon'
import { projectRelative } from '../sync'
import { useMergeState } from '../use-merge-state'
import { setMaximizedSplit, SPLIT_BOUNDS, type MaximizedGitPrefs } from './maximized-prefs'
import { prBlockerOf, useCheckFailures, usePullRequestFiles, type PrBlockerKind } from './pr-data'
import { usePullRequestDiscussions } from './pr-discussions-data'
import { PrDiscussionsView } from './pr-discussions-view'
import { PrMergeDock } from './pr-merge-dock'
import { PullRequestPage } from './pr-page'
import { ReviewerRow } from './pr-reviewer-row'

const SINGLE_COLUMN_WIDTH = 640
const MIN_RIGHT_WIDTH = 340

interface FailedCheckItem {
  key: string
  name: string
  url: string | null
  output: string | null
}

type PrRightSelection =
  | { kind: 'file'; file: ChangedFile }
  | { kind: 'check'; item: FailedCheckItem }
  | { kind: 'discussions' }

const BLOCKER_ICON: Record<PrBlockerKind, IconSvgElement> = {
  draft: GitPullRequestDraftIcon,
  draftMr: GitPullRequestDraftIcon,
  conflicts: CancelCircleIcon,
  behind: Alert02Icon,
  discussions: Alert02Icon,
  permission: Alert02Icon,
  queue: Alert02Icon,
  queued: Alert02Icon,
  methods: Alert02Icon,
  blocked: Alert02Icon,
  checksUnknown: Alert02Icon,
  reviewRequired: UserIcon,
  changesRequested: UserRemove01Icon,
}

const BLOCKER_TONE = {
  danger: 'text-danger',
  warn: 'text-warning',
  muted: 'text-tertiary',
} as const

function focusPrColumn(container: HTMLElement | null, col: 'pr-list' | 'pr-detail'): boolean {
  if (!container) return false
  const region = container.querySelector<HTMLElement>(`[data-git-col="${col}"]`)
  if (!region) return false
  const target =
    col === 'pr-list'
      ? (region.querySelector<HTMLElement>('.kg-row[data-selected] .kg-row__main') ??
        region.querySelector<HTMLElement>('.kg-row__main'))
      : (region.querySelector<HTMLElement>('[data-diff-scroller], .ksd__viewport') ??
        region.querySelector<HTMLElement>('button, [tabindex]') ??
        region)
  target?.focus({ preventScroll: true })
  return !!target
}

export interface MaximizedPrProps {
  status: GitStatus
  pr: PullRequest | null
  gh: GitTools['gh']['state'] | null
  glab?: GitTools['gh']['state'] | null
  files: readonly ChangedFile[] | null
  changesError: string | null
  panel: string
  panelProjectPath: string
  maximizedPrefs: MaximizedGitPrefs
  onHandOff: (text: string) => void
}

/**
 * Maximized PR/MR view: keeps the PR checks, reviewers, changed files, and merge dock on the left
 * and shows the selected file's diff (or check failure details) on the right. Falls back to the
 * single-column layout when no PR exists yet or on very narrow maximized windows.
 */
export function MaximizedPullRequest({
  status,
  pr,
  gh,
  glab = null,
  files,
  changesError,
  panel,
  panelProjectPath,
  maximizedPrefs,
  onHandOff,
}: MaximizedPrProps) {
  const scale = useUiScale()
  const rootRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(1120)

  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const measure = () => {
      const next = el.clientWidth
      if (next > 0) setWidth((prev) => (prev === next ? prev : next))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const logicalWidth = width / (scale > 0 ? scale : 1)

  if (!pr || logicalWidth < SINGLE_COLUMN_WIDTH) {
    return (
      <div
        ref={rootRef}
        data-git-maximized-pr=""
        className="flex min-h-0 flex-1 flex-col overflow-hidden bg-(--bg-app)"
      >
        <div
          className={cn(
            'flex min-h-0 flex-1 flex-col overflow-hidden',
            !pr && 'mx-auto w-full max-w-2xl',
          )}
        >
          <PullRequestPage
            status={status}
            pr={pr}
            gh={gh}
            glab={glab}
            files={files}
            changesError={changesError}
            panel={panel}
            panelProjectPath={panelProjectPath}
            onHandOff={onHandOff}
          />
        </div>
      </div>
    )
  }

  return (
    <div ref={rootRef} data-git-maximized-pr="" className="flex min-h-0 flex-1 overflow-hidden">
      <MaximizedPrSplit
        key={pr.url}
        status={status}
        pr={pr}
        panel={panel}
        panelProjectPath={panelProjectPath}
        maximizedPrefs={maximizedPrefs}
        logicalWidth={logicalWidth}
        onHandOff={onHandOff}
      />
    </div>
  )
}

function MaximizedPrSplit({
  status,
  pr,
  panel,
  panelProjectPath,
  maximizedPrefs,
  logicalWidth,
  onHandOff,
}: {
  status: GitStatus
  pr: PullRequest
  panel: string
  panelProjectPath: string
  maximizedPrefs: MaximizedGitPrefs
  logicalWidth: number
  onHandOff: (text: string) => void
}) {
  const { t } = useTranslation('git')
  const scale = useUiScale()
  const sessionId = useLinkSessionId()
  const hostId = hostOfPath(status.projectPath)
  const splitRef = useRef<HTMLDivElement>(null)
  const [passedOpen, setPassedOpen] = useState(false)
  const [selection, setSelection] = useState<PrRightSelection | null>(null)

  const merge = useMergeState(status.projectPath, pr, asksMergeOptions(pr))
  const failures = useCheckFailures(status.projectPath, pr)
  const prFilesState = usePullRequestFiles(status.projectPath, pr, true)
  const discussions = usePullRequestDiscussions(status.projectPath, pr, true)
  const unresolvedCount =
    discussions.data?.threads.reduce((sum, thread) => sum + (thread.resolved ? 0 : 1), 0) ?? 0

  const mr = isMergeRequest(pr)
  const prefix = pullRequestNumberPrefix(pr)
  const done = pr.state === 'merged' || pr.state === 'closed'

  const openExternal = useCallback(
    (url: string, event?: MouseEvent<HTMLElement>) => {
      openSessionLink(url, sessionId, { other: event ? isMod(event) : false })
    },
    [sessionId],
  )

  const orderedFiles = useMemo(() => {
    const raw = prFilesState.data?.files
    if (!raw || raw.length === 0) return []
    return flattenGitFileTree(buildGitFileTree(raw))
  }, [prFilesState.data?.files])

  const activeSelection = useMemo<PrRightSelection | null>(() => {
    if (selection?.kind === 'check' || selection?.kind === 'discussions') return selection
    if (selection?.kind === 'file') {
      const matched = orderedFiles.find((f) => f.path === selection.file.path)
      if (matched) return { kind: 'file', file: matched }
    }
    return orderedFiles[0] ? { kind: 'file', file: orderedFiles[0] } : null
  }, [orderedFiles, selection])

  const baseRef = prFilesState.data?.baseOid ?? null
  const headRef = prFilesState.data?.headOid ?? pr.headOid ?? null
  const canOpenLocalDiff = baseRef !== null && headRef !== null
  const isSubRepo = !sameRepoPath(status.projectPath, panelProjectPath)
  const diffProject = isSubRepo ? panelProjectPath : status.projectPath
  const repoRoot = status.repo?.root ?? status.projectPath

  const filesUrl = useMemo(() => {
    const clean = pr.url.replace(/\/+$/, '')
    return mr ? `${clean}/diffs` : `${clean}/files`
  }, [mr, pr.url])

  const diffTab = useMemo<Extract<DocTab, { kind: 'diff' }> | null>(() => {
    if (!canOpenLocalDiff || activeSelection?.kind !== 'file') return null
    const file = activeSelection.file
    const projectFile =
      file.status === 'deleted'
        ? null
        : isSubRepo
          ? repoFileInProject(repoRoot, diffProject, file.path)
          : projectRelative(repoRoot, diffProject, file.path)
    const repoPath = isSubRepo ? status.projectPath : undefined
    return {
      kind: 'diff',
      id: diffId({ path: file.path, ref: headRef, baseRef, repoPath }),
      path: file.path,
      oldPath: file.oldPath,
      ref: headRef,
      baseRef,
      prUrl: pr.url,
      prBase: pr.base,
      prHead: pr.head,
      projectFile,
      preview: true,
      ...(repoPath ? { repoPath } : {}),
    }
  }, [
    activeSelection,
    baseRef,
    canOpenLocalDiff,
    diffProject,
    headRef,
    isSubRepo,
    pr.url,
    pr.base,
    pr.head,
    repoRoot,
    status.projectPath,
  ])

  const maxLeftForViewport = Math.max(
    SPLIT_BOUNDS.prLeft.min,
    Math.min(SPLIT_BOUNDS.prLeft.max, Math.floor(logicalWidth - MIN_RIGHT_WIDTH)),
  )
  const effectiveLeft = Math.min(maximizedPrefs.splits.prLeft, maxLeftForViewport)

  useLayoutEffect(() => {
    splitRef.current?.style.setProperty('--kg-p-left', `${effectiveLeft * scale}px`)
  }, [effectiveLeft, scale])

  const liveResizeLeft = useCallback(
    (next: number) => {
      splitRef.current?.style.setProperty('--kg-p-left', `${next * scale}px`)
    },
    [scale],
  )
  const commitLeft = useCallback((next: number) => setMaximizedSplit('prLeft', next), [])

  const failedRuns = done ? [] : pr.checks.runs.filter((run) => run.outcome === 'failed')
  const pendingRuns = done ? [] : pr.checks.runs.filter((run) => run.outcome === 'pending')
  const passedRuns = done ? [] : pr.checks.runs.filter((run) => run.outcome === 'passed')
  const passedCount = done ? 0 : Math.max(pr.checks.passed, passedRuns.length)

  const failedItems: FailedCheckItem[] =
    !done && mr && failures.items.length > 0
      ? failures.items.map((item, i) => ({
          key: `job:${i}:${item.name}:${item.url ?? ''}`,
          name: item.name,
          url: item.url ?? pr.url,
          output: item.output,
        }))
      : failedRuns.map((run, i) => {
          const matched =
            (run.url && failures.items.find((f) => f.url === run.url)) ||
            failures.items.find((f) => f.name === run.name)
          return {
            key: `fail:${i}:${run.name}:${run.url ?? ''}`,
            name: run.name,
            url: run.url,
            output: matched?.output ?? run.summary ?? null,
          }
        })

  const reviewers = done ? [] : (pr.reviewers ?? [])
  const rawBlocker = prBlockerOf(pr, merge)
  const blocker = rawBlocker?.kind === 'discussions' && unresolvedCount > 0 ? null : rawBlocker
  const fileCount = prFilesState.data?.files.length ?? pr.changedFiles

  const fix = () => {
    const text = handOffText('handOffFix', status, pr, null, t)
    if (text) onHandOff(text)
  }

  const handleSelectPrFile = useCallback((file: ChangedFile | null) => {
    if (file) setSelection({ kind: 'file', file })
  }, [])

  const handleOpenPrFile = useCallback(
    (file: ChangedFile, options: { preview: boolean }) => {
      setSelection({ kind: 'file', file })
      if (!options.preview && canOpenLocalDiff) {
        openChangeDiff(status, file, headRef, {
          preview: false,
          fromPanel: true,
          baseRef,
          prUrl: pr.url,
          prBase: pr.base,
          prHead: pr.head,
          panelProjectPath,
        })
      }
    },
    [baseRef, canOpenLocalDiff, headRef, panelProjectPath, pr.url, pr.base, pr.head, status],
  )

  const handleContainerKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    const target = event.target instanceof Element ? event.target : null
    const colEl = target?.closest<HTMLElement>('[data-git-col]')
    const col = colEl?.dataset.gitCol as 'pr-list' | 'pr-detail' | undefined
    if (!col) return
    if (col === 'pr-list' && !event.shiftKey) {
      event.preventDefault()
      focusPrColumn(splitRef.current, 'pr-detail')
    } else if (col === 'pr-detail' && event.shiftKey) {
      event.preventDefault()
      focusPrColumn(splitRef.current, 'pr-list')
    }
  }, [])

  return (
    <div
      ref={splitRef}
      style={{ '--kg-p-left': `${effectiveLeft * scale}px` } as CSSProperties}
      onKeyDown={handleContainerKeyDown}
      className="flex min-h-0 flex-1 overflow-hidden"
    >
      <div
        data-git-col="pr-list"
        className="kg-max-pr-left flex min-h-0 shrink-0 flex-col overflow-hidden"
      >
        <header className="kg-pr-head">
          <PrIcon state={pr.state} kind={mr ? 'mr' : 'pr'} size={16} className="mt-0.5" />
          <h3 className="kg-pr-title">
            {pr.title}{' '}
            <span className="kg-pr-title__num">
              {prefix}
              {pr.number}
            </span>
          </h3>
        </header>

        {(failedItems.length > 0 ||
          pendingRuns.length > 0 ||
          passedCount > 0 ||
          reviewers.length > 0 ||
          blocker !== null ||
          unresolvedCount > 0 ||
          merge.problem !== null) && (
          <div className="kg-pr-list max-h-[42%] shrink-0 overflow-y-auto overscroll-contain">
            <div ref={gitRowsGlide} className="kg-list" onKeyDown={moveInGitList}>
              {failedItems.map((item) => {
                const isSelected =
                  activeSelection?.kind === 'check' && activeSelection.item.key === item.key
                return (
                  <Fragment key={item.key}>
                    <div className="kg-row" data-selected={isSelected || undefined}>
                      <GitRowMain
                        onClick={() => setSelection({ kind: 'check', item })}
                        title={item.name}
                      >
                        <Glyph icon={CancelCircleIcon} size={16} className="shrink-0 text-danger" />
                        <span className="min-w-0 flex-1 truncate text-ui text-primary">
                          {item.name}
                        </span>
                      </GitRowMain>
                      {item.url && (
                        <button
                          type="button"
                          onClick={(event) => openExternal(item.url!, event)}
                          className="h-6 shrink-0 rounded-md px-2 text-small font-medium text-secondary transition-colors hover:bg-hover hover:text-primary focus-visible:focus-ring"
                        >
                          {t('pane.pr.log')}
                        </button>
                      )}
                    </div>
                    {item.output && <pre className="kg-pr-err">{item.output}</pre>}
                  </Fragment>
                )
              })}

              {pendingRuns.map((run, i) => (
                <div key={`pending:${i}:${run.name}`} className="kg-row">
                  <GitRowMain
                    onClick={(event) => openExternal(run.url ?? pr.url, event)}
                    title={run.name}
                  >
                    <span className="inline-flex size-4 shrink-0 items-center justify-center">
                      <Glyph
                        icon={RefreshIcon}
                        size={15}
                        className="shrink-0 animate-spin text-warning motion-reduce:animate-none"
                      />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-ui text-primary">{run.name}</span>
                  </GitRowMain>
                </div>
              ))}

              {passedCount > 0 && (
                <>
                  <div className="kg-row">
                    <GitRowMain
                      aria-expanded={passedRuns.length > 0 ? passedOpen : undefined}
                      onClick={() => {
                        if (passedRuns.length > 0) setPassedOpen((open) => !open)
                        else openExternal(pr.url)
                      }}
                    >
                      <Glyph
                        icon={CheckmarkCircle02Icon}
                        size={16}
                        className="shrink-0 text-success"
                      />
                      <span className="min-w-0 flex-1 truncate text-ui text-primary">
                        {t('pane.pr.checksPassed', { count: passedCount })}
                      </span>
                      {passedRuns.length > 0 && (
                        <Glyph
                          icon={passedOpen ? ArrowDown01Icon : ArrowRight01Icon}
                          size={12}
                          className="shrink-0 text-placeholder"
                        />
                      )}
                    </GitRowMain>
                  </div>
                  {passedOpen &&
                    passedRuns.map((run, i) => (
                      <PassedRunRow
                        key={`passed:${i}:${run.name}`}
                        run={run}
                        fallbackUrl={pr.url}
                        onOpen={openExternal}
                      />
                    ))}
                </>
              )}

              {reviewers.map((reviewer) => (
                <ReviewerRow
                  key={`${reviewer.team ? 'team:' : ''}${reviewer.login}`}
                  reviewer={reviewer}
                  hostId={hostId}
                  url={pr.url}
                  onOpen={openExternal}
                />
              ))}

              {blocker && (
                <div className="kg-row">
                  <GitRowMain onClick={(event) => openExternal(pr.url, event)}>
                    <Glyph
                      icon={BLOCKER_ICON[blocker.kind]}
                      size={16}
                      className={cn('shrink-0', BLOCKER_TONE[blocker.tone])}
                    />
                    <span className="min-w-0 flex-1 truncate text-ui text-primary">
                      {t(`pane.pr.blocker.${blocker.kind}`, { base: pr.base })}
                    </span>
                  </GitRowMain>
                </div>
              )}

              {merge.problem && <pre className="kg-pr-err text-danger">{merge.problem}</pre>}

              {unresolvedCount > 0 && (
                <div
                  className="kg-row"
                  data-selected={activeSelection?.kind === 'discussions' || undefined}
                >
                  <GitRowMain onClick={() => setSelection({ kind: 'discussions' })}>
                    <Glyph icon={Comment01Icon} size={16} className="shrink-0 text-tertiary" />
                    <span className="min-w-0 flex-1 truncate text-ui text-primary">
                      {t('pane.pr.unresolvedDiscussions')}
                    </span>
                    <span className="shrink-0 text-small text-tertiary tabular">
                      {unresolvedCount}
                    </span>
                  </GitRowMain>
                </div>
              )}
            </div>
          </div>
        )}

        <div className="flex min-h-0 flex-1 flex-col border-t border-(--git-line)">
          <GitSection className="px-3 pt-1">
            <span>{t('pane.pr.changedFiles')}</span>
            {fileCount > 0 && (
              <span className="font-medium text-tertiary tabular">{fileCount}</span>
            )}
          </GitSection>
          {prFilesState.loading ? (
            <div className="flex flex-col gap-1.5 px-3 py-2" aria-busy="true">
              <Skeleton className="h-4 w-3/4" />
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-4 w-4/5" />
            </div>
          ) : prFilesState.error !== null || !prFilesState.data ? (
            <div className="kg-pr-empty">
              <b className="kg-pr-empty__title">{t('pane.pr.filesLoadFailed')}</b>
            </div>
          ) : orderedFiles.length === 0 ? (
            <div className="kg-pr-empty">
              <b className="kg-pr-empty__title">{t('pane.pr.noChangedFiles')}</b>
            </div>
          ) : (
            <GitFileTree
              files={prFilesState.data.files}
              mode="tree"
              showLineCounts={false}
              selectedFilePath={activeSelection?.kind === 'file' ? activeSelection.file.path : null}
              onSelectKey={(_key, file) => handleSelectPrFile(file)}
              onOpenFile={handleOpenPrFile}
              resetKey={`${status.projectPath}\0${pr.url}\0${headRef ?? ''}`}
              aria-label={t('pane.pr.changedFiles')}
            />
          )}
        </div>

        <PrMergeDock status={status} pr={pr} merge={merge} onFix={fix} />
      </div>

      <GitSplitDivider
        orientation="vertical"
        edge="prev"
        size={effectiveLeft}
        min={SPLIT_BOUNDS.prLeft.min}
        max={maxLeftForViewport}
        defaultSize={SPLIT_BOUNDS.prLeft.defaultSize}
        scale={scale}
        onLiveResize={liveResizeLeft}
        onCommit={commitLeft}
        aria-label={t('pane.maximized.resizePr')}
      />

      <div
        data-git-col="pr-detail"
        className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-(--bg-app)"
      >
        {activeSelection?.kind === 'discussions' ? (
          <PrDiscussionsView
            status={status}
            panelProjectPath={panelProjectPath}
            pr={pr}
            onSelectFile={(file) => setSelection({ kind: 'file', file })}
            onHandOff={onHandOff}
          />
        ) : activeSelection?.kind === 'check' ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <header className="flex h-9 shrink-0 items-center gap-2 border-b border-(--git-line) px-3">
              <Glyph icon={CancelCircleIcon} size={16} className="shrink-0 text-danger" />
              <h4 className="min-w-0 flex-1 truncate text-control font-medium text-primary">
                {activeSelection.item.name}
              </h4>
              {activeSelection.item.url && (
                <GitButton
                  inRow
                  icon={LinkSquare02Icon}
                  label={t(mr ? 'pr.openOnGitLab' : 'pr.openOnGitHub')}
                  onClick={(event) => openExternal(activeSelection.item.url!, event)}
                />
              )}
            </header>
            <div className="min-h-0 flex-1 overflow-auto p-4">
              {activeSelection.item.output ? (
                <pre className="overflow-auto rounded-md border border-(--git-line) bg-(--bg-code-block) p-3 font-mono text-code-sm leading-relaxed whitespace-pre-wrap text-secondary">
                  {activeSelection.item.output}
                </pre>
              ) : (
                <p className="text-small text-tertiary">{t('pane.pr.checkState.failing')}</p>
              )}
            </div>
          </div>
        ) : diffTab ? (
          <DiffPreview
            key={`${diffProject}\0${diffTab.repoPath ?? ''}\0${diffTab.ref ?? ''}\0${diffTab.path}`}
            projectPath={diffProject}
            panel={panel}
            tab={diffTab}
            onNavigateFile={(file) => setSelection({ kind: 'file', file })}
          />
        ) : prFilesState.loading ? (
          <div className="flex flex-col gap-2 p-5" aria-busy="true">
            <Skeleton className="h-4 w-48" />
            <Skeleton className="h-3 w-full" />
            <Skeleton className="h-3 w-5/6" />
          </div>
        ) : (
          <div className="kg-pr-empty">
            <b className="kg-pr-empty__title">
              {prFilesState.error === null && prFilesState.data && orderedFiles.length === 0
                ? t('pane.pr.noChangedFiles')
                : t('pane.pr.filesLoadFailed')}
            </b>
            <GitButton
              primary
              icon={LinkSquare02Icon}
              label={t(mr ? 'pr.openOnGitLab' : 'pr.openOnGitHub')}
              onClick={(event) => openExternal(filesUrl, event)}
            />
          </div>
        )}
      </div>
    </div>
  )
}

function PassedRunRow({
  run,
  fallbackUrl,
  onOpen,
}: {
  run: CheckRun
  fallbackUrl: string
  onOpen: (url: string, event?: MouseEvent<HTMLElement>) => void
}) {
  const lasted =
    run.startedAt !== null && run.completedAt !== null
      ? shortDuration(run.completedAt - run.startedAt)
      : null
  return (
    <div className="kg-row ps-7">
      <GitRowMain onClick={(event) => onOpen(run.url ?? fallbackUrl, event)} title={run.name}>
        <Glyph icon={CheckmarkCircle02Icon} size={14} className="shrink-0 text-success" />
        <span className="min-w-0 flex-1 truncate text-small text-secondary">{run.name}</span>
        {lasted && <span className="shrink-0 text-caption text-tertiary tabular">{lasted}</span>}
      </GitRowMain>
    </div>
  )
}
