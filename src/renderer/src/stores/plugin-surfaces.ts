import { useEffect } from 'react'
import { create } from 'zustand'
import { pluginsApprove } from '@shared/permission-effects'
import { slotOffered, type PluginSlotDecl, type PluginSlotId } from '@shared/plugin-slots'
import type { PluginActionDecl, PluginViewDecl } from '@shared/plugin-views'
import {
  declaredSettings,
  missingSettings,
  pluginViewRevision,
  type InstalledKettuPlugin,
  type PluginSetting,
  type PluginTexts,
} from '@shared/plugins'
import { hostAt } from '@renderer/lib/host'
import { loadPluginBadges } from './plugin-badges'

/** What a plugin that is on shows outside its own page: its views, panes, Search actions and slots. */
export interface PluginSurface {
  pluginId: string
  /** The package's name, which a tile is picked by when the package has no icon. */
  name: string
  title: string
  titles: PluginTexts
  /** The package's icon as a data URL. */
  icon: string | null
  /** Changes when the plugin is updated, turned off or on, so what it drew starts over. */
  revision: string
  /** Its views that may show outside its own page. */
  views: PluginViewDecl[]
  panes: PluginViewDecl[]
  actions: PluginActionDecl[]
  /** The required settings still empty; while any is, its panes show how to set it up. */
  missing: PluginSetting[]
}

/** A plugin's settings, which Search finds whether the plugin is on or not. */
export interface PluginSettingsSurface {
  pluginId: string
  name: string
  title: string
  titles: PluginTexts
  icon: string | null
  settings: PluginSetting[]
}

/** One entry of a slot, and the plugin it comes from. */
export interface PluginSlotSource {
  decl: PluginSlotDecl
  plugin: PluginSurface
  /** It shows only once the user puts it there. */
  offered: boolean
}

export interface HostSurfaces {
  /** The plugins of the host that show something outside their own page. */
  plugins: PluginSurface[]
  /** The plugins of the host that declare settings. */
  settings: PluginSettingsSurface[]
  /** Every plugin of the host by id, on or off. */
  installed: string[]
  /** What every plugin of the host is called, by its id. */
  names: Record<string, { title: string; titles: PluginTexts }>
  /** What the plugins put into each slot, in the order they were installed. */
  slots: Partial<Record<PluginSlotId, PluginSlotSource[]>>
  /** Whether the rules of one of them approve requests for the user. */
  approve: boolean
  /** Whether the host has answered once; false for a host not read yet, or one that failed. */
  loaded: boolean
}

interface PluginSurfacesStore {
  /** By host id, '' for this computer. */
  byHost: Record<string, HostSurfaces>
}

const NOT_READ: HostSurfaces = {
  plugins: [],
  settings: [],
  installed: [],
  names: {},
  slots: {},
  approve: false,
  loaded: false,
}

export const usePluginSurfacesStore = create<PluginSurfacesStore>()(() => ({ byHost: {} }))

const keyOf = (hostId: string | null): string => hostId ?? ''

/** The plugins of a host that are on and show something outside their own page. */
export function surfacesOf(plugins: readonly InstalledKettuPlugin[]): PluginSurface[] {
  return plugins.flatMap((plugin): PluginSurface[] => {
    const { contents } = plugin
    if (!plugin.enabled || !contents.script) return []
    const views = contents.views.filter((view) => !view.page)
    const actions = contents.actions ?? []
    const slots = contents.slots ?? []
    if (views.length === 0 && actions.length === 0 && slots.length === 0) return []
    return [
      {
        pluginId: plugin.id,
        name: contents.name,
        title: contents.title,
        titles: contents.titles,
        icon: contents.icon,
        revision: pluginViewRevision(plugin),
        views,
        panes: contents.views.filter((view) => view.pane),
        actions,
        missing: missingSettings(plugin),
      },
    ]
  })
}

function slotsOf(
  plugins: readonly InstalledKettuPlugin[],
  surfaces: readonly PluginSurface[],
): HostSurfaces['slots'] {
  const slots: HostSurfaces['slots'] = {}
  for (const plugin of surfaces) {
    const declared = plugins.find((item) => item.id === plugin.pluginId)?.contents.slots ?? []
    for (const decl of declared) {
      ;(slots[decl.slot] ??= []).push({ decl, plugin, offered: slotOffered(decl, declared) })
    }
  }
  return slots
}

function settingsOf(plugins: readonly InstalledKettuPlugin[]): PluginSettingsSurface[] {
  return plugins
    .filter((plugin) => declaredSettings(plugin.contents).length > 0)
    .map(({ id, contents }) => ({
      pluginId: id,
      name: contents.name,
      title: contents.title,
      titles: contents.titles,
      icon: contents.icon,
      settings: declaredSettings(contents),
    }))
}

const reading = new Map<string, Promise<void>>()
const queued = new Set<string>()

/**
 * Reads a host's plugins again. A host that does not answer keeps what it had, and one never read
 * stays unread, so what is gone is not told from what could not be reached.
 */
export function loadPluginSurfaces(hostId: string | null): Promise<void> {
  const key = keyOf(hostId)
  const running = reading.get(key)
  if (running) {
    queued.add(key)
    return running.then(() => reading.get(key))
  }
  const read = hostAt(hostId, 'plugins.list', undefined)
    .then(
      ({ plugins }) => {
        const surfaces = surfacesOf(plugins)
        const slots = slotsOf(plugins, surfaces)
        if (slots['sidebar.page']) void loadPluginBadges(hostId)
        usePluginSurfacesStore.setState((s) => ({
          byHost: {
            ...s.byHost,
            [key]: {
              plugins: surfaces,
              settings: settingsOf(plugins),
              installed: plugins.map((plugin) => plugin.id),
              slots,
              names: Object.fromEntries(
                plugins.map(({ id, contents: { title, titles } }) => [id, { title, titles }]),
              ),
              approve: pluginsApprove(plugins),
              loaded: true,
            },
          },
        }))
      },
      () => undefined,
    )
    .finally(() => {
      reading.delete(key)
      if (queued.delete(key)) void loadPluginSurfaces(hostId)
    })
  reading.set(key, read)
  return read
}

/** The host said a plugin changed: a host read before is read again. */
export function pluginSurfacesChanged(hostId: string | null): void {
  if (usePluginSurfacesStore.getState().byHost[keyOf(hostId)]?.loaded) {
    void loadPluginSurfaces(hostId)
  }
}

/** How long a host that did not answer is left alone before a part on screen asks it again. */
const ASK_AGAIN_MS = 30_000
const asked = new Map<string, number>()

/** Reads the plugins of a host not read yet, for a part that many places on screen show at once. */
export function ensurePluginSurfaces(hostId: string | null): void {
  const key = keyOf(hostId)
  if (usePluginSurfacesStore.getState().byHost[key]?.loaded || reading.has(key)) return
  const now = performance.now()
  if (now - (asked.get(key) ?? -Infinity) < ASK_AGAIN_MS) return
  asked.set(key, now)
  void loadPluginSurfaces(hostId)
}

const NONE: readonly PluginSlotSource[] = []

/** What the host's plugins put into a slot. */
export function useSlotSources(
  slot: PluginSlotId,
  hostId: string | null,
): readonly PluginSlotSource[] {
  useEffect(() => ensurePluginSurfaces(hostId), [hostId])
  return usePluginSurfacesStore((s) => s.byHost[keyOf(hostId)]?.slots[slot]) ?? NONE
}

/** Whether a plugin's rules approve requests for the user in their own sessions on the host. */
export function usePluginsApprove(hostId: string | null): boolean {
  useEffect(() => ensurePluginSurfaces(hostId), [hostId])
  return usePluginSurfacesStore((s) => s.byHost[keyOf(hostId)]?.approve ?? false)
}

/**
 * The host's plugins that show something outside their own page, read when first asked for and kept current by
 * the host's own word; `loaded` tells a host not read yet from one without any.
 */
export function usePluginSurfaces(hostId: string | null): HostSurfaces {
  const surfaces = usePluginSurfacesStore((s) => s.byHost[keyOf(hostId)])
  const read = !!surfaces
  useEffect(() => {
    if (!read) void loadPluginSurfaces(hostId)
  }, [hostId, read])
  return surfaces ?? NOT_READ
}
