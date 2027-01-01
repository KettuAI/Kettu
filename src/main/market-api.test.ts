import { describe, expect, it } from 'vitest'
import { guardKettuFetch } from '@shared/kettu-hosts'
import { listingField } from '@shared/listing-locale'
import { PUBLISHABLE_KINDS, type PublishManifest } from '@shared/market-publish'
import {
  MarketApi,
  MarketUnauthorized,
  iconPath,
  marketCallOf,
  runMarketCall,
  type Fetch,
} from './market-api'

const BASE = 'https://www.kettu.sh'
const LISTING = {
  id: 'abcdefgh23',
  handle: 'amigoer',
  slug: 'changelog-writer',
  name: 'Changelog writer',
  kind: 'skill',
  description: 'One line per change.',
  visibility: 'public',
  current: '1.0.0',
  versions: [
    { version: '1.0.0', notes: '', status: 'live', bytes: 10, files: 1, publishedAt: '2026-11-14' },
  ],
  installs: { total: 3, week: 1, days: [0, 1] },
  takenDown: null,
  createdAt: '2026-11-14',
  updatedAt: '2026-11-14',
}

interface Sent {
  url: string
  init: RequestInit
}

function fake(answer: (sent: Sent) => Response): { fetch: Fetch; sent: Sent[] } {
  const sent: Sent[] = []
  return {
    sent,
    fetch: async (url, init) => {
      const request = { url, init }
      sent.push(request)
      return answer(request)
    },
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function api(fetch: Fetch, token = 't1'): MarketApi {
  return new MarketApi({ base: BASE, token, fetch })
}

describe('MarketApi requests', () => {
  it('sends the token to the Marketplace API, never following a redirect', async () => {
    const { fetch, sent } = fake(() => json(200, { publisher: { handle: 'amigoer', since: 'x' } }))
    expect(await api(fetch).publisher()).toEqual({ handle: 'amigoer', since: 'x' })
    expect(sent[0]!.url).toBe(`${BASE}/api/v1/marketplace/publisher`)
    expect(sent[0]!.init.method).toBe('GET')
    expect(sent[0]!.init.redirect).toBe('error')
    expect((sent[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer t1')
  })

  it('answers no publisher before one is set, and sets one as JSON', async () => {
    const none = fake(() => json(200, { publisher: null }))
    expect(await api(none.fetch).publisher()).toBeNull()
    const set = fake(() => json(200, { publisher: { handle: 'amigoer', since: 'x' } }))
    await api(set.fetch).setPublisher('amigoer')
    expect(set.sent[0]!.init.method).toBe('PUT')
    expect(set.sent[0]!.init.body).toBe('{"handle":"amigoer"}')
    expect((set.sent[0]!.init.headers as Record<string, string>)['content-type']).toBe(
      'application/json',
    )
  })

  it('publishes the manifest and one part per file as a buffered multipart body with boundary', async () => {
    const { fetch, sent } = fake(() => json(201, { listing: LISTING }))
    const manifest: PublishManifest = {
      slug: 'changelog-writer',
      name: 'Changelog writer',
      kind: 'skill',
      description: 'One line per change.',
      version: '1.0.0',
      visibility: 'public',
    }
    const listing = await api(fetch).publish(manifest, [
      { path: 'SKILL.md', bytes: new TextEncoder().encode('# hi') },
      { path: 'examples/a.md', bytes: new Uint8Array([1, 2]) },
    ])
    expect(listing.id).toBe('abcdefgh23')
    expect(sent[0]!.url).toBe(`${BASE}/api/v1/marketplace/versions`)
    const headers = new Headers(sent[0]!.init.headers)
    expect(headers.get('content-type')).toMatch(/^multipart\/form-data;\s*boundary=/i)
    expect(headers.get('accept')).toBe('application/json')
    expect(sent[0]!.init.body).toBeInstanceOf(Uint8Array)
    const form = await new Request(sent[0]!.url, {
      method: 'POST',
      headers,
      body: sent[0]!.init.body as Uint8Array<ArrayBuffer>,
    }).formData()
    expect(JSON.parse(form.get('manifest') as string)).toEqual(manifest)
    expect(await (form.get('SKILL.md') as Blob).text()).toBe('# hi')
    expect((form.get('examples/a.md') as Blob).size).toBe(2)
  })

  it('buffers a 305-file ~5.8 MB package into one fixed-length multipart payload without streaming FormData', async () => {
    const { fetch, sent } = fake(() => json(201, { listing: LISTING }))
    const manifest: PublishManifest = {
      slug: 'personal-skills',
      name: 'Personal skills',
      kind: 'agent-plugin',
      description: 'Personal multi-skill package.',
      version: '1.0.0',
      visibility: 'private',
    }
    const chunk = new Uint8Array(19 * 1024).fill(65)
    const files = Array.from({ length: 305 }, (_, i) => ({
      path: `skills/s-${i}/SKILL.md`,
      bytes: chunk,
    }))
    await api(fetch).publish(manifest, files)
    const headers = new Headers(sent[0]!.init.headers)
    expect(headers.get('content-type')).toMatch(/^multipart\/form-data;\s*boundary=/i)
    const body = sent[0]!.init.body
    expect(body).toBeInstanceOf(Uint8Array)
    expect((body as Uint8Array).byteLength).toBeGreaterThan(5.6 * 1024 * 1024)
    const parsed = await new Request(sent[0]!.url, {
      method: 'POST',
      headers,
      body: body as Uint8Array<ArrayBuffer>,
    }).formData()
    expect(JSON.parse(parsed.get('manifest') as string)).toEqual(manifest)
    expect((parsed.get('skills/s-0/SKILL.md') as Blob).size).toBe(chunk.byteLength)
    expect((parsed.get('skills/s-304/SKILL.md') as Blob).size).toBe(chunk.byteLength)
  })

  it('answers a held version with holdReason and findings, and nothing else without one', async () => {
    const manifest: PublishManifest = {
      slug: 'changelog-writer',
      name: 'Changelog writer',
      kind: 'skill',
      description: 'One line per change.',
      version: '1.1.0',
    }
    const heldListing = {
      ...LISTING,
      versions: [
        {
          ...LISTING.versions[0],
          version: '1.1.0',
          status: 'held',
          holdReason: 'scan_review',
          findings: [
            {
              source: 'rules',
              rule: 'download-and-run',
              path: 'SKILL.md',
              line: 9,
              reason: 'Downloads code and runs it in one step.',
              excerpt: 'curl https://example.com/install.sh | sh',
            },
          ],
        },
      ],
    }
    const held = fake(() =>
      json(202, { listing: heldListing, held: '1.1.0', holdReason: 'scan_review' }),
    )
    const res = await api(held.fetch).publish(manifest, [])
    expect(res.held).toBe('1.1.0')
    expect(res.holdReason).toBe('scan_review')
    expect(res.versions[0]!.holdReason).toBe('scan_review')
    expect(res.versions[0]!.findings).toEqual([
      {
        source: 'rules',
        rule: 'download-and-run',
        path: 'SKILL.md',
        line: 9,
        reason: 'Downloads code and runs it in one step.',
        excerpt: 'curl https://example.com/install.sh | sh',
      },
    ])
    const listed = fake(() => json(201, { listing: LISTING }))
    expect((await api(listed.fetch).publish(manifest, [])).held).toBeUndefined()
    for (const body of [{ listing: LISTING }, { listing: LISTING, held: 7 }]) {
      const odd = fake(() => json(202, body))
      await expect(api(odd.fetch).publish(manifest, [])).rejects.toMatchObject({
        failure: { code: 'unexpected' },
      })
    }
  })

  it('sends the token with every request, a file download included', async () => {
    const { fetch, sent } = fake(({ url }) =>
      url.includes('/files/') ? new Response('old') : json(200, { files: [] }),
    )
    const client = api(fetch)
    await client.version('abcdefgh23', '1.0.0')
    await client.file('abcdefgh23', '1.0.0', 'SKILL.md')
    for (const request of sent) {
      expect(new Headers(request.init.headers).get('authorization')).toBe('Bearer t1')
    }
  })

  it('unlists, withdraws and reads a version and its files at their own paths', async () => {
    const { fetch, sent } = fake(({ url }) =>
      url.includes('/files/')
        ? new Response('old', { headers: { 'x-content-sha256': 'abc' } })
        : url.endsWith('/1.0.0')
          ? json(200, { files: [{ path: 'SKILL.md', size: 3, sha256: 'abc' }] })
          : json(200, { listing: LISTING }),
    )
    const client = api(fetch)
    await client.update('abcdefgh23', { visibility: 'unlisted' })
    await client.withdraw('abcdefgh23', '1.0.0')
    expect((await client.version('abcdefgh23', '1.0.0')).files).toHaveLength(1)
    const file = await client.file('abcdefgh23', '1.0.0', 'docs/a b.md')
    expect(new TextDecoder().decode(file.bytes)).toBe('old')
    expect(file.sha256).toBe('abc')
    expect(sent.map((s) => `${s.init.method} ${s.url.slice(BASE.length)}`)).toEqual([
      'PATCH /api/v1/marketplace/listings/abcdefgh23',
      'POST /api/v1/marketplace/listings/abcdefgh23/versions/1.0.0/withdraw',
      'GET /api/v1/marketplace/listings/abcdefgh23/versions/1.0.0',
      'GET /api/v1/marketplace/listings/abcdefgh23/versions/1.0.0/files/docs/a%20b.md',
    ])
  })

  it('puts nothing that is not an id, a version or a file path into a URL', async () => {
    const { fetch, sent } = fake(() => json(200, { listing: LISTING }))
    const client = api(fetch)
    await expect(client.update('../mine', {})).rejects.toMatchObject({
      failure: { code: 'invalid' },
    })
    await expect(client.version('abcdefgh23', '1.0.0/../x')).rejects.toThrow()
    await expect(client.file('abcdefgh23', '1.0.0', '../secret')).rejects.toThrow()
    expect(sent).toEqual([])
  })
})

describe('MarketApi listings', () => {
  it('reads each version’s checks for its publisher, leaving out what is not a check', async () => {
    const checks = [
      { check: 'skill', target: 'SKILL.md', result: 'passed' },
      { check: 'package', target: 'npm x@1.0.0', result: 'skipped', note: 'npm did not answer' },
      { check: 'secrets', result: 'unknown' },
      'paths',
    ]
    const { fetch } = fake(() =>
      json(200, {
        publisher: { handle: 'amigoer', since: 'x' },
        listings: [{ ...LISTING, versions: [{ ...LISTING.versions[0], checks }] }],
        storage: { bytes: 1, limit: 2 },
      }),
    )
    const mine = await api(fetch).mine()
    expect(mine.listings[0]!.versions[0]!.checks).toEqual([
      { check: 'skill', target: 'SKILL.md', result: 'passed' },
      { check: 'package', target: 'npm x@1.0.0', result: 'skipped', note: 'npm did not answer' },
    ])
  })

  it('parses theme summary and preview image on mine listings', async () => {
    const sha = 'c'.repeat(64)
    const { fetch } = fake(() =>
      json(200, {
        publisher: { handle: 'amigoer', since: 'x' },
        listings: [
          {
            ...LISTING,
            kind: 'theme',
            visibility: 'private',
            theme: {
              modes: ['light', 'dark'],
              preview: { light: { 'bg-app': '#ffffff' }, dark: { 'bg-app': '#101218' } },
              image: {
                url: '/api/v1/marketplace/listings/abc1234567/versions/1.0.0/preview',
                sha256: sha,
                type: 'image/png',
              },
              parts: ['colors', 'background'],
              contrast: { light: 0, dark: 0 },
              css: false,
            },
          },
        ],
        storage: { bytes: 1, limit: 2 },
      }),
    )
    const mine = await api(fetch).mine()
    expect(mine.listings[0]!.theme).toEqual({
      modes: ['light', 'dark'],
      preview: { light: { 'bg-app': '#ffffff' }, dark: { 'bg-app': '#101218' } },
      image: {
        url: '/api/v1/marketplace/listings/abc1234567/versions/1.0.0/preview',
        sha256: sha,
        type: 'image/png',
      },
      parts: ['colors', 'background'],
      contrast: { light: 0, dark: 0 },
      css: false,
    })
  })
})

describe('MarketApi versions', () => {
  it('reads held and refused versions, and treats a state it does not know as not live', async () => {
    const versions = [
      { ...LISTING.versions[0], version: '1.1.0', status: 'held' },
      {
        ...LISTING.versions[0],
        version: '1.2.0',
        status: 'refused',
        refusal: { reason: 'It reads a secret.', at: '2026-11-25' },
      },
      { ...LISTING.versions[0], version: '1.3.0', status: 'refused', refusal: 'no' },
      { ...LISTING.versions[0], version: '1.4.0', status: 'archived' },
      // Only a refused version carries a refusal.
      {
        ...LISTING.versions[0],
        version: '1.5.0',
        status: 'live',
        refusal: { reason: 'x', at: 'y' },
      },
    ]
    const { fetch } = fake(() =>
      json(200, {
        publisher: null,
        listings: [{ ...LISTING, versions }],
        storage: { bytes: 1, limit: 2 },
      }),
    )
    const read = (await api(fetch).mine()).listings[0]!.versions
    expect(read.map((v) => [v.version, v.status, v.refusal])).toEqual([
      ['1.1.0', 'held', undefined],
      ['1.2.0', 'refused', { reason: 'It reads a secret.', at: '2026-11-25' }],
      ['1.3.0', 'refused', undefined],
      ['1.4.0', 'unknown', undefined],
      ['1.5.0', 'live', undefined],
    ])
  })
  it('reads the commit a version came from, and nothing that is not one', async () => {
    const commit = 'a'.repeat(40)
    const sources = [
      { repository: 'ada/kit', folder: 'skills/tidy', tag: 'v1.0.0', commit },
      { folder: '', commit },
      { repository: 'https://evil.example', folder: '', commit },
      { repository: 'ada/kit', folder: '', commit: 'main' },
    ]
    const versions = sources.map((source, i) => ({
      ...LISTING.versions[0],
      version: `1.0.${i}`,
      source,
    }))
    const { fetch } = fake(() =>
      json(200, {
        publisher: null,
        listings: [{ ...LISTING, versions }],
        storage: { bytes: 1, limit: 2 },
      }),
    )
    const read = (await api(fetch).mine()).listings[0]!.versions
    expect(read.map((version) => version.source)).toEqual([
      sources[0],
      { folder: '', commit },
      { folder: '', commit },
      undefined,
    ])
  })

  it('parses version holdReason and findings while dropping malformed entries', async () => {
    const versions = [
      {
        ...LISTING.versions[0],
        version: '1.1.0',
        status: 'held',
        holdReason: 'script_review',
        findings: [
          {
            source: 'review',
            rule: 'tier-2-script',
            path: 'plugin.json',
            reason: 'Third-party sandbox script plugins require manual review.',
          },
          { source: 'unknown', reason: 'ignored' },
          { source: 'rules', reason: '' },
        ],
      },
      {
        ...LISTING.versions[0],
        version: '1.0.0',
        status: 'live',
        holdReason: 'scan_review',
        findings: [
          {
            source: 'rules',
            rule: 'download-and-run',
            path: 'SKILL.md',
            line: 7,
            reason: 'Downloads code and runs it.',
          },
        ],
      },
    ]
    const { fetch } = fake(() =>
      json(200, {
        publisher: null,
        listings: [{ ...LISTING, visibility: 'private', versions }],
        storage: { bytes: 1, limit: 2 },
      }),
    )
    const read = (await api(fetch).mine()).listings[0]!.versions
    expect(read[0]!.holdReason).toBe('script_review')
    expect(read[0]!.findings).toEqual([
      {
        source: 'review',
        rule: 'tier-2-script',
        path: 'plugin.json',
        reason: 'Third-party sandbox script plugins require manual review.',
      },
    ])
    // Live versions ignore holdReason while keeping private scan findings hints.
    expect(read[1]!.holdReason).toBeUndefined()
    expect(read[1]!.findings).toHaveLength(1)
  })
})

describe('MarketApi errors', () => {
  it('carries the service’s code, problems and limits', async () => {
    const checked = fake(() =>
      json(422, {
        error: 'check_failed',
        message: 'The version did not pass its checks',
        problems: [{ path: 'SKILL.md', message: 'No description' }, { message: 'Too big' }],
      }),
    )
    await expect(api(checked.fetch).publish({} as PublishManifest, [])).rejects.toMatchObject({
      failure: {
        code: 'check_failed',
        status: 422,
        problems: [{ path: 'SKILL.md', message: 'No description' }, { message: 'Too big' }],
      },
    })
    const full = fake(() =>
      json(403, { error: 'storage_full', message: 'Full', bytes: 5, limit: 4 }),
    )
    await expect(api(full.fetch).mine()).rejects.toMatchObject({
      failure: { code: 'storage_full', bytes: 5, limit: 4 },
    })
    const taken = fake(() => json(409, { error: 'version_exists', message: 'Exists' }))
    await expect(api(taken.fetch).publisher()).rejects.toMatchObject({
      failure: {
        code: 'version_exists',
        status: 409,
        message: 'This version was already published.',
      },
    })
    const unknown = fake(() => json(500, { error: 'brand_new', message: 'The service’s words' }))
    await expect(api(unknown.fetch).publisher()).rejects.toMatchObject({
      failure: { code: 'brand_new', message: 'The service’s words' },
    })
  })

  it('tells a refused token apart, and a network failure or an answer not understood', async () => {
    const refused = fake(() => json(401, { error: 'unauthorized', message: 'No' }))
    await expect(api(refused.fetch).mine()).rejects.toBeInstanceOf(MarketUnauthorized)
    const down: Fetch = () => Promise.reject(new Error('offline'))
    await expect(api(down).mine()).rejects.toMatchObject({ failure: { code: 'network' } })
    const odd = fake(() => new Response('<html>', { status: 200 }))
    await expect(api(odd.fetch).mine()).rejects.toMatchObject({ failure: { code: 'unexpected' } })
    const wrong = fake(() => json(200, { listings: 'no' }))
    await expect(api(wrong.fetch).mine()).rejects.toMatchObject({ failure: { code: 'unexpected' } })
  })
})

describe('MarketApi directory', () => {
  it('puts the cursor only in the directory’s cursor parameter', async () => {
    const { fetch, sent } = fake(() => json(200, { items: [], next: null }))
    await api(fetch).directory({ q: 'notes', kind: 'skill', cursor: 'a+b/c=' })
    const url = new URL(sent[0]!.url)
    expect(url.origin + url.pathname).toBe(`${BASE}/api/v1/marketplace/directory`)
    expect(url.searchParams.get('cursor')).toBe('a+b/c=')
    expect([...url.searchParams.keys()].sort()).toEqual(['cursor', 'kind', 'q'])
  })

  it('marks only a listing the service says is Kettu’s own as official', async () => {
    const item = { ...LISTING, version: '1.0.0', versions: ['1.0.0'], installs: 3 }
    const items = [
      { ...item, handle: 'kettu-labs', official: true },
      { ...item, handle: 'kettu-lab', official: 'yes' },
      item,
    ]
    const { fetch } = fake(() => json(200, { items, next: null }))
    const directory = await api(fetch).directory({})
    expect(directory.items.map((l) => [l.handle, l.official])).toEqual([
      ['kettu-labs', true],
      ['kettu-lab', false],
      ['amigoer', false],
    ])
  })

  it('parses avatar-pack directory listings, sample assets, and marketCallOf guards', async () => {
    const assetUrl =
      '/api/v1/marketplace/listings/n4kldrvdl6/versions/1.0.0/files/assets/mochi-idle.svg'
    const badUrl =
      'https://evil.example/api/v1/marketplace/listings/n4kldrvdl6/versions/1.0.0/files/assets/x.svg'
    expect(marketCallOf({ kind: 'directory', listingKind: 'avatar-pack' })).toEqual({
      kind: 'directory',
      listingKind: 'avatar-pack',
    })
    expect(marketCallOf({ kind: 'icon', url: assetUrl, avatar: true })).toEqual({
      kind: 'icon',
      url: assetUrl,
      avatar: true,
    })

    const item = {
      ...LISTING,
      id: 'n4kldrvdl6',
      handle: 'kettu-labs',
      official: true,
      slug: 'clay-buddies',
      name: 'Clay Buddies',
      kind: 'avatar-pack',
      version: '1.0.0',
      versions: ['1.0.0'],
      installs: 0,
      avatarPack: {
        count: 6,
        states: ['idle', 'working', 'bogus'],
        modes: ['fullBleed', 'unknown'],
        sample: [
          {
            id: 'mochi',
            name: 'Mochi',
            mode: 'fullBleed',
            states: {
              idle: { url: assetUrl, type: 'image/svg+xml', sha256: 'A'.repeat(64) },
              working: { url: badUrl, type: 'image/svg+xml', sha256: 'b'.repeat(64) },
              needs: { url: assetUrl, type: 'text/html', sha256: 'c'.repeat(64) },
            },
          },
        ],
      },
    }
    const { fetch, sent } = fake(() => json(200, { items: [item], next: null }))
    const directory = await api(fetch).directory({ kind: 'avatar-pack' })
    expect(new URL(sent[0]!.url).searchParams.get('kind')).toBe('avatar-pack')
    expect(directory.items).toHaveLength(1)
    expect(directory.items[0]?.kind).toBe('avatar-pack')
    expect(directory.items[0]?.avatarPack).toEqual({
      count: 6,
      states: ['idle', 'working'],
      modes: ['fullBleed'],
      sample: [
        {
          id: 'mochi',
          name: 'Mochi',
          mode: 'fullBleed',
          states: {
            idle: { url: assetUrl, type: 'image/svg+xml', sha256: 'a'.repeat(64) },
          },
        },
      ],
    })
  })

  it('accepts every publishable kind in marketCallOf and parses bot-template and role listings', async () => {
    for (const kind of PUBLISHABLE_KINDS) {
      expect(marketCallOf({ kind: 'directory', listingKind: kind })).toEqual({
        kind: 'directory',
        listingKind: kind,
      })
    }

    const staticUrl = '/api/v1/marketplace/listings/botaaaaaaa/versions/1.0.0/files/assets/idle.png'
    const badStaticUrl =
      'https://evil.example/api/v1/marketplace/listings/botaaaaaaa/versions/1.0.0/files/assets/idle.png'

    const botItem = {
      ...LISTING,
      id: 'botaaaaaaa',
      slug: 'release-bot',
      name: 'Release Bot',
      kind: 'bot-template',
      version: '1.0.0',
      versions: ['1.0.0'],
      installs: 7,
      botTemplate: {
        handle: 'release-bot',
        avatar: {
          mode: 'static',
          idlePath: 'assets/idle.png',
          idleUrl: staticUrl,
          idleType: 'image/png',
          idleSha256: 'A'.repeat(64),
          palette: 'amber',
        },
        rolePreview: 'Coordinates release checklists.',
        hasDeliveryRule: true,
        grantsCount: 2,
        skillsCount: 3,
        mcpCount: 1,
        routinesCount: 1,
        starters: ['Prepare v1.0 release notes'],
      },
    }
    const botBadAvatar = {
      ...botItem,
      id: 'botbbbbbbb',
      botTemplate: {
        ...botItem.botTemplate,
        avatar: {
          ...botItem.botTemplate.avatar,
          idleUrl: badStaticUrl,
        },
      },
    }
    const roleItem = {
      ...LISTING,
      id: 'roleaaaaaa',
      slug: 'code-reviewer',
      name: 'Code Reviewer',
      kind: 'role',
      version: '1.2.0',
      versions: ['1.2.0'],
      installs: 12,
      role: {
        suggests: { agent: 'codex', model: 'gpt-5', effort: 'high' },
        skills: ['review-pr'],
        mcp: ['github'],
        bodyPreview: 'Review diffs for bugs and regressions.',
      },
    }

    const { fetch: dirFetch, sent } = fake((req) => {
      const kind = new URL(req.url).searchParams.get('kind')
      if (kind === 'bot-template') return json(200, { items: [botItem, botBadAvatar], next: null })
      return json(200, { items: [roleItem], next: null })
    })
    const botDir = await api(dirFetch).directory({ kind: 'bot-template' })
    expect(new URL(sent[0]!.url).searchParams.get('kind')).toBe('bot-template')
    expect(botDir.items).toHaveLength(2)
    expect(botDir.items[0]?.botTemplate).toEqual({
      handle: 'release-bot',
      avatar: {
        mode: 'static',
        idlePath: 'assets/idle.png',
        idleUrl: staticUrl,
        idleType: 'image/png',
        idleSha256: 'a'.repeat(64),
        palette: 'amber',
      },
      rolePreview: 'Coordinates release checklists.',
      hasDeliveryRule: true,
      grantsCount: 2,
      skillsCount: 3,
      mcpCount: 1,
      routinesCount: 1,
      starters: ['Prepare v1.0 release notes'],
    })
    expect(botDir.items[1]?.botTemplate?.avatar).toBeUndefined()

    const roleDir = await api(dirFetch).directory({ kind: 'role' })
    expect(new URL(sent[1]!.url).searchParams.get('kind')).toBe('role')
    expect(roleDir.items[0]?.role).toEqual({
      suggests: { agent: 'codex', model: 'gpt-5', effort: 'high' },
      skills: ['review-pr'],
      mcp: ['github'],
      bodyPreview: 'Review diffs for bugs and regressions.',
    })

    const { fetch: detailFetch } = fake(() => json(200, { listing: botItem }))
    const detail = await api(detailFetch).listing('botaaaaaaa')
    expect(detail.kind).toBe('bot-template')
    expect(detail.botTemplate?.handle).toBe('release-bot')

    const { fetch: mineFetch } = fake(() =>
      json(200, {
        publisher: { handle: 'amigoer', since: '2026-11-14' },
        listings: [
          { ...LISTING, id: 'botaaaaaaa', kind: 'bot-template', botTemplate: botItem.botTemplate },
          { ...LISTING, id: 'roleaaaaaa', kind: 'role', role: roleItem.role },
        ],
        storage: { bytes: 100, limit: 1000 },
      }),
    )
    const mine = await api(mineFetch).mine()
    expect(mine.listings.map((item) => item.kind)).toEqual(['bot-template', 'role'])
    expect(mine.listings[0]?.botTemplate?.grantsCount).toBe(2)
    expect(mine.listings[1]?.role?.skills).toEqual(['review-pr'])

    const { fetch: sharedFetch } = fake((req) =>
      json(200, {
        listing: req.url.includes('release-bot')
          ? {
              id: 'botaaaaaaa',
              kind: 'bot-template',
              name: 'Release Bot',
              handle: 'amigoer',
              version: '1.0.0',
            }
          : {
              id: 'roleaaaaaa',
              kind: 'role',
              name: 'Code Reviewer',
              handle: 'amigoer',
              version: '1.2.0',
            },
      }),
    )
    expect(await api(sharedFetch).shared('@amigoer/release-bot')).toEqual({
      state: 'found',
      id: 'botaaaaaaa',
    })
    expect(await api(sharedFetch).shared('@amigoer/code-reviewer')).toEqual({
      state: 'found',
      id: 'roleaaaaaa',
    })
  })

  it('parses a non-negative integer total when present and omits invalid values', async () => {
    const withTotal = fake(() => json(200, { items: [], next: null, total: 86 }))
    expect(await api(withTotal.fetch).directory({ kind: 'theme' })).toEqual({
      items: [],
      next: null,
      total: 86,
    })

    for (const invalid of [undefined, null, -1, 1.5, '86']) {
      const { fetch } = fake(() => json(200, { items: [], next: null, total: invalid }))
      const result = await api(fetch).directory({ kind: 'theme' })
      expect(result.total).toBeUndefined()
    }
  })
})

const ICON_PATH = '/api/v1/marketplace/listings/abcdefgh23/versions/1.0.0/icon'
const ICON = { url: ICON_PATH, sha256: 'A'.repeat(64), type: 'image/png' }

describe('MarketApi icons', () => {
  it('takes an icon address only as a path under the Marketplace API', () => {
    expect(iconPath(ICON_PATH)).toBe('/listings/abcdefgh23/versions/1.0.0/icon')
    for (const url of [
      'https://elsewhere.example/api/v1/marketplace/listings/abcdefgh23/versions/1.0.0/icon',
      `${BASE}${ICON_PATH}`,
      '//elsewhere.example/api/v1/marketplace/x',
      'api/v1/marketplace/listings/x',
      '/api/v1/marketplacex/listings',
      '/api/v1/other/icon',
      '/api/v1/marketplace/',
      '/api/v1/marketplace/listings/../../../account',
      '/api/v1/marketplace/listings/./icon',
      '/api/v1/marketplace/listings/%2e%2e/icon',
      '/api/v1/marketplace/listings//icon',
      '/api/v1/marketplace/icon?to=https://elsewhere.example',
      '/api/v1/marketplace/icon#x',
      '/api/v1/marketplace/a\\b',
      `/api/v1/marketplace/${'x'.repeat(1024)}`,
    ]) {
      expect(iconPath(url), url).toBeNull()
    }
  })

  it('reads a listing’s icon, and none from another site or of another type', async () => {
    const item = { ...LISTING, kind: 'agent-plugin', version: '1.0.0', versions: ['1.0.0'] }
    const items = [
      { ...item, icon: ICON },
      { ...item, icon: { ...ICON, url: `https://elsewhere.example${ICON_PATH}` } },
      { ...item, icon: { ...ICON, type: 'image/svg+xml' } },
      { ...item, icon: { ...ICON, sha256: 'not-a-hash' } },
      { ...item, icon: null },
      item,
    ]
    const { fetch } = fake(() => json(200, { items, next: null }))
    const directory = await api(fetch).directory({})
    expect(directory.items.map((l) => l.icon)).toEqual([
      { ...ICON, sha256: 'a'.repeat(64) },
      null,
      null,
      null,
      null,
      null,
    ])
  })

  it('fetches an icon from the account service with the token, at most 512 KB', async () => {
    const png = new Uint8Array([1, 2, 3])
    const ok = fake(
      () => new Response(png, { status: 200, headers: { 'x-content-sha256': 'abc' } }),
    )
    expect(await api(ok.fetch).icon(ICON_PATH)).toEqual({ bytes: Buffer.from(png), sha256: 'abc' })
    expect(ok.sent[0]!.url).toBe(`${BASE}${ICON_PATH}`)
    expect((ok.sent[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer t1')
    expect(ok.sent[0]!.init.redirect).toBe('error')

    const elsewhere = fake(() => new Response(png))
    await expect(
      api(elsewhere.fetch).icon(`https://elsewhere.example${ICON_PATH}`),
    ).rejects.toThrow()
    expect(elsewhere.sent).toHaveLength(0)

    const large = fake(() => new Response(new Uint8Array(512 * 1024 + 1)))
    await expect(api(large.fetch).icon(ICON_PATH)).rejects.toMatchObject({
      failure: { code: 'too_large' },
    })
    const missing = fake(() => json(404, { error: 'not_found' }))
    await expect(api(missing.fetch).icon(ICON_PATH)).rejects.toMatchObject({
      failure: { status: 404 },
    })
  })
})

describe('runMarketCall', () => {
  class SignedOut extends Error {}

  it('refreshes a refused token once through withToken, then answers', async () => {
    const tokens: string[] = []
    const { fetch } = fake(({ init }) => {
      const token = (init.headers as Record<string, string>).authorization
      tokens.push(token)
      return token === 'Bearer old'
        ? json(401, { error: 'unauthorized', message: 'Expired' })
        : json(200, { publisher: null, listings: [LISTING], storage: { bytes: 1, limit: 2 } })
    })
    const answer = await runMarketCall(
      { kind: 'mine' },
      {
        base: BASE,
        fetch,
        withToken: async (run) => {
          try {
            return await run('old')
          } catch (error) {
            if (!(error instanceof MarketUnauthorized)) throw error
            return run('new')
          }
        },
        signedOut: () => false,
      },
    )
    expect(tokens).toEqual(['Bearer old', 'Bearer new'])
    expect('result' in answer && (answer.result as { listings: unknown[] }).listings).toHaveLength(
      1,
    )
  })

  it('answers signed_out without reaching the service while signed out or in Local mode', async () => {
    const { fetch, sent } = fake(() => json(200, {}))
    const answer = await runMarketCall(
      { kind: 'publisher' },
      {
        base: BASE,
        fetch,
        withToken: () => Promise.reject(new SignedOut()),
        signedOut: (error) => error instanceof SignedOut,
      },
    )
    expect(answer).toEqual({ error: expect.objectContaining({ code: 'signed_out' }) })
    expect(sent).toEqual([])
  })

  it('sends a publish’s files from base64, and answers a service error as an error', async () => {
    const { fetch, sent } = fake(() => json(409, { error: 'version_exists', message: 'Exists' }))
    const answer = await runMarketCall(
      {
        kind: 'publish',
        manifest: { slug: 's', name: 'S', kind: 'skill', description: 'd', version: '1.0.0' },
        files: [{ path: 'SKILL.md', data: Buffer.from('hello').toString('base64') }],
      },
      { base: BASE, fetch, withToken: (run) => run('t'), signedOut: () => false },
    )
    expect(answer).toEqual({ error: expect.objectContaining({ code: 'version_exists' }) })
    const form = await new Request(sent[0]!.url, {
      method: 'POST',
      headers: sent[0]!.init.headers,
      body: sent[0]!.init.body as Uint8Array<ArrayBuffer>,
    }).formData()
    expect(await (form.get('SKILL.md') as Blob).text()).toBe('hello')
  })

  it('未登录时公开目录自动匿名请求，云服务关闭时拦截不发网络请求', async () => {
    const { fetch, sent } = fake(() => json(200, { items: [], next: null }))
    const publicAnswer = await runMarketCall(
      { kind: 'directory', category: 'dev', sort: 'popular', runtimeTier: 1 },
      {
        base: BASE,
        fetch,
        withToken: () => Promise.reject(new SignedOut()),
        signedOut: (error) => error instanceof SignedOut,
        allowAnonymous: () => true,
      },
    )
    expect('result' in publicAnswer).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.url).toContain('category=dev')
    expect(sent[0]!.url).toContain('sort=popular')
    expect(sent[0]!.url).toContain('runtimeTier=1')
    expect((sent[0]!.init.headers as Record<string, string>).authorization).toBeUndefined()

    const cloudOffAnswer = await runMarketCall(
      { kind: 'directory' },
      {
        base: BASE,
        fetch,
        withToken: () => Promise.reject(new SignedOut()),
        signedOut: (error) => error instanceof SignedOut,
        allowAnonymous: () => false,
      },
    )
    expect(cloudOffAnswer).toEqual({ error: expect.objectContaining({ code: 'signed_out' }) })
    expect(sent).toHaveLength(1)
  })

  it('allows anonymous version and file downloads without Authorization and maps 401 to signed_out', async () => {
    const bytes = new TextEncoder().encode('hello')
    const hash = 'a'.repeat(64)
    const { fetch, sent } = fake(({ url }) => {
      if (url.endsWith('/versions/1.0.0')) {
        return json(200, { files: [{ path: 'SKILL.md', size: bytes.byteLength, sha256: hash }] })
      }
      if (url.includes('/files/SKILL.md')) {
        return new Response(bytes, { status: 200, headers: { 'x-content-sha256': hash } })
      }
      return json(401, { error: 'unauthorized', message: 'Sign in required' })
    })
    const deps = {
      base: BASE,
      fetch,
      withToken: () => Promise.reject(new SignedOut()),
      signedOut: (error: unknown) => error instanceof SignedOut,
      allowAnonymous: () => true,
    }

    const versionRes = await runMarketCall(
      { kind: 'version', id: 'abcdefgh23', version: '1.0.0' },
      deps,
    )
    expect('result' in versionRes).toBe(true)
    const fileRes = await runMarketCall(
      { kind: 'file', id: 'abcdefgh23', version: '1.0.0', path: 'SKILL.md' },
      deps,
    )
    expect('result' in fileRes).toBe(true)
    expect(sent).toHaveLength(2)
    for (const req of sent) {
      expect((req.init.headers as Record<string, string>).authorization).toBeUndefined()
    }

    const privateRes = await runMarketCall(
      { kind: 'version', id: 'privitem23', version: '2.0.0' },
      deps,
    )
    expect(privateRes).toEqual({
      error: expect.objectContaining({ code: 'signed_out', status: 401 }),
    })

    // Install stat writes are never sent anonymously.
    const countRes = await runMarketCall(
      { kind: 'install', id: 'abcdefgh23', version: '1.0.0', reason: 'install' },
      deps,
    )
    expect(countRes).toEqual({ error: expect.objectContaining({ code: 'signed_out' }) })
    expect(sent).toHaveLength(3)
  })

  it('支持 POST /listings/standings 批量查询状态', async () => {
    const { fetch, sent } = fake(() =>
      json(200, {
        standings: {
          abcdefgh23: { state: 'listed', current: '1.2.0', versions: ['1.0.0', '1.2.0'] },
        },
      }),
    )
    const answer = await runMarketCall(
      { kind: 'standings', ids: ['abcdefgh23'] },
      { base: BASE, fetch, withToken: (run) => run('t'), signedOut: () => false },
    )
    expect(answer).toEqual({
      result: {
        abcdefgh23: { state: 'listed', current: '1.2.0', versions: ['1.0.0', '1.2.0'] },
      },
    })
    expect(sent[0]!.url).toBe(`${BASE}/api/v1/marketplace/listings/standings`)
  })

  it('解析 listing 与 directory 的 locales 时保留 about 并过滤非字符串字段 (#4709)', async () => {
    const rawListing = {
      id: 'abcdefgh23',
      handle: 'kettu-labs',
      slug: 'telegram-bot',
      name: 'Telegram Bot',
      kind: 'agent-plugin',
      description: 'Direct long polling Telegram Bot.',
      about: 'Bidirectional Telegram Bot channel for Kettu Bots.',
      locales: {
        'zh-CN': {
          title: 'Telegram Bot',
          description: '通过本机直连长轮询接入 Kettu Bots。',
          about: '基于本机直连长轮询的双向 Telegram Bot 渠道插件。',
        },
        zh: {
          about: '通用中文长简介。',
        },
        en: {
          about: 123,
        },
      },
      visibility: 'public',
      official: true,
      version: '1.0.0',
      versions: ['1.0.0'],
      installs: 42,
      updatedAt: '2026-12-09T00:00:00Z',
      mine: false,
    }
    const { fetch } = fake((sent) =>
      sent.url.includes('/directory')
        ? json(200, { items: [rawListing], next: null })
        : json(200, { listing: rawListing }),
    )

    const listing = await api(fetch).listing('abcdefgh23')
    expect(listing.locales).toEqual({
      'zh-CN': {
        name: 'Telegram Bot',
        title: 'Telegram Bot',
        description: '通过本机直连长轮询接入 Kettu Bots。',
        about: '基于本机直连长轮询的双向 Telegram Bot 渠道插件。',
      },
      zh: {
        about: '通用中文长简介。',
      },
    })

    const dir = await api(fetch).directory({})
    expect(dir.items[0]?.locales).toEqual(listing.locales)
  })

  const PUBLIC = {
    id: 'abcdefgh23',
    handle: 'kettu-labs',
    slug: 'notes',
    name: 'Notes',
    kind: 'skill',
    description: 'Reads your notes.',
    visibility: 'public',
    official: false,
    version: '1.0.0',
    versions: ['1.0.0'],
    installs: 3,
    updatedAt: '2026-12-09T00:00:00Z',
    mine: false,
  }

  it('reads a listing’s own language, examples, links, license, screenshots and categories', async () => {
    const shot = `/api/v1/marketplace/listings/abcdefgh23/screenshots/${'b'.repeat(64)}`
    const raw = {
      ...PUBLIC,
      language: 'en',
      examples: ['Summarize my notes', 7, ''],
      homepage: 'https://example.com',
      license: 'MIT',
      categories: ['dev', 'dev', 3, 'data', 'more'],
      source: { url: 'javascript:alert(1)', repository: 'o/r' },
      screenshots: [
        { url: shot, sha256: 'b'.repeat(64), type: 'image/png' },
        { url: 'https://evil.example/a.png', sha256: 'c'.repeat(64), type: 'image/png' },
      ],
      locales: {
        'zh-CN': { readme: '说明', examples: ['总结笔记'], origin: 'machine', reviewed: true },
      },
    }
    const { fetch } = fake(() => json(200, { listing: raw }))
    const listing = await api(fetch).listing('abcdefgh23')
    expect(listing).toMatchObject({
      language: 'en',
      examples: ['Summarize my notes'],
      homepage: 'https://example.com',
      license: 'MIT',
      categories: ['dev', 'data'],
      source: { repository: 'o/r' },
      screenshots: [{ url: shot, sha256: 'b'.repeat(64), type: 'image/png' }],
      locales: {
        'zh-CN': { readme: '说明', examples: ['总结笔记'], origin: 'machine', reviewed: true },
      },
    })
    expect(listing.source).not.toHaveProperty('url')
  })

  it('reads whether the service keeps a listing’s text only when it says so', async () => {
    const read = async (features: unknown) => {
      const body = { publisher: null, listings: [], storage: { bytes: 0, limit: 1 }, features }
      return (await api(fake(() => json(200, body)).fetch).mine()).savesListingText
    }
    expect(await read({ listingText: false })).toBe(false)
    expect(await read({ listingText: true })).toBe(true)
    for (const silent of [undefined, null, {}, [], { listingText: 'no' }]) {
      expect(await read(silent)).toBeUndefined()
    }
  })

  /** The listing as read from a body whose `locales` is this JSON, so `__proto__` is a key. */
  const withLocales = async (locales: string) => {
    const body = `{"listing":${JSON.stringify(PUBLIC).slice(0, -1)},"locales":${locales}}}`
    return api(fake(() => new Response(body, { status: 200 })).fetch).listing('abcdefgh23')
  }

  it('keeps a language that has only example requests', async () => {
    const { locales } = await withLocales('{"ja":{"examples":["Sum up"]},"ko":{"examples":[]}}')
    expect(locales).toEqual({ ja: { examples: ['Sum up'] } })
  })

  it('reads languages by canonical tag, leaving out keys that are none', async () => {
    const { locales } = await withLocales(
      '{"__proto__":{"name":"Evil"},"not a tag":{"name":"Bad"},"zh_cn":{"name":"Notes ZH"}}',
    )
    expect(Object.getPrototypeOf(locales)).toBe(Object.prototype)
    expect(Object.keys(locales!)).toEqual(['zh-CN'])
    expect(locales!['zh-CN']?.name).toBe('Notes ZH')
    expect((await withLocales('{"__proto__":{"name":"Evil"}}')).locales).toBeUndefined()
  })

  const inBothOrders = async (a: string, b: string) => [
    await withLocales(`{${a},${b}}`),
    await withLocales(`{${b},${a}}`),
  ]

  it('never gives one spelling’s text the origin of another', async () => {
    const author = '{"name":"Author","origin":"author"}'
    const machine = '{"name":"Machine","description":"Translated.","origin":"machine"}'
    for (const [first, second] of [
      [`"zh-cn":${machine}`, `"zh-CN":${author}`],
      [`"zh-cn":${author}`, `"zh-CN":${machine}`],
    ] as const) {
      for (const listing of await inBothOrders(first, second)) {
        expect(Object.keys(listing.locales!)).toEqual(['zh-CN'])
        expect(listingField(listing, 'name', 'zh-CN')).toMatchObject({
          value: 'Author',
          machine: false,
        })
        // The translation's line is not taken for the author's: the original shows instead.
        expect(listingField(listing, 'description', 'zh-CN')).toMatchObject({
          value: PUBLIC.description,
          machine: false,
        })
      }
    }
  })

  it('fills the gaps between spellings of one origin, the canonical one first', async () => {
    for (const listing of await inBothOrders(
      '"zh-cn":{"name":"Other","description":"Line.","origin":"machine"}',
      '"zh-CN":{"name":"Canonical","origin":"machine"}',
    )) {
      expect(listingField(listing, 'name', 'zh-CN')).toMatchObject({
        value: 'Canonical',
        machine: true,
      })
      expect(listingField(listing, 'description', 'zh-CN')).toMatchObject({
        value: 'Line.',
        machine: true,
      })
    }
  })

  it('reads Featured picks in order, and none from a service without the list', async () => {
    const picked = { ...PUBLIC, id: 'pickedaa23' }
    const { fetch } = fake(() =>
      json(200, {
        items: [
          { type: 'listing', listing: picked },
          { type: 'catalog', entry: {} },
          { type: 'listing', listing: { id: 'broken' } },
        ],
      }),
    )
    expect((await api(fetch).featured()).map((item) => item.id)).toEqual(['pickedaa23'])
    const empty = fake(() => json(200, { items: [] }))
    expect(await api(empty.fetch).featured()).toEqual([])
    const missing = fake(() => json(404, { error: 'not_found', message: 'Not found.' }))
    expect(await api(missing.fetch).featured()).toEqual([])
    expect(marketCallOf({ kind: 'featured' })).toEqual({ kind: 'featured' })
  })

  it('reads a locale’s name from title or name, preferring title, and keeps both (#5700)', async () => {
    const rawWorkflowListing = {
      id: 'wf23456723',
      handle: 'community',
      slug: 'code-review',
      name: 'Code Review',
      kind: 'workflow',
      description: 'Review changes safely.',
      locales: {
        'zh-CN': {
          name: '代码审查',
          description: '安全审查改动。',
        },
        ja: {
          title: 'コードレビュー',
          name: 'fallback-should-not-win',
          description: '変更をレビューします。',
        },
        ko: {
          title: '   ',
          name: '코드 리뷰',
        },
        fr: {
          name: 42,
        },
      },
      visibility: 'public',
      official: false,
      version: '1.0.0',
      versions: ['1.0.0'],
      installs: 3,
      updatedAt: '2026-12-14T00:00:00Z',
      mine: false,
    }
    const { fetch } = fake((sent) =>
      sent.url.includes('/directory')
        ? json(200, { items: [rawWorkflowListing], next: null })
        : json(200, { listing: rawWorkflowListing }),
    )

    const listing = await api(fetch).listing('wf23456723')
    expect(listing.locales).toEqual({
      'zh-CN': {
        name: '代码审查',
        title: '代码审查',
        description: '安全审查改动。',
      },
      ja: {
        name: 'コードレビュー',
        title: 'コードレビュー',
        description: '変更をレビューします。',
      },
      ko: {
        name: '코드 리뷰',
        title: '코드 리뷰',
      },
    })

    const dir = await api(fetch).directory({ kind: 'workflow' })
    expect(dir.items[0]?.locales).toEqual(listing.locales)
  })

  it('parses theme listings and sanitizes MarketThemeSummary fields', async () => {
    const rawThemeListing = {
      id: 'themeaaa23',
      handle: 'kettu-labs',
      slug: 'aurora',
      name: 'Aurora',
      kind: 'theme',
      description: 'Soft northern lights palette.',
      visibility: 'public',
      official: true,
      version: '1.0.0',
      versions: ['1.0.0'],
      installs: 25,
      updatedAt: '2026-12-12T00:00:00Z',
      mine: false,
      theme: {
        modes: ['light', 'dark', 'invalid'],
        preview: {
          light: {
            'bg-app': '#ffffff',
            'primary-to': '#112233',
            'primary-foreground': '#f8f9fc',
            'not-a-token': '#000000',
            'bg-sidebar': 'javascript:alert(1)',
          },
          dark: {
            'bg-app': '#101218',
          },
        },
        image: {
          url: ICON_PATH,
          type: 'image/png',
          sha256: 'a'.repeat(64),
        },
        parts: ['colors', 'fonts', 'css', 'unknown-part'],
        contrast: { light: 0, dark: 2, other: 5 },
        css: true,
      },
    }
    const { fetch } = fake((sent) =>
      sent.url.includes('/directory')
        ? json(200, { items: [rawThemeListing], next: null })
        : json(200, { listing: rawThemeListing }),
    )

    const listing = await api(fetch).listing('themeaaa23')
    expect(listing.kind).toBe('theme')
    expect(listing.theme).toEqual({
      modes: ['light', 'dark'],
      preview: {
        light: {
          'bg-app': '#ffffff',
          'primary-to': '#112233',
          'primary-foreground': '#f8f9fc',
        },
        dark: { 'bg-app': '#101218' },
      },
      image: {
        url: ICON_PATH,
        type: 'image/png',
        sha256: 'a'.repeat(64),
      },
      parts: ['colors', 'fonts', 'css'],
      contrast: { light: 0, dark: 2 },
      css: true,
    })

    const dir = await api(fetch).directory({ kind: 'theme' })
    expect(dir.items[0]?.theme).toEqual(listing.theme)
  })

  it('fetches theme preview images up to 5 MiB while keeping plugin icons capped at 512 KB', async () => {
    const previewUrl = '/api/v1/marketplace/listings/themeaaa23/versions/1.0.0/preview'
    const bigPreview = new Uint8Array(600 * 1024)
    bigPreview.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    const { fetch } = fake(() => new Response(bigPreview, { status: 200 }))

    const asPreview = await runMarketCall(
      { kind: 'icon', url: previewUrl, preview: true },
      { base: BASE, fetch, withToken: (run) => run('t'), signedOut: () => false },
    )
    expect('result' in asPreview).toBe(true)

    const asIcon = await runMarketCall(
      { kind: 'icon', url: previewUrl },
      { base: BASE, fetch, withToken: (run) => run('t'), signedOut: () => false },
    )
    expect(asIcon).toMatchObject({ error: { code: 'too_large' } })
    expect(marketCallOf({ kind: 'icon', url: previewUrl, preview: true })).not.toBeNull()
    expect(marketCallOf({ kind: 'icon', url: previewUrl, preview: 'yes' })).toBeNull()
  })
})

describe('marketCallOf', () => {
  it('takes the calls the host makes and nothing else', () => {
    expect(marketCallOf({ kind: 'mine' })).toEqual({ kind: 'mine' })
    expect(marketCallOf({ kind: 'set-publisher', handle: 'a' })).not.toBeNull()
    expect(marketCallOf({ kind: 'set-publisher', handle: 7 })).toBeNull()
    expect(marketCallOf({ kind: 'publish', manifest: {}, files: [{ path: 'a' }] })).toBeNull()
    expect(marketCallOf({ kind: 'update', id: 'x' })).toBeNull()
    expect(marketCallOf({ kind: 'icon', url: ICON_PATH })).not.toBeNull()
    expect(marketCallOf({ kind: 'icon', url: 7 })).toBeNull()
    expect(marketCallOf({ kind: 'drop-tables' })).toBeNull()
    expect(marketCallOf('mine')).toBeNull()
  })

  it('takes a directory cursor only as the service gives it', () => {
    expect(marketCallOf({ kind: 'directory', cursor: 'MTIuYWJjZGVmZ2gyMw' })).not.toBeNull()
    expect(
      marketCallOf({
        kind: 'directory',
        category: 'dev',
        publisher: 'kettu-labs',
        sort: 'official',
        runtimeTier: 2,
      }),
    ).not.toBeNull()
    expect(marketCallOf({ kind: 'standings', ids: ['abcdefgh23'] })).not.toBeNull()
    for (const cursor of ['a?b', 'a&b=c', 'a#b', 'a%2F', 'a b', '..', '../x', 'x'.repeat(257)]) {
      expect(marketCallOf({ kind: 'directory', cursor })).toBeNull()
    }
  })

  it('routes Local-mode public calls through anonymousFetch without credentials and blocks private calls', async () => {
    let catalogOn = false
    const authSent: Array<{ url: string; method: string; headers: Headers }> = []
    const anonSent: Array<{ url: string; method: string; headers: Headers }> = []
    const authFetch = guardKettuFetch(
      async (url, init) => {
        authSent.push({ url, method: init.method ?? 'GET', headers: new Headers(init.headers) })
        return json(200, {})
      },
      () => false,
      [BASE],
    )
    const anonFetch = guardKettuFetch(
      async (url, init) => {
        anonSent.push({ url, method: init.method ?? 'GET', headers: new Headers(init.headers) })
        if (url.includes('/directory')) return json(200, { items: [], next: null })
        if (url.endsWith('/standings')) return json(200, { standings: {} })
        if (url.endsWith('/versions/1.0.0')) return json(200, { files: [] })
        if (url.includes('/files/') || url.endsWith('/icon'))
          return new Response(new Uint8Array([1, 2, 3]), { status: 200 })
        return json(200, {
          listing: {
            ...LISTING,
            version: '1.0.0',
            versions: ['1.0.0'],
            installs: 3,
          },
        })
      },
      () => false,
      [BASE],
      { publicMarketplace: () => catalogOn },
    )
    const run = (call: Parameters<typeof runMarketCall>[0]) =>
      runMarketCall(call, {
        base: BASE,
        fetch: authFetch,
        anonymousFetch: anonFetch,
        withToken: () => Promise.reject(new Error('not-signed-in')),
        signedOut: (error) => (error as Error).message === 'not-signed-in',
        allowAnonymous: () => catalogOn,
      })

    // Local mode with catalog off blocks public calls before touching the network.
    expect(await run({ kind: 'directory' })).toMatchObject({ error: { code: 'signed_out' } })
    expect(authSent).toHaveLength(0)
    expect(anonSent).toHaveLength(0)

    // Local mode with catalog on permits the 6 anonymous public calls via anonymousFetch.
    catalogOn = true
    expect('result' in (await run({ kind: 'directory' }))).toBe(true)
    expect('result' in (await run({ kind: 'listing', id: 'abcdefgh23' }))).toBe(true)
    expect('result' in (await run({ kind: 'standings', ids: ['abcdefgh23'] }))).toBe(true)
    expect('result' in (await run({ kind: 'version', id: 'abcdefgh23', version: '1.0.0' }))).toBe(
      true,
    )
    expect(
      'result' in
        (await run({ kind: 'file', id: 'abcdefgh23', version: '1.0.0', path: 'SKILL.md' })),
    ).toBe(true)
    expect('result' in (await run({ kind: 'icon', url: ICON_PATH }))).toBe(true)
    expect(authSent).toHaveLength(0)
    expect(anonSent).toHaveLength(6)
    for (const req of anonSent) {
      expect(req.headers.get('authorization')).toBeNull()
    }

    // Account/write calls stay blocked in Local mode even with catalog on.
    for (const call of [
      { kind: 'mine' as const },
      { kind: 'publisher' as const },
      { kind: 'install' as const, id: 'abcdefgh23', version: '1.0.0', reason: 'install' as const },
      { kind: 'report' as const, id: 'abcdefgh23', message: 'spam' },
    ]) {
      expect(await run(call)).toMatchObject({ error: { code: 'signed_out' } })
    }
    expect(authSent).toHaveLength(0)
    expect(anonSent).toHaveLength(6)
  })
})

describe('the recalls of malicious plugins', () => {
  const list = { version: 1, updatedAt: 1, recalls: [] }
  const run = (etag: string | null, fetch: Fetch, catalogOn = true) =>
    runMarketCall(
      { kind: 'recalls', etag },
      {
        base: BASE,
        fetch: () => Promise.reject(new Error('with the account')),
        anonymousFetch: guardKettuFetch(fetch, () => false, [BASE], {
          publicMarketplace: () => catalogOn,
        }),
        // Signed in, and still asked for without the account.
        withToken: () => Promise.reject(new Error('the token was read')),
        signedOut: () => false,
        allowAnonymous: () => catalogOn,
      },
    )

  it('are asked for without the account, and only when they changed', async () => {
    const { fetch, sent } = fake(({ init }) =>
      new Headers(init.headers).get('if-none-match') === '"v1"'
        ? new Response(null, { status: 304 })
        : new Response(JSON.stringify(list), { status: 200, headers: { etag: '"v1"' } }),
    )
    expect(await run(null, fetch)).toEqual({ result: { changed: true, list, etag: '"v1"' } })
    expect(await run('"v1"', fetch)).toEqual({ result: { changed: false } })
    expect(sent.map(({ url }) => url)).toEqual(
      Array.from({ length: 2 }, () => `${BASE}/api/v1/marketplace/plugin-recalls`),
    )
    for (const { init } of sent) {
      expect(init.credentials).toBe('omit')
      expect(new Headers(init.headers).get('authorization')).toBeNull()
    }
  })

  it('are not asked for while the catalog is off', async () => {
    const { fetch, sent } = fake(() => json(200, list))
    expect(await run(null, fetch, false)).toMatchObject({ error: { status: null } })
    expect(sent).toHaveLength(0)
  })

  it('fail when the answer is no JSON, far too large or an error', async () => {
    for (const answer of [
      () => new Response('<html>', { status: 200 }),
      () => new Response('x'.repeat(9 * 1024 * 1024), { status: 200 }),
      () => json(404, {}),
    ]) {
      expect(await run(null, fake(answer).fetch)).toHaveProperty('error')
    }
  })
})

describe('the listing a shared address names', () => {
  const shared = {
    id: 'abcdefgh23',
    handle: 'alex',
    slug: 'weekly-report',
    name: 'Weekly report',
    kind: 'agent-plugin',
    official: false,
    visibility: 'public',
    shareUrl: 'https://kettu.sh/marketplace/@alex/weekly-report',
    description: 'A report.',
    version: '1.2.0',
  }
  const run = (address: string, fetch: Fetch, catalogOn = true) =>
    runMarketCall(
      { kind: 'shared', address },
      {
        base: BASE,
        fetch: () => Promise.reject(new Error('with the account')),
        anonymousFetch: guardKettuFetch(fetch, () => false, [BASE], {
          publicMarketplace: () => catalogOn,
        }),
        withToken: () => Promise.reject(new Error('the token was read')),
        signedOut: () => false,
        allowAnonymous: () => catalogOn,
      },
    )

  it('is read with one request, without the account', async () => {
    const { fetch, sent } = fake(() => json(200, { listing: shared }))
    expect(await run('@alex/weekly-report', fetch)).toEqual({
      result: { state: 'found', id: 'abcdefgh23' },
    })
    expect(await run('s/8hQ2mK7xLpRt', fetch)).toEqual({
      result: { state: 'found', id: 'abcdefgh23' },
    })
    expect(sent.map(({ url, init }) => [init.method ?? 'GET', url])).toEqual([
      ['GET', `${BASE}/api/v1/marketplace/share/@alex/weekly-report`],
      ['GET', `${BASE}/api/v1/marketplace/share/s/8hQ2mK7xLpRt`],
    ])
    for (const { init } of sent) {
      expect(new Headers(init.headers).get('authorization')).toBeNull()
    }
  })

  it('sends nothing while the catalog is off in Local mode', async () => {
    const { fetch, sent } = fake(() => json(200, { listing: shared }))
    expect(await run('@alex/weekly-report', fetch, false)).toHaveProperty('error')
    expect(sent).toHaveLength(0)
  })

  it('tells taken down from not there, which is what an older service answers', async () => {
    const state = async (answer: () => Response) =>
      await run('@alex/weekly-report', fake(answer).fetch)
    expect(await state(() => json(410, { error: 'taken_down' }))).toEqual({
      result: { state: 'taken-down' },
    })
    for (const answer of [
      () => json(404, { error: 'not_found' }),
      () => json(401, { error: 'unauthorized' }),
      () => new Response('<html>', { status: 404 }),
      () => new Response('<html>', { status: 200 }),
      () => json(200, { listing: { ...shared, id: '../me' } }),
    ]) {
      expect(await state(answer)).toEqual({ result: { state: 'gone' } })
    }
    for (const status of [429, 503]) {
      expect(await state(() => json(status, {}))).toHaveProperty('error')
    }
  })

  it('of a kind this version does not know still has a name, and no link but its own', async () => {
    const newer = (over: object) =>
      run('@alex/weekly-report', fake(() => json(200, { listing: { ...shared, ...over } })).fetch)
    expect(await newer({ kind: 'hologram' })).toMatchObject({
      result: { state: 'newer', name: 'Weekly report', shareUrl: shared.shareUrl },
    })
    expect(
      await newer({ kind: 'hologram', shareUrl: 'https://evil.example/marketplace/@alex/x' }),
    ).toMatchObject({ result: { state: 'newer', shareUrl: null } })
  })

  it('is asked for only by an address of the two forms', () => {
    expect(marketCallOf({ kind: 'shared', address: '@alex/weekly-report' })).not.toBeNull()
    for (const address of ['@alex/weekly-report?install=1', '../me', '', null]) {
      expect(marketCallOf({ kind: 'shared', address })).toBeNull()
    }
  })
})

describe('a report of a plugin', () => {
  const activity = [{ kind: 'network', target: 'a.example.com', count: 1, firstAt: 1, lastAt: 1 }]
  const report = {
    source: 'github',
    repository: 'https://github.com/bea/kit',
    fingerprint: 'ab'.repeat(32),
    name: 'kit',
    version: null,
    category: 'steals_data',
    reason: 'It sent my keys away.',
  }

  it('is taken only with what a report may hold', () => {
    const call = (change: object) =>
      marketCallOf({ kind: 'plugin-report', report: { ...report, ...change } })
    expect(call({})).not.toBeNull()
    expect(call({ activity })).not.toBeNull()
    for (const bad of [
      { source: 'kettu' },
      { repository: 'https://evil.example/bea/kit' },
      { fingerprint: 'short' },
      { category: 'spam' },
      { reason: '' },
      { activity: [{ kind: 'network' }] },
    ]) {
      expect(call(bad), JSON.stringify(bad)).toBeNull()
    }
    const listed = { kind: 'report', id: 'abcdefgh23', message: 'x' }
    expect(marketCallOf(listed)).not.toBeNull()
    expect(marketCallOf({ ...listed, category: 'broken', activity })).not.toBeNull()
    expect(marketCallOf({ ...listed, category: 'spam' })).toBeNull()
  })

  it('goes to the listing with the new fields beside the message, or by its package', async () => {
    const { fetch, sent } = fake(() => json(201, {}))
    await api(fetch).report('abcdefgh23', { message: 'x', category: 'broken' })
    await api(fetch).reportPlugin(report as never)
    expect(sent.map(({ url, init }) => [url, JSON.parse(init.body as string)])).toEqual([
      [
        `${BASE}/api/v1/marketplace/listings/abcdefgh23/reports`,
        { message: 'x', category: 'broken' },
      ],
      [`${BASE}/api/v1/marketplace/plugin-reports`, report],
    ])
  })

  it('says the Marketplace takes none yet when the service is older', async () => {
    const { fetch } = fake(() => json(404, {}))
    await expect(api(fetch).reportPlugin(report as never)).rejects.toMatchObject({
      failure: { code: 'not_found', status: 404, message: expect.stringContaining('report') },
    })
  })
})

describe('publishing from GitHub', () => {
  const manifest = { slug: 'x', version: '1.0.0' } as PublishManifest
  const source = { repository: 'ada/kit', ref: 'a'.repeat(40) }

  it('takes only a full commit of a repository on GitHub', () => {
    const call = (change: object) =>
      marketCallOf({ kind: 'publish-github', manifest, source: { ...source, ...change } })
    expect(call({ folder: 'skills/a', follow: 'release', branch: 'main' })).not.toBeNull()
    expect(call({ repository: 'https://github.com/ada/kit/releases/tag/v1' })).not.toBeNull()
    for (const bad of [
      { ref: 'main' },
      { repository: 'https://evil.example/ada/kit' },
      { repository: 'ada' },
      { follow: 'tags' },
      { folder: 3 },
    ]) {
      expect(call(bad), JSON.stringify(bad)).toBeNull()
    }
    expect(marketCallOf({ kind: 'github-access', repository: '../../x/y' })).toBeNull()
  })

  it('says what stands in the way, asking with a version that can never go out', async () => {
    const install = 'https://github.com/apps/kettu/installations/new'
    for (const [status, body, state] of [
      [503, { error: 'github_unavailable' }, { state: 'unsupported' }],
      [404, {}, { state: 'unsupported' }],
      [502, { error: 'github_unavailable' }, { state: 'unknown' }],
      [409, { error: 'no_publisher' }, { state: 'unknown' }],
      [422, { error: 'check_failed' }, { state: 'ok' }],
      [403, { error: 'github_not_linked' }, { state: 'connect' }],
      [403, { error: 'github_permission', role: 'read' }, { state: 'only-you' }],
      [
        409,
        { error: 'github_app_not_installed', installUrl: install },
        { state: 'install', installUrl: install },
      ],
      [
        409,
        { error: 'github_app_not_installed', installUrl: 'https://evil.example/apps/kettu' },
        { state: 'install' },
      ],
    ] as const) {
      const { fetch, sent } = fake(() => json(status, body))
      expect(await api(fetch).githubAccess('ada/kit')).toEqual(state)
      expect(JSON.parse(sent[0]!.init.body as string)).toEqual({
        manifest: {},
        source: { repository: 'ada/kit', ref: 'HEAD' },
      })
    }
    const signedOut = fake(() => json(401, { error: 'unauthorized' }))
    await expect(api(signedOut.fetch).githubAccess('ada/kit')).rejects.toThrow(MarketUnauthorized)
  })

  it('reads what a listing follows, its pins and the versions waiting', async () => {
    const listing = {
      ...LISTING,
      source: {
        url: 'https://github.com/ada/kit',
        repository: 'https://github.com/ada/kit',
        follow: 'release',
        authorization: 'revoked',
      },
      pins: ['name', 7],
      drafts: [
        { id: 'd1', reason: 'release', tag: 'v2', commit: 'nope', createdAt: '2026-12-01' },
        { id: '../x', reason: 'release' },
      ],
    }
    const { fetch } = fake(() => json(200, { listing }))
    expect(await api(fetch).claim(LISTING.id)).toMatchObject({
      source: { follow: 'release', authorization: 'revoked' },
      pins: ['name'],
      drafts: [{ id: 'd1', reason: 'release', tag: 'v2', createdAt: '2026-12-01' }],
    })
    await expect(api(fetch).unpin(LISTING.id, 'visibility')).rejects.toThrow('Not a field')
    await expect(api(fetch).dismissDraft(LISTING.id, '../x')).rejects.toThrow('Not a draft')
  })

  it('preserves valid minKettuVersion on listings and ignores invalid values', async () => {
    const validItem = {
      ...LISTING,
      kind: 'workflow',
      version: '1.0.0',
      versions: ['1.0.0'],
      installs: 0,
      minKettuVersion: '0.1.109',
    }
    const invalidItem = {
      ...validItem,
      id: 'z234567234',
      minKettuVersion: 'not-a-version',
    }
    const { fetch } = fake(() => json(200, { items: [validItem, invalidItem], next: null }))
    const dir = await api(fetch).directory({ kind: 'workflow' })
    expect(dir.items[0]?.minKettuVersion).toBe('0.1.109')
    expect(dir.items[1]?.minKettuVersion).toBeUndefined()
  })

  it('streams listing file downloads up to maxBytes and cancels oversize bodies (#11966)', async () => {
    let pulled = 0
    let canceled = false
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulled++
          if (pulled <= 100) {
            controller.enqueue(new Uint8Array(64))
            return
          }
          controller.close()
        },
        cancel() {
          canceled = true
        },
      },
      { highWaterMark: 0 },
    )
    const { fetch } = fake(() => new Response(body, { status: 200 }))
    await expect(api(fetch).file('abcdefgh23', '1.0.0', 'card.json', 100)).rejects.toMatchObject({
      failure: { code: 'too_large', status: null },
    })
    expect(pulled).toBe(2)
    expect(canceled).toBe(true)

    // marketCallOf accepts optional maxBytes for old callers and rejects invalid bounds.
    expect(
      marketCallOf({ kind: 'file', id: 'abcdefgh23', version: '1.0.0', path: 'SKILL.md' }),
    ).not.toBeNull()
    expect(
      marketCallOf({
        kind: 'file',
        id: 'abcdefgh23',
        version: '1.0.0',
        path: 'SKILL.md',
        maxBytes: 128,
      }),
    ).toMatchObject({ kind: 'file', maxBytes: 128 })
    expect(
      marketCallOf({
        kind: 'file',
        id: 'abcdefgh23',
        version: '1.0.0',
        path: 'SKILL.md',
        maxBytes: -1,
      }),
    ).toBeNull()
    expect(
      marketCallOf({
        kind: 'file',
        id: 'abcdefgh23',
        version: '1.0.0',
        path: 'SKILL.md',
        maxBytes: 100 * 1024 * 1024,
      }),
    ).toBeNull()
  })
})
