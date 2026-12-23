import { describe, expect, it } from 'vitest'
import { parseScreenHandover, screenHostId } from './screen-window'

const HANDOVER = {
  hostId: 'host-1',
  hostName: 'Studio',
  mode: 'control',
  quality: 'auto',
  routeKind: 'p2p',
}

describe('parseScreenHandover', () => {
  it('takes what it knows and nothing else', () => {
    expect(parseScreenHandover({ ...HANDOVER, preload: '/tmp/x.js' })).toEqual(HANDOVER)
    expect(parseScreenHandover({ ...HANDOVER, routeKind: 'carrier-pigeon' })?.routeKind).toBeNull()
    expect(parseScreenHandover({ ...HANDOVER, hostName: 'a'.repeat(500) })?.hostName).toHaveLength(
      200,
    )
  })

  it.each([
    null,
    'host-1',
    { ...HANDOVER, hostId: '' },
    { ...HANDOVER, hostId: 'a'.repeat(129) },
    { ...HANDOVER, hostId: 7 },
    { ...HANDOVER, hostName: undefined },
    { ...HANDOVER, mode: 'root' },
    { ...HANDOVER, quality: 'ultra' },
  ])('refuses %j', (value) => {
    expect(parseScreenHandover(value)).toBeNull()
  })
})

it('reads a computer id only from a short text', () => {
  expect(screenHostId('host-1')).toBe('host-1')
  for (const value of ['', '  ', 'a'.repeat(129), 1, null, {}]) {
    expect(screenHostId(value)).toBeNull()
  }
})
