import { describe, expect, it } from 'vitest'
import { artifactModifiedAt, compareArtifactsByModifiedAt } from './artifacts'

describe('artifactModifiedAt', () => {
  it('returns updatedAt when valid and positive', () => {
    expect(artifactModifiedAt({ createdAt: 1_000, updatedAt: 5_000 })).toBe(5_000)
  })

  it('falls back to createdAt when legacy data misses updatedAt', () => {
    expect(
      artifactModifiedAt({
        createdAt: 2_000,
        updatedAt: undefined as unknown as number,
      }),
    ).toBe(2_000)
    expect(artifactModifiedAt({ createdAt: 2_000, updatedAt: 0 })).toBe(2_000)
    expect(artifactModifiedAt({ createdAt: 2_000, updatedAt: Number.NaN })).toBe(2_000)
  })

  it('returns null when neither updatedAt nor createdAt is a valid positive timestamp', () => {
    expect(
      artifactModifiedAt({
        createdAt: 0,
        updatedAt: 0,
      }),
    ).toBeNull()
    expect(
      artifactModifiedAt({
        createdAt: Number.NaN,
        updatedAt: undefined as unknown as number,
      }),
    ).toBeNull()
  })
})

describe('compareArtifactsByModifiedAt', () => {
  it('orders newest modification first and places missing timestamps last', () => {
    const items = [
      { id: 'art_b', createdAt: 0, updatedAt: 0 },
      { id: 'art_a', createdAt: 1_000, updatedAt: 4_000 },
      { id: 'art_c', createdAt: 3_000, updatedAt: 0 },
      { id: 'art_d', createdAt: 1_000, updatedAt: 4_000 },
    ]
    const sorted = [...items].sort(compareArtifactsByModifiedAt)
    expect(sorted.map((item) => item.id)).toEqual(['art_a', 'art_d', 'art_c', 'art_b'])
  })
})
