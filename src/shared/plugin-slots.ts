// Content slots: the places of the interface that hold a list of like things, such as the sidebar's
// pages or the buttons on a message. A plugin declares what it puts there in one list, `slots`, and
// Kettu draws its entries beside its own with the same fields. A slot is named `<region>.<part>`;
// the region is the one a theme styles. An entry holds one of two things: a view of the plugin, or
// an action its script answers when the user clicks it.

import type { ArtifactTypeName } from './artifact-types'
import { domainCovers } from './plugin-permissions'
import { readSvgIcon, type SvgIcon } from './svg-icon'
import {
  isPluginViewIcon,
  type PluginViewActionResult,
  type PluginViewIcon,
  type PluginViewParams,
  type PluginViewPlace,
  type PluginViewTone,
} from './plugin-views'

interface SlotSpec {
  /** What an entry of the slot holds. */
  holds: 'view' | 'action'
  /** The conditions `when` may name for it. */
  when: readonly string[]
}

/** Every slot this Kettu has. An entry for one it does not know is reported and passed over. */
export const PLUGIN_SLOTS = {
  /** A page of the sidebar, whose view fills the main area. */
  'sidebar.page': { holds: 'view', when: [] },
  /** A button on a message and on the bar over selected text. */
  'message.action': { holds: 'action', when: ['from', 'on'] },
  /** A button in the artifact viewer. */
  'artifact.action': { holds: 'action', when: ['types'] },
  /** A button in the built-in browser's bar. */
  'browser.action': { holds: 'action', when: ['hosts'] },
} as const satisfies Record<string, SlotSpec>

export type PluginSlotId = keyof typeof PLUGIN_SLOTS
export const PLUGIN_SLOT_IDS = Object.keys(PLUGIN_SLOTS) as PluginSlotId[]

export function isPluginSlot(value: unknown): value is PluginSlotId {
  return typeof value === 'string' && Object.hasOwn(PLUGIN_SLOTS, value)
}

/** What a slot's entry holds. */
export function slotHolds(slot: PluginSlotId): 'view' | 'action' {
  return PLUGIN_SLOTS[slot].holds
}

/** An entry's id in a manifest, which also names what wakes the plugin when it runs. */
export const PLUGIN_SLOT_ENTRY_ID = /^[a-z][a-z0-9-]{0,39}$/
const PLUGIN_SLOT_TRIGGER = 'slot:'

/** What a script is told of the entry that wakes it: `slot:` and its id. */
export function slotTrigger(entryId: string): string {
  return `${PLUGIN_SLOT_TRIGGER}${entryId}`
}

/** What a script is asked when the user clicks an action of a slot. */
export const PLUGIN_SLOT_EVENT = 'slot.run'

export const PLUGIN_SLOT_LIMITS = {
  title: 60,
  description: 200,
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
  /** The view an entry that holds one opens. */
  view?: string
  when?: PluginSlotWhen
}

/** What an entry's conditions are checked against, by the names `when` uses. */
export interface PluginSlotFacts {
  from?: 'user' | 'agent'
  on?: 'message' | 'selection'
  types?: string
  hosts?: string
}

/** Whether an entry shows for what is in front of the user; one without conditions always does. */
export function slotShows(decl: Pick<PluginSlotDecl, 'when'>, facts: PluginSlotFacts): boolean {
  return Object.entries(decl.when ?? {}).every(([name, values]) => {
    const fact = facts[name as keyof PluginSlotFacts]
    if (fact === undefined) return false
    if (name === 'hosts') return values.some((domain) => domainCovers(domain, fact))
    return values.includes(fact)
  })
}

/** An artifact's type as a plugin is told it: a document's kind, else a canvas or a page. */
export function slotArtifactType(type: ArtifactTypeName | null, canvas: boolean): string {
  return type ?? (canvas ? 'canvas' : 'page')
}

/** What a window sends with a click: only what the user pointed at. */
export type PluginSlotSubject =
  | { kind: 'text'; text: string; cut?: boolean }
  | { kind: 'artifact'; id: string }
  | { kind: 'page'; url: string; title: string }

/** What the script is asked on `slot.run`. */
export interface PluginSlotRunRequest {
  slot: PluginSlotId
  /** The entry the user clicked. */
  id: string
  locale: string
  /** The selected text, or the message's own when nothing in it was selected. */
  text?: string
  /** The text was longer than a click carries, and its end is missing. */
  cut?: boolean
  artifact?: { id: string; title: string; type: string }
  page?: { url: string; title: string }
  /** The session it was clicked in, for a plugin with `sessions.summary`. */
  session?: unknown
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

/** The host's methods for what a user's click runs in a plugin's script, and for its badges. */
export interface PluginClickContract {
  // Runs an action a plugin declares for Search. Its answer may open a pane of the plugin; like a
  // view's, a failure is `ok: false` with why, never an error.
  'plugins.actionRun': {
    params: { pluginId: string; actionId: string } & PluginViewPlace
    result: PluginViewActionResult
  }
  // Runs an action a plugin put into a content slot: on a message or selected text, an artifact or
  // a page. A failure is `ok: false` with why, never an error.
  'plugins.slotRun': {
    params: {
      pluginId: string
      entryId: string
      subject: PluginSlotSubject
      sessionId?: string
    }
    result: PluginViewActionResult
  }
  // The badges plugins have on their pages now; `plugins.badges` events tell of every change.
  'plugins.badges': { params: void; result: { badges: PluginBadges } }
}
export const PLUGIN_CLICK_METHODS = [
  'plugins.actionRun',
  'plugins.slotRun',
  'plugins.badges',
] as const satisfies readonly (keyof PluginClickContract)[]

export type PluginUiEvent =
  // A plugin's script asked something of the interface, for the windows it is sent to.
  | { type: 'plugins.ui'; pluginId: string; title: string; request: PluginUiRequest }
  // Every badge plugins have on their pages.
  | { type: 'plugins.badges'; badges: PluginBadges }
