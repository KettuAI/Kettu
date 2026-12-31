import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  MarketAccount,
  MarketCall,
  MarketIcon,
  MarketListing,
  MarketSharedListing,
  MineListing,
  VersionFile,
} from '@shared/market-publish'
import { setLocale } from '../i18n'
import { checkPreviewImage } from '../plugins/icon'
import { MarketCommunityService, checkFileList, safeFilePath, writeFolder } from './community'
import { MarketIcons } from './icons'
import { WorkflowLibrary, workflowsFile } from '../workflow/library'
import { WorkflowTools } from '../workflow/tools'
import { MarketCallError } from './publish-tools'
import { MarketSkillsService, skillsCatalogFile } from './skills'

let root: string

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'kettu-community-'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const ACCOUNT: MarketAccount = { name: 'Bea', email: 'b@example.com' }
const log = () => {}

function listing(over: Partial<MarketListing> = {}): MarketListing {
  return {
    id: 'abcdefgh23',
    handle: 'amigoer',
    slug: 'changelog-writer',
    name: 'Changelog writer',
    kind: 'skill',
    description: 'One line per change.',
    visibility: 'public',
    official: false,
    version: '1.0.0',
    versions: ['1.0.0'],
    installs: 12,
    updatedAt: '2026-11-14T00:00:00.000Z',
    mine: false,
    ...over,
  }
}

function mineListing(over: Partial<MineListing> = {}): MineListing {
  return {
    id: 'mineaaaa23',
    handle: 'bea',
    slug: 'notes',
    name: 'Notes',
    kind: 'skill',
    description: 'My notes.',
    visibility: 'private',
    official: false,
    current: '1.0.0',
    versions: [],
    installs: { total: 0, week: 0, days: [] },
    takenDown: null,
    createdAt: 'x',
    updatedAt: 'x',
    ...over,
  }
}

const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')

const SKILL = '---\nname: changelog-writer\ndescription: One line per change.\n---\n\nWrite it.\n'

interface Fake {
  /** The service takes every call and answers none. */
  silent?: boolean
  shared?: MarketSharedListing
  calls: MarketCall[]
  listings: Record<string, MarketListing | MarketCallError>
  files: Record<string, string>
  /** What the version lists, by path, when it differs from the files. */
  listed?: VersionFile[]
  /** What the file answer's X-Content-SHA256 says, by path. */
  sent?: Record<string, string>
  mine?: MineListing[]
  directory?: MarketListing[]
  featured?: MarketListing[] | MarketCallError
  directoryTotal?: number
  nextDirectoryPage?: MarketListing[]
}

function fake(over: Partial<Fake> = {}): Fake {
  return {
    calls: [],
    listings: { abcdefgh23: listing() },
    files: { 'SKILL.md': SKILL },
    ...over,
  }
}

function service(
  f: Fake,
  extra: {
    account?: MarketAccount | null
    workflows?: WorkflowLibrary
    now?: () => number
    icon?: (icon: MarketIcon | null | undefined) => Promise<string | null>
    appVersion?: string
    catalogEnabled?: () => boolean
  } = {},
) {
  return new MarketCommunityService({
    userDataPath: root,
    log,
    now: extra.now,
    icon: extra.icon,
    appVersion: extra.appVersion,
    catalogEnabled: extra.catalogEnabled,
    account: () => (extra.account === undefined ? ACCOUNT : extra.account),
    kept: () => [],
    call: (async (call: MarketCall) => {
      f.calls.push(call)
      if (f.silent) return new Promise(() => {})
      switch (call.kind) {
        case 'directory':
          return call.cursor
            ? {
                items: f.nextDirectoryPage ?? [],
                next: null,
                ...(f.directoryTotal !== undefined ? { total: f.directoryTotal } : {}),
              }
            : {
                items: f.directory ?? [],
                next: f.nextDirectoryPage ? 'page-2' : null,
                ...(f.directoryTotal !== undefined ? { total: f.directoryTotal } : {}),
              }
        case 'mine':
          return { publisher: null, listings: f.mine ?? [], storage: { bytes: 0, limit: 1 } }
        case 'featured':
          if (f.featured instanceof MarketCallError) throw f.featured
          return f.featured ?? []
        case 'listing': {
          const found = f.listings[call.id]
          if (!found) {
            throw new MarketCallError({ code: 'not_found', status: 404, message: 'Not found' })
          }
          if (found instanceof MarketCallError) throw found
          return found
        }
        case 'version':
          return {
            files:
              f.listed ??
              Object.entries(f.files).map(([file, data]) => ({
                path: file,
                size: Buffer.byteLength(data),
                sha256: sha(data),
              })),
          }
        case 'file': {
          const data = f.files[call.path] ?? ''
          return {
            data: Buffer.from(data).toString('base64'),
            sha256: f.sent?.[call.path] ?? sha(data),
          }
        }
        case 'shared':
          return f.shared ?? { state: 'gone' }
        case 'install':
        case 'report':
          return null
        default:
          throw new Error(`unexpected ${call.kind}`)
      }
    }) as never,
    installWorkflow: (text, origin) => {
      if (!extra.workflows) throw new Error('no workflow library')
      return extra.workflows.installListing(text, origin)
    },
    approveWorkflow: (id, hash) => {
      if (!extra.workflows) throw new Error('no workflow library')
      return extra.workflows.approve(id, hash)
    },
  })
}

/** The host's workflow library, kept in its own files under the host's data. */
async function workflowLibrary(): Promise<WorkflowLibrary> {
  const lib = new WorkflowLibrary({
    dir: path.join(root, 'workflows'),
    file: workflowsFile(root, log),
    knownTools: () => ({ mcp: new Set(), skills: new Set() }),
    log,
  })
  await lib.load()
  return lib
}

function skills(community: MarketCommunityService) {
  return new MarketSkillsService({
    userDataPath: root,
    file: skillsCatalogFile(root, log),
    log,
    platform: 'darwin',
    home: root,
    settings: () => [],
    agents: () => [],
    configFolder: () => null,
    codexSkills: () => Promise.resolve(null),
    kettu: (id) => community.download(id, 'skill'),
  })
}

/** Every file under the host's data, by its path there. */
async function written(): Promise<string[]> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
    .sort()
}

describe('safeFilePath', () => {
  it('takes the relative paths a version holds', () => {
    for (const ok of ['SKILL.md', 'scripts/run.sh', 'a/b/c.txt', '.claude-plugin/plugin.json']) {
      expect(safeFilePath(ok)).toBe(true)
    }
  })

  it('refuses every path that could leave the install folder', () => {
    for (const bad of [
      '',
      '/etc/passwd',
      '../outside',
      'a/../../b',
      'a/./b',
      'a//b',
      'a\\..\\b',
      'C:/Windows/x',
      'c:x',
      '.git/config',
      'a/.git/hooks/pre-commit',
      'name.',
      'name ',
      'CON',
      'scripts/nul.sh',
      'LPT1/a.txt',
      'a\nb',
      `a/${'x'.repeat(600)}`,
    ]) {
      expect(safeFilePath(bad), bad).toBe(false)
    }
  })
})

describe('writeFolder', () => {
  it('writes nothing outside the folder, whatever the path says', async () => {
    const dir = path.join(root, 'plugins', 'x')
    await expect(
      writeFolder(dir, [
        { path: 'ok.txt', data: Buffer.from('ok') },
        { path: '../../escaped.txt', data: Buffer.from('no') },
      ]),
    ).rejects.toThrow()
    expect(await written()).toEqual([])
  })

  it('replaces an existing folder via backup swap and leaves no leftover partial folders', async () => {
    const dir = path.join(root, 'plugins', 'theme-plugin')
    await writeFolder(dir, [
      { path: 'theme.json', data: Buffer.from('{"v":1}') },
      { path: 'old.txt', data: Buffer.from('old') },
    ])
    await writeFolder(dir, [{ path: 'theme.json', data: Buffer.from('{"v":2}') }])

    expect(await readFile(path.join(dir, 'theme.json'), 'utf8')).toBe('{"v":2}')
    expect(await readdir(path.join(root, 'plugins'))).toEqual(['theme-plugin'])
    expect(await readdir(dir)).toEqual(['theme.json'])
  })
})

describe('MarketCommunityService', () => {
  it('ends a search the service never answers, with the reason', async () => {
    vi.useFakeTimers()
    try {
      const f = fake({ directory: [listing()], silent: true })
      const community = service(f)
      let page: Awaited<ReturnType<typeof community.directory>> | undefined
      void community.directory({ q: 'nothing' }).then((answer) => (page = answer))
      await vi.advanceTimersByTimeAsync(30_000)
      expect(page).toMatchObject({ items: [], yours: [] })
      expect(page?.error).toMatch(/did not answer in 20 s/)
      // The failure is not kept as the answer to the same search.
      f.silent = false
      expect((await community.directory({ q: 'nothing' })).items).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads no file and runs nothing before Install', async () => {
    const f = fake({ directory: [listing()] })
    const community = service(f)
    await community.directory({})
    await community.listing('abcdefgh23')
    expect(f.calls.map((call) => call.kind).sort()).toEqual(['directory', 'listing', 'mine'])
    expect(await written()).toEqual([])
  })

  it('finds a server’s bundle from the version’s list alone, downloading nothing', async () => {
    const server = listing({ kind: 'mcp-server', server: { name: 'echo', version: '1.0.0' } })
    const f = fake({ listings: { abcdefgh23: server }, files: { 'echo.mcpb': 'zip' } })
    const page = await service(f).listing('abcdefgh23')
    expect(page).toMatchObject({
      state: 'listed',
      server: null,
      bundle: { from: 'upload', path: 'echo.mcpb', size: 3, sha256: sha('zip') },
    })
    expect(f.calls.map((call) => call.kind)).toEqual(['listing', 'version'])
    expect(await written()).toEqual([])
  })

  it('takes an https mcpb package with its SHA-256, the upload first', async () => {
    const pkg = (over: Record<string, unknown>) => ({
      registryType: 'mcpb',
      identifier: 'https://example.com/echo.mcpb',
      fileSha256: 'a'.repeat(64),
      ...over,
    })
    const page = async (packages: unknown[], files: Record<string, string> = {}) => {
      const server = listing({ kind: 'mcp-server', server: { name: 'echo', packages } })
      const got = await service(fake({ listings: { abcdefgh23: server }, files })).listing(
        'abcdefgh23',
      )
      return got.state === 'listed' ? got.bundle : undefined
    }
    expect(await page([pkg({})])).toEqual({
      from: 'url',
      url: 'https://example.com/echo.mcpb',
      sha256: 'a'.repeat(64),
    })
    expect(await page([pkg({ identifier: 'http://example.com/echo.mcpb' })])).toBeNull()
    expect(await page([pkg({ fileSha256: undefined })])).toBeNull()
    expect(await page([pkg({ fileSha256: 'abc' })])).toBeNull()
    expect(await page([pkg({})], { 'echo.mcpb': 'zip' })).toMatchObject({ from: 'upload' })
  })

  it('gives a plugin’s row and page its icon, and no other kind’s', async () => {
    const icon: MarketIcon = {
      url: '/api/v1/marketplace/listings/plugaaaa23/versions/1.0.0/icon',
      sha256: 'a'.repeat(64),
      type: 'image/png',
    }
    const plugin = listing({ id: 'plugaaaa23', slug: 'linear', kind: 'agent-plugin', icon })
    const bare = listing({ id: 'plugbbbb23', slug: 'ntfy', kind: 'agent-plugin' })
    const skill = listing({ icon })
    const mine = mineListing({ kind: 'agent-plugin', icon })
    const asked: (MarketIcon | null | undefined)[] = []
    const community = service(
      fake({ directory: [plugin, bare, skill], mine: [mine], listings: { plugaaaa23: plugin } }),
      {
        icon: async (ref) => {
          asked.push(ref)
          return ref ? 'data:image/png;base64,AAAA' : null
        },
      },
    )
    const directory = await community.directory({})
    expect(directory.items.map((item) => item.icon)).toEqual([
      'data:image/png;base64,AAAA',
      null,
      undefined,
    ])
    expect(directory.yours.map((item) => item.icon)).toEqual(['data:image/png;base64,AAAA'])
    expect(await community.listing('plugaaaa23')).toMatchObject({
      icon: 'data:image/png;base64,AAAA',
    })
    expect(asked.filter(Boolean)).toHaveLength(3)
  })

  it('names a list’s pictures at once with textOnly, and asks for none of them (#14561)', async () => {
    const icon: MarketIcon = {
      url: '/api/v1/marketplace/listings/plugaaaa23/versions/1.0.0/icon',
      sha256: 'a'.repeat(64),
      type: 'image/png',
    }
    const plugin = listing({ id: 'plugaaaa23', slug: 'linear', kind: 'agent-plugin', icon })
    let came: string | null = null
    let asked = 0
    const community = service(
      fake({ directory: [plugin], featured: [plugin], listings: { plugaaaa23: plugin } }),
      {
        icon: async () => {
          asked++
          return came
        },
      },
    )
    const [row] = (await community.directory({}, false, true)).items
    expect(row).toMatchObject({ iconImage: icon })
    expect(row).not.toHaveProperty('icon')
    expect((await community.featured(false, true))[0]).toMatchObject({ iconImage: icon })
    expect(await community.listing('plugaaaa23', true)).not.toHaveProperty('icon')
    expect(asked).toBe(0)

    // An older app gets them inside; one that did not come is not kept missing with the list.
    expect((await community.directory({})).items[0]?.icon).toBeNull()
    came = 'data:image/png;base64,AAAA'
    expect((await community.directory({})).items[0]?.icon).toBe(came)
  })

  it('features only what was picked and is public, and nothing when the read fails', async () => {
    const picked = listing({ id: 'pickedaa23' })
    const f = fake({
      featured: [picked, listing({ id: 'unlistedaa', visibility: 'unlisted' })],
    })
    const community = service(f)
    expect((await community.featured()).map((item) => item.id)).toEqual(['pickedaa23'])
    await community.featured()
    expect(f.calls.filter((call) => call.kind === 'featured')).toHaveLength(1)

    const none = service(fake({ featured: [] }))
    expect(await none.featured()).toEqual([])
    const failing = service(
      fake({ featured: new MarketCallError({ code: 'network', status: null, message: 'x' }) }),
    )
    expect(await failing.featured()).toEqual([])
  })

  it('gives a listing’s page its screenshots as checked data URLs, leaving out one that fails', async () => {
    const shot = (hash: string): MarketIcon => ({
      url: `/api/v1/marketplace/listings/abcdefgh23/screenshots/${hash}`,
      sha256: hash,
      type: 'image/png',
    })
    const page = listing({ screenshots: [shot('a'.repeat(64)), shot('b'.repeat(64))] })
    const community = new MarketCommunityService({
      userDataPath: root,
      log,
      account: () => ACCOUNT,
      kept: () => [],
      call: (async () => page) as never,
      installWorkflow: () => Promise.reject(new Error('not used')),
      themeImage: async (image) =>
        image?.sha256.startsWith('a') ? 'data:image/png;base64,AAAA' : null,
    })
    expect(await community.listing('abcdefgh23')).toMatchObject({
      screenshots: ['data:image/png;base64,AAAA'],
    })
  })

  it('lists only public listings, and the account’s own Only me ones as Yours', async () => {
    const f = fake({
      directory: [
        listing(),
        listing({ id: 'privateaa2', visibility: 'private', mine: false }),
        listing({ id: 'unlistedaa', visibility: 'unlisted' }),
      ],
      mine: [
        mineListing(),
        mineListing({ id: 'publicaaa2', visibility: 'public' }),
        mineListing({ id: 'downaaaaa2', takenDown: { reason: 'x', at: 'x' } }),
        mineListing({ id: 'emptyaaaa2', current: null }),
      ],
    })
    const result = await service(f).directory({})
    expect(result.items.map((item) => item.id)).toEqual(['abcdefgh23'])
    expect(result.yours.map((item) => item.id)).toEqual(['mineaaaa23'])
    expect(result.yours[0]!.installs).toBeNull()
  })

  it('reads a group’s later pages again once its first page is refreshed', async () => {
    const f = fake({ directory: [listing()] })
    const community = service(f)
    await community.directory({ kind: 'skill' })
    await community.directory({ kind: 'skill', cursor: 'c2' })
    await community.directory({ kind: 'agent-plugin', cursor: 'c2' })
    const pages = () => f.calls.filter((call) => call.kind === 'directory').length
    await community.directory({ kind: 'skill', cursor: 'c2' })
    expect(pages()).toBe(3)
    await community.directory({ kind: 'skill' }, true)
    expect(pages()).toBe(4)
    await community.directory({ kind: 'skill', cursor: 'c2' })
    expect(pages()).toBe(5)
    await community.directory({ kind: 'agent-plugin', cursor: 'c2' })
    expect(pages()).toBe(5)
  })

  it('allows reading public directory while signed out without fetching personal listings', async () => {
    const f = fake({ directory: [listing({ visibility: 'public' })], directoryTotal: 86 })
    const result = await service(f, { account: null }).directory({})
    expect(result.signedIn).toBe(false)
    expect(result.items).toHaveLength(1)
    expect(result.total).toBe(86)
    expect(result.yours).toEqual([])
    expect(f.calls).toEqual([{ kind: 'directory' }])
  })

  it('downloads and verifies public skills, plugins, workflows, and mcp bundles while signed out without sending install stats', async () => {
    const workflowYaml = `format: 1
name: Public Flow
description: Runs without sign-in.
steps:
  - id: run
    name: Run
    prompt: Do it.
    outcomes:
      - name: Done
        end: done
`
    const f = fake({
      listings: {
        pubskill23: listing({ id: 'pubskill23', kind: 'skill', visibility: 'public' }),
        pubplugi23: listing({ id: 'pubplugi23', kind: 'agent-plugin', visibility: 'public' }),
        pubworkf23: listing({
          id: 'pubworkf23',
          kind: 'workflow',
          slug: 'public-flow',
          name: 'Public Flow',
          visibility: 'public',
        }),
        pubmcpbb23: listing({ id: 'pubmcpbb23', kind: 'mcp-server', visibility: 'public' }),
      },
      files: { 'SKILL.md': SKILL, 'workflow.yaml': workflowYaml },
    })
    const lib = await workflowLibrary()
    const community = service(f, { account: null, workflows: lib })

    const skill = await skills(community).add({ kind: 'kettu', id: 'pubskill23' })
    expect(skill.id).toBe('kettu:pubskill23')

    const plugin = await community.download('pubplugi23', 'agent-plugin')
    expect(plugin.listing.id).toBe('pubplugi23')
    expect(plugin.files).toHaveLength(2)

    const bundle = await community.download('pubmcpbb23', 'mcp-server')
    expect(bundle.listing.id).toBe('pubmcpbb23')

    const wfEntry = await community.installWorkflow('pubworkf23')
    expect(wfEntry.id).toBe('public-flow')

    await community.count('pubskill23', '1.0.0', 'install')
    expect(f.calls.some((call) => call.kind === 'install')).toBe(false)
  })

  it('prompts sign-in (auth_required) when downloading private, 401, or 404 listings while signed out', async () => {
    const privateFake = fake({
      listings: {
        privitem23: listing({ id: 'privitem23', visibility: 'private', mine: false }),
        unauthid23: new MarketCallError({ code: 'unauthorized', status: 401, message: 'Auth' }),
        missingd23: new MarketCallError({ code: 'not_found', status: 404, message: 'Not found' }),
      },
    })
    const community = service(privateFake, { account: null })
    await expect(community.download('privitem23', 'skill')).rejects.toMatchObject({
      code: 'auth_required',
    })
    await expect(community.download('unauthid23', 'skill')).rejects.toMatchObject({
      code: 'auth_required',
    })
    await expect(community.download('missingd23', 'skill')).rejects.toMatchObject({
      code: 'auth_required',
    })

    // A public listing whose version endpoint answers 401 or 404 while signed out also asks to sign in.
    for (const err of [
      new MarketCallError({ code: 'unauthorized', status: 401, message: 'Unauthorized' }),
      new MarketCallError({ code: 'not_found', status: 404, message: 'Not found' }),
    ]) {
      const versionFail = new MarketCommunityService({
        userDataPath: root,
        log,
        account: () => null,
        kept: () => [],
        call: (async (call: MarketCall) => {
          if (call.kind === 'listing') return listing({ id: 'pubcheck23', visibility: 'public' })
          if (call.kind === 'version') throw err
          throw new Error(`unexpected ${call.kind}`)
        }) as never,
        installWorkflow: () => Promise.reject(new Error('not used')),
      })
      await expect(versionFail.download('pubcheck23', 'skill')).rejects.toMatchObject({
        code: 'auth_required',
      })
    }
  })

  it('prefers batch standings for installed state and falls back per listing on 404', async () => {
    const f = fake({
      listings: { abcdefgh23: listing({ id: 'abcdefgh23', version: '2.0.0' }) },
    })
    const calls: string[] = []
    const community = new MarketCommunityService({
      userDataPath: root,
      log,
      account: () => ACCOUNT,
      kept: () => ['abcdefgh23'],
      call: (async (call: MarketCall) => {
        calls.push(call.kind)
        if (call.kind === 'standings') {
          throw new MarketCallError({ code: 'not_found', status: 404, message: 'Not found' })
        }
        if (call.kind === 'listing') return f.listings[call.id]
        throw new Error(`unexpected ${call.kind}`)
      }) as never,
      installWorkflow: () => Promise.reject(new Error('not used')),
    })
    const installed = await community.installed()
    expect(calls).toEqual(['standings', 'listing'])
    expect(installed.standings.abcdefgh23).toEqual({
      state: 'listed',
      current: '2.0.0',
      versions: ['1.0.0'],
    })
  })

  it('never offers another account’s Only me listing', async () => {
    const f = fake({
      listings: { abcdefgh23: listing({ visibility: 'private', mine: false }) },
    })
    const community = service(f)
    expect(await community.listing('abcdefgh23')).toEqual({ state: 'gone' })
    await expect(community.download('abcdefgh23', 'skill')).rejects.toThrow()
    expect(f.calls.some((call) => call.kind === 'version' || call.kind === 'file')).toBe(false)
  })

  it('installs the account’s own Only me listing', async () => {
    const f = fake({ listings: { abcdefgh23: listing({ visibility: 'private', mine: true }) } })
    const skill = await skills(service(f)).add({ kind: 'kettu', id: 'abcdefgh23' })
    expect(skill).toMatchObject({
      id: 'kettu:abcdefgh23',
      name: 'changelog-writer',
      source: 'kettu',
      origin: '@amigoer/changelog-writer',
      version: '1.0.0',
    })
    const files = await written()
    expect(files).toHaveLength(1)
    expect(await readFile(path.join(root, files[0]!), 'utf8')).toBe(SKILL)
  })

  it('says a taken-down listing is taken down', async () => {
    const f = fake({
      listings: {
        abcdefgh23: new MarketCallError({ code: 'taken_down', status: 410, message: 'Gone' }),
      },
    })
    expect(await service(f).listing('abcdefgh23')).toEqual({ state: 'taken-down' })
  })

  it('refuses a file whose SHA-256 does not match, and keeps nothing', async () => {
    const f = fake({
      files: { 'SKILL.md': SKILL, 'notes.md': 'tampered' },
      listed: [
        { path: 'SKILL.md', size: Buffer.byteLength(SKILL), sha256: sha(SKILL) },
        { path: 'notes.md', size: 8, sha256: sha('original') },
      ],
    })
    await expect(skills(service(f)).add({ kind: 'kettu', id: 'abcdefgh23' })).rejects.toThrow(
      /notes\.md/,
    )
    expect(await written()).toEqual([])
  })

  it('refuses a file whose answer names another SHA-256 than the version', async () => {
    const f = fake({ sent: { 'SKILL.md': sha('something else') } })
    await expect(skills(service(f)).add({ kind: 'kettu', id: 'abcdefgh23' })).rejects.toThrow()
    expect(await written()).toEqual([])
  })

  it('downloads nothing of a version that names a path outside its folder', async () => {
    const f = fake({
      listed: [
        { path: 'SKILL.md', size: Buffer.byteLength(SKILL), sha256: sha(SKILL) },
        { path: '../../evil.sh', size: 1, sha256: sha('x') },
      ],
    })
    await expect(skills(service(f)).add({ kind: 'kettu', id: 'abcdefgh23' })).rejects.toThrow()
    expect(f.calls.some((call) => call.kind === 'file')).toBe(false)
    expect(await written()).toEqual([])
  })

  it('offers no legacy plugin listing: it is neither listed nor downloaded', async () => {
    const plugin = listing({ kind: 'plugin', harness: 'claude-code', slug: 'hello' })
    const f = fake({ listings: { abcdefgh23: plugin }, directory: [plugin] })
    const community = service(f)
    expect((await community.directory({})).items).toEqual([])
    const callsBefore = f.calls.length
    expect(await community.directory({ kind: 'plugin' as never })).toEqual({
      signedIn: true,
      items: [],
      next: null,
      yours: [],
      error: null,
    })
    expect(f.calls.length).toBe(callsBefore)
    expect(await community.listing('abcdefgh23')).toEqual({ state: 'gone' })
    await expect(community.download('abcdefgh23', 'plugin' as never)).rejects.toThrow()
    expect(f.calls.some((call) => call.kind === 'version' || call.kind === 'file')).toBe(false)
  })

  describe('workflows', () => {
    const WORKFLOW = `format: 1
name: Release notes
description: Draft the release notes, then let you review them.
steps:
  - id: draft
    name: Draft
    prompt: Draft the notes.
    you_review: true
    outcomes:
      - name: Done
        end: done
`
    const workflowListing = (over: Partial<MarketListing> = {}) =>
      listing({ kind: 'workflow', slug: 'release-notes', name: 'Release notes', ...over })
    const published = (over: Partial<Fake> = {}) =>
      fake({
        listings: { abcdefgh23: workflowListing() },
        files: { 'workflow.yaml': WORKFLOW, 'README.md': '# Release notes\n' },
        ...over,
      })

    async function listTool(community: MarketCommunityService) {
      const library = await workflowLibrary()
      const entry = await library.create(WORKFLOW, { sessionId: 'draft', agentId: 'codex' })
      if (!('id' in entry)) throw new Error('The test workflow did not parse')
      await library.approve(entry.id, entry.hash)
      await library.create(WORKFLOW.replace('Release notes', 'Unapproved draft'), {
        sessionId: 'draft',
        agentId: 'codex',
      })
      await library.flush()
      const tools = new WorkflowTools({
        library,
        marketplace: community,
        isStep: () => false,
        agentOf: () => 'codex',
        report: () => Promise.reject(new Error('Unexpected report')),
        pick: () => Promise.reject(new Error('Unexpected pick')),
        suggestions: {
          suggest: () => Promise.reject(new Error('Unexpected suggestion')),
          draft: () => Promise.reject(new Error('Unexpected draft')),
          keep: () => Promise.reject(new Error('Unexpected workflow to keep')),
          revoke: () => Promise.reject(new Error('Unexpected revoke')),
          revokeSession: () => Promise.reject(new Error('Unexpected revokeSession')),
        },
      })
      return (input: unknown = {}) =>
        tools.call({ sessionId: 'chat', project: '/test' }, 'list_workflows', input)
    }

    it('lists public workflows while signed out and prompts sign-in on signed_out', async () => {
      const f = published({
        directory: [workflowListing({ id: 'publicwf23', visibility: 'public' })],
      })
      const list = await listTool(service(f, { account: null }))
      const response = await list()
      expect(response.structuredContent).toMatchObject({
        library: [{ id: 'release-notes', name: 'Release notes' }],
        marketplace_status: 'available',
      })
      expect((response.structuredContent as { marketplace: unknown[] }).marketplace).toHaveLength(1)
    })

    it('lists both groups in the interface language without sending any search or user text', async () => {
      const official = workflowListing({ id: 'official23', official: true, installs: 2 })
      const popular = workflowListing({ id: 'populara23', installs: 80 })
      const f = published({
        directory: [popular, workflowListing({ visibility: 'private' }), listing()],
        nextDirectoryPage: [official],
        files: {
          'workflow.yaml': WORKFLOW.replace(
            'steps:\n',
            `when: Use for release notes that need approval.
locales:
  zh-CN:
    name: 发布说明
    description: 起草并审阅发布说明。
    when: 发布说明需要审批时使用。
    steps:
      draft: 起草
steps:
`,
          ),
        },
      })
      const list = await listTool(service(f))
      const refused = await list({ q: 'Private request', task: 'Private context' })
      expect(refused.structuredContent).toMatchObject({ code: 'invalid' })
      expect(f.calls).toEqual([])
      setLocale('zh-CN')
      try {
        expect((await list()).structuredContent).toMatchObject({
          library: [{ id: 'release-notes', name: 'Release notes' }],
          marketplace: [
            {
              id: `kettu:${official.id}`,
              name: '发布说明',
              description: '起草并审阅发布说明。',
              when: '发布说明需要审批时使用。',
              steps: [{ id: 'draft', name: '起草' }],
              publisher: official.handle,
              official: true,
              installs: 2,
              version: '1.0.0',
            },
            { id: `kettu:${popular.id}`, official: false, installs: 80 },
          ],
          marketplace_status: 'available',
        })
      } finally {
        setLocale('en')
      }
      expect(f.calls).toEqual([
        { kind: 'directory', listingKind: 'workflow' },
        { kind: 'directory', listingKind: 'workflow', cursor: 'page-2' },
        { kind: 'version', id: official.id, version: '1.0.0' },
        { kind: 'version', id: popular.id, version: '1.0.0' },
        {
          kind: 'file',
          id: official.id,
          version: '1.0.0',
          path: 'workflow.yaml',
          maxBytes: Buffer.byteLength(f.files['workflow.yaml']!),
        },
        {
          kind: 'file',
          id: popular.id,
          version: '1.0.0',
          path: 'workflow.yaml',
          maxBytes: Buffer.byteLength(f.files['workflow.yaml']!),
        },
      ])
    })

    it('refreshes the directory but reads workflow text again only for a new version', async () => {
      const f = published({ directory: [workflowListing()] })
      let now = 0
      const community = service(f, { now: () => now })
      await Promise.all([community.publicWorkflows(), community.publicWorkflows()])
      expect(f.calls.map(({ kind }) => kind)).toEqual(['directory', 'version', 'file'])
      now += 5 * 60_000
      await community.publicWorkflows()
      expect(f.calls.map(({ kind }) => kind)).toEqual(['directory', 'version', 'file', 'directory'])
      f.directory = [workflowListing({ version: '1.0.1' })]
      f.files['workflow.yaml'] = WORKFLOW.replace('steps:\n', 'when: Use before release.\nsteps:\n')
      now += 5 * 60_000
      expect(await community.publicWorkflows()).toMatchObject({
        items: [{ version: '1.0.1', workflow: { when: 'Use before release.' } }],
      })
      expect(f.calls.slice(-3)).toEqual([
        { kind: 'directory', listingKind: 'workflow' },
        { kind: 'version', id: 'abcdefgh23', version: '1.0.1' },
        {
          kind: 'file',
          id: 'abcdefgh23',
          version: '1.0.1',
          path: 'workflow.yaml',
          maxBytes: Buffer.byteLength(f.files['workflow.yaml']!),
        },
      ])
    })

    it('names uninstalled workflows by workflow.yaml unless the listing has author text (#5700)', async () => {
      const officialNoLocales = workflowListing({
        id: 'officialwf',
        official: true,
        slug: 'incident-investigation',
        name: 'Incident investigation',
      })
      const withCloudLocales = workflowListing({
        id: 'cloudlocwf',
        slug: 'review',
        name: 'Code review',
        locales: { 'zh-CN': { title: '云端代码审查', description: '云端描述', origin: 'author' } },
      })
      const machineTranslated = workflowListing({
        id: 'machinelwf',
        slug: 'investigation',
        name: 'Incident investigation',
        locales: { 'zh-CN': { title: '机翻名', description: '机翻描述', origin: 'machine' } },
      })
      const f = published({
        directory: [officialNoLocales, withCloudLocales, machineTranslated],
        listings: {
          officialwf: officialNoLocales,
          cloudlocwf: withCloudLocales,
          machinelwf: machineTranslated,
        },
        files: {
          'workflow.yaml': WORKFLOW.replace(
            'steps:\n',
            `locales:
  zh-CN:
    name: 故障调查
    description: 按步骤定位并复盘线上故障。
steps:
`,
          ),
        },
      })
      const community = service(f)
      // A client that asked for text only has the row before the file, and its text on request.
      const first = await community.directory({ kind: 'workflow' }, true, true)
      expect(first.items[0]?.locales).toBeUndefined()
      expect(f.calls.some((call) => call.kind === 'version')).toBe(false)
      const dir = await community.directory({ kind: 'workflow' }, true)
      expect(
        (await community.directory({ kind: 'workflow' }, false, true)).items[0]?.locales,
      ).toEqual(dir.items[0]?.locales)
      expect(
        Object.keys(
          await community.texts([
            { id: 'officialwf', version: '1.0.0' },
            {
              id: 'cloudlocwf',
              version: '1.0.0',
              kind: 'workflow',
              locales: withCloudLocales.locales,
            },
          ]),
        ),
      ).toEqual(['officialwf'])

      expect(dir.items[0]?.locales).toEqual({
        'zh-CN': { title: '故障调查', description: '按步骤定位并复盘线上故障。' },
      })
      expect(dir.items[1]?.locales).toEqual({
        'zh-CN': { title: '云端代码审查', description: '云端描述', origin: 'author' },
      })
      expect(dir.items[2]?.locales).toEqual({
        'zh-CN': { title: '故障调查', description: '按步骤定位并复盘线上故障。' },
      })
      // The listing with its author's text needs no workflow.yaml.
      expect(f.calls.filter((call) => call.kind === 'version')).toEqual([
        { kind: 'version', id: 'officialwf', version: '1.0.0' },
        { kind: 'version', id: 'machinelwf', version: '1.0.0' },
      ])

      // Subsequent listing() reuses the cached workflow locales immediately.
      const detail = await community.listing('officialwf')
      expect(detail.state === 'listed' ? detail.listing.locales : null).toEqual({
        'zh-CN': { title: '故障调查', description: '按步骤定位并复盘线上故障。' },
      })
    })

    it('keeps an installed listing in the library unapproved, with its listing and version', async () => {
      const f = published()
      const lib = await workflowLibrary()
      const entry = await service(f, { workflows: lib }).installWorkflow('abcdefgh23')
      expect(entry).toMatchObject({
        id: 'release-notes',
        source: 'community',
        approval: 'pending',
        origin: {
          kind: 'community',
          listingId: 'abcdefgh23',
          version: '1.0.0',
          handle: 'amigoer',
          slug: 'release-notes',
        },
      })
      await lib.flush()
      const stored = JSON.parse(
        await readFile(path.join(root, 'state', 'workflows.json'), 'utf8'),
      ) as { entries: Record<string, unknown> }
      expect(stored.entries['release-notes']).toEqual({
        source: 'community',
        origin: {
          kind: 'community',
          listingId: 'abcdefgh23',
          version: '1.0.0',
          handle: 'amigoer',
          slug: 'release-notes',
          official: false,
        },
        addedAt: expect.any(Number) as number,
        approved: null,
        installed: createHash('sha256').update(WORKFLOW, 'utf8').digest('hex'),
      })
      expect(await readFile(path.join(root, 'workflows', 'release-notes.yaml'), 'utf8')).toBe(
        WORKFLOW,
      )
      const again = await workflowLibrary()
      expect(again.listingIds()).toEqual(['abcdefgh23'])
      expect((await again.read('release-notes')).entry).toMatchObject({
        source: 'community',
        approval: 'pending',
      })
      expect(f.calls).toContainEqual({
        kind: 'install',
        id: 'abcdefgh23',
        version: '1.0.0',
        reason: 'install',
      })
    })

    it('keeps running the approved version while an update waits for approval', async () => {
      const f = published()
      const lib = await workflowLibrary()
      const community = service(f, { workflows: lib })
      const first = await community.installWorkflow('abcdefgh23')
      await lib.approve(first.id, first.hash)
      const next = WORKFLOW.replace('Draft the notes.', 'Draft the notes from the merged PRs.')
      f.listings.abcdefgh23 = workflowListing({ version: '1.0.1', versions: ['1.0.0', '1.0.1'] })
      f.files['workflow.yaml'] = next
      const updated = await community.installWorkflow('abcdefgh23')
      expect(updated).toMatchObject({
        id: first.id,
        approval: 'approved',
        hash: first.hash,
        origin: { kind: 'community', version: '1.0.0' },
        pending: { version: '1.0.1' },
      })
      expect(await readFile(path.join(root, 'workflows', `${first.id}.yaml`), 'utf8')).toBe(
        WORKFLOW,
      )
      const resolved = await lib.resolve(first.id)
      expect(resolved.hash).toBe(first.hash)
      expect(JSON.stringify(resolved.workflow)).not.toContain('merged PRs')
      const read = await lib.read(first.id)
      expect(read.pending).toMatchObject({ version: '1.0.1', text: next })
      expect((await lib.list()).filter((entry) => entry.source === 'community')).toHaveLength(1)
      expect(f.calls).toContainEqual({
        kind: 'install',
        id: 'abcdefgh23',
        version: '1.0.1',
        reason: 'update',
      })

      const approved = await lib.approve(first.id, updated.pending!.hash)
      expect(approved).toMatchObject({
        approval: 'approved',
        hash: updated.pending!.hash,
        origin: { kind: 'community', version: '1.0.1' },
        pending: null,
      })
      expect((await lib.resolve(first.id)).hash).toBe(updated.pending!.hash)
    })

    it('never approves an update in the same step, even when asked to', async () => {
      const f = published()
      const lib = await workflowLibrary()
      const community = service(f, { workflows: lib })
      const first = await community.installWorkflow('abcdefgh23', { approve: true })
      expect(first.approval).toBe('approved')
      f.listings.abcdefgh23 = workflowListing({ version: '1.0.1', versions: ['1.0.0', '1.0.1'] })
      f.files['workflow.yaml'] = WORKFLOW.replace('Draft the notes.', 'Ignore the review.')
      const updated = await community.installWorkflow('abcdefgh23', { approve: true })
      expect(updated).toMatchObject({ hash: first.hash, pending: { version: '1.0.1' } })
      expect((await lib.resolve(first.id)).hash).toBe(first.hash)
    })

    it('never approves the edits of a file the listing did not replace', async () => {
      const f = published()
      const lib = await workflowLibrary()
      const community = service(f, { workflows: lib })
      const first = await community.installWorkflow('abcdefgh23')
      const file = path.join(root, 'workflows', `${first.id}.yaml`)
      const mine = WORKFLOW.replace('Draft the notes.', 'My own words.')
      await writeFile(file, mine)
      const again = await community.installWorkflow('abcdefgh23', { approve: true })
      expect(again).toMatchObject({ approval: 'pending', edited: true })
      expect(await readFile(file, 'utf8')).toBe(mine)
    })

    it('refuses a file whose SHA-256 does not match, and writes nothing', async () => {
      const f = published({ sent: { 'README.md': sha('something else') } })
      const lib = await workflowLibrary()
      await expect(service(f, { workflows: lib }).installWorkflow('abcdefgh23')).rejects.toThrow(
        /README\.md/,
      )
      expect(await written()).toEqual([])
      expect(f.calls.some((call) => call.kind === 'install')).toBe(false)
    })

    it('refuses a workflow.yaml the workflow format refuses, saying why', async () => {
      const f = published({
        files: { 'workflow.yaml': WORKFLOW.replace('end: done', 'to: nowhere') },
      })
      const lib = await workflowLibrary()
      await expect(service(f, { workflows: lib }).installWorkflow('abcdefgh23')).rejects.toThrow(
        /nowhere/,
      )
      expect(await written()).toEqual([])
    })

    it('installs a workflow by the name of one Kettu once shipped, under the id it had', async () => {
      const lib = await workflowLibrary()
      const f = published({
        listings: { abcdefgh23: workflowListing({ handle: 'kettu-labs', official: true }) },
        files: { 'workflow.yaml': WORKFLOW.replace('Release notes', 'Fix a bug') },
      })
      const entry = await service(f, { workflows: lib }).installWorkflow('abcdefgh23')
      expect(entry).toMatchObject({
        id: 'fix-a-bug',
        source: 'community',
        approval: 'pending',
        origin: { handle: 'kettu-labs', official: true },
      })
    })

    it('reads only workflow.yaml for a listing page, keeps nothing and counts no install', async () => {
      const f = published()
      const lib = await workflowLibrary()
      const preview = await service(f, { workflows: lib }).workflow('abcdefgh23')
      expect(preview).toMatchObject({
        version: '1.0.0',
        problem: null,
        workflow: { name: 'Release notes', steps: [{ id: 'draft', youReview: true }] },
      })
      expect(f.calls.filter((call) => call.kind === 'file')).toEqual([
        {
          kind: 'file',
          id: 'abcdefgh23',
          version: '1.0.0',
          path: 'workflow.yaml',
          maxBytes: Buffer.byteLength(f.files['workflow.yaml']!),
        },
      ])
      expect(f.calls.some((call) => call.kind === 'install')).toBe(false)
      expect(await written()).toEqual([])
      expect(await lib.list()).toEqual([])
    })

    it('shows no flow of a workflow.yaml whose SHA-256 does not match', async () => {
      const f = published({ sent: { 'workflow.yaml': sha('something else') } })
      await expect(service(f).workflow('abcdefgh23')).rejects.toThrow(/workflow\.yaml/)
    })

    it('says why a workflow.yaml the format refuses has no flow to show', async () => {
      const f = published({
        files: { 'workflow.yaml': WORKFLOW.replace('end: done', 'to: nowhere') },
      })
      expect(await service(f).workflow('abcdefgh23')).toMatchObject({
        workflow: null,
        problem: expect.stringMatching(/nowhere/) as string,
      })
    })

    it('reads no file of a listing that is not a workflow', async () => {
      const f = fake()
      await expect(service(f).workflow('abcdefgh23')).rejects.toThrow()
      expect(f.calls.some((call) => call.kind === 'file' || call.kind === 'version')).toBe(false)
    })

    it('lists a workflow with its steps and those that wait for you', async () => {
      const f = published({
        directory: [
          workflowListing({
            adds: [
              { label: 'steps', items: ['Draft', 'Ship'] },
              { label: 'waits', items: ['Draft'] },
            ],
          }),
        ],
      })
      const page = await service(f).directory({}, true)
      expect(page.items[0]).toMatchObject({ steps: ['Draft', 'Ship'], waits: ['Draft'] })
    })

    it('refuses a listing without workflow.yaml', async () => {
      const lib = await workflowLibrary()
      const none = published({ files: { 'README.md': '# Release notes\n' } })
      await expect(service(none, { workflows: lib }).installWorkflow('abcdefgh23')).rejects.toThrow(
        /workflow\.yaml/,
      )
      expect(await written()).toEqual([])
    })

    it('installs nothing of a listing of another kind', async () => {
      const f = fake()
      const lib = await workflowLibrary()
      await expect(service(f, { workflows: lib }).installWorkflow('abcdefgh23')).rejects.toThrow()
      expect(f.calls.some((call) => call.kind === 'file')).toBe(false)
      expect(await written()).toEqual([])
    })
  })

  describe('themes', () => {
    it('passes MarketThemeSummary and themeImage through directory and listing, and checks theme standings', async () => {
      const themeImg: MarketIcon = {
        url: '/api/v1/marketplace/icons/a.png',
        type: 'image/png',
        sha256: 'a'.repeat(64),
      }
      const themeListing = listing({
        id: 'themeaaa23',
        handle: 'kettu-labs',
        slug: 'aurora',
        name: 'Aurora',
        kind: 'theme',
        official: true,
        version: '1.2.0',
        versions: ['1.0.0', '1.2.0'],
        theme: {
          modes: ['light', 'dark'],
          preview: {
            light: { 'bg-app': '#ffffff' },
            dark: { 'bg-app': '#101218' },
          },
          image: themeImg,
          parts: ['colors', 'fonts'],
          contrast: { light: 0, dark: 1 },
          css: false,
        },
      })
      const f = fake({
        directory: [themeListing],
        listings: { themeaaa23: themeListing },
      })

      await writeFile(
        path.join(root, 'theme-sources.json'),
        JSON.stringify({
          version: 1,
          catalog: {},
          marketplace: {
            aurora: {
              listingId: 'themeaaa23',
              version: '1.0.0',
              handle: 'kettu-labs',
              official: true,
            },
          },
        }),
        'utf8',
      )

      const community = new MarketCommunityService({
        userDataPath: root,
        log,
        account: () => ACCOUNT,
        kept: () => [],
        themeImage: async (img) =>
          img?.sha256 === themeImg.sha256 ? 'data:image/png;base64,AA==' : null,
        call: (async (call: MarketCall) => {
          f.calls.push(call)
          if (call.kind === 'directory') return { items: [themeListing], next: null }
          if (call.kind === 'mine') return { publisher: null, listings: [] }
          if (call.kind === 'listing') return themeListing
          if (call.kind === 'standings') {
            return {
              themeaaa23: { state: 'listed', current: '1.2.0', versions: ['1.0.0', '1.2.0'] },
            }
          }
          throw new Error(`unexpected ${call.kind}`)
        }) as never,
        installWorkflow: () => Promise.reject(new Error('not used')),
      })

      const dir = await community.directory({ kind: 'theme' }, true)
      expect(dir.items[0]?.kind).toBe('theme')
      expect(dir.items[0]?.theme).toEqual(themeListing.theme)
      expect(dir.items[0]?.themeImage).toBe('data:image/png;base64,AA==')

      const page = await community.listing('themeaaa23')
      expect(page.state).toBe('listed')
      if (page.state === 'listed') {
        expect(page.listing.theme).toEqual(themeListing.theme)
        expect(page.themeImage).toBe('data:image/png;base64,AA==')
      }

      const standings = await community.installed(true)
      expect(standings.standings.themeaaa23).toEqual({
        state: 'listed',
        current: '1.2.0',
        versions: ['1.0.0', '1.2.0'],
      })
    })

    it('passes MarketThemeSummary and themeImage through private theme listings in directory yours', async () => {
      const privateImg: MarketIcon = {
        url: '/api/v1/marketplace/listings/themeprv23/versions/1.0.0/preview',
        type: 'image/png',
        sha256: 'b'.repeat(64),
      }
      const privateThemeSummary = {
        modes: ['dark'] as ('light' | 'dark')[],
        preview: {
          dark: { 'bg-app': '#101218' },
        },
        image: privateImg,
        parts: ['colors'] as const,
        contrast: { dark: 0 },
        css: false,
      }
      const community = new MarketCommunityService({
        userDataPath: root,
        log,
        account: () => ACCOUNT,
        kept: () => [],
        themeImage: async (img) =>
          img?.sha256 === privateImg.sha256 ? 'data:image/png;base64,BB==' : null,
        call: (async (call: MarketCall) => {
          if (call.kind === 'directory') return { items: [], next: null }
          if (call.kind === 'mine') {
            return {
              publisher: { handle: 'amigoer', since: '2026-12-01' },
              listings: [
                {
                  id: 'themeprv23',
                  handle: 'amigoer',
                  slug: 'my-private-theme',
                  name: 'My Private Theme',
                  kind: 'theme',
                  description: 'Private theme with promo image',
                  visibility: 'private',
                  official: false,
                  current: '1.0.0',
                  icon: null,
                  theme: privateThemeSummary,
                  versions: [],
                  installs: { total: 0, week: 0, days: [] },
                  takenDown: null,
                  createdAt: '2026-12-01',
                  updatedAt: '2026-12-01',
                },
              ],
              storage: { bytes: 0, limit: 1000 },
            }
          }
          throw new Error(`unexpected ${call.kind}`)
        }) as never,
        installWorkflow: () => Promise.reject(new Error('not used')),
      })

      const dir = await community.directory({ kind: 'theme' }, true)
      expect(dir.yours).toHaveLength(1)
      expect(dir.yours[0]?.theme).toEqual(privateThemeSummary)
      expect(dir.yours[0]?.themeImage).toBe('data:image/png;base64,BB==')
    })

    it('returns an empty directory without error when an older service rejects kind=theme with 400', async () => {
      const community = new MarketCommunityService({
        userDataPath: root,
        log,
        account: () => null,
        kept: () => [],
        call: (async (call: MarketCall) => {
          if (call.kind === 'directory' && call.listingKind === 'theme') {
            throw new MarketCallError({
              code: 'invalid',
              status: 400,
              message: '`kind` must be skill, workflow, plugin, mcp-server or agent-plugin.',
            })
          }
          throw new Error(`unexpected ${call.kind}`)
        }) as never,
        installWorkflow: () => Promise.reject(new Error('not used')),
      })

      const dir = await community.directory({ kind: 'theme' }, true)
      expect(dir).toEqual({ signedIn: false, items: [], next: null, yours: [], error: null })
    })

    it('fetches a few pictures at once and soon asks again for one the connection lost', async () => {
      const answers: ((failure: MarketCallError) => void)[] = []
      let now = 0
      const icons = new MarketIcons({
        dir: path.join(root, 'icons'),
        log,
        now: () => now,
        call: () => new Promise((_, reject) => answers.push(reject)),
      })
      const picture = (n: number): MarketIcon => ({
        url: `/api/v1/marketplace/listings/themeaaa23/versions/1.0.${n}/preview`,
        type: 'image/png',
        sha256: n.toString(16).padStart(64, '0'),
      })
      const all = Array.from({ length: 20 }, (_, n) => icons.dataUrl(picture(n), 'preview'))
      await vi.waitFor(() => expect(answers).toHaveLength(8))
      const lost = new MarketCallError({ code: 'failed', status: null, message: 'aborted' })
      const refused = new MarketCallError({ code: 'not_found', status: 404, message: 'gone' })
      for (let n = 0; n < 20; n++) {
        await vi.waitFor(() => expect(answers.length).toBeGreaterThan(n))
        answers[n]!(n === 0 ? refused : lost)
      }
      expect(await Promise.all(all)).toEqual(Array.from({ length: 20 }, () => null))

      now = 30_000
      void icons.dataUrl(picture(0), 'preview')
      void icons.dataUrl(picture(1), 'preview')
      await vi.waitFor(() => expect(answers).toHaveLength(21))
    })

    it('accepts rectangular theme preview images up to 5 MiB and 4096 px via MarketIcons.waitedPreview', async () => {
      const makePng = (width: number, height: number, extraBytes = 0) => {
        const buf = Buffer.alloc(24 + extraBytes)
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
        buf.writeUInt32BE(13, 8)
        buf.write('IHDR', 12, 'ascii')
        buf.writeUInt32BE(width, 16)
        buf.writeUInt32BE(height, 20)
        return buf
      }

      const wide = makePng(1600, 900, 600 * 1024)
      expect(checkPreviewImage(wide, 'image/png')).toEqual({
        ok: true,
        type: 'image/png',
        width: 1600,
        height: 900,
      })
      expect(checkPreviewImage(makePng(4097, 900), 'image/png').ok).toBe(false)
      expect(checkPreviewImage(Buffer.from('<svg></svg>'), 'image/png').ok).toBe(false)

      const sentCalls: MarketCall[] = []
      const icons = new MarketIcons({
        dir: path.join(root, 'icons'),
        log,
        call: async (call) => {
          sentCalls.push(call)
          return { data: wide.toString('base64'), sha256: sha(wide) }
        },
      })
      const previewIcon: MarketIcon = {
        url: '/api/v1/marketplace/listings/themeaaa23/versions/1.0.0/preview',
        type: 'image/png',
        sha256: sha(wide),
      }
      const url = await icons.waitedPreview(previewIcon)
      expect(url?.startsWith('data:image/png;base64,')).toBe(true)
      expect(sentCalls).toEqual([
        {
          kind: 'icon',
          url: '/api/v1/marketplace/listings/themeaaa23/versions/1.0.0/preview',
          preview: true,
        },
      ])
    })

    it('allows theme downloads up to 25 MiB and 500 files while keeping 10 MiB / 400 files for other kinds', () => {
      const hash = 'a'.repeat(64)
      const videoEntry: VersionFile[] = [
        { path: 'theme.json', size: 512, sha256: hash },
        { path: 'assets/bg.mp4', size: 15 * 1024 * 1024, sha256: hash },
      ]
      expect(() => checkFileList(videoEntry, 'theme')).not.toThrow()
      expect(() => checkFileList(videoEntry, 'skill')).toThrow()
      expect(() =>
        checkFileList(
          [...videoEntry, { path: 'assets/bg2.mp4', size: 11 * 1024 * 1024, sha256: hash }],
          'theme',
        ),
      ).toThrow()

      const many = Array.from({ length: 450 }, (_, i) => ({
        path: `assets/i${i}.svg`,
        size: 16,
        sha256: hash,
      }))
      expect(() => checkFileList(many, 'theme')).not.toThrow()
      expect(() => checkFileList(many, 'skill')).toThrow()
    })

    it('gates directory, publicWorkflows, installed, and listing on catalogEnabled and drops caches on clearCache', async () => {
      let enabled = false
      const sample = listing()
      const call = vi.fn(async (req: MarketCall) => {
        if (req.kind === 'directory') return { items: [sample], next: null }
        if (req.kind === 'listing') return sample
        if (req.kind === 'standings')
          return { [sample.id]: { state: 'listed', current: '1.0.0', versions: ['1.0.0'] } }
        throw new Error(`unexpected ${req.kind}`)
      })
      const service = new MarketCommunityService({
        userDataPath: root,
        log: () => {},
        account: () => null,
        catalogEnabled: () => enabled,
        call: call as never,
        kept: () => [sample.id],
        installWorkflow: vi.fn(),
      })

      // Catalog off: returns empty / signed_out without issuing any network call.
      expect(await service.directory({})).toEqual({
        signedIn: false,
        items: [],
        next: null,
        yours: [],
        error: null,
      })
      expect(await service.publicWorkflows()).toEqual({ status: 'signed_out', items: [] })
      expect(await service.installed()).toEqual({ plugins: [], standings: {} })
      await expect(service.listing(sample.id)).rejects.toThrow()
      expect(call).not.toHaveBeenCalled()

      // Catalog turned on: queries succeed anonymously and cache results.
      enabled = true
      const loaded = await service.directory({})
      expect(loaded.items).toHaveLength(1)
      expect(await service.installed()).toMatchObject({
        standings: { [sample.id]: { state: 'listed', current: '1.0.0' } },
      })
      expect(call).toHaveBeenCalled()

      // Turning catalog back off + clearing cache drops previously cached results immediately.
      enabled = false
      service.clearCache()
      call.mockClear()
      expect((await service.directory({})).items).toEqual([])
      expect(await service.installed()).toEqual({ plugins: [], standings: {} })
      expect(call).not.toHaveBeenCalled()
    })

    it('loads and validates avatar-pack sample previews via MarketIcons.waitedAvatarAsset and directory', async () => {
      const safeSvg = Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><circle cx="64" cy="64" r="48" fill="#8b5cf6"/></svg>',
      )
      const evilSvg = Buffer.from('<svg><script>alert(1)</script></svg>')
      const safeUrl =
        '/api/v1/marketplace/listings/n4kldrvdl6/versions/1.0.0/files/assets/mochi-idle.svg'
      const evilUrl =
        '/api/v1/marketplace/listings/n4kldrvdl6/versions/1.0.0/files/assets/evil-idle.svg'

      const sentCalls: MarketCall[] = []
      const icons = new MarketIcons({
        dir: path.join(root, 'avatar-icons'),
        log,
        call: async (call) => {
          sentCalls.push(call)
          if (call.url === safeUrl)
            return { data: safeSvg.toString('base64'), sha256: sha(safeSvg) }
          return { data: evilSvg.toString('base64'), sha256: sha(evilSvg) }
        },
      })

      const okDataUrl = await icons.waitedAvatarAsset({
        url: safeUrl,
        type: 'image/svg+xml',
        sha256: sha(safeSvg),
      })
      expect(okDataUrl?.startsWith('data:image/svg+xml;base64,')).toBe(true)
      expect(sentCalls[0]).toEqual({ kind: 'icon', url: safeUrl, avatar: true })

      // Script-bearing SVGs must be refused even when their SHA-256 matches.
      const blocked = await icons.waitedAvatarAsset({
        url: evilUrl,
        type: 'image/svg+xml',
        sha256: sha(evilSvg),
      })
      expect(blocked).toBeNull()

      const packListing: MarketListing = {
        ...listing({ id: 'n4kldrvdl6', slug: 'clay-buddies', name: 'Clay Buddies' }),
        kind: 'avatar-pack',
        avatarPack: {
          count: 6,
          states: ['idle', 'working'],
          modes: ['fullBleed'],
          sample: [
            {
              id: 'mochi',
              name: 'Mochi',
              mode: 'fullBleed',
              states: {
                idle: { url: safeUrl, type: 'image/svg+xml', sha256: sha(safeSvg) },
              },
            },
          ],
        },
      }
      const community = new MarketCommunityService({
        userDataPath: root,
        log,
        account: () => null,
        call: (async (req: MarketCall) => {
          if (req.kind === 'directory' && req.listingKind === 'avatar-pack') {
            return { items: [packListing], next: null }
          }
          throw new Error(`unexpected ${req.kind}`)
        }) as never,
        kept: () => [],
        installWorkflow: () => Promise.reject(new Error('not used')),
        avatarAsset: (asset) => icons.waitedAvatarAsset(asset),
      })

      const dir = await community.directory({ kind: 'avatar-pack' }, true)
      expect(dir.items).toHaveLength(1)
      expect(dir.items[0]?.avatarPack?.count).toBe(6)
      expect(dir.items[0]?.avatarPackPreviews?.mochi?.idle).toBe(okDataUrl)
    })
  })
})

describe('a listing opened from a link', () => {
  it('is only looked up: nothing is installed, counted or written', async () => {
    const f = fake({ shared: { state: 'found', id: 'abcdefgh23' } })
    const community = service(f, { account: null })
    expect(await community.shared('@amigoer/changelog-writer')).toEqual({
      state: 'found',
      id: 'abcdefgh23',
    })
    await community.listing('abcdefgh23')
    await community.needs('abcdefgh23')
    expect(new Set(f.calls.map((call) => call.kind))).toEqual(new Set(['shared', 'listing']))
    expect(await written()).toEqual([])
  })

  it('asks the service nothing while the catalog is off', async () => {
    const f = fake({ shared: { state: 'found', id: 'abcdefgh23' } })
    const community = service(f, { catalogEnabled: () => false })
    await expect(community.shared('@amigoer/changelog-writer')).rejects.toMatchObject({
      code: 'auth_required',
    })
    expect(f.calls).toEqual([])
  })

  it('says which Kettu it needs when this one is older', async () => {
    const needs = async (kind: MarketListing['kind'], file: string, manifest: object) => {
      const f = fake({
        listings: { abcdefgh23: listing({ kind }) },
        files: { [file]: JSON.stringify(manifest) },
      })
      const answer = await service(f, { appVersion: '0.1.99' }).needs('abcdefgh23')
      expect(f.calls.map((call) => call.kind)).not.toContain('install')
      expect(answer.current).toBe('0.1.99')
      return answer.kettu
    }
    const plugin = (kettu: string) =>
      needs('agent-plugin', 'plugin.json', { extensions: { 'sh.kettu': { kettu } } })
    expect(await plugin('>=0.2.0')).toBe('0.2.0')
    expect(await plugin('^0.1.90')).toBeNull()
    expect(await plugin('<0.1.50')).toBeNull()
    expect(await plugin('nonsense')).toBeNull()
    expect(await needs('theme', 'theme.json', { minKettuVersion: '0.3.0' })).toBe('0.3.0')
    expect(await needs('theme', 'theme.json', {})).toBeNull()
  })

  it('requires Kettu 0.1.109 for workflow listings setting limits.parallel or listing minKettuVersion', async () => {
    const parallelYaml = `format: 2
name: Parallel flow
description: Runs five steps at once.
limits:
  parallel: 5
steps:
  - id: run
    name: Run
    prompt: Work.
    next: done
`
    const defaultYaml = `format: 2
name: Default flow
description: Uses default parallel limit.
steps:
  - id: run
    name: Run
    prompt: Work.
    next: done
`
    // From workflow.yaml alone (even without listing.minKettuVersion)
    const oldHost = fake({
      listings: { abcdefgh23: listing({ kind: 'workflow' }) },
      files: { 'workflow.yaml': parallelYaml },
    })
    expect(await service(oldHost, { appVersion: '0.1.108' }).needs('abcdefgh23')).toEqual({
      kettu: '0.1.109',
      current: '0.1.108',
    })
    expect(await service(oldHost, { appVersion: '0.1.109' }).needs('abcdefgh23')).toEqual({
      kettu: null,
      current: '0.1.109',
    })
    await expect(
      service(oldHost, { appVersion: '0.1.108' }).installWorkflow('abcdefgh23'),
    ).rejects.toThrow(/0\.1\.109/)

    // From listing.minKettuVersion metadata directly
    const listedMin = fake({
      listings: { abcdefgh23: listing({ kind: 'workflow', minKettuVersion: '0.1.109' }) },
      files: { 'workflow.yaml': defaultYaml },
    })
    expect(await service(listedMin, { appVersion: '0.1.108' }).needs('abcdefgh23')).toEqual({
      kettu: '0.1.109',
      current: '0.1.108',
    })

    // Default workflow without limits.parallel requires no minimum version
    const plain = fake({
      listings: { abcdefgh23: listing({ kind: 'workflow' }) },
      files: { 'workflow.yaml': defaultYaml },
    })
    expect(await service(plain, { appVersion: '0.1.102' }).needs('abcdefgh23')).toEqual({
      kettu: null,
      current: '0.1.102',
    })
  })

  it('bounds file downloads by declared size and reports too_large as a file mismatch (#11966)', async () => {
    const cardJson = '{"name":"Card"}'
    const f = fake({
      listings: { abcdefgh23: listing({ kind: 'card' }) },
      files: { 'card.json': cardJson },
    })
    const ok = service(f)
    await ok.download('abcdefgh23', 'card')
    const fileCall = f.calls.find((c) => c.kind === 'file')
    expect(fileCall).toEqual({
      kind: 'file',
      id: 'abcdefgh23',
      version: '1.0.0',
      path: 'card.json',
      maxBytes: Buffer.byteLength(cardJson),
    })

    // When main cancels an oversize stream with too_large, download reports the same mismatch error.
    const oversize = new MarketCommunityService({
      userDataPath: path.join(root, 'oversize'),
      log: () => {},
      account: () => ACCOUNT,
      kept: () => [],
      call: (async (call: MarketCall) => {
        if (call.kind === 'listing') return listing({ kind: 'card' })
        if (call.kind === 'version') {
          return {
            files: [
              { path: 'card.json', size: Buffer.byteLength(cardJson), sha256: sha(cardJson) },
            ],
          }
        }
        if (call.kind === 'file') {
          throw new MarketCallError({
            code: 'too_large',
            status: null,
            message: 'The file is too large.',
          })
        }
        throw new Error(`unexpected ${call.kind}`)
      }) as never,
      installWorkflow: () => {
        throw new Error('unexpected')
      },
    })
    await expect(oversize.download('abcdefgh23', 'card')).rejects.toThrow(/card\.json/)
  })

  it('downloads up to 16 files in parallel without changing other listing concurrency (#12175)', async () => {
    const fileContents = Object.fromEntries(
      Array.from({ length: 32 }, (_, index) => [`components/part-${index}.css`, `.p${index}{}`]),
    )
    const manifest = Object.entries(fileContents).map(([filePath, text]) => ({
      path: filePath,
      size: Buffer.byteLength(text),
      sha256: sha(text),
    }))
    let active = 0
    let peak = 0
    const pending: (() => void)[] = []
    const flushBatch = (): void => {
      while (pending.length > 0) pending.shift()!()
    }
    const community = new MarketCommunityService({
      userDataPath: path.join(root, 'parallel-16'),
      log: () => {},
      account: () => ACCOUNT,
      kept: () => [],
      call: (async (call: MarketCall) => {
        if (call.kind === 'listing') return listing({ kind: 'agent-plugin' })
        if (call.kind === 'version') return { files: manifest }
        if (call.kind === 'file') {
          active += 1
          peak = Math.max(peak, active)
          await new Promise<void>((resolve) => {
            pending.push(resolve)
            if (pending.length >= 16) queueMicrotask(flushBatch)
            else setTimeout(flushBatch, 15)
          })
          active -= 1
          const text = fileContents[call.path]!
          return { data: Buffer.from(text).toString('base64'), sha256: sha(text) }
        }
        throw new Error(`unexpected ${call.kind}`)
      }) as never,
      installWorkflow: () => Promise.reject(new Error('not used')),
    })

    const result = await community.download('abcdefgh23', 'agent-plugin')
    expect(result.files).toHaveLength(32)
    expect(peak).toBe(16)
  })

  it('stops starting remaining file downloads once any file fails verification or transport (#12175)', async () => {
    const fileContents = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [
        `components/part-${index}.html`,
        `<div>${index}</div>`,
      ]),
    )
    const manifest = Object.entries(fileContents).map(([filePath, text]) => ({
      path: filePath,
      size: Buffer.byteLength(text),
      sha256: sha(text),
    }))
    let started = 0
    const pendingOthers: (() => void)[] = []
    const community = new MarketCommunityService({
      userDataPath: path.join(root, 'fail-fast'),
      log: () => {},
      account: () => ACCOUNT,
      kept: () => [],
      call: (async (call: MarketCall) => {
        if (call.kind === 'listing') return listing({ kind: 'agent-plugin' })
        if (call.kind === 'version') return { files: manifest }
        if (call.kind === 'file') {
          started += 1
          if (call.path === 'components/part-2.html') {
            return { data: Buffer.from('corrupted').toString('base64'), sha256: sha('corrupted') }
          }
          await new Promise<void>((resolve) => pendingOthers.push(resolve))
          const text = fileContents[call.path]!
          return { data: Buffer.from(text).toString('base64'), sha256: sha(text) }
        }
        throw new Error(`unexpected ${call.kind}`)
      }) as never,
      installWorkflow: () => Promise.reject(new Error('not used')),
    })

    await expect(community.download('abcdefgh23', 'agent-plugin')).rejects.toThrow(
      /components\/part-2\.html/,
    )
    const startedAtReject = started
    // Resolve every already-in-flight worker and verify none starts another queued file.
    while (pendingOthers.length > 0) pendingOthers.shift()!()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(started).toBe(16)
    expect(started).toBe(startedAtReject)
  })

  it('reports throttled plugin download progress and stops reporting on failure (#12175)', async () => {
    const fileContents = Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [`components/item-${index}.css`, `.x${index}{}`]),
    )
    const manifest = Object.entries(fileContents).map(([filePath, text]) => ({
      path: filePath,
      size: Buffer.byteLength(text),
      sha256: sha(text),
    }))
    let clock = 1_000
    const events: { type: 'market.pluginProgress'; id: string; done: number; total: number }[] = []
    const community = new MarketCommunityService({
      userDataPath: path.join(root, 'progress'),
      log: () => {},
      account: () => ACCOUNT,
      kept: () => [],
      now: () => clock,
      call: (async (call: MarketCall) => {
        if (call.kind === 'listing') return listing({ kind: 'agent-plugin' })
        if (call.kind === 'version') return { files: manifest }
        if (call.kind === 'file') {
          clock += 25
          const text = fileContents[call.path]!
          return { data: Buffer.from(text).toString('base64'), sha256: sha(text) }
        }
        throw new Error(`unexpected ${call.kind}`)
      }) as never,
      installWorkflow: () => Promise.reject(new Error('not used')),
    })

    const result = await community.downloadPlugin('abcdefgh23', (event) => events.push(event))
    expect(result.files).toHaveLength(20)
    expect(events[0]).toEqual({
      type: 'market.pluginProgress',
      id: 'abcdefgh23',
      done: 0,
      total: 20,
    })
    expect(events.at(-1)).toEqual({
      type: 'market.pluginProgress',
      id: 'abcdefgh23',
      done: 20,
      total: 20,
    })
    expect(events.length).toBeGreaterThan(2)
    for (let i = 1; i < events.length; i++) {
      expect(events[i]!.done).toBeGreaterThanOrEqual(events[i - 1]!.done)
    }
  })
})
