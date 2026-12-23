import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeRelays } from './fake-relay'
import { encodeRelayBytes, importRelayKey, newRelaySeed, relayHostId } from './relay'
import { parseRelayStatuses, RelayHost } from './relay-host'

const MAIN = 'https://relay.test'
const log = (): void => {}
const cleanups: (() => void)[] = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
  vi.useRealTimers()
})

describe('RelayHost auth refusal and resume recovery', () => {
  it('reports unauthorized (4401) and reconnects immediately when a fresh token is supplied', async () => {
    const relays = new FakeRelays()
    const key = await importRelayKey(await newRelaySeed())
    const id = await relayHostId(key.publicKey)
    const unauthorized: Array<{ region: string; token: string }> = []

    const host = new RelayHost({
      main: MAIN,
      id,
      key,
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: () => {},
      changed: () => {},
      unauthorized: (region, token) => unauthorized.push({ region: region.id, token }),
      log,
      timings: { refusedMs: 60_000 },
    })
    cleanups.push(() => host.stop())

    host.start()
    host.setToken('stale-token')

    await expect.poll(() => unauthorized).toEqual([{ region: 'main', token: 'stale-token' }])
    expect(host.status[0]?.connection).toEqual({ state: 'refused', error: 'unauthorized' })

    // Supplying a freshly minted token reconnects immediately instead of waiting refusedMs (60s).
    relays.accounts.set('fresh-token', 'account-1')
    host.setToken('fresh-token')

    await expect.poll(() => host.status[0]?.connection.state).toBe('connected')
    expect(relays.relay(MAIN).hosts.has(id)).toBe(true)
  })

  it('immediately retries without reporting unauthorized when a newer token arrived while 4401 was in flight', async () => {
    const relays = new FakeRelays()
    relays.accounts.set('fresh-token', 'account-1')
    const key = await importRelayKey(await newRelaySeed())
    const id = await relayHostId(key.publicKey)
    const unauthorized: string[] = []

    let interceptedFirst = false
    const openSocket = (url: string, pin?: string): WebSocket => {
      const socket = relays.openSocket(url, pin)
      if (!interceptedFirst) {
        interceptedFirst = true
        const origSend = socket.send.bind(socket)
        socket.send = (data: Parameters<WebSocket['send']>[0]): void => {
          // Simulate a fresh token arriving right after sign-in went out with stale-token,
          // before the relay's 4401 close reaches the client.
          host.setToken('fresh-token')
          origSend(data)
        }
      }
      return socket
    }

    const connected: boolean[] = []
    const host = new RelayHost({
      main: MAIN,
      id,
      key,
      openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: () => {},
      changed: () => {},
      connected: (_region, ok) => connected.push(ok),
      unauthorized: (_region, token) => unauthorized.push(token),
      log,
      timings: { refusedMs: 60_000 },
    })
    cleanups.push(() => host.stop())

    host.start()
    host.setToken('stale-token')

    await expect.poll(() => host.status[0]?.connection.state).toBe('connected')
    expect(unauthorized).toEqual([])
    expect(connected).toEqual([true])
  })

  it('counts consecutive backoff or refusal retries at most once per outage episode per local day', async () => {
    const relays = new FakeRelays()
    const key = await importRelayKey(await newRelaySeed())
    const id = await relayHostId(key.publicKey)
    let clock = new Date(2026, 11, 9, 10, 0).getTime()
    let attempts = 0
    const connected: boolean[] = []
    const failedCalls: string[] = []

    const host = new RelayHost({
      main: MAIN,
      id,
      key,
      openSocket: (url, pin) => {
        attempts++
        return relays.openSocket(url, pin)
      },
      fetchInfo: relays.fetchInfo,
      accepted: () => {},
      changed: () => {},
      connected: (_region, ok) => connected.push(ok),
      failed: (region) => failedCalls.push(region.id),
      log,
      now: () => clock,
      timings: { retryMs: 10, maxRetryMs: 10, refusedMs: 10 },
    })
    cleanups.push(() => host.stop())

    // Repeated 4401 refusals on the same day only record one failure.
    host.start()
    host.setToken('bad-token')
    await expect.poll(() => attempts).toBeGreaterThanOrEqual(4)
    expect(connected).toEqual([false])

    // If the outage spans into the next local day, it records one failure for that new day.
    const beforeNextDay = attempts
    clock += 24 * 60 * 60_000
    await expect.poll(() => attempts).toBeGreaterThanOrEqual(beforeNextDay + 3)
    expect(connected).toEqual([false, false])

    // Once sign-in succeeds, the episode resets so a later failure is counted again.
    relays.accounts.set('good-token', 'account-1')
    host.setToken('good-token')
    await expect.poll(() => host.status[0]?.connection.state).toBe('connected')
    expect(connected).toEqual([false, false, true])

    // Revoke token and drop the active socket: the next failed episode counts once even across retries.
    relays.accounts.delete('good-token')
    relays.relay(MAIN).drop(id)
    const afterDrop = attempts
    await expect.poll(() => attempts).toBeGreaterThanOrEqual(afterDrop + 3)
    expect(connected).toEqual([false, false, true, false])
    expect(failedCalls).toEqual([])
  })

  it('probes half-open connected sockets on resume() and retries waiting sockets immediately', async () => {
    const relays = new FakeRelays()
    relays.accounts.set('token-1', 'account-1')
    const key = await importRelayKey(await newRelaySeed())
    const id = await relayHostId(key.publicKey)
    const relay = relays.relay(MAIN)

    const host = new RelayHost({
      main: MAIN,
      id,
      key,
      openSocket: relays.openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: () => {},
      changed: () => {},
      log,
      timings: { pingMs: 60_000, pongMs: 40, retryMs: 20, maxRetryMs: 60_000 },
    })
    cleanups.push(() => host.stop())

    host.start()
    host.setToken('token-1')
    await expect.poll(() => host.status[0]?.connection.state).toBe('connected')

    // Simulate a silent/half-open link after VM suspend: relay stops answering pings.
    relay.pongs = false
    host.resume()

    // Dropped within pongMs (40ms) rather than waiting pingMs (60s).
    await expect.poll(() => host.status[0]?.connection.state, { timeout: 10_000 }).toBe('retrying')

    // Restore relay and resume() while waiting in backoff: reconnects immediately.
    relay.pongs = true
    host.resume()
    await expect.poll(() => host.status[0]?.connection.state, { timeout: 10_000 }).toBe('connected')
  })

  it('discards implausible RTT samples after a wall-clock jump so status validation still passes', async () => {
    const relays = new FakeRelays()
    relays.accounts.set('token-1', 'account-1')
    const key = await importRelayKey(await newRelaySeed())
    const id = await relayHostId(key.publicKey)
    let clock = 1_000_000

    const openSocket = (url: string, pin?: string): WebSocket => {
      const socket = relays.openSocket(url, pin)
      const origSend = socket.send.bind(socket)
      socket.send = (data: Parameters<WebSocket['send']>[0]): void => {
        // Jump the wall clock +2h right after PING goes out, before the relay's pong is timed.
        if (data === 'ping') clock += 2 * 60 * 60_000
        origSend(data)
      }
      return socket
    }

    const host = new RelayHost({
      main: MAIN,
      id,
      key,
      openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: () => {},
      changed: () => {},
      log,
      now: () => clock,
    })
    cleanups.push(() => host.stop())

    host.start()
    host.setToken('token-1')
    await expect.poll(() => host.status[0]?.connection.state).toBe('connected')

    // Give the initial ping/pong microtask a chance to run.
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(host.status[0]?.rtt).toBeUndefined()
    expect(parseRelayStatuses(host.status)).not.toBeNull()
  })

  it('replaces stale rolling RTT median on measure() and resolves cleanly when disconnected', async () => {
    const relays = new FakeRelays()
    relays.accounts.set('token-1', 'account-1')
    const key = await importRelayKey(await newRelaySeed())
    const id = await relayHostId(key.publicKey)
    let clock = 1_000
    let simulatedPingMs = 800
    let legUpdates = 0

    const openSocket = (url: string, pin?: string): WebSocket => {
      const socket = relays.openSocket(url, pin)
      const origSend = socket.send.bind(socket)
      socket.send = (data: Parameters<WebSocket['send']>[0]): void => {
        if (data === 'ping') clock += simulatedPingMs
        origSend(data)
      }
      return socket
    }

    const host = new RelayHost({
      main: MAIN,
      id,
      key,
      openSocket,
      fetchInfo: relays.fetchInfo,
      accepted: () => {},
      changed: () => {},
      legsChanged: () => {
        legUpdates++
      },
      log,
      now: () => clock,
      timings: { pingMs: 60_000, pongMs: 100 },
    })
    cleanups.push(() => host.stop())

    // Disconnected measure() resolves immediately without blocking.
    await host.measure()

    host.start()
    host.setToken('token-1')
    await expect.poll(() => host.legs()[0]?.hostRtt).toBe(800)

    // Populate additional high-latency samples so a single regular ping would not move the median.
    host.resume()
    await expect.poll(() => legUpdates).toBeGreaterThanOrEqual(2)
    host.resume()
    await expect.poll(() => legUpdates).toBeGreaterThanOrEqual(3)
    expect(host.legs()[0]?.hostRtt).toBe(800)

    // After network recovery, measure() replaces the stale median with the freshly measured sample.
    simulatedPingMs = 154
    const updatesBefore = legUpdates
    await host.measure()
    expect(host.legs()[0]?.hostRtt).toBe(154)
    expect(host.status[0]?.rtt).toBe(154)
    expect(legUpdates).toBeGreaterThan(updatesBefore)

    // If the relay stops answering pings, measure() settles when the socket drops.
    relays.relay(MAIN).pongs = false
    await host.measure()
    expect(host.status[0]?.connection.state).toBe('retrying')
  })

  it('re-probes GET /v1 hosts capability and publishes profile after an own relay upgrades and reconnects', async () => {
    const relays = new FakeRelays()
    const ownRelay = relays.relay(MAIN)
    const accessKey = 'own-relay-secret-key'
    // Start as an older own relay that does not advertise the hosts discovery feature yet.
    ownRelay.useAccessKey(accessKey, false)
    const key = await importRelayKey(await newRelaySeed())
    const id = await relayHostId(key.publicKey)
    const profile = { key: encodeRelayBytes(key.publicKey), name: 'Mac Studio', platform: 'darwin' }
    let infoCalls = 0

    const host = new RelayHost({
      main: MAIN,
      own: { id: 'own', url: MAIN },
      id,
      key,
      openSocket: relays.openSocket,
      fetchInfo: async (url) => {
        infoCalls++
        return relays.fetchInfo(url)
      },
      accepted: () => {},
      profile: () => profile,
      changed: () => {},
      log,
      timings: { retryMs: 10, maxRetryMs: 20, pingMs: 60_000, pongMs: 30 },
    })
    cleanups.push(() => host.stop())

    host.start()
    host.setToken(accessKey)
    await expect.poll(() => host.status[0]?.connection.state).toBe('connected')
    await expect.poll(() => infoCalls).toBe(1)
    expect(ownRelay.hosts.get(id)?.profile).toBeNull()

    // 1. Relay upgrades with hosts discovery enabled and drops the socket (socket.close path).
    ownRelay.useAccessKey(accessKey, true)
    ownRelay.drop(id)
    await expect.poll(() => ownRelay.hosts.get(id)?.profile).toEqual(profile)
    expect(infoCalls).toBe(2)

    // 2. Relay temporarily disables hosts on restart, then re-enables before ping timeout (dropped() path).
    ownRelay.useAccessKey(accessKey, false)
    ownRelay.drop(id)
    await expect.poll(() => infoCalls).toBe(3)
    expect(ownRelay.hosts.get(id)?.profile).toBeNull()

    ownRelay.useAccessKey(accessKey, true)
    ownRelay.pongs = false
    ownRelay.mode = 'down'
    host.resume()
    await expect.poll(() => host.status[0]?.connection.state).toBe('retrying')
    ownRelay.mode = 'up'
    ownRelay.pongs = true
    host.resume()
    await expect.poll(() => ownRelay.hosts.get(id)?.profile).toEqual(profile)
    expect(infoCalls).toBe(4)

    // 3. Token cleared and restored (end() / pause() path) also clears cached listsHosts.
    ownRelay.useAccessKey(accessKey, false)
    host.setToken(null)
    host.setToken(accessKey)
    await expect.poll(() => infoCalls).toBe(5)
    expect(ownRelay.hosts.get(id)?.profile).toBeNull()

    ownRelay.useAccessKey(accessKey, true)
    host.setToken(null)
    host.setToken(accessKey)
    await expect.poll(() => ownRelay.hosts.get(id)?.profile).toEqual(profile)
    expect(infoCalls).toBe(6)
  })
})
