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

  it.each(['o', 'c', 'e', 'q', 'u'] as const)('%s', async (k) => {
    const f = k === 'o' ? 'openCode' : k === 'u' ? 'unhealthy' : 'claude'
    const [isC, isQ, no] = [f === 'claude', k === 'q', () => false]
    let [calls, stops] = [0, 0]
    const h = { liveSessions: () => +(k === 'o'), busySessions: () => +(k === 'c' || k === 'u') }
    const hooks = { ...h, optionsKnown: () => isQ }
    const flag = k === 'e' || isQ ? 'claudeRefreshPending' : `${f}RestartPending`
    const slot = { id: k, runtime: isC ? {} : null, [flag]: true } as unknown as Slot
    const w = new ConfigWatch({
      deps: { reportsDir: '/tmp' },
      stopped: no,
      has: () => true,
      isDisabled: no,
      hooks: () => hooks,
      readOptions: async () => void (slot.claudeRefreshPending = true),
      stopProcess: async () => (++stops && k === 'e' ? Promise.reject(new Error('x')) : void 0),
      sessionsChanged: () => ++calls < 3 && !isQ && w.scheduleClaudePendingFlush(slot),
    } as unknown as ConfigWatchHost)
    if (f === 'openCode') w.scheduleOpenCodePendingFlush(slot)
    else if (isC) w.scheduleClaudePendingFlush(slot)
    else
      AgentManager.prototype['scheduleUnhealthyPendingFlush'].call({ stopped: false, hooks }, slot)
    await expect(slot[`${f}IdleFlush`]).resolves.toBeUndefined()
    expect([slot[`${f}IdleFlush`], stops, calls]).toEqual([null, +(isC && k !== 'c'), +isQ])
  })
})
