import { describe, expect, it } from 'vitest'
import {
  isReasoningPlaceholder,
  LeadingThinkingStream,
  splitLeadingThinking,
} from './leading-thinking'

function streamChunks(chunks: readonly string[]): {
  thought: string | null
  body: string
  thoughtDoneCount: number
  bodyChunks: string[]
  thoughtChunks: string[]
} {
  const parser = new LeadingThinkingStream()
  const bodyChunks: string[] = []
  const thoughtChunks: string[] = []
  let thoughtDoneCount = 0
  for (const chunk of chunks) {
    const out = parser.push(chunk)
    if (out.thoughtDelta) thoughtChunks.push(out.thoughtDelta)
    if (out.bodyDelta) bodyChunks.push(out.bodyDelta)
    if (out.thoughtDone) thoughtDoneCount += 1
  }
  const end = parser.finish()
  if (end.thoughtDelta) thoughtChunks.push(end.thoughtDelta)
  if (end.bodyDelta) bodyChunks.push(end.bodyDelta)
  if (end.thoughtDone) thoughtDoneCount += 1
  const thought = thoughtChunks.join('')
  return {
    thought: thought !== '' ? thought : null,
    body: bodyChunks.join(''),
    thoughtDoneCount,
    bodyChunks,
    thoughtChunks,
  }
}

function oneCharChunks(text: string): string[] {
  return [...text]
}

describe('LeadingThinkingStream and splitLeadingThinking (#10978)', () => {
  it('splits a leading <thinking>...</thinking> block into thought and visible body', () => {
    const input = '<thinking>**Checking files**\nLook at src/a.ts</thinking>\n\nAll fixed.'
    const expected = { thought: '**Checking files**\nLook at src/a.ts', body: 'All fixed.' }
    expect(splitLeadingThinking(input)).toEqual(expected)
    expect(streamChunks(oneCharChunks(input))).toMatchObject({ ...expected, thoughtDoneCount: 1 })
  })

  it('matches case-insensitively and allows leading blank lines or up to 3 spaces', () => {
    const input = '\n   <THINKING>\n  Plan step\n</Thinking>\n\n  - bullet item'
    const expected = { thought: 'Plan step', body: '  - bullet item' }
    expect(splitLeadingThinking(input)).toEqual(expected)
    expect(streamChunks(oneCharChunks(input))).toMatchObject(expected)
  })

  it('handles arbitrary streaming splits without flashing tags into body text', () => {
    const res = streamChunks(['<thin', 'king>', 'Step 1', '</thin', 'king>', '\n\nDone.'])
    expect(res.thought).toBe('Step 1')
    expect(res.body).toBe('Done.')
    expect(res.thoughtDoneCount).toBe(1)
    for (const piece of res.bodyChunks) {
      expect(piece).not.toContain('<thin')
      expect(piece).not.toContain('</thin')
    }
  })

  it('strips reasoning placeholders like [reasoning unavailable] without flashing a thought block', () => {
    for (const placeholder of [
      '[reasoning unavailable]',
      '[Reasoning Unavailable]',
      '[reasoning not available]',
      '[reasoning redacted]',
      '[reasoning omitted]',
      '[reasoning hidden]',
      '[thinking unavailable]',
      '(reasoning unavailable)',
      '[reasoning unavailable].',
    ]) {
      expect(isReasoningPlaceholder(placeholder)).toBe(true)
      const solo = `<thinking>${placeholder}</thinking>`
      expect(splitLeadingThinking(solo)).toEqual({ thought: null, body: '' })
      const soloStream = streamChunks(oneCharChunks(solo))
      expect(soloStream.thought).toBeNull()
      expect(soloStream.body).toBe('')
      expect(soloStream.thoughtChunks).toEqual([])
      expect(soloStream.thoughtDoneCount).toBe(0)

      const withReply = `<thinking>  ${placeholder}  </thinking>\n\nVisible reply.`
      expect(splitLeadingThinking(withReply)).toEqual({ thought: null, body: 'Visible reply.' })
      const replyStream = streamChunks(oneCharChunks(withReply))
      expect(replyStream.thought).toBeNull()
      expect(replyStream.body).toBe('Visible reply.')
      expect(replyStream.thoughtChunks).toEqual([])
    }
  })

  it('keeps real thinking that merely starts with [ or contains placeholder words', () => {
    const cases = [
      '<thinking>[1] Check the parser first.</thinking>\n\nDone.',
      '<thinking>[reasoning unavailable] Wait, checking another file.</thinking>\n\nDone.',
    ]
    for (const input of cases) {
      const oneShot = splitLeadingThinking(input)
      expect(oneShot.thought).not.toBeNull()
      expect(oneShot.body).toBe('Done.')
      expect(streamChunks(oneCharChunks(input))).toMatchObject(oneShot)
    }
  })

  it('flushes false-alarm prefixes back to body verbatim without losing a single character', () => {
    const falseAlarms = [
      '<think>not thinking</think>',
      '<thinking_summary>summary</thinking_summary>',
      '<thinking attr="1">xml</thinking>',
      '<thin',
      '  <div class="x">hello</div>',
      '   ',
    ]
    for (const input of falseAlarms) {
      expect(splitLeadingThinking(input)).toEqual({ thought: null, body: input })
      expect(streamChunks(oneCharChunks(input))).toMatchObject({ thought: null, body: input })
    }
  })

  it('handles unclosed <thinking> without losing content', () => {
    // Unclosed with real thinking content stays in thought (including partial </thin tail).
    const openThought = '<thinking>**Checking files**\nStill reading'
    expect(splitLeadingThinking(openThought)).toEqual({
      thought: '**Checking files**\nStill reading',
      body: '',
    })
    expect(streamChunks(oneCharChunks(openThought))).toMatchObject({
      thought: '**Checking files**\nStill reading',
      body: '',
      thoughtDoneCount: 1,
    })

    const partialClose = '<thinking>Almost done</thin'
    expect(splitLeadingThinking(partialClose)).toEqual({
      thought: 'Almost done</thin',
      body: '',
    })
    expect(streamChunks(oneCharChunks(partialClose))).toMatchObject({
      thought: 'Almost done</thin',
      body: '',
      thoughtDoneCount: 1,
    })

    // Unclosed placeholder is dropped.
    const openPlaceholder = '<thinking>[reasoning unavailable]'
    expect(splitLeadingThinking(openPlaceholder)).toEqual({ thought: null, body: '' })
    expect(streamChunks(oneCharChunks(openPlaceholder))).toMatchObject({
      thought: null,
      body: '',
      thoughtDoneCount: 0,
    })

    // Bare empty unclosed <thinking> restores verbatim to body so literal tag replies are not lost.
    const bareTag = '<thinking>'
    expect(splitLeadingThinking(bareTag)).toEqual({ thought: null, body: '<thinking>' })
    expect(streamChunks(oneCharChunks(bareTag))).toMatchObject({
      thought: null,
      body: '<thinking>',
      thoughtDoneCount: 0,
    })
  })

  it('preserves <thinking> in mid-body text, inline code, fenced code blocks, and indented code blocks', () => {
    const preserved = [
      'Here is `<thinking>inline</thinking>` in a sentence.',
      '`<thinking>starts with inline code</thinking>`',
      '```xml\n<thinking>inside fence</thinking>\n```',
      '    <thinking>4-space indented code block</thinking>',
      '\t<thinking>tab-indented code block</thinking>',
      'First line.\n<thinking>middle of body</thinking>\nLast line.',
    ]
    for (const input of preserved) {
      expect(splitLeadingThinking(input)).toEqual({ thought: null, body: input })
      expect(streamChunks(oneCharChunks(input))).toMatchObject({ thought: null, body: input })
    }
  })

  it('preserves angle brackets inside thinking and a second <thinking> in visible body', () => {
    const withBrackets = '<thinking>Check a < b and <</thinking>\n\nUse <thinking>tag</thinking>.'
    const expected = { thought: 'Check a < b and <', body: 'Use <thinking>tag</thinking>.' }
    expect(splitLeadingThinking(withBrackets)).toEqual(expected)
    expect(streamChunks(oneCharChunks(withBrackets))).toMatchObject(expected)
  })

  it('loops over consecutive leading <thinking> blocks and strips placeholders block-by-block (#12059)', () => {
    const twoReal = '<thinking>A</thinking>\n<thinking>B</thinking>'
    expect(splitLeadingThinking(twoReal)).toEqual({ thought: 'A\n\nB', body: '' })
    expect(streamChunks(oneCharChunks(twoReal))).toMatchObject({
      thought: 'A\n\nB',
      body: '',
      thoughtDoneCount: 1,
    })

    const realThenPlaceholder =
      '<thinking>A</thinking>\n<thinking>[reasoning unavailable]</thinking>\nDone.'
    expect(splitLeadingThinking(realThenPlaceholder)).toEqual({ thought: 'A', body: 'Done.' })
    expect(streamChunks(oneCharChunks(realThenPlaceholder))).toMatchObject({
      thought: 'A',
      body: 'Done.',
      thoughtDoneCount: 1,
    })

    const placeholderThenReal =
      '<thinking>[reasoning unavailable]</thinking>\n\n  <THINKING>B</THINKING>\n\nDone.'
    expect(splitLeadingThinking(placeholderThenReal)).toEqual({ thought: 'B', body: 'Done.' })
    expect(streamChunks(oneCharChunks(placeholderThenReal))).toMatchObject({
      thought: 'B',
      body: 'Done.',
      thoughtDoneCount: 1,
    })

    const twoPlaceholders =
      '<thinking>[reasoning unavailable]</thinking>\n<thinking>[reasoning redacted]</thinking>'
    expect(splitLeadingThinking(twoPlaceholders)).toEqual({ thought: null, body: '' })
    expect(streamChunks(oneCharChunks(twoPlaceholders))).toMatchObject({
      thought: null,
      body: '',
      thoughtDoneCount: 0,
    })

    const sandwitchedPlaceholder =
      '<thinking>First</thinking><thinking>[reasoning omitted]</thinking> <thinking>Third</thinking>\nDone.'
    expect(splitLeadingThinking(sandwitchedPlaceholder)).toEqual({
      thought: 'First\n\nThird',
      body: 'Done.',
    })
    expect(streamChunks(oneCharChunks(sandwitchedPlaceholder))).toMatchObject({
      thought: 'First\n\nThird',
      body: 'Done.',
      thoughtDoneCount: 1,
    })
  })

  it('handles unclosed, false-alarm, and code-block tags after a closed leading <thinking> (#12059)', () => {
    // 4-space or tab-indented <thinking> after a leading block stays in body as a code block.
    const indentedAfter = '<thinking>A</thinking>\n    <thinking>code</thinking>'
    expect(splitLeadingThinking(indentedAfter)).toEqual({
      thought: 'A',
      body: '    <thinking>code</thinking>',
    })
    expect(streamChunks(oneCharChunks(indentedAfter))).toMatchObject({
      thought: 'A',
      body: '    <thinking>code</thinking>',
      thoughtDoneCount: 1,
    })

    const tabbedAfter = '<thinking>A</thinking>\n\t<thinking>code</thinking>'
    expect(splitLeadingThinking(tabbedAfter)).toEqual({
      thought: 'A',
      body: '\t<thinking>code</thinking>',
    })
    expect(streamChunks(oneCharChunks(tabbedAfter))).toMatchObject({
      thought: 'A',
      body: '\t<thinking>code</thinking>',
      thoughtDoneCount: 1,
    })

    // False-alarm tag after a closed block keeps exact indentation and tag text.
    const falseAlarmAfter = '<thinking>A</thinking>\n  <div>Hello</div>'
    expect(splitLeadingThinking(falseAlarmAfter)).toEqual({
      thought: 'A',
      body: '  <div>Hello</div>',
    })
    expect(streamChunks(oneCharChunks(falseAlarmAfter))).toMatchObject({
      thought: 'A',
      body: '  <div>Hello</div>',
      thoughtDoneCount: 1,
    })

    // Unclosed second block with placeholder drops the placeholder and still closes thought once.
    const unclosedPlaceholderSecond = '<thinking>A</thinking>\n<thinking>[reasoning unavailable]'
    expect(splitLeadingThinking(unclosedPlaceholderSecond)).toEqual({ thought: 'A', body: '' })
    expect(streamChunks(oneCharChunks(unclosedPlaceholderSecond))).toMatchObject({
      thought: 'A',
      body: '',
      thoughtDoneCount: 1,
    })

    // Unclosed second block with bare <thinking> restores verbatim to body and closes thought once.
    const bareSecond = '<thinking>A</thinking>\n<thinking>'
    expect(splitLeadingThinking(bareSecond)).toEqual({ thought: 'A', body: '<thinking>' })
    expect(streamChunks(oneCharChunks(bareSecond))).toMatchObject({
      thought: 'A',
      body: '<thinking>',
      thoughtDoneCount: 1,
    })

    // Inline code and fenced code <thinking> after consecutive leading blocks remain untouched.
    const inlineAndFence =
      '<thinking>A</thinking>\n<thinking>[reasoning unavailable]</thinking>\n`<thinking>inline</thinking>`\n```xml\n<thinking>fence</thinking>\n```'
    const expectedBody = '`<thinking>inline</thinking>`\n```xml\n<thinking>fence</thinking>\n```'
    expect(splitLeadingThinking(inlineAndFence)).toEqual({ thought: 'A', body: expectedBody })
    expect(streamChunks(oneCharChunks(inlineAndFence))).toMatchObject({
      thought: 'A',
      body: expectedBody,
      thoughtDoneCount: 1,
    })
  })
})
