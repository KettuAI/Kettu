import { describe, expect, it } from 'vitest'
import { AgentManager } from '../agents'
import { ConfigWatch, type ConfigWatchHost } from './config-watch'
import type { Slot } from './slot'

describe('ConfigWatch pending flush re-entrancy (#14204)', () => {
  it.each(['codex', 'proxy'] as const)('prevents %s recursion', async (kind) => {
    let [live, calls] = [1, 0]
    const run = (w: ConfigWatch, s: Slot) =>
      kind === 'codex' ? w.scheduleCodexPendingFlush(s) : w.scheduleProxyPendingFlush(s)
    const flushOf = (s: Slot) => (kind === 'codex' ? s.codexIdleFlush : s.proxyIdleFlush)
    const slot = {
      id: 'codex',
      def: { id: 'codex' },
      codexRestartPending: kind === 'codex',
      proxyRestartPending: kind === 'proxy',
    } as unknown as Slot
    const hooks = {
      liveSessions: () => live,
      busySessions: () => 0,
      accountChanged: async () => {
        if (++calls < 3) run(watch, slot)
        live = 0
      },
      optionsKnown: () => false,
    }
    const host = {
      deps: { reportsDir: '/tmp' },
      stopped: () => false,
      isDisabled: () => false,
      hooks: () => hooks,
      readOptions: async () => {},
    } as unknown as ConfigWatchHost
    const watch = new ConfigWatch(host)
    run(watch, slot)
    const pending = flushOf(slot)
    expect(pending).not.toBeNull()
    await pending
    expect(calls).toBe(1)
    expect(flushOf(slot)).toBeNull()
  })
  it.each(['o', 'c', 'e', 'u', 'r'] as const)('%s', async (k) => {
    const f = k === 'o' ? 'openCode' : k === 'u' ? 'unhealthy' : 'claude'
    let [live, busy, stops, warns, calls] = [+(k === 'o'), +(k !== 'o'), 0, 0, 0]
    const [no, yes, log] = [() => false, () => true, () => warns++]
    const hooks = { liveSessions: () => live, busySessions: () => busy, optionsKnown: no }
    const deps = { reportsDir: '/tmp', diagnostics: { log, event: no } }
    const s = { id: k, name: k, runtime: {}, [`${f}RestartPending`]: true } as unknown as Slot
    const stopProcess = async () => (++stops && k === 'e' ? Promise.reject(new Error('x')) : void 0)
    const readOptions = async () => void (k === 'r' && (s.claudeRefreshPending = true))
    const sc = () => ++calls < 3 && (s.claudeRefreshPending ? go() : (s.idleTimer = {} as never))
    const h = { deps, stopped: no, has: yes, isDisabled: no, hooks: () => hooks, stopProcess }
    const w = new ConfigWatch({ ...h, readOptions, sessionsChanged: sc } as never)
    const m = { stopped: false, hooks, deps, stopProcess }
    const [o, c] = [() => w.scheduleOpenCodePendingFlush(s), () => w.scheduleClaudePendingFlush(s)]
    const u = () => AgentManager.prototype['scheduleUnhealthyPendingFlush'].call(m, s)
    const go = { o, c, e: c, u, r: c }[k]
    go()
    await s[`${f}IdleFlush`]
    live = busy = 0
    go()
    await s[`${f}IdleFlush`]
    const got = [s[`${f}IdleFlush`], stops, warns, calls, s[`${f}RestartPending`]]
    expect(got).toEqual([null, 1, +(k === 'e'), +(k === 'c'), k === 'e' || k === 'o'])
  })
})
