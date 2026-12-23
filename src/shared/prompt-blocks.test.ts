import { describe, expect, it } from 'vitest'
import { ATTACHED_ARTIFACT_HEADERS, splitPrompt, startsWithCommand } from './prompt-blocks'

describe('splitPrompt', () => {
  it('keeps the command and what the user added from elsewhere apart from their own words', () => {
    const block = `\n\n${ATTACHED_ARTIFACT_HEADERS.one}\n- "Plan" (art_1)`
    expect(splitPrompt(`/review look at this${block}`)).toEqual({
      command: '/review ',
      text: 'look at this',
      blocks: block,
    })
    // A header the user only quotes in a line of theirs is their own text.
    expect(splitPrompt(`They wrote "${ATTACHED_ARTIFACT_HEADERS.one}"`).blocks).toBe('')
  })

  it('gives the whole message back when it is joined again', () => {
    for (const prompt of [
      '',
      ' ',
      'hi ',
      '/a /b  c \n',
      `x\n\n${ATTACHED_ARTIFACT_HEADERS.many}`,
    ]) {
      const { command, text, blocks } = splitPrompt(prompt)
      expect(command + text + blocks).toBe(prompt)
    }
  })

  it('takes a path for no command', () => {
    expect(startsWithCommand('/tmp/a is full')).toBe(false)
    expect(startsWithCommand('  /clear')).toBe(true)
  })
})
