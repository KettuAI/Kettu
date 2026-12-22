// The settings catalog's rows for what plugins declare: one for each kind of row, whose item names
// the plugin and its setting.

import { pluginSettingRow } from './plugin-setting-rows'
import { settingFromScalar, settingScalar, settingTakes } from './plugin-settings'
import type {
  CatalogContext,
  CatalogEntry,
  CatalogPlugin,
  CatalogPluginSetting,
  SettingOption,
} from './settings-catalog'

/** The plugin and the setting a plugin row's item names, `pluginId:key`; null when none does. */
function pluginSettingOf(
  ctx: CatalogContext,
  item: string | null,
): { plugin: CatalogPlugin; setting: CatalogPluginSetting } | null {
  const at = item?.indexOf(':') ?? -1
  if (item === null || at < 0) return null
  const plugin = ctx.plugins.find((each) => each.id === item.slice(0, at))
  const setting = plugin?.settings.find((each) => each.key === item.slice(at + 1))
  return plugin && setting ? { plugin, setting } : null
}

/** A row of the plugin settings: one entry per kind of row, for the settings that are of it. */
function pluginSetting(
  id: NonNullable<ReturnType<typeof pluginSettingRow>>,
  rest: Pick<CatalogEntry, 'kind'> & Partial<CatalogEntry>,
): CatalogEntry {
  return {
    section: 'marketplace',
    row: 'setting',
    // Never read: `literal` gives the plugin's own words.
    name: 'sections.marketplace',
    part: 'host',
    plugins: 'closed',
    item: 'plugin',
    store: 'plugin',
    on: (ctx, item) => {
      const found = pluginSettingOf(ctx, item)
      return found !== null && pluginSettingRow(found.setting.type) === id
    },
    literal: (ctx, item) => {
      const found = pluginSettingOf(ctx, item)
      return {
        name: found?.setting.title ?? '',
        ...(found?.setting.description ? { description: found.setting.description } : {}),
      }
    },
    target: (item) => ({
      item: item?.slice(0, item.indexOf(':')) ?? null,
      row: `setting-${item?.slice(item.indexOf(':') + 1) ?? ''}`,
    }),
    ...rest,
  }
}

export const pluginSettingEntries = (onOff: readonly SettingOption[]) => ({
  'plugins.switch': pluginSetting('plugins.switch', {
    access: 'change',
    kind: 'switch',
    options: onOff,
  }),
  'plugins.choice': pluginSetting('plugins.choice', {
    access: 'change',
    kind: 'choice',
    options: (ctx, item) =>
      (pluginSettingOf(ctx, item)?.setting.options ?? []).map((option) => ({
        value: option.value,
        label: { text: option.title },
      })),
  }),
  'plugins.text': pluginSetting('plugins.text', {
    access: 'change',
    kind: 'text',
    own: (ctx, item) => {
      const setting = pluginSettingOf(ctx, item)?.setting
      if (!setting) return null
      return {
        takes: settingTakes(setting),
        coerce: (value) => {
          const checked = settingFromScalar(setting, value)
          return 'error' in checked
            ? { error: `does not take that. ${checked.error.replace(/\.$/, '')}` }
            : { value: settingScalar(checked.value) }
        },
      }
    },
  }),
  'plugins.path': pluginSetting('plugins.path', { kind: 'path' }),
  'plugins.secret': pluginSetting('plugins.secret', { kind: 'secret' }),
})
