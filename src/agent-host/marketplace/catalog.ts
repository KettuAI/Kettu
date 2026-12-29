// The Marketplace's catalog: the servers the app's own lists name, read from the official MCP
// Registry and kept for a day in the host's state, and the registry's search as the user types.
// When the registry cannot be reached, the catalog comes from what was kept, with the reason.

import path from 'node:path'
import {
  EXA_MCP_ID,
  EXA_OAUTH_MCP_URL,
  FIGMA_LOCAL_MCP_URL,
  FIGMA_MCP_ID,
  MARKET_KEPT_MS,
  type CatalogSection,
  type CatalogServer,
  type MarketCatalog,
  type MarketSearch,
  type MarketServer,
} from '@shared/marketplace'
import { hostFetch } from '../network'
import { isPublicHost } from '../plugin-runtime/network'
import { JsonFile, type LogFn } from '../storage'
import { LocalizedError, logText } from '../localized-error'
import { catalogServer, REGISTRY_URL, type Listing } from './registry'

const SEARCH_MS = 5 * 60_000
const SEARCHES = 50
const SEARCH_LIMIT = 30
// The official MCP Registry rejects search queries shorter than 3 characters with HTTP 422.
const REGISTRY_SEARCH_MIN = 3
const TIMEOUT_MS = 15_000
const ENTRY_BYTES = 1024 * 1024
const SEARCH_BYTES = 4 * 1024 * 1024
const PARALLEL = 6

const BEARER = { Authorization: 'Bearer ' }

/** The servers the app's own lists name, with what they add to the registry's entries. */
export const LISTINGS: Readonly<Record<string, Listing>> = {
  'io.github.github/github-mcp-server': { official: true, brand: 'github' },
  'io.github.microsoft/playwright-mcp': {
    official: true,
    brand: 'playwright',
    title: 'Playwright',
  },
  'io.github.upstash/context7': { official: true, prefixes: BEARER },
  'com.notion/mcp': { official: true, brand: 'notion', title: 'Notion' },
  'app.linear/linear': { official: true, brand: 'linear' },
  'io.github.getsentry/sentry-mcp': { official: true, brand: 'sentry' },
  'com.stripe/mcp': { official: true, brand: 'stripe', title: 'Stripe' },
  'com.supabase/mcp': { official: true, brand: 'supabase' },
  'com.cloudflare.mcp/mcp': { official: true, brand: 'cloudflare', title: 'Cloudflare Docs' },
  'com.atlassian/atlassian-mcp-server': { official: true, brand: 'jira' },
  [FIGMA_MCP_ID]: {
    official: true,
    brand: 'figma',
    description:
      'Connects to Figma Desktop local MCP server (enable Dev Mode and turn on the desktop MCP server in Figma Desktop).',
    spec: {
      type: 'http',
      transport: 'streamable-http',
      url: FIGMA_LOCAL_MCP_URL,
      headers: [],
    },
  },
  'com.vercel/vercel-mcp': { official: true, brand: 'vercel', title: 'Vercel' },
  'io.github.ChromeDevTools/chrome-devtools-mcp': { official: true, brand: 'chrome' },
  'com.gitlab/mcp': { official: true, brand: 'gitlab', title: 'GitLab' },
  'io.github.timescale/pg-aiguide': { brand: 'postgresql', title: 'Postgres AI Guide' },
  'com.neon/mcp': { official: true, title: 'Neon', prefixes: BEARER },
  'io.prisma/mcp': { official: true, brand: 'prisma', prefixes: BEARER },
  'io.github.ClickHouse/mcp-clickhouse': { official: true, brand: 'clickhouse' },
  'com.posthog/mcp': { official: true, brand: 'posthog' },
  'com.airtable/mcp': { official: true, brand: 'airtable', title: 'Airtable' },
  'com.zapier/mcp': { official: true },
  'net.todoist/mcp': { official: true, brand: 'todoist' },
  'com.canva.mcp/mcp': { official: true },
  'io.github.miroapp/mcp-server': { official: true, brand: 'miro' },
  'com.webflow/mcp': { official: true, brand: 'webflow', title: 'Webflow' },
  'io.github.klingai-dev/kling-ai': {
    official: true,
    brand: 'kling',
    title: 'Kling AI',
    keywords: ['可灵', 'keling'],
  },
  'io.github.klingai-dev/kling-ai-cn': {
    official: true,
    brand: 'kling',
    title: 'Kling AI (China)',
    keywords: ['可灵', 'keling', 'china', 'cn'],
  },
  'com.microsoft/microsoft-learn-mcp': { official: true },
  'dev.svelte/mcp': { official: true },
  'com.postman/postman-mcp-server': { official: true, signsIn: true },
  'com.circleci/mcp': { official: true, signsIn: true },
  'io.github.buildkite/buildkite-mcp-server': { official: true, title: 'Buildkite' },
  'io.github.SonarSource/sonarqube-mcp-server': { official: true },
  'io.snyk/mcp': { official: true, title: 'Snyk' },
  'co.huggingface/hf-mcp-server': { official: true },
  'com.clerk/mcp': { official: true },
  'com.resend/mcp': { official: true },
  'com.paypal.mcp/mcp': { official: true, title: 'PayPal', signsIn: true },
  'com.microsoft/azure': { official: true },
  'io.github.hashicorp/terraform-mcp-server': { official: true },
  'io.github.grafana/mcp-grafana': { official: true, signsIn: true },
  'io.github.TencentCloudBase/cloudbase-mcp': {
    official: true,
    keywords: ['云开发', '腾讯云', 'tencent cloud'],
  },
  'io.github.mongodb-js/mongodb-mcp-server': { official: true, brand: 'mongodb', title: 'MongoDB' },
  'com.planetscale/mcp': { official: true },
  'io.github.motherduckdb/motherduck': { official: true },
  'com.amplitude/mcp-server': { official: true },
  'io.github.firebase/firebase-mcp': { official: true, brand: 'firebase', title: 'Firebase' },
  [EXA_MCP_ID]: {
    official: true,
    spec: {
      type: 'http',
      transport: 'streamable-http',
      url: EXA_OAUTH_MCP_URL,
      headers: [],
      oauth: { flow: 'browser' },
    },
  },
  'io.github.firecrawl/firecrawl-mcp-server': { official: true, prefixes: BEARER },
  'com.apify/apify-mcp-server': { official: true, signsIn: true },
  'io.github.brave/brave-search-mcp-server': { official: true, title: 'Brave Search' },
  'io.github.tavily-ai/tavily-mcp': { official: true, title: 'Tavily' },
  'ai.perplexity/mcp-server': {
    official: true,
    env: [
      {
        name: 'PERPLEXITY_API_KEY',
        input: true,
        secret: true,
        required: true,
        title: 'Perplexity API Platform key',
        description: 'https://console.perplexity.ai',
      },
    ],
  },
  'com.monday/monday.com': { official: true, title: 'monday.com', signsIn: true },
  'io.github.yuque/yuque-mcp': { official: true, title: 'Yuque', keywords: ['语雀'] },
  'io.sanity.www/mcp': { official: true },
  'com.wix/mcp': { official: true, title: 'Wix' },
  'io.github.mapbox/mcp-server': { official: true, title: 'Mapbox' },
}

/**
 * Whether `server` is a curated registry entry whose spec Kettu explicitly routes to a fixed local
 * HTTP endpoint (such as Figma Desktop's local MCP server). Only exact id/URL matches are trusted
 * so untrusted registry entries still stay restricted to public HTTPS addresses.
 */
export function isCuratedLocalServer(
  server: Pick<MarketServer, 'id' | 'source' | 'spec'>,
): boolean {
  if (server.source !== 'registry' || server.spec.type !== 'http') return false
  const listing = Object.hasOwn(LISTINGS, server.id) ? LISTINGS[server.id] : undefined
  if (listing?.spec?.type !== 'http' || listing.spec.url !== server.spec.url) return false
  const parsed = URL.parse(listing.spec.url)
  return parsed !== null && (parsed.protocol === 'http:' || !isPublicHost(parsed.hostname))
}

/** The catalog's sections, by the ids the app's copy titles them with, each in its order. */
export const SECTIONS: readonly { id: string; ids: readonly string[] }[] = [
  {
    id: 'featured',
    ids: [
      'io.github.github/github-mcp-server',
      'com.notion/mcp',
      'app.linear/linear',
      'com.figma.mcp/mcp',
      'io.github.microsoft/playwright-mcp',
      'io.github.upstash/context7',
      'io.github.getsentry/sentry-mcp',
      'com.stripe/mcp',
      'io.github.klingai-dev/kling-ai',
    ],
  },
  {
    id: 'development',
    ids: [
      'io.github.github/github-mcp-server',
      'io.github.microsoft/playwright-mcp',
      'io.github.upstash/context7',
      'io.github.getsentry/sentry-mcp',
      'io.github.ChromeDevTools/chrome-devtools-mcp',
      'com.gitlab/mcp',
      'com.microsoft/microsoft-learn-mcp',
      'dev.svelte/mcp',
      'com.postman/postman-mcp-server',
      'com.circleci/mcp',
      'io.github.buildkite/buildkite-mcp-server',
      'io.github.SonarSource/sonarqube-mcp-server',
      'io.snyk/mcp',
      'co.huggingface/hf-mcp-server',
      'com.clerk/mcp',
      'com.resend/mcp',
      'com.stripe/mcp',
      'com.paypal.mcp/mcp',
    ],
  },
  {
    id: 'cloud',
    ids: [
      'com.vercel/vercel-mcp',
      'com.cloudflare.mcp/mcp',
      'com.microsoft/azure',
      'io.github.hashicorp/terraform-mcp-server',
      'io.github.grafana/mcp-grafana',
      'io.github.TencentCloudBase/cloudbase-mcp',
    ],
  },
  {
    id: 'data',
    ids: [
      'com.supabase/mcp',
      'com.neon/mcp',
      'io.github.timescale/pg-aiguide',
      'io.prisma/mcp',
      'io.github.ClickHouse/mcp-clickhouse',
      'com.posthog/mcp',
      'io.github.mongodb-js/mongodb-mcp-server',
      'com.planetscale/mcp',
      'io.github.motherduckdb/motherduck',
      'io.github.firebase/firebase-mcp',
      'com.amplitude/mcp-server',
    ],
  },
  {
    id: 'search',
    ids: [
      'ai.exa/exa',
      'io.github.firecrawl/firecrawl-mcp-server',
      'com.apify/apify-mcp-server',
      'io.github.brave/brave-search-mcp-server',
      'io.github.tavily-ai/tavily-mcp',
      'ai.perplexity/mcp-server',
    ],
  },
  {
    id: 'productivity',
    ids: [
      'com.notion/mcp',
      'app.linear/linear',
      'com.atlassian/atlassian-mcp-server',
      'com.airtable/mcp',
      'net.todoist/mcp',
      'com.zapier/mcp',
      'com.monday/monday.com',
      'io.github.yuque/yuque-mcp',
    ],
  },
  {
    id: 'design',
    ids: [
      'com.figma.mcp/mcp',
      'com.canva.mcp/mcp',
      'io.github.miroapp/mcp-server',
      'com.webflow/mcp',
      'io.github.klingai-dev/kling-ai',
      'io.github.klingai-dev/kling-ai-cn',
      'io.sanity.www/mcp',
      'com.wix/mcp',
      'io.github.mapbox/mcp-server',
    ],
  },
]

/** What the registry answered for each listed server, kept as it came. */
export interface CatalogFile {
  version: 1
  fetchedAt: number | null
  entries: Record<string, unknown>
  /** Unique curated section ids present when `entries` was fetched. */
  ids?: string[]
}

export function parseCatalogFile(data: Record<string, unknown>): CatalogFile | string {
  const { fetchedAt, entries, ids } = data
  if (fetchedAt !== null && (typeof fetchedAt !== 'number' || !Number.isFinite(fetchedAt))) {
    return 'fetchedAt is not a time'
  }
  if (typeof entries !== 'object' || entries === null || Array.isArray(entries)) {
    return 'entries is not an object'
  }
  const parsedIds =
    Array.isArray(ids) && ids.every((id): id is string => typeof id === 'string') ? ids : undefined
  return {
    version: 1,
    fetchedAt,
    entries: entries as Record<string, unknown>,
    ...(parsedIds ? { ids: parsedIds } : {}),
  }
}

export function catalogFile(userDataPath: string, log: LogFn): JsonFile<CatalogFile> {
  return new JsonFile<CatalogFile>({
    file: path.join(userDataPath, 'state', 'market-catalog.json'),
    version: 1,
    migrations: {},
    parse: parseCatalogFile,
    empty: () => ({ version: 1, fetchedAt: null, entries: {} }),
    log,
  })
}

/** A read the registry did not answer, as the catalog explains it. */
class RegistryError extends LocalizedError {}

/** The body of a response, as JSON, read only up to `limit` bytes. */
async function cappedJson(response: Response, limit: number): Promise<unknown> {
  const length = Number(response.headers.get('content-length'))
  if (length > limit || !response.body) {
    void response.body?.cancel()
    throw new RegistryError({ key: 'marketCatalog.tooLarge', params: { bytes: limit } })
  }
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      void reader.cancel()
      throw new RegistryError({ key: 'marketCatalog.tooLarge', params: { bytes: limit } })
    }
    chunks.push(value)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new RegistryError({ key: 'marketCatalog.notJson' })
  }
}

function curatedIds(): string[] {
  return [...new Set(SECTIONS.flatMap((section) => section.ids))]
}

/** Whether the current curated sections contain server ids missing from the cached snapshot. */
function hasMissingCuratedIds(kept: CatalogFile): boolean {
  const known = kept.ids ? new Set(kept.ids) : null
  return curatedIds().some((id) => (known ? !known.has(id) : !Object.hasOwn(kept.entries, id)))
}

function matchesAny(parts: readonly (string | undefined)[], key: string): boolean {
  return parts.some((part) => part !== undefined && part.toLowerCase().includes(key))
}

function matchesCuratedServer(server: CatalogServer, key: string): boolean {
  return matchesAny(
    [server.id, server.title, server.publisher, server.description, ...(server.keywords ?? [])],
    key,
  )
}

function matchesCuratedMetadata(id: string, listing: Listing, key: string): boolean {
  return matchesAny([id, listing.title, listing.description, ...(listing.keywords ?? [])], key)
}

/** Builds the sections from the entries the registry gave for the listed names. */
export function catalogSections(entries: Record<string, unknown>): CatalogSection[] {
  const read = new Map<string, CatalogServer | null>()
  const server = (id: string): CatalogServer | null => {
    if (!read.has(id)) {
      const entry = Object.hasOwn(entries, id) ? entries[id] : undefined
      const parsed = catalogServer(entry, LISTINGS[id])
      read.set(id, parsed?.id === id ? parsed : null)
    }
    return read.get(id) ?? null
  }
  return SECTIONS.map((section) => ({
    id: section.id,
    items: section.ids.flatMap((id) => server(id) ?? []),
  }))
}

export interface CatalogOptions {
  file: JsonFile<CatalogFile>
  log: LogFn
  fetch?: typeof fetch
  now?: () => number
}

export class MarketCatalogService {
  private kept: CatalogFile | null = null
  private loading: Promise<CatalogFile> | null = null
  private reading: Promise<MarketCatalog> | null = null
  private readonly searches = new Map<string, { at: number; result: MarketSearch }>()
  private readonly fetch: typeof fetch
  private readonly now: () => number

  constructor(private readonly options: CatalogOptions) {
    this.fetch = options.fetch ?? hostFetch
    this.now = options.now ?? Date.now
  }

  /**
   * The catalog, from the day's copy unless `refresh` asks the registry again; `cached` takes any
   * copy there is, however old, and says whether it is.
   */
  async catalog(refresh = false, cached = false): Promise<MarketCatalog> {
    const kept = await this.load()
    const old =
      kept.fetchedAt === null ||
      this.now() - kept.fetchedAt >= MARKET_KEPT_MS.catalog ||
      hasMissingCuratedIds(kept)
    if (!refresh && kept.fetchedAt !== null && (!old || cached)) {
      const sections = catalogSections(kept.entries)
      return { sections, fetchedAt: kept.fetchedAt, error: null, ...(cached && { stale: old }) }
    }
    this.reading ??= this.read().finally(() => (this.reading = null))
    return this.reading
  }

  /**
   * The registry's runnable servers whose name has `query` in it, after the listed servers the
   * day's copy has that match it by name, title, description, or aliases, which the registry's
   * alphabetical page of results may not reach.
   */
  async search(query: string): Promise<MarketSearch> {
    const trimmed = query.trim()
    const key = trimmed.toLowerCase()
    if (!key) return { query, items: [], error: null }
    const hit = this.searches.get(key)
    if (hit && this.now() - hit.at < SEARCH_MS) return hit.result
    const kept = await this.load()
    const listed: CatalogServer[] = []
    const missing: string[] = []
    for (const id of Object.keys(LISTINGS)) {
      const listing = LISTINGS[id]!
      if (Object.hasOwn(kept.entries, id)) {
        const server = catalogServer(kept.entries[id], listing)
        if (server && matchesCuratedServer(server, key)) listed.push(server)
      } else if (matchesCuratedMetadata(id, listing, key)) {
        missing.push(id)
      }
    }
    let missingFailed = false
    if (missing.length > 0) {
      const fetched = await Promise.all(
        missing.map(async (id) => {
          try {
            const entry = await this.get(
              `${REGISTRY_URL}/servers/${encodeURIComponent(id)}/versions/latest`,
              ENTRY_BYTES,
            )
            if (entry === null) return null
            const server = catalogServer(entry, LISTINGS[id])
            return server?.id === id ? server : null
          } catch {
            missingFailed = true
            return null
          }
        }),
      )
      for (const server of fetched) {
        if (server) listed.push(server)
      }
    }
    let found: CatalogServer[] = []
    if (trimmed.length >= REGISTRY_SEARCH_MIN) {
      try {
        const params = new URLSearchParams({
          search: trimmed,
          version: 'latest',
          limit: String(SEARCH_LIMIT),
        })
        const answer = await this.get(`${REGISTRY_URL}/servers?${params}`, SEARCH_BYTES)
        const servers = isRecord(answer) && Array.isArray(answer.servers) ? answer.servers : []
        found = servers.flatMap((entry: unknown) => {
          const id = isRecord(entry) && isRecord(entry.server) ? entry.server.name : undefined
          const listing =
            typeof id === 'string' && Object.hasOwn(LISTINGS, id) ? LISTINGS[id] : undefined
          return catalogServer(entry, listing) ?? []
        })
      } catch (error) {
        return { query, items: listed, error: (error as Error).message }
      }
    }
    const shown = new Set(listed.map((server) => server.id))
    const rest = found.filter((server) => !shown.has(server.id))
    // A listed server the day's copy lacks still comes before the others.
    rest.sort(
      (a, b) => Number(Object.hasOwn(LISTINGS, b.id)) - Number(Object.hasOwn(LISTINGS, a.id)),
    )
    const result: MarketSearch = { query, items: [...listed, ...rest], error: null }
    if (!missingFailed) {
      this.searches.delete(key)
      this.searches.set(key, { at: this.now(), result })
      if (this.searches.size > SEARCHES) this.searches.delete(this.searches.keys().next().value!)
    }
    return result
  }

  flush(): Promise<void> {
    return this.options.file.flush()
  }

  private load(): Promise<CatalogFile> {
    if (this.kept) return Promise.resolve(this.kept)
    this.loading ??= this.options.file.load().then(
      (file) => (this.kept = file),
      (error: unknown) => {
        this.options.log(
          'warn',
          `Could not read the Marketplace catalog: ${(error as Error).message}`,
        )
        return (this.kept = { version: 1, fetchedAt: null, entries: {} })
      },
    )
    return this.loading
  }

  /**
   * Asks the registry for each listed server. A name it no longer has is left out; any other
   * failure keeps the copy from before for the servers it hit, and the file is not rewritten.
   */
  private async read(): Promise<MarketCatalog> {
    const kept = await this.load()
    const ids = curatedIds()
    const entries: Record<string, unknown> = {}
    const failures: unknown[] = []
    let next = 0
    const worker = async (): Promise<void> => {
      while (next < ids.length) {
        const id = ids[next++]!
        try {
          const entry = await this.get(
            `${REGISTRY_URL}/servers/${encodeURIComponent(id)}/versions/latest`,
            ENTRY_BYTES,
          )
          if (entry !== null) entries[id] = entry
        } catch (failure) {
          failures.push(failure)
          if (Object.hasOwn(kept.entries, id)) entries[id] = kept.entries[id]
        }
      }
    }
    await Promise.all(Array.from({ length: PARALLEL }, worker))
    if (failures.length > 0) {
      const error = (failures[0] as Error).message
      this.options.log('warn', `The Marketplace catalog is from before: ${logText(failures[0])}`)
      return { sections: catalogSections(entries), fetchedAt: kept.fetchedAt, error }
    }
    const fetchedAt = this.now()
    this.kept = { version: 1, fetchedAt, entries, ids }
    this.searches.clear()
    this.options.file.save(this.kept)
    return { sections: catalogSections(entries), fetchedAt, error: null }
  }

  /** A GET of the registry's JSON; null when it has no such server. */
  private async get(url: string, limit: number): Promise<unknown> {
    const signal = AbortSignal.timeout(TIMEOUT_MS)
    let response: Response
    try {
      response = await this.fetch(url, { signal, headers: { accept: 'application/json' } })
    } catch (error) {
      if (signal.aborted) {
        throw new RegistryError({
          key: 'marketCatalog.timeout',
          params: { seconds: TIMEOUT_MS / 1000 },
        })
      }
      throw new RegistryError({
        key: 'marketCatalog.unreachable',
        params: { reason: (error as Error).message },
      })
    }
    if (response.status === 404) {
      void response.body?.cancel()
      return null
    }
    if (!response.ok) {
      void response.body?.cancel()
      throw new RegistryError({
        key: 'marketCatalog.status',
        params: { status: response.status },
      })
    }
    try {
      return await cappedJson(response, limit)
    } catch (error) {
      if (error instanceof RegistryError) throw error
      if (signal.aborted) {
        throw new RegistryError({
          key: 'marketCatalog.timeout',
          params: { seconds: TIMEOUT_MS / 1000 },
        })
      }
      throw new RegistryError({
        key: 'marketCatalog.unreadable',
        params: { reason: (error as Error).message },
      })
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
