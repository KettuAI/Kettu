// The composer's text: a CodeMirror 6 editor that draws its Markdown as it is typed
// (markdown-preview.ts). Its document is the Markdown that is sent.

import {
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useInsertionEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type Ref,
} from 'react'
import {
  history,
  historyField,
  isolateHistory,
  redo,
  standardKeymap,
  undo,
  undoDepth,
} from '@codemirror/commands'
import {
  Annotation,
  Compartment,
  EditorState,
  Facet,
  Prec,
  type Extension,
  type Transaction,
} from '@codemirror/state'
import { EditorView, keymap, placeholder as placeholderText } from '@codemirror/view'
import { COMPOSER_PLACEHOLDER_THEME } from '@shared/composer-placeholder-style'
import { useSideChat } from '@renderer/features/side-window/side-context'
import { isWeb } from '@renderer/lib/platform'
import { composerBoxHeightStyle, useComposerHeight } from '@renderer/stores/composer-height'
import { cjkWordKeymap, cjkWordMouseSelection } from './cjk-words'
import { PICTURE_DRAG_TYPE } from '../media/picture-source'
import { ARTIFACT_DRAG_TYPE } from './artifact-attachments'
import { chipHooks, chips, keepLinkAsTextSpec, type ChipHooks } from './editor-chips'
import { focusOnContextMenu } from './editor-context-menu'
import {
  clampSelectionOffset,
  composerInitialStateConfig,
  composerInsertSuggestionSpec,
  composerReplaceSpec,
} from './editor-selection'
import { markdownPreview } from './markdown-preview'
import { insertComposerNewline, orderedListContinuationObserver } from './ordered-list'
import { clampTriggerRect, type BoxRect } from './popover-position'
import { undoQueuedRemoval } from '../queue-undo'

export interface ComposerEditorHandle {
  /** Focuses the box with the editor's own selection, which a DOM focus would lose. */
  focus(): void
  text(): string
  selection(): { from: number; to: number }
  /** Whether a single caret is on the first or last visual line. */
  atBoundary(forward: boolean): boolean
  /** Types `text` over the selection, as a paste would, so it can be undone. */
  insert(text: string): void
  /** Replaces the whole text and puts the caret at `caret`, the end by default. */
  setText(text: string, caret?: number): void
  /** Shows another draft's text, with nothing to undo or redo from the one before it. */
  openDraft(text: string): void
  /**
   * Shows a sent message in place of the draft, or of the last one when `again`. What could be
   * undone and redone is kept for `endRecall`; once the message is edited, undo goes from it
   * straight back to the draft.
   */
  recall(text: string, again: boolean): void
  /** Puts the draft back after `recall`, with what could be undone and redone before it. */
  endRecall(draft: string, caret: number): void
  /** Moves the caret to `pos` without changing the document text. */
  setSelection(pos: number): void
  /**
   * How many text edits can be undone, closing the last one so a later edit counts on its own.
   * It dates an undoable change made outside the text.
   */
  undoMark(): number
  /** Keeps the link from `from` to `to` as text rather than a chip. */
  keepAsText(from: number, to: number): void
  /** The chip that starts at `pos`, as drawn. */
  chipElement(pos: number): HTMLElement | null
  /**
   * The viewport rect of the character at `pos`, clamped to the editor's visible scroll area, or
   * null while it is not drawn.
   */
  rectOf(pos: number): BoxRect | null
  /** The editor's scrollable container, so popovers anchored to a line follow inner scrolls. */
  scrollElement(): HTMLElement | null
  /** The box's height now and the least it can take, in pixels. */
  measure(): { height: number; least: number }
}

/** The list a popover shows, for the box's combobox attributes. */
export interface PopoverAria {
  listId: string
  activeId: string | undefined
}

// Changes the box makes itself, which it does not report back as typing.
const fromBox = Annotation.define<boolean>()

// The box's changes that show a sent message or put the draft back.
const recalling = Annotation.define<boolean>()

/** The draft a sent message replaced, with its undo history. */
interface BeforeRecall {
  draft: string
  caret: number
  undoHistory: unknown
}

const NOTHING_TO_UNDO: unknown = EditorState.create({ extensions: history() }).field(historyField)

// The guess at the next message an empty box offers.
const suggestionOf = Facet.define<string, string | null>({ combine: (values) => values[0] ?? null })

/** Normalizes suggestion preview text so embedded newlines do not push the Tab keycap off-clamp. */
function suggestionPreviewText(suggestion: string): string {
  return suggestion.replace(/\s+/g, ' ').trim()
}

/**
 * What an empty box shows: the placeholder, the suggestion with the key that takes it, or a stashed
 * draft being pointed at.
 */
function emptyBox(
  placeholder: string,
  suggestion: string | null,
  preview: string | null,
): Extension {
  if (preview) {
    const text = document.createElement('span')
    text.className = 'cm-stash-preview'
    text.textContent = preview
    return placeholderText(text)
  }
  if (!suggestion) return placeholderText(placeholder)
  const wrap = document.createElement('span')
  wrap.className = 'cm-suggestion'
  const text = document.createElement('span')
  text.className = 'cm-suggestion-text'
  text.textContent = suggestionPreviewText(suggestion)
  const key = document.createElement('kbd')
  // Keep border inside the 18px box and lift 1px above align-middle's x-height midpoint so it
  // centers optically with CJK and Latin caps while staying inside the 4-line clamp without clipping.
  key.className =
    'cm-suggestion-key relative -top-px mr-0.5 ml-2 inline-flex h-4.5 min-w-4.5 flex-none items-center justify-center rounded-tile border border-default bg-card px-1.5 align-middle font-sans text-key leading-none font-medium text-secondary shadow-xs'
  key.textContent = 'Tab'
  wrap.append(text, key)
  return [suggestionOf.of(suggestion), placeholderText(wrap)]
}

/** Tab in an empty box types the suggestion it offers, so it can be edited or undone. */
function takeSuggestion(view: EditorView): boolean {
  const suggestion = view.state.facet(suggestionOf)
  if (!suggestion || view.state.doc.length > 0) return false
  view.dispatch(composerInsertSuggestionSpec(view.state, suggestion))
  return true
}

function editability(disabled: boolean): Extension {
  return [EditorView.editable.of(!disabled), EditorState.readOnly.of(disabled)]
}

function attributes(label: string, popover: PopoverAria | null): Extension {
  return EditorView.contentAttributes.of({
    'aria-label': label,
    // A text field's spell check, which CodeMirror turns off.
    spellcheck: 'true',
    'aria-autocomplete': 'list',
    'aria-haspopup': 'listbox',
    'aria-expanded': popover ? 'true' : 'false',
    ...(popover ? { 'aria-controls': popover.listId } : {}),
    ...(popover?.activeId ? { 'aria-activedescendant': popover.activeId } : {}),
  })
}

// 输入框正文与会话区 .ks-thread 统一使用 --thread-prose-size，并与 .markdown 样式保持一致。
// 用户拖拽后通过 --box-height 固定高度；未拖拽时随内容自动撑高，上限可由页面用 --box-most 改写。
const theme = EditorView.theme({
  '&': {
    flex: '0 1 auto',
    minHeight: '0',
    height: 'var(--box-height, auto)',
    maxHeight: 'var(--box-height, var(--box-most, min(40svh, 24rem)))',
    overflow: 'hidden',
    color: 'var(--text-primary)',
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    flex: '1 1 auto',
    minHeight: '0',
    overflow: 'auto',
    fontFamily: 'var(--font-sans)',
    lineHeight: 'var(--box-line-height, 1.55)',
  },
  '.cm-content': {
    padding: 'var(--box-padding)',
    // Fill a fixed box via `--box-content-min-height: 100%` while preserving `.cm-scroller`'s
    // `align-items: flex-start` so `.cm-content` grows to full document height on long scrolls.
    // `align-self: stretch` clamps `.cm-content` to the scroller height, causing CodeMirror's
    // IntersectionObserver to treat scrolled content as off-screen and stop updating the viewport.
    minHeight: 'var(--box-content-min-height, var(--box-min-height))',
    fontSize: 'var(--thread-prose-size, 14px)',
    caretColor: 'var(--control-on)',
    // Otherwise the content grows to its longest line, and the placeholder's 100% would be its
    // own text, which runs under the buttons beside the box.
    width: '100%',
  },
  '.cm-line': { padding: '0' },
  ...COMPOSER_PLACEHOLDER_THEME,
  // The command as marks, colored text as a sent message shows it, so the caret moves through it.
  '.cm-chip-command': { color: 'var(--control-on)', fontWeight: 'var(--font-weight-medium)' },
  '.cm-chip-slash': { color: 'color-mix(in srgb, var(--control-on) 55%, transparent)' },
  // A selected chip shows its own fill, not the text selection behind its label.
  '.cm-chip::selection': { backgroundColor: 'transparent' },
  '.cm-chip ::selection': { backgroundColor: 'transparent' },
  // A line with chips opens up, so chips on two lines do not touch.
  '.cm-line:has(.cm-chip)': { lineHeight: 'calc(var(--spacing) * 7.5)' },
  '.cm-md-mark': { color: 'var(--text-tertiary)' },
  '.cm-md-strong': { color: 'var(--foreground)', fontWeight: 'var(--font-weight-semibold)' },
  '.cm-md-em': { fontStyle: 'italic' },
  '.cm-md-em-han': { fontWeight: 'var(--font-weight-medium)' },
  '.cm-md-strike': { textDecoration: 'line-through' },
  '.cm-md-code': {
    borderRadius: '4px',
    background: 'var(--bg-code-inline)',
    color: 'var(--code-inline)',
    padding: '0.1em 0.35em',
    fontFamily: 'var(--font-mono)',
    fontVariantLigatures: 'var(--code-ligatures)',
    fontSize: '0.8em',
    // Lift the scaled inline-code run so glyph and pill centers align with surrounding prose.
    verticalAlign: '0.08em',
    boxDecorationBreak: 'clone',
  },
  '.cm-md-link': {
    color: 'var(--link)',
    textDecoration: 'underline',
    textDecorationColor: 'color-mix(in srgb, var(--link) 40%, transparent)',
    textUnderlineOffset: '3px',
  },
  '.cm-md-bullet, .cm-md-number': {
    color: 'var(--muted-foreground)',
    fontVariantNumeric: 'tabular-nums',
  },
  '.cm-line.cm-md-h': {
    color: 'var(--foreground)',
    fontWeight: 'var(--font-weight-semibold)',
    lineHeight: '1.4',
  },
  '.cm-line.cm-md-h1': { fontSize: '1.3333em' },
  '.cm-line.cm-md-h2': { fontSize: '1.1333em' },
  '.cm-line.cm-md-h4, .cm-line.cm-md-h5, .cm-line.cm-md-h6': { color: 'var(--muted-foreground)' },
  '.cm-line.cm-md-quote': {
    borderLeft: '2px solid var(--border)',
    paddingLeft: '12px',
    color: 'var(--muted-foreground)',
  },
})

/**
 * The box's editor. It stays while its session waits behind another, since to build it again took
 * longer than all else of the session, and measures nothing then: to measure it, the browser would
 * have to lay out the session it is in.
 */
class ComposerView extends EditorView {
  private resting = false
  private disposed = false
  private settled = false
  private hideRaf = 0
  private readonly live = { mouse: false, drag: false, scrolled: false }
  private readonly listeners = new AbortController()

  constructor(config: ConstructorParameters<typeof EditorView>[0]) {
    super(config)
    if (isWeb) return
    const opts = { signal: this.listeners.signal, passive: true } as const
    const onEvent = ({ type, buttons }: Event & { buttons?: number }): void => {
      if (type === 'mousedown') this.live.mouse = true
      else if (type === 'mouseup' || (type === 'mousemove' && buttons === 0))
        this.live.mouse = false
      else if (type === 'dragstart') this.live.drag = true
      else if (type === 'dragend' || type === 'drop') this.live.drag = false
      else if (type === 'scroll')
        this.live.scrolled = this.scrollDOM.scrollTop !== 0 || this.scrollDOM.scrollLeft !== 0
    }
    for (const t of ['mousedown', 'dragstart', 'dragend', 'drop'])
      this.contentDOM.addEventListener(t, onEvent, opts)
    this.scrollDOM.addEventListener('scroll', onEvent, opts)
    for (const t of ['mouseup', 'mousemove'])
      this.dom.ownerDocument.defaultView?.addEventListener(t, onEvent, opts)
  }

  private clearHide(): void {
    if (this.hideRaf) this.dom.ownerDocument.defaultView?.cancelAnimationFrame(this.hideRaf)
    this.hideRaf = 0
    this.settled = false
  }

  get isResting(): boolean {
    return this.resting
  }

  rest(): void {
    // Defer blur past React's `resetAfterCommit` so selection restoration never runs on it.
    this.resting = true
    const win = !isWeb ? this.dom.ownerDocument.defaultView : null
    if (win && !this.hideRaf && !this.settled) {
      const done = (): void => {
        this.hideRaf = 0
        if (this.resting) this.settled = true
      }
      this.hideRaf = win.requestAnimationFrame(() => {
        this.hideRaf = win.requestAnimationFrame(done)
      })
    }
  }

  blurIfResting(): void {
    if (this.resting && this.root.activeElement === this.contentDOM) this.contentDOM.blur()
  }

  wake(): void {
    this.resting = false
    this.clearHide()
    this.requestMeasure()
  }

  /** Hands a settled hidden view to the per-root microtask pool for same-commit eviction reuse. */
  release(): void {
    if (this.disposed) return
    const { root, live } = this
    const busy =
      this.composing || this.compositionStarted || live.mouse || live.drag || live.scrolled
    if (!this.resting || !this.settled || busy || !(root instanceof Node) || !root.isConnected) {
      return this.destroy()
    }
    this.dom.remove()
    const bucket = recycledViews.get(root) ?? []
    bucket.push(this)
    if (bucket.length > 1) return
    recycledViews.set(root, bucket)
    queueMicrotask(() => {
      if (recycledViews.get(root) === bucket) recycledViews.delete(root)
      for (const unused of bucket) unused.destroy()
      bucket.length = 0
    })
  }

  override destroy(): void {
    this.clearHide()
    this.listeners.abort()
    this.disposed = true
    super.destroy()
  }

  override requestMeasure(...request: Parameters<EditorView['requestMeasure']>): void {
    if (!this.resting) super.requestMeasure(...request)
  }
}

const recycledViews = new WeakMap<Node, ComposerView[]>()

function mountComposerView(host: HTMLElement, state: EditorState): ComposerView {
  const root = host.getRootNode()
  const bucket = recycledViews.get(root)
  const recycled = bucket?.pop()
  if (bucket?.length === 0) recycledViews.delete(root)
  if (!recycled) return new ComposerView({ parent: host, state })
  try {
    recycled.setState(state)
    recycled.update([]) // Flush cached focus while detached so refocus emits focusChanged.
    recycled.setTabFocusMode(false)
  } catch (error) {
    recycled.destroy()
    throw error
  }
  host.appendChild(recycled.dom)
  recycled.wake()
  return recycled
}

export function ComposerEditor({
  ref,
  initialText,
  readInitialText,
  label,
  placeholder,
  suggestion = null,
  preview = null,
  disabled,
  chipContext,
  size,
  popover,
  onChange,
  onCaret,
  onKeyDown,
  onUndo,
  onPaste,
  onFocus,
  onBlur,
  onCompositionStart,
  onCompositionEnd,
}: {
  ref: Ref<ComposerEditorHandle>
  initialText: string
  /** Reads the draft as it is now, for an editor that was kept while its session was out of view. */
  readInitialText?: () => string
  label: string
  placeholder: string
  /** A guess at the next message, shown in place of the placeholder; Tab fills it in. */
  suggestion?: string | null
  /** A stashed draft shown in place of both while it is pointed at. */
  preview?: string | null
  disabled: boolean
  /** What the chips resolve against, and what they report. */
  chipContext: ChipHooks
  /** 文本区最小高度、内边距与行高（支持 CSS 长度或无单位行高比例）。 */
  size: { minHeight: string; padding: string; lineHeight?: string }
  popover: PopoverAria | null
  /** Typing changed the text and caret together; setText does not call it. */
  onChange: (text: string, caret: number | null) => void
  /** The pointer or navigation moved the caret without changing text, or null while a range is selected. */
  onCaret: (caret: number | null) => void
  /** True when the key was handled, which keeps it from the editor. */
  onKeyDown: (event: KeyboardEvent) => boolean
  /** Undoes a change outside the text that is newer than its last `depth` edits; true if one was. */
  onUndo: (depth: number) => boolean
  /** True when the paste was handled. */
  onPaste: (event: ClipboardEvent) => boolean
  onFocus: () => void
  onBlur: (event: FocusEvent) => void
  onCompositionStart: () => void
  onCompositionEnd: () => void
}) {
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<ComposerView | null>(null)
  const [parts] = useState(() => ({
    placeholder: new Compartment(),
    editable: new Compartment(),
    attributes: new Compartment(),
    chips: new Compartment(),
    undoHistory: new Compartment(),
  }))
  const beforeRecall = useRef<BeforeRecall | null>(null)
  // The draft and the props as they are when the box shows, also when it shows again.
  const readInitial = useEffectEvent(() => ({
    initialText: readInitialText ? readInitialText() : initialText,
    placeholder,
    suggestion,
    preview,
    disabled,
    label,
    popover,
    chipContext,
  }))
  // Tracks the last values applied to each compartment so mount-time effects skip redundant transactions.
  const applied = useRef<{
    placeholder: string
    suggestion: string | null
    preview: string | null
    disabled: boolean
    chipContext: ChipHooks
    label: string
    listId: string | undefined
    activeId: string | undefined
  } | null>(null)
  const changed = useEffectEvent(onChange)
  const moved = useEffectEvent(onCaret)
  const keyDown = useEffectEvent(onKeyDown)
  const undone = useEffectEvent(onUndo)
  const pasted = useEffectEvent(onPaste)
  const focused = useEffectEvent(onFocus)
  const blurred = useEffectEvent(onBlur)
  const composeStarted = useEffectEvent(onCompositionStart)
  const composeEnded = useEffectEvent(onCompositionEnd)

  useLayoutEffect(() => {
    const first = readInitial()
    const { doc, selection } = composerInitialStateConfig(first.initialText)
    const leave = (): void => {
      view.current?.rest()
      beforeRecall.current = null
    }
    const kept = view.current
    kept?.wake()
    // With the text it was left with, it goes on as it was, with its caret and what it can undo.
    if (kept?.state.doc.eq(doc)) return leave
    const blockWhileResting = (event: Event): boolean => {
      if (!view.current?.isResting) return false
      event.preventDefault()
      event.stopPropagation()
      return true
    }
    const state = EditorState.create({
      doc,
      selection,
      extensions: [
        Prec.highest(
          EditorView.domEventHandlers({
            keydown: (event) => blockWhileResting(event) || keyDown(event),
            keypress: (event) => blockWhileResting(event),
            paste: (event) => blockWhileResting(event) || pasted(event),
            input: (event) => blockWhileResting(event),
            // Undo from a menu, which presses no key.
            beforeinput: (event, editor) => {
              if (blockWhileResting(event)) return true
              if (event.inputType !== 'historyUndo' || !undone(undoDepth(editor.state))) {
                return false
              }
              event.preventDefault()
              return true
            },
            // Files and message pictures dropped on the box are attachments, which the column's drop handler adds;
            // board references are inserted at the active caret by the composer's drop handler,
            // and artifact rows become references through the box's.
            drop: (event) =>
              blockWhileResting(event) ||
              !!event.dataTransfer?.types.includes('Files') ||
              !!event.dataTransfer?.types.includes(PICTURE_DRAG_TYPE) ||
              !!event.dataTransfer?.types.includes('application/x-kettu-board-ref') ||
              !!event.dataTransfer?.types.includes(ARTIFACT_DRAG_TYPE),
            focus: () => {
              focused()
              return false
            },
            blur: (event) => {
              blurred(event)
              return false
            },
            compositionstart: (event) => {
              if (blockWhileResting(event)) return true
              composeStarted()
              return false
            },
            compositionend: () => {
              composeEnded()
              return false
            },
          }),
        ),
        orderedListContinuationObserver,
        history(),
        parts.undoHistory.of([]),
        keymap.of([
          // A text field's newline: continues or exits Markdown ordered lists, otherwise inserts
          // a plain newline with no indentation carried from the line above.
          { key: 'Enter', run: insertComposerNewline, shift: insertComposerNewline },
          // The composer sends or steers with these; where it does not, they type nothing.
          { key: 'Mod-Enter', run: () => true, shift: () => true },
          { key: 'Tab', run: takeSuggestion },
          {
            key: 'Mod-z',
            run: (view) => {
              if (undone(undoDepth(view.state)) || undo(view)) return true
              // After removing the last queued item, focus returns to an empty composer; allow
              // Mod+Z to undo the queued removal when the editor itself has no undo history.
              return undoDepth(view.state) === 0 && view.state.doc.length === 0
                ? undoQueuedRemoval()
                : false
            },
            preventDefault: true,
          },
          { key: 'Mod-y', mac: 'Mod-Shift-z', run: redo, preventDefault: true },
          { linux: 'Ctrl-Shift-z', run: redo, preventDefault: true },
          ...cjkWordKeymap,
          ...standardKeymap.filter((binding) => binding.key !== 'Enter'),
        ]),
        markdownPreview,
        cjkWordMouseSelection,
        EditorView.lineWrapping,
        EditorView.cursorScrollMargin.of({ x: 5, y: 16 }),
        theme,
        parts.placeholder.of(emptyBox(first.placeholder, first.suggestion, first.preview)),
        parts.editable.of(editability(first.disabled)),
        parts.attributes.of(attributes(first.label, first.popover)),
        chips(),
        parts.chips.of(chipHooks.of(first.chipContext)),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !update.transactions.some((tr) => tr.annotation(recalling))) {
            beforeRecall.current = null
          }
          if (update.transactions.some((tr) => tr.annotation(fromBox))) return
          if (update.docChanged) {
            const main = update.state.selection.main
            changed(update.state.doc.toString(), main.empty ? main.head : null)
          } else if (update.selectionSet) {
            const main = update.state.selection.main
            moved(main.empty ? main.head : null)
          }
        }),
      ],
    })
    if (kept) kept.setState(state)
    else view.current = mountComposerView(host.current!, state)
    applied.current = {
      placeholder: first.placeholder,
      suggestion: first.suggestion,
      preview: first.preview,
      disabled: first.disabled,
      chipContext: first.chipContext,
      label: first.label,
      listId: first.popover?.listId,
      activeId: first.popover?.activeId,
    }
    return leave
  }, [parts])
  // Only an insertion effect outlasts the time the session is out of view, and ends with the box.
  useInsertionEffect(
    () => () => {
      const leaving = view.current
      view.current = null
      leaving?.release()
    },
    [],
  )
  // Defer blur to passive cleanup (outside mutation commit, after selection restoration).
  useEffect(
    () => () => {
      view.current?.blurIfResting()
    },
    [],
  )

  // Reconfigure before paint so clearing the editor on send never flashes the previous suggestion.
  useLayoutEffect(() => {
    const prev = applied.current
    if (
      prev &&
      prev.placeholder === placeholder &&
      prev.suggestion === suggestion &&
      prev.preview === preview
    ) {
      return
    }
    if (prev) {
      prev.placeholder = placeholder
      prev.suggestion = suggestion
      prev.preview = preview
    }
    view.current?.dispatch({
      effects: parts.placeholder.reconfigure(emptyBox(placeholder, suggestion, preview)),
    })
  }, [parts, placeholder, suggestion, preview])
  useEffect(() => {
    const prev = applied.current
    if (prev && prev.disabled === disabled) return
    if (prev) prev.disabled = disabled
    view.current?.dispatch({ effects: parts.editable.reconfigure(editability(disabled)) })
  }, [parts, disabled])
  useEffect(() => {
    const prev = applied.current
    if (prev && prev.chipContext === chipContext) return
    if (prev) prev.chipContext = chipContext
    view.current?.dispatch({ effects: parts.chips.reconfigure(chipHooks.of(chipContext)) })
  }, [parts, chipContext])
  const listId = popover?.listId
  const activeId = popover?.activeId
  useEffect(() => {
    const prev = applied.current
    if (prev && prev.label === label && prev.listId === listId && prev.activeId === activeId) {
      return
    }
    if (prev) {
      prev.label = label
      prev.listId = listId
      prev.activeId = activeId
    }
    const aria = listId ? { listId, activeId } : null
    view.current?.dispatch({ effects: parts.attributes.reconfigure(attributes(label, aria)) })
  }, [parts, label, listId, activeId])

  useImperativeHandle(ref, () => {
    const annotations = [fromBox.of(true), recalling.of(true)]
    /** The transactions that put back the draft, then its undo history, which the first changed. */
    const putBack = (
      state: EditorState,
      draft: string,
      caret: number,
      undoHistory: unknown,
    ): [Transaction, Transaction] => {
      const text = state.update({
        ...composerReplaceSpec(state, draft, caret),
        annotations,
        scrollIntoView: true,
      })
      const undoable = text.state.update({
        effects: parts.undoHistory.reconfigure(historyField.init(() => undoHistory)),
        annotations,
      })
      return [text, undoable]
    }
    return {
      focus: () => view.current?.focus(),
      text: () => view.current?.state.doc.toString() ?? '',
      selection: () => {
        const main = view.current?.state.selection.main
        return { from: main?.from ?? 0, to: main?.to ?? 0 }
      },
      atBoundary: (forward) => {
        const editor = view.current
        if (!editor) return false
        const { selection, doc } = editor.state
        if (selection.ranges.length !== 1 || !selection.main.empty) return false
        const target = forward ? doc.length : 0
        if (selection.main.head === target) return true
        const edge = editor.moveToLineBoundary(selection.main, forward, true).head
        return edge === target
      },
      insert: (text) => {
        const editor = view.current
        if (!editor) return
        editor.dispatch(editor.state.replaceSelection(text), {
          scrollIntoView: true,
          userEvent: 'input.paste',
        })
      },
      setText: (text, caret) => {
        const editor = view.current
        if (!editor) return
        editor.dispatch({
          ...composerReplaceSpec(editor.state, text, caret),
          annotations: fromBox.of(true),
          scrollIntoView: true,
        })
      },
      openDraft: (text) => {
        const editor = view.current
        if (!editor) return
        beforeRecall.current = null
        editor.dispatch(putBack(editor.state, text, text.length, NOTHING_TO_UNDO))
      },
      recall: (text, again) => {
        const editor = view.current
        if (!editor) return
        const { state } = editor
        if (!again) beforeRecall.current = null
        const before = beforeRecall.current
        const back = before
          ? putBack(state, before.draft, before.caret, before.undoHistory)
          : undefined
        beforeRecall.current ??= {
          draft: state.doc.toString(),
          caret: state.selection.main.head,
          undoHistory: state.field(historyField),
        }
        const from = back ? back[1].state : state
        const shown = from.update({
          ...composerReplaceSpec(from, text),
          annotations: [...annotations, isolateHistory.of('full')],
          scrollIntoView: true,
        })
        editor.dispatch([...(back ?? []), shown])
      },
      endRecall: (draft, caret) => {
        const editor = view.current
        const before = beforeRecall.current
        if (!editor || !before) return
        beforeRecall.current = null
        editor.dispatch(putBack(editor.state, draft, caret, before.undoHistory))
      },
      setSelection: (pos) => {
        const editor = view.current
        if (!editor) return
        const clamped = clampSelectionOffset(pos, editor.state.doc.length)
        editor.dispatch({
          selection: { anchor: clamped },
          scrollIntoView: true,
        })
      },
      undoMark: () => {
        const editor = view.current
        if (!editor) return 0
        editor.dispatch({ annotations: isolateHistory.of('full') })
        return undoDepth(editor.state)
      },
      keepAsText: (from, to) => {
        const editor = view.current
        if (!editor) return
        editor.dispatch(keepLinkAsTextSpec(editor.state, from, to))
      },
      chipElement: (pos) => {
        const editor = view.current
        if (!editor || !Number.isFinite(pos) || pos < 0 || pos > editor.state.doc.length)
          return null
        const { node, offset } = editor.domAtPos(Math.trunc(pos), 1)
        const at = node.childNodes[offset] ?? node
        const element = at instanceof HTMLElement ? at : at.parentElement
        return element?.closest<HTMLElement>('.cm-chip') ?? null
      },
      rectOf: (pos) => {
        const editor = view.current
        if (!editor) return null
        const clamped = clampSelectionOffset(pos, editor.state.doc.length)
        const coords = editor.coordsAtPos(clamped, 1)
        if (!coords) return null
        return clampTriggerRect(coords, editor.scrollDOM.getBoundingClientRect())
      },
      scrollElement: () => view.current?.scrollDOM ?? null,
      measure: () => {
        const element = host.current
        if (!element) return { height: 0, least: 0 }
        // The least height is a CSS length of the theme's, so a hidden element resolves it.
        const probe = document.createElement('div')
        probe.style.cssText = `position:absolute;visibility:hidden;height:${element.style.getPropertyValue('--box-min-height')}`
        element.appendChild(probe)
        const least = probe.offsetHeight
        probe.remove()
        return { height: view.current?.dom.offsetHeight ?? 0, least }
      },
    }
  }, [parts])
  // A side chat's small window keeps its own.
  const inSide = useSideChat() !== null
  const fixed = useComposerHeight((s) => (inSide ? null : s.height))

  return (
    <div
      ref={host}
      data-composer-host=""
      className="flex min-h-0 min-w-0 shrink flex-col"
      onContextMenuCapture={() => focusOnContextMenu(view.current)}
      style={
        {
          '--box-padding': size.padding,
          '--box-min-height': size.minHeight,
          '--box-line-height': size.lineHeight,
          // Capped for a window shorter than when it was dragged.
          ...composerBoxHeightStyle(fixed),
        } as CSSProperties
      }
    />
  )
}
