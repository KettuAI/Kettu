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

/**
 * Automatic metadata card for an ordinary public web link. Returns null while disabled, loading,
 * or on failure so the link keeps its default plain appearance and tooltip.
 */
export function useWebPreviewCard(
  hostId: string | null,
  url: string,
  wanted: boolean,
): PluginLinkCard | null {
  const enabled = useSettingsStore((s) => webLinkPreviewsEnabled(s.settings))
  const active = wanted && enabled
  const key = active ? previewKey(hostId, url) : ''
  const state = useWebPreviewsStore((s) => (key ? s.cards[key] : undefined))
  const missing = state === undefined
  // With the commit that shows it, so that no check comes between the two.
  useLayoutEffect(() => (key ? limit.hold(key) : undefined), [key])
  useEffect(() => {
    if (active && missing) lookUp(hostId, url)
  }, [active, missing, hostId, url])
  return active && state?.status === 'ready' ? state.card : null
}
