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

  it.each(['opencode', 'claude', 'claude-err', 'claude-q', 'unhealthy'] as const)('%s', async (k) => {
    const [isC, isQ] = [k.startsWith('claude'), k === 'claude-q']
    let [calls, stops] = [0, 0]
    const hooks = {
      liveSessions: () => (k === 'opencode' ? 1 : 0),
      busySessions: () => (k === 'claude' || k === 'unhealthy' ? 1 : 0), optionsKnown: () => isQ,
    }
    const slot = {
      id: k, runtime: isC ? {} : null, openCodeRestartPending: k === 'opencode',
      claudeRestartPending: k === 'claude', claudeRefreshPending: isC && k !== 'claude',
      unhealthyRestartPending: k === 'unhealthy',
    } as unknown as Slot
    const watch = new ConfigWatch({
      deps: { reportsDir: '/tmp' }, stopped: () => false, has: () => true, isDisabled: () => false,
      hooks: () => hooks, readOptions: async () => void (slot.claudeRefreshPending = true),
      stopProcess: async () => { stops++; if (k === 'claude-err') throw new Error('stop') },
      sessionsChanged: () => { if (++calls < 3 && !isQ) watch.scheduleClaudePendingFlush(slot) },
    } as unknown as ConfigWatchHost)
    if (k === 'opencode') watch.scheduleOpenCodePendingFlush(slot)
    else if (isC) watch.scheduleClaudePendingFlush(slot)
    else AgentManager.prototype['scheduleUnhealthyPendingFlush'].call({ stopped: false, hooks }, slot)
    const f = ((k === 'opencode' ? 'openCode' : isC ? 'claude' : k) + 'IdleFlush') as 'claudeIdleFlush'
    await expect(slot[f]).resolves.toBeUndefined()
    expect([slot[f], stops, calls]).toEqual([null, isC && k !== 'claude' ? 1 : 0, isQ ? 1 : 0])
  })
})
