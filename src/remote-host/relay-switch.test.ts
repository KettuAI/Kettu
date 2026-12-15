import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RelayKey } from '@shared/remote/relay'
import { RELAY_HOST_TIMINGS, RelayHost } from '@shared/remote/relay-host'
import { RelaySwitch } from './relay-switch'

/** A socket that never opens. */
function quietSocket(): WebSocket & { close: ReturnType<typeof vi.fn> } {
  return {
    readyState: 0,
    OPEN: 1,
    addEventListener() {},
    removeEventListener() {},
    close: vi.fn(),
    send() {},
  } as unknown as WebSocket & { close: ReturnType<typeof vi.fn> }
}

function relay() {
  const fetchInfo = vi.fn(async (): Promise<unknown> => null)
  const sockets: (WebSocket & { close: ReturnType<typeof vi.fn> })[] = []
  const openSocket = vi.fn(() => {
    const socket = quietSocket()
    sockets.push(socket)
    return socket
  })
  const make = vi.fn(
    () =>
      new RelayHost({
        main: 'https://relay.kettu.sh',
        id: 'host-1',
        key: {} as RelayKey,
        openSocket,
        fetchInfo,
        accepted: () => {},
        changed: () => {},
        log: () => {},
      }),
  )
  const relaySwitch = new RelaySwitch(make)
  return { relaySwitch, make, fetchInfo, openSocket, sockets }
}

describe('the host’s relay switch', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('reads no region list and opens no socket while the relay is off', async () => {
    const { relaySwitch, fetchInfo, openSocket } = relay()
    relaySwitch.set(false, 'access-token')
    await vi.advanceTimersByTimeAsync(RELAY_HOST_TIMINGS.regionsMs * 2)

    expect(relaySwitch.current).toBeNull()
    expect(fetchInfo).not.toHaveBeenCalled()
    expect(openSocket).not.toHaveBeenCalled()
  })

  it('stops reading and signing in once the relay turns off, and starts again when on', async () => {
    const { relaySwitch, fetchInfo, openSocket } = relay()
    relaySwitch.set(true, 'access-token')
    await vi.advanceTimersByTimeAsync(0)
    expect(fetchInfo).toHaveBeenCalledTimes(1)
    expect(openSocket).toHaveBeenCalledTimes(1)

    relaySwitch.set(false, 'access-token')
    await vi.advanceTimersByTimeAsync(RELAY_HOST_TIMINGS.regionsMs * 2)
    expect(relaySwitch.current).toBeNull()
    expect(fetchInfo).toHaveBeenCalledTimes(1)
    expect(openSocket).toHaveBeenCalledTimes(1)

    relaySwitch.set(true, null)
    await vi.advanceTimersByTimeAsync(0)
    expect(relaySwitch.current).not.toBeNull()
    expect(fetchInfo).toHaveBeenCalledTimes(2)
    // Without a token no relay is signed in to.
    expect(openSocket).toHaveBeenCalledTimes(1)
    relaySwitch.stop()
  })

  it('propagates token updates to an existing relay instance instead of dropping them', async () => {
    const { relaySwitch, make, fetchInfo, openSocket, sockets } = relay()

    // Start enabled without a token: relay instance exists, but no control socket is opened yet.
    relaySwitch.set(true, null)
    await vi.advanceTimersByTimeAsync(0)
    const instance = relaySwitch.current
    expect(instance).not.toBeNull()
    expect(instance!.token).toBeNull()
    expect(make).toHaveBeenCalledTimes(1)
    expect(fetchInfo).toHaveBeenCalledTimes(1)
    expect(openSocket).not.toHaveBeenCalled()

    // Delivering the initial token via set(true, token) must reach the existing RelayHost.
    relaySwitch.set(true, 'initial-token')
    await vi.advanceTimersByTimeAsync(0)
    expect(relaySwitch.current).toBe(instance)
    expect(instance!.token).toBe('initial-token')
    expect(make).toHaveBeenCalledTimes(1)
    expect(fetchInfo).toHaveBeenCalledTimes(1)
    expect(openSocket).toHaveBeenCalledTimes(1)

    // Subsequent token refreshes update the existing instance in place.
    relaySwitch.set(true, 'refreshed-token')
    expect(relaySwitch.current).toBe(instance)
    expect(instance!.token).toBe('refreshed-token')

    // Clearing the token while enabled pauses the relay and closes its open control socket.
    relaySwitch.set(true, null)
    expect(relaySwitch.current).toBe(instance)
    expect(instance!.token).toBeNull()
    expect(sockets[0]!.close).toHaveBeenCalledTimes(1)

    // Supplying a fresh token resumes signing in on the same instance.
    relaySwitch.set(true, 'recovered-token')
    await vi.advanceTimersByTimeAsync(0)
    expect(relaySwitch.current).toBe(instance)
    expect(instance!.token).toBe('recovered-token')
    expect(openSocket).toHaveBeenCalledTimes(2)
    relaySwitch.stop()
  })
})
