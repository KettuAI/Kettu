import { describe, expect, it } from 'vitest'
import { RUNTIME_VERSION } from '../artifact-capabilities'
import {
  applyDocKept,
  DOC_DIAGRAM_CHARS,
  DOC_KEPT_CHARS,
  DOC_TEXT_CHARS,
  docKeptOf,
  hashDocumentText,
} from './document-sheet'
import { DECK_NOTES_CHARS, mergeDeckKept, resolveDeckKept } from './deck-sheet'
import {
  BOOK_KEPT_CHARS,
  BOOK_START_CHARS,
  fitBookLayout,
  sameBookCell,
  type BookReport,
} from './workbook-sheet'
import { MAX_ARTIFACT_SCROLL_PX } from '../artifact-scroll'
import {
  COPY_MESSAGE_BYTES,
  pageMessageLimit,
  MESSAGE_BYTES,
  MAX_MULTI_SELECT,
  SNIPPET_CHARS,
  parseSelectMessage,
  selectRate,
  isModeKey,
} from './page-messages'

const keyMessage = (extra: Record<string, unknown>) => ({
  v: RUNTIME_VERSION,
  id: 'k1',
  kind: 'select',
  channel: 'channel-0001',
  selection: null,
  ...extra,
})

describe('a key a page passes on', () => {
  it('reads one of the keys the viewer steps with', () => {
    expect(parseSelectMessage(keyMessage({ key: 'ArrowRight' }))?.key).toBe('ArrowRight')
    expect(parseSelectMessage(keyMessage({ key: 'g' }))?.key).toBe('g')
  })

  it('reads the keys that change the mode', () => {
    for (const key of ['v', 'c', 'e']) {
      expect(parseSelectMessage(keyMessage({ key }))?.key).toBe(key)
      expect(isModeKey(key)).toBe(true)
    }
    expect(isModeKey('g')).toBe(false)
    expect(parseSelectMessage(keyMessage({ key: 'V' }))).toBeNull()
  })

  it('drops any other key', () => {
    expect(parseSelectMessage(keyMessage({ key: 'Enter' }))).toBeNull()
    expect(parseSelectMessage(keyMessage({ key: 'G' }))).toBeNull()
    expect(parseSelectMessage(keyMessage({ key: 1 }))).toBeNull()
  })

  it('never comes with a pick or a located element', () => {
    const picked = {
      path: 'index.html',
      src: 0,
      tag: 'div',
      text: '',
      textOnly: false,
      style: {},
    }
    expect(parseSelectMessage(keyMessage({ key: 'Escape', selection: picked }))).toBeNull()
    expect(
      parseSelectMessage(keyMessage({ key: 'Escape', located: { src: 0, box: null } })),
    ).toBeNull()
  })

  it('leaves a message without a key as it was', () => {
    expect(parseSelectMessage(keyMessage({}))).not.toHaveProperty('key')
  })
})

describe('a pin a pick landed on', () => {
  it('reads the pin by its number', () => {
    expect(parseSelectMessage(keyMessage({ pin: 3 }))?.pin).toBe(3)
  })

  it('drops a pin that is no number or comes with a pick', () => {
    expect(parseSelectMessage(keyMessage({ pin: 0 }))).toBeNull()
    expect(parseSelectMessage(keyMessage({ pin: '3' }))).toBeNull()
    expect(parseSelectMessage(keyMessage({ pin: 2, key: 'g' }))).toBeNull()
  })
})

describe('text typed in place', () => {
  it('reads the text and whether typing ended', () => {
    expect(parseSelectMessage(keyMessage({ typed: { text: 'Hi', done: true } }))?.typed).toEqual({
      text: 'Hi',
      done: true,
    })
  })

  it('drops text that is too long or malformed', () => {
    expect(
      parseSelectMessage(keyMessage({ typed: { text: 'x'.repeat(10_001), done: false } })),
    ).toBeNull()
    expect(parseSelectMessage(keyMessage({ typed: { text: 1, done: false } }))).toBeNull()
    expect(parseSelectMessage(keyMessage({ typed: 'Hi' }))).toBeNull()
  })
})

describe('the ancestors of a pick', () => {
  it('keeps only tag names', () => {
    const picked = {
      path: 'index.html',
      src: 0,
      tag: 'h1',
      text: '',
      textOnly: true,
      style: {},
      ancestors: ['main', 'Bad Tag', 'header'],
    }
    expect(parseSelectMessage(keyMessage({ selection: picked }))?.selection?.ancestors).toEqual([
      'main',
      'header',
    ])
  })

  it('reads an optional viewport bounding box on a pick and ignores malformed ones', () => {
    const withBox = {
      path: 'index.html',
      src: 12,
      tag: 'div',
      text: 'Card',
      textOnly: false,
      style: {},
      box: { x: 40, y: -20, width: 320, height: 180 },
    }
    expect(parseSelectMessage(keyMessage({ selection: withBox }))?.selection?.box).toEqual({
      x: 40,
      y: -20,
      width: 320,
      height: 180,
    })

    const badBox = { ...withBox, box: { x: 0, y: 0, width: -10, height: 20 } }
    expect(parseSelectMessage(keyMessage({ selection: badBox }))?.selection?.box).toBeUndefined()
  })

  it('reads scriptedText, domText, and version on a pick and ignores malformed values', () => {
    const base = {
      path: 'index.html',
      src: 42,
      tag: 'span',
      text: 'Hello',
      textOnly: true,
      style: {},
    }
    const longHead = 'a'.repeat(SNIPPET_CHARS)
    const parsed = parseSelectMessage(
      keyMessage({
        selection: {
          ...base,
          scriptedText: true,
          domText: { head: longHead, length: SNIPPET_CHARS + 50 },
          version: 7,
        },
      }),
    )?.selection
    expect(parsed?.scriptedText).toBe(true)
    expect(parsed?.domText).toEqual({ head: longHead, length: SNIPPET_CHARS + 50 })
    expect(parsed?.version).toBe(7)

    const emptyDom = parseSelectMessage(
      keyMessage({
        selection: { ...base, domText: { head: '', length: 0 } },
      }),
    )?.selection
    expect(emptyDom?.domText).toEqual({ head: '', length: 0 })
    expect(emptyDom?.scriptedText).toBeUndefined()

    const malformed = parseSelectMessage(
      keyMessage({
        selection: {
          ...base,
          scriptedText: 'yes',
          domText: { head: 'short', length: 99 },
          version: 0,
        },
      }),
    )?.selection
    expect(malformed?.scriptedText).toBeUndefined()
    expect(malformed?.domText).toBeUndefined()
    expect(malformed?.version).toBeUndefined()
  })
})

describe('pin bounding box and live anchor bounds', () => {
  it('reads an optional pinBox alongside a pin pick and rejects stray or invalid pinBox', () => {
    const parsed = parseSelectMessage(
      keyMessage({ pin: 2, pinBox: { x: 100, y: 80, width: 240, height: 90 } }),
    )
    expect(parsed?.pin).toBe(2)
    expect(parsed?.pinBox).toEqual({ x: 100, y: 80, width: 240, height: 90 })

    expect(
      parseSelectMessage(keyMessage({ pinBox: { x: 0, y: 0, width: 10, height: 10 } })),
    ).toBeNull()
    expect(
      parseSelectMessage(keyMessage({ pin: 2, pinBox: { x: 0, y: 0, width: -1, height: 10 } })),
    ).toBeNull()
  })

  it('reads live anchor rect updates including offscreen negative coordinates and null box', () => {
    expect(
      parseSelectMessage(
        keyMessage({
          anchor: {
            box: { x: 24, y: -420, width: 300, height: 200 },
            viewport: { width: 1024, height: 768 },
          },
        }),
      )?.anchor,
    ).toEqual({
      box: { x: 24, y: -420, width: 300, height: 200 },
      viewport: { width: 1024, height: 768 },
    })

    expect(
      parseSelectMessage(
        keyMessage({
          anchor: { box: null, viewport: { width: 800, height: 600 } },
        }),
      )?.anchor,
    ).toEqual({
      box: null,
      viewport: { width: 800, height: 600 },
    })
  })

  it('rejects malformed or mixed anchor messages', () => {
    expect(
      parseSelectMessage(
        keyMessage({
          anchor: {
            box: { x: 0, y: 0, width: 10, height: 10 },
            viewport: { width: -1, height: 600 },
          },
        }),
      ),
    ).toBeNull()
    expect(
      parseSelectMessage(
        keyMessage({
          pin: 1,
          anchor: { box: null, viewport: { width: 800, height: 600 } },
        }),
      ),
    ).toBeNull()
    expect(
      parseSelectMessage(
        keyMessage({
          key: 'Escape',
          anchor: { box: null, viewport: { width: 800, height: 600 } },
        }),
      ),
    ).toBeNull()
  })
})

describe('multi-element marquee selections', () => {
  const sampleItem = (src: number | null, tag = 'article', text = 'Card') => ({
    path: 'index.html',
    src,
    tag,
    text,
    textOnly: false,
    style: {},
    box: { x: 20, y: 40, width: 200, height: 100 },
  })

  it('parses a valid selections array including script-created elements with null src', () => {
    const parsed = parseSelectMessage(
      keyMessage({
        selections: [sampleItem(10, 'article', 'Card 1'), sampleItem(null, 'button', 'Action')],
      }),
    )
    expect(parsed?.selection).toBeNull()
    expect(parsed?.selections).toHaveLength(2)
    expect(parsed?.selections?.[0]).toMatchObject({
      src: 10,
      tag: 'article',
      text: 'Card 1',
      box: { x: 20, y: 40, width: 200, height: 100 },
    })
    expect(parsed?.selections?.[1]).toMatchObject({ src: null, tag: 'button', text: 'Action' })
  })

  it('rejects empty, oversized, malformed, or mixed selections messages', () => {
    expect(parseSelectMessage(keyMessage({ selections: [] }))).toBeNull()
    expect(
      parseSelectMessage(
        keyMessage({
          selections: Array.from({ length: MAX_MULTI_SELECT + 1 }, (_, i) => sampleItem(i)),
        }),
      ),
    ).toBeNull()
    expect(parseSelectMessage(keyMessage({ selections: [null] }))).toBeNull()
    expect(
      parseSelectMessage(keyMessage({ selection: sampleItem(1), selections: [sampleItem(2)] })),
    ).toBeNull()
    expect(parseSelectMessage(keyMessage({ selections: [sampleItem(1)], pin: 1 }))).toBeNull()
    expect(
      parseSelectMessage(
        keyMessage({
          selections: [sampleItem(1)],
          anchor: { box: null, viewport: { width: 800, height: 600 } },
        }),
      ),
    ).toBeNull()
  })
})

describe('document viewer selections', () => {
  it('keeps the selected occurrence of repeated words and accepts older viewers', () => {
    const doc = {
      t: 'select',
      at: 12,
      tag: 'p',
      text: 'One. Two.',
      quote: '.',
      box: { x: 5, y: 6, width: 7, height: 8 },
    }
    const hash = hashDocumentText(doc.quote)
    const selected = { ...doc, quoteRange: { from: 8, to: 9, hash } }
    expect(parseSelectMessage(keyMessage({ doc: selected }))?.doc).toEqual(selected)
    expect(parseSelectMessage(keyMessage({ doc }))?.doc).toEqual(doc)
    for (const quoteRange of [
      { from: -1, to: 1, hash },
      { from: 8, to: 8, hash },
      { from: 0, to: 1.5, hash },
      { from: 8, to: 9, hash: 'invalid' },
    ]) {
      expect(parseSelectMessage(keyMessage({ doc: { ...doc, quoteRange } }))).toBeNull()
    }
  })
})

describe('document viewer diagram and image preview reports', () => {
  it('accepts valid diagram and images/ reports and normalizes relative image paths', () => {
    expect(
      parseSelectMessage(keyMessage({ doc: { t: 'diagram', code: 'flowchart LR\n  A --> B' } }))
        ?.doc,
    ).toEqual({ t: 'diagram', code: 'flowchart LR\n  A --> B' })

    expect(
      parseSelectMessage(
        keyMessage({
          doc: { t: 'image', src: './images/sub/q4%20chart.png?v=1', alt: '  Quarterly\nchart  ' },
        }),
      )?.doc,
    ).toEqual({ t: 'image', src: 'images/sub/q4 chart.png', alt: 'Quarterly chart' })

    const longAlt = 'x'.repeat(DOC_TEXT_CHARS + 20)
    expect(
      parseSelectMessage(keyMessage({ doc: { t: 'image', src: 'images/a.jpg', alt: longAlt } }))
        ?.doc,
    ).toEqual({ t: 'image', src: 'images/a.jpg', alt: 'x'.repeat(DOC_TEXT_CHARS) })
  })

  it('rejects empty/oversized diagrams and disallowed or traversal image paths', () => {
    expect(parseSelectMessage(keyMessage({ doc: { t: 'diagram', code: '   ' } }))).toBeNull()
    expect(
      parseSelectMessage(
        keyMessage({ doc: { t: 'diagram', code: 'a'.repeat(DOC_DIAGRAM_CHARS + 1) } }),
      ),
    ).toBeNull()
    expect(parseSelectMessage(keyMessage({ doc: { t: 'diagram', code: 123 } }))).toBeNull()

    for (const badSrc of [
      '../secret.png',
      'images/../secret.png',
      '/etc/passwd.png',
      'https://example.com/chart.png',
      'images/vector.svg',
      'document.md',
      'images/',
      '',
    ]) {
      expect(
        parseSelectMessage(keyMessage({ doc: { t: 'image', src: badSrc, alt: 'chart' } })),
      ).toBeNull()
    }
    expect(
      parseSelectMessage(keyMessage({ doc: { t: 'image', src: 'images/a.png', alt: 42 } })),
    ).toBeNull()
  })
})

describe('cells a sheet viewer reports as copied', () => {
  const copied = (book: unknown) => parseSelectMessage(keyMessage({ book }))?.book

  it('takes text with a table, text alone and neither, and only text', () => {
    for (const book of [
      { t: 'copy', text: 'a\tb', html: '<table></table>' },
      { t: 'copy', text: 'a\tb', html: null },
      { t: 'copy', text: null, html: null },
    ]) {
      expect(copied({ ...book, more: 1 })).toEqual(book)
    }
    expect(copied({ t: 'copy', text: null, html: '<table></table>' })).toBeUndefined()
    expect(copied({ t: 'copy', text: 'a', html: 1 })).toBeUndefined()
    expect(copied({ t: 'copy', text: ['a'], html: null })).toBeUndefined()
  })

  it('gives only them more room than another message', () => {
    expect(pageMessageLimit(keyMessage({ book: { t: 'copy' } }))).toBe(COPY_MESSAGE_BYTES)
    expect(pageMessageLimit(keyMessage({ book: { t: 'save' } }))).toBe(MESSAGE_BYTES)
    expect(pageMessageLimit(keyMessage({ doc: { t: 'copy' } }))).toBe(MESSAGE_BYTES)
    expect(pageMessageLimit(null)).toBe(MESSAGE_BYTES)
  })
})

describe('comment pin hover, repin, and sheet cell hit reports', () => {
  it('parses hoverPin and repinned select messages and rejects malformed shapes', () => {
    expect(
      parseSelectMessage(
        keyMessage({ hoverPin: { n: 2, box: { x: 10, y: 20, width: 22, height: 22 } } }),
      )?.hoverPin,
    ).toEqual({ n: 2, box: { x: 10, y: 20, width: 22, height: 22 } })
    expect(parseSelectMessage(keyMessage({ hoverPin: null }))?.hoverPin).toBeNull()
    expect(
      parseSelectMessage(
        keyMessage({ hoverPin: { n: 0, box: { x: 0, y: 0, width: 1, height: 1 } } }),
      ),
    ).toBeNull()

    expect(
      parseSelectMessage(keyMessage({ repinned: { n: 3, selection: null } }))?.repinned,
    ).toEqual({ n: 3, selection: null })
    expect(parseSelectMessage(keyMessage({ repinned: { n: -1, selection: null } }))).toBeNull()
  })

  it('parses workbook cell hit reports for drag-to-repin and rejects ranges or invalid cells', () => {
    expect(
      parseSelectMessage(keyMessage({ book: { t: 'hit', seq: 1, sheet: 0, cell: 'B4' } }))?.book,
    ).toEqual({ t: 'hit', seq: 1, sheet: 0, cell: 'B4' })
    expect(
      parseSelectMessage(keyMessage({ book: { t: 'hit', seq: 2, sheet: 1, cell: null } }))?.book,
    ).toEqual({ t: 'hit', seq: 2, sheet: 1, cell: null })
    expect(
      parseSelectMessage(keyMessage({ book: { t: 'hit', seq: 3, sheet: 0, cell: 'A1:B2' } })),
    ).toBeNull()
  })
})

describe('sheet viewer save reports with kept spans', () => {
  const validKept = {
    version: 3,
    at: 42,
    was: '10',
    now: '99',
    hash: '0123456789abcdef',
    autoSave: true,
  }

  it('accepts valid kept spans, null kept, and omitted kept on book save reports', () => {
    expect(
      parseSelectMessage(
        keyMessage({
          book: { t: 'save', state: 'editing', version: null, undo: false, kept: validKept },
        }),
      )?.book,
    ).toEqual({ t: 'save', state: 'editing', version: null, undo: false, kept: validKept })

    expect(
      parseSelectMessage(
        keyMessage({
          book: { t: 'save', state: 'saved', version: 4, undo: true, kept: null },
        }),
      )?.book,
    ).toEqual({ t: 'save', state: 'saved', version: 4, undo: true, kept: null })

    expect(
      parseSelectMessage(
        keyMessage({
          book: { t: 'save', state: 'saving', version: null, undo: false },
        }),
      )?.book,
    ).toEqual({ t: 'save', state: 'saving', version: null, undo: false })
  })

  it('drops malformed or oversized kept spans to null without dropping the save report', () => {
    for (const bad of [
      { ...validKept, version: 0 },
      { ...validKept, at: -1 },
      { ...validKept, hash: 'not-a-hash' },
      { ...validKept, now: 'x'.repeat(BOOK_KEPT_CHARS + 1) },
      { ...validKept, autoSave: 'yes' },
      'invalid',
    ]) {
      expect(
        parseSelectMessage(
          keyMessage({
            book: { t: 'save', state: 'editing', version: null, undo: false, kept: bad },
          }),
        )?.book,
      ).toEqual({ t: 'save', state: 'editing', version: null, undo: false, kept: null })
    }
  })
})

describe('the cell a workbook selection reports', () => {
  const bytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).length
  const layout = (input: string) => ({
    t: 'layout' as const,
    version: 1,
    sheets: ['Sheet1'],
    sheet: 0,
    selection: { range: 'B1', cell: 'B1', input, stats: null },
    places: [],
  })
  /** What the window learns of a B1 that holds `input`; nothing of a report over the size limit. */
  const seen = (input: string) => {
    const book: BookReport = fitBookLayout(layout(input), MESSAGE_BYTES - 2_048, bytes)
    const message = keyMessage({ book })
    if (bytes(message) > MESSAGE_BYTES) return null
    const parsed = parseSelectMessage(message)?.book
    return parsed?.t === 'layout' ? parsed.selection : null
  }

  it.each([8_192, 8_193, 32_767])('follows to a cell of %i characters, whole', (length) => {
    const input = 'x'.repeat(length)
    expect(seen(input)).toEqual({ range: 'B1', cell: 'B1', input, stats: null })
  })

  it.each([
    ['more than a cell may hold', 'x'.repeat(32_768)],
    ['more bytes than a report may take', '\u8868'.repeat(32_767)],
    ['characters of two units at the cut', 'x' + '\u{1f600}'.repeat(16_383)],
  ])('follows to a cell of %s, with its start marked as cut', (_, input) => {
    const selection = seen(input)
    expect(selection).toMatchObject({ range: 'B1', cell: 'B1', cut: true })
    expect(input.startsWith(selection!.input)).toBe(true)
    expect(selection!.input.length).toBeGreaterThanOrEqual(BOOK_START_CHARS - 1)
    expect(selection!.input).not.toMatch(/[\ud800-\udbff]$/)
  })

  it('still follows when a page reports too long an input itself', () => {
    const parsed = parseSelectMessage(keyMessage({ book: layout('x'.repeat(40_000)) }))?.book
    expect(parsed).toMatchObject({ selection: { cell: 'B1', cut: true } })
  })

  it('writes only into the cell the bar showed', () => {
    const shown = { sheet: 'Sheet1', was: 'old' }
    expect(sameBookCell(shown, { sheet: 'Sheet1', held: 'old' })).toBe(true)
    expect(sameBookCell(shown, { sheet: 'Sheet1', held: 'other' })).toBe(false)
    expect(sameBookCell(shown, { sheet: 'Sheet2', held: 'old' })).toBe(false)
    expect(sameBookCell({ sheet: null, was: null }, { sheet: 'Sheet2', held: 'x' })).toBe(true)
  })

  it('takes a cell left unwritten only with its address', () => {
    const report = (cell: unknown) =>
      parseSelectMessage(keyMessage({ book: { t: 'unwritten', cell } }))?.book
    expect(report('A1')).toEqual({ t: 'unwritten', cell: 'A1' })
    expect(report('A1:B2')).toBeUndefined()
    expect(report(7)).toBeUndefined()
  })
})

describe('document and deck kept-edit protocol and reconciliation', () => {
  it('accepts document save kept spans with optional version, hash, and autoSave and drops malformed ones', () => {
    const kept = docKeptOf('# Title\n\nOld text\n', '# Title\n\nNew text\n', 2, true)!
    expect(kept.version).toBe(2)
    expect(kept.autoSave).toBe(true)
    expect(kept.hash).toMatch(/^[0-9a-f]{16}$/)

    expect(
      parseSelectMessage(
        keyMessage({
          doc: { t: 'save', state: 'editing', version: 2, undo: true, kept },
        }),
      )?.doc,
    ).toEqual({ t: 'save', state: 'editing', version: 2, undo: true, kept })

    // Legacy kept payloads without version/hash/autoSave remain valid.
    expect(
      parseSelectMessage(
        keyMessage({
          doc: {
            t: 'save',
            state: 'failed',
            version: null,
            undo: false,
            kept: { at: 0, was: 'a', now: 'b' },
          },
        }),
      )?.doc,
    ).toEqual({
      t: 'save',
      state: 'failed',
      version: null,
      undo: false,
      kept: { at: 0, was: 'a', now: 'b' },
    })

    for (const bad of [
      { ...kept, version: 0 },
      { ...kept, hash: 'bad-hash' },
      { ...kept, autoSave: 'yes' },
      { ...kept, now: 'x'.repeat(DOC_KEPT_CHARS + 1) },
    ]) {
      expect(
        parseSelectMessage(
          keyMessage({
            doc: { t: 'save', state: 'editing', version: 2, undo: true, kept: bad },
          }),
        )?.doc,
      ).toEqual({ t: 'save', state: 'editing', version: 2, undo: true, kept: null })
    }
  })

  it('reconciles document kept spans across already-saved, patchable, and diverged versions', () => {
    const base = '# Spec\n\nOriginal paragraph.\n'
    const edited = '# Spec\n\nUpdated paragraph.\n'
    const kept = docKeptOf(base, edited, 3, true)!

    expect(applyDocKept({ version: 4, text: edited }, kept)).toEqual({ kind: 'already-saved' })
    expect(applyDocKept({ version: 3, text: base }, kept)).toEqual({
      kind: 'patched',
      text: edited,
    })
    expect(applyDocKept({ version: 4, text: '# Spec\n\nAgent rewrite.\n' }, kept)).toEqual({
      kind: 'conflict',
    })
    // Same base text at a newer version after another change must not silently auto-overwrite.
    expect(applyDocKept({ version: 4, text: base }, kept)).toEqual({ kind: 'conflict' })
  })

  it('parses deck kept entries with version/autoSave and reconciles speaker notes cleanly', () => {
    const noteKept = {
      path: ['slides', 0, 'notes'] as (string | number)[],
      text: 'Remember Q4 metrics',
      version: 2,
      autoSave: true,
    }
    expect(
      parseSelectMessage(
        keyMessage({
          deck: { t: 'save', state: 'editing', version: 2, undo: false, kept: [noteKept] },
        }),
      )?.deck,
    ).toEqual({ t: 'save', state: 'editing', version: 2, undo: false, kept: [noteKept] })

    // Malformed version/autoSave or oversized text entries are dropped from the kept list.
    expect(
      parseSelectMessage(
        keyMessage({
          deck: {
            t: 'save',
            state: 'editing',
            version: 2,
            undo: false,
            kept: [
              { ...noteKept, version: 0 },
              { ...noteKept, autoSave: 'true' },
              { ...noteKept, text: 'x'.repeat(DECK_NOTES_CHARS + 1) },
            ],
          },
        }),
      )?.deck,
    ).toEqual({ t: 'save', state: 'editing', version: 2, undo: false, kept: [] })

    const readNotes = (notes: string | undefined) => (path: readonly (string | number)[]) => {
      if (path.length === 3 && path[0] === 'slides' && path[1] === 0 && path[2] === 'notes') {
        return { exists: true, text: notes ?? '' }
      }
      return { exists: false, text: '' }
    }

    // Unmount flush already landed on version 3.
    expect(resolveDeckKept(3, readNotes('Remember Q4 metrics'), [noteKept])).toEqual({
      kind: 'already-saved',
    })
    // Clearing notes matches undefined/empty notes after flush.
    const clearedNote = { path: ['slides', 0, 'notes'], text: '   ', version: 2, autoSave: true }
    expect(resolveDeckKept(3, readNotes(undefined), [clearedNote])).toEqual({
      kind: 'already-saved',
    })
    // Flush did not land yet: still on version 2, applies with autoSave.
    expect(resolveDeckKept(2, readNotes('Old notes'), [noteKept])).toEqual({
      kind: 'apply',
      items: [noteKept],
      autoSave: true,
    })
    // Newer version diverged with different notes: report conflict rather than overwriting.
    expect(resolveDeckKept(3, readNotes('Agent edited notes'), [noteKept])).toEqual({
      kind: 'conflict',
      items: [{ ...noteKept, autoSave: false }],
    })

    // Merging host-side speaker notes replaces an older entry for the same path.
    const merged = mergeDeckKept(
      [
        { path: ['slides', 0, 'title'], text: 'Intro', version: 2, autoSave: true },
        { path: ['slides', 0, 'notes'], text: 'Draft 1', version: 2, autoSave: true },
      ],
      noteKept,
    )
    expect(merged).toEqual([
      { path: ['slides', 0, 'title'], text: 'Intro', version: 2, autoSave: true },
      noteKept,
    ])
  })
})

describe('document scroll reports', () => {
  it('accepts valid HTML scroll offsets and rounds fractional coordinates', () => {
    expect(
      parseSelectMessage(
        keyMessage({ scroll: { path: 'pages/about.html', x: 12.346, y: 1480.25 } }),
      )?.scroll,
    ).toEqual({
      path: 'pages/about.html',
      x: 12.35,
      y: 1480.25,
    })
  })

  it('rejects malformed paths, out-of-range offsets, and mixed select payloads', () => {
    expect(
      parseSelectMessage(keyMessage({ scroll: { path: '../secret.html', x: 0, y: 100 } })),
    ).toBeNull()
    expect(
      parseSelectMessage(keyMessage({ scroll: { path: 'data.json', x: 0, y: 100 } })),
    ).toBeNull()
    expect(
      parseSelectMessage(keyMessage({ scroll: { path: 'index.html', x: -1, y: 100 } })),
    ).toBeNull()
    expect(
      parseSelectMessage(
        keyMessage({ scroll: { path: 'index.html', x: 0, y: MAX_ARTIFACT_SCROLL_PX + 1 } }),
      ),
    ).toBeNull()
    expect(
      parseSelectMessage(keyMessage({ scroll: { path: 'index.html', x: Number.NaN, y: 100 } })),
    ).toBeNull()
    expect(
      parseSelectMessage(
        keyMessage({
          key: 'Escape',
          scroll: { path: 'index.html', x: 0, y: 100 },
        }),
      ),
    ).toBeNull()
    expect(
      parseSelectMessage(
        keyMessage({
          anchor: { box: null, viewport: { width: 800, height: 600 } },
          scroll: { path: 'index.html', x: 0, y: 100 },
        }),
      ),
    ).toBeNull()
  })
})

describe('how a frame may flood the window', () => {
  it("counts an editor's save reports apart from what typing reports besides", () => {
    const rate = (extra: Record<string, unknown>) =>
      selectRate(parseSelectMessage(keyMessage(extra))!)
    const save = { t: 'save', state: 'saved', version: 2, undo: true }
    expect(rate({ doc: save })).toBe('save')
    expect(rate({ deck: save })).toBe('save')
    expect(rate({ book: save })).toBe('save')
    expect(rate({ key: 'Escape' })).toBe('pick')
    expect(rate({ scroll: { path: 'index.html', x: 0, y: 1 } })).toBe('anchor')
  })
})

describe('follow movement and held document reports', () => {
  it('accepts moved: true alone and rejects false or mixed payloads', () => {
    expect(parseSelectMessage(keyMessage({ moved: true }))?.moved).toBe(true)
    expect(parseSelectMessage(keyMessage({ moved: false }))).toBeNull()
    expect(parseSelectMessage(keyMessage({ moved: true, key: 'Escape' }))).toBeNull()
  })

  it('accepts document held edit report', () => {
    expect(parseSelectMessage(keyMessage({ doc: { t: 'held' } }))?.doc).toEqual({ t: 'held' })
  })

  it('accepts valid kettu://artifact/... open-artifact document reports and rejects invalid hrefs (#11028)', () => {
    const validHrefs = [
      'kettu://artifact/art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3',
      'kettu://artifact/art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3/page/canvas-1',
      'kettu://artifact/art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3/frame/frame-a1',
      'kettu://artifact/art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3/section/overview/2-summary',
      'kettu://artifact/art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3/slide/3-roadmap',
      'kettu://artifact/art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3/file/pages/about.html',
      'kettu://artifact/art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3/range/Sheet1/A1:B2',
      'kettu://artifact/art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3/node/p1/n1',
    ]
    for (const href of validHrefs) {
      expect(parseSelectMessage(keyMessage({ doc: { t: 'open-artifact', href } }))?.doc).toEqual({
        t: 'open-artifact',
        href,
      })
    }

    for (const bad of [
      '',
      'https://example.com',
      'javascript:alert(1)',
      'kettu://settings',
      'kettu://artifact/not-a-valid-id',
      'kettu://artifact/art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3/file/../secret.html',
      42,
      null,
    ]) {
      expect(parseSelectMessage(keyMessage({ doc: { t: 'open-artifact', href: bad } }))).toBeNull()
    }
  })
})
