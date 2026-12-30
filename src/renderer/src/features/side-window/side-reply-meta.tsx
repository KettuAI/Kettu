// Lazy-loaded reply footer metadata for side chats: truncates the model name first while keeping
// the turn duration intact on the same row and revealing the full model name on hover.

import type { ReactNode } from 'react'
import type { ThreadEntry } from '@shared/thread'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { MessageTime } from '@renderer/features/session/entries/message-time'
import { useSideReplyModel } from './side-model-state'

type TurnEndEntry = Extract<ThreadEntry, { kind: 'turn_end' }>

export default function SideReplyMeta({
  sessionId,
  end,
  at,
  completedDuration,
  onTimeOpenChange,
}: {
  sessionId: string
  end: TurnEndEntry | undefined
  at: number | undefined
  completedDuration: { label: string; title: string } | null
  onTimeOpenChange: (open: boolean) => void
}): ReactNode {
  const sideModelName = useSideReplyModel(sessionId, end)
  // A side chat's row is short of room, and its head says when it was asked.
  const shownAt = completedDuration || sideModelName ? undefined : at
  if (sideModelName === null && shownAt === undefined && completedDuration === null) return null
  return (
    <span className="ks-reply-foot__meta tabular">
      {sideModelName && (
        <Tooltip>
          <TooltipTrigger render={<span className="ks-reply-foot__model" />}>
            {sideModelName}
          </TooltipTrigger>
          <TooltipContent side="top" align="start">
            {sideModelName}
          </TooltipContent>
        </Tooltip>
      )}
      {sideModelName && (shownAt !== undefined || completedDuration) && (
        <span className="ks-reply-foot__sep" aria-hidden>
          {' · '}
        </span>
      )}
      {shownAt !== undefined && (
        <MessageTime at={shownAt} format="medium" capitalize onOpenChange={onTimeOpenChange} />
      )}
      {shownAt !== undefined && completedDuration && (
        <span className="ks-reply-foot__sep" aria-hidden>
          {' · '}
        </span>
      )}
      {completedDuration && (
        <span className="ks-reply-foot__duration" title={completedDuration.title}>
          {completedDuration.label}
        </span>
      )}
    </span>
  )
}
