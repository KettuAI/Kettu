import { useContext, useEffect, useState, type RefObject } from 'react'
import type { PluginLinkCard } from '@shared/plugin-refs'
import { SessionIdContext } from '@renderer/features/session/media/grants'
import { sessionHost } from '@renderer/lib/host'
import { useLinkCard, useLinkMatch, type LinkMatch } from '@renderer/stores/plugin-refs'
import { useWebPreviewCard } from '@renderer/stores/web-previews'
import type { StreamGate } from './live'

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
  streamGate?: StreamGate | null,
): { link: PluginLink | null; failure: PluginLinkFailure | null; matched: boolean } {
  const sessionId = useContext(SessionIdContext)
  const hostId = sessionId ? sessionHost(sessionId) : null
  const found = useLinkMatch(hostId, url)
  const seen = useOnScreen(anchor, found !== null, streamGate)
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

/**
 * Automatic metadata card for an ordinary public web link, fetched once the link scrolls into view.
 * Returns null when disabled, still loading, or failed so the link stays plain.
 */
export function useWebPreview(
  url: string,
  anchor: RefObject<HTMLElement | null>,
  enabled: boolean,
  streamGate?: StreamGate | null,
): PluginLinkCard | null {
  const sessionId = useContext(SessionIdContext)
  const hostId = sessionId ? sessionHost(sessionId) : null
  const seen = useOnScreen(anchor, enabled, streamGate)
  return useWebPreviewCard(hostId, url, enabled && seen)
}

interface OnScreenEntry {
  intersecting: boolean
  listeners: Set<{ gate: StreamGate | null; notify: () => void }>
}

const onScreenEntries = new Map<Element, OnScreenEntry>()
let sharedOnScreenObserver: IntersectionObserver | null = null

function releaseElement(el: Element): void {
  onScreenEntries.delete(el)
  sharedOnScreenObserver?.unobserve(el)
  if (onScreenEntries.size === 0 && sharedOnScreenObserver) {
    sharedOnScreenObserver.disconnect()
    sharedOnScreenObserver = null
  }
}

function flushElement(el: Element, entry: OnScreenEntry): void {
  const ready: Array<{ gate: StreamGate | null; notify: () => void }> = []
  for (const listener of entry.listeners) {
    if (!listener.gate?.live) ready.push(listener)
  }
  if (ready.length === 0) return
  for (const listener of ready) entry.listeners.delete(listener)
  if (entry.listeners.size === 0) releaseElement(el)
  for (const listener of ready) listener.notify()
}

function observeOnScreen(el: Element, gate: StreamGate | null, onVisible: () => void): () => void {
  if (!sharedOnScreenObserver) {
    sharedOnScreenObserver = new IntersectionObserver((entries) => {
      for (const ioEntry of entries) {
        const record = onScreenEntries.get(ioEntry.target)
        if (!record) continue
        record.intersecting = ioEntry.isIntersecting
        if (ioEntry.isIntersecting) flushElement(ioEntry.target, record)
      }
    })
  }
  let record = onScreenEntries.get(el)
  if (record?.intersecting && !gate?.live) {
    onVisible()
    return () => {}
  }
  if (!record) {
    record = { intersecting: false, listeners: new Set() }
    onScreenEntries.set(el, record)
    sharedOnScreenObserver.observe(el)
  }
  const listener = { gate, notify: onVisible }
  record.listeners.add(listener)

  let unsubGate: (() => void) | null = null
  if (gate?.live) {
    unsubGate = gate.subscribeSettled(() => {
      unsubGate?.()
      unsubGate = null
      const current = onScreenEntries.get(el)
      if (!current || !current.intersecting) return
      if (!current.listeners.delete(listener)) return
      if (current.listeners.size === 0) releaseElement(el)
      onVisible()
    })
  }

  return () => {
    unsubGate?.()
    unsubGate = null
    const current = onScreenEntries.get(el)
    if (!current) return
    current.listeners.delete(listener)
    if (current.listeners.size === 0) releaseElement(el)
  }
}

/** Whether the element has been in view yet, which it stays once it has. */
export function useOnScreen(
  target: RefObject<HTMLElement | null>,
  enabled: boolean,
  streamGate?: StreamGate | null,
): boolean {
  const [seen, setSeen] = useState(false)
  useEffect(() => {
    const el = target.current
    if (!enabled || seen || !el) return
    return observeOnScreen(el, streamGate ?? null, () => setSeen(true))
  }, [enabled, seen, target, streamGate])
  return seen
}
