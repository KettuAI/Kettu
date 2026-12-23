import { pluginOfCaller, pluginOfStarter } from '@shared/plugin-caller'
import { pluginText } from '@shared/plugins'
import { i18n } from '@renderer/lib/i18n'
import { usePluginSurfaces, usePluginSurfacesStore, type HostSurfaces } from './plugin-surfaces'

function nameIn(surfaces: HostSurfaces | undefined, who: string | null): string | null {
  const id = who === null ? null : (pluginOfStarter(who) ?? pluginOfCaller(who))
  if (id === null) return null
  const own = surfaces?.names[id]
  return own
    ? pluginText(own.titles, own.title, i18n.language)
    : i18n.t(surfaces?.loaded ? 'common:removedPlugin' : 'common:somePlugin')
}

/** The plugin's name where a plugin stands in a session's place: who made or holds something. */
export function pluginNameOf(who: string | null, hostId: string | null): string | null {
  return nameIn(usePluginSurfacesStore.getState().byHost[hostId ?? ''], who)
}

/** The same, kept current; null for anyone but a plugin. */
export function usePluginNames(hostId: string | null): (who: string | null) => string | null {
  const surfaces = usePluginSurfaces(hostId)
  return (who) => nameIn(surfaces, who)
}
