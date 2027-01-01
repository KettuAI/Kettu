// Where this device left each artifact, which its host keeps: read when a viewer opens from a list,
// and kept a moment after the place on screen settles.

import { useEffect, useState } from 'react'
import { sanitizeArtifactPosition, type ArtifactPosition } from '@shared/artifact-positions'
import { host } from '@renderer/lib/host'
import { clearArtifactViewerState } from '@renderer/stores/artifact-viewer'

/** How long the place on screen stays put before it is kept. */
const KEEP_AFTER_MS = 1_500

/**
 * Where this device left the artifact: undefined while it is read, null when it never left it
 * anywhere or its host keeps no positions.
 */
export function useKeptPosition(id: string, enabled: boolean): ArtifactPosition | null | undefined {
  const [read, setRead] = useState<{ id: string; position: ArtifactPosition | null } | null>(null)
  useEffect(() => {
    if (!enabled) return
    let live = true
    host('artifacts.position', { id })
      .catch(() => null)
      .then((position) => {
        if (live) setRead({ id, position: position ? sanitizeArtifactPosition(position) : null })
      })
    return () => {
      live = false
    }
  }, [id, enabled])
  return read?.id === id ? read.position : undefined
}

const keeping = new Map<
  string,
  { timer: ReturnType<typeof setTimeout>; key: string; keep: () => void }
>()
const kept = new Map<string, string>()

/** Keeps where this device is in the artifact once it stays there; the same place is kept once. */
export function keepPosition(id: string, position: ArtifactPosition): void {
  const safe = sanitizeArtifactPosition(position)
  const key = JSON.stringify(safe)
  const waiting = keeping.get(id)
  if (waiting?.key === key) return
  if (waiting) clearTimeout(waiting.timer)
  if (kept.get(id) === key) {
    keeping.delete(id)
    return
  }
  const keep = (): void => {
    keeping.delete(id)
    kept.set(id, key)
    void host('artifacts.keepPosition', { id, position: safe }).catch(() => kept.delete(id))
  }
  keeping.set(id, { timer: setTimeout(keep, KEEP_AFTER_MS), key, keep })
}

/** Keeps the place on screen at once, for another window that opens the artifact there. */
export function keepPositionNow(id: string): void {
  const waiting = keeping.get(id)
  if (!waiting) return
  clearTimeout(waiting.timer)
  waiting.keep()
}

/** Another window went on in the artifact, so this one opens it where that left it. */
export function leftElsewhere(id: string): void {
  const waiting = keeping.get(id)
  if (waiting) clearTimeout(waiting.timer)
  keeping.delete(id)
  kept.delete(id)
  clearArtifactViewerState(new Set([id]))
}

window.addEventListener('pagehide', () => {
  for (const id of [...keeping.keys()]) keepPositionNow(id)
})
