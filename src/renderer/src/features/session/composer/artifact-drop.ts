import { useEffect, type RefObject } from 'react'
import { toast } from '@renderer/components/ui/toast'
import { i18n } from '@renderer/lib/i18n'
import { ARTIFACT_DRAG_TYPE, attachArtifactToDraft, droppedArtifact } from './artifact-attachments'

const carriesArtifact = (event: DragEvent) =>
  !!event.dataTransfer?.types.includes(ARTIFACT_DRAG_TYPE)

/**
 * An artifact row dropped on the composer's card becomes a reference in `draft`, like one picked
 * from the `+` menu; only the artifacts of `hostId`, the host the message goes to, are taken.
 * While one is over it the card carries `data-artifact-drop`, its words, which draw the frame.
 * A count of entries tells when the drag has left, since its events fire on every element it
 * crosses.
 */
export function useArtifactDrop(
  box: RefObject<HTMLElement | null>,
  draft: string,
  hostId: string | null,
  disabled: boolean,
): void {
  useEffect(() => {
    const field = box.current
    // Test renderers hand the box a stand-in that is not a DOM element.
    if (!field || typeof field.closest !== 'function' || disabled) return
    const card = field.closest<HTMLElement>('.ui-ccc__write') ?? field
    let depth = 0
    const show = (on: boolean): void => {
      if (on) card.dataset.artifactDrop = i18n.t('composer:artifacts.dropToReference')
      else delete card.dataset.artifactDrop
    }
    const enter = (event: DragEvent): void => {
      if (!carriesArtifact(event)) return
      event.preventDefault()
      depth += 1
      show(true)
    }
    const over = (event: DragEvent): void => {
      if (!carriesArtifact(event)) return
      event.preventDefault()
      event.dataTransfer!.dropEffect = 'copy'
    }
    const leave = (event: DragEvent): void => {
      if (!carriesArtifact(event)) return
      depth = Math.max(0, depth - 1)
      if (depth === 0) show(false)
    }
    const drop = (event: DragEvent): void => {
      if (!carriesArtifact(event)) return
      event.preventDefault()
      event.stopPropagation()
      depth = 0
      show(false)
      const artifact = droppedArtifact(event.dataTransfer!.getData(ARTIFACT_DRAG_TYPE))
      if (!artifact) return
      if ((artifact.hostId ?? null) !== hostId) {
        toast(i18n.t('composer:artifacts.otherHost'), undefined, { tone: 'warning' })
        return
      }
      attachArtifactToDraft(draft, artifact)
    }
    card.addEventListener('dragenter', enter)
    card.addEventListener('dragover', over)
    card.addEventListener('dragleave', leave)
    card.addEventListener('drop', drop)
    return () => {
      show(false)
      card.removeEventListener('dragenter', enter)
      card.removeEventListener('dragover', over)
      card.removeEventListener('dragleave', leave)
      card.removeEventListener('drop', drop)
    }
  }, [box, draft, hostId, disabled])
}
