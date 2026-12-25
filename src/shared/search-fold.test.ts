import { describe, expect, it } from 'vitest'
import { haystackOf, markParts, matchesSearchWords } from './global-search'
import {
  buildMarkdownFindIndex,
  findMarkdownMatches,
  resolveMarkdownMatchRange,
} from './markdown-find'
import { fold, foldBulk, foldText, queryWords } from './search-fold'

/** The `[start, end)` ranges of the original text a find in one chunk would step through. */
function foundRanges(text: string, query: string): [number, number][] {
  const index = buildMarkdownFindIndex([{ text }])
  return findMarkdownMatches(index, query).spans.map((span) => {
    const range = resolveMarkdownMatchRange(index, span)!
    return [range.startOffset, range.endOffset]
  })
}

const matches = (text: string, query: string): boolean =>
  matchesSearchWords(haystackOf(text), queryWords(query))

describe('Hangul folding (#8766)', () => {
  it('does not find a syllable inside another that starts with the same letters', () => {
    expect(foundRanges('강 가', '가')).toEqual([[2, 3]])
    expect(matches('서울강', '서울가')).toBe(false)
  })

  it('finds and marks whole syllables', () => {
    expect(matches('서울강', '서울강')).toBe(true)
    expect(markParts('서울강', queryWords('서울강'))).toEqual([{ text: '서울강', match: true }])
    expect(foundRanges('한강 서울강', '울강')).toEqual([[4, 6]])
  })

  it('matches decomposed and composed text with each other', () => {
    const decomposed = '강 가'.normalize('NFD')
    expect(foundRanges(decomposed, '가')).toEqual([[4, 6]])
    expect(foundRanges('강 가', '가'.normalize('NFD'))).toEqual([[2, 3]])
    expect(matches('서울강'.normalize('NFD'), '서울강')).toBe(true)
    expect(matches('서울강'.normalize('NFD'), '서울가')).toBe(false)
  })

  it('reads text the same way in bulk as character by character', () => {
    for (const text of [
      '서울강 Café',
      '서울강 Café'.normalize('NFD'),
      '가\u11a8 각\u11a8 \u1100 \u1161 \u1100\u0301\u1161 ㄱㅏ',
      'ΤΕΛΟΣ 서울',
    ]) {
      expect(foldBulk(text)).toBe(foldText(text))
      expect(fold(text).from).toHaveLength(foldText(text).length + 1)
    }
  })

  it('still ignores case and accents elsewhere', () => {
    expect(foldText('CAFÉ Ångström')).toBe('cafe angstrom')
    expect(foundRanges('le Café', 'cafe')).toEqual([[3, 7]])
    expect(foundRanges('le Café'.normalize('NFD'), 'café')).toEqual([[3, 8]])
    expect(matches('が', 'か')).toBe(true)
  })
})

describe('Greek final sigma folding (#11267)', () => {
  it('folds final sigma and medial sigma consistently across fold, foldText, and foldBulk', () => {
    for (const sample of ['ΤΕΛΟΣ', 'τέλος', 'τελος', 'τελοσ', 'ΟΔΟΣ', 'οδός', 'Σας', 'ς']) {
      expect(foldBulk(sample)).toBe(foldText(sample))
      expect(fold(sample).from).toHaveLength(foldText(sample).length + 1)
    }
    expect(foldText('ΤΕΛΟΣ')).toBe('τελοσ')
    expect(foldText('τέλος')).toBe('τελοσ')
    expect(foldText('ΟΔΟΣ')).toBe(foldText('οδός'))
    expect(foldText('ς')).toBe('σ')
  })

  it('matches uppercase and lowercase Greek words ending in sigma in both directions', () => {
    expect(matches('ΤΕΛΟΣ', 'τέλος')).toBe(true)
    expect(matches('τέλος', 'ΤΕΛΟΣ')).toBe(true)
    expect(matches('ΟΔΟΣ', 'οδος')).toBe(true)
    expect(matches('οδος', 'ΟΔΟΣ')).toBe(true)
    expect(matches('Οδός Σταδίου', 'ΟΔΟΣ')).toBe(true)
  })

  it('maps highlight ranges back to exact original offsets for Greek sigma matches', () => {
    expect(markParts('το τέλος', queryWords('ΤΕΛΟΣ'))).toEqual([
      { text: 'το ', match: false },
      { text: 'τέλος', match: true },
    ])
    expect(markParts('ΤΟ ΤΕΛΟΣ', queryWords('τέλος'))).toEqual([
      { text: 'ΤΟ ', match: false },
      { text: 'ΤΕΛΟΣ', match: true },
    ])
    expect(foundRanges('το τέλος εδώ', 'ΤΕΛΟΣ')).toEqual([[3, 8]])
    expect(foundRanges('ΤΟ ΤΕΛΟΣ ΕΔΩ', 'τέλος')).toEqual([[3, 8]])
    expect(foundRanges('το τέλος'.normalize('NFD'), 'ΤΕΛΟΣ')).toEqual([[3, 9]])
  })
})
