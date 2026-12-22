// The actions plugins put into a slot of the interface, for what is in front of the user there. An
// action runs only when it is clicked, and only then is what it was clicked on read and sent.

import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  PLUGIN_SLOT_LIMITS,
  slotShows,
  type PluginSlotFacts,
  type PluginSlotId,
  type PluginSlotSubject,
} from '@shared/plugin-slots'
import { openPluginPage } from '@renderer/features/marketplace/plugin-landing'
import { languageText, surfaceTitle } from '@renderer/features/plugin-views/plugin-text'
import { hostAt } from '@renderer/lib/host'
import { useSlotSources } from '@renderer/stores/plugin-surfaces'
import { answerClick } from './answer'
import type { SlotEntry, SlotPlugin } from './entry'
import { pluginIcon } from './plugin-icon'

export interface SlotAction extends SlotEntry {
  plugin: SlotPlugin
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
}

/** Text as an action gets it: the whole of it, or its start and a word that the end is missing. */
export function textSubject(text: string): PluginSlotSubject | null {
  const given = text.trim()
  if (!given) return null
  const { text: limit } = PLUGIN_SLOT_LIMITS
  if (given.length <= limit) return { kind: 'text', text: given }
  // Not between the halves of a character.
  const end = /[\ud800-\udbff]/.test(given[limit - 1]!) ? limit - 1 : limit
  return { kind: 'text', text: given.slice(0, end), cut: true }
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

const NO_ACTIONS: readonly SlotAction[] = []
const NONE_RUNNING: ReadonlySet<string> = new Set()

export function useSlotActions(slot: PluginSlotId, place: SlotPlace): readonly SlotAction[] {
  const { i18n } = useTranslation('plugin-views')
  const sources = useSlotSources(slot, place.hostId)
  const [running, setRunning] = useState(NONE_RUNNING)
  const { hostId, facts, subject, sessionId } = place
  if (sources.length === 0 || facts === null) return NO_ACTIONS

  const locale = i18n.language
  return sources
    .filter(({ decl }) => slotShows(decl, facts))
    .map(({ decl, plugin: surface }): SlotAction => {
      const { pluginId } = surface
      const key = `${pluginId}/${decl.id}`
      const label = languageText(decl.title, locale)
      const run = async () => {
        if (running.has(key)) return
        // Without its required settings its script could only fail: they are set first.
        if (surface.missing.length > 0) return openPluginPage(pluginId, { setup: true, hostId })
        const clicked = subject()
        if (!clicked) return
        setRunning((now) => new Set(now).add(key))
        await answerClick({ hostId, pluginId, label }, () =>
          hostAt(hostId, 'plugins.slotRun', {
            pluginId,
            entryId: decl.id,
            subject: clicked,
            ...(sessionId ? { sessionId } : {}),
          }),
        )
        setRunning((now) => new Set([...now].filter((item) => item !== key)))
      }
      const title = surfaceTitle(surface, locale)
      return {
        key,
        id: decl.id,
        label,
        icon: pluginIcon(decl.icon),
        ...(decl.description ? { description: languageText(decl.description, locale) } : {}),
        open: () => void run(),
        live: running.has(key),
        group: title,
        plugin: { hostId, title, surface },
      }
    })
}
