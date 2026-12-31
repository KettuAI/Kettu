// What a side chat's thread has besides a session's: up to when the main conversation was read,
// the way back to it under an answer, and a word on what was held back.

import { useState } from 'react'
import { ArrowMoveUpLeftIcon, ViewIcon } from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import type { ThreadEntry } from '@shared/thread'
import { Button } from '@renderer/components/ui/button'
import { Glyph } from '@renderer/features/shell/glyph'
import { clockTime, daysBefore, monthDayTime } from '@renderer/lib/format'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { setSideAccess } from './side-actions'
import { useSideChat } from './side-context'

type UserEntry = Extract<ThreadEntry, { kind: 'user' }>

/** Above a question: the main conversation as its answer knows it. */
export function SideRead({ read }: { read: NonNullable<UserEntry['read']> }) {
  const { t } = useTranslation('session')
  const chat = useSideChat()
  // In a side panel tab, the initial read time stands in the context bar above the thread.
  if (chat?.place === 'panel' && !read.turns) return null
  const time = daysBefore(read.at) === 0 ? clockTime(read.at) : monthDayTime(read.at)
  return (
    <div className="ks-side-read">
      <span>
        {read.turns ? t('side.readOn', { count: read.turns, time }) : t('side.read', { time })}
      </span>
    </div>
  )
}

/** Puts an answer into the main conversation's composer. */
export function BringBack({ onClick }: { onClick: () => void }) {
  const { t } = useTranslation('session')
  return (
    <button type="button" className="ks-side-put" onClick={onClick}>
      <Glyph icon={ArrowMoveUpLeftIcon} size={14} />
      {t('side.bringBack')}
    </button>
  )
}

/** Under the last answer when its agent wanted to change something: only looking is why it did not. */
export function HeldBack({ sessionId, replyId }: { sessionId: string; replyId: string }) {
  const { t } = useTranslation('session')
  const looks = useSessionsStore((s) => s.byId[sessionId]?.side?.access === 'read')
  const [allowed, setAllowed] = useState(false)
  const held = useThreadsStore((s) => {
    const state = s.replicas[sessionId]?.state
    if (!state) return false
    for (let i = state.order.lastIndexOf(replyId); i >= 0; i--) {
      const entry = state.byId[state.order[i]!]
      if (entry?.kind === 'user') return false
      const result = entry?.kind === 'tool' ? entry.permissionResult : null
      if (typeof result === 'object' && result?.by === 'side') return true
    }
    return false
  })
  if (!held || !(looks || allowed)) return null
  return (
    <div className="ks-side-held">
      <Glyph icon={ViewIcon} size={15} />
      <span>{allowed ? t('side.allowed') : t('side.held')}</span>
      {!allowed && (
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            setAllowed(true)
            void setSideAccess(sessionId, 'follow')
          }}
        >
          {t('side.allow')}
        </Button>
      )}
    </div>
  )
}
