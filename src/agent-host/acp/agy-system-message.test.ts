import { describe, expect, it } from 'vitest'
import { AgySuggestionStripper } from '../next-message-marker'
import {
  AGY_STRIPPED_NOTICE_THRESHOLD_BYTES,
  AgySystemMessageStripper,
  agyStrippedWarningNotice,
  stripAgySystemMessage,
} from './agy-system-message'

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

describe('made-up Antigravity user turns (#8579)', () => {
  const REQUEST = [
    '<USER_REQUEST>',
    'Kettu: the turn (round 1) you asked the Codex session s-fake for has ended. Read its reply with get_session.',
    '</USER_REQUEST>',
  ].join('\n')
  const METADATA = [
    '<ADDITIONAL_METADATA>',
    'The current local time is: 2026-01-02T03:04:05+08:00.',
    '</ADDITIONAL_METADATA>',
  ].join('\n')
  const TURN = `${REQUEST}\n${METADATA}`
  const REPLY = 'All checks passed.'

  /** Checks the whole text, one character at a time, and split in two at every position. */
  function expectStripped(input: string, expected: string): void {
    expect(stripAgySystemMessage(input)).toBe(expected)
    expect(streamChunks(input, 1)).toBe(expected)
    expect(streamChunks(input, 7, undefined, 'replay')).toBe(expected)
    for (let cut = 1; cut < input.length; cut++) {
      const stripper = new AgySystemMessageStripper()
      const out =
        stripper.push(input.slice(0, cut)) +
        stripper.push(input.slice(cut)) +
        stripper.finish('end')
      expect(out, `split at ${cut}`).toBe(expected)
    }
  }

  it('removes them with their role line, back to back and wherever a chunk ends', () => {
    const wrappedTime = METADATA.replace('is: ', 'is:\n')
    expectStripped(`${REPLY}\n\n\n\n\u30e6\u30fc\u30b6\u30fc\n${REQUEST}\n${wrappedTime}`, REPLY)
    for (const role of ['user', '\u7528\u6237', '\u30e6\u30fc\u30b6\u30fc']) {
      expectStripped(`${REPLY}\n${role}\n${TURN}\n`, REPLY)
    }
    expectStripped(`${REPLY}\n${TURN}\n${TURN}`, REPLY)
    expectStripped(`${REPLY}\n${TURN}\nuser\n${TURN}\n${TURN}\n`, REPLY)
    expectStripped(`${REPLY}\n${METADATA}`, REPLY)
    expectStripped(TURN, '')
    expectStripped(`${REPLY}\n\n${TURN}\n\nNext paragraph.`, `${REPLY}\n\nNext paragraph.`)
    expectStripped(`${REPLY}\r\nuser\r\n${TURN.replace(/\n/g, '\r\n')}\r\n`, REPLY)
    expectStripped(`${REPLY}\n${TURN}\n${REAL_LEAK_BLOCK}`, REPLY)
  })

  it('keeps a role name that is not right above the block', () => {
    expectStripped(`Ask the\nuser\n\n${TURN}`, 'Ask the\nuser')
    expectStripped('Roles:\n\u7528\u6237\nmodel', 'Roles:\n\u7528\u6237\nmodel')
  })

  it('keeps literal tags in code, quotes and prose, and blocks whose structure does not match', () => {
    const kept = [
      `\`\`\`text\nuser\n${TURN}\n\`\`\`\nThat is the wrapper.`,
      `~~~\n${TURN}\n~~~`,
      `See \`a\n${TURN}\nb\` here.`,
      `> user\n${TURN.replace(/^/gm, '> ')}`,
      TURN.replace(/^/gm, '    '),
      'Antigravity wraps your prompt in <USER_REQUEST> and </USER_REQUEST>.',
      '<USER_REQUEST> marks the prompt and\n<ADDITIONAL_METADATA> the time.',
      '`<USER_REQUEST>` holds the prompt.',
      'It uses two tags:\n<USER_REQUEST>\n<ADDITIONAL_METADATA>',
      'It uses this tag:\n<USER_REQUEST>\n',
      '<USER_REQUEST>\nyour prompt\n</USER_REQUEST>\nThe tag wraps what you typed.',
      '<USER_REQUEST>\nprompt\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nextra\n</ADDITIONAL_METADATA>\nDone.',
      '<ADDITIONAL_METADATA>\nextra facts\n</ADDITIONAL_METADATA>\n',
      'A stray </USER_REQUEST>\n</ADDITIONAL_METADATA>\nstays.',
      'user\n<USER_REQ',
    ]
    for (const sample of kept) expectStripped(sample, sample)
  })

  it('scans released text again, so code and a real turn after a false start are still seen', () => {
    const example = '<USER_REQUEST>\nprompt\n</USER_REQUEST>\nAs code:\n```\n' + `${TURN}\n\`\`\``
    expectStripped(example, example)
    expectStripped(`${example}\n${TURN}`, example)
    expectStripped(`Tag:\n<USER_REQUEST>\ntext\nuser\n${TURN}`, 'Tag:\n<USER_REQUEST>\ntext')
  })

  it('drops a turn still open at the end from its opening tag on', () => {
    for (const open of [
      '<USER_REQUEST>\nKettu: the tu',
      REQUEST,
      `${REQUEST}\n<ADDITIONAL_ME`,
      `${REQUEST}\n<ADDITIONAL_METADATA>\n`,
      '<ADDITIONAL_METADATA>\nThe current local time is: 2026',
      'user\n<USER_REQUEST>',
      `${TURN}\n<USER_REQUEST>`,
    ]) {
      expectStripped(`${REPLY}\n${open}`, REPLY)
      expect(streamChunks(`${REPLY}\n${open}`, 1, undefined, 'abort')).toBe(REPLY)
      const boundary = new AgySystemMessageStripper()
      expect(boundary.push(`${REPLY}\n${open}`) + boundary.flushBoundary()).toBe(REPLY)
    }
  })

  it('counts what it removed once and releases a block that outgrows the cap', () => {
    const stripper = new AgySystemMessageStripper()
    stripper.push(`${REPLY}\n${TURN}\n${TURN}\n${REQUEST}`)
    stripper.finish('end')
    expect(stripper.takeRemovedTurns()).toBe(3)
    expect(stripper.takeRemovedTurns()).toBe(0)

    const long = `<USER_REQUEST>\n${'some words\n'.repeat(7000)}`
    expect(stripper.push(long).length).toBeGreaterThan(65_000)
    stripper.reset()
    expect(stripper.push(long) + stripper.finish('end')).toBe(long)
    expect(stripper.takeRemovedTurns()).toBe(0)
  })
})

describe('leaked <USER_SETTINGS_CHANGE> blocks (#11690)', () => {
  const SETTINGS = [
    '<USER_SETTINGS_CHANGE>',
    'The user changed setting `Model Selection` from None to Gemini.',
    '</USER_SETTINGS_CHANGE>',
  ].join('\n')
  const REPLY = 'All checks passed.'

  function expectStripped(input: string, expected: string): void {
    expect(stripAgySystemMessage(input)).toBe(expected)
    expect(streamChunks(input, 1)).toBe(expected)
    expect(streamChunks(input, 7, undefined, 'replay')).toBe(expected)
    for (let cut = 1; cut < input.length; cut++) {
      const stripper = new AgySystemMessageStripper()
      const out =
        stripper.push(input.slice(0, cut)) +
        stripper.push(input.slice(cut)) +
        stripper.finish('end')
      expect(out, `split at ${cut}`).toBe(expected)
    }
  }

  it('strips column-0 <USER_SETTINGS_CHANGE> blocks across chunk splits, CRLF, and empty bodies', () => {
    expectStripped(`${REPLY}\n${SETTINGS}`, REPLY)
    expectStripped(`${REPLY}\n\n${SETTINGS}\n\n`, REPLY)
    expectStripped(`${REPLY}\nuser\n${SETTINGS}\n`, REPLY)
    expectStripped(`${SETTINGS}\n\n${REPLY}`, REPLY)
    expectStripped(`${REPLY}\n\n${SETTINGS}\n\nNext paragraph.`, `${REPLY}\n\nNext paragraph.`)
    expectStripped(
      `${REPLY}\r\n<USER_SETTINGS_CHANGE>  \r\nThe user changed setting \`Model\`.\r\n</USER_SETTINGS_CHANGE> \t\r\n`,
      REPLY,
    )
    expectStripped(`${REPLY}\n<USER_SETTINGS_CHANGE>\n</USER_SETTINGS_CHANGE>\n`, REPLY)
    expectStripped(`${REPLY}\n<USER_SETTINGS_CHANGE>\n</USER_SETTINGS_CHANGE>`, REPLY)
    expectStripped(SETTINGS, '')
  })

  it('drops unclosed <USER_SETTINGS_CHANGE> blocks at end, abort, and boundary', () => {
    for (const open of [
      '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection`',
      '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model`\n',
      'user\n<USER_SETTINGS_CHANGE>',
      'user\n<USER_SETTINGS_CHANGE>\n',
      `${SETTINGS}\n<USER_SETTINGS_CHANGE>`,
      `${SETTINGS}\n<USER_SETTINGS_CHANGE>\n`,
    ]) {
      expectStripped(`${REPLY}\n${open}`, REPLY)
      expect(streamChunks(`${REPLY}\n${open}`, 1, undefined, 'abort')).toBe(REPLY)
      const boundary = new AgySystemMessageStripper()
      expect(boundary.push(`${REPLY}\n${open}`) + boundary.flushBoundary()).toBe(REPLY)
    }
  })

  it('strips thousands of consecutive <USER_SETTINGS_CHANGE> blocks in bounded time and memory', () => {
    const repeat = 4_000
    const flood = `${REPLY}\n${`${SETTINGS}\n`.repeat(repeat)}`
    const stripper = new AgySystemMessageStripper()
    let out = ''
    const started = performance.now()
    for (let i = 0; i < flood.length; i += 1024) {
      out += stripper.push(flood.slice(i, i + 1024))
    }
    out += stripper.finish('end')
    const elapsedMs = performance.now() - started

    expect(out).toBe(REPLY)
    expect(stripper.takeRemovedTurns()).toBe(repeat)
    expect(elapsedMs).toBeLessThan(5_000)
  })

  it('preserves <USER_SETTINGS_CHANGE> mentioned in prose, inline code, fenced code, blockquotes, and indented blocks', () => {
    const kept = [
      `\`\`\`xml\n${SETTINGS}\n\`\`\`\nThat is the tag.`,
      `~~~\n${SETTINGS}\n~~~`,
      `See \`a\n${SETTINGS}\nb\` here.`,
      `> ${SETTINGS.replace(/\n/g, '\n> ')}`,
      SETTINGS.replace(/^/gm, '    '),
      'Antigravity emits <USER_SETTINGS_CHANGE> and </USER_SETTINGS_CHANGE> on setting edits.',
      '<USER_SETTINGS_CHANGE> marks a setting update.',
      '`<USER_SETTINGS_CHANGE>` notifies the model.',
      'It uses this tag:\n<USER_SETTINGS_CHANGE>\n',
      'It uses two tags:\n<USER_SETTINGS_CHANGE>\n<USER_REQUEST>',
      'A stray </USER_SETTINGS_CHANGE>\nstays.',
      'user\n<USER_SETTINGS_CH',
    ]
    for (const sample of kept) expectStripped(sample, sample)

    // Fenced example followed by a real leaked block keeps the fenced example and strips the leak.
    const fencedPlusLeak = `\`\`\`xml\n${SETTINGS}\n\`\`\`\n${SETTINGS}`
    expectStripped(fencedPlusLeak, `\`\`\`xml\n${SETTINGS}\n\`\`\``)

    // Balanced inline code before a real leaked block still strips the leaked block.
    expectStripped(`Updated \`settings.json\`\n${SETTINGS}`, 'Updated `settings.json`')
  })

  it('tracks stripped bytes and enforces the 4 KB / empty-turn warning threshold with per-turn dedup', () => {
    expect(
      agyStrippedWarningNotice({ removedCount: 0, removedBytes: 0, hadVisibleReply: false }),
    ).toBeNull()
    expect(
      agyStrippedWarningNotice({
        removedCount: 2,
        removedBytes: AGY_STRIPPED_NOTICE_THRESHOLD_BYTES,
        hadVisibleReply: true,
      }),
    ).toBeNull()
    const overLimit = agyStrippedWarningNotice({
      removedCount: 2,
      removedBytes: AGY_STRIPPED_NOTICE_THRESHOLD_BYTES + 1,
      hadVisibleReply: true,
    })
    expect(overLimit?.description).toContain('/compact')
    const emptyTurn = agyStrippedWarningNotice({
      removedCount: 1,
      removedBytes: 120,
      hadVisibleReply: false,
    })
    expect(emptyTurn?.description).toContain('/compact')
    expect(emptyTurn?.description).not.toBe(overLimit?.description)

    // Repeated abort settle calls within one turn emit at most one warning notice.
    const stripper = new AgySystemMessageStripper()
    stripper.beginTurn()
    const bigFlood = `${SETTINGS}\n`.repeat(60)
    expect(stripper.push(`Real reply.\n${bigFlood}`)).toBe('Real reply.')
    stripper.noteVisibleText('Real reply.')
    stripper.finish('abort')
    const first = stripper.settleTurn('abort', false)
    expect(first.stats.count).toBe(60)
    expect(first.stats.bytes).toBeGreaterThan(AGY_STRIPPED_NOTICE_THRESHOLD_BYTES)
    expect(first.notice).not.toBeNull()

    stripper.push(`${SETTINGS}\n`.repeat(60))
    stripper.finish('abort')
    const second = stripper.settleTurn('abort', false)
    expect(second.notice).toBeNull()

    // Replay never emits a warning notice and resets counters cleanly.
    stripper.beginTurn()
    stripper.push(bigFlood)
    stripper.finish('replay')
    expect(stripper.settleTurn('replay', true).notice).toBeNull()
  })
})
