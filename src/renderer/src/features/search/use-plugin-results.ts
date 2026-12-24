// What plugins find for a query, as rows of their own groups. Each source is asked once the query
// rests, answers in its own time, and one that fails says so in its group alone.

import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { PLUGIN_SEARCH_LIMITS, type PluginSlotSearchResult } from '@shared/plugin-slot-content'
import type { PluginEntry } from '@renderer/features/slots/entry'
import { openPluginHome } from '@renderer/features/slots/plugin-home'
import { openLead } from '@renderer/features/slots/slot-items'
import { useShownWindowEntries } from '@renderer/features/slots/use-entries'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { haystackOf, type SearchEntry } from './search-model'

const DEBOUNCE_MS = 200

interface Answer {
  query: string
  result: PluginSlotSearchResult
}

const NONE: Record<string, Answer> = {}

/** A source on one computer: the same one on another finds other things. */
const nameOf = ({ key, plugin }: PluginEntry): string => `${plugin.hostId ?? ''}|${key}`

function rowsOf(entry: PluginEntry, { query, result }: Answer, failed: string): SearchEntry[] {
  const { hostId, title, surface } = entry.plugin
  const own = {
    kind: 'pluginAction' as const,
    at: 0,
    trailing: entry.label,
    hostId,
    pluginId: surface.pluginId,
    actionId: entry.id,
    plugin: { name: surface.name, title, icon: surface.icon },
  }
  const key = `pluginResult:${hostId ?? ''}/${entry.key}`
  // The source chose the rows, so each matches the query it was asked, and no other.
  if (!result.ok) {
    return [
      {
        ...own,
        key,
        title: failed,
        meta: result.error.detail ?? null,
        haystack: haystackOf(query),
        icon: 'alert',
        run: () => openPluginHome(entry.plugin),
      },
    ]
  }
  return result.rows.map((row, i) => ({
    ...own,
    key: `${key}/${i}:${row.id}`,
    title: row.title,
    meta: row.subtitle ?? null,
    haystack: haystackOf(row.title, row.subtitle, query),
    icon: row.icon ?? entry.source.decl.icon ?? null,
    run: () => openLead(entry, row, { kind: 'result', id: row.id }, null),
  }))
}

/** The rows plugins' sources give for the query, and whether some have not answered it yet. */
export function usePluginResults(query: string): { rows: SearchEntry[]; searching: boolean } {
  const { t } = useTranslation('plugin-views')
  const sources = useShownWindowEntries('search.source')
  const asked = useMemo(() => query.trim().slice(0, PLUGIN_SEARCH_LIMITS.query), [query])
  const [answers, setAnswers] = useState(NONE)
  const ready = useMemo(
    () => sources.filter(({ plugin }) => plugin.surface.missing.length === 0),
    [sources],
  )
  // The entries are made again on every render; what they are is in their names.
  const names = ready.map(nameOf).join(',')
  useEffect(() => {
    if (!asked || !names) return
    let on = true
    const timer = setTimeout(() => {
      for (const name of names.split(',')) {
        const [hostId, entry] = name.split('|') as [string, string]
        const [pluginId, entryId] = entry.split('/') as [string, string]
        void hostAt(hostId || null, 'plugins.slotSearch', {
          pluginId,
          entryId,
          query: asked,
          locale: currentLocale(),
        })
          .catch((error: unknown): PluginSlotSearchResult => ({
            ok: false,
            error: { code: 'request_failed', detail: errorMessage(error) },
          }))
          .then((result) => {
            if (on) setAnswers((now) => ({ ...now, [name]: { query: asked, result } }))
          })
      }
    }, DEBOUNCE_MS)
    return () => {
      on = false
      clearTimeout(timer)
    }
  }, [asked, names])
  const rows = useMemo(
    () =>
      asked
        ? ready.flatMap((entry) => {
            const answer = answers[nameOf(entry)]
            // An answer to the query before is no result of this one, and must not be run.
            if (answer?.query !== asked) return []
            const failed = t('slots.failed', { plugin: entry.plugin.title })
            return rowsOf(entry, answer, failed)
          })
        : [],
    [ready, answers, asked, t],
  )
  return {
    rows,
    searching: asked !== '' && ready.some((entry) => answers[nameOf(entry)]?.query !== asked),
  }
}
