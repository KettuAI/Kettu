import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  DIFFS_TAG_NAME,
  type DiffLineAnnotation,
  type FileDiffMetadata,
  type SelectedLineRange,
} from '@pierre/diffs'
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  AtIcon,
  File01Icon,
  Layout2ColumnIcon,
  Layout2RowIcon,
  MoreHorizontalIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { prepareDiffTabView } from '@shared/inline-diff-model'
import { mediaKindOfName } from '@shared/media'
import type { PullRequest } from '@shared/git'
import type { PullRequestDiscussionThread } from '@shared/git-discussions'
import type { ShownDiffEncoding } from '@shared/text-encoding'
import { emitAppEvent } from '@renderer/app/events'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { handOffDiscussionText } from '@renderer/features/git/hand-off'
import { PrDiscussionThread } from '@renderer/features/git/pane/pr-discussion-thread'
import {
  discussionsForFile,
  usePullRequestDiscussionsByUrl,
} from '@renderer/features/git/pane/pr-discussions-data'
import { LineCounts } from '@renderer/features/git/parts/counts'
import { LinkSessionContext } from '@renderer/features/session/open-link'
import { useWideEnough } from '@renderer/features/session/markdown/use-wide-enough'
import { PaneContext, PaneIcon, PanelButton } from '@renderer/features/shell/panel-button'
import { isMac, isMod } from '@renderer/lib/platform'
import { setFileDiffStyle, useFileDiffStyle, type DiffStyle } from '@renderer/stores/diff-style'
import { useGitStore } from '@renderer/stores/git'
import {
  diffId,
  diffKey,
  openFile,
  showOpenDiff,
  useFilesStore,
  type DiffTarget,
  type DiffView,
} from '@renderer/stores/files'
import { addPreviewChatContext, usePreviewFloatingChat } from '@renderer/stores/preview-chat'
import type { EncodingTarget } from '@renderer/stores/text-encodings'
import { panelSession, type DocTab } from '@renderer/stores/view'
import { EncodingPassedOver, EncodingSubmenu } from './encoding-menu'
import { FileTypeIcon } from './file-type-icon'
import { PathCopy } from './file-header'
import type { AnchorRect } from './file-note-model'
import { diffChanges } from './diff-changes'
import {
  anchorFileDiscussions,
  discussionOverviewMarks,
  hasDiscussionOutsideHunks,
  toUnifiedLineAnnotations,
  type DiffDiscussionMark,
} from './diff-discussions'
import { DiffFindBar } from './diff-find-bar'
import { DiffImagesView, type ImageLayout } from './diff-images'
import { onlyWhitespaceDiffers, useParsedDiffTab } from './diff-nav'
import { DiffNotice, type DiffNoticeView } from './diff-notice'
import { DiffOverview } from './diff-overview'
import {
  extractDiffSelectionContext,
  measureSelectedDiffLinesRect,
  readDiffDomSelection,
  type DiffDomSelection,
} from './diff-selection'
import {
  dropLanding,
  useChangeStepper,
  useDiffFiles,
  useStepKeys,
  type ChangeStepper,
  type DiffFiles,
  type StepDirection,
} from './diff-stepper'
import { FilesDiff } from './files-diff'
import {
  buildDomMarkdownFindIndex,
  buildDomMarkdownFindMatches,
  clearFileFindMarks,
  setFileFindMarks,
} from './markdown-find-marks'
import { SplitDiff, type SplitDiffHandle, type SplitDiffNoteSpec } from './split-diff'
import { useDiffImages } from './use-diff-images'
import { mentionLines, selectedLines, type MentionMiss } from './mention-lines'
import { PreviewSelectionToolbar } from './preview-selection-toolbar'

const UNREAD: DiffView = { result: null, error: null }
const FROM_PANEL = { fromPanel: true }
// Two columns of code need this much room; a narrower view has one, whatever was chosen.
const SPLIT_MIN_WIDTH = 720
const PREVIOUS_KEYS = isMac ? '\u21e7F7' : 'Shift+F7'

/**
 * A diff tab's content: its context bar, then a file's change, uncommitted against `HEAD` or at a
 * commit.
 */
export function DiffPreview({
  projectPath,
  panel,
  tab,
}: {
  projectPath: string
  panel?: string
  tab: Extract<DocTab, { kind: 'diff' }>
}) {
  const { t } = useTranslation('files')
  const { path, oldPath, ref, projectFile, repoPath } = tab
  const view = useFilesStore((s) => s.diffs[diffKey(projectPath, diffId(tab))] ?? UNREAD)
  // Read as the tab shows: again after it was left, and after a restart brought it back.
  useEffect(() => {
    showOpenDiff(projectPath, { path, oldPath, ref, projectFile, ...(repoPath && { repoPath }) })
  }, [projectPath, path, oldPath, ref, projectFile, repoPath])
  const { result, error } = view
  const tabView = useMemo(() => prepareDiffTabView(result, error), [result, error])
  const parsed = useParsedDiffTab(result?.path ?? path, oldPath, tabView)
  const blank = useMemo(
    () =>
      tabView.kind === 'full' &&
      tabView.oldText !== null &&
      tabView.newText !== null &&
      onlyWhitespaceDiffers(tabView.oldText, tabView.newText),
    [tabView],
  )
  const [showBlank, setShowBlank] = useState(false)
  // A change too large to show has no text to read in another encoding.
  const encoding = result && (result.binary || !result.tooLarge) ? result.encoding : undefined
  const notice: DiffNoticeView | null =
    tabView.kind === 'patch'
      ? parsed
        ? null
        : { kind: 'too-large', reason: result?.tooLargeReason ?? 'file-too-large' }
      : tabView.kind === 'full'
        ? parsed
          ? blank && !showBlank
            ? { kind: 'whitespace' }
            : null
          : { kind: tabView.newText === null ? 'empty-deleted' : 'empty-added' }
        : tabView

  const picture =
    (notice?.kind === 'binary' || notice?.kind === 'too-large') && mediaKindOfName(path) === 'image'
  const images = useDiffImages(projectPath, tab, result, picture)
  const [imageLayout, setImageLayout] = useState<ImageLayout>('beside')

  const root = useRef<HTMLDivElement>(null)
  const stepper = useRef<ChangeStepper | null>(null)
  const files = useDiffFiles(projectPath, tab, panel !== undefined)
  const step = useCallback(
    (direction: StepDirection) => {
      if (stepper.current?.step(direction)) return
      if (direction === 1) files.next?.()
      else files.previous?.()
    },
    [files],
  )
  useStepKeys(root, step)
  const settled = notice !== null && notice.kind !== 'loading'
  useEffect(() => {
    if (settled) dropLanding(projectPath, { path, oldPath, ref, projectFile, repoPath })
  }, [settled, projectPath, path, oldPath, ref, projectFile, repoPath])

  const findTarget = diffKey(projectPath, diffId(tab))

  return (
    <div
      ref={root}
      data-kettu-slot="diff-view"
      data-diff-tab=""
      data-diff-find-target={parsed && !notice ? findTarget : undefined}
      className="kp-doc"
    >
      {parsed && !notice ? (
        <Changes
          key={`${result?.path ?? path}\0${ref ?? ''}`}
          projectPath={projectPath}
          panel={panel}
          diff={tab}
          findTarget={findTarget}
          files={files}
          stepperRef={stepper}
          onStep={step}
          fileDiff={parsed.fileDiff}
          partialPatch={parsed.partialPatch}
          encoding={result?.encoding}
        />
      ) : (
        <>
          <Bar
            projectPath={projectPath}
            diff={tab}
            files={files}
            onStep={step}
            encoding={encoding}
            layout={
              images !== null &&
              images !== 'loading' &&
              images.before &&
              images.after && (
                <SegmentedControl<ImageLayout>
                  aria-label={t('diff.imageLayout')}
                  variant="tray"
                  size="md"
                  value={imageLayout}
                  onChange={setImageLayout}
                  options={[
                    { value: 'beside', label: t('diff.imageBeside') },
                    { value: 'over', label: t('diff.imageOver') },
                  ]}
                />
              )
            }
          />
          <PassedOver projectPath={projectPath} diff={tab} encoding={encoding} />
          <div className="kp-doc__body">
            {images !== null && images !== 'loading' ? (
              <DiffImagesView images={images} layout={imageLayout} />
            ) : (
              <DiffNotice
                view={images === 'loading' || !notice ? { kind: 'loading' } : notice}
                path={path}
                oldPath={oldPath}
                listed={files.listed}
                textless={result?.oldText === null && result.newText === null}
                encoding={encoding}
                onOpenFile={
                  projectFile !== null
                    ? () => openFile(projectPath, projectFile, null, FROM_PANEL)
                    : undefined
                }
                onShowWhitespace={() => setShowBlank(true)}
              />
            )}
          </div>
        </>
      )}
    </div>
  )
}

const splitPath = (path: string): [folder: string, name: string] => {
  const slash = path.lastIndexOf('/')
  return [path.slice(0, Math.max(slash, 0)), path.slice(slash + 1)]
}

/** The file's icon, name and folder, with what a renamed one had for them before. */
function DiffFileName({ path, oldPath }: { path: string; oldPath: string | null }) {
  const [folder, name] = splitPath(path)
  const [oldFolder, oldName] = oldPath ? splitPath(oldPath) : [folder, name]
  return (
    <span className="kp-diff-name">
      <FileTypeIcon path={path} className="size-4 shrink-0" />
      <b>{oldName === name ? name : `${oldName} → ${name}`}</b>
      <span>{oldFolder === folder ? folder : `${oldFolder || '/'} → ${folder || '/'}`}</span>
    </span>
  )
}

/**
 * The diff's context bar: its path, a commit's two versions and the line counts, then how the change
 * is laid out, the steps through the changes and files, and Open file.
 */
function Bar({
  projectPath,
  diff,
  files,
  encoding,
  counts,
  layout,
  hideRef = false,
  changes = 0,
  current = null,
  onStep,
}: {
  projectPath: string
  diff: DiffTarget
  files: DiffFiles
  encoding?: ShownDiffEncoding
  counts?: ReactNode
  /** The control for how both sides lie, where there is a choice. */
  layout?: ReactNode
  /** Hides the commit ref in the toolbar when the split view shows versions above each column. */
  hideRef?: boolean
  changes?: number
  /** The change gone to last, from 0. */
  current?: number | null
  onStep: (direction: StepDirection) => void
}) {
  const { t } = useTranslation('files')
  const inFile = (end: number) => changes > 0 && current !== end
  const back = inFile(0) || files.previous !== null
  const on = inFile(changes - 1) || files.next !== null
  return (
    <PaneContext
      tools={
        <>
          {layout}
          {(changes > 0 || back || on) && (
            <span className="kp-doc__hunks">
              {changes > 0 && (
                <span className="px-1.5 whitespace-nowrap tabular">
                  {current === null
                    ? t('diff.hunks', { count: changes })
                    : t('diff.position', { current: current + 1, total: changes })}
                </span>
              )}
              {/* Kept focusable at either end, so the keyboard's focus stays where it was. */}
              <PanelButton
                label={t('diff.previous')}
                shortcut={PREVIOUS_KEYS}
                unavailable={!back}
                onClick={() => onStep(-1)}
              >
                <PaneIcon icon={ArrowUp01Icon} />
              </PanelButton>
              <PanelButton
                label={t('diff.next')}
                shortcut="F7"
                unavailable={!on}
                onClick={() => onStep(1)}
              >
                <PaneIcon icon={ArrowDown01Icon} />
              </PanelButton>
            </span>
          )}
          <PanelButton
            label={t('diff.openFile')}
            disabled={diff.projectFile === null}
            onClick={() =>
              diff.projectFile !== null && openFile(projectPath, diff.projectFile, null, FROM_PANEL)
            }
          >
            <PaneIcon icon={File01Icon} />
          </PanelButton>
          {encoding && <More projectPath={projectPath} diff={diff} encoding={encoding} />}
        </>
      }
    >
      <PathCopy
        path={diff.path}
        shown={diff.oldPath ? `${diff.oldPath} → ${diff.path}` : diff.path}
      >
        <DiffFileName path={diff.path} oldPath={diff.oldPath} />
      </PathCopy>
      {diff.ref && !hideRef && (
        <span className="kp-doc__ref">
          {(diff.baseRef ?? files.parent) && (
            <span>{(diff.baseRef ?? files.parent)!.slice(0, 7)} → </span>
          )}
          {diff.ref.slice(0, 7)}
        </span>
      )}
      {counts}
    </PaneContext>
  )
}

const encodingTargetOf = (projectPath: string, diff: DiffTarget): EncodingTarget => ({
  projectPath: diff.repoPath ?? projectPath,
  path: diff.path,
  repository: true,
})

/** The diff's own menu, which has the encoding its text is shown in. */
function More({
  projectPath,
  diff,
  encoding,
}: {
  projectPath: string
  diff: DiffTarget
  encoding: ShownDiffEncoding
}) {
  const { t } = useTranslation('files')
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <button
                  type="button"
                  aria-label={t('panel.more')}
                  className="kp-tool app-region-no-drag"
                />
              }
            />
          }
        >
          <PaneIcon icon={MoreHorizontalIcon} />
        </TooltipTrigger>
        <TooltipContent>{t('panel.more')}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-56">
        <EncodingSubmenu
          target={encodingTargetOf(projectPath, diff)}
          shown={encoding}
          onChosen={() => showOpenDiff(projectPath, diff)}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function PassedOver({
  projectPath,
  diff,
  encoding,
}: {
  projectPath: string
  diff: DiffTarget
  encoding?: ShownDiffEncoding
}) {
  if (!encoding?.passedOver) return null
  return (
    <EncodingPassedOver
      target={encodingTargetOf(projectPath, diff)}
      encoding={encoding.passedOver}
      onChosen={() => showOpenDiff(projectPath, diff)}
    />
  )
}

/** Between one column and the old and new file side by side, for full-file diff tabs on this device. */
function DiffStyleToggle() {
  const { t } = useTranslation('files')
  const style = useFileDiffStyle((s) => s.style)
  return (
    <SegmentedControl<DiffStyle>
      aria-label={t('diff.style')}
      variant="tray"
      size="md"
      value={style}
      onChange={setFileDiffStyle}
      options={[
        {
          value: 'split',
          icon: <PaneIcon icon={Layout2ColumnIcon} />,
          ariaLabel: t('diff.split'),
        },
        {
          value: 'unified',
          icon: <PaneIcon icon={Layout2RowIcon} />,
          ariaLabel: t('diff.unified'),
        },
      ]}
    />
  )
}

function Changes({
  projectPath,
  panel,
  diff,
  findTarget,
  files,
  stepperRef,
  onStep,
  fileDiff,
  partialPatch,
  encoding,
}: {
  projectPath: string
  panel?: string
  diff: DiffTarget
  findTarget: string
  files: DiffFiles
  /** Where the tab finds the way through this file's changes. */
  stepperRef: RefObject<ChangeStepper | null>
  onStep: (direction: StepDirection) => void
  fileDiff: FileDiffMetadata
  partialPatch: boolean
  encoding?: ShownDiffEncoding
}) {
  const { t } = useTranslation(['files', 'composer'])
  const { t: tGit } = useTranslation('git')
  const bodyRef = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const splitRef = useRef<SplitDiffHandle | null>(null)
  const floatingChat = usePreviewFloatingChat()
  const sessionId = panel ? panelSession(panel) : null
  const repoPath = diff.repoPath ?? projectPath
  const prUrl = diff.prUrl ?? null
  const currentPr = useGitStore((s) => (prUrl ? (s.currentPr[repoPath] ?? null) : null))
  const discussionsState = usePullRequestDiscussionsByUrl(
    repoPath,
    prUrl,
    currentPr?.headOid ?? diff.ref ?? null,
    prUrl !== null,
  )
  const [selected, setSelected] = useState<SelectedLineRange | null>(null)
  const [lineAnchor, setLineAnchor] = useState<AnchorRect | null>(null)
  const [domSelection, setDomSelection] = useState<DiffDomSelection | null>(null)
  const [miss, setMiss] = useState<MentionMiss | null>(null)
  const [findQuery, setFindQuery] = useState('')
  const [findSummary, setFindSummary] = useState({ total: 0, capped: false })
  const [activeMatchIndex, setActiveMatchIndex] = useState(-1)
  const unifiedFindOwnerRef = useRef({})
  const unifiedRangesRef = useRef<Range[]>([])

  const displayPath = diff.projectFile ?? diff.path

  const changes = useMemo(() => diffChanges(fileDiff), [fileDiff])
  const [box, setBox] = useState<HTMLDivElement | null>(null)
  const wide = useWideEnough(box, SPLIT_MIN_WIDTH)
  const chosen = useFileDiffStyle((s) => s.style)
  // A file with one side has nothing to lay beside it.
  const oneSided = fileDiff.type === 'new' || fileDiff.type === 'deleted'
  const isSplit = wide && !oneSided && chosen === 'split'
  const fileDiscussions = useMemo(() => {
    const threads = discussionsState.data?.threads
    if (!prUrl || !threads || threads.length === 0) return []
    return discussionsForFile(threads, diff.path, diff.oldPath)
  }, [discussionsState.data?.threads, prUrl, diff.path, diff.oldPath])
  const anchoredDiscussions = useMemo(
    () => anchorFileDiscussions(fileDiscussions, fileDiff),
    [fileDiscussions, fileDiff],
  )
  const discussionById = useMemo(
    () => new Map(anchoredDiscussions.map((item) => [item.thread.id, item.thread])),
    [anchoredDiscussions],
  )
  const discussionMarks = useMemo(
    () => discussionOverviewMarks(anchoredDiscussions, fileDiff, changes, isSplit),
    [anchoredDiscussions, fileDiff, changes, isSplit],
  )
  const splitNotes = useMemo<SplitDiffNoteSpec[]>(
    () =>
      anchoredDiscussions.map((item) => ({
        key: item.thread.id,
        side: item.side,
        lineNumber: item.lineNumber,
        initialHeight: item.thread.resolved ? 27 : 136,
      })),
    [anchoredDiscussions],
  )
  const unifiedAnnotations = useMemo(
    () => (isSplit ? undefined : toUnifiedLineAnnotations(anchoredDiscussions)),
    [isSplit, anchoredDiscussions],
  )
  const expandUnchangedForDiscussions = useMemo(
    () => !isSplit && hasDiscussionOutsideHunks(anchoredDiscussions, fileDiff),
    [isSplit, anchoredDiscussions, fileDiff],
  )

  const prForHandOff = useMemo<PullRequest | null>(() => {
    if (!prUrl) return null
    if (currentPr && currentPr.url === prUrl) return currentPr
    const numMatch = /\/(?:pull|merge_requests)\/(\d+)\/?$/.exec(prUrl)
    if (!numMatch) return null
    const provider =
      discussionsState.data?.provider ?? (prUrl.includes('/merge_requests/') ? 'gitlab' : 'github')
    return {
      provider,
      url: prUrl,
      owner: '',
      repo: '',
      number: Number(numMatch[1]),
      title: '',
      state: 'open',
      head: '',
      base: '',
      checks: { state: 'none', passed: 0, failed: 0, pending: 0, runs: [] },
      review: null,
      mergeable: 'unknown',
      updatedAt: 0,
      author: null,
      createdAt: 0,
      mergedAt: null,
      closedAt: null,
      additions: 0,
      deletions: 0,
      changedFiles: 0,
    }
  }, [prUrl, currentPr, discussionsState.data?.provider])

  const handleDiscussionHandOff = useCallback(
    (thread: PullRequestDiscussionThread) => {
      if (!prForHandOff) return
      const text = handOffDiscussionText(prForHandOff, thread, tGit)
      if (text) emitAppEvent({ kind: 'insert-into-composer', sessionId, text })
    },
    [prForHandOff, sessionId, tGit],
  )

  const renderSplitNote = useCallback(
    (key: string) => {
      const thread = discussionById.get(key)
      if (!thread || !prUrl) return null
      return (
        <LinkSessionContext value={sessionId}>
          <PrDiscussionThread
            projectPath={repoPath}
            prUrl={prUrl}
            thread={thread}
            foldWhenResolved
            onHandOff={prForHandOff ? handleDiscussionHandOff : undefined}
          />
        </LinkSessionContext>
      )
    },
    [discussionById, prUrl, sessionId, repoPath, prForHandOff, handleDiscussionHandOff],
  )

  const renderUnifiedAnnotation = useCallback(
    (annotation: DiffLineAnnotation<PullRequestDiscussionThread>) => {
      const thread = annotation.metadata
      if (!thread || !prUrl) return null
      return (
        <div className="ksd__note-unified">
          <LinkSessionContext value={sessionId}>
            <PrDiscussionThread
              projectPath={repoPath}
              prUrl={prUrl}
              thread={thread}
              foldWhenResolved
              onHandOff={prForHandOff ? handleDiscussionHandOff : undefined}
            />
          </LinkSessionContext>
        </div>
      )
    },
    [prUrl, sessionId, repoPath, prForHandOff, handleDiscussionHandOff],
  )

  const handleGoToDiscussion = useCallback(
    (mark: DiffDiscussionMark) => {
      if (isSplit) {
        splitRef.current?.scrollToLine(mark.side, mark.lineNumber)
        return
      }
      const viewport = scroller.current
      if (!viewport) return
      const el = viewport.querySelector<HTMLElement>(`[data-thread-id="${CSS.escape(mark.id)}"]`)
      if (el) {
        const rect = el.getBoundingClientRect()
        const bounds = viewport.getBoundingClientRect()
        viewport.scrollTop = Math.max(
          0,
          viewport.scrollTop + rect.top - bounds.top - bounds.height / 3,
        )
        return
      }
      const ratio = mark.top / 100
      viewport.scrollTop = Math.max(0, ratio * viewport.scrollHeight - viewport.clientHeight / 3)
    },
    [isSplit],
  )

  const stepper = useChangeStepper(projectPath, diff, scroller, changes, splitRef, isSplit)
  useLayoutEffect(() => {
    stepperRef.current = stepper
    return () => {
      stepperRef.current = null
    }
  }, [stepper, stepperRef])

  const commitHeader = useMemo(
    () =>
      isSplit && diff.ref !== null
        ? { parent: files.parent, ref: diff.ref, subject: files.subject }
        : null,
    [diff.ref, files.parent, files.subject, isSplit],
  )

  const handleFindSummary = useCallback((summary: { total: number; capped: boolean }) => {
    setFindSummary((prev) =>
      prev.total === summary.total && prev.capped === summary.capped ? prev : summary,
    )
  }, [])

  const scrollUnifiedRange = useCallback((range: Range | undefined) => {
    const viewport = scroller.current
    if (!viewport || !range) return
    const rect = range.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) return
    const bounds = viewport.getBoundingClientRect()
    if (rect.top >= bounds.top + 56 && rect.bottom <= bounds.bottom - 36) return
    viewport.scrollTop = Math.max(0, viewport.scrollTop + rect.top - bounds.top - bounds.height / 3)
  }, [])

  // Highlight find hits inside `@pierre/diffs` shadow DOM when in unified view.
  useEffect(() => {
    const owner = unifiedFindOwnerRef.current
    if (isSplit || findQuery.length === 0) {
      unifiedRangesRef.current = []
      clearFileFindMarks(owner)
      return
    }
    const run = () => {
      const shadowRoot = scroller.current?.querySelector(DIFFS_TAG_NAME)?.shadowRoot
      if (!shadowRoot) return
      const index = buildDomMarkdownFindIndex(shadowRoot as unknown as Element)
      const result = buildDomMarkdownFindMatches(index, findQuery)
      unifiedRangesRef.current = result.ranges
      setFindSummary({ total: result.ranges.length, capped: result.capped })
      const nextIdx = result.ranges.length > 0 ? 0 : -1
      setActiveMatchIndex(nextIdx)
      setFileFindMarks(owner, result.ranges, nextIdx)
      if (nextIdx >= 0) scrollUnifiedRange(result.ranges[nextIdx])
    }
    const frame = requestAnimationFrame(run)
    return () => {
      cancelAnimationFrame(frame)
      clearFileFindMarks(owner)
    }
  }, [fileDiff, findQuery, isSplit, scrollUnifiedRange])

  const onStepFindMatch = useCallback(
    (index: number) => {
      if (isSplit) {
        splitRef.current?.scrollToMatchIndex(index)
        return
      }
      const ranges = unifiedRangesRef.current
      setFileFindMarks(unifiedFindOwnerRef.current, ranges, index)
      scrollUnifiedRange(ranges[index])
    },
    [isSplit, scrollUnifiedRange],
  )

  const onSelect = useCallback((range: SelectedLineRange | null) => {
    setSelected(range)
    if (range) setDomSelection(null)
    setMiss(null)
  }, [])
  // Lines of a commit are not the file as it is now, so only the working tree's are mentioned.
  const mentionable = diff.ref === null && diff.projectFile !== null
  const lines = mentionable ? selectedLines(selected) : null

  const lineContext = useMemo(
    () =>
      floatingChat.active && selected
        ? extractDiffSelectionContext(fileDiff, selected, displayPath)
        : null,
    [floatingChat.active, selected, fileDiff, displayPath],
  )

  const activeToolbar = useMemo(() => {
    if (!floatingChat.active || !floatingChat.sessionId) return null
    if (lineContext && lineAnchor) {
      return { context: lineContext, rect: lineAnchor }
    }
    if (domSelection) {
      return { context: domSelection.context, rect: domSelection.rect }
    }
    return null
  }, [floatingChat.active, floatingChat.sessionId, lineContext, lineAnchor, domSelection])

  // Track the viewport position of `@pierre/diffs` gutter line selections across renders and scrolls.
  useEffect(() => {
    if (!floatingChat.active || !selected) return
    let frame = 0
    const measure = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        setLineAnchor(measureSelectedDiffLinesRect(scroller.current))
      })
    }
    measure()
    const el = scroller.current
    el?.addEventListener('scroll', measure, { passive: true })
    window.addEventListener('resize', measure)
    return () => {
      cancelAnimationFrame(frame)
      el?.removeEventListener('scroll', measure)
      window.removeEventListener('resize', measure)
    }
  }, [floatingChat.active, selected, fileDiff, isSplit])

  // Track mouse/keyboard text selections inside split view or `@pierre/diffs` shadow DOM while in fullscreen preview.
  useEffect(() => {
    if (!floatingChat.active) return
    const el = scroller.current
    if (!el) return
    let frame = 0
    const refresh = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const next = readDiffDomSelection(el, fileDiff, displayPath)
        setDomSelection(next)
      })
    }
    const onSelectionChange = () => {
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed) {
        setDomSelection(null)
      }
    }
    const onScroll = () => {
      setDomSelection((prev) => (prev ? readDiffDomSelection(el, fileDiff, displayPath) : null))
    }
    el.addEventListener('mouseup', refresh)
    el.addEventListener('keyup', refresh)
    el.addEventListener('scroll', onScroll, { passive: true })
    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      cancelAnimationFrame(frame)
      el.removeEventListener('mouseup', refresh)
      el.removeEventListener('keyup', refresh)
      el.removeEventListener('scroll', onScroll)
      document.removeEventListener('selectionchange', onSelectionChange)
    }
  }, [floatingChat.active, fileDiff, displayPath, isSplit])

  const clearSelection = useCallback(() => {
    setSelected(null)
    setLineAnchor(null)
    setDomSelection(null)
    window.getSelection()?.removeAllRanges()
  }, [])

  const attachToFloatingChat = useCallback(
    (expand: boolean) => {
      if (!floatingChat.active || !floatingChat.sessionId || !activeToolbar) return
      const { limitReached } = addPreviewChatContext(
        floatingChat.sessionId,
        activeToolbar.context,
        {
          panel: floatingChat.panel,
          expand,
          focus: true,
        },
      )
      if (limitReached) toast(t('files:floatingChat.contextLimit'))
      clearSelection()
    },
    [
      floatingChat.active,
      floatingChat.sessionId,
      floatingChat.panel,
      activeToolbar,
      clearSelection,
      t,
    ],
  )

  // Support Mod+L to quote the active diff selection directly into the floating chat.
  useEffect(() => {
    if (!floatingChat.active || !activeToolbar) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === 'Escape') {
        event.preventDefault()
        clearSelection()
        return
      }
      if (isMod(event) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'l') {
        event.preventDefault()
        attachToFloatingChat(false)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [floatingChat.active, activeToolbar, attachToFloatingChat, clearSelection])

  const mention = (): void => {
    if (!lines || diff.projectFile === null) return
    const missed = mentionLines(projectPath, diff.projectFile, lines, panel)
    setMiss(missed)
    if (!missed) setSelected(null)
  }

  return (
    <>
      <Bar
        projectPath={projectPath}
        diff={diff}
        files={files}
        encoding={encoding}
        layout={wide && !oneSided && <DiffStyleToggle />}
        hideRef={commitHeader !== null}
        changes={changes.list.length}
        current={stepper.current}
        onStep={onStep}
        counts={
          <LineCounts
            insertions={fileDiff.hunks.reduce((sum, hunk) => sum + hunk.additionLines, 0)}
            deletions={fileDiff.hunks.reduce((sum, hunk) => sum + hunk.deletionLines, 0)}
            className="ml-1"
          />
        }
      />
      <PassedOver projectPath={projectPath} diff={diff} encoding={encoding} />
      <div
        ref={bodyRef}
        className="kp-doc__body flex flex-col"
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          if (event.key === 'Escape' && (selected || domSelection)) {
            // Handled here, so neither the session nor fullscreen exit takes this Esc.
            event.preventDefault()
            clearSelection()
          }
        }}
      >
        <div ref={setBox} className="relative flex min-h-0 flex-1">
          {isSplit ? (
            <SplitDiff
              fileDiff={fileDiff}
              path={diff.path}
              commitHeader={commitHeader}
              currentChange={stepper.current}
              onSelectChange={stepper.select}
              onScrollAway={stepper.onScroll}
              selected={selected}
              onSelect={onSelect}
              findQuery={findQuery}
              activeMatchIndex={activeMatchIndex}
              onFindSummary={handleFindSummary}
              controllerRef={splitRef}
              scrollerRef={scroller}
              notes={splitNotes.length > 0 ? splitNotes : undefined}
              renderNote={splitNotes.length > 0 ? renderSplitNote : undefined}
              overview={
                <DiffOverview
                  changes={changes}
                  split
                  gone={false}
                  onGoTo={stepper.goTo}
                  discussions={discussionMarks.length > 0 ? discussionMarks : undefined}
                  onGoToDiscussion={handleGoToDiscussion}
                />
              }
            />
          ) : (
            <>
              {/* Focusable, so a click on a line focuses it and Esc reaches the handler above. */}
              <div
                ref={scroller}
                tabIndex={-1}
                data-selectable=""
                data-diff-scroller=""
                className="relative min-w-0 flex-1 overflow-y-auto overscroll-contain pb-9 outline-none"
              >
                <FilesDiff
                  fileDiff={fileDiff}
                  diffStyle="unified"
                  selected={selected}
                  onSelect={onSelect}
                  onDrawn={stepper.drawn}
                  lineAnnotations={
                    unifiedAnnotations && unifiedAnnotations.length > 0
                      ? unifiedAnnotations
                      : undefined
                  }
                  renderAnnotation={
                    unifiedAnnotations && unifiedAnnotations.length > 0
                      ? renderUnifiedAnnotation
                      : undefined
                  }
                  expandUnchanged={expandUnchangedForDiscussions}
                />
              </div>
              <DiffOverview
                changes={changes}
                split={false}
                gone={fileDiff.type === 'deleted'}
                onGoTo={stepper.goTo}
                discussions={discussionMarks.length > 0 ? discussionMarks : undefined}
                onGoToDiscussion={handleGoToDiscussion}
              />
            </>
          )}
          <DiffFindBar
            targetKey={findTarget}
            total={findQuery.length === 0 ? 0 : findSummary.total}
            capped={findQuery.length === 0 ? false : findSummary.capped}
            activeIndex={activeMatchIndex}
            onQueryChange={(next) => {
              setFindQuery(next)
              setActiveMatchIndex(next.length > 0 ? 0 : -1)
              if (next.length === 0) setFindSummary({ total: 0, capped: false })
            }}
            onActiveIndexChange={setActiveMatchIndex}
            onStepMatch={onStepFindMatch}
            onClose={() => {
              setFindQuery('')
              setActiveMatchIndex(-1)
              setFindSummary({ total: 0, capped: false })
            }}
            viewportRef={scroller}
          />
          {!floatingChat.active &&
            (miss ? (
              <span className="kp-doc__hint" data-tone="error">
                {miss === 'full' ? t('composer:attachments.limit') : t('diff.noComposer')}
              </span>
            ) : lines ? (
              <button type="button" className="kp-lines" onClick={mention}>
                <PaneIcon icon={AtIcon} size={13} />
                {lines[0] === lines[1]
                  ? t('diff.mentionLine', { line: lines[0] })
                  : t('diff.mentionLines', { start: lines[0], end: lines[1] })}
              </button>
            ) : (
              mentionable && <span className="kp-doc__hint">{t('diff.selectHint')}</span>
            ))}
        </div>
        {activeToolbar && (
          <PreviewSelectionToolbar
            rect={activeToolbar.rect}
            containerRef={bodyRef}
            onAskAgent={() => attachToFloatingChat(true)}
            onQuoteToChat={() => attachToFloatingChat(false)}
          />
        )}
        {partialPatch && (
          <div
            role="status"
            data-partial-patch-footer=""
            className="flex flex-none items-center justify-between gap-2 border-t border-subtle bg-subtle/60 px-3 py-1.5 text-small text-tertiary"
          >
            <span className="min-w-0 truncate">{t('files:diff.partialPatchNotice')}</span>
            {diff.projectFile !== null && (
              <Button
                variant="quiet"
                size="xs"
                className="shrink-0"
                onClick={() =>
                  diff.projectFile !== null &&
                  openFile(projectPath, diff.projectFile, null, FROM_PANEL)
                }
              >
                {t('files:diff.openFile')}
              </Button>
            )}
          </div>
        )}
      </div>
    </>
  )
}
