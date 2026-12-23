// The one step before the latest version of an artifact leaves Kettu: exported, published, shared,
// copied or opened elsewhere. What the user changed and is in no version yet is saved first, in
// whichever window or on whichever device it was typed; when that fails, nothing is taken.

import { toast } from '@renderer/components/ui/toast'
import { artifactHost, errorCode, host, hostAt } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { setCanvasUnsaved } from './canvas-unsaved'
import { saveEditsHere } from './viewer-edits'

/** The user's latest changes could not be saved, so the latest version is without them. */
export class NotSavedError extends Error {}

/** A version about to leave the viewer: exported, published or opened elsewhere. */
export interface VersionTaken {
  id: string
  version: number
  /** A canvas, whose changes its host holds a while before they become a version. */
  canvas: boolean
  /** The latest is meant, not an earlier version picked in the history. */
  latest: boolean
}

function notSaved(unsaved: 'failed' | 'no_answer' | 'unknown'): NotSavedError {
  return new NotSavedError(i18n.t(`artifacts:unsaved.${unsaved}`))
}

function canvasNotSaved(unsaved: 'retrying' | 'too_large' | 'refused'): NotSavedError {
  return new NotSavedError(i18n.t(`artifacts:canvas.unsaved.kept.${unsaved}`))
}

/** The latest version of a host from before 0.1.100, which can only save a canvas's own changes. */
async function olderVersion({ id, canvas }: VersionTaken): Promise<number> {
  const hostId = artifactHost(id)
  if (canvas) {
    try {
      const saved = await hostAt(hostId, 'artifacts.canvasSave', { id })
      if (!saved.saved) throw canvasNotSaved(saved.unsaved ?? 'retrying')
      setCanvasUnsaved(hostId, id, null)
    } catch (error) {
      if (errorCode(error) !== 'unknown_method') throw error
    }
  }
  return (await host('artifacts.read', { id })).version
}

/**
 * The version to take: for the latest, the one that holds every change made so far. Throws
 * `NotSavedError` when one cannot be saved. `quiet` leaves out the note about an older host.
 */
export async function savedVersion(
  taken: VersionTaken,
  { quiet = false }: { quiet?: boolean } = {},
): Promise<number> {
  const { id, version, canvas, latest } = taken
  if (!latest) return version
  const here = await saveEditsHere(id)
  if (here) throw notSaved(here)
  const hostId = artifactHost(id)
  try {
    const saved = await hostAt(hostId, 'artifacts.saveFirst', { id })
    const { unsaved } = saved
    if (unsaved === 'failed' || unsaved === 'no_answer') throw notSaved(unsaved)
    if (canvas) setCanvasUnsaved(hostId, id, unsaved)
    if (unsaved) throw canvasNotSaved(unsaved)
    return saved.version
  } catch (error) {
    if (error instanceof NotSavedError) throw error
    if (errorCode(error) === 'unknown_method') {
      try {
        const older = await olderVersion(taken)
        if (!quiet) toast(i18n.t('artifacts:unsaved.olderHost'), undefined, { tone: 'warning' })
        return older
      } catch (failed) {
        if (failed instanceof NotSavedError) throw failed
        console.error('The artifact could not be saved first', failed)
      }
    } else console.error('The artifact could not be saved first', error)
    throw canvas ? canvasNotSaved('retrying') : notSaved('unknown')
  }
}

/** Runs `take` with the version to take; a save that failed is said with Retry. */
export function takeVersion(
  taken: VersionTaken,
  take: (version: number) => unknown,
  failed: (error: unknown) => void,
): void {
  savedVersion(taken)
    .then(take)
    .catch((error: unknown) => {
      if (!(error instanceof NotSavedError)) return failed(error)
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
