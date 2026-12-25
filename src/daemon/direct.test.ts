import { describe, expect, it } from 'vitest'
import type { DirectStatus } from '@shared/host-control'
import { ControlError, type DaemonStatus, type DirectReport } from './control'
import { directReport, showDirect } from './direct'
import type { HostState } from './forked-host'

const LISTENING: DirectStatus = { state: 'listening', port: 4567, addresses: [] }
const report = (status: DirectStatus | null): DirectReport => ({ port: 4567, own: [], status })

type Moment = { direct: DirectStatus | null | 'starting'; agent?: HostState; remote?: HostState }

/** Runs `kettu direct` against a daemon that goes through `moments`, one per wait, on fake time. */
async function run(moments: Moment[]) {
  let at = 0
  let now = 0
  const moment = (): Moment => moments[Math.min(at, moments.length - 1)]!
  const host = (state: HostState) => ({ state, pid: null, restarts: 0 })
  const client = {
    call: async (method: string) => {
      const { direct, agent = 'ready', remote = 'ready' } = moment()
      if (method === 'direct.get') {
        if (direct === 'starting') throw new ControlError('unavailable', 'The daemon is starting')
        return report(direct)
      }
      const hosts = { agent: host(agent), terminal: host('idle'), remote: host(remote) }
      return { hosts } as DaemonStatus
    },
  }
  let printed = ''
  const code = await showDirect(client as never, (text) => (printed += text), {
    now: () => now,
    wait: async (ms) => {
      now += ms
      at += 1
    },
  })
  return { code, printed, waited: now }
}

describe('kettu direct', () => {
  it('exits with 0 only while direct connections listen', async () => {
    const failed: DirectStatus = { state: 'failed', port: 4567, reason: 'port_in_use' }
    for (const [status, code] of [
      [LISTENING, 0],
      [failed, 1],
      [{ state: 'off' }, 1],
    ] as [DirectStatus, number][]) {
      expect(await run([{ direct: status }])).toEqual({
        code,
        printed: directReport(report(status)),
        waited: 0,
      })
    }
  })

  it('exits with 1 at once when remote access cannot start', async () => {
    for (const moment of [
      { agent: 'failed', remote: 'idle' },
      { remote: 'failed' },
      { remote: 'stopping' },
      { remote: 'stopped' },
    ] as Omit<Moment, 'direct'>[]) {
      expect(await run([{ direct: null, ...moment }])).toEqual({
        code: 1,
        printed: directReport(report(null)),
        waited: 0,
      })
    }
  })

  it('waits for remote access that is still starting', async () => {
    const result = await run([
      { direct: 'starting', agent: 'idle', remote: 'idle' },
      { direct: null, agent: 'starting', remote: 'idle' },
      { direct: null, agent: 'waiting', remote: 'idle' },
      { direct: null, remote: 'starting' },
      { direct: null, remote: 'ready' },
      { direct: LISTENING },
    ])
    expect(result.code).toBe(0)
    expect(result.printed).toBe(directReport(report(LISTENING)))
  })

  it('stops waiting after a while', async () => {
    const stuck = await run([{ direct: null, remote: 'starting' }])
    expect(stuck.code).toBe(1)
    expect(stuck.printed).toBe(directReport(report(null)))
    expect(stuck.waited).toBeGreaterThanOrEqual(3_000)
    expect(stuck.waited).toBeLessThanOrEqual(11_000)
    await expect(run([{ direct: 'starting' }])).rejects.toThrow('The daemon is starting')
  })

  it('explains when KETTU_DIRECT_LISTEN is invalid and prevents listening for this run', () => {
    const text = directReport({
      port: 4567,
      own: [],
      listen: [],
      listenEnvInvalid: true,
      status: { state: 'failed', port: 4567, reason: 'address_missing' },
    })
    expect(text).toContain('KETTU_DIRECT_LISTEN')
    expect(text).toMatch(/invalid/i)
    expect(text).toMatch(/do not listen/i)
    expect(text).toContain('kettu direct listen')
  })
})
