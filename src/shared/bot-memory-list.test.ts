import { describe, expect, it } from 'vitest'
import {
  resolveBotMemoryTotalCount,
  shouldShowBotMemoryLoadMore,
  shouldUseRemoteBotMemorySearch,
} from './bot-memory-list'

describe('bot-memory-list (#7172)', () => {
  it('uses remote host search and shows pagination when builtin Bot memory exceeds one page (> 30 entries)', () => {
    // Builtin page 1 of 31 entries (30 loaded, hasMore: true, total: 31).
    expect(
      resolveBotMemoryTotalCount({
        total: 31,
        loadedCount: 30,
      }),
    ).toBe(31)

    expect(
      shouldUseRemoteBotMemorySearch({
        canAccessHost: true,
        isReady: true,
        isExternal: false,
        hasMore: true,
        loadedCount: 30,
        total: 31,
      }),
    ).toBe(true)

    // Unfiltered list shows "Load more" for builtin when hasMore is true.
    expect(
      shouldShowBotMemoryLoadMore({
        canAccessHost: true,
        isReady: true,
        hasQuery: false,
        useRemoteSearch: true,
        searching: false,
        listHasMore: true,
        searchHasMore: false,
      }),
    ).toBe(true)

    // Active remote search hitting 1 early entry hides "Load more"; 31 matches shows "Load more".
    expect(
      shouldShowBotMemoryLoadMore({
        canAccessHost: true,
        isReady: true,
        hasQuery: true,
        useRemoteSearch: true,
        searching: false,
        listHasMore: true,
        searchHasMore: false,
      }),
    ).toBe(false)
    expect(
      shouldShowBotMemoryLoadMore({
        canAccessHost: true,
        isReady: true,
        hasQuery: true,
        useRemoteSearch: true,
        searching: false,
        listHasMore: true,
        searchHasMore: true,
      }),
    ).toBe(true)

    // Never shows "Load more" while a remote search debounce/request is in flight.
    expect(
      shouldShowBotMemoryLoadMore({
        canAccessHost: true,
        isReady: true,
        hasQuery: true,
        useRemoteSearch: true,
        searching: true,
        listHasMore: true,
        searchHasMore: true,
      }),
    ).toBe(false)
  })

  it('uses instant local filtering once all builtin entries are loaded and falls back to loaded count when total is omitted', () => {
    // 30 or fewer entries, or after loading page 2 so all 31 entries are in memory.
    expect(
      shouldUseRemoteBotMemorySearch({
        canAccessHost: true,
        isReady: true,
        isExternal: false,
        hasMore: false,
        loadedCount: 31,
        total: 31,
      }),
    ).toBe(false)

    expect(
      shouldShowBotMemoryLoadMore({
        canAccessHost: true,
        isReady: true,
        hasQuery: false,
        useRemoteSearch: false,
        searching: false,
        listHasMore: false,
        searchHasMore: false,
      }),
    ).toBe(false)

    expect(
      resolveBotMemoryTotalCount({
        total: undefined,
        loadedCount: 18,
      }),
    ).toBe(18)

    // Even if hasMore wasn't flagged, loadedCount < total still triggers remote search.
    expect(
      shouldUseRemoteBotMemorySearch({
        canAccessHost: true,
        isReady: true,
        isExternal: false,
        hasMore: false,
        loadedCount: 30,
        total: 31,
      }),
    ).toBe(true)
  })

  it('always uses remote search for ready external backends and disables remote actions when offline or degraded', () => {
    expect(
      shouldUseRemoteBotMemorySearch({
        canAccessHost: true,
        isReady: true,
        isExternal: true,
        hasMore: false,
        loadedCount: 5,
        total: 5,
      }),
    ).toBe(true)

    expect(
      shouldUseRemoteBotMemorySearch({
        canAccessHost: false,
        isReady: true,
        isExternal: true,
        hasMore: true,
        loadedCount: 30,
        total: 50,
      }),
    ).toBe(false)

    expect(
      shouldShowBotMemoryLoadMore({
        canAccessHost: false,
        isReady: true,
        hasQuery: false,
        useRemoteSearch: false,
        searching: false,
        listHasMore: true,
        searchHasMore: true,
      }),
    ).toBe(false)

    expect(
      shouldShowBotMemoryLoadMore({
        canAccessHost: true,
        isReady: false,
        hasQuery: false,
        useRemoteSearch: false,
        searching: false,
        listHasMore: true,
        searchHasMore: true,
      }),
    ).toBe(false)
  })
})
