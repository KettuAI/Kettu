import { useContext, useEffect, useState, type RefObject } from 'react'
import { addressRisk, type AddressRisk } from '@shared/address-risk'
import type { PluginLinkCard } from '@shared/plugin-refs'
import { isPublicWebUrl } from '@shared/remote-images'
import { SessionIdContext } from '@renderer/features/session/media/grants'
import { sessionHost } from '@renderer/lib/host'
import { useLinkCard, useLinkMatch, type LinkMatch } from '@renderer/stores/plugin-refs'
import { showWebPreview, useWebPreviewState } from '@renderer/stores/web-previews'

// The title after a bare address, cut so a reference never takes over its line.
const TITLE_CHARS = 48

/** Clips an inline bare-link title so one reference never dominates a line of prose. */
export function clipLinkTitle(title: string): string {
  const chars = [...title]
  return chars.length > TITLE_CHARS ? chars.slice(0, TITLE_CHARS - 1).join('') + '…' : title
}

/** A link a plugin knows, once its card has come. Until then, and when it never does, it is plain. */
export interface PluginLink {
  found: LinkMatch
  card: PluginLinkCard
}

/** What a plugin said when its card did not come, for the plain link to say. */
export interface PluginLinkFailure {
  plugin: string
  message: string
}

/**
 * Whether a link is one a plugin draws as a reference, and the card the plugin gave for it, or what
 * the plugin said when it gave none. The card is asked for the first time the link scrolls into
 * view, and never blocks the reply.
 */
export function usePluginLink(
  url: string,
  anchor: RefObject<HTMLElement | null>,
): { link: PluginLink | null; failure: PluginLinkFailure | null; matched: boolean } {
  const sessionId = useContext(SessionIdContext)
  const hostId = sessionId ? sessionHost(sessionId) : null
  const found = useLinkMatch(hostId, url)
  const seen = useOnScreen(anchor, found !== null)
  const state = useLinkCard(hostId, found, url, seen)
  if (!found) return { link: null, failure: null, matched: false }
  if (state?.status === 'ready') {
    return { link: { found, card: state.card }, failure: null, matched: true }
  }
  // Only what the plugin itself said: a timeout or a dropped request has nothing of its own.
  const error = state?.status === 'failed' ? state.error : null
  const said = error?.code === 'failed' || error?.code === 'invalid' ? error.detail : undefined
  return {
    link: null,
    failure: said ? { plugin: found.source.title, message: said } : null,
    matched: true,
  }
}

/** A preview that waits for the user, since the link's address seems to carry something. */
export interface HeldPreview {
  risk: AddressRisk
  /** `empty`: the user asked for it and the page gave none. */
  status: 'waiting' | 'loading' | 'empty'
  show: () => void
}

/**
 * Automatic metadata card for an ordinary public web link, fetched once the link scrolls into view.
 * The card is null when disabled, still loading, or failed so the link stays plain. Unless
 * `loadsRisky`, one whose address seems to carry something waits for the user.
 */
export function useWebPreview(
  url: string,
  anchor: RefObject<HTMLElement | null>,
  enabled: boolean,
  loadsRisky: boolean,
): { card: PluginLinkCard | null; held: HeldPreview | null } {
  const sessionId = useContext(SessionIdContext)
  const hostId = sessionId ? sessionHost(sessionId) : null
  const risk = enabled && !loadsRisky && isPublicWebUrl(url) ? addressRisk(url) : null
  const seen = useOnScreen(anchor, enabled)
  const state = useWebPreviewState(hostId, url, enabled && seen, risk === null)
  if (state?.status === 'ready') return { card: state.card, held: null }
  if (risk === null) return { card: null, held: null }
  const status = state === undefined ? 'waiting' : state.status === 'failed' ? 'empty' : 'loading'
  return { card: null, held: { risk, status, show: () => showWebPreview(hostId, url) } }
}

const onScreenListeners = new Map<Element, Set<() => void>>()
let sharedOnScreenObserver: IntersectionObserver | null = null

function releaseElement(el: Element): void {
  onScreenListeners.delete(el)
  sharedOnScreenObserver?.unobserve(el)
  if (onScreenListeners.size === 0 && sharedOnScreenObserver) {
    sharedOnScreenObserver.disconnect()
    sharedOnScreenObserver = null
  }
}

function observeOnScreen(el: Element, onVisible: () => void): () => void {
  if (!sharedOnScreenObserver) {
    sharedOnScreenObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        const listeners = onScreenListeners.get(entry.target)
        if (!listeners) continue
        const snapshot = [...listeners]
        releaseElement(entry.target)
        for (const notify of snapshot) notify()
      }
    })
  }
  let listeners = onScreenListeners.get(el)
  if (!listeners) {
    listeners = new Set()
    onScreenListeners.set(el, listeners)
    sharedOnScreenObserver.observe(el)
  }
  listeners.add(onVisible)
  return () => {
    const current = onScreenListeners.get(el)
    if (!current) return
    current.delete(onVisible)
    if (current.size === 0) releaseElement(el)
  }
}

/** Whether the element has been in view yet, which it stays once it has. */
export function useOnScreen(target: RefObject<HTMLElement | null>, enabled: boolean): boolean {
  const [seen, setSeen] = useState(false)
  useEffect(() => {
    const el = target.current
    if (!enabled || seen || !el) return
    return observeOnScreen(el, () => setSeen(true))
  }, [enabled, seen, target])
  return seen
}
