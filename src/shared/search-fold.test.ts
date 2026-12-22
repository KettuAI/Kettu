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
