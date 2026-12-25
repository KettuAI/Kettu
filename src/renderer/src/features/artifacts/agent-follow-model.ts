import { createContext, useCallback, useContext, useEffect, useRef, type ReactNode } from 'react'
import type { AgentId } from '@shared/agents'
import type { ArtifactWriting } from '@shared/artifacts'
import type { FrameLink } from './frame-link'

/** Shared viewer-level follow state so any surface or embedded iframe stops follow on user wheel/drag. */
export interface FollowControl {
  following: boolean
  stop: () => void
}

const NO_FOLLOW_CONTROL: FollowControl = { following: false, stop: () => {} }

export const FollowControlContext = createContext<FollowControl>(NO_FOLLOW_CONTROL)

export function useFollowControl(): FollowControl {
  return useContext(FollowControlContext)
}

/** Wires an embedded artifact iframe's wheel/drag/Escape signals to stop active following. */
export function useFrameFollowStop(link: FrameLink | null): void {
  const { following, stop } = useFollowControl()
  useEffect(() => {
    if (!link || !following) return
    link.followMoved(stop)
    return () => link.followMoved(null)
  }, [link, following, stop])
}

/**
 * Where the agent's place is from what the view shows: in it, above or below it, or elsewhere, as
 * on another page of a canvas; null while it cannot be told.
 */
export type AgentSight = 'in' | 'above' | 'below' | 'away' | null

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
  /** Changes when the view should bring the agent's place into sight; empty for never. */
  reveal: string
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
 * The words a JSON passage an agent replaces holds, to find the element they show in: its longest
 * string, or the passage itself when it holds none; null for none.
 */
export function jsonWords(passage: string | null): string | null {
  if (!passage) return null
  let longest: string | null = null
  for (const m of passage.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
    // A key is no words; skipping it here keeps the next string's quotes paired.
    if (/^\s*:/.test(passage.slice(m.index + m[0].length))) continue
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

/**
 * The words of a JSON passage an agent is still writing, as `jsonWords` reads them, with a string
 * cut where the passage ends read as far as it goes.
 */
export function jsonWordsSoFar(passage: string | null): string | null {
  if (!passage) return null
  const quotes = passage.match(/(?<!\\)"/g)?.length ?? 0
  return jsonWords(quotes % 2 === 1 ? `${passage.replace(/\\+$/, '')}"` : passage)
}

/**
 * The cell a workbook passage an agent is still writing is at, and the value it has written there
 * so far, as text: the last cell named as a key, with its value or its `v`; null before any.
 */
export function cellSoFar(passage: string | null): { cell: string; value: string } | null {
  if (!passage) return null
  const keys = [...passage.matchAll(/"([A-Z]{1,3}[1-9]\d{0,6})"\s*:\s*/g)]
  const last = keys.at(-1)
  if (!last) return null
  let rest = passage.slice(last.index + last[0].length)
  if (rest.startsWith('{')) {
    const v = /"v"\s*:\s*/.exec(rest)
    if (!v) return { cell: last[1]!, value: '' }
    rest = rest.slice(v.index + v[0].length)
  }
  const value = rest.startsWith('"')
    ? (jsonWordsSoFar(/^"(?:[^"\\]|\\.)*"?/.exec(rest)?.[0] ?? '') ?? '')
    : (/^[^,}\s]*/.exec(rest)?.[0] ?? '')
  return { cell: last[1]!, value }
}
