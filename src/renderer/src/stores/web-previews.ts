import { useEffect, useLayoutEffect } from 'react'
import { create } from 'zustand'
import type { PluginLinkCard } from '@shared/plugin-refs'
import { DEFAULT_SETTINGS, type SettingsFile } from '@shared/settings'
import { countCache } from '@renderer/lib/cache-sizes'
import { hostAt } from '@renderer/lib/host'
import { limitLinkCards } from './link-card-limit'
import { useSettingsStore } from './settings-store'

export type WebPreviewState =
  { status: 'loading' } | { status: 'ready'; card: PluginLinkCard } | { status: 'failed' }

interface WebPreviewsStore {
  /** Cached default web link previews, by host id and normalized URL. */
  cards: Record<string, WebPreviewState>
}

export const useWebPreviewsStore = create<WebPreviewsStore>()(() => ({ cards: {} }))
countCache('webCards', () => Object.keys(useWebPreviewsStore.getState().cards).length)

const MAX_CACHED = 250
const limit = limitLinkCards<WebPreviewState>(
  () => useWebPreviewsStore.getState().cards,
  (cards) => useWebPreviewsStore.setState({ cards }),
  MAX_CACHED,
)
countCache('webCardsKb', limit.sizeKb)
const keyOf = (hostId: string | null): string => hostId ?? ''
const previewKey = (hostId: string | null, url: string): string => {
  const parsed = URL.parse(url)
  const normalized = parsed
    ? `${parsed.protocol}//${parsed.host}${parsed.pathname}${parsed.search}`
    : url
  return `${keyOf(hostId)}\n${normalized}`
}

const inFlight = new Set<string>()

function setPreview(key: string, next: WebPreviewState): void {
  useWebPreviewsStore.setState((state) => ({ cards: { ...state.cards, [key]: next } }))
  limit.check()
}

function webLinkPreviewsEnabled(
  settings: SettingsFile = useSettingsStore.getState().settings,
): boolean {
  return settings.thread.webLinkPreviews ?? DEFAULT_SETTINGS.thread.webLinkPreviews
}

function lookUp(hostId: string | null, url: string): void {
  if (!webLinkPreviewsEnabled()) return
  const key = previewKey(hostId, url)
  if (inFlight.has(key) || useWebPreviewsStore.getState().cards[key] !== undefined) return
  inFlight.add(key)
  setPreview(key, { status: 'loading' })
  hostAt(hostId, 'links.preview', { url })
    .then(
      (result): WebPreviewState =>
        result.ok ? { status: 'ready', card: result.card } : { status: 'failed' },
      (): WebPreviewState => ({ status: 'failed' }),
    )
    .then((next) => setPreview(key, next))
    .finally(() => {
      inFlight.delete(key)
    })
}

/** Gets the card of a link that is not asked for by itself, since the user wants it. */
export function showWebPreview(hostId: string | null, url: string): void {
  lookUp(hostId, url)
}

/**
 * What is known of the card of an ordinary public web link; undefined while previews are off or
 * nothing asked for it. With `asks` it is asked for, which an address the user has to allow first
 * is not.
 */
export function useWebPreviewState(
  hostId: string | null,
  url: string,
  wanted: boolean,
  asks: boolean,
): WebPreviewState | undefined {
  const enabled = useSettingsStore((s) => webLinkPreviewsEnabled(s.settings))
  const active = wanted && enabled
  const key = active ? previewKey(hostId, url) : ''
  const state = useWebPreviewsStore((s) => (key ? s.cards[key] : undefined))
  const missing = state === undefined
  // With the commit that shows it, so that no check comes between the two.
  useLayoutEffect(() => (key ? limit.hold(key) : undefined), [key])
  useEffect(() => {
    if (active && missing && asks) lookUp(hostId, url)
  }, [active, missing, asks, hostId, url])
  return active ? state : undefined
}
