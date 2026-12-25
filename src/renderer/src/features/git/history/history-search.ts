import { useCallback, useEffect, useMemo, useState } from 'react'
import { hasBranchGraphFilter, type BranchGraphCommit, type BranchGraphFilter } from '@shared/git'
import {
  addHistoryFilterToken,
  historyFilterTokenKey,
  loadRecentHistoryFilters,
  mergeKnownAuthors,
  recordRecentHistoryFilter,
  toBranchGraphFilter,
  type HistoryFilterToken,
  type HistoryKnownAuthor,
} from './history-filter-model'

const DRAFT_DEBOUNCE_MS = 180

export interface HistoryFilterController {
  /** Whether the narrow side-panel search bar is open. */
  open: boolean
  /** Committed filter tokens shown as chips in the field. */
  tokens: readonly HistoryFilterToken[]
  /** Current uncommitted text in the search input. */
  draft: string
  /** True when at least one token or non-blank draft text is active. */
  hasActiveFilter: boolean
  /** Structured filter passed to `git.graph` on the host, or null when unfiltered. */
  filter: BranchGraphFilter | null
  /** Recently used filter tokens persisted per repository. */
  recentTokens: readonly HistoryFilterToken[]
  /** Known commit authors and co-authors observed in this repository. */
  knownAuthors: readonly HistoryKnownAuthor[]
  openSearch: () => void
  closeSearch: () => void
  setDraft: (next: string) => void
  setComposing: (composing: boolean) => void
  addToken: (token: HistoryFilterToken) => void
  removeToken: (token: HistoryFilterToken) => void
  removeLastToken: () => void
  clearFilters: () => void
}

/**
 * Manages unified commit filter state (tokens, live draft, IME-safe debouncing, recent filters,
 * and accumulated repo authors) shared between the side-panel and maximized History views.
 */
export function useHistoryFilter(
  projectPath: string,
  unfilteredCommits: readonly BranchGraphCommit[],
): HistoryFilterController {
  const [state, setState] = useState<{
    repo: string
    open: boolean
    tokens: HistoryFilterToken[]
    draft: string
  }>({ repo: projectPath, open: false, tokens: [], draft: '' })
  const [composing, setComposing] = useState(false)
  const [debouncedDraft, setDebouncedDraft] = useState('')
  const [recentState, setRecentState] = useState<{
    repo: string
    tokens: HistoryFilterToken[]
  }>(() => ({ repo: projectPath, tokens: loadRecentHistoryFilters(projectPath) }))

  const open = state.repo === projectPath ? state.open : false
  const tokens = useMemo(
    () => (state.repo === projectPath ? state.tokens : []),
    [projectPath, state.repo, state.tokens],
  )
  const draft = state.repo === projectPath ? state.draft : ''
  const recentTokens = useMemo(
    () =>
      recentState.repo === projectPath ? recentState.tokens : loadRecentHistoryFilters(projectPath),
    [projectPath, recentState.repo, recentState.tokens],
  )

  const knownAuthors = useMemo(
    () => (projectPath ? mergeKnownAuthors([], unfilteredCommits) : []),
    [projectPath, unfilteredCommits],
  )

  useEffect(() => {
    if (composing || !draft.trim()) return
    const timer = setTimeout(() => setDebouncedDraft(draft), DRAFT_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [composing, draft])

  const effectiveDraft = draft.trim() ? debouncedDraft : ''
  const filter = useMemo(
    () => toBranchGraphFilter(tokens, effectiveDraft),
    [effectiveDraft, tokens],
  )
  const hasActiveFilter =
    tokens.length > 0 || draft.trim().length > 0 || hasBranchGraphFilter(filter)

  const openSearch = useCallback(() => {
    setState((prev) =>
      prev.repo === projectPath
        ? { ...prev, open: true }
        : { repo: projectPath, open: true, tokens: [], draft: '' },
    )
  }, [projectPath])

  const closeSearch = useCallback(() => {
    setDebouncedDraft('')
    setState({ repo: projectPath, open: false, tokens: [], draft: '' })
  }, [projectPath])

  const clearFilters = useCallback(() => {
    setDebouncedDraft('')
    setState((prev) =>
      prev.repo === projectPath
        ? { ...prev, tokens: [], draft: '' }
        : { repo: projectPath, open: false, tokens: [], draft: '' },
    )
  }, [projectPath])

  const setDraft = useCallback(
    (next: string) => {
      if (!next.trim()) setDebouncedDraft('')
      setState((prev) =>
        prev.repo === projectPath
          ? { ...prev, draft: next }
          : { repo: projectPath, open: false, tokens: [], draft: next },
      )
    },
    [projectPath],
  )

  const addToken = useCallback(
    (token: HistoryFilterToken) => {
      setDebouncedDraft('')
      setState((prev) => {
        const baseTokens = prev.repo === projectPath ? prev.tokens : []
        const nextTokens = addHistoryFilterToken(baseTokens, token)
        return {
          repo: projectPath,
          open: prev.repo === projectPath ? prev.open : false,
          tokens: nextTokens,
          draft: '',
        }
      })
      const updatedRecent = recordRecentHistoryFilter(projectPath, token)
      setRecentState({ repo: projectPath, tokens: updatedRecent })
    },
    [projectPath],
  )

  const removeToken = useCallback(
    (token: HistoryFilterToken) => {
      const targetKey = historyFilterTokenKey(token)
      setState((prev) => {
        if (prev.repo !== projectPath) return prev
        return {
          ...prev,
          tokens: prev.tokens.filter((item) => historyFilterTokenKey(item) !== targetKey),
        }
      })
    },
    [projectPath],
  )

  const removeLastToken = useCallback(() => {
    setState((prev) => {
      if (prev.repo !== projectPath || prev.tokens.length === 0) return prev
      return { ...prev, tokens: prev.tokens.slice(0, -1) }
    })
  }, [projectPath])

  return {
    open,
    tokens,
    draft,
    hasActiveFilter,
    filter,
    recentTokens,
    knownAuthors,
    openSearch,
    closeSearch,
    setDraft,
    setComposing,
    addToken,
    removeToken,
    removeLastToken,
    clearFilters,
  }
}

export interface HistoryMatchStepper {
  /** Matched OIDs present in the currently loaded side-panel graph. */
  matchedOids: readonly string[]
  matchedOidSet: ReadonlySet<string>
  /** 0-based active match position, or -1 when no match is in the loaded graph. */
  activeMatchPosition: number
  activeCommitOid: string | null
  /** Total known matches (from Git filter page), with `+` when more pages exist. */
  hasMoreMatches: boolean
  totalMatches: number
  nextMatch: () => void
  prevMatch: () => void
}

/**
 * Tracks side-panel match highlighting and wrapped `↑ / ↓` stepping over Git-filtered commits
 * that exist in the loaded side-panel graph.
 */
export function useHistoryMatchStepper(
  baseCommits: readonly BranchGraphCommit[],
  filteredCommits: readonly BranchGraphCommit[],
  hasMoreFiltered: boolean,
  active: boolean,
): HistoryMatchStepper {
  const [stepState, setStepState] = useState<{ sig: string; pos: number }>({ sig: '', pos: 0 })

  const { matchedOids, matchedOidSet, sig } = useMemo(() => {
    if (!active || filteredCommits.length === 0) {
      return { matchedOids: [] as string[], matchedOidSet: new Set<string>(), sig: '' }
    }
    const filterSet = new Set<string>()
    for (const c of filteredCommits) filterSet.add(c.oid)
    const ordered: string[] = []
    for (const c of baseCommits) {
      if (filterSet.has(c.oid)) ordered.push(c.oid)
    }
    const signature = `${ordered.length}:${ordered[0] ?? ''}:${filteredCommits[0]?.oid ?? ''}`
    return { matchedOids: ordered, matchedOidSet: filterSet, sig: signature }
  }, [active, baseCommits, filteredCommits])

  const rawPos = stepState.sig === sig ? stepState.pos : 0
  const clampedPos =
    matchedOids.length === 0
      ? -1
      : ((rawPos % matchedOids.length) + matchedOids.length) % matchedOids.length
  const activeCommitOid = clampedPos >= 0 ? (matchedOids[clampedPos] ?? null) : null

  const nextMatch = useCallback(() => {
    setStepState((prev) => {
      if (matchedOids.length === 0) return { sig, pos: 0 }
      const cur = prev.sig === sig ? prev.pos : 0
      return { sig, pos: (cur + 1) % matchedOids.length }
    })
  }, [matchedOids.length, sig])

  const prevMatch = useCallback(() => {
    setStepState((prev) => {
      if (matchedOids.length === 0) return { sig, pos: 0 }
      const cur = prev.sig === sig ? prev.pos : 0
      return { sig, pos: (cur - 1 + matchedOids.length) % matchedOids.length }
    })
  }, [matchedOids.length, sig])

  return {
    matchedOids,
    matchedOidSet,
    activeMatchPosition: clampedPos,
    activeCommitOid,
    hasMoreMatches: hasMoreFiltered,
    totalMatches: filteredCommits.length,
    nextMatch,
    prevMatch,
  }
}
