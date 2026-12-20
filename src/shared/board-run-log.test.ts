import { describe, expect, it } from 'vitest'
import {
  EMPTY_REMOTE_LOG,
  LOG_PAGE_BYTES,
  deriveEarlierBarState,
  findLineMatchRanges,
  joinLogChunks,
  mergeEarlierSlice,
  mergeTailSlice,
  planEarlierMerge,
  projectMatchesToRuns,
  shownLogBytes,
  splitChunkAtByteOffset,
  utf8ByteLength,
  type RemoteLogState,
} from './board-run-log'
import enBoard from './locales/en/board.json'
import zhBoard from './locales/zh-CN/board.json'
import { ansiRuns } from './shell-output'

const KEY = 'session-1:task-1'

/** Generates numbered 1 KiB LF lines (`1..count`) so byte offsets match exact line boundaries. */
function makeNumberedLog(lineCount: number, eol: '\n' | '\r\n' = '\n'): string {
  const lines: string[] = []
  for (let i = 1; i <= lineCount; i++) {
    const prefix = `LINE-${String(i).padStart(4, '0')}:`
    const padLen = 1024 - prefix.length - eol.length
    lines.push(`${prefix}${'x'.repeat(padLen)}${eol}`)
  }
  return lines.join('')
}

/** Replicates `decodeAlignedBuffer` + `sliceTextAsTaskLog` semantics using pure Web APIs. */
function sliceUtf8Log(
  fullText: string,
  options: { maxBytes?: number; beforeOffset?: number } = {},
) {
  const fullBytes = new TextEncoder().encode(fullText)
  const totalBytes = fullBytes.length
  const maxBytes = Math.min(512 * 1024, Math.max(1024, options.maxBytes ?? LOG_PAGE_BYTES))
  const endOffset =
    options.beforeOffset !== undefined
      ? Math.max(0, Math.min(totalBytes, Math.floor(options.beforeOffset)))
      : totalBytes
  const rawStart = Math.max(0, endOffset - maxBytes)
  const chunk = fullBytes.subarray(rawStart, endOffset)
  let trimBytes = 0
  if (rawStart > 0) {
    while (trimBytes < chunk.length && (chunk[trimBytes]! & 0xc0) === 0x80) {
      trimBytes++
    }
    const nl = chunk.indexOf(0x0a, trimBytes)
    if (nl >= 0 && nl + 1 < chunk.length) {
      trimBytes = nl + 1
    }
  }
  const text = new TextDecoder('utf-8')
    .decode(trimBytes > 0 ? chunk.subarray(trimBytes) : chunk)
    .replace(/\r\n?/g, '\n')
  const startOffset = rawStart + trimBytes
  return {
    output: text,
    startOffset,
    endOffset,
    totalBytes,
    hasEarlier: startOffset > 0,
    logPath: '~/.gemini/antigravity-cli/brain/session-1/.system_generated/tasks/task-1.log',
  }
}

function lineNumbers(text: string): number[] {
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text
  if (!trimmed) return []
  return trimmed.split('\n').map((line) => Number(line.slice(5, 9)))
}

describe('board-run-log contiguous history & tail merging (#7152, #7153)', () => {
  it('merges tail refresh during in-flight earlier load without losing line 194 or miscounting shown bytes (#7152)', () => {
    const log256 = makeNumberedLog(256)
    const initialTail = sliceUtf8Log(log256)
    expect(lineNumbers(initialTail.output)[0]).toBe(194)
    expect(lineNumbers(initialTail.output).at(-1)).toBe(256)

    // Initial state covers [193 KiB, 256 KiB).
    let state: RemoteLogState = mergeTailSlice(EMPTY_REMOTE_LOG, KEY, initialTail).state
    expect(state.startOffset).toBe(193 * 1024)
    expect(state.endOffset).toBe(256 * 1024)
    expect(shownLogBytes(state)).toBe(63 * 1024)

    // User initiates "Load earlier lines" against old startOffset (193 KiB).
    const delayedEarlier = sliceUtf8Log(log256, { beforeOffset: state.startOffset })
    expect(delayedEarlier.startOffset).toBe(130 * 1024)
    expect(delayedEarlier.endOffset).toBe(193 * 1024)
    state = { ...state, loadingEarlier: true }

    // Before delayedEarlier arrives, line 257 is appended and a tail refresh returns [194 KiB, 257 KiB).
    const log257 = makeNumberedLog(257)
    const refreshedTail = sliceUtf8Log(log257)
    expect(refreshedTail.startOffset).toBe(194 * 1024)
    expect(refreshedTail.endOffset).toBe(257 * 1024)

    const tailOutcome = mergeTailSlice(state, KEY, refreshedTail)
    expect(tailOutcome.backfillRequest).toBeNull()
    state = tailOutcome.state
    expect(state.startOffset).toBe(193 * 1024)
    expect(state.endOffset).toBe(257 * 1024)

    // Delayed earlier slice [130 KiB, 193 KiB) now arrives and merges contiguously.
    const earlierOutcome = mergeEarlierSlice(state, KEY, delayedEarlier)
    expect(earlierOutcome.kind).toBe('merged')
    if (earlierOutcome.kind !== 'merged') throw new Error('expected merged')
    state = earlierOutcome.state

    const mergedText = joinLogChunks(state.chunks)
    const nums = lineNumbers(mergedText)
    expect(nums[0]).toBe(131)
    expect(nums.at(-1)).toBe(257)
    expect(nums).toHaveLength(127)
    expect(nums.includes(194)).toBe(true)
    expect(shownLogBytes(state)).toBe(127 * 1024)
    expect(utf8ByteLength(mergedText)).toBe(shownLogBytes(state))
  })

  it('refuses to stitch across a byte gap, plans backfill, and deduplicates overlapping bridge + earlier pages (#7152)', () => {
    const log256 = makeNumberedLog(256)
    const log257 = makeNumberedLog(257)

    // Simulate state already shifted to [194 KiB, 257 KiB) while delayed earlier slice ends at 193 KiB.
    let state = mergeTailSlice(EMPTY_REMOTE_LOG, KEY, sliceUtf8Log(log257)).state
    expect(state.startOffset).toBe(194 * 1024)

    const delayedEarlier = sliceUtf8Log(log256, { beforeOffset: 193 * 1024 })
    expect(delayedEarlier.endOffset).toBe(193 * 1024)

    // Direct merge rejects the [193 KiB, 194 KiB) gap instead of dropping line 194.
    expect(mergeEarlierSlice(state, KEY, delayedEarlier)).toEqual({
      kind: 'gap',
      gapStart: 193 * 1024,
      gapEnd: 194 * 1024,
    })

    const plan = planEarlierMerge(state, KEY, delayedEarlier)
    expect(plan.kind).toBe('gap')
    if (plan.kind !== 'gap') throw new Error('expected gap plan')
    expect(plan.discardDisconnected).toBe(false)
    expect(plan.beforeOffset).toBe(194 * 1024)

    // Backfill with a 64 KiB page returns [131 KiB, 194 KiB), which bridges line 194 and overlaps
    // delayedEarlier on [131 KiB, 193 KiB).
    const bridge = sliceUtf8Log(log257, { beforeOffset: 194 * 1024, maxBytes: LOG_PAGE_BYTES })
    expect(bridge.startOffset).toBe(131 * 1024)
    expect(bridge.endOffset).toBe(194 * 1024)

    const afterBridge = mergeEarlierSlice(state, KEY, bridge, { keepLoadingEarlier: true })
    expect(afterBridge.kind).toBe('merged')
    if (afterBridge.kind !== 'merged') throw new Error('expected bridge merged')
    state = afterBridge.state
    expect(state.startOffset).toBe(131 * 1024)

    // Now delayedEarlier [130 KiB, 193 KiB) overlaps [131 KiB, 193 KiB): dedup keeps line 131 once.
    const afterEarlier = mergeEarlierSlice(state, KEY, delayedEarlier)
    expect(afterEarlier.kind).toBe('merged')
    if (afterEarlier.kind !== 'merged') throw new Error('expected overlap merged')
    state = afterEarlier.state

    const mergedText = joinLogChunks(state.chunks)
    const nums = lineNumbers(mergedText)
    expect(nums[0]).toBe(131)
    expect(nums.at(-1)).toBe(257)
    expect(nums).toHaveLength(127)
    expect(new Set(nums).size).toBe(127)
    expect(shownLogBytes(state)).toBe(127 * 1024)
    expect(utf8ByteLength(mergedText)).toBe(127 * 1024)
  })

  it('computes shownLogBytes strictly from [startOffset, endOffset) even when totalBytes grows ahead of tail (#7152)', () => {
    const log256 = makeNumberedLog(256)
    let state = mergeTailSlice(EMPTY_REMOTE_LOG, KEY, sliceUtf8Log(log256)).state

    // Host reports totalBytes = 257 KiB on an earlier-page response before tail has polled line 257.
    const earlier = {
      ...sliceUtf8Log(log256, { beforeOffset: state.startOffset }),
      totalBytes: 257 * 1024,
    }
    const merged = mergeEarlierSlice(state, KEY, earlier)
    expect(merged.kind).toBe('merged')
    if (merged.kind !== 'merged') throw new Error('expected merged')
    state = merged.state

    expect(state.totalBytes).toBe(257 * 1024)
    expect(state.startOffset).toBe(130 * 1024)
    expect(state.endOffset).toBe(256 * 1024)
    // Shown bytes must reflect the loaded contiguous [130 KiB, 256 KiB) = 126 KiB, not 127 KiB.
    expect(shownLogBytes(state)).toBe(126 * 1024)
    expect(utf8ByteLength(joinLogChunks(state.chunks))).toBe(126 * 1024)
  })

  it('retains all loaded history pages across repeated tail polls when output is paused (#7153)', () => {
    const log256 = makeNumberedLog(256)
    let state = mergeTailSlice(EMPTY_REMOTE_LOG, KEY, sliceUtf8Log(log256)).state

    // Load earlier twice -> visible lines 68..256 ([67 KiB, 256 KiB)).
    for (let i = 0; i < 2; i++) {
      const earlier = sliceUtf8Log(log256, { beforeOffset: state.startOffset })
      const merged = mergeEarlierSlice(state, KEY, earlier)
      expect(merged.kind).toBe('merged')
      if (merged.kind !== 'merged') throw new Error('expected merged')
      state = merged.state
    }
    expect(state.startOffset).toBe(67 * 1024)
    expect(lineNumbers(joinLogChunks(state.chunks))[0]).toBe(68)
    expect(lineNumbers(joinLogChunks(state.chunks)).at(-1)).toBe(256)

    // Repeated tail polls (both standard 64 KiB and expanded 128 KiB windows) must preserve lines 68..256.
    const poll1 = mergeTailSlice(state, KEY, sliceUtf8Log(log256, { maxBytes: 128 * 1024 }))
    expect(poll1.backfillRequest).toBeNull()
    expect(poll1.state).toBe(state)

    const poll2 = mergeTailSlice(
      poll1.state,
      KEY,
      sliceUtf8Log(log256, { maxBytes: LOG_PAGE_BYTES }),
    )
    expect(poll2.backfillRequest).toBeNull()
    expect(poll2.state).toBe(state)

    const nums = lineNumbers(joinLogChunks(poll2.state.chunks))
    expect(nums[0]).toBe(68)
    expect(nums.at(-1)).toBe(256)
    expect(nums).toHaveLength(189)
  })

  it('preserves loaded history when output resumes and requests bounded bridge on > 64 KiB bursts (#7153)', () => {
    const log256 = makeNumberedLog(256)
    let state = mergeTailSlice(EMPTY_REMOTE_LOG, KEY, sliceUtf8Log(log256)).state
    const earlier = mergeEarlierSlice(
      state,
      KEY,
      sliceUtf8Log(log256, { beforeOffset: state.startOffset }),
    )
    if (earlier.kind !== 'merged') throw new Error('expected merged')
    state = earlier.state
    expect(state.startOffset).toBe(130 * 1024)

    // Small growth (5 KiB): overlaps and appends without losing earlier history.
    const log261 = makeNumberedLog(261)
    const smallGrowth = mergeTailSlice(state, KEY, sliceUtf8Log(log261))
    expect(smallGrowth.backfillRequest).toBeNull()
    state = smallGrowth.state
    expect(lineNumbers(joinLogChunks(state.chunks))[0]).toBe(131)
    expect(lineNumbers(joinLogChunks(state.chunks)).at(-1)).toBe(261)
    expect(shownLogBytes(state)).toBe(131 * 1024)

    // Burst > 64 KiB (80 KiB added): plans bounded backfill bridge and stitches contiguously.
    const log341 = makeNumberedLog(341)
    const burstTail = sliceUtf8Log(log341)
    const burstOutcome = mergeTailSlice(state, KEY, burstTail)
    expect(burstOutcome.backfillRequest).not.toBeNull()
    const bridge = sliceUtf8Log(log341, burstOutcome.backfillRequest!)
    const afterBridge = mergeTailSlice(state, KEY, bridge, { allowBackfill: false }).state
    state = mergeTailSlice(afterBridge, KEY, burstTail, { allowBackfill: false }).state

    const nums = lineNumbers(joinLogChunks(state.chunks))
    expect(nums[0]).toBe(131)
    expect(nums.at(-1)).toBe(341)
    expect(nums).toHaveLength(211)
    expect(shownLogBytes(state)).toBe(211 * 1024)
  })

  it('handles multi-byte UTF-8 and CRLF-normalized logs when deduplicating overlaps', () => {
    const crlfLog = makeNumberedLog(256, '\r\n')
    const crlf257 = makeNumberedLog(257, '\r\n')
    let state = mergeTailSlice(EMPTY_REMOTE_LOG, KEY, sliceUtf8Log(crlfLog)).state
    state = { ...state, loadingEarlier: true }
    const mergedTail = mergeTailSlice(state, KEY, sliceUtf8Log(crlf257)).state
    const nums = lineNumbers(joinLogChunks(mergedTail.chunks))
    expect(nums[0]).toBe(194)
    expect(nums.at(-1)).toBe(257)
    expect(nums).toHaveLength(64)

    // Multi-byte UTF-8 exact split test.
    const text = '你好世界\n🚀日志\n'
    const firstLineBytes = utf8ByteLength('你好世界\n')
    const totalBytes = utf8ByteLength(text)
    const split = splitChunkAtByteOffset(
      { startOffset: 100, endOffset: 100 + totalBytes, text },
      100 + firstLineBytes,
    )
    expect(split).toEqual({ left: '你好世界\n', right: '🚀日志\n' })
    // Splitting inside a multi-byte UTF-8 codepoint returns null.
    expect(
      splitChunkAtByteOffset({ startOffset: 100, endOffset: 100 + totalBytes, text }, 101),
    ).toBeNull()
  })

  it('resets safely when a rolling ring buffer shifts content in place at identical offsets', () => {
    const logA = makeNumberedLog(256)
    let state = mergeTailSlice(EMPTY_REMOTE_LOG, KEY, sliceUtf8Log(logA)).state
    const earlier = mergeEarlierSlice(
      state,
      KEY,
      sliceUtf8Log(logA, { beforeOffset: state.startOffset }),
    )
    if (earlier.kind !== 'merged') throw new Error('expected merged')
    state = earlier.state

    // Simulate a fixed-size ring buffer whose tail slice covers [193 KiB, 256 KiB) with new text.
    const shiftedTail = sliceUtf8Log(logA)
    const replacedTail = {
      ...shiftedTail,
      output: shiftedTail.output.replace('LINE-0194:', 'RING-9999:'),
    }
    const outcome = mergeTailSlice(state, KEY, replacedTail)
    expect(outcome.backfillRequest).toBeNull()
    expect(outcome.state.chunks).toHaveLength(1)
    expect(outcome.state.hasLoadedEarlier).toBe(false)
    expect(joinLogChunks(outcome.state.chunks)).toBe(replacedTail.output)
  })
})

describe('board-run-log ANSI cross-segment search highlighting (#7154)', () => {
  it('highlights and indexes a phrase spanning colored and uncolored ANSI segments as one match', () => {
    const plainRuns = ansiRuns('error: file')
    const coloredRuns = ansiRuns('\x1b[31merror:\x1b[0m file')
    expect(coloredRuns).toEqual([
      { text: 'error:', tone: 'red' },
      { text: ' file', tone: null },
    ])

    const plainText = coloredRuns.map((r) => r.text).join('')
    const ranges = findLineMatchRanges(plainText, plainText.toLowerCase(), 'error: file')
    expect(ranges).toEqual([{ start: 0, end: 11 }])

    const plainHighlighted = projectMatchesToRuns(plainRuns, ranges, 0)
    expect(plainHighlighted).toEqual([
      { tone: null, fragments: [{ text: 'error: file', matchIndex: 0 }] },
    ])

    const coloredHighlighted = projectMatchesToRuns(coloredRuns, ranges, 0)
    expect(coloredHighlighted).toEqual([
      { tone: 'red', fragments: [{ text: 'error:', matchIndex: 0 }] },
      { tone: null, fragments: [{ text: ' file', matchIndex: 0 }] },
    ])
  })

  it('projects multiple matches spanning 3+ ANSI segments and preserves sequential match indices', () => {
    const raw = 'prefix \x1b[31mERR\x1b[32mOR:\x1b[0m File and \x1b[1merror:\x1b[0m file!'
    const runs = ansiRuns(raw)
    const plain = runs.map((r) => r.text).join('')
    const ranges = findLineMatchRanges(plain, plain.toLowerCase(), 'error: file')
    expect(ranges).toHaveLength(2)

    const projected = projectMatchesToRuns(runs, ranges, 5)
    const marked = projected.flatMap((run) =>
      run.fragments
        .filter((frag) => frag.matchIndex !== null)
        .map((frag) => ({ tone: run.tone, text: frag.text, matchIndex: frag.matchIndex })),
    )
    expect(marked).toEqual([
      { tone: 'red', text: 'ERR', matchIndex: 5 },
      { tone: 'green', text: 'OR:', matchIndex: 5 },
      { tone: null, text: ' File', matchIndex: 5 },
      { tone: 'bold', text: 'error:', matchIndex: 6 },
      { tone: null, text: ' file', matchIndex: 6 },
    ])

    // Every fragment concatenated back reproduces the exact plain line.
    const reconstructed = projected
      .flatMap((run) => run.fragments.map((frag) => frag.text))
      .join('')
    expect(reconstructed).toBe(plain)
  })

  it('handles case-folding UTF-16 length changes without drifting match boundaries', () => {
    const runs = ansiRuns('\x1b[31m\u0130\x1b[0mfile')
    const plain = runs.map((r) => r.text).join('')
    const ranges = findLineMatchRanges(plain, plain.toLowerCase(), 'file')
    expect(ranges).toEqual([{ start: 1, end: 5 }])
    const projected = projectMatchesToRuns(runs, ranges, 0)
    expect(projected).toEqual([
      { tone: 'red', fragments: [{ text: '\u0130', matchIndex: null }] },
      { tone: null, fragments: [{ text: 'file', matchIndex: 0 }] },
    ])
  })
})

describe('board-run-log earlier-load error bar & locales (#7155)', () => {
  it('derives in-place error + retry state while keeping the bar visible and retryable', () => {
    expect(
      deriveEarlierBarState({
        hasEarlier: true,
        startOffset: 193 * 1024,
        loadingEarlier: false,
        earlierError: null,
      }),
    ).toEqual({
      visible: true,
      canLoadEarlier: true,
      loading: false,
      error: null,
      buttonAction: 'load',
    })

    expect(
      deriveEarlierBarState({
        hasEarlier: true,
        startOffset: 193 * 1024,
        loadingEarlier: false,
        earlierError: 'Host connection lost',
      }),
    ).toEqual({
      visible: true,
      canLoadEarlier: true,
      loading: false,
      error: 'Host connection lost',
      buttonAction: 'retry',
    })

    expect(
      deriveEarlierBarState({
        hasEarlier: true,
        startOffset: 193 * 1024,
        loadingEarlier: true,
        earlierError: null,
      }),
    ).toEqual({
      visible: true,
      canLoadEarlier: true,
      loading: true,
      error: null,
      buttonAction: 'loading',
    })

    expect(
      deriveEarlierBarState({
        hasEarlier: false,
        startOffset: 0,
        loadingEarlier: false,
        earlierError: null,
      }),
    ).toEqual({
      visible: false,
      canLoadEarlier: false,
      loading: false,
      error: null,
      buttonAction: 'load',
    })
  })

  it('defines retry and earlier-load failure copy in both en and zh-CN board locales', () => {
    expect(enBoard.logs.retryLoadEarlier).toBeTruthy()
    expect(enBoard.logs.loadEarlierFailed).toContain('{{error}}')
    expect(zhBoard.logs.retryLoadEarlier).toBeTruthy()
    expect(zhBoard.logs.loadEarlierFailed).toContain('{{error}}')
  })
})
