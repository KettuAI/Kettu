// The pictures of replies that lie on the web: what is known of each, and what the user asked for.
// The host gets them and keeps them with the session; the page never asks a site itself.

import { useMemo } from 'react'
import { create } from 'zustand'
import { addressRisk } from '@shared/address-risk'
import {
  MAX_IMAGES_PER_REPLY,
  remoteImageUrl,
  type RemoteImageAsk,
  type RemoteImageFailure,
  type RemoteImageResult,
} from '@shared/remote-images'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { errorCode, host } from '@renderer/lib/host'
import { useSettingsStore } from '@renderer/stores/settings-store'

export type WebImageState =
  /**
   * Not there. One `held` does not load by itself: the user cancelled it or its file is gone, or
   * the reply already showed `many`.
   */
  | { status: 'idle'; held?: 'user' | 'many' }
  | { status: 'loading' }
  | { status: 'saved'; hash: string; size: { width: number; height: number } | null }
  | { status: 'failed'; reason: RemoteImageFailure; code?: number }
  /** The session's computer runs a Kettu that cannot get pictures. */
  | { status: 'unavailable' }

interface WebImagesStore {
  /** By session and address; one not looked for yet is absent. */
  images: Record<string, WebImageState>
  /** The addresses each reply shows, by session and entry; one shown twice is there twice. */
  replies: Record<string, readonly string[]>
}

export const useWebImagesStore = create<WebImagesStore>()(() => ({ images: {}, replies: {} }))

const MAX_KNOWN = 1000
const keyOf = (sessionId: string, name: string): string => `${sessionId}\n${name}`

/** The last question about each picture, so an answer that comes after a newer one is dropped. */
const asking = new Map<string, symbol>()

function put(key: string, next: WebImageState): void {
  useWebImagesStore.setState(({ images }) => {
    const kept = { ...images }
    // Taken out first, so the one told last is the last to go.
    delete kept[key]
    kept[key] = next
    const keys = Object.keys(kept)
    for (const oldest of keys.slice(0, Math.max(0, keys.length - MAX_KNOWN))) delete kept[oldest]
    return { images: kept }
  })
}

function stateOf(result: RemoteImageResult, ask: RemoteImageAsk): WebImageState {
  switch (result.state) {
    case 'saved': {
      const { hash, width, height } = result
      return { status: 'saved', hash, size: width && height ? { width, height } : null }
    }
    case 'failed':
      return { status: 'failed', reason: result.reason, code: result.status }
    case 'redirected':
    case 'unloaded':
      return ask.how === 'saved' ? { status: 'idle' } : { status: 'idle', held: 'user' }
  }
}

async function request(sessionId: string, url: string, ask: RemoteImageAsk): Promise<void> {
  const key = keyOf(sessionId, url)
  const status = useWebImagesStore.getState().images[key]?.status
  if (status === 'loading' || status === 'saved') return
  const mine = Symbol()
  asking.set(key, mine)
  if (ask.how !== 'saved') put(key, { status: 'loading' })
  const next = await host('links.image', { sessionId, url, ask }).then(
    (result) => stateOf(result, ask),
    (error: unknown): WebImageState => {
      if (errorCode(error) === 'unknown_method') return { status: 'unavailable' }
      return ask.how === 'saved' ? { status: 'idle' } : { status: 'failed', reason: 'unreachable' }
    },
  )
  if (asking.get(key) !== mine) return
  asking.delete(key)
  put(key, next)
}

/** Looks for the copy kept with the session, which asks no site. */
export function findWebImage(sessionId: string, url: string): void {
  if (asking.has(keyOf(sessionId, url))) return
  void request(sessionId, url, { how: 'saved' })
}

/** Gets a picture. */
export function loadWebImage(sessionId: string, url: string): void {
  void request(sessionId, url, { how: 'click' })
}

/** The pictures each reply got or asked for, by session and entry. */
const counted = new Map<string, Set<string>>()
const MAX_COUNTED = 500

function countedOf(reply: string): Set<string> {
  const known = counted.get(reply) ?? new Set<string>()
  counted.delete(reply)
  counted.set(reply, known)
  const oldest = counted.keys().next()
  if (counted.size > MAX_COUNTED && !oldest.done) counted.delete(oldest.value)
  return known
}

/** Counts a picture a reply shows, so as many fewer of it load by themselves. */
export function countWebImage(sessionId: string, entryId: string | null, url: string): void {
  countedOf(keyOf(sessionId, entryId ?? '')).add(url)
}

/** Gets a picture because the reply is in view, unless the reply already got as many as it may. */
export function autoLoadWebImage(
  sessionId: string,
  entryId: string | null,
  url: string,
  limited: boolean,
): void {
  const known = countedOf(keyOf(sessionId, entryId ?? ''))
  if (limited && !known.has(url) && known.size >= MAX_IMAGES_PER_REPLY) {
    put(keyOf(sessionId, url), { status: 'idle', held: 'many' })
    return
  }
  known.add(url)
  loadWebImage(sessionId, url)
}

export function cancelWebImage(sessionId: string, url: string): void {
  const key = keyOf(sessionId, url)
  asking.delete(key)
  put(key, { status: 'idle', held: 'user' })
  host('links.cancelImage', { sessionId, url }).catch(() => {})
}

/** The kept copy could not be read or drawn. */
export function dropWebImage(sessionId: string, url: string, broken: boolean): void {
  put(
    keyOf(sessionId, url),
    broken ? { status: 'failed', reason: 'unsupported' } : { status: 'idle', held: 'user' },
  )
}

export function useWebImage(sessionId: string, url: string): WebImageState | undefined {
  return useWebImagesStore((s) => s.images[keyOf(sessionId, url)])
}

/** Counts a picture among those its reply shows, until the returned call. */
export function showWebImage(sessionId: string, entryId: string, url: string): () => void {
  const key = keyOf(sessionId, entryId)
  const change = (next: (shown: readonly string[]) => readonly string[]) =>
    useWebImagesStore.setState(({ replies }) => {
      const { [key]: shown = [], ...others } = replies
      const left = next(shown)
      return { replies: left.length > 0 ? { ...others, [key]: left } : others }
    })
  change((shown) => [...shown, url])
  return () =>
    change((shown) => {
      const at = shown.indexOf(url)
      return at < 0 ? shown : shown.toSpliced(at, 1)
    })
}

const NONE: readonly string[] = []

/**
 * Whether it is known of every picture of a reply if it is kept. Until then it is not known how
 * many more of it may load by themselves.
 */
export function useWebImagesKnown(sessionId: string, entryId: string | null): boolean {
  return useWebImagesStore(({ images, replies }) =>
    (entryId === null ? NONE : (replies[keyOf(sessionId, entryId)] ?? NONE)).every(
      (url) => images[keyOf(sessionId, url)] !== undefined,
    ),
  )
}

/** The pictures of a reply that wait only since it showed many, each once. */
export function useRemainingWebImages(
  sessionId: string,
  entryId: string | null,
): readonly string[] {
  const images = useWebImagesStore((s) => s.images)
  const shown = useWebImagesStore((s) =>
    entryId === null ? NONE : (s.replies[keyOf(sessionId, entryId)] ?? NONE),
  )
  return useMemo(
    () =>
      [...new Set(shown)].filter((url) => {
        const state = images[keyOf(sessionId, url)]
        return state?.status === 'idle' && state.held !== 'user' && addressRisk(url) === null
      }),
    [images, shown, sessionId],
  )
}

export const imageSiteOf = (url: string): string => remoteImageUrl(url)?.hostname ?? ''

/** Whether the user trusted a site by name, which up to 0.2.4 was how its pictures came at all. */
export function useTrustsImageSite(site: string): boolean {
  return useSettingsStore((s) =>
    (s.settings.thread.autoLoadImagesFrom ?? DEFAULT_SETTINGS.thread.autoLoadImagesFrom).includes(
      site,
    ),
  )
}
