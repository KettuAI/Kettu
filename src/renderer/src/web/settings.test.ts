import { describe, expect, it, vi } from 'vitest'
import {
  hostSettingsPart,
  type HostAdminEvent,
  type HostSettingsPart,
} from '@shared/remote/host-admin'
import type { LinkState } from '@shared/remote/link'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { WebSettings, type SettingsLink } from './settings'

function memoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value)
    },
  }
}

function createFakeSettingsLink(initialPart: HostSettingsPart) {
  let hostPart = structuredClone(initialPart)
  const adminListeners = new Set<(event: HostAdminEvent) => void>()
  const stateListeners = new Set<(state: LinkState) => void>()

  const request = vi.fn(async (method: string, params: unknown) => {
    if (method === 'settings.get') return structuredClone(hostPart)
    if (method === 'settings.update') {
      const patch = (params as { patch: Record<string, unknown> }).patch
      const remotePatch = patch.remote as Record<string, unknown> | undefined
      if (remotePatch) {
        hostPart = {
          ...hostPart,
          remote: { ...hostPart.remote, ...remotePatch } as HostSettingsPart['remote'],
        }
      }
      return structuredClone(hostPart)
    }
    throw new Error(`unexpected method ${method}`)
  })

  const link: SettingsLink = {
    request,
    onAdminEvent: (listener) => {
      adminListeners.add(listener)
      return () => adminListeners.delete(listener)
    },
    onState: (listener) => {
      stateListeners.add(listener)
      return () => stateListeners.delete(listener)
    },
  }

  return {
    link,
    request,
    emitAdmin: (event: HostAdminEvent) => {
      for (const listener of adminListeners) listener(event)
    },
  }
}

it('loads, saves, and clears the browser terminal font', async () => {
  const storage = memoryStorage()
  storage.setItem(
    'kettu.settings',
    JSON.stringify({ terminal: { fontFamily: 'Menlo', fontSize: 15 } }),
  )
  const settings = new WebSettings(storage)
  expect(settings.current().terminal.fontFamily).toBe('Menlo')

  const updated = await settings.update({ terminal: { fontFamily: 'JetBrains Mono' } })
  expect(updated.terminal.fontFamily).toBe('JetBrains Mono')
  const reloaded = new WebSettings(storage)
  expect(reloaded.current().terminal.fontFamily).toBe('JetBrains Mono')

  await reloaded.update({ terminal: { fontFamily: null } })
  const terminal = new WebSettings(storage).current().terminal
  expect(terminal.fontFamily).toBeUndefined()
  expect(terminal.fontSize).toBe(15)
})

describe('WebSettings webRemoteAdmin delegation (#4426)', () => {
  it('blocks relay, ownRelayEnabled, and discoverable writes while webRemoteAdmin is off', async () => {
    const basePart = hostSettingsPart(DEFAULT_SETTINGS)
    const { link, request } = createFakeSettingsLink(basePart)
    const settings = new WebSettings(memoryStorage(), 10)
    settings.attach(link)
    settings.takeHost(basePart)

    for (const patch of [
      { remote: { relay: false } },
      { remote: { ownRelayEnabled: true } },
      { remote: { discoverable: false } },
      { remote: { webRemoteAdmin: true } },
    ]) {
      await expect(settings.update(patch)).rejects.toThrow(
        'Only the host itself can change these settings:',
      )
    }
    expect(request).not.toHaveBeenCalled()
  })

  it('forwards relay, ownRelayEnabled, and discoverable when webRemoteAdmin is enabled while keeping other host keys locked', async () => {
    const authorized = hostSettingsPart({
      ...DEFAULT_SETTINGS,
      remote: {
        ...DEFAULT_SETTINGS.remote,
        ownRelay: { url: 'https://relay.example.com', pin: null },
        webRemoteAdmin: true,
      },
    })
    const { link, request, emitAdmin } = createFakeSettingsLink(authorized)
    const storage = memoryStorage()
    const settings = new WebSettings(storage, 10)
    settings.attach(link)
    settings.takeHost(authorized)

    // Delegated keys go to the host; client-only relayPreference stays in browser storage.
    const next = await settings.update({
      remote: {
        relay: false,
        ownRelayEnabled: true,
        discoverable: false,
        relayPreference: 'official:gz-1',
      },
    })
    expect(request).toHaveBeenCalledWith('settings.update', {
      patch: {
        remote: {
          relay: false,
          ownRelayEnabled: true,
          discoverable: false,
        },
      },
    })
    expect(next.remote.relay).toBe(false)
    expect(next.remote.ownRelayEnabled).toBe(true)
    expect(next.remote.discoverable).toBe(false)
    expect(next.remote.relayPreference).toBe('official:gz-1')

    // Non-delegated host-security keys remain rejected before any network call.
    request.mockClear()
    for (const forbidden of [
      { remote: { webRemoteAdmin: false } },
      { remote: { enabled: false } },
      { remote: { terminal: false } },
      { remote: { direct: { web: true } } },
      { remote: { preventSleep: 'always' as const } },
      { cloud: { enabled: false } },
    ]) {
      await expect(settings.update(forbidden)).rejects.toThrow(
        'Only the host itself can change these settings:',
      )
    }
    expect(request).not.toHaveBeenCalled()

    // Live settings.changed disabling webRemoteAdmin immediately re-locks delegated keys.
    emitAdmin({
      type: 'settings.changed',
      settings: {
        ...authorized,
        remote: { ...authorized.remote, webRemoteAdmin: false },
      },
    })
    expect(settings.current().remote.webRemoteAdmin).toBe(false)
    await expect(settings.update({ remote: { relay: true } })).rejects.toThrow(
      'Only the host itself can change these settings: remote.relay',
    )
    expect(request).not.toHaveBeenCalled()
  })

  it('persists and normalizes appearance.sidebarArrangement and appearance.projectSort in browser storage', async () => {
    const storage = memoryStorage()
    const first = new WebSettings(storage, 10)
    expect(first.current().appearance.sidebarArrangement).toBe('byHost')
    expect(first.current().appearance.projectSort).toBe('manual')

    const updated = await first.update({
      appearance: { sidebarArrangement: 'flat', projectSort: 'activity' },
    })
    expect(updated.appearance.sidebarArrangement).toBe('flat')
    expect(updated.appearance.projectSort).toBe('activity')

    const reloaded = new WebSettings(storage, 10)
    expect(reloaded.current().appearance.sidebarArrangement).toBe('flat')
    expect(reloaded.current().appearance.projectSort).toBe('activity')

    storage.setItem(
      'kettu.settings',
      JSON.stringify({
        appearance: { sidebarArrangement: 'bogus', projectSort: 'bogus' },
      }),
    )
    const fallback = new WebSettings(storage, 10)
    expect(fallback.current().appearance.sidebarArrangement).toBe('byHost')
    expect(fallback.current().appearance.projectSort).toBe('manual')
  })

  it('persists and falls back appearance.sidebarActivityTime in browser storage', async () => {
    const storage = memoryStorage()
    const first = new WebSettings(storage, 10)
    expect(first.current().appearance.sidebarActivityTime).toBe(true)

    const updated = await first.update({ appearance: { sidebarActivityTime: false } })
    expect(updated.appearance.sidebarActivityTime).toBe(false)

    const reloaded = new WebSettings(storage, 10)
    expect(reloaded.current().appearance.sidebarActivityTime).toBe(false)

    storage.setItem(
      'kettu.settings',
      JSON.stringify({ appearance: { sidebarActivityTime: 'invalid' } }),
    )
    const fallback = new WebSettings(storage, 10)
    expect(fallback.current().appearance.sidebarActivityTime).toBe(true)
  })

  it('persists and falls back appearance.codeBlockExpand in browser storage', async () => {
    const storage = memoryStorage()
    const first = new WebSettings(storage, 10)
    expect(first.current().appearance.codeBlockExpand).toBe(false)

    const enabled = await first.update({ appearance: { codeBlockExpand: true } })
    expect(enabled.appearance.codeBlockExpand).toBe(true)

    const reloaded = new WebSettings(storage, 10)
    expect(reloaded.current().appearance.codeBlockExpand).toBe(true)

    const disabled = await reloaded.update({ appearance: { codeBlockExpand: false } })
    expect(disabled.appearance.codeBlockExpand).toBe(false)

    storage.setItem(
      'kettu.settings',
      JSON.stringify({ appearance: { codeBlockExpand: 'invalid' } }),
    )
    const fallback = new WebSettings(storage, 10)
    expect(fallback.current().appearance.codeBlockExpand).toBe(false)
  })

  it('persists and falls back appearance.uiSize in browser storage', async () => {
    const storage = memoryStorage()
    const first = new WebSettings(storage, 10)
    expect(first.current().appearance.uiSize).toBe(13)
    await first.update({ appearance: { uiSize: 16 } })
    expect(new WebSettings(storage, 10).current().appearance.uiSize).toBe(16)

    storage.setItem('kettu.settings', JSON.stringify({ appearance: { uiSize: 40 } }))
    expect(new WebSettings(storage, 10).current().appearance.uiSize).toBe(13)
  })

  it('persists and falls back appearance.sidebarStyle in browser storage (#8173)', async () => {
    const storage = memoryStorage()
    const first = new WebSettings(storage, 10)
    expect(first.current().appearance.sidebarStyle).toBe('classic')

    const switched = await first.update({ appearance: { sidebarStyle: 'activity' } })
    expect(switched.appearance.sidebarStyle).toBe('activity')

    const reloaded = new WebSettings(storage, 10)
    expect(reloaded.current().appearance.sidebarStyle).toBe('activity')

    const back = await reloaded.update({ appearance: { sidebarStyle: 'classic' } })
    expect(back.appearance.sidebarStyle).toBe('classic')

    storage.setItem('kettu.settings', JSON.stringify({ appearance: { sidebarStyle: 'bogus' } }))
    const fallback = new WebSettings(storage, 10)
    expect(fallback.current().appearance.sidebarStyle).toBe('classic')
  })

  it('persists and sanitizes client-local hostWorkspaces in browser storage (#5003)', async () => {
    const storage = memoryStorage()
    const first = new WebSettings(storage, 10)
    expect(first.current().hostWorkspaces).toEqual([])

    const workspaces = [
      { id: 'company', name: 'Company', hostIds: ['this-computer', 'corp-1'] },
      { id: 'home', name: 'Home', hostIds: ['home-1'] },
    ]
    const updated = await first.update({ hostWorkspaces: workspaces })
    expect(updated.hostWorkspaces).toEqual(workspaces)

    const reloaded = new WebSettings(storage, 10)
    expect(reloaded.current().hostWorkspaces).toEqual(workspaces)

    storage.setItem(
      'kettu.settings',
      JSON.stringify({
        hostWorkspaces: [
          { id: 'bad id!', name: 'Bad', hostIds: [] },
          { id: 'home', name: '  Home  ', hostIds: ['home-1', 'home-1'] },
        ],
      }),
    )
    const sanitized = new WebSettings(storage, 10)
    expect(sanitized.current().hostWorkspaces).toEqual([
      { id: 'home', name: 'Home', hostIds: ['home-1'] },
    ])
  })

  it('persists usage.turnDisplay locally without sending it to older hosts and falls back safely', async () => {
    const olderHostPart = hostSettingsPart(DEFAULT_SETTINGS)
    const { link, request, emitAdmin } = createFakeSettingsLink(olderHostPart)
    const storage = memoryStorage()
    const settings = new WebSettings(storage, 10)
    settings.attach(link)
    settings.takeHost(olderHostPart)

    expect(settings.current().usage.turnDisplay).toBe('cost')

    const asTokens = await settings.update({ usage: { turnDisplay: 'tokens' } })
    expect(asTokens.usage.turnDisplay).toBe('tokens')
    // Must stay client-local so an older desktop host never rejects an unknown field.
    expect(request).not.toHaveBeenCalled()

    const asBoth = await settings.update({ usage: { turnDisplay: 'both' } })
    expect(asBoth.usage.turnDisplay).toBe('both')
    expect(request).not.toHaveBeenCalled()

    // An older host broadcasting settings.changed without turnDisplay preserves the browser choice.
    emitAdmin({ type: 'settings.changed', settings: olderHostPart })
    expect(settings.current().usage.turnDisplay).toBe('both')

    const reloaded = new WebSettings(storage, 10)
    expect(reloaded.current().usage.turnDisplay).toBe('both')

    storage.setItem('kettu.settings', JSON.stringify({ usage: { turnDisplay: 'bogus' } }))
    expect(new WebSettings(storage, 10).current().usage.turnDisplay).toBe('cost')
  })

  it('persists and falls back client-local notifications.toastDuration in browser storage (#9979)', async () => {
    const storage = memoryStorage()
    const first = new WebSettings(storage, 10)
    expect(first.current().notifications.toastDuration).toBe('6s')

    const updated = await first.update({ notifications: { toastDuration: 'manual' } })
    expect(updated.notifications.toastDuration).toBe('manual')

    const reloaded = new WebSettings(storage, 10)
    expect(reloaded.current().notifications.toastDuration).toBe('manual')

    storage.setItem('kettu.settings', JSON.stringify({ notifications: { toastDuration: 'bogus' } }))
    const fallback = new WebSettings(storage, 10)
    expect(fallback.current().notifications.toastDuration).toBe('6s')
  })

  it('defaults appearance.closeSidePanelWithLastTab to true and migrates legacy browser storage once', async () => {
    const storage = memoryStorage()
    const fresh = new WebSettings(storage, 10)
    expect(fresh.current().appearance.closeSidePanelWithLastTab).toBe(true)

    // Pre-migration stored false flips to true once and stamps the migration marker.
    storage.setItem(
      'kettu.settings',
      JSON.stringify({ appearance: { closeSidePanelWithLastTab: false } }),
    )
    const migrated = new WebSettings(storage, 10)
    expect(migrated.current().appearance.closeSidePanelWithLastTab).toBe(true)
    expect(JSON.parse(storage.getItem('kettu.settings')!).closeSidePanelWithLastTabVersion).toBe(1)

    // Turning it off afterwards persists and stays off across reloads.
    const turnedOff = await migrated.update({ appearance: { closeSidePanelWithLastTab: false } })
    expect(turnedOff.appearance.closeSidePanelWithLastTab).toBe(false)
    const reloaded = new WebSettings(storage, 10)
    expect(reloaded.current().appearance.closeSidePanelWithLastTab).toBe(false)

    // Invalid stored values fall back to the default (true).
    storage.setItem(
      'kettu.settings',
      JSON.stringify({
        closeSidePanelWithLastTabVersion: 1,
        appearance: { closeSidePanelWithLastTab: 'invalid' },
      }),
    )
    expect(new WebSettings(storage, 10).current().appearance.closeSidePanelWithLastTab).toBe(true)
  })
})
