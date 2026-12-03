import { useCallback, useRef, type ReactNode } from 'react'
import { ArrowDown01Icon, ArrowUp01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { Trans, useTranslation } from 'react-i18next'
import type { ArtifactWriting } from '@shared/artifacts'
import type { AgentId } from '@shared/agents'
import './agent-follow.css'

/** Where the agent's place is from what the view shows; null while it cannot be told. */
export type AgentSight = 'in' | 'above' | 'below' | null

/**
 * An agent writing the artifact, as a view of one kind draws and follows it: what it writes and
 * where, and the asks of the viewer's Follow.
 */
export interface AgentFollow {
  writing: ArtifactWriting
  agentId: AgentId
  hostId: string | null
  name: string
  /** The agent's mark, in one color, for its flag. */
  mark: ReactNode
  following: boolean
  /** Changes when the view should bring the agent's place into sight. */
  reveal: number
  /** The view says whether the place is in sight, and what the place is called there. */
  onSight: (sight: AgentSight, label: string | null) => void
  /** The user moved the view themselves, which stops following. */
  onMoved: () => void
}

/** How long the scroll a reveal starts may run before a scroll counts as the user's own. */
const REVEAL_MS = 900

/**
 * A view's side of Follow: `revealed` marks a scroll the view starts for the agent, and `moved`
 * tells the viewer of a scroll that was not one of those.
 */
export function useFollowScroll(follow: AgentFollow | null) {
  const at = useRef(0)
  const revealed = useCallback(() => {
    at.current = performance.now()
  }, [])
  const following = !!follow?.following
  const onMoved = follow?.onMoved
  const moved = useCallback(() => {
    if (following && performance.now() - at.current > REVEAL_MS) onMoved?.()
  }, [following, onMoved])
  return { revealed, moved }
}

/**
 * While the view follows an agent: an orange edge around the content and a bar that stops it.
 * Else, with the place of the agent writing out of sight: a chip at the foot that says where it
 * writes and follows it.
 */
export function AgentFollowLayer({
  following,
  chip,
}: {
  following: { name: string; mark: ReactNode; onStop: () => void } | null
  chip: {
    name: string
    mark: ReactNode
    place: string | null
    sight: AgentSight
    onFollow: () => void
  } | null
}) {
  const { t } = useTranslation('artifacts')
  if (following) {
    return (
      <>
        <div aria-hidden className="k-agf-edge" />
        <div className="k-agf-bar" role="status">
          <span aria-hidden className="k-agf-mark">
            {following.mark}
          </span>
          <span className="k-agf-words">
            <Trans
              t={t}
              i18nKey="viewer.follow.following"
              values={{ agent: following.name }}
              components={{ b: <b /> }}
            />
          </span>
          <span aria-hidden className="k-agf-sep" />
          <button type="button" className="k-agf-stop" onClick={following.onStop}>
            {t('viewer.follow.stop')}
          </button>
        </div>
      </>
    )
  }
  if (!chip || (chip.sight !== 'above' && chip.sight !== 'below')) return null
  return (
    <div className="k-agf-chip" role="status">
      <span aria-hidden className="k-agf-mark k-agf-mark--ink">
        {chip.mark}
      </span>
      <span className="k-agf-words">
        {chip.place ? (
          <Trans
            t={t}
            i18nKey="viewer.follow.writingIn"
            values={{ agent: chip.name, place: chip.place }}
            components={{ b: <b /> }}
          />
        ) : (
          t('viewer.follow.writing', { agent: chip.name })
        )}
      </span>
      <HugeiconsIcon
        icon={chip.sight === 'above' ? ArrowUp01Icon : ArrowDown01Icon}
        size={14}
        strokeWidth={1.9}
        className="k-agf-arrow"
      />
      <span aria-hidden className="k-agf-sep" />
      <button type="button" className="k-agf-go" onClick={chip.onFollow}>
        {t('viewer.follow.follow')}
      </button>
    </div>
  )
}

/**
 * The words a JSON passage an agent replaces holds, to find the element they show in: its longest
 * string, or the passage itself when it holds none; null for none.
 */
export function jsonWords(passage: string | null): string | null {
  if (!passage) return null
  let longest: string | null = null
  for (const m of passage.matchAll(/"((?:[^"\\]|\\.)*)"(?!\s*:)/g)) {
    let words: string
    try {
      words = JSON.parse(`"${m[1]}"`) as string
    } catch {
      continue
    }
    if (words.trim() && (longest === null || words.length > longest.length)) longest = words
  }
  const found = (longest ?? (passage.includes('"') ? '' : passage)).replace(/\s+/g, ' ').trim()
  return found || null
}
