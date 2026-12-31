import { describe, expect, it } from 'vitest'
import { SIDE_PASSAGES } from '@shared/side-sessions'
import { sideReadOf, sideRecordOf } from './side-record'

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

  it('reads ask access, wantRead, providerChosen, and sideRead snapshots', () => {
    const side = {
      of: 's1',
      access: 'ask',
      readAt: 12,
      seen: 'e3',
      told: 'ask',
      wantRead: true,
      providerChosen: true,
    }
    expect(sideRecordOf(structuredClone(side))).toEqual({ side })
    expect(sideReadOf({ seen: '', open: true, told: 'read', readAt: 0 })).toEqual({
      sideRead: { seen: '', open: true, told: 'read', readAt: 0 },
    })
    expect(sideReadOf({ readAt: null })).toEqual({ sideRead: { readAt: null } })
    expect(sideReadOf(undefined)).toEqual({})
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
