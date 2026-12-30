import { describe, expect, it, vi } from 'vitest'
import { ConfigWatch, type ConfigWatchHost } from './config-watch'
import type { Slot } from './slot'

describe('ConfigWatch pending flush re-entrancy (#14204)', () => {
  it.each(['codex', 'proxy'] as const)('prevents %s recursion', async (kind) => {
    let [live, calls] = [1, 0]
    const run = (w: ConfigWatch, s: Slot) =>
      kind === 'codex' ? w.scheduleCodexPendingFlush(s) : w.scheduleProxyPendingFlush(s)
    const flushOf = (s: Slot) => (kind === 'codex' ? s.codexIdleFlush : s.proxyIdleFlush)
    const accountChanged = vi.fn(async () => {
      if (++calls < 3) run(watch, slot)
      live = 0
    })
    const slot = {
      id: 'codex',
      def: { id: 'codex' },
      codexRestartPending: kind === 'codex',
      proxyRestartPending: kind === 'proxy',
      signIn: 'signed-in',
    } as unknown as Slot
    const hooks = {
      liveSessions: () => live,
      busySessions: () => 0,
      accountChanged,
      optionsKnown: () => false,
    }
    const host = {
      deps: { reportsDir: '/tmp' },
      stopped: () => false,
      isDisabled: () => false,
      hooks: () => hooks,
      readOptions: vi.fn(async () => {}),
    } as unknown as ConfigWatchHost
    const watch = new ConfigWatch(host)
    run(watch, slot)
    const pending = flushOf(slot)
    expect(pending).not.toBeNull()
    await pending
    expect(calls).toBe(1)
    expect(flushOf(slot)).toBeNull()
  })
})
