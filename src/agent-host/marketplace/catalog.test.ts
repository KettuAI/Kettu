import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  catalogFile,
  catalogSections,
  LISTINGS,
  MarketCatalogService,
  parseCatalogFile,
  SECTIONS,
  type CatalogFile,
} from './catalog'

const KLING_GLOBAL_ID = 'io.github.klingai-dev/kling-ai'
const KLING_CN_ID = 'io.github.klingai-dev/kling-ai-cn'
const GITHUB_ID = 'io.github.github/github-mcp-server'

function registryEntry(name: string, title: string, url: string) {
  return {
    server: {
      name,
      title,
      description: `Official ${title} MCP server.`,
      version: '1.0.2',
      websiteUrl: `${new URL(url).origin}/app/mcp/guide`,
      remotes: [{ type: 'streamable-http', url }],
    },
    _meta: {
      'io.modelcontextprotocol.registry/official': {
        status: 'active',
        updatedAt: '2026-11-22T10:07:44.526923Z',
      },
    },
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  const payload = JSON.stringify(body)
  return new Response(payload, {
    status,
    headers: {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(payload)),
    },
  })
}

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-catalog-test-'))
  tempDirs.push(dir)
  return dir
}

async function seedCatalog(dir: string, file: CatalogFile): Promise<string> {
  const filePath = path.join(dir, 'state', 'market-catalog.json')
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(filePath, JSON.stringify(file), 'utf8')
  return filePath
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Marketplace curated catalog', () => {
  it('registers official Kling AI Global and China entries in LISTINGS and SECTIONS', () => {
    expect(LISTINGS[KLING_GLOBAL_ID]).toEqual({
      official: true,
      brand: 'kling',
      title: 'Kling AI',
      keywords: ['可灵', 'keling'],
    })
    expect(LISTINGS[KLING_CN_ID]).toEqual({
      official: true,
      brand: 'kling',
      title: 'Kling AI (China)',
      keywords: ['可灵', 'keling', 'china', 'cn'],
    })

    const featured = SECTIONS.find((section) => section.id === 'featured')
    const design = SECTIONS.find((section) => section.id === 'design')
    expect(featured?.ids).toContain(KLING_GLOBAL_ID)
    expect(design?.ids).toContain(KLING_GLOBAL_ID)
    expect(design?.ids).toContain(KLING_CN_ID)
  })

  it('parses Kling AI Global and China registry entries as browser OAuth Streamable HTTP servers', () => {
    const sections = catalogSections({
      [KLING_GLOBAL_ID]: registryEntry(
        KLING_GLOBAL_ID,
        'Kling AI Global Plugin',
        'https://kling.ai/mcp/plugin',
      ),
      [KLING_CN_ID]: registryEntry(
        KLING_CN_ID,
        '可灵 AI 中国区 · Kling AI China Plugin',
        'https://klingai.com/mcp/plugin',
      ),
    })

    const design = sections.find((section) => section.id === 'design')
    expect(design?.items).toEqual([
      expect.objectContaining({
        id: KLING_GLOBAL_ID,
        title: 'Kling AI Global Plugin',
        publisher: 'klingai-dev',
        official: true,
        brand: 'kling',
        keywords: ['可灵', 'keling'],
        spec: {
          type: 'http',
          transport: 'streamable-http',
          url: 'https://kling.ai/mcp/plugin',
          headers: [],
          oauth: { flow: 'browser' },
        },
      }),
      expect.objectContaining({
        id: KLING_CN_ID,
        title: '可灵 AI 中国区 · Kling AI China Plugin',
        publisher: 'klingai-dev',
        official: true,
        brand: 'kling',
        keywords: ['可灵', 'keling', 'china', 'cn'],
        spec: {
          type: 'http',
          transport: 'streamable-http',
          url: 'https://klingai.com/mcp/plugin',
          headers: [],
          oauth: { flow: 'browser' },
        },
      }),
    ])
  })

  it('parses legacy catalog files without ids and preserves valid ids arrays', () => {
    expect(parseCatalogFile({ version: 1, fetchedAt: 1000, entries: {} })).toEqual({
      version: 1,
      fetchedAt: 1000,
      entries: {},
    })
    expect(
      parseCatalogFile({ version: 1, fetchedAt: 1000, entries: {}, ids: [KLING_GLOBAL_ID] }),
    ).toEqual({
      version: 1,
      fetchedAt: 1000,
      entries: {},
      ids: [KLING_GLOBAL_ID],
    })
    expect(parseCatalogFile({ version: 1, fetchedAt: 1000, entries: {}, ids: [123] })).toEqual({
      version: 1,
      fetchedAt: 1000,
      entries: {},
    })
  })

  it('marks a fresh cache stale when newly added curated section ids are missing, then persists fetched ids', async () => {
    const dir = await makeTempDir()
    const now = 1_700_000_000_000
    const filePath = await seedCatalog(dir, {
      version: 1,
      fetchedAt: now - 60_000,
      entries: {
        [GITHUB_ID]: registryEntry(GITHUB_ID, 'GitHub', 'https://api.githubcopilot.com/mcp'),
      },
    })

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith(`/servers/${encodeURIComponent(KLING_GLOBAL_ID)}/versions/latest`)) {
        return jsonResponse(
          registryEntry(KLING_GLOBAL_ID, 'Kling AI Global Plugin', 'https://kling.ai/mcp/plugin'),
        )
      }
      if (url.endsWith(`/servers/${encodeURIComponent(KLING_CN_ID)}/versions/latest`)) {
        return jsonResponse(
          registryEntry(
            KLING_CN_ID,
            '可灵 AI 中国区 · Kling AI China Plugin',
            'https://klingai.com/mcp/plugin',
          ),
        )
      }
      if (url.endsWith(`/servers/${encodeURIComponent(GITHUB_ID)}/versions/latest`)) {
        return jsonResponse(registryEntry(GITHUB_ID, 'GitHub', 'https://api.githubcopilot.com/mcp'))
      }
      return new Response(null, { status: 404 })
    })

    const service = new MarketCatalogService({
      file: catalogFile(dir, () => {}),
      log: () => {},
      fetch: fetchMock as typeof fetch,
      now: () => now,
    })

    const cached = await service.catalog(false, true)
    expect(cached.stale).toBe(true)
    expect(fetchMock).not.toHaveBeenCalled()

    const refreshed = await service.catalog(false, false)
    const design = refreshed.sections.find((section) => section.id === 'design')
    expect(design?.items.map((item) => item.id)).toEqual([KLING_GLOBAL_ID, KLING_CN_ID])
    await service.flush()

    const persisted = JSON.parse(await readFile(filePath, 'utf8')) as CatalogFile
    const allCuratedIds = [...new Set(SECTIONS.flatMap((section) => section.ids))]
    expect(persisted.ids).toEqual(allCuratedIds)

    // Subsequent reads stay fresh without refetching even though other curated entries returned 404.
    fetchMock.mockClear()
    const reloaded = new MarketCatalogService({
      file: catalogFile(dir, () => {}),
      log: () => {},
      fetch: fetchMock as typeof fetch,
      now: () => now + 60_000,
    })
    const freshCached = await reloaded.catalog(false, true)
    expect(freshCached.stale).toBe(false)
    await reloaded.catalog(false, false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('matches curated aliases on search, skips remote registry calls under 3 chars, and fetches uncached curated matches on demand', async () => {
    const dir = await makeTempDir()
    const now = 1_700_000_000_000
    await seedCatalog(dir, {
      version: 1,
      fetchedAt: now - 60_000,
      entries: {
        [GITHUB_ID]: registryEntry(GITHUB_ID, 'GitHub', 'https://api.githubcopilot.com/mcp'),
      },
    })

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.includes('/servers?')) {
        return jsonResponse({ servers: [], metadata: { count: 0 } })
      }
      if (url.endsWith(`/servers/${encodeURIComponent(KLING_GLOBAL_ID)}/versions/latest`)) {
        return jsonResponse(
          registryEntry(KLING_GLOBAL_ID, 'Kling AI Global Plugin', 'https://kling.ai/mcp/plugin'),
        )
      }
      if (url.endsWith(`/servers/${encodeURIComponent(KLING_CN_ID)}/versions/latest`)) {
        return jsonResponse(
          registryEntry(
            KLING_CN_ID,
            '可灵 AI 中国区 · Kling AI China Plugin',
            'https://klingai.com/mcp/plugin',
          ),
        )
      }
      return new Response(null, { status: 404 })
    })

    const service = new MarketCatalogService({
      file: catalogFile(dir, () => {}),
      log: () => {},
      fetch: fetchMock as typeof fetch,
      now: () => now,
    })

    // 2-character CJK query skips the Official MCP Registry search endpoint (which returns 422 < 3 chars)
    // and still returns both Kling AI servers via on-demand curated entry lookup.
    const zh = await service.search('可灵')
    expect(zh.error).toBeNull()
    expect(zh.items.map((item) => item.id)).toEqual([KLING_GLOBAL_ID, KLING_CN_ID])
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/servers?'))).toBe(false)

    // Romanization alias returns both curated Kling AI servers even when the remote registry returns none.
    fetchMock.mockClear()
    const pinyin = await service.search('keling')
    expect(pinyin.error).toBeNull()
    expect(pinyin.items.map((item) => item.id)).toEqual([KLING_GLOBAL_ID, KLING_CN_ID])
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/servers?'))).toBe(true)

    // On-demand search lookup must not prevent catalog() from recognizing the legacy cache as stale.
    const stillStale = await service.catalog(false, true)
    expect(stillStale.stale).toBe(true)
  })
})
