import { describe, expect, it } from 'vitest'
import {
  DIRECT_PAIRING_VERSION,
  HOSTED_WEB_URL,
  PAIRING_VERSION,
  type PairingPayload,
} from '@shared/remote/pairing'
import { parseCommand } from './args'
import type { ControlClient, ControlEvent, ControlMethod } from './control'
import { directReport } from './direct'
import { browserText, deviceLine, pairDevice, type PairTerminal } from './pair'
import { devicesReport, requestReport } from './report'

describe('kettu pair device line formatting', () => {
  it('formats canonical and legacy platform values the same way as Settings', () => {
    expect(
      deviceLine({
        name: 'Phone',
        kind: 'ios',
        model: 'iPhone 17 Pro',
        platform: 'ios',
        known: false,
      }),
    ).toBe('iOS app · iPhone 17 Pro · iOS')
    expect(
      deviceLine({
        name: 'Phone',
        kind: 'ios',
        model: 'iPhone 17 Pro',
        platform: 'iOS 26.1',
        known: false,
      }),
    ).toBe('iOS app · iPhone 17 Pro · iOS 26.1')
    expect(
      deviceLine({
        name: 'Pixel',
        kind: 'android',
        model: 'Pixel 9',
        platform: 'android 15',
        known: false,
      }),
    ).toBe('Android app · Pixel 9 · Android 15')
    expect(
      deviceLine({
        name: 'MacBook',
        kind: 'desktop',
        model: 'MacBook Pro',
        platform: 'macOS 27.0.1',
        known: false,
      }),
    ).toBe('Desktop app · MacBook Pro · macOS 27.0.1')
    expect(
      deviceLine({
        name: 'Chrome',
        kind: 'web',
        model: 'Chrome',
        platform: 'Mac',
        known: false,
      }),
    ).toBe('Web · Chrome · macOS')
    expect(
      deviceLine({
        name: 'Browser',
        kind: 'web',
        model: 'Safari',
        platform: 'web',
        known: false,
      }),
    ).toBe('Web · Safari · Web')
    expect(
      deviceLine({
        name: 'Custom',
        kind: 'desktop',
        model: '',
        platform: '',
        known: false,
      }),
    ).toBe('Desktop app')
  })

  it('prints the formatted platform name in the confirmation prompt', async () => {
    const written: string[] = []
    let onEvent: ((event: ControlEvent) => void) | null = null
    const answers = ['y', '']
    const client: ControlClient = {
      call: async <M extends ControlMethod>(method: M) => {
        if (method === 'pair.open') {
          queueMicrotask(() =>
            onEvent?.({
              type: 'pairing',
              codeId: 1,
              pairing: {
                state: 'confirm',
                device: {
                  name: "Ada's iPhone",
                  kind: 'ios',
                  model: 'iPhone 17 Pro',
                  platform: 'ios',
                  known: false,
                },
              },
            }),
          )
          return { codeId: 1 } as never
        }
        if (method === 'pair.answer') {
          queueMicrotask(() =>
            onEvent?.({
              type: 'pairing',
              codeId: 1,
              pairing: {
                state: 'added',
                device: {
                  id: '0123456789abcdef0123456789abcdef',
                  publicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
                  name: "Ada's iPhone",
                  kind: 'ios',
                  model: 'iPhone 17 Pro',
                  platform: 'ios',
                  addedAt: 1,
                  lastConnectedAt: null,
                  account: null,
                },
              },
            }),
          )
          return null as never
        }
        throw new Error(`Unexpected call: ${method}`)
      },
      onEvent: (listener) => {
        onEvent = listener
      },
      onClose: () => {},
      close: () => {},
    }
    const terminal: PairTerminal = {
      live: false,
      write: (text) => written.push(text),
      ask: async () => answers.shift() ?? null,
    }

    const code = await pairDevice(client, terminal, new AbortController().signal)
    expect(code).toBe(0)
    const output = written.join('')
    expect(output).toContain("Ada's iPhone (iOS app · iPhone 17 Pro · iOS) used the code.")
    expect(output).not.toContain('· ios)')
  })

  it('prints the 6-digit verification code in the confirmation prompt when provided', async () => {
    const written: string[] = []
    let onEvent: ((event: ControlEvent) => void) | null = null
    const answers = ['y', '']
    const client: ControlClient = {
      call: async <M extends ControlMethod>(method: M) => {
        if (method === 'pair.open') {
          queueMicrotask(() =>
            onEvent?.({
              type: 'pairing',
              codeId: 1,
              pairing: {
                state: 'confirm',
                code: '098632',
                device: {
                  name: "Ada's iPhone",
                  kind: 'ios',
                  model: 'iPhone 17 Pro',
                  platform: 'ios',
                  known: false,
                },
              },
            }),
          )
          return { codeId: 1 } as never
        }
        if (method === 'pair.answer') {
          queueMicrotask(() =>
            onEvent?.({
              type: 'pairing',
              codeId: 1,
              pairing: {
                state: 'added',
                device: {
                  id: '0123456789abcdef0123456789abcdef',
                  publicKey: 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=',
                  name: "Ada's iPhone",
                  kind: 'ios',
                  model: 'iPhone 17 Pro',
                  platform: 'ios',
                  addedAt: 1,
                  lastConnectedAt: null,
                  account: null,
                },
              },
            }),
          )
          return null as never
        }
        throw new Error(`Unexpected call: ${method}`)
      },
      onEvent: (listener) => {
        onEvent = listener
      },
      onClose: () => {},
      close: () => {},
    }
    const terminal: PairTerminal = {
      live: false,
      write: (text) => written.push(text),
      ask: async () => answers.shift() ?? null,
    }

    const code = await pairDevice(client, terminal, new AbortController().signal)
    expect(code).toBe(0)
    const output = written.join('')
    expect(output).toContain('Verification code: 098 632')
  })

  it('parses pair --link/--no-qr, login --no-qr, and requests --watch flags', () => {
    expect(parseCommand(['pair'])).toEqual({ kind: 'pair', noQr: false })
    expect(parseCommand(['pair', '--link'])).toEqual({ kind: 'pair', noQr: true })
    expect(parseCommand(['pair', '--no-qr'])).toEqual({ kind: 'pair', noQr: true })
    expect(parseCommand(['login'])).toEqual({ kind: 'login', noQr: false })
    expect(parseCommand(['login', '--no-qr'])).toEqual({ kind: 'login', noQr: true })
    expect(parseCommand(['requests'])).toEqual({ kind: 'requests', watch: false })
    expect(parseCommand(['requests', '--watch'])).toEqual({ kind: 'requests', watch: true })
    expect(parseCommand(['requests', '-w'])).toEqual({ kind: 'requests', watch: true })
    expect(parseCommand(['status', '--no-qr']).kind).toBe('usage')
    expect(parseCommand(['status', '--link']).kind).toBe('usage')
    expect(parseCommand(['status', '-w']).kind).toBe('usage')
  })

  it('renders short code without QR when noQr is set, shows relay warning, and revokes on abort', async () => {
    const written: string[] = []
    const revoked: string[] = []
    let onEvent: ((event: ControlEvent) => void) | null = null
    const sampleLink =
      'https://kettu.sh/pair#' +
      Buffer.concat([Buffer.from([1]), Buffer.alloc(32, 1), Buffer.alloc(32, 2)]).toString(
        'base64url',
      )
    const client: ControlClient = {
      call: async <M extends ControlMethod>(method: M) => {
        if (method === 'pair.open') {
          queueMicrotask(() =>
            onEvent?.({
              type: 'pairing',
              codeId: 2,
              pairing: { state: 'waiting', link: sampleLink, expiresAt: 300_000 },
            }),
          )
          return { codeId: 2 } as never
        }
        throw new Error(`Unexpected call: ${method}`)
      },
      onEvent: (listener) => {
        onEvent = listener
      },
      onClose: () => {},
      close: () => {},
    }
    const terminal: PairTerminal = {
      live: false,
      write: (text) => written.push(text),
      ask: async () => null,
    }
    const stop = new AbortController()
    const running = pairDevice(client, terminal, stop.signal, {
      now: () => 0,
      noQr: true,
      relayWarning: 'Note: run `kettu login` first for internet access.',
      createShortCode: async () => 'K7M9-P4X2',
      revokeShortCode: async (code) => {
        revoked.push(code)
      },
    })
    await new Promise((r) => setTimeout(r, 20))
    stop.abort()
    expect(await running).toBe(130)
    const output = written.join('')
    expect(output).toContain('Note: run `kettu login` first')
    expect(output).toContain('K7M9-P4X2')
    expect(output).toContain(sampleLink)
    expect(output).not.toContain('\x1b[30;107m')
    expect(revoked).toEqual(['K7M9-P4X2'])
  })

  it('approves a live same-account discovery request while kettu pair is waiting', async () => {
    const written: string[] = []
    const revoked: string[] = []
    const answered: unknown[] = []
    let onEvent: ((event: ControlEvent) => void) | null = null
    const answers = ['y', 'My Phone']
    const client: ControlClient = {
      call: async <M extends ControlMethod>(method: M, params: unknown) => {
        if (method === 'pair.open') {
          queueMicrotask(() =>
            onEvent?.({
              type: 'pairing',
              codeId: 3,
              pairing: {
                state: 'waiting',
                link:
                  'https://kettu.sh/pair#' +
                  Buffer.concat([
                    Buffer.from([1]),
                    Buffer.alloc(32, 3),
                    Buffer.alloc(32, 4),
                  ]).toString('base64url'),
                expiresAt: 300_000,
              },
            }),
          )
          return { codeId: 3 } as never
        }
        if (method === 'requests.subscribe') {
          queueMicrotask(() =>
            onEvent?.({
              type: 'discovery',
              event: {
                requestId: 19,
                request: {
                  state: 'confirm',
                  code: '654321',
                  startedAt: 0,
                  expiresAt: 120_000,
                  deviceConfirmed: true,
                  transcript: { hash: 'h', hostNonce: 'hn', deviceNonce: 'dn' },
                  device: {
                    name: 'Pixel 9',
                    model: 'Pixel 9',
                    kind: 'android',
                    platform: 'android',
                    known: false,
                  },
                },
              },
            }),
          )
          return null as never
        }
        if (method === 'requests.answer') {
          answered.push(params)
          queueMicrotask(() =>
            onEvent?.({
              type: 'discovery',
              event: { requestId: 19, request: { state: 'closed', reason: 'added' } },
            }),
          )
          return null as never
        }
        throw new Error(`Unexpected call: ${method}`)
      },
      onEvent: (listener) => {
        onEvent = listener
      },
      onClose: () => {},
      close: () => {},
    }
    const terminal: PairTerminal = {
      live: false,
      write: (text) => written.push(text),
      ask: async () => answers.shift() ?? null,
    }

    const code = await pairDevice(client, terminal, new AbortController().signal, {
      now: () => 0,
      watchDiscovery: true,
      discoverable: true,
      createShortCode: async () => 'R8N3-W5Q9',
      revokeShortCode: async (short) => {
        revoked.push(short)
      },
    })
    expect(code).toBe(0)
    expect(answered).toEqual([{ requestId: 19, add: true, name: 'My Phone' }])
    expect(revoked).toEqual(['R8N3-W5Q9'])
    const output = written.join('')
    expect(output).toContain('Verification code: 654 321')
    expect(output).toContain('Added My Phone; it can connect now.')
  })
})

describe('kettu direct web CLI and browser links', () => {
  const payload: PairingPayload = {
    version: DIRECT_PAIRING_VERSION,
    hostKey: new Uint8Array(32).fill(1),
    secret: new Uint8Array(32).fill(2),
    addresses: [{ host: '192.168.1.8', port: 47821 }],
  }

  it('parses kettu direct web on/off and rejects invalid values', () => {
    expect(parseCommand(['direct', 'web', 'on'])).toEqual({ kind: 'direct-web', enabled: true })
    expect(parseCommand(['direct', 'web', 'off'])).toEqual({ kind: 'direct-web', enabled: false })
    expect(parseCommand(['direct', 'web'])).toEqual({ kind: 'usage', message: 'Name on or off' })
    expect(parseCommand(['direct', 'web', 'maybe'])).toMatchObject({ kind: 'usage' })
  })

  it('reports LAN HTTP web client state in directReport', () => {
    const offText = directReport({
      port: 47821,
      web: false,
      own: [],
      status: { state: 'listening', port: 47821, addresses: [] },
    })
    expect(offText).toContain('LAN HTTP web client: off')

    const onText = directReport({
      port: 47821,
      web: true,
      own: [],
      status: { state: 'listening', port: 47821, addresses: [] },
    })
    expect(onText).toContain('LAN HTTP web client: on')
    expect(onText).toContain('cleartext HTTP without HTTPS')
  })

  it('omits cleartext http:// LAN links in browserText unless directWeb is true', () => {
    const ssh = { port: 47821, target: 'ada@devbox' }
    const directOff = browserText(payload, ssh, null, false)
    expect(directOff).not.toContain('http://')
    expect(directOff).toContain('kettu direct web on')

    const directOn = browserText(payload, ssh, null, true)
    expect(directOn).toContain('http://192.168.1.8:47821/pair#')
    expect(directOn).toContain('http://localhost:47821/pair#')

    const relayedPayload: PairingPayload = {
      ...payload,
      version: PAIRING_VERSION,
      relay: { id: 'aeiscmkbkfqxdamrugy4dupb6e', urls: ['https://relay.kettu.sh'] },
    }
    const relayedOff = browserText(relayedPayload, ssh, null, false)
    expect(relayedOff).toContain(`${HOSTED_WEB_URL}/pair#`)
    expect(relayedOff).not.toContain('http://')
  })
})

describe('daemon device reports', () => {
  it('formats platform names in kettu devices and kettu requests output', () => {
    const devices = devicesReport(
      [
        {
          id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          name: 'iPhone',
          kind: 'ios',
          platform: 'ios',
          connected: true,
          lastConnectedAt: 1000,
        },
        {
          id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          name: 'Pixel',
          kind: 'android',
          platform: 'android 15',
          connected: false,
          lastConnectedAt: 1000,
        },
        {
          id: 'cccccccccccccccccccccccccccccccc',
          name: 'MacBook',
          kind: 'desktop',
          platform: 'macOS 27.0.1',
          connected: false,
          lastConnectedAt: null,
        },
      ],
      61_000,
    )
    expect(devices).toContain('iPhone   ios      iOS           connected now')
    expect(devices).toContain('Pixel    android  Android 15    1 min ago')
    expect(devices).toContain('MacBook  desktop  macOS 27.0.1  never')

    const request = requestReport(
      {
        added: false,
        event: {
          requestId: 7,
          request: {
            state: 'confirm',
            code: '123456',
            startedAt: 0,
            expiresAt: 120_000,
            deviceConfirmed: false,
            transcript: { hash: 'a', hostNonce: 'b', deviceNonce: 'c' },
            device: {
              name: "Ada's iPhone",
              model: 'iPhone 17',
              kind: 'ios',
              platform: 'ios',
              known: false,
            },
          },
        },
      },
      60_000,
    )
    expect(request).toContain("Ada's iPhone (iPhone 17, iOS) asks to be added to this computer.")
  })
})
