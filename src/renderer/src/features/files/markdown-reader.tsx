// A Markdown file of the Files pane in the document reader: the document type's nodes, codec and
// paper, read-only, in the window. Words selected in it can be commented on or asked about, each
// passage carrying the lines of the blocks it lies in.

import '@renderer/viewers/document/reader.css'
import { copyOrTell } from '@renderer/lib/clipboard'
import { BoundedMap } from '@renderer/lib/bounded-map'
import 'katex/dist/katex.min.css'
import './markdown-reader.css'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { useReducedMotionConfig } from 'motion/react'
import {
  Alert02Icon,
  AlertDiamondIcon,
  Idea01Icon,
  InformationCircleIcon,
  StarIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { EditorContent, useEditor, type Editor } from '@tiptap/react'
import { DOMSerializer, type DOMOutputSpec, type Node as PMNode } from '@tiptap/pm/model'
import { NodeSelection } from '@tiptap/pm/state'
import { useTranslation } from 'react-i18next'
import { resolveMarkdownFileLink, type ResolvedMarkdownFileLink } from '@shared/markdown-file-link'
import {
  blockLineRanges,
  findPreviewAnchorLine,
  findPreviewScrollTopForLine,
  type MarkdownModeAnchor,
  type PreviewBlockMetric,
} from '@shared/markdown-scroll-anchor'
import {
  MAX_TOC_WIDTH,
  MIN_TOC_HEADINGS,
  MIN_TOC_WIDTH,
  clampTocWidth,
  dragTocWidth,
  extractMarkdownHeadings,
  findActiveHeadingId,
  stepTocWidth,
  type HeadingScrollPosition,
  type MarkdownHeading,
} from '@shared/markdown-toc'
import type { MediaGrant } from '@shared/media'
import { firstLineSelectionRect } from '@shared/selection-anchor'
import { MarkdownTocPanel } from '@renderer/components/markdown-toc'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { createCodePlugin } from '@renderer/features/session/markdown/code-plugin'
import { kettuCodeTheme } from '@renderer/features/session/markdown/code-themes'
import { copyFormulas, formulaSource } from '@renderer/features/session/markdown/formula-copy'
import {
  handleSessionLinkAuxClick,
  handleSessionLinkClick,
} from '@renderer/features/session/open-link'
import { subscribeProjectMediaInvalidation } from '@renderer/features/session/media/grants'
import { host } from '@renderer/lib/host'
import { onThemeStyleChange } from '@renderer/lib/theme-style'
import { resetTocWidth, setTocWidth, useTocWidth } from '@renderer/stores/toc-width'
import { blockElement, shownBlockElements } from '@renderer/viewers/document/block-elements'
import {
  codeBlockHeads,
  codeHighlight,
  pictures,
  redrawPictures,
  type Highlight,
} from '@renderer/viewers/document/doc-plugins'
import { documentBlocks, DocumentCodec } from '@renderer/viewers/document/markdown-doc'
import {
  CALLOUT_KINDS,
  documentExtensions,
  hydrateRawMath,
  type CalloutKind,
} from '@renderer/viewers/document/schema'
import { previewImageReadTargets, type PreviewFile } from './file-refs'
import { spanLines, type FilePassage } from './file-quote'
import {
  collectReaderImages,
  hasHtmlImages,
  hydrateRawMarkdownImages,
  isStandaloneHtmlImages,
  prepareRawMarkdownNodes,
  replaceInlineHtmlImages,
  syncGrantedHtmlImages,
  withGrantedReaderImages,
} from './markdown-reader-html-images'
import { buildSafeHtmlBlock, resolveMarkdownAnchor } from './markdown-reader-safe-html'
import { MarkdownFindBar } from './markdown-find-bar'
import { PassageActions, type PassageAgent, type PassageAt } from './passage-actions'

const codec = new DocumentCodec({ inlineImages: true, readOnlyTaskItems: true })

// Copy drawn `[data-latex]` formulas as raw `$...$` / `$$...$$` even before any reply loads math.tsx.
document.addEventListener('copy', copyFormulas)

/** Blocks kept as written that are never drawn as what they say. */
const RAW_HIDDEN = new Set(['CommentBlock', 'ProcessingInstructionBlock', 'LinkReference'])

const SVG = 'http://www.w3.org/2000/svg'

/** A Hugeicons icon as the editor's DOM spec, for heads drawn outside React. */
function iconSpec(icon: IconSvgElement): DOMOutputSpec {
  const parts = (icon as unknown as [string, Record<string, string>][]).map(([tag, attrs]) => {
    const out: Record<string, string> = {}
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'key') continue
      out[key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)] = String(value)
    }
    return [`${SVG} ${tag}`, out] as DOMOutputSpec
  })
  return [
    `${SVG} svg`,
    { viewBox: '0 0 24 24', width: '16', height: '16', fill: 'none', 'aria-hidden': 'true' },
    ...parts,
  ] as DOMOutputSpec
}

const CALLOUT_ICONS: Record<CalloutKind, IconSvgElement> = {
  note: InformationCircleIcon,
  tip: Idea01Icon,
  important: StarIcon,
  warning: Alert02Icon,
  caution: AlertDiamondIcon,
}

const codePlugin = createCodePlugin({ themes: [kettuCodeTheme('light'), kettuCodeTheme('dark')] })
type Language = Parameters<typeof codePlugin.highlight>[0]['language']
const highlight: Highlight = (code, language, done) =>
  codePlugin.highlight(
    {
      code,
      language: language as Language,
      themes: [kettuCodeTheme('light'), kettuCodeTheme('dark')],
    },
    () => done(),
  ) as ReturnType<Highlight>

function drawDiagram(code: string, into: HTMLElement): void {
  into.dataset.state = 'drawing'
  void import('@renderer/features/session/markdown/mermaid-render')
    .then(async (mermaid) => {
      const variables = mermaid.readMermaidThemeVariables()
      const result = await mermaid.requestMermaidPicture({
        code,
        themeKey: mermaid.mermaidThemeKey(variables),
        variables,
      }).promise
      if ('error' in result) {
        into.dataset.state = 'failed'
        return
      }
      const picture = document.createElement('img')
      picture.src = result.url
      picture.alt = ''
      picture.style.maxWidth = `${result.width}px`
      into.replaceChildren(picture)
      into.dataset.state = 'drawn'
    })
    .catch(() => (into.dataset.state = 'failed'))
}

const theme = (): 'light' | 'dark' =>
  document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'

let readerThemeStyleVersion = 0
const diagramTheme = (): string => `${theme()}:${readerThemeStyleVersion}`

/** The images of the file `preview` names, read from its project as the pane reads its files. */
function useGrantedImages(sources: readonly string[], preview: PreviewFile | null) {
  const previewKey = preview
    ? `${preview.projectPath}\0${preview.path}\0${preview.sessionId ?? ''}`
    : ''
  const [state, setState] = useState<{ key: string; map: ReadonlyMap<string, MediaGrant> }>(() => ({
    key: previewKey,
    map: new Map(),
  }))
  const [revision, setRevision] = useState(0)
  const key = sources.join('\0')
  const projectPath = preview?.projectPath ?? null
  useEffect(() => {
    if (!projectPath) return
    return subscribeProjectMediaInvalidation(projectPath, () => setRevision((n) => n + 1))
  }, [projectPath])
  useEffect(() => {
    if (!preview || !key) return
    let current = true
    for (const [path, writtenList] of previewImageReadTargets(key.split('\0'), preview)) {
      host('files.read', {
        projectPath: preview.projectPath,
        path,
        ...(preview.sessionId && { sessionId: preview.sessionId }),
      }).then(
        (content) => {
          if (!current || content.kind !== 'media' || content.grant.kind !== 'image') return
          const grant = content.grant
          setState((was) => {
            const base = was.key === previewKey ? was.map : new Map<string, MediaGrant>()
            const next = new Map(base)
            for (const written of writtenList) next.set(written, grant)
            return { key: previewKey, map: next }
          })
        },
        () => {},
      )
    }
    return () => {
      current = false
    }
  }, [key, preview, previewKey, revision])
  return state.key === previewKey ? state.map : EMPTY_GRANTS
}

const EMPTY_GRANTS: ReadonlyMap<string, MediaGrant> = new Map()

/** Where each top-level block of `text` starts and ends, as the codec reads them. */
function blockSpans(text: string) {
  return documentBlocks(text).map((block) => [block.from, block.to] as const)
}

/** The passage the editor's selection holds, with the lines of the blocks it lies in. */
function passageOf(editor: Editor, text: string, spans: readonly (readonly [number, number])[]) {
  const { from, to, empty } = editor.state.selection
  if (empty) return null
  // A formula is one leaf, quoted as its source; any other leaf, such as a picture, is a space.
  const leaf = ({ type, attrs }: PMNode): string =>
    type.name === 'inlineMath' || type.name === 'blockMath'
      ? formulaSource(String(attrs.latex ?? ''), type.name === 'blockMath')
      : ' '
  const words = editor.state.doc.textBetween(from, to, '\n\n', leaf).trim()
  if (!words) return null
  const doc = editor.state.doc
  const first = doc.resolve(Math.min(from, doc.content.size)).index(0)
  const last = doc.resolve(Math.max(from, Math.min(to, doc.content.size) - 1)).index(0)
  const start = spans[first]
  const end = spans[Math.min(last, spans.length - 1)]
  const lines = start && end ? spanLines(text, start[0], end[1]) : null
  return { lines, text: words, prose: true } satisfies FilePassage
}

const readerScroll = new BoundedMap<string, number>(100)
/** Width threshold (px) where the TOC docks beside the reading column instead of floating over it. */
const TOC_DOCK_WIDTH = 960
/** Top breathing offset (px) when smooth-scrolling a heading into view. */
const TOC_LAND_OFFSET = 20
/** Reading activation line (px) from viewport top for active-section highlighting. */
const TOC_ACTIVATION_OFFSET = 56
/** Grace window (ms) to keep a clicked heading highlighted during smooth scroll. */
const TOC_PICK_SETTLE_MS = 650

export default function MarkdownReader({
  viewKey,
  text,
  preview,
  path,
  sessionId,
  agent,
  canComment,
  queued,
  onSelect,
  onComment,
  onAsk,
  onOpenFile,
  initialAnchor,
  onConsumeInitialAnchor,
  registerAnchorCapture,
  tocHeadings,
  tocOpen = false,
  tocPanelId,
  onTocOpenChange,
}: {
  viewKey: string
  text: string
  /** The project the file is in, whose images it shows; null for a file outside one. */
  preview: PreviewFile | null
  /** The file as a quote names it. */
  path: string
  /** The session links open beside. */
  sessionId: string | null
  /** The agent Ask names; null hides Ask. */
  agent: PassageAgent | null
  canComment: boolean
  /** Whether a comment waits in the session's queue, said in the card. */
  queued: boolean
  /** The passage selected, for the pane's own reference button and shortcut. */
  onSelect: (passage: FilePassage | null) => void
  onComment: (passage: FilePassage, note: string) => Promise<void>
  onAsk: (passage: FilePassage) => void
  /** Opens a workspace-internal file/folder reference in the right-side Files pane. */
  onOpenFile?: (target: ResolvedMarkdownFileLink) => void
  /** One-shot source anchor when switching from Edit mode into Preview mode (#4758). */
  initialAnchor?: MarkdownModeAnchor | null
  onConsumeInitialAnchor?: () => void
  /** Registers a synchronous reader viewport anchor reader for switching Preview -> Edit (#4758). */
  registerAnchorCapture?: (capture: (() => MarkdownModeAnchor | null) | null) => void
  /** Pre-extracted H1-H6 headings supplied by the preview container; falls back to parsing `text`. */
  tocHeadings?: readonly MarkdownHeading[]
  /** Whether the collapsible Table of Contents panel is currently open. */
  tocOpen?: boolean
  /** Optional DOM id linking the header TOC trigger's `aria-controls` to the TOC panel. */
  tocPanelId?: string
  /** Callback to collapse or expand the Table of Contents panel. */
  onTocOpenChange?: (open: boolean) => void
}) {
  const { t } = useTranslation(['files', 'common', 'session'])
  const reduce = useReducedMotionConfig()
  const shell = useRef<HTMLDivElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const page = useRef<HTMLDivElement>(null)
  const doc = useRef<HTMLElement>(null)
  const tocResizerRef = useRef<HTMLDivElement>(null)
  const tocDragCleanupRef = useRef<(() => void) | null>(null)
  const [shellWidth, setShellWidth] = useState(0)
  const tocWidth = useTocWidth((s) => s.width)
  const read = useMemo(() => codec.readForView(text, hasHtmlImages), [text])
  const spans = useMemo(() => blockSpans(text), [text])
  const lineRanges = useMemo(() => blockLineRanges(text, spans), [text, spans])
  const totalLines = useMemo(() => text.split('\n').length, [text])
  const parsedHeadings = useMemo(
    () => (tocHeadings ? tocHeadings : extractMarkdownHeadings(text)),
    [tocHeadings, text],
  )
  const hasToc = parsedHeadings.length >= MIN_TOC_HEADINGS
  const tocPopped = shellWidth < TOC_DOCK_WIDTH
  const blockIndexByOffset = useMemo(() => {
    const map = new Map<number, number>()
    spans.forEach(([from], index) => map.set(from, index))
    return map
  }, [spans])
  const granted = useGrantedImages(
    useMemo(
      () =>
        collectReaderImages(read.content, [], {
          parseRawNodes: (source) => codec.nodesOf(source, read.definitions),
        }),
      [read],
    ),
    preview,
  )
  const tooLarge = t('session:media.tooLargeShort')
  const [failedImages, setFailedImages] = useState<ReadonlySet<string>>(() => new Set())
  const content = useMemo(
    () => withGrantedReaderImages(read.content, granted, { tooLarge, failed: failedImages }),
    [read, granted, tooLarge, failedImages],
  )
  // A picture written into the file that cannot be drawn gives way to its alt text. Those in raw
  // HTML do so themselves.
  useEffect(() => {
    const root = page.current
    if (!root) return
    const onError = (event: Event) => {
      const { target } = event
      if (!(target instanceof HTMLImageElement) || target.closest('[data-raw]')) return
      const src = target.getAttribute('src')
      if (src?.startsWith('data:')) setFailedImages((was) => new Set(was).add(src))
    }
    root.addEventListener('error', onError, true)
    return () => root.removeEventListener('error', onError, true)
  }, [])

  const extensions = useMemo(
    () => [
      ...documentExtensions({
        inlineImages: true,
        rawSelectable: false,
        readOnlyTaskItems: true,
        heads: Object.fromEntries(
          CALLOUT_KINDS.map((kind) => [
            kind,
            { label: t(`reader.callout.${kind}`), icon: iconSpec(CALLOUT_ICONS[kind]) },
          ]),
        ),
        drawRaw: (source, kind) => {
          // HTMLBlock 通过严格白名单净化渲染安全展示元素，本地图片继续走宿主 grant 链路。
          if (kind === 'HTMLBlock') {
            return buildSafeHtmlBlock(source, EMPTY_GRANTS, { theme: theme(), tooLarge })
          }
          if (RAW_HIDDEN.has(kind)) return null
          if (isStandaloneHtmlImages(source)) {
            return buildSafeHtmlBlock(source, EMPTY_GRANTS, { theme: theme(), tooLarge })
          }
          try {
            const schema = codec.schema
            const prepared = prepareRawMarkdownNodes(codec.nodesOf(source, read.definitions))
            const doc = schema.nodeFromJSON({ type: 'doc', content: prepared.nodes })
            const dom = document.createElement('div')
            dom.append(DOMSerializer.fromSchema(schema).serializeFragment(doc.content))
            hydrateRawMarkdownImages(dom, prepared.images, EMPTY_GRANTS, tooLarge)
            hydrateRawMath(dom)
            replaceInlineHtmlImages(dom, EMPTY_GRANTS, tooLarge)
            return dom
          } catch {
            return null
          }
        },
      }),
      codeHighlight(highlight),
      codeBlockHeads({
        label: t('common:actions.copy'),
        copiedLabel: t('common:actions.copied'),
        write: async (code) => {
          if (!(await copyOrTell(code))) throw new Error('The browser refused the copy')
        },
      }),
      pictures(drawDiagram, diagramTheme),
    ],
    [t, tooLarge, read.definitions],
  )
  const editor = useEditor(
    {
      extensions,
      content,
      editable: false,
      immediatelyRender: true,
      shouldRerenderOnTransaction: false,
      editorProps: { attributes: { class: 'kd-prose', spellcheck: 'false' } },
    },
    [extensions],
  )
  const grantedRef = useRef(granted)
  useEffect(() => {
    grantedRef.current = granted
    if (!editor.isDestroyed) {
      editor.commands.setContent(content, { emitUpdate: false })
    }
    if (page.current) {
      syncGrantedHtmlImages(page.current, granted, theme())
    }
  }, [editor, content, granted])

  // Diagrams and <picture> color-scheme sources follow light/dark mode and custom theme styles.
  useEffect(() => {
    const observer = new MutationObserver(() => {
      if (!editor.isDestroyed) redrawPictures(editor.view)
      if (page.current) syncGrantedHtmlImages(page.current, grantedRef.current, theme())
    })
    observer.observe(document.documentElement, { attributeFilter: ['data-theme'] })
    const unsubscribeThemeStyle = onThemeStyleChange(() => {
      readerThemeStyleVersion += 1
      if (!editor.isDestroyed) redrawPictures(editor.view)
    })
    return () => {
      observer.disconnect()
      unsubscribeThemeStyle()
    }
  }, [editor])

  const measureBlockMetrics = useRef<() => PreviewBlockMetric[]>(() => [])
  useEffect(() => {
    measureBlockMetrics.current = () => {
      const scroller = box.current
      if (!scroller || editor.isDestroyed) return []
      const elements = shownBlockElements(editor.view)
      const count = Math.min(elements.length, lineRanges.length)
      if (count === 0) return []
      const scrollerRect = scroller.getBoundingClientRect()
      const scrollTop = scroller.scrollTop
      const metrics: PreviewBlockMetric[] = []
      for (let i = 0; i < count; i++) {
        const el = elements[i]
        if (!el) continue
        const rect = el.getBoundingClientRect()
        const [startLine, endLine] = lineRanges[i]!
        metrics.push({
          startLine,
          endLine,
          top: rect.top - scrollerRect.top + scrollTop,
          bottom: rect.bottom - scrollerRect.top + scrollTop,
        })
      }
      return metrics
    }
  }, [editor, lineRanges])

  useEffect(() => {
    if (!registerAnchorCapture) return
    registerAnchorCapture(() => {
      const scroller = box.current
      if (!scroller) return null
      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      const ratio = maxScroll > 0 ? scroller.scrollTop / maxScroll : 0
      return findPreviewAnchorLine(
        measureBlockMetrics.current(),
        scroller.scrollTop,
        totalLines,
        ratio,
      )
    })
    return () => registerAnchorCapture(null)
  }, [registerAnchorCapture, totalLines])

  useLayoutEffect(() => {
    const scroller = box.current
    if (!scroller) return
    if (initialAnchor) {
      onConsumeInitialAnchor?.()
      const applyAnchor = () => {
        const el = box.current
        if (!el) return
        const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
        const targetTop = findPreviewScrollTopForLine(
          measureBlockMetrics.current(),
          initialAnchor,
          maxScroll,
        )
        el.scrollTop = targetTop
        readerScroll.set(viewKey, targetTop)
      }
      applyAnchor()
      const frame = requestAnimationFrame(applyAnchor)
      return () => cancelAnimationFrame(frame)
    }
    scroller.scrollTop = readerScroll.get(viewKey) ?? 0
    return undefined
  }, [viewKey, initialAnchor, onConsumeInitialAnchor])

  const [selected, setSelected] = useState<{
    passage: FilePassage
    at: PassageAt
    width: number
  } | null>(null)
  // While a comment is written its words keep their place, though the focus took the selection.
  const writing = useRef(false)
  const textRef = useRef({ text, spans, onSelect })
  useEffect(() => {
    textRef.current = { text, spans, onSelect }
  })
  // The words selected, read once the pointer lets go or the selection settles.
  useEffect(() => {
    let frame = 0
    const readSelection = () => {
      if (writing.current) return
      const { text, spans, onSelect } = textRef.current
      const root = page.current
      const range = window.getSelection()?.rangeCount ? window.getSelection()!.getRangeAt(0) : null
      const inside = !!root && !!range && root.contains(range.commonAncestorContainer)
      const passage = inside && !editor.isDestroyed ? passageOf(editor, text, spans) : null
      onSelect(passage)
      // A click on a formula selects it too, but only words dragged over offer the actions.
      const clicked = !editor.isDestroyed && editor.state.selection instanceof NodeSelection
      if (!passage || clicked || !range || !root) return setSelected(null)
      const rect = range.getBoundingClientRect()
      const firstLine = firstLineSelectionRect(range.getClientRects(), rect) ?? rect
      const origin = root.getBoundingClientRect()
      setSelected({
        passage,
        width: root.offsetWidth,
        at: {
          x: rect.left - origin.left,
          y: rect.top - origin.top,
          width: rect.width,
          height: rect.height,
          bar: {
            x: firstLine.left - origin.left,
            y: firstLine.top - origin.top,
            width: firstLine.width,
          },
          range: range.cloneRange(),
        },
      })
    }
    const later = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(readSelection)
    }
    const changed = () => {
      // A selection that went away goes at once; a new one waits for the pointer.
      if (window.getSelection()?.isCollapsed) later()
    }
    const root = page.current
    root?.addEventListener('mouseup', later)
    root?.addEventListener('keyup', later)
    document.addEventListener('selectionchange', changed)
    return () => {
      cancelAnimationFrame(frame)
      root?.removeEventListener('mouseup', later)
      root?.removeEventListener('keyup', later)
      document.removeEventListener('selectionchange', changed)
    }
  }, [editor])

  const [activeHeadingId, setActiveHeadingId] = useState<string | null>(null)
  const pickedRef = useRef<{ id: string; targetTop: number; until: number } | null>(null)
  const tocFrameRef = useRef(0)

  useLayoutEffect(() => {
    const el = shell.current
    if (!el) return
    const syncWidth = () => setShellWidth(Math.round(el.clientWidth))
    syncWidth()
    const resizeDefer = createShellResizeDeferrer(el, syncWidth)
    const observer = new ResizeObserver(([entry]) => {
      if (resizeDefer.defer()) return
      if (entry) setShellWidth(Math.round(entry.contentRect.width))
    })
    observer.observe(el)
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [])

  const resolveHeadingElement = useCallback(
    (heading: MarkdownHeading): HTMLElement | null => {
      if (editor.isDestroyed) return null
      const blockIndex = blockIndexByOffset.get(heading.from)
      if (blockIndex === undefined) return null
      return blockElement(editor.view, blockIndex)
    },
    [editor, blockIndexByOffset],
  )

  const syncActiveHeading = useCallback(() => {
    const scroller = box.current
    if (!scroller || !hasToc || !tocOpen || editor.isDestroyed) return
    const scrollerRect = scroller.getBoundingClientRect()
    const scrollTop = scroller.scrollTop
    const positions: HeadingScrollPosition[] = []
    for (const heading of parsedHeadings) {
      const el = resolveHeadingElement(heading)
      if (!el) continue
      positions.push({
        id: heading.id,
        top: el.getBoundingClientRect().top - scrollerRect.top + scrollTop,
      })
    }
    if (positions.length === 0) return

    const picked = pickedRef.current
    if (picked) {
      if (performance.now() < picked.until) {
        setActiveHeadingId((prev) => (prev === picked.id ? prev : picked.id))
        return
      }
      if (Math.abs(scrollTop - picked.targetTop) > 4) {
        pickedRef.current = null
      }
    }

    const next = findActiveHeadingId(positions, {
      scrollTop,
      viewportHeight: scroller.clientHeight,
      scrollHeight: scroller.scrollHeight,
      activationOffset: TOC_ACTIVATION_OFFSET,
      picked: pickedRef.current,
    })
    setActiveHeadingId((prev) => (prev === next ? prev : next))
  }, [hasToc, tocOpen, editor, parsedHeadings, resolveHeadingElement])

  const scheduleActiveHeading = useCallback(() => {
    if (!hasToc || !tocOpen || shell.current?.dataset.tocResizing !== undefined) return
    cancelAnimationFrame(tocFrameRef.current)
    tocFrameRef.current = requestAnimationFrame(syncActiveHeading)
  }, [hasToc, tocOpen, syncActiveHeading])

  useEffect(() => {
    if (!hasToc || !tocOpen || tocPopped) {
      tocDragCleanupRef.current?.()
    }
  }, [hasToc, tocOpen, tocPopped])

  useEffect(() => () => tocDragCleanupRef.current?.(), [])

  const onTocResizePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    tocDragCleanupRef.current?.()
    const shellEl = shell.current
    const handle = tocResizerRef.current
    if (!shellEl || !handle) return

    event.preventDefault()
    const pointerId = event.pointerId
    try {
      handle.setPointerCapture?.(pointerId)
    } catch {
      // Fall back to window listeners if pointer capture is unavailable for this pointer.
    }

    const shellRect = shellEl.getBoundingClientRect()
    const scale =
      shellEl.offsetWidth > 0 && shellRect.width > 0 ? shellRect.width / shellEl.offsetWidth : 1
    const panelEl = shellEl.querySelector<HTMLElement>('.k-toc-panel[data-docked]')
    const panelRect = panelEl?.getBoundingClientRect()
    const startWidth =
      panelRect && panelRect.width > 0
        ? clampTocWidth(panelRect.width / (scale || 1))
        : useTocWidth.getState().width
    const startX = event.clientX
    let latest = startWidth
    let moved = false
    let finished = false

    shellEl.dataset.tocResizing = ''
    handle.dataset.separator = 'active'
    handle.setAttribute('aria-valuenow', String(startWidth))

    const finish = (commit: boolean) => {
      if (finished) return
      finished = true
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      handle.removeEventListener('lostpointercapture', onUp)
      window.removeEventListener('blur', onUp)
      window.removeEventListener('keydown', onEscape, true)
      tocDragCleanupRef.current = null
      try {
        if (handle.hasPointerCapture?.(pointerId)) {
          handle.releasePointerCapture?.(pointerId)
        }
      } catch {
        // Ignore if capture was already released.
      }
      delete shellEl.dataset.tocResizing
      delete handle.dataset.separator
      const applied = commit && moved ? setTocWidth(latest) : useTocWidth.getState().width
      shellEl.style.setProperty('--k-toc-width', `${applied}px`)
      panelEl?.style.removeProperty('--k-toc-width')
      handle.setAttribute('aria-valuenow', String(applied))
      scheduleActiveHeading()
    }

    // Update the CSS variable and ARIA directly on pointermove for 120Hz drags without React re-renders.
    const onMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId) return
      if (moveEvent.isTrusted && moveEvent.buttons === 0) {
        finish(true)
        return
      }
      const next = dragTocWidth(startWidth, (moveEvent.clientX - startX) / (scale || 1))
      if (next === latest) return
      moved = true
      latest = next
      ;(panelEl ?? shellEl).style.setProperty('--k-toc-width', `${next}px`)
      handle.setAttribute('aria-valuenow', String(next))
    }

    const onUp = (upEvent: Event) => {
      if (upEvent instanceof PointerEvent && upEvent.pointerId !== pointerId) return
      finish(true)
    }
    const onCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId !== pointerId) return
      finish(false)
    }
    const onEscape = (keyEvent: globalThis.KeyboardEvent) => {
      if (keyEvent.key !== 'Escape') return
      keyEvent.preventDefault()
      finish(false)
    }

    tocDragCleanupRef.current = () => finish(false)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
    handle.addEventListener('lostpointercapture', onUp)
    window.addEventListener('blur', onUp)
    window.addEventListener('keydown', onEscape, true)
  }

  const onTocResizeDoubleClick = () => {
    tocDragCleanupRef.current?.()
    const next = resetTocWidth()
    shell.current?.style.setProperty('--k-toc-width', `${next}px`)
    tocResizerRef.current?.setAttribute('aria-valuenow', String(next))
  }

  const onTocResizeKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const next = stepTocWidth(useTocWidth.getState().width, event.key, event.shiftKey)
    if (next === undefined) return
    event.preventDefault()
    const applied = setTocWidth(next)
    shell.current?.style.setProperty('--k-toc-width', `${applied}px`)
    tocResizerRef.current?.setAttribute('aria-valuenow', String(applied))
  }

  useEffect(() => {
    if (!hasToc || !tocOpen) return
    const frame = requestAnimationFrame(syncActiveHeading)
    const scroller = box.current
    const pageEl = page.current
    const observer = new ResizeObserver(scheduleActiveHeading)
    if (scroller) observer.observe(scroller)
    if (pageEl) observer.observe(pageEl)
    return () => {
      cancelAnimationFrame(frame)
      cancelAnimationFrame(tocFrameRef.current)
      observer.disconnect()
    }
  }, [hasToc, tocOpen, content, syncActiveHeading, scheduleActiveHeading])

  const jumpToHeading = useCallback(
    (heading: MarkdownHeading) => {
      const scroller = box.current
      const target = resolveHeadingElement(heading)
      if (!scroller || !target) return
      const scrollerRect = scroller.getBoundingClientRect()
      const headingTop = target.getBoundingClientRect().top - scrollerRect.top + scroller.scrollTop
      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      const targetTop = Math.min(maxScroll, Math.max(0, Math.round(headingTop - TOC_LAND_OFFSET)))
      pickedRef.current = {
        id: heading.id,
        targetTop,
        until: reduce ? 0 : performance.now() + TOC_PICK_SETTLE_MS,
      }
      setActiveHeadingId(heading.id)
      scroller.scrollTo({
        top: targetTop,
        behavior: reduce ? 'auto' : 'smooth',
      })
      readerScroll.set(viewKey, targetTop)
    },
    [resolveHeadingElement, reduce, viewKey],
  )

  const releasePickLock = useCallback(() => {
    if (pickedRef.current && pickedRef.current.until > 0) {
      pickedRef.current = { ...pickedRef.current, until: 0 }
    }
  }, [])

  // 外链按会话安全规则打开；页内 #anchor 平滑滚动；工作区内文件链接在右侧 Files 面板打开标签页；越界/不支持路径拦截静止。
  const onClick = (event: MouseEvent<HTMLElement>) => {
    const link = (event.target as HTMLElement).closest('a[href]')
    if (!link || event.defaultPrevented || event.button !== 0) return
    const href = link.getAttribute('href') ?? ''
    if (href.startsWith('#')) {
      event.preventDefault()
      const raw = href.slice(1)
      let decoded = raw
      try {
        decoded = decodeURIComponent(raw)
      } catch {
        // Keep raw fragment if percent-decoding fails.
      }
      const normalized = decoded.trim().toLowerCase()
      const explicitAnchor = page.current
        ? Array.from(page.current.querySelectorAll<HTMLElement>('[data-html-anchor]')).find(
            (el) => el.dataset.htmlAnchor?.trim().toLowerCase() === normalized,
          )
        : undefined
      if (explicitAnchor) {
        explicitAnchor.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' })
        return
      }
      const matchedHeading = parsedHeadings.find((h) => h.id === normalized)
      if (matchedHeading) {
        jumpToHeading(matchedHeading)
        return
      }
      const target = page.current ? resolveMarkdownAnchor(page.current, href) : null
      target?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'start' })
      return
    }
    handleSessionLinkClick(event, href, sessionId)
    if (event.defaultPrevented) return
    event.preventDefault()
    if (!preview || !onOpenFile) return
    const resolved = resolveMarkdownFileLink(href, {
      projectPath: preview.projectPath,
      currentFilePath: preview.path,
    })
    if (resolved) onOpenFile(resolved)
  }

  const onAuxClick = (event: MouseEvent<HTMLElement>) => {
    const link = (event.target as HTMLElement).closest('a[href]')
    if (!link || event.defaultPrevented || event.button !== 1) return
    const href = link.getAttribute('href') ?? ''
    if (href.startsWith('#')) return
    handleSessionLinkAuxClick(event, href, sessionId)
    if (event.defaultPrevented) return
    if (!preview || !onOpenFile) return
    const resolved = resolveMarkdownFileLink(href, {
      projectPath: preview.projectPath,
      currentFilePath: preview.path,
    })
    if (resolved) {
      event.preventDefault()
      onOpenFile(resolved)
    }
  }

  return (
    <div
      ref={shell}
      data-markdown-reader={viewKey}
      className="absolute inset-0 flex min-h-0 min-w-0 bg-app"
      style={{ '--k-toc-width': `${tocWidth}px` } as CSSProperties}
    >
      <MarkdownFindBar readerKey={viewKey} contentKey={text} viewportRef={box} contentRef={doc} />
      {hasToc && (
        <MarkdownTocPanel
          id={tocPanelId}
          open={tocOpen}
          popped={tocPopped}
          headings={parsedHeadings}
          activeId={activeHeadingId}
          onSelect={jumpToHeading}
          onClose={() => onTocOpenChange?.(false)}
        />
      )}
      {hasToc && tocOpen && !tocPopped && (
        <div
          ref={tocResizerRef}
          role="separator"
          tabIndex={0}
          aria-orientation="vertical"
          aria-label={t('common:toc.resize')}
          aria-valuemin={MIN_TOC_WIDTH}
          aria-valuemax={MAX_TOC_WIDTH}
          aria-valuenow={tocWidth}
          title={t('common:toc.resizeHint')}
          className="k-toc-resizer app-region-no-drag"
          onPointerDown={onTocResizePointerDown}
          onDoubleClick={onTocResizeDoubleClick}
          onKeyDown={onTocResizeKeyDown}
        />
      )}
      <div
        ref={box}
        tabIndex={-1}
        className="relative min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain bg-app outline-none"
        data-selectable=""
        onWheel={releasePickLock}
        onTouchStart={releasePickLock}
        onScroll={(event) => {
          readerScroll.set(viewKey, event.currentTarget.scrollTop)
          scheduleActiveHeading()
        }}
      >
        <div ref={page} className="kd-page">
          <article
            ref={doc}
            className="kd-doc"
            data-mode="view"
            data-compact=""
            onClick={onClick}
            onAuxClick={onAuxClick}
          >
            <EditorContent editor={editor} />
          </article>
          {selected && (canComment || agent) && (
            <PassageActions
              key={`${selected.passage.lines?.join('-')}:${selected.passage.text}`}
              path={path}
              passage={selected.passage}
              at={selected.at}
              width={selected.width}
              agent={agent}
              canComment={canComment}
              queued={queued}
              onComment={onComment}
              onAsk={(passage) => {
                window.getSelection()?.removeAllRanges()
                setSelected(null)
                onAsk(passage)
              }}
              onWriting={() => (writing.current = true)}
              onClose={() => {
                writing.current = false
                setSelected(null)
              }}
            />
          )}
        </div>
      </div>
    </div>
  )
}
