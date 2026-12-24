// The actions plugins put into a slot of the interface, for what is in front of the user there. An
// action runs only when it is clicked, and only then is what it was clicked on read and sent.

import { useState } from 'react'
import type { PluginSlotRunResult, PluginSlotSubject } from '@shared/plugin-slot-content'
import { PLUGIN_SLOT_LIMITS, type PluginSlotFacts, type PluginSlotId } from '@shared/plugin-slots'
import { openPluginPage } from '@renderer/features/marketplace/plugin-landing'
import { hostAt } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { answerClick } from './answer'
import type { PluginEntry, SlotEntry } from './entry'
import { showPluginView } from './show-view'
import { usePluginEntries } from './use-entries'

export interface SlotAction extends PluginEntry, Pick<SlotEntry, 'open'> {
  /** Its script is answering a click. */
  live: boolean
}

export interface SlotPlace {
  /** The host what is in front of the user is on, null being this computer. */
  hostId: string | null
  /** What `when` is checked against; null while nothing an action could take is there. */
  facts: PluginSlotFacts | null
  /** What was clicked on, read when it is; null when it is gone. */
  subject: () => PluginSlotSubject | null
  sessionId?: string | null
  /**
   * Called at the click with the entry's label. What it returns takes what the answer holds for the
   * place itself, as text for the draft.
   */
  answering?: (label: string) => (result: Extract<PluginSlotRunResult, { ok: true }>) => void
}

/** A text as an action gets it: the whole of it, or its start and a word that the end is missing. */
export function wholeText(given: string): { text: string; cut?: true } {
  const { text: limit } = PLUGIN_SLOT_LIMITS
  if (given.length <= limit) return { text: given }
  // Not between the halves of a character.
  const end = /[\ud800-\udbff]/.test(given[limit - 1]!) ? limit - 1 : limit
  return { text: given.slice(0, end), cut: true }
}

export function textSubject(text: string): PluginSlotSubject | null {
  const given = text.trim()
  return given ? { kind: 'text', ...wholeText(given) } : null
}

/** The host of a web page an action may be told of, as `when` names it; null for any other page. */
export function siteOf(url: string): string | null {
  try {
    const { protocol, hostname } = new URL(url)
    return protocol === 'https:' || protocol === 'http:' ? hostname : null
  } catch {
    return null
  }
}

/** Runs an entry's action: opens the view it names, or asks its script. */
export async function runEntry(
  entry: PluginEntry,
  { subject, sessionId, answering }: Omit<SlotPlace, 'hostId' | 'facts'>,
): Promise<void> {
  const { hostId, surface } = entry.plugin
  const { pluginId } = surface
  // Without its required settings its script could only fail: they are set first.
  if (surface.missing.length > 0) return openPluginPage(pluginId, { setup: true, hostId })
  const { decl } = entry.source
  if (decl.view !== undefined) return showPluginView({ hostId, pluginId, viewId: decl.view })
  const clicked = subject()
  if (!clicked) return
  await answerClick(
    { hostId, pluginId, label: entry.label },
    () =>
      hostAt(hostId, 'plugins.slotRun', {
        pluginId,
        entryId: decl.id,
        subject: clicked,
        ...(sessionId ? { sessionId } : {}),
        locale: currentLocale(),
      }),
    answering?.(entry.label),
  )
}

const NONE_RUNNING: ReadonlySet<string> = new Set()

/** Gives entries as actions, each of which runs once at a time. */
export function useActions(
  entries: readonly PluginEntry[],
  place: Omit<SlotPlace, 'hostId' | 'facts'>,
): readonly SlotAction[] {
  const [running, setRunning] = useState(NONE_RUNNING)
  return entries.map((entry): SlotAction => {
    const { key } = entry
    const run = async () => {
      if (running.has(key)) return
      setRunning((now) => new Set(now).add(key))
      await runEntry(entry, place)
      setRunning((now) => new Set([...now].filter((item) => item !== key)))
    }
    return { ...entry, open: () => void run(), live: running.has(key) }
  })
}

export function useSlotActions(slot: PluginSlotId, place: SlotPlace): readonly SlotAction[] {
  return useActions(usePluginEntries(slot, place.hostId, place.facts), place)
}
