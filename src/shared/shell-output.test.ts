import { describe, expect, it } from 'vitest'
import {
  extractCommandContent,
  splitShellTail,
} from '../renderer/src/features/session/entries/shell'
import {
  SHELL_TAIL,
  advanceAnsiTone,
  ansiRuns,
  getShellChunkRuns,
  parseAnsiRuns,
  unwrapFencedBlock,
  updateShellOutputStream,
  type AnsiRun,
  type ShellOutputStreamState,
} from './shell-output'

function normalizeRuns(runs: readonly AnsiRun[]): AnsiRun[] {
  const out: AnsiRun[] = []
  for (const run of runs) {
    if (!run.text) continue
    const last = out[out.length - 1]
    if (last && last.tone === run.tone) last.text += run.text
    else out.push({ text: run.text, tone: run.tone })
  }
  return out
}

function flattenStreamRuns(state: ShellOutputStreamState): AnsiRun[] {
  const combined: AnsiRun[] = []
  if (state.earlier > 0) {
    for (const chunk of state.frozenChunks) {
      combined.push(...getShellChunkRuns(chunk))
    }
    if (state.activeEarlierRuns !== null) {
      combined.push(...state.activeEarlierRuns)
    } else {
      combined.push(
        ...ansiRuns(state.trimmed.slice(state.frozenEnd, state.splitAt), state.frozenEndTone),
      )
    }
    combined.push({ text: '\n', tone: state.shownStartTone })
  }
  combined.push(...ansiRuns(state.shown, state.shownStartTone))
  return normalizeRuns(combined)
}

describe('unwrapFencedBlock', () => {
  it('unwraps single fenced blocks with or without info strings and surrounding whitespace', () => {
    expect(unwrapFencedBlock('```\nhello\nworld\n```')).toBe('hello\nworld')
    expect(unwrapFencedBlock('  ```bash\necho ok\n```  \n')).toBe('echo ok')
    expect(unwrapFencedBlock('```\n```')).toBe('')
    expect(unwrapFencedBlock('```sh\n```')).toBe('')
    expect(unwrapFencedBlock('```\n\n```')).toBe('')
    expect(unwrapFencedBlock('```\n\n\n```')).toBe('\n')
    expect(unwrapFencedBlock('````\n```\ninner\n```\n````')).toBe('```\ninner\n```')
  })

  it('rejects multi-block, indented inner fences, mismatched fences, and malformed blocks', () => {
    expect(unwrapFencedBlock('```\nfirst\n```\n\n```\nsecond\n```')).toBeNull()
    expect(unwrapFencedBlock('```\n  ```ts\n```')).toBeNull()
    expect(unwrapFencedBlock('```\n\t```\n```')).toBeNull()
    expect(unwrapFencedBlock('```\nfoo ```bar\n  ```\n```')).toBeNull()
    expect(unwrapFencedBlock('```\n````')).toBeNull()
    expect(unwrapFencedBlock('````\n```')).toBeNull()
    expect(unwrapFencedBlock('```\nfoo\n````')).toBeNull()
    expect(unwrapFencedBlock('```\nfoo```')).toBeNull()
    expect(unwrapFencedBlock('```sh`bad\nfoo\n```')).toBeNull()
    expect(unwrapFencedBlock('``````')).toBeNull()
    expect(unwrapFencedBlock('plain output')).toBeNull()
  })

  it('keeps inline mid-line backticks inside a valid single fenced block', () => {
    expect(unwrapFencedBlock('```\nconsole.log("```")\nnext line\n```')).toBe(
      'console.log("```")\nnext line',
    )
  })

  it('unwraps large fenced logs cleanly without regex backtracking', () => {
    const body = Array.from({ length: 4_000 }, (_, i) => `line ${i}: ok`).join('\n')
    const fenced = `\`\`\`\n${body}\n\`\`\``
    expect(unwrapFencedBlock(fenced)).toBe(body)
  })
})

describe('extractCommandContent', () => {
  it('unwraps fenced output, skips command echoes, deduplicates blocks, and preserves rest items', () => {
    const result = extractCommandContent(
      [
        { type: 'markdown', markdown: '`$ pytest -q`' },
        { type: 'markdown', markdown: '```\r\nPASS a\r\nPASS b\r\n```' },
        { type: 'markdown', markdown: 'PASS a\nPASS b\n\n' },
        { type: 'diff', path: 'a.ts', oldText: 'old', newText: 'new' },
        { type: 'markdown', markdown: '```\nPASS c\n```' },
      ],
      'pytest -q',
    )
    expect(result.output).toBe('PASS a\nPASS b\nPASS c')
    expect(result.rest).toEqual([
      { item: { type: 'diff', path: 'a.ts', oldText: 'old', newText: 'new' }, index: 3 },
    ])
  })

  it('does not treat long unfenced output beginning with $ as a command echo', () => {
    const longOutput = `$ pytest\n${'passing test line\n'.repeat(500)}`
    const result = extractCommandContent([{ type: 'markdown', markdown: longOutput }], 'pytest')
    expect(result.output).toBe(longOutput.slice(0, -1))
  })
})

describe('parseAnsiRuns and advanceAnsiTone', () => {
  it('parses tones, resets, compound codes, extended colors, and strips non-SGR escapes', () => {
    const input =
      '\x1b]0;build\x07\x1b[?25l\x1b[31merr\x1b[1m still-red\x1b[0m plain \x1b[1mbold\x1b[22m norm \x1b[38;5;196;32mok\x1b[39m \x1b[38;2;1;2;3;90mdim\x1b[m\x1b]8;;https://example.com\x1b\\link'
    const parsed = parseAnsiRuns(input)
    expect(parsed.runs).toEqual([
      { text: 'err still-red', tone: 'red' },
      { text: ' plain ', tone: null },
      { text: 'bold', tone: 'bold' },
      { text: ' norm ', tone: null },
      { text: 'ok', tone: 'green' },
      { text: ' ', tone: null },
      { text: 'dim', tone: 'dim' },
      { text: 'link', tone: null },
    ])
    expect(parsed.endTone).toBeNull()
  })

  it('preserves initialTone across escape-free chunks and compound SGR transitions', () => {
    expect(parseAnsiRuns('plain continuation', 'red')).toEqual({
      runs: [{ text: 'plain continuation', tone: 'red' }],
      endTone: 'red',
    })
    expect(parseAnsiRuns('\x1b[1mstill green\x1b[0m reset', 'green')).toEqual({
      runs: [
        { text: 'still green', tone: 'green' },
        { text: ' reset', tone: null },
      ],
      endTone: null,
    })
    expect(parseAnsiRuns('', 'dim')).toEqual({ runs: [], endTone: 'dim' })
  })

  it('matches parseAnsiRuns endTone in advanceAnsiTone across arbitrary slices', () => {
    const sample =
      'head\n\x1b[31mred line\nplain red\n\x1b[32mgreen\x1b[1m bold-green\n\x1b[0mnormal'
    for (const start of [0, 5, 14, 24, 35]) {
      for (const end of [start, start + 7, 25, 45, sample.length]) {
        const clampedEnd = Math.min(end, sample.length)
        for (const initial of [null, 'red', 'green', 'dim', 'bold'] as const) {
          expect(advanceAnsiTone(sample, start, clampedEnd, initial)).toBe(
            parseAnsiRuns(sample.slice(start, clampedEnd), initial).endTone,
          )
        }
      }
    }
  })
})

describe('updateShellOutputStream', () => {
  it('matches splitShellTail across boundary line counts and empty-line edge cases', () => {
    const cases = [
      '',
      'single line',
      'single line\n',
      Array.from({ length: SHELL_TAIL }, (_, i) => `L${i}`).join('\n'),
      Array.from({ length: SHELL_TAIL + 1 }, (_, i) => `L${i}`).join('\n'),
      Array.from({ length: 250 }, (_, i) => `L${i}`).join('\n'),
      `${Array.from({ length: 40 }, (_, i) => `L${i}`).join('\n')}\n`,
      `${Array.from({ length: 40 }, (_, i) => `L${i}`).join('\n')}\n\n`,
      `\n${Array.from({ length: SHELL_TAIL }, (_, i) => `L${i}`).join('\n')}`,
      `\n\n${Array.from({ length: SHELL_TAIL + 5 }, (_, i) => `L${i}`).join('\n')}`,
      '\n'.repeat(25),
    ]

    for (const text of cases) {
      const expected = splitShellTail(text)
      const state = updateShellOutputStream(null, text, true, { chunkLines: 8 })
      expect(state.shown).toBe(expected.shown)
      expect(state.earlier).toBe(expected.earlier)
      expect(state.splitAt).toBe(expected.splitAt)
      if (state.earlier > 0) {
        const reconstructedEarlier =
          state.frozenChunks.map((chunk) => chunk.text).join('') +
          state.trimmed.slice(state.frozenEnd, state.splitAt)
        expect(reconstructedEarlier).toBe(state.trimmed.slice(0, state.splitAt))
      }
      expect(flattenStreamRuns(state)).toEqual(normalizeRuns(ansiRuns(state.trimmed)))
    }
  })

  it('freezes history chunks incrementally, keeps references stable, and carries ANSI tone across chunks and tail', () => {
    const opts = { chunkLines: 10, chunkChars: 16_384 }
    let state: ShellOutputStreamState | null = null
    let output = ''
    const seenChunkRefs = new Map<number, ShellOutputStreamState['frozenChunks'][number]>()

    for (let i = 0; i < 60; i++) {
      let line: string
      if (i === 3) line = `\x1b[31merror opened at line ${i}`
      else if (i === 25) line = `\x1b[1mbold while still red at line ${i}`
      else if (i === 37) line = `\x1b[0mreset at line ${i}`
      else if (i === 41) line = `\x1b[32mgreen opened at line ${i}`
      else if (i === 52) line = `\x1b[2mdim opened at line ${i}`
      else line = `plain line ${i}`

      output = i === 0 ? `${line}\n` : `${output}${line}\n`
      const prevFrozen = state?.frozenChunks
      const prevChunkCount = prevFrozen?.length ?? 0

      state = updateShellOutputStream(state, output, true, opts)

      // Idempotency: re-running with the exact same source returns the exact same state reference.
      expect(updateShellOutputStream(state, output, true, opts)).toBe(state)

      // Every previously frozen chunk keeps its exact object identity across all later appends.
      for (const chunk of state.frozenChunks) {
        const existing = seenChunkRefs.get(chunk.id)
        if (existing) expect(chunk).toBe(existing)
        else seenChunkRefs.set(chunk.id, chunk)
      }
      if (prevFrozen && state.frozenChunks.length === prevChunkCount) {
        expect(state.frozenChunks).toBe(prevFrozen)
      }

      // Concatenating all chunks + active earlier + tail matches full-text ANSI parse identically.
      expect(flattenStreamRuns(state)).toEqual(normalizeRuns(ansiRuns(state.trimmed)))
    }

    expect(state).not.toBeNull()
    // 60 lines -> 48 earlier lines, 10 lines per chunk -> 4 frozen chunks (40 lines) + 8 active.
    expect(state!.earlier).toBe(60 - SHELL_TAIL)
    expect(state!.frozenChunks).toHaveLength(4)
    expect(state!.frozenChunks[0]!.startTone).toBeNull()
    expect(state!.frozenChunks[0]!.endTone).toBe('red')
    // Chunk 1 has no escape codes at all, yet inherits and passes through 'red'.
    expect(state!.frozenChunks[1]!.text.includes('\x1b')).toBe(false)
    expect(state!.frozenChunks[1]!.startTone).toBe('red')
    expect(state!.frozenChunks[1]!.endTone).toBe('red')
    // Chunk 2 sees \x1b[1m (keeps 'red') and stays 'red' through line 29.
    expect(state!.frozenChunks[2]!.startTone).toBe('red')
    expect(state!.frozenChunks[2]!.endTone).toBe('red')
    // Chunk 3 resets at line 37 and ends null.
    expect(state!.frozenChunks[3]!.startTone).toBe('red')
    expect(state!.frozenChunks[3]!.endTone).toBeNull()
    // Active earlier contains line 41 (\x1b[32m), carrying 'green' into shown.
    expect(state!.shownStartTone).toBe('green')

    // Appending partial characters on the last line (no newline) keeps frozenChunks AND activeEarlierRuns intact.
    const beforePartial = state!
    const withPartial = updateShellOutputStream(
      beforePartial,
      `${output.slice(0, -1)} [progress]`,
      true,
      opts,
    )
    expect(withPartial.frozenChunks).toBe(beforePartial.frozenChunks)
    expect(withPartial.activeEarlierRuns).toBe(beforePartial.activeEarlierRuns)
    expect(withPartial.shown).toContain('[progress]')
    expect(flattenStreamRuns(withPartial)).toEqual(normalizeRuns(ansiRuns(withPartial.trimmed)))
  })

  it('tracks tone lazily while collapsed and populates runs once when expanded', () => {
    const opts = { chunkLines: 10 }
    let state: ShellOutputStreamState | null = null
    let output = ''

    for (let i = 0; i < 40; i++) {
      const line = i === 2 ? '\x1b[31mpersistent red' : `line ${i}`
      output += `${line}\n`
      state = updateShellOutputStream(state, output, false, opts)
    }

    expect(state!.frozenChunks.length).toBeGreaterThanOrEqual(2)
    expect(state!.activeEarlierRuns).toBeNull()
    expect(state!.shownStartTone).toBe('red')
    for (const chunk of state!.frozenChunks) {
      expect(chunk.runs).toBeNull()
    }

    const collapsedChunks = state!.frozenChunks
    const expanded = updateShellOutputStream(state, output, true, opts)
    // Expanding reuses frozen chunk objects without rebuilding history.
    expect(expanded.frozenChunks).toBe(collapsedChunks)
    expect(expanded.activeEarlierRuns).not.toBeNull()
    // Idempotent once expanded.
    expect(updateShellOutputStream(expanded, output, true, opts)).toBe(expanded)

    // Lazy chunk runs are computed once and cached by chunk identity.
    const firstChunk = expanded.frozenChunks[0]!
    const runsA = getShellChunkRuns(firstChunk)
    const runsB = getShellChunkRuns(firstChunk)
    expect(runsA).toBe(runsB)
    expect(flattenStreamRuns(expanded)).toEqual(normalizeRuns(ansiRuns(expanded.trimmed)))

    // Collapsing again, streaming through another chunk boundary, then re-expanding stays exact.
    let collapsed = updateShellOutputStream(expanded, output, false, opts)
    for (let i = 40; i < 65; i++) {
      output += i === 45 ? '\x1b[0m\n' : `line ${i}\n`
      collapsed = updateShellOutputStream(collapsed, output, false, opts)
    }
    expect(collapsed.activeEarlierRuns).toBeNull()
    expect(collapsed.shownStartTone).toBeNull()
    const reExpanded = updateShellOutputStream(collapsed, output, true, opts)
    expect(reExpanded.frozenChunks).toBe(collapsed.frozenChunks)
    expect(flattenStreamRuns(reExpanded)).toEqual(normalizeRuns(ansiRuns(reExpanded.trimmed)))
  })

  it('handles pure-escape lines at chunk and tail boundaries and multi-chunk batch appends', () => {
    const opts = { chunkLines: 10 }
    // Pure escape sequence line right before splitAt and across chunk boundaries.
    let state: ShellOutputStreamState | null = null
    let text = ''
    for (let i = 0; i < 35; i++) {
      if (i === 9) text += '\x1b[31m\n'
      else if (i === 19) text += '\x1b[32m\n'
      else if (i === 22) text += '\x1b[2m\n'
      else text += `row ${i}\n`
      state = updateShellOutputStream(state, text, true, opts)
      expect(flattenStreamRuns(state)).toEqual(normalizeRuns(ansiRuns(state.trimmed)))
    }
    expect(state!.frozenChunks[0]!.endTone).toBe('red')
    expect(state!.frozenChunks[1]!.startTone).toBe('red')
    expect(state!.frozenChunks[1]!.endTone).toBe('green')
    expect(state!.shownStartTone).toBe('dim')

    // Multi-chunk batch append in a single frame freezes multiple chunks cleanly.
    const batchLines = Array.from({ length: 45 }, (_, i) =>
      i === 15 ? '\x1b[0mreset-in-batch' : `batch ${i}`,
    ).join('\n')
    const batched = updateShellOutputStream(state, `${text}${batchLines}\n`, true, opts)
    expect(batched.frozenChunks.length).toBeGreaterThan(state!.frozenChunks.length + 2)
    expect(batched.frozenChunks[0]).toBe(state!.frozenChunks[0])
    expect(batched.frozenChunks[1]).toBe(state!.frozenChunks[1])
    expect(batched.shownStartTone).toBeNull()
    expect(flattenStreamRuns(batched)).toEqual(normalizeRuns(ansiRuns(batched.trimmed)))
  })

  it('rebuilds cleanly on clear, truncation, sliding-window cut, and mid-text rewrite', () => {
    const opts = { chunkLines: 10 }
    const lines = Array.from({ length: 45 }, (_, i) =>
      i === 1 ? '\x1b[31mred start' : `line ${i}`,
    )
    const initialText = `${lines.join('\n')}\n`
    const initial = updateShellOutputStream(null, initialText, true, opts)
    expect(initial.generation).toBe(0)
    expect(initial.frozenChunks.length).toBeGreaterThan(0)
    expect(initial.shownStartTone).toBe('red')

    // 1. Clear to empty string and stream fresh plain text: stale red tone must not leak.
    const cleared = updateShellOutputStream(initial, '', true, opts)
    expect(cleared.generation).toBe(1)
    expect(cleared.earlier).toBe(0)
    expect(cleared.frozenChunks).toEqual([])
    expect(cleared.shown).toBe('')
    expect(cleared.shownStartTone).toBeNull()

    const restarted = updateShellOutputStream(cleared, 'fresh plain line\n', true, opts)
    expect(restarted.shown).toBe('fresh plain line')
    expect(restarted.shownStartTone).toBeNull()
    expect(flattenStreamRuns(restarted)).toEqual([{ text: 'fresh plain line', tone: null }])

    // 2. Sliding-window truncation (like 64 KiB cutToolOutput prepending ellipsis).
    const windowedText = `…\n${lines.slice(10).join('\n')}\n`
    const windowed = updateShellOutputStream(initial, windowedText, true, opts)
    expect(windowed.generation).toBe(initial.generation + 1)
    expect(windowed.shownStartTone).toBeNull()
    expect(flattenStreamRuns(windowed)).toEqual(normalizeRuns(ansiRuns(windowed.trimmed)))

    // 3. Same-length mid-text rewrite invalidates frozen cache and rebuilds.
    const rewrittenLines = lines.slice()
    rewrittenLines[5] = 'LINE 5'
    const rewrittenText = `${rewrittenLines.join('\n')}\n`
    const rewritten = updateShellOutputStream(initial, rewrittenText, true, opts)
    expect(rewritten.generation).toBe(initial.generation + 1)
    expect(rewritten.frozenChunks[0]).not.toBe(initial.frozenChunks[0])
    expect(flattenStreamRuns(rewritten)).toEqual(normalizeRuns(ansiRuns(rewritten.trimmed)))

    // 4. Shortening output rebuilds accurately.
    const shortened = updateShellOutputStream(initial, 'only one line\n', true, opts)
    expect(shortened.generation).toBe(initial.generation + 1)
    expect(shortened.earlier).toBe(0)
    expect(shortened.frozenChunks).toEqual([])
    expect(shortened.shown).toBe('only one line')
    expect(shortened.shownStartTone).toBeNull()
  })

  it('produces identical chunk boundaries for char-capped long lines incrementally vs from scratch', () => {
    const opts = { chunkLines: 200, chunkChars: 256 }
    let incremental: ShellOutputStreamState | null = null
    let text = ''
    for (let i = 0; i < 30; i++) {
      const color = i % 3 === 0 ? '\x1b[32m' : i % 3 === 1 ? '\x1b[31m' : '\x1b[0m'
      text += `${color}row-${i}-${'x'.repeat(80)}\n`
      incremental = updateShellOutputStream(incremental, text, true, opts)
    }
    const fresh = updateShellOutputStream(null, text, true, opts)
    expect(incremental!.frozenChunks.map((c) => [c.start, c.end, c.startTone, c.endTone])).toEqual(
      fresh.frozenChunks.map((c) => [c.start, c.end, c.startTone, c.endTone]),
    )
    expect(flattenStreamRuns(incremental!)).toEqual(normalizeRuns(ansiRuns(fresh.trimmed)))
  })

  it('streams thousands of ANSI lines incrementally without rescanning frozen history', () => {
    const totalFrames = 1_200
    let rawBody = ''
    let state: ShellOutputStreamState | null = null
    const frozenById = new Map<number, ShellOutputStreamState['frozenChunks'][number]>()

    const startedAt = performance.now()
    for (let i = 0; i < totalFrames; i++) {
      const tone = i % 4 === 0 ? '\x1b[32mPASS' : i % 4 === 1 ? '\x1b[31mFAIL' : '\x1b[90minfo'
      rawBody += `${tone}\x1b[0m test-case-${i} duration=${i}ms\n`
      const extracted = extractCommandContent(
        [{ type: 'markdown', markdown: `\`\`\`\n${rawBody}\`\`\`` }],
        'pnpm test',
      )
      state = updateShellOutputStream(state, extracted.output ?? '', true)
      for (const chunk of state.frozenChunks) {
        const cached = frozenById.get(chunk.id)
        if (cached) expect(chunk).toBe(cached)
        else frozenById.set(chunk.id, chunk)
      }
    }
    const elapsedMs = performance.now() - startedAt

    expect(state).not.toBeNull()
    expect(state!.earlier).toBe(totalFrames - SHELL_TAIL)
    // 1,188 earlier lines with 200 lines/chunk -> 5 frozen chunks (1,000 lines) + 188 active.
    expect(state!.frozenChunks).toHaveLength(5)
    expect(flattenStreamRuns(state!)).toEqual(normalizeRuns(ansiRuns(state!.trimmed)))
    // Guard against quadratic regressions while leaving generous headroom for busy CI runners.
    expect(elapsedMs).toBeLessThan(5_000)
  })
})
