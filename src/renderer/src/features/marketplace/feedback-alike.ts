// Which feedback sounds like what someone is about to write: it shares its longer words, and in
// Chinese, which has no spaces, its pairs of characters.

import type { MarketIssueSummary } from '@shared/market-people'

/** Words that stand in every other report and so say nothing about which. */
const COMMON = new Set([
  'when',
  'does',
  'with',
  'after',
  'that',
  'this',
  'doesn',
  ...[
    '\u6ca1\u6709',
    '\u4e00\u4e2a',
    '\u4e0d\u4e86',
    '\u65f6\u5019',
    '\u56de\u590d',
    '\u95ee\u9898',
  ],
])

function wordsOf(text: string): Set<string> {
  const words = new Set<string>()
  for (const word of text.toLowerCase().match(/[\p{Script=Latin}\p{Script=Cyrillic}\d]{4,}/gu) ??
    []) {
    words.add(word)
  }
  for (const run of text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+/gu) ?? []) {
    for (let i = 0; i < run.length - 1; i++) words.add(run.slice(i, i + 2))
  }
  for (const word of COMMON) words.delete(word)
  return words
}

/** At most two, the most alike first; nothing that its publisher declined. */
export function alikeIssues(
  issues: readonly MarketIssueSummary[],
  title: string,
): MarketIssueSummary[] {
  const words = wordsOf(title)
  if (words.size === 0) return []
  const scored = issues
    .filter((issue) => issue.state !== 'declined')
    .map((issue) => ({
      issue,
      shared: [...wordsOf(issue.title)].filter((word) => words.has(word)).length,
    }))
    .filter(({ shared }) => shared > 0)
  const most = Math.max(0, ...scored.map(({ shared }) => shared))
  return scored
    .filter(({ shared }) => shared * 2 > most)
    .sort((a, b) => b.shared - a.shared)
    .slice(0, 2)
    .map(({ issue }) => issue)
}
