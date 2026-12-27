// Input resolution for waiting manual (`by: you`) rounds in `TaskEngine.triggerInput`.
// Preserves pending retry text, choice, and attachments when a caller selects a branch without
// supplying replacement input, allows explicit replacement or clearing (`text: ''`, `choice: ''`,
// `attachments: []`), and reuses already-materialized pending retry attachments without
// re-materializing released upload IDs.

import type { StepInputAttachment, StepUserInput } from '@shared/workflow'

export interface PersonTriggerInputParams {
  text?: string
  choice?: string
  attachments?: StepInputAttachment[]
}

export type OrderedAttachmentSlot =
  { kind: 'preserved'; index: number } | { kind: 'new'; index: number }

export interface ResolvedPersonTriggerInput {
  text: string
  choice: string | null
  preservedAttachments: StepInputAttachment[]
  newAttachments: StepInputAttachment[]
  order: OrderedAttachmentSlot[]
  totalAttachmentCount: number
}

function matchesPendingAttachment(
  pending: StepInputAttachment,
  incoming: StepInputAttachment,
): boolean {
  if (pending.attachmentId && incoming.attachmentId) {
    return pending.attachmentId === incoming.attachmentId
  }
  return (
    Boolean(pending.path && incoming.path) &&
    pending.path === incoming.path &&
    pending.name === incoming.name &&
    pending.kind === incoming.kind
  )
}

/**
 * Merges incoming `tasks.triggerInput` fields against any pending retry `userInput` stored on
 * the waiting manual round:
 * - Omitted fields (`undefined`) preserve the pending retry value.
 * - Explicitly supplied fields (including `text: ''`, `choice: ''`, or `attachments: []`)
 *   replace or clear the corresponding pending value.
 * - Incoming attachments matching already-materialized pending attachments are preserved directly
 *   so they are not re-materialized after `retriggerStep` released their upload IDs.
 */
export function resolvePersonTriggerInput(
  pending: StepUserInput | null | undefined,
  params: PersonTriggerInputParams,
): ResolvedPersonTriggerInput {
  const text = params.text !== undefined ? params.text.trim() : (pending?.text?.trim() ?? '')
  const choice =
    params.choice !== undefined ? params.choice.trim() || null : pending?.choice?.trim() || null

  const pendingAttachments = pending?.attachments ?? []
  if (params.attachments === undefined) {
    const preservedAttachments = pendingAttachments.map((att) => ({ ...att }))
    return {
      text,
      choice,
      preservedAttachments,
      newAttachments: [],
      order: preservedAttachments.map((_, index) => ({ kind: 'preserved' as const, index })),
      totalAttachmentCount: preservedAttachments.length,
    }
  }

  const usedPending = new Set<number>()
  const preservedAttachments: StepInputAttachment[] = []
  const newAttachments: StepInputAttachment[] = []
  const order: OrderedAttachmentSlot[] = []

  for (const incoming of params.attachments) {
    const matchIndex = pendingAttachments.findIndex(
      (candidate, idx) => !usedPending.has(idx) && matchesPendingAttachment(candidate, incoming),
    )
    if (matchIndex >= 0) {
      usedPending.add(matchIndex)
      const index = preservedAttachments.length
      preservedAttachments.push({ ...pendingAttachments[matchIndex]! })
      order.push({ kind: 'preserved', index })
    } else {
      const index = newAttachments.length
      newAttachments.push(incoming)
      order.push({ kind: 'new', index })
    }
  }

  return {
    text,
    choice,
    preservedAttachments,
    newAttachments,
    order,
    totalAttachmentCount: order.length,
  }
}

/** Reassembles preserved pending attachments and newly materialized attachments in original order. */
export function combinePersonTriggerAttachments(
  resolved: ResolvedPersonTriggerInput,
  materializedNew: readonly StepInputAttachment[],
): StepInputAttachment[] {
  return resolved.order.map((slot) =>
    slot.kind === 'preserved'
      ? resolved.preservedAttachments[slot.index]!
      : materializedNew[slot.index]!,
  )
}
