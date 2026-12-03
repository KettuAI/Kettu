import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowDown01Icon, ArrowUp01Icon } from '@hugeicons/core-free-icons'
import { HugeiconsIcon } from '@hugeicons/react'
import { Trans, useTranslation } from 'react-i18next'
import type { ArtifactPlace } from '@shared/artifact-links'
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
  /** The view says whether the place is in sight. */
  onSight: (sight: AgentSight) => void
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

/** What the place is called in the chip, such as a section's heading; null when unknown. */
export function placeLabel(
  place: ArtifactPlace | null,
  names: { section?: (slug: string) => string | null; frame?: (id: string) => string | null },
): string | null {
  if (!place) return null
  switch (place.kind) {
    case 'section':
      return names.section?.(place.slug) ?? null
    case 'slide':
      return String(place.number)
    case 'frame':
      return names.frame?.(place.id) ?? null
    case 'page':
      return null
    case 'file':
      return place.path
    case 'range':
      return `${place.sheet} › ${place.range}`
  }
}

/**
 * The agent's place out of sight: a chip at the foot that says where it writes and follows it;
 * while following, an orange edge around the content and a bar that stops it.
 */
export function AgentFollowLayer({
  follow,
  sight,
  place,
  onFollow,
}: {
  follow: AgentFollow
  sight: AgentSight
  place: string | null
  onFollow: () => void
}) {
  const { t } = useTranslation('artifacts')
  if (follow.following) {
    return (
      <>
        <div aria-hidden className="k-agf-edge" />
        <div className="k-agf-bar" role="status">
          <span aria-hidden className="k-agf-mark">
            {follow.mark}
          </span>
          <span>
            <Trans
              t={t}
              i18nKey="viewer.follow.following"
              values={{ agent: follow.name }}
              components={{ b: <b /> }}
            />
          </span>
          <span aria-hidden className="k-agf-sep" />
          <button type="button" className="k-agf-stop" onClick={follow.onMoved}>
            {t('viewer.follow.stop')}
          </button>
        </div>
      </>
    )
  }
  if (sight !== 'above' && sight !== 'below') return null
  return (
    <div className="k-agf-chip" role="status">
      <span aria-hidden className="k-agf-mark k-agf-mark--ink">
        {follow.mark}
      </span>
      <span className="k-agf-words">
        {place ? (
          <Trans
            t={t}
            i18nKey="viewer.follow.writingIn"
            values={{ agent: follow.name, place }}
            components={{ b: <b /> }}
          />
        ) : (
          t('viewer.follow.writing', { agent: follow.name })
        )}
      </span>
      <HugeiconsIcon
        icon={sight === 'above' ? ArrowUp01Icon : ArrowDown01Icon}
        size={14}
        strokeWidth={1.9}
        className="k-agf-arrow"
      />
      <span aria-hidden className="k-agf-sep" />
      <button type="button" className="k-agf-go" onClick={onFollow}>
        {t('viewer.follow.follow')}
      </button>
    </div>
  )
}

/**
 * The viewer's Follow state for an artifact: on when the user clicks Follow or opens it from a
 * card of a write in progress, off once they move the view or the agent stops writing.
 */
export function useFollowState(writing: ArtifactWriting | null, startFollowing: boolean) {
  const [following, setFollowing] = useState(startFollowing)
  const [reveal, setReveal] = useState(0)
  const [sight, setSight] = useState<AgentSight>(null)
  const live = !!writing?.live
  const placeKey = writing ? JSON.stringify([writing.call, writing.place, writing.path]) : null
  // Following ends with the turn's writing.
  useEffect(() => {
    if (!writing) setFollowing(false)
  }, [writing])
  // While following, each new place is brought into sight.
  useEffect(() => {
    if (following && placeKey) setReveal((n) => n + 1)
  }, [following, placeKey])
  const follow = useCallback(() => {
    setFollowing(true)
    setReveal((n) => n + 1)
  }, [])
  const stop = useCallback(() => setFollowing(false), [])
  return { following: following && !!writing, live, reveal, sight, setSight, follow, stop }
}
