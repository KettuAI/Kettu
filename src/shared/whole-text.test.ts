import { describe, expect, it } from 'vitest'
import { cutText, repairCutText, wholeJson } from './whole-text'

const FOX = '\ud83e\udd8a'

describe('cutText', () => {
  it('keeps an emoji whole or leaves it out, wherever the limit falls', () => {
    expect(cutText(`${'a'.repeat(138)}${FOX}b`, 140)).toBe(`${'a'.repeat(138)}${FOX}`)
    expect(cutText(`${'a'.repeat(139)}${FOX}b`, 140)).toBe('a'.repeat(139))
    expect(cutText(`${'a'.repeat(140)}${FOX}b`, 140)).toBe('a'.repeat(140))
    expect(cutText(`${'a'.repeat(138)}${FOX}`, 140)).toBe(`${'a'.repeat(138)}${FOX}`)
    expect(cutText(FOX, 1)).toBe('')
    expect(cutText('abc', 0)).toBe('')
  })
})

describe('repairCutText', () => {
  it('drops a half at the end and marks one elsewhere', () => {
    expect(repairCutText('done \ud83e')).toBe('done ')
    expect(repairCutText('a\ud83eb\udd8ac')).toBe('a\ufffdb\ufffdc')
    expect(repairCutText(`fine ${FOX}`)).toBe(`fine ${FOX}`)
  })
})

describe('wholeJson', () => {
  const sent = (value: unknown): unknown => JSON.parse(wholeJson(JSON.stringify(value)))

  it('replaces lone halves in values and keys', () => {
    expect(sent({ 'k\udd8a': ['a\ud83e', '\udd8ab', '\ud83e\ud83e'] })).toEqual({
      'k\ufffd': ['a\ufffd', '\ufffdb', '\ufffd\ufffd'],
    })
  })

  it('leaves text that only spells an escape as it is', () => {
    const value = { code: '\\ud83c', twice: '\\\\ud83c', nested: JSON.stringify('\ud83c'), FOX }
    expect(sent(value)).toEqual(value)
    expect(sent({ ...value, bad: '\\\ud83c' })).toEqual({ ...value, bad: '\\\ufffd' })
  })
})
