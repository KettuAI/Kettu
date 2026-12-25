import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { AppStateStore } from './app-state'

vi.mock('electron', () => ({
  app: {
    name: 'Kettu',
    isPackaged: true,
    getVersion: () => '0.1.10',
    getPath: () => '/nonexistent/kettu-release-notes-test',
    on: vi.fn(),
    once: vi.fn(),
    commandLine: { hasSwitch: () => false, getSwitchValue: () => '' },
  },
  autoUpdater: { on: vi.fn(), once: vi.fn() },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null },
  dialog: {},
  shell: {},
}))
vi.mock('./auto-updater', () => ({
  loadAutoUpdater: () => Promise.reject(new Error('These tests never check for updates')),
}))
vi.mock('./events', () => ({ broadcast: vi.fn() }))
vi.mock('./update-sources', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./update-sources')>()),
  verifyUpdateFile: () => true,
}))

const { Updater } = await import('./updater')

const MIB = 1024 * 1024
// What one release takes in GitHub's answer: 30 of them passed 2 MiB.
const RELEASE_BYTES = Math.ceil(2_111_319 / 30)

interface FakeRelease {
  tag_name: string
  draft: boolean
  prerelease: boolean
  published_at: string
  html_url: string
  body: string
  assets: { name: string; url: string }[]
}

function release(version: string, extra: Partial<FakeRelease> = {}): FakeRelease {
  return {
    tag_name: `v${version}`,
    draft: false,
    prerelease: false,
    published_at: '2026-12-01T00:00:00Z',
    html_url: `https://github.com/KettuAI/Kettu/releases/tag/v${version}`,
    body: `Notes of ${version}`,
    assets: [{ name: `Kettu-${version}.zip`, url: 'x'.repeat(RELEASE_BYTES) }],
    ...extra,
  }
}

/** Releases 0.1.newest down to 0.1.oldest, as GitHub lists them. */
function releases(newest: number, oldest: number): FakeRelease[] {
  return Array.from({ length: newest - oldest + 1 }, (_, i) => release(`0.1.${newest - i}`))
}

function patches(newest: number, oldest: number): string[] {
  return releases(newest, oldest).map((item) => item.tag_name.slice(1))
}

type PageAnswer = (page: number, perPage: number) => Response | null

describe('release notes across versions (#10062)', () => {
  let dir: string
  let now: number
  let list: FakeRelease[]
  let mirror: Set<string>
  let intercept: PageAnswer
  let pages: number[]
  let apiCalls: string[]
  let mirrorCalls: string[]
  let largestPage: number
  let updaters: InstanceType<typeof Updater>[]

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'kettu-release-notes-'))
    now = Date.parse('2026-12-23T00:00:00Z')
    list = []
    mirror = new Set()
    intercept = () => null
    pages = []
    apiCalls = []
    mirrorCalls = []
    largestPage = 0
    updaters = []
  })

  afterEach(async () => {
    await Promise.all(updaters.map((updater) => updater.flush()))
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })

  async function fetchFake(target: string): Promise<Response> {
    const url = new URL(target)
    if (url.hostname === 'api.github.com') {
      apiCalls.push(target)
      const tag = /\/releases\/tags\/(.+)$/.exec(url.pathname)?.[1]
      if (tag) {
        const found = list.find((item) => item.tag_name === tag && !item.draft)
        return found ? Response.json(found) : new Response('', { status: 404 })
      }
      const page = Number(url.searchParams.get('page'))
      const perPage = Number(url.searchParams.get('per_page'))
      pages.push(page)
      const special = intercept(page, perPage)
      if (special) return special
      const body = JSON.stringify(list.slice((page - 1) * perPage, page * perPage))
      largestPage = Math.max(largestPage, body.length)
      return new Response(body)
    }
    mirrorCalls.push(target)
    const version = /\/download\/v([^/]+)\//.exec(url.pathname)?.[1] ?? ''
    if (url.hostname === 'github.com' || !mirror.has(version)) {
      return new Response('', { status: 404 })
    }
    if (target.endsWith('.sig')) return new Response('signature')
    return new Response(
      `version: ${version}\nreleaseDate: '2026-12-01T00:00:00Z'\nreleaseNotes: Mirror notes of ${version}\n`,
    )
  }

  function createUpdater(source: 'auto' | 'github' = 'auto') {
    const updater = new Updater({
      appState: {
        get: () => ({ updateSources: null, lastRunVersion: '0.1.10' }),
        ensureRolloutSeed: () => '0'.repeat(32),
        update: vi.fn(),
      } as unknown as AppStateStore,
      settings: () => ({
        ...DEFAULT_SETTINGS,
        onboarding: { done: true, step: 'welcome' },
        updates: { ...DEFAULT_SETTINGS.updates, source },
      }),
      platform: 'darwin',
      arch: 'arm64',
      now: () => now,
      releaseNotesCachePath: join(dir, 'cache.json'),
      fetchReleaseNotes: fetchFake,
      requestRestart: () => false,
      waitableSessions: async () => 0,
      requestMove: () => false,
    })
    updaters.push(updater)
    return updater
  }

  const versionsOf = (range: { releases: { version: string }[] }): string[] =>
    range.releases.map((item) => item.version)

  it('reads a list as large as the real one, up to a page with nothing newer', async () => {
    list = releases(97, 38)
    expect(JSON.stringify(list.slice(0, 30)).length).toBeGreaterThan(2 * MIB)
    const range = await createUpdater().releaseNotesRange('0.1.97', { fromVersion: '0.1.94' })
    expect(range).toMatchObject({ fromVersion: '0.1.94', toVersion: '0.1.97' })
    expect(versionsOf(range)).toEqual(patches(97, 95))
    expect(range.partial).toBeUndefined()
    expect(range.truncated).toBeUndefined()
    expect(pages).toEqual([1, 2])
    expect(mirrorCalls).toEqual([])
  })

  const paddedPage = (size: number) =>
    releases(97, 88).map((item) => ({
      ...item,
      assets: [{ name: 'a', url: 'x'.repeat(size / 10) }],
    }))

  it('takes a page of more than 2 MiB', async () => {
    list = paddedPage(4 * MIB)
    const range = await createUpdater().releaseNotesRange('0.1.97', { fromVersion: '0.1.94' })
    expect(largestPage).toBeGreaterThan(4 * MIB)
    expect(versionsOf(range)).toEqual(patches(97, 95))
    expect(range.partial).toBeUndefined()
  })

  it('does not take a page of more than 8 MiB', async () => {
    list = paddedPage(9 * MIB)
    mirror = new Set(['0.1.97'])
    const range = await createUpdater().releaseNotesRange('0.1.97', { fromVersion: '0.1.94' })
    expect(versionsOf(range)).toEqual(['0.1.97'])
    expect(range).toMatchObject({ partial: true, missing: ['0.1.96', '0.1.95'] })
  })

  it('goes on to the page that holds the start version', async () => {
    list = releases(97, 38)
    const range = await createUpdater().releaseNotesRange('0.1.97', { fromVersion: '0.1.80' })
    expect(versionsOf(range)).toEqual(patches(97, 81))
    expect(range.partial).toBeUndefined()
    expect(pages).toEqual([1, 2, 3])
  })

  it('reads on past an older version or a prerelease published in between (#10314)', async () => {
    for (const between of [
      release('0.1.50'),
      release('0.1.85-rc.1', { prerelease: true }),
      release('0.1.80'),
    ]) {
      pages = []
      list = [...releases(99, 97), between, ...releases(96, 70)]
      const range = await createUpdater().releaseNotesRange('0.1.99', { fromVersion: '0.1.85' })
      expect(versionsOf(range)).toEqual(patches(99, 86))
      expect(range.partial).toBeUndefined()
      expect(range.truncated).toBeUndefined()
      expect(pages).toEqual([1, 2, 3])
    }
  })

  it('does not take an older version for the end when a later page fails (#10314)', async () => {
    list = [...releases(99, 97), release('0.1.50'), ...releases(96, 70)]
    intercept = (page) => (page === 2 ? new Response('', { status: 502 }) : null)
    const range = await createUpdater().releaseNotesRange('0.1.99', { fromVersion: '0.1.85' })
    expect(versionsOf(range)).toEqual(patches(99, 91))
    expect(range).toMatchObject({ partial: true, missing: patches(90, 86) })
  })

  it('takes notes too long for the list from the mirror, or names the version (#10314)', async () => {
    const long = 'x'.repeat(2 * MIB)
    list = releases(97, 70).map((item) =>
      ['v0.1.95', 'v0.1.93', 'v0.1.80'].includes(item.tag_name) ? { ...item, body: long } : item,
    )
    mirror = new Set(['0.1.95'])
    const range = await createUpdater().releaseNotesRange('0.1.97', { fromVersion: '0.1.90' })
    expect(versionsOf(range)).toEqual(patches(97, 91).filter((version) => version !== '0.1.93'))
    expect(range.releases[2]?.body).toBe('Mirror notes of 0.1.95')
    expect(range).toMatchObject({ partial: true, missing: ['0.1.93'] })
  })

  it('stops after six pages without the start version and says older ones are left out', async () => {
    // Early access builds fill the list, so the limit on versions is not reached.
    list = Array.from({ length: 80 }, (_, i) =>
      release(i % 10 === 0 ? `0.2.${20 - i / 10}` : `0.2.20-beta.${80 - i}`),
    )
    const range = await createUpdater().releaseNotesRange('0.2.20', { fromVersion: '0.1.1' })
    expect(pages).toEqual([1, 2, 3, 4, 5, 6])
    expect(versionsOf(range)).toEqual(['0.2.20', '0.2.19', '0.2.18', '0.2.17', '0.2.16', '0.2.15'])
    expect(range.truncated).toBe(true)
  })

  it('stops at the limit of versions when the start is far back', async () => {
    list = releases(97, 1)
    const range = await createUpdater().releaseNotesRange('0.1.97', { fromVersion: '0.1.2' })
    expect(versionsOf(range)).toEqual(patches(97, 78))
    expect(range.truncated).toBe(true)
    expect(pages).toEqual([1, 2, 3])
  })

  it('stops at a start version that was deleted, or that is a prerelease', async () => {
    list = releases(97, 38).filter((item) => item.tag_name !== 'v0.1.94')
    const deleted = await createUpdater().releaseNotesRange('0.1.97', { fromVersion: '0.1.94' })
    expect(versionsOf(deleted)).toEqual(patches(97, 95))
    expect(deleted.partial).toBeUndefined()
    expect(pages).toEqual([1, 2])

    pages = []
    list = [
      ...releases(97, 95),
      release('0.1.95-beta.2', { prerelease: true }),
      ...Array.from({ length: 30 }, (_, i) =>
        release(`0.1.95-alpha.${40 - i}`, { prerelease: true }),
      ),
    ]
    const beta = await createUpdater().releaseNotesRange('0.1.97', {
      fromVersion: '0.1.95-beta.2',
    })
    expect(versionsOf(beta)).toEqual(patches(97, 95))
    expect(beta.truncated).toBeUndefined()
    // Prereleases say nothing about how far a stable update has been read.
    expect(pages).toEqual([1, 2, 3, 4])
  })

  it('stops at a start version that GitHub still marks as a prerelease', async () => {
    list = releases(97, 38).map((item) =>
      ['v0.1.88', 'v0.1.87'].includes(item.tag_name) ? { ...item, prerelease: true } : item,
    )
    await createUpdater().releaseNotesRange('0.1.97', { fromVersion: '0.1.88' })
    expect(pages).toEqual([1, 2])
  })

  it('leaves out drafts and prereleases on a page and still pages on', async () => {
    list = [
      release('0.1.98', { draft: true }),
      ...releases(97, 94),
      release('0.1.94-beta.1', { prerelease: true }),
      ...releases(93, 70),
    ]
    const range = await createUpdater().releaseNotesRange('0.1.97', { fromVersion: '0.1.85' })
    expect(versionsOf(range)).toEqual(patches(97, 86))
    expect(range.partial).toBeUndefined()
    expect(pages).toEqual([1, 2, 3])
  })

  it('keeps a version once when a release is published between two pages', async () => {
    list = releases(97, 38)
    intercept = (page) => {
      if (page === 2) list = [release('0.1.98'), ...list]
      return null
    }
    const range = await createUpdater().releaseNotesRange('0.1.97', { fromVersion: '0.1.80' })
    expect(versionsOf(range)).toEqual(patches(97, 81))
  })

  it('keeps the pages read before a failed one and fills the rest from the mirror', async () => {
    list = releases(97, 38)
    mirror = new Set(patches(97, 38))
    intercept = (page) => (page === 2 ? new Response('', { status: 502 }) : null)
    const range = await createUpdater().releaseNotesRange('0.1.97', { fromVersion: '0.1.80' })
    expect(versionsOf(range)).toEqual(patches(97, 81))
    expect(range.releases[9]?.body).toBe('Notes of 0.1.88')
    expect(range.releases[10]?.body).toBe('Mirror notes of 0.1.87')
    expect(range.partial).toBeUndefined()
    expect(range.missing).toBeUndefined()
    expect(pages).toEqual([1, 2])
    expect(mirrorCalls.some((url) => url.includes('/v0.1.90/'))).toBe(false)
  })

  it('names the versions that neither GitHub nor the mirror gave', async () => {
    list = releases(97, 38).filter((item) => item.tag_name !== 'v0.1.92')
    mirror = new Set(['0.1.86', '0.1.84'])
    intercept = (page) => (page === 2 ? new Response('', { status: 502 }) : null)
    const range = await createUpdater().releaseNotesRange('0.1.97', { fromVersion: '0.1.83' })
    // 0.1.92 was never published: the page around it was read.
    expect(versionsOf(range)).toEqual([
      ...patches(97, 87).filter((version) => version !== '0.1.92'),
      '0.1.86',
      '0.1.84',
    ])
    expect(range).toMatchObject({ partial: true, missing: ['0.1.85'] })
  })

  it('says the range is incomplete when the missing versions cannot be named', async () => {
    list = [
      ...releases(9, 0).map((item) => release(item.tag_name.replace('v0.1', '0.2'))),
      ...releases(97, 38),
    ]
    intercept = (page) => (page === 2 ? new Response('', { status: 502 }) : null)
    const range = await createUpdater().releaseNotesRange('0.2.9', { fromVersion: '0.1.90' })
    expect(range.releases).toHaveLength(10)
    expect(range.partial).toBe(true)
    expect(range.missing).toBeUndefined()
  })

  it('sends GitHub nothing more while it limits requests', async () => {
    list = releases(97, 38)
    intercept = (page) =>
      page === 2 ? new Response('', { status: 429, headers: { 'retry-after': '120' } }) : null
    const updater = createUpdater()
    const first = await updater.releaseNotesRange('0.1.97', { fromVersion: '0.1.80' })
    expect(versionsOf(first)).toEqual(patches(97, 88))
    expect(first.missing).toEqual(patches(87, 81))
    expect(apiCalls).toHaveLength(2)

    await updater.releaseNotesRange('0.1.97', { fromVersion: '0.1.80', revalidate: true })
    await updater.releaseNotes('0.1.70').catch(() => null)
    expect(apiCalls).toHaveLength(2)

    now += 121_000
    intercept = () => null
    const later = await updater.releaseNotesRange('0.1.97', { fromVersion: '0.1.80' })
    expect(versionsOf(later)).toEqual(patches(97, 81))
    expect(later.partial).toBeUndefined()
  })

  describe('with nothing to reach (#10104)', () => {
    const offline: PageAnswer = () => new Response('', { status: 502 })

    /** Leaves the notes of the versions in the cache file, then takes the network away. */
    async function cacheThenOffline(versions: string[]): Promise<void> {
      list = versions.map((version) => release(version))
      const online = createUpdater()
      for (const version of versions) await online.releaseNotes(version)
      await online.flush()
      list = []
      intercept = offline
    }

    it.each([
      ['0.1.99', 19],
      ['0.1.100', 20],
    ])('shows the cached 0.1.80 on the way to %s, with %i missing', async (to, count) => {
      await cacheThenOffline(['0.1.80'])
      const range = await createUpdater().releaseNotesRange(to, { fromVersion: '0.1.79' })
      expect(versionsOf(range)).toEqual(['0.1.80'])
      expect(range.partial).toBe(true)
      expect(range.missing).toHaveLength(count)
      expect(range.missing).toEqual(patches(80 + count, 81))
      expect(range.truncated).toBeUndefined()
    })

    it('takes the newest versions that have notes, and calls older ones not shown', async () => {
      await cacheThenOffline(patches(90, 60).filter((version) => version !== '0.1.85'))
      const range = await createUpdater().releaseNotesRange('0.1.95', { fromVersion: '0.1.50' })
      expect(versionsOf(range)).toEqual(patches(90, 70).filter((v) => v !== '0.1.85'))
      expect(range.missing).toEqual([...patches(95, 91), '0.1.85'])
      expect(range.truncated).toBe(true)
    })
  })

  it('goes on to older versions of the mirror when newer ones are not there', async () => {
    mirror = new Set(patches(97, 40).filter((version) => version !== '0.1.90'))
    intercept = () => new Response('', { status: 502 })
    const range = await createUpdater().releaseNotesRange('0.1.97', { fromVersion: '0.1.38' })
    expect(versionsOf(range)).toEqual(patches(97, 77).filter((v) => v !== '0.1.90'))
    expect(range).toMatchObject({ missing: ['0.1.90'], truncated: true })
    expect(mirrorCalls.some((url) => url.includes('/v0.1.70/'))).toBe(false)
  })
})
