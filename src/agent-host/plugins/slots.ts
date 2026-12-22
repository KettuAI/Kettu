// The entries a manifest puts into content slots, one list for every slot. An entry for a slot, or
// with a field or an icon, that a later Kettu may add is reported and passed over; one that is
// wrong for the slot it names refuses the package, with the field.

import { networkDomain } from '@shared/plugin-permissions'
import {
  isPluginSlot,
  PLUGIN_SLOT_ENTRY_ID,
  PLUGIN_SLOT_LIMITS,
  PLUGIN_SLOTS,
  readPluginIcon,
  slotHolds,
  type PluginSlotDecl,
  type PluginSlotId,
  type PluginSlotWhen,
} from '@shared/plugin-slots'
import { isPluginViewIcon, type PluginViewDecl } from '@shared/plugin-views'
import { parseSvgIcon, SVG_ICON_BYTES, SvgIconError } from '@shared/svg-icon'
import { t } from '../i18n'
import { badField, isRecord, packagePath, refusal, shortTexts } from './manifest-fields'
import type { PackageFile } from './package'

const SLOT_FIELDS = new Set(['slot', 'id', 'title', 'description', 'icon', 'view', 'when'])
const CONDITION = /^[A-Za-z0-9*][\w.*-]*$/

/** An entry as the manifest has it: an icon of the package's own is still the file's path. */
export interface ManifestSlot extends PluginSlotDecl {
  iconFile?: string
}

/** The conditions an entry shows under; one this Kettu does not know is reported and left out. */
function conditions(
  value: unknown,
  at: string,
  slot: PluginSlotId,
  id: string,
  warnings: string[],
): PluginSlotWhen {
  if (value === undefined) return {}
  if (!isRecord(value)) throw badField(at)
  const known: readonly string[] = PLUGIN_SLOTS[slot].when
  const out: PluginSlotWhen = {}
  for (const [name, values] of Object.entries(value)) {
    if (!known.includes(name)) {
      warnings.push(t('plugins.warn.slotWhen', { entry: id, name: name.slice(0, 100) }))
      continue
    }
    if (!Array.isArray(values) || values.length === 0) throw badField(`${at}.${name}`)
    out[name] = values.map((item: unknown) => {
      const fits =
        typeof item === 'string' &&
        item.length <= PLUGIN_SLOT_LIMITS.condition &&
        (name === 'hosts' ? networkDomain(`network:${item}`) !== null : CONDITION.test(item))
      if (!fits) throw badField(`${at}.${name}`)
      return item
    })
  }
  return out
}

/**
 * Reads the `slots` of a manifest, or of a package that is stored, whose own icons are already
 * drawings. `views` are the views the package declares, which an entry that holds one names.
 */
export function parseSlots(
  value: unknown,
  where: string,
  views: readonly PluginViewDecl[],
  warnings: string[],
  stored = false,
): ManifestSlot[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw badField(where)
  const ids = new Set<string>()
  return value.flatMap((raw: unknown, index): ManifestSlot[] => {
    const at = `${where}[${index}]`
    if (!isRecord(raw)) throw badField(at)
    const { slot, id } = raw
    if (typeof slot !== 'string') throw badField(`${at}.slot`)
    if (typeof id !== 'string' || !PLUGIN_SLOT_ENTRY_ID.test(id) || ids.has(id)) {
      throw badField(`${at}.id`)
    }
    ids.add(id)
    if (!isPluginSlot(slot)) {
      warnings.push(t('plugins.warn.slot', { entry: id, slot: slot.slice(0, 100) }))
      return []
    }
    for (const key of Object.keys(raw)) {
      const read = SLOT_FIELDS.has(key) && (key !== 'view' || slotHolds(slot) === 'view')
      if (!read) {
        warnings.push(t('plugins.warn.slotField', { entry: id, field: key.slice(0, 100) }))
      }
    }
    const title = shortTexts(raw.title, `${at}.title`, PLUGIN_SLOT_LIMITS.title)
    if (Object.values(title).every((text) => text.trim() === '')) throw badField(`${at}.title`)
    const decl: ManifestSlot = { slot, id, title }
    const description = shortTexts(
      raw.description,
      `${at}.description`,
      PLUGIN_SLOT_LIMITS.description,
    )
    if (Object.keys(description).length > 0) decl.description = description
    if (raw.icon !== undefined) {
      const file = !stored && typeof raw.icon === 'string' ? packagePath(raw.icon) : null
      const icon = stored || isPluginViewIcon(raw.icon) ? readPluginIcon(raw.icon) : null
      if (icon !== null) decl.icon = icon
      else if (file !== null) decl.iconFile = file
      else warnings.push(t('plugins.warn.slotIcon', { entry: id }))
    }
    if (slotHolds(slot) === 'view') {
      const view = views.find((item) => item.id === raw.view)
      if (!view) throw refusal(t('plugins.slotView', { entry: id, slot }))
      if (view.page) throw refusal(t('plugins.slotPageView', { entry: id, view: view.id }))
      decl.view = view.id
    }
    const when = conditions(raw.when, `${at}.when`, slot, id, warnings)
    if (Object.keys(when).length > 0) decl.when = when
    return [decl]
  })
}

/** The entries with the drawings of their own icons, each read from its file in the package. */
export function withIcons(
  slots: readonly ManifestSlot[],
  files: readonly PackageFile[],
  warnings: string[],
): PluginSlotDecl[] {
  return slots.map(({ iconFile, ...decl }): PluginSlotDecl => {
    if (iconFile === undefined) return decl
    const file = files.find((item) => item.path === iconFile)
    const leftOut = (reason: string): PluginSlotDecl => {
      warnings.push(t('plugins.warn.slotIconFile', { path: iconFile, reason }))
      return decl
    }
    if (!file) return leftOut(t('plugins.reason.icon.missing'))
    try {
      if (file.data.length > SVG_ICON_BYTES) throw new SvgIconError('tooLarge')
      return { ...decl, icon: parseSvgIcon(file.data.toString('utf8')) }
    } catch (error) {
      if (!(error instanceof SvgIconError)) throw error
      const kb = SVG_ICON_BYTES / 1024
      return leftOut(t(`plugins.reason.icon.${error.problem}`, { what: error.what, kb }))
    }
  })
}
