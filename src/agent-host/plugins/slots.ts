// The entries a manifest puts into content slots, one list for every slot. An entry for a slot, or
// with a field or an icon, that a later Kettu may add is reported and passed over; one that is
// wrong for the slot it names refuses the package, with the field.

import { networkDomain } from '@shared/plugin-permissions'
import {
  isPluginSlot,
  PLUGIN_MENU_PLACES,
  PLUGIN_SLOT_ENTRY_ID,
  PLUGIN_SLOT_LIMITS,
  readPluginIcon,
  slotSpec,
  type PluginSlotDecl,
  type PluginSlotId,
  type PluginSlotWhen,
} from '@shared/plugin-slots'
import { isPluginViewIcon, type PluginViewDecl } from '@shared/plugin-views'
import { parseSvgIcon, SVG_ICON_BYTES, SvgIconError } from '@shared/svg-icon'
import { t } from '../i18n'
import { badField, isRecord, packagePath, refusal, shortTexts } from './manifest-fields'
import type { PackageFile } from './package'

const SLOT_FIELDS = new Set(['slot', 'id', 'title', 'description', 'icon', 'view', 'of', 'when'])
const NAME = /^[A-Za-z0-9*][\w.*-]*$/
const EXTENSION = /^[a-z0-9][a-z0-9.+_-]{0,29}$/i
const LANGUAGE = /^[a-z0-9][\w.+#-]{0,39}$/i
/** A type of file, or every type of one kind, such as `image/*`; never every file. */
const MIME = /^[a-z]+\/(?:\*|[a-z0-9][\w.+-]*)$/i

/** An entry as the manifest has it: an icon of the package's own is still the file's path. */
export interface ManifestSlot extends PluginSlotDecl {
  iconFile?: string
}

/** What the rest of the manifest declares that an entry may name or need. */
export interface SlotContext {
  views: readonly PluginViewDecl[]
  /** The names of the tools it gives agents. */
  tools: readonly string[]
  permissions: readonly string[]
}

/** A value of a condition as it is kept, or null for one that does not fit it. */
function conditionValue(slot: PluginSlotId, name: string, value: string): string | null {
  switch (name) {
    case 'hosts':
      return networkDomain(`network:${value}`) === null ? null : value
    case 'extensions': {
      const extension = value.replace(/^\./, '')
      return EXTENSION.test(extension) ? extension : null
    }
    case 'languages':
      return LANGUAGE.test(value) ? value : null
    case 'types':
      return (slot === 'file.preview' ? MIME : NAME).test(value) ? value : null
    default:
      return NAME.test(value) ? value : null
  }
}

/** The values of a condition this Kettu knows all of, which a later one may add to. */
const KNOWN_VALUES: Partial<Record<string, readonly string[]>> = {
  in: PLUGIN_MENU_PLACES,
  of: ['conversation', 'artifact'],
}

/**
 * The conditions an entry shows under; one this Kettu does not know is reported and left out. Null
 * when none of what an entry needs to name is left, which only a later Kettu could show.
 */
function conditions(
  value: unknown,
  at: string,
  slot: PluginSlotId,
  id: string,
  own: SlotContext,
  warnings: string[],
): PluginSlotWhen | null {
  const spec = slotSpec(slot)
  const out: PluginSlotWhen = {}
  let unknown = false
  if (value !== undefined && !isRecord(value)) throw badField(at)
  for (const [name, values] of Object.entries(value ?? {})) {
    if (!spec.when.includes(name)) {
      warnings.push(t('plugins.warn.slotWhen', { entry: id, name: name.slice(0, 100) }))
      continue
    }
    if (
      !Array.isArray(values) ||
      values.length === 0 ||
      values.length > PLUGIN_SLOT_LIMITS.conditions
    ) {
      throw badField(`${at}.${name}`)
    }
    const kept = values.flatMap((item: unknown) => {
      const fits =
        typeof item === 'string' && item.length <= PLUGIN_SLOT_LIMITS.condition
          ? conditionValue(slot, name, item)
          : null
      if (fits === null) throw badField(`${at}.${name}`)
      if (name === 'tools' && !own.tools.includes(fits)) {
        throw refusal(t('plugins.slotTool', { entry: id, tool: fits }))
      }
      if (KNOWN_VALUES[name]?.includes(fits) === false) {
        warnings.push(t('plugins.warn.slotWhen', { entry: id, name: `${name}: ${fits}` }))
        return []
      }
      return [fits]
    })
    if (kept.length > 0) out[name] = kept
    else unknown = true
  }
  if (unknown) return null
  if (spec.needs && !spec.needs.some((name) => out[name] !== undefined)) {
    const names = spec.needs.map((name) => `when.${name}`).join(', ')
    throw refusal(t('plugins.slotNeeds', { entry: id, slot, names }))
  }
  if (out.in?.includes('session') && !own.permissions.includes('sessions.summary')) {
    throw refusal(t('plugins.slotPermission', { entry: id, permission: 'sessions.summary' }))
  }
  return out
}

/** Reads one entry; null for one that only a later Kettu could show. */
function parseEntry(
  raw: unknown,
  at: string,
  taken: ReadonlySet<string>,
  own: SlotContext,
  warnings: string[],
  stored: boolean,
): { id: string; decl: ManifestSlot | null } {
  if (!isRecord(raw)) throw badField(at)
  const { slot, id } = raw
  if (typeof slot !== 'string') throw badField(`${at}.slot`)
  if (typeof id !== 'string' || !PLUGIN_SLOT_ENTRY_ID.test(id) || taken.has(id)) {
    throw badField(`${at}.id`)
  }
  if (!isPluginSlot(slot)) {
    warnings.push(t('plugins.warn.slot', { entry: id, slot: slot.slice(0, 100) }))
    return { id, decl: null }
  }
  const { holds, opens } = slotSpec(slot)
  for (const key of Object.keys(raw)) {
    const read =
      SLOT_FIELDS.has(key) &&
      (key !== 'view' || holds === 'view' || opens) &&
      (key !== 'of' || holds !== 'notice')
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
  if (holds === 'view' || (opens && raw.view !== undefined)) {
    const view = own.views.find((item) => item.id === raw.view)
    if (!view) throw refusal(t('plugins.slotView', { entry: id, slot }))
    if (view.page) throw refusal(t('plugins.slotPageView', { entry: id, view: view.id }))
    decl.view = view.id
  }
  if (raw.of !== undefined && slot !== 'sidebar.page' && holds !== 'notice') {
    if (typeof raw.of !== 'string' || raw.of === id) throw badField(`${at}.of`)
    decl.of = raw.of
  }
  if (holds === 'notice' && !own.permissions.includes('system.notify')) {
    throw refusal(t('plugins.slotNotice', { entry: id, permission: 'system.notify' }))
  }
  const when = conditions(raw.when, `${at}.when`, slot, id, own, warnings)
  if (when === null) return { id, decl: null }
  if (Object.keys(when).length > 0) decl.when = when
  return { id, decl }
}

/** The entries but those that are another way to one that is not among them, reported each. */
function withTheirOthers(entries: readonly ManifestSlot[], warnings: string[]): ManifestSlot[] {
  let kept = [...entries]
  for (let before = -1; before !== kept.length;) {
    before = kept.length
    const ids = new Set(kept.map(({ id }) => id))
    kept = kept.filter(({ id, of }) => {
      if (of === undefined || ids.has(of)) return true
      warnings.push(t('plugins.warn.slotOf', { entry: id, other: of.slice(0, 40) }))
      return false
    })
  }
  return kept
}

/**
 * Reads the `slots` of a manifest, or of a package that is stored, whose own icons are already
 * drawings. Of a stored one, an entry that no longer reads is left out alone.
 */
export function parseSlots(
  value: unknown,
  where: string,
  own: SlotContext,
  warnings: string[],
  stored = false,
): ManifestSlot[] {
  if (value === undefined) return []
  const { entries: most } = PLUGIN_SLOT_LIMITS
  if (!Array.isArray(value) || (!stored && value.length > most)) throw badField(where)
  const ids = new Set<string>()
  const entries = value.slice(0, most).flatMap((raw: unknown, index): ManifestSlot[] => {
    try {
      const { id, decl } = parseEntry(raw, `${where}[${index}]`, ids, own, warnings, stored)
      ids.add(id)
      return decl ? [decl] : []
    } catch (error) {
      if (stored) return []
      throw error
    }
  })
  // One the manifest never names is a mistake; one that was passed over takes those with it.
  for (const { id, of } of stored ? [] : entries) {
    if (of !== undefined && !ids.has(of)) {
      throw refusal(t('plugins.slotOf', { entry: id, other: of.slice(0, 40) }))
    }
  }
  return withTheirOthers(entries, warnings)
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
