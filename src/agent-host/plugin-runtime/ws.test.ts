import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import type WebSocket from 'ws'
import { PluginWebSockets } from './ws'

const CHANNEL = 'p111111111111'
const OTHER = 'p222222222222'
const PERMISSIONS = ['network:gateway.example.com']

class FakeSocket extends EventEmitter {
  readyState = 1
  terminate(): void {
    this.readyState = 3
  }
  close(): void {
    this.terminate()
  }
}

describe('how many sockets a plugin may hold', () => {
  it('has one for each running channel connection and a few to reconnect with', () => {
    const created: FakeSocket[] = []
    let connections = 10
    let changes = 0
    const sockets = new PluginWebSockets({
      deliver: () => {},
      connections: (pluginId) => (pluginId === CHANNEL ? connections : 0),
      refusalChanged: () => changes++,
      createSocket: () => {
        const ws = new FakeSocket()
        created.push(ws)
        return ws as unknown as WebSocket
      },
    })
    const open = (pluginId: string) =>
      sockets.open(pluginId, PERMISSIONS, { url: 'wss://gateway.example.com/ws' }).id

    const ids = Array.from({ length: 10 }, () => open(CHANNEL))
    // Dropped ones reconnect while the others stay, even before the old sockets are gone.
    const again = Array.from({ length: 4 }, () => open(CHANNEL))
    expect(() => open(CHANNEL)).toThrow('14')
    expect(() => open(CHANNEL)).toThrow('14')
    // Its page says so until it gets a socket again.
    expect(sockets.refusal(CHANNEL)).toContain('14')
    expect(changes).toBe(1)
    for (const id of ids.slice(0, 4)) sockets.close(CHANNEL, { id })
    expect(open(CHANNEL)).toBeTruthy()
    expect(sockets.refusal(CHANNEL)).toBeNull()
    expect(changes).toBe(2)
    expect(created.filter((ws) => ws.readyState === 1)).toHaveLength(11)
    expect(again).toHaveLength(4)

    // A plugin without connections keeps the fixed guard.
    for (let i = 0; i < 4; i++) open(OTHER)
    expect(() => open(OTHER)).toThrow('4')
    expect(sockets.refusal(OTHER)).toContain('4')
    sockets.closeAll(OTHER)
    expect(sockets.refusal(OTHER)).toBeNull()

    connections = 0
    expect(() => open(CHANNEL)).toThrow('4')
  })
})
