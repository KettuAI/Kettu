import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { history, standardKeymap, undo } from '@codemirror/commands'
import { EditorSelection, EditorState, type Extension, type Transaction } from '@codemirror/state'
import { EditorView, keymap, runScopeHandlers, type Command } from '@codemirror/view'
import { describe, expect, it, vi } from 'vitest'
import { markdownPreview } from './markdown-preview'
import {
  continueOrderedList,
  insertComposerNewline,
  isImeKeyEvent,
  orderedListContinuationObserver,
  orderedListDomEventObservers,
  parseOrderedListLine,
} from './ordered-list'

interface TestHarness {
  view: EditorView
  text: () => string
  rawText: () => string
  main: () => { anchor: number; head: number; from: number; to: number }
  ranges: () => Array<{ anchor: number; head: number }>
  lastUserEvent: () => string | undefined
  setComposing: (value: boolean) => void
  run: (cmd: Command) => boolean
  dispatchKey: (init: {
    key: string
    shiftKey?: boolean
    ctrlKey?: boolean
    metaKey?: boolean
    altKey?: boolean
    isComposing?: boolean
    keyCode?: number
  }) => { handled: boolean; defaultPrevented: boolean }
}

function createHarness(
  doc: string,
  selection: number | { anchor: number; head?: number } | EditorSelection = doc.length,
  options?: {
    readOnly?: boolean
    composing?: boolean
    markdown?: boolean
    withHistory?: boolean
    lineSeparator?: string
    onBeforeKeymap?: (event: KeyboardEvent) => boolean
  },
): TestHarness {
  const extensions: Extension[] = [
    orderedListContinuationObserver,
    keymap.of([
      { key: 'Enter', run: insertComposerNewline, shift: insertComposerNewline },
      { key: 'Mod-Enter', run: () => true, shift: () => true },
      ...standardKeymap.filter((binding) => binding.key !== 'Enter'),
    ]),
  ]
  if (selection instanceof EditorSelection && selection.ranges.length > 1) {
    extensions.push(EditorState.allowMultipleSelections.of(true))
  }
  if (options?.readOnly) extensions.push(EditorState.readOnly.of(true))
  if (options?.markdown) extensions.push(markdownPreview)
  if (options?.withHistory) extensions.push(history())
  if (options?.lineSeparator) extensions.push(EditorState.lineSeparator.of(options.lineSeparator))

  let state = EditorState.create({
    doc,
    selection: typeof selection === 'number' ? { anchor: selection } : selection,
    extensions,
  })
  let composing = options?.composing ?? false
  let lastEvent: string | undefined

  const view = {
    get state() {
      return state
    },
    get composing() {
      return composing
    },
    dispatch(tr: Transaction) {
      lastEvent = tr.isUserEvent('input') ? 'input' : tr.isUserEvent('undo') ? 'undo' : undefined
      state = tr.state
    },
  } as unknown as EditorView

  return {
    view,
    text: () => state.doc.toString(),
    rawText: () => state.sliceDoc(),
    main: () => {
      const m = state.selection.main
      return { anchor: m.anchor, head: m.head, from: m.from, to: m.to }
    },
    ranges: () => state.selection.ranges.map((r) => ({ anchor: r.anchor, head: r.head })),
    lastUserEvent: () => lastEvent,
    setComposing: (value: boolean) => {
      composing = value
    },
    run: (cmd) => cmd(view),
    dispatchKey: (init) => {
      let defaultPrevented = false
      const event = {
        type: 'keydown',
        key: init.key,
        keyCode: init.keyCode ?? (init.key === 'Enter' ? 13 : 0),
        shiftKey: init.shiftKey ?? false,
        ctrlKey: init.ctrlKey ?? false,
        metaKey: init.metaKey ?? false,
        altKey: init.altKey ?? false,
        isComposing: init.isComposing ?? false,
        get defaultPrevented() {
          return defaultPrevented
        },
        preventDefault() {
          defaultPrevented = true
        },
      } as unknown as KeyboardEvent

      // Mirrors CodeMirror's InputState.runHandlers: observers run first, then Prec.highest
      // domEventHandlers (PromptBox/Composer keyDown), then Prec.default keymap handlers.
      orderedListDomEventObservers.keydown(event, view)
      if (options?.onBeforeKeymap) {
        if (options.onBeforeKeymap(event)) {
          event.preventDefault()
          return { handled: true, defaultPrevented: true }
        }
        if (event.defaultPrevented) {
          return { handled: true, defaultPrevented: true }
        }
      }
      const handled = runScopeHandlers(view, event, 'editor')
      if (handled) event.preventDefault()
      return { handled, defaultPrevented: event.defaultPrevented }
    },
  }
}

describe('parseOrderedListLine', () => {
  it('parses standard, multi-digit, indented, parenthesis, and empty ordered list items', () => {
    expect(parseOrderedListLine('1. foo')).toEqual({
      indent: '',
      number: 1,
      delimiter: '.',
      contentOffset: 3,
      empty: false,
    })
    expect(parseOrderedListLine('9. bar')).toEqual({
      indent: '',
      number: 9,
      delimiter: '.',
      contentOffset: 3,
      empty: false,
    })
    expect(parseOrderedListLine('  2. indented')).toEqual({
      indent: '  ',
      number: 2,
      delimiter: '.',
      contentOffset: 5,
      empty: false,
    })
    expect(parseOrderedListLine('\t12. tabbed')).toEqual({
      indent: '\t',
      number: 12,
      delimiter: '.',
      contentOffset: 5,
      empty: false,
    })
    expect(parseOrderedListLine('1) paren item')).toEqual({
      indent: '',
      number: 1,
      delimiter: ')',
      contentOffset: 3,
      empty: false,
    })
    expect(parseOrderedListLine('2. ')).toEqual({
      indent: '',
      number: 2,
      delimiter: '.',
      contentOffset: 3,
      empty: true,
    })
    expect(parseOrderedListLine('  2.   ')).toEqual({
      indent: '  ',
      number: 2,
      delimiter: '.',
      contentOffset: 5,
      empty: true,
    })
    expect(parseOrderedListLine('0. zero based')).toEqual({
      indent: '',
      number: 0,
      delimiter: '.',
      contentOffset: 3,
      empty: false,
    })
  })

  it('returns null for non-ordered-list lines and markers without trailing space', () => {
    expect(parseOrderedListLine('')).toBeNull()
    expect(parseOrderedListLine('plain text')).toBeNull()
    expect(parseOrderedListLine('- unordered item')).toBeNull()
    expect(parseOrderedListLine('* unordered item')).toBeNull()
    expect(parseOrderedListLine('1.no-space')).toBeNull()
    expect(parseOrderedListLine('1.')).toBeNull()
    expect(parseOrderedListLine('1)')).toBeNull()
    expect(parseOrderedListLine('prefix 1. not at start')).toBeNull()
    expect(parseOrderedListLine('> 1. inside blockquote')).toBeNull()
    // CommonMark limits ordered list numbers to 9 digits.
    expect(parseOrderedListLine('1234567890. too many digits')).toBeNull()
  })
})

describe('ordered list continuation and exit', () => {
  it('continues 1. foo into 2. and places caret right after the new marker', () => {
    const h = createHarness('1. foo')
    expect(h.run(insertComposerNewline)).toBe(true)
    expect(h.text()).toBe('1. foo\n2. ')
    expect(h.main().head).toBe('1. foo\n2. '.length)
    expect(h.lastUserEvent()).toBe('input')
  })

  it('handles multi-digit rollovers such as 9. bar -> 10. and 99. baz -> 100.', () => {
    const h1 = createHarness('9. bar')
    expect(h1.run(insertComposerNewline)).toBe(true)
    expect(h1.text()).toBe('9. bar\n10. ')
    expect(h1.main().head).toBe('9. bar\n10. '.length)

    const h2 = createHarness('99. baz')
    expect(h2.run(insertComposerNewline)).toBe(true)
    expect(h2.text()).toBe('99. baz\n100. ')
    expect(h2.main().head).toBe('99. baz\n100. '.length)
  })

  it('preserves leading spaces, tabs, and parenthesis delimiters', () => {
    const spaces = createHarness('  2. nested item')
    expect(spaces.run(insertComposerNewline)).toBe(true)
    expect(spaces.text()).toBe('  2. nested item\n  3. ')
    expect(spaces.main().head).toBe('  2. nested item\n  3. '.length)

    const tab = createHarness('\t4. tab item')
    expect(tab.run(insertComposerNewline)).toBe(true)
    expect(tab.text()).toBe('\t4. tab item\n\t5. ')
    expect(tab.main().head).toBe('\t4. tab item\n\t5. '.length)

    const paren = createHarness('  9) ninth step')
    expect(paren.run(insertComposerNewline)).toBe(true)
    expect(paren.text()).toBe('  9) ninth step\n  10) ')
    expect(paren.main().head).toBe('  9) ninth step\n  10) '.length)
  })

  it('splits a list item cleanly when the caret is in the middle of the line', () => {
    const mid = createHarness('1. foobar', '1. foo'.length)
    expect(mid.run(insertComposerNewline)).toBe(true)
    expect(mid.text()).toBe('1. foo\n2. bar')
    expect(mid.main().head).toBe('1. foo\n2. '.length)

    const indentedMid = createHarness('  2. hello world', '  2. hello '.length)
    expect(indentedMid.run(insertComposerNewline)).toBe(true)
    expect(indentedMid.text()).toBe('  2. hello \n  3. world')
    expect(indentedMid.main().head).toBe('  2. hello \n  3. '.length)

    const atContentStart = createHarness('1. foo', '1. '.length)
    expect(atContentStart.run(insertComposerNewline)).toBe(true)
    expect(atContentStart.text()).toBe('1. \n2. foo')
    expect(atContentStart.main().head).toBe('1. \n2. '.length)
  })

  it('falls back to a plain newline when the caret is before or inside the list marker', () => {
    const atStart = createHarness('1. foo', 0)
    expect(atStart.run(continueOrderedList)).toBe(false)
    expect(atStart.run(insertComposerNewline)).toBe(true)
    expect(atStart.text()).toBe('\n1. foo')
    expect(atStart.main().head).toBe(1)

    const insideDigits = createHarness('12. foo', 1)
    expect(insideDigits.run(continueOrderedList)).toBe(false)
    expect(insideDigits.run(insertComposerNewline)).toBe(true)
    expect(insideDigits.text()).toBe('1\n2. foo')
    expect(insideDigits.main().head).toBe(2)

    const beforeSpace = createHarness('1. foo', 2)
    expect(beforeSpace.run(continueOrderedList)).toBe(false)
    expect(beforeSpace.run(insertComposerNewline)).toBe(true)
    expect(beforeSpace.text()).toBe('1.\n foo')
    expect(beforeSpace.main().head).toBe(3)
  })

  it('exits the list by removing an empty ordered list item marker', () => {
    const single = createHarness('2. ')
    expect(single.run(insertComposerNewline)).toBe(true)
    expect(single.text()).toBe('')
    expect(single.main().head).toBe(0)

    const afterItem = createHarness('1. foo\n2. ')
    expect(afterItem.run(insertComposerNewline)).toBe(true)
    expect(afterItem.text()).toBe('1. foo\n')
    expect(afterItem.main().head).toBe('1. foo\n'.length)
    // Pressing newline again on the clean empty line inserts a normal newline.
    expect(afterItem.run(insertComposerNewline)).toBe(true)
    expect(afterItem.text()).toBe('1. foo\n\n')
    expect(afterItem.main().head).toBe('1. foo\n\n'.length)

    const indentedEmpty = createHarness('1. foo\n  2.   ')
    expect(indentedEmpty.run(insertComposerNewline)).toBe(true)
    expect(indentedEmpty.text()).toBe('1. foo\n')
    expect(indentedEmpty.main().head).toBe('1. foo\n'.length)

    const middleEmpty = createHarness('1. foo\n2. \n3. bar', '1. foo\n2. '.length)
    expect(middleEmpty.run(insertComposerNewline)).toBe(true)
    expect(middleEmpty.text()).toBe('1. foo\n\n3. bar')
    expect(middleEmpty.main().head).toBe('1. foo\n'.length)

    const parenEmpty = createHarness('1) foo\n2) ')
    expect(parenEmpty.run(insertComposerNewline)).toBe(true)
    expect(parenEmpty.text()).toBe('1) foo\n')
    expect(parenEmpty.main().head).toBe('1) foo\n'.length)
  })

  it('handles intra-line and multi-line selections appropriately', () => {
    const intraLine = createHarness('1. alpha beta gamma', {
      anchor: '1. alpha '.length,
      head: '1. alpha beta'.length,
    })
    expect(intraLine.run(insertComposerNewline)).toBe(true)
    expect(intraLine.text()).toBe('1. alpha \n2.  gamma')
    expect(intraLine.main().head).toBe('1. alpha \n2. '.length)

    const multiLine = createHarness('1. first\n2. second', { anchor: 3, head: 14 })
    expect(multiLine.run(continueOrderedList)).toBe(false)
    expect(multiLine.run(insertComposerNewline)).toBe(true)
    expect(multiLine.text()).toBe('1. \ncond')
    expect(multiLine.main().head).toBe(4)
  })

  it('does not trigger inside fenced code blocks when markdownPreview is active', () => {
    const fenced = createHarness('```\n1. raw code\n```', '```\n1. raw code'.length, {
      markdown: true,
    })
    expect(fenced.run(continueOrderedList)).toBe(false)
    expect(fenced.run(insertComposerNewline)).toBe(true)
    expect(fenced.text()).toBe('```\n1. raw code\n\n```')

    const openFence = createHarness('```ts\n2. ', '```ts\n2. '.length, { markdown: true })
    expect(openFence.run(continueOrderedList)).toBe(false)
    expect(openFence.run(insertComposerNewline)).toBe(true)
    expect(openFence.text()).toBe('```ts\n2. \n')

    const outsideFence = createHarness('```\ncode\n```\n1. outside', undefined, { markdown: true })
    expect(outsideFence.run(insertComposerNewline)).toBe(true)
    expect(outsideFence.text()).toBe('```\ncode\n```\n1. outside\n2. ')
  })

  it('supports single-step undo, read-only guards, multi-cursor, and CRLF line breaks', () => {
    const undoable = createHarness('1. first', undefined, { withHistory: true })
    expect(undoable.run(insertComposerNewline)).toBe(true)
    expect(undoable.text()).toBe('1. first\n2. ')
    expect(undoable.run(undo)).toBe(true)
    expect(undoable.text()).toBe('1. first')

    const undoExit = createHarness('1. first\n2. ', undefined, { withHistory: true })
    expect(undoExit.run(insertComposerNewline)).toBe(true)
    expect(undoExit.text()).toBe('1. first\n')
    expect(undoExit.run(undo)).toBe(true)
    expect(undoExit.text()).toBe('1. first\n2. ')

    const readOnly = createHarness('1. locked', undefined, { readOnly: true })
    expect(readOnly.run(continueOrderedList)).toBe(false)
    expect(readOnly.run(insertComposerNewline)).toBe(false)
    expect(readOnly.text()).toBe('1. locked')

    const multi = createHarness(
      '1. alpha\nplain',
      EditorSelection.create([EditorSelection.cursor(8), EditorSelection.cursor(14)]),
    )
    expect(multi.run(insertComposerNewline)).toBe(true)
    expect(multi.text()).toBe('1. alpha\n2. \nplain\n')

    // Two carets on the same empty list line must not produce overlapping changes.
    const sameEmptyLine = createHarness(
      '2.   ',
      EditorSelection.create([EditorSelection.cursor(3), EditorSelection.cursor(5)]),
    )
    expect(sameEmptyLine.run(insertComposerNewline)).toBe(true)
    expect(sameEmptyLine.text()).toBe('')
    expect(sameEmptyLine.ranges()).toEqual([{ anchor: 0, head: 0 }])

    const crlf = createHarness('1. crlf', undefined, { lineSeparator: '\r\n' })
    expect(crlf.run(insertComposerNewline)).toBe(true)
    expect(crlf.rawText()).toBe('1. crlf\r\n2. ')
    // In CodeMirror's Text model, each line break counts as 1 position regardless of lineSeparator.
    expect(crlf.main().head).toBe('1. crlf'.length + 1 + '2. '.length)
  })
})

describe('IME composition guard and Enter-to-send coexistence', () => {
  it('recognizes isComposing and keyCode 229 events', () => {
    expect(isImeKeyEvent({ isComposing: true, keyCode: 13 })).toBe(true)
    expect(isImeKeyEvent({ isComposing: false, keyCode: 229 })).toBe(true)
    expect(isImeKeyEvent({ isComposing: false, keyCode: 13 })).toBe(false)
  })

  it('does not trigger list continuation or newline during IME composition', () => {
    const viaViewFlag = createHarness('1. test', undefined, { composing: true })
    expect(viaViewFlag.run(continueOrderedList)).toBe(false)
    expect(viaViewFlag.run(insertComposerNewline)).toBe(false)
    expect(viaViewFlag.text()).toBe('1. test')

    const viaIsComposing = createHarness('1. test')
    const r1 = viaIsComposing.dispatchKey({ key: 'Enter', isComposing: true })
    expect(r1).toEqual({ handled: false, defaultPrevented: false })
    expect(viaIsComposing.text()).toBe('1. test')

    const r2 = viaIsComposing.dispatchKey({ key: 'Enter', shiftKey: true, isComposing: true })
    expect(r2).toEqual({ handled: false, defaultPrevented: false })
    expect(viaIsComposing.text()).toBe('1. test')

    const r3 = viaIsComposing.dispatchKey({ key: 'Enter', keyCode: 229 })
    expect(r3).toEqual({ handled: false, defaultPrevented: false })
    expect(viaIsComposing.text()).toBe('1. test')

    // Clearing via compositionend/keyup/blur resets the composing keydown flag cleanly.
    orderedListDomEventObservers.compositionend({} as CompositionEvent, viaIsComposing.view)
    expect(viaIsComposing.run(insertComposerNewline)).toBe(true)
    expect(viaIsComposing.text()).toBe('1. test\n2. ')

    // Subsequent normal Shift+Enter after another composing keydown also works cleanly.
    const r4 = viaIsComposing.dispatchKey({ key: 'Enter', keyCode: 229 })
    expect(r4).toEqual({ handled: false, defaultPrevented: false })
    const r5 = viaIsComposing.dispatchKey({ key: 'Enter', shiftKey: true })
    expect(r5).toEqual({ handled: true, defaultPrevented: true })
    expect(viaIsComposing.text()).toBe('1. test\n')
  })

  it('leaves Enter-to-send unaffected while enabling Shift+Enter and mod-enter Enter newlines', () => {
    const send = vi.fn()
    let sendKey: 'enter' | 'mod-enter' = 'enter'

    const h = createHarness('1. first step', undefined, {
      onBeforeKeymap: (event) => {
        if (isImeKeyEvent(event)) return false
        if (event.key !== 'Enter') return false
        const sends = sendKey === 'enter' ? !event.shiftKey && !event.metaKey : event.metaKey
        if (!sends) return false
        event.preventDefault()
        send(h.text())
        return true
      },
    })

    // With sendKey='enter', plain Enter sends and never mutates the list.
    expect(h.dispatchKey({ key: 'Enter' })).toEqual({ handled: true, defaultPrevented: true })
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenLastCalledWith('1. first step')
    expect(h.text()).toBe('1. first step')

    // With sendKey='enter', Shift+Enter inserts the next ordered list item.
    expect(h.dispatchKey({ key: 'Enter', shiftKey: true })).toEqual({
      handled: true,
      defaultPrevented: true,
    })
    expect(send).toHaveBeenCalledTimes(1)
    expect(h.text()).toBe('1. first step\n2. ')

    // With sendKey='mod-enter', plain Enter inserts a newline (here exiting the empty 2. item).
    sendKey = 'mod-enter'
    expect(h.dispatchKey({ key: 'Enter' })).toEqual({ handled: true, defaultPrevented: true })
    expect(send).toHaveBeenCalledTimes(1)
    expect(h.text()).toBe('1. first step\n')

    // With sendKey='mod-enter', Mod+Enter sends without continuing a list.
    expect(h.dispatchKey({ key: 'Enter', metaKey: true })).toEqual({
      handled: true,
      defaultPrevented: true,
    })
    expect(send).toHaveBeenCalledTimes(2)
    expect(h.text()).toBe('1. first step\n')
  })

  it('wires orderedListContinuationObserver and insertComposerNewline into ComposerEditor', () => {
    const editorSource = readFileSync(join(import.meta.dirname, 'editor.tsx'), 'utf8')
    expect(editorSource).toContain('orderedListContinuationObserver')
    expect(editorSource).toContain(
      "{ key: 'Enter', run: insertComposerNewline, shift: insertComposerNewline }",
    )
    expect(editorSource).toContain("standardKeymap.filter((binding) => binding.key !== 'Enter')")
    // Prec.highest domEventHandlers must remain ahead of the keymap so Enter-to-send runs first.
    expect(editorSource.indexOf('EditorView.domEventHandlers')).toBeLessThan(
      editorSource.indexOf('keymap.of(['),
    )
  })
})
