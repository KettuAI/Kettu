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
  Link01Icon,
  Layout2ColumnIcon,
  Layout2RowIcon,
  MoreHorizontalIcon,
  SparklesIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { DIFF_ASK_DISABLED_KEY, type DiffAskTarget } from '@shared/diff-ask'
import {
  diffChangeIdentityKeys,
  extractDiffChangeRefs,
  type DiffChangeRef,
} from '@shared/diff-change'
import type { ChangedFile, PullRequest } from '@shared/git'
import type { PullRequestDiscussionThread } from '@shared/git-discussions'
import { prepareDiffTabView } from '@shared/inline-diff-model'
import { mediaKindOfName } from '@shared/media'
import { buildSplitLayout, type SplitDiffLayout } from '@shared/split-diff'
import {
  extractSplitSelectionText,
  isSplitSelectionCollapsed,
  normalizeSplitSelection,
  type SplitTextSelection,
} from '@shared/split-diff-selection'
import type { ShownDiffEncoding } from '@shared/text-encoding'
import { emitAppEvent } from '@renderer/app/events'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Spinner } from '@renderer/components/ui/spinner'
import { toast } from '@renderer/components/ui/toast'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { handOffDiscussionText } from '@renderer/features/git/hand-off'
import { PrDiscussionThread } from '@renderer/features/git/pane/pr-discussion-thread'
import {
  discussionsForFile,
  usePullRequestDiscussionsByUrl,
} from '@renderer/features/git/pane/pr-discussions-data'
import { GitNotice } from '@renderer/features/git/parts/bar'
import { LineCounts } from '@renderer/features/git/parts/counts'
import { GIT_MENU_CLASS } from '@renderer/features/git/parts/menu'
import { LinkSessionContext } from '@renderer/features/session/open-link'
import { useWideEnough } from '@renderer/features/session/markdown/use-wide-enough'
import { useTitleMenu } from '@renderer/features/shell/pane-title'
import { PaneContext, PaneIcon, PanelButton } from '@renderer/features/shell/panel-button'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { useFormattedShortcut } from '@renderer/lib/shortcuts'
import { cn } from '@renderer/lib/utils'
import { setFileDiffStyle, useFileDiffStyle, type DiffStyle } from '@renderer/stores/diff-style'
import {
  diffId,
  diffKey,
  openFile,
  reloadOpenDiff,
  showOpenDiff,
  useFilesStore,
  type DiffTarget,
  type DiffView,
  type OpenFile,
} from '@renderer/stores/files'
import { receiveGitStatus, refreshGitProject, useGitStore } from '@renderer/stores/git'
import {
  beginRevertDiffChangeSelection,
  beginUndoRevertDiffChangeSelection,
  cancelRevertDiffChangeSelection,
  cancelUndoRevertDiffChangeSelection,
  completeRevertDiffChangeSelection,
  reconcilePartialSelections,
  resolveExcludedKeysForSnapshot,
  restoreFileSelection,
  snapshotFileSelection,
  syncDiffSnapshot,
  toggleDiffChange,
  useFilePartialSelection,
  type SavedFileSelection,
} from '@renderer/stores/git-partial-selection'
import type { EncodingTarget } from '@renderer/stores/text-encodings'
import { panelSession, useViewStore, type DocTab } from '@renderer/stores/view'
import { encodingMenuItem } from './encoding-choice'
import { EncodingPassedOver, EncodingSubmenu } from './encoding-menu'
import { FileTypeIcon } from './file-type-icon'
import { PathCopy } from './file-header'
import { useNoteSendAvailability } from './file-note-send'
import { DiffAskBar } from './diff-ask-bar'
import { diffChanges, rowsOfChange } from './diff-changes'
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
import { SplitOverview, UnifiedOverview } from './diff-overview'
import {
  extractDiffChangeContext,
  extractDiffSelectionContext,
  findHunkForRange,
  readDiffDomSelection,
  type DiffDomSelection,
} from './diff-selection'
import {
  dropLanding,
  useChangeStepper,
  useDiffFiles,
  useRegisterDiffStepper,
  useStepKeys,
  type ChangeStepper,
  type DiffFiles,
  type StepDirection,
} from './diff-stepper'
import { FilesDiff } from './files-diff'
import { hunkHeader } from './hunk-header'
import { copyPaths } from './operations'
import {
  buildDomMarkdownFindIndex,
  buildDomMarkdownFindMatches,
  clearFileFindMarks,
  setFileFindMarks,
} from './markdown-find-marks'
import {
  SplitDiff,
  type DiffPartialControl,
  type DiffRevertControl,
  type SplitDiffHandle,
  type SplitDiffNoteSpec,
} from './split-diff'
import { UnifiedDiffActions } from './unified-diff-actions'
import { useDiffImages } from './use-diff-images'
import { mentionLines } from './mention-lines'

const UNREAD: DiffView = { result: null, error: null }
const NO_LEFT_OUT: readonly string[] = []
const EMPTY_EXCLUDED_SET: ReadonlySet<number> = new Set()
const FROM_PANEL = { fromPanel: true }
const NO_EXPANDED_FOLDS: ReadonlySet<string> = new Set()
// Two columns of code need this much room; a narrower view has one, whatever was chosen.
const SPLIT_MIN_WIDTH = 720
const REVERT_UNDO_MS = 6_000

interface RevertToastState {
  key: string
  undoToken: string
  oldVersion: string
  afterVersion: string
  changeIndex: number
  scrollTop: number
  undoing: boolean
  savedSelection: SavedFileSelection
}

interface RevertNoticeState {
  key: string
  tone: 'warn' | 'bad'
  message: string
}

interface RevertingState {
  key: string
  index: number
}

interface PendingPostMutation {
  scrollTop: number
  nextChange: number | null
}

function hasDirtyEditorForDiff(
  openByProject: Record<string, OpenFile[]>,
  projectPath: string,
  diff: DiffTarget,
): boolean {
  const matchesEntry = (entry: OpenFile): boolean => {
    if (!entry.dirty) return false
    if (diff.projectFile !== null && !entry.root && entry.path === diff.projectFile) return true
    if (diff.repoPath && entry.root === diff.repoPath && entry.relativePath === diff.path) {
      return true
    }
    return false
  }
  const own = openByProject[projectPath]
  if (own?.some(matchesEntry)) return true
  if (diff.repoPath && diff.repoPath !== projectPath) {
    const repoOpen = openByProject[diff.repoPath]
    if (repoOpen?.some((entry) => entry.dirty && !entry.root && entry.path === diff.path)) {
      return true
    }
  }
  return false
}

/**
 * A diff tab's content: its context bar, then a file's change, uncommitted against `HEAD` or at a
 * commit.
 */
export function DiffPreview({
  projectPath,
  panel,
  tab,
  onNavigateFile,
  readOnly = false,
}: {
  projectPath: string
  panel?: string
  tab: Extract<DocTab, { kind: 'diff' }>
  /** Overrides cross-file F7 stepping when embedded inside a split Git pane instead of a tab. */
  onNavigateFile?: (file: ChangedFile) => void
  readOnly?: boolean
}) {
  const { t } = useTranslation('files')
  const { path, oldPath, ref, baseRef, prUrl, projectFile, repoPath, toWorkingTree } = tab
  const key = diffKey(projectPath, diffId(tab))
  const view = useFilesStore((s) => s.diffs[key] ?? UNREAD)
  const hasDirtyEditor = useFilesStore((s) => hasDirtyEditorForDiff(s.open, projectPath, tab))
  // Read as the tab shows: again after it was left, and after a restart brought it back.
  useEffect(() => {
    showOpenDiff(projectPath, {
      path,
      oldPath,
      ref,
      ...(baseRef && { baseRef }),
      ...(prUrl && { prUrl }),
      projectFile,
      ...(repoPath && { repoPath }),
      ...(toWorkingTree && { toWorkingTree }),
    })
  }, [projectPath, path, oldPath, ref, baseRef, prUrl, projectFile, repoPath, toWorkingTree])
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
  const [revertToastState, setRevertToast] = useState<RevertToastState | null>(null)
  const [revertNoticeState, setRevertNotice] = useState<RevertNoticeState | null>(null)
  const [revertingState, setRevertingState] = useState<RevertingState | null>(null)
  const revertToast = revertToastState?.key === key ? revertToastState : null
  const revertNotice = revertNoticeState?.key === key ? revertNoticeState : null
  const revertingIndex = revertingState?.key === key ? revertingState.index : null
  const pendingRestoreRef = useRef<PendingPostMutation | null>(null)
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const mutationBusyRef = useRef(false)
  const activeKeyRef = useRef(key)

  const clearToastTimer = useCallback(() => {
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current)
      toastTimerRef.current = null
    }
  }, [])

  const scheduleToastDismiss = useCallback(() => {
    clearToastTimer()
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null
      setRevertToast((current) => (current?.undoing ? current : null))
    }, REVERT_UNDO_MS)
  }, [clearToastTimer])

  useEffect(() => {
    activeKeyRef.current = key
    clearToastTimer()
    pendingRestoreRef.current = null
    mutationBusyRef.current = false
  }, [key, clearToastTimer])

  useEffect(() => clearToastTimer, [clearToastTimer])

  const target = useMemo<DiffTarget>(
    () => ({
      path,
      oldPath,
      ref,
      ...(baseRef && { baseRef }),
      projectFile,
      ...(repoPath && { repoPath }),
      ...(toWorkingTree && { toWorkingTree }),
    }),
    [path, oldPath, ref, baseRef, projectFile, repoPath, toWorkingTree],
  )

  const handleRevertChange = useCallback(
    async (
      changeIndex: number,
      change: DiffChangeRef,
      allChanges: readonly DiffChangeRef[],
      scrollTop: number,
    ) => {
      if (
        readOnly ||
        ref !== null ||
        baseRef ||
        toWorkingTree ||
        hasDirtyEditor ||
        mutationBusyRef.current
      )
        return
      const oldVersion = result?.oldVersion ?? null
      const newVersion = result?.newVersion ?? null
      if (!oldVersion || !newVersion) return
      const repoProjectPath = repoPath ?? projectPath
      const savedSelection = snapshotFileSelection(repoProjectPath, path, oldPath, {
        snapshot: {
          path,
          oldPath,
          oldVersion,
          newVersion,
          changes: allChanges,
        },
        changeIndex,
      })
      const removedKey = savedSelection.revertedChange?.revertedKey ?? null
      const pendingToken =
        removedKey !== null
          ? beginRevertDiffChangeSelection(repoProjectPath, path, {
              oldVersion,
              fromNewVersion: newVersion,
              removedKey,
            })
          : null
      const runKey = activeKeyRef.current
      mutationBusyRef.current = true
      setRevertingState({ key: runKey, index: changeIndex })
      setRevertNotice(null)
      clearToastTimer()
      try {
        const outcome = await host('git.revertDiffChange', {
          projectPath: repoProjectPath,
          path,
          oldPath,
          oldVersion,
          newVersion,
          change,
        })
        if (pendingToken !== null) {
          completeRevertDiffChangeSelection(
            repoProjectPath,
            path,
            pendingToken,
            outcome.afterVersion,
          )
        }
        receiveGitStatus(outcome.status)
        if (activeKeyRef.current !== runKey) {
          void reconcilePartialSelections(repoProjectPath, undefined, [path])
          return
        }
        const remaining = allChanges.length - 1
        pendingRestoreRef.current = {
          scrollTop,
          nextChange: remaining > 0 ? Math.min(changeIndex, remaining - 1) : null,
        }
        await reloadOpenDiff(projectPath, target)
        if (activeKeyRef.current !== runKey) return
        setRevertToast({
          key: runKey,
          undoToken: outcome.undoToken,
          oldVersion,
          afterVersion: outcome.afterVersion,
          changeIndex,
          scrollTop,
          undoing: false,
          savedSelection,
        })
        scheduleToastDismiss()
      } catch (err) {
        if (pendingToken !== null) {
          cancelRevertDiffChangeSelection(repoProjectPath, path, pendingToken)
        }
        if (activeKeyRef.current !== runKey) return
        setRevertToast(null)
        if (errorCode(err) === 'conflict') {
          await reloadOpenDiff(projectPath, target)
          refreshGitProject(repoPath ?? projectPath)
          if (activeKeyRef.current !== runKey) return
          setRevertNotice({ key: runKey, tone: 'warn', message: t('diff.revertStale') })
        } else {
          setRevertNotice({ key: runKey, tone: 'bad', message: errorMessage(err) })
        }
      } finally {
        if (activeKeyRef.current === runKey) {
          mutationBusyRef.current = false
          setRevertingState(null)
        }
      }
    },
    [
      readOnly,
      ref,
      baseRef,
      toWorkingTree,
      hasDirtyEditor,
      result?.oldVersion,
      result?.newVersion,
      clearToastTimer,
      repoPath,
      projectPath,
      path,
      oldPath,
      target,
      scheduleToastDismiss,
      t,
    ],
  )

  const handleUndoRevert = useCallback(async () => {
    if (!revertToast || revertToast.undoing || mutationBusyRef.current) return
    const snapshot = revertToast
    const runKey = activeKeyRef.current
    const repoProjectPath = repoPath ?? projectPath
    const undoGuardToken = beginUndoRevertDiffChangeSelection(repoProjectPath, path)
    mutationBusyRef.current = true
    clearToastTimer()
    setRevertNotice(null)
    setRevertToast((prev) => (prev ? { ...prev, undoing: true } : null))
    try {
      const outcome = await host('git.undoRevertDiffChange', {
        projectPath: repoProjectPath,
        path,
        oldPath,
        oldVersion: snapshot.oldVersion,
        currentVersion: snapshot.afterVersion,
        undoToken: snapshot.undoToken,
      })
      restoreFileSelection(repoProjectPath, path, oldPath, snapshot.savedSelection)
      receiveGitStatus(outcome.status)
      if (activeKeyRef.current !== runKey) return
      pendingRestoreRef.current = {
        scrollTop: snapshot.scrollTop,
        nextChange: snapshot.changeIndex,
      }
      setRevertToast(null)
      await reloadOpenDiff(projectPath, target)
    } catch (err) {
      cancelUndoRevertDiffChangeSelection(repoProjectPath, path, undoGuardToken)
      if (activeKeyRef.current !== runKey) return
      setRevertToast(null)
      if (errorCode(err) === 'conflict') {
        await reloadOpenDiff(projectPath, target)
        refreshGitProject(repoPath ?? projectPath)
        if (activeKeyRef.current !== runKey) return
        setRevertNotice({ key: runKey, tone: 'warn', message: t('diff.undoRevertStale') })
      } else {
        setRevertNotice({ key: runKey, tone: 'bad', message: errorMessage(err) })
      }
    } finally {
      if (activeKeyRef.current === runKey) {
        mutationBusyRef.current = false
      }
    }
  }, [revertToast, clearToastTimer, repoPath, projectPath, path, oldPath, target, t])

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
  const files = useDiffFiles(
    projectPath,
    tab,
    panel !== undefined || onNavigateFile !== undefined,
    onNavigateFile,
  )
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
    if (settled) {
      dropLanding(projectPath, {
        path,
        oldPath,
        ref,
        ...(baseRef && { baseRef }),
        projectFile,
        repoPath,
        ...(toWorkingTree && { toWorkingTree }),
      })
    }
  }, [settled, projectPath, path, oldPath, ref, baseRef, projectFile, repoPath, toWorkingTree])

  const findTarget = key

  const revertBanner = revertNotice ? (
    <GitNotice
      tone={revertNotice.tone}
      action={
        <Button variant="quiet" size="xs" onClick={() => setRevertNotice(null)}>
          {t('diff.dismissNotice')}
        </Button>
      }
    >
      {revertNotice.message}
    </GitNotice>
  ) : null

  const revertToastEl = revertToast ? (
    <div role="status" aria-live="polite" className="kp-diff-toast" data-revert-toast="">
      <span>{t('diff.reverted')}</span>
      <button
        type="button"
        className="kp-diff-toast__undo"
        data-revert-undo=""
        disabled={revertToast.undoing}
        onClick={() => void handleUndoRevert()}
      >
        {revertToast.undoing && <Spinner className="size-3" />}
        {t('diff.undoRevert')}
      </button>
    </div>
  ) : null

  return (
    <div
      ref={root}
      data-kettu-slot="diff-view"
      data-diff-tab=""
      data-diff-find-target={parsed && !notice ? findTarget : undefined}
      className="kp-doc relative"
    >
      {parsed && !notice ? (
        <Changes
          key={`${result?.path ?? path}\0${baseRef ?? ''}\0${ref ?? ''}\0${toWorkingTree ? 'wt' : ''}`}
          projectPath={projectPath}
          panel={panel}
          diff={tab}
          viewRef={root}
          findTarget={findTarget}
          files={files}
          stepperRef={stepper}
          onStep={step}
          fileDiff={parsed.fileDiff}
          partialPatch={parsed.partialPatch}
          encoding={result?.encoding}
          readOnly={readOnly}
          oldVersion={result?.oldVersion ?? null}
          newVersion={result?.newVersion ?? null}
          hasDirtyEditor={hasDirtyEditor}
          revertingIndex={revertingIndex}
          onRevertChange={handleRevertChange}
          pendingRestoreRef={pendingRestoreRef}
          revertBanner={revertBanner}
          hasRevertToast={revertToast !== null}
          revertToast={revertToastEl}
        />
      ) : (
        <>
          <Bar
            projectPath={projectPath}
            diff={tab}
            viewRef={root}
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
          {revertBanner}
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
          {revertToastEl}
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
  viewRef,
  files,
  encoding,
  counts,
  layout,
  hideRef = false,
  changes = 0,
  current = null,
  onStep,
  askOpen = false,
  askDisabledReason = null,
  onToggleAsk,
}: {
  projectPath: string
  diff: DiffTarget
  viewRef: RefObject<HTMLDivElement | null>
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
  askOpen?: boolean
  askDisabledReason?: string | null
  onToggleAsk?: () => void
}) {
  const { t } = useTranslation('files')
  const previousShortcut = useFormattedShortcut('gitPreviousChange')
  const nextShortcut = useFormattedShortcut('gitNextChange')
  const inFile = (end: number) => changes > 0 && current !== end
  const back = inFile(0) || files.previous !== null
  const on = inFile(changes - 1) || files.next !== null
  useRegisterDiffStepper(viewRef, back, on, onStep)
  const hasStepper = changes > 0 || back || on
  return (
    <PaneContext
      tools={
        <>
          {hasStepper && (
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
                shortcut={previousShortcut}
                unavailable={!back}
                onClick={() => onStep(-1)}
              >
                <PaneIcon icon={ArrowUp01Icon} />
              </PanelButton>
              <PanelButton
                label={t('diff.next')}
                shortcut={nextShortcut}
                unavailable={!on}
                onClick={() => onStep(1)}
              >
                <PaneIcon icon={ArrowDown01Icon} />
              </PanelButton>
            </span>
          )}
          {onToggleAsk && (
            <>
              {hasStepper && <span className="kp-diff-sep" aria-hidden />}
              <PanelButton
                label={askDisabledReason ?? t('diff.askAction')}
                pressed={askOpen}
                unavailable={askDisabledReason !== null}
                className="kp-diff-ask-btn"
                onClick={onToggleAsk}
              >
                <PaneIcon icon={SparklesIcon} size={14} />
              </PanelButton>
              {layout && <span className="kp-diff-sep" aria-hidden />}
            </>
          )}
          {layout}
          <More projectPath={projectPath} diff={diff} encoding={encoding} />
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
          {diff.toWorkingTree ? (
            `${diff.ref.slice(0, 7)} → ${t('diff.workingTree')}`
          ) : (
            <>
              {(diff.baseRef ?? files.parent) && (
                <span>{(diff.baseRef ?? files.parent)!.slice(0, 7)} → </span>
              )}
              {diff.ref.slice(0, 7)}
            </>
          )}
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

/** The diff's own menu: open file and text encoding. */
function More({
  projectPath,
  diff,
  encoding,
}: {
  projectPath: string
  diff: DiffTarget
  encoding?: ShownDiffEncoding
}) {
  const { t } = useTranslation('files')
  const { projectFile } = diff
  const openIt = projectFile && (() => openFile(projectPath, projectFile, null, FROM_PANEL))
  const titled = useTitleMenu(() => [
    {
      label: t('diff.openFile'),
      icon: File01Icon,
      divider: true,
      ...(openIt ? { onSelect: openIt } : { disabled: true }),
    },
    {
      label: t('tree.copyPath'),
      icon: Link01Icon,
      onSelect: () =>
        projectFile !== null
          ? copyPaths(projectPath, [projectFile], false)
          : copyPaths(diff.repoPath ?? projectPath, [diff.path], false),
    },
    ...(encoding
      ? [
          encodingMenuItem({
            target: encodingTargetOf(projectPath, diff),
            shown: encoding,
            onChosen: () => showOpenDiff(projectPath, diff),
          }),
        ]
      : []),
  ])
  if (titled) return null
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
      <DropdownMenuContent align="end" className={cn(GIT_MENU_CLASS, 'w-56')}>
        <DropdownMenuItem disabled={!openIt} onClick={openIt || undefined}>
          <PaneIcon icon={File01Icon} size={14} />
          {t('diff.openFile')}
        </DropdownMenuItem>
        {encoding && (
          <>
            <DropdownMenuSeparator />
            <EncodingSubmenu
              contentClassName={GIT_MENU_CLASS}
              target={encodingTargetOf(projectPath, diff)}
              shown={encoding}
              onChosen={() => showOpenDiff(projectPath, diff)}
            />
          </>
        )}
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
  viewRef,
  findTarget,
  files,
  stepperRef,
  onStep,
  fileDiff,
  partialPatch,
  encoding,
  readOnly,
  oldVersion,
  newVersion,
  hasDirtyEditor,
  revertingIndex,
  onRevertChange,
  pendingRestoreRef,
  revertBanner,
  hasRevertToast,
  revertToast,
}: {
  projectPath: string
  panel?: string
  diff: DiffTarget
  viewRef: RefObject<HTMLDivElement | null>
  findTarget: string
  files: DiffFiles
  /** Where the tab finds the way through this file's changes. */
  stepperRef: RefObject<ChangeStepper | null>
  onStep: (direction: StepDirection) => void
  fileDiff: FileDiffMetadata
  partialPatch: boolean
  encoding?: ShownDiffEncoding
  readOnly: boolean
  oldVersion: string | null
  newVersion: string | null
  hasDirtyEditor: boolean
  revertingIndex: number | null
  onRevertChange: (
    changeIndex: number,
    change: DiffChangeRef,
    allChanges: readonly DiffChangeRef[],
    scrollTop: number,
  ) => void
  pendingRestoreRef: RefObject<PendingPostMutation | null>
  revertBanner: ReactNode
  hasRevertToast: boolean
  revertToast: ReactNode
}) {
  const { t } = useTranslation(['files', 'composer'])
  const { t: tGit } = useTranslation('git')
  const bodyRef = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const splitRef = useRef<SplitDiffHandle | null>(null)
  const sessionId = panel ? panelSession(panel) : null
  const availability = useNoteSendAvailability(sessionId)
  const maximized = useViewStore((s) => s.sidePaneMaximized)
  const repoPath = diff.repoPath ?? projectPath
  const prUrl = diff.prUrl ?? null
  const currentPr = useGitStore((s) => (prUrl ? (s.currentPr[repoPath] ?? null) : null))
  const repoStatus = useGitStore((s) => (prUrl ? (s.status[repoPath] ?? null) : null))
  const discussionsState = usePullRequestDiscussionsByUrl(
    repoPath,
    prUrl,
    currentPr?.headOid ?? diff.ref ?? null,
    prUrl !== null,
  )
  const [selected, setSelected] = useState<SelectedLineRange | null>(null)
  const [splitTextSelection, setSplitTextSelection] = useState<SplitTextSelection | null>(null)
  const [domSelection, setDomSelection] = useState<DiffDomSelection | null>(null)
  const [askOpen, setAskOpen] = useState(false)
  const [askFocusTick, setAskFocusTick] = useState(0)
  const [pinnedChange, setPinnedChange] = useState<number | null>(null)
  const [findQuery, setFindQuery] = useState('')
  const [findSummary, setFindSummary] = useState({ total: 0, capped: false })
  const [activeMatchIndex, setActiveMatchIndex] = useState(-1)
  const [unifiedDrawTick, setUnifiedDrawTick] = useState(0)
  const unifiedFindOwnerRef = useRef({})
  const unifiedRangesRef = useRef<Range[]>([])
  const lastFileDiffRef = useRef<FileDiffMetadata | null>(null)
  const pendingUnifiedRestoreRef = useRef<PendingPostMutation | null>(null)

  const displayPath = diff.projectFile ?? diff.path
  const askDraftKey = `${sessionId ?? ''}\0${findTarget}`
  const askDisabledReason = !availability.canSend
    ? t(`files:${DIFF_ASK_DISABLED_KEY[availability.reason]}`)
    : null

  const changes = useMemo(() => diffChanges(fileDiff), [fileDiff])
  const changeRefs = useMemo(
    () =>
      extractDiffChangeRefs({
        oldLines: fileDiff.deletionLines,
        newLines: fileDiff.additionLines,
        hunks: fileDiff.hunks,
        isPartial: fileDiff.isPartial,
      }),
    [fileDiff],
  )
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
      const rect = el?.getBoundingClientRect()
      // Match the overview's fallback for an unslotted discussion in a partial patch.
      if (rect && (rect.width !== 0 || rect.height !== 0)) {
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
  const renderSplitOverview = useCallback(
    (layout: SplitDiffLayout, height: number) => (
      <SplitOverview
        layout={layout}
        height={height}
        onGoTo={stepper.goTo}
        discussions={discussionMarks}
        onGoToDiscussion={handleGoToDiscussion}
      />
    ),
    [stepper.goTo, discussionMarks, handleGoToDiscussion],
  )
  useLayoutEffect(() => {
    stepperRef.current = stepper
    return () => {
      stepperRef.current = null
    }
  }, [stepper, stepperRef])

  // Preserve scroll position and advance to the next change after a single-change revert or undo.
  useLayoutEffect(() => {
    if (lastFileDiffRef.current === fileDiff) return
    lastFileDiffRef.current = fileDiff
    const pending = pendingRestoreRef.current
    if (!pending) return
    pendingRestoreRef.current = null
    if (isSplit) {
      splitRef.current?.setScrollTop(pending.scrollTop)
      if (pending.nextChange !== null && pending.nextChange < changes.list.length) {
        stepper.select(pending.nextChange)
      } else {
        stepper.clear()
      }
      return
    }
    pendingUnifiedRestoreRef.current = pending
  }, [fileDiff, isSplit, changes.list.length, pendingRestoreRef, stepper])

  const handleUnifiedDrawn = useCallback(() => {
    stepper.drawn()
    const pending = pendingUnifiedRestoreRef.current
    if (pending) {
      pendingUnifiedRestoreRef.current = null
      const boxEl = scroller.current
      if (boxEl) boxEl.scrollTop = pending.scrollTop
      if (pending.nextChange !== null && pending.nextChange < changes.list.length) {
        stepper.select(pending.nextChange)
      } else {
        stepper.clear()
      }
    }
    setUnifiedDrawTick((n) => n + 1)
  }, [changes.list.length, stepper])

  const repoProjectPath = diff.repoPath ?? projectPath
  const leftOut = useGitStore((s) => s.leftOut[repoProjectPath] ?? NO_LEFT_OUT)
  const gitBlocked = useGitStore((s) => {
    const st = s.status[repoProjectPath]
    return Boolean(st && (st.operation !== null || st.changes.conflicted > 0))
  })
  const partialEntry = useFilePartialSelection(repoProjectPath, diff.path)
  const hasBothVersions = oldVersion !== null && newVersion !== null
  const hasAnyVersion = oldVersion !== null || newVersion !== null

  const canRevert =
    !readOnly &&
    !gitBlocked &&
    diff.ref === null &&
    !diff.baseRef &&
    !diff.toWorkingTree &&
    !partialPatch &&
    !oneSided &&
    hasBothVersions &&
    changeRefs.length > 0 &&
    changeRefs.length === changes.list.length

  const canPickChanges =
    !readOnly &&
    !gitBlocked &&
    diff.ref === null &&
    !diff.baseRef &&
    !diff.toWorkingTree &&
    !partialPatch &&
    hasAnyVersion &&
    changeRefs.length > 0 &&
    changeRefs.length === changes.list.length

  const changeKeys = useMemo(() => diffChangeIdentityKeys(changeRefs), [changeRefs])

  // Reconcile surviving unticked hunks whenever the working-tree diff reloads after an edit.
  useEffect(() => {
    if (!canPickChanges) return
    syncDiffSnapshot(repoProjectPath, {
      path: diff.path,
      oldPath: diff.oldPath,
      oldVersion,
      newVersion,
      changes: changeRefs,
    })
  }, [canPickChanges, repoProjectPath, diff.path, diff.oldPath, oldVersion, newVersion, changeRefs])

  const fileWhollyLeftOut = useMemo(() => {
    if (!canPickChanges || leftOut.length === 0) return false
    return leftOut.some((entry) => {
      const p = entry.slice(entry.indexOf('\0') + 1)
      return p === diff.path || (diff.oldPath !== null && p === diff.oldPath)
    })
  }, [canPickChanges, leftOut, diff.path, diff.oldPath])

  const excludedIndices = useMemo<ReadonlySet<number>>(() => {
    if (!canPickChanges) return EMPTY_EXCLUDED_SET
    if (fileWhollyLeftOut) {
      return new Set(changeRefs.map((_, i) => i))
    }
    const effectiveExcluded = resolveExcludedKeysForSnapshot(
      repoProjectPath,
      { path: diff.path, oldVersion, newVersion },
      changeKeys,
      partialEntry,
    )
    if (effectiveExcluded.length === 0) return EMPTY_EXCLUDED_SET
    const excludedKeys = new Set(effectiveExcluded)
    const indices = new Set<number>()
    for (let i = 0; i < changeKeys.length; i++) {
      if (excludedKeys.has(changeKeys[i]!)) indices.add(i)
    }
    return indices
  }, [
    canPickChanges,
    fileWhollyLeftOut,
    changeRefs,
    repoProjectPath,
    diff.path,
    oldVersion,
    newVersion,
    changeKeys,
    partialEntry,
  ])

  const handleTogglePartialChange = useCallback(
    (changeIndex: number) => {
      if (!canPickChanges) return
      toggleDiffChange(
        repoProjectPath,
        {
          path: diff.path,
          oldPath: diff.oldPath,
          oldVersion,
          newVersion,
          changes: changeRefs,
        },
        changeIndex,
      )
    },
    [canPickChanges, repoProjectPath, diff.path, diff.oldPath, oldVersion, newVersion, changeRefs],
  )

  const partialControl = useMemo<DiffPartialControl | null>(() => {
    if (!canPickChanges) return null
    return {
      excluded: excludedIndices,
      busy: revertingIndex !== null,
      onToggle: handleTogglePartialChange,
    }
  }, [canPickChanges, excludedIndices, revertingIndex, handleTogglePartialChange])

  const handleTriggerRevert = useCallback(
    (changeIndex: number, scrollTop: number) => {
      const refItem = changeRefs[changeIndex]
      if (!refItem) return
      onRevertChange(changeIndex, refItem, changeRefs, scrollTop)
    },
    [changeRefs, onRevertChange],
  )

  const revertControl = useMemo<DiffRevertControl | null>(() => {
    if (!canRevert) return null
    return {
      disabled: hasDirtyEditor,
      disabledReason: hasDirtyEditor ? t('files:diff.revertUnsaved') : null,
      busyIndex: revertingIndex,
      onRevert: handleTriggerRevert,
    }
  }, [canRevert, hasDirtyEditor, t, revertingIndex, handleTriggerRevert])

  const commitHeader = useMemo(() => {
    if (!isSplit || diff.ref === null) return null
    if (prUrl) {
      const matchedPr = currentPr && currentPr.url === prUrl ? currentPr : null
      return {
        leftHash: diff.baseRef ?? files.parent,
        leftLabel: diff.prBase ?? matchedPr?.base ?? null,
        rightHash: diff.ref,
        rightLabel: diff.prHead ?? matchedPr?.head ?? repoStatus?.head.branch ?? null,
      }
    }
    if (diff.toWorkingTree) {
      return {
        leftHash: diff.ref,
        leftLabel: files.subject,
        rightHash: null,
        rightLabel: t('files:diff.workingTree'),
      }
    }
    return {
      leftHash: files.parent,
      leftLabel: t('files:diff.parentCommit'),
      rightHash: diff.ref,
      rightLabel: files.subject,
    }
  }, [
    currentPr,
    diff.baseRef,
    diff.prBase,
    diff.prHead,
    diff.ref,
    diff.toWorkingTree,
    files.parent,
    files.subject,
    isSplit,
    prUrl,
    repoStatus?.head.branch,
    t,
  ])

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
    if (range) {
      setSplitTextSelection(null)
      setDomSelection(null)
    }
  }, [])

  const currentStep = stepper.current
  const [prevIsSplit, setPrevIsSplit] = useState(isSplit)
  if (currentStep !== null && pinnedChange !== currentStep) {
    setPinnedChange(currentStep)
  }
  if (prevIsSplit !== isSplit) {
    setPrevIsSplit(isSplit)
    if (isSplit) setDomSelection(null)
    else setSplitTextSelection(null)
  }

  // Track mouse/keyboard text selections inside `@pierre/diffs` shadow DOM in unified view.
  useEffect(() => {
    if (isSplit) return
    const el = scroller.current
    if (!el) return
    let frame = 0
    const refresh = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const next = readDiffDomSelection(el, fileDiff, displayPath)
        setDomSelection(next)
        if (next) setSelected(null)
      })
    }
    const onSelectionChange = () => {
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed) {
        setDomSelection(null)
      }
    }
    el.addEventListener('mouseup', refresh)
    el.addEventListener('keyup', refresh)
    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      cancelAnimationFrame(frame)
      el.removeEventListener('mouseup', refresh)
      el.removeEventListener('keyup', refresh)
      document.removeEventListener('selectionchange', onSelectionChange)
    }
  }, [fileDiff, displayPath, isSplit])

  const clearSelection = useCallback(() => {
    setSelected(null)
    setSplitTextSelection(null)
    setDomSelection(null)
    window.getSelection()?.removeAllRanges()
  }, [])

  const selectionTarget = useMemo<DiffAskTarget | null>(() => {
    if (selected) {
      const ctx = extractDiffSelectionContext(fileDiff, selected, displayPath)
      if (!ctx) return null
      return {
        path: ctx.path,
        lines: ctx.lines,
        side: ctx.diffSide ?? 'additions',
        commitRef: diff.ref,
        hunkHeader: ctx.hunkHeader,
        text: ctx.text,
        source: 'selection',
      }
    }
    if (isSplit && splitTextSelection && !isSplitSelectionCollapsed(splitTextSelection)) {
      const norm = normalizeSplitSelection(splitTextSelection)
      const side = norm.side === 'left' ? 'deletions' : 'additions'
      const sideLines = norm.side === 'left' ? fileDiff.deletionLines : fileDiff.additionLines
      const partialLayout = fileDiff.isPartial
        ? buildSplitLayout(
            {
              oldLines: fileDiff.deletionLines,
              newLines: fileDiff.additionLines,
              hunks: fileDiff.hunks,
              isPartial: true,
            },
            NO_EXPANDED_FOLDS,
          )
        : undefined
      const text =
        extractSplitSelectionText(sideLines, splitTextSelection, {
          layout: partialLayout,
          isPartial: fileDiff.isPartial,
        }) ?? ''
      const hunk = findHunkForRange(fileDiff, norm.start.line, norm.end.line, side)
      return {
        path: displayPath,
        lines: [norm.start.line, norm.end.line],
        side,
        commitRef: diff.ref,
        hunkHeader: hunk ? hunkHeader(hunk) : null,
        text,
        source: 'selection',
      }
    }
    if (!isSplit && domSelection) {
      const ctx = domSelection.context
      return {
        path: ctx.path,
        lines: ctx.lines,
        side: ctx.diffSide ?? 'additions',
        commitRef: diff.ref,
        hunkHeader: ctx.hunkHeader,
        text: ctx.text,
        source: 'selection',
      }
    }
    return null
  }, [diff.ref, displayPath, domSelection, fileDiff, isSplit, selected, splitTextSelection])

  const activeChangeIdx = stepper.current ?? (askOpen ? pinnedChange : null)

  const changeTarget = useMemo<DiffAskTarget | null>(() => {
    if (activeChangeIdx === null) return null
    const ctx = extractDiffChangeContext(fileDiff, activeChangeIdx, displayPath)
    if (!ctx) return null
    return {
      path: ctx.path,
      lines: ctx.lines,
      side: ctx.diffSide ?? 'mixed',
      commitRef: diff.ref,
      hunkHeader: ctx.hunkHeader,
      text: ctx.text,
      source: 'change',
    }
  }, [activeChangeIdx, diff.ref, displayPath, fileDiff])

  const askTarget = useMemo<DiffAskTarget>(
    () =>
      selectionTarget ??
      changeTarget ?? {
        path: displayPath,
        lines: null,
        side: 'additions',
        commitRef: diff.ref,
        text: '',
        source: 'file',
      },
    [changeTarget, diff.ref, displayPath, selectionTarget],
  )

  const resolveUnifiedVisibleChange = useCallback((): number => {
    if (changes.list.length === 0) return -1
    const viewport = scroller.current
    const shadowRoot = viewport?.querySelector(DIFFS_TAG_NAME)?.shadowRoot
    if (!viewport || !shadowRoot) return 0
    const bounds = viewport.getBoundingClientRect()
    for (let i = 0; i < changes.list.length; i++) {
      const sides = rowsOfChange(shadowRoot, changes.list[i]!)
      if (sides.length === 0) continue
      const top = Math.min(...sides.map((s) => s.first.getBoundingClientRect().top))
      const bottom = Math.max(...sides.map((s) => s.last.getBoundingClientRect().bottom))
      if (bottom > bounds.top + 8 && top < bounds.bottom - 8) return i
    }
    return 0
  }, [changes.list])

  const ensureAskTargetVisible = useCallback(() => {
    const viewport = scroller.current
    if (!viewport) return
    if (selectionTarget?.lines) {
      const [startLine, endLine] = selectionTarget.lines
      if (isSplit) {
        const side = selectionTarget.side === 'deletions' ? 'left' : 'right'
        splitRef.current?.ensureLinesVisible(side, startLine, endLine)
        return
      }
      const shadowRoot = viewport.querySelector(DIFFS_TAG_NAME)?.shadowRoot
      if (!shadowRoot) return
      const marked = Array.from(
        shadowRoot.querySelectorAll<HTMLElement>('[data-line][data-selected-line]'),
      )
      const rows =
        marked.length > 0
          ? marked
          : Array.from(shadowRoot.querySelectorAll<HTMLElement>('[data-line]')).filter((el) => {
              const num = Number(el.getAttribute('data-line'))
              return Number.isFinite(num) && num >= startLine && num <= endLine
            })
      if (rows.length === 0) return
      const bounds = viewport.getBoundingClientRect()
      let top = Infinity
      let bottom = -Infinity
      for (const row of rows) {
        const rect = row.getBoundingClientRect()
        if (rect.width === 0 && rect.height === 0) continue
        top = Math.min(top, rect.top)
        bottom = Math.max(bottom, rect.bottom)
      }
      if (!Number.isFinite(top)) return
      const margin = 16
      if (bottom > bounds.bottom - margin) {
        const need = bottom - (bounds.bottom - margin)
        const maxShift = Math.max(0, top - bounds.top - margin)
        viewport.scrollTop += Math.min(need, maxShift)
      } else if (top < bounds.top + margin) {
        viewport.scrollTop = Math.max(0, viewport.scrollTop - (bounds.top + 48 - top))
      }
      return
    }

    if (activeChangeIdx !== null) {
      if (isSplit) {
        if (splitRef.current?.ensureChangeVisible(activeChangeIdx)) {
          stepper.select(activeChangeIdx)
        }
        return
      }
      const shadowRoot = viewport.querySelector(DIFFS_TAG_NAME)?.shadowRoot
      const change = changes.list[activeChangeIdx]
      if (!shadowRoot || !change) return
      const sides = rowsOfChange(shadowRoot, change)
      if (sides.length === 0) return
      const bounds = viewport.getBoundingClientRect()
      let top = Infinity
      let bottom = -Infinity
      for (const { first, last } of sides) {
        top = Math.min(top, first.getBoundingClientRect().top)
        bottom = Math.max(bottom, last.getBoundingClientRect().bottom)
      }
      const margin = 16
      if (bottom > bounds.bottom - margin) {
        const need = bottom - (bounds.bottom - margin)
        const maxShift = Math.max(0, top - bounds.top - margin)
        viewport.scrollTop += Math.min(need, maxShift)
        stepper.select(activeChangeIdx)
      } else if (top < bounds.top + margin) {
        viewport.scrollTop = Math.max(0, viewport.scrollTop - (bounds.top + 48 - top))
        stepper.select(activeChangeIdx)
      }
    }
  }, [activeChangeIdx, changes.list, isSplit, selectionTarget, stepper])

  const ensureAskTargetVisibleRef = useRef(ensureAskTargetVisible)
  useLayoutEffect(() => {
    ensureAskTargetVisibleRef.current = ensureAskTargetVisible
  })

  // Whenever the ask bar opens, is re-focused onto a selection, or the user steps to another
  // change while it is open, scroll after layout settles so the bottom bar never covers the lines.
  useLayoutEffect(() => {
    if (!askOpen) return
    const frame = requestAnimationFrame(() => ensureAskTargetVisibleRef.current())
    return () => cancelAnimationFrame(frame)
  }, [askOpen, askFocusTick, currentStep])

  const openAsk = useCallback(() => {
    if (askDisabledReason !== null) return
    if (!selectionTarget && stepper.current === null && changes.list.length > 0) {
      const idx = isSplit
        ? (splitRef.current?.visibleChangeIndex() ?? 0)
        : resolveUnifiedVisibleChange()
      if (idx >= 0 && idx < changes.list.length) {
        setPinnedChange(idx)
        stepper.select(idx)
      }
    }
    setAskOpen(true)
    setAskFocusTick((tick) => tick + 1)
  }, [
    askDisabledReason,
    changes.list.length,
    isSplit,
    resolveUnifiedVisibleChange,
    selectionTarget,
    stepper,
  ])

  const closeAsk = useCallback(() => {
    setAskOpen(false)
    scroller.current?.focus({ preventScroll: true })
  }, [])

  const toggleAsk = useCallback(() => {
    if (askOpen) closeAsk()
    else openAsk()
  }, [askOpen, closeAsk, openAsk])

  const mention = useCallback(() => {
    if (!selectionTarget?.lines) return
    const missed = mentionLines(projectPath, displayPath, selectionTarget.lines, panel, {
      commitRef: diff.ref,
      side: selectionTarget.side,
      attachFile: diff.ref === null && diff.projectFile !== null,
    })
    if (missed) {
      toast(missed === 'full' ? t('composer:attachments.limit') : t('files:diff.noComposer'))
      return
    }
    clearSelection()
    if (maximized) toast(t('files:diff.mentionedInComposer'))
  }, [
    clearSelection,
    diff.projectFile,
    diff.ref,
    displayPath,
    maximized,
    panel,
    projectPath,
    selectionTarget,
    t,
  ])

  const hasAnySelection =
    selected !== null ||
    (isSplit ? !isSplitSelectionCollapsed(splitTextSelection) : domSelection !== null)

  return (
    <>
      <Bar
        projectPath={projectPath}
        diff={diff}
        viewRef={viewRef}
        files={files}
        encoding={encoding}
        layout={wide && !oneSided && <DiffStyleToggle />}
        hideRef={commitHeader !== null}
        changes={changes.list.length}
        current={stepper.current}
        onStep={onStep}
        askOpen={askOpen}
        askDisabledReason={askDisabledReason}
        onToggleAsk={toggleAsk}
        counts={
          <LineCounts
            insertions={fileDiff.hunks.reduce((sum, hunk) => sum + hunk.additionLines, 0)}
            deletions={fileDiff.hunks.reduce((sum, hunk) => sum + hunk.deletionLines, 0)}
            className="ml-1"
          />
        }
      />
      <PassedOver projectPath={projectPath} diff={diff} encoding={encoding} />
      {revertBanner}
      <div
        ref={bodyRef}
        className="kp-doc__body flex flex-col"
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return
          if (event.key === 'Escape') {
            if (askOpen) {
              event.preventDefault()
              event.stopPropagation()
              closeAsk()
              return
            }
            if (hasAnySelection) {
              // Handled here, so neither the session nor fullscreen exit takes this Esc.
              event.preventDefault()
              clearSelection()
            }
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
              textSelection={splitTextSelection}
              onTextSelectionChange={setSplitTextSelection}
              findQuery={findQuery}
              activeMatchIndex={activeMatchIndex}
              onFindSummary={handleFindSummary}
              controllerRef={splitRef}
              scrollerRef={scroller}
              notes={splitNotes.length > 0 ? splitNotes : undefined}
              renderNote={splitNotes.length > 0 ? renderSplitNote : undefined}
              revert={revertControl}
              partial={partialControl}
              overview={renderSplitOverview}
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
                  onDrawn={handleUnifiedDrawn}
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
                {(revertControl || partialControl) && (
                  <UnifiedDiffActions
                    scrollerRef={scroller}
                    changes={changes.list}
                    currentChange={stepper.current}
                    drawnTick={unifiedDrawTick}
                    revert={revertControl}
                    partial={partialControl}
                  />
                )}
              </div>
              <UnifiedOverview
                changes={changes.list}
                scrollerRef={scroller}
                drawnTick={unifiedDrawTick}
                gone={fileDiff.type === 'deleted'}
                onGoTo={stepper.goTo}
                discussions={discussionMarks}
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
          {!askOpen && !hasRevertToast && selectionTarget?.lines && (
            <div
              role="toolbar"
              aria-label={t('files:floatingChat.selectionToolbarLabel')}
              className="kp-lines"
              data-diff-selection-actions=""
              onMouseDown={(event) => event.preventDefault()}
            >
              <button
                type="button"
                className="kp-lines__btn"
                disabled={askDisabledReason !== null}
                title={askDisabledReason ?? t('files:diff.askAction')}
                data-diff-selection-ask=""
                onClick={openAsk}
              >
                <PaneIcon icon={SparklesIcon} size={13} />
                <span>{t('files:diff.askSelection')}</span>
              </button>
              <span className="kp-lines__sep" aria-hidden />
              <button
                type="button"
                className="kp-lines__btn"
                data-diff-selection-mention=""
                onClick={mention}
              >
                <PaneIcon icon={AtIcon} size={13} />
                <span>
                  {selectionTarget.lines[0] === selectionTarget.lines[1]
                    ? t('files:diff.mentionLine', { line: selectionTarget.lines[0] })
                    : t('files:diff.mentionLines', {
                        start: selectionTarget.lines[0],
                        end: selectionTarget.lines[1],
                      })}
                </span>
              </button>
            </div>
          )}
          {revertToast}
        </div>
        {askOpen && (
          <DiffAskBar
            sessionId={sessionId}
            draftKey={askDraftKey}
            target={askTarget}
            focusTick={askFocusTick}
            maximized={maximized}
            onClose={closeAsk}
            onSent={() => {
              clearSelection()
              setAskOpen(false)
              scroller.current?.focus({ preventScroll: true })
            }}
            onHeightChange={ensureAskTargetVisible}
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
