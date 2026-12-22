// `kettu pair` and `kettu requests --watch` against a fake daemon: only a person at a terminal may
// add a device.

import { describe, expect, it } from 'vitest'
import type { DiscoveryRequestEvent } from '@shared/remote/discovery'
import { PAIRING_VERSION, pairingLink, type PairingDevice } from '@shared/remote/pairing'
import type { ControlClient } from './control'
import { pairDevice } from './pair'
import { watchRequests } from './requests'

const CODE_ID = 3
const REQUEST_ID = 9

const DEVICE: PairingDevice = {
  name: 'Test Phone',
  kind: 'ios',
  model: 'iPhone',
  platform: 'ios',
  known: false,
}

const LINK = pairingLink({
  version: PAIRING_VERSION,
  hostKey: new Uint8Array(32).fill(7),
  secret: new Uint8Array(32).fill(5),
  addresses: [{ host: '192.0.2.1', port: 4567 }],
})

const ASKING: DiscoveryRequestEvent = {
  requestId: REQUEST_ID,
  request: {
    state: 'confirm',
    code: '123456',
    startedAt: 0,
    expiresAt: 120_000,
    deviceConfirmed: true,
    transcript: { hash: 'a', hostNonce: 'b', deviceNonce: 'c' },
    device: DEVICE,
  },
}

const NOT_TERMINALS = [
  ['stdin is not a terminal', { stdin: false, stdout: true }],
  ['stdout is not a terminal', { stdin: true, stdout: false }],
  ['neither is a terminal', { stdin: false, stdout: false }],
] as const

/** A daemon with a fake device that uses the code, or one of the account that asks to be added. */
function fakeDaemon() {
  const calls: { method: string; params: unknown }[] = []
  let closed = false
  let listener: (event: unknown) => void = () => {}
  const client = {
    call: async (method: string, params: unknown) => {
      calls.push({ method, params })
      if (method === 'pair.open') {
        setImmediate(() => {
          const say = (pairing: unknown): void =>
            listener({ type: 'pairing', codeId: CODE_ID, pairing })
          say({ state: 'waiting', link: LINK, expiresAt: Date.now() + 300_000 })
          say({ state: 'confirm', device: DEVICE, code: '123456' })
        })
        return { codeId: CODE_ID }
      }
      if (method === 'pair.answer') {
        // Only the answer matters here, not how the pairing ends.
        setImmediate(() =>
          listener({
            type: 'pairing',
            codeId: CODE_ID,
            pairing: { state: 'void', reason: 'closed' },
          }),
        )
      }
      if (method === 'requests.subscribe') return { event: ASKING, added: false }
      return null
    },
    onEvent: (next: (event: unknown) => void) => void (listener = next),
    onClose: () => {},
    close: () => void (closed = true),
  } as unknown as ControlClient
  return { client, calls, say: (event: unknown) => listener(event), closed: () => closed }
}

function fakeTerminal(tty: { stdin: boolean; stdout: boolean }, answers: string[]) {
  const written: string[] = []
  const errors: string[] = []
  const asked: string[] = []
  return {
    written,
    errors,
    asked,
    terminal: {
      stdinIsTTY: tty.stdin,
      stdoutIsTTY: tty.stdout,
      write: (text: string) => void written.push(text),
      error: (message: string) => void errors.push(message),
      ask: async (question: string) => {
        asked.push(question)
        return answers.shift() ?? null
      },
    },
  }
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20))

describe('kettu pair confirmation', () => {
  it.each(NOT_TERMINALS)('stops before pairing starts when %s', async (_name, tty) => {
    const daemon = fakeDaemon()
    const { terminal, errors, asked } = fakeTerminal(tty, ['y', 'Phone'])
    const code = await pairDevice(daemon.client, terminal, new AbortController().signal, {
      watchDiscovery: true,
    })
    expect(daemon.calls).toEqual([])
    expect(asked).toEqual([])
    expect(code).toBe(1)
    expect(daemon.closed()).toBe(true)
    expect(errors.join('\n')).toMatch(/in a terminal on this computer/)
    expect(errors.join('\n')).toMatch(/Add device/)
  })

  it('asks on a terminal and passes on the answer', async () => {
    const daemon = fakeDaemon()
    const { terminal, errors, asked } = fakeTerminal({ stdin: true, stdout: true }, ['y', 'Phone'])
    await pairDevice(daemon.client, terminal, new AbortController().signal)
    expect(asked).toEqual(['Add this device? [y/N] ', 'Name: '])
    expect(daemon.calls).toEqual([
      { method: 'pair.open', params: undefined },
      { method: 'pair.answer', params: { codeId: CODE_ID, add: true, name: 'Phone' } },
    ])
    expect(errors).toEqual([])
  })
})

describe('kettu requests --watch confirmation', () => {
  it.each(NOT_TERMINALS)('shows a request without answering it when %s', async (_name, tty) => {
    const daemon = fakeDaemon()
    const { terminal, written, asked } = fakeTerminal(tty, ['y', 'Phone'])
    const stop = new AbortController()
    const watching = watchRequests(daemon.client, terminal, stop.signal)
    await settle()
    daemon.say({
      type: 'discovery',
      event: { requestId: REQUEST_ID, request: { state: 'closed', reason: 'expired' } },
    })
    stop.abort()
    expect(await watching).toBe(130)
    expect(asked).toEqual([])
    expect(daemon.calls.map(({ method }) => method)).toEqual(['requests.subscribe'])
    const output = written.join('')
    expect(output).toContain('Test Phone')
    expect(output).toContain('123 456')
    expect(output).toMatch(/in a terminal on this computer/)
    expect(output).toContain('Request ended (expired).')
  })

  it('asks on a terminal and passes on the answer', async () => {
    const daemon = fakeDaemon()
    const { terminal, asked } = fakeTerminal({ stdin: true, stdout: true }, ['y', 'Phone'])
    const stop = new AbortController()
    const watching = watchRequests(daemon.client, terminal, stop.signal)
    await settle()
    stop.abort()
    await watching
    expect(asked).toEqual(['Add this device? [y/N] ', 'Name: '])
    expect(daemon.calls).toEqual([
      { method: 'requests.subscribe', params: undefined },
      { method: 'requests.answer', params: { requestId: REQUEST_ID, add: true, name: 'Phone' } },
    ])
  })
})
