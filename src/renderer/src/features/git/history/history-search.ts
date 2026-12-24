import { useCallback, useMemo, useState } from 'react'
import type { BranchGraphCommit } from '@shared/git'
import { matchHistoryCommits } from '@shared/git-history-graph'

export interface HistorySearchController {
  open: boolean
  query: string
  matches: readonly number[]
  activeMatchPosition: number
  activeCommitOid: string | null
  openSearch: () => void
  closeSearch: () => void
  setQuery: (query: string) => void
  nextMatch: () => void
  prevMatch: () => void
}

/** Manages History search query, matching commit indices, and wrapped Enter / Shift+Enter stepping. */
export function useHistorySearch(commits: readonly BranchGraphCommit[]): HistorySearchController {
  const [open, setOpen] = useState(false)
  const [query, setQueryState] = useState('')
  const [activeMatchPosition, setActiveMatchPosition] = useState(0)

  const matches = useMemo(
    () => (open && query.trim() ? matchHistoryCommits(commits, query) : []),
    [commits, open, query],
  )

  const clampedPosition =
    matches.length === 0
      ? -1
      : ((activeMatchPosition % matches.length) + matches.length) % matches.length

  const activeCommitOid =
    clampedPosition >= 0 ? (commits[matches[clampedPosition]!]?.oid ?? null) : null

  const openSearch = useCallback(() => setOpen(true), [])
  const closeSearch = useCallback(() => {
    setOpen(false)
    setQueryState('')
    setActiveMatchPosition(0)
  }, [])
  const setQuery = useCallback((next: string) => {
    setQueryState(next)
    setActiveMatchPosition(0)
  }, [])
  const nextMatch = useCallback(() => {
    setActiveMatchPosition((pos) => (matches.length === 0 ? 0 : (pos + 1) % matches.length))
  }, [matches.length])
  const prevMatch = useCallback(() => {
    setActiveMatchPosition((pos) =>
      matches.length === 0 ? 0 : (pos - 1 + matches.length) % matches.length,
    )
  }, [matches.length])

  return {
    open,
    query,
    matches,
    activeMatchPosition: clampedPosition,
    activeCommitOid,
    openSearch,
    closeSearch,
    setQuery,
    nextMatch,
    prevMatch,
  }
}
