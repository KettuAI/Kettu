import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  botHandleTag,
  buildBotSearchHaystack,
  buildTaskSearchHaystack,
  filterSearchEntries,
  GLOBAL_SCOPE_EMPTY_LIMIT,
  GLOBAL_SCOPE_LIMIT,
  haystackOf,
  HostSearchController,
  isHostSearchResultsStale,
  isProjectSearchable,
  isSearchEntryStale,
  isSearchGroupStale,
  isSessionSearchable,
  isTaskSearchable,
  markParts,
  normalizeSearchSnippet,
  projectHostSearchSnapshot,
  resolveGroupMoreAction,
  resolveSearchFeedbackState,
  runGlobalSearch,
  scopeExpandKey,
  scopeSupportsArchivedFilter,
  sortSearchEntries,
  type SearchableEntry,
} from './global-search'
import { queryWords } from './search-fold'

describe('global search helpers (#3519)', () => {
  describe('Bot indexing & matching', () => {
    it('formats handles with a single @ prefix and skips blank handles', () => {
      expect(botHandleTag('reviewer')).toBe('@reviewer')
      expect(botHandleTag('@reviewer')).toBe('@reviewer')
      expect(botHandleTag('  @@ops-bot  ')).toBe('@ops-bot')
      expect(botHandleTag('')).toBeNull()
      expect(botHandleTag('   ')).toBeNull()
    })

    it('matches created Bots by name, @handle, bare handle, bio/description, and host', () => {
      const haystack = buildBotSearchHaystack({
        name: 'Code Reviewer',
        handle: 'reviewer',
        description: 'Reviews pull requests\nwith strict TypeScript checks',
        host: 'Mac Studio',
      })

      expect(
        filterSearchEntries(
          [{ kind: 'bot', title: 'Code Reviewer', haystack, at: 1 }],
          queryWords('Code Reviewer'),
        ),
      ).toHaveLength(1)
      expect(
        filterSearchEntries(
          [{ kind: 'bot', title: 'Code Reviewer', haystack, at: 1 }],
          queryWords('@reviewer'),
        ),
      ).toHaveLength(1)
      expect(
        filterSearchEntries(
          [{ kind: 'bot', title: 'Code Reviewer', haystack, at: 1 }],
          queryWords('reviewer'),
        ),
      ).toHaveLength(1)
      expect(
        filterSearchEntries(
          [{ kind: 'bot', title: 'Code Reviewer', haystack, at: 1 }],
          queryWords('typescript checks'),
        ),
      ).toHaveLength(1)
      expect(
        filterSearchEntries(
          [{ kind: 'bot', title: 'Code Reviewer', haystack, at: 1 }],
          queryWords('mac studio'),
        ),
      ).toHaveLength(1)
      expect(
        filterSearchEntries(
          [{ kind: 'bot', title: 'Code Reviewer', haystack, at: 1 }],
          queryWords('unrelated'),
        ),
      ).toHaveLength(0)
    })

    it('ranks exact @handle or Bot name hits ahead of newer description-only mentions', () => {
      const target: SearchableEntry = {
        kind: 'bot',
        title: 'Code Reviewer',
        haystack: buildBotSearchHaystack({
          name: 'Code Reviewer',
          handle: 'reviewer',
          description: 'Reviews PRs',
        }),
        primary: haystackOf('Code Reviewer', '@reviewer', 'reviewer'),
        exactTerms: [haystackOf('Code Reviewer'), haystackOf('@reviewer'), haystackOf('reviewer')],
        at: 100,
      }
      const bioMention: SearchableEntry = {
        kind: 'bot',
        title: 'Release Manager',
        haystack: buildBotSearchHaystack({
          name: 'Release Manager',
          handle: 'release',
          description: 'Hands off releases to @reviewer',
        }),
        primary: haystackOf('Release Manager', '@release', 'release'),
        exactTerms: [haystackOf('Release Manager'), haystackOf('@release'), haystackOf('release')],
        at: 500,
      }

      const words = queryWords('@reviewer')
      const sorted = sortSearchEntries(
        filterSearchEntries([bioMention, target], words),
        '@reviewer',
        words,
      )
      expect(sorted.map((item) => item.title)).toEqual(['Code Reviewer', 'Release Manager'])
    })

    it('normalizes multi-line descriptions cleanly', () => {
      expect(normalizeSearchSnippet('  First line\n\tSecond   line  ')).toBe(
        'First line Second line',
      )
      expect(normalizeSearchSnippet(null)).toBe('')
    })
  })

  describe('Workflow task instance filtering & matching', () => {
    it('indexes only non-archived tasks belonging to non-archived projects', () => {
      const archivedProjects = new Set(['/archived-repo'])
      const isArchived = (projectPath: string) => archivedProjects.has(projectPath)

      expect(isTaskSearchable({ archivedAt: null, projectPath: '/active-repo' }, isArchived)).toBe(
        true,
      )
      expect(
        isTaskSearchable({ archivedAt: 1_700_000_000, projectPath: '/active-repo' }, isArchived),
      ).toBe(false)
      expect(
        isTaskSearchable({ archivedAt: null, projectPath: '/archived-repo' }, isArchived),
      ).toBe(false)
    })

    it('matches task instances by title, workflow name, project, host, and branch', () => {
      const haystack = buildTaskSearchHaystack({
        title: 'Ship v2 release notes',
        workflowName: 'Release Pipeline',
        project: 'Kettu',
        host: 'Build Box',
        branch: 'release/v2',
      })
      const entry: SearchableEntry = {
        kind: 'task',
        title: 'Ship v2 release notes',
        haystack,
        at: 10,
      }

      expect(filterSearchEntries([entry], queryWords('release notes'))).toHaveLength(1)
      expect(filterSearchEntries([entry], queryWords('kettu pipeline'))).toHaveLength(1)
      expect(filterSearchEntries([entry], queryWords('release/v2'))).toHaveLength(1)
      expect(filterSearchEntries([entry], queryWords('build box'))).toHaveLength(1)
    })
  })

  describe('Session archived filter eligibility', () => {
    it('excludes archived sessions by default and includes them when includeArchived is enabled', () => {
      expect(isSessionSearchable({ origin: 'user', archived: false, includeArchived: false })).toBe(
        true,
      )
      expect(isSessionSearchable({ origin: 'user', archived: true, includeArchived: false })).toBe(
        false,
      )
      expect(isSessionSearchable({ origin: 'user', archived: true, includeArchived: true })).toBe(
        true,
      )
      // Bot work sessions default to bot_private and stay hidden from global search.
      expect(
        isSessionSearchable({ origin: 'bot_work', archived: false, includeArchived: false }),
      ).toBe(false)
      expect(
        isSessionSearchable({ origin: 'bot_work', archived: true, includeArchived: true }),
      ).toBe(false)
      // Project-visible Bot work sessions (explicit or via Bot default) are searchable.
      expect(
        isSessionSearchable({
          origin: 'bot_work',
          bot: { botId: 'b1', role: 'work', visibility: 'project' },
          archived: true,
          includeArchived: true,
        }),
      ).toBe(true)
      expect(
        isSessionSearchable({
          origin: 'bot_work',
          bot: { botId: 'b1', role: 'work' },
          botConfig: { showWorkInProjects: true },
          archived: false,
          includeArchived: false,
        }),
      ).toBe(true)
      expect(
        isSessionSearchable({
          origin: 'bot_work',
          bot: { botId: 'b1', role: 'work', visibility: 'bot_private' },
          botConfig: { showWorkInProjects: true },
          archived: false,
          includeArchived: false,
        }),
      ).toBe(false)
    })

    it('always excludes subagents, prepared drafts, missing sessions, and empty archived bot_main chats', () => {
      expect(
        isSessionSearchable({ origin: 'subagent', archived: false, includeArchived: true }),
      ).toBe(false)
      expect(
        isSessionSearchable({
          origin: 'user',
          prepared: { openedAt: 1 },
          archived: false,
          includeArchived: true,
        }),
      ).toBe(false)
      expect(
        isSessionSearchable({
          origin: 'user',
          missing: true,
          archived: false,
          includeArchived: true,
        }),
      ).toBe(false)
      expect(
        isSessionSearchable({
          origin: 'bot_main',
          empty: true,
          archived: true,
          includeArchived: true,
        }),
      ).toBe(false)
      expect(
        isSessionSearchable({
          origin: 'bot_main',
          empty: false,
          archived: true,
          includeArchived: true,
        }),
      ).toBe(true)
    })

    it('exposes the archived toggle for session, conversation, and project scopes', () => {
      expect(scopeSupportsArchivedFilter('all')).toBe(true)
      expect(scopeSupportsArchivedFilter('sessions')).toBe(true)
      expect(scopeSupportsArchivedFilter('conversations')).toBe(true)
      expect(scopeSupportsArchivedFilter('projects')).toBe(true)
      expect(scopeSupportsArchivedFilter('bots')).toBe(false)
      expect(scopeSupportsArchivedFilter('tasks')).toBe(false)
      expect(scopeSupportsArchivedFilter('workflows')).toBe(false)
      expect(scopeSupportsArchivedFilter('artifacts')).toBe(false)
      expect(scopeSupportsArchivedFilter('routines')).toBe(false)
      expect(scopeSupportsArchivedFilter('settings')).toBe(false)
    })

    it('includes archived projects only when includeArchived is enabled and never missing ones', () => {
      expect(isProjectSearchable({ missing: false, archived: false, includeArchived: false })).toBe(
        true,
      )
      expect(isProjectSearchable({ missing: false, archived: true, includeArchived: false })).toBe(
        false,
      )
      expect(isProjectSearchable({ missing: false, archived: true, includeArchived: true })).toBe(
        true,
      )
      expect(isProjectSearchable({ missing: true, archived: false, includeArchived: true })).toBe(
        false,
      )
      expect(isProjectSearchable({ missing: true, archived: true, includeArchived: true })).toBe(
        false,
      )
    })
  })

  describe('Conversation passthrough & highlight marks', () => {
    it('keeps host-matched conversation entries regardless of empty haystack', () => {
      const conv: SearchableEntry = {
        kind: 'conversation',
        title: 'Old migration discussion',
        haystack: '',
        at: 200,
      }
      expect(filterSearchEntries([conv], queryWords('anything'))).toHaveLength(1)
    })

    it('marks accented and case-insensitive matches accurately', () => {
      const parts = markParts('Café @Reviewer', queryWords('cafe @rev'))
      expect(parts).toEqual([
        { text: 'Café', match: true },
        { text: ' ', match: false },
        { text: '@Rev', match: true },
        { text: 'iewer', match: false },
      ])
    })

    it('matches Greek uppercase word-final sigma consistently between haystack and query', () => {
      const entry: SearchableEntry = {
        kind: 'session',
        title: 'ΤΕΛΟΣ',
        haystack: haystackOf('ΤΕΛΟΣ'),
        at: 1,
      }
      const words = queryWords('ΤΕΛΟΣ')
      expect(filterSearchEntries([entry], words)).toHaveLength(1)
      expect(markParts('ΤΕΛΟΣ', words)).toEqual([{ text: 'ΤΕΛΟΣ', match: true }])
    })
  })

  describe('Scope pagination and Show all expansion (#7160)', () => {
    const makeSessions = (count: number): SearchableEntry[] =>
      Array.from({ length: count }, (_, idx) => {
        const title = `alpha session ${idx + 1}`
        return {
          kind: 'session',
          title,
          haystack: haystackOf(title),
          primary: haystackOf(title),
          at: 1_000 + idx,
        }
      })

    it('reveals all 57 matching sessions when clicking Show all from All, while keeping All compact', () => {
      const entries = makeSessions(57)

      const allResults = runGlobalSearch(entries, 'alpha', 'all')
      expect(allResults.counts.sessions).toBe(57)
      expect(allResults.groups).toHaveLength(1)
      expect(allResults.groups[0]!.items).toHaveLength(3)
      expect(allResults.groups[0]!.total).toBe(57)
      expect(
        resolveGroupMoreAction({
          scope: 'all',
          groupKey: allResults.groups[0]!.key,
          isPluginGroup: false,
          shownCount: allResults.groups[0]!.items.length,
          totalCount: allResults.groups[0]!.total,
        }),
      ).toEqual({ kind: 'scope', scope: 'sessions' })

      // Clicking "Show all 57" switches to `sessions` and expands `scope:sessions`.
      const expanded = new Set([scopeExpandKey('sessions')])
      const sessionResults = runGlobalSearch(entries, 'alpha', 'sessions', expanded)
      expect(sessionResults.counts.sessions).toBe(57)
      expect(sessionResults.groups).toHaveLength(1)
      expect(sessionResults.groups[0]!.items).toHaveLength(57)
      expect(sessionResults.groups[0]!.total).toBe(57)
      expect(
        resolveGroupMoreAction({
          scope: 'sessions',
          groupKey: sessionResults.groups[0]!.key,
          isPluginGroup: false,
          shownCount: sessionResults.groups[0]!.items.length,
          totalCount: sessionResults.groups[0]!.total,
        }),
      ).toBeNull()

      // Returning to All keeps All's preview compact despite `scope:sessions` being expanded.
      const backInAll = runGlobalSearch(entries, 'alpha', 'all', expanded)
      expect(backInAll.groups[0]!.items).toHaveLength(3)
      expect(backInAll.groups[0]!.total).toBe(57)
    })

    it('offers an in-place Show all action in a dedicated scope tab past the 50/20 cap and expands all rows', () => {
      const entries = makeSessions(57)

      // Direct switch to Sessions tab caps initially at GLOBAL_SCOPE_LIMIT (50) with an expand action.
      const unexpanded = runGlobalSearch(entries, 'alpha', 'sessions')
      expect(unexpanded.groups[0]!.items).toHaveLength(GLOBAL_SCOPE_LIMIT)
      expect(unexpanded.groups[0]!.total).toBe(57)
      const action = resolveGroupMoreAction({
        scope: 'sessions',
        groupKey: unexpanded.groups[0]!.key,
        isPluginGroup: false,
        shownCount: unexpanded.groups[0]!.items.length,
        totalCount: unexpanded.groups[0]!.total,
      })
      expect(action).toEqual({ kind: 'expand', expandKey: scopeExpandKey('sessions') })

      // Activating that expand action exposes the remaining 7 items.
      const expanded = runGlobalSearch(
        entries,
        'alpha',
        'sessions',
        new Set([action!.kind === 'expand' ? action!.expandKey : '']),
      )
      expect(expanded.groups[0]!.items).toHaveLength(57)

      // Empty-query Sessions scope also caps at GLOBAL_SCOPE_EMPTY_LIMIT (20) and expands cleanly.
      const emptyUnexpanded = runGlobalSearch(entries, '', 'sessions')
      expect(emptyUnexpanded.groups[0]!.items).toHaveLength(GLOBAL_SCOPE_EMPTY_LIMIT)
      expect(emptyUnexpanded.groups[0]!.total).toBe(57)
      expect(
        resolveGroupMoreAction({
          scope: 'sessions',
          groupKey: 'session',
          isPluginGroup: false,
          shownCount: emptyUnexpanded.groups[0]!.items.length,
          totalCount: emptyUnexpanded.groups[0]!.total,
        }),
      ).toEqual({ kind: 'expand', expandKey: scopeExpandKey('sessions') })
      const emptyExpanded = runGlobalSearch(
        entries,
        '',
        'sessions',
        new Set([scopeExpandKey('sessions')]),
      )
      expect(emptyExpanded.groups[0]!.items).toHaveLength(57)
    })

    it('shows all 12 items without a trailing expand action when within the scope limit', () => {
      const entries = makeSessions(12)
      const scoped = runGlobalSearch(entries, 'alpha', 'sessions')
      expect(scoped.counts.sessions).toBe(12)
      expect(scoped.groups[0]!.items).toHaveLength(12)
      expect(
        resolveGroupMoreAction({
          scope: 'sessions',
          groupKey: 'session',
          isPluginGroup: false,
          shownCount: scoped.groups[0]!.items.length,
          totalCount: scoped.groups[0]!.total,
        }),
      ).toBeNull()
    })

    it('allows scope-less action groups in All to expand in place when more than 3 actions match', () => {
      const actions: SearchableEntry[] = Array.from({ length: 5 }, (_, idx) => ({
        kind: 'action',
        title: `Open view ${idx + 1}`,
        haystack: haystackOf(`Open view ${idx + 1}`),
        at: 0,
      }))
      const compact = runGlobalSearch(actions, 'open', 'all')
      expect(compact.groups[0]!.items).toHaveLength(3)
      expect(
        resolveGroupMoreAction({
          scope: 'all',
          groupKey: 'action',
          isPluginGroup: false,
          shownCount: 3,
          totalCount: 5,
        }),
      ).toEqual({ kind: 'expand', expandKey: 'action' })
      const expanded = runGlobalSearch(actions, 'open', 'all', new Set(['action']))
      expect(expanded.groups[0]!.items).toHaveLength(5)
    })
  })

  describe('HostSearchController round isolation and targeted retry (#7161, #7163)', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    const flushMicrotasks = async (): Promise<void> => {
      await Promise.resolve()
      await Promise.resolve()
    }

    it('clears previous failure when clearing and re-searching the exact same keyword (#7161)', async () => {
      vi.useFakeTimers()
      const controller = new HostSearchController<string[], { done: number; total: number }>({
        slowMs: 150,
        waitingMs: 1_500,
      })
      const fetchHost = vi
        .fn<
          (
            hostId: string | null,
          ) => Promise<{ result: string[]; meta?: { done: number; total: number } }>
        >()
        .mockRejectedValueOnce(new Error('search backend down'))
        .mockResolvedValueOnce({ result: [] })

      // 1. Initial query "alpha" fails.
      controller.sync({
        active: true,
        contextKey: '0:alpha',
        debounceMs: 120,
        planHosts: () => ({ hosts: [null], away: [] }),
        fetchHost,
        formatError: (err) => (err instanceof Error ? err.message : String(err)),
      })
      expect(controller.getSnapshot().searching).toBe(true)
      vi.advanceTimersByTime(120)
      await flushMicrotasks()

      expect(fetchHost).toHaveBeenCalledTimes(1)
      expect(controller.getSnapshot().searching).toBe(false)
      expect(controller.getSnapshot().failures).toEqual([
        { hostId: null, message: 'search backend down' },
      ])

      // 2. Clear input -> inactive state wipes prior error.
      controller.sync({
        active: false,
        contextKey: '0:',
        debounceMs: 120,
        planHosts: () => ({ hosts: [null], away: [] }),
        fetchHost,
        formatError: (err) => (err instanceof Error ? err.message : String(err)),
      })
      expect(controller.getSnapshot().active).toBe(false)
      expect(controller.getSnapshot().failures).toEqual([])

      // 3. Re-enter identical "alpha" -> new round succeeds with empty results and NO stale error.
      controller.sync({
        active: true,
        contextKey: '0:alpha',
        debounceMs: 120,
        planHosts: () => ({ hosts: [null], away: [] }),
        fetchHost,
        formatError: (err) => (err instanceof Error ? err.message : String(err)),
      })
      expect(controller.getSnapshot().searching).toBe(true)
      expect(controller.getSnapshot().failures).toEqual([])

      vi.advanceTimersByTime(120)
      await flushMicrotasks()

      expect(fetchHost).toHaveBeenCalledTimes(2)
      expect(controller.getSnapshot().searching).toBe(false)
      expect(controller.getSnapshot().failures).toEqual([])
      expect(controller.getSnapshot().results).toEqual([[]])
    })

    it('drops stale responses from cancelled rounds and clears error on explicit retry (#7161)', async () => {
      vi.useFakeTimers()
      let rejectRound1!: (err: Error) => void
      const round1 = new Promise<{ result: string[] }>((_, reject) => {
        rejectRound1 = reject
      })
      const fetchHost = vi
        .fn<(hostId: string | null) => Promise<{ result: string[] }>>()
        .mockReturnValueOnce(round1)
        .mockRejectedValueOnce(new Error('temporary outage'))
        .mockResolvedValueOnce({ result: ['hit-1'] })

      const controller = new HostSearchController<string[]>({ slowMs: 150, waitingMs: 1_500 })
      const makeReq = (active: boolean, contextKey: string) => ({
        active,
        contextKey,
        debounceMs: 120,
        planHosts: () => ({ hosts: [null], away: [] }),
        fetchHost,
        formatError: (err: unknown) => (err instanceof Error ? err.message : String(err)),
      })

      // Start round 1 for "alpha", then immediately switch to "beta" and back to "alpha".
      controller.sync(makeReq(true, '0:alpha'))
      vi.advanceTimersByTime(120)
      controller.sync(makeReq(true, '0:beta'))
      controller.sync(makeReq(true, '0:alpha'))
      vi.advanceTimersByTime(120)
      await flushMicrotasks()

      // Round 2 failed with "temporary outage".
      expect(controller.getSnapshot().failures).toEqual([
        { hostId: null, message: 'temporary outage' },
      ])

      // Explicit retry succeeds immediately (0ms debounce) with ['hit-1'].
      controller.retry()
      expect(controller.getSnapshot().searching).toBe(true)
      expect(controller.getSnapshot().failures).toEqual([])
      await flushMicrotasks()

      expect(controller.getSnapshot().searching).toBe(false)
      expect(controller.getSnapshot().failures).toEqual([])
      expect(controller.getSnapshot().results).toEqual([['hit-1']])

      // Late rejection from cancelled round 1 must not clobber round 3's settled result.
      rejectRound1(new Error('stale round 1 failure'))
      await flushMicrotasks()
      expect(controller.getSnapshot().failures).toEqual([])
      expect(controller.getSnapshot().results).toEqual([['hit-1']])
    })

    it('preserves succeeded hosts and retries only failed hosts across multi-host searches (#7162, #7163)', async () => {
      vi.useFakeTimers()
      const controller = new HostSearchController<string[]>({ slowMs: 150, waitingMs: 1_500 })
      const calls: Array<string | null> = []
      let remoteAttempts = 0

      const fetchHost = async (hostId: string | null): Promise<{ result: string[] }> => {
        calls.push(hostId)
        if (hostId === null) return { result: ['local-archived-1'] }
        remoteAttempts++
        if (remoteAttempts === 1) throw new Error('remote host unreachable')
        return { result: ['remote-archived-1'] }
      }

      controller.sync({
        active: true,
        contextKey: 'archived:alpha',
        debounceMs: 0,
        planHosts: () => ({ hosts: [null, 'remote-1'], away: [] }),
        fetchHost,
        formatError: (err) => (err instanceof Error ? err.message : String(err)),
      })
      await flushMicrotasks()

      // Local succeeded and stays visible; remote failure is preserved separately.
      expect(calls).toEqual([null, 'remote-1'])
      expect(controller.getSnapshot().searching).toBe(false)
      expect(controller.getSnapshot().results).toEqual([['local-archived-1']])
      expect(controller.getSnapshot().failures).toEqual([
        { hostId: 'remote-1', message: 'remote host unreachable' },
      ])

      // Retry queries ONLY the failed remote host while keeping local results visible.
      controller.retry()
      expect(controller.getSnapshot().searching).toBe(true)
      expect(controller.getSnapshot().results).toEqual([['local-archived-1']])
      expect(controller.getSnapshot().failures).toEqual([])
      await flushMicrotasks()

      expect(calls).toEqual([null, 'remote-1', 'remote-1'])
      expect(controller.getSnapshot().searching).toBe(false)
      expect(controller.getSnapshot().results).toEqual([
        ['local-archived-1'],
        ['remote-archived-1'],
      ])
      expect(controller.getSnapshot().failures).toEqual([])
    })

    it('tracks slow and waiting states and recovers cleanly after stop() remounts', async () => {
      vi.useFakeTimers()
      let resolvePending!: (val: { result: string[] }) => void
      const controller = new HostSearchController<string[]>({ slowMs: 150, waitingMs: 1_500 })

      const startPending = (contextKey: string) => {
        controller.sync({
          active: true,
          contextKey,
          debounceMs: 0,
          planHosts: () => ({ hosts: [null], away: ['Offline Mac'] }),
          fetchHost: () =>
            new Promise((resolve) => {
              resolvePending = resolve
            }),
          formatError: String,
        })
      }

      startPending('archived:alpha')
      expect(controller.getSnapshot().searching).toBe(true)
      expect(controller.getSnapshot().slow).toBe(false)
      expect(controller.getSnapshot().waiting).toEqual([])

      vi.advanceTimersByTime(150)
      expect(controller.getSnapshot().slow).toBe(true)
      expect(controller.getSnapshot().waiting).toEqual([])

      vi.advanceTimersByTime(1_350)
      expect(controller.getSnapshot().waiting).toEqual([null])
      expect(controller.getSnapshot().away).toEqual(['Offline Mac'])

      // Simulate StrictMode unmount cleanup + remount.
      const firstResolver = resolvePending
      controller.stop()
      expect(controller.getSnapshot().active).toBe(false)
      firstResolver({ result: ['dropped'] })
      await flushMicrotasks()
      expect(controller.getSnapshot().results).toEqual([])

      startPending('archived:alpha')
      resolvePending({ result: ['fresh'] })
      await flushMicrotasks()
      expect(controller.getSnapshot().searching).toBe(false)
      expect(controller.getSnapshot().results).toEqual([['fresh']])
    })

    it('projects stale snapshots cleanly during synchronous context transitions', () => {
      const stale = {
        active: true,
        contextKey: '0:alpha',
        resultsContextKey: '0:alpha',
        searching: false,
        slow: false,
        waiting: [],
        results: [['a1']],
        failures: [{ hostId: null, message: 'old error' }],
        meta: [],
        away: [],
      }

      // Moving to a new query hides stale failures immediately, marks searching=true, and keeps
      // resultsContextKey pinned to the earlier query so stale hits cannot be activated.
      const nextQuery = projectHostSearchSnapshot(stale, { active: true, contextKey: '0:beta' })
      expect(nextQuery.searching).toBe(true)
      expect(nextQuery.failures).toEqual([])
      expect(nextQuery.results).toEqual([['a1']])
      expect(nextQuery.resultsContextKey).toBe('0:alpha')
      expect(isHostSearchResultsStale(nextQuery)).toBe(true)

      // A further synchronous jump never relabels carried alpha results as beta.
      const thirdQuery = projectHostSearchSnapshot(nextQuery, {
        active: true,
        contextKey: '0:gamma',
      })
      expect(thirdQuery.resultsContextKey).toBe('0:alpha')
      expect(isHostSearchResultsStale(thirdQuery)).toBe(true)

      // Clearing query hides everything immediately.
      const cleared = projectHostSearchSnapshot(stale, { active: false, contextKey: '0:' })
      expect(cleared.active).toBe(false)
      expect(cleared.searching).toBe(false)
      expect(cleared.failures).toEqual([])
      expect(cleared.results).toEqual([])
      expect(cleared.resultsContextKey).toBeNull()
      expect(isHostSearchResultsStale(cleared)).toBe(false)

      // Activating archived search from inactive starts with searching=true and empty results.
      const activated = projectHostSearchSnapshot(cleared, {
        active: true,
        contextKey: 'archived:alpha',
      })
      expect(activated.searching).toBe(true)
      expect(activated.results).toEqual([])
      expect(activated.resultsContextKey).toBeNull()
      expect(activated.failures).toEqual([])
      expect(isHostSearchResultsStale(activated)).toBe(true)
    })
  })

  describe('Stale conversation results guard on query change (#7159)', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    const flushMicrotasks = async (): Promise<void> => {
      await Promise.resolve()
      await Promise.resolve()
    }

    const firstActivatable = <T extends SearchableEntry>(
      entries: readonly T[],
      query: string,
      scope: 'all' | 'conversations',
      conversationsStale: boolean,
    ): T | null => {
      const results = runGlobalSearch(entries, query, scope)
      const stale = { conversations: conversationsStale }
      for (const group of results.groups) {
        for (const item of group.items) {
          if (!isSearchEntryStale(item, stale)) return item
        }
      }
      return null
    }

    it('blocks activating previous-query conversation hits during debounce and in-flight search, then restores on settlement', async () => {
      vi.useFakeTimers()
      type HitEntry = SearchableEntry & { sessionId: string }
      const alphaHit: HitEntry = {
        kind: 'conversation',
        title: 'Alpha discussion',
        haystack: '',
        at: 200,
        sessionId: 'sess-alpha',
      }
      const betaHit: HitEntry = {
        kind: 'conversation',
        title: 'Beta discussion',
        haystack: '',
        at: 300,
        sessionId: 'sess-beta',
      }

      let resolveBeta!: (val: { result: HitEntry[] }) => void
      const betaPromise = new Promise<{ result: HitEntry[] }>((resolve) => {
        resolveBeta = resolve
      })
      const fetchHost = vi
        .fn<(hostId: string | null) => Promise<{ result: HitEntry[] }>>()
        .mockResolvedValueOnce({ result: [alphaHit] })
        .mockReturnValueOnce(betaPromise)

      const controller = new HostSearchController<HitEntry[]>({ slowMs: 150, waitingMs: 1_500 })
      const syncQuery = (contextKey: string) =>
        controller.sync({
          active: true,
          contextKey,
          debounceMs: 120,
          planHosts: () => ({ hosts: [null], away: [] }),
          fetchHost,
          formatError: String,
        })

      // 1. Search "alpha" and wait for results to arrive.
      syncQuery('0:alpha')
      expect(isHostSearchResultsStale(controller.getSnapshot())).toBe(true)
      vi.advanceTimersByTime(120)
      await flushMicrotasks()

      const settledAlpha = controller.getSnapshot()
      expect(settledAlpha.resultsContextKey).toBe('0:alpha')
      expect(isHostSearchResultsStale(settledAlpha)).toBe(false)
      expect(
        firstActivatable(
          settledAlpha.results.flat(),
          'alpha',
          'conversations',
          isHostSearchResultsStale(settledAlpha),
        )?.sessionId,
      ).toBe('sess-alpha')

      // 2. Switch to "beta": even synchronously before controller.sync runs, Enter must not open alpha.
      const projectedBeta = projectHostSearchSnapshot(settledAlpha, {
        active: true,
        contextKey: '0:beta',
      })
      expect(projectedBeta.results.flat()).toEqual([alphaHit])
      expect(projectedBeta.resultsContextKey).toBe('0:alpha')
      expect(isHostSearchResultsStale(projectedBeta)).toBe(true)
      expect(
        firstActivatable(
          projectedBeta.results.flat(),
          'beta',
          'conversations',
          isHostSearchResultsStale(projectedBeta),
        ),
      ).toBeNull()

      // 3. During debounce and while the "beta" request is in flight, alpha stays visible but blocked.
      syncQuery('0:beta')
      const debouncingBeta = controller.getSnapshot()
      expect(debouncingBeta.results.flat()).toEqual([alphaHit])
      expect(isHostSearchResultsStale(debouncingBeta)).toBe(true)
      expect(
        firstActivatable(
          debouncingBeta.results.flat(),
          'beta',
          'conversations',
          isHostSearchResultsStale(debouncingBeta),
        ),
      ).toBeNull()

      vi.advanceTimersByTime(120)
      const inFlightBeta = controller.getSnapshot()
      expect(inFlightBeta.searching).toBe(true)
      expect(inFlightBeta.results.flat()).toEqual([alphaHit])
      expect(isHostSearchResultsStale(inFlightBeta)).toBe(true)
      expect(
        firstActivatable(
          inFlightBeta.results.flat(),
          'beta',
          'conversations',
          isHostSearchResultsStale(inFlightBeta),
        ),
      ).toBeNull()

      // 4. Once "beta" resolves, Enter activates beta immediately.
      resolveBeta({ result: [betaHit] })
      await flushMicrotasks()
      const settledBeta = controller.getSnapshot()
      expect(settledBeta.searching).toBe(false)
      expect(settledBeta.resultsContextKey).toBe('0:beta')
      expect(isHostSearchResultsStale(settledBeta)).toBe(false)
      expect(
        firstActivatable(
          settledBeta.results.flat(),
          'beta',
          'conversations',
          isHostSearchResultsStale(settledBeta),
        )?.sessionId,
      ).toBe('sess-beta')
    })

    it('skips stale conversation group and its Show all row in All scope so fresh local matches still open on Enter', () => {
      type TestEntry = SearchableEntry & { id: string }
      const staleConversations: TestEntry[] = Array.from({ length: 5 }, (_, idx) => ({
        kind: 'conversation',
        id: `conv-alpha-${idx + 1}`,
        title: `Alpha chat ${idx + 1}`,
        haystack: '',
        at: 500 - idx,
      }))
      const freshAction: TestEntry = {
        kind: 'action',
        id: 'action-open-settings',
        title: 'Open settings',
        haystack: haystackOf('Open settings'),
        at: 0,
      }
      const freshSection: TestEntry = {
        kind: 'section',
        id: 'section-settings',
        title: 'Settings',
        haystack: haystackOf('Settings'),
        at: 0,
      }

      const results = runGlobalSearch(
        [...staleConversations, freshAction, freshSection],
        'settings',
        'all',
      )
      // Conversation group sits ahead of action/section in GLOBAL_GROUP_ORDER.
      expect(results.groups.map((g) => g.key)).toEqual(['conversation', 'action', 'section'])

      const stale = { conversations: true }
      expect(isSearchGroupStale('conversation', stale)).toBe(true)
      expect(isSearchGroupStale('action', stale)).toBe(false)
      expect(isSearchGroupStale('section', stale)).toBe(false)
      expect(
        firstActivatable(
          [...staleConversations, freshAction, freshSection],
          'settings',
          'all',
          true,
        )?.id,
      ).toBe('action-open-settings')
    })

    it('restores activation as soon as the first host settles the new query in multi-host search', async () => {
      vi.useFakeTimers()
      let resolveLocalBeta!: (val: { result: string[] }) => void
      let resolveRemoteBeta!: (val: { result: string[] }) => void
      const controller = new HostSearchController<string[]>({ slowMs: 150, waitingMs: 1_500 })

      let query = 'alpha'
      const fetchHost = (hostId: string | null): Promise<{ result: string[] }> => {
        if (query === 'alpha') {
          return Promise.resolve({
            result: [hostId === null ? 'local-alpha' : 'remote-alpha'],
          })
        }
        return new Promise((resolve) => {
          if (hostId === null) resolveLocalBeta = resolve
          else resolveRemoteBeta = resolve
        })
      }

      const sync = (nextQuery: string) => {
        query = nextQuery
        controller.sync({
          active: true,
          contextKey: `0:${nextQuery}`,
          debounceMs: 0,
          planHosts: () => ({ hosts: [null, 'remote-1'], away: [] }),
          fetchHost,
          formatError: String,
        })
      }

      sync('alpha')
      await flushMicrotasks()
      expect(isHostSearchResultsStale(controller.getSnapshot())).toBe(false)

      sync('beta')
      expect(controller.getSnapshot().searching).toBe(true)
      expect(controller.getSnapshot().results).toEqual([['local-alpha'], ['remote-alpha']])
      expect(isHostSearchResultsStale(controller.getSnapshot())).toBe(true)

      // Local host settles beta while remote host is still pending: old alpha hits are replaced
      // and fresh local beta hit becomes activatable immediately.
      resolveLocalBeta({ result: ['local-beta'] })
      await flushMicrotasks()
      const partialBeta = controller.getSnapshot()
      expect(partialBeta.searching).toBe(true)
      expect(partialBeta.results).toEqual([['local-beta']])
      expect(partialBeta.resultsContextKey).toBe('0:beta')
      expect(isHostSearchResultsStale(partialBeta)).toBe(false)

      resolveRemoteBeta({ result: ['remote-beta'] })
      await flushMicrotasks()
      expect(controller.getSnapshot().searching).toBe(false)
      expect(controller.getSnapshot().results).toEqual([['local-beta'], ['remote-beta']])
      expect(isHostSearchResultsStale(controller.getSnapshot())).toBe(false)
    })

    it('never mislabels stale alpha results across rapid alpha -> beta -> gamma -> beta changes or archived toggles', async () => {
      vi.useFakeTimers()
      const controller = new HostSearchController<string[]>()
      const pending: Array<() => void> = []
      const fetchHost = vi
        .fn<() => Promise<{ result: string[] }>>()
        .mockResolvedValueOnce({ result: ['alpha-1'] })
        .mockImplementation(
          () =>
            new Promise((resolve) => {
              pending.push(() => resolve({ result: ['archived-alpha-1'] }))
            }),
        )

      const sync = (contextKey: string, debounceMs = 120) =>
        controller.sync({
          active: true,
          contextKey,
          debounceMs,
          planHosts: () => ({ hosts: [null], away: [] }),
          fetchHost,
          formatError: String,
        })

      sync('0:alpha', 0)
      await flushMicrotasks()
      expect(isHostSearchResultsStale(controller.getSnapshot())).toBe(false)

      // Rapid switching while debouncing must keep resultsContextKey pinned to 0:alpha.
      sync('0:beta')
      expect(controller.getSnapshot().resultsContextKey).toBe('0:alpha')
      expect(isHostSearchResultsStale(controller.getSnapshot())).toBe(true)

      sync('0:gamma')
      expect(controller.getSnapshot().resultsContextKey).toBe('0:alpha')
      expect(isHostSearchResultsStale(controller.getSnapshot())).toBe(true)

      sync('0:beta')
      expect(controller.getSnapshot().resultsContextKey).toBe('0:alpha')
      expect(isHostSearchResultsStale(controller.getSnapshot())).toBe(true)

      // Returning to the already-settled 0:alpha context allows its valid hits again.
      sync('0:alpha')
      expect(controller.getSnapshot().resultsContextKey).toBe('0:alpha')
      expect(isHostSearchResultsStale(controller.getSnapshot())).toBe(false)

      // Toggling includeArchived changes contextKey to 1:alpha and guards until settled.
      sync('1:alpha', 0)
      expect(controller.getSnapshot().resultsContextKey).toBe('0:alpha')
      expect(isHostSearchResultsStale(controller.getSnapshot())).toBe(true)

      pending.shift()?.()
      await flushMicrotasks()
      expect(controller.getSnapshot().resultsContextKey).toBe('1:alpha')
      expect(isHostSearchResultsStale(controller.getSnapshot())).toBe(false)
      expect(controller.getSnapshot().results).toEqual([['archived-alpha-1']])
    })
  })

  describe('Search feedback state for partial results and archived failures (#7162, #7163)', () => {
    const emptyAsync = {
      conversations: { short: false, searching: false, failures: [] },
      archived: { loading: false, slow: false, failures: [] },
    }

    it('surfaces conversation failure alert alongside local session title matches in All (#7162)', () => {
      const failure = [{ hostId: null, message: 'sessions.search failed' }]

      const withTitleHit = resolveSearchFeedbackState({
        scope: 'all',
        includeArchived: false,
        trimmedQuery: 'alpha',
        hasResults: true,
        scopeLoading: false,
        conversations: { short: false, searching: false, failures: failure },
        archived: emptyAsync.archived,
      })
      expect(withTitleHit.emptyMode).toBe('none')
      expect(withTitleHit.showPartialAlerts).toBe(true)
      expect(withTitleHit.conversationFailures).toEqual(failure)
      expect(withTitleHit.archivedFailures).toEqual([])

      const withoutTitleHit = resolveSearchFeedbackState({
        scope: 'all',
        includeArchived: false,
        trimmedQuery: 'alpha',
        hasResults: false,
        scopeLoading: false,
        conversations: { short: false, searching: false, failures: failure },
        archived: emptyAsync.archived,
      })
      expect(withoutTitleHit.emptyMode).toBe('error')
      expect(withoutTitleHit.showPartialAlerts).toBe(false)
      expect(withoutTitleHit.conversationFailures).toEqual(failure)

      // Scopes that do not search conversations ignore background conversation failures.
      const inSessionsScope = resolveSearchFeedbackState({
        scope: 'sessions',
        includeArchived: false,
        trimmedQuery: 'alpha',
        hasResults: true,
        scopeLoading: false,
        conversations: { short: false, searching: false, failures: failure },
        archived: emptyAsync.archived,
      })
      expect(inSessionsScope.asksConversations).toBe(false)
      expect(inSessionsScope.showPartialAlerts).toBe(false)
      expect(inSessionsScope.conversationFailures).toEqual([])
    })

    it('never reports no-results while archived sessions are loading or failed (#7163)', () => {
      const archivedFailure = [{ hostId: null, message: 'listArchived failed' }]

      // In-flight archived search shows loading-archived instead of no-results.
      const loading = resolveSearchFeedbackState({
        scope: 'sessions',
        includeArchived: true,
        trimmedQuery: 'only-archived',
        hasResults: false,
        scopeLoading: false,
        conversations: emptyAsync.conversations,
        archived: { loading: true, slow: false, failures: [] },
      })
      expect(loading.emptyMode).toBe('loading-archived')

      // Failed archived search with zero matches shows error + retry, never no-results.
      const failedEmpty = resolveSearchFeedbackState({
        scope: 'sessions',
        includeArchived: true,
        trimmedQuery: 'only-archived',
        hasResults: false,
        scopeLoading: false,
        conversations: emptyAsync.conversations,
        archived: { loading: false, slow: false, failures: archivedFailure },
      })
      expect(failedEmpty.emptyMode).toBe('error')
      expect(failedEmpty.archivedFailures).toEqual(archivedFailure)

      // Failed archived search alongside active/other-host matches surfaces partial alert.
      const failedWithPartial = resolveSearchFeedbackState({
        scope: 'sessions',
        includeArchived: true,
        trimmedQuery: 'alpha',
        hasResults: true,
        scopeLoading: false,
        conversations: emptyAsync.conversations,
        archived: { loading: false, slow: false, failures: archivedFailure },
      })
      expect(failedWithPartial.emptyMode).toBe('none')
      expect(failedWithPartial.showPartialAlerts).toBe(true)
      expect(failedWithPartial.archivedFailures).toEqual(archivedFailure)

      // Only after archived search completes without errors does zero matches become no-results.
      const succeededEmpty = resolveSearchFeedbackState({
        scope: 'sessions',
        includeArchived: true,
        trimmedQuery: 'only-archived',
        hasResults: false,
        scopeLoading: false,
        conversations: emptyAsync.conversations,
        archived: emptyAsync.archived,
      })
      expect(succeededEmpty.emptyMode).toBe('no-results')

      // Conversations scope searches archived transcripts via sessions.search, not listArchived.
      const convScope = resolveSearchFeedbackState({
        scope: 'conversations',
        includeArchived: true,
        trimmedQuery: 'only-archived',
        hasResults: false,
        scopeLoading: false,
        conversations: emptyAsync.conversations,
        archived: { loading: false, slow: false, failures: archivedFailure },
      })
      expect(convScope.asksArchivedSessions).toBe(false)
      expect(convScope.emptyMode).toBe('no-results')
    })

    it('combines conversation and archived failures cleanly in All when includeArchived is enabled', () => {
      const convFail = [{ hostId: null, message: 'conv err' }]
      const archFail = [{ hostId: 'remote-1', message: 'arch err' }]

      const bothFailedEmpty = resolveSearchFeedbackState({
        scope: 'all',
        includeArchived: true,
        trimmedQuery: 'alpha',
        hasResults: false,
        scopeLoading: false,
        conversations: { short: false, searching: false, failures: convFail },
        archived: { loading: false, slow: false, failures: archFail },
      })
      expect(bothFailedEmpty.emptyMode).toBe('error')
      expect(bothFailedEmpty.conversationFailures).toEqual(convFail)
      expect(bothFailedEmpty.archivedFailures).toEqual(archFail)

      // While conversations are still searching and archived already failed with no hits yet, wait
      // for conversations to settle before deciding between partial-alert and empty-error.
      const waitingConv = resolveSearchFeedbackState({
        scope: 'all',
        includeArchived: true,
        trimmedQuery: 'alpha',
        hasResults: false,
        scopeLoading: false,
        conversations: { short: false, searching: true, failures: [] },
        archived: { loading: false, slow: false, failures: archFail },
      })
      expect(waitingConv.emptyMode).toBe('searching-conversations')

      // Slow archived load alongside existing matches surfaces a footer loading note.
      const slowArchivedPartial = resolveSearchFeedbackState({
        scope: 'sessions',
        includeArchived: true,
        trimmedQuery: 'alpha',
        hasResults: true,
        scopeLoading: false,
        conversations: emptyAsync.conversations,
        archived: { loading: true, slow: true, failures: [] },
      })
      expect(slowArchivedPartial.showArchivedLoadingNote).toBe(true)
    })
  })
})
