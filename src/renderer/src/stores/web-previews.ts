import { useEffect } from 'react'
import { create } from 'zustand'
import type { PluginLinkCard } from '@shared/plugin-refs'
import { hostAt } from '@renderer/lib/host'

export type WebPreviewState =
  { status: 'loading' } | { status: 'ready'; card: PluginLinkCard } | { status: 'failed' }

interface WebPreviewsStore {
  /** Cached default web link previews, by host id and normalized URL. */
  cards: Record<string, WebPreviewState>
}

export const useWebPreviewsStore = create<WebPreviewsStore>()(() => ({ cards: {} }))

const MAX_CACHED = 250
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
  useWebPreviewsStore.setState((state) => {
    const cards = { ...state.cards, [key]: next }
    const keys = Object.keys(cards)
    if (keys.length > MAX_CACHED) {
      for (const oldest of keys.slice(0, keys.length - MAX_CACHED)) delete cards[oldest]
    }
    return { cards }
  })
}

function lookUp(hostId: string | null, url: string): void {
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
 * Automatic metadata card for an ordinary public web link. Returns null while loading or on
 * failure so the link keeps its default plain appearance and tooltip.
 */
export function useWebPreviewCard(
  hostId: string | null,
  url: string,
  wanted: boolean,
): PluginLinkCard | null {
  const key = wanted ? previewKey(hostId, url) : ''
  const state = useWebPreviewsStore((s) => (key ? s.cards[key] : undefined))
  const missing = state === undefined
  useEffect(() => {
    if (wanted && missing) lookUp(hostId, url)
  }, [wanted, missing, hostId, url])
  return state?.status === 'ready' ? state.card : null
}
