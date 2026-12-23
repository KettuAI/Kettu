import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import type WebSocket from 'ws'
import type { PluginActivityFact } from './activity'
import { PluginWebSockets } from './ws'

const PLUGIN = 'p111111111111'
const NAMED = ['network:gateway.example.com']
const ANY = ['network:*']

class FakeSocket extends EventEmitter {
  readyState = 1
  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
  ) {
    super()
  }
  send(): void {}
  terminate(): void {
    this.readyState = 3
  }
  close(): void {
    this.terminate()
  }
  redirect(statusCode: number, location?: string): void {
    this.emit('unexpected-response', {}, { statusCode, headers: { location } })
  }
}

function setup(customOrigins: string[] = []) {
  const created: FakeSocket[] = []
  const told: { event: string; payload: Record<string, unknown> }[] = []
  const facts: PluginActivityFact[] = []
  const sockets = new PluginWebSockets({
    deliver: (_, event, payload) =>
      void told.push({ event, payload: payload as Record<string, unknown> }),
    customOrigins: () => customOrigins,
    createSocket: (url, _, options) => {
      const ws = new FakeSocket(url, options.headers as Record<string, string>)
      created.push(ws)
      return ws as unknown as WebSocket
    },
  })
  const open = (url: string, permissions = ANY, headers?: Record<string, string>) =>
    sockets.open(PLUGIN, permissions, { url, headers }, (fact) => facts.push(fact)).id
  return { created, facts, open, sockets, told }
}

describe("a plugin's WebSockets", () => {
  it('may be as many as it opens, and all end with it', () => {
    const { created, open, sockets } = setup()
    for (let i = 0; i < 40; i++) open('wss://gateway.example.com/ws', NAMED)
    expect(created).toHaveLength(40)
    sockets.closeAll(PLUGIN)
    expect(created.every((ws) => ws.readyState === 3)).toBe(true)
  })

  it('reach any public address with network:*, and none on this computer or a private network', () => {
    const { created, open } = setup()
    open('wss://anything.example.org:8443/ws')
    open('ws://anything.example.org/ws')
    expect(created).toHaveLength(2)
    for (const url of [
      'ws://127.0.0.1:9229/',
      'ws://localhost:9229/',
      'wss://192.168.1.1/',
      'wss://169.254.169.254/',
      'wss://[::1]/',
      'wss://[::ffff:10.0.0.1]/',
      'wss://2130706433/',
    ]) {
      expect(() => open(url), url).toThrow('private network')
    }
    expect(() => open('https://example.org/')).toThrow('Only wss and ws')
    expect(created).toHaveLength(2)
  })

  it('follow a redirect only to an address that passes the same check', () => {
    const { created, facts, open, sockets, told } = setup()
    const id = open('wss://one.example.org/ws', ANY, { Authorization: 'Bearer x', 'X-App': '1' })
    created[0]!.redirect(307, 'https://two.example.org/other')
    expect(created[1]).toMatchObject({
      url: 'wss://two.example.org/other',
      headers: { 'X-App': '1' },
    })
    expect(created[1]!.headers).not.toHaveProperty('Authorization')
    created[1]!.emit('open')
    created[1]!.emit('message', Buffer.from('hello'), false)
    expect(told.map(({ event }) => event)).toEqual(['network.ws.open', 'network.ws.message'])
    sockets.send(PLUGIN, { id, data: 'abc' })
    expect(facts).toEqual([
      { kind: 'network', target: 'one.example.org', sent: expect.any(Number) },
      { kind: 'network', target: 'two.example.org', sent: expect.any(Number) },
      { kind: 'network', target: 'two.example.org', count: 0, received: 5 },
      { kind: 'network', target: 'two.example.org', count: 0, sent: 3 },
    ])

    told.length = 0
    open('wss://one.example.org/ws')
    created[2]!.redirect(302, 'http://127.0.0.1:9229/')
    expect(created).toHaveLength(3)
    expect(told.map(({ event }) => event)).toEqual(['network.ws.error', 'network.ws.close'])
    expect(told[0]!.payload.message).toContain('private network')
  })

  it('follow no redirect with a permission for one domain', () => {
    const { created, open } = setup()
    open('wss://gateway.example.com/ws', NAMED)
    expect(created[0]!.listenerCount('unexpected-response')).toBe(0)
  })
})
