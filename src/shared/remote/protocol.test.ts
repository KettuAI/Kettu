import { describe, expect, it } from 'vitest'
import { parsePortDevice } from './device'
import { hello } from './link'
import {
  DEVICE_LIST_WATCH_FEATURE,
  parseClosing,
  parseHello,
  parseWelcome,
  PATCH_IMAGE_REFS_FEATURE,
  PLUGIN_AGENTS_FEATURE,
  STRUCTURED_DIFF_FEATURE,
} from './protocol'

const HELLO = {
  type: 'hello',
  protocol: { min: 1, max: 4 },
  client: { kind: 'ios', version: '1.0.0', platform: 'iOS 26.1' },
}

const WELCOME = {
  type: 'welcome',
  protocol: 4,
  host: { name: 'Studio', platform: 'darwin', version: '1.0.0' },
  features: [],
  role: 'owner',
  device: { id: '0123456789abcdef0123456789abcdef', name: 'Phone' },
  terminal: false,
  addresses: [],
}

describe("a hello's account", () => {
  it('is kept when it is one, and absent when the device is signed in to none', () => {
    expect(parseHello({ ...HELLO, account: 'acc_01J9' })?.account).toBe('acc_01J9')
    expect(parseHello(HELLO)).not.toHaveProperty('account')
  })

  it('makes the hello invalid when it is not one', () => {
    for (const account of ['', 'x'.repeat(129), 'a\nb', 'a\u0000b', 42, null, {}]) {
      expect(parseHello({ ...HELLO, account })).toBeNull()
    }
    expect(parseHello({ ...HELLO, account: 'x'.repeat(128) })?.account).toHaveLength(128)
  })
})

describe("a welcome's account", () => {
  it("is the host's, and reads as none when it is not one", () => {
    expect(parseWelcome({ ...WELCOME, account: 'acc_01J9' })?.account).toBe('acc_01J9')
    expect(parseWelcome(WELCOME)).not.toHaveProperty('account')
    expect(parseWelcome({ ...WELCOME, account: 'a\u0007b' })).not.toHaveProperty('account')
  })

  it('keeps the device id the host connects as, ignoring one that is none', () => {
    const named = (deviceId: unknown) =>
      parseWelcome({ ...WELCOME, host: { ...WELCOME.host, deviceId } })?.host
    expect(named('ab'.repeat(16))).toHaveProperty('deviceId', 'ab'.repeat(16))
    for (const bad of [undefined, null, 7, 'not an id']) {
      expect(named(bad)).toEqual(WELCOME.host)
    }
  })

  it('keeps optional clientId and host.systemName when valid, ignoring invalid ones', () => {
    const family = '550e8400-e29b-41d4-a716-446655440000'
    const parsed = parseWelcome({
      ...WELCOME,
      host: { ...WELCOME.host, systemName: 'Miyuu-mini.local' },
      account: 'acc_01J9',
      clientId: family,
    })
    expect(parsed?.clientId).toBe(family)
    expect(parsed?.host.systemName).toBe('Miyuu-mini.local')

    // clientId is ignored without an account or when malformed, without rejecting the welcome.
    expect(parseWelcome({ ...WELCOME, clientId: family })).not.toHaveProperty('clientId')
    expect(
      parseWelcome({ ...WELCOME, account: 'acc_01J9', clientId: 'bad id' }),
    ).not.toHaveProperty('clientId')
    expect(
      parseWelcome({ ...WELCOME, host: { ...WELCOME.host, systemName: '' } })?.host,
    ).not.toHaveProperty('systemName')
  })
})

describe('the closing for another account', () => {
  it('is one a device reads', () => {
    expect(parseClosing({ type: 'closing', reason: 'other_account' })).toEqual({
      type: 'closing',
      reason: 'other_account',
    })
  })
})

describe('structured-diff feature negotiation', () => {
  it('preserves structured-diff in hello, welcome, web link hello, and PortDevice parsing', () => {
    const parsedHello = parseHello({ ...HELLO, features: [STRUCTURED_DIFF_FEATURE] })
    expect(parsedHello?.features).toEqual([STRUCTURED_DIFF_FEATURE])

    const parsedWelcome = parseWelcome({ ...WELCOME, features: [STRUCTURED_DIFF_FEATURE] })
    expect(parsedWelcome?.features).toEqual([STRUCTURED_DIFF_FEATURE])

    const webHello = hello({ kind: 'web', version: '1.0.0', platform: 'macOS' })
    expect(webHello.features).toContain(STRUCTURED_DIFF_FEATURE)

    const id = '0123456789abcdef0123456789abcdef'
    expect(parsePortDevice({ id, name: 'Web', structuredDiff: true })).toEqual({
      id,
      name: 'Web',
      structuredDiff: true,
    })
    expect(parsePortDevice({ id, name: 'Legacy', structuredDiff: 'yes' })).toEqual({
      id,
      name: 'Legacy',
    })
  })
})

describe('patch-image-refs feature negotiation', () => {
  it('preserves patch-image-refs in hello, welcome, web link hello, and PortDevice parsing', () => {
    const parsedHello = parseHello({ ...HELLO, features: [PATCH_IMAGE_REFS_FEATURE] })
    expect(parsedHello?.features).toEqual([PATCH_IMAGE_REFS_FEATURE])

    const parsedWelcome = parseWelcome({ ...WELCOME, features: [PATCH_IMAGE_REFS_FEATURE] })
    expect(parsedWelcome?.features).toEqual([PATCH_IMAGE_REFS_FEATURE])

    const webHello = hello({ kind: 'web', version: '1.0.0', platform: 'macOS' })
    expect(webHello.features).toContain(PATCH_IMAGE_REFS_FEATURE)

    const id = '0123456789abcdef0123456789abcdef'
    expect(parsePortDevice({ id, name: 'Web', patchImageRefs: true })).toEqual({
      id,
      name: 'Web',
      patchImageRefs: true,
    })
    expect(parsePortDevice({ id, name: 'Legacy', patchImageRefs: 'yes' })).toEqual({
      id,
      name: 'Legacy',
    })
  })
})

describe('plugin-agents feature negotiation', () => {
  it('is in the hello of this version, and names a port only when it is true', () => {
    const own = hello({ kind: 'web', version: '1.0.0', platform: 'macOS' })
    expect(own.features).toContain(PLUGIN_AGENTS_FEATURE)
    const device = { id: '0123456789abcdef0123456789abcdef', name: 'Web' }
    const parsed = { ...device, pluginAgents: true }
    expect(parsePortDevice(parsed)).toEqual(parsed)
    expect(parsePortDevice({ ...device, pluginAgents: 'yes' })).toEqual(device)
  })
})

describe('device-list-watch feature negotiation', () => {
  it('preserves device-list-watch in hello, welcome, web link hello, and PortDevice parsing', () => {
    const parsedHello = parseHello({ ...HELLO, features: [DEVICE_LIST_WATCH_FEATURE] })
    expect(parsedHello?.features).toEqual([DEVICE_LIST_WATCH_FEATURE])

    const parsedWelcome = parseWelcome({ ...WELCOME, features: [DEVICE_LIST_WATCH_FEATURE] })
    expect(parsedWelcome?.features).toEqual([DEVICE_LIST_WATCH_FEATURE])

    const webHello = hello({ kind: 'web', version: '1.0.0', platform: 'macOS' })
    expect(webHello.features).toContain(DEVICE_LIST_WATCH_FEATURE)

    const id = '0123456789abcdef0123456789abcdef'
    expect(parsePortDevice({ id, name: 'Web', deviceListWatch: true })).toEqual({
      id,
      name: 'Web',
      deviceListWatch: true,
    })
    expect(parsePortDevice({ id, name: 'Legacy', deviceListWatch: 'yes' })).toEqual({
      id,
      name: 'Legacy',
    })
    expect(parsePortDevice({ id, name: 'Legacy', deviceListWatch: false })).toEqual({
      id,
      name: 'Legacy',
    })
    expect(parsePortDevice({ id, name: 'iPhone', kind: 'ios' })).toEqual({
      id,
      name: 'iPhone',
      kind: 'ios',
    })
    expect(parsePortDevice({ id, name: 'Legacy', kind: '' })).toEqual({
      id,
      name: 'Legacy',
    })
    expect(parsePortDevice({ id, name: 'Legacy', kind: 42 })).toEqual({
      id,
      name: 'Legacy',
    })
  })
})
