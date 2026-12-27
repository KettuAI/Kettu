// Content slots: the places of the interface that hold a list of like things, such as the sidebar's
// pages or the buttons on a message. A plugin declares what it puts there in one list, `slots`, and
// Kettu draws its entries beside its own with the same fields. A slot is named `<region>.<part>`;
// the region is the one a theme styles. What an entry holds is its slot's: a view of the plugin, an
// action its script runs on a click, a short line its script sets, answers its script gives, or a
// kind of notification it sends.
// What passes between a window and a script about an entry is in `plugin-slot-content.ts`.

import { artifactFileType } from './artifact-files'
import type { ArtifactTypeName } from './artifact-types'
import { domainCovers } from './plugin-permissions'
import { readSvgIcon, type SvgIcon } from './svg-icon'
import {
  isPluginViewIcon,
  type PluginViewIcon,
  type PluginViewParams,
  type PluginViewTone,
} from './plugin-views'

/**
 * What an entry holds. `view`: one of the plugin's views. `action`: a button or a menu item its
 * script answers. `item`: a line its script sets, with a figure or how far something is. `source`:
 * rows for what the user searches. `format`: a file made of what the user exports. `notice`: a kind
 * of notification its script names in `system.notify`, for the user to choose what it does.
 */
export type PluginSlotHolds = 'view' | 'action' | 'item' | 'source' | 'format' | 'notice'

interface SlotSpec {
  holds: PluginSlotHolds
  /** The conditions `when` may name for it. */
  when: readonly string[]
  /** The conditions an entry has to name one of, since without any it would take everything. */
  needs?: readonly string[]
  /** An entry may name a view that a click opens, in place of asking the script. */
  opens?: true
  /** It is a way into the plugin. A feature gets one; more are offered for the user to put there. */
  door?: true
  /** Nothing shows here on its own: Kettu offers it, and the user puts it there. */
  offered?: true
  /** Only the desktop app has the place. */
  desktop?: true
}

/** Every slot this Kettu has. An entry for one it does not know is reported and passed over. */
export const PLUGIN_SLOTS = {
  /** A page of the sidebar, whose view fills the main area. */
  'sidebar.page': { holds: 'view', when: [], door: true },
  /** A button in the window's top bar. */
  'topbar.action': { holds: 'action', when: [], opens: true, door: true, offered: true },
  /** A line in the row under the composer, for the session it is in. */
  'statusbar.item': { holds: 'item', when: [], opens: true, door: true },
  /** Rows of a session's board, under Status. */
  'board.status': { holds: 'item', when: [], opens: true, door: true },
  /** A tile of the menu bar's panel. */
  'tray.widget': {
    holds: 'item',
    when: [],
    opens: true,
    door: true,
    offered: true,
    desktop: true,
  },
  /** A line of the island at the notch. */
  'island.item': {
    holds: 'item',
    when: [],
    opens: true,
    door: true,
    offered: true,
    desktop: true,
  },
  /** A card of Overview. */
  'overview.card': { holds: 'view', when: [], door: true },
  /** A card of the Usage page. */
  'usage.card': { holds: 'view', when: [], door: true },
  /** A button on a message and on the bar over selected text. */
  'message.action': { holds: 'action', when: ['from', 'on'] },
  /** A button in the composer, for the draft. */
  'composer.action': { holds: 'action', when: [] },
  /** A button in the artifact viewer. */
  'artifact.action': { holds: 'action', when: ['types'] },
  /** A button in the built-in browser's bar. */
  'browser.action': { holds: 'action', when: ['hosts'] },
  /** An item of the menu of a session, a project, a message or the composer's plus. */
  'menu.item': { holds: 'action', when: ['in'], needs: ['in'] },
  /** How a call of one of the plugin's own tools is drawn in a thread. */
  'thread.tool-card': { holds: 'view', when: ['tools'], needs: ['tools'] },
  /** How a file is shown in the Files panel. */
  'file.preview': { holds: 'view', when: ['extensions', 'types'], needs: ['extensions', 'types'] },
  /** How a code block of a language is drawn in a reply. */
  'code.fence': { holds: 'view', when: ['languages'], needs: ['languages'] },
  /** A format to export a conversation or an artifact in. */
  'export.format': { holds: 'format', when: ['of', 'types'] },
  /** Results of its own in Search. */
  'search.source': { holds: 'source', when: [] },
  /** A kind of notification, listed in Settings beside Kettu's own. */
  'notice.kind': { holds: 'notice', when: [], desktop: true },
} as const satisfies Record<string, SlotSpec>

export type PluginSlotId = keyof typeof PLUGIN_SLOTS
export const PLUGIN_SLOT_IDS = Object.keys(PLUGIN_SLOTS) as PluginSlotId[]

export function isPluginSlot(value: unknown): value is PluginSlotId {
  return typeof value === 'string' && Object.hasOwn(PLUGIN_SLOTS, value)
}

export function slotSpec(slot: PluginSlotId): SlotSpec {
  return PLUGIN_SLOTS[slot]
}

/** What a slot's entry holds. */
export function slotHolds(slot: PluginSlotId): PluginSlotHolds {
  return PLUGIN_SLOTS[slot].holds
}

/** An entry's id in a manifest, which also names what wakes the plugin when it runs. */
export const PLUGIN_SLOT_ENTRY_ID = /^[a-z][a-z0-9-]{0,39}$/
const PLUGIN_SLOT_TRIGGER = 'slot:'

/** What a script is told of the entry that wakes it: `slot:` and its id. */
export function slotTrigger(entryId: string): string {
  return `${PLUGIN_SLOT_TRIGGER}${entryId}`
}

export const PLUGIN_SLOT_LIMITS = {
  /** Entries one plugin declares, for all slots together. */
  entries: 100,
  title: 60,
  description: 200,
  /** The values of one condition. */
  conditions: 100,
  /** The longest value of a condition, such as a domain. */
  condition: 253,
  /** The text of a message or a selection an action gets, in characters; a longer one is cut. */
  text: 150_000,
  subjectTitle: 300,
  url: 8_000,
  toast: 300,
  /** The largest number a badge counts to; the interface may show less, such as `99+`. */
  badge: 999_999,
} as const

/** An icon by the name of one of Kettu's, or the plugin's own drawing. */
export type PluginIcon = PluginViewIcon | SvgIcon

/** An icon as it is stored or as a host sent it; null for one that is not one. */
export function readPluginIcon(value: unknown): PluginIcon | null {
  return isPluginViewIcon(value) ? value : readSvgIcon(value)
}

/** The conditions of an entry, by name; each is met by any of its values. */
export type PluginSlotWhen = Record<string, string[]>

/** What a manifest declares of one entry of a slot. */
export interface PluginSlotDecl {
  slot: PluginSlotId
  id: string
  /** By language tag, such as `en` and `zh-CN`; at least one. */
  title: Record<string, string>
  description?: Record<string, string>
  icon?: PluginIcon
  /** The view an entry that holds one shows, or a click on another opens. */
  view?: string
  /** The entry this is another way to, by its id: it is only offered. */
  of?: string
  when?: PluginSlotWhen
}

/**
 * Whether an entry is only offered, for the user to put it there, of the entries its plugin
 * declares: its slot takes nothing on its own, it says it is another way to one of them, or another
 * already leads to the same view. A page of the sidebar is always the first way to its view.
 */
export function slotOffered(decl: PluginSlotDecl, all: readonly PluginSlotDecl[]): boolean {
  if (decl.slot === 'sidebar.page') return false
  if (slotSpec(decl.slot).offered || decl.of !== undefined) return true
  if (!slotSpec(decl.slot).door || decl.view === undefined) return false
  const ways = all.filter(
    (other) =>
      other.view === decl.view &&
      other.of === undefined &&
      slotSpec(other.slot).door &&
      !slotSpec(other.slot).offered,
  )
  const first = ways.find((other) => other.slot === 'sidebar.page') ?? ways[0]
  return first !== undefined && first.id !== decl.id
}

/** What an entry's conditions are checked against, by the names `when` uses. */
export interface PluginSlotFacts {
  from?: 'user' | 'agent'
  on?: 'message' | 'selection'
  types?: string
  hosts?: string
  in?: PluginMenuPlace
  tools?: string
  /** A file's name, which an extension is the end of. */
  extensions?: string
  languages?: string
  of?: 'conversation' | 'artifact'
}

/** The menus an item may stand in. */
export const PLUGIN_MENU_PLACES = ['session', 'project', 'message', 'composer'] as const
export type PluginMenuPlace = (typeof PLUGIN_MENU_PLACES)[number]

/** Whether a condition's value is met by what is in front of the user. */
function meets(name: string, value: string, fact: string): boolean {
  switch (name) {
    case 'hosts':
      return domainCovers(value, fact)
    case 'extensions':
      return fact.toLowerCase().endsWith(`.${value.toLowerCase()}`)
    case 'languages':
      return value.toLowerCase() === fact.toLowerCase()
    case 'types':
      return value.endsWith('/*') ? fact.startsWith(value.slice(0, -1)) : value === fact
    default:
      return value === fact
  }
}

/** Whether an entry shows for what is in front of the user; one without conditions always does. */
export function slotShows(decl: Pick<PluginSlotDecl, 'when'>, facts: PluginSlotFacts): boolean {
  return Object.entries(decl.when ?? {}).every(([name, values]) => {
    const fact = facts[name as keyof PluginSlotFacts]
    return fact !== undefined && values.some((value) => meets(name, value, fact))
  })
}

/** A file by its name, as the conditions of a preview are checked against it. */
export function fileFacts(name: string): PluginSlotFacts {
  return { extensions: name, types: artifactFileType(name).split(';')[0]! }
}

/** An artifact's type as a plugin is told it: a document's kind, else a canvas or a page. */
export function slotArtifactType(type: ArtifactTypeName | null, canvas: boolean): string {
  return type ?? (canvas ? 'canvas' : 'page')
}

/** A number, or a dot for `true`. */
export type PluginBadge = number | true

/** The badges plugins set on their pages: by plugin, then by the entry's id. */
export type PluginBadges = Record<string, Record<string, PluginBadge>>

/** What a script asked of the interface, sent to the windows it is meant for. */
export type PluginUiRequest =
  | { kind: 'toast'; text: string; tone: PluginViewTone }
  /** Opens at once as the answer to a click; without one the user is asked first. */
  | { kind: 'view'; view: string; params?: PluginViewParams; clicked: boolean }
  | { kind: 'session'; sessionId: string }
  | { kind: 'artifact'; artifactId: string }
  /** Opens New session in a window and prefills its draft without sending it. */
  | {
      kind: 'compose'
      text?: string
      /** Resolved project folder on this host, null for No project, or omitted to keep current. */
      projectPath?: string | null
      workflowId?: string
      focus: boolean
    }
