import { describe, expect, it } from 'vitest'
import { SIDE_PASSAGES } from '@shared/side-sessions'
import { sideRecordOf } from './side-record'

describe('sideRecordOf', () => {
  it('reads what was stored', () => {
    const side = {
      of: 's1',
      access: 'follow',
      readAt: 5,
      seen: 'e9',
      open: true,
      told: 'read',
      passages: [{ entryId: 'e1', start: 0, end: 4 }],
    }
    expect(sideRecordOf(structuredClone(side))).toEqual({ side })
  })

  it('holds one to looking when its access cannot be read', () => {
    expect(sideRecordOf({ of: 's1', access: 'all' })).toEqual({
      side: { of: 's1', access: 'read', readAt: null },
    })
  })

  it('takes no side chat that names no session, and drops broken passages', () => {
    expect(sideRecordOf(undefined)).toEqual({})
    expect(sideRecordOf({ access: 'read' })).toEqual({})
    const passages = [
      { entryId: 'e1', start: 4, end: 4 },
      { entryId: 7, start: 0, end: 4 },
      ...Array.from({ length: SIDE_PASSAGES + 5 }, (_, at) => ({
        entryId: 'e1',
        start: at,
        end: at + 1,
      })),
    ]
    const { side } = sideRecordOf({ of: 's1', passages })
    expect(side?.passages).toHaveLength(SIDE_PASSAGES)
    expect(side?.passages?.[0]).toEqual({ entryId: 'e1', start: 5, end: 6 })
  })
})
