import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import {
  EditorContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditor,
  type Editor,
  type NodeViewProps,
} from '@tiptap/react'
import { Placeholder } from '@tiptap/extensions'
import { Extension, type NodeViewRenderer } from '@tiptap/core'
import { DOMSerializer, type DOMOutputSpec, type Node as PMNode } from '@tiptap/pm/model'
import { TextSelection, type Transaction } from '@tiptap/pm/state'
import {
  Alert02Icon,
  AlertDiamondIcon,
  FlowchartIcon,
  Idea01Icon,
  InformationCircleIcon,
  StarIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { blockTag, blockWords, plainWords } from '@shared/artifact-document-anchors'
import { imagePathOf, isImagePath } from '@shared/artifact-document'
import { documentSections } from '@shared/artifact-changes'
import { parseArtifactLink } from '@shared/artifact-links'
import {
  applyDocKept,
  DOC_DIAGRAM_CHARS,
  DOC_HEADINGS,
  DOC_PLACES,
  DOC_QUOTE_CHARS,
  DOC_TEXT_CHARS,
  docKeptOf,
  hashDocumentText,
  type DocAsk,
  type DocHeading,
  type DocKept,
  type DocPlace,
  type DocReport,
  type DocSaveState,
} from '@shared/artifact-runtime/document-sheet'
import { attachFollowTracker } from '@shared/artifact-runtime/follow-track'
import {
  EMBEDDED_DIAGRAMS_PATH,
  MAX_EMBEDDED_DIAGRAMS,
  diagramRefKey,
  uniqueMarkdownDiagramRefs,
  type EmbeddedDiagramSnapshots,
} from '@shared/diagram-embed'
import { PNG_SCALE } from '@shared/diagram/svg'
import type { ViewerConfig, ViewerView } from '@shared/artifact-types'
import { Empty, EmptyDescription, EmptyHeader } from '@renderer/components/ui/empty'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { createCodePlugin } from '@renderer/features/session/markdown/code-plugin'
import { copyFormulas } from '@renderer/features/session/markdown/formula-copy'
import { kettuCodeTheme } from '@renderer/features/session/markdown/kettu-code-theme'
import { cn } from '@renderer/lib/utils'
import { markReady, readSection, settled } from '../common/boot'
import { EmbeddedDiagramFigure } from '../common/embedded-diagram'
import { drawMark } from './agent-cursor'
import { createSaveReports, REPORT_BYTES } from '../common/save-reports'
import { useSource } from '../common/use-source'
import { caretBlock, caretMarks, runCommand, type CommandUi } from './commands'
import {
  codeBlockHeads,
  codeHighlight,
  DocMarks,
  NO_MARKS,
  pictures,
  redrawPictures,
  REMOTE,
  setMarks,
  type AgentCursor,
  type Highlight,
  type Marks,
} from './doc-plugins'
import {
  blocksOf,
  documentBlocks,
  DocumentCodec,
  mergeBlocks,
  type Base,
  type Written,
} from './markdown-doc'
import { CALLOUT_KINDS, documentExtensions, hydrateRawMath, type CalloutKind } from './schema'
import { slashMenu, slashOpen, type BlockCommand } from './slash'
import { SlashMenu } from './slash-menu'
import { TableBar } from './table-bar'
import { copyThroughWindow, report, useDiagrams, useDrive } from './use-drive'

// The document viewer runs inside its own frame document; copy drawn formulas as raw LaTeX there too.
document.addEventListener('copy', copyFormulas)

interface DocDiagramCtx {
  snapshots: EmbeddedDiagramSnapshots
  mode: 'view' | 'comment' | 'edit'
  driven: boolean
}

const DocDiagramsContext = createContext<DocDiagramCtx>({
  snapshots: {},
  mode: 'view',
  driven: false,
})

function DiagramEmbedNodeView({ node, deleteNode }: NodeViewProps) {
  const { snapshots, mode, driven } = useContext(DocDiagramsContext)
  const id = String(node.attrs.id ?? '')
  const page = String(node.attrs.page ?? '')
  const alt = String(node.attrs.alt ?? '')
  const key = diagramRefKey({ id, ...(page ? { page } : {}) })
  return (
    <NodeViewWrapper as="figure" className="kd-embed-dg-wrap" contentEditable={false}>
      <EmbeddedDiagramFigure
        variant="document"
        id={id}
        pageId={page || undefined}
        alt={alt}
        snapshot={snapshots[key]}
        mode={mode}
        driven={driven}
        onOpen={(diagramId, pageId) =>
          report({ t: 'open-diagram', id: diagramId, ...(pageId ? { page: pageId } : {}) })
        }
        onExpand={(diagramId, pageId) =>
          report({ t: 'expand-diagram', id: diagramId, ...(pageId ? { page: pageId } : {}) })
        }
        onCopyMermaid={copyThroughWindow}
        onRestore={(diagramId) => report({ t: 'restore-diagram', id: diagramId })}
        onRetry={(diagramId) => report({ t: 'retry-diagram', id: diagramId })}
        onRemove={() => deleteNode()}
      />
    </NodeViewWrapper>
  )
}

const diagramNodeView = ReactNodeViewRenderer(DiagramEmbedNodeView)

const BAKED_DIAGRAM_SRC = /(?:^|\/)kettu-diagram-\d+\.png(?:[?#]|$)/
const BAKED_WIDE_PX = 720

function createIconSvg(icon: IconSvgElement, size: number, className?: string): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'none')
  svg.setAttribute('aria-hidden', 'true')
  if (className) svg.setAttribute('class', className)
  for (const [tag, attrs] of icon as unknown as [string, Record<string, string>][]) {
    const child = document.createElementNS('http://www.w3.org/2000/svg', tag)
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'key') continue
      child.setAttribute(
        key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`),
        String(value),
      )
    }
    child.setAttribute('stroke', 'currentColor')
    child.setAttribute('stroke-width', '1.9')
    svg.append(child)
  }
  return svg
}

/**
 * Renders baked diagram images in published documents with the same wide breakout on desktop and
 * touch-scrollable inner stage on narrow phones as live embedded diagrams, while leaving ordinary
 * document images untouched.
 */
const bakedDiagramImageNodeView: NodeViewRenderer = ({ node }) => {
  const src = String(node.attrs.src ?? '')
  const alt = String(node.attrs.alt ?? '')
  const title = String(node.attrs.title ?? '')
  if (!BAKED_DIAGRAM_SRC.test(src)) {
    const img = document.createElement('img')
    img.src = src
    if (alt) img.alt = alt
    if (title) img.title = title
    return {
      dom: img,
      update: (updated) => {
        if (updated.type !== node.type) return false
        const nextSrc = String(updated.attrs.src ?? '')
        if (BAKED_DIAGRAM_SRC.test(nextSrc)) return false
        img.src = nextSrc
        img.alt = String(updated.attrs.alt ?? '')
        if (updated.attrs.title) img.title = String(updated.attrs.title)
        else img.removeAttribute('title')
        return true
      },
    }
  }

  const wrap = document.createElement('div')
  wrap.className = 'kd-embed-dg-wrap'
  const card = document.createElement('div')
  card.className = 'kd-embed-dg kd-embed-dg--baked'

  const head = document.createElement('div')
  head.className = 'kd-embed-dg__head'
  const titleBox = document.createElement('div')
  titleBox.className = 'kd-embed-dg__title'
  titleBox.append(createIconSvg(FlowchartIcon, 16, 'kd-embed-dg__icon'))
  const name = document.createElement('span')
  name.className = 'kd-embed-dg__name'
  name.textContent = alt
  if (alt) name.title = alt
  titleBox.append(name)
  head.append(titleBox)

  const stage = document.createElement('div')
  stage.className = 'kd-embed-dg__stage'
  const canvas = document.createElement('div')
  canvas.className = 'kd-embed-dg__canvas'
  const img = document.createElement('img')
  img.src = src
  img.alt = alt
  img.draggable = false
  if (title) img.title = title

  const applyDimensions = () => {
    if (img.naturalWidth <= 0) return
    // Baked diagram PNGs are rasterized at PNG_SCALE (2x); recover logical CSS width.
    const naturalWidth = Math.round(img.naturalWidth / PNG_SCALE)
    const isWide = naturalWidth > BAKED_WIDE_PX
    if (isWide) {
      card.dataset.wide = ''
      const minScroll = Math.min(naturalWidth, Math.max(Math.round(naturalWidth * 0.65), 620))
      canvas.style.width = '100%'
      canvas.style.maxWidth = `${naturalWidth}px`
      canvas.style.minWidth = `${minScroll}px`
    } else {
      delete card.dataset.wide
      canvas.style.width = '100%'
      canvas.style.maxWidth = `${naturalWidth}px`
      canvas.style.minWidth = ''
    }
  }
  img.addEventListener('load', applyDimensions)
  if (img.complete && img.naturalWidth > 0) applyDimensions()

  canvas.append(img)
  stage.append(canvas)
  card.append(head, stage)
  wrap.append(card)
  return {
    dom: wrap,
    update: (updated) => {
      if (updated.type !== node.type) return false
      const nextSrc = String(updated.attrs.src ?? '')
      if (!BAKED_DIAGRAM_SRC.test(nextSrc)) return false
      if (img.src !== nextSrc) img.src = nextSrc
      const nextAlt = String(updated.attrs.alt ?? '')
      img.alt = nextAlt
      name.textContent = nextAlt
      if (nextAlt) name.title = nextAlt
      else name.removeAttribute('title')
      return true
    },
    destroy: () => {
      img.removeEventListener('load', applyDimensions)
    },
  }
}

/**
 * Inserts a diagram block cleanly: replaces an empty top-level paragraph (such as after `/diagram`)
 * instead of leaving an empty line above it, ensures a paragraph follows so typing can continue,
 * and returns the document position of the inserted diagram node for scroll-into-view.
 */
function insertDiagramAtSelection(
  editor: Editor,
  ask: { id: string; page?: string; alt: string },
): number | null {
  const { state, view } = editor
  const diagramType = state.schema.nodes.diagramEmbed
  const paraType = state.schema.nodes.paragraph
  if (!diagramType || !paraType) return null

  const diagramNode = diagramType.create({
    id: ask.id,
    page: ask.page ?? '',
    alt: ask.alt,
  })
  const tr = state.tr
  const { $from } = tr.selection
  const emptyTopParagraph =
    $from.depth === 1 && $from.parent.type === paraType && $from.parent.content.size === 0

  let diagramPos: number
  if (emptyTopParagraph) {
    const start = $from.before(1)
    const end = $from.after(1)
    const afterNode = tr.doc.nodeAt(end)
    const hasEmptyNext = afterNode?.type === paraType && afterNode.content.size === 0
    tr.replaceWith(start, end, hasEmptyNext ? [diagramNode] : [diagramNode, paraType.create()])
    diagramPos = start
  } else {
    const insertAt = $from.depth >= 1 ? $from.after(1) : tr.doc.content.size
    const afterNode = tr.doc.nodeAt(insertAt)
    const hasEmptyNext = afterNode?.type === paraType && afterNode.content.size === 0
    tr.insert(insertAt, hasEmptyNext ? [diagramNode] : [diagramNode, paraType.create()])
    diagramPos = insertAt
  }

  const caretTarget = Math.min(diagramPos + diagramNode.nodeSize + 1, tr.doc.content.size)
  tr.setSelection(TextSelection.near(tr.doc.resolve(caretTarget)))
  view.dispatch(tr)
  view.focus()
  return diagramPos
}

// One codec for the page: its Markdown parser is set up once.
const codec = new DocumentCodec()

/** Blocks kept as written that are never drawn as what they say. */
const RAW_HIDDEN = new Set([
  'HTMLBlock',
  'CommentBlock',
  'ProcessingInstructionBlock',
  'LinkReference',
])

/** How long typing rests before it is saved as a version. */
const SAVE_AFTER_MS = 1200
/** How many versions after the one an edit was made on are searched for it. */
const LANDED_VERSIONS = 10

const sendSave = createSaveReports<
  { state: DocSaveState; version: number | null; undo: boolean },
  DocKept
>(report, (seq, kept) => report({ t: 'kept', seq, kept }))

const SVG = 'http://www.w3.org/2000/svg'
/** The room a section's thumbnail leaves above its heading, in CSS pixels. */
const THUMB_ROOM = 40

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

const codePlugin = createCodePlugin({
  themes: [kettuCodeTheme('light'), kettuCodeTheme('dark')],
  compilesAtOnce: true,
})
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

// Diagrams being drawn, which a print waits for.
let drawing = 0
const drawn = new Set<() => void>()
function drawDiagram(code: string, into: HTMLElement): void {
  drawing += 1
  into.dataset.state = 'drawing'
  const settle = () => {
    drawing -= 1
    for (const notify of drawn) notify()
  }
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
      picture.draggable = false
      picture.style.maxWidth = `${result.width}px`
      into.replaceChildren(picture)
      into.dataset.state = 'drawn'
    })
    .catch(() => (into.dataset.state = 'failed'))
    .finally(settle)
}

/** The document's text as the editor holds it, worked out once per document. */
const writtenOf = new WeakMap<PMNode, Written>()
function written(doc: PMNode, base: Base): Written {
  let out = writtenOf.get(doc)
  if (!out) {
    out = codec.write(doc, base)
    writtenOf.set(doc, out)
  }
  return out
}

/** The index of the top-level node the Markdown offset `at` lies in. */
function indexAt(offsets: readonly number[], at: number): number {
  let index = -1
  for (let i = 0; i < offsets.length; i++) if (offsets[i]! <= at) index = i
  return index
}

/** Where the top-level node at `index` starts in the editor. */
function posOf(doc: PMNode, index: number): number {
  let pos = 0
  for (let i = 0; i < index && i < doc.childCount; i++) pos += doc.child(i).nodeSize
  return pos
}

/** The editor's document made to say `text`, changing only the top-level nodes that differ. */
function showText(editor: Editor, text: string): Base {
  const read = codec.read(text)
  const next = editor.schema.nodeFromJSON(read.content)
  const now = editor.state.doc
  let start = 0
  while (
    start < now.childCount &&
    start < next.childCount &&
    now.child(start).eq(next.child(start))
  )
    start++
  let endNow = now.childCount
  let endNext = next.childCount
  while (endNow > start && endNext > start && now.child(endNow - 1).eq(next.child(endNext - 1))) {
    endNow--
    endNext--
  }
  if (start < endNow || start < endNext || now.childCount !== next.childCount) {
    const nodes: PMNode[] = []
    for (let i = start; i < endNext; i++) nodes.push(next.child(i))
    const tr = editor.state.tr
      .replaceWith(posOf(now, start), posOf(now, endNow), nodes)
      .setMeta('addToHistory', false)
      .setMeta(REMOTE, true)
    editor.view.dispatch(tr)
  }
  return codec.base(read, editor.state.doc)
}

/** Each side's blocks merged over what both started from, joined as Markdown. */
function mergeText(base: string, mine: string, theirs: string): string {
  const { blocks } = mergeBlocks(blocksOf(base), blocksOf(mine), blocksOf(theirs))
  return blocks.length ? `${blocks.join('\n\n')}\n` : ''
}

function docBox(rect: { left: number; top: number; width: number; height: number }) {
  return {
    x: rect.left + window.scrollX,
    y: rect.top + window.scrollY,
    width: rect.width,
    height: rect.height,
  }
}

interface Field {
  kind: 'link' | 'maths'
  top: number
  left: number
  value: string
  /** The formula's place, for maths. */
  pos?: number
  block?: boolean
}

interface Run {
  base: Base | null
  /** The text as last saved or shown, which the next save writes over. */
  saved: string | null
  /** The version shown. */
  version: number | null
  timer: number
  scheduled: boolean
  busy: boolean
  again: boolean
  disposed: boolean
  inFlightText: string | null
  pendingText: string | null
  pendingBase: Base | null
  queuedWrite: { text: string; base: Base } | null
  /** What an earlier frame typed on a version that could not be read, so it is not shown. */
  stranded: DocKept | null
  state: DocSaveState | null
  last: number | null
}

// A frame shows one document, so its editor and what the editor's callbacks reach live here,
// outside React, set by the viewer's effects.
const live: {
  editor: Editor | null
  driven: boolean
  mode: 'view' | 'comment' | 'edit'
  typable: boolean
  base: Base | null
  typed: () => void
  save: () => void
  field: (field: Field | null) => void
} = {
  editor: null,
  driven: false,
  mode: 'view',
  typable: false,
  base: null,
  typed: () => {},
  save: () => {},
  field: () => {},
}

// The editor's text written out, which the editor and each version shown update.
let shown: Written | null = null
const shownChanged = new Set<() => void>()
function writeShown(editor: Editor): void {
  shown = live.base ? written(editor.state.doc, live.base) : null
  for (const notify of shownChanged) notify()
}
const subscribeShown = (notify: () => void): (() => void) => {
  shownChanged.add(notify)
  return () => shownChanged.delete(notify)
}

const ui: CommandUi = {
  link: () => {
    const editor = live.editor
    if (!editor) return
    if (editor.isActive('link')) editor.chain().extendMarkRange('link').run()
    const { from } = editor.state.selection
    const at = editor.view.coordsAtPos(from)
    live.field({
      kind: 'link',
      top: at.bottom + window.scrollY + 6,
      left: at.left + window.scrollX,
      value: String(editor.getAttributes('link').href ?? ''),
    })
  },
  maths: (pos) => {
    const editor = live.editor
    const node = editor?.state.doc.nodeAt(pos)
    if (!editor || !node) return
    const dom = editor.view.nodeDOM(pos) as HTMLElement | null
    const rect = dom?.getBoundingClientRect()
    if (!rect) return
    live.field({
      kind: 'maths',
      top: rect.bottom + window.scrollY + 6,
      left: rect.left + window.scrollX,
      value: String(node.attrs.latex ?? ''),
      pos,
      block: node.type.name === 'blockMath',
    })
  },
  diagram: () => {
    if (live.driven) report({ t: 'pick-diagram' })
  },
}

/** The text the editor started from, which what is shown is written against. */
function setBase(r: Run, editor: Editor, base: Base): void {
  r.base = base
  live.base = base
  writeShown(editor)
}

export function DocumentViewer({ config, view }: { config: ViewerConfig; view: ViewerView }) {
  const { t } = useTranslation('viewers')
  const asks = useRef<(ask: DocAsk) => void>(() => {})
  const state = useDrive((ask) => asks.current(ask))
  const drivenDiagrams = useDiagrams()
  const source = useSource(config, state?.version ?? null, state?.client)
  const sourceRef = useRef(source)
  useEffect(() => {
    sourceRef.current = source
  })
  const loaded = source.loaded
  const docDiagramRefs = useMemo(
    () => (loaded ? uniqueMarkdownDiagramRefs(loaded.text) : []),
    [loaded],
  )
  const hasEmbeddedDiagrams = docDiagramRefs.length > 0
  const [servedDiagrams, setServedDiagrams] = useState<{
    version: number
    snapshots: EmbeddedDiagramSnapshots
  } | null>(null)
  const needsServedDiagrams = !state && hasEmbeddedDiagrams && loaded !== null
  useEffect(() => {
    if (!needsServedDiagrams || !loaded) return
    let active = true
    const url =
      loaded.version === config.version
        ? EMBEDDED_DIAGRAMS_PATH
        : `../${loaded.version}/${EMBEDDED_DIAGRAMS_PATH}`
    void fetch(url)
      .then(async (res): Promise<EmbeddedDiagramSnapshots> => {
        if (res.status === 501) {
          return Object.fromEntries(
            docDiagramRefs.map((ref) => {
              const key = diagramRefKey(ref)
              return [
                key,
                {
                  key,
                  id: ref.id,
                  ...(ref.page ? { pageId: ref.page } : {}),
                  status: 'host_outdated',
                },
              ]
            }),
          )
        }
        return res.ok ? ((await res.json()) as EmbeddedDiagramSnapshots) : {}
      })
      .then((snapshots) => {
        if (!active) return
        const next: EmbeddedDiagramSnapshots = { ...snapshots }
        for (const ref of docDiagramRefs.slice(MAX_EMBEDDED_DIAGRAMS)) {
          const key = diagramRefKey(ref)
          if (next[key]) continue
          next[key] = {
            key,
            id: ref.id,
            ...(ref.page ? { pageId: ref.page } : {}),
            status: 'too_many',
          }
        }
        setServedDiagrams({ version: loaded.version, snapshots: next })
      })
      .catch(() => {
        if (!active) return
        const fallback: EmbeddedDiagramSnapshots = {}
        for (const ref of docDiagramRefs.slice(MAX_EMBEDDED_DIAGRAMS)) {
          const key = diagramRefKey(ref)
          fallback[key] = {
            key,
            id: ref.id,
            ...(ref.page ? { pageId: ref.page } : {}),
            status: 'too_many',
          }
        }
        setServedDiagrams({ version: loaded.version, snapshots: fallback })
      })
    return () => {
      active = false
    }
  }, [needsServedDiagrams, loaded, config.version, docDiagramRefs])
  const servedReady =
    !needsServedDiagrams || (loaded !== null && servedDiagrams?.version === loaded.version)
  const diagramSnapshots = useMemo(
    () => (state ? drivenDiagrams : (servedDiagrams?.snapshots ?? {})),
    [state, drivenDiagrams, servedDiagrams],
  )
  const mode = state?.mode ?? 'view'
  const embed = state?.embed ?? false
  const latest = !!loaded && source.head !== null && loaded.version === source.head
  const typable = !!state && mode === 'edit' && latest && view === 'normal'
  const page = useRef<HTMLElement>(null)
  const run = useRef<Run>({
    base: null,
    saved: null,
    version: null,
    timer: 0,
    scheduled: false,
    busy: false,
    again: false,
    disposed: false,
    inFlightText: null,
    pendingText: null,
    pendingBase: null,
    queuedWrite: null,
    stranded: null,
    state: null,
    last: null,
  })
  const [field, setField] = useState<Field | null>(null)
  // A field open while typing goes when typing does.
  const [typableWas, setTypableWas] = useState(typable)
  if (typableWas !== typable) {
    setTypableWas(typable)
    if (!typable) setField(null)
  }
  // Bumped when the document changes, for what is worked out from it.
  const [tick, setTick] = useState(0)

  const label = useCallback((command: BlockCommand) => t(`document.blocks.${command}`), [t])
  const driven = state !== null
  useEffect(() => {
    live.driven = driven
    live.mode = mode
    live.typable = typable
  }, [driven, mode, typable])
  useEffect(() => {
    live.field = setField
  }, [])
  const extensions = useMemo(
    () => [
      ...documentExtensions({
        heads: Object.fromEntries(
          CALLOUT_KINDS.map((kind) => [
            kind,
            { label: t(`document.callout.${kind}`), icon: iconSpec(CALLOUT_ICONS[kind]) },
          ]),
        ),
        onMaths: (_node, pos) => {
          if (live.typable) ui.maths(pos)
        },
        diagramNodeView,
        imageNodeView: bakedDiagramImageNodeView,
        drawRaw: (source, kind) => {
          // Raw HTML is not shown; any other block the editor cannot write back is drawn as read.
          if (RAW_HIDDEN.has(kind) || !live.editor) return null
          try {
            const schema = live.editor.schema
            const doc = schema.nodeFromJSON({ type: 'doc', content: codec.nodesOf(source) })
            const dom = document.createElement('div')
            dom.append(DOMSerializer.fromSchema(schema).serializeFragment(doc.content))
            hydrateRawMath(dom)
            return dom
          } catch {
            return null
          }
        },
      }),
      Placeholder.configure({
        placeholder: ({ node }) =>
          node.type.name === 'paragraph' ? t('document.placeholder') : '',
      }),
      DocMarks.configure({
        onHeld: () => {
          if (live.driven) report({ t: 'held' })
        },
      }),
      codeHighlight(highlight),
      codeBlockHeads({
        label: t('document.code.copy'),
        copiedLabel: t('document.code.copied'),
        write: copyThroughWindow,
      }),
      pictures(drawDiagram, () => document.documentElement.dataset.theme ?? 'light', {
        openDiagram: {
          label: t('document.diagram.openLarger'),
          editLabel: t('document.diagram.editSource'),
          canClick: () => live.driven && live.mode !== 'comment',
          onOpen: (code) => {
            if (!live.driven) return
            const trimmed = code.trim()
            if (!trimmed || code.length > DOC_DIAGRAM_CHARS) return
            const doc: DocReport = { t: 'diagram', code }
            if (new TextEncoder().encode(JSON.stringify(doc)).length > REPORT_BYTES) return
            report(doc)
          },
        },
        openImage: {
          label: t('document.diagram.openLarger'),
          canSingleClick: () => live.driven && live.mode === 'view',
          canDoubleClick: () => live.driven && live.mode !== 'comment',
          onOpen: (src, alt) => {
            if (!live.driven) return
            const normalized = imagePathOf(src)
            if (!normalized || !isImagePath(normalized)) return
            report({
              t: 'image',
              src: normalized,
              alt: Array.from(alt).slice(0, DOC_TEXT_CHARS).join(''),
            })
          },
        },
      }),
      slashMenu(ui, label),
      Extension.create({
        name: 'kdKeys',
        addKeyboardShortcuts: () => ({
          'Mod-k': () => {
            if (!live.typable) return false
            ui.link()
            return true
          },
        }),
      }),
    ],
    // The editor is made once; its words follow the page's language, which never changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  )

  const editor = useEditor({
    extensions,
    editable: false,
    immediatelyRender: true,
    shouldRerenderOnTransaction: false,
    editorProps: { attributes: { class: 'kd-prose', spellcheck: 'false' } },
    onUpdate: ({ editor, transaction }) => {
      setTick((n) => n + 1)
      writeShown(editor)
      if (!transaction.getMeta(REMOTE)) live.typed()
    },
  })
  useEffect(() => {
    live.editor = editor
  })

  /** `kept` is what did not save, for the window to keep; null once nothing waits. */
  const tell = useCallback(
    (next: DocSaveState, saved: number | null = run.current.last, kept?: DocKept | null) => {
      const { stranded } = run.current
      if (stranded) {
        kept = stranded
        if (next === 'saved') next = 'conflict'
      }
      run.current.state = next
      if (run.current.disposed) return
      sendSave({ state: next, version: saved, undo: !!live.editor?.can().undo() }, kept)
    },
    [],
  )

  const restoreRef = useRef<(retry: boolean) => void>(() => {})
  const saveRef = useRef<
    (options?: { urgent?: boolean; silent?: boolean; retry?: boolean }) => Promise<void>
  >(async () => {})
  const save = useCallback(
    async (
      options: { urgent?: boolean; silent?: boolean; retry?: boolean } = {},
    ): Promise<void> => {
      const r = run.current
      const editor = live.editor
      clearTimeout(r.timer)
      if (!r.base || r.saved === null) {
        if (options.retry) tell('failed')
        return
      }
      if (!options.urgent && slashOpen()) {
        r.scheduled = true
        r.timer = window.setTimeout(() => live.save(), SAVE_AFTER_MS)
        return
      }
      const readNow = (): Written | null => {
        if (editor) return written(editor.state.doc, r.base!)
        if (r.pendingText !== null && r.pendingBase !== null) {
          return { text: r.pendingText, base: r.pendingBase, offsets: [] }
        }
        return null
      }
      if (r.busy) {
        r.again = true
        if (options.urgent) {
          const snap = readNow()
          if (snap && snap.text !== r.saved && snap.text !== r.inFlightText) {
            r.queuedWrite = { text: snap.text, base: snap.base }
          }
          r.scheduled = false
        }
        return
      }
      const now = readNow()
      r.scheduled = false
      if (!now) {
        if (options.retry) tell('failed')
        return
      }
      if (now.text === r.saved) {
        r.pendingText = null
        r.pendingBase = null
        if (options.retry && r.stranded) return restoreRef.current(true)
        if (
          r.state === 'editing' ||
          r.state === 'failed' ||
          r.state === 'conflict' ||
          r.state === 'refused'
        ) {
          tell('saved', r.last, null)
        }
        return
      }
      const src = sourceRef.current
      const keptOf = (text: string, autoSave: boolean) =>
        docKeptOf(r.saved ?? '', text, r.version, autoSave, true) ?? undefined
      if (src.head === null) return tell('failed', undefined, keptOf(now.text, false))
      r.busy = true
      r.inFlightText = now.text
      if (!options.silent) tell('saving')
      let text = now.text
      let base = now.base
      let result = await src.write(src.head, text)
      if (!result.ok && result.code === 'conflict') {
        // Another version came first: if it already holds our exact text (for example an unmount
        // flush racing with reopen), treat it as saved; otherwise merge both sides.
        const theirs = await src.latest()
        if (theirs) {
          if (theirs.text === text) {
            result = { ok: true, version: theirs.version }
          } else {
            const merged = mergeText(r.saved, text, theirs.text)
            result = await src.write(theirs.version, merged)
            if (result.ok) {
              r.saved = merged
              base = editor && !r.disposed ? showText(editor, merged) : base
              text = merged
            }
          }
        }
      }
      r.busy = false
      r.inFlightText = null
      if (!result.ok) {
        r.queuedWrite = null
        tell(
          result.code === 'invalid'
            ? 'refused'
            : result.code === 'conflict'
              ? 'conflict'
              : 'failed',
          undefined,
          // Words typed while it was being written are newer than what it carried.
          keptOf(readNow()?.text ?? now.text, false),
        )
      } else {
        if (editor && !r.disposed) setBase(r, editor, base)
        r.saved = text
        r.version = result.version
        r.last = result.version
        if (r.pendingText === text) {
          r.pendingText = null
          r.pendingBase = null
        }
        tell('saved', result.version, null)
        const typed = r.scheduled && editor && !r.disposed ? readNow() : null
        if (typed && typed.text !== r.saved) tell('editing', r.last, keptOf(typed.text, true))
      }
      const followUp = r.queuedWrite
      if (result.ok && followUp) {
        r.queuedWrite = null
        r.again = false
        if (followUp.text !== r.saved) {
          r.pendingText = followUp.text
          r.pendingBase = followUp.base
          void saveRef.current({ urgent: r.disposed, silent: r.disposed })
        }
      } else if (r.again && !r.disposed) {
        r.again = false
        live.save()
      } else {
        r.again = false
      }
    },
    [tell],
  )
  useEffect(() => {
    saveRef.current = save
  })

  useEffect(() => {
    live.save = () => void save()
    live.typed = () => {
      const r = run.current
      const editor = live.editor
      clearTimeout(r.timer)
      if (!editor || !r.base || r.saved === null) return
      // A change that writes the same Markdown, such as an empty line at the end, waits for none.
      const current = written(editor.state.doc, r.base)
      if (current.text === r.saved) {
        r.scheduled = false
        r.pendingText = null
        r.pendingBase = null
        if (r.state === 'editing') tell('saved', r.last, null)
        return
      }
      r.scheduled = true
      r.pendingText = current.text
      r.pendingBase = current.base
      const kept = docKeptOf(r.saved, current.text, r.version, true, true)
      if (r.state !== 'editing' || kept) tell('editing', r.last, kept ?? undefined)
      r.timer = window.setTimeout(() => void save(), SAVE_AFTER_MS)
    }
  }, [save, tell])

  // Flush any debounced document edits before the iframe unloads or unmounts.
  useEffect(() => {
    const r = run.current
    r.disposed = false
    const flushUrgent = () => {
      if (r.scheduled || r.state === 'editing') void save({ urgent: true, silent: true })
    }
    window.addEventListener('pagehide', flushUrgent)
    return () => {
      window.removeEventListener('pagehide', flushUrgent)
      flushUrgent()
      clearTimeout(r.timer)
      r.disposed = true
    }
  }, [save])

  const pendingRevealRef = useRef<{ key: string; pos: number; until: number } | null>(null)
  const revealDiagramAt = useCallback((editor: Editor, pos: number) => {
    requestAnimationFrame(() => {
      const dom = editor.view.nodeDOM(pos)
      const card =
        dom instanceof HTMLElement ? (dom.querySelector<HTMLElement>('.kd-embed-dg') ?? dom) : null
      if (!card) return
      const rect = card.getBoundingClientRect()
      if (rect.height <= 0) return
      if (live.driven) {
        report({ t: 'reveal', box: docBox(rect) })
      } else {
        card.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      }
    })
  }, [])

  // Once a newly inserted diagram transitions from loading to ready, reveal its final height.
  useEffect(() => {
    const pending = pendingRevealRef.current
    if (!pending) return
    if (Date.now() > pending.until) {
      pendingRevealRef.current = null
      return
    }
    const snap = diagramSnapshots[pending.key]
    const ed = live.editor
    if (snap && snap.status !== 'loading' && ed) {
      revealDiagramAt(ed, pending.pos)
      pendingRevealRef.current = null
    }
  }, [diagramSnapshots, revealDiagramAt])

  useEffect(() => {
    asks.current = (ask) => {
      const editor = live.editor
      if (ask === 'retry') return void save({ urgent: true, retry: true })
      if (!editor) return
      if (!live.typable) return
      if (typeof ask === 'object') {
        if (ask.op === 'insert-diagram') {
          const insertedPos = insertDiagramAtSelection(editor, ask)
          if (insertedPos !== null) {
            const key = diagramRefKey({ id: ask.id, ...(ask.page ? { page: ask.page } : {}) })
            pendingRevealRef.current = { key, pos: insertedPos, until: Date.now() + 2500 }
            revealDiagramAt(editor, insertedPos)
          }
        }
        return
      }
      if (ask === 'undo') editor.chain().focus().undo().run()
      else if (ask === 'redo') editor.chain().focus().redo().run()
      else runCommand(editor, ask, ui)
    }
  }, [save, revealDiagramAt])

  // The version shown: the first as it loads, then each one the window asks for or an agent
  // writes, changing only the blocks that differ, merged with what was typed and not saved yet.
  const placed = useRef(false)
  useEffect(() => {
    if (!editor || !loaded) return
    const r = run.current
    if (r.base && r.version === loaded.version) return
    if (r.base && loaded.text === r.saved) {
      r.version = loaded.version
      return
    }
    if (!r.base || r.saved === null) {
      setBase(r, editor, showText(editor, loaded.text))
      r.saved = loaded.text
      r.version = loaded.version
      return
    }
    const mine = written(editor.state.doc, r.base).text
    if (mine === r.saved) {
      setBase(r, editor, showText(editor, loaded.text))
      r.saved = loaded.text
      r.version = loaded.version
      return
    }
    const merged = mergeText(r.saved, mine, loaded.text)
    setBase(r, editor, showText(editor, merged))
    r.saved = loaded.text
    r.version = loaded.version
    void save()
  }, [editor, loaded, save])

  // A thumbnail of one section is ready once it is brought to the top.
  const [thumbSection] = useState(() => (view === 'thumbnail' ? readSection() : null))
  useLayoutEffect(() => {
    if (loaded && servedReady && view !== 'print' && !thumbSection) void markReady()
  }, [loaded, servedReady, view, thumbSection])

  // A print waits for its fonts, pictures and diagrams.
  useEffect(() => {
    if (view !== 'print' || !loaded || !servedReady) return
    let done = false
    const check = () => {
      if (done || drawing > 0) return
      done = true
      requestAnimationFrame(() => void markReady())
    }
    drawn.add(check)
    const timer = setTimeout(check, 50)
    return () => {
      drawn.delete(check)
      clearTimeout(timer)
    }
  }, [view, loaded, servedReady])

  // The window's theme and the sheet it lays the document out on.
  const theme = state?.theme
  useLayoutEffect(() => {
    if (!theme) return
    document.documentElement.dataset.theme = theme
    if (editor) redrawPictures(editor.view)
  }, [theme, editor])
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute('data-embed', embed)
  }, [embed])
  useEffect(() => {
    if (!embed) return
    // Embedded sheets are scrolled by the host window; keep the frame's own viewport pinned at 0,0
    // in case drag-selection tries to scroll it internally.
    const pin = () => {
      if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0)
    }
    pin()
    window.addEventListener('scroll', pin, { passive: true })
    return () => window.removeEventListener('scroll', pin)
  }, [embed])
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute('data-print', view === 'print')
  }, [view])

  // Typing is on in Edit on the latest version; leaving it saves what waits.
  useEffect(() => {
    if (!editor) return
    if (editor.isEditable !== typable) {
      editor.setEditable(typable)
      redrawPictures(editor.view)
    }
    if (!typable && (run.current.scheduled || run.current.state === 'editing')) {
      void save({ urgent: true })
    }
  }, [editor, typable, save])

  // Opened in Edit, the caret waits at the end of the first paragraph.
  useEffect(() => {
    if (!editor || !typable || placed.current || !run.current.base) return
    placed.current = true
    let at = -1
    editor.state.doc.forEach((node, offset) => {
      if (at < 0 && node.type.name === 'paragraph' && node.content.size > 0) {
        at = offset + node.nodeSize - 1
      }
    })
    if (at >= 0) editor.commands.setTextSelection(at)
    editor.view.focus()
  }, [editor, typable, tick, loaded])

  // What an earlier frame typed and could not confirm saved: verify or restore once loaded.
  const keptAsked = state?.kept ?? null
  const restoredKey = useRef<string | null>(null)
  useEffect(() => {
    const r = run.current
    if (!keptAsked || !editor || !r.base || r.saved === null || r.version === null) return
    if (r.scheduled || r.busy) return
    const key = `${keptAsked.version ?? 0}:${keptAsked.hash ?? ''}:${keptAsked.at}:${keptAsked.was.length}:${keptAsked.now.length}:${keptAsked.autoSave ? '1' : '0'}`
    if (restoredKey.current === key) return
    const resolved = applyDocKept({ version: r.version, text: r.saved }, keptAsked)
    if (resolved.kind === 'already-saved') {
      restoredKey.current = key
      tell('saved', r.version, null)
      return
    }
    if (!latest) return
    if (!keptAsked.autoSave && !typable) return
    restoredKey.current = key
    if (resolved.kind === 'conflict') {
      r.stranded = { ...keptAsked, autoSave: false }
      tell('conflict')
      restoreRef.current(false)
      return
    }
    showText(editor, resolved.text)
    if (keptAsked.autoSave) {
      void save({ urgent: true })
    } else {
      tell('failed', undefined, { ...keptAsked, autoSave: false })
    }
  }, [keptAsked, editor, latest, typable, save, tell, tick])

  // An edit made on a version before the one shown is merged into it, as one typed here would be,
  // once that version is read; until then the window keeps it.
  useEffect(() => {
    restoreRef.current = (retry) => {
      const r = run.current
      const kept = r.stranded
      if (!kept) return
      const waits = (): boolean => r.stranded === kept && !r.busy && !r.scheduled
      void (async () => {
        const { textOf } = sourceRef.current
        const from = kept.version
        const base = from === undefined ? null : await textOf(from)
        const mine = base === null ? null : applyDocKept({ version: from!, text: base }, kept)
        const last = Math.min(r.version ?? 0, (from ?? 0) + LANDED_VERSIONS)
        let landed = false
        for (let v = (from ?? last) + 1; mine?.kind === 'patched' && v <= last && !landed; v++) {
          landed = (await textOf(v)) === mine.text
        }
        const editor = live.editor
        if (!editor || r.disposed || r.saved === null || !waits()) return
        if (base === null || mine?.kind !== 'patched') {
          if (retry) tell('conflict')
          return
        }
        r.stranded = null
        const text = landed ? r.saved : mergeText(base, mine.text, r.saved)
        if (text === r.saved) return tell('saved', r.version, null)
        setBase(r, editor, showText(editor, text))
        if (retry) return void save({ urgent: true })
        tell('failed', undefined, docKeptOf(r.saved, text, r.version, false, true) ?? undefined)
      })()
    }
  }, [save, tell])

  // The text and where each node starts in it, for the window's marks and places.
  const now = useSyncExternalStore(subscribeShown, () => shown)
  const sections = useMemo(() => (now ? documentSections(now.text) : []), [now])
  const blocks = useMemo(() => (now ? documentBlocks(now.text) : []), [now])

  useEffect(() => {
    if (!thumbSection || !loaded || !servedReady || !editor || !now) return
    let live = true
    void settled().then(() => {
      if (!live) return
      const section = sections.find((s) => s.slug === thumbSection)
      const index = section ? now.offsets.indexOf(section.from) : -1
      const dom = index >= 0 ? editor.view.nodeDOM(posOf(editor.state.doc, index)) : null
      if (dom instanceof HTMLElement) {
        dom.scrollIntoView({ block: 'start' })
        document.body.scrollBy(0, -THUMB_ROOM)
      }
      void markReady()
    })
    return () => {
      live = false
    }
  }, [thumbSection, loaded, servedReady, editor, now, sections])

  // What the shown version changed, and its earlier words while Changes is on.
  const version = loaded?.version ?? config.version
  const asked = state?.marks && state.marks.from < version ? state.marks : null
  const showChanges = !!asked && !!state?.changes && !typable
  const [earlier, setEarlier] = useState<{ version: number; text: string } | null>(null)
  useEffect(() => {
    if (!showChanges || !asked || earlier?.version === asked.from) return
    let live = true
    void source.textOf(asked.from).then((old) => {
      if (live && old !== null) setEarlier({ version: asked.from, text: old })
    })
    return () => {
      live = false
    }
  }, [showChanges, asked, earlier?.version, source])
  const oldText = earlier && asked && earlier.version === asked.from ? earlier.text : null

  const marks = useMemo<Marks>(() => {
    if (!state || !now) return NO_MARKS
    const { offsets, text } = now
    const at = (offset: number | null | undefined) =>
      offset === null || offset === undefined ? null : indexAt(offsets, offset)
    const changed = new Map<number, 'added' | 'changed'>()
    const before = new Map<number, { was: string; now: string; level: number | null }>()
    const removed: { index: number; words: string | null }[] = []
    for (const passage of asked?.passages ?? []) {
      if (passage.change === 'removed') {
        const index = offsets.findIndex((o) => o >= passage.from)
        const words =
          showChanges && oldText !== null && passage.before
            ? plainWords(oldText.slice(passage.before.from, passage.before.to))
            : null
        removed.push({ index: index < 0 ? offsets.length : index, words })
        continue
      }
      const index = at(passage.from)
      if (index === null || index < 0) continue
      changed.set(index, passage.change)
      if (showChanges && passage.change === 'changed' && passage.before && oldText !== null) {
        const kind = blocks.find((b) => b.from === passage.from)?.kind ?? ''
        const level = /Heading(\d)$/.exec(kind)
        before.set(index, {
          was: plainWords(oldText.slice(passage.before.from, passage.before.to)),
          now: plainWords(text.slice(passage.from, passage.to)),
          level: level ? Number(level[1]) : null,
        })
      }
    }
    const tags = new Map<number, string>()
    const changedSlugs = new Set((asked?.passages ?? []).map((p) => p.section))
    for (const section of sections) {
      if (section.slug === null || !changedSlugs.has(section.slug)) continue
      const index = offsets.indexOf(section.from)
      if (index >= 0) tags.set(index, `v${asked?.sections?.[section.slug] ?? version}`)
    }
    let held: Marks['held'] = null
    const writing = state.writing ?? null
    if (writing && latest) {
      const given = writing.cursor ?? null
      const cursor: AgentCursor | null = given
        ? {
            mark: (into) => drawMark(given.agent, into),
            name: given.name,
            text: given.text,
            replacing: given.replacing,
            live: given.live,
          }
        : null
      const agentId = writing.agent ?? given?.agent ?? null
      const mark = agentId ? (into: HTMLElement) => drawMark(agentId, into) : null
      if (writing.section === null) {
        held = { from: 0, to: offsets.length, tag: writing.tag, mark, cursor }
      } else {
        const section = sections.find((s) => s.slug === writing.section)
        if (section) {
          const from = indexAt(offsets, section.from)
          let to = offsets.findIndex((o) => o >= section.to)
          if (to < 0) to = offsets.length
          if (from >= 0) held = { from, to, tag: writing.tag, mark, cursor }
        }
      }
    }
    const room = state.room ? at(state.room.at) : null
    return {
      changed,
      tags,
      removed,
      before,
      step: at(state.step),
      focus: at(state.focus),
      quote: state.quote ?? null,
      quoteRange: state.quoteRange,
      held,
      room:
        room !== null && room >= 0 && state.room
          ? { index: room, height: state.room.height }
          : null,
      byline: state.byline?.length ? state.byline : null,
    }
  }, [state, now, asked, showChanges, oldText, blocks, sections, version, latest])
  useEffect(() => {
    if (editor) setMarks(editor.view, marks)
  }, [editor, marks])

  // The layout the window lays its pins, outline and scroll on.
  const lastLayout = useRef('')
  const measure = useCallback(() => {
    const doc = editor?.state.doc
    if (!state || !editor || !doc || !page.current || !now) return
    const placeOf = (index: number) => {
      const dom = index >= 0 ? (editor.view.nodeDOM(posOf(doc, index)) as HTMLElement | null) : null
      if (!dom || !(dom instanceof HTMLElement)) return null
      const rect = dom.getBoundingClientRect()
      return { y: rect.top + window.scrollY, height: rect.height }
    }
    const headings: DocHeading[] = []
    for (const section of sections) {
      if (section.slug === null || section.heading === null) continue
      const place = placeOf(now.offsets.indexOf(section.from))
      if (!place) continue
      headings.push({
        at: section.from,
        level: section.level,
        slug: section.slug,
        text: section.heading,
        y: place.y,
      })
      if (headings.length === DOC_HEADINGS) break
    }
    const places: DocPlace[] = []
    for (const at of state.track.slice(0, DOC_PLACES)) {
      const place = placeOf(indexAt(now.offsets, at))
      if (place) places.push({ at, ...place })
    }
    const height = Math.ceil(page.current.getBoundingClientRect().height)
    const caret = page.current.querySelector('.kd-agent-caret')?.getBoundingClientRect()
    const layout: DocReport = {
      t: 'layout',
      version,
      height,
      headings,
      places,
      ...(caret ? { agent: { y: caret.top + window.scrollY, height: caret.height } } : {}),
    }
    let json = JSON.stringify(layout)
    // A long document's last headings go first, then its last places, to fit one message.
    while (
      new TextEncoder().encode(json).length > REPORT_BYTES &&
      (headings.length || places.length)
    ) {
      if (headings.length) headings.splice(Math.floor(headings.length * 0.9))
      else places.splice(Math.floor(places.length * 0.9))
      json = JSON.stringify(layout)
    }
    if (json === lastLayout.current) return
    lastLayout.current = json
    report(layout)
  }, [state, editor, now, sections, version])
  const frame = useRef(0)
  const schedule = useCallback(() => {
    cancelAnimationFrame(frame.current)
    frame.current = requestAnimationFrame(measure)
  }, [measure])
  useLayoutEffect(() => {
    schedule()
  })
  useEffect(() => {
    const el = page.current
    if (!el) return
    const observer = new ResizeObserver(schedule)
    observer.observe(el)
    // Pictures change the height as they load.
    el.addEventListener('load', schedule, true)
    return () => {
      observer.disconnect()
      el.removeEventListener('load', schedule, true)
    }
  }, [schedule])

  /** The block at the top-level node `index`: where it starts, its element and its first words. */
  const blockAt = useCallback(
    (index: number) => {
      const offset = now?.offsets[index]
      const block = offset === undefined ? undefined : blocks.find((b) => b.from === offset)
      if (!now || !block) return null
      const source = now.text.slice(block.from, block.to)
      return { at: block.from, tag: blockTag(block.kind, source), text: blockWords(source) }
    },
    [now, blocks],
  )
  const topIndex = (editor: Editor, pos: number) =>
    editor.state.doc.resolve(Math.min(pos, editor.state.doc.content.size)).index(0)

  // Where the caret is, for the window's tools, and the words selected, for its bar.
  const lastFormat = useRef('')
  const selected = useRef(false)
  const readSelection = useCallback(() => {
    if (!state || !editor) return
    const { $from, from, to, empty } = editor.state.selection
    const block = blockAt($from.index(0))
    if (typable) {
      let caretBox: ReturnType<typeof docBox> | null = null
      // Report caret coordinates only for a collapsed caret; non-empty drag selections must not
      // trigger host caret-following scroll jumps, and hidden nodes can throw or yield a 0x0 box.
      if (empty && block) {
        try {
          const coords = editor.view.coordsAtPos(editor.state.selection.head)
          if (coords.bottom > coords.top || coords.left > 0 || coords.top > 0) {
            caretBox = docBox({
              left: coords.left,
              top: coords.top,
              width: 1,
              height: Math.max(1, coords.bottom - coords.top),
            })
          }
        } catch {
          caretBox = null
        }
      }
      const format: DocReport = {
        t: 'format',
        block: caretBlock(editor),
        marks: caretMarks(editor),
        table: editor.isActive('table'),
        undo: editor.can().undo(),
        redo: editor.can().redo(),
        caret: block && caretBox ? { ...block, box: caretBox } : null,
      }
      const json = JSON.stringify(format)
      if (json !== lastFormat.current) {
        lastFormat.current = json
        report(format)
      }
    }
    const quote = empty
      ? ''
      : editor.state.doc.textBetween(from, to, ' ').replace(/\s+/g, ' ').trim()
    const range = window.getSelection()?.rangeCount ? window.getSelection()!.getRangeAt(0) : null
    const rawRect = range ? range.getBoundingClientRect() : null
    const rect =
      rawRect && (rawRect.width > 0 || rawRect.height > 0)
        ? rawRect
        : ((range
            ? Array.from(range.getClientRects()).find((r) => r.width > 0 || r.height > 0)
            : null) ?? null)
    if (!quote || !rect || !block) {
      if (selected.current) report({ t: 'select', at: null })
      selected.current = false
      return
    }
    selected.current = true
    const start = $from.depth && to <= $from.end(1) ? $from.start(1) : null
    report({
      t: 'select',
      ...block,
      quote: Array.from(quote).slice(0, DOC_QUOTE_CHARS).join(''),
      quoteRange:
        start === null
          ? undefined
          : { from: from - start, to: to - start, hash: hashDocumentText(quote) },
      box: docBox(rect),
      ...(pointerDown.current ? {} : { final: true }),
    })
  }, [state, editor, typable, blockAt])
  const pointerDown = useRef(false)
  const readRef = useRef(readSelection)
  useEffect(() => {
    readRef.current = readSelection
  })
  useEffect(() => {
    if (!editor) return
    let frame = 0
    const later = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => readRef.current())
    }
    const onDown = () => {
      pointerDown.current = true
    }
    const onUp = () => {
      pointerDown.current = false
      later()
    }
    // Only what moves the words or the caret is read again: the window's marks change neither.
    const changed = ({ transaction }: { transaction: Transaction }) => {
      if (transaction.docChanged || transaction.selectionSet) later()
    }
    editor.on('transaction', changed)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('mouseup', onUp)
    document.addEventListener('dblclick', onUp)
    const detachFollow = attachFollowTracker(
      () => report({ t: 'moved' }),
      () => true,
    )
    return () => {
      cancelAnimationFrame(frame)
      detachFollow()
      editor.off('transaction', changed)
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('mouseup', onUp)
      document.removeEventListener('dblclick', onUp)
    }
  }, [editor])

  const diagramCtx = useMemo<DocDiagramCtx>(
    () => ({ snapshots: diagramSnapshots, mode: state ? mode : 'view', driven }),
    [diagramSnapshots, state, mode, driven],
  )

  if (source.failed) {
    return (
      <Empty className="h-full">
        <EmptyHeader>
          <EmptyDescription>{t('load.failed')}</EmptyDescription>
        </EmptyHeader>
      </Empty>
    )
  }

  // Open internal `kettu://artifact/...` links in the host viewer, and pick blocks in Comment mode.
  const onClick = (event: React.MouseEvent): void => {
    if (!state || !editor) return
    const target = event.target as Element
    const domSelection = window.getSelection()
    const hasSelection =
      !!domSelection && !domSelection.isCollapsed && domSelection.toString().trim() !== ''
    const anchor = target.closest('a[href]')
    if (anchor) {
      const href = anchor.getAttribute('href') ?? ''
      if (parseArtifactLink(href) !== null) {
        event.preventDefault()
        if (
          mode !== 'comment' &&
          event.button === 0 &&
          !event.shiftKey &&
          !event.altKey &&
          !hasSelection
        ) {
          report({ t: 'open-artifact', href })
          return
        }
      }
    }
    if (mode !== 'comment') return
    // A code block's copy button and diagram actions handle their own clicks; they do not pick the block.
    if (target.closest('.kd-code-copy, .kd-diagram-btn, .kd-embed-dg__btn, .kd-embed-dg__action')) {
      return
    }
    // A double-click or drag selection opens a quote comment via `select` rather than picking the whole block.
    if (hasSelection) return
    if (anchor) event.preventDefault()
    let index: number
    try {
      index = topIndex(editor, editor.view.posAtDOM(target, 0))
    } catch {
      return
    }
    const block = blockAt(index)
    const dom = editor.view.nodeDOM(posOf(editor.state.doc, index))
    if (!block || !(dom instanceof HTMLElement)) return
    report({ t: 'pick', ...block, box: docBox(dom.getBoundingClientRect()) })
  }

  return (
    <DocDiagramsContext.Provider value={diagramCtx}>
      <main
        ref={page}
        className={cn('kd-page', view === 'thumbnail' && 'document-thumbnail')}
        data-driven={state ? '' : undefined}
      >
        <article
          className="kd-doc"
          data-mode={state ? mode : 'view'}
          data-compact={state?.compact || undefined}
          data-changes={showChanges || undefined}
          data-still={state?.still || undefined}
          aria-busy={!loaded}
          style={
            {
              '--doc-scale': (state?.size ?? 100) / 100,
              ...(state && { '--doc-pad': `${state.pad}px` }),
            } as React.CSSProperties
          }
          onClick={onClick}
        >
          {!loaded && (
            <div className="flex flex-col gap-3">
              <Skeleton className="h-8 w-2/3" />
              <Skeleton className="h-4 w-full" />
              <Skeleton className="h-4 w-5/6" />
            </div>
          )}
          <EditorContent editor={editor} hidden={!loaded} />
        </article>
        {typable && <SlashMenu label={label} />}
        {typable && editor && <TableBar editor={editor} />}
        {field && editor && (
          <FieldPop
            field={field}
            onClose={() => {
              setField(null)
              editor.view.focus()
            }}
            onApply={(value) => {
              const chain = editor.chain().focus()
              if (field.kind === 'maths' && field.pos !== undefined) {
                if (field.block)
                  chain.updateBlockMath({ pos: field.pos, latex: value || 'x' }).run()
                else chain.updateInlineMath({ pos: field.pos, latex: value || 'x' }).run()
              } else if (!value) chain.extendMarkRange('link').unsetLink().run()
              else if (editor.state.selection.empty && !editor.isActive('link')) {
                chain
                  .insertContent({
                    type: 'text',
                    text: value,
                    marks: [{ type: 'link', attrs: { href: value } }],
                  })
                  .run()
              } else chain.extendMarkRange('link').setLink({ href: value }).run()
              setField(null)
            }}
          />
        )}
      </main>
    </DocDiagramsContext.Provider>
  )
}

/** The small field under a link or a formula, to type its address or its LaTeX. */
function FieldPop({
  field,
  onApply,
  onClose,
}: {
  field: Field
  onApply: (value: string) => void
  onClose: () => void
}) {
  const { t } = useTranslation('viewers')
  const [value, setValue] = useState(field.value)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    input.current?.focus()
    input.current?.select()
  }, [])
  const width = 320
  const left = Math.max(8, Math.min(field.left, document.documentElement.clientWidth - width - 8))
  return (
    <form
      className="kd-pop kd-field"
      style={{ top: field.top, left, width }}
      onSubmit={(event) => {
        event.preventDefault()
        onApply(value.trim())
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          onClose()
        }
      }}
    >
      <input
        ref={input}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onBlur={(event) => {
          if (!event.currentTarget.form?.contains(event.relatedTarget as Node | null)) onClose()
        }}
        aria-label={t(field.kind === 'link' ? 'document.link.label' : 'document.maths.label')}
        placeholder={t(
          field.kind === 'link' ? 'document.link.placeholder' : 'document.maths.placeholder',
        )}
        spellCheck={false}
        className={cn('kd-field__input', field.kind === 'maths' && 'kd-field__input--mono')}
      />
      <button type="submit" className="kd-field__go">
        {t('document.field.apply')}
      </button>
      {field.kind === 'link' && field.value && (
        <button type="button" className="kd-field__go" onClick={() => onApply('')}>
          {t('document.link.remove')}
        </button>
      )}
    </form>
  )
}
