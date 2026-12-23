// The canvases whose latest changes their host could not save. The host keeps the changes and
// tries again; this window says so in the viewer, and asks before it closes or Kettu quits, since
// the changes are only in the host's memory. The canvas stays watched until they are saved, so the
// news arrives after its viewer closed too.

import { create } from 'zustand'
import type { CanvasUnsaved } from '@shared/artifact-canvas'
import { toast } from '@renderer/components/ui/toast'
import { artifactHost, errorCode, hostAt } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { onArtifactEvent } from '@renderer/stores/artifacts'
import { unsavedGuardController } from '@renderer/stores/unsaved-guard'
import { resolveArtifactTitle } from './unsaved'

const useCanvasUnsavedStore = create<{ byKey: Record<string, CanvasUnsaved> }>()(() => ({
  byKey: {},
}))

/** Stops watching and guarding each canvas in the store. */
const releases = new Map<string, () => void>()

const keyOf = (hostId: string | null, id: string): string => `${hostId ?? ''}\0${id}`

/** Why the canvas's latest changes are not saved, null when they are. */
export function useCanvasUnsaved(id: string): CanvasUnsaved | null {
  return useCanvasUnsavedStore((s) => s.byKey[keyOf(artifactHost(id), id)] ?? null)
}

export function setCanvasUnsaved(
  hostId: string | null,
  id: string,
  unsaved: CanvasUnsaved | null,
): void {
  const key = keyOf(hostId, id)
  const was = useCanvasUnsavedStore.getState().byKey[key] ?? null
  if (was === unsaved) return
  useCanvasUnsavedStore.setState((s) => {
    const byKey = { ...s.byKey }
    if (unsaved) byKey[key] = unsaved
    else delete byKey[key]
    return { byKey }
  })
  if (!unsaved) {
    releases.get(key)?.()
    releases.delete(key)
  } else if (!was) {
    void hostAt(hostId, 'artifacts.watch', { id }).catch(() => {})
    const unregister = unsavedGuardController.register({
      id: `canvas:${key}`,
      scope: 'window',
      isDirty: () => key in useCanvasUnsavedStore.getState().byKey,
      getName: () => resolveArtifactTitle(id),
      save: async () => {
        const saved = await saveCanvas(hostId, id)
        // The canvas may not be on screen to say so itself.
        if (!saved) toast(i18n.t('artifacts:canvas.unsaved.still'), undefined, { tone: 'warning' })
        return saved
      },
    })
    releases.set(key, () => {
      unregister()
      void hostAt(hostId, 'artifacts.unwatch', { id }).catch(() => {})
    })
  }
}

/** Tries the save again now: whether everything is saved. */
export async function saveCanvas(hostId: string | null, id: string): Promise<boolean> {
  const { saved } = await hostAt(hostId, 'artifacts.canvasSave', { id }).catch((error: unknown) => {
    console.error('The canvas could not be saved', error)
    return { saved: false }
  })
  if (saved) setCanvasUnsaved(hostId, id, null)
  return saved
}

/** The user's changes to a canvas could not be saved, so its latest version is without them. */
export class CanvasNotSavedError extends Error {}

/** A version about to leave the viewer: exported, published or opened elsewhere. */
export interface VersionTaken {
  id: string
  version: number
  /** Only a canvas keeps changes for a while before they become a version. */
  canvas: boolean
  /** The latest is meant, not an earlier version picked in the history. */
  latest: boolean
}

/**
 * The version to take: for the latest of a canvas, the one its host makes of the changes that are
 * in none yet, by any client. Throws `CanvasNotSavedError` when they cannot be saved.
 */
export async function savedVersion({ id, version, canvas, latest }: VersionTaken): Promise<number> {
  if (!canvas || !latest) return version
  const hostId = artifactHost(id)
  try {
    const saved = await hostAt(hostId, 'artifacts.canvasSave', { id })
    setCanvasUnsaved(hostId, id, saved.unsaved)
    if (saved.saved) return saved.version
    throw new CanvasNotSavedError(i18n.t(`artifacts:canvas.unsaved.kept.${saved.unsaved!}`))
  } catch (error) {
    // A host from before 0.1.100 cannot be asked to save.
    if (errorCode(error) === 'unknown_method') return version
    if (error instanceof CanvasNotSavedError) throw error
    console.error('The canvas could not be saved', error)
    throw new CanvasNotSavedError(i18n.t('artifacts:canvas.unsaved.kept.retrying'))
  }
}

/** Runs `take` with the version to take; a save that failed is said with Retry. */
export function takeVersion(
  taken: VersionTaken,
  take: (version: number) => Promise<unknown>,
  failed: (error: unknown) => void,
): void {
  savedVersion(taken)
    .then(take)
    .catch((error: unknown) => {
      if (!(error instanceof CanvasNotSavedError)) return failed(error)
      toast(
        error.message,
        {
          label: i18n.t('common:actions.retry'),
          onClick: () => takeVersion(taken, take, failed),
        },
        { tone: 'warning' },
      )
    })
}

export function watchUnsavedCanvases(): void {
  onArtifactEvent((event, hostId) => {
    if (event.type !== 'artifacts.canvas' || event.unsaved === undefined) return
    setCanvasUnsaved(hostId, event.id, event.unsaved)
  })
}
