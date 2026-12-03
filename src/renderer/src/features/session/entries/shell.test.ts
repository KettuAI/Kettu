import { describe, expect, it } from 'vitest'
import type { AnyToolContent, ToolContent } from '@shared/thread'
import {
  ansiRuns,
  commandOutput,
  exitOf,
  extractCommandContent,
  isCommandEcho,
  SHELL_TAIL,
  shellTail,
  splitShellTail,
} from './shell'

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

const md = (markdown: string): ToolContent => ({ type: 'markdown', markdown })
const img: ToolContent = {
  type: 'ref',
  ref: { kind: 'image', mimeType: 'image/png', data: 'aGVsbG8=' },
}
const link: ToolContent = {
  type: 'ref',
  ref: { kind: 'link', uri: 'file:///repo/out.txt', name: 'out.txt' },
}
const diff = (path: string): ToolContent => ({
  type: 'diff',
  path,
  oldText: 'before\n',
  newText: 'after\n',
})

describe('extractCommandContent and commandOutput', () => {
  it('extracts non-fenced plain text verbatim with ===, Windows backslashes, and bare URLs', () => {
    const command = "echo 'C:\\Users\\demo\\.local\\bin\\tool.exe'; echo ===; echo '2.1.0'; exit 1"
    const plain =
      'C:\\Users\\demo\\.local\\bin\\tool.exe\n===\n2.1.0\nhttps://example.com/docs?v=2.1.0\n# comment *literal*'
    const content: ToolContent[] = [md(`$ ${command}`), md(`${plain}\r\n`)]

    const extracted = extractCommandContent(content, command)
    expect(extracted).toEqual({ output: plain, rest: [] })
    expect(commandOutput(content, command)).toBe(plain)
  })

  it('skips standalone $ <command> echoes across bare, fenced, inline-code, and multiline forms', () => {
    expect(isCommandEcho(md('$ echo hi'), 'echo hi')).toBe(true)
    expect(isCommandEcho(md('$ echo hi\n'), 'echo hi\n')).toBe(true)
    expect(isCommandEcho(md('```\n$ echo hi\n```'), 'echo hi')).toBe(true)
    expect(isCommandEcho(md('`$ echo hi`'), 'echo hi')).toBe(true)
    expect(isCommandEcho(md('``$ echo `date` ``'), 'echo `date`')).toBe(true)
    expect(isCommandEcho(md('$ echo a\necho b'), 'echo a\necho b')).toBe(true)
    expect(isCommandEcho(md('$ ls'), '$ ls')).toBe(true)

    // Output without a "$ " prefix or mentioning a variable path must not be dropped.
    expect(isCommandEcho(md('ls'), 'ls')).toBe(false)
    expect(isCommandEcho(md('$HOME/bin/tool'), '$HOME/bin/tool')).toBe(false)
    expect(isCommandEcho(md('$ $HOME/bin/tool'), '$HOME/bin/tool')).toBe(true)
    expect(isCommandEcho(md('$ echo hi\nhi'), 'echo hi')).toBe(false)
    expect(isCommandEcho(md('$ '), '')).toBe(false)

    // Command echo alone produces no output and leaves no redundant result block.
    expect(extractCommandContent([md('$ exit 1')], 'exit 1')).toEqual({ output: null, rest: [] })
    expect(extractCommandContent([md('`$ npm test`')], 'npm test')).toEqual({
      output: null,
      rest: [],
    })
  })

  it('deduplicates equivalent text blocks and merges distinct stdout/stderr blocks cleanly', () => {
    const command = 'run-checks'
    expect(
      extractCommandContent(
        [
          md('$ run-checks'),
          md('line 1\nline 2\n'),
          md('line 1\r\nline 2'),
          md('```\nline 1\nline 2\n```'),
          md('stderr: failed'),
          md('$ run-checks'),
          md('stderr: failed\n'),
        ],
        command,
      ),
    ).toEqual({
      output: 'line 1\nline 2\nstderr: failed',
      rest: [],
    })

    // Preserves leading indentation in non-fenced output.
    expect(commandOutput([md('       3 notes.txt\n')], 'wc -l notes.txt')).toBe(
      '       3 notes.txt',
    )
  })

  it('keeps non-fenced output intact for failed commands and parses leading exit code lines', () => {
    const command = "echo 'C:\\Users\\demo\\.local\\bin\\tool.exe'; echo ===; exit 1"
    const plain = 'C:\\Users\\demo\\.local\\bin\\tool.exe\n==='
    const output = commandOutput([md(`$ ${command}`), md(plain)], command)
    expect(output).toBe(plain)
    expect(exitOf(output, 'failed', null)).toEqual({ code: null, output: plain })

    const withCode = commandOutput([md(`Exit code 1\n${plain}`)], command)
    expect(exitOf(withCode, 'failed', null)).toEqual({ code: 1, output: plain })

    const noOut = commandOutput([md('$ exit 1')], 'exit 1')
    expect(exitOf(noOut, 'failed', null)).toEqual({ code: null, output: null })
  })

  it('preserves mixed content and original indices across Claude Code, Codex, OpenCode, Pi, and ACP formats', () => {
    // Claude Code: fenced console block + carried image.
    expect(extractCommandContent([md('```console\nsaved\n```'), img], 'capture')).toEqual({
      output: 'saved',
      rest: [{ item: img, index: 1 }],
    })

    // Codex: 4-backtick outer fence containing triple backticks.
    expect(commandOutput([md('````\nhello\n```\nworld\n````')], 'cat a.md')).toBe(
      'hello\n```\nworld',
    )

    // OpenCode: fenced output + link ref, diff-only output, or unfenced failure message.
    expect(extractCommandContent([md('```\nok\n```'), link], 'gen')).toEqual({
      output: 'ok',
      rest: [{ item: link, index: 1 }],
    })
    expect(extractCommandContent([diff('/repo/a.ts')], 'gofmt -w a.ts')).toEqual({
      output: null,
      rest: [{ item: diff('/repo/a.ts'), index: 0 }],
    })
    expect(commandOutput([md('Not now, thanks')], 'ls -la')).toBe('Not now, thanks')

    // ACP mixed content: plain text + diffs, or ref before command echo + plain text.
    const d1 = diff('/repo/a.ts')
    const d2 = diff('/repo/b.ts')
    expect(extractCommandContent([md('ok\nall passed\n'), d1, d2], 'pnpm test')).toEqual({
      output: 'ok\nall passed',
      rest: [
        { item: d1, index: 1 },
        { item: d2, index: 2 },
      ],
    })
    expect(extractCommandContent([img, md('$ shot'), md('saved shot.png')], 'shot')).toEqual({
      output: 'saved shot.png',
      rest: [{ item: img, index: 0 }],
    })
    expect(extractCommandContent([md('$ shot'), img], 'shot')).toEqual({
      output: null,
      rest: [{ item: img, index: 1 }],
    })

    // Mixed fenced and unfenced output blocks merge cleanly.
    expect(extractCommandContent([md('```\nstdout\n```'), md('stderr')], 'cmd')).toEqual({
      output: 'stdout\nstderr',
      rest: [],
    })
  })

  it('keeps multi-fence or unclosed-fence plain output verbatim and ignores empty blocks', () => {
    const multiFence = '```ts\na()\n```\nbetween\n```ts\nb()\n```'
    expect(commandOutput([md(multiFence)], 'cat doc.md')).toBe(multiFence)

    const unclosed = '```\nhello```'
    expect(commandOutput([md(unclosed)], 'echo raw')).toBe(unclosed)

    const emptyCases: AnyToolContent[][] = [
      [],
      [md('')],
      [md('\n')],
      [md('   \n')],
      [md('```\n```')],
      [md('```\n\n```')],
      [md('$ true'), md('\n')],
    ]
    for (const content of emptyCases) {
      expect(extractCommandContent(content, 'true')).toEqual({ output: null, rest: [] })
    }
  })
})
