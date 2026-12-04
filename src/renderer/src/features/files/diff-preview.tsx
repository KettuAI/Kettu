import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import type { SelectedLineRange } from '@pierre/diffs'
import { ArrowDown01Icon, ArrowUp01Icon, AtIcon, File01Icon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { FileDiff } from '@shared/git'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { toast } from '@renderer/components/ui/toast'
import { LineCounts } from '@renderer/features/git/rows'
import { PaneContext, PaneIcon, PanelButton } from '@renderer/features/shell/panel-button'
import { isMod } from '@renderer/lib/platform'
import { setDiffStyle, useDiffStyle, type DiffStyle } from '@renderer/stores/diff-style'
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
import type { DocTab } from '@renderer/stores/view'
import { PathCopy } from './file-header'
import type { AnchorRect } from './file-note-model'
import { Lines, Notice } from './file-preview'
import { stepChange, useParsedDiff } from './diff-nav'
import {
  extractDiffSelectionContext,
  measureSelectedDiffLinesRect,
  readDiffDomSelection,
  type DiffDomSelection,
} from './diff-selection'
import { FilesDiff } from './files-diff'
import { mentionLines, selectedLines, type MentionMiss } from './mention-lines'
import { PreviewSelectionToolbar } from './preview-selection-toolbar'

const UNREAD: DiffView = { result: null, error: null }
const FROM_PANEL = { fromPanel: true }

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
  const { path, oldPath, ref, projectFile, repoPath } = tab
  const view = useFilesStore((s) => s.diffs[diffKey(projectPath, diffId(tab))] ?? UNREAD)
  // Read as the tab shows: again after it was left, and after a restart brought it back.
  useEffect(() => {
    showOpenDiff(projectPath, { path, oldPath, ref, projectFile, ...(repoPath && { repoPath }) })
  }, [projectPath, path, oldPath, ref, projectFile, repoPath])
  const { result, error } = view
  const drawn =
    result && !result.binary && !result.tooLarge && result.oldText !== result.newText
      ? result
      : null
  return (
    <div className="kp-doc">
      {drawn ? (
        <Changes
          key={`${drawn.path}\0${ref ?? ''}`}
          projectPath={projectPath}
          panel={panel}
          diff={tab}
          result={drawn}
        />
      ) : (
        <>
          <Bar projectPath={projectPath} diff={tab} />
          <div className="kp-doc__body">
            <Body result={result} error={error} />
          </div>
        </>
      )}
    </div>
  )
}

/**
 * The diff's context bar: its path, the commit and line counts, and once a change is drawn the
 * unified or side by side switch and the change steps, then Open file.
 */
function Bar({
  projectPath,
  diff,
  counts,
  hunks = 0,
  scroller,
}: {
  projectPath: string
  diff: DiffTarget
  counts?: ReactNode
  hunks?: number
  scroller?: RefObject<HTMLDivElement | null>
}) {
  const { t } = useTranslation('files')
  // Where the last step went, among the runs of changed lines the diff draws.
  const [at, setAt] = useState<{ current: number; total: number } | null>(null)
  const step = (direction: 1 | -1): void => {
    if (scroller) setAt(stepChange(scroller, direction, at?.current ?? null))
  }
  return (
    <PaneContext
      tools={
        <>
          {scroller && <DiffStyleToggle />}
          {scroller && hunks > 0 && (
            <span className="kp-doc__hunks">
              <span className="px-1.5 tabular">
                {at ? t('diff.position', at) : t('diff.hunks', { count: hunks })}
              </span>
              <PanelButton label={t('diff.previous')} onClick={() => step(-1)}>
                <PaneIcon icon={ArrowUp01Icon} />
              </PanelButton>
              <PanelButton label={t('diff.next')} onClick={() => step(1)}>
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
        </>
      }
    >
      <PathCopy
        path={diff.path}
        shown={diff.oldPath ? `${diff.oldPath} → ${diff.path}` : diff.path}
      />
      {diff.ref && <span className="kp-doc__ref">{diff.ref.slice(0, 7)}</span>}
      {counts}
    </PaneContext>
  )
}

/** Between one column and the old and new file side by side, for every diff on this device. */
function DiffStyleToggle() {
  const { t } = useTranslation('files')
  const style = useDiffStyle((s) => s.style)
  return (
    <SegmentedControl<DiffStyle>
      aria-label={t('diff.style')}
      variant="tray"
      size="md"
      value={style}
      onChange={setDiffStyle}
      options={[
        { value: 'unified', label: t('diff.unified') },
        { value: 'split', label: t('diff.split') },
      ]}
    />
  )
}

function Body({ result, error }: DiffView) {
  const { t } = useTranslation('files')
  if (error && !result) return <Notice title={t('diff.failed')} description={error} />
  if (!result) return <Lines />
  if (result.binary) {
    return <Notice title={t('preview.binaryTitle')} description={t('diff.binaryDescription')} />
  }
  if (result.tooLarge) {
    return <Notice title={t('diff.tooLargeTitle')} description={t('diff.tooLargeDescription')} />
  }
  return <Notice title={t('diff.sameTitle')} description={t('diff.sameDescription')} />
}

function Changes({
  projectPath,
  panel,
  diff,
  result,
}: {
  projectPath: string
  panel?: string
  diff: DiffTarget
  result: FileDiff
}) {
  const { t } = useTranslation(['files', 'composer'])
  const bodyRef = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const floatingChat = usePreviewFloatingChat()
  const fileDiff = useParsedDiff(result.path, result.oldText, result.newText ?? '')
  const [selected, setSelected] = useState<SelectedLineRange | null>(null)
  const [lineAnchor, setLineAnchor] = useState<AnchorRect | null>(null)
  const [domSelection, setDomSelection] = useState<DiffDomSelection | null>(null)
  const [miss, setMiss] = useState<MentionMiss | null>(null)

  const displayPath = diff.projectFile ?? diff.path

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
  }, [floatingChat.active, selected, fileDiff])

  // Track mouse/keyboard text selections inside `@pierre/diffs` shadow DOM while in fullscreen preview.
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
  }, [floatingChat.active, fileDiff, displayPath])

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
        hunks={fileDiff.hunks.length}
        scroller={scroller}
        counts={
          <LineCounts
            insertions={fileDiff.hunks.reduce((sum, hunk) => sum + hunk.additionLines, 0)}
            deletions={fileDiff.hunks.reduce((sum, hunk) => sum + hunk.deletionLines, 0)}
            className="ml-1"
          />
        }
      />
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
        {/* Focusable, so a click on a line focuses it and Esc reaches the handler above. */}
        <div
          ref={scroller}
          tabIndex={-1}
          data-selectable=""
          data-diff-scroller=""
          className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain pb-9 outline-none"
        >
          <FilesDiff fileDiff={fileDiff} selected={selected} onSelect={onSelect} />
        </div>
        {activeToolbar && (
          <PreviewSelectionToolbar
            rect={activeToolbar.rect}
            containerRef={bodyRef}
            onAskAgent={() => attachToFloatingChat(true)}
            onQuoteToChat={() => attachToFloatingChat(false)}
          />
        )}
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
            <span className="kp-doc__hint">
              {mentionable ? t('diff.selectHint') : t('diff.atCommit')}
            </span>
          ))}
      </div>
    </>
  )
}
