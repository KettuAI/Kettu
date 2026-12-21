import { describe, expect, it } from 'vitest'
import type { PortDevice } from '@shared/remote/device'
import {
  answerOf,
  browserTarget,
  resolveBoundRoute,
  SessionBrowserRoutes,
  shouldBindBrowserRoute,
  type BrowserPorts,
  type BrowserRoute,
} from './device-browser'

describe('answerOf imageMimeType handling', () => {
  it('preserves valid JPEG and PNG imageMimeType values alongside image', () => {
    expect(
      answerOf(
        {
          text: 'Took a screenshot.',
          value: { url: 'https://example.com/', title: 'Example' },
          image: '/9j/4AAQ',
          imageMimeType: 'image/jpeg',
        },
        undefined,
      ),
    ).toEqual({
      result: {
        text: 'Took a screenshot.',
        value: { url: 'https://example.com/', title: 'Example' },
        image: '/9j/4AAQ',
        imageMimeType: 'image/jpeg',
      },
    })

    expect(
      answerOf(
        {
          text: 'Took a screenshot.',
          value: { url: 'https://example.com/', title: 'Example' },
          image: 'iVBORw0KGgo=',
          imageMimeType: 'image/png',
        },
        undefined,
      ),
    ).toEqual({
      result: {
        text: 'Took a screenshot.',
        value: { url: 'https://example.com/', title: 'Example' },
        image: 'iVBORw0KGgo=',
        imageMimeType: 'image/png',
      },
    })
  })

  it('omits invalid or missing imageMimeType values while keeping the result valid', () => {
    for (const invalid of ['image/webp', 'text/html', '', 123, null, undefined]) {
      const answered = answerOf(
        {
          text: 'Took a screenshot.',
          value: { url: 'https://example.com/', title: 'Example' },
          image: '/9j/4AAQ',
          imageMimeType: invalid,
        },
        undefined,
      )
      expect(answered).toEqual({
        result: {
          text: 'Took a screenshot.',
          value: { url: 'https://example.com/', title: 'Example' },
          image: '/9j/4AAQ',
        },
      })
      if ('result' in answered) {
        expect('imageMimeType' in answered.result).toBe(false)
      }
    }
  })
})

describe('browserTarget sticky route resolution (#6681)', () => {
  const macA: PortDevice = { id: 'dev-mac-a', name: 'Mac A', browser: true }
  const linuxB: PortDevice = { id: 'dev-linux-b', name: 'Linux B', browser: true }
  const phone: PortDevice = { id: 'dev-iphone', name: 'iPhone' }

  function portsOf(entries: Record<string, PortDevice>): BrowserPorts {
    return {
      deviceOf: (portId) => entries[portId] ?? null,
      browserPort: (deviceId) => {
        let found: string | null = null
        for (const [portId, device] of Object.entries(entries)) {
          if (device.id === deviceId && device.browser) found = portId
        }
        return found
      },
    }
  }

  it('keeps a desktop host main route even when a paired desktop or phone sends the latest turn', () => {
    const ports = portsOf({ 'port-mac': macA, 'port-phone': phone })
    const boundMain: BrowserRoute = { kind: 'main' }

    expect(browserTarget({ portId: 'port-mac', device: macA }, ports, true, boundMain)).toEqual({
      kind: 'main',
    })
    expect(browserTarget({ portId: 'port-phone', device: phone }, ports, true, boundMain)).toEqual({
      kind: 'main',
    })
    expect(browserTarget(null, ports, true, boundMain)).toEqual({ kind: 'main' })
  })

  it('does not trap a headless daemon on a stale main route when a paired desktop sends a turn', () => {
    const ports = portsOf({ 'port-mac': macA })
    expect(
      browserTarget({ portId: 'port-mac', device: macA }, ports, false, { kind: 'main' }),
    ).toEqual({ kind: 'device', portId: 'port-mac' })
  })

  it('keeps a bound paired desktop route across messages from host windows, other desktops, phones, and reconnections', () => {
    const boundMac: BrowserRoute = { kind: 'device', deviceId: macA.id, portId: 'port-mac-1' }
    const samePort = portsOf({ 'port-mac-1': macA, 'port-linux': linuxB, 'port-phone': phone })

    expect(browserTarget({ portId: 'win-1', device: null }, samePort, true, boundMac)).toEqual({
      kind: 'device',
      portId: 'port-mac-1',
    })
    expect(
      browserTarget({ portId: 'port-linux', device: linuxB }, samePort, true, boundMac),
    ).toEqual({ kind: 'device', portId: 'port-mac-1' })
    expect(
      browserTarget({ portId: 'port-phone', device: phone }, samePort, false, boundMac),
    ).toEqual({ kind: 'device', portId: 'port-mac-1' })
    expect(browserTarget(null, samePort, true, boundMac)).toEqual({
      kind: 'device',
      portId: 'port-mac-1',
    })

    // Reconnected under a new port id for the same device id: still sticks to Mac A.
    const reconnected = portsOf({ 'port-mac-2': macA, 'port-linux': linuxB })
    expect(
      browserTarget({ portId: 'port-linux', device: linuxB }, reconnected, true, boundMac),
    ).toEqual({ kind: 'device', portId: 'port-mac-2' })
  })

  it('falls back cleanly when a bound paired desktop goes offline', () => {
    const boundMac: BrowserRoute = { kind: 'device', deviceId: macA.id, portId: 'port-mac-1' }
    const macOffline = portsOf({ 'port-linux': linuxB, 'port-phone': phone })

    // Another online paired desktop sending the turn takes over cleanly.
    expect(
      browserTarget({ portId: 'port-linux', device: linuxB }, macOffline, true, boundMac),
    ).toEqual({ kind: 'device', portId: 'port-linux' })
    expect(
      browserTarget({ portId: 'port-linux', device: linuxB }, macOffline, false, boundMac),
    ).toEqual({ kind: 'device', portId: 'port-linux' })

    // Local window, phone, or routine falls back to main on a desktop host, or gone on a daemon.
    expect(browserTarget({ portId: 'win-1', device: null }, macOffline, true, boundMac)).toEqual({
      kind: 'main',
    })
    expect(
      browserTarget({ portId: 'port-phone', device: phone }, macOffline, true, boundMac),
    ).toEqual({ kind: 'main' })
    expect(
      browserTarget({ portId: 'port-phone', device: phone }, macOffline, false, boundMac),
    ).toEqual({ kind: 'gone' })
    expect(browserTarget(null, macOffline, false, boundMac)).toEqual({ kind: 'gone' })
  })

  it('preserves follow-sender routing when the session has no bound route yet', () => {
    const ports = portsOf({ 'port-mac': macA, 'port-phone': phone })
    expect(browserTarget({ portId: 'port-mac', device: macA }, ports, true, null)).toEqual({
      kind: 'device',
      portId: 'port-mac',
    })
    expect(browserTarget({ portId: 'port-phone', device: phone }, ports, false, null)).toEqual({
      kind: 'main',
    })
    expect(browserTarget(null, ports, false, null)).toEqual({ kind: 'main' })
    expect(browserTarget({ portId: 'port-gone', device: linuxB }, ports, true, null)).toEqual({
      kind: 'main',
    })
    expect(browserTarget({ portId: 'port-gone', device: linuxB }, ports, false, null)).toEqual({
      kind: 'gone',
    })
  })
})

describe('shouldBindBrowserRoute and SessionBrowserRoutes', () => {
  const macA = { id: 'dev-mac-a', name: 'Mac A', browser: true as const }
  const linuxB = { id: 'dev-linux-b', name: 'Linux B', browser: true as const }

  it('binds on successful results, approval waits, and user takeover, but not on unavailable, generic errors, or read-only browser_targets', () => {
    expect(shouldBindBrowserRoute({ result: { text: 'ok', value: {} } })).toBe(true)
    expect(shouldBindBrowserRoute({ result: { text: 'ok', value: {} } }, 'browser_targets')).toBe(
      false,
    )
    expect(
      shouldBindBrowserRoute({ result: { text: 'ok', value: {} } }, 'browser_select_target'),
    ).toBe(true)
    expect(shouldBindBrowserRoute({ result: { text: 'ok', value: {} } }, 'browser_navigate')).toBe(
      true,
    )
    expect(
      shouldBindBrowserRoute({
        error: {
          code: 'needs_allow',
          message: 'approve target',
          target: { id: 'ext-1', name: 'Chrome' },
        },
      }),
    ).toBe(true)
    expect(
      shouldBindBrowserRoute({
        error: { code: 'user_has_control', message: 'user took over' },
      }),
    ).toBe(true)

    for (const code of [
      'unavailable',
      'no_page',
      'not_allowed',
      'timeout',
      'navigation_failed',
      'invalid',
      'stopped',
      'stale_ref',
    ] as const) {
      expect(shouldBindBrowserRoute({ error: { code, message: 'failed' } })).toBe(false)
    }
  })

  it('prevents passive bindIfUnbound from hijacking a reachable route while allowing takeover when offline', () => {
    const routes = new SessionBrowserRoutes()
    const onlinePorts: BrowserPorts = {
      deviceOf: (portId) =>
        portId === 'port-mac' ? macA : portId === 'port-linux' ? linuxB : null,
      browserPort: (deviceId) =>
        deviceId === macA.id ? 'port-mac' : deviceId === linuxB.id ? 'port-linux' : null,
    }
    const macOfflinePorts: BrowserPorts = {
      deviceOf: (portId) => (portId === 'port-linux' ? linuxB : null),
      browserPort: (deviceId) => (deviceId === linuxB.id ? 'port-linux' : null),
    }

    expect(routes.bindIfUnbound('s1', { kind: 'main' }, onlinePorts, true)).toBe(true)
    expect(
      routes.bindIfUnbound(
        's1',
        { kind: 'device', deviceId: macA.id, portId: 'port-mac' },
        onlinePorts,
        true,
      ),
    ).toBe(false)
    expect(routes.get('s1')).toEqual({ kind: 'main' })

    routes.bind('s2', { kind: 'device', deviceId: macA.id, portId: 'port-mac' })
    expect(resolveBoundRoute(routes.get('s2')!, onlinePorts, true)).toEqual({
      kind: 'device',
      portId: 'port-mac',
    })
    // While Mac A is online, Linux cannot passively hijack s2.
    expect(
      routes.bindIfUnbound(
        's2',
        { kind: 'device', deviceId: linuxB.id, portId: 'port-linux' },
        onlinePorts,
        true,
      ),
    ).toBe(false)
    // Once Mac A goes offline, Linux can passively bind s2.
    expect(
      routes.bindIfUnbound(
        's2',
        { kind: 'device', deviceId: linuxB.id, portId: 'port-linux' },
        macOfflinePorts,
        true,
      ),
    ).toBe(true)
    expect(routes.get('s2')).toEqual({
      kind: 'device',
      deviceId: linuxB.id,
      portId: 'port-linux',
    })

    routes.removeSessions(['s1'])
    expect(routes.get('s1')).toBeNull()
    expect(routes.get('s2')).not.toBeNull()
    routes.clear()
    expect(routes.get('s2')).toBeNull()
  })
})
