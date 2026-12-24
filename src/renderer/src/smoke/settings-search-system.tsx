// Settings on a computer of another system than the tests' own, to search it as its user would.
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { vi } from 'vitest'
import type { StoreApi } from 'zustand'
import type { Platform } from '@shared/platform'
import type { HostInfo } from '@shared/remote/host-admin'
import type { ClientParts } from '@renderer/features/settings/pages'
import type { HostScope } from '@renderer/stores/host-scope'

/** What a user of any system may look for, in English and in Chinese. */
export const SYSTEM_WORDS = [
  ['Finder', '访达'],
  ['Dock', '程序坞'],
  ['Spotlight', '聚焦'],
  ['registry', '注册表'],
  ['tray', '托盘'],
  ['taskbar', '任务栏'],
  ['menu bar', '菜单栏'],
  ['open at login', '登录时启动'],
  ['notch', '刘海'],
  ['Ctrl+C', '复制'],
] as const

/** The system is read as the modules load, so nothing of the app may be imported before this. */
export async function settingsOn(platform: Platform, webHost?: Platform) {
  const client = webHost ? 'web' : 'desktop'
  Object.assign(window.kettu, { platform, client, hostPlatform: () => webHost ?? platform })
  vi.resetModules()
  const { applyLanguage, i18n } = await import('@renderer/lib/i18n')
  const { SettingsContent } = await import('@renderer/features/settings/settings-page')
  const { useClientParts, useSettingsSections } = await import('@renderer/features/settings/pages')
  const { HostScopeContext, LOCAL_SCOPE, hostScope } = await import('@renderer/stores/host-scope')
  const { useSettingsStore } = await import('@renderer/stores/settings')
  const { useHostsStore } = await import('@renderer/stores/hosts')
  const { openSettings } = await import('@renderer/stores/view')
  const { CATALOG, platformKey } = await import('@shared/settings-catalog')
  const { seedStores, settle } = await import('./fixtures')

  const seed = (locale: 'en' | 'zh-CN' = 'en', appIcon: 'ink' | 'kettu' = 'ink') => {
    applyLanguage(locale)
    seedStores()
    // Another icon than the bundle's own, so that a Mac has the row that writes it there.
    useSettingsStore.setState(({ settings }) => ({
      settings: { ...settings, appearance: { ...settings.appearance, appIcon } },
    }))
  }

  // The catalog's keys are plain strings, which the typed `t` does not take.
  const say = (key: string) =>
    (i18n.t as (key: string, options: object) => string)(key, { ns: 'settings' })

  /** The names of the rows only some systems have, as each system writes them. */
  const limitedNames = () =>
    new Set(
      Object.values(CATALOG)
        .filter((entry) => entry.systems)
        .flatMap((entry) =>
          (['darwin', 'win32', 'linux'] as const).map((system) =>
            say(platformKey(entry.name, system)),
          ),
        ),
    )

  const controllable = (scope: HostScope) =>
    (scope.useInfoStore as unknown as StoreApi<{ info: HostInfo | null }>).setState({
      info: { computerUse: true } as HostInfo,
    })

  return {
    seed,
    /** Makes a paired computer one of `system` that can be controlled. */
    pair(hostId: string, system: Platform) {
      useHostsStore.setState(({ status }) => ({
        status: status && {
          ...status,
          hosts: (status.hosts ?? []).map((h) =>
            h.id === hostId ? { ...h, platform: system } : h,
          ),
        },
      }))
      controllable(hostScope(hostId))
    },
    /** Makes the computer a browser is connected to one that can be controlled. */
    connect: () => controllable(LOCAL_SCOPE),
    /** The rows each query finds: every one, and of them those only some systems have. */
    async search(queries: readonly string[]) {
      openSettings('general')
      const view = render(<SettingsContent />)
      await settle()
      const field = view.getByRole('textbox', { name: i18n.t('settings:page.search') })
      const names = limitedNames()
      const all: Record<string, string[]> = {}
      const limited: Record<string, string[]> = {}
      for (const query of queries) {
        act(() => void fireEvent.change(field, { target: { value: query } }))
        const found = [...view.container.querySelectorAll('.k-result b')].map(
          (name) => name.textContent,
        )
        all[query] = found
        const some = found.filter((name) => names.has(name))
        if (some.length > 0) limited[query] = some
      }
      cleanup()
      return { all, limited }
    },
    /** The rows of the page that only some systems have, by their settings. */
    limitedRows(hostId: string | null = null): string[] {
      let ids: string[] = []
      // As the page does, this client's parts are read outside the chosen host.
      const Rows = ({ client }: { client: ClientParts }) => {
        ids = useSettingsSections(client)
          .flat()
          .flatMap((section) => section.rows.map((row) => row.setting))
          .filter((id) => CATALOG[id].systems)
        return null
      }
      const Page = () => (
        <HostScopeContext.Provider value={hostId === null ? LOCAL_SCOPE : hostScope(hostId)}>
          <Rows client={useClientParts()} />
        </HostScopeContext.Provider>
      )
      render(<Page />)
      cleanup()
      return [...new Set(ids)].sort()
    },
  }
}
