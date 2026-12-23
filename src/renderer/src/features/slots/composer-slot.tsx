import { draftPlace, type DraftBox } from './draft-place'
import { useSlotActions } from './slot-actions'
import { SlotButtons } from './slot-buttons'

const DRAFT = {}

/** Plugins' buttons beside the composer's own controls, for what it holds. */
export function ComposerSlot({ box }: { box: DraftBox }) {
  const actions = useSlotActions('composer.action', { ...draftPlace(box), facts: DRAFT })
  return <SlotButtons bar="composer" actions={actions} />
}
