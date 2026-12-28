import { describe, expect, it } from 'vitest'
import {
  parseScreenHandover,
  parseScreenLastFrameDataUrl,
  parseScreenWindowError,
  screenHostId,
} from './screen-window'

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
    expect(parseScreenHandover({ ...HANDOVER, deferShow: true })).toEqual({
      ...HANDOVER,
      deferShow: true,
    })
    expect(parseScreenHandover({ ...HANDOVER, deferShow: false })).toEqual(HANDOVER)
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

describe('parseScreenWindowError', () => {
  it('validates and trims structured viewer errors', () => {
    expect(
      parseScreenWindowError({
        code: 'restricted',
        message: 'ICE failed',
        officialRelayRestricted: true,
        p2pReason: 'symmetric_nat',
      }),
    ).toEqual({
      code: 'restricted',
      message: 'ICE failed',
      officialRelayRestricted: true,
      p2pReason: 'symmetric_nat',
    })
    expect(parseScreenWindowError({ code: '', message: 'x' })).toBeNull()
    expect(parseScreenWindowError({ code: 'err', message: '   ' })).toBeNull()
    expect(parseScreenWindowError(null)).toBeNull()
  })
})

describe('parseScreenLastFrameDataUrl', () => {
  it('accepts bounded JPEG data URLs and rejects other formats', () => {
    const valid = 'data:image/jpeg;base64,/9j/4AAQSkZJRg=='
    expect(parseScreenLastFrameDataUrl(valid)).toBe(valid)
    expect(parseScreenLastFrameDataUrl('data:image/jpeg;base64,')).toBeNull()
    expect(parseScreenLastFrameDataUrl('data:image/png;base64,iVBOR')).toBeNull()
    expect(parseScreenLastFrameDataUrl('https://example.com/a.jpg')).toBeNull()
    expect(parseScreenLastFrameDataUrl(`data:image/jpeg;base64,${'A'.repeat(350_000)}`)).toBeNull()
    expect(parseScreenLastFrameDataUrl(123)).toBeNull()
  })
})

it('reads a computer id only from a short text', () => {
  expect(screenHostId('host-1')).toBe('host-1')
  for (const value of ['', '  ', 'a'.repeat(129), 1, null, {}]) {
    expect(screenHostId(value)).toBeNull()
  }
})
