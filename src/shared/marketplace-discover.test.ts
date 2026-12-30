import { describe, expect, it } from 'vitest'
import type { CatalogServer, MarketCatalog } from './marketplace'
import {
  CATALOG_SORT_ORDER,
  SMART_ADD_KINDS,
  buildSearchKindChips,
  communityPaginationMeta,
  communitySortFor,
  compareByRecent,
  computeMarketInfiniteSlice,
  countRankedReadyEntries,
  countRecentReadyEntries,
  defaultSmartAddTab,
  formatCatalogPublisher,
  inferMcpCategory,
  inferSkillScenario,
  nextSearchKindOnQueryChange,
  parseCatalogSort,
  parseCategorySortPrefs,
  parseUpdatedTimestamp,
  preferredInspectKeys,
  rememberCatalogServer,
  resolveCatalogServerEntry,
  scoreSearchCandidate,
  shouldShowOtherCategoryFallback,
  smartAddKindForInstalledSubtab,
  splitHighlightSegments,
  summarizeListDescription,
  tabToSearchKind,
} from './marketplace-discover'

describe('formatCatalogPublisher', () => {
  it('maps raw registry publisher tokens and domains to human display names', () => {
    expect(formatCatalogPublisher('getsentry')).toBe('Sentry')
    expect(formatCatalogPublisher('github')).toBe('GitHub')
    expect(formatCatalogPublisher('microsoft')).toBe('Microsoft')
    expect(formatCatalogPublisher('ChromeDevTools')).toBe('Google')
    expect(formatCatalogPublisher('linear.app')).toBe('Linear')
    expect(formatCatalogPublisher('www.notion.so')).toBe('Notion')
    expect(formatCatalogPublisher('stripe.com')).toBe('Stripe')
    expect(formatCatalogPublisher('upstash')).toBe('Upstash')
    expect(formatCatalogPublisher('klingai-dev')).toBe('Kling AI')
    expect(formatCatalogPublisher('kling.ai')).toBe('Kling AI')
    expect(formatCatalogPublisher('klingai.com')).toBe('Kling AI')
  })

  it('falls back to github owner from server id when publisher is blank', () => {
    expect(formatCatalogPublisher('', 'io.github.getsentry/sentry-mcp')).toBe('Sentry')
    expect(formatCatalogPublisher('', 'io.github.klingai-dev/kling-ai')).toBe('Kling AI')
    expect(formatCatalogPublisher('', 'io.github.acme/custom-mcp')).toBe('acme')
  })

  it('preserves unknown publisher names verbatim', () => {
    expect(formatCatalogPublisher('Acme Labs')).toBe('Acme Labs')
  })
})

describe('inferMcpCategory', () => {
  it('classifies MCP servers into the five kind-page use categories', () => {
    expect(
      inferMcpCategory({
        id: 'io.github.github/github-mcp-server',
        title: 'GitHub',
        sectionId: 'development',
      }),
    ).toBe('development')
    expect(
      inferMcpCategory({
        id: 'com.figma.mcp/mcp',
        title: 'Figma MCP Server',
        sectionId: 'design',
      }),
    ).toBe('design')
    expect(
      inferMcpCategory({
        id: 'com.supabase/mcp',
        title: 'Supabase',
        sectionId: 'data',
      }),
    ).toBe('data')
    expect(
      inferMcpCategory({
        id: 'com.notion/mcp',
        title: 'Notion',
        sectionId: 'productivity',
      }),
    ).toBe('productivity')
    expect(
      inferMcpCategory({
        id: 'com.slack/mcp',
        title: 'Slack alerts',
        description: 'Send channel notifications and bot alerts',
      }),
    ).toBe('bots')
  })
})

describe('inferSkillScenario', () => {
  it('classifies skills across the six Discover scenarios', () => {
    expect(inferSkillScenario({ name: 'pdf', category: 'documents' })).toBe('docs')
    expect(inferSkillScenario({ name: 'brand-guidelines', description: 'Brand guide' })).toBe(
      'docs',
    )
    expect(inferSkillScenario({ name: 'frontend-design', category: 'design' })).toBe('frontend')
    expect(inferSkillScenario({ name: 'cf-cli', description: 'Cloudflare Workers CLI' })).toBe(
      'backend',
    )
    expect(inferSkillScenario({ name: 'swiftui-layouts', description: 'iOS SwiftUI guide' })).toBe(
      'mobile',
    )
    expect(
      inferSkillScenario({ name: 'codeql-audit', description: 'Security vulnerability scan' }),
    ).toBe('security')
    expect(inferSkillScenario({ name: 'webapp-testing', category: 'development' })).toBe('dev')
  })
})

describe('scoreSearchCandidate', () => {
  it('ranks exact and prefix title matches ahead of description-only matches', () => {
    const githubMcp = scoreSearchCandidate(
      {
        title: 'GitHub',
        slug: 'io.github.github/github-mcp-server',
        publisher: 'GitHub',
        official: true,
      },
      'github',
    )
    const githubIssues = scoreSearchCandidate(
      { title: 'GitHub Issues', slug: 'github-issues', publisher: 'Kettu', official: true },
      'github',
    )
    const descOnly = scoreSearchCandidate(
      {
        title: 'Release helper',
        slug: 'release-helper',
        publisher: 'Kettu',
        description: 'Publishes release notes to GitHub automatically',
        official: true,
      },
      'github',
    )
    const unreviewedFork = scoreSearchCandidate(
      {
        title: 'github-enterprise-mcp',
        slug: 'io.github.dev/github-enterprise-mcp',
        publisher: 'dev',
        official: false,
      },
      'github',
    )

    const unreviewedExact = scoreSearchCandidate(
      {
        title: 'github',
        slug: 'io.github.mcparmory/github',
        publisher: 'mcparmory',
        official: false,
      },
      'github',
    )

    expect(githubMcp).toBeGreaterThan(githubIssues)
    expect(githubIssues).toBeGreaterThan(unreviewedExact)
    expect(githubIssues).toBeGreaterThan(unreviewedFork)
    expect(githubIssues).toBeGreaterThan(descOnly)
  })

  it('gives official tie-breaker boost without letting description-only official beat exact community title', () => {
    const exactCommunity = scoreSearchCandidate(
      { title: 'Sentry', slug: 'sentry', publisher: '@alice', official: false },
      'sentry',
    )
    const descOfficial = scoreSearchCandidate(
      {
        title: 'Incident workflow',
        description: 'Pulls stack traces from Sentry',
        publisher: 'Kettu',
        official: true,
      },
      'sentry',
    )
    expect(exactCommunity).toBeGreaterThan(descOfficial)
  })
})

describe('splitHighlightSegments', () => {
  it('highlights case-insensitive matches and preserves original casing', () => {
    expect(splitHighlightSegments('GitHub Issues', 'github')).toEqual([
      { text: 'GitHub', match: true },
      { text: ' Issues', match: false },
    ])
  })

  it('escapes regex metacharacters safely', () => {
    expect(splitHighlightSegments('Use ASP.NET (core)', 'asp.net')).toEqual([
      { text: 'Use ', match: false },
      { text: 'ASP.NET', match: true },
      { text: ' (core)', match: false },
    ])
  })

  it('returns plain text when query is empty', () => {
    expect(splitHighlightSegments('GitHub', '   ')).toEqual([{ text: 'GitHub', match: false }])
  })
})

describe('summarizeListDescription', () => {
  it('keeps short descriptions verbatim', () => {
    expect(summarizeListDescription('Connect AI assistants to GitHub.')).toBe(
      'Connect AI assistants to GitHub.',
    )
  })

  it('extracts the complete opening sentence of long multi-sentence skill prompts without ellipsis', () => {
    const longPrompt =
      'Use this skill whenever the user wants to do anything with PDF files. This includes reading or extracting text/tables from PDFs, combining or merging multiple PDFs into one, splitting PDFs apart, rotating pages, adding watermarks, creating new PDFs, filling PDF forms, and OCR.'
    const summary = summarizeListDescription(longPrompt)
    expect(summary).toBe('Use this skill whenever the user wants to do anything with PDF files.')
    expect(summary).not.toContain('…')
    expect(summary).not.toContain('...')
  })

  it('does not split inside ASP.NET product names', () => {
    const text =
      'Build, review, refactor, or architect ASP.NET Core web applications using current official guidance. Use when working on Blazor Web Apps, Razor Pages, MVC, Minimal APIs, controller-based Web APIs, SignalR, gRPC, and upgrades.'
    expect(summarizeListDescription(text)).toBe(
      'Build, review, refactor, or architect ASP.NET Core web applications using current official guidance.',
    )
  })

  it('backtracks to the last complete sentence when upstream text ends with an ellipsis', () => {
    expect(
      summarizeListDescription('Draft three screens for review. Then check them at small...'),
    ).toBe('Draft three screens for review.')
    expect(summarizeListDescription('完整的第一句话。第二句被截断了…… ')).toBe('完整的第一句话。')
  })

  it('strips trailing ellipses and dangling connectors when no complete sentence precedes them', () => {
    expect(
      summarizeListDescription(
        'Write the behavior down as a spec for your review, turn it into failing tests, then build until they pass without...',
      ),
    ).toBe(
      'Write the behavior down as a spec for your review, turn it into failing tests, then build until they pass',
    )
    expect(
      summarizeListDescription(
        'Bidirectional GitHub Bot channel for Kettu Bots supporting both Kettu Cloud Connector (@kettu-bots real-time push) and...',
      ),
    ).toBe(
      'Bidirectional GitHub Bot channel for Kettu Bots supporting both Kettu Cloud Connector (@kettu-bots real-time push)',
    )
    expect(summarizeListDescription('Monitors pull requests, issues, or… ')).toBe(
      'Monitors pull requests, issues',
    )
    expect(summarizeListDescription('自动整理工单、代码评审和…')).toBe('自动整理工单、代码评审')
  })
})

describe('communityPaginationMeta & buildSearchKindChips (#7157)', () => {
  const zeroCounts = { all: 0, plugins: 0, skills: 0, mcp: 0, workflow: 0, templates: 0, themes: 0 }

  it('tracks cursor pagination state across initial load, next page, error, and exhaustion', () => {
    expect(communityPaginationMeta(undefined)).toEqual({
      count: 0,
      isOpen: false,
      loaded: 0,
      hasMorePages: false,
      nextCursor: null,
      loadingMore: false,
      moreError: null,
    })

    // Page 1 loaded with 24 items and next cursor.
    expect(
      communityPaginationMeta({
        items: Array.from({ length: 24 }, (_, i) => i),
        next: 'cursor-2',
        total: null,
        loading: false,
        moreError: null,
        at: 1000,
      }),
    ).toEqual({
      count: 24,
      isOpen: true,
      loaded: 24,
      hasMorePages: true,
      nextCursor: 'cursor-2',
      loadingMore: false,
      moreError: null,
    })

    // Page 2 failed to load: next cursor and error are both preserved for retry.
    expect(
      communityPaginationMeta({
        items: Array.from({ length: 24 }, (_, i) => i),
        next: 'cursor-2',
        total: null,
        loading: false,
        moreError: 'network timeout',
        at: 1000,
      }),
    ).toMatchObject({
      hasMorePages: true,
      loadingMore: false,
      moreError: 'network timeout',
    })

    // Page 2 in flight.
    expect(
      communityPaginationMeta({
        items: Array.from({ length: 24 }, (_, i) => i),
        next: 'cursor-2',
        total: null,
        loading: true,
        moreError: null,
        at: 1000,
      }),
    ).toMatchObject({
      hasMorePages: true,
      loadingMore: true,
    })
  })

  it('keeps 0-count categories visible and selectable while more search pages remain', () => {
    const page1Counts = { ...zeroCounts, all: 24, skills: 24 }

    // Page 1: 24 skills, 0 themes, next cursor present -> Themes chip stays visible and clickable.
    const onAll = buildSearchKindChips({
      counts: page1Counts,
      installedCounts: zeroCounts,
      selectedKind: 'all',
      hasMorePages: true,
    })
    expect(onAll.effectiveKind).toBe('all')
    expect(onAll.chips).toEqual([
      { kind: 'all', count: 24, open: true, selected: true },
      { kind: 'plugins', count: 0, open: false, selected: false },
      { kind: 'skills', count: 24, open: true, selected: false },
      { kind: 'mcp', count: 0, open: false, selected: false },
      { kind: 'workflow', count: 0, open: false, selected: false },
      { kind: 'templates', count: 0, open: false, selected: false },
      { kind: 'themes', count: 0, open: false, selected: false },
    ])

    // Selecting the empty Themes category while more pages exist stays on Themes instead of resetting to all.
    const onThemes = buildSearchKindChips({
      counts: page1Counts,
      installedCounts: zeroCounts,
      selectedKind: 'themes',
      hasMorePages: true,
    })
    expect(onThemes.effectiveKind).toBe('themes')
    expect(onThemes.chips.find((c) => c.kind === 'themes')).toEqual({
      kind: 'themes',
      count: 0,
      open: false,
      selected: true,
    })

    // After page 2 loads 1 theme and exhausts the cursor, counts close and unused 0-count chips hide.
    const page2Counts = { ...zeroCounts, all: 25, skills: 24, themes: 1 }
    const afterLoadMore = buildSearchKindChips({
      counts: page2Counts,
      installedCounts: zeroCounts,
      selectedKind: 'themes',
      hasMorePages: false,
    })
    expect(afterLoadMore.effectiveKind).toBe('themes')
    expect(afterLoadMore.chips).toEqual([
      { kind: 'all', count: 25, open: false, selected: false },
      { kind: 'skills', count: 24, open: false, selected: false },
      { kind: 'themes', count: 1, open: false, selected: true },
    ])
  })
})

describe('resolveCatalogServerEntry & rememberCatalogServer (#7158)', () => {
  const makeServer = (id: string, title = id): CatalogServer => ({
    id,
    title,
    publisher: 'alpha',
    official: false,
    description: `${title} description`,
    version: '1.0.0',
    updated: null,
    repository: null,
    website: null,
    brand: null,
    spec: {
      type: 'http',
      transport: 'streamable-http',
      url: `https://example.com/${id}`,
      headers: [],
    },
  })

  it('resolves a still-visible previous search card while a new query is in flight and after it returns empty', () => {
    const alpha = makeServer('io.example/alpha-papers', 'Alpha Papers')

    // While query "bravo" is in flight, result is null and previousResult holds Alpha Papers.
    const inFlightState = {
      catalog: null,
      search: {
        result: null,
        previousResult: { query: 'alpha', items: [alpha], error: null },
      },
      rememberedServers: {},
    }
    expect(resolveCatalogServerEntry(inFlightState, alpha.id)).toEqual(alpha)

    // Clicking the card snapshots it; even after "bravo" returns empty, detail lookup still succeeds.
    const remembered = rememberCatalogServer({}, alpha)
    const afterBravoEmpty = {
      catalog: null,
      search: {
        result: { query: 'bravo', items: [], error: null },
        previousResult: { query: 'bravo', items: [], error: null },
      },
      rememberedServers: remembered,
    }
    expect(resolveCatalogServerEntry(afterBravoEmpty, alpha.id)).toEqual(alpha)
  })

  it('prefers fresher catalog or active search entries over remembered snapshots and evicts LRU entries', () => {
    const oldAlpha = makeServer('io.example/alpha', 'Alpha v1')
    const freshAlpha = { ...makeServer('io.example/alpha', 'Alpha v2'), version: '2.0.0' }
    const catalogAlpha = { ...makeServer('io.example/alpha', 'Alpha Catalog'), version: '3.0.0' }

    const remembered = rememberCatalogServer({}, oldAlpha)
    expect(
      resolveCatalogServerEntry(
        {
          catalog: null,
          search: {
            result: { query: 'alpha', items: [freshAlpha], error: null },
            previousResult: null,
          },
          rememberedServers: remembered,
        },
        oldAlpha.id,
      )?.version,
    ).toBe('2.0.0')

    const catalog: MarketCatalog = {
      sections: [{ id: 'featured', items: [catalogAlpha] }],
      fetchedAt: 1,
      stale: false,
      error: null,
    }
    expect(
      resolveCatalogServerEntry(
        {
          catalog,
          search: {
            result: { query: 'alpha', items: [freshAlpha], error: null },
            previousResult: null,
          },
          rememberedServers: remembered,
        },
        oldAlpha.id,
      )?.version,
    ).toBe('3.0.0')

    // Idempotent no-op when same server reference is already most recent.
    expect(rememberCatalogServer(remembered, oldAlpha)).toBe(remembered)

    // Bounded LRU eviction drops oldest remembered servers beyond limit.
    let cache: Record<string, CatalogServer> = {}
    const s1 = makeServer('s1')
    const s2 = makeServer('s2')
    const s3 = makeServer('s3')
    cache = rememberCatalogServer(cache, s1, 2)
    cache = rememberCatalogServer(cache, s2, 2)
    // Touch s1 so s2 becomes oldest.
    cache = rememberCatalogServer(cache, s1, 2)
    cache = rememberCatalogServer(cache, s3, 2)
    expect(Object.keys(cache)).toEqual(['s1', 's3'])
  })
})

describe('communityPaginationMeta & computeMarketInfiniteSlice', () => {
  it('settles cleanly when capped is true so filtered lists never stall on skeletons', () => {
    const uncapped = communityPaginationMeta({
      items: ['a', 'b'],
      next: 'cursor-2',
      total: 100,
      loading: false,
      moreError: null,
      at: 1,
    })
    expect(uncapped.hasMorePages).toBe(true)
    expect(uncapped.nextCursor).toBe('cursor-2')

    const capped = communityPaginationMeta({
      items: ['a', 'b'],
      next: 'cursor-21',
      total: null,
      loading: false,
      moreError: null,
      at: 1,
      capped: true,
    })
    expect(capped.hasMorePages).toBe(false)
    expect(capped.isOpen).toBe(false)
    expect(capped.nextCursor).toBeNull()
  })

  it('drains full community buffer for client-filtered and A-Z views without reshuffling partial batches', () => {
    const draining = computeMarketInfiniteSlice({
      visibleCount: 24,
      entries: ['b', 'd'],
      totalCount: 2,
      totalIsOpen: true,
      hasMorePages: true,
      needsFullBuffer: true,
      loadingMore: false,
      moreError: null,
      batchSize: 24,
      localCount: 0,
      loadedCommunityCount: 50,
    })
    expect(draining.needsMoreServer).toBe(true)
    expect(draining.neededCommunity).toBe(Number.POSITIVE_INFINITY)
    expect(draining.loadingNext).toBe(true)
    expect(draining.shown).toEqual([])
    expect(draining.skeletonCount).toBe(12)

    // On mid-drain error, surface buffered matches alongside Retry rather than staying blank.
    const failed = computeMarketInfiniteSlice({
      visibleCount: 24,
      entries: ['b', 'd'],
      totalCount: 2,
      totalIsOpen: true,
      hasMorePages: true,
      needsFullBuffer: true,
      loadingMore: false,
      moreError: 'network timeout',
      batchSize: 24,
      localCount: 0,
      loadedCommunityCount: 50,
    })
    expect(failed.loadingNext).toBe(false)
    expect(failed.shown).toEqual(['b', 'd'])

    // Once drained, show complete sorted/filtered slice cleanly with zero pending skeletons.
    const ready = computeMarketInfiniteSlice({
      visibleCount: 24,
      entries: ['a', 'b', 'c', 'd'],
      totalCount: 4,
      totalIsOpen: false,
      hasMorePages: false,
      needsFullBuffer: true,
      loadingMore: false,
      moreError: null,
      batchSize: 24,
      localCount: 0,
      loadedCommunityCount: 100,
    })
    expect(ready.needsMoreServer).toBe(false)
    expect(ready.loadingNext).toBe(false)
    expect(ready.skeletonCount).toBe(0)
    expect(ready.isComplete).toBe(true)
    expect(ready.shown).toEqual(['a', 'b', 'c', 'd'])
  })

  it('keeps initial batch lazy and fetches server cursor pages on scroll without dropping items', () => {
    const batch1 = computeMarketInfiniteSlice({
      visibleCount: 24,
      entries: Array.from({ length: 30 }, (_, i) => `item-${i}`),
      totalCount: 100,
      totalIsOpen: false,
      hasMorePages: true,
      needsFullBuffer: false,
      loadingMore: false,
      moreError: null,
      batchSize: 24,
      localCount: 10,
      loadedCommunityCount: 20,
    })
    expect(batch1.needsMoreServer).toBe(false)
    expect(batch1.loadingNext).toBe(false)
    expect(batch1.shown).toHaveLength(24)
    expect(batch1.hasMore).toBe(true)

    const batch2 = computeMarketInfiniteSlice({
      visibleCount: 48,
      entries: Array.from({ length: 30 }, (_, i) => `item-${i}`),
      totalCount: 100,
      totalIsOpen: false,
      hasMorePages: true,
      needsFullBuffer: false,
      loadingMore: false,
      moreError: null,
      batchSize: 24,
      localCount: 10,
      loadedCommunityCount: 20,
    })
    expect(batch2.needsMoreServer).toBe(true)
    expect(batch2.neededCommunity).toBe(38)
    expect(batch2.loadingNext).toBe(true)
    expect(batch2.skeletonCount).toBe(3)
    expect(batch2.shown).toHaveLength(30)
  })

  it('waits for server pages before revealing lower-ranked local items on Most installed (#12928)', () => {
    // 25 entries with metric >= 5 (lowest loaded server count), followed by lower-ranked catalog items.
    const ranked = [
      ...Array.from({ length: 25 }, (_, i) => ({ id: `top-${i}`, metric: 50 - i })),
      { id: 'local-low-1', metric: 2 },
      { id: 'local-low-2', metric: 0 },
    ]
    const readyCount = countRankedReadyEntries(ranked, 5, true)
    expect(readyCount).toBe(25)

    const batch1 = computeMarketInfiniteSlice({
      visibleCount: 24,
      entries: ranked,
      totalCount: 80,
      totalIsOpen: false,
      hasMorePages: true,
      readyCount,
      loadingMore: false,
      moreError: null,
      batchSize: 24,
      localCount: 20,
      loadedCommunityCount: 20,
    })
    expect(batch1.needsMoreServer).toBe(false)
    expect(batch1.shown).toHaveLength(24)

    const batch2 = computeMarketInfiniteSlice({
      visibleCount: 48,
      entries: ranked,
      totalCount: 80,
      totalIsOpen: false,
      hasMorePages: true,
      readyCount,
      loadingMore: false,
      moreError: null,
      batchSize: 24,
      localCount: 20,
      loadedCommunityCount: 20,
    })
    expect(batch2.needsMoreServer).toBe(true)
    expect(batch2.shown).toHaveLength(25)
    expect(batch2.shown.map((item) => item.id)).not.toContain('local-low-1')
  })
})

describe('recently updated sort & server pagination (#10155)', () => {
  it('keeps the order of the choices and maps them to the server sort param', () => {
    expect(CATALOG_SORT_ORDER).toEqual(['popular', 'tips', 'recent', 'az'])
    expect(communitySortFor('popular')).toBeUndefined()
    expect(communitySortFor('recent')).toBe('recent')
    expect(communitySortFor('tips')).toBe('tips')
    expect(communitySortFor('az')).toBeUndefined()
  })

  it('validates stored per-category sort preferences independently', () => {
    expect(parseCatalogSort('recent')).toBe('recent')
    expect(parseCatalogSort('az')).toBe('az')
    expect(parseCatalogSort('popular')).toBe('popular')
    expect(parseCatalogSort('official')).toBe('popular')
    expect(parseCatalogSort(null)).toBe('popular')

    expect(
      parseCategorySortPrefs({
        plugins: 'recent',
        skills: 'az',
        mcp: 'invalid',
        themes: 'recent',
      }),
    ).toEqual({
      plugins: 'recent',
      skills: 'az',
      mcp: 'popular',
      workflow: 'popular',
      templates: 'popular',
      themes: 'recent',
    })
  })

  it('parses timestamps safely and sorts timed items descending with untimed items after by name', () => {
    expect(parseUpdatedTimestamp('2026-12-20T10:00:00.000Z')).toBe(
      Date.parse('2026-12-20T10:00:00.000Z'),
    )
    expect(parseUpdatedTimestamp(1700000000000)).toBe(1700000000000)
    expect(parseUpdatedTimestamp(null)).toBeNull()
    expect(parseUpdatedTimestamp('')).toBeNull()
    expect(parseUpdatedTimestamp('not-a-date')).toBeNull()
    expect(parseUpdatedTimestamp(0)).toBeNull()

    const items = [
      { title: 'Zeta Untimed', updatedAt: null, order: 0 },
      { title: 'Alpha Old', updatedAt: 1000, order: 1 },
      { title: 'Beta New', updatedAt: 3000, order: 2 },
      { title: 'Alpha Untimed', updatedAt: null, order: 3 },
      { title: 'Gamma Tied A', updatedAt: 2000, order: 4 },
      { title: 'Beta Tied B', updatedAt: 2000, order: 5 },
    ]
    expect([...items].sort(compareByRecent).map((item) => item.title)).toEqual([
      'Beta New',
      'Gamma Tied A',
      'Beta Tied B',
      'Alpha Old',
      'Alpha Untimed',
      'Zeta Untimed',
    ])
  })

  it('waits for server pages before surfacing untimed tail or older local entries on page 2', () => {
    // 25 timed server items (t=100..76) + 200 untimed catalog items; server still has page 2.
    const timedServer = Array.from({ length: 25 }, (_, i) => ({
      id: `srv-${i}`,
      updatedAt: 100 - i,
    }))
    const untimedCatalog = Array.from({ length: 200 }, (_, i) => ({
      id: `cat-${i}`,
      updatedAt: null as number | null,
    }))
    const sorted = [...timedServer, ...untimedCatalog]

    // Oldest loaded server timestamp is 76 -> first 25 entries are finalized, untimed tail is not.
    const readyCount = countRecentReadyEntries(sorted, 76, true)
    expect(readyCount).toBe(25)

    // Batch 1 (0..24) is ready immediately without triggering a second server page.
    const batch1 = computeMarketInfiniteSlice({
      visibleCount: 24,
      entries: sorted,
      totalCount: 250,
      totalIsOpen: false,
      hasMorePages: true,
      readyCount,
      loadingMore: false,
      moreError: null,
      batchSize: 24,
      localCount: 200,
      loadedCommunityCount: 25,
    })
    expect(batch1.needsMoreServer).toBe(false)
    expect(batch1.loadingNext).toBe(false)
    expect(batch1.shown).toHaveLength(24)

    // Batch 2 (0..48) must fetch server page 2 rather than leaking untimed catalog items at index 25..47.
    const batch2 = computeMarketInfiniteSlice({
      visibleCount: 48,
      entries: sorted,
      totalCount: 250,
      totalIsOpen: false,
      hasMorePages: true,
      readyCount,
      loadingMore: false,
      moreError: null,
      batchSize: 24,
      localCount: 200,
      loadedCommunityCount: 25,
    })
    expect(batch2.needsMoreServer).toBe(true)
    expect(batch2.neededCommunity).toBe(48)
    expect(batch2.loadingNext).toBe(true)
    expect(batch2.shown).toHaveLength(25)
    expect(batch2.skeletonCount).toBe(3)

    // Mid-load error still surfaces buffered entries alongside Retry so the list isn't blank.
    const batch2Error = computeMarketInfiniteSlice({
      visibleCount: 48,
      entries: sorted,
      totalCount: 250,
      totalIsOpen: false,
      hasMorePages: true,
      readyCount,
      loadingMore: false,
      moreError: 'network down',
      batchSize: 24,
      localCount: 200,
      loadedCommunityCount: 25,
    })
    expect(batch2Error.loadingNext).toBe(false)
    expect(batch2Error.shown).toHaveLength(48)

    // Once server pages finish (or in Local mode where hasMorePages is false), untimed tail becomes ready.
    expect(countRecentReadyEntries(sorted, 76, false)).toBe(sorted.length)
    expect(countRecentReadyEntries(untimedCatalog, null, false)).toBe(untimedCatalog.length)
  })
})

describe('category-scoped search transitions (#9810)', () => {
  it('scopes search to the active category page and leaves Discover/Installed/Published unscoped', () => {
    expect(tabToSearchKind('skills')).toBe('skills')
    expect(tabToSearchKind('plugins')).toBe('plugins')
    expect(tabToSearchKind('mcp')).toBe('mcp')
    expect(tabToSearchKind('workflow')).toBe('workflow')
    expect(tabToSearchKind('templates')).toBe('templates')
    expect(tabToSearchKind('themes')).toBe('themes')
    expect(tabToSearchKind('cards')).toBe('themes')
    expect(tabToSearchKind('all')).toBe('all')
    expect(tabToSearchKind('installed')).toBe('all')
    expect(tabToSearchKind('published')).toBe('all')

    // Starting search on Skills locks initial scope to skills.
    expect(nextSearchKindOnQueryChange('', 'f', null, 'skills')).toBe('skills')
    // Refining keyword keeps skills scope.
    expect(nextSearchKindOnQueryChange('f', 'figma', 'skills', 'skills')).toBe('skills')
    // User switches chip to All, then refines keyword -> stays on All.
    expect(nextSearchKindOnQueryChange('figma', 'figma mcp', 'all', 'skills')).toBe('all')
    // Clearing query resets scope.
    expect(nextSearchKindOnQueryChange('figma mcp', '   ', 'all', 'skills')).toBeNull()
    // Starting search from Discover home uses all.
    expect(nextSearchKindOnQueryChange('', 'git', null, 'all')).toBe('all')
  })

  it('detects when a scoped category has no results but other categories do', () => {
    expect(
      shouldShowOtherCategoryFallback({
        effectiveKind: 'skills',
        pending: false,
        scopedCount: 0,
        scopedInstalledCount: 0,
        allCount: 3,
        allInstalledCount: 0,
        scopedHasMorePages: false,
      }),
    ).toBe(true)

    expect(
      shouldShowOtherCategoryFallback({
        effectiveKind: 'themes',
        pending: false,
        scopedCount: 0,
        scopedInstalledCount: 0,
        allCount: 0,
        allInstalledCount: 2,
        scopedHasMorePages: false,
      }),
    ).toBe(true)

    // Do not show fallback while pending, when scoped results exist, on All, or when nothing matched anywhere.
    expect(
      shouldShowOtherCategoryFallback({
        effectiveKind: 'skills',
        pending: true,
        scopedCount: 0,
        scopedInstalledCount: 0,
        allCount: 3,
        allInstalledCount: 0,
        scopedHasMorePages: false,
      }),
    ).toBe(false)
    expect(
      shouldShowOtherCategoryFallback({
        effectiveKind: 'skills',
        pending: false,
        scopedCount: 1,
        scopedInstalledCount: 0,
        allCount: 3,
        allInstalledCount: 0,
        scopedHasMorePages: false,
      }),
    ).toBe(false)
    expect(
      shouldShowOtherCategoryFallback({
        effectiveKind: 'all',
        pending: false,
        scopedCount: 0,
        scopedInstalledCount: 0,
        allCount: 0,
        allInstalledCount: 0,
        scopedHasMorePages: false,
      }),
    ).toBe(false)
  })
})

describe('header Add button & SmartAdd pre-selection (#9814)', () => {
  it('maps categories and Installed subtabs to matching default source tabs', () => {
    expect(SMART_ADD_KINDS).toEqual([
      'auto',
      'plugins',
      'skills',
      'mcp',
      'workflow',
      'bot-template',
      'role',
      'cards',
      'themes',
      'avatars',
    ])
    expect(defaultSmartAddTab('auto')).toBe('github')
    expect(defaultSmartAddTab('plugins')).toBe('github')
    expect(defaultSmartAddTab('skills')).toBe('github')
    expect(defaultSmartAddTab('workflow')).toBe('github')
    expect(defaultSmartAddTab('mcp')).toBe('mcp')
    expect(defaultSmartAddTab('themes')).toBe('local')
    expect(defaultSmartAddTab('avatars')).toBe('local')

    expect(smartAddKindForInstalledSubtab('plugins')).toBe('plugins')
    expect(smartAddKindForInstalledSubtab('mcp')).toBe('mcp')
    expect(smartAddKindForInstalledSubtab('skills')).toBe('skills')
    expect(smartAddKindForInstalledSubtab('workflows')).toBe('workflow')
    expect(smartAddKindForInstalledSubtab('themes')).toBe('themes')
    expect(smartAddKindForInstalledSubtab('avatars')).toBe('avatars')
    expect(smartAddKindForInstalledSubtab('builtin')).toBe('auto')
  })

  it('prefers matching valid inspected items when a category is pre-selected', () => {
    const inspected = [
      { key: 'p1', kind: 'agent-plugin', valid: true },
      { key: 's1', kind: 'skill', valid: true },
      { key: 's2', kind: 'skill', valid: true },
      { key: 't1', kind: 'theme', valid: false },
    ] as const
    // GitHub scan (selectAllByDefault = false): pre-selects matching skills when skills is chosen.
    expect(preferredInspectKeys(inspected, 'skills', false)).toEqual(['s1', 's2'])
    expect(preferredInspectKeys(inspected, 'plugins', false)).toEqual(['p1'])
    // When pre-selected category has no valid match, falls back to first valid item (GitHub) or all valid (local).
    expect(preferredInspectKeys(inspected, 'themes', false)).toEqual(['p1'])
    expect(preferredInspectKeys(inspected, 'themes', true)).toEqual(['p1', 's1', 's2'])
    // Auto keeps original behavior.
    expect(preferredInspectKeys(inspected, 'auto', false)).toEqual(['p1'])
    expect(preferredInspectKeys(inspected, 'auto', true)).toEqual(['p1', 's1', 's2'])
  })
})
