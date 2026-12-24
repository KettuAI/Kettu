// Which other host each artifact is on, as this computer keeps it between starts.

import { ARTIFACT_ID } from '@shared/artifacts'
import { DEVICE_ID } from '@shared/remote/device'
import { readJson, writeJson } from './storage'

const KEY = 'hosts.artifacts'

/** As many artifacts of other hosts as a window is likely to show again after a restart. */
const MAX_KEPT = 2_000

/** A browser keeps nothing of what its hosts hold, and may open with another one next time. */
function keepsNothing(): boolean {
  return typeof window !== 'undefined' && window.kettu?.client === 'web'
}

export function keptArtifactHosts(): [string, string][] {
  if (keepsNothing()) return []
  const kept = readJson<unknown>(KEY, null)
  if (typeof kept !== 'object' || kept === null) return []
  return Object.entries(kept).filter(
    (entry): entry is [string, string] =>
      ARTIFACT_ID.test(entry[0]) && typeof entry[1] === 'string' && DEVICE_ID.test(entry[1]),
  )
}

let saving: ReturnType<typeof setTimeout> | null = null

/** Writes `hosts` down soon, as they are by then. */
export function keepArtifactHosts(hosts: ReadonlyMap<string, string>): void {
  if (keepsNothing()) return
  saving ??= setTimeout(() => {
    saving = null
    writeJson(KEY, Object.fromEntries([...hosts].slice(-MAX_KEPT)))
  }, 2000)
}
