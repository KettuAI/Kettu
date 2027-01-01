import { useEffect, useLayoutEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { create } from 'zustand'
import {
  matchLink,
  type PluginLinkCard,
  type PluginLinkDecl,
  type PluginRefSource,
} from '@shared/plugin-refs'
import type { PluginViewError } from '@shared/plugin-views'
import { countCache } from '@renderer/lib/cache-sizes'
import { errorMessage, hostAt } from '@renderer/lib/host'
import { currentLocale } from '@renderer/lib/i18n'
import { limitLinkCards } from './link-card-limit'

/** What a link's lookup has come to: on its way, a card, or why there is none. */
export type LinkCardState =
  | { status: 'loading' }
  | { status: 'ready'; card: PluginLinkCard }
  | { status: 'failed'; error: PluginViewError }

interface PluginRefsStore {
  /** What each host's plugins declare for `@` and links, by host id, '' for this computer. */
  byHost: Record<string, readonly PluginRefSource[]>
  /**
   * The cards looked up, by host, plugin, kind of link, address and the language they were asked
   * for in.
   */
  cards: Record<string, LinkCardState>
}

export const usePluginRefsStore = create<PluginRefsStore>()(() => ({ byHost: {}, cards: {} }))
countCache('pluginCards', () => Object.keys(usePluginRefsStore.getState().cards).length)

const limit = limitLinkCards<LinkCardState>(
  () => usePluginRefsStore.getState().cards,
  (cards) => usePluginRefsStore.setState({ cards }),
)
countCache('pluginCardsKb', limit.sizeKb)

const NONE: readonly PluginRefSource[] = []
const keyOf = (hostId: string | null): string => hostId ?? ''
const cardKey = (hostId: string | null, pluginId: string, link: string, url: string): string =>
  `${keyOf(hostId)}\n${pluginId}\n${link}\n${url}\n${currentLocale()}`

const reading = new Map<string, Promise<void>>()
const queued = new Map<string, { retryFailed: boolean }>()

export interface LoadPluginRefsOptions {
  /** Also drops cached failed cards on unchanged plugins so transient errors retry. */
  retryFailed?: boolean
}

let lookupSeq = 0
const inFlight = new Map<string, number>()

/**
 * Reads what a host's plugins declare again. A host that does not know the request, as an older
 * one does not, has none. Cards of plugins that were removed or whose declarations or revision
 * changed are dropped; with `retryFailed`, cached failures on the host are also cleared so links
 * retry once the plugin is ready.
 */
export function loadPluginRefs(
  hostId: string | null,
  options: LoadPluginRefsOptions = {},
): Promise<void> {
  const key = keyOf(hostId)
  const running = reading.get(key)
  if (running) {
    const prev = queued.get(key)
    queued.set(key, { retryFailed: Boolean(prev?.retryFailed || options.retryFailed) })
    return running.then(() => reading.get(key))
  }
  const read = hostAt(hostId, 'plugins.refs', undefined)
    .then(
      ({ plugins }) => ({ ok: true as const, plugins }),
      () => ({ ok: false as const, plugins: NONE }),
    )
    .then(({ ok, plugins }) => {
      const state = usePluginRefsStore.getState()
      const before = state.byHost[key]
      const nextPlugins = ok ? plugins : (before ?? NONE)
      const sameSources =
        before !== undefined && JSON.stringify(before) === JSON.stringify(nextPlugins)
      const prefix = `${key}\n`
      const changedPlugins = new Set<string>()
      if (!sameSources) {
        const nextById = new Map(nextPlugins.map((source) => [source.pluginId, source]))
        for (const prev of before ?? []) {
          const next = nextById.get(prev.pluginId)
          if (!next || JSON.stringify(prev) !== JSON.stringify(next)) {
            changedPlugins.add(prev.pluginId)
          }
        }
      }
      const dropFailed = Boolean(options.retryFailed && ok)
      let dropped = false
      for (const [name, card] of Object.entries(state.cards)) {
        if (!name.startsWith(prefix)) continue
        const pluginId = name.slice(prefix.length).split('\n', 1)[0]!
        if (changedPlugins.has(pluginId) || (dropFailed && card.status === 'failed')) {
          dropped = true
          break
        }
      }
      if (changedPlugins.size > 0) {
        for (const name of [...inFlight.keys()]) {
          if (!name.startsWith(prefix)) continue
          const pluginId = name.slice(prefix.length).split('\n', 1)[0]!
          if (changedPlugins.has(pluginId)) inFlight.delete(name)
        }
      }
      if (sameSources && !dropped) return
      usePluginRefsStore.setState((s) => {
        const cards: Record<string, LinkCardState> = {}
        for (const [name, card] of Object.entries(s.cards)) {
          if (!name.startsWith(prefix)) {
            cards[name] = card
            continue
          }
          const pluginId = name.slice(prefix.length).split('\n', 1)[0]!
          if (changedPlugins.has(pluginId) || (dropFailed && card.status === 'failed')) {
            inFlight.delete(name)
            continue
          }
          cards[name] = card
        }
        return {
          byHost: sameSources ? s.byHost : { ...s.byHost, [key]: nextPlugins },
          cards,
        }
      })
    })
    .finally(() => {
      reading.delete(key)
      const next = queued.get(key)
      if (next) {
        queued.delete(key)
        void loadPluginRefs(hostId, next)
      }
    })
  reading.set(key, read)
  return read
}

/** The plugins of a host that declare something, read once the first time anything asks. */
export function usePluginRefs(hostId: string | null): readonly PluginRefSource[] {
  const key = keyOf(hostId)
  const known = usePluginRefsStore((s) => s.byHost[key])
  useEffect(() => {
    if (known === undefined) void loadPluginRefs(hostId)
  }, [known, hostId])
  return known ?? NONE
}

/** The plugin and kind of link that name an address, when one does. */
export interface LinkMatch {
  source: PluginRefSource
  link: PluginLinkDecl
}

function findLink(sources: readonly PluginRefSource[], url: string): LinkMatch | null {
  for (const source of sources) {
    const found = matchLink(source.links, url)
    if (found) return { source, link: found.link }
  }
  return null
}

export function useLinkMatch(hostId: string | null, url: string): LinkMatch | null {
  return findLink(usePluginRefs(hostId), url)
}

/** Looks a link's card up, once for each address; a failed one is asked again by `retry`. */
function lookUp(hostId: string | null, found: LinkMatch, url: string, retry: boolean): void {
  const key = cardKey(hostId, found.source.pluginId, found.link.id, url)
  const state = usePluginRefsStore.getState().cards[key]
  if (inFlight.has(key) || (state !== undefined && !(retry && state.status === 'failed'))) return
  const seq = ++lookupSeq
  inFlight.set(key, seq)
  const set = (next: LinkCardState) => {
    if (inFlight.get(key) !== seq) return
    usePluginRefsStore.setState((s) => ({ cards: { ...s.cards, [key]: next } }))
    limit.check()
  }
  set({ status: 'loading' })
  hostAt(hostId, 'plugins.linkCard', {
    pluginId: found.source.pluginId,
    link: found.link.id,
    url,
    locale: currentLocale(),
  })
    .then(
      (result) =>
        result.ok ? { status: 'ready' as const, card: result.card } : failed(result.error),
      (error: unknown) => failed({ code: 'request_failed', detail: errorMessage(error) }),
    )
    .then(set)
    .finally(() => {
      if (inFlight.get(key) === seq) inFlight.delete(key)
    })
}

function failed(error: PluginViewError): LinkCardState {
  return { status: 'failed', error }
}

/** What is known of a link's card; nothing is asked until `wanted`, as when the link is on screen. */
export function useLinkCard(
  hostId: string | null,
  found: LinkMatch | null,
  url: string,
  wanted: boolean,
): LinkCardState | null {
  // Read again once the window shows another language.
  const { language } = useTranslation().i18n
  const key = found ? cardKey(hostId, found.source.pluginId, found.link.id, url) : ''
  const state = usePluginRefsStore((s) => s.cards[key])
  const missing = state === undefined
  // With the commit that shows it, so that no check comes between the two.
  useLayoutEffect(() => (key ? limit.hold(key) : undefined), [key])
  useEffect(() => {
    if (wanted && found && missing) lookUp(hostId, found, url, false)
  }, [wanted, found, missing, hostId, url, language])
  return found ? (state ?? null) : null
}

/** Asks again for a card that did not come, as the hover card's Retry does. */
export function retryLinkCard(hostId: string | null, found: LinkMatch, url: string): void {
  lookUp(hostId, found, url, true)
}
