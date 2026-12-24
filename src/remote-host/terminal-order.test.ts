import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { generateKeyPair } from '@shared/remote/noise'
import { PROTOCOL_VERSION } from '@shared/remote/protocol'
import { ActivityLog } from './activity'
import { DeviceStore } from './devices'
import { PairingCodes } from './pairing'
import { RemoteServer, type AcceptVia } from './server'
import { connectDevice, type TestDevice } from './testing/device'
import { memoryPorts, memoryTransports } from './testing/memory'

const cleanups: (() => unknown)[] = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

const PIECE = 90 * 1024

/** A host whose one terminal has a piece of output for each letter of `print`. */
async function setup() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-terminal-order-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const log = (): void => {}
  const devices = await DeviceStore.load(dir, log)
  const activity = await ActivityLog.load(dir, log)
  const hostKey = await generateKeyPair()
  const key = await generateKeyPair()
  await devices.add({
    publicKey: Buffer.from(key.publicKey).toString('base64'),
    name: 'Phone',
    kind: 'ios',
    platform: 'ios',
    model: 'iPhone 17 Pro',
  })
  const [port, terminalHost] = memoryPorts()
  let output = ''
  const print = (letters: string): void => {
    for (const letter of letters) {
      output += letter
      terminalHost.send({
        type: 'event',
        event: { type: 'terminal.data', id: 'term', data: letter.repeat(PIECE) },
      })
    }
  }
  const attaches: number[] = []
  terminalHost.onMessage((message) => {
    const { id, method } = message as { id: number; method: string }
    if (method === 'terminals.attach') attaches.push(id)
    else terminalHost.send({ type: 'response', id, result: [] })
  })
  const server = new RemoteServer({
    staticKey: hostKey,
    host: { name: 'Studio', platform: process.platform, version: '0.1.105-test' },
    devices,
    activity,
    pairing: new PairingCodes({ hostKey: hostKey.publicKey, addresses: () => [], send: () => {} }),
    uploads: path.join(dir, 'uploads'),
    openAgentPort: async () => memoryPorts()[0],
    openTerminalPort: async () => port,
    changed: () => {},
    log,
  })
  cleanups.push(() => server.stop('stopping'))
  return {
    print,
    output: () => output,
    /** The attach requests the terminal host has not answered. */
    attaches,
    /** Answers the oldest, with the output up to now. */
    answer: () =>
      terminalHost.send({
        type: 'response',
        id: attaches.shift()!,
        result: { replay: output, cols: 80, rows: 24 },
      }),
    connect: async (via: AcceptVia): Promise<TestDevice> => {
      const [host, transport] = memoryTransports()
      server.accept(host, via)
      const device = await connectDevice({
        transport,
        hostKey: hostKey.publicKey,
        key,
        hello: { protocol: { min: 1, max: PROTOCOL_VERSION } },
      })
      cleanups.push(() => device.close())
      await device.first
      return device
    },
  }
}

/** The output a phone shows: what comes before the answer is left out, as the replay has it. */
function shown(device: TestDevice, id: number): string | null {
  let text: string | null = null
  for (const message of device.messages as {
    type: string
    id?: number
    result?: { replay: string }
    event?: { type: string; data: string }
  }[]) {
    if (message.type === 'response' && message.id === id) text = message.result!.replay
    else if (message.event?.type === 'terminal.data' && text !== null) text += message.event.data[0]
  }
  return text
}

describe('the answer to terminals.attach', () => {
  it.each<AcceptVia>(['direct', 'own-relay', 'official-relay', 'p2p'])(
    'comes after the output before it on a %s connection that is behind',
    async (via) => {
      const host = await setup()
      const device = await host.connect(via)
      await device.send({
        type: 'request',
        id: 1,
        method: 'terminals.attach',
        params: { id: 'term' },
      })
      await expect.poll(() => host.attaches.length).toBe(1)
      host.answer()
      await expect.poll(() => shown(device, 1)).toBe('')

      // The device acknowledges nothing while a lot is printed, and attaches again meanwhile.
      host.print('abcdefgh')
      await device.send({
        type: 'request',
        id: 2,
        method: 'terminals.attach',
        params: { id: 'term' },
      })
      await expect.poll(() => host.attaches.length).toBe(1)
      host.print('ijkl')
      await new Promise((resolve) => setTimeout(resolve, 50))
      host.answer()
      host.print('mn')

      await expect
        .poll(
          async () => {
            await device.ack()
            return shown(device, 2)
          },
          { timeout: 10_000 },
        )
        .toBe(host.output())
      expect(shown(device, 1)).toBe('abcdefghijklmn')
    },
  )
})
