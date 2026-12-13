import { describe, expect, it } from 'vitest'
import { CHUNK_SIZE, splitIntoChunks } from '../renderer/src/features/session/markdown/chunks'
import { fenceInlineSvgIncremental } from '../renderer/src/features/session/markdown/inline-svg'
import { fenceBracketMathIncremental } from '../renderer/src/features/session/markdown/maths'
import { isAppendOnlyTransition, resolveSmoothStreamSync } from './stream-prefix'
import {
  applyPatches,
  entryTextLineage,
  type SessionView,
  type ThreadEntry,
  type ThreadState,
} from './thread'

function makeThread(entry: ThreadEntry): ThreadState {
  const session: SessionView = {
    id: 's1',
    agentId: 'fake-agent',
    projectPath: '/tmp/proj',
    acpSessionId: 'acp-1',
    title: null,
    status: 'running',
    config: [],
    commands: [],
    usage: null,
    error: null,
    turnStartedAt: null,
    turnStartUsed: null,
    createdAt: 1,
    updatedAt: 1,
    parentId: null,
    origin: 'user',
    subagent: null,
    routine: null,
    queue: [],
    queuePaused: false,
  }
  return {
    session,
    order: [entry.id],
    byId: {
      [entry.id]: entry,
    },
  }
}

function makeParagraphs(count: number, bodyLen = 300): string {
  return Array.from({ length: count }, (_, i) => {
    const tag = `Paragraph ${i}: `
    return `${tag}${'x'.repeat(Math.max(1, bodyLen - tag.length))}`
  }).join('\n\n')
}

describe('isAppendOnlyTransition and entryTextLineage', () => {
  it('accepts pure appends and rejects truncations and same-length or longer mid-text rewrites without lineage', () => {
    const base = 'a'.repeat(20_000)
    expect(isAppendOnlyTransition('', 'hello')).toBe(true)
    expect(isAppendOnlyTransition(base, base)).toBe(true)
    expect(isAppendOnlyTransition(base, base + ' tail')).toBe(true)
    expect(isAppendOnlyTransition(base, base.slice(0, -1))).toBe(false)

    // Mid-text mutations outside head/tail/quarter regions must never be treated as appends.
    for (const pos of [333, 1_234, 7_777, 13_579, 18_888]) {
      const sameLen = base.slice(0, pos) + 'Z' + base.slice(pos + 1)
      const longer = sameLen + ' appended suffix'
      expect(isAppendOnlyTransition(base, sameLen)).toBe(false)
      expect(isAppendOnlyTransition(base, longer)).toBe(false)
    }
  })

  it('preserves lineage across entry.appendText and non-text entry.update, and breaks it on mid-text rewrites', () => {
    const initial = makeThread({
      kind: 'agent',
      id: 'e1',
      markdown: 'a'.repeat(20_000),
      attachments: [],
      streaming: true,
    })
    const firstEntry = initial.byId['e1']!
    const l0 = entryTextLineage(firstEntry)

    const appended = applyPatches(initial, [{ op: 'entry.appendText', id: 'e1', text: ' more' }])
    const appendedEntry = appended.byId['e1']! as Extract<ThreadEntry, { kind: 'agent' }>
    const l1 = entryTextLineage(appendedEntry)
    expect(l1).toBe(l0)
    expect(
      isAppendOnlyTransition(
        (firstEntry as Extract<ThreadEntry, { kind: 'agent' }>).markdown,
        appendedEntry.markdown,
        l0,
        l1,
      ),
    ).toBe(true)

    // Ending stream without altering text keeps lineage so the smooth tail finishes naturally.
    const finished = applyPatches(appended, [
      { op: 'entry.update', id: 'e1', changes: { streaming: false } },
    ])
    expect(entryTextLineage(finished.byId['e1']!)).toBe(l0)

    // Same-length and longer mid-text rewrites via entry.update break lineage and force sync.
    const prevText = appendedEntry.markdown
    const sameLenEdit = prevText.slice(0, 7_777) + 'X' + prevText.slice(7_778)
    const editedSameLen = applyPatches(appended, [
      { op: 'entry.update', id: 'e1', changes: { markdown: sameLenEdit } },
    ])
    const lSame = entryTextLineage(editedSameLen.byId['e1']!)
    expect(lSame).not.toBe(l1)
    expect(isAppendOnlyTransition(prevText, sameLenEdit, l1, lSame)).toBe(false)

    const longerEdit = sameLenEdit + ' extra tail'
    const editedLonger = applyPatches(appended, [
      { op: 'entry.update', id: 'e1', changes: { markdown: longerEdit } },
    ])
    const lLonger = entryTextLineage(editedLonger.byId['e1']!)
    expect(lLonger).not.toBe(l1)
    expect(isAppendOnlyTransition(prevText, longerEdit, l1, lLonger)).toBe(false)
  })

  it('tracks lineage for thought and compaction entries across appendText and update', () => {
    const thought = makeThread({
      kind: 'thought',
      id: 't1',
      markdown: 'thinking',
      streaming: true,
    })
    const tl0 = entryTextLineage(thought.byId['t1']!)
    const thoughtAppended = applyPatches(thought, [
      { op: 'entry.appendText', id: 't1', text: ' more' },
    ])
    expect(entryTextLineage(thoughtAppended.byId['t1']!)).toBe(tl0)
    const thoughtDone = applyPatches(thoughtAppended, [
      { op: 'entry.update', id: 't1', changes: { streaming: false } },
    ])
    expect(entryTextLineage(thoughtDone.byId['t1']!)).toBe(tl0)
    const thoughtEdited = applyPatches(thoughtDone, [
      { op: 'entry.update', id: 't1', changes: { markdown: 'rewritten thought' } },
    ])
    expect(entryTextLineage(thoughtEdited.byId['t1']!)).not.toBe(tl0)

    const compaction = makeThread({
      kind: 'compaction',
      id: 'c1',
      status: 'in_progress',
      summary: 'summary',
    })
    const cl0 = entryTextLineage(compaction.byId['c1']!)
    const compactionAppended = applyPatches(compaction, [
      { op: 'entry.appendText', id: 'c1', text: ' continued' },
    ])
    expect(entryTextLineage(compactionAppended.byId['c1']!)).toBe(cl0)
    const compactionDone = applyPatches(compactionAppended, [
      { op: 'entry.update', id: 'c1', changes: { status: 'completed' } },
    ])
    expect(entryTextLineage(compactionDone.byId['c1']!)).toBe(cl0)
    const compactionEdited = applyPatches(compactionDone, [
      { op: 'entry.update', id: 'c1', changes: { summary: 'replaced summary' } },
    ])
    expect(entryTextLineage(compactionEdited.byId['c1']!)).not.toBe(cl0)
  })
})

describe('resolveSmoothStreamSync', () => {
  it('buffers pure appends while streaming and finishes draining when streaming stops', () => {
    const l = Symbol('lineage')
    const res1 = resolveSmoothStreamSync({
      prevTarget: 'hello',
      nextTarget: 'hello world',
      displayedLen: 5,
      streaming: true,
      bypassed: false,
      prevLineage: l,
      nextLineage: l,
    })
    expect(res1).toEqual({ isAppendOnly: true, syncImmediately: false, effectiveLen: 5 })

    // Streaming ends while still draining: keep draining smoothly instead of snapping.
    const res2 = resolveSmoothStreamSync({
      prevTarget: 'hello world',
      nextTarget: 'hello world',
      displayedLen: 8,
      streaming: false,
      bypassed: false,
      prevLineage: l,
      nextLineage: l,
    })
    expect(res2).toEqual({ isAppendOnly: true, syncImmediately: false, effectiveLen: 8 })
  })

  it('syncs immediately on mid-text rewrite, replay, truncation, or bypass', () => {
    const l1 = Symbol('l1')
    const l2 = Symbol('l2')
    const base = 'a'.repeat(10_000)
    const midEdit = base.slice(0, 3_456) + 'B' + base.slice(3_457) + ' extended'

    expect(
      resolveSmoothStreamSync({
        prevTarget: base,
        nextTarget: midEdit,
        displayedLen: 9_000,
        streaming: true,
        bypassed: false,
      }),
    ).toEqual({ isAppendOnly: false, syncImmediately: true, effectiveLen: midEdit.length })

    expect(
      resolveSmoothStreamSync({
        prevTarget: base,
        nextTarget: midEdit,
        displayedLen: 9_000,
        streaming: true,
        bypassed: false,
        prevLineage: l1,
        nextLineage: l2,
      }),
    ).toEqual({ isAppendOnly: false, syncImmediately: true, effectiveLen: midEdit.length })

    expect(
      resolveSmoothStreamSync({
        prevTarget: 'hello world',
        nextTarget: 'hello',
        displayedLen: 5,
        streaming: true,
        bypassed: false,
      }),
    ).toEqual({ isAppendOnly: false, syncImmediately: true, effectiveLen: 5 })

    expect(
      resolveSmoothStreamSync({
        prevTarget: 'hello',
        nextTarget: 'hello world',
        displayedLen: 5,
        streaming: true,
        bypassed: true,
      }),
    ).toEqual({ isAppendOnly: true, syncImmediately: true, effectiveLen: 11 })
  })
})

describe('splitIntoChunks incremental safety', () => {
  it('reuses settled chunks on trusted appends and never reuses a settled chunk whose text changed', () => {
    const initial = makeParagraphs(36, 300)
    expect(initial.length).toBeGreaterThan(CHUNK_SIZE * 3)
    const first = splitIntoChunks(initial)
    expect(first.chunks.length).toBeGreaterThanOrEqual(3)

    // Trusted pure append reuses every settled chunk in place.
    const appended = initial + '\n\nAppended tail paragraph.'
    const afterAppend = splitIntoChunks(appended, first, true)
    expect(afterAppend.chunks[0]).toBe(first.chunks[0])
    expect(afterAppend.chunks[1]).toBe(first.chunks[1])
    expect(afterAppend.chunks.join('')).toBe(appended)

    // Same-length and longer mid-text rewrites inside the first settled chunk (outside head/tail)
    // must discard the stale settled chunk when untrusted.
    const settled0 = first.chunks[0]!
    const editPos = Math.floor(settled0.length * 0.37)
    const sameLenRewrite =
      initial.slice(0, editPos) + 'CHANGED_MID_CHUNK' + initial.slice(editPos + 17)
    const afterSameLen = splitIntoChunks(sameLenRewrite, first, false)
    expect(afterSameLen.chunks.join('')).toBe(sameLenRewrite)
    expect(afterSameLen.chunks[0]).not.toBe(settled0)
    expect(afterSameLen.chunks[0]).toContain('CHANGED_MID_CHUNK')

    const longerRewrite = sameLenRewrite + '\n\nMore trailing text after rewrite.'
    const afterLonger = splitIntoChunks(longerRewrite, first, false)
    expect(afterLonger.chunks.join('')).toBe(longerRewrite)
    expect(afterLonger.chunks[0]).not.toBe(settled0)
    expect(afterLonger.chunks[0]).toContain('CHANGED_MID_CHUNK')

    // Editing only the second settled chunk keeps chunk 0 and replaces chunk 1.
    const chunk1EditPos = settled0.length + Math.floor(first.chunks[1]!.length * 0.41)
    const secondChunkRewrite =
      initial.slice(0, chunk1EditPos) + 'SECOND_CHUNK_EDIT' + initial.slice(chunk1EditPos + 17)
    const afterSecondChunk = splitIntoChunks(secondChunkRewrite, first, false)
    expect(afterSecondChunk.chunks.join('')).toBe(secondChunkRewrite)
    expect(afterSecondChunk.chunks[0]).toBe(settled0)
    expect(afterSecondChunk.chunks[1]).not.toBe(first.chunks[1])
    expect(afterSecondChunk.chunks[1]).toContain('SECOND_CHUNK_EDIT')
  })
})

describe('incremental preprocessors exact untrusted checks', () => {
  it('fenceInlineSvgIncremental rescans on untrusted mid-text rewrite and reuses prefix on trusted append', () => {
    const base = makeParagraphs(30, 300) + '\n'
    const s0 = fenceInlineSvgIncremental(base, true)
    expect(s0.active).toBe(false)

    const s1 = fenceInlineSvgIncremental(base + 'more text\n', true, s0, true)
    expect(s1.active).toBe(false)
    expect(s1.output).toBe(base + 'more text\n')

    const insertAt = base.indexOf('\n\nParagraph 12:') + 2
    const rewritten =
      base.slice(0, insertAt) +
      '<svg width="10" height="10"></svg>\n' +
      base.slice(insertAt) +
      'extra\n'
    const s2 = fenceInlineSvgIncremental(rewritten, true, s0, false)
    expect(s2.active).toBe(true)
    expect(s2.output).toContain('```svg\n<svg width="10" height="10"></svg>\n```')

    // Untrusted mid-text rewrite inside an already-settled active prefix must also rescan.
    const editedSettled = rewritten.replace('Paragraph 2:', 'REWRITTEN_2:') + 'more\n'
    const s3 = fenceInlineSvgIncremental(editedSettled, true, s2, false)
    expect(s3.output).toContain('REWRITTEN_2:')
    expect(s3.output).not.toContain('Paragraph 2:')

    // Settling drops incremental prefix buffers while preserving output and future rescans.
    const settled = fenceInlineSvgIncremental(editedSettled, false, s3, true)
    expect(settled.settledInput).toBe('')
    expect(settled.settledOutput).toBe('')
    expect(settled.output).toBe(s3.output)
    const afterSettle = fenceInlineSvgIncremental(editedSettled + 'tail\n', false, settled, true)
    expect(afterSettle.output).toContain('```svg\n<svg width="10" height="10"></svg>\n```')
    expect(afterSettle.output.endsWith('tail\n')).toBe(true)
  })

  it('fenceBracketMathIncremental rescans on untrusted mid-text rewrite and reuses prefix on trusted append', () => {
    const base = makeParagraphs(30, 300) + '\n'
    const m0 = fenceBracketMathIncremental(base, true)
    expect(m0.active).toBe(false)

    const m1 = fenceBracketMathIncremental(base + 'more text\n', true, m0, true)
    expect(m1.active).toBe(false)
    expect(m1.output).toBe(base + 'more text\n')

    const insertAt = base.indexOf('\n\nParagraph 12:') + 2
    const rewritten =
      base.slice(0, insertAt) + '\\[\nx^2 + y^2 = z^2\n\\]\n' + base.slice(insertAt) + 'extra\n'
    const m2 = fenceBracketMathIncremental(rewritten, true, m0, false)
    expect(m2.active).toBe(true)
    expect(m2.output).toContain('$$\nx^2 + y^2 = z^2\n$$')

    const editedSettled = rewritten.replace('Paragraph 2:', 'REWRITTEN_2:') + 'more\n'
    const m3 = fenceBracketMathIncremental(editedSettled, true, m2, false)
    expect(m3.output).toContain('REWRITTEN_2:')
    expect(m3.output).not.toContain('Paragraph 2:')

    const settled = fenceBracketMathIncremental(editedSettled, false, m3, true)
    expect(settled.settledInput).toBe('')
    expect(settled.settledOutput).toBe('')
    expect(settled.output).toBe(m3.output)
    const afterSettle = fenceBracketMathIncremental(editedSettled + 'tail\n', false, settled, true)
    expect(afterSettle.output).toContain('$$\nx^2 + y^2 = z^2\n$$')
    expect(afterSettle.output.endsWith('tail\n')).toBe(true)
  })
})
