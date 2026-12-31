// The Files pane's editor, CodeMirror 6, in a chunk of its own that loads with the first file.

import { use, useEffect, useEffectEvent, useRef, useState } from 'react'
import { BoundedMap } from '@renderer/lib/bounded-map'
import { indentWithTab } from '@codemirror/commands'
import { LanguageDescription, LanguageSupport, LRLanguage } from '@codemirror/language'
import { languages } from '@codemirror/language-data'
import { search } from '@codemirror/search'
import {
  Annotation,
  Compartment,
  EditorState,
  RangeSet,
  StateEffect,
  StateField,
  Text,
  Transaction,
  type Extension,
} from '@codemirror/state'
import {
  Decoration,
  GutterMarker,
  gutter,
  gutterLineClass,
  keymap,
  ViewPlugin,
} from '@codemirror/view'
import { styleTags, tags } from '@lezer/highlight'
import { basicSetup, EditorView } from 'codemirror'
import {
  customExtensionsForLanguage,
  fileNameFromPath,
  fileNameWithLowercaseExtension,
} from '@shared/code-language'
import { resolveCodeEditorLineAtClientY, type FileContent } from '@shared/files'
import type { MarkdownModeAnchor } from '@shared/markdown-scroll-anchor'
import { useCodeThemes } from '@renderer/features/session/markdown/code-themes'
import { useDark } from '@renderer/hooks/use-dark'
import { i18n } from '@renderer/lib/i18n'
import type { FileReviewItem } from '@renderer/stores/file-reviews'
import { getBuffer, putBuffer, setDirty, type Buffer, type OpenFile } from '@renderer/stores/files'
import { editorTheme, resolvedEditorTheme } from './code-theme'
import { mountCodeEditorView, reconfigureEditorThemeIfNeeded } from './code-editor-init'
import {
  createLineBreaksExtension,
  createReloadSpec,
  editorLineBreaks,
  isEditorStateDirty,
  serializeEditorState,
} from './code-editor-line-breaks'
import { noteRange } from './code-note-mark'
import { splitEditorText, type LineBreak } from './editor-text'

type TextContent = Extract<FileContent, { kind: 'text' }>

export interface GutterSelectionAnchor {
  left: number
  top: number
  right: number
  bottom: number
}

/**
 * YAML colored as code blocks color it. Its parser marks keys as property definitions and plain
 * values as content, which code themes leave in the plain ink, while Shiki's grammar, which code
 * blocks use, makes them tags and strings.
 */
function yamlAsCodeBlocks(support: LanguageSupport): LanguageSupport {
  if (!(support.language instanceof LRLanguage)) return support
  const language = support.language.configure({
    props: [
      styleTags({
        'Key/Literal Key/QuotedLiteral': tags.tagName,
        'Literal BlockLiteralContent': tags.string,
      }),
    ],
  })
  return new LanguageSupport(language, support.support)
}

const LANGUAGES = languages.map((description) => {
  if (description.name === 'YAML') {
    return LanguageDescription.of({
      name: description.name,
      alias: description.alias,
      extensions: description.extensions,
      ...(description.filename ? { filename: description.filename } : {}),
      load: () => description.load().then(yamlAsCodeBlocks),
    })
  }
  const extraExtensions = customExtensionsForLanguage(description.name)
  if (extraExtensions.length === 0) return description
  return LanguageDescription.of({
    name: description.name,
    alias: [...description.alias, ...extraExtensions],
    extensions: [...description.extensions, ...extraExtensions],
    ...(description.filename ? { filename: description.filename } : {}),
    load: () => description.load(),
  })
})

function matchEditorLanguage(filePath: string): LanguageDescription | null {
  const fileName = fileNameFromPath(filePath)
  const exact = LanguageDescription.matchFilename(LANGUAGES, fileName)
  if (exact) return exact
  const loweredExt = fileNameWithLowercaseExtension(filePath)
  return loweredExt !== fileName ? LanguageDescription.matchFilename(LANGUAGES, loweredExt) : null
}

// The search panel's rules match CodeMirror's own `.cm-panel.cm-search` so they win over it.
const chrome = EditorView.theme({
  '&': { height: '100%', fontSize: 'var(--code-size)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: 'var(--font-mono)',
    fontVariantLigatures: 'var(--code-ligatures)',
    lineHeight: 'var(--code-line-height)',
    overscrollBehavior: 'contain',
  },
  '.cm-content': { padding: '8px 0' },
  '.cm-line': { paddingLeft: '0' },
  '.cm-lineNumbers .cm-gutterElement': {
    position: 'relative',
    padding: '0 6px 0 18px',
    minWidth: '38px',
    cursor: 'pointer',
    userSelect: 'none',
  },
  '.cm-lineNumbers .cm-gutterElement:hover': {
    color: 'var(--text-primary)',
  },
  '.cm-lineNumbers .cm-gutterElement:hover::before': {
    content: '"+"',
    position: 'absolute',
    left: '4px',
    top: '50%',
    transform: 'translateY(-50%)',
    width: '12px',
    height: '12px',
    display: 'inline-grid',
    placeItems: 'center',
    borderRadius: '3px',
    backgroundColor: 'var(--comment-num)',
    color: 'var(--control-on)',
    fontSize: '10px',
    fontWeight: '600',
    lineHeight: '1',
  },
  '&.cm-focused .cm-activeLineGutter': { color: 'var(--foreground)' },
  '.cm-foldGutter .cm-gutterElement': { width: '12px', color: 'var(--muted-foreground)' },
  '.cm-review-gutter': { width: '18px' },
  '.cm-review-gutter .cm-gutterElement': {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: '0',
  },
  // An image, so the mark shows over the active line's background: the cursor sits on it.
  '.cm-marked-line': {
    backgroundImage: 'linear-gradient(var(--marked-line), var(--marked-line))',
  },
  // Keeps the anchored passage visible while focus moves into the selection note popover.
  '.cm-note-anchor': {
    backgroundColor: 'var(--comment-mark)',
    borderRadius: '2px',
  },
  '.cm-gutterElement.cm-marked-line': { color: 'var(--text-secondary)' },
  '.cm-review-line': {
    backgroundImage: 'linear-gradient(var(--comment-mark), var(--comment-mark))',
  },
  '.cm-review-line-hover, .cm-review-draft': {
    backgroundImage: 'linear-gradient(var(--comment-mark-hover), var(--comment-mark-hover))',
  },
  '.cm-gutterElement.cm-review-draft': {
    color: 'var(--control-on)',
    fontWeight: '600',
  },
  '.cm-panels': {
    backgroundColor: 'var(--background)',
    color: 'var(--foreground)',
    zIndex: 10,
    width: '100%',
    maxWidth: '100%',
    minWidth: 0,
    overflowX: 'hidden',
    containerType: 'inline-size',
    containerName: 'cm-search-panel',
  },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--border-soft)' },
  '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--border-soft)' },
  '.cm-panel.cm-search': {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '6px',
    width: '100%',
    maxWidth: '100%',
    minWidth: 0,
    boxSizing: 'border-box',
    padding: '6px 8px 6px 12px',
    fontFamily: 'var(--font-sans)',
    fontSize: 'calc(12px * var(--ui-scale))',
  },
  '.cm-panel.cm-search input, .cm-panel.cm-search button, .cm-panel.cm-search label': {
    margin: 0,
    maxWidth: '100%',
  },
  '.cm-panel.cm-search br': { flexBasis: '100%', height: 0 },
  '.cm-panel.cm-search .cm-textfield': { flex: '1 1 110px', minWidth: 0, width: '0' },
  '.cm-panel.cm-search input[type=checkbox]': { margin: 0, accentColor: 'var(--primary)' },
  '.cm-panel.cm-search label': {
    fontSize: 'calc(12px * var(--ui-scale))',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    color: 'var(--muted-foreground)',
  },
  '.cm-textfield': {
    height: 'calc(24px * var(--ui-scale))',
    margin: 0,
    padding: '0 8px',
    border: '1px solid var(--border)',
    borderRadius: 'calc(var(--radius) * 0.8)',
    backgroundColor: 'transparent',
    color: 'var(--foreground)',
    fontSize: 'calc(12px * var(--ui-scale))',
  },
  '.cm-textfield:focus': { outline: 'none', borderColor: 'var(--focus)' },
  '.cm-button': {
    height: 'calc(24px * var(--ui-scale))',
    margin: 0,
    padding: '0 8px',
    border: '1px solid var(--border)',
    borderRadius: 'calc(var(--radius) * 0.8)',
    backgroundImage: 'none',
    backgroundColor: 'transparent',
    color: 'var(--foreground)',
    fontSize: 'calc(12px * var(--ui-scale))',
  },
  '.cm-button:hover': { backgroundColor: 'var(--accent)' },
  '.cm-button:active': { backgroundImage: 'none', backgroundColor: 'var(--pressed)' },
  '.cm-panel.cm-search [name=close]': {
    position: 'static',
    order: -1,
    marginLeft: 'auto',
    padding: '0 4px',
    color: 'var(--muted-foreground)',
    fontSize: 'calc(16px * var(--ui-scale))',
    lineHeight: 'calc(24px * var(--ui-scale))',
  },
  '.cm-tooltip': {
    border: 'none',
    borderRadius: 'var(--radius)',
    backgroundColor: 'var(--popover)',
    color: 'var(--popover-foreground)',
    boxShadow: 'var(--menu-ring), var(--elevation-md)',
    overflow: 'hidden',
  },
  '.cm-tooltip-autocomplete > ul': { fontFamily: 'var(--font-mono)', fontSize: 'var(--code-size)' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
    backgroundColor: 'var(--accent)',
    color: 'var(--accent-foreground)',
  },
})

/** CodeMirror's own words, in the interface's language; `$` stands for a number. */
function phrases(): Record<string, string> {
  const t = i18n.getFixedT(null, 'files')
  return {
    Find: t('editor.find'),
    Replace: t('editor.replace'),
    next: t('editor.next'),
    previous: t('editor.previous'),
    all: t('editor.all'),
    'match case': t('editor.matchCase'),
    regexp: t('editor.regexp'),
    'by word': t('editor.byWord'),
    replace: t('editor.replaceOne'),
    'replace all': t('editor.replaceAll'),
    close: t('editor.close'),
    'current match': t('editor.currentMatch'),
    'on line': t('editor.onLine'),
    'replaced $ matches': t('editor.replacedMatches'),
    'replaced match on line $': t('editor.replacedMatchOnLine'),
    'Go to line': t('editor.goToLine'),
    go: t('editor.go'),
    'Fold line': t('editor.foldLine'),
    'Unfold line': t('editor.unfoldLine'),
    'Folded lines': t('editor.foldedLines'),
    'Unfolded lines': t('editor.unfoldedLines'),
    to: t('editor.to'),
    'folded code': t('editor.foldedCode'),
    unfold: t('editor.unfold'),
    'Control character': t('editor.controlCharacter'),
    Completions: t('editor.completions'),
  }
}

const theme = new Compartment()
const language = new Compartment()
const readOnly = new Compartment()

/** A reload from disk: not an edit, and not something to undo. */
const fromDisk = Annotation.define<boolean>()

class MarkedGutter extends GutterMarker {
  override elementClass = 'cm-marked-line'
}
const markedGutter = new MarkedGutter()

class DraftGutter extends GutterMarker {
  override elementClass = 'cm-review-draft'
}
const draftGutter = new DraftGutter()

class ReviewPinMarker extends GutterMarker {
  constructor(
    readonly number: number,
    readonly hovered: boolean,
  ) {
    super()
  }
  override eq(other: ReviewPinMarker): boolean {
    return this.number === other.number && this.hovered === other.hovered
  }
  override toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'kp-gutter-pin'
    if (this.hovered) span.dataset.hovered = ''
    span.textContent = String(this.number)
    return span
  }
}

interface ReviewVisualState {
  reviews: readonly { id: string; number: number; startLine: number; endLine: number }[]
  hoveredId: string | null
  draftRange: [number, number] | null
}

const EMPTY_REVIEWS: ReviewVisualState = {
  reviews: [],
  hoveredId: null,
  draftRange: null,
}

const setReviewVisual = StateEffect.define<ReviewVisualState>()

const reviewField = StateField.define<ReviewVisualState>({
  create: () => EMPTY_REVIEWS,
  update(value, tr) {
    for (const effect of tr.effects) if (effect.is(setReviewVisual)) return effect.value
    return value
  },
  provide: (field) => [
    EditorView.decorations.from(field, (visual) => (view) => {
      const total = view.state.doc.lines
      if (total === 0) return Decoration.none
      const lineTone = new Map<number, 'review' | 'hover' | 'draft'>()
      for (const item of visual.reviews) {
        const lo = Math.max(1, Math.min(item.startLine, total))
        const hi = Math.max(1, Math.min(item.endLine, total))
        const tone = item.id === visual.hoveredId ? 'hover' : 'review'
        for (let line = lo; line <= hi; line++) {
          if (tone === 'hover' || !lineTone.has(line)) lineTone.set(line, tone)
        }
      }
      if (visual.draftRange) {
        const lo = Math.max(
          1,
          Math.min(Math.min(visual.draftRange[0], visual.draftRange[1]), total),
        )
        const hi = Math.max(
          1,
          Math.min(Math.max(visual.draftRange[0], visual.draftRange[1]), total),
        )
        for (let line = lo; line <= hi; line++) lineTone.set(line, 'draft')
      }
      if (lineTone.size === 0) return Decoration.none
      const sorted = [...lineTone.entries()].sort((a, b) => a[0] - b[0])
      return Decoration.set(
        sorted.map(([line, tone]) => {
          const cls =
            tone === 'draft'
              ? 'cm-review-draft'
              : tone === 'hover'
                ? 'cm-review-line-hover'
                : 'cm-review-line'
          return Decoration.line({ class: cls }).range(view.state.doc.line(line).from)
        }),
      )
    }),
    gutterLineClass.compute([field], (state) => {
      const { draftRange } = state.field(field)
      if (!draftRange || state.doc.lines === 0) return RangeSet.empty
      const lo = Math.max(1, Math.min(Math.min(draftRange[0], draftRange[1]), state.doc.lines))
      const hi = Math.max(1, Math.min(Math.max(draftRange[0], draftRange[1]), state.doc.lines))
      const ranges = []
      for (let line = lo; line <= hi; line++) {
        ranges.push(draftGutter.range(state.doc.line(line).from))
      }
      return RangeSet.of(ranges, true)
    }),
  ],
})

const reviewPinGutter = gutter({
  class: 'cm-review-gutter',
  markers: (view) => {
    const { reviews, hoveredId } = view.state.field(reviewField, false) ?? EMPTY_REVIEWS
    if (reviews.length === 0 || view.state.doc.lines === 0) return RangeSet.empty
    const byLine = new Map<number, { number: number; hovered: boolean }>()
    for (const item of reviews) {
      const line = Math.max(1, Math.min(item.startLine, view.state.doc.lines))
      const prev = byLine.get(line)
      const hovered = item.id === hoveredId
      if (!prev || hovered) byLine.set(line, { number: item.number, hovered })
    }
    const sorted = [...byLine.entries()].sort((a, b) => a[0] - b[0])
    return RangeSet.of(
      sorted.map(([line, info]) =>
        new ReviewPinMarker(info.number, info.hovered).range(view.state.doc.line(line).from),
      ),
      true,
    )
  },
})

// Sent quotes have no column. A multiline selection must end its first row at the newline,
// while a single-line snippet is safe to select only if it occurs once on that row.
function excerptColumn(row: string, text: string): number {
  const newline = text.indexOf('\n')
  if (newline >= 0) return row.length - newline
  const column = row.indexOf(text)
  return column === row.lastIndexOf(text) ? column : -1
}

// The line a reference points at, marked across its number and its text until another one is.
const markLine = StateEffect.define<number | null>()
const marked = StateField.define<number | null>({
  create: () => null,
  update(line, tr) {
    for (const effect of tr.effects) if (effect.is(markLine)) return effect.value
    return line
  },
  provide: (field) => [
    EditorView.decorations.from(field, (line) => (view) => {
      if (line === null || line < 1 || line > view.state.doc.lines) return Decoration.none
      const at = view.state.doc.line(line).from
      return Decoration.set([Decoration.line({ class: 'cm-marked-line' }).range(at)])
    }),
    gutterLineClass.compute([field], (state) => {
      const line = state.field(field)
      if (line === null || line < 1 || line > state.doc.lines) return RangeSet.empty
      return RangeSet.of(markedGutter.range(state.doc.line(line).from))
    }),
  ],
})

/**
 * Gives the file's language to each view the state shows in, once it loads: a buffer outlives its
 * views, so a view can take the state before the language arrives. A view given another state, or
 * destroyed, drops this plugin.
 */
function loadLanguage(description: LanguageDescription | null): Extension {
  if (!description) return []
  return ViewPlugin.define((view) => {
    let dropped = false
    void description.load().then((support) => {
      if (dropped || language.get(view.state) === support) return
      view.dispatch({ effects: language.reconfigure(support) })
    })
    return { destroy: () => (dropped = true) }
  })
}

function createBuffer(
  projectPath: string,
  path: string,
  content: TextContent,
  colors: Extension,
  filenamePath = path,
): Buffer {
  const parsed = splitEditorText(content.text)
  let baseBreaks: readonly LineBreak[] = parsed.breaks
  const buffer: Buffer = {
    path,
    version: content.version,
    encoding: content.encoding?.used,
    base: Text.empty,
    state: EditorState.create(),
    serialize: (state) => serializeEditorState(state),
    isDirty: (state, base) => isEditorStateDirty(state, base, baseBreaks),
    markSaved: (state) => {
      baseBreaks = editorLineBreaks(state)
    },
    scroll: null,
    jumped: -1,
  }
  const extensions: Extension[] = [
    basicSetup,
    // Under the header, as the pane's other bars.
    search({ top: true }),
    EditorState.phrases.of(phrases()),
    keymap.of([indentWithTab]),
    EditorView.lineWrapping,
    // Track each physical line break separately so CodeMirror splits mixed CRLF/LF/CR files into
    // true lines without rewriting untouched disk line endings on save.
    createLineBreaksExtension(parsed),
    theme.of(colors),
    language.of([]),
    loadLanguage(matchEditorLanguage(filenamePath)),
    readOnly.of(EditorState.readOnly.of(!content.editable)),
    marked,
    noteRange,
    reviewField,
    reviewPinGutter,
    chrome,
    EditorView.updateListener.of((update) => {
      buffer.state = update.state
      if (!update.docChanged || update.transactions.some((tr) => tr.annotation(fromDisk))) return
      // The buffer's path, which follows the file when it is renamed or moved.
      setDirty(projectPath, buffer.path, isEditorStateDirty(update.state, buffer.base, baseBreaks))
    }),
  ]
  buffer.state = EditorState.create({ doc: Text.of(parsed.lines), extensions })
  buffer.base = buffer.state.doc
  return buffer
}

/** The text on disk changed and there are no edits: take it, keeping what did not change. */
function reload(view: EditorView, buffer: Buffer, content: TextContent): void {
  const spec = createReloadSpec(view.state.doc, content.text)
  view.dispatch({
    ...(spec.changes && { changes: spec.changes }),
    effects: [readOnly.reconfigure(EditorState.readOnly.of(!content.editable)), spec.effect],
    annotations: [fromDisk.of(true), Transaction.addToHistory.of(false)],
  })
  buffer.version = content.version
  buffer.encoding = content.encoding?.used
  buffer.base = view.state.doc
  buffer.markSaved?.(view.state)
}

/** Resolves the 1-based line number at viewport coordinate `clientY`. */
function lineNumberAtY(editor: EditorView, clientY: number): number | null {
  return resolveCodeEditorLineAtClientY(editor, clientY)
}

/** Viewport bounding box of lines `startLine..endLine`, used to anchor the review popover. */
function rangeAnchorBox(
  editor: EditorView,
  startLine: number,
  endLine: number,
): GutterSelectionAnchor {
  const lo = Math.max(1, Math.min(startLine, editor.state.doc.lines))
  const hi = Math.max(1, Math.min(endLine, editor.state.doc.lines))
  const startCoords = editor.coordsAtPos(editor.state.doc.line(lo).from)
  const endCoords = editor.coordsAtPos(editor.state.doc.line(hi).from)
  const scroller = editor.scrollDOM.getBoundingClientRect()
  const top = startCoords?.top ?? scroller.top + 24
  const bottom = endCoords?.bottom ?? top + 20
  const left = Math.max(scroller.left + 48, startCoords?.left ?? scroller.left + 48)
  return { left, top, right: Math.min(scroller.right - 16, left + 220), bottom }
}

const viewScroll = new BoundedMap<string, ReturnType<EditorView['scrollSnapshot']>>(100)

export default function CodeEditor({
  projectPath,
  panel,
  file,
  content,
  reviews = [],
  hoveredReviewId = null,
  draftRange = null,
  onGutterSelect,
  onEditorBlur,
  initialAnchor,
  onConsumeInitialAnchor,
  registerAnchorCapture,
}: {
  projectPath: string
  panel: string
  file: OpenFile
  content: TextContent
  reviews?: readonly { item: FileReviewItem; number: number }[]
  hoveredReviewId?: string | null
  draftRange?: [number, number] | null
  onGutterSelect?: (range: [number, number], anchor: GutterSelectionAnchor) => void
  onEditorBlur?: () => void
  /** One-shot source anchor when switching from Markdown Preview into Edit mode (#4758). */
  initialAnchor?: MarkdownModeAnchor | null
  onConsumeInitialAnchor?: () => void
  /** Registers a synchronous editor top-line anchor reader for switching Edit -> Preview (#4758). */
  registerAnchorCapture?: (capture: (() => MarkdownModeAnchor | null) | null) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const [draggingRange, setDraggingRange] = useState<[number, number] | null>(null)
  const isDark = useDark()
  const codeThemes = useCodeThemes()
  const codeTheme = isDark ? codeThemes.dark : codeThemes.light
  // The first theme loads with the editor, under its fallback; a later one while the last shows.
  const [first] = useState(() => editorTheme(codeTheme, isDark))
  const colors = useRef(resolvedEditorTheme(first) ?? use(first))

  const handleGutterSelect = useEffectEvent(
    (range: [number, number], anchor: GutterSelectionAnchor) => {
      onGutterSelect?.(range, anchor)
    },
  )
  const handleBlur = useEffectEvent(() => {
    onEditorBlur?.()
  })

  // Mount directly with the file's resolved buffer state; a cached buffer keeps its edits,
  // history and scroll position without an intermediate empty EditorView or redundant reconfigure.
  const mountEditor = useEffectEvent((parent: HTMLDivElement): EditorView => {
    const { view: editor } = mountCodeEditorView({
      existingBuffer: getBuffer(projectPath, file.path),
      createBuffer: () =>
        createBuffer(
          projectPath,
          file.path,
          content,
          colors.current,
          file.relativePath ?? file.path,
        ),
      saveBuffer: (buffer) => putBuffer(projectPath, buffer),
      themeCompartment: theme,
      colors: colors.current,
      scroll: viewScroll.get(`${projectPath}\0${panel}\0${file.path}`),
      createView: (state) => new EditorView({ parent, state }),
    })
    return editor
  })

  // One view per file shown; each file's state outlives it as a buffer, with its edits, history
  // and scroll position.
  useEffect(() => {
    const editor = mountEditor(box.current!)
    view.current = editor
    // Taken as it scrolls: by the time this cleans up, the editor may be off the page and read 0.
    const remember = () => {
      const buffer = getBuffer(projectPath, file.path)
      if (buffer) {
        buffer.scroll = editor.scrollSnapshot()
        viewScroll.set(`${projectPath}\0${panel}\0${file.path}`, buffer.scroll)
      }
    }
    editor.scrollDOM.addEventListener('scroll', remember, { passive: true })

    // Auto-save when focus leaves the editor (skipping clicks on Revert/Discard buttons).
    const onFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget as HTMLElement | null
      if (next && editor.dom.contains(next)) return
      if (next?.closest('[data-skip-autosave]')) return
      handleBlur()
    }
    editor.dom.addEventListener('focusout', onFocusOut)

    // Gutter click-or-drag selects lines for inline review while leaving the code body purely for editing.
    let anchorLine: number | null = null
    let currentLine: number | null = null
    const onPointerDown = (event: PointerEvent) => {
      if (event.button !== 0) return
      const target = event.target as HTMLElement | null
      if (!target?.closest('.cm-lineNumbers')) return
      const line = lineNumberAtY(editor, event.clientY)
      if (line === null) return
      event.preventDefault()
      event.stopPropagation()
      anchorLine = line
      currentLine = line
      setDraggingRange([line, line])
      const onMove = (move: PointerEvent) => {
        if (anchorLine === null) return
        const hovered = lineNumberAtY(editor, move.clientY)
        if (hovered !== null && hovered !== currentLine) {
          currentLine = hovered
          setDraggingRange([Math.min(anchorLine, hovered), Math.max(anchorLine, hovered)])
        }
      }
      const onUp = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
        if (anchorLine !== null && currentLine !== null) {
          const lo = Math.min(anchorLine, currentLine)
          const hi = Math.max(anchorLine, currentLine)
          setDraggingRange(null)
          handleGutterSelect([lo, hi], rangeAnchorBox(editor, lo, hi))
        }
        anchorLine = null
        currentLine = null
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
    }
    editor.dom.addEventListener('pointerdown', onPointerDown)

    return () => {
      editor.scrollDOM.removeEventListener('scroll', remember)
      editor.dom.removeEventListener('focusout', onFocusOut)
      editor.dom.removeEventListener('pointerdown', onPointerDown)
      editor.destroy()
      view.current = null
    }
  }, [projectPath, panel, file.path, file.resets])

  useEffect(() => {
    if (!registerAnchorCapture) return
    registerAnchorCapture(() => {
      const editor = view.current
      if (!editor || editor.state.doc.lines === 0) return null
      const scroller = editor.scrollDOM
      const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
      const ratio = maxScroll > 0 ? scroller.scrollTop / maxScroll : 0
      const block = editor.lineBlockAtHeight(Math.max(0, scroller.scrollTop))
      const line = editor.state.doc.lineAt(block.from).number
      return { line, ratio }
    })
    return () => registerAnchorCapture(null)
  }, [registerAnchorCapture])

  // Apply one-shot anchor from Preview -> Edit without mutating document, dirty flag, or undo stack.
  useEffect(() => {
    const editor = view.current
    if (!editor || !initialAnchor || editor.state.doc.lines === 0) return
    onConsumeInitialAnchor?.()
    const rawLine = Number.isFinite(initialAnchor.line) ? Math.trunc(initialAnchor.line) : 1
    const line = Math.min(Math.max(rawLine, 1), editor.state.doc.lines)
    const at = editor.state.doc.line(line).from
    editor.dispatch({
      effects: EditorView.scrollIntoView(at, { y: 'start', yMargin: 8 }),
      annotations: Transaction.addToHistory.of(false),
    })
  }, [initialAnchor, onConsumeInitialAnchor, projectPath, file.path, file.resets])

  useEffect(() => {
    let latest = true
    void editorTheme(codeTheme, isDark).then((extension) => {
      if (!latest) return
      colors.current = extension
      reconfigureEditorThemeIfNeeded(view.current, theme, extension)
    })
    return () => {
      latest = false
    }
  }, [codeTheme, isDark])

  useEffect(() => {
    const editor = view.current
    const buffer = getBuffer(projectPath, file.path)
    if (!editor || !buffer || file.dirty) return
    if (
      content.version !== buffer.version ||
      (content.encoding && content.encoding.used !== buffer.encoding)
    ) {
      reload(editor, buffer, content)
    }
  }, [projectPath, file.path, file.dirty, content])

  // Sync inline review highlights, hovered review emphasis, and active gutter-drag/draft selection.
  useEffect(() => {
    const editor = view.current
    if (!editor) return
    const activeRange = draggingRange ?? draftRange
    editor.dispatch({
      effects: setReviewVisual.of({
        reviews: reviews.map(({ item, number }) => ({
          id: item.id,
          number,
          startLine: item.startLine,
          endLine: item.endLine,
        })),
        hoveredId: hoveredReviewId,
        draftRange: activeRange,
      }),
    })
  }, [reviews, hoveredReviewId, draftRange, draggingRange, file.path, file.resets])

  // Once per request: coming back to a tab leaves the scroll position it had.
  useEffect(() => {
    const editor = view.current
    const buffer = getBuffer(projectPath, file.path)
    if (!editor || !buffer || file.line === null || buffer.jumped === file.jump) return
    buffer.jumped = file.jump
    const rawLine = Number.isFinite(file.line) ? Math.trunc(file.line) : 1
    const line = Math.min(Math.max(rawLine, 1), editor.state.doc.lines)
    const doc = editor.state.doc
    const row = doc.line(line)
    const at = row.from
    const excerpt = file.excerpt
    const column = excerpt ? (excerpt.column ?? excerptColumn(row.text, excerpt.text)) : 0
    const from = at + column
    const to = from + (excerpt?.text.length ?? 0)
    // A stale reference can still reveal the line without selecting unrelated code.
    const matches =
      excerpt &&
      rawLine === line &&
      column >= 0 &&
      from <= row.to &&
      to <= doc.length &&
      doc.sliceString(from, to, '\n') === excerpt.text
    editor.dispatch({
      selection: matches ? { anchor: from, head: to } : { anchor: at },
      effects: [markLine.of(line), EditorView.scrollIntoView(at, { y: 'center' })],
    })
  }, [projectPath, file.line, file.jump, file.path, file.resets, file.excerpt])

  return <div ref={box} className="absolute inset-0" data-selectable="" data-code-editor="" />
}
