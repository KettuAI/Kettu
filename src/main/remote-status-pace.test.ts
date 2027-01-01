import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DeviceSessionReport } from '@shared/remote/sessions'
import { STATUS_LIVE_MS, type RemoteStatus } from '@shared/remote/status'
import { RemoteStatusPace } from './remote-status-pace'

const MINUTE = 60_000

const session: DeviceSessionReport = {
  device: 'phone',
  via: 'main-relay',
  relay: 'https://relay.example.com',
  rtt: 40,
  since: 1,
  bytesIn: 100,
  bytesOut: 100,
}

function status(change: Partial<DeviceSessionReport> = {}, rtt: number | null = 20): RemoteStatus {
  return {
    state: 'on',
    hostName: 'Studio',
    systemName: 'Studio',
    devices: [],
    online: ['phone'],
    sessions: [{ ...session, ...change }],
    plainTextKey: false,
    direct: { state: 'off' },
    relay: {
      state: 'on',
      relays: [
        { id: 'main', url: 'wss://relay.example.com', connection: { state: 'connected' }, rtt },
      ],
    },
  }
}

describe('RemoteStatusPace', () => {
  let sent: { status: RemoteStatus; reader: string | null }[]
  let pace: RemoteStatusPace

  /** Who was told how many bytes since the last look. */
  const told = (): [string | null, number | undefined][] =>
    sent.splice(0).map(({ status, reader }) => [reader, status.sessions?.[0]?.bytesOut])

  beforeEach(() => {
    vi.useFakeTimers()
    sent = []
    pace = new RemoteStatusPace(({ status }, reader) => sent.push({ status, reader }))
    pace.changed(status())
    expect(told()).toEqual([[null, 100]])
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('sends new round trips and byte counters alone once a minute, the newest', () => {
    for (let n = 1; n <= 19; n++) {
      vi.advanceTimersByTime(3_000)
      expect(pace.changed(status({ rtt: 40 + (n % 3), bytesOut: 100 + n }, 20 + (n % 2)))).toBe(
        false,
      )
    }
    expect(told()).toEqual([])
    vi.advanceTimersByTime(3_000)
    expect(told()).toEqual([[null, 119]])

    // The next minute starts with it, and one in which nothing changed sends nothing.
    pace.changed(status({ bytesOut: 200 }))
    vi.advanceTimersByTime(MINUTE - 1)
    expect(told()).toEqual([])
    vi.advanceTimersByTime(1)
    expect(told()).toEqual([[null, 200]])
    vi.advanceTimersByTime(10 * MINUTE)
    pace.changed(status({ bytesOut: 200 }))
    expect(told()).toEqual([])
    pace.changed(status({ bytesOut: 201 }))
    expect(told()).toEqual([[null, 201]])
  })

  it('sends any other change at once, with the numbers it comes with', () => {
    const changes: RemoteStatus[] = [
      status({ bytesOut: 1, via: 'direct', relay: undefined }),
      status({ bytesOut: 2, standby: { via: 'main-relay' } }),
      status({ bytesOut: 3, rtt: null }),
      status({ bytesOut: 4 }),
      status({ bytesOut: 5 }, null),
      { ...status({ bytesOut: 6 }), hostName: 'Desk' },
      { ...status(), online: [], sessions: [] },
      status({ bytesOut: 8, since: 2 }),
    ]
    for (const change of changes) {
      expect(pace.changed(change)).toBe(true)
      expect(sent.splice(0)).toEqual([{ status: change, reader: null }])
    }
    // What was held back before one of them is not sent after it.
    pace.changed(status({ bytesOut: 9, since: 2 }))
    pace.changed({ ...status({ bytesOut: 10, since: 2 }), hostName: 'Desk' })
    expect(told()).toEqual([[null, 10]])
    vi.advanceTimersByTime(MINUTE)
    expect(told()).toEqual([])
  })

  it('repeats a report of remote access that does not run', () => {
    const failed: RemoteStatus = { ...status(), state: 'failed', online: [], sessions: [] }
    for (let n = 0; n < 2; n++) {
      pace.changed(failed)
      expect(sent.splice(0)).toEqual([{ status: failed, reader: null }])
    }
  })

  it('sends them at once to who reads them, until the time after the last read is over', () => {
    pace.changed(status({ bytesOut: 101 }))
    pace.read('desk')
    expect(told()).toEqual([['desk', 101]])
    pace.changed(status({ bytesOut: 102 }))
    expect(told()).toEqual([['desk', 102]])

    vi.advanceTimersByTime(STATUS_LIVE_MS - 1)
    pace.read('desk')
    expect(told()).toEqual([])
    vi.advanceTimersByTime(STATUS_LIVE_MS - 1)
    pace.changed(status({ bytesOut: 103 }))
    expect(told()).toEqual([['desk', 103]])
    vi.advanceTimersByTime(1)
    pace.changed(status({ bytesOut: 104 }))
    expect(told()).toEqual([])
    vi.advanceTimersByTime(1)
    expect(told()).toEqual([[null, 104]])
  })

  it('sends them to everyone while everyone reads them', () => {
    pace.changed(status({ bytesOut: 101 }))
    pace.read(null)
    pace.changed(status({ bytesOut: 102 }))
    expect(told()).toEqual([
      [null, 101],
      [null, 102],
    ])
    vi.advanceTimersByTime(STATUS_LIVE_MS)
    pace.changed(status({ bytesOut: 103 }))
    expect(told()).toEqual([])
  })

  it('paces moving P2P RTT comparison and Data Lane byte counters without hiding state changes', () => {
    const base: Partial<DeviceSessionReport> = {
      bytesOut: 110,
      dataBytesIn: 500,
      dataBytesOut: 800,
      p2p: { state: 'slower_than_relay', p2pRtt: 120, relayRtt: 18 },
      dataLane: {
        via: 'own-relay',
        relay: 'https://relay.example.com',
        streams: 1,
        bytesIn: 500,
        bytesOut: 800,
      },
    }
    expect(pace.changed(status(base))).toBe(true)
    expect(told()).toEqual([[null, 110]])

    for (let n = 1; n <= 5; n++) {
      vi.advanceTimersByTime(5_000)
      expect(
        pace.changed(
          status({
            ...base,
            bytesOut: 110 + n,
            dataBytesIn: 500 + n * 10,
            dataBytesOut: 800 + n * 20,
            p2p: { state: 'slower_than_relay', p2pRtt: 120 + n, relayRtt: 18 + (n % 2) },
            dataLane: {
              via: 'own-relay',
              relay: 'https://relay.example.com',
              streams: 1,
              bytesIn: 500 + n * 10,
              bytesOut: 800 + n * 20,
            },
          }),
        ),
      ).toBe(false)
    }
    expect(told()).toEqual([])

    // Changing P2P state or Data Lane stream count goes out immediately.
    expect(
      pace.changed(
        status({
          ...base,
          bytesOut: 200,
          p2p: { state: 'connected' },
        }),
      ),
    ).toBe(true)
    expect(told()).toEqual([[null, 200]])
  })
})
