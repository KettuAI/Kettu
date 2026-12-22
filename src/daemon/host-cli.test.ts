// `kettu hosts pair` against a fake daemon: only a person at a terminal may confirm the code.

import { describe, expect, it } from 'vitest'
import type { HostPairingState } from '@shared/remote/hosts'
import type { ControlClient } from './control'
import { pairHostDiscovered } from './host-cli'

const PAIR_ID = 7

/** A daemon whose fake host shows a code to compare, then ends the pairing with the answer. */
function fakeDaemon() {
  const calls: { method: string; params: unknown }[] = []
  let closed = false
  let listener: (event: unknown) => void = () => {}
  const say = (pairing: HostPairingState): void =>
    listener({ type: 'host-pairing', pairId: PAIR_ID, pairing })
  const client = {
    call: async (method: string, params: unknown) => {
      calls.push({ method, params })
      if (method === 'hosts.pairDiscovered') {
        setImmediate(() => say({ state: 'compare', code: '123456', matched: false }))
        return { pairId: PAIR_ID }
      }
      // The outcome of a confirmed pairing does not matter here, only that it was confirmed.
      setImmediate(() => say({ state: 'failed', reason: 'rejected' }))
      return undefined
    },
    onEvent: (next: (event: unknown) => void) => void (listener = next),
    onClose: () => {},
    close: () => void (closed = true),
  } as unknown as ControlClient
  return { client, calls, closed: () => closed }
}

async function pair(tty: { stdin: boolean; stdout: boolean }, answer: string) {
  const daemon = fakeDaemon()
  const written: string[] = []
  const errors: string[] = []
  const asked: string[] = []
  const code = await pairHostDiscovered(
    daemon.client,
    'relay-1',
    false,
    {
      stdinIsTTY: tty.stdin,
      stdoutIsTTY: tty.stdout,
      write: (text) => void written.push(text),
      error: (message) => void errors.push(message),
      ask: async (question) => {
        asked.push(question)
        return answer
      },
    },
    new AbortController().signal,
  )
  return { code, asked, written, errors, calls: daemon.calls, closed: daemon.closed() }
}

describe('kettu hosts pair confirmation (#8015)', () => {
  it.each([
    ['stdin is piped or redirected', { stdin: false, stdout: true }],
    ['stdout is piped or redirected', { stdin: true, stdout: false }],
    ['neither is a terminal', { stdin: false, stdout: false }],
  ])('stops before pairing starts when %s, even with a "y" waiting', async (_name, tty) => {
    const result = await pair(tty, 'y')
    expect(result.calls).toEqual([])
    expect(result.asked).toEqual([])
    expect(result.code).toBe(1)
    expect(result.closed).toBe(true)
    expect(result.errors.join('\n')).toMatch(/in a terminal on this computer/)
    expect(result.errors.join('\n')).toMatch(/Add computer/)
  })

  it.each([
    ['y', true],
    ['n', false],
  ])('asks on a terminal and passes on the answer %s', async (answer, match) => {
    const result = await pair({ stdin: true, stdout: true }, answer)
    expect(result.asked).toEqual(['Codes match? [y/N] '])
    expect(result.calls).toEqual([
      { method: 'hosts.pairDiscovered', params: { relayId: 'relay-1' } },
      { method: 'hosts.pairMatch', params: { pairId: PAIR_ID, match } },
    ])
    expect(result.errors).toEqual([])
  })
})
