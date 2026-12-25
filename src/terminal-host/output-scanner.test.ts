import { describe, expect, it } from 'vitest'
import { OutputScanner } from './output-scanner'

const ALL_ON = '\x1b[?1049h\x1b[?2004h'

/** The two modes after `chunks`, from a terminal where both are `on` before. */
function modes(chunks: string[], on = false): { paste: boolean; alternate: boolean } {
  const scanner = new OutputScanner()
  if (on) scanner.scan(ALL_ON)
  for (const chunk of chunks) scanner.scan(chunk)
  return { paste: scanner.bracketedPaste, alternate: scanner.alternateScreen }
}

const both = (value: boolean) => ({ paste: value, alternate: value })

describe('OutputScanner private modes', () => {
  it.each([
    ['\x1b[?1049;2004h', false, both(true)],
    ['\x1b[?2004;1049h', false, both(true)],
    ['\x1b[?1;1047;25;2004h', false, both(true)],
    ['\x1b[?47;1049;2004l', true, both(false)],
    ['\x1b[?2004;1l', true, { paste: false, alternate: true }],
    ['\x1b[?25;1049l', true, { paste: true, alternate: false }],
    ['\x1b[?1049;2004h\x1b[?2004l', false, { paste: false, alternate: true }],
    // Other modes, and what only looks like these.
    ['\x1b[?1;25;1000;1006h', false, both(false)],
    ['\x1b[?1;25;1000;1006l', true, both(true)],
    ['\x1b[?12004;10490;147h', false, both(false)],
    ['\x1b[1049;2004h', false, both(false)],
    ['\x1b[?1049;2004$p', false, both(false)],
    ['\x1b[?1049;2004s text h', false, both(false)],
    ['\x1b[?;h', false, both(false)],
  ])('reads %j, whole and cut in two anywhere', (output, on, expected) => {
    const text = `before ${output} after`
    expect(modes([text], on)).toEqual(expected)
    for (let at = 0; at <= text.length; at++) {
      expect(modes([text.slice(0, at), text.slice(at)], on), `cut at ${at}`).toEqual(expected)
    }
    expect(modes([...text], on)).toEqual(expected)
  })

  it('gives up on a list that never ends, fast, and reads what follows', () => {
    const scanner = new OutputScanner()
    scanner.scan('\x1b[?')
    const started = performance.now()
    for (let i = 0; i < 200_000; i++) scanner.scan('1;')
    scanner.scan(`\x1b[?${'1;'.repeat(1_000_000)}2004h`)
    scanner.scan('\x1b[?'.repeat(200_000))
    expect(performance.now() - started).toBeLessThan(2_000)
    expect(scanner.bracketedPaste).toBe(false)
    scanner.scan('\x1b[?1049;2004h')
    expect(scanner.bracketedPaste).toBe(true)
    expect(scanner.alternateScreen).toBe(true)
  })

  it('still reads a title cut in two', () => {
    const scanner = new OutputScanner()
    scanner.scan('\x1b]0;my ')
    scanner.scan('title\x07')
    expect(scanner.title).toBe('my title')
  })

  it('tracks primary OSC 133 A/B prompt marks across chunk splits and ignores continuation prompts', () => {
    for (const seq of [
      '\x1b]133;A\x07',
      '\x1b]133;A;k=i\x07',
      '\x1b]133;A\x1b\\',
      '\x1b]133;B\x1b\\',
    ]) {
      for (let at = 0; at <= seq.length; at++) {
        const scanner = new OutputScanner()
        scanner.scan(seq.slice(0, at))
        scanner.scan(seq.slice(at))
        expect(scanner.promptSeq, `${JSON.stringify(seq)} cut at ${at}`).toBe(1)
      }
    }

    const scanner = new OutputScanner()
    // Secondary/continuation prompts (PS2) and right prompts must not count as primary prompts.
    scanner.scan('\x1b]133;A;k=s\x07> \x1b]133;B\x07')
    scanner.scan('\x1b]133;A;k=c\x1b\\> \x1b]133;B\x1b\\')
    scanner.scan('\x1b]133;A;k=r\x07right')
    expect(scanner.promptSeq).toBe(0)

    // Returning to a primary prompt increments promptSeq again.
    scanner.scan('\x1b]133;D;0\x07\x1b]133;A\x07% \x1b]133;B\x07')
    expect(scanner.promptSeq).toBe(2)
  })
})
