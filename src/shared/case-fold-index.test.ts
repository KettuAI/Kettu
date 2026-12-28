import { describe, expect, it } from 'vitest'
import { foldCaseKey, lookupPathInList, lookupPathInSet } from './case-fold-index'
import { buildNfcPathMap } from './reply-file-link'

describe('case-fold-index', () => {
  it('resolves exact, lowercase-only, mixed-case, and NFC/NFD paths across small and large sets', () => {
    const entries: string[] = []
    for (let i = 0; i < 200; i++) {
      entries.push(`packages/pkg-${i % 10}/src/file-${i}.ts`)
    }
    entries.push(
      'README.md',
      'Docs/Guide.txt',
      'docs/ReadMe.md',
      'docs/readme.md',
      'docs/cafe\u0301/Report.md',
      'docs/re\u0301sume\u0301.xlsx',
    )
    const set = new Set(entries)
    const nfcMap = buildNfcPathMap(set)

    // Exact match wins over case-insensitive variants.
    expect(lookupPathInSet(set, nfcMap, 'docs/readme.md', true)).toBe('docs/readme.md')
    expect(lookupPathInSet(set, nfcMap, 'docs/ReadMe.md', true)).toBe('docs/ReadMe.md')

    // Case-insensitive lookup resolves all-lowercase paths directly through the Set.
    expect(lookupPathInSet(set, nfcMap, 'PACKAGES/PKG-3/SRC/FILE-13.TS', true)).toBe(
      'packages/pkg-3/src/file-13.ts',
    )
    expect(lookupPathInSet(set, nfcMap, 'PACKAGES/PKG-3/SRC/FILE-13.TS', false)).toBeNull()

    // Case-insensitive lookup resolves mixed-case paths via the compact sparse index.
    expect(lookupPathInSet(set, nfcMap, 'readme.md', true)).toBe('README.md')
    expect(lookupPathInSet(set, nfcMap, 'docs/guide.txt', true)).toBe('Docs/Guide.txt')
    expect(lookupPathInSet(set, nfcMap, 'docs/guide.txt', false)).toBeNull()

    // NFC query matches NFD disk entry both case-sensitively (exact case) and case-insensitively.
    expect(lookupPathInSet(set, nfcMap, 'docs/r\u00e9sum\u00e9.xlsx', false)).toBe(
      'docs/re\u0301sume\u0301.xlsx',
    )
    expect(lookupPathInSet(set, nfcMap, 'DOCS/CAF\u00c9/report.md', true)).toBe(
      'docs/cafe\u0301/Report.md',
    )
    expect(lookupPathInSet(set, nfcMap, 'DOCS/CAF\u00c9/report.md', false)).toBeNull()

    // Non-existent identifiers miss cleanly without false positives.
    expect(lookupPathInSet(set, nfcMap, 'useState', true)).toBeNull()
    expect(lookupPathInSet(set, nfcMap, 'NonExistent/Path.ts', true)).toBeNull()
  })

  it('handles large hash-indexed sets (>32 mixed-case entries) and lists (>64 entries) with hash collisions', () => {
    const mixedSet = new Set<string>()
    const list: string[] = []
    for (let i = 0; i < 400; i++) {
      const p = `Sources/Module${i}/Component${i}.swift`
      mixedSet.add(p)
      list.push(p)
    }
    mixedSet.add('Sources/U\u0308ber/File.swift')
    list.push('Sources/U\u0308ber/File.swift')

    for (let i = 0; i < 400; i += 17) {
      const expected = `Sources/Module${i}/Component${i}.swift`
      const query = expected.toLowerCase()
      expect(lookupPathInSet(mixedSet, undefined, query, true)).toBe(expected)
      expect(lookupPathInList(list, undefined, query, true)).toBe(expected)
      expect(lookupPathInSet(mixedSet, undefined, query, false)).toBeNull()
      expect(lookupPathInList(list, undefined, query, false)).toBeNull()
    }

    expect(lookupPathInSet(mixedSet, undefined, 'sources/\u00fcber/file.swift', true)).toBe(
      'Sources/U\u0308ber/File.swift',
    )
    expect(lookupPathInList(list, undefined, 'sources/\u00fcber/file.swift', true)).toBe(
      'Sources/U\u0308ber/File.swift',
    )
  })

  it('preserves first-seen order when multiple mixed-case entries share a folded key', () => {
    const entries: string[] = []
    for (let i = 0; i < 50; i++) entries.push(`Dir${i}/File${i}.ts`)
    entries.push('Docs/Alpha.md', 'Docs/ALPHA.md')
    const set = new Set(entries)

    expect(lookupPathInSet(set, undefined, 'docs/alpha.md', true)).toBe('Docs/Alpha.md')
    expect(lookupPathInList(entries, undefined, 'docs/alpha.md', true)).toBe('Docs/Alpha.md')
    expect(foldCaseKey('Docs/ALPHA.md')).toBe('docs/alpha.md')
  })

  it('handles all-lowercase large sets cleanly without indexing mixed entries', () => {
    const lowerOnly = new Set<string>()
    for (let i = 0; i < 120; i++) lowerOnly.add(`src/dir-${i}/file-${i}.ts`)
    expect(lookupPathInSet(lowerOnly, undefined, 'SRC/DIR-42/FILE-42.TS', true)).toBe(
      'src/dir-42/file-42.ts',
    )
    expect(lookupPathInSet(lowerOnly, undefined, 'SRC/DIR-999/MISSING.TS', true)).toBeNull()
  })
})
