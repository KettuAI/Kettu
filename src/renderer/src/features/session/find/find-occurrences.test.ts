import { describe, expect, it } from 'vitest'
import type { SessionFindMatch } from '@shared/agent-host'
import { findsByRow } from '../outline/rail'
import {
  occurrenceCountOf,
  pruneDomCounts,
  resolveCursor,
  stepCursor,
  totalOccurrencesOf,
  type FindCursor,
} from './find-occurrences'

const match = (entryId: string, pos: number, occurrences?: number): SessionFindMatch => ({
  entryId,
  pos,
  role: 'agent',
  ...(occurrences === undefined ? {} : { occurrences }),
})

describe('find-occurrences navigation and DOM count reconciliation', () => {
  it('steps through every occurrence in a single long message and wraps cleanly in both directions', () => {
    const matches = [match('e1', 0, 3)]
    const emptyDom = new Map<string, number>()

    const label = (cursor: FindCursor): string => {
      const resolved = resolveCursor(matches, cursor, emptyDom)!
      return `${resolved.globalIndex + 1} / ${resolved.total}`
    }

    let cursor: FindCursor = { entryId: 'e1', occurrence: 0 }
    expect(label(cursor)).toBe('1 / 3')

    const step1 = stepCursor(matches, cursor, 1, emptyDom)!
    cursor = { entryId: step1.match.entryId, occurrence: step1.occurrence }
    expect(label(cursor)).toBe('2 / 3')
    expect(step1.preferLast).toBe(false)

    const step2 = stepCursor(matches, cursor, 1, emptyDom)!
    cursor = { entryId: step2.match.entryId, occurrence: step2.occurrence }
    expect(label(cursor)).toBe('3 / 3')

    // Forward wrap returns to occurrence 0.
    const step3 = stepCursor(matches, cursor, 1, emptyDom)!
    cursor = { entryId: step3.match.entryId, occurrence: step3.occurrence }
    expect(label(cursor)).toBe('1 / 3')

    // Backward wrap from 1 / 3 lands on 3 / 3 within the same entry.
    const back1 = stepCursor(matches, cursor, -1, emptyDom)!
    cursor = { entryId: back1.match.entryId, occurrence: back1.occurrence }
    expect(label(cursor)).toBe('3 / 3')
    expect(back1.preferLast).toBe(false)

    const back2 = stepCursor(matches, cursor, -1, emptyDom)!
    cursor = { entryId: back2.match.entryId, occurrence: back2.occurrence }
    expect(label(cursor)).toBe('2 / 3')
  })

  it('steps through occurrences within each message before moving across messages in both directions', () => {
    const matches = [match('e1', 0, 3), match('e2', 1, 4)]
    const emptyDom = new Map<string, number>()

    // Initial position starts at the newest message's first occurrence: 4 / 7.
    let cursor: FindCursor = { entryId: 'e2', occurrence: 0 }
    const forwardSequence: string[] = []
    for (let i = 0; i < 8; i++) {
      const resolved = resolveCursor(matches, cursor, emptyDom)!
      forwardSequence.push(
        `${cursor.entryId}:${cursor.occurrence}=${resolved.globalIndex + 1}/${resolved.total}`,
      )
      const next = stepCursor(matches, cursor, 1, emptyDom)!
      cursor = { entryId: next.match.entryId, occurrence: next.occurrence }
    }
    expect(forwardSequence).toEqual([
      'e2:0=4/7',
      'e2:1=5/7',
      'e2:2=6/7',
      'e2:3=7/7',
      'e1:0=1/7',
      'e1:1=2/7',
      'e1:2=3/7',
      'e2:0=4/7',
    ])

    // Stepping backward from e2:0 transitions into e1's last occurrence with preferLast=true.
    cursor = { entryId: 'e2', occurrence: 0 }
    const backwardMeta: Array<{ key: string; preferLast: boolean }> = []
    for (let i = 0; i < 5; i++) {
      const prev = stepCursor(matches, cursor, -1, emptyDom)!
      cursor = { entryId: prev.match.entryId, occurrence: prev.occurrence }
      const resolved = resolveCursor(matches, cursor, emptyDom)!
      backwardMeta.push({
        key: `${cursor.entryId}:${cursor.occurrence}=${resolved.globalIndex + 1}/${resolved.total}`,
        preferLast: prev.preferLast,
      })
    }
    expect(backwardMeta).toEqual([
      { key: 'e1:2=3/7', preferLast: true },
      { key: 'e1:1=2/7', preferLast: false },
      { key: 'e1:0=1/7', preferLast: false },
      { key: 'e2:3=7/7', preferLast: true },
      { key: 'e2:2=6/7', preferLast: false },
    ])
  })

  it('reconciles mounted DOM counts against host counts and keeps unmounted entries intact', () => {
    const matches = [match('unmounted', 0, 3), match('mounted', 1, 5), match('legacy', 2)]
    const domCounts = new Map<string, number>([
      ['mounted', 2],
      ['unmounted', 0], // Zero DOM measurement (e.g. collapsed card) must not drop the entry.
    ])

    expect(occurrenceCountOf(matches[0]!, domCounts)).toBe(3)
    expect(occurrenceCountOf(matches[1]!, domCounts)).toBe(2)
    expect(occurrenceCountOf(matches[2]!, domCounts)).toBe(1)
    expect(totalOccurrencesOf(matches, domCounts)).toBe(6)

    // Out-of-bounds cursor after a mounted count shrinks clamps safely into [0, entryCount - 1].
    const clamped = resolveCursor(matches, { entryId: 'mounted', occurrence: 4 }, domCounts)!
    expect(clamped.occurrence).toBe(1)
    expect(clamped.globalIndex).toBe(4)
    expect(clamped.total).toBe(6)
  })

  it('prunes cached DOM counts only for removed entries or entries whose host count changed', () => {
    const prevMatches = [match('e1', 0, 3), match('e2', 1, 4), match('e3', 2, 2)]
    const nextMatches = [match('e1', 0, 3), match('e2', 1, 6), match('e4', 3, 2)]
    const prevDom = new Map<string, number>([
      ['e1', 2],
      ['e2', 3],
      ['e3', 2],
    ])

    const pruned = pruneDomCounts(prevDom, prevMatches, nextMatches)
    expect([...pruned.entries()]).toEqual([['e1', 2]])
  })

  it('sums occurrence counts per turn in outline findsByRow while staying compatible without occurrences', () => {
    const rows = [
      { entryId: 'u1', pos: 0 },
      { entryId: 'u2', pos: 3 },
    ]
    const matches = [match('a1', 1, 3), match('a2', 2, 2), match('a3', 4)]
    expect(findsByRow(rows, matches, 'a2')).toEqual({
      counts: [5, 1],
      first: ['a1', 'a3'],
      current: 0,
    })
  })
})
