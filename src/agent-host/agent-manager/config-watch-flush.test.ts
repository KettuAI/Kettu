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

  it.each(['opencode', 'claude', 'claude-err', 'unhealthy'] as const)('resets %s', async (k) => {
    let calls = 0
    const isClaude = k.startsWith('claude')
    const hooks = {
      liveSessions: () => (k === 'opencode' ? 1 : 0),
      busySessions: () => (k === 'claude' || k === 'unhealthy' ? 1 : 0),
    }
    const slot = {
      id: k,
      runtime: isClaude ? {} : null,
      openCodeRestartPending: k === 'opencode',
      claudeRestartPending: k === 'claude',
      claudeRefreshPending: k === 'claude-err',
      unhealthyRestartPending: k === 'unhealthy',
    } as unknown as Slot
    const watch = new ConfigWatch({
      deps: { reportsDir: '/tmp' },
      stopped: () => false,
      hooks: () => hooks,
      stopProcess: async () => Promise.reject(new Error('stop')),
      sessionsChanged: () => (++calls < 3 ? watch.scheduleClaudePendingFlush(slot) : undefined),
    } as unknown as ConfigWatchHost)
    const mgr = { stopped: false, hooks } as unknown as AgentManager
    if (k === 'opencode') watch.scheduleOpenCodePendingFlush(slot)
    else if (isClaude) watch.scheduleClaudePendingFlush(slot)
    else AgentManager.prototype['scheduleUnhealthyPendingFlush'].call(mgr, slot)
    const field = (k === 'opencode' ? 'openCode' : isClaude ? 'claude' : k) + 'IdleFlush'
    const pending = slot[field as 'claudeIdleFlush']
    expect(pending).toBeInstanceOf(Promise)
    await pending?.catch(() => {})
    expect([slot[field as 'claudeIdleFlush'], calls]).toEqual([null, 0])
  })
})
