// The registrable domain of a host, by the Public Suffix List. The list is a large table, so it is
// read once the window is idle, or when a link is first opened, and not with the app.

import { useSyncExternalStore } from 'react'

type Tldts = typeof import('tldts')

let list: Tldts | null = null
let reading: Promise<void> | null = null
const listeners = new Set<() => void>()

/** Reads the list, once. A failed read is tried again by the next call. */
export function loadSiteDomains(): Promise<void> {
  if (list) return Promise.resolve()
  reading ??= import('tldts')
    .then((module) => {
      list = module
      for (const listener of listeners) listener()
    })
    .finally(() => {
      reading = null
    })
  return reading
}

/** Runs `task` with the list: at once when it is here, else once it was read or could not be. */
export function withSiteDomains(task: () => void): void {
  if (list) return task()
  loadSiteDomains()
    .catch((error: unknown) => console.warn('Could not read the list of public suffixes', error))
    .then(task)
}

export function hasSiteDomains(): boolean {
  return list !== null
}

/** The registrable domain of `host`; null when it has none, or while the list is not here. */
export function siteDomain(host: string): string | null {
  return list?.getDomain(host, { allowPrivateDomains: true }) ?? null
}

function onSiteDomains(listener: () => void): () => void {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** `hasSiteDomains` for a component that shows a host by its domain. */
export function useSiteDomains(): boolean {
  return useSyncExternalStore(onSiteDomains, hasSiteDomains, hasSiteDomains)
}
