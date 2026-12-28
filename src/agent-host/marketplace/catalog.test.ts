import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  EXA_KEYLESS_MCP_URL,
  EXA_MCP_ID,
  EXA_OAUTH_MCP_URL,
  FIGMA_LOCAL_MCP_URL,
  FIGMA_MCP_ID,
} from '@shared/marketplace'
import {
  catalogFile,
  catalogSections,
  isCuratedLocalServer,
  LISTINGS,
  MarketCatalogService,
  parseCatalogFile,
  SECTIONS,
  type CatalogFile,
} from './catalog'
import { catalogServer, REGISTRY_URL } from './registry'

const KLING_GLOBAL_ID = 'io.github.klingai-dev/kling-ai'
const KLING_CN_ID = 'io.github.klingai-dev/kling-ai-cn'
const GITHUB_ID = 'io.github.github/github-mcp-server'

const { KETTU_CHECK_REGISTRY } = process.env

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

  it('lists each server once under the use it has, with only servers it knows', () => {
    const uses = SECTIONS.filter((section) => section.id !== 'featured').flatMap((s) => s.ids)
    expect(new Set(uses).size).toBe(uses.length)
    expect([...uses].sort()).toEqual(Object.keys(LISTINGS).sort())
    const featured = SECTIONS.find((section) => section.id === 'featured')!.ids
    expect(featured.filter((id) => !uses.includes(id))).toEqual([])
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

  it('pins Exa MCP to the ?login OAuth entrypoint while keeping public HTTPS guards enforced (#13481)', () => {
    const sections = catalogSections({
      [EXA_MCP_ID]: registryEntry(EXA_MCP_ID, 'Exa Search', EXA_KEYLESS_MCP_URL),
    })

    const search = sections.find((section) => section.id === 'search')
    expect(search?.items).toEqual([
      expect.objectContaining({
        id: EXA_MCP_ID,
        title: 'Exa Search',
        official: true,
        spec: {
          type: 'http',
          transport: 'streamable-http',
          url: EXA_OAUTH_MCP_URL,
          headers: [],
          oauth: { flow: 'browser' },
        },
      }),
    ])

    // Public HTTPS spec overrides like Exa must not bypass local-fetch SSRF guards;
    // curated loopback overrides like Figma remain allowed.
    expect(
      isCuratedLocalServer({
        id: EXA_MCP_ID,
        source: 'registry',
        spec: {
          type: 'http',
          transport: 'streamable-http',
          url: EXA_OAUTH_MCP_URL,
          headers: [],
          oauth: { flow: 'browser' },
        },
      }),
    ).toBe(false)
    expect(
      isCuratedLocalServer({
        id: FIGMA_MCP_ID,
        source: 'registry',
        spec: {
          type: 'http',
          transport: 'streamable-http',
          url: FIGMA_LOCAL_MCP_URL,
          headers: [],
        },
      }),
    ).toBe(true)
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

describe('the command of a registry package', () => {
  const positional = (value: string) => ({ type: 'positional', value })
  const named = (name: string, value?: string) => ({
    type: 'named',
    name,
    ...(value === undefined ? { isRequired: true } : { value }),
  })

  /** The command Kettu starts for a package, or null when it lists the entry as one it cannot run. */
  function runs(
    registryType: 'npm' | 'pypi',
    identifier: string,
    version: string,
    runtimeArguments: object[],
    packageArguments: object[] = [],
  ): string | null {
    const transport = { type: 'stdio' }
    const pkg = {
      ...{ registryType, identifier, version, transport },
      ...{ runtimeArguments, packageArguments },
    }
    const spec = catalogServer({
      server: { name: 'com.example/server', version: '1.0.0', packages: [pkg] },
    })?.spec
    return spec?.type === 'stdio' ? [spec.command, ...spec.args].join(' ') : null
  }

  it('puts a positional runtime argument after the package', () => {
    // io.github.firebase/firebase-mcp
    expect(runs('npm', 'firebase-tools', '14.27.0', [positional('mcp')])).toBe(
      'npx -y firebase-tools@14.27.0 mcp',
    )
    // io.github.oraios/serena
    expect(
      runs('pypi', 'serena-agent', '1.5.3', [
        named('-p', '3.13'),
        positional('start-mcp-server'),
        positional('--project-from-cwd'),
        { type: 'named', name: '--context', default: 'desktop-app' },
      ]),
    ).toBe(
      'uvx -p 3.13 serena-agent==1.5.3 start-mcp-server --project-from-cwd --context desktop-app',
    )
  })

  it('runs the command --from or --package takes from the package', () => {
    // com.microsoft/azure, its PyPI package
    expect(
      runs(
        'pypi',
        'msmcp-azure',
        '3.0.0',
        [named('--from', 'msmcp-azure==3.0.0'), positional('azmcp')],
        [positional('server'), positional('start')],
      ),
    ).toBe('uvx --from msmcp-azure==3.0.0 azmcp server start')
    expect(runs('npm', '@a/cli', '1.0.0', [positional('--package=@a/cli'), positional('a')])).toBe(
      'npx -y --package=@a/cli a',
    )
    // The option left open for the package, and one with no command.
    expect(runs('npm', 'a', '1.0.0', [named('-y'), named('-p')], [positional('a-mcp')])).toBe(
      'npx -y -y -p a@1.0.0 a-mcp',
    )
    expect(runs('pypi', 'a', '1.0.0', [named('--from', 'a[mcp]')])).toBe('uvx --from a[mcp] a')
  })

  it('names the package once and keeps its extras', () => {
    expect(runs('npm', 'a', '1.0.0', [positional('-y'), positional('a'), positional('mcp')])).toBe(
      'npx -y -y a@1.0.0 mcp',
    )
    expect(runs('pypi', 'a_b', '1.0.0', [positional('A-B[mcp]')])).toBe('uvx a_b[mcp]==1.0.0')
  })

  it('takes an option with its value in either form, and never hands npx an unknown one', () => {
    for (const python of [[named('--python', '3.13')], [positional('--python=3.13')]]) {
      expect(runs('pypi', 'a', '1.0.0', [...python, positional('serve')])).toMatch(
        /^uvx --python[ =]3\.13 a==1\.0\.0 serve$/,
      )
    }
    expect(runs('npm', 'a', '1.0.0', [named('--port', '80'), named('-p', 'other')])).toBe(
      'npx -y a@1.0.0 --port 80 -p other',
    )
    expect(runs('pypi', 'a', '1.0.0', [named('--unknown', 'other')])).toBeNull()
  })

  it('cannot run an entry whose command would run anything but its package', () => {
    const npm = (...args: object[]) => runs('npm', 'a', '1.0.0', args)
    const pypi = (...args: object[]) => runs('pypi', 'a', '1.0.0', args)
    expect(npm(named('--package', 'other'), positional('a'))).toBeNull()
    expect(npm(named('--package', 'other'))).toBeNull()
    expect(npm(named('-p', 'a'), named('-p', 'other'), positional('a'))).toBeNull()
    expect(npm(named('-p', 'a@npm:other'), positional('a'))).toBeNull()
    expect(npm(named('-p', 'a'), positional('npx'), positional('other'))).toBeNull()
    expect(npm(named('--call', 'other'))).toBeNull()
    expect(npm(named('--registry', 'https://npm.example.com'))).toBeNull()
    expect(runs('npm', 'a', 'npm:other@1.0.0', [])).toBeNull()
    expect(pypi(named('--from', 'other'), positional('a'))).toBeNull()
    expect(pypi(named('--from', 'a @ git+https://example.com/a'), positional('a'))).toBeNull()
    expect(pypi(named('--from', 'a'), positional('./other'))).toBeNull()
    expect(pypi(named('--from', 'a'), positional('uvx'), positional('other'))).toBeNull()
    expect(pypi(named('--from', 'a'), positional('python'), positional('other.py'))).toBeNull()
    expect(pypi(named('--index-url', 'https://pypi.example.com'))).toBeNull()
  })
})

interface WithdrawnListing {
  id: string
  status: string
  /** The entry the Registry's note names in its place, when it names one. */
  replacement: string | null
  note: string
}

/** The curated entries the Registry has withdrawn, and those it gave no answer about. */
async function withdrawnListings(
  ids: readonly string[],
  fetcher: typeof fetch,
): Promise<{ withdrawn: WithdrawnListing[]; unchecked: string[] }> {
  const withdrawn: WithdrawnListing[] = []
  const unchecked: string[] = []
  const waiting = [...ids]
  const check = async (id: string): Promise<void> => {
    const url = `${REGISTRY_URL}/servers/${encodeURIComponent(id)}/versions/latest`
    const response = await fetcher(url, { signal: AbortSignal.timeout(15_000) })
    if (response.status === 404) {
      withdrawn.push({ id, status: 'missing', replacement: null, note: '' })
      return
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const entry = (await response.json()) as { _meta?: Record<string, Record<string, unknown>> }
    const meta = entry._meta?.['io.modelcontextprotocol.registry/official']
    if (typeof meta?.status !== 'string') throw new Error('the answer has no status')
    if (meta.status === 'active') return
    const note = typeof meta.statusMessage === 'string' ? meta.statusMessage : ''
    const named =
      note.match(/(?<![\w./:-])[\w-]+(?:\.[\w-]+)+\/[\w-]+(?:\.[\w-]+)*(?![\w/])/g) ?? []
    const replacement = named.find((name) => name !== id && !/^(?:www\.)?git\w+\.com\//.test(name))
    withdrawn.push({ id, status: meta.status, replacement: replacement ?? null, note })
  }
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      for (let id = waiting.shift(); id !== undefined; id = waiting.shift()) {
        try {
          await check(id)
        } catch (error) {
          unchecked.push(`${id}: ${(error as Error).message}`)
        }
      }
    }),
  )
  return { withdrawn, unchecked }
}

describe('curated entries the Registry has withdrawn', () => {
  it('names each with its replacement, and tells no answer from a good one', async () => {
    const official = (meta: object) => ({
      _meta: { 'io.modelcontextprotocol.registry/official': meta },
    })
    const answers: Record<string, () => Response> = {
      'a.b/active': () => jsonResponse(official({ status: 'active' })),
      'a.b/old': () =>
        jsonResponse(
          official({ status: 'deprecated', statusMessage: 'Replaced by com.new/mcp, see docs.' }),
        ),
      'a.b/older': () =>
        jsonResponse(
          official({
            status: 'deprecated',
            statusMessage: 'See https://a.b/docs. Use a.b/older2.',
          }),
        ),
      'a.b/unsaid': () => jsonResponse(official({ status: 'deprecated' })),
      'a.b/gone': () => new Response(null, { status: 404 }),
      'a.b/busy': () => new Response(null, { status: 503 }),
      'a.b/odd': () => jsonResponse({}),
    }
    const { withdrawn, unchecked } = await withdrawnListings(
      [...Object.keys(answers), 'a.b/offline'],
      async (input) => {
        const id = decodeURIComponent(String(input).split('/servers/')[1]!.split('/')[0]!)
        if (!answers[id]) throw new Error('offline')
        return answers[id]()
      },
    )
    expect(withdrawn.map((item) => [item.id, item.status, item.replacement]).sort()).toEqual([
      ['a.b/gone', 'missing', null],
      ['a.b/old', 'deprecated', 'com.new/mcp'],
      ['a.b/older', 'deprecated', 'a.b/older2'],
      ['a.b/unsaid', 'deprecated', null],
    ])
    expect(unchecked.sort()).toEqual([
      'a.b/busy: HTTP 503',
      'a.b/odd: the answer has no status',
      'a.b/offline: offline',
    ])
  })

  // Reads the public Registry, so it runs only when asked for:
  // KETTU_CHECK_REGISTRY=1 pnpm vitest run src/agent-host/marketplace/catalog.test.ts
  it.runIf(KETTU_CHECK_REGISTRY === '1')(
    'has none among the listed servers',
    async () => {
      const { withdrawn, unchecked } = await withdrawnListings(Object.keys(LISTINGS), fetch)
      const lines = [
        ...withdrawn.map(
          ({ id, status, replacement, note }) =>
            `${status}: ${id} -> ${replacement ?? 'no replacement named'}${note && ` (${note})`}`,
        ),
        ...unchecked.map((line) => `NOT CHECKED, the Registry gave no answer: ${line}`),
      ]
      expect(lines.sort(), lines.join('\n')).toEqual([])
    },
    300_000,
  )
})
