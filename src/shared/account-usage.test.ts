import { describe, expect, it } from 'vitest'
import type { AccountPlan } from './account'
import { accountValues, isPaidPlan, usageLevel } from './account-usage'

const GB = 1024 ** 3
const size = (bytes: number): string => `${bytes / GB} GB`
const plan = (change: Partial<AccountPlan> = {}): AccountPlan => ({
  id: 'free',
  name: 'Free',
  maxDevices: 5,
  storageBytes: GB,
  ...change,
})

describe('accountValues', () => {
  it('reads the used part, the limit and the points', () => {
    expect(
      accountValues(
        { plan: plan(), usage: { devices: 3, storageBytes: GB / 4 }, points: 36 },
        size,
      ),
    ).toEqual({
      devices: { used: '3', limit: '5', level: 'ok' },
      storage: { used: '0.25 GB', limit: '1 GB', level: 'ok' },
      points: 36,
    })
  })

  it('leaves out what is not read yet, and keeps zero', () => {
    const none = { devices: null, storage: null, points: null }
    expect(accountValues({ plan: null, usage: null, points: null }, size)).toEqual(none)
    expect(accountValues({ plan: plan(), usage: null, points: null }, size)).toEqual(none)
    expect(accountValues({ plan: null, usage: null, points: 0 }, size).points).toBe(0)
  })

  it('shows an unlimited device count without a level', () => {
    expect(
      accountValues(
        {
          plan: plan({ maxDevices: null }),
          usage: { devices: 400, storageBytes: 0 },
          points: null,
        },
        size,
      ).devices,
    ).toEqual({ used: '400', limit: '∞', level: 'ok' })
  })
})

describe('usageLevel', () => {
  it.each([
    [3, 5, 'ok'],
    [69, 100, 'ok'],
    [70, 100, 'warn'],
    [89, 100, 'warn'],
    [90, 100, 'bad'],
    [5, 5, 'bad'],
    [7, 5, 'bad'],
    [0, 0, 'ok'],
    [1, 0, 'bad'],
    [1, null, 'ok'],
  ] as const)('%s of %s is %s', (used, limit, level) => {
    expect(usageLevel(used, limit)).toBe(level)
  })
})

describe('isPaidPlan', () => {
  it('is every plan but the free one', () => {
    expect(isPaidPlan(plan())).toBe(false)
    expect(isPaidPlan(plan({ id: 'pro', name: 'Pro' }))).toBe(true)
  })
})
