import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import type { ComputerUseStatus } from '@shared/computer-use'
import type { Platform } from '@shared/platform'
import type { HostInfo, HostSettingsPart } from '@shared/remote/host-admin'
import { hostSettingsPart } from '@shared/remote/host-admin'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'

const MAC_PERMISSION_NOTE =
  'macOS asks for these for Kettu. If screenshots still fail after allowing Screen Recording, quit and reopen Kettu.'

const hostRequests = vi.hoisted(() => vi.fn())
const localUpdate = vi.hoisted(() => vi.fn())

function stubWindow(client: 'desktop' | 'web', hostOs: Platform = 'darwin') {
  const storage = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => void storage.set(key, value),
    removeItem: (key: string) => void storage.delete(key),
  })
  const neverSettle = new Promise(() => {})
  vi.stubGlobal('window', {
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    kettu: {
      platform: hostOs,
      client,
      systemLocale: 'en',
      hostPlatform: () => hostOs,
      agents: {
        request: vi.fn(() => neverSettle),
        onEvent: () => () => {},
        onConnection: () => () => {},
      },
      hosts: {
        request: hostRequests,
        onChanged: () => () => {},
        onSession: () => () => {},
        status: vi.fn(() => neverSettle),
      },
      settings: {
        get: vi.fn(async () => structuredClone(DEFAULT_SETTINGS)),
        update: localUpdate,
        onChanged: () => () => {},
      },
      computer: {
        status: vi.fn(async () => ({
          driver: true,
          accessibility: 'granted',
          screenRecording: 'not-determined',
          sessionType: null,
          desktop: null,
        })),
        requestPermission: vi.fn(async () => {}),
        appIcon: vi.fn(async () => null),
      },
      marketplace: {
        setKeys: vi.fn(() => neverSettle),
        setAgentEnv: vi.fn(() => neverSettle),
      },
    },
  })
}

describe('Computer use section read-only remote and editable local rendering', () => {
  afterAll(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  describe('desktop local & multi-host scope', () => {
    let i18nMod: typeof import('@renderer/lib/i18n')
    let hostScopeMod: typeof import('@renderer/stores/host-scope')
    let settingsStoreMod: typeof import('@renderer/stores/settings')
    let computerSectionMod: typeof import('./computer-section')
    let rowsMod: typeof import('./rows')

    beforeAll(async () => {
      vi.resetModules()
      stubWindow('desktop')
      ;[i18nMod, hostScopeMod, settingsStoreMod, computerSectionMod, rowsMod] = await Promise.all([
        import('@renderer/lib/i18n'),
        import('@renderer/stores/host-scope'),
        import('@renderer/stores/settings'),
        import('./computer-section'),
        import('./rows'),
      ])
    })

    beforeEach(() => {
      hostRequests.mockReset()
      localUpdate.mockReset()
      settingsStoreMod.useSettingsStore.setState({
        settings: structuredClone(DEFAULT_SETTINGS),
        loaded: true,
      })
      void i18nMod.i18n.changeLanguage('en')
    })

    function renderSection(
      input: Parameters<typeof computerSectionMod.buildComputerUseSection>[0],
      scope: import('@renderer/stores/host-scope').HostScope,
    ): string {
      const section = computerSectionMod.buildComputerUseSection(input)
      return renderToStaticMarkup(
        createElement(
          hostScopeMod.HostScopeContext.Provider,
          { value: scope },
          createElement(
            'div',
            null,
            createElement('p', { 'data-page-desc': '' }, section.description),
            createElement(rowsMod.SectionBody, { section }),
            section.footer ?? null,
          ),
        ),
      )
    }

    it('renders editable remote controls while keeping macOS system permissions read-only', () => {
      const remoteSettings: SettingsFile = structuredClone(DEFAULT_SETTINGS)
      remoteSettings.computerUse = {
        enabled: true,
        pauseOnUse: false,
        stopShortcut: 'Control+Alt+Command+K',
        allowedApps: [
          { id: 'com.apple.Safari', name: 'Safari' },
          { id: 'com.apple.Notes', name: 'Notes' },
        ],
      }
      const scopedSettings = create(() => ({
        settings: remoteSettings,
        loaded: true,
        update: vi.fn(),
      })) as unknown as typeof hostScopeMod.LOCAL_SCOPE.useSettingsStore
      const remoteScope: import('@renderer/stores/host-scope').HostScope = {
        ...hostScopeMod.LOCAL_SCOPE,
        hostId: 'remote-mac',
        useSettingsStore: scopedSettings,
      }
      const status: ComputerUseStatus = {
        driver: true,
        accessibility: 'granted',
        screenRecording: 'denied',
        sessionType: null,
        desktop: null,
      }

      const enHtml = renderSection(
        {
          t: i18nMod.i18n.getFixedT('en', 'settings'),
          remote: true,
          support: 'supported',
          hostName: 'Studio Mac',
          hostParams: { context: 'web', host: 'Studio Mac' },
          targetPlatform: 'darwin',
          knownRemotePlatform: 'darwin',
          allowedApps: remoteSettings.computerUse.allowedApps,
          status,
          statusFailed: false,
          removeError: null,
          onReload: () => {},
          onRemoveApp: () => {},
        },
        remoteScope,
      )

      expect(enHtml).toContain('Let agents use Studio Mac')
      expect(enHtml).toContain('role="switch"')
      expect(enHtml).toContain('Change the shortcut')
      expect(enHtml).toContain('Remove')
      expect(enHtml).toContain('Accessibility')
      expect(enHtml).toContain('Allowed')
      expect(enHtml).toContain('Screen Recording')
      expect(enHtml).toContain('Denied')
      expect(enHtml).toContain('Safari')
      expect(enHtml).toContain('com.apple.Safari')
      expect(enHtml).toContain('Notes')
      expect(enHtml).toContain('com.apple.Notes')
      expect(enHtml).toContain(MAC_PERMISSION_NOTE)
      // 远程设置项可编辑，但 macOS 系统权限弹窗按钮仍保留在目标主机本机
      expect(enHtml).not.toContain('can only be changed on')
      expect(enHtml).not.toContain('Allow…')
      expect(enHtml).not.toContain('Open System Settings')

      void i18nMod.i18n.changeLanguage('zh-CN')
      const zhHtml = renderSection(
        {
          t: i18nMod.i18n.getFixedT('zh-CN', 'settings'),
          remote: true,
          support: 'supported',
          hostName: 'Studio Mac',
          hostParams: { context: 'web', host: 'Studio Mac' },
          targetPlatform: 'darwin',
          knownRemotePlatform: 'darwin',
          allowedApps: remoteSettings.computerUse.allowedApps,
          status: { ...status, screenRecording: 'not-determined' },
          statusFailed: false,
          removeError: null,
          onReload: () => {},
          onRemoveApp: () => {},
        },
        remoteScope,
      )
      expect(zhHtml).toContain('role="switch"')
      expect(zhHtml).toContain('已允许')
      expect(zhHtml).toContain('未允许')
      expect(zhHtml).not.toContain('Computer use 的设置和权限只能在 Studio Mac 上更改。')
    })

    it('renders unavailable cards for daemon hosts and older hosts without crashing', () => {
      const daemonHtml = renderSection(
        {
          t: i18nMod.i18n.getFixedT('en', 'settings'),
          remote: true,
          support: 'unsupported',
          hostName: 'Build Box',
          hostParams: { context: 'web', host: 'Build Box' },
          targetPlatform: 'linux',
          knownRemotePlatform: 'linux',
          allowedApps: [],
          status: null,
          statusFailed: false,
          removeError: null,
          onReload: () => {},
          onRemoveApp: () => {},
        },
        hostScopeMod.LOCAL_SCOPE,
      )
      expect(daemonHtml).toContain('Computer use needs the desktop app')
      expect(daemonHtml).not.toContain('<button')

      const olderHtml = renderSection(
        {
          t: i18nMod.i18n.getFixedT('en', 'settings'),
          remote: true,
          support: 'older',
          hostName: 'Old Mac',
          hostParams: { context: 'web', host: 'Old Mac' },
          targetPlatform: 'darwin',
          knownRemotePlatform: 'darwin',
          allowedApps: [],
          status: null,
          statusFailed: false,
          removeError: null,
          onReload: () => {},
          onRemoveApp: () => {},
        },
        hostScopeMod.LOCAL_SCOPE,
      )
      expect(olderHtml).toContain('Computer use state is not available')
      expect(olderHtml).not.toContain('<button')
    })

    it('keeps local desktop Computer use settings editable with switches, permission buttons and remove actions', () => {
      const localSettings = structuredClone(DEFAULT_SETTINGS)
      localSettings.computerUse = {
        enabled: true,
        pauseOnUse: true,
        stopShortcut: '',
        allowedApps: [{ id: 'com.apple.Safari', name: 'Safari' }],
      }
      settingsStoreMod.useSettingsStore.setState({ settings: localSettings, loaded: true })

      const localHtml = renderSection(
        {
          t: i18nMod.i18n.getFixedT('en', 'settings'),
          remote: false,
          support: 'supported',
          hostName: '',
          hostParams: {},
          targetPlatform: 'darwin',
          knownRemotePlatform: null,
          allowedApps: localSettings.computerUse.allowedApps,
          status: {
            driver: true,
            accessibility: 'granted',
            screenRecording: 'not-determined',
            sessionType: null,
            desktop: null,
          },
          statusFailed: false,
          removeError: null,
          onReload: () => {},
          onRemoveApp: () => {},
        },
        hostScopeMod.LOCAL_SCOPE,
      )

      expect(localHtml).toContain('role="switch"')
      expect(localHtml).toContain('Allow…')
      expect(localHtml).toContain('Remove')
      expect(localHtml).toContain('Change the shortcut')
      expect(localHtml).toContain(MAC_PERMISSION_NOTE)
      expect(localHtml).not.toContain('can only be changed on')
    })

    it('syncs remote host computerUse in hostScope, routes computerStatus RPC, and forwards remote updates', async () => {
      const REMOTE_ID = 'remote-host-1597'
      const remoteFile = structuredClone(DEFAULT_SETTINGS)
      remoteFile.computerUse = {
        enabled: true,
        allowedApps: [{ id: 'com.apple.Xcode', name: 'Xcode' }],
        pauseOnUse: false,
        stopShortcut: 'Control+Alt+Command+X',
      }
      const remotePart: HostSettingsPart = hostSettingsPart(remoteFile)
      const remoteInfo: HostInfo = {
        name: 'Kettu',
        version: '0.1.26',
        system: 'macOS 15.4',
        userDataPath: '/tmp/remote',
        isPackaged: true,
        sharing: true,
        updates: true,
        remoteSwitch: true,
        remoteReset: true,
        thumbnails: true,
        computerUse: true,
      }
      const remoteStatus: ComputerUseStatus = {
        driver: true,
        accessibility: 'granted',
        screenRecording: 'granted',
        sessionType: null,
        desktop: null,
      }
      hostRequests.mockImplementation(async (_hostId: string, method: string, params?: unknown) => {
        if (method === 'settings.get') return remotePart
        if (method === 'settings.update') {
          const patch = (params as { patch?: { computerUse?: { enabled?: boolean } } })?.patch
          return {
            ...remotePart,
            computerUse: {
              ...remotePart.computerUse!,
              ...(patch?.computerUse ?? {}),
            },
          }
        }
        if (method === 'host.info') return remoteInfo
        if (method === 'computer.status') return remoteStatus
        if (method === 'agents.list') return []
        if (method === 'git.tools') {
          return {
            git: { state: 'ready', version: '2.45.0', path: '/usr/bin/git' },
            gh: { state: 'ready', version: '2.50.0', path: '/usr/bin/gh', account: null },
          }
        }
        return null
      })

      const scope = hostScopeMod.hostScope(REMOTE_ID)
      await Promise.resolve()
      await Promise.resolve()

      expect(scope.useSettingsStore.getState().settings.computerUse).toEqual(remoteFile.computerUse)
      expect(await scope.api.computerStatus()).toEqual(remoteStatus)

      // 远程主机 hostScope 允许写入 computerUse，转发到目标主机且绝不污染本机设置
      await scope.useSettingsStore.getState().update({ computerUse: { enabled: false } })
      expect(hostRequests).toHaveBeenCalledWith(REMOTE_ID, 'settings.update', {
        patch: { computerUse: { enabled: false } },
      })
      expect(scope.useSettingsStore.getState().settings.computerUse.enabled).toBe(false)
      expect(localUpdate).not.toHaveBeenCalled()
    })

    it('renders remote Windows, Linux and status-failed fallback states gracefully', () => {
      const windowsHtml = renderSection(
        {
          t: i18nMod.i18n.getFixedT('en', 'settings'),
          remote: true,
          support: 'supported',
          hostName: 'Win PC',
          hostParams: { context: 'web', host: 'Win PC' },
          targetPlatform: 'win32',
          knownRemotePlatform: 'win32',
          allowedApps: [],
          status: {
            driver: true,
            accessibility: null,
            screenRecording: null,
            sessionType: null,
            desktop: null,
          },
          statusFailed: false,
          removeError: null,
          onReload: () => {},
          onRemoveApp: () => {},
        },
        hostScopeMod.LOCAL_SCOPE,
      )
      expect(windowsHtml).toContain('Nothing to allow')
      expect(windowsHtml).toContain('No apps yet')
      expect(windowsHtml).toContain('role="switch"')
      expect(windowsHtml).not.toContain(MAC_PERMISSION_NOTE)

      const linuxHtml = renderSection(
        {
          t: i18nMod.i18n.getFixedT('en', 'settings'),
          remote: true,
          support: 'supported',
          hostName: 'Ubuntu Box',
          hostParams: { context: 'web', host: 'Ubuntu Box' },
          targetPlatform: 'linux',
          knownRemotePlatform: 'linux',
          allowedApps: [],
          status: {
            driver: true,
            accessibility: null,
            screenRecording: null,
            sessionType: 'wayland',
            desktop: 'KDE',
          },
          statusFailed: false,
          removeError: null,
          onReload: () => {},
          onRemoveApp: () => {},
        },
        hostScopeMod.LOCAL_SCOPE,
      )
      expect(linuxHtml).toContain('KDE on Wayland')
      expect(linuxHtml).toContain('role="switch"')
      expect(linuxHtml).not.toContain(MAC_PERMISSION_NOTE)

      const linuxFailedHtml = renderSection(
        {
          t: i18nMod.i18n.getFixedT('en', 'settings'),
          remote: true,
          support: 'supported',
          hostName: 'Ubuntu Box',
          hostParams: { context: 'web', host: 'Ubuntu Box' },
          targetPlatform: 'linux',
          knownRemotePlatform: 'linux',
          allowedApps: [],
          status: null,
          statusFailed: true,
          removeError: null,
          onReload: () => {},
          onRemoveApp: () => {},
        },
        hostScopeMod.LOCAL_SCOPE,
      )
      expect(linuxFailedHtml).toContain('Could not read permissions from Ubuntu Box.')
      expect(linuxFailedHtml).toContain('role="switch"')
      expect(linuxFailedHtml).not.toContain(MAC_PERMISSION_NOTE)
    })
  })

  describe('macOS permission note visibility across platforms', () => {
    async function renderForPlatform(
      clientOs: Platform,
      options: {
        remote: boolean
        targetPlatform: Platform
        knownRemotePlatform: Platform | null
        hostName?: string
        status: ComputerUseStatus | null
        statusFailed?: boolean
      },
    ): Promise<string> {
      vi.resetModules()
      stubWindow('desktop', clientOs)
      const [i18nMod, hostScopeMod, settingsStoreMod, computerSectionMod, rowsMod] =
        await Promise.all([
          import('@renderer/lib/i18n'),
          import('@renderer/stores/host-scope'),
          import('@renderer/stores/settings'),
          import('./computer-section'),
          import('./rows'),
        ])
      settingsStoreMod.useSettingsStore.setState({
        settings: structuredClone(DEFAULT_SETTINGS),
        loaded: true,
      })
      await i18nMod.i18n.changeLanguage('en')

      const hostName = options.hostName ?? ''
      const section = computerSectionMod.buildComputerUseSection({
        t: i18nMod.i18n.getFixedT('en', 'settings'),
        remote: options.remote,
        support: 'supported',
        hostName,
        hostParams: hostName ? { context: 'web', host: hostName } : {},
        targetPlatform: options.targetPlatform,
        knownRemotePlatform: options.knownRemotePlatform,
        allowedApps: [],
        status: options.status,
        statusFailed: options.statusFailed ?? false,
        removeError: null,
        onReload: () => {},
        onRemoveApp: () => {},
      })
      return renderToStaticMarkup(
        createElement(
          hostScopeMod.HostScopeContext.Provider,
          { value: hostScopeMod.LOCAL_SCOPE },
          createElement(rowsMod.SectionBody, { section }),
        ),
      )
    }

    it('shows the macOS permission note on local macOS only when macOS permissions are displayed', async () => {
      const macWithPermissions = await renderForPlatform('darwin', {
        remote: false,
        targetPlatform: 'darwin',
        knownRemotePlatform: null,
        status: {
          driver: true,
          accessibility: 'granted',
          screenRecording: 'not-determined',
          sessionType: null,
          desktop: null,
        },
      })
      expect(macWithPermissions).toContain('Accessibility')
      expect(macWithPermissions).toContain('Screen Recording')
      expect(macWithPermissions).toContain(MAC_PERMISSION_NOTE)

      const macWithoutStatus = await renderForPlatform('darwin', {
        remote: false,
        targetPlatform: 'darwin',
        knownRemotePlatform: null,
        status: null,
      })
      expect(macWithoutStatus).not.toContain('Accessibility')
      expect(macWithoutStatus).not.toContain(MAC_PERMISSION_NOTE)
    })

    it('hides the macOS permission note on local Linux', async () => {
      const linuxHtml = await renderForPlatform('linux', {
        remote: false,
        targetPlatform: 'linux',
        knownRemotePlatform: null,
        status: {
          driver: true,
          accessibility: null,
          screenRecording: null,
          sessionType: 'wayland',
          desktop: 'KDE',
        },
      })
      expect(linuxHtml).toContain('KDE on Wayland')
      expect(linuxHtml).not.toContain('Accessibility')
      expect(linuxHtml).not.toContain('Screen Recording')
      expect(linuxHtml).not.toContain(MAC_PERMISSION_NOTE)
    })

    it('hides the macOS permission note on local Windows', async () => {
      const windowsHtml = await renderForPlatform('win32', {
        remote: false,
        targetPlatform: 'win32',
        knownRemotePlatform: null,
        status: {
          driver: true,
          accessibility: null,
          screenRecording: null,
          sessionType: null,
          desktop: null,
        },
      })
      expect(windowsHtml).toContain('Nothing to allow')
      expect(windowsHtml).not.toContain('Accessibility')
      expect(windowsHtml).not.toContain('Screen Recording')
      expect(windowsHtml).not.toContain(MAC_PERMISSION_NOTE)
    })

    it('shows the macOS permission note for remote macOS hosts from non-macOS clients only when permissions are present', async () => {
      const remoteMacHtml = await renderForPlatform('linux', {
        remote: true,
        targetPlatform: 'darwin',
        knownRemotePlatform: 'darwin',
        hostName: 'Studio Mac',
        status: {
          driver: true,
          accessibility: 'granted',
          screenRecording: 'denied',
          sessionType: null,
          desktop: null,
        },
      })
      expect(remoteMacHtml).toContain('Accessibility')
      expect(remoteMacHtml).toContain('Screen Recording')
      expect(remoteMacHtml).toContain(MAC_PERMISSION_NOTE)

      const remoteMacUnavailableHtml = await renderForPlatform('linux', {
        remote: true,
        targetPlatform: 'darwin',
        knownRemotePlatform: 'darwin',
        hostName: 'Studio Mac',
        status: null,
        statusFailed: true,
      })
      expect(remoteMacUnavailableHtml).toContain('Could not read permissions from Studio Mac.')
      expect(remoteMacUnavailableHtml).not.toContain('Accessibility')
      expect(remoteMacUnavailableHtml).not.toContain(MAC_PERMISSION_NOTE)
    })
  })
})
