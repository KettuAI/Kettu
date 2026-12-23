// What a plugin's setting points to on this computer: a folder or file that has to be there, or
// an agent or model provider the user has. And keeping what it was set to.

import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { Platform } from '@shared/platform'
import { sameSettingValue, type PluginSettingReach } from '@shared/plugin-settings'
import { effectiveSetting, type PluginSetting, type PluginSettingValue } from '@shared/plugins'
import { t } from '../i18n'
import { chosenReal, type ChosenTarget } from '../plugin-runtime/chosen-place'
import type { PluginRecord } from './store'

export interface SettingTargets {
  homeDir: string
  platform: Platform
  hasAgent(id: string): boolean
  hasProvider(id: string): boolean
}

/** A path with a leading `~` as the whole path. */
export function wholePath(value: string, homeDir: string): string {
  return value === '~' || /^~[\\/]/.test(value) ? path.join(homeDir, value.slice(1)) : value
}

/** Why a value that fits a setting points to nothing here; null when it does not or is empty. */
export async function settingTargetError(
  setting: PluginSetting,
  value: PluginSettingValue,
  { homeDir, hasAgent, hasProvider }: SettingTargets,
): Promise<string | null> {
  if (value === '' || value === null) return null
  if ((setting.type === 'folder' || setting.type === 'file') && typeof value === 'string') {
    const found = await stat(wholePath(value, homeDir)).catch(() => null)
    if (setting.type === 'folder') {
      return found?.isDirectory() ? null : t('plugins.setting.noFolder', { path: value })
    }
    return found?.isFile() ? null : t('plugins.setting.noFile', { path: value })
  }
  if (setting.type === 'agent' && typeof value === 'string') {
    return hasAgent(value) ? null : t('plugins.setting.noAgent', { id: value })
  }
  if (setting.type === 'model' && typeof value === 'object' && !Array.isArray(value)) {
    if ('agent' in value) {
      return hasAgent(value.agent) ? null : t('plugins.setting.noAgent', { id: value.agent })
    }
    return hasProvider(value.provider)
      ? null
      : t('plugins.setting.noProvider', { id: value.provider })
  }
  return null
}

/**
 * Keeps a setting's new value, or with null goes back to its default; false when it holds that
 * already. An address, a folder and a file are kept even when they are the default, since only one
 * the user saved opens to the plugin.
 */
export function keepValue(
  record: PluginRecord,
  setting: PluginSetting,
  value: PluginSettingValue,
): boolean {
  const { values } = record
  const opens = setting.type === 'url' || isPathSetting(setting)
  const unsaved = opens && values[setting.key] === undefined && value !== ''
  if (!unsaved && sameSettingValue(effectiveSetting(setting, values[setting.key]), value)) {
    return false
  }
  if (value === null) delete values[setting.key]
  else values[setting.key] = value
  return true
}

type PathSetting = PluginSetting & { type: 'folder' | 'file' }

const isPathSetting = (setting: PluginSetting): setting is PathSetting =>
  setting.type === 'folder' || setting.type === 'file'

/**
 * Keeps where the folder or file the user chose really is, which is what opens to the plugin's
 * file calls; false when that is how it was.
 */
export async function keepChosen(
  record: PluginRecord,
  setting: PluginSetting,
  value: PluginSettingValue,
  { homeDir, platform }: SettingTargets,
): Promise<boolean> {
  if (!isPathSetting(setting)) return false
  const { key, type } = setting
  const held = typeof value === 'string' ? wholePath(value, homeDir) : ''
  const real = held === '' ? undefined : await chosenReal(type, held, homeDir, platform)
  const before = record.chosen?.[key]
  if (real === before) return false
  const chosen = { ...record.chosen }
  if (real === undefined) delete chosen[key]
  else chosen[key] = real
  record.chosen = chosen
  return true
}

/** What a `folder` or `file` setting holds, for the plugin's file calls. */
export function chosenOf(
  record: PluginRecord | undefined,
  key: string,
  homeDir: string,
): ChosenTarget {
  const setting = record?.contents.settings.find((item) => item.key === key)
  if (!record || !setting || !isPathSetting(setting)) {
    throw new Error(`The plugin declares no folder or file setting "${key.slice(0, 100)}"`)
  }
  const value = effectiveSetting(setting, record.values[key])
  const held = typeof value === 'string' ? wholePath(value, homeDir) : ''
  return {
    type: setting.type,
    path: held,
    real: record.values[key] === undefined ? undefined : record.chosen?.[key],
  }
}

/** What each `folder` and `file` setting that holds something opens, for the plugin's page. */
export function reachOf(record: PluginRecord): Record<string, PluginSettingReach> {
  const reach: Record<string, PluginSettingReach> = {}
  for (const { key } of record.contents.settings.filter(isPathSetting)) {
    const { path: held, real } = chosenOf(record, key, '')
    if (held !== '')
      reach[key] = real === undefined ? 'unchosen' : real === null ? 'nothing' : 'open'
  }
  return reach
}
