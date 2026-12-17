// Images the host keeps in its thread store, which a thread names by hash: their bytes are read
// once one comes near the view, and kept, by hash, while something shows them.

import { useEffect, useState } from 'react'
import { errorMessage, host } from '@renderer/lib/host'

const isWebClient = (): boolean =>
  typeof window !== 'undefined' &&
  (window as { kettu?: { client?: string } }).kettu?.client === 'web'

/** How long bytes no picture shows are kept, for one scrolled back to. */
const KEEP_MS_DESKTOP = 60_000
const KEEP_MS_WEB = 15_000
/** Upper bounds on unreferenced cached blobs before immediate LRU eviction. */
const MAX_IDLE_DESKTOP = 64
const MAX_IDLE_WEB = 24
const MAX_IDLE_BYTES_DESKTOP = 96 * 1024 * 1024
const MAX_IDLE_BYTES_WEB = 32 * 1024 * 1024

interface Held {
  hash: string
  url: Promise<string>
  objectUrl: string | null
  users: number
  bytes: number
  timer: ReturnType<typeof setTimeout> | null
  dropped: boolean
}

export interface StoredImageLease {
  url: Promise<string>
  release: () => void
}

const held = new Map<string, Held>()
const idleOrder = new Set<Held>()
let idleBytes = 0

function dropHeld(entry: Held): void {
  if (entry.timer) clearTimeout(entry.timer)
  entry.timer = null
  if (idleOrder.delete(entry)) idleBytes -= entry.bytes
  if (held.get(entry.hash) === entry) held.delete(entry.hash)
  if (entry.dropped) return
  entry.dropped = true
  const objectUrl = entry.objectUrl
  entry.objectUrl = null
  if (objectUrl) URL.revokeObjectURL(objectUrl)
}

function trimIdle(): void {
  const maxEntries = isWebClient() ? MAX_IDLE_WEB : MAX_IDLE_DESKTOP
  const maxBytes = isWebClient() ? MAX_IDLE_BYTES_WEB : MAX_IDLE_BYTES_DESKTOP
  while (idleOrder.size > maxEntries || idleBytes > maxBytes) {
    const oldest = idleOrder.values().next().value
    if (!oldest) break
    dropHeld(oldest)
  }
}

export function acquireStoredImage(sessionId: string, hash: string): StoredImageLease {
  let entry = held.get(hash)
  if (!entry) {
    const added: Held = {
      hash,
      url: Promise.resolve(''),
      objectUrl: null,
      users: 0,
      bytes: 0,
      timer: null,
      dropped: false,
    }
    const url = host('sessions.blob', { sessionId, hash }).then(({ mimeType, bytes }) => {
      if (added.dropped || held.get(hash) !== added) return ''
      const blob = new Blob([bytes], { type: mimeType })
      added.bytes = blob.size
      if (idleOrder.has(added)) {
        idleBytes += added.bytes
        trimIdle()
      }
      if (added.dropped || held.get(hash) !== added) return ''
      const objectUrl = URL.createObjectURL(blob)
      added.objectUrl = objectUrl
      return objectUrl
    })
    added.url = url
    // A read that failed is asked again the next time.
    url.catch(() => {
      dropHeld(added)
    })
    held.set(hash, added)
    entry = added
  }
  if (entry.timer) clearTimeout(entry.timer)
  entry.timer = null
  if (idleOrder.delete(entry)) idleBytes -= entry.bytes
  entry.users++
  const heldEntry = entry
  let released = false
  return {
    url: heldEntry.url,
    release: () => {
      if (released) return
      released = true
      releaseEntry(heldEntry)
    },
  }
}

function releaseEntry(entry: Held): void {
  entry.users = Math.max(0, entry.users - 1)
  if (entry.dropped || entry.users > 0 || held.get(entry.hash) !== entry) return
  if (!idleOrder.has(entry)) {
    idleOrder.add(entry)
    idleBytes += entry.bytes
  }
  if (entry.timer) clearTimeout(entry.timer)
  const keepMs = isWebClient() ? KEEP_MS_WEB : KEEP_MS_DESKTOP
  entry.timer = setTimeout(() => dropHeld(entry), keepMs)
  trimIdle()
}

export function resetStoredImageCacheForTest(): void {
  for (const entry of [...held.values()]) dropHeld(entry)
  for (const entry of [...idleOrder]) dropHeld(entry)
  idleBytes = 0
}

export type StoredImage =
  { state: 'loading' } | { state: 'ready'; url: string } | { state: 'failed'; message: string }

/**
 * A stored image's object URL, read once `near` and kept while the caller shows it; `attempt`
 * reads it again after a failure.
 */
export function useStoredImage(
  sessionId: string,
  hash: string | null,
  near: boolean,
  attempt = 0,
): StoredImage {
  const [shown, setShown] = useState<{ key: string; image: StoredImage } | null>(null)
  const key = `${sessionId}:${hash}:${attempt}`
  useEffect(() => {
    if (!hash || !near) return
    let current = true
    const lease = acquireStoredImage(sessionId, hash)
    lease.url.then(
      (url) => current && setShown({ key, image: { state: 'ready', url } }),
      (error: unknown) =>
        current && setShown({ key, image: { state: 'failed', message: errorMessage(error) } }),
    )
    return () => {
      current = false
      lease.release()
    }
  }, [sessionId, hash, near, key])
  return hash && near && shown?.key === key ? shown.image : { state: 'loading' }
}
