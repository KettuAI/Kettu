import { describe, expect, it } from 'vitest'
import { textWidth } from './text-width'

describe('textWidth', () => {
  it.each([
    ['', 0],
    ['pnpm test', 9],
    ['\u4e2d\u6587', 4],
    ['\u304b\u30ab\ud55c', 6],
    ['\uff0c\u3002\uff01\u3000', 8],
    // Half-width kana and its full-width form.
    ['\uff76\u30ab', 3],
    ['git \u63d0\u4ea4 -m', 11],
    ['\u{1f600}', 2],
    ['\u{1f469}\u{1f3fd}\u200d\u{1f4bb}', 2],
    ['\u{1f468}\u200d\u{1f469}\u200d\u{1f467}', 2],
    ['\u2764\ufe0f\u200d\u{1f525}', 2],
    ['\u{1f1eb}\u{1f1ee}', 2],
    ['1\ufe0f\u20e3', 2],
    ['\u00a9', 1],
    ['\u00a9\ufe0f', 2],
    ['e\u0301', 1],
    ['\u304b\u3099', 2],
    ['\u1112\u1161\u11ab', 2],
    ['\u{20000}', 2],
    ['\u0645\u0631\u062d', 3],
  ])('%j takes %i', (text, cells) => {
    expect(textWidth(text)).toBe(cells)
  })
})
