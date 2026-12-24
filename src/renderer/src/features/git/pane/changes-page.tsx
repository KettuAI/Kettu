import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
  type UIEvent,
} from 'react'
import {
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  ArchiveArrowDownIcon,
  Delete02Icon,
  File01Icon,
  LinkSquare02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { changeEntryKey, type ChangedFile, type GitStatus } from '@shared/git'
import { Button } from '@renderer/components/ui/button'
import { Checkbox } from '@renderer/components/ui/checkbox'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@renderer/components/ui/dropdown-menu'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { EncodingSubmenu } from '@renderer/features/files/encoding-menu'
import { VirtualRows } from '@renderer/features/files/virtual-rows'
import { Diff } from '@renderer/features/session/markdown'
import { Glyph } from '@renderer/features/shell/glyph'
import { cn } from '@renderer/lib/utils'
import {
  openGitDialog,
  setLeftOut,
  takeCommitAsk,
  updateCommitBox,
  useGitStore,
} from '@renderer/stores/git'
import { diffId, openFile } from '@renderer/stores/files'
import { useViewStore } from '@renderer/stores/view'
import { conflictsFirst } from '../change-order'
import { openChangeDiff, repoFileInProject } from '../open-change-diff'
import { handOffText } from '../hand-off'
import { GitSection } from '../parts/bar'
import { GitButton, GitIconButton } from '../parts/button'
import { LineCounts } from '../parts/counts'
import { GitFileLabel, GitRowEnd, GitRowMain } from '../parts/list'
import {
  GIT_ROW_HEIGHT,
  gitRowsGlide,
  gitVirtualRowsGlide,
  moveInGitList,
} from '../parts/list-rows'
import { ErrorRow } from '../rows'
import { lastLine, projectRelative } from '../sync'
import { sameRepoPath } from '@renderer/stores/project-repos'
import { type Loaded, peekFileDiff, useFileDiff } from '../use-git-data'
import {
  committable,
  leftOutFiles,
  leftOutExcept,
  resolveChangesDisplay,
  toggled,
  type TickState,
} from './commit-selection'
import { prepareInlineDiff, pruneExpandedPaths, toggleExpandedPath } from './inline-diff-model'

const NO_PATHS: readonly string[] = []
const EMPTY_OPEN: ReadonlySet<string> = new Set()
const NO_OP_TICK = (): void => {}

// Switch the flat clean list to VirtualRows once it grows past a small working tree.
const VIRTUALIZE_THRESHOLD = 40

type VirtualAnchor = { getBoundingClientRect: () => DOMRect }

function pointAnchor(x: number, y: number): VirtualAnchor {
  return {
    getBoundingClientRect: () => DOMRect.fromRect({ x, y, width: 0, height: 0 }),
  }
}

// What a row opens goes right after the Git tab; a file keeps a tab of its own.
const KEPT = { fromPanel: true }

/** The working tree's changed files, ticked for the next commit; each row expands its diff inline. */
export function ChangesPage({
  panel,
  panelProjectPath,
  status,
  changes,
  textarea,
  onRequestStash,
  onHandOff,
}: {
  /** The side panel the pane shows in, whose row the diffs open in. */
  panel: string
  /** Owning panel project folder when `status.projectPath` is a nested or added repository. */
  panelProjectPath?: string
  status: GitStatus
  changes: Loaded<ChangedFile[]>
  /** The commit box's field, which an opener's wish for the box focuses. */
  textarea: RefObject<HTMLTextAreaElement | null>
  /** Opens the inline Stash save composer in the Changes tab. */
  onRequestStash?: () => void
  /** Puts a sentence in the session's composer. */
  onHandOff: (text: string) => void
}) {
  const { t } = useTranslation('git')
  const { projectPath } = status
  const ownerFolder = panelProjectPath ?? projectPath
  const isSubRepo = !sameRepoPath(projectPath, ownerFolder)
  const { data, error } = changes
  const leftOut = useGitStore((s) => s.leftOut[projectPath] ?? NO_PATHS)
  const ask = useGitStore((s) => s.commitAsk[projectPath])
  const running = useGitStore((s) => s.running[projectPath] ?? null)
  // The change the panel's diff tab shows or showed last, whose row is marked.
  const shown = useViewStore((s) => s.sideDoc[panel])
  const blocked = !!status.operation || status.changes.conflicted > 0
  const [expandedState, setExpandedState] = useState<{
    projectPath: string
    paths: ReadonlySet<string>
  }>(() => ({ projectPath, paths: EMPTY_OPEN }))

  // An opener, such as the popover's Commit…, picks the files and takes the box's focus.
  useEffect(() => {
    if (!data || error !== null || !ask) return
    const taken = takeCommitAsk(projectPath)
    if (!taken) return
    setLeftOut(projectPath, leftOutExcept(data, taken.only))
    updateCommitBox(projectPath, { andPush: taken.andPush, andPr: !!taken.andPr })
    requestAnimationFrame(() => textarea.current?.focus())
  }, [data, error, ask, projectPath, textarea])

  const files = useMemo(() => conflictsFirst(data ?? []), [data])
  const filesRef = useRef(files)
  useLayoutEffect(() => {
    filesRef.current = files
  }, [files])

  const leftOutSet = useMemo(() => leftOutFiles(files, leftOut), [files, leftOut])
  const duplicatePaths = useMemo<ReadonlySet<string>>(() => {
    const seen = new Set<string>()
    const dupes = new Set<string>()
    for (const file of files) {
      if (seen.has(file.path)) dupes.add(file.path)
      else seen.add(file.path)
    }
    return dupes
  }, [files])
  const conflicted = useMemo(() => files.filter((file) => file.status === 'conflicted'), [files])
  const clean = useMemo(() => committable(files), [files])
  const { insertions, deletions } = useMemo(() => {
    let ins = 0
    let del = 0
    for (const file of clean) {
      ins += file.insertions ?? 0
      del += file.deletions ?? 0
    }
    return { insertions: ins, deletions: del }
  }, [clean])
  const ticked = useMemo(() => clean.filter((file) => !leftOutSet.has(file)), [clean, leftOutSet])
  const state: TickState =
    ticked.length === 0 ? 'none' : ticked.length === clean.length ? 'all' : 'some'

  const expandedPaths = useMemo(() => {
    const current = expandedState.projectPath === projectPath ? expandedState.paths : EMPTY_OPEN
    return pruneExpandedPaths(current, files)
  }, [expandedState, projectPath, files])

  const diffPrefix = useMemo(
    () => `diff:${diffId({ path: '', ref: null, ...(isSubRepo && { repoPath: projectPath }) })}`,
    [isSubRepo, projectPath],
  )
  const shownPath = shown && shown.startsWith(diffPrefix) ? shown.slice(diffPrefix.length) : null
  const rowPanelProjectPath = isSubRepo ? ownerFolder : undefined
  // The row last used is the selected one, until the panel shows another file's change.
  const [picked, setPicked] = useState<{ key: string; shown: string | null } | null>(null)
  const pickedKey = picked && picked.shown === shownPath ? picked.key : null
  const isSelected = (file: ChangedFile): boolean =>
    pickedKey !== null ? pickedKey === changeEntryKey(file) : shownPath === file.path
  const handlePick = useCallback((key: string) => setPicked({ key, shown: shownPath }), [shownPath])

  const cleanScrollRef = useRef(0)
  const plainListRef = useRef<HTMLDivElement>(null)
  const [savedScrollState, setSavedScrollState] = useState<{ projectPath: string; top: number }>(
    () => ({ projectPath, top: 0 }),
  )
  const savedScroll = savedScrollState.projectPath === projectPath ? savedScrollState.top : 0
  const useSplitScroll = conflicted.length === 0 && clean.length >= VIRTUALIZE_THRESHOLD
  const useVirtual = useSplitScroll && expandedPaths.size === 0

  useLayoutEffect(() => {
    cleanScrollRef.current = 0
  }, [projectPath])

  useLayoutEffect(() => {
    if (useSplitScroll && !useVirtual && plainListRef.current) {
      plainListRef.current.scrollTop = cleanScrollRef.current
    }
  }, [useSplitScroll, useVirtual])

  const setPlainList = useCallback((list: HTMLDivElement | null) => {
    plainListRef.current = list
    const detach = gitRowsGlide(list)
    return () => {
      plainListRef.current = null
      detach?.()
    }
  }, [])

  const handleVirtualScroll = useCallback((top: number) => {
    cleanScrollRef.current = top
  }, [])

  const handlePlainScroll = useCallback((event: UIEvent<HTMLDivElement>) => {
    cleanScrollRef.current = event.currentTarget.scrollTop
  }, [])

  const handleTick = useCallback(
    (file: ChangedFile, on: boolean) => {
      const current = useGitStore.getState().leftOut[projectPath] ?? NO_PATHS
      setLeftOut(projectPath, toggled(filesRef.current, current, file, on))
    },
    [projectPath],
  )

  const handleToggle = useCallback(
    (path: string) => {
      setSavedScrollState({ projectPath, top: cleanScrollRef.current })
      setExpandedState((prev) => {
        const base =
          prev.projectPath === projectPath
            ? pruneExpandedPaths(prev.paths, filesRef.current)
            : EMPTY_OPEN
        return { projectPath, paths: toggleExpandedPath(base, path) }
      })
    },
    [projectPath],
  )

  const display = resolveChangesDisplay(changes)
  if (display.kind === 'loading') {
    return <Loading />
  }
  if (display.kind === 'error') {
    return (
      <div className="px-1">
        <ErrorRow message={display.error} />
      </div>
    )
  }
  if (display.kind === 'empty') {
    return (
      <div className="grid flex-1 place-items-center content-center gap-1.5 px-6 py-10 text-center">
        <span className="grid size-10 place-items-center rounded-xl bg-subtle text-icon">
          <Glyph icon={CheckmarkCircle02Icon} size={18} />
        </span>
        <b className="text-row font-semibold">{t('pane.changes.emptyTitle')}</b>
        <p className="max-w-72 text-small text-tertiary">{t('pane.changes.emptyText')}</p>
      </div>
    )
  }

  const discardBlocked = blocked || display.listActionsPaused
  const discardReason = blocked
    ? t('pane.changes.discardBlocked')
    : display.error !== null
      ? lastLine(display.error) || display.error
      : t('pane.box.tickFiles')

  return (
    <div
      // A list that scrolls on its own has its own fill.
      ref={useSplitScroll ? undefined : gitRowsGlide}
      className={cn('kg-list flex flex-col px-1.5 pb-1.5', useSplitScroll && 'min-h-0 flex-1 pb-0')}
      onKeyDown={moveInGitList}
    >
      {display.error !== null && (
        <div className="shrink-0 px-1 pb-1">
          <ErrorRow message={display.error} />
        </div>
      )}
      {conflicted.length > 0 && (
        <>
          <GitSection>
            <span>{t('pane.changes.conflicts')}</span>
            {clean.length > 0 && <span className="text-tertiary tabular">{conflicted.length}</span>}
            <span className="flex-1" />
            <GitButton
              primary
              inRow
              label={t('next.action.handOffConflicts')}
              onClick={() => {
                const text = handOffText('handOffConflicts', status, null, files, t)
                if (text) onHandOff(text)
              }}
            />
          </GitSection>
          {conflicted.map((file) => {
            const entryKey = changeEntryKey(file)
            return (
              <FileEntry
                key={entryKey}
                status={status}
                panelProjectPath={rowPanelProjectPath}
                file={file}
                ticked={false}
                expanded={expandedPaths.has(entryKey)}
                selected={isSelected(file)}
                onPick={handlePick}
                ambiguousPath={duplicatePaths.has(file.path)}
                onTick={NO_OP_TICK}
                onToggle={handleToggle}
                blocked={discardBlocked}
                deferPaint
              />
            )
          })}
        </>
      )}
      {clean.length > 0 && (
        <>
          <div className="flex h-7 shrink-0 items-center gap-2 px-2 text-small text-tertiary">
            <Checkbox
              checked={state === 'all'}
              indeterminate={state === 'some'}
              aria-label={t('pane.changes.tickAll')}
              onCheckedChange={() =>
                setLeftOut(projectPath, leftOutExcept(files, state === 'all' ? [] : null))
              }
            />
            <span aria-hidden className="text-secondary">
              {t('pane.changes.selectAll')}
            </span>
            <LineCounts insertions={insertions} deletions={deletions} />
            <span className="flex-1" />
            {onRequestStash && (
              <GitIconButton
                inRow
                icon={ArchiveArrowDownIcon}
                label={t('pane.stash.saveTooltip')}
                disabled={blocked || status.head.oid === null || running !== null}
                reason={
                  blocked
                    ? t('pane.changes.discardBlocked')
                    : status.head.oid === null
                      ? t('pane.stash.noCommits')
                      : t('sync.waiting')
                }
                onClick={onRequestStash}
              />
            )}
            <GitIconButton
              inRow
              icon={Delete02Icon}
              label={t('pane.changes.discardTicked')}
              disabled={ticked.length === 0 || discardBlocked}
              reason={discardReason}
              onClick={() => {
                const entries = ticked.map((f) => ({ path: f.path, status: f.status }))
                const hasAmbiguous = entries.some((entry) => duplicatePaths.has(entry.path))
                openGitDialog(projectPath, {
                  kind: 'discard',
                  entries,
                  ...(hasAmbiguous ? {} : { paths: entries.map((entry) => entry.path) }),
                })
              }}
            />
          </div>
          {useVirtual ? (
            <VirtualRows
              key={projectPath}
              count={clean.length}
              rowHeight={GIT_ROW_HEIGHT}
              initialScroll={savedScroll}
              onScrollTop={handleVirtualScroll}
              glide={gitVirtualRowsGlide}
              className="flex-1"
            >
              {(index) => {
                const file = clean[index]!
                const entryKey = changeEntryKey(file)
                return (
                  <FileEntry
                    key={entryKey}
                    status={status}
                    panelProjectPath={rowPanelProjectPath}
                    file={file}
                    ticked={!leftOutSet.has(file)}
                    expanded={false}
                    selected={isSelected(file)}
                    onPick={handlePick}
                    ambiguousPath={duplicatePaths.has(file.path)}
                    onTick={handleTick}
                    onToggle={handleToggle}
                    blocked={discardBlocked}
                  />
                )
              }}
            </VirtualRows>
          ) : useSplitScroll ? (
            <div
              ref={setPlainList}
              onScroll={handlePlainScroll}
              className="relative isolate flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain"
            >
              {clean.map((file) => {
                const entryKey = changeEntryKey(file)
                return (
                  <FileEntry
                    key={entryKey}
                    status={status}
                    panelProjectPath={rowPanelProjectPath}
                    file={file}
                    ticked={!leftOutSet.has(file)}
                    expanded={expandedPaths.has(entryKey)}
                    selected={isSelected(file)}
                    onPick={handlePick}
                    ambiguousPath={duplicatePaths.has(file.path)}
                    onTick={handleTick}
                    onToggle={handleToggle}
                    blocked={discardBlocked}
                    deferPaint
                  />
                )
              })}
            </div>
          ) : (
            clean.map((file) => {
              const entryKey = changeEntryKey(file)
              return (
                <FileEntry
                  key={entryKey}
                  status={status}
                  panelProjectPath={rowPanelProjectPath}
                  file={file}
                  ticked={!leftOutSet.has(file)}
                  expanded={expandedPaths.has(entryKey)}
                  selected={isSelected(file)}
                  onPick={handlePick}
                  ambiguousPath={duplicatePaths.has(file.path)}
                  onTick={handleTick}
                  onToggle={handleToggle}
                  blocked={discardBlocked}
                  deferPaint
                />
              )
            })
          )}
        </>
      )}
    </div>
  )
}

function Loading() {
  return (
    <div className="flex flex-col px-3.5" aria-busy="true">
      {Array.from({ length: 5 }, (_, i) => (
        <div key={i} className="flex h-(--git-row-height) items-center gap-2">
          <Skeleton className="size-4" />
          <Skeleton className="h-3 flex-1" style={{ maxWidth: `${72 - i * 9}%` }} />
        </div>
      ))}
    </div>
  )
}

/** One changed file: its tick, name and line counts, with its diff in place while expanded. */
const FileEntry = memo(function FileEntry({
  status,
  panelProjectPath,
  file,
  ticked,
  expanded,
  selected,
  onPick,
  ambiguousPath,
  onTick,
  onToggle,
  blocked,
  deferPaint = false,
}: {
  status: GitStatus
  panelProjectPath?: string
  file: ChangedFile
  ticked: boolean
  expanded: boolean
  /** The row last used, or the one whose change the panel's diff tab shows. */
  selected: boolean
  onPick: (key: string) => void
  /** True when another change row shares `file.path` (e.g. staged deletion + untracked file). */
  ambiguousPath: boolean
  onTick: (file: ChangedFile, on: boolean) => void
  onToggle: (key: string) => void
  blocked: boolean
  /** Applies content-visibility containment to collapsed rows outside VirtualRows. */
  deferPaint?: boolean
}) {
  const { t } = useTranslation('git')
  const panelId = useId()
  const [actionsMounted, setActionsMounted] = useState(expanded)
  if (expanded && !actionsMounted) setActionsMounted(true)
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuMounted, setMenuMounted] = useState(false)
  const [contextAnchor, setContextAnchor] = useState<VirtualAnchor | null>(null)
  if (menuOpen && !menuMounted) setMenuMounted(true)

  const name = file.path.slice(file.path.lastIndexOf('/') + 1)
  const conflicted = file.status === 'conflicted'
  const root = status.repo?.root ?? status.projectPath
  const targetFolder = panelProjectPath ?? status.projectPath
  const inProject =
    file.status === 'deleted'
      ? null
      : panelProjectPath
        ? repoFileInProject(root, panelProjectPath, file.path)
        : projectRelative(root, status.projectPath, file.path)
  // In the preview tab, which stepping on to the next file keeps to.
  const openDiffTab = (): void =>
    openChangeDiff(status, file, null, {
      ...KEPT,
      preview: true,
      ...(panelProjectPath && { panelProjectPath }),
    })
  const openProjectFile = (): void => {
    if (inProject !== null) openFile(targetFolder, inProject, null, KEPT)
  }
  const entryKey = changeEntryKey(file)
  const discardFile = (): void => {
    openGitDialog(status.projectPath, {
      kind: 'discard',
      entries: [{ path: file.path, status: file.status }],
      ...(ambiguousPath ? {} : { paths: [file.path] }),
    })
  }
  const handleToggleSelf = (): void => onToggle(entryKey)
  const armActions = (): void => {
    if (!actionsMounted) setActionsMounted(true)
  }

  // Known once the change was read, as when the row was expanded.
  const encoding = menuMounted ? peekFileDiff(status.projectPath, file)?.encoding : undefined

  return (
    <div
      data-kettu-slot="git-change-row"
      data-file-entry={file.path}
      data-expanded={expanded || undefined}
      className={cn(
        'shrink-0',
        deferPaint &&
          !expanded &&
          !menuOpen &&
          !menuMounted &&
          '[contain-intrinsic-size:auto_var(--git-row-height)] [content-visibility:auto] focus-within:[content-visibility:visible] hover:[content-visibility:visible]',
      )}
    >
      <div
        aria-current={selected || undefined}
        data-selected={selected || undefined}
        data-actions={menuOpen || undefined}
        onPointerEnter={armActions}
        onPointerDown={armActions}
        onFocus={armActions}
        onContextMenu={(event) => {
          event.preventDefault()
          event.stopPropagation()
          setContextAnchor(pointAnchor(event.clientX, event.clientY))
          setMenuOpen(true)
        }}
        className="kg-row"
      >
        {!conflicted && (
          <Checkbox
            checked={ticked}
            aria-label={t('pane.changes.tick', { name })}
            onCheckedChange={(on) => onTick(file, on)}
          />
        )}
        <GitRowMain
          aria-expanded={expanded}
          aria-controls={panelId}
          aria-label={t(expanded ? 'pane.changes.collapseDiff' : 'pane.changes.expandDiff', {
            name,
          })}
          title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
          onFocus={() => onPick(entryKey)}
          onClick={handleToggleSelf}
        >
          <GitFileLabel path={file.path} status={file.status} />
        </GitRowMain>
        <GitRowEnd
          slots={3}
          counts={
            !conflicted && (
              <LineCounts insertions={file.insertions} deletions={file.deletions} columns />
            )
          }
          actions={
            actionsMounted && (
              <>
                <GitIconButton
                  inRow
                  icon={LinkSquare02Icon}
                  label={t('pane.changes.openDiffTab')}
                  onClick={openDiffTab}
                />
                {inProject !== null && (
                  <GitIconButton
                    inRow
                    icon={File01Icon}
                    label={t('pane.changes.openInFiles')}
                    onClick={openProjectFile}
                  />
                )}
                {!conflicted && (
                  <GitIconButton
                    inRow
                    icon={Delete02Icon}
                    label={t('pane.changes.discardFile')}
                    disabled={blocked}
                    reason={t('pane.changes.discardBlocked')}
                    onClick={discardFile}
                  />
                )}
              </>
            )
          }
        />
      </div>
      {menuMounted && contextAnchor && (
        <DropdownMenu
          open={menuOpen}
          onOpenChange={setMenuOpen}
          onOpenChangeComplete={(open) => {
            if (!open) {
              setMenuMounted(false)
              setContextAnchor(null)
            }
          }}
        >
          <DropdownMenuContent
            anchor={contextAnchor}
            side="right"
            sideOffset={0}
            align="start"
            alignOffset={4}
          >
            <DropdownMenuItem onClick={handleToggleSelf}>
              <Glyph icon={ArrowRight01Icon} size={14} className={cn(expanded && 'rotate-90')} />
              {t(expanded ? 'pane.changes.collapseInline' : 'pane.changes.expandInline')}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={openDiffTab}>
              <Glyph icon={LinkSquare02Icon} size={14} />
              {t('pane.changes.openDiffTab')}
            </DropdownMenuItem>
            {inProject !== null && (
              <DropdownMenuItem onClick={openProjectFile}>
                <Glyph icon={File01Icon} size={14} />
                {t('pane.changes.openInFiles')}
              </DropdownMenuItem>
            )}
            {encoding && (
              <EncodingSubmenu
                target={{ projectPath: status.projectPath, path: file.path, repository: true }}
                shown={encoding}
              />
            )}
            {!conflicted && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" disabled={blocked} onClick={discardFile}>
                  <Glyph icon={Delete02Icon} size={14} />
                  {t('pane.changes.discardFile')}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {expanded && (
        <InlineDiff
          id={panelId}
          name={name}
          status={status}
          file={file}
          onOpenTab={openDiffTab}
          onOpenFile={inProject !== null ? openProjectFile : undefined}
        />
      )}
    </div>
  )
})

/** Lazily loaded, height-capped scrollable inline diff preview shown directly below a file row. */
function InlineDiff({
  id,
  name,
  status,
  file,
  onOpenTab,
  onOpenFile,
}: {
  id: string
  name: string
  status: GitStatus
  file: ChangedFile
  onOpenTab: () => void
  onOpenFile?: () => void
}) {
  const { t } = useTranslation('git')
  const { data, error, retry } = useFileDiff(status.projectPath, file, true)
  const view = useMemo(() => prepareInlineDiff(file, data, error), [file, data, error])

  let body
  if (view.kind === 'loading') {
    body = (
      <div className="flex flex-col gap-1.5 px-3 py-3" aria-busy="true">
        <Skeleton className="h-3 w-2/3" />
        <Skeleton className="h-3 w-1/2" />
        <Skeleton className="h-3 w-3/4" />
      </div>
    )
  } else if (view.kind === 'error') {
    body = (
      <div className="flex flex-col gap-2 px-3 py-2.5">
        <ErrorRow message={view.error} />
        <div className="flex flex-wrap items-center gap-1.5">
          <Button variant="outline" size="xs" onClick={retry}>
            {t('pane.changes.retry')}
          </Button>
          <Button variant="quiet" size="xs" onClick={onOpenTab}>
            {t('pane.changes.openFullDiff')}
          </Button>
        </div>
      </div>
    )
  } else if (view.kind !== 'diff') {
    const message =
      view.kind === 'binary'
        ? t('pane.changes.binary')
        : view.kind === 'too-large'
          ? view.reason === 'diff-too-large'
            ? view.canOpenFullDiff
              ? t('pane.changes.tooLarge')
              : t('pane.changes.tooLargeDiff')
            : view.reason === 'long-lines'
              ? view.canOpenFullDiff
                ? t('pane.changes.tooLargeLongLinesInline')
                : t('pane.changes.tooLargeLongLines')
              : t('pane.changes.tooLargeFile')
          : view.kind === 'renamed-only'
            ? t('pane.changes.renamedOnly', { oldPath: view.oldPath })
            : view.kind === 'empty-added'
              ? t('pane.changes.emptyAdded')
              : view.kind === 'empty-deleted'
                ? t('pane.changes.emptyDeleted')
                : t('pane.changes.same')
    const showOpenFile = view.kind === 'too-large' && !view.canOpenFullDiff
    body = (
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
        <p className="min-w-0 text-small text-tertiary [overflow-wrap:anywhere]">{message}</p>
        {showOpenFile ? (
          onOpenFile && (
            <Button variant="quiet" size="xs" onClick={onOpenFile} className="shrink-0">
              {t('pane.changes.openInFiles')}
            </Button>
          )
        ) : (
          <Button variant="quiet" size="xs" onClick={onOpenTab} className="shrink-0">
            {t('pane.changes.openFullDiff')}
          </Button>
        )}
      </div>
    )
  } else {
    body = (
      <>
        {file.oldPath && file.oldPath !== file.path && (
          <div
            className="truncate border-b border-subtle bg-subtle/60 px-3 py-1 font-mono text-code-sm text-tertiary"
            title={`${file.oldPath} → ${file.path}`}
          >
            {file.oldPath} → {file.path}
          </div>
        )}
        {error && (
          <div className="flex items-center justify-between gap-2 border-b border-subtle bg-danger/8 px-3 py-1">
            <span className="min-w-0 truncate text-small text-danger" title={error}>
              {error.split('\n')[0]}
            </span>
            <Button variant="quiet" size="xs" onClick={retry} className="shrink-0">
              {t('pane.changes.retry')}
            </Button>
          </div>
        )}
        <div data-inline-diff-scroll="" className="max-h-88 overflow-auto overscroll-contain">
          <Diff
            path={file.path}
            oldPath={file.oldPath}
            oldText={view.oldText}
            newText={view.newText}
            patch={view.patch}
            overflow="scroll"
            layout="unified"
            className="git-inline-diff"
          />
        </div>
        {(view.partial || view.truncated) && (
          <div className="flex items-center justify-between gap-2 border-t border-subtle bg-subtle/60 px-3 py-1.5 text-small text-tertiary">
            <span className="min-w-0 truncate">
              {view.partial
                ? view.truncated && view.totalLines !== null
                  ? t('pane.changes.partialPatchTruncated', {
                      shown: view.shownLines,
                      total: view.totalLines,
                    })
                  : t('pane.changes.partialPatch')
                : view.totalLines !== null
                  ? t('pane.changes.truncated', {
                      shown: view.shownLines,
                      total: view.totalLines,
                    })
                  : t('pane.changes.truncatedGeneric')}
            </span>
            <Button variant="quiet" size="xs" onClick={onOpenTab} className="shrink-0">
              {view.partial ? t('pane.changes.openInTab') : t('pane.changes.openFullDiff')}
            </Button>
          </div>
        )}
      </>
    )
  }

  return (
    <div
      id={id}
      role="region"
      aria-label={t('pane.changes.inlineDiffRegion', { name })}
      data-inline-diff={file.path}
      className="-mx-1.5 overflow-hidden border-y border-(--git-line)"
    >
      {body}
    </div>
  )
}
