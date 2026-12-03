import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import enSettings from '@shared/locales/en/settings.json'
import type { Platform } from '@shared/platform'
import type { HostsStatus } from '@shared/remote/hosts'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import type { HostScope } from '@renderer/stores/host-scope'
import type { SettingsStore } from '@renderer/stores/settings'

vi.mock('zustand', async (importOriginal) => {
  const actual = await importOriginal<typeof import('zustand')>()
  return {
    ...actual,
    create:
      <T>() =>
      (initializer: Parameters<ReturnType<typeof actual.create<T>>>[0]) => {
        const store = actual.create<T>()(initializer)
        const hook = <U = T>(selector: (state: T) => U = (s) => s as unknown as U): U =>
          selector(store.getState())
        return Object.assign(hook, store)
      },
  }
})

vi.mock('./theme-section', () => ({ ThemeTiles: () => null }))

function stubWindow(client: 'desktop' | 'web', clientOs: Platform, hostOs: Platform = clientOs) {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  })
  const neverSettle = new Promise(() => {})
  vi.stubGlobal('document', {
    addEventListener: () => {},
    removeEventListener: () => {},
    documentElement: { dataset: {} },
  })
  vi.stubGlobal('window', {
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    kettu: {
      platform: clientOs,
      client,
      systemLocale: 'en',
      hostPlatform: () => hostOs,
      agents: {
        request: vi.fn(() => neverSettle),
        onEvent: () => () => {},
        onConnection: () => () => {},
      },
      hosts: {
        request: vi.fn(() => neverSettle),
        onChanged: () => () => {},
        onSession: () => () => {},
        status: vi.fn(() => neverSettle),
      },
      settings: {
        get: vi.fn(async () => structuredClone(DEFAULT_SETTINGS)),
        update: vi.fn(async () => {}),
        onChanged: () => () => {},
      },
      dialogs: {
        chooseShell: vi.fn(async () => null),
      },
      marketplace: {
        setKeys: vi.fn(() => neverSettle),
        setAgentEnv: vi.fn(() => neverSettle),
      },
    },
  })
}

function makeHostsStatus(
  selfPlatform: Platform,
  remoteId: string,
  remoteName: string,
  remotePlatform: Platform,
): HostsStatus {
  const now = Date.now()
  return {
    self: {
      name: `${selfPlatform}-box`,
      systemName: `${selfPlatform}-box`,
      platform: selfPlatform,
      version: '0.1.45',
      model: 'Desktop',
    },
    plainTextKey: false,
    keyFailed: false,
    hosts: [
      {
        id: remoteId,
        publicKey: 'test-public-key',
        name: remoteName,
        platform: remotePlatform,
        version: '0.1.45',
        addresses: [],
        deviceName: 'Desktop',
        addedAt: now,
        lastOnlineAt: now,
        removed: false,
        connection: { state: 'online', address: { host: '127.0.0.1', port: 4444 }, terminal: true },
      },
    ],
  }
}

function makeScope(
  base: HostScope,
  hostId: string | null,
  shellPath: string | null = null,
): HostScope {
  const settings: SettingsFile = structuredClone(DEFAULT_SETTINGS)
  if (shellPath !== null) settings.terminal.shellPath = shellPath
  const useSettingsStore = create<SettingsStore>()(() => ({
    settings,
    loaded: true,
    update: async () => {},
  }))
  return { ...base, hostId, useSettingsStore }
}

function renderTerminalShell(
  hostScopeMod: typeof import('@renderer/stores/host-scope'),
  sectionDefsMod: typeof import('./section-defs'),
  rowsMod: typeof import('./rows'),
  scope: HostScope,
): { description: string | null | undefined; html: string } {
  let description: string | null | undefined
  function Harness() {
    const section = sectionDefsMod.useTerminalSection()
    const row = section.rows.find((entry) => entry.id === 'shell')
    description = row?.description
    return row ? createElement(rowsMod.Row, { row }) : null
  }
  const html = renderToStaticMarkup(
    createElement(hostScopeMod.HostScopeContext.Provider, { value: scope }, createElement(Harness)),
  )
  return { description, html }
}

describe('Settings > Terminal > Shell target host platform (#3798)', () => {
  afterAll(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  describe('Windows desktop client', () => {
    let hostScopeMod: typeof import('@renderer/stores/host-scope')
    let hostsMod: typeof import('@renderer/stores/hosts')
    let sectionDefsMod: typeof import('./section-defs')
    let rowsMod: typeof import('./rows')
    let i18nMod: typeof import('@renderer/lib/i18n')

    beforeEach(async () => {
      vi.resetModules()
      stubWindow('desktop', 'win32')
      ;[i18nMod, hostScopeMod, hostsMod, sectionDefsMod, rowsMod] = await Promise.all([
        import('@renderer/lib/i18n'),
        import('@renderer/stores/host-scope'),
        import('@renderer/stores/hosts'),
        import('./section-defs'),
        import('./rows'),
      ])
      await i18nMod.i18n.changeLanguage('en')
      hostsMod.useHostsStore.setState({
        status: makeHostsStatus('win32', 'wsl-host', 'wsl', 'linux'),
        kept: [],
      })
    })

    it('shows Login shell and non-Windows description when viewing a WSL/Linux remote host', () => {
      const scope = makeScope(hostScopeMod.LOCAL_SCOPE, 'wsl-host', null)
      const { description, html } = renderTerminalShell(
        hostScopeMod,
        sectionDefsMod,
        rowsMod,
        scope,
      )

      expect(description).toBe(enSettings.terminal.shell.description)
      expect(html).toContain(enSettings.terminal.shell.description)
      expect(html).toContain(`<span class="k-value">${enSettings.terminal.shell.loginShell}</span>`)
      expect(html).not.toContain('PowerShell')
      expect(html).not.toContain(enSettings.terminal.shell.descriptionWindows)
    })

    it('shows PowerShell and Windows description when viewing the local Windows host', () => {
      const scope = makeScope(hostScopeMod.LOCAL_SCOPE, null, null)
      const { description, html } = renderTerminalShell(
        hostScopeMod,
        sectionDefsMod,
        rowsMod,
        scope,
      )

      expect(description).toBe(enSettings.terminal.shell.descriptionWindows)
      expect(html).toContain(enSettings.terminal.shell.descriptionWindows)
      expect(html).toContain('<span class="k-value k-mono">PowerShell</span>')
      expect(html).not.toContain(enSettings.terminal.shell.loginShell)
    })

    it('keeps custom shell paths monospace on a WSL/Linux remote host', () => {
      const scope = makeScope(hostScopeMod.LOCAL_SCOPE, 'wsl-host', '/bin/zsh')
      const { description, html } = renderTerminalShell(
        hostScopeMod,
        sectionDefsMod,
        rowsMod,
        scope,
      )

      expect(description).toBe(enSettings.terminal.shell.description)
      expect(html).toContain('title="/bin/zsh" class="k-value k-mono">/bin/zsh</span>')
    })
  })

  describe('macOS desktop client viewing a Windows remote host', () => {
    it('shows PowerShell and Windows description for the remote Windows host', async () => {
      vi.resetModules()
      stubWindow('desktop', 'darwin')
      const [i18nMod, hostScopeMod, hostsMod, sectionDefsMod, rowsMod] = await Promise.all([
        import('@renderer/lib/i18n'),
        import('@renderer/stores/host-scope'),
        import('@renderer/stores/hosts'),
        import('./section-defs'),
        import('./rows'),
      ])
      await i18nMod.i18n.changeLanguage('en')
      hostsMod.useHostsStore.setState({
        status: makeHostsStatus('darwin', 'win-remote', 'win-remote', 'win32'),
        kept: [],
      })

      const scope = makeScope(hostScopeMod.LOCAL_SCOPE, 'win-remote', null)
      const { description, html } = renderTerminalShell(
        hostScopeMod,
        sectionDefsMod,
        rowsMod,
        scope,
      )

      expect(description).toBe(enSettings.terminal.shell.descriptionWindows)
      expect(html).toContain('<span class="k-value k-mono">PowerShell</span>')
      expect(html).not.toContain(enSettings.terminal.shell.loginShell)
    })
  })

  describe('Web client connected to a host with a different OS', () => {
    it('uses the connected web host platform for Windows browser -> Linux host', async () => {
      vi.resetModules()
      // hostPlatform() still returns client OS to prove useWebHostStore drives the result.
      stubWindow('web', 'win32', 'win32')
      const [i18nMod, hostScopeMod, webHostMod, sectionDefsMod, rowsMod] = await Promise.all([
        import('@renderer/lib/i18n'),
        import('@renderer/stores/host-scope'),
        import('@renderer/stores/web-host'),
        import('./section-defs'),
        import('./rows'),
      ])
      await i18nMod.i18n.changeLanguage('en')
      webHostMod.useWebHostStore.setState({
        host: {
          id: 'linux-host',
          name: 'linux-host',
          platform: 'linux',
          version: '0.1.45',
          address: null,
          connection: { state: 'online', relay: 'https://relay.kettu.sh', terminal: true },
          lastOnlineAt: Date.now(),
          device: { id: 'dev-1', name: 'Browser' },
        },
      })

      const scope = makeScope(hostScopeMod.LOCAL_SCOPE, null, null)
      const { description, html } = renderTerminalShell(
        hostScopeMod,
        sectionDefsMod,
        rowsMod,
        scope,
      )

      expect(description).toBe(enSettings.terminal.shell.description)
      expect(html).toContain(`<span class="k-value">${enSettings.terminal.shell.loginShell}</span>`)
      expect(html).not.toContain('PowerShell')
    })

    it('uses the connected web host platform for macOS browser -> Windows host', async () => {
      vi.resetModules()
      stubWindow('web', 'darwin', 'darwin')
      const [i18nMod, hostScopeMod, webHostMod, sectionDefsMod, rowsMod] = await Promise.all([
        import('@renderer/lib/i18n'),
        import('@renderer/stores/host-scope'),
        import('@renderer/stores/web-host'),
        import('./section-defs'),
        import('./rows'),
      ])
      await i18nMod.i18n.changeLanguage('en')
      webHostMod.useWebHostStore.setState({
        host: {
          id: 'win-host',
          name: 'win-host',
          platform: 'win32',
          version: '0.1.45',
          address: null,
          connection: { state: 'online', relay: 'https://relay.kettu.sh', terminal: true },
          lastOnlineAt: Date.now(),
          device: { id: 'dev-1', name: 'Browser' },
        },
      })

      const scope = makeScope(hostScopeMod.LOCAL_SCOPE, null, null)
      const { description, html } = renderTerminalShell(
        hostScopeMod,
        sectionDefsMod,
        rowsMod,
        scope,
      )

      expect(description).toBe(enSettings.terminal.shell.descriptionWindows)
      expect(html).toContain('<span class="k-value k-mono">PowerShell</span>')
      expect(html).not.toContain(enSettings.terminal.shell.loginShell)
    })
  })
})
