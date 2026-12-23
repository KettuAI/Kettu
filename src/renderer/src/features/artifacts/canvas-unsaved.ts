// The canvases whose latest changes their host could not save. The host keeps the changes and
// tries again; this window says so in the viewer, and asks before it closes or Kettu quits, since
// the changes are only in the host's memory. The canvas stays watched until they are saved, so the
// news arrives after its viewer closed too.

import { create } from 'zustand'
import type { CanvasUnsaved } from '@shared/artifact-canvas'
import { toast } from '@renderer/components/ui/toast'
import { artifactHost, hostAt } from '@renderer/lib/host'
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

export function watchUnsavedCanvases(): void {
  onArtifactEvent((event, hostId) => {
    if (event.type !== 'artifacts.canvas' || event.unsaved === undefined) return
    setCanvasUnsaved(hostId, event.id, event.unsaved)
  })
}
