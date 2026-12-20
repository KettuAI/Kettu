import { describe, expect, it } from 'vitest'
import { AgySuggestionStripper } from '../next-message-marker'
import { AgySystemMessageStripper, stripAgySystemMessage } from './agy-system-message'

const FULL_PREAMBLE =
  'The following is a <SYSTEM_MESSAGE> not actually sent by the user. ' +
  'It is provided by the system as important information to pay attention to.'

const SHORT_PREAMBLE = 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.'

const REAL_LEAK_BLOCK = [
  'user',
  FULL_PREAMBLE,
  '',
  '<SYSTEM_MESSAGE>',
  '[Message] timestamp=2026-12-07T13:37:52Z sender=5d467df6-1300-47b1-bfb8-f04c731578ce/task-2627 priority=MESSAGE_PRIORITY_HIGH content=Task id "5d467df6-1300-47b1-bfb8-f04c731578ce/task-2627" finished with result:',
  'Log: file:///tmp/.system_generated/tasks/task-2627.log',
  '</SYSTEM_MESSAGE>',
].join('\n')

function streamChunks(
  input: string,
  chunkSize: number,
  assertNoLeak?: (emittedSoFar: string) => void,
  mode: 'end' | 'abort' | 'replay' = 'end',
): string {
  const stripper = new AgySystemMessageStripper()
  let emitted = ''
  for (let i = 0; i < input.length; i += chunkSize) {
    emitted += stripper.push(input.slice(i, i + chunkSize))
    assertNoLeak?.(emitted)
  }
  const tail = stripper.finish(mode)
  const finalText = emitted + tail
  assertNoLeak?.(finalText)
  return finalText
}

describe('AgySystemMessageStripper and stripAgySystemMessage (#7856)', () => {
  it('strips leaked Antigravity <SYSTEM_MESSAGE> blocks across arbitrary chunk boundaries without mid-stream leaks', () => {
    const reply = 'Completed all 9 updates and verified the output.'
    const cases: Array<{ name: string; input: string; expected: string }> = [
      {
        name: 'standard trailing leak with user line and blank line',
        input: `${reply}\n${REAL_LEAK_BLOCK}`,
        expected: reply,
      },
      {
        name: 'trailing leak with blank line before user and trailing newline after closing tag',
        input: `${reply}\n\n${REAL_LEAK_BLOCK}\n\n`,
        expected: reply,
      },
      {
        name: 'leak without standalone user line',
        input: `${reply}\n${FULL_PREAMBLE}\n\n<SYSTEM_MESSAGE>\n[Message] ok\n</SYSTEM_MESSAGE>`,
        expected: reply,
      },
      {
        name: 'leak without blank line between preamble and opening tag',
        input: `${reply}\nuser\n${FULL_PREAMBLE}\n<SYSTEM_MESSAGE>\n[Message] ok\n</SYSTEM_MESSAGE>`,
        expected: reply,
      },
      {
        name: 'leak with up to two blank lines between header lines',
        input: `${reply}\nuser\n\n\n${FULL_PREAMBLE}\n\n\n<SYSTEM_MESSAGE>\n[Message] ok\n</SYSTEM_MESSAGE>`,
        expected: reply,
      },
      {
        name: 'leak with sentence-1-only preamble',
        input: `${reply}\nuser\n${SHORT_PREAMBLE}\n\n<SYSTEM_MESSAGE>\n[Message] ok\n</SYSTEM_MESSAGE>`,
        expected: reply,
      },
      {
        name: 'leak with CRLF line endings and trailing spaces on header and tags',
        input: `${reply}\r\nuser  \r\n${FULL_PREAMBLE}  \r\n\r\n<SYSTEM_MESSAGE> \t\r\n[Message] ok\r\n</SYSTEM_MESSAGE>  \r\n`,
        expected: reply,
      },
      {
        name: 'unclosed <SYSTEM_MESSAGE> block running to EOF',
        input: `${reply}\nuser\n${FULL_PREAMBLE}\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-07T13:37:52Z content=raw log...`,
        expected: reply,
      },
      {
        name: 'complete <SYSTEM_MESSAGE> opening tag right at EOF without newline',
        input: `${reply}\nuser\n${FULL_PREAMBLE}\n\n<SYSTEM_MESSAGE>`,
        expected: reply,
      },
      {
        name: 'message consisting solely of a leaked block',
        input: REAL_LEAK_BLOCK,
        expected: '',
      },
      {
        name: 'leading leaked block followed by real reply drops leading blank lines',
        input: `${REAL_LEAK_BLOCK}\n\nReal reply after leak.`,
        expected: 'Real reply after leak.',
      },
      {
        name: 'mid-reply leaked block preserves line separation',
        input: `First paragraph.\n${REAL_LEAK_BLOCK}\nSecond paragraph.`,
        expected: 'First paragraph.\nSecond paragraph.',
      },
      {
        name: 'mid-reply leaked block with surrounding blank lines keeps single blank line',
        input: `First paragraph.\n\n${REAL_LEAK_BLOCK}\n\nSecond paragraph.`,
        expected: 'First paragraph.\n\nSecond paragraph.',
      },
      {
        name: 'multiple consecutive leaked blocks are all stripped cleanly',
        input: `${reply}\n${REAL_LEAK_BLOCK}\n\n${REAL_LEAK_BLOCK}\n`,
        expected: reply,
      },
      {
        name: 'stray code fence and inline closing tag inside leaked body do not break stripping or outer fence state',
        input: [
          reply,
          'user',
          FULL_PREAMBLE,
          '',
          '<SYSTEM_MESSAGE>',
          '```diff',
          '- foo',
          'Log line mentioning </SYSTEM_MESSAGE> mid-line',
          '</SYSTEM_MESSAGE>',
          'Afterward:',
          '```ts',
          'user',
          FULL_PREAMBLE,
          '',
          '<SYSTEM_MESSAGE>',
          'literal inside code block after leak',
          '</SYSTEM_MESSAGE>',
          '```',
        ].join('\n'),
        expected: [
          reply,
          'Afterward:',
          '```ts',
          'user',
          FULL_PREAMBLE,
          '',
          '<SYSTEM_MESSAGE>',
          'literal inside code block after leak',
          '</SYSTEM_MESSAGE>',
          '```',
        ].join('\n'),
      },
    ]

    for (const { name, input, expected } of cases) {
      expect(stripAgySystemMessage(input), name).toBe(expected)
      for (const size of [1, 2, 3, 5, 13, 64]) {
        const streamed = streamChunks(input, size, (soFar) => {
          if (!expected.includes('literal inside code block')) {
            expect(soFar, `${name} (chunk ${size})`).not.toContain('not actually sent by the user')
            expect(soFar, `${name} (chunk ${size})`).not.toContain('<SYSTEM_MESSAGE>')
            expect(soFar, `${name} (chunk ${size})`).not.toContain('[Message]')
          }
        })
        expect(streamed, `${name} (chunk ${size})`).toBe(expected)
      }
    }
  })

  it('preserves literal <SYSTEM_MESSAGE> blocks inside CommonMark fenced code blocks verbatim', () => {
    const fencedCases = [
      ['```text', REAL_LEAK_BLOCK, '```'].join('\n'),
      ['~~~markdown', REAL_LEAK_BLOCK, '~~~'].join('\n'),
      ['````markdown', '```text', REAL_LEAK_BLOCK, '```', '````'].join('\n'),
      [
        '- ```text',
        '  user',
        `  ${FULL_PREAMBLE}`,
        '',
        '  <SYSTEM_MESSAGE>',
        '  body',
        '  </SYSTEM_MESSAGE>',
        '  ```',
      ].join('\n'),
      ['1. ```text', REAL_LEAK_BLOCK, '   ```'].join('\n'),
      [
        '> ```text',
        '> user',
        `> ${FULL_PREAMBLE}`,
        '>',
        '> <SYSTEM_MESSAGE>',
        '> body',
        '> </SYSTEM_MESSAGE>',
        '> ```',
      ].join('\n'),
      // Unclosed fence at EOF stays conservative and preserves literal content.
      ['```text', REAL_LEAK_BLOCK].join('\n'),
      // CRLF inside fence stays verbatim.
      `\`\`\`text\r\n${REAL_LEAK_BLOCK.replace(/\n/g, '\r\n')}\r\n\`\`\``,
    ]

    for (const sample of fencedCases) {
      expect(stripAgySystemMessage(sample)).toBe(sample)
      for (const size of [1, 3, 17]) {
        expect(streamChunks(sample, size)).toBe(sample)
      }
    }

    // Fenced example followed by a real leaked block outside the fence keeps the example
    // verbatim and strips only the outside leak (both LF and CRLF closing fences).
    const fencedWithOutsideLeak = `\`\`\`text\n${REAL_LEAK_BLOCK}\n\`\`\`\n${REAL_LEAK_BLOCK}`
    const expectedFenced = `\`\`\`text\n${REAL_LEAK_BLOCK}\n\`\`\``
    expect(stripAgySystemMessage(fencedWithOutsideLeak)).toBe(expectedFenced)
    for (const size of [1, 2, 7]) {
      expect(streamChunks(fencedWithOutsideLeak, size)).toBe(expectedFenced)
    }

    const crlfFencedWithOutsideLeak =
      `\`\`\`text\r\n${REAL_LEAK_BLOCK.replace(/\n/g, '\r\n')}\r\n\`\`\`\r\n` +
      `${REAL_LEAK_BLOCK.replace(/\n/g, '\r\n')}`
    const expectedCrlfFenced = `\`\`\`text\r\n${REAL_LEAK_BLOCK.replace(/\n/g, '\r\n')}\r\n\`\`\``
    expect(stripAgySystemMessage(crlfFencedWithOutsideLeak)).toBe(expectedCrlfFenced)
    for (const size of [1, 2, 7]) {
      expect(streamChunks(crlfFencedWithOutsideLeak, size)).toBe(expectedCrlfFenced)
    }
  })

  it('preserves inline code quoting <SYSTEM_MESSAGE> while still stripping outside leaks after closed inline code', () => {
    const inlinePreserved = [
      `Upstream emits \`${FULL_PREAMBLE}\` before \`<SYSTEM_MESSAGE>\` blocks.`,
      `\`${SHORT_PREAMBLE}\``,
      `Check \`prefix\nuser\n${FULL_PREAMBLE}\n<SYSTEM_MESSAGE>\nbody\n</SYSTEM_MESSAGE>\` end.`,
      `Check \`\`prefix\n${FULL_PREAMBLE}\n<SYSTEM_MESSAGE>\n\`code\`\n</SYSTEM_MESSAGE>\`\` end.`,
    ]

    for (const sample of inlinePreserved) {
      expect(stripAgySystemMessage(sample)).toBe(sample)
      for (const size of [1, 2, 9]) {
        expect(streamChunks(sample, size)).toBe(sample)
      }
    }

    // Balanced inline code at end of line (LF, CRLF, triple-backtick inline code, escaped backtick)
    // does not suppress stripping a real leaked block on the following line.
    const inlineThenLeak = [
      'Updated `qa.py` and `-done.jpg`',
      'Updated ``code``',
      'Inline ```triple```',
      'Escaped \\`backtick',
      'Unclosed `backtick\n',
    ]
    for (const prefix of inlineThenLeak) {
      const fullLf = `${prefix}\n${REAL_LEAK_BLOCK}`
      expect(stripAgySystemMessage(fullLf)).toBe(prefix)
      for (const size of [1, 3, 11]) {
        expect(streamChunks(fullLf, size)).toBe(prefix)
      }
    }

    const crlfInlineThenLeak = `Updated \`qa.py\`\r\n${REAL_LEAK_BLOCK.replace(/\n/g, '\r\n')}`
    expect(stripAgySystemMessage(crlfInlineThenLeak)).toBe('Updated `qa.py`')
    for (const size of [1, 2, 7]) {
      expect(streamChunks(crlfInlineThenLeak, size)).toBe('Updated `qa.py`')
    }
  })

  it('conservatively preserves ordinary prose, blockquotes, indented code, and bare XML tags', () => {
    const preserved = [
      // Quoting the preamble sentence in prose without a following standalone <SYSTEM_MESSAGE> line.
      FULL_PREAMBLE,
      `${FULL_PREAMBLE}\nThat line is added by upstream before internal reminders.`,
      // Arbitrary second sentence on the preamble line is rejected even if <SYSTEM_MESSAGE> follows.
      `${SHORT_PREAMBLE} This is an example in docs.\n\n<SYSTEM_MESSAGE>\nhello\n</SYSTEM_MESSAGE>`,
      // Non-standalone <SYSTEM_MESSAGE> line after preamble is prose, not a block.
      `${SHORT_PREAMBLE}\n<SYSTEM_MESSAGE> is the opening XML tag.`,
      // Bare <SYSTEM_MESSAGE> without the Antigravity preamble is untouched.
      'Here is the tag structure:\n<SYSTEM_MESSAGE>\nhello\n</SYSTEM_MESSAGE>',
      // Standalone `user` line followed by normal prose or a code fence.
      'The role header is:\nuser\nfollowed by the prompt.',
      'user\n```ts\nconst role = "user"\n```',
      // Markdown blockquote quoting a leaked block.
      [
        '> user',
        `> ${FULL_PREAMBLE}`,
        '>',
        '> <SYSTEM_MESSAGE>',
        '> [Message] quoted',
        '> </SYSTEM_MESSAGE>',
      ].join('\n'),
      // 4-space indented Markdown code block.
      [
        '    user',
        `    ${FULL_PREAMBLE}`,
        '',
        '    <SYSTEM_MESSAGE>',
        '    [Message] indented',
        '    </SYSTEM_MESSAGE>',
      ].join('\n'),
    ]

    for (const sample of preserved) {
      expect(stripAgySystemMessage(sample)).toBe(sample)
      for (const size of [1, 2, 7, 19]) {
        expect(streamChunks(sample, size)).toBe(sample)
      }
    }
  })

  it('recovers when a false start immediately precedes a real leaked block', () => {
    const doubleUser = `user\n${REAL_LEAK_BLOCK}`
    expect(stripAgySystemMessage(doubleUser)).toBe('user')
    for (const size of [1, 3, 11]) {
      expect(streamChunks(doubleUser, size)).toBe('user')
    }

    const doublePreamble = `${FULL_PREAMBLE}\n${FULL_PREAMBLE}\n\n<SYSTEM_MESSAGE>\nleaked\n</SYSTEM_MESSAGE>`
    expect(stripAgySystemMessage(doublePreamble)).toBe(FULL_PREAMBLE)
    for (const size of [1, 4, 13]) {
      expect(streamChunks(doublePreamble, size)).toBe(FULL_PREAMBLE)
    }

    // More than 2 blank lines between `user` and preamble preserves `user` while stripping the leak.
    const tooManyBlanks = `user\n\n\n\n${FULL_PREAMBLE}\n\n<SYSTEM_MESSAGE>\nleaked\n</SYSTEM_MESSAGE>`
    expect(stripAgySystemMessage(tooManyBlanks)).toBe('user\n\n\n')
    expect(streamChunks(tooManyBlanks, 1)).toBe('user\n\n\n')
  })

  it('handles partial markers cleanly on end, replay, flushBoundary, and abort', () => {
    // Ordinary words/prefixes flush verbatim in all modes (including abort).
    for (const partial of [
      'Done.\nu',
      'Done.\nuser',
      'Done.\nuser\n',
      'Done.\nThe following is a ',
    ]) {
      expect(streamChunks(partial, 1, undefined, 'end')).toBe(partial)
      expect(streamChunks(partial, 1, undefined, 'abort')).toBe(partial)
      expect(streamChunks(partial, 1, undefined, 'replay')).toBe(partial)
      const boundary = new AgySystemMessageStripper()
      const head = boundary.push(partial)
      expect(head + boundary.flushBoundary()).toBe(partial)
    }

    // Confirmed preamble without <SYSTEM_MESSAGE> flushes on end/replay/boundary (conservative),
    // but discards on abort so cancelled mid-leak streams never flash the internal header.
    const partialAfterPreamble = [
      `Done.\nuser\n${SHORT_PREAMBLE} It is provided by`,
      `Done.\nuser\n${FULL_PREAMBLE}\n`,
      `Done.\nuser\n${FULL_PREAMBLE}\n\n<SYSTEM_MES`,
    ]
    for (const sample of partialAfterPreamble) {
      expect(streamChunks(sample, 1, undefined, 'end')).toBe(sample)
      expect(streamChunks(sample, 1, undefined, 'replay')).toBe(sample)
      expect(streamChunks(sample, 1, undefined, 'abort')).toBe('Done.')
    }

    // Once full `<SYSTEM_MESSAGE>` tag is seen, every finalization mode discards it.
    for (const confirmed of [
      `Done.\nuser\n${FULL_PREAMBLE}\n\n<SYSTEM_MESSAGE>`,
      `Done.\nuser\n${FULL_PREAMBLE}\n\n<SYSTEM_MESSAGE>\n[Message] half log`,
    ]) {
      expect(streamChunks(confirmed, 1, undefined, 'end')).toBe('Done.')
      expect(streamChunks(confirmed, 1, undefined, 'replay')).toBe('Done.')
      expect(streamChunks(confirmed, 1, undefined, 'abort')).toBe('Done.')
      const boundary = new AgySystemMessageStripper()
      const head = boundary.push(confirmed)
      expect(head + boundary.flushBoundary()).toBe('Done.')
    }
  })

  it('composes cleanly with AgySuggestionStripper regardless of marker order', () => {
    function runPipeline(input: string, chunkSize: number) {
      const sys = new AgySystemMessageStripper()
      const sug = new AgySuggestionStripper()
      let emitted = ''
      for (let i = 0; i < input.length; i += chunkSize) {
        const withoutSys = sys.push(input.slice(i, i + chunkSize))
        if (withoutSys !== '') emitted += sug.push(withoutSys)
      }
      const sysTail = sys.finish('end')
      if (sysTail !== '') emitted += sug.push(sysTail)
      const sugTail = sug.finish('end')
      return {
        text: emitted + sugTail.text,
        suggestion: sugTail.suggestion,
        status: sugTail.status,
      }
    }

    const markerBeforeLeak = `All done.\n<!--kettu-next: Run tests-->\n${REAL_LEAK_BLOCK}`
    const markerAfterLeak = `All done.\n${REAL_LEAK_BLOCK}\n<!--kettu-next: Run tests-->`
    for (const input of [markerBeforeLeak, markerAfterLeak]) {
      for (const size of [1, 3, 17]) {
        expect(runPipeline(input, size)).toEqual({
          text: 'All done.',
          suggestion: 'Run tests',
          status: 'hit',
        })
      }
    }
  })

  it('bounds held leading blank lines so pathological newline runs stay O(1)', () => {
    const stripper = new AgySystemMessageStripper()
    const flushed = stripper.push('\n'.repeat(400))
    expect(flushed.length).toBeGreaterThan(0)
    expect(stripper.push(REAL_LEAK_BLOCK)).toBe('')
    expect(stripper.finish('end')).toBe('')
  })
})
