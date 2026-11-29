// The Files pane's editor, CodeMirror 6, in a chunk of its own that loads with the first file.

import { use, useEffect, useEffectEvent, useRef, useState } from 'react'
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
import { Decoration, GutterMarker, gutterLineClass, keymap, ViewPlugin } from '@codemirror/view'
import { styleTags, tags } from '@lezer/highlight'
import { basicSetup, EditorView } from 'codemirror'
import type { FileContent } from '@shared/files'
import { useCodeThemes } from '@renderer/features/session/markdown/code-themes'
import { useDark } from '@renderer/hooks/use-dark'
import { i18n } from '@renderer/lib/i18n'
import { getBuffer, putBuffer, setDirty, type Buffer, type OpenFile } from '@renderer/stores/files'
import { editorTheme } from './code-theme'
import { mountCodeEditorView, reconfigureEditorThemeIfNeeded } from './code-editor-init'
import { noteRange } from './code-note-mark'
import { lineBreakOf, lineChange } from './editor-text'
import { nameOf } from './paths'

type TextContent = Extract<FileContent, { kind: 'text' }>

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

const LANGUAGES = languages.map((description) =>
  description.name === 'YAML'
    ? LanguageDescription.of({
        name: description.name,
        alias: description.alias,
        extensions: description.extensions,
        load: () => description.load().then(yamlAsCodeBlocks),
      })
    : description,
)

// The search panel's rules match CodeMirror's own `.cm-panel.cm-search` so they win over it.
const chrome = EditorView.theme({
  '&': { height: '100%', fontSize: 'var(--code-size)' },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    fontFamily: 'var(--font-mono)',
    fontVariantLigatures: 'none',
    lineHeight: 'var(--code-line-height)',
    overscrollBehavior: 'contain',
  },
  '.cm-content': { padding: '8px 0' },
  '.cm-line': { paddingLeft: '0' },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 0 0 8px', minWidth: '28px' },
  '&.cm-focused .cm-activeLineGutter': { color: 'var(--foreground)' },
  '.cm-foldGutter .cm-gutterElement': { width: '12px', color: 'var(--muted-foreground)' },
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
  '.cm-panels': { backgroundColor: 'var(--background)', color: 'var(--foreground)' },
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--border-soft)' },
  '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--border-soft)' },
  '.cm-panel.cm-search': {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: '6px',
    padding: '6px 8px 6px 12px',
    fontFamily: 'var(--font-sans)',
    fontSize: '12px',
  },
  '.cm-panel.cm-search input, .cm-panel.cm-search button, .cm-panel.cm-search label': {
    margin: 0,
  },
  '.cm-panel.cm-search br': { flexBasis: '100%', height: 0 },
  '.cm-panel.cm-search .cm-textfield': { flex: '1 1 140px', minWidth: 0 },
  '.cm-panel.cm-search input[type=checkbox]': { margin: 0, accentColor: 'var(--primary)' },
  '.cm-panel.cm-search label': {
    fontSize: '12px',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '4px',
    color: 'var(--muted-foreground)',
  },
  '.cm-textfield': {
    height: '24px',
    margin: 0,
    padding: '0 8px',
    border: '1px solid var(--border)',
    borderRadius: 'calc(var(--radius) * 0.8)',
    backgroundColor: 'transparent',
    color: 'var(--foreground)',
    fontSize: '12px',
  },
  '.cm-textfield:focus': { outline: 'none', borderColor: 'var(--focus)' },
  '.cm-button': {
    height: '24px',
    margin: 0,
    padding: '0 8px',
    border: '1px solid var(--border)',
    borderRadius: 'calc(var(--radius) * 0.8)',
    backgroundImage: 'none',
    backgroundColor: 'transparent',
    color: 'var(--foreground)',
    fontSize: '12px',
  },
  '.cm-button:hover': { backgroundColor: 'var(--accent)' },
  '.cm-button:active': { backgroundImage: 'none', backgroundColor: 'var(--pressed)' },
  '.cm-panel.cm-search [name=close]': {
    position: 'static',
    order: -1,
    marginLeft: 'auto',
    padding: '0 4px',
    color: 'var(--muted-foreground)',
    fontSize: '16px',
    lineHeight: '24px',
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
      if (line === null || line > view.state.doc.lines) return Decoration.none
      const at = view.state.doc.line(line).from
      return Decoration.set([Decoration.line({ class: 'cm-marked-line' }).range(at)])
    }),
    gutterLineClass.compute([field], (state) => {
      const line = state.field(field)
      if (line === null || line > state.doc.lines) return RangeSet.empty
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
  const buffer: Buffer = {
    path,
    version: content.version,
    base: Text.empty,
    state: EditorState.create(),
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
    // The file's own line break, so saving writes back the bytes it read.
    EditorState.lineSeparator.of(lineBreakOf(content.text)),
    theme.of(colors),
    language.of([]),
    loadLanguage(LanguageDescription.matchFilename(LANGUAGES, nameOf(filenamePath))),
    readOnly.of(EditorState.readOnly.of(!content.editable)),
    marked,
    noteRange,
    chrome,
    EditorView.updateListener.of((update) => {
      buffer.state = update.state
      if (!update.docChanged || update.transactions.some((tr) => tr.annotation(fromDisk))) return
      // The buffer's path, which follows the file when it is renamed or moved.
      setDirty(projectPath, buffer.path, !update.state.doc.eq(buffer.base))
    }),
  ]
  buffer.state = EditorState.create({ doc: content.text, extensions })
  buffer.base = buffer.state.doc
  return buffer
}

/** Starts the file's buffer over from `content` and shows it in `editor`. */
function startBuffer(
  editor: EditorView,
  projectPath: string,
  path: string,
  content: TextContent,
  colors: Extension,
  filenamePath = path,
): void {
  const buffer = createBuffer(projectPath, path, content, colors, filenamePath)
  putBuffer(projectPath, buffer)
  editor.setState(buffer.state)
}

/** The text on disk changed and there are no edits: take it, keeping what did not change. */
function reload(
  view: EditorView,
  projectPath: string,
  buffer: Buffer,
  content: TextContent,
  colors: Extension,
  filenamePath = buffer.path,
): void {
  const { state } = view
  if (lineBreakOf(content.text) !== state.lineBreak) {
    startBuffer(view, projectPath, buffer.path, content, colors, filenamePath)
    return
  }
  const change = lineChange(state.doc.toJSON(), content.text.split(state.lineBreak))
  view.dispatch({
    ...(change && {
      changes: { ...change, insert: Text.of(change.insert.length ? change.insert : ['']) },
    }),
    effects: readOnly.reconfigure(EditorState.readOnly.of(!content.editable)),
    annotations: [fromDisk.of(true), Transaction.addToHistory.of(false)],
  })
  buffer.version = content.version
  buffer.base = view.state.doc
}

const viewScroll = new Map<string, ReturnType<EditorView['scrollSnapshot']>>()

export default function CodeEditor({
  projectPath,
  panel,
  file,
  content,
}: {
  projectPath: string
  panel: string
  file: OpenFile
  content: TextContent
}) {
  const box = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const isDark = useDark()
  const codeThemes = useCodeThemes()
  const codeTheme = isDark ? codeThemes.dark : codeThemes.light
  // The first theme loads with the editor, under its fallback; a later one while the last shows.
  const [first] = useState(() => editorTheme(codeTheme, isDark))
  const colors = useRef(use(first))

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
    return () => {
      editor.scrollDOM.removeEventListener('scroll', remember)
      editor.destroy()
      view.current = null
    }
  }, [projectPath, panel, file.path, file.resets])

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
    if (content.version !== buffer.version) {
      reload(editor, projectPath, buffer, content, colors.current, file.relativePath ?? file.path)
    }
  }, [projectPath, file.path, file.relativePath, file.dirty, content])

  // Once per request: coming back to a tab leaves the scroll position it had.
  useEffect(() => {
    const editor = view.current
    const buffer = getBuffer(projectPath, file.path)
    if (!editor || !buffer || file.line === null || buffer.jumped === file.jump) return
    buffer.jumped = file.jump
    const line = Math.min(Math.max(file.line, 1), editor.state.doc.lines)
    const at = editor.state.doc.line(line).from
    editor.dispatch({
      selection: { anchor: at },
      effects: [markLine.of(line), EditorView.scrollIntoView(at, { y: 'center' })],
    })
  }, [projectPath, file.line, file.jump, file.path, file.resets])

  return <div ref={box} className="absolute inset-0" data-selectable="" data-code-editor="" />
}
