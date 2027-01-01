// The pictures of replies that lie on the web: what is known of each, and what the user asked for.
// The host gets them and keeps them with the session; the page never asks a site itself.

import { useMemo } from 'react'
import { create } from 'zustand'
import {
  MAX_IMAGE_SITES,
  remoteImageUrl,
  type RemoteImageAsk,
  type RemoteImageFailure,
  type RemoteImageResult,
} from '@shared/remote-images'
import { DEFAULT_SETTINGS } from '@shared/settings'
import { toast } from '@renderer/components/ui/toast'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { useSettingsStore } from '@renderer/stores/settings-store'

export type WebImageState =
  /** Waits for a click. `site` is where a redirect stopped; one `held` does not load by itself. */
  | { status: 'idle'; site?: string; held?: true }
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
    case 'redirected':
      return { status: 'idle', site: result.site }
    case 'failed':
      return { status: 'failed', reason: result.reason, code: result.status }
    case 'unloaded':
      return ask.how === 'saved' ? { status: 'idle' } : { status: 'idle', held: true }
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

/** Gets a picture because the user asked for it. */
export function loadWebImage(sessionId: string, url: string): void {
  void request(sessionId, url, { how: 'click' })
}

/** Gets a picture because the user trusts its site. */
export function loadTrustedWebImage(sessionId: string, url: string): void {
  void request(sessionId, url, { how: 'trusted', sites: [...trustedSites()] })
}

export function cancelWebImage(sessionId: string, url: string): void {
  const key = keyOf(sessionId, url)
  asking.delete(key)
  put(key, { status: 'idle', held: true })
  host('links.cancelImage', { sessionId, url }).catch(() => {})
}

/** The kept copy could not be read or drawn. */
export function dropWebImage(sessionId: string, url: string, broken: boolean): void {
  put(
    keyOf(sessionId, url),
    broken ? { status: 'failed', reason: 'unsupported' } : { status: 'idle', held: true },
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

/** The pictures of a reply that wait for a click, each once. */
export function useWaitingWebImages(sessionId: string, entryId: string | null): readonly string[] {
  const images = useWebImagesStore((s) => s.images)
  const shown = useWebImagesStore((s) =>
    entryId === null ? NONE : (s.replies[keyOf(sessionId, entryId)] ?? NONE),
  )
  return useMemo(
    () =>
      [...new Set(shown)].filter((url) => {
        const status = images[keyOf(sessionId, url)]?.status
        return status === undefined || status === 'idle'
      }),
    [images, shown, sessionId],
  )
}

export const imageSiteOf = (url: string): string => remoteImageUrl(url)?.hostname ?? ''

const trustedSites = (): readonly string[] =>
  useSettingsStore.getState().settings.thread.autoLoadImagesFrom ??
  DEFAULT_SETTINGS.thread.autoLoadImagesFrom

export function useTrustsImageSite(site: string): boolean {
  return useSettingsStore((s) =>
    (s.settings.thread.autoLoadImagesFrom ?? DEFAULT_SETTINGS.thread.autoLoadImagesFrom).includes(
      site,
    ),
  )
}

/** Writes the list; says why when it could not. */
async function setSites(sites: string[]): Promise<boolean> {
  try {
    await useSettingsStore.getState().update({ thread: { autoLoadImagesFrom: sites } })
    return true
  } catch (error) {
    toast(errorMessage(error), undefined, { tone: 'warning' })
    return false
  }
}

/** From now on the pictures of a site load once they come near the view. */
export async function trustImageSite(site: string): Promise<void> {
  const others = trustedSites().filter((known) => known !== site)
  if (!(await setSites([...others, site].slice(-MAX_IMAGE_SITES)))) return
  toast(i18n.t('session:webImage.trusted', { site }), {
    label: i18n.t('common:actions.undo'),
    onClick: () => void untrustImageSite(site),
  })
}

export async function untrustImageSite(site: string): Promise<void> {
  if (!(await setSites(trustedSites().filter((known) => known !== site)))) return
  toast(i18n.t('session:webImage.untrusted', { site }))
}
