import { describe, expect, it } from 'vitest'
import { findCircularChunkGroups } from '../../tools/build/no-circular-chunks.ts'

describe('noCircularChunks build guard', () => {
  it('returns empty for an acyclic chunk graph', () => {
    const graph = new Map<string, readonly string[]>([
      ['assets/index.js', ['assets/vendor-react.js', 'assets/tray-shared.js']],
      ['assets/tray.js', ['assets/vendor-react.js', 'assets/tray-shared.js']],
      ['assets/tray-shared.js', ['assets/vendor-react.js']],
      ['assets/vendor-react.js', []],
    ])
    expect(findCircularChunkGroups(graph)).toEqual([])
  })

  it('detects direct two-chunk cycles like entry <-> shell-app', () => {
    const graph = new Map<string, readonly string[]>([
      ['assets/index.js', ['assets/shell-app.js', 'assets/vendor-react.js']],
      ['assets/shell-app.js', ['assets/index.js', 'assets/vendor-react.js']],
      ['assets/vendor-react.js', []],
    ])
    expect(findCircularChunkGroups(graph)).toEqual([['assets/index.js', 'assets/shell-app.js']])
  })

  it('detects transitive multi-chunk cycles and ignores external/self refs', () => {
    const graph = new Map<string, readonly string[]>([
      ['assets/a.js', ['assets/b.js', 'assets/a.js', 'assets/missing.js']],
      ['assets/b.js', ['assets/c.js']],
      ['assets/c.js', ['assets/a.js']],
      ['assets/d.js', ['assets/a.js']],
    ])
    expect(findCircularChunkGroups(graph)).toEqual([['assets/a.js', 'assets/b.js', 'assets/c.js']])
  })
})
