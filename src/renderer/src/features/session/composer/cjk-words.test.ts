import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { deleteGroupBackward, deleteGroupForward } from '@codemirror/commands'
import {
  EditorSelection,
  EditorState,
  RangeSet,
  RangeValue,
  type Extension,
  type Transaction,
} from '@codemirror/state'
import { Direction, EditorView, type Command } from '@codemirror/view'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  cjkWordKeymap,
  cursorCjkWordLeft,
  cursorCjkWordRight,
  deleteCjkWordBackward,
  deleteCjkWordForward,
  findCjkWordBoundary,
  selectCjkWordLeft,
  selectCjkWordRight,
  type AtomicSpan,
} from './cjk-words'

class TestAtom extends RangeValue {}
const ATOM = new TestAtom()

interface TestHarness {
  view: EditorView
  text: () => string
  main: () => { anchor: number; head: number; from: number; to: number }
  ranges: () => Array<{ anchor: number; head: number }>
  lastUserEvent: () => string | undefined
  run: (cmd: Command) => boolean
  runWithFallback: (cmd: Command, fallback: Command) => boolean
}

function createHarness(
  doc: string,
  selection: number | { anchor: number; head?: number } | EditorSelection = doc.length,
  options?: {
    atoms?: readonly AtomicSpan[]
    readOnly?: boolean
    direction?: Direction
  },
): TestHarness {
  const extensions: Extension[] = []
  if (selection instanceof EditorSelection && selection.ranges.length > 1) {
    extensions.push(EditorState.allowMultipleSelections.of(true))
  }
  if (options?.readOnly) extensions.push(EditorState.readOnly.of(true))
  if (options?.atoms && options.atoms.length > 0) {
    const atomSet = RangeSet.of(
      options.atoms.map((a) => ATOM.range(a.from, a.to)),
      true,
    )
    extensions.push(EditorView.atomicRanges.of(() => atomSet))
  }

  let state = EditorState.create({
    doc,
    selection: typeof selection === 'number' ? { anchor: selection } : selection,
    extensions,
  })
  let lastEvent: string | undefined

  const view = {
    get state() {
      return state
    },
    dispatch(tr: Transaction) {
      lastEvent = tr.isUserEvent('delete.backward')
        ? 'delete.backward'
        : tr.isUserEvent('delete.forward')
          ? 'delete.forward'
          : tr.isUserEvent('select')
            ? 'select'
            : undefined
      state = tr.state
    },
    textDirectionAt: () => options?.direction ?? Direction.LTR,
  } as unknown as EditorView

  return {
    view,
    text: () => state.doc.toString(),
    main: () => {
      const m = state.selection.main
      return { anchor: m.anchor, head: m.head, from: m.from, to: m.to }
    },
    ranges: () => state.selection.ranges.map((r) => ({ anchor: r.anchor, head: r.head })),
    lastUserEvent: () => lastEvent,
    run: (cmd) => cmd(view),
    runWithFallback: (cmd, fallback) => cmd(view) || fallback(view),
  }
}

describe('CJK word deletion', () => {
  it('deletes a continuous Chinese sentence word by word backward', () => {
    const h = createHarness('帮我检查一下这个项目的配置文件')
    const steps: string[] = []
    while (h.run(deleteCjkWordBackward)) {
      steps.push(h.text())
    }
    expect(steps).toEqual([
      '帮我检查一下这个项目的配置',
      '帮我检查一下这个项目的',
      '帮我检查一下这个项目',
      '帮我检查一下这个',
      '帮我检查一下',
      '帮我检查',
      '帮我',
      '帮',
      '',
    ])
    expect(h.lastUserEvent()).toBe('delete.backward')
    // At offset 0, returns false to delegate to standardKeymap.
    expect(h.run(deleteCjkWordBackward)).toBe(false)
  })

  it('deletes a continuous Chinese sentence word by word forward', () => {
    const h = createHarness('帮我检查一下这个项目的配置文件', 0)
    const steps: string[] = []
    while (h.run(deleteCjkWordForward)) {
      steps.push(h.text())
    }
    expect(steps).toEqual([
      '我检查一下这个项目的配置文件',
      '检查一下这个项目的配置文件',
      '一下这个项目的配置文件',
      '这个项目的配置文件',
      '项目的配置文件',
      '的配置文件',
      '配置文件',
      '文件',
      '',
    ])
    expect(h.lastUserEvent()).toBe('delete.forward')
    expect(h.run(deleteCjkWordForward)).toBe(false)
  })

  it('deletes a continuous Japanese sentence word by word backward and forward', () => {
    const back = createHarness('これはテストの文章です')
    const backSteps: string[] = []
    while (back.run(deleteCjkWordBackward)) backSteps.push(back.text())
    expect(backSteps).toEqual([
      'これはテストの文章',
      'これはテストの',
      'これはテスト',
      'これは',
      'これ',
      '',
    ])

    const fwd = createHarness('これはテストの文章です', 0)
    const fwdSteps: string[] = []
    while (fwd.run(deleteCjkWordForward)) fwdSteps.push(fwd.text())
    expect(fwdSteps).toEqual([
      'はテストの文章です',
      'テストの文章です',
      'の文章です',
      '文章です',
      'です',
      '',
    ])
  })

  it('handles mid-word carets by deleting only to the current word edge', () => {
    // Caret sits inside the third word (offset 3 of the 6-char Chinese phrase).
    const back = createHarness('帮我检查一下', 3)
    expect(back.run(deleteCjkWordBackward)).toBe(true)
    expect(back.text()).toBe('帮我查一下')
    expect(back.main().head).toBe(2)

    const fwd = createHarness('帮我检查一下', 3)
    expect(fwd.run(deleteCjkWordForward)).toBe(true)
    expect(fwd.text()).toBe('帮我检一下')
    expect(fwd.main().head).toBe(3)
  })

  it('handles mixed CJK, Latin, numbers, spaces, and punctuation with standard fallback', () => {
    // Directly adjacent Latin + CJK ("检查README文件") segments README separately from CJK.
    const mixed = createHarness('检查README文件')
    const mixedSteps: string[] = []
    while (mixed.runWithFallback(deleteCjkWordBackward, deleteGroupBackward)) {
      mixedSteps.push(mixed.text())
    }
    expect(mixedSteps).toEqual(['检查README', '检查', ''])

    // Mixed sentence with spaces and ASCII dotted filename.
    const sentence = createHarness('配置 config.json 的路径')
    const sentenceSteps: string[] = []
    while (sentence.runWithFallback(deleteCjkWordBackward, deleteGroupBackward)) {
      sentenceSteps.push(sentence.text())
    }
    expect(sentenceSteps).toEqual([
      '配置 config.json 的',
      '配置 config.json ',
      '配置 config.',
      '配置 config',
      '配置 ',
      '',
    ])

    // Single trailing space before a CJK word is deleted together with the word,
    // matching CodeMirror's deleteGroupBackward; multiple spaces fall through to CodeMirror.
    const singleSpace = createHarness('帮我检查 ')
    expect(singleSpace.run(deleteCjkWordBackward)).toBe(true)
    expect(singleSpace.text()).toBe('帮我')

    const multiSpace = createHarness('帮我检查  ')
    expect(multiSpace.run(deleteCjkWordBackward)).toBe(false)
    expect(multiSpace.runWithFallback(deleteCjkWordBackward, deleteGroupBackward)).toBe(true)
    expect(multiSpace.text()).toBe('帮我检查')

    // Forward deletion over a single leading space deletes the space and first CJK word.
    const leadingSpace = createHarness(' 帮我检查', 0)
    expect(leadingSpace.run(deleteCjkWordForward)).toBe(true)
    expect(leadingSpace.text()).toBe('我检查')

    // Punctuation falls through to CodeMirror, then resumes CJK segmentation on the next word.
    const punctuated = createHarness('检查一下！')
    expect(punctuated.run(deleteCjkWordBackward)).toBe(false)
    expect(punctuated.runWithFallback(deleteCjkWordBackward, deleteGroupBackward)).toBe(true)
    expect(punctuated.text()).toBe('检查一下')
    expect(punctuated.run(deleteCjkWordBackward)).toBe(true)
    expect(punctuated.text()).toBe('检查')
  })

  it('respects multiline boundaries and delegates newline deletion to CodeMirror', () => {
    const h = createHarness('第一行\n第二行', '第一行\n'.length)
    expect(h.run(deleteCjkWordBackward)).toBe(false)
    expect(h.runWithFallback(deleteCjkWordBackward, deleteGroupBackward)).toBe(true)
    expect(h.text()).toBe('第一行第二行')

    const fwd = createHarness('第一行\n第二行', '第一行'.length)
    expect(fwd.run(deleteCjkWordForward)).toBe(false)
    expect(fwd.runWithFallback(deleteCjkWordForward, deleteGroupForward)).toBe(true)
    expect(fwd.text()).toBe('第一行第二行')
  })

  it('returns false on pure Latin, Korean Hangul, non-empty selections, and read-only editors', () => {
    expect(createHarness('hello world').run(deleteCjkWordBackward)).toBe(false)
    expect(createHarness('hello world', 0).run(deleteCjkWordForward)).toBe(false)
    expect(createHarness('한국어 테스트 문장').run(deleteCjkWordBackward)).toBe(false)
    expect(createHarness('帮我检查一下', { anchor: 2, head: 4 }).run(deleteCjkWordBackward)).toBe(
      false,
    )
    expect(createHarness('帮我检查一下', { anchor: 2, head: 4 }).run(deleteCjkWordForward)).toBe(
      false,
    )
    expect(createHarness('帮我检查一下', 6, { readOnly: true }).run(deleteCjkWordBackward)).toBe(
      false,
    )
  })
})

describe('CJK word cursor movement and Shift selection', () => {
  it('moves backward and forward across Chinese and Japanese word boundaries', () => {
    const zh = createHarness('帮我检查一下这个项目的配置文件')
    const leftPositions: number[] = []
    while (zh.run(cursorCjkWordLeft)) leftPositions.push(zh.main().head)
    expect(leftPositions).toEqual([13, 11, 10, 8, 6, 4, 2, 1, 0])
    expect(zh.run(cursorCjkWordLeft)).toBe(false)

    const rightPositions: number[] = []
    while (zh.run(cursorCjkWordRight)) rightPositions.push(zh.main().head)
    expect(rightPositions).toEqual([1, 2, 4, 6, 8, 10, 11, 13, 15])
    expect(zh.run(cursorCjkWordRight)).toBe(false)

    const ja = createHarness('プロジェクトのREADMEを確認', 0)
    const jaPositions: number[] = []
    while (ja.run(cursorCjkWordRight)) jaPositions.push(ja.main().head)
    expect(jaPositions).toEqual([6, 7, 13, 14, 16])
  })

  it('skips multiple spaces before a CJK word during movement', () => {
    const back = createHarness('帮我检查   ', 7)
    expect(back.run(cursorCjkWordLeft)).toBe(true)
    expect(back.main().head).toBe(2)

    const fwd = createHarness('   帮我检查', 0)
    expect(fwd.run(cursorCjkWordRight)).toBe(true)
    expect(fwd.main().head).toBe(4)
  })

  it('extends and shrinks selections with Shift+word navigation', () => {
    const h = createHarness('帮我检查配置文件')
    expect(h.run(selectCjkWordLeft)).toBe(true)
    expect(h.main()).toEqual({ anchor: 8, head: 6, from: 6, to: 8 })
    expect(h.run(selectCjkWordLeft)).toBe(true)
    expect(h.main()).toEqual({ anchor: 8, head: 4, from: 4, to: 8 })
    // Reversing direction shrinks the selection back by one word.
    expect(h.run(selectCjkWordRight)).toBe(true)
    expect(h.main()).toEqual({ anchor: 8, head: 6, from: 6, to: 8 })
    expect(h.run(selectCjkWordRight)).toBe(true)
    expect(h.main()).toEqual({ anchor: 8, head: 8, from: 8, to: 8 })
  })

  it('returns false on non-empty selections for non-Shift cursor movement (delegating collapse)', () => {
    const h = createHarness('帮我检查一下', { anchor: 2, head: 6 })
    expect(h.run(cursorCjkWordLeft)).toBe(false)
    expect(h.run(cursorCjkWordRight)).toBe(false)
  })

  it('returns false on pure Latin text for cursor and selection commands', () => {
    const h = createHarness('hello world', 11)
    expect(h.run(cursorCjkWordLeft)).toBe(false)
    expect(h.run(selectCjkWordLeft)).toBe(false)
    const start = createHarness('hello world', 0)
    expect(start.run(cursorCjkWordRight)).toBe(false)
    expect(start.run(selectCjkWordRight)).toBe(false)
  })

  it('supports multiple cursors mixing CJK, Latin, and non-empty selections', () => {
    const del = createHarness(
      '帮我检查\nhello world\nkeep',
      EditorSelection.create([
        EditorSelection.cursor(4),
        EditorSelection.cursor(16),
        EditorSelection.range(17, 21),
      ]),
    )
    expect(del.run(deleteCjkWordBackward)).toBe(true)
    expect(del.text()).toBe('帮我\nhello \n')
    expect(del.ranges()).toEqual([
      { anchor: 2, head: 2 },
      { anchor: 9, head: 9 },
      { anchor: 10, head: 10 },
    ])

    const move = createHarness(
      '帮我检查\nhello world',
      EditorSelection.create([EditorSelection.cursor(4), EditorSelection.cursor(16)]),
    )
    expect(move.run(cursorCjkWordLeft)).toBe(true)
    expect(move.ranges()).toEqual([
      { anchor: 2, head: 2 },
      { anchor: 11, head: 11 },
    ])

    const sel = createHarness(
      '帮我检查\nhello world',
      EditorSelection.create([EditorSelection.cursor(4), EditorSelection.cursor(16)]),
    )
    expect(sel.run(selectCjkWordLeft)).toBe(true)
    expect(sel.ranges()).toEqual([
      { anchor: 4, head: 2 },
      { anchor: 16, head: 11 },
    ])
  })

  it('handles emoji surrogate pairs and ideographic spaces without splitting clusters', () => {
    const emoji = createHarness('😀你好世界')
    expect(emoji.run(deleteCjkWordBackward)).toBe(true)
    expect(emoji.text()).toBe('😀你好')
    expect(emoji.run(deleteCjkWordBackward)).toBe(true)
    expect(emoji.text()).toBe('😀')
    // Emoji alone is non-Word, so deletion delegates to CodeMirror cleanly.
    expect(emoji.run(deleteCjkWordBackward)).toBe(false)

    // Ideographic space (\u3000) is crossed during movement, while deletion leaves it to CodeMirror.
    const fullSpace = createHarness('你好\u3000世界', 3)
    expect(fullSpace.run(cursorCjkWordLeft)).toBe(true)
    expect(fullSpace.main().head).toBe(0)
    expect(createHarness('你好\u3000世界', 3).run(deleteCjkWordBackward)).toBe(false)
  })
})

describe('Atomic ranges / chips preservation', () => {
  it('never enters or splits an atomic chip adjacent to CJK text', () => {
    // Atomic mention chip [2, 10) sits directly between leading and trailing CJK words.
    const doc = '检查@中文文件.ts配置文件'
    const atoms: AtomicSpan[] = [{ from: 2, to: 10 }]

    // Caret right after chip moving/deleting left delegates to CodeMirror so the chip stays whole.
    expect(createHarness(doc, 10, { atoms }).run(deleteCjkWordBackward)).toBe(false)
    expect(createHarness(doc, 10, { atoms }).run(cursorCjkWordLeft)).toBe(false)

    // Caret right before chip moving/deleting right delegates to CodeMirror.
    expect(createHarness(doc, 2, { atoms }).run(deleteCjkWordForward)).toBe(false)
    expect(createHarness(doc, 2, { atoms }).run(cursorCjkWordRight)).toBe(false)

    // Deleting CJK text after the chip stops cleanly at the chip's right edge (10).
    const afterChip = createHarness(doc, doc.length, { atoms })
    expect(afterChip.run(deleteCjkWordBackward)).toBe(true)
    expect(afterChip.text()).toBe('检查@中文文件.ts配置')
    expect(afterChip.run(deleteCjkWordBackward)).toBe(true)
    expect(afterChip.text()).toBe('检查@中文文件.ts')
    expect(afterChip.main().head).toBe(10)
    // Next backward step hits the atomic chip boundary and falls through.
    expect(afterChip.run(deleteCjkWordBackward)).toBe(false)

    // Moving right through CJK before the chip stops at the chip's left edge (2).
    const beforeChip = createHarness(doc, 0, { atoms })
    expect(beforeChip.run(cursorCjkWordRight)).toBe(true)
    expect(beforeChip.main().head).toBe(2)
    expect(beforeChip.run(cursorCjkWordRight)).toBe(false)
  })

  it('does not cross an atomic chip even when it ends with word characters (URL or skill chip)', () => {
    // URL chip [2, 21) ends with word characters ("com") directly adjacent to trailing CJK text.
    const doc = '帮我https://example.com配置文件'
    const atoms: AtomicSpan[] = [{ from: 2, to: 21 }]

    const h = createHarness(doc, 23, { atoms }) // caret between the two trailing CJK words
    expect(h.run(deleteCjkWordBackward)).toBe(true)
    expect(h.text()).toBe('帮我https://example.com文件')
    expect(h.main().head).toBe(21)

    // Caret separated from chip by a space still falls through when crossing space reaches the chip.
    const spaced = '帮我@file.ts 配置文件'
    const spacedAtoms: AtomicSpan[] = [{ from: 2, to: 10 }]
    expect(createHarness(spaced, 11, { atoms: spacedAtoms }).run(deleteCjkWordBackward)).toBe(false)
    expect(createHarness(spaced, 11, { atoms: spacedAtoms }).run(cursorCjkWordLeft)).toBe(false)
  })

  it('returns null if a position is already inside an atomic range', () => {
    const state = EditorState.create({ doc: '检查@中文文件.ts配置' })
    expect(findCjkWordBoundary(state, 5, false, 'delete', [{ from: 2, to: 10 }])).toBeNull()
    expect(findCjkWordBoundary(state, 5, true, 'move', [{ from: 2, to: 10 }])).toBeNull()
  })
})

describe('Intl.Segmenter graceful fallback and keymap wiring', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('returns false cleanly when Intl.Segmenter is unavailable', () => {
    vi.stubGlobal('Intl', { ...Intl, Segmenter: undefined })
    const h = createHarness('帮我检查一下')
    expect(h.run(deleteCjkWordBackward)).toBe(false)
    expect(h.run(cursorCjkWordLeft)).toBe(false)
    expect(h.run(selectCjkWordLeft)).toBe(false)
  })

  it('defines macOS Option and Windows/Linux Ctrl bindings ahead of standardKeymap in editor.tsx', () => {
    expect(cjkWordKeymap).toEqual([
      expect.objectContaining({
        key: 'Mod-ArrowLeft',
        mac: 'Alt-ArrowLeft',
        run: cursorCjkWordLeft,
        shift: selectCjkWordLeft,
        preventDefault: true,
      }),
      expect.objectContaining({
        key: 'Mod-ArrowRight',
        mac: 'Alt-ArrowRight',
        run: cursorCjkWordRight,
        shift: selectCjkWordRight,
        preventDefault: true,
      }),
      expect.objectContaining({
        key: 'Mod-Backspace',
        mac: 'Alt-Backspace',
        run: deleteCjkWordBackward,
        preventDefault: true,
      }),
      expect.objectContaining({
        key: 'Mod-Delete',
        mac: 'Alt-Delete',
        run: deleteCjkWordForward,
        preventDefault: true,
      }),
    ])

    const editorSource = readFileSync(join(import.meta.dirname, 'editor.tsx'), 'utf8')
    const cjkIdx = editorSource.indexOf('...cjkWordKeymap')
    const stdIdx = editorSource.indexOf('...standardKeymap')
    expect(cjkIdx).toBeGreaterThan(-1)
    expect(stdIdx).toBeGreaterThan(cjkIdx)
  })
})
