import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { createLineForwarder, DEFAULT_MAX_LINE_BYTES, forwardOutputLines } from './forward-output'

describe('createLineForwarder', () => {
  it('forwards normal multiline, CRLF, cross-chunk, and trailing lines identically', () => {
    const lines: string[] = []
    const forwarder = createLineForwarder((line) => lines.push(line))

    forwarder.push('first\n\nsecond\r\nthird')
    forwarder.push(' continued\r')
    forwarder.push('\nfourth')
    forwarder.end()

    expect(lines).toEqual(['first', 'second', 'third continued', 'fourth'])
    expect(forwarder.bufferedBytes).toBe(0)
  })

  it('keeps lines at exactly the 64 KiB cap intact without truncation', () => {
    const lines: string[] = []
    const forwarder = createLineForwarder((line) => lines.push(line))
    const exact = 'a'.repeat(DEFAULT_MAX_LINE_BYTES)

    forwarder.push(exact.slice(0, 32 * 1024))
    forwarder.push(exact.slice(32 * 1024))
    expect(lines).toEqual([])
    expect(forwarder.bufferedBytes).toBe(DEFAULT_MAX_LINE_BYTES)

    forwarder.push('\nnext\n')
    expect(lines).toEqual([exact, 'next'])
  })

  it('truncates lines over 64 KiB, drops the remainder until newline, and logs discarded byte count', () => {
    const lines: string[] = []
    const forwarder = createLineForwarder((line) => lines.push(line))

    // Feed 16 MiB across 256 chunks without a newline: stays bounded and linear.
    const chunk = 'x'.repeat(64 * 1024)
    const started = performance.now()
    for (let i = 0; i < 256; i++) {
      forwarder.push(chunk)
      expect(forwarder.bufferedBytes).toBeLessThanOrEqual(DEFAULT_MAX_LINE_BYTES)
    }
    expect(performance.now() - started).toBeLessThan(1000)

    // Only the initial truncated prefix has been emitted so far.
    expect(lines).toHaveLength(1)
    expect(lines[0]).toBe(`${chunk}... [line truncated at ${DEFAULT_MAX_LINE_BYTES} bytes]`)
    expect(forwarder.bufferedBytes).toBe(0)

    // Ending the oversized line with CRLF reports exact discarded bytes (excluding CRLF) and resumes.
    forwarder.push('\r\nrecovered line\n')
    expect(lines).toHaveLength(3)
    expect(lines[1]).toBe(`[output line truncated: discarded ${255 * 64 * 1024} remaining bytes]`)
    expect(lines[2]).toBe('recovered line')
  })

  it('flushes discarded byte count when an oversized line ends at EOF without a newline', () => {
    const lines: string[] = []
    const forwarder = createLineForwarder((line) => lines.push(line), { maxLineBytes: 16 })

    forwarder.push('0123456789abcdef')
    expect(lines).toEqual([])
    forwarder.push('Z')
    expect(lines).toEqual(['0123456789abcdef... [line truncated at 16 bytes]'])

    forwarder.end()
    expect(lines).toEqual([
      '0123456789abcdef... [line truncated at 16 bytes]',
      '[output line truncated: discarded 1 remaining byte]',
    ])
  })

  it('does not split multi-byte UTF-8 characters or surrogate pairs at the byte limit', () => {
    const lines: string[] = []
    const forwarder = createLineForwarder((line) => lines.push(line), { maxLineBytes: 6 })

    // 4 ASCII bytes + 4-byte emoji exceeds 6 bytes; emoji is excluded rather than split.
    forwarder.push('abcd😀ef\n')
    expect(lines).toEqual([
      'abcd... [line truncated at 6 bytes]',
      '[output line truncated: discarded 6 remaining bytes]',
    ])
  })

  it('keeps pure CR progress streams bounded in memory and logs the final frame', () => {
    const lines: string[] = []
    const forwarder = createLineForwarder((line) => lines.push(line))

    for (let i = 1; i <= 5000; i++) {
      forwarder.push(`Downloading ${i}/5000\r`)
      expect(forwarder.bufferedBytes).toBeLessThan(64)
    }
    expect(lines).toEqual([])

    // Trailing CR followed by stream end still writes the final progress frame.
    forwarder.end()
    expect(lines).toEqual(['Downloading 5000/5000'])

    // CR progress followed by final frame and newline writes only the final frame.
    const lines2: string[] = []
    const forwarder2 = createLineForwarder((line) => lines2.push(line))
    forwarder2.push('step 1\rstep 2\r\rstep 3\n')
    expect(lines2).toEqual(['step 3'])
  })
})

describe('forwardOutputLines', () => {
  it('forwards lines from a readable stream with bounded truncation', async () => {
    const stream = new PassThrough()
    const lines: string[] = []
    forwardOutputLines(stream, (line) => lines.push(line), { maxLineBytes: 8 })

    const ended = new Promise<void>((resolve) => stream.once('end', resolve))
    stream.write('ok\n')
    stream.write('0123456789\n')
    stream.write('tail')
    stream.end()
    await ended

    expect(lines).toEqual([
      'ok',
      '01234567... [line truncated at 8 bytes]',
      '[output line truncated: discarded 2 remaining bytes]',
      'tail',
    ])
  })
})
