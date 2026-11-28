import { describe, expect, it } from 'vitest'
import { ansiRuns, SHELL_TAIL, shellTail, splitShellTail } from './shell'

function referenceTail(output: string): { shown: string; earlier: number; earlierText: string } {
  const lines = output.replace(/\n$/, '').split('\n')
  if (lines.length <= SHELL_TAIL) {
    return { shown: lines.join('\n'), earlier: 0, earlierText: '' }
  }
  const earlier = lines.length - SHELL_TAIL
  return {
    shown: lines.slice(-SHELL_TAIL).join('\n'),
    earlier,
    earlierText: lines.slice(0, earlier).join('\n'),
  }
}

describe('shellTail and splitShellTail', () => {
  it('matches split-based reference implementation across edge cases', () => {
    const cases = [
      '',
      '\n',
      '\n\n',
      '\n'.repeat(SHELL_TAIL - 1),
      '\n'.repeat(SHELL_TAIL),
      '\n'.repeat(SHELL_TAIL + 1),
      '\n'.repeat(SHELL_TAIL + 5),
      'single line',
      'single line\n',
      Array.from({ length: 5 }, (_, i) => `line-${i}`).join('\n'),
      Array.from({ length: SHELL_TAIL }, (_, i) => `line-${i}`).join('\n'),
      Array.from({ length: SHELL_TAIL }, (_, i) => `line-${i}`).join('\n') + '\n',
      Array.from({ length: SHELL_TAIL + 1 }, (_, i) => `line-${i}`).join('\n'),
      Array.from({ length: SHELL_TAIL + 1 }, (_, i) => `line-${i}`).join('\n') + '\n',
      Array.from({ length: SHELL_TAIL + 1 }, (_, i) => `line-${i}`).join('\n') + '\n\n',
      Array.from({ length: 2_500 }, (_, i) => `log entry #${i}: payload text`).join('\n') + '\n',
    ]

    for (const sample of cases) {
      const expected = referenceTail(sample)
      expect(shellTail(sample)).toEqual({ shown: expected.shown, earlier: expected.earlier })

      const split = splitShellTail(sample)
      expect(split.shown).toBe(expected.shown)
      expect(split.earlier).toBe(expected.earlier)
      const trimmed = sample.endsWith('\n') ? sample.slice(0, -1) : sample
      const earlierText = split.splitAt >= 0 ? trimmed.slice(0, split.splitAt) : ''
      expect(earlierText).toBe(expected.earlierText)
    }
  })

  it('fast-paths plain text in ansiRuns while preserving colored ANSI parsing', () => {
    expect(ansiRuns('')).toEqual([])
    expect(ansiRuns('plain output\nline 2')).toEqual([{ text: 'plain output\nline 2', tone: null }])
    expect(
      ansiRuns('\x1b[32mPASS\x1b[0m \x1b[31mFAIL\x1b[0m \x1b[2mdim\x1b[0m \x1b[1mbold\x1b[0m'),
    ).toEqual([
      { text: 'PASS', tone: 'green' },
      { text: ' ', tone: null },
      { text: 'FAIL', tone: 'red' },
      { text: ' ', tone: null },
      { text: 'dim', tone: 'dim' },
      { text: ' ', tone: null },
      { text: 'bold', tone: 'bold' },
    ])
  })
})
