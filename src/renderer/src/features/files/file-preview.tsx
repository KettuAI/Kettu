import { BoundedMap } from '@renderer/lib/bounded-map'
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react'
import {
  Alert02Icon,
  BrowserIcon,
  Cancel01Icon,
  CodeIcon,
  Comment01Icon,
  Download01Icon,
  FileNotFoundIcon,
  FloppyDiskIcon,
  FolderOpenIcon,
  GitCompareIcon,
  Link01Icon,
  MessageAdd01Icon,
  MoreHorizontalIcon,
  RotateClockwiseIcon,
} from '@hugeicons/core-free-icons'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { officeFormatOf } from '@shared/artifact-office-file'
import {
  filePreviewHeaderNoteState,
  isLargeHtmlPreview,
  isMarkdownPath,
  isMarkdownRendered,
  resolveOpenFileTarget,
  type ResolvedOpenFileTarget,
} from '@shared/files'
import type { ChangeStatus } from '@shared/git'
import { selectMarkdownFileTarget, type ResolvedMarkdownFileLink } from '@shared/markdown-file-link'
import type { MarkdownModeAnchor } from '@shared/markdown-scroll-anchor'
import {
  MIN_TOC_HEADINGS,
  extractMarkdownHeadings,
  type MarkdownHeading,
} from '@shared/markdown-toc'
import { compareVersions } from '@shared/market-publish'
import { TEXT_ENCODING_NAMES } from '@shared/text-encoding'
import {
  DOCX_TYPE,
  isTooLargeToShow,
  MEDIA_DOCUMENT_NAME,
  mediaGrantVersion,
  OFFICE_PREVIEW_LIMIT,
  XLS_TYPE,
  PPTX_TYPE,
  XLSX_TYPE,
  type MediaGrant,
} from '@shared/media'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { MarkdownTocTrigger } from '@renderer/components/markdown-toc'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { emitAppEvent } from '@renderer/app/events'
import {
  PaneContext,
  PaneEmpty,
  PaneIcon,
  PanelButton,
} from '@renderer/features/shell/panel-button'
import { openComputerSettings } from '@renderer/features/settings/host-sections'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { usePreviewChoice } from '@renderer/features/slots/preview-choice'
import { FileSlot, PreviewChoiceMenu } from '@renderer/features/slots/preview-slot'
import { useHostsStore } from '@renderer/stores/hosts'
import {
  canDownloadFromProject,
  downloadHostFile,
  downloadProjectFile,
  transferHostIdOf,
} from '@renderer/stores/transfers'
import { panelSession } from '@renderer/stores/view'
import { useWebHostStore } from '@renderer/stores/web-host'
import { bytes, clock } from '@renderer/lib/format'
import { errorMessage } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { i18n } from '@renderer/lib/i18n'
import { fileManagerName, formatShortcut, isMod, isWeb } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { playerFailure } from '@renderer/features/session/media/failure'
import { PlayElsewhere, UnsupportedReason } from '@renderer/features/session/media/local-media'
import {
  DEFAULT_PICTURE_SIZE,
  handleZoomKeys,
  usePictureZoom,
  type PictureControls,
} from '@renderer/features/session/media/picture-zoom'
import { playOneAtATime } from '@renderer/features/session/media/playback'
import { imageSurface } from '@renderer/features/session/media/surface'
import { ZoomControls, type ZoomLevel } from '@renderer/features/session/media/zoom-controls'
import type { Size } from '@renderer/features/session/media/zoom'
import { toast } from '@renderer/components/ui/toast'
import { agentName } from '@renderer/stores/agents'
import { useSessionsStore } from '@renderer/stores/sessions'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  autoSaveFile,
  discardEdits,
  getBuffer,
  isSvgFile,
  keepEdits,
  openFile,
  readAgain,
  renewOpenFile,
  resolveFileTargetPlatform,
  revealFolder,
  saveEditsAsCopy,
  saveFile,
  showMarkdownRendered,
  showSvgSource,
  useFilesStore,
  type OpenFile,
} from '@renderer/stores/files'
import {
  addFileReview,
  resolveFileReviewTarget,
  useFileReviews,
  useFileReviewsStore,
  type FileReviewItem,
} from '@renderer/stores/file-reviews'
import { sameRepoPath } from '@renderer/stores/project-repos'
import { addPreviewChatContext, usePreviewFloatingChat } from '@renderer/stores/preview-chat'
import { ChangeBadge } from './change-badge'
import { OfficeOpenBar } from './office-open'
import { PathCopy, PreviewEditToggle } from './file-header'
import { FileCommentPop, type AnchorBox } from './file-comment-pop'
import { clampRectToBounds, type AnchorRect } from './file-note-model'
import { isHtmlFile, previewHtml, useHtmlPreview } from './html-preview'
import { EncodingPassedOver, EncodingSubmenu } from './encoding-menu'
import { fileQuote, linesPassage, selectedPassage, type FilePassage } from './file-quote'
import { mentionPaths, quoteInComposer, useComposerTarget } from './mention-lines'
import { askAboutPassage, usePassageComment } from './passage-send'
import { resolveFilePath } from './file-location'
import { rootFileDisplayPath } from './multi-root'
import { copyPaths } from './operations'
import { openInEditor } from './open-in-editor'
import { nameOf } from './paths'
import { PreviewSelectionToolbar } from './preview-selection-toolbar'
import type { DocumentFailure } from './document-failure'
import { toLocalDesktopPath, useIsLocallyOpenablePath } from './wsl-local'

const CodeEditor = lazyPart(() => import('./load-code-editor').then((m) => m.loadCodeEditor()))
const PdfStage = lazyPart(() => import('./pdf-viewer'))
const WordStage = lazyPart(() => import('./word-viewer'))
const SheetStage = lazyPart(() => import('./sheet-viewer'))
const PptxStage = lazyPart(() => import('./pptx-viewer'))
const MarkdownReader = lazyPart(() => import('./markdown-reader'))
const SelectionActions = lazyPart(() => import('./selection-actions'))

/** The picture's controls and zoom, which its stage hands up to the header. */
export interface Picture {
  controls: PictureControls
  zoom: ZoomLevel
  /** The page a document is at, for the header to say. */
  pages?: { current: number; total: number }
}

/** The room a fitted picture leaves on each side of the pane, as it always has. */
const PANE_FIT_MARGIN = 24

/** A file tab's content: its context bar, then the file in the editor or what stands in for it. */
export function FilePreview({
  projectPath,
  panel,
  file,
  change,
  onShowDiff,
}: {
  projectPath: string
  panel: string
  file: OpenFile
  /** The file's uncommitted change, when it has one. */
  change: ChangeStatus | undefined
  /** Shows that change in a diff tab, offered while the file has one. */
  onShowDiff?: () => void
}) {
  const { t } = useTranslation(['files', 'composer'])
  const source = useFilesStore((s) => s.markdownSource)
  const svgSource = useFilesStore((s) => s.svgSource)
  // The picture's own zoom, shown in the bar and turned by the keys; a clip or a text has none.
  const [media, setMedia] = useState<{ path: string; picture: Picture } | null>(null)
  const picture = media?.path === file.path ? media.picture : null
  const onPicture = useCallback((path: string, next: Picture | null) => {
    // A picture leaving clears only its own entry, never the next picture's.
    setMedia((current) =>
      next ? { path, picture: next } : current?.path === path ? null : current,
    )
  }, [])
  const fileTarget = useMemo(
    () =>
      resolveOpenFileTarget(projectPath, {
        path: file.path,
        root: file.root,
        relativePath: file.relativePath,
        agent: Boolean(file.agent),
      }),
    [projectPath, file.path, file.root, file.relativePath, file.agent],
  )
  const { root: fileRoot, path: relPath } = fileTarget
  const externalRoot = !file.agent && !sameRepoPath(fileRoot, projectPath) ? fileRoot : undefined
  const displayPath = displayPathOf(projectPath, file)
  const markdown = isMarkdownPath(relPath) && file.content?.kind === 'text'
  const encoding =
    file.content?.kind === 'text' || file.content?.kind === 'binary'
      ? file.content.encoding
      : undefined
  const encodingTarget = {
    projectPath: fileRoot,
    path: relPath,
    ...(file.sessionId && { sessionId: file.sessionId }),
  }
  const office = officeFormatOf(relPath)
  const preview = usePreviewChoice(fileRoot, relPath, file)
  const local = useIsLocallyOpenablePath(fileRoot)
  const remoteDownloadable = canDownloadFromProject(fileRoot)
  const triggerDownload = (): void => downloadOpenFileTarget(fileTarget)
  const sessionId = panelSession(panel)
  const composerTarget = useComposerTarget(panel)
  const floatingChat = usePreviewFloatingChat()
  const page =
    useHtmlPreview(sessionId, projectPath) && !file.agent && !file.root && isHtmlFile(relPath)
  const root = useRef<HTMLDivElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const selected = useSelectedLines(root, projectPath, file, source)
  const allReviews = useFileReviews(panel)
  const hoveredReviewId = useFileReviewsStore((s) => s.hovered)
  const fileReviews = useMemo(
    () =>
      allReviews
        .map((item, index) => ({ item, number: index + 1 }))
        .filter(({ item }) => {
          if (file.agent) return false
          const target = resolveFileReviewTarget(item)
          return (
            sameRepoPath(target.root ?? target.projectPath, fileRoot) && target.path === relPath
          )
        }),
    [allReviews, file.agent, fileRoot, relPath],
  )
  const [draftPop, setDraftPop] = useState<{
    tabId: string
    quote?: FilePassage
    root?: string
    path: string
    displayPath: string
    range: [number, number]
    text: string
    at: AnchorBox
  } | null>(null)
  const activeDraftPop = draftPop?.tabId === file.path ? draftPop : null
  const floatingChatOpen = floatingChat.active && !!floatingChat.sessionId
  const isCodeSelectionTrackable =
    (floatingChatOpen || !!composerTarget) &&
    !file.agent &&
    file.content?.kind === 'text' &&
    !rendered(file, source) &&
    !activeDraftPop
  const [codeToolbar, setCodeToolbar] = useState<{
    passage: FilePassage
    rect: AnchorRect
  } | null>(null)
  const activeCodeToolbar = isCodeSelectionTrackable ? codeToolbar : null

  useEffect(() => {
    if (!isCodeSelectionTrackable) return
    const container = root.current
    if (!container) return
    let frame = 0
    let dragging = false

    const read = () => {
      if (
        dragging ||
        !container.contains(document.activeElement) ||
        document.activeElement?.closest('.cm-panel')
      ) {
        setCodeToolbar(null)
        return
      }
      const passage = passageIn(container, projectPath, file, source)
      if (!passage) {
        setCodeToolbar(null)
        return
      }
      const rect = measureCodeSelectionRect(container)
      setCodeToolbar(rect ? { passage, rect } : null)
    }

    const schedule = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(read)
    }

    const dismiss = () => {
      cancelAnimationFrame(frame)
      dragging = false
      setCodeToolbar(null)
    }
    const onFocusOut = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && container.contains(event.relatedTarget)) return
      dismiss()
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null
      if (
        target instanceof Element &&
        container.contains(target) &&
        target.closest('[data-preview-selection-toolbar], .ads-selbar')
      ) {
        return
      }
      dismiss()
      dragging = !!target && !!bodyRef.current?.contains(target)
    }

    const onPointerUp = () => {
      if (!dragging) return
      dragging = false
      schedule()
    }

    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
      setCodeToolbar((current) => {
        if (!current) return null
        event.preventDefault()
        return null
      })
    }

    const onSelectionChange = () => {
      if (dragging) return
      if (!container.contains(document.activeElement)) return setCodeToolbar(null)
      const passage = passageIn(container, projectPath, file, source)
      if (!passage) setCodeToolbar(null)
    }

    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('pointerup', onPointerUp)
    container.addEventListener('focusout', onFocusOut)
    container.addEventListener('keyup', schedule)
    container.addEventListener('scroll', schedule, true)
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('pointerup', onPointerUp)
      container.removeEventListener('focusout', onFocusOut)
      container.removeEventListener('keyup', schedule)
      container.removeEventListener('scroll', schedule, true)
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('selectionchange', onSelectionChange)
    }
  }, [isCodeSelectionTrackable, projectPath, file, source])

  const attachPassageToFloatingChat = (passage: FilePassage | null, expand: boolean): void => {
    if (!floatingChat.active || !floatingChat.sessionId) return
    const { limitReached } = addPreviewChatContext(
      floatingChat.sessionId,
      {
        path: displayPath,
        name: nameOf(displayPath),
        kind: 'file',
        lines: passage?.lines ?? null,
        text: passage?.text ?? '',
        prose: passage?.prose,
      },
      { panel: floatingChat.panel, expand, focus: true },
    )
    if (limitReached) toast(t('floatingChat.contextLimit'))
    setCodeToolbar(null)
  }
  const [pendingModeAnchor, setPendingModeAnchor] = useState<{
    viewKey: string
    mode: 'preview' | 'edit'
    anchor: MarkdownModeAnchor
  } | null>(null)
  const modeAnchorCaptureRef = useRef<(() => MarkdownModeAnchor | null) | null>(null)
  const registerModeAnchorCapture = useCallback(
    (capture: (() => MarkdownModeAnchor | null) | null) => {
      modeAnchorCaptureRef.current = capture
    },
    [],
  )
  const consumeModeAnchor = useCallback(() => {
    setPendingModeAnchor(null)
  }, [])
  const activeViewKey = `${projectPath}\0${panel}\0${file.path}`
  const tocPanelId = useId()
  const markdownPreviewText =
    markdown && rendered(file, source) && file.content?.kind === 'text'
      ? (editedText(projectPath, file) ?? file.content.text)
      : null
  const tocHeadings = useMemo(
    () => (markdownPreviewText !== null ? extractMarkdownHeadings(markdownPreviewText) : []),
    [markdownPreviewText],
  )
  const hasMarkdownToc = tocHeadings.length >= MIN_TOC_HEADINGS
  const [tocOpenFor, setTocOpenFor] = useState<string | null>(null)
  const tocOpen = hasMarkdownToc && tocOpenFor === activeViewKey
  const setTocOpen = useCallback(
    (open: boolean) => setTocOpenFor(open ? activeViewKey : null),
    [activeViewKey],
  )
  const previewInitialAnchor =
    pendingModeAnchor &&
    pendingModeAnchor.viewKey === activeViewKey &&
    pendingModeAnchor.mode === 'preview'
      ? pendingModeAnchor.anchor
      : null
  const editInitialAnchor =
    pendingModeAnchor &&
    pendingModeAnchor.viewKey === activeViewKey &&
    pendingModeAnchor.mode === 'edit'
      ? pendingModeAnchor.anchor
      : null
  const largeHtmlKey = `${projectPath}\0${file.path}`
  const [dismissedLargeHtml, setDismissedLargeHtml] = useState<ReadonlySet<string>>(() => new Set())
  const showLargeHtmlBanner =
    isLargeHtmlPreview(relPath, file.content) && !dismissedLargeHtml.has(largeHtmlKey)
  const dismissLargeHtmlBanner = useCallback(() => {
    setDismissedLargeHtml((current) => {
      if (current.has(largeHtmlKey)) return current
      const next = new Set(current)
      next.add(largeHtmlKey)
      return next
    })
  }, [largeHtmlKey])

  // Auto-save when leaving the window or switching away from this file.
  useEffect(() => {
    const onWindowBlur = () => void autoSaveFile(projectPath, file.path)
    window.addEventListener('blur', onWindowBlur)
    return () => {
      window.removeEventListener('blur', onWindowBlur)
      void autoSaveFile(projectPath, file.path)
    }
  }, [projectPath, file.path])

  // Clicking blank space or file content auto-dismisses the floating review box without swallowing
  // the click; unfinished text stays cached per file & line range in `useFileReviewsStore`.
  useEffect(() => {
    if (!activeDraftPop) return
    const dismiss = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null
      if (!target) return
      if (target.closest('[data-file-comment-pop]') || target.closest('.cm-lineNumbers')) return
      setDraftPop(null)
    }
    window.addEventListener('pointerdown', dismiss, true)
    return () => window.removeEventListener('pointerdown', dismiss, true)
  }, [activeDraftPop])

  const openGutterPop = useCallback(
    (range: [number, number], at: AnchorBox) => {
      const doc = getBuffer(projectPath, file.path)?.state.doc
      if (!doc) return
      const passage = linesPassage(doc, range[0], range[1])
      if (!passage?.lines) return
      setDraftPop({
        tabId: file.path,
        ...(externalRoot && { root: externalRoot }),
        path: relPath,
        displayPath,
        range: passage.lines,
        text: passage.text,
        at,
      })
    },
    [projectPath, file.path, externalRoot, relPath, displayPath],
  )
  const quoteCode = (passage: FilePassage, comment = '') => {
    if (!composerTarget || !passage.lines) {
      toast(t('tree.noComposer'))
      return false
    }
    let inserted: boolean | undefined
    emitAppEvent({
      kind: 'quote-into-composer',
      onResult: (accepted) => {
        inserted = accepted
      },
      ...composerTarget,
      quote: {
        text: passage.text,
        file: {
          projectPath,
          ...(externalRoot && { root: externalRoot }),
          path: relPath,
          startLine: passage.lines[0],
          endLine: passage.lines[1],
          column: passage.column ?? 0,
          comment,
        },
      },
    })
    if (inserted) setCodeToolbar(null)
    else if (inserted === false)
      toast(t('composer:chips.quoteTooLarge'), undefined, { tone: 'warning' })
    else toast(t('tree.noComposer'))
    return !!inserted
  }
  const openSelectionReview = (quote = false): void => {
    const passage = passageIn(root.current, projectPath, file, source)
    if (!passage?.lines) return
    const selRect =
      (quote && activeCodeToolbar?.rect) ||
      root.current?.querySelector<HTMLElement>('.cm-selectionBackground')?.getBoundingClientRect()
    const bodyRect = root.current
      ?.querySelector<HTMLElement>('.kp-doc__body')
      ?.getBoundingClientRect()
    const at: AnchorBox = selRect
      ? { left: selRect.left, right: selRect.right, top: selRect.top, bottom: selRect.bottom }
      : bodyRect
        ? {
            left: bodyRect.left + 48,
            right: bodyRect.left + 260,
            top: bodyRect.top + 24,
            bottom: bodyRect.top + 48,
          }
        : { left: 200, right: 420, top: 160, bottom: 184 }
    setCodeToolbar(null)
    setDraftPop({
      tabId: file.path,
      ...(quote && { quote: passage }),
      ...(externalRoot && { root: externalRoot }),
      path: relPath,
      displayPath,
      range: passage.lines,
      text: passage.text,
      at,
    })
  }
  // With a passage selected, only that passage goes, not the whole file.
  const canReference =
    (!!composerTarget || (floatingChat.active && !!floatingChat.sessionId)) && !file.agent
  const mention = (): void => {
    if (!canReference) return
    const passage = passageIn(root.current, projectPath, file, source)
    if (floatingChat.active && floatingChat.sessionId) {
      attachPassageToFloatingChat(passage, false)
      return
    }
    if (!composerTarget) return
    if (passage?.lines && !rendered(file, source)) {
      quoteCode(passage)
      return
    }
    const missed = passage
      ? quoteInComposer(composerTarget, fileQuote(displayPath, passage))
      : mentionPaths(composerTarget, fileRoot, [
          { path: relPath, folder: false, ...(file.root ? { displayPath } : {}) },
        ])
    if (missed === 'no-composer') toast(t('tree.noComposer'))
    else if (missed === 'full') toast(t('composer:attachments.limit'))
  }
  const referenceLabel =
    selected === null
      ? t('preview.reference')
      : selected === 'text'
        ? t('preview.quoteSelection')
        : selected[0] === selected[1]
          ? t('preview.quoteLine', { line: selected[0] })
          : t('preview.quoteLines', { start: selected[0], end: selected[1] })
  const headerNote = filePreviewHeaderNoteState({
    rendered: rendered(file, source),
    isAgentFile: Boolean(file.agent),
    contentKind: file.content?.kind,
    selected,
  })
  return (
    <div
      ref={root}
      data-file-preview=""
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      // Anywhere in the pane, so shortcuts still work after clicking toolbar buttons.
      onKeyDown={(event) => {
        if (handleZoomKeys(event, picture?.controls ?? null)) return
        if (!isMod(event) || event.altKey || event.shiftKey) return
        const key = event.key.toLowerCase()
        if (key === 's') {
          event.preventDefault()
          void saveFile(projectPath, file.path)
        } else if (key === 'l' && canReference && !activeDraftPop) {
          event.preventDefault()
          mention()
        }
      }}
    >
      <PaneContext
        tools={
          <>
            {file.saving && <span className="kp-doc__status">{t('preview.saving')}</span>}
            {file.dirty && !file.saving && (
              <>
                <PanelButton
                  label={t('preview.revert')}
                  skipAutoSave
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => discardEdits(projectPath, file.path)}
                >
                  <PaneIcon icon={RotateClockwiseIcon} />
                </PanelButton>
                <PanelButton
                  label={t('preview.save')}
                  shortcut={formatShortcut('Mod+S')}
                  onClick={() => void saveFile(projectPath, file.path)}
                >
                  <PaneIcon icon={FloppyDiskIcon} />
                </PanelButton>
              </>
            )}
            <PreviewChoiceMenu choice={preview} />
            {picture?.pages && (
              <span className="px-1.5 text-xs text-tertiary tabular">
                {t('preview.pageOf', picture.pages)}
              </span>
            )}
            {picture && <ZoomControls zoom={picture.zoom} controls={picture.controls} size="xs" />}
            {markdown && (
              <PreviewEditToggle
                value={rendered(file, source) ? 'preview' : 'edit'}
                onChange={(next) => {
                  const captured = modeAnchorCaptureRef.current?.() ?? null
                  setPendingModeAnchor(
                    captured ? { viewKey: activeViewKey, mode: next, anchor: captured } : null,
                  )
                  if (next === 'edit') {
                    useFilesStore.setState({ markdownSource: true })
                  } else {
                    showMarkdownRendered(projectPath, file.path)
                  }
                }}
              />
            )}
            {isSvgFile(relPath) && file.content && (
              <PreviewEditToggle
                value={svgSource ? 'edit' : 'preview'}
                onChange={(next) => showSvgSource(next === 'edit')}
              />
            )}
            {page && sessionId && (
              <PanelButton
                label={t('htmlPreview.inKettu')}
                onClick={() => void previewHtml(sessionId, relPath)}
              >
                <PaneIcon icon={BrowserIcon} />
              </PanelButton>
            )}
            {onShowDiff && (
              <PanelButton label={t('preview.showChanges')} onClick={onShowDiff}>
                <PaneIcon icon={GitCompareIcon} />
              </PanelButton>
            )}
            {headerNote.mounted && (
              <PanelButton
                label={
                  headerNote.unavailable ? t('preview.addNoteSelectHint') : t('preview.addNote')
                }
                unavailable={headerNote.unavailable}
                onClick={() => openSelectionReview()}
              >
                <PaneIcon icon={Comment01Icon} />
              </PanelButton>
            )}
            {canReference && (
              <PanelButton label={referenceLabel} onClick={mention}>
                <PaneIcon icon={MessageAdd01Icon} />
              </PanelButton>
            )}
            {local && (
              <PanelButton
                label={t('panel.openInEditor')}
                onClick={() => openOutside(openInEditor, fileRoot, relPath)}
              >
                <PaneIcon icon={CodeIcon} />
              </PanelButton>
            )}
            {remoteDownloadable && (
              <PanelButton label={t('transfer.download')} onClick={triggerDownload}>
                <PaneIcon icon={Download01Icon} />
              </PanelButton>
            )}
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
                {remoteDownloadable && (
                  <DropdownMenuItem onClick={triggerDownload}>
                    <PaneIcon icon={Download01Icon} size={16} />
                    {t('transfer.download')}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onClick={() => copyPaths(fileRoot, [relPath], false)}>
                  <PaneIcon icon={Link01Icon} size={16} />
                  {t('tree.copyPath')}
                </DropdownMenuItem>
                {!file.agent && (
                  <DropdownMenuItem onClick={() => copyPaths(fileRoot, [relPath], true)}>
                    <PaneIcon icon={Link01Icon} size={16} />
                    {t('tree.copyRelativePath')}
                  </DropdownMenuItem>
                )}
                {local && (
                  <DropdownMenuItem
                    onClick={() => openOutside(window.kettu.shell.showItem, fileRoot, relPath)}
                  >
                    <PaneIcon icon={FolderOpenIcon} size={16} />
                    {t('preview.showIn', { name: fileManagerName() })}
                  </DropdownMenuItem>
                )}
                {encoding && (
                  <EncodingSubmenu
                    target={encodingTarget}
                    shown={encoding}
                    // The edits are of the text as it was read.
                    disabled={file.dirty || file.saving}
                    onChosen={() => readAgain(projectPath, file.path)}
                  />
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        }
      >
        {hasMarkdownToc && (
          <MarkdownTocTrigger
            open={tocOpen}
            count={tocHeadings.length}
            variant="bar"
            controlsId={tocPanelId}
            onToggle={() => setTocOpen(!tocOpen)}
          />
        )}
        <PathCopy path={displayPath} />
        {change && <ChangeBadge status={change} />}
      </PaneContext>
      <Notes projectPath={projectPath} file={file} />
      {encoding?.passedOver && (
        <EncodingPassedOver
          target={encodingTarget}
          encoding={encoding.passedOver}
          disabled={file.dirty || file.saving}
          onChosen={() => readAgain(projectPath, file.path)}
        />
      )}
      {office && !preview.shown && !file.agent && !file.root && !file.missing && (
        <OfficeOpenBar projectPath={projectPath} panel={panel} path={relPath} format={office} />
      )}
      {showLargeHtmlBanner && file.content?.kind === 'text' && (
        <LargeHtmlBanner size={file.content.size} onDismiss={dismissLargeHtmlBanner} />
      )}
      <div ref={bodyRef} className="kp-doc__body">
        {preview.shown ? (
          <FileSlot entry={preview.shown} root={fileRoot} path={relPath} file={file} />
        ) : (
          <Body
            projectPath={projectPath}
            panel={panel}
            file={file}
            onPicture={onPicture}
            reviews={fileReviews}
            hoveredReviewId={hoveredReviewId}
            draftRange={activeDraftPop?.range ?? null}
            onGutterSelect={file.agent ? undefined : openGutterPop}
            onEditorBlur={() => void autoSaveFile(projectPath, file.path)}
            previewInitialAnchor={previewInitialAnchor}
            editInitialAnchor={editInitialAnchor}
            onConsumeModeAnchor={consumeModeAnchor}
            registerModeAnchorCapture={registerModeAnchorCapture}
            markdownToc={
              hasMarkdownToc
                ? {
                    headings: tocHeadings,
                    open: tocOpen,
                    panelId: tocPanelId,
                    onOpenChange: setTocOpen,
                  }
                : undefined
            }
          />
        )}
        {activeCodeToolbar && !floatingChatOpen && (
          <PreviewSelectionToolbar
            rect={activeCodeToolbar.rect}
            containerRef={bodyRef}
            onQuoteToChat={mention}
            onComment={() => openSelectionReview(true)}
          />
        )}
        {activeCodeToolbar && floatingChatOpen && (
          <PreviewSelectionToolbar
            rect={activeCodeToolbar.rect}
            containerRef={bodyRef}
            onAskAgent={() => attachPassageToFloatingChat(activeCodeToolbar.passage, true)}
            onQuoteToChat={() => attachPassageToFloatingChat(activeCodeToolbar.passage, false)}
          />
        )}
        {activeDraftPop && (
          <FileCommentPop
            key={`${activeDraftPop.tabId}:${activeDraftPop.range[0]}-${activeDraftPop.range[1]}`}
            panel={panel}
            toComposer={!!activeDraftPop.quote}
            projectPath={projectPath}
            draftPath={
              activeDraftPop.quote
                ? `${activeDraftPop.tabId}:quote:${activeDraftPop.quote.column}:${activeDraftPop.text.length}`
                : activeDraftPop.tabId
            }
            path={activeDraftPop.displayPath}
            range={activeDraftPop.range}
            text={activeDraftPop.text}
            at={activeDraftPop.at}
            onCancel={() => setDraftPop(null)}
            onSubmit={(comment) => {
              if (activeDraftPop.quote) {
                if (!quoteCode(activeDraftPop.quote, comment)) return false
                setDraftPop(null)
                return
              }
              addFileReview(panel, {
                projectPath,
                ...(activeDraftPop.root && { root: activeDraftPop.root }),
                path: activeDraftPop.path,
                startLine: activeDraftPop.range[0],
                endLine: activeDraftPop.range[1],
                text: activeDraftPop.text,
                comment,
              })
              setDraftPop(null)
            }}
          />
        )}
      </div>
    </div>
  )
}

/** The file as the bar and a quote name it: under its folder's name when outside the project. */
function displayPathOf(projectPath: string, file: OpenFile): string {
  if (file.agent) return file.relativePath ?? file.path
  const target = resolveOpenFileTarget(projectPath, file)
  return rootFileDisplayPath(target.root, target.path, projectPath)
}

/**
 * The passage selected in the file as it shows: in the editor, by its main selection, or in the
 * rendered Markdown inside `root`. Null without one, or for a selection of the whole file.
 */
function passageIn(
  root: HTMLElement | null,
  projectPath: string,
  file: OpenFile,
  source: boolean,
): FilePassage | null {
  if (file.content?.kind !== 'text') return null
  if (!rendered(file, source)) {
    const state = getBuffer(projectPath, file.path)?.state
    if (!state) return null
    const { from, to } = state.selection.main
    const passage = selectedPassage(state.doc, from, to)
    if (passage?.lines) passage.column = Math.max(0, from - state.doc.line(passage.lines[0]).from)
    return passage
  }
  const selection = window.getSelection()
  const body = root?.querySelector('.kp-doc__body')
  if (!body || !selection || selection.isCollapsed || selection.rangeCount === 0) return null
  if (!body.contains(selection.getRangeAt(0).commonAncestorContainer)) return null
  const read = readerPassages.get(readerKey(projectPath, file.path))
  if (read) return read
  const text = selection.toString().trim()
  return text ? { lines: null, text } : null
}

/** Measures the viewport rect of the active CodeMirror selection clamped to its scroll viewport. */
function measureCodeSelectionRect(root: HTMLElement | null): AnchorRect | null {
  if (!root) return null
  const scroller =
    root.querySelector<HTMLElement>('.cm-scroller') ??
    root.querySelector<HTMLElement>('.kp-doc__body')
  if (!scroller) return null
  const bounds = scroller.getBoundingClientRect()
  if (bounds.width <= 0 || bounds.height <= 0) return null

  const selection = window.getSelection()
  if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
    const range = selection.getRangeAt(0)
    if (root.contains(range.commonAncestorContainer)) {
      const rect = range.getBoundingClientRect()
      if (
        (rect.width > 0 || rect.height > 0) &&
        rect.bottom > bounds.top &&
        rect.top < bounds.bottom
      ) {
        return clampRectToBounds(
          { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom },
          bounds,
        )
      }
    }
  }

  const layers = root.querySelectorAll<HTMLElement>('.cm-selectionBackground')
  if (layers.length === 0) return null
  let left = Infinity
  let top = Infinity
  let right = -Infinity
  let bottom = -Infinity
  for (const el of layers) {
    const rect = el.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) continue
    left = Math.min(left, rect.left)
    top = Math.min(top, rect.top)
    right = Math.max(right, rect.right)
    bottom = Math.max(bottom, rect.bottom)
  }
  if (!Number.isFinite(top) || bottom <= bounds.top || top >= bounds.bottom) return null
  return clampRectToBounds({ left, top, right, bottom }, bounds)
}

/**
 * The lines the file's selection covers, or `text` for a selection in rendered Markdown, kept
 * current as it changes, so the reference button says what it quotes.
 */
function useSelectedLines(
  root: RefObject<HTMLElement | null>,
  projectPath: string,
  file: OpenFile,
  source: boolean,
): [number, number] | 'text' | null {
  const [key, setKey] = useState<string | null>(null)
  const read = useEffectEvent(() => {
    const passage = passageIn(root.current, projectPath, file, source)
    setKey(passage ? (passage.lines?.join('-') ?? 'text') : null)
  })
  useEffect(() => {
    const box = root.current
    let frame = 0
    // A frame later, once the editor has taken the change. An editor shown again restores its
    // selection unfocused, with no selection event, so pointing or focusing in the pane reads it.
    const changed = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(read)
    }
    changed()
    document.addEventListener('selectionchange', changed)
    box?.addEventListener('pointerover', changed)
    box?.addEventListener('focusin', changed)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('selectionchange', changed)
      box?.removeEventListener('pointerover', changed)
      box?.removeEventListener('focusin', changed)
    }
  }, [root, projectPath, file, source])
  if (key === null || key === 'text') return key
  const [start = 0, end = start] = key.split('-').map(Number)
  return [start, end]
}

/** Markdown shows rendered unless the source was chosen or a reference asks for a line. */
const rendered = (file: OpenFile, source: boolean) =>
  isMarkdownRendered(file.relativePath ?? file.path, source, file.line)

/** The text with its unsaved edits, when it has any. */
function editedText(projectPath: string, file: OpenFile): string | null {
  const buffer = getBuffer(projectPath, file.path)
  return file.dirty && buffer ? buffer.state.sliceDoc() : null
}

/** Bars under the header for what the open file's edits need to know. */
function Notes({ projectPath, file }: { projectPath: string; file: OpenFile }) {
  const { t } = useTranslation('files')
  // A read that failed after the file showed: what shows is what it was.
  if (file.error && file.content) {
    return (
      <Bar tone="error">
        <span className="min-w-0 flex-1">
          {file.missing ? t('preview.missing') : t('preview.readFailed', { message: file.error })}
        </span>
        <NextStep projectPath={projectPath} file={file} small />
      </Bar>
    )
  }
  if (file.changedOnDisk) {
    const canKeepMine = file.diskVersion !== null
    const isDirectory = file.diskKind === 'directory'
    const notice = canKeepMine
      ? file.diskKind === 'binary'
        ? t('preview.changedOnDiskBinary')
        : file.diskKind === 'too-large'
          ? t('preview.changedOnDiskTooLarge')
          : t('preview.changedOnDisk')
      : isDirectory
        ? t('preview.changedOnDiskDirectory')
        : file.diskKind === 'binary'
          ? t('preview.changedOnDiskBinaryUnverifiable')
          : file.diskKind === 'too-large'
            ? t('preview.changedOnDiskTooLargeUnverifiable')
            : t('preview.changedOnDiskUnverifiable')
    const extraSaveError = file.saveError && file.saveError !== notice ? file.saveError : null
    return (
      <>
        <Bar tone="notice">
          <span className="min-w-0 flex-1">{notice}</span>
          <button
            type="button"
            className="kp-btn kp-btn--sm"
            data-skip-autosave=""
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              backToEditor(event.currentTarget)
              discardEdits(projectPath, file.path)
            }}
          >
            {isDirectory ? t('preview.discardEdits') : t('preview.reload')}
          </button>
          {canKeepMine ? (
            <button
              type="button"
              className="kp-btn kp-btn--sm"
              onClick={(event) => {
                backToEditor(event.currentTarget)
                keepEdits(projectPath, file.path)
              }}
            >
              {t('preview.keepMine')}
            </button>
          ) : (
            !file.agent && (
              <button
                type="button"
                className="kp-btn kp-btn--sm"
                data-skip-autosave=""
                disabled={file.saving}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  void saveEditsAsCopy(projectPath, file.path)
                }}
              >
                {t('preview.saveCopy')}
              </button>
            )
          )}
        </Bar>
        {extraSaveError && (
          <Bar tone="error">
            <span className="min-w-0 flex-1">
              {t('preview.saveFailed', { message: extraSaveError })}
            </span>
          </Bar>
        )}
      </>
    )
  }
  if (file.saveError) {
    return (
      <Bar tone="error">
        <span className="min-w-0 flex-1">
          {t('preview.saveFailed', { message: file.saveError })}
        </span>
      </Bar>
    )
  }
  if (file.agent) {
    const agent = agentName(file.agent.agentId, hostOfPath(projectPath))
    return (
      <Bar tone="muted">
        <span className="min-w-0 flex-1">{t('preview.agentFile', { agent })}</span>
      </Bar>
    )
  }
  if (file.content?.kind === 'text' && !file.content.editable) {
    const used = file.content.encoding?.used
    return (
      <Bar tone="muted">
        <span className="min-w-0 flex-1">
          {used && used !== 'utf-8'
            ? t('preview.readOnlyEncoding', { encoding: TEXT_ENCODING_NAMES[used] })
            : t('preview.readOnly')}
        </span>
      </Bar>
    )
  }
  return null
}

/** A failed read's way on: a file gone from disk closes, any other read is tried again. */
function NextStep({
  projectPath,
  file,
  small = false,
}: {
  projectPath: string
  file: OpenFile
  small?: boolean
}) {
  const { t } = useTranslation(['files', 'common'])
  return (
    <button
      type="button"
      className={small ? 'kp-btn kp-btn--sm' : 'kp-btn'}
      onClick={() =>
        // The row closes its selected tab, which is this file's.
        file.missing ? emitAppEvent({ kind: 'close-side-tab' }) : readAgain(projectPath, file.path)
      }
    >
      {file.missing ? t('preview.closeTab') : t('common:actions.retry')}
    </button>
  )
}

/** Shows the file in the editor or the file manager; a failure says why in a toast. */
function openOutside(open: (path: string) => Promise<void>, projectPath: string, path: string) {
  const resolved = resolveFilePath(projectPath, path).absolutePath ?? path
  const target = toLocalDesktopPath(resolved, projectPath)
  if (!target) {
    toast(i18n.t('files:preview.openFailed'), undefined, { tone: 'warning' })
    return
  }
  open(target).catch((failure: unknown) =>
    toast(errorMessage(failure), undefined, { tone: 'warning' }),
  )
}

/** Downloads a resolved open-file target using its workspace root and relative (or agent) path. */
function downloadOpenFileTarget(target: ResolvedOpenFileTarget): void {
  if (!canDownloadFromProject(target.root)) return
  if (target.isAgent) {
    const hostId = transferHostIdOf(target.root)
    if (hostId) void downloadHostFile(hostId, target.path)
    return
  }
  void downloadProjectFile(target.root, target.path)
}

/** The bar goes once answered, and its button with it, so the text takes the focus back. */
function backToEditor(from: HTMLElement): void {
  from.closest('[data-file-preview]')?.querySelector<HTMLElement>('.cm-content')?.focus()
}

function Bar({ tone, children }: { tone: 'notice' | 'error' | 'muted'; children: ReactNode }) {
  return (
    <div role={tone === 'muted' ? undefined : 'status'} className="kp-doc__note" data-tone={tone}>
      {children}
    </div>
  )
}

/** Dismissible top warning banner for HTML files between 2 MB and 10 MB. */
export function LargeHtmlBanner({ size, onDismiss }: { size: number; onDismiss: () => void }) {
  const { t } = useTranslation('files')
  return (
    <div role="status" data-large-html-banner="" className="kp-doc__note" data-tone="warning">
      <PaneIcon icon={Alert02Icon} size={14} />
      <span className="min-w-0 flex-1">{t('preview.largeHtmlNotice', { size: bytes(size) })}</span>
      <button
        type="button"
        data-large-html-dismiss=""
        className="kp-doc__note-dismiss"
        aria-label={t('preview.dismissNotice')}
        title={t('preview.dismissNotice')}
        onClick={onDismiss}
      >
        <PaneIcon icon={Cancel01Icon} size={12} />
      </button>
    </div>
  )
}

function Body({
  projectPath,
  panel,
  file,
  onPicture,
  reviews,
  hoveredReviewId,
  draftRange,
  onGutterSelect,
  onEditorBlur,
  previewInitialAnchor,
  editInitialAnchor,
  onConsumeModeAnchor,
  registerModeAnchorCapture,
  markdownToc,
}: {
  projectPath: string
  panel: string
  file: OpenFile
  onPicture: (path: string, picture: Picture | null) => void
  reviews: readonly { item: FileReviewItem; number: number }[]
  hoveredReviewId: string | null
  draftRange: [number, number] | null
  onGutterSelect?: (range: [number, number], at: AnchorBox) => void
  onEditorBlur: () => void
  previewInitialAnchor?: MarkdownModeAnchor | null
  editInitialAnchor?: MarkdownModeAnchor | null
  onConsumeModeAnchor?: () => void
  registerModeAnchorCapture?: (capture: (() => MarkdownModeAnchor | null) | null) => void
  markdownToc?: {
    headings: readonly MarkdownHeading[]
    open: boolean
    panelId: string
    onOpenChange: (open: boolean) => void
  }
}) {
  const { t } = useTranslation('files')
  const source = useFilesStore((s) => s.markdownSource)
  const { content, error } = file
  const fileTarget = resolveOpenFileTarget(projectPath, file)
  const { root: fileRoot, path: relPath } = fileTarget
  const local = useIsLocallyOpenablePath(fileRoot)
  const downloadable = canDownloadFromProject(fileRoot)
  const onDownload = () => downloadOpenFileTarget(fileTarget)
  if (error && !content) {
    return (
      <Notice title={t('preview.openFailed')} description={error}>
        <NextStep projectPath={projectPath} file={file} />
      </Notice>
    )
  }
  if (!content) return <Lines />
  if (content.kind === 'binary') {
    return <BinaryFile projectPath={projectPath} file={file} size={content.size} />
  }
  if (content.kind === 'too-large') {
    return (
      <Notice
        title={t('preview.tooLargeTitle')}
        description={t('preview.tooLargeDescription', {
          size: bytes(content.size),
          limit: bytes(content.limit),
        })}
      >
        {local && (
          <button
            type="button"
            className="kp-btn"
            onClick={() => openOutside(openInEditor, fileRoot, relPath)}
          >
            {t('panel.openInEditor')}
          </button>
        )}
        {downloadable && (
          <button type="button" className="kp-btn" onClick={onDownload}>
            {t('transfer.download')}
          </button>
        )}
      </Notice>
    )
  }
  if (content.kind === 'media' && content.grant.kind === 'document') {
    return (
      <FileDocument
        key={`${content.path}\0${mediaGrantVersion(content.grant)}`}
        projectPath={projectPath}
        panel={panel}
        file={file}
        grant={content.grant}
        onPicture={onPicture}
      />
    )
  }
  if (content.kind === 'media') {
    return (
      <FileMedia
        // A file changed on disk starts over; a fresh grant for the same file does not.
        key={`${content.path}\0${mediaGrantVersion(content.grant)}`}
        projectPath={projectPath}
        file={file}
        grant={content.grant}
        onPicture={onPicture}
      />
    )
  }
  if (rendered(file, source)) {
    return (
      <FileReader
        key={`${projectPath}\0${panel}\0${file.path}`}
        projectPath={projectPath}
        panel={panel}
        file={file}
        text={editedText(projectPath, file) ?? content.text}
        initialAnchor={previewInitialAnchor}
        onConsumeInitialAnchor={onConsumeModeAnchor}
        registerAnchorCapture={registerModeAnchorCapture}
        markdownToc={markdownToc}
      />
    )
  }
  return (
    <PartBoundary fallback={<Lines />}>
      <CodeEditor
        projectPath={projectPath}
        panel={panel}
        file={file}
        content={content}
        reviews={reviews}
        hoveredReviewId={hoveredReviewId}
        draftRange={draftRange}
        onGutterSelect={onGutterSelect}
        onEditorBlur={onEditorBlur}
        initialAnchor={editInitialAnchor}
        onConsumeInitialAnchor={onConsumeModeAnchor}
        registerAnchorCapture={registerModeAnchorCapture}
      />
    </PartBoundary>
  )
}

/** Hosts before this read PDF, Word and Excel files as binary, since they preview none. */
const DOCUMENT_PREVIEWS_SINCE = '0.1.18'

/** The host of a project on another computer, or the web client's, as far as its welcome said. */
function useProjectHost(projectPath: string): { name: string; version: string | null } | null {
  const hostId = hostOfPath(projectPath)
  const other = useHostsStore((s) =>
    hostId === null ? null : (s.status?.hosts?.find((h) => h.id === hostId) ?? null),
  )
  const web = useWebHostStore((s) => s.host)
  if (hostId !== null) return other
  return isWeb ? web : null
}

/**
 * A file the host would not show. A document from a host too old to preview it says to update
 * Kettu there, and opens its page in Settings; an agent's own files are never previewed anyway.
 */
function BinaryFile({
  projectPath,
  file,
  size,
}: {
  projectPath: string
  file: OpenFile
  size: number
}) {
  const { t } = useTranslation('files')
  const fileTarget = resolveOpenFileTarget(projectPath, file)
  const { root: fileRoot, path: relPath } = fileTarget
  const local = useIsLocallyOpenablePath(fileRoot)
  const host = useProjectHost(fileRoot)
  const old =
    host?.version != null &&
    !file.agent &&
    MEDIA_DOCUMENT_NAME.test(relPath) &&
    compareVersions(host.version, DOCUMENT_PREVIEWS_SINCE) < 0
  if (host && old) {
    const hostId = hostOfPath(fileRoot)
    return (
      <Notice
        title={t('preview.oldHostTitle', { name: host.name })}
        description={t('preview.oldHostDescription', { version: host.version })}
      >
        <button type="button" className="kp-btn" onClick={() => openComputerSettings(hostId)}>
          {t('preview.oldHostOpen', { name: host.name })}
        </button>
      </Notice>
    )
  }
  return (
    <Notice
      title={t('preview.binaryTitle')}
      description={t('preview.binaryDescription', { size: bytes(size) })}
    >
      {local && (
        <button
          type="button"
          className="kp-btn"
          onClick={() => openOutside(window.kettu.shell.showItem, fileRoot, relPath)}
        >
          {t('preview.showIn', { name: fileManagerName() })}
        </button>
      )}
      {canDownloadFromProject(fileRoot) && (
        <button type="button" className="kp-btn" onClick={() => downloadOpenFileTarget(fileTarget)}>
          {t('transfer.download')}
        </button>
      )}
    </Notice>
  )
}

/** The passage last selected in each file's reading view, by project and file. */
const readerPassages = new BoundedMap<string, FilePassage>(100)
const readerKey = (projectPath: string, path: string) => `${projectPath}\0${path}`

/**
 * A Markdown file in the document reader. Selected words are commented on straight to the panel's
 * session as a message quoting the file, its lines and the words, or asked about in its composer.
 */
function FileReader({
  projectPath,
  panel,
  file,
  text,
  initialAnchor,
  onConsumeInitialAnchor,
  registerAnchorCapture,
  markdownToc,
}: {
  projectPath: string
  panel: string
  file: OpenFile
  text: string
  initialAnchor?: MarkdownModeAnchor | null
  onConsumeInitialAnchor?: () => void
  registerAnchorCapture?: (capture: (() => MarkdownModeAnchor | null) | null) => void
  markdownToc?: {
    headings: readonly MarkdownHeading[]
    open: boolean
    panelId: string
    onOpenChange: (open: boolean) => void
  }
}) {
  const { root: fileRoot, path: relPath } = resolveOpenFileTarget(projectPath, file)
  // The agent's own folder is read without media, so its images stay text.
  const preview = useMemo(
    () =>
      file.agent
        ? null
        : {
            projectPath: fileRoot,
            path: relPath,
            ...(file.sessionId && { sessionId: file.sessionId }),
          },
    [file.agent, file.sessionId, fileRoot, relPath],
  )
  const send = usePassageSend(projectPath, panel, file)
  const handleOpenFileLink = useCallback(
    (resolved: ResolvedMarkdownFileLink) => {
      const state = useFilesStore.getState()
      const projectFiles = state.byProject[fileRoot]
      const openPaths = new Set(
        (state.open[projectPath] ?? [])
          .filter((item) => (item.root ?? projectPath) === fileRoot && !item.agent)
          .map((item) => item.relativePath ?? item.path),
      )
      const target = selectMarkdownFileTarget(resolved, {
        known: projectFiles?.known,
        knownFolders: projectFiles?.knownFolders,
        ignored: projectFiles?.ignored,
        ignoredFolders: projectFiles?.ignoredFolders,
        normalizedKnown: projectFiles?.normalizedKnown,
        normalizedIgnored: projectFiles?.normalizedIgnored,
        normalizedFolders: projectFiles?.normalizedFolders,
        folderReads: state.folderReads[fileRoot],
        openPaths,
        platform: resolveFileTargetPlatform(fileRoot),
        projectPath: fileRoot,
      })
      if (target.kind === 'folder') {
        revealFolder(projectPath, target.path, { fromPanel: true, root: file.root })
        return
      }
      openFile(projectPath, target.path, target.line, {
        fromPanel: true,
        root: file.root,
        preview: false,
      })
    },
    [file.root, fileRoot, projectPath],
  )
  return (
    <PartBoundary fallback={<Lines />}>
      <MarkdownReader
        viewKey={`${projectPath}\0${panel}\0${file.path}`}
        text={text}
        preview={preview}
        sessionId={send.sessionId}
        onOpenFile={handleOpenFileLink}
        initialAnchor={initialAnchor}
        onConsumeInitialAnchor={onConsumeInitialAnchor}
        registerAnchorCapture={registerAnchorCapture}
        tocHeadings={markdownToc?.headings}
        tocOpen={markdownToc?.open}
        tocPanelId={markdownToc?.panelId}
        onTocOpenChange={markdownToc?.onOpenChange}
        {...send.actions}
      />
    </PartBoundary>
  )
}

/**
 * What words selected in a file's reading view do: commented on straight to the panel's session
 * as a message quoting the file and the words, or asked about in its composer. The passage last
 * selected is kept for the pane's own reference button and shortcut.
 */
function usePassageSend(projectPath: string, panel: string, file: OpenFile) {
  const { t } = useTranslation(['files', 'composer'])
  const path = displayPathOf(projectPath, file)
  const sessionId = panelSession(panel)
  const composerTarget = useComposerTarget(panel)
  const floatingChat = usePreviewFloatingChat()
  const comment = usePassageComment(sessionId, path)
  const summary = useSessionsStore((s) => (sessionId ? s.byId[sessionId] : undefined))
  const agent = useMemo(() => {
    if (!summary || (!composerTarget && !floatingChat.active) || file.agent) return null
    const hostId = hostOfPath(summary.projectPath)
    return {
      name: agentName(summary.agentId, hostId),
      mark: <AgentMark agent={summary.agentId} size={14} hostId={hostId} />,
    }
  }, [summary, composerTarget, floatingChat.active, file.agent])
  const key = readerKey(projectPath, file.path)
  useEffect(() => () => void readerPassages.delete(key), [key])
  return {
    sessionId,
    actions: {
      path,
      agent,
      canComment: comment.canComment && !file.agent,
      queued: comment.queued,
      onSelect: (passage: FilePassage | null) =>
        passage ? readerPassages.set(key, passage) : readerPassages.delete(key),
      onComment: comment.onComment,
      onAsk: (passage: FilePassage) => {
        if (floatingChat.active && floatingChat.sessionId) {
          const { limitReached } = addPreviewChatContext(
            floatingChat.sessionId,
            {
              path,
              name: nameOf(path),
              kind: 'file',
              lines: passage.lines,
              text: passage.text,
              prose: passage.prose ?? true,
            },
            { panel: floatingChat.panel, expand: true, focus: true },
          )
          if (limitReached) toast(t('floatingChat.contextLimit'))
          return
        }
        if (!composerTarget) return
        askAboutPassage(composerTarget, path, passage)
      },
    },
  }
}

export function Lines() {
  return (
    <div className="flex flex-col gap-2 p-4">
      <Skeleton className="h-3 w-3/5" />
      <Skeleton className="h-3 w-4/5" />
      <Skeleton className="h-3 w-2/5" />
    </div>
  )
}

/**
 * A document from the media scheme: a PDF's or a Word file's pages, or a workbook's sheets, on a
 * stage of their own. One that is protected, damaged or too large to show says why and offers the
 * file to another app; one that cannot be read is asked for again once first, since main may have
 * dropped its grant.
 */
function FileDocument({
  projectPath,
  panel,
  file,
  grant,
  onPicture,
}: {
  projectPath: string
  panel: string
  file: OpenFile
  grant: MediaGrant
  onPicture: (path: string, picture: Picture | null) => void
}) {
  const { t } = useTranslation('files')
  const fileTarget = resolveOpenFileTarget(projectPath, file)
  const { root: fileRoot, path: relPath } = fileTarget
  const tabPath = file.path
  const send = usePassageSend(projectPath, panel, file)
  const [renewed, setRenewed] = useState(false)
  const [failure, setFailure] = useState<'encrypted' | 'damaged' | null>(null)
  const [error, setError] = useState<string | null>(null)

  const failed = (reason: DocumentFailure) => {
    if (reason === 'unreadable' && !renewed) {
      setRenewed(true)
      renewOpenFile(projectPath, tabPath)
    } else setFailure(reason === 'encrypted' ? 'encrypted' : 'damaged')
  }
  const kind = documentKind(grant.mimeType)
  if (!kind) {
    return (
      <Notice
        title={t('preview.binaryTitle')}
        description={t('preview.binaryDescription', { size: bytes(grant.size) })}
      />
    )
  }
  const tooLarge = isTooLargeToShow(grant)
  if (tooLarge || failure) {
    const [title, text] = tooLarge
      ? tooLargeText(t, kind, grant.size)
      : failureText(t, kind, failure === 'encrypted')
    return (
      <PaneEmpty
        className="absolute inset-0"
        icon={<PaneIcon icon={FileNotFoundIcon} size={20} />}
        title={title}
        text={text}
      >
        <span className="mt-3 flex flex-wrap justify-center gap-1.5">
          {canDownloadFromProject(fileRoot) && (
            <button
              type="button"
              className="kp-btn"
              onClick={() => downloadOpenFileTarget(fileTarget)}
            >
              {t('transfer.download')}
            </button>
          )}
          <PlayElsewhere url={grant.url} projectPath={fileRoot} onError={setError} />
        </span>
        {error && <span className="text-xs text-danger">{error}</span>}
      </PaneEmpty>
    )
  }
  const stage = {
    viewKey: `${projectPath}\0${panel}\0${tabPath}`,
    url: grant.url,
    name: nameOf(relPath),
    onFailed: failed,
  }
  return (
    <PartBoundary fallback={<Lines />}>
      {kind === 'pdf' && (
        <SelectionActions {...send.actions}>
          <PdfStage {...stage} path={tabPath} onPicture={onPicture} />
        </SelectionActions>
      )}
      {kind === 'word' && (
        <SelectionActions {...send.actions}>
          <WordStage {...stage} path={tabPath} onPicture={onPicture} />
        </SelectionActions>
      )}
      {kind === 'sheet' && <SheetStage {...stage} />}
      {kind === 'slides' && (
        <SelectionActions {...send.actions}>
          <PptxStage {...stage} />
        </SelectionActions>
      )}
    </PartBoundary>
  )
}

type DocumentKind = 'pdf' | 'word' | 'sheet' | 'slides'

function documentKind(mimeType: MediaGrant['mimeType']): DocumentKind | null {
  if (mimeType === 'application/pdf') return 'pdf'
  if (mimeType === DOCX_TYPE) return 'word'
  if (mimeType === PPTX_TYPE) return 'slides'
  return mimeType === XLSX_TYPE || mimeType === XLS_TYPE ? 'sheet' : null
}

/** The title and the words under it for a document too large to preview. */
function tooLargeText(t: TFunction<'files'>, kind: DocumentKind, size: number): [string, string] {
  if (kind === 'pdf') return [t('preview.mediaTooLargeTitle'), bytes(size)]
  const description = t('preview.tooLargeDescription', {
    size: bytes(size),
    limit: bytes(OFFICE_PREVIEW_LIMIT),
  })
  return [t('preview.tooLargeTitle'), description]
}

/** The title and the words under it for a document that is protected or cannot be read. */
function failureText(
  t: TFunction<'files'>,
  kind: DocumentKind,
  protectedFile: boolean,
): [string, string] {
  if (kind === 'pdf') {
    return protectedFile
      ? [t('preview.pdfEncryptedTitle'), t('preview.pdfEncryptedDescription')]
      : [t('preview.pdfFailedTitle'), t('preview.pdfFailedDescription')]
  }
  if (kind === 'word') {
    return protectedFile
      ? [t('preview.wordEncryptedTitle'), t('preview.wordEncryptedDescription')]
      : [t('preview.wordFailedTitle'), t('preview.wordFailedDescription')]
  }
  if (kind === 'slides') {
    return protectedFile
      ? [t('preview.slidesEncryptedTitle'), t('preview.slidesEncryptedDescription')]
      : [t('preview.slidesFailedTitle'), t('preview.slidesFailedDescription')]
  }
  return protectedFile
    ? [t('preview.sheetEncryptedTitle'), t('preview.sheetEncryptedDescription')]
    : [t('preview.sheetFailedTitle'), t('preview.sheetFailedDescription')]
}

/**
 * A media file from the media scheme, centred: a picture on a stage of its own, where it zooms and
 * pans as it does in the viewer, over squares that show its transparency; a clip fitted to the
 * pane, and a sound, with Chromium's controls. Its pixel size, length and file size show under it.
 */
function FileMedia({
  projectPath,
  file,
  grant,
  onPicture,
}: {
  projectPath: string
  file: OpenFile
  grant: MediaGrant
  onPicture: (path: string, picture: Picture | null) => void
}) {
  const { t } = useTranslation('files')
  const fileTarget = resolveOpenFileTarget(projectPath, file)
  const { root: fileRoot, path: relPath } = fileTarget
  const tabPath = file.path
  const [size, setSize] = useState<Size | null>(
    grant.width && grant.height ? { width: grant.width, height: grant.height } : null,
  )
  const [seconds, setSeconds] = useState<number | null>(null)
  // A grant main dropped fails as a file it cannot play does, so one fresh grant comes first.
  const [renewed, setRenewed] = useState(false)
  const [failure, setFailure] = useState<{ message: string | null } | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(playOneAtATime, [])
  const name = nameOf(relPath)

  const failed = (message: string | null) => {
    if (renewed) setFailure({ message })
    else {
      setRenewed(true)
      renewOpenFile(projectPath, tabPath)
    }
  }
  if (failure || grant.tooLarge) {
    return (
      <PaneEmpty
        className="absolute inset-0"
        icon={<PaneIcon icon={FileNotFoundIcon} size={20} />}
        title={
          failure?.message ? (
            t('preview.openFailed')
          ) : grant.tooLarge ? (
            t('preview.mediaTooLargeTitle')
          ) : (
            <UnsupportedReason kind={grant.kind} />
          )
        }
        text={failure?.message ?? bytes(grant.size)}
      >
        <span className="mt-3 flex flex-wrap justify-center gap-1.5">
          {canDownloadFromProject(fileRoot) && (
            <button
              type="button"
              className="kp-btn"
              onClick={() => downloadOpenFileTarget(fileTarget)}
            >
              {t('transfer.download')}
            </button>
          )}
          <PlayElsewhere url={grant.url} projectPath={fileRoot} onError={setError} />
        </span>
        {error && <span className="text-xs text-danger">{error}</span>}
      </PaneEmpty>
    )
  }

  const meta = (
    <p className="shrink-0 text-center text-xs text-tertiary tabular">
      {[
        size && `${size.width} × ${size.height}`,
        seconds !== null && Number.isFinite(seconds) ? clock(seconds) : null,
        bytes(grant.size),
      ]
        .filter(Boolean)
        .join(' · ')}
    </p>
  )
  if (grant.kind === 'audio') {
    return (
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 p-6">
        <audio
          src={grant.url}
          controls
          preload="metadata"
          aria-label={name}
          onLoadedMetadata={(event) => setSeconds(event.currentTarget.duration)}
          onError={(event) => failed(playerFailure(event.currentTarget))}
          className="w-full max-w-[calc(420px*var(--ui-scale))]"
        />
        {meta}
      </div>
    )
  }
  return (
    <div className="absolute inset-0 flex flex-col">
      {grant.kind === 'video' ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-6">
          <video
            src={grant.url}
            controls
            playsInline
            preload="metadata"
            aria-label={name}
            onLoadedMetadata={(event) => {
              const { videoWidth, videoHeight, duration } = event.currentTarget
              // Chromium loads some formats, such as ProRes, with sound and a picture of 0 x 0.
              if (videoWidth === 0 || videoHeight === 0) {
                failed(null)
                return
              }
              setSize({ width: videoWidth, height: videoHeight })
              setSeconds(duration)
            }}
            onError={(event) => failed(playerFailure(event.currentTarget))}
            className="max-h-full max-w-full"
          />
        </div>
      ) : (
        <PictureStage
          path={tabPath}
          url={grant.url}
          name={name}
          onSize={setSize}
          onFailed={() => failed(null)}
          onPicture={onPicture}
        />
      )}
      <div className="pb-3">{meta}</div>
    </div>
  )
}

/**
 * A picture on a stage of the space above its facts, which zooms and pans as the viewer's does:
 * the same gestures, the same fit margin, and a hairline edge that stays a hairline.
 */
function PictureStage({
  path,
  url,
  name,
  onSize,
  onFailed,
  onPicture,
}: {
  path: string
  url: string
  name: string
  onSize: (size: Size) => void
  onFailed: () => void
  onPicture: (path: string, picture: Picture | null) => void
}) {
  const [natural, setNatural] = useState<Size | null>(null)
  const [stage, setStage] = useState<Size>({ width: 0, height: 0 })
  const [element, setElement] = useState<HTMLDivElement | null>(null)
  const stageRef = useCallback((el: HTMLDivElement | null) => setElement(el), [])
  const { picture, controls, zoom, zoomed, dragging } = usePictureZoom({
    natural,
    stage,
    element,
    margin: PANE_FIT_MARGIN,
    edge: true,
  })

  useEffect(() => {
    if (!element) return
    const syncStage = () => setStage({ width: element.clientWidth, height: element.clientHeight })
    const resizeDefer = createShellResizeDeferrer(element, syncStage)
    const observer = new ResizeObserver(([entry]) => {
      if (resizeDefer.defer()) return
      if (entry) setStage({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(element)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [element])

  useEffect(() => {
    if (controls && zoom) onPicture(path, { controls, zoom })
  }, [path, controls, zoom, onPicture])
  useEffect(
    () => () => {
      onPicture(path, null)
    },
    [path, onPicture],
  )

  return (
    <div
      ref={stageRef}
      tabIndex={0}
      role="group"
      aria-label={name}
      onPointerDown={(event) => event.currentTarget.focus()}
      className="relative min-h-0 flex-1 overflow-hidden outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
    >
      <img
        ref={picture}
        src={url}
        alt={name}
        decoding="async"
        draggable={false}
        onLoad={(event) => {
          const el = event.currentTarget
          el.decode().then(
            () => {
              const size =
                el.naturalWidth > 0 && el.naturalHeight > 0
                  ? { width: el.naturalWidth, height: el.naturalHeight }
                  : DEFAULT_PICTURE_SIZE
              setNatural(size)
              onSize(size)
            },
            () => onFailed(),
          )
        }}
        onError={onFailed}
        style={
          natural
            ? {
                width: natural.width,
                height: natural.height,
                marginLeft: -natural.width / 2,
                marginTop: -natural.height / 2,
              }
            : { visibility: 'hidden' }
        }
        className={cn(
          'absolute top-1/2 left-1/2 max-w-none select-none',
          imageSurface({ path }) === 'canvas' ? 'bg-canvas' : 'bg-card checkerboard',
          zoomed && (dragging ? 'cursor-grabbing' : 'cursor-grab'),
        )}
      />
    </div>
  )
}

export function Notice({
  title,
  description,
  children,
}: {
  title: string
  description?: string
  /** Its next step, a button. */
  children?: ReactNode
}) {
  return (
    <PaneEmpty
      className="absolute inset-0"
      icon={<PaneIcon icon={FileNotFoundIcon} size={20} />}
      title={title}
      text={description}
    >
      {children}
    </PaneEmpty>
  )
}
