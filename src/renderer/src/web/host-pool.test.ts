// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HostSessionChange } from '@shared/host-sessions'
import { deviceId } from '@shared/remote/device'
import type { HostedHost } from './hosted/hosts'

/** A link that the test connects, drops and speaks through, in place of an encrypted one. */
const links = vi.hoisted(() => {
  type Listener = (value: never) => void
  class FakeLink {
    static made: FakeLink[] = []
    state: { kind: string } = { kind: 'connecting' }
    currentRoute = null
    stopped = false
    readonly asked: [string, unknown][] = []
    private readonly listeners = new Map<string, Set<Listener>>()
    constructor(readonly options: { retryDelay(failures: number): number }) {
      FakeLink.made.push(this)
    }
    private on(kind: string, listener: Listener): () => void {
      const set = this.listeners.get(kind) ?? new Set()
      this.listeners.set(kind, set.add(listener))
      return () => set.delete(listener)
    }
    say(kind: string, value: unknown): void {
      for (const listener of this.listeners.get(kind) ?? []) listener(value as never)
    }
    become(state: { kind: string }): void {
      this.state = state
      this.say('state', state)
    }
    onState = (listener: Listener) => this.on('state', listener)
    onHostEvent = (listener: Listener) => this.on('host', listener)
    onTerminalEvent = (listener: Listener) => this.on('terminal', listener)
    onRemoteDesktopEvent = (listener: Listener) => this.on('desktop', listener)
    onAdminEvent = (listener: Listener) => this.on('admin', listener)
    onMessage = (listener: Listener) => this.on('message', listener)
    request = async (method: string, params: unknown): Promise<unknown> => {
      this.asked.push([method, params])
      return `${method} answered`
    }
    send(): void {}
    setPace(): void {}
    start(): void {}
    wake(): void {}
    stop(): void {
      this.stopped = true
    }
  }
  return { FakeLink }
})

vi.mock('@shared/remote/link', () => ({
  HostLink: links.FakeLink,
  hello: () => ({ features: [] }),
  retryDelay: () => 1000,
}))
vi.mock('@shared/remote/web-data-lane', () => ({
  WebDataLane: class {
    close(): void {}
  },
}))
vi.mock('./media', () => ({ mediaRequest: () => null }))
vi.mock('./push', () => ({
  closeNotifications: async () => {},
  forgetPushHost: async () => {},
}))

const { HostPool } = await import('./host-pool')

const computer = (fill: number, name: string): HostedHost => ({
  hostKey: new Uint8Array(32).fill(fill),
  relay: { id: `relay-${name}`, urls: [] },
  name,
  deviceName: 'Browser',
})
const home = computer(1, 'Home')
const studio = computer(2, 'Studio')
const STUDIO = await deviceId(studio.hostKey)

const connected = (host: HostedHost) => ({
  kind: 'connected',
  welcome: {
    host: { name: host.name, platform: 'linux', version: '1.0.0' },
    device: { id: 'device', name: 'Browser' },
    features: [],
    terminal: true,
  },
})

async function open(hosts = [home, studio]) {
  links.FakeLink.made = []
  const kept: HostedHost[] = []
  const forgotten: string[] = []
  const pool = await HostPool.start({
    hosts,
    key: {} as never,
    client: {} as never,
    home,
    route: () => ({ dial: async () => Promise.reject(new Error('unused')) }),
    relayOf: () => ({ relay: 'https://relay.example.com' }),
    keep: (host) => kept.push(host),
    forget: (host) => forgotten.push(host.name),
  })
  const heard: [string, HostSessionChange][] = []
  pool.api.onSession((hostId, change) => heard.push([hostId, change]))
  return { pool, link: links.FakeLink.made[0]!, kept, forgotten, heard }
}

describe('the other computers of a page', () => {
  beforeEach(() => localStorage.clear())

  it('connects to every computer but its own, and asks the one a request names', async () => {
    const { pool, link } = await open()
    expect(links.FakeLink.made).toHaveLength(1)
    link.become(connected(studio))
    expect((await pool.api.status()).hosts).toMatchObject([
      { id: STUDIO, name: 'Studio', connection: { state: 'online', terminal: true } },
    ])
    await expect(pool.api.request(STUDIO, 'sessions.list', { a: 1 })).resolves.toBe(
      'sessions.list answered',
    )
    expect(link.asked).toEqual([['sessions.list', { a: 1 }]])
    await expect(pool.api.request('unknown', 'sessions.list', undefined)).rejects.toMatchObject({
      code: 'host_offline',
    })
  })

  it('refuses a method no window may ask another computer', async () => {
    const { pool, link } = await open()
    link.become(connected(studio))
    await expect(
      pool.api.request(STUDIO, 'no.such.method' as never, {} as never),
    ).rejects.toMatchObject({
      code: 'unknown_method',
    })
    expect(link.asked).toEqual([])
  })

  it('holds a request while it first connects, and fails it once no route got through', async () => {
    const { pool, link } = await open()
    const first = pool.api.request(STUDIO, 'sessions.list', undefined)
    link.options.retryDelay(1)
    await expect(first).rejects.toMatchObject({ code: 'host_offline' })
    expect((await pool.api.status()).hosts).toMatchObject([{ connection: { state: 'offline' } }])
  })

  it('tells the window what the computer says, and keeps from it what is for no page', async () => {
    const { link, heard } = await open()
    link.become(connected(studio))
    link.say('host', { type: 'browser.call' })
    link.say('host', { type: 'artifacts.runtime' })
    link.say('host', { type: 'session.updated' })
    link.become({ kind: 'reconnecting', kept: false } as { kind: string })
    expect(heard).toEqual([
      [STUDIO, { kind: 'open' }],
      [STUDIO, { kind: 'event', event: { type: 'session.updated' } }],
      [STUDIO, { kind: 'closed' }],
    ])
  })

  it('goes on with a session the computer kept, without reading it again', async () => {
    const { link, heard } = await open()
    link.become(connected(studio))
    link.become({ kind: 'reconnecting', kept: true } as { kind: string })
    link.become(connected(studio))
    expect(heard).toEqual([[STUDIO, { kind: 'open' }]])
  })

  it('shows a computer that went as offline once a try fails, while its session can resume', async () => {
    const { pool, link, heard } = await open()
    const state = async () => (await pool.api.status()).hosts![0]!.connection.state
    link.become(connected(studio))
    link.become({ kind: 'reconnecting', kept: true } as never)
    link.options.retryDelay(1)
    expect(await state()).toBe('connecting')
    link.options.retryDelay(2)
    expect(await state()).toBe('offline')
    expect(heard).toEqual([[STUDIO, { kind: 'open' }]])
    link.become(connected(studio))
    expect(await state()).toBe('online')
    expect(heard).toHaveLength(1)
  })

  it('forgets a computer that removed this browser', async () => {
    const { link, forgotten } = await open()
    link.become(connected(studio))
    link.become({ kind: 'stopped', reason: 'removed' } as { kind: string })
    expect(forgotten).toEqual(['Studio'])
  })

  it('is silent once it stopped, so nothing is kept again after the browser is cleared', async () => {
    const { pool, link, kept, heard } = await open()
    link.become(connected(studio))
    pool.stop()
    const before = kept.length
    link.become({ kind: 'stopped', reason: 'removed' } as { kind: string })
    link.become(connected(studio))
    expect(link.stopped).toBe(true)
    expect(kept).toHaveLength(before)
    expect(heard).toHaveLength(1)
  })
})
