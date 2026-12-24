import { describe, expect, it } from 'vitest'
import { hidesText } from './hidden-text'

describe('hidesText', () => {
  it.each([
    ['a bidirectional override', 'ls \u202e/tmp'],
    ['a bidirectional isolate', 'ls \u2066/tmp\u2069'],
    ['a right-to-left mark', 'ls \u200f/tmp'],
    ['a zero width space', 'ls\u200b /tmp'],
    ['a joiner between letters', 'l\u200ds'],
    ['a tag character', 'ls \u{e0041}'],
    ['a selector after a letter', 'ls\ufe0f'],
    ['a filler that draws nothing', 'ls \u3164'],
    ['an escape', 'ls \u001b[8m/tmp'],
    ['a carriage return', 'ls\rrm'],
    ['a line separator', 'ls\u2028rm'],
    ['half of a character', 'ls \ud83d'],
    ['a long run of spaces', `ls${' '.repeat(16)}/tmp`],
    ['a long run of wide spaces', `ls${'\u3000'.repeat(16)}/tmp`],
  ])('finds %s', (_, text) => {
    expect(hidesText(text)).toBe(true)
  })

  it.each([
    ['plain words', 'pnpm test --filter login'],
    ['a few spaces and a tab', `ls${' '.repeat(14)}\t/tmp`],
    ['joined emoji', 'echo \u{1f468}\u200d\u{1f469}\u200d\u{1f467}'],
    ['a joined emoji with a selector', 'echo \u2764\ufe0f\u200d\u{1f525}'],
    ['a joined emoji with a skin tone', 'echo \u{1f469}\u{1f3fd}\u200d\u{1f4bb}'],
    ['a keycap', 'echo 1\ufe0f\u20e3'],
    ['Arabic', 'echo \u0645\u0631\u062d\u0628\u0627'],
    ['Hebrew', 'echo \u05e9\u05dc\u05d5\u05dd'],
    ['Chinese', 'echo \u4f60\u597d'],
  ])('leaves %s alone', (_, text) => {
    expect(hidesText(text)).toBe(false)
  })
})
