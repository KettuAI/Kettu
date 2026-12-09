import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  connectControl,
  serveControl,
  type ControlConnection,
  type ControlHandlers,
} from './control'
import { watchRequests } from './requests'

const cleanups: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function startControl(overrides: Partial<ControlHandlers>): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-requests-watch-'))
  const socketPath = path.join(dir, 'control.sock')
  const stub = async () => {
    throw new Error('unexpected call')
  }
  const handlers: ControlHandlers = {
    status: stub,
    'busy.get': stub,
    'host.socket': stub,
    'devices.list': stub,
    'devices.remove': stub,
    'requests.get': stub,
    'requests.subscribe': stub,
    'requests.answer': stub,
    'pair.open': stub,
    'pair.answer': stub,
    'direct.get': stub,
    'direct.port': stub,
    'direct.add': stub,
    'direct.remove': stub,
    'direct.web': stub,
    'terminal.get': stub,
    'terminal.set': stub,
    'relay.get': stub,
    'relay.use': stub,
    'relay.set': stub,
    'ssh.setup': stub,
    'report.build': stub,
    'verbose.set': stub,
    'account.reload': stub,
    'hosts.list': stub,
    'hosts.discover': stub,
    'hosts.pair': stub,
    'hosts.pairDiscovered': stub,
    'hosts.addSsh': stub,
    'hosts.pairMatch': stub,
    'hosts.remove': stub,
    'mcp.external.get': stub,
    'mcp.external.set': stub,
    'mcp.external.rotateToken': stub,
    ...overrides,
  }
  const server = await serveControl(socketPath, handlers, () => {})
  cleanups.push(async () => {
    await server.close()
    await rm(dir, { recursive: true, force: true })
  })
  return socketPath
}

describe('kettu requests --watch', () => {
  it('subscribes over the control socket, prompts once per request, and reports completion', async () => {
    let watcher: ControlConnection | null = null
    const answered: unknown[] = []
    const socketPath = await startControl({
      'requests.subscribe': async (_, connection) => {
        watcher = connection
        return null
      },
      'requests.answer': async (params) => {
        answered.push(params)
        watcher?.notify({
          type: 'discovery',
          event: { requestId: params.requestId, request: { state: 'closed', reason: 'added' } },
        })
        return null
      },
    })

    const client = await connectControl(socketPath)
    const stop = new AbortController()
    const written: string[] = []
    const answers = ['y', 'Work iPhone']
    const running = watchRequests(
      client,
      {
        write: (text) => written.push(text),
        ask: async () => answers.shift() ?? null,
      },
      stop.signal,
    )

    await new Promise((r) => setTimeout(r, 20))
    const confirmEvent = {
      type: 'discovery' as const,
      event: {
        requestId: 42,
        request: {
          state: 'confirm' as const,
          code: '314159',
          startedAt: 0,
          expiresAt: 120_000,
          deviceConfirmed: false,
          transcript: { hash: 'a', hostNonce: 'b', deviceNonce: 'c' },
          device: {
            name: 'iPhone',
            model: 'iPhone 17',
            kind: 'ios',
            platform: 'ios',
            known: false,
          },
        },
      },
    }
    watcher!.notify(confirmEvent)
    // Duplicate update when deviceConfirmed flips to true must not re-prompt.
    watcher!.notify({
      type: 'discovery',
      event: {
        ...confirmEvent.event,
        request: { ...confirmEvent.event.request, deviceConfirmed: true },
      },
    })

    await new Promise((r) => setTimeout(r, 30))
    stop.abort()
    expect(await running).toBe(0)
    expect(answered).toEqual([{ requestId: 42, add: true, name: 'Work iPhone' }])
    const output = written.join('')
    expect(output).toContain('Waiting for pairing requests')
    expect(output).toContain('Verification code: 314 159')
    expect(output).toContain('Added Work iPhone; it can connect now.')
  })
})
