import { describe, expect, it, vi } from 'vitest'
import type { AgentStatus, HostEvent } from '@shared/agent-host'
import type { PortConnectionState } from '@shared/port-rpc'
import type { TrayPanelApi } from '@shared/tray'
import { createTrayStore, trayController } from './store'

type Listener = (value: never) => void

const MINUTE = 60_000
const NOW = 100 * 60 * MINUTE

function agent(id: string, readAt: number | null): AgentStatus {
  return {
    id,
    name: id,
    harnessId: 'codex',
    harnessName: 'Codex',
    registered: true,
    hidden: false,
    state: 'ready',
    capabilities: { reports: true },
    account: { kind: 'account', label: 'ChatGPT Plus', email: `${id}@example.com` },
    limits:
      readAt === null
        ? []
        : [
            {
              window: 'five_hour',
              label: '5-hour',
              usedPercent: 40,
              resetsAt: NOW + 60 * MINUTE,
              state: 'ok',
              observedAt: readAt,
            },
          ],
  } as unknown as AgentStatus
}

/** A panel API whose subscriptions are counted and whose reads answer when told to. */
function fakeApi(agents: AgentStatus[]) {
  const listeners = new Map<string, Set<Listener>>()
  const subscribe =
    (name: string) =>
    (listener: Listener): (() => void) => {
      const set = listeners.get(name) ?? new Set()
      set.add(listener)
      listeners.set(name, set)
      return () => set.delete(listener)
    }
  const emit = (name: string, value: unknown) => {
    for (const listener of listeners.get(name) ?? []) listener(value as never)
  }
  const pending: (() => void)[] = []
  const later = <T>(value: T): Promise<T> =>
    new Promise((resolve) => pending.push(() => resolve(value)))
  const request = vi.fn((method: string) => {
    if (method === 'agents.list') return later(agents)
    if (method === 'routines.list') return later({ routines: [], problem: null })
    return Promise.resolve(null)
  })
  const limitsDue = vi.fn(async (keys: string[]) => keys)
  const api = {
    settings: { get: () => later({ id: 'settings' }), onChanged: subscribe('settings') },
    themes: { get: () => later(null), onChanged: subscribe('themes') },
    remote: { status: () => later({ state: 'off' }), onChanged: subscribe('remote') },
    island: { status: () => later({ state: 'off' }), onChanged: subscribe('island') },
    agents: {
      request,
      onEvent: subscribe('event'),
      onConnection: subscribe('connection'),
      restart: vi.fn(async () => {}),
    },
    tray: {
      hostAgents: () => later([]),
      onHostAgentsChanged: subscribe('hostAgents'),
      limitsDue,
      toggle: vi.fn(async () => {}),
      saveWidgets: vi.fn(async () => {}),
    },
  } as unknown as TrayPanelApi
  const subscribed = () => [...listeners.values()].reduce((n, set) => n + set.size, 0)
  const answer = async () => {
    while (pending.length > 0) pending.shift()!()
    for (let i = 0; i < 10; i++) await Promise.resolve()
  }
  return { api, emit, subscribed, answer, request, limitsDue }
}

describe('trayController', () => {
  it('follows what it draws only while open', async () => {
    const fake = fakeApi([agent('a', NOW)])
    const store = createTrayStore()
    const panel = trayController(fake.api, store, () => NOW)
    panel.open()
    expect(fake.subscribed()).toBe(7)
    await fake.answer()
    expect(store.getState().agents.map((a) => a.id)).toEqual(['a'])

    panel.close()
    expect(fake.subscribed()).toBe(0)
    expect(store.getState().shown).toBe(false)
    // The last content stays for the next opening to draw at once.
    expect(store.getState().agents.map((a) => a.id)).toEqual(['a'])
  })

  it('drops what a read answers after the panel hid', async () => {
    const fake = fakeApi([agent('a', NOW)])
    const store = createTrayStore()
    const panel = trayController(fake.api, store, () => NOW)
    panel.open()
    panel.close()
    await fake.answer()
    expect(store.getState().agents).toEqual([])
    expect(store.getState().settings).toBeNull()
    expect(fake.limitsDue).not.toHaveBeenCalled()
  })

  it('keeps a change that came while a read was under way', async () => {
    const fake = fakeApi([agent('a', NOW)])
    const store = createTrayStore()
    const panel = trayController(fake.api, store, () => NOW)
    panel.open()
    fake.emit('settings', { id: 'newer' })
    const status = agent('b', NOW)
    fake.emit('event', { type: 'agent.status', status } satisfies HostEvent)
    await fake.answer()
    expect(store.getState().settings).toEqual({ id: 'newer' })
    expect(
      store
        .getState()
        .agents.map((a) => a.id)
        .sort(),
    ).toEqual(['a', 'b'])
  })

  it('reads every opening again, and the host again once it is back from a restart', async () => {
    const fake = fakeApi([agent('a', NOW)])
    const store = createTrayStore()
    const panel = trayController(fake.api, store, () => NOW)
    panel.open()
    fake.emit('connection', 'connected' satisfies PortConnectionState)
    await fake.answer()
    expect(fake.request).toHaveBeenCalledTimes(2)

    fake.emit('connection', 'reconnecting' satisfies PortConnectionState)
    fake.emit('connection', 'connected' satisfies PortConnectionState)
    await fake.answer()
    expect(fake.request).toHaveBeenCalledTimes(4)

    panel.close()
    panel.open()
    await fake.answer()
    expect(fake.request).toHaveBeenCalledTimes(6)
  })

  it('reads again only the accounts main lets it, once they are old', async () => {
    const fake = fakeApi([agent('fresh', NOW - 2 * MINUTE), agent('old', NOW - 6 * MINUTE)])
    fake.limitsDue.mockImplementation(async (keys: string[]) => keys.slice(0, 1))
    const store = createTrayStore()
    const panel = trayController(fake.api, store, () => NOW)
    panel.open()
    await fake.answer()
    expect(fake.limitsDue).toHaveBeenCalledTimes(1)
    const [keys] = fake.limitsDue.mock.calls[0]!
    expect(keys).toHaveLength(1)
    expect(keys[0]).toContain('old@example.com')
    expect(fake.request).toHaveBeenCalledWith('agents.refreshLimits', { agentId: 'old' })
    expect(fake.request).not.toHaveBeenCalledWith('agents.refreshLimits', { agentId: 'fresh' })
  })

  it('optimistically updates trayWidgets and triggers usage reads when usage widget is added', async () => {
    const fake = fakeApi([agent('a', NOW)])
    const store = createTrayStore()
    const panel = trayController(fake.api, store, () => NOW)
    panel.open()
    fake.emit('settings', {
      appearance: { trayWidgets: [{ kind: 'new-session', size: '4x1' }] },
      usage: { fromComputer: true },
    })
    await fake.answer()
    expect(fake.request).not.toHaveBeenCalledWith('usage.summary', expect.anything())

    panel.saveWidgets([
      { kind: 'new-session', size: '4x1' },
      { kind: 'usage', size: '4x2' },
    ])
    expect(store.getState().settings?.appearance.trayWidgets).toEqual([
      { kind: 'new-session', size: '4x1' },
      { kind: 'usage', size: '4x2' },
    ])
    expect(fake.api.tray.saveWidgets).toHaveBeenCalledWith([
      { kind: 'new-session', size: '4x1' },
      { kind: 'usage', size: '4x2' },
    ])
    expect(fake.request).toHaveBeenCalledWith('usage.summary', expect.anything())
  })
})
