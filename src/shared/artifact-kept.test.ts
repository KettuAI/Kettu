import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createKeptSender,
  FrameKept,
  KEPT_EVERY_MS,
  KEPT_WHOLE_CHARS,
  type KeptPlace,
} from './artifact-kept'
import { applyDocKept, docKeptOf, type DocKept } from './artifact-runtime/document-sheet'
import { applyBookKept, bookKeptOf } from './artifact-sheet-saver'
import type { BookKept } from './artifact-runtime/workbook-sheet'
import { RUNTIME_VERSION } from './artifact-capabilities'
import {
  COPY_MESSAGE_BYTES,
  pageMessageLimit,
  parseSelectMessage,
  selectRate,
} from './artifact-runtime/page-messages'

afterEach(() => {
  vi.useRealTimers()
})

/** One artifact's place in a window, as the stores hold it. */
function place() {
  const at: { failed: DocKept | null; left: DocKept | null } = { failed: null, left: null }
  const slot: KeptPlace<DocKept> = {
    holds: () => at.failed !== null,
    keep: (kept) => (at.failed = kept),
    keepLeft: (kept) => (at.left = kept),
    dropLeft: () => (at.left = null),
    drop: () => {
      at.failed = null
      at.left = null
    },
  }
  return { at, slot }
}

const BASE = '# Title\n\nFirst.\n\nLast.\n'
const SMALL = BASE.replace('First.', 'Second.')
const LARGE = BASE.replace('First.', `Second.\n\n${'A long paragraph. '.repeat(20_000)}`)
const textOf = (kept: DocKept | null): string | null => {
  const read = kept && applyDocKept({ version: 1, text: BASE }, kept)
  return read?.kind === 'patched' ? read.text : null
}

describe('an edit too long for a save report', () => {
  const message = (body: object) => ({
    v: RUNTIME_VERSION,
    id: 'a1',
    kind: 'select',
    channel: 'channel_1',
    selection: null,
    ...body,
  })

  it.each([
    ['put in', BASE, LARGE],
    ['taken out', LARGE, BASE],
    ['put in the place of another', LARGE, LARGE.replaceAll('long', 'longer')],
  ])('is kept whole and comes back exactly when it is %s', (_, was, now) => {
    const document = docKeptOf(was, now, 3, false, true)!
    expect(document.was).toBe('')
    expect(applyDocKept({ version: 3, text: was }, document)).toEqual({
      kind: 'patched',
      text: now,
    })
    expect(applyDocKept({ version: 4, text: now }, document)).toEqual({ kind: 'already-saved' })
    expect(applyDocKept({ version: 4, text: BASE + was }, document)).toEqual({ kind: 'conflict' })
    const book = bookKeptOf(was, now, 3, false, true)!
    expect(applyBookKept({ version: 3, text: was }, book)).toEqual({ kind: 'patched', text: now })

    const said = message({ doc: { t: 'kept', seq: 5, kept: document } })
    expect(new TextEncoder().encode(JSON.stringify(said)).length).toBeLessThan(
      pageMessageLimit(said),
    )
    expect(parseSelectMessage(said)?.doc).toEqual({ t: 'kept', seq: 5, kept: document })
    expect(selectRate(parseSelectMessage(said)!)).toBe('kept')
    expect(parseSelectMessage(message({ book: { t: 'kept', seq: 5, kept: book } }))?.book).toEqual({
      t: 'kept',
      seq: 5,
      kept: book,
    })
  })

  it('is refused when it is malformed or longer than a version may hold', () => {
    const kept: DocKept = docKeptOf(BASE, LARGE, 3, false, true)!
    const book: BookKept = bookKeptOf(BASE, LARGE, 3, false, true)!
    for (const bad of [
      { ...kept, cut: -1 },
      { ...kept, was: 'x' },
      { ...kept, hash: 'no' },
      { ...kept, version: undefined },
      { ...kept, now: 'x'.repeat(KEPT_WHOLE_CHARS + 1) },
    ]) {
      expect(parseSelectMessage(message({ doc: { t: 'kept', seq: 1, kept: bad } }))).toBeNull()
      const same = { ...bad, version: bad.version && book.version }
      expect(parseSelectMessage(message({ book: { t: 'kept', seq: 1, kept: same } }))).toBeNull()
    }
    expect(parseSelectMessage(message({ doc: { t: 'kept', seq: -1, kept } }))).toBeNull()
    // Never through a save report, whose own limit is small.
    const save = { t: 'save', state: 'failed', version: null, undo: false, kept }
    expect(parseSelectMessage(message({ doc: save }))?.doc).toMatchObject({ kept: null })
    expect(pageMessageLimit(message({ doc: save }))).toBeLessThan(COPY_MESSAGE_BYTES)
  })

  it('goes at once, then at intervals while typing goes on, the last one always', () => {
    vi.useFakeTimers()
    const sent: [number, string][] = []
    const sender = createKeptSender<string>((seq, kept) => sent.push([seq, kept]))
    sender.send('one', false)
    expect(sent.map(([, kept]) => kept)).toEqual(['one'])
    sender.send('two', false)
    sender.send('three', false)
    expect(sent).toHaveLength(1)
    vi.advanceTimersByTime(KEPT_EVERY_MS)
    expect(sent.map(([, kept]) => kept)).toEqual(['one', 'three'])
    sender.send('four', true)
    expect(sent.map(([, kept]) => kept)).toEqual(['one', 'three', 'four'])
    expect(sent.map(([seq]) => seq)).toEqual([...sent.map(([seq]) => seq)].sort((a, b) => a - b))
    sender.send('five', false)
    sender.clear()
    vi.advanceTimersByTime(KEPT_EVERY_MS * 4)
    expect(sent).toHaveLength(3)
  })
})

describe('what a window keeps of a save that failed', () => {
  const small = docKeptOf(BASE, SMALL, 1, false)!
  const large = docKeptOf(BASE, LARGE, 1, true, true)!

  it('is the newest text after a large edit, until that is saved', () => {
    const { at, slot } = place()
    const frame = new FrameKept<DocKept>()
    frame.report(slot, { state: 'failed', version: null, kept: small })
    expect(textOf(at.failed)).toBe(SMALL)

    frame.long(slot, 1, large)
    frame.report(slot, { state: 'editing', version: null })
    expect(textOf(at.failed)).toBe(LARGE)
    frame.leave(slot)
    expect(textOf(at.failed)).toBe(LARGE)
    expect(at.failed?.autoSave).toBe(false)

    const next = new FrameKept<DocKept>()
    next.report(slot, { state: 'failed', version: null })
    expect(textOf(at.failed)).toBe(LARGE)
    next.report(slot, { state: 'saved', version: 2, kept: null })
    expect(at).toEqual({ failed: null, left: null })
  })

  it('stays when an older viewer finds the edit too long to tell', () => {
    const { at, slot } = place()
    const frame = new FrameKept<DocKept>()
    frame.report(slot, { state: 'failed', version: null, kept: small })
    for (const state of ['editing', 'saving', 'failed', 'conflict', 'refused'] as const) {
      frame.report(slot, { state, version: null, kept: null })
      expect(textOf(at.failed)).toBe(SMALL)
    }
  })

  it('takes a long edit that comes after the report of its failure, not one saved since', () => {
    const { at, slot } = place()
    const frame = new FrameKept<DocKept>()
    frame.report(slot, { state: 'failed', version: null })
    expect(at.failed).toBeNull()
    frame.long(slot, 2, large)
    expect(textOf(at.failed)).toBe(LARGE)
    frame.long(slot, 1, small)
    expect(textOf(at.failed)).toBe(LARGE)

    frame.report(slot, { state: 'saved', version: 2, kept: null })
    frame.long(slot, 3, large)
    frame.report(slot, { state: 'editing', version: 2 })
    frame.long(slot, 4, large)
    frame.report(slot, { state: 'failed', version: null })
    expect(at.failed).toBeNull()
  })

  it('keeps an edit whose frame goes before its first save is done, to save again', () => {
    const { at, slot } = place()
    const frame = new FrameKept<DocKept>()
    frame.report(slot, { state: 'editing', version: 1 })
    frame.long(slot, 1, large)
    frame.leave(slot)
    expect(textOf(at.left)).toBe(LARGE)
    expect(at.left?.autoSave).toBe(true)
    expect(at.failed).toBeNull()
  })
})
