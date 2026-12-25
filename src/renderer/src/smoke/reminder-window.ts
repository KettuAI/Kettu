// A window for the reminder tests: the app's real start and view store over made-up hosts, so what
// counts as going to a session is the app's own. A file starts one, since a start sets up the page.

import { act, renderHook } from '@testing-library/react'
import { expect, vi } from 'vitest'
import type { HostEvent } from '@shared/agent-host'
import type { HostSessionChange } from '@shared/host-sessions'
import type { AppCommand } from '@shared/ipc'
import type { SessionReminder } from '@shared/session-reminders'
import { sessionKey } from '@shared/session-keys'
import { DEFAULT_SETTINGS } from '@shared/settings'

/** The other computer, which has the session `far`. */
export const STUDIO = 'studio'
const FAR_KEY = sessionKey(STUDIO, 'far')
const HERE = ['first', 'second', 'third']

type Page = Record<PropertyKey, unknown>
type Status = SessionReminder['status']

/** Starts the window; the last run left the session `first`, whose reminder is due, open. */
export async function startWindow(client: 'desktop' | 'web') {
  localStorage.setItem('view:v1', JSON.stringify({ lastSessionId: 'first' }))
  const page = window.kettu as unknown as Page
  const listeners = {
    event: [] as ((event: HostEvent) => void)[],
    change: [] as ((hostId: string, change: HostSessionChange) => void)[],
    command: [] as ((command: AppCommand) => void)[],
  }
  const listen =
    <T>(list: T[]) =>
    (listener: T) => {
      list.push(listener)
      return () => {}
    }
  const part = (name: string, own: Page): unknown =>
    new Proxy(own, {
      get: (known, key) => (key in known ? known[key] : (page[name] as Page)[key]),
    })
  const own: Page = {
    client,
    agents: part('agents', {
      request: (method: string, params: unknown) => answer(null, method, params),
      onEvent: listen(listeners.event),
    }),
    hosts: part('hosts', {
      status: () => Promise.resolve(structuredClone(hosts)),
      request: (hostId: string, method: string, params: unknown) => answer(hostId, method, params),
      onSession: listen(listeners.change),
    }),
    settings: part('settings', { get: () => Promise.resolve(structuredClone(DEFAULT_SETTINGS)) }),
    app: part('app', { onCommand: listen(listeners.command) }),
  }
  Object.defineProperty(window, 'kettu', {
    configurable: true,
    value: new Proxy(page, { get: (_, key) => (key in own ? own[key] : page[key]) }),
  })

  // What reads the page as it loads comes after it is set.
  const { seedStores } = await import('./fixtures')
  const { useHostsStore } = await import('@renderer/stores/hosts')
  const { useProjectsStore } = await import('@renderer/stores/projects')
  const { useRemindersStore } = await import('@renderer/stores/reminders')
  const { useSessionsStore } = await import('@renderer/stores/sessions')
  const view = await import('@renderer/stores/view')
  const { bootstrap, setWindowHidden } = await import('@renderer/app/bootstrap')
  const { useAppCommands } = await import('@renderer/app/commands')
  const { useKeyboardShortcuts } = await import('@renderer/app/shortcuts')

  seedStores()
  await Promise.resolve()
  const base = useSessionsStore.getState().byId['running']!
  const { projects } = useProjectsStore.getState()
  const { status: hosts } = useHostsStore.getState()

  let stamp = 1
  const reminder = (sessionId: string, status: Status): SessionReminder => ({
    id: `r-${sessionId}`,
    sessionId,
    at: 1_000,
    setAt: 1,
    updatedAt: (stamp += 1),
    status,
  })
  /** What each host keeps, null being this computer. */
  const kept = new Map([
    [null, new Map([['r-first', reminder('first', 'due')]])],
    [STUDIO, new Map([['r-far', reminder('far', 'due')]])],
  ] as [string | null, Map<string, SessionReminder>][])
  /** The reminders a host was told are handled, as `id`, or `host id` on the other one. */
  const handled: string[] = []
  let online = true
  let reading = Promise.resolve()

  async function answer(hostId: string | null, method: string, params: unknown): Promise<unknown> {
    if (hostId !== null && !online) throw new Error('offline')
    switch (method) {
      case 'sessions.list':
        return (hostId === null ? HERE : ['far']).map((id) => ({
          ...base,
          id,
          title: id,
          status: 'ready',
          attention: 'none',
        }))
      case 'projects.list':
        return structuredClone(projects)
      case 'projects.noProject':
        return null
      case 'sessions.show':
        return undefined
      case 'reminders.list': {
        const reminders = [...kept.get(hostId)!.values()]
        if (hostId !== null) await reading
        return { reminders }
      }
      case 'reminders.complete': {
        const { id, how } = params as { id: string; how: 'opened' | 'done' }
        handled.push([hostId, id, how].filter(Boolean).join(' '))
        const before = kept.get(hostId)!.get(id)!
        const done = { ...reminder(before.sessionId, 'done'), how }
        kept.get(hostId)!.set(id, done)
        return { reminder: done }
      }
      default:
        throw new Error(`No ${method} here`)
    }
  }

  const change = (kind: 'open' | 'closed') =>
    act(() => listeners.change.forEach((take) => take(STUDIO, { kind })))
  const listed = (sessionId: string) =>
    vi.waitFor(() => expect(useSessionsStore.getState().byId[sessionId]).toBeDefined())
  const settled = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)))
  const set = (sessionId: string, status: Status) => {
    const item = reminder(sessionId, status)
    kept.get(null)!.set(item.id, item)
    act(() => {
      for (const take of listeners.event) take({ type: 'reminder.changed', reminder: item })
    })
  }

  renderHook(() => {
    useAppCommands()
    useKeyboardShortcuts()
  })
  void bootstrap()
  await vi.waitFor(() => expect(view.useViewStore.getState().main.kind).not.toBe('launch'))
  await settled()

  return {
    handled,
    settled,
    set,
    main: () => view.useViewStore.getState().main,
    status: (sessionId: string) => useRemindersStore.getState().byId[`r-${sessionId}`]?.status,
    /** Leaves for a page, with nothing handled yet and no reminder of this computer's open. */
    async fresh() {
      act(() => view.openOverview())
      for (const id of HERE) set(id, 'done')
      await settled()
      handled.length = 0
    },
    open(sessionId: string) {
      const key = sessionId === 'far' ? FAR_KEY : sessionId
      const { projectPath } = useSessionsStore.getState().byId[key]!
      act(() => view.openSession(key, projectPath))
    },
    back: () => act(() => view.goBack(() => true)),
    hide: (hidden: boolean) => act(() => setWindowHidden(hidden)),
    command: (sent: AppCommand) => act(() => listeners.command.forEach((take) => take(sent))),
    /** The other computer connects; its reminders wait to be read until `read` is called. */
    async connect() {
      let read!: () => void
      reading = new Promise<void>((resolve) => (read = resolve))
      online = true
      change('open')
      await listed(FAR_KEY)
      await settled()
      return { read }
    },
    /** The other computer stops answering, before this one knows. */
    drop: () => void (online = false),
    disconnected: () => change('closed'),
    dueFar: () => kept.get(STUDIO)!.set('r-far', reminder('far', 'due')),
  }
}
