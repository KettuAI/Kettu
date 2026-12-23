import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ArtifactBrief } from '@shared/host-control'
import {
  ACCESS_CODE,
  generateRandomAccessCode,
  normalizeAccessCode,
  parseAccessCode,
} from '@shared/sharing'
import { Sharing } from './index'
import { samePublishedPage, SharingStore, type PublishedPage } from './store'

const ARTIFACT = `art_${'A'.repeat(26)}`
const PAGE = 'abcdefghijklmnopqrst'
const PAGE_URL = `https://${PAGE}.pages.example/`
const ACCOUNT = { id: '6f9619ff-8b86-d011-b42d-00c04fc964ff', email: 'ada@example.com' }
const START = 1_000_000

type Answer = { status?: number; body?: unknown }
type Call = { method: string; url: string }

const listing = (pages: unknown[]): Answer => ({
  body: { pages, usage: { bytes: 1, limit: 10 } },
})

/** The service's answers to one page published as private. */
const made = (): Answer[] => [
  { status: 201, body: { id: PAGE, url: PAGE_URL, access: 'private', code: null } },
  listing([{ id: PAGE, url: PAGE_URL, bytes: 1, access: 'private', code: null }]),
]

/** An artifact made after `START`, so it is new to automatic publishing started then. */
const created = (): ArtifactBrief => ({
  id: ARTIFACT,
  version: 1,
  createdAt: START + 1_000,
  updatedAt: START + 1_000,
  deleted: false,
})

let dir: string
let clock = START

/** Loads the sharing of the data folder, with the service as a list of answers. */
async function sharingWith(answers: Answer[]) {
  const content = join(dir, 'content')
  await mkdir(content, { recursive: true })
  const file = join(content, 'index.html')
  await writeFile(file, '<h1>Hi</h1>')
  const calls: Call[] = []
  const sharing = await Sharing.load({
    userDataPath: dir,
    contentDir: content,
    host: {
      content: async (_id, version) => ({
        kind: 'found',
        version: version ?? 1,
        title: 'Hi',
        key: 'k',
        strict: false,
        files: [{ path: 'index.html', file, size: 11 }],
      }),
      artifacts: async () => [created()],
    },
    kettu: {
      base: 'https://account.example',
      account: () => ACCOUNT,
      withToken: (call) => call('token'),
    },
    cipher: { encrypt: async (text) => text, decrypt: async (text) => text },
    encryptionAvailable: async () => true,
    plainText: () => false,
    fetch: async (url, init) => {
      calls.push({ method: init.method ?? 'GET', url })
      const answer = answers.shift() ?? { status: 500 }
      return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
        status: answer.status ?? 200,
      })
    },
    now: () => clock,
  })
  return { sharing, calls }
}

/** Writes the file as an earlier run left it, with this state of automatic publishing. */
async function stored(auto: { enabled: boolean; confirmed: boolean }): Promise<void> {
  await writeFile(
    join(dir, 'published-artifacts.json'),
    JSON.stringify({
      version: 3,
      account: null,
      published: [],
      auto: { ...auto, since: START, accountId: ACCOUNT.id, declined: [] },
    }),
  )
}

async function savedAuto(sharing: Sharing): Promise<Record<string, unknown>> {
  await sharing.flush()
  const file = JSON.parse(await readFile(join(dir, 'published-artifacts.json'), 'utf8')) as {
    auto: Record<string, unknown>
  }
  return file.auto
}

/** Waits out the work a timer started, which reads and writes real files. */
async function settle(done: () => boolean = () => true): Promise<void> {
  const deadline = performance.now() + 10_000
  for (let i = 0; i < 50 || (!done() && performance.now() < deadline); i++) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/** Lets the artifacts be looked at once the new one is quiet, and the work that starts finish. */
async function lookAgain(sharing: Sharing, done?: () => boolean): Promise<void> {
  clock = START + 20_000
  sharing.artifactsChanged()
  vi.advanceTimersByTime(60_000)
  await settle(done)
  await sharing.flush()
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kettu-sharing-'))
  clock = START
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})

afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

describe('Publishing on its own', () => {
  it('starts off on a computer without a state, and uploads nothing', async () => {
    const { sharing, calls } = await sharingWith(made())
    await lookAgain(sharing)
    expect(calls).toEqual([])
    expect(sharing.status().auto).toMatchObject({ enabled: false, notice: false })
    expect(sharing.status().published).toEqual([])
    expect(await savedAuto(sharing)).toMatchObject({ enabled: false, confirmed: false })
  })

  it('reads a state left on by default and never answered as off, and saves it so', async () => {
    await stored({ enabled: true, confirmed: false })
    const { sharing, calls } = await sharingWith(made())
    await lookAgain(sharing)
    expect(calls).toEqual([])
    expect(sharing.status().auto).toMatchObject({ enabled: false, notice: false })
    expect(await savedAuto(sharing)).toMatchObject({ enabled: false, confirmed: false })
  })

  it('keeps a state the user confirmed on, and one that is off off', async () => {
    await stored({ enabled: true, confirmed: true })
    const on = await sharingWith(made())
    await lookAgain(on.sharing, () => on.sharing.status().published.length > 0)
    expect(on.sharing.status().auto).toMatchObject({ enabled: true, notice: false })
    expect(on.sharing.status().published[0]).toMatchObject({ id: ARTIFACT, access: 'private' })

    await stored({ enabled: false, confirmed: true })
    const off = await sharingWith(made())
    await lookAgain(off.sharing)
    expect(off.calls).toEqual([])
    expect(off.sharing.status().auto).toMatchObject({ enabled: false, notice: false })
  })

  it('holds the first upload for the notice after the switch is turned on', async () => {
    const { sharing, calls } = await sharingWith(made())
    sharing.setAuto(true)
    await lookAgain(sharing)
    expect(calls).toEqual([])
    expect(sharing.status().auto).toMatchObject({ enabled: true, notice: true })
    expect(await savedAuto(sharing)).toMatchObject({ enabled: true, confirmed: false })

    // The notice's answer.
    sharing.setAuto(true)
    vi.advanceTimersByTime(1)
    await settle(() => sharing.status().published.length > 0)
    expect(calls[0]).toMatchObject({
      method: 'POST',
      url: 'https://account.example/api/v1/shares?access=private',
    })
    expect(sharing.status().auto).toMatchObject({ enabled: true, notice: false })
    expect(await savedAuto(sharing)).toMatchObject({ enabled: true, confirmed: true })
  })

  it('keeps a switch turned on but not yet answered on over a restart, still held', async () => {
    const first = await sharingWith(made())
    first.sharing.setAuto(true)
    await first.sharing.flush()

    const { sharing, calls } = await sharingWith(made())
    await lookAgain(sharing)
    expect(calls).toEqual([])
    expect(sharing.status().auto).toMatchObject({ enabled: true, notice: true })
  })

  it('turns off when the notice is declined, and asks again when turned on again', async () => {
    const { sharing, calls } = await sharingWith(made())
    sharing.setAuto(true)
    await lookAgain(sharing)
    sharing.setAuto(false)
    expect(sharing.status().auto).toMatchObject({ enabled: false, notice: false })
    expect(await savedAuto(sharing)).toMatchObject({ enabled: false, confirmed: false })

    clock = START
    sharing.setAuto(true)
    await lookAgain(sharing)
    expect(calls).toEqual([])
    expect(sharing.status().auto).toMatchObject({ enabled: true, notice: true })
  })

  it('does not ask a user who confirmed before again after off and on', async () => {
    await stored({ enabled: true, confirmed: true })
    const { sharing, calls } = await sharingWith(made())
    sharing.setAuto(false)
    sharing.setAuto(true)
    await lookAgain(sharing, () => sharing.status().published.length > 0)
    expect(calls[0]).toMatchObject({ method: 'POST' })
    expect(sharing.status().auto).toMatchObject({ enabled: true, notice: false })
    expect(sharing.status().published[0]).toMatchObject({ id: ARTIFACT, access: 'private' })
  })
})

describe('Account isolation for published artifacts', () => {
  const ACCOUNT_B = { id: '7a1122bb-9c00-4d11-9e22-00c04fc964aa', email: 'bob@example.com' }
  const ARTIFACT_B = `art_${'B'.repeat(26)}`
  const ARTIFACT_CF_A = `art_${'C'.repeat(26)}`
  const ARTIFACT_LOCAL = `art_${'D'.repeat(26)}`
  const CF_ACCOUNT = '0123456789abcdef0123456789abcdef'

  async function setupSwitchable(options: {
    initialAccount: { id: string; email: string } | null
    answers?: Answer[]
    briefs?: () => ArtifactBrief[]
    content?: (
      id: string,
      version: number | null,
    ) => Promise<
      | {
          kind: 'found'
          version: number
          title: string
          key: string
          strict: boolean
          files: { path: string; file: string; size: number }[]
          ownerAccountId?: string | null
        }
      | { kind: 'not_found' }
    >
  }) {
    const contentDir = join(dir, 'content')
    await mkdir(contentDir, { recursive: true })
    const file = join(contentDir, 'index.html')
    await writeFile(file, '<h1>Page</h1>')
    let activeAccount = options.initialAccount
    const answers = [...(options.answers ?? [])]
    const calls: Call[] = []
    const claimed: { id: string; accountId: string }[] = []
    const statuses: ReturnType<Sharing['status']>[] = []
    const sharing = await Sharing.load({
      userDataPath: dir,
      contentDir,
      host: {
        content:
          options.content ??
          (async (_id, version) => ({
            kind: 'found',
            version: version ?? 1,
            title: 'Page',
            key: 'k',
            strict: false,
            files: [{ path: 'index.html', file, size: 13 }],
            ownerAccountId: activeAccount?.id ?? null,
          })),
        artifacts: async () => options.briefs?.() ?? [],
        claimOwner: (id, accountId) => claimed.push({ id, accountId }),
      },
      kettu: {
        base: 'https://account.example',
        account: () => activeAccount,
        withToken: (call) => call('token'),
      },
      cipher: { encrypt: async (text) => text, decrypt: async (text) => text },
      encryptionAvailable: async () => true,
      plainText: () => false,
      fetch: async (url, init) => {
        calls.push({ method: init.method ?? 'GET', url })
        const answer = answers.shift() ?? {
          status: 200,
          body: { pages: [], usage: { bytes: 0, limit: 10 } },
        }
        return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
          status: answer.status ?? 200,
        })
      },
      changed: (status) => statuses.push(status),
      now: () => clock,
    })
    return {
      sharing,
      calls,
      claimed,
      statuses,
      file,
      switchTo(next: { id: string; email: string } | null) {
        activeAccount = next
        sharing.kettuChanged()
      },
    }
  }

  it('hides A published records across A -> B -> A and signed-out, blocks B management/openLink, and preserves underlying data', async () => {
    const ctx = await setupSwitchable({
      initialAccount: ACCOUNT,
      answers: [
        // Publish public page under A
        { status: 201, body: { id: PAGE, url: PAGE_URL, access: 'public', code: null } },
        listing([{ id: PAGE, url: PAGE_URL, bytes: 1, access: 'public', code: null }]),
        // Refresh when switching to B
        listing([]),
        // Refresh when switching back to A
        listing([{ id: PAGE, url: PAGE_URL, bytes: 1, access: 'public', code: null }]),
      ],
      briefs: () => [
        {
          id: ARTIFACT,
          version: 1,
          createdAt: START,
          updatedAt: START,
          deleted: false,
          ownerAccountId: ACCOUNT.id,
        },
      ],
    })

    const published = await ctx.sharing.publish(ARTIFACT, 1, 'kettu', 'public')
    expect('status' in published).toBe(true)
    expect(ctx.sharing.status().published.map((p) => p.id)).toEqual([ARTIFACT])
    expect(ctx.claimed).toEqual([{ id: ARTIFACT, accountId: ACCOUNT.id }])

    // Switch A -> B: A's published record disappears from B's status and every action is denied.
    ctx.calls.length = 0
    ctx.switchTo(ACCOUNT_B)
    await settle()
    expect(ctx.sharing.status().published).toEqual([])
    const callsAfterSwitch = ctx.calls.length

    expect(await ctx.sharing.openLink(ARTIFACT)).toMatchObject({ failed: 'not_found' })
    expect(await ctx.sharing.update(ARTIFACT, 2)).toMatchObject({ failed: 'not_found' })
    expect(await ctx.sharing.setAccess(ARTIFACT, 'private')).toMatchObject({ failed: 'not_found' })
    expect(await ctx.sharing.newCode(ARTIFACT)).toMatchObject({ failed: 'not_found' })
    expect(await ctx.sharing.visitors(ARTIFACT)).toBeNull()
    expect(await ctx.sharing.unpublish(ARTIFACT)).toMatchObject({ failed: 'not_found' })
    expect(await ctx.sharing.publish(ARTIFACT, 1, 'kettu', 'public')).toMatchObject({
      failed: 'not_found',
    })
    // No remote mutation calls were made on A's page.
    expect(ctx.calls.length).toBe(callsAfterSwitch)

    // Underlying file still preserves A's published record untouched.
    await ctx.sharing.flush()
    const saved = JSON.parse(await readFile(join(dir, 'published-artifacts.json'), 'utf8')) as {
      published: { id: string; url: string; accountId: string }[]
    }
    expect(saved.published).toHaveLength(1)
    expect(saved.published[0]).toMatchObject({
      id: ARTIFACT,
      url: PAGE_URL,
      accountId: ACCOUNT.id,
    })

    // Signed out: A's record stays hidden and inaccessible.
    ctx.switchTo(null)
    expect(ctx.sharing.status().published).toEqual([])
    expect(await ctx.sharing.openLink(ARTIFACT)).toMatchObject({ failed: 'not_found' })

    // Switch back to A: A's record and link return intact and remain manageable.
    ctx.switchTo(ACCOUNT)
    await settle()
    expect(ctx.sharing.status().published).toHaveLength(1)
    expect(ctx.sharing.status().published[0]).toMatchObject({
      id: ARTIFACT,
      url: PAGE_URL,
      access: 'public',
    })
    expect(await ctx.sharing.openLink(ARTIFACT)).toEqual({ url: PAGE_URL })
  })

  it('isolates legacy published-artifacts.json records across restarts without deleting other accounts links on reconcile', async () => {
    const cfPageA = 'ob-aaaaaaaaaaaaaaaa'
    const cfPageLocal = 'ob-bbbbbbbbbbbbbbbb'
    const pageB = 'bbbbbbbbbbbbbbbbbbbb'
    await writeFile(
      join(dir, 'published-artifacts.json'),
      JSON.stringify({
        version: 3,
        account: {
          accountId: CF_ACCOUNT,
          subdomain: 'demo',
          token: 'cf-token',
          plainText: false,
        },
        published: [
          {
            id: ARTIFACT,
            target: 'kettu',
            ref: PAGE,
            url: PAGE_URL,
            version: 1,
            publishedAt: START,
            accountId: ACCOUNT.id,
            accountEmail: ACCOUNT.email,
            access: 'public',
            code: null,
          },
          {
            id: ARTIFACT_B,
            target: 'kettu',
            ref: pageB,
            url: `https://${pageB}.pages.example/`,
            version: 1,
            publishedAt: START,
            accountId: ACCOUNT_B.id,
            accountEmail: ACCOUNT_B.email,
            access: 'private',
            code: null,
          },
          {
            id: ARTIFACT_CF_A,
            target: 'cloudflare',
            ref: cfPageA,
            url: `https://${cfPageA}.demo.workers.dev/`,
            version: 1,
            publishedAt: START,
            accountId: CF_ACCOUNT,
            accountEmail: null,
            ownerAccountId: ACCOUNT.id,
            access: 'public',
            code: null,
          },
          {
            id: ARTIFACT_LOCAL,
            target: 'cloudflare',
            ref: cfPageLocal,
            url: `https://${cfPageLocal}.demo.workers.dev/`,
            version: 1,
            publishedAt: START,
            accountId: CF_ACCOUNT,
            accountEmail: null,
            access: 'public',
            code: null,
          },
        ],
        auto: {
          enabled: false,
          confirmed: false,
          chosen: false,
          since: null,
          accountId: null,
          declined: [],
        },
      }),
    )

    const allBriefs = (): ArtifactBrief[] => [
      {
        id: ARTIFACT,
        version: 1,
        createdAt: START,
        updatedAt: START,
        deleted: false,
        ownerAccountId: ACCOUNT.id,
      },
      {
        id: ARTIFACT_B,
        version: 1,
        createdAt: START,
        updatedAt: START,
        deleted: false,
        ownerAccountId: ACCOUNT_B.id,
      },
      {
        id: ARTIFACT_CF_A,
        version: 1,
        createdAt: START,
        updatedAt: START,
        deleted: false,
        ownerAccountId: ACCOUNT.id,
      },
      {
        id: ARTIFACT_LOCAL,
        version: 1,
        createdAt: START,
        updatedAt: START,
        deleted: false,
        ownerAccountId: null,
      },
    ]

    // Restart as B: sees B's Kettu page and purely local Cloudflare page; A's Kettu & Cloudflare pages hidden.
    const runB = await setupSwitchable({
      initialAccount: ACCOUNT_B,
      briefs: allBriefs,
      answers: [
        listing([
          {
            id: pageB,
            url: `https://${pageB}.pages.example/`,
            bytes: 1,
            access: 'private',
            code: null,
          },
        ]),
        // Cloudflare existing check returns only the visible local worker
        { status: 200, body: { success: true, result: [{ id: cfPageLocal }] } },
      ],
    })
    expect(runB.sharing.status().published.map((p) => p.id)).toEqual([ARTIFACT_B, ARTIFACT_LOCAL])
    expect(await runB.sharing.openLink(ARTIFACT)).toMatchObject({ failed: 'not_found' })
    expect(await runB.sharing.openLink(ARTIFACT_CF_A)).toMatchObject({ failed: 'not_found' })
    expect(await runB.sharing.unpublish(ARTIFACT_CF_A)).toMatchObject({ failed: 'not_found' })

    // Reconcile under B must NOT delete or forget A's Kettu or Cloudflare pages.
    await runB.sharing.reconcile()
    await runB.sharing.flush()
    expect(runB.calls.some((c) => c.method === 'DELETE')).toBe(false)

    // Restart as A: A's Kettu page, A's Cloudflare page, and the unowned local Cloudflare page all appear.
    const runA = await setupSwitchable({
      initialAccount: ACCOUNT,
      briefs: allBriefs,
    })
    expect(runA.sharing.status().published.map((p) => p.id)).toEqual([
      ARTIFACT,
      ARTIFACT_CF_A,
      ARTIFACT_LOCAL,
    ])
    expect(await runA.sharing.openLink(ARTIFACT_B)).toMatchObject({ failed: 'not_found' })
  })

  it('publishes canvasOverview at index.html and remaps an index.html canvas frame to a root sibling (#6556)', async () => {
    const content = join(dir, 'canvas-content')
    await mkdir(content, { recursive: true })
    const canvasFile = join(content, 'canvas.json')
    const indexFrameFile = join(content, 'index.html')
    const page2File = join(content, 'page2.html')
    const styleFile = join(content, 'style.css')
    await writeFile(
      canvasFile,
      JSON.stringify({
        format: 1,
        canvases: [{ id: 'c1', name: 'Main' }],
        pages: [
          { id: 'p1', canvas: 'c1', name: '00 · Overview', file: 'index.html' },
          { id: 'p2', canvas: 'c1', name: '01 · Page 2', file: 'page2.html' },
        ],
        notes: [],
      }),
    )
    await writeFile(
      indexFrameFile,
      '<!doctype html><html><head><link rel="stylesheet" href="./style.css"></head><body><h1>Frame 1</h1></body></html>',
    )
    await writeFile(page2File, '<!doctype html><html><body><h1>Frame 2</h1></body></html>')
    await writeFile(styleFile, 'h1 { color: teal; }')

    const uploaded = new Map<string, string>()
    const uploadedKeys: string[] = []
    const answers = made()
    const sharing = await Sharing.load({
      userDataPath: dir,
      contentDir: content,
      host: {
        content: async (_id, version) => ({
          kind: 'found',
          version: version ?? 1,
          title: 'Shared Canvas',
          key: 'k',
          strict: false,
          files: [
            { path: 'canvas.json', file: canvasFile, size: 200 },
            { path: 'index.html', file: indexFrameFile, size: 110 },
            { path: 'page2.html', file: page2File, size: 50 },
            { path: 'style.css', file: styleFile, size: 20 },
          ],
        }),
        artifacts: async () => [created()],
      },
      kettu: {
        base: 'https://account.example',
        account: () => ACCOUNT,
        withToken: (call) => call('token'),
      },
      cipher: { encrypt: async (text) => text, decrypt: async (text) => text },
      encryptionAvailable: async () => true,
      plainText: () => false,
      fetch: async (_url, init) => {
        if (init.body instanceof FormData) {
          for (const [key, value] of init.body.entries()) {
            uploadedKeys.push(key)
            if (value instanceof Blob) uploaded.set(key, await value.text())
          }
        }
        const answer = answers.shift() ?? { status: 500 }
        return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
          status: answer.status ?? 200,
        })
      },
      now: () => clock,
    })

    const published = await sharing.publish(ARTIFACT, 1, 'kettu', 'public')
    expect('failed' in published).toBe(false)
    // No duplicate paths; root-level sibling holds the original frame, index.html holds canvasOverview.
    expect(uploadedKeys.slice().sort()).toEqual([
      'canvas-index.html',
      'canvas.json',
      'index.html',
      'page2.html',
      'style.css',
    ])
    expect(uploaded.get('index.html')).toContain('kettu-canvas-overview')
    expect(uploaded.get('index.html')).toContain('"file":"canvas-index.html"')
    expect(uploaded.get('index.html')).toContain('"file":"page2.html"')
    expect(uploaded.get('canvas-index.html')).toContain('<h1>Frame 1</h1>')
    expect(uploaded.get('canvas-index.html')).toContain('./style.css')
    expect(uploaded.get('canvas.json')).toContain('"file": "canvas-index.html"')
    expect(uploaded.get('style.css')).toBe('h1 { color: teal; }')
  })
})

describe('Cloudflare publish rollback tracking and recovery (#7309)', () => {
  const CF_ACCOUNT = '0123456789abcdef0123456789abcdef'
  const ARTIFACT_2 = `art_${'E'.repeat(26)}`

  type CfAnswer = { status?: number; body?: unknown } | { networkError: string }

  async function seedCloudflareAccount(pendingCleanups?: unknown[]): Promise<void> {
    await writeFile(
      join(dir, 'published-artifacts.json'),
      JSON.stringify({
        version: 3,
        account: {
          accountId: CF_ACCOUNT,
          subdomain: 'demo',
          token: 'cf-token',
          plainText: false,
        },
        published: [],
        auto: {
          enabled: false,
          confirmed: false,
          chosen: false,
          since: null,
          accountId: null,
          declined: [],
        },
        ...(pendingCleanups ? { pendingCleanups } : {}),
      }),
    )
  }

  async function cloudflareSharing(options: {
    answers: CfAnswer[]
    randomBytes?: number[]
    artifacts?: ArtifactBrief[] | null
    onRequest?: (call: Call) => Promise<void> | void
  }) {
    const content = join(dir, 'cf-content')
    await mkdir(content, { recursive: true })
    const file = join(content, 'index.html')
    await writeFile(file, '<h1>CF Page</h1>')
    const calls: Call[] = []
    const answers = [...options.answers]
    let seq = 0
    const sharing = await Sharing.load({
      userDataPath: dir,
      contentDir: content,
      host: {
        content: async (_id, version) => ({
          kind: 'found',
          version: version ?? 1,
          title: 'CF Page',
          key: 'k',
          strict: false,
          files: [{ path: 'index.html', file, size: 16 }],
          ownerAccountId: null,
        }),
        artifacts: async () => (options.artifacts === undefined ? [created()] : options.artifacts),
      },
      kettu: {
        base: 'https://account.example',
        account: () => null,
        withToken: (call) => call('token'),
      },
      cipher: { encrypt: async (text) => text, decrypt: async (text) => text },
      encryptionAvailable: async () => true,
      plainText: () => false,
      fetch: async (url, init) => {
        const call = { method: init.method ?? 'GET', url }
        calls.push(call)
        await options.onRequest?.(call)
        const answer = answers.shift() ?? { status: 500 }
        if ('networkError' in answer) throw new Error(answer.networkError)
        return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
          status: answer.status ?? 200,
        })
      },
      random: (size) => Buffer.alloc(size, options.randomBytes?.[seq++] ?? seq),
      now: () => clock,
    })
    return { sharing, calls }
  }

  async function readStoredFile(): Promise<{
    published: { id: string; ref: string; url: string }[]
    pendingCleanups?: {
      target: string
      ref: string
      accountId: string
      artifactId?: string
      createdAt: number
    }[]
  }> {
    return JSON.parse(await readFile(join(dir, 'published-artifacts.json'), 'utf8'))
  }

  const cfUploadOk: CfAnswer = { body: { success: true, result: { jwt: 'jwt', buckets: [] } } }
  const cfPutOk: CfAnswer = { body: { success: true, result: { id: 'ok' } } }
  const cfSubdomainOk: CfAnswer = { body: { success: true, result: { enabled: true } } }
  const cfDeleteOk: CfAnswer = { body: { success: true, result: {} } }

  it('persists the deployed Worker ref on rollback failure and reuses it on retry without leaking a second Worker', async () => {
    await seedCloudflareAccount()
    const first = await cloudflareSharing({
      randomBytes: [0, 1],
      answers: [
        // Attempt 1: upload + PUT succeed, subdomain fails, rollback DELETE also fails.
        cfUploadOk,
        cfPutOk,
        {
          status: 500,
          body: { success: false, errors: [{ code: 10013, message: 'Subdomain down' }] },
        },
        { networkError: 'network down' },
      ],
    })

    const failedResult = await first.sharing.publish(ARTIFACT, 1, 'cloudflare', 'public')
    expect('failed' in failedResult).toBe(true)
    if (!('failed' in failedResult)) return
    expect(failedResult.failed).toBe('failed')
    expect(failedResult.message).toContain('ob-aaaaaaaaaaaaaaaa')
    expect(failedResult.message).toContain('Subdomain down')
    expect(failedResult.message).toContain('network down')
    expect(first.sharing.status().published).toEqual([])

    const afterFailure = await readStoredFile()
    expect(afterFailure.published).toEqual([])
    expect(afterFailure.pendingCleanups).toEqual([
      {
        target: 'cloudflare',
        ref: 'ob-aaaaaaaaaaaaaaaa',
        accountId: CF_ACCOUNT,
        artifactId: ARTIFACT,
        createdAt: START,
      },
    ])

    // Restart and retry publishing the same artifact: must reuse ob-aaaaaaaaaaaaaaaa and clear pendingCleanups.
    const second = await cloudflareSharing({
      randomBytes: [9],
      answers: [cfUploadOk, cfPutOk, cfSubdomainOk],
    })
    const retried = await second.sharing.publish(ARTIFACT, 1, 'cloudflare', 'public')
    expect('status' in retried).toBe(true)
    expect(second.sharing.status().published).toHaveLength(1)
    expect(second.sharing.status().published[0]).toMatchObject({
      id: ARTIFACT,
      url: 'https://ob-aaaaaaaaaaaaaaaa.demo.workers.dev/',
    })
    expect(
      second.calls.every((call) => call.url.includes('/workers/scripts/ob-aaaaaaaaaaaaaaaa')),
    ).toBe(true)

    await second.sharing.flush()
    const afterRetry = await readStoredFile()
    expect(afterRetry.pendingCleanups).toBeUndefined()
    expect(afterRetry.published).toHaveLength(1)
    expect(afterRetry.published[0]?.ref).toBe('ob-aaaaaaaaaaaaaaaa')
  })

  it('retries deleting persisted pendingCleanups on reconcile, keeping them while DELETE fails and removing on 200 or 404', async () => {
    await seedCloudflareAccount([
      {
        target: 'cloudflare',
        ref: 'ob-aaaaaaaaaaaaaaaa',
        accountId: CF_ACCOUNT,
        artifactId: ARTIFACT,
        createdAt: START,
      },
      {
        target: 'cloudflare',
        ref: 'ob-bbbbbbbbbbbbbbbb',
        accountId: CF_ACCOUNT,
        createdAt: START + 1,
      },
    ])

    const run = await cloudflareSharing({
      answers: [
        // First reconcile: first Worker still fails to delete, second is already 404 (gone).
        {
          status: 500,
          body: { success: false, errors: [{ code: 10013, message: 'Still failing' }] },
        },
        { status: 404, body: { success: false, errors: [{ code: 10007, message: 'Not found' }] } },
        // Second reconcile: first Worker deletes cleanly.
        cfDeleteOk,
      ],
    })

    await run.sharing.reconcile()
    await run.sharing.flush()
    expect((await readStoredFile()).pendingCleanups).toEqual([
      {
        target: 'cloudflare',
        ref: 'ob-aaaaaaaaaaaaaaaa',
        accountId: CF_ACCOUNT,
        artifactId: ARTIFACT,
        createdAt: START,
      },
    ])

    await run.sharing.reconcile()
    await run.sharing.flush()
    expect((await readStoredFile()).pendingCleanups).toBeUndefined()
    expect(run.calls.filter((call) => call.method === 'DELETE')).toHaveLength(3)
  })

  it('cleans up pending Workers on unpublish, refresh, reconnect, and when publishing a different artifact', async () => {
    await seedCloudflareAccount([
      {
        target: 'cloudflare',
        ref: 'ob-aaaaaaaaaaaaaaaa',
        accountId: CF_ACCOUNT,
        artifactId: ARTIFACT,
        createdAt: START,
      },
    ])

    // Explicit unpublish cleans up the pending Worker even without a published page record.
    const forUnpublish = await cloudflareSharing({ answers: [cfDeleteOk] })
    const unpublished = await forUnpublish.sharing.unpublish(ARTIFACT)
    expect('status' in unpublished).toBe(true)
    await forUnpublish.sharing.flush()
    expect((await readStoredFile()).pendingCleanups).toBeUndefined()
    expect(forUnpublish.calls).toEqual([
      {
        method: 'DELETE',
        url: `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/workers/scripts/ob-aaaaaaaaaaaaaaaa`,
      },
    ])

    // Publishing a different artifact opportunistically deletes the orphan from ARTIFACT first.
    await seedCloudflareAccount([
      {
        target: 'cloudflare',
        ref: 'ob-aaaaaaaaaaaaaaaa',
        accountId: CF_ACCOUNT,
        artifactId: ARTIFACT,
        createdAt: START,
      },
    ])
    const forOther = await cloudflareSharing({
      randomBytes: [1],
      answers: [cfDeleteOk, cfUploadOk, cfPutOk, cfSubdomainOk],
    })
    const otherPublished = await forOther.sharing.publish(ARTIFACT_2, 1, 'cloudflare', 'public')
    expect('status' in otherPublished).toBe(true)
    await forOther.sharing.flush()
    expect(forOther.calls[0]).toMatchObject({
      method: 'DELETE',
      url: `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}/workers/scripts/ob-aaaaaaaaaaaaaaaa`,
    })
    expect((await readStoredFile()).pendingCleanups).toBeUndefined()

    // Reconnecting with a fixed token drains pending cleanups for that account.
    await seedCloudflareAccount([
      {
        target: 'cloudflare',
        ref: 'ob-aaaaaaaaaaaaaaaa',
        accountId: CF_ACCOUNT,
        artifactId: ARTIFACT,
        createdAt: START,
      },
    ])
    const forConnect = await cloudflareSharing({
      answers: [{ body: { success: true, result: { subdomain: 'demo' } } }, cfDeleteOk],
    })
    const connected = await forConnect.sharing.connect('new-working-token', CF_ACCOUNT)
    expect('status' in connected).toBe(true)
    await forConnect.sharing.flush()
    expect((await readStoredFile()).pendingCleanups).toBeUndefined()

    // Refresh drains pending cleanups too.
    await seedCloudflareAccount([
      {
        target: 'cloudflare',
        ref: 'ob-aaaaaaaaaaaaaaaa',
        accountId: CF_ACCOUNT,
        artifactId: ARTIFACT,
        createdAt: START,
      },
    ])
    const forRefresh = await cloudflareSharing({ answers: [cfDeleteOk] })
    await forRefresh.sharing.refresh()
    await forRefresh.sharing.flush()
    expect((await readStoredFile()).pendingCleanups).toBeUndefined()
  })

  it('does not delete an in-flight Worker when reconcile runs during publish', async () => {
    await seedCloudflareAccount()
    let releasePut!: () => void
    const putEntered = new Promise<void>((resolve) => {
      releasePut = resolve
    })
    let finishPut!: () => void
    const putHold = new Promise<void>((resolve) => {
      finishPut = resolve
    })

    const run = await cloudflareSharing({
      randomBytes: [0],
      answers: [cfUploadOk, cfPutOk, cfSubdomainOk],
      onRequest: async (call) => {
        if (call.method === 'PUT') {
          releasePut()
          await putHold
        }
      },
    })

    const publishPromise = run.sharing.publish(ARTIFACT, 1, 'cloudflare', 'public')
    await putEntered

    // Pending cleanup is already flushed to disk before PUT completes, but reconcile must skip it
    // because the Worker is actively in flight.
    expect((await readStoredFile()).pendingCleanups?.map((item) => item.ref)).toEqual([
      'ob-aaaaaaaaaaaaaaaa',
    ])
    await run.sharing.reconcile()
    expect(run.calls.some((call) => call.method === 'DELETE')).toBe(false)

    finishPut()
    const result = await publishPromise
    expect('status' in result).toBe(true)
    await run.sharing.flush()
    expect((await readStoredFile()).pendingCleanups).toBeUndefined()
  })
})

describe('Per-artifact concurrency serialization (#7294)', () => {
  const CF_ACCOUNT = '0123456789abcdef0123456789abcdef'
  const ARTIFACT_2 = `art_${'F'.repeat(26)}`

  interface RecordedCall {
    method: string
    url: string
    body: string | null
  }

  function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void
    const promise = new Promise<void>((res) => {
      resolve = res
    })
    return { promise, resolve }
  }

  async function seedState(options: {
    autoEnabled?: boolean
    cloudflare?: boolean
    published?: unknown[]
  }): Promise<void> {
    await writeFile(
      join(dir, 'published-artifacts.json'),
      JSON.stringify({
        version: 3,
        account: options.cloudflare
          ? {
              accountId: CF_ACCOUNT,
              subdomain: 'demo',
              token: 'cf-token',
              plainText: false,
            }
          : null,
        published: options.published ?? [],
        auto: {
          enabled: options.autoEnabled ?? false,
          confirmed: options.autoEnabled ?? false,
          chosen: options.autoEnabled ?? false,
          since: START,
          accountId: ACCOUNT.id,
          declined: [],
        },
      }),
    )
  }

  async function setupConcurrent(options: {
    handler: (call: RecordedCall) => Promise<Answer> | Answer
    briefs?: () => ArtifactBrief[]
    randomBytes?: number[]
  }) {
    const contentDir = join(dir, 'concurrent-content')
    await mkdir(contentDir, { recursive: true })
    const file = join(contentDir, 'index.html')
    await writeFile(file, '<h1>Concurrent</h1>')
    const calls: RecordedCall[] = []
    let seq = 0
    const sharing = await Sharing.load({
      userDataPath: dir,
      contentDir,
      host: {
        content: async (_id, version) => ({
          kind: 'found',
          version: version ?? 1,
          title: 'Concurrent',
          key: 'k',
          strict: false,
          files: [{ path: 'index.html', file, size: 19 }],
          ownerAccountId: ACCOUNT.id,
        }),
        artifacts: async () => options.briefs?.() ?? [created()],
      },
      kettu: {
        base: 'https://account.example',
        account: () => ACCOUNT,
        withToken: (call) => call('token'),
      },
      cipher: { encrypt: async (text) => text, decrypt: async (text) => text },
      encryptionAvailable: async () => true,
      plainText: () => false,
      fetch: async (url, init) => {
        const call: RecordedCall = {
          method: init.method ?? 'GET',
          url,
          body: typeof init.body === 'string' ? init.body : null,
        }
        calls.push(call)
        const answer = await options.handler(call)
        return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
          status: answer.status ?? 200,
        })
      },
      random: (size) => Buffer.alloc(size, options.randomBytes?.[seq++] ?? seq),
      now: () => clock,
    })
    return { sharing, calls }
  }

  async function readPersisted(): Promise<{
    published: {
      id: string
      target: string
      ref: string
      version: number
      access: string
      code: string | null
    }[]
    auto: { declined: string[] }
  }> {
    return JSON.parse(await readFile(join(dir, 'published-artifacts.json'), 'utf8'))
  }

  it('serializes in-flight auto-publish with concurrent manual Kettu public publish without creating a second page', async () => {
    await seedState({ autoEnabled: true })
    const postEntered = deferred()
    const postRelease = deferred()
    let remoteAccess: 'private' | 'public' = 'private'
    let postCount = 0

    const { sharing, calls } = await setupConcurrent({
      handler: async (call) => {
        if (call.method === 'POST' && call.url.includes('/api/v1/shares?access=')) {
          postCount++
          postEntered.resolve()
          await postRelease.promise
          return {
            status: 201,
            body: { id: PAGE, url: PAGE_URL, access: 'private', code: null },
          }
        }
        if (call.method === 'PATCH' && call.url.endsWith(`/api/v1/shares/${PAGE}`)) {
          const parsed = JSON.parse(call.body ?? '{}') as { access?: 'private' | 'public' }
          if (parsed.access) remoteAccess = parsed.access
          return { body: { access: remoteAccess, code: null, codeLocked: false } }
        }
        if (call.method === 'GET' && call.url.endsWith('/api/v1/shares')) {
          return listing([{ id: PAGE, url: PAGE_URL, bytes: 1, access: remoteAccess, code: null }])
        }
        return { status: 500 }
      },
    })

    clock = START + 20_000
    sharing.artifactsChanged()
    vi.advanceTimersByTime(60_000)
    await postEntered.promise

    // User clicks Publish with Public while auto-publish is still uploading.
    const manualPromise = sharing.publish(ARTIFACT, 1, 'kettu', 'public')
    await settle()
    expect(postCount).toBe(1)

    postRelease.resolve()
    const manualResult = await manualPromise
    await settle()
    await sharing.flush()

    expect('status' in manualResult).toBe(true)
    expect(postCount).toBe(1)
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(0)
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(1)
    expect(sharing.status().published).toHaveLength(1)
    expect(sharing.status().published[0]).toMatchObject({
      id: ARTIFACT,
      target: 'kettu',
      url: PAGE_URL,
      version: 1,
      access: 'public',
      code: null,
    })
    const saved = await readPersisted()
    expect(saved.published).toHaveLength(1)
    expect(saved.published[0]).toMatchObject({ id: ARTIFACT, ref: PAGE, access: 'public' })
  })

  it('upgrades an in-flight auto-published Kettu page to code access when manual publish chooses code', async () => {
    await seedState({ autoEnabled: true })
    const postEntered = deferred()
    const postRelease = deferred()
    let postCount = 0

    const { sharing, calls } = await setupConcurrent({
      handler: async (call) => {
        if (call.method === 'POST' && call.url.includes('/api/v1/shares?access=')) {
          postCount++
          postEntered.resolve()
          await postRelease.promise
          return {
            status: 201,
            body: { id: PAGE, url: PAGE_URL, access: 'private', code: null },
          }
        }
        if (call.method === 'PATCH' && call.url.endsWith(`/api/v1/shares/${PAGE}`)) {
          return { body: { access: 'code', code: 'abcd', codeLocked: false } }
        }
        if (call.method === 'GET' && call.url.endsWith('/api/v1/shares')) {
          return listing([{ id: PAGE, url: PAGE_URL, bytes: 1, access: 'private', code: null }])
        }
        return { status: 500 }
      },
    })

    clock = START + 20_000
    sharing.artifactsChanged()
    vi.advanceTimersByTime(60_000)
    await postEntered.promise

    const manualPromise = sharing.publish(ARTIFACT, 1, 'kettu', 'code')
    postRelease.resolve()
    const result = await manualPromise
    await settle()
    await sharing.flush()

    expect('status' in result).toBe(true)
    expect(postCount).toBe(1)
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(1)
    expect(sharing.status().published[0]).toMatchObject({
      id: ARTIFACT,
      target: 'kettu',
      access: 'code',
      code: 'abcd',
    })
  })

  it('keeps manual Kettu public access when auto-publish races behind an in-flight manual publish', async () => {
    await seedState({ autoEnabled: true })
    const postEntered = deferred()
    const postRelease = deferred()
    let postCount = 0

    const { sharing, calls } = await setupConcurrent({
      handler: async (call) => {
        if (call.method === 'POST' && call.url.includes('/api/v1/shares?access=')) {
          postCount++
          postEntered.resolve()
          await postRelease.promise
          return {
            status: 201,
            body: { id: PAGE, url: PAGE_URL, access: 'public', code: null },
          }
        }
        if (call.method === 'GET' && call.url.endsWith('/api/v1/shares')) {
          return listing([{ id: PAGE, url: PAGE_URL, bytes: 1, access: 'public', code: null }])
        }
        return { status: 500 }
      },
    })

    const manualPromise = sharing.publish(ARTIFACT, 1, 'kettu', 'public')
    await postEntered.promise

    // Auto-publish triggers while manual public publish is in flight.
    clock = START + 20_000
    sharing.artifactsChanged()
    vi.advanceTimersByTime(60_000)
    await settle()
    expect(postCount).toBe(1)

    postRelease.resolve()
    const manualResult = await manualPromise
    await settle()
    await sharing.flush()

    expect('status' in manualResult).toBe(true)
    expect(postCount).toBe(1)
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(0)
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(0)
    expect(sharing.status().published).toHaveLength(1)
    expect(sharing.status().published[0]).toMatchObject({
      id: ARTIFACT,
      target: 'kettu',
      access: 'public',
      version: 1,
    })
  })

  it('does not create an orphan Cloudflare Worker or flip Kettu access when manual Cloudflare publish races an in-flight Kettu auto-publish', async () => {
    await seedState({ autoEnabled: true, cloudflare: true })
    const postEntered = deferred()
    const postRelease = deferred()
    let kettuPosts = 0
    let cfCalls = 0

    const { sharing, calls } = await setupConcurrent({
      randomBytes: [0, 1],
      handler: async (call) => {
        if (call.url.includes('api.cloudflare.com')) {
          cfCalls++
          return { body: { success: true, result: { jwt: 'jwt', buckets: [] } } }
        }
        if (call.method === 'POST' && call.url.includes('/api/v1/shares?access=')) {
          kettuPosts++
          postEntered.resolve()
          await postRelease.promise
          return {
            status: 201,
            body: { id: PAGE, url: PAGE_URL, access: 'private', code: null },
          }
        }
        if (call.method === 'GET' && call.url.endsWith('/api/v1/shares')) {
          return listing([{ id: PAGE, url: PAGE_URL, bytes: 1, access: 'private', code: null }])
        }
        return { status: 500 }
      },
    })

    clock = START + 20_000
    sharing.artifactsChanged()
    vi.advanceTimersByTime(60_000)
    await postEntered.promise

    const manualPromise = sharing.publish(ARTIFACT, 1, 'cloudflare', 'public')
    await settle()
    expect(cfCalls).toBe(0)

    postRelease.resolve()
    const manualResult = await manualPromise
    await settle()
    await sharing.flush()

    expect('status' in manualResult).toBe(true)
    expect(kettuPosts).toBe(1)
    expect(cfCalls).toBe(0)
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(0)
    expect(sharing.status().published).toHaveLength(1)
    expect(sharing.status().published[0]).toMatchObject({
      id: ARTIFACT,
      target: 'kettu',
      access: 'private',
    })
  })

  it('does not create an orphan Kettu page when auto-publish races behind an in-flight manual Cloudflare publish', async () => {
    await seedState({ autoEnabled: true, cloudflare: true })
    const putEntered = deferred()
    const putRelease = deferred()
    let kettuCalls = 0
    const cfWorkers = new Set<string>()

    const { sharing } = await setupConcurrent({
      randomBytes: [0, 1],
      handler: async (call) => {
        if (call.url.includes('account.example')) {
          kettuCalls++
          return listing([])
        }
        const workerMatch = /\/workers\/scripts\/(ob-[a-z2-7]+)/.exec(call.url)
        if (workerMatch?.[1]) cfWorkers.add(workerMatch[1])
        if (call.method === 'POST' && call.url.endsWith('/assets-upload-session')) {
          return { body: { success: true, result: { jwt: 'jwt', buckets: [] } } }
        }
        if (call.method === 'PUT') {
          putEntered.resolve()
          await putRelease.promise
          return { body: { success: true, result: { id: 'ok' } } }
        }
        if (call.method === 'POST' && call.url.endsWith('/subdomain')) {
          return { body: { success: true, result: { enabled: true } } }
        }
        return { status: 500 }
      },
    })

    const manualPromise = sharing.publish(ARTIFACT, 1, 'cloudflare', 'public')
    await putEntered.promise

    clock = START + 20_000
    sharing.artifactsChanged()
    vi.advanceTimersByTime(60_000)
    await settle()
    expect(kettuCalls).toBe(0)

    putRelease.resolve()
    const manualResult = await manualPromise
    await settle()
    await sharing.flush()

    expect('status' in manualResult).toBe(true)
    expect(kettuCalls).toBe(0)
    expect([...cfWorkers]).toEqual(['ob-aaaaaaaaaaaaaaaa'])
    expect(sharing.status().published).toHaveLength(1)
    expect(sharing.status().published[0]).toMatchObject({
      id: ARTIFACT,
      target: 'cloudflare',
      url: 'https://ob-aaaaaaaaaaaaaaaa.demo.workers.dev/',
    })
  })

  it('allocates only one Cloudflare Worker for concurrent manual publishes and updates it in place for a newer version', async () => {
    await seedState({ cloudflare: true })
    const putEntered = deferred()
    const putRelease = deferred()
    const cfWorkers = new Set<string>()
    let putCount = 0

    const { sharing } = await setupConcurrent({
      randomBytes: [0, 1],
      handler: async (call) => {
        const workerMatch = /\/workers\/scripts\/(ob-[a-z2-7]+)/.exec(call.url)
        if (workerMatch?.[1]) cfWorkers.add(workerMatch[1])
        if (call.method === 'POST' && call.url.endsWith('/assets-upload-session')) {
          return { body: { success: true, result: { jwt: 'jwt', buckets: [] } } }
        }
        if (call.method === 'PUT') {
          putCount++
          if (putCount === 1) {
            putEntered.resolve()
            await putRelease.promise
          }
          return { body: { success: true, result: { id: 'ok' } } }
        }
        if (call.method === 'POST' && call.url.endsWith('/subdomain')) {
          return { body: { success: true, result: { enabled: true } } }
        }
        return { status: 500 }
      },
    })

    const firstPromise = sharing.publish(ARTIFACT, 1, 'cloudflare', 'public')
    await putEntered.promise

    const sameVersionPromise = sharing.publish(ARTIFACT, 1, 'cloudflare', 'public')
    const newerVersionPromise = sharing.publish(ARTIFACT, 2, 'cloudflare', 'public')
    await settle()
    expect(putCount).toBe(1)

    putRelease.resolve()
    const [r1, r2, r3] = await Promise.all([firstPromise, sameVersionPromise, newerVersionPromise])
    await sharing.flush()

    expect('status' in r1 && 'status' in r2 && 'status' in r3).toBe(true)
    expect([...cfWorkers]).toEqual(['ob-aaaaaaaaaaaaaaaa'])
    // Only initial publish (v1) + in-place update (v2); same-version concurrent call skips redundant PUT.
    expect(putCount).toBe(2)
    expect(sharing.status().published).toHaveLength(1)
    expect(sharing.status().published[0]).toMatchObject({
      id: ARTIFACT,
      target: 'cloudflare',
      version: 2,
      url: 'https://ob-aaaaaaaaaaaaaaaa.demo.workers.dev/',
    })
  })

  it('waits for an in-flight publish before unpublishing so the remote page is deleted and declined', async () => {
    await seedState({ autoEnabled: true })
    const postEntered = deferred()
    const postRelease = deferred()
    const methods: string[] = []
    let existsRemotely = false

    const { sharing } = await setupConcurrent({
      handler: async (call) => {
        methods.push(`${call.method} ${call.url}`)
        if (call.method === 'POST' && call.url.includes('/api/v1/shares?access=')) {
          postEntered.resolve()
          await postRelease.promise
          existsRemotely = true
          return {
            status: 201,
            body: { id: PAGE, url: PAGE_URL, access: 'private', code: null },
          }
        }
        if (call.method === 'DELETE' && call.url.endsWith(`/api/v1/shares/${PAGE}`)) {
          existsRemotely = false
          return { status: 204 }
        }
        if (call.method === 'GET' && call.url.endsWith('/api/v1/shares')) {
          return listing(
            existsRemotely
              ? [{ id: PAGE, url: PAGE_URL, bytes: 1, access: 'private', code: null }]
              : [],
          )
        }
        return { status: 500 }
      },
    })

    clock = START + 20_000
    sharing.artifactsChanged()
    vi.advanceTimersByTime(60_000)
    await postEntered.promise

    const unpublishPromise = sharing.unpublish(ARTIFACT)
    await settle()
    expect(methods.some((m) => m.startsWith('DELETE'))).toBe(false)

    postRelease.resolve()
    const unpublishResult = await unpublishPromise
    await settle()
    await sharing.flush()

    expect('status' in unpublishResult).toBe(true)
    expect(existsRemotely).toBe(false)
    expect(methods.some((m) => m === `DELETE https://account.example/api/v1/shares/${PAGE}`)).toBe(
      true,
    )
    expect(sharing.status().published).toEqual([])
    const saved = await readPersisted()
    expect(saved.published).toEqual([])
    expect(saved.auto.declined).toContain(ARTIFACT)
  })

  it('prevents auto-publish from re-publishing an artifact while its unpublish is in flight', async () => {
    await seedState({
      autoEnabled: true,
      published: [
        {
          id: ARTIFACT,
          target: 'kettu',
          ref: PAGE,
          url: PAGE_URL,
          version: 1,
          publishedAt: START,
          accountId: ACCOUNT.id,
          accountEmail: ACCOUNT.email,
          access: 'private',
          code: null,
        },
      ],
    })
    const deleteEntered = deferred()
    const deleteRelease = deferred()
    let postOrPutCalls = 0

    const { sharing } = await setupConcurrent({
      briefs: () => [
        {
          id: ARTIFACT,
          version: 2,
          createdAt: START + 1_000,
          updatedAt: START + 1_000,
          deleted: false,
        },
      ],
      handler: async (call) => {
        if (call.method === 'DELETE' && call.url.endsWith(`/api/v1/shares/${PAGE}`)) {
          deleteEntered.resolve()
          await deleteRelease.promise
          return { status: 204 }
        }
        if (call.method === 'POST' || call.method === 'PUT') {
          postOrPutCalls++
          return { status: 201, body: { id: PAGE, url: PAGE_URL, access: 'private', code: null } }
        }
        if (call.method === 'GET' && call.url.endsWith('/api/v1/shares')) {
          return listing([])
        }
        return { status: 500 }
      },
    })

    const unpublishPromise = sharing.unpublish(ARTIFACT)
    await deleteEntered.promise

    // Auto-update triggers for v2 while v1 is being unpublished.
    clock = START + 20_000
    sharing.artifactsChanged()
    vi.advanceTimersByTime(60_000)
    await settle()

    deleteRelease.resolve()
    const unpublishResult = await unpublishPromise
    await settle()
    await sharing.flush()

    expect('status' in unpublishResult).toBe(true)
    expect(postOrPutCalls).toBe(0)
    expect(sharing.status().published).toEqual([])
    expect((await readPersisted()).auto.declined).toContain(ARTIFACT)
  })

  it('lets a waiting manual Cloudflare publish succeed after an in-flight Kettu auto-publish fails', async () => {
    await seedState({ autoEnabled: true, cloudflare: true })
    const kettuEntered = deferred()
    const kettuRelease = deferred()

    const { sharing } = await setupConcurrent({
      randomBytes: [0],
      handler: async (call) => {
        if (call.method === 'POST' && call.url.includes('/api/v1/shares?access=')) {
          kettuEntered.resolve()
          await kettuRelease.promise
          return {
            status: 413,
            body: { error: 'storage_full', message: 'Storage full' },
          }
        }
        if (call.method === 'POST' && call.url.endsWith('/assets-upload-session')) {
          return { body: { success: true, result: { jwt: 'jwt', buckets: [] } } }
        }
        if (call.method === 'PUT') {
          return { body: { success: true, result: { id: 'ok' } } }
        }
        if (call.method === 'POST' && call.url.endsWith('/subdomain')) {
          return { body: { success: true, result: { enabled: true } } }
        }
        return { status: 500 }
      },
    })

    clock = START + 20_000
    sharing.artifactsChanged()
    vi.advanceTimersByTime(60_000)
    await kettuEntered.promise

    const manualPromise = sharing.publish(ARTIFACT, 1, 'cloudflare', 'public')
    kettuRelease.resolve()
    const manualResult = await manualPromise
    await settle()
    await sharing.flush()

    expect('status' in manualResult).toBe(true)
    expect(sharing.status().published).toHaveLength(1)
    expect(sharing.status().published[0]).toMatchObject({
      id: ARTIFACT,
      target: 'cloudflare',
      url: 'https://ob-aaaaaaaaaaaaaaaa.demo.workers.dev/',
    })
  })

  it('prevents a stale concurrent refresh listing from reverting a newer setAccess change', async () => {
    await seedState({
      published: [
        {
          id: ARTIFACT,
          target: 'kettu',
          ref: PAGE,
          url: PAGE_URL,
          version: 1,
          publishedAt: START,
          accountId: ACCOUNT.id,
          accountEmail: ACCOUNT.email,
          access: 'private',
          code: null,
        },
      ],
    })
    const listEntered = deferred()
    const listRelease = deferred()

    const { sharing } = await setupConcurrent({
      handler: async (call) => {
        if (call.method === 'GET' && call.url.endsWith('/api/v1/shares')) {
          listEntered.resolve()
          await listRelease.promise
          // Stale snapshot taken before setAccess completed.
          return listing([{ id: PAGE, url: PAGE_URL, bytes: 1, access: 'private', code: null }])
        }
        if (call.method === 'PATCH' && call.url.endsWith(`/api/v1/shares/${PAGE}`)) {
          return { body: { access: 'public', code: null, codeLocked: false } }
        }
        return { status: 500 }
      },
    })

    const refreshPromise = sharing.refresh()
    await listEntered.promise

    const accessResult = await sharing.setAccess(ARTIFACT, 'public')
    expect('status' in accessResult).toBe(true)
    expect(sharing.status().published[0]?.access).toBe('public')

    listRelease.resolve()
    await refreshPromise
    expect(sharing.status().published[0]?.access).toBe('public')
  })

  it('allows publishing different artifacts concurrently without blocking one another', async () => {
    await seedState({})
    const firstEntered = deferred()
    const firstRelease = deferred()
    const page2 = 'zzzzzzzzzzzzzzzzzzzz'
    const page2Url = `https://${page2}.pages.example/`
    let postIndex = 0
    const createdPages: { id: string; url: string; bytes: number; access: string; code: null }[] =
      []

    const { sharing } = await setupConcurrent({
      handler: async (call) => {
        if (call.method === 'POST' && call.url.includes('/api/v1/shares?access=')) {
          const current = ++postIndex
          if (current === 1) {
            firstEntered.resolve()
            await firstRelease.promise
            createdPages.push({
              id: PAGE,
              url: PAGE_URL,
              bytes: 1,
              access: 'private',
              code: null,
            })
            return { status: 201, body: { id: PAGE, url: PAGE_URL, access: 'private', code: null } }
          }
          createdPages.push({
            id: page2,
            url: page2Url,
            bytes: 1,
            access: 'public',
            code: null,
          })
          return { status: 201, body: { id: page2, url: page2Url, access: 'public', code: null } }
        }
        if (call.method === 'GET' && call.url.endsWith('/api/v1/shares')) {
          return listing(createdPages)
        }
        return { status: 500 }
      },
    })

    const firstPromise = sharing.publish(ARTIFACT, 1, 'kettu', 'private')
    await firstEntered.promise

    // Second artifact must complete while the first artifact is still blocked in flight.
    const secondResult = await sharing.publish(ARTIFACT_2, 1, 'kettu', 'public')
    expect('status' in secondResult).toBe(true)
    expect(sharing.status().published.map((p) => p.id)).toEqual([ARTIFACT_2])

    firstRelease.resolve()
    const firstResult = await firstPromise
    expect('status' in firstResult).toBe(true)
    expect(
      sharing
        .status()
        .published.map((p) => p.id)
        .sort(),
    ).toEqual([ARTIFACT, ARTIFACT_2].sort())
  })
})

describe('Stale published-page response guards (#7480)', () => {
  const PAGE_A = 'aaaaaaaaaa'
  const PAGE_A_URL = `https://${PAGE_A}.pages.example/`
  const PAGE_B = 'bbbbbbbbbb'
  const PAGE_B_URL = `https://${PAGE_B}.pages.example/`
  const ACCOUNT_B = { id: '7a1122bb-9c00-4d11-9e22-00c04fc964aa', email: 'bob@example.com' }
  const CF_ACCOUNT = '0123456789abcdef0123456789abcdef'
  const CF_WORKER = 'ob-cccccccccccccccc'
  const CF_WORKER_URL = `https://${CF_WORKER}.demo.workers.dev/`

  interface RecordedCall {
    method: string
    url: string
    body: string | null
  }

  function deferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void
    const promise = new Promise<void>((res) => {
      resolve = res
    })
    return { promise, resolve }
  }

  async function createFixture(options: {
    store?: SharingStore
    account?: () => { id: string; email: string } | null
    briefs?: () => Promise<ArtifactBrief[] | null> | ArtifactBrief[]
    handler: (call: RecordedCall) => Promise<Answer> | Answer
    changed?: (status: ReturnType<Sharing['status']>) => void
    now?: () => number
  }) {
    const contentDir = join(dir, 'stale-guard-content')
    await mkdir(contentDir, { recursive: true })
    const file = join(contentDir, 'index.html')
    await writeFile(file, '<h1>Guard</h1>')
    const calls: RecordedCall[] = []
    const cipher = { encrypt: async (text: string) => text, decrypt: async (text: string) => text }
    const store = options.store ?? (await SharingStore.load(dir, cipher))
    const sharing = await Sharing.load({
      userDataPath: dir,
      contentDir,
      store,
      host: {
        content: async (_id, version) => ({
          kind: 'found',
          version: version ?? 1,
          title: 'Guard',
          key: 'k',
          strict: false,
          files: [{ path: 'index.html', file, size: 14 }],
          ownerAccountId: (options.account ? options.account() : ACCOUNT)?.id ?? null,
        }),
        artifacts: async () => (options.briefs ? await options.briefs() : [created()]),
      },
      kettu: {
        base: 'https://account.example',
        account: options.account ?? (() => ACCOUNT),
        withToken: (call) => call('token'),
      },
      cipher,
      encryptionAvailable: async () => true,
      plainText: () => false,
      fetch: async (url, init) => {
        const call: RecordedCall = {
          method: init.method ?? 'GET',
          url,
          body: typeof init.body === 'string' ? init.body : null,
        }
        calls.push(call)
        const answer = await options.handler(call)
        return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
          status: answer.status ?? 200,
        })
      },
      changed: options.changed,
      now: options.now ?? (() => clock),
    })
    return { sharing, store, calls }
  }

  async function readPublishedDisk(): Promise<PublishedPage[]> {
    const raw = JSON.parse(await readFile(join(dir, 'published-artifacts.json'), 'utf8')) as {
      published: PublishedPage[]
    }
    return raw.published
  }

  it('guards SharingStore.forget and updatePage by full target, account, and ref identity', async () => {
    const cipher = { encrypt: async (text: string) => text, decrypt: async (text: string) => text }
    const store = await SharingStore.load(dir, cipher)
    const pageA: PublishedPage = {
      id: ARTIFACT,
      target: 'kettu',
      ref: PAGE_A,
      url: PAGE_A_URL,
      version: 1,
      publishedAt: START,
      accountId: ACCOUNT.id,
      accountEmail: ACCOUNT.email,
      access: 'private',
      code: null,
    }
    const pageB: PublishedPage = {
      ...pageA,
      ref: PAGE_B,
      url: PAGE_B_URL,
      version: 2,
      publishedAt: START + 1_000,
    }

    store.put(pageA)
    store.put(pageB)

    // Mismatched ref, target, or accountId must never forget or update Page B.
    expect(samePublishedPage(pageA, pageB)).toBe(false)
    expect(store.forget(pageA)).toBe(false)
    expect(store.forget({ ...pageB, target: 'cloudflare' })).toBe(false)
    expect(store.forget({ ...pageB, accountId: ACCOUNT_B.id })).toBe(false)
    expect(store.updatePage(pageA, (cur) => ({ ...cur, version: 99 }))).toBe(false)
    expect(
      store.updatePage({ ...pageB, target: 'cloudflare' }, (cur) => ({ ...cur, version: 99 })),
    ).toBe(false)
    expect(
      store.updatePage({ ...pageB, accountId: ACCOUNT_B.id }, (cur) => ({ ...cur, version: 99 })),
    ).toBe(false)
    expect(store.page(ARTIFACT)).toEqual(pageB)

    // Exact identity match updates and forgets cleanly.
    expect(store.updatePage(pageB, (cur) => ({ ...cur, version: 3 }))).toBe(true)
    expect(store.page(ARTIFACT)?.version).toBe(3)
    expect(store.forget(pageB)).toBe(true)
    expect(store.page(ARTIFACT)).toBeUndefined()

    await store.flush()
    expect(await readPublishedDisk()).toEqual([])
  })

  it('keeps Page B intact on disk and in memory across POST A -> in-flight PUT A -> DELETE A -> POST B -> PUT A 404', async () => {
    const putEntered = deferred()
    const putRelease = deferred()
    const remote = new Map<
      string,
      { id: string; url: string; bytes: number; access: 'private'; code: null }
    >()
    let postSeq = 0
    const caller1Changes: ReturnType<Sharing['status']>[] = []

    const handler = async (call: RecordedCall): Promise<Answer> => {
      if (call.method === 'POST' && call.url.includes('/api/v1/shares?access=')) {
        const ref = ++postSeq === 1 ? PAGE_A : PAGE_B
        const url = ref === PAGE_A ? PAGE_A_URL : PAGE_B_URL
        remote.set(ref, { id: ref, url, bytes: 1, access: 'private', code: null })
        return { status: 201, body: { id: ref, url, access: 'private', code: null } }
      }
      if (call.method === 'PUT' && call.url.endsWith(`/api/v1/shares/${PAGE_A}`)) {
        putEntered.resolve()
        await putRelease.promise
        if (!remote.has(PAGE_A)) {
          return { status: 404, body: { error: 'not_found', message: 'Page not found' } }
        }
        return { status: 200, body: {} }
      }
      if (call.method === 'DELETE' && call.url.includes('/api/v1/shares/')) {
        const ref = call.url.slice(call.url.lastIndexOf('/') + 1)
        remote.delete(ref)
        return { status: 204 }
      }
      if (call.method === 'GET' && call.url.endsWith('/api/v1/shares')) {
        return listing([...remote.values()])
      }
      return { status: 500 }
    }

    const caller1 = await createFixture({
      handler,
      changed: (status) => caller1Changes.push(status),
    })
    const caller2 = await createFixture({ store: caller1.store, handler })

    // 1. POST A (v1)
    const pubA = await caller1.sharing.publish(ARTIFACT, 1, 'kettu', 'private')
    expect('status' in pubA).toBe(true)
    expect(caller1.store.page(ARTIFACT)?.ref).toBe(PAGE_A)

    // 2. Start PUT A (v2) and hold it in flight.
    const staleUpdatePromise = caller1.sharing.update(ARTIFACT, 2)
    await putEntered.promise
    caller1Changes.length = 0

    // 3. DELETE A and POST B (v2), flushing Page B to disk before stale PUT A settles.
    clock = START + 2_000
    const unpubA = await caller2.sharing.unpublish(ARTIFACT)
    expect('status' in unpubA).toBe(true)
    expect(remote.has(PAGE_A)).toBe(false)

    const pubB = await caller2.sharing.publish(ARTIFACT, 2, 'kettu', 'private')
    expect('status' in pubB).toBe(true)
    await caller2.sharing.flush()
    expect((await readPublishedDisk()).map((p) => p.ref)).toEqual([PAGE_B])

    // 4. Stale PUT A resolves with 404 not_found — must NOT forget Page B!
    putRelease.resolve()
    const staleResult = await staleUpdatePromise
    expect(staleResult).toMatchObject({ failed: 'not_found' })
    expect(caller1Changes).toEqual([])

    await caller1.sharing.flush()
    expect(caller1.store.page(ARTIFACT)).toMatchObject({
      id: ARTIFACT,
      target: 'kettu',
      accountId: ACCOUNT.id,
      ref: PAGE_B,
      url: PAGE_B_URL,
      version: 2,
      access: 'private',
    })
    expect(caller2.sharing.status().published).toHaveLength(1)
    expect(caller2.sharing.status().published[0]).toMatchObject({
      id: ARTIFACT,
      url: PAGE_B_URL,
      version: 2,
    })
    expect((await readPublishedDisk()).map((p) => p.ref)).toEqual([PAGE_B])

    // 5. Refresh, reload from disk, reconcile, and subsequent unpublish must all still see and delete Page B.
    await caller2.sharing.refresh()
    expect(caller2.sharing.status().published.map((p) => p.url)).toEqual([PAGE_B_URL])

    const reloaded = await createFixture({ handler })
    await reloaded.sharing.reconcile()
    await reloaded.sharing.flush()
    expect(reloaded.sharing.status().published.map((p) => p.url)).toEqual([PAGE_B_URL])
    expect([...remote.keys()]).toEqual([PAGE_B])

    const unpubB = await reloaded.sharing.unpublish(ARTIFACT)
    expect('status' in unpubB).toBe(true)
    expect([...remote.keys()]).toEqual([])
    await reloaded.sharing.flush()
    expect(await readPublishedDisk()).toEqual([])
  })

  it('does not clobber Page B metadata when a stale PUT A resolves with 200 after DELETE A -> POST B', async () => {
    const putEntered = deferred()
    const putRelease = deferred()
    let postSeq = 0

    const handler = async (call: RecordedCall): Promise<Answer> => {
      if (call.method === 'POST' && call.url.includes('/api/v1/shares?access=')) {
        const isFirst = ++postSeq === 1
        const ref = isFirst ? PAGE_A : PAGE_B
        const url = isFirst ? PAGE_A_URL : PAGE_B_URL
        const access = isFirst ? 'private' : 'public'
        return { status: 201, body: { id: ref, url, access, code: null } }
      }
      if (call.method === 'PUT' && call.url.endsWith(`/api/v1/shares/${PAGE_A}`)) {
        putEntered.resolve()
        await putRelease.promise
        return { status: 200, body: {} }
      }
      if (call.method === 'DELETE' && call.url.endsWith(`/api/v1/shares/${PAGE_A}`)) {
        return { status: 204 }
      }
      if (call.method === 'GET' && call.url.endsWith('/api/v1/shares')) {
        return listing(
          postSeq >= 2
            ? [{ id: PAGE_B, url: PAGE_B_URL, bytes: 2, access: 'public', code: null }]
            : [{ id: PAGE_A, url: PAGE_A_URL, bytes: 1, access: 'private', code: null }],
        )
      }
      return { status: 500 }
    }

    const caller1 = await createFixture({ handler })
    const caller2 = await createFixture({ store: caller1.store, handler })

    await caller1.sharing.publish(ARTIFACT, 1, 'kettu', 'private')

    clock = START + 1_000
    const staleUpdatePromise = caller1.sharing.update(ARTIFACT, 2)
    await putEntered.promise

    // Replace Page A with Page B at v3, public, publishedAt = START + 5_000.
    clock = START + 5_000
    await caller2.sharing.unpublish(ARTIFACT)
    await caller2.sharing.publish(ARTIFACT, 3, 'kettu', 'public')
    await caller2.sharing.flush()
    const caller1CallsBeforeRelease = caller1.calls.length

    // Stale PUT A resolves 200 at START + 9_000 — must NOT overwrite Page B's version, publishedAt, or trigger listKettu.
    clock = START + 9_000
    putRelease.resolve()
    const staleResult = await staleUpdatePromise
    expect('status' in staleResult).toBe(true)
    expect(caller1.calls.length).toBe(caller1CallsBeforeRelease)

    await caller1.sharing.flush()
    expect(caller1.store.page(ARTIFACT)).toMatchObject({
      id: ARTIFACT,
      target: 'kettu',
      accountId: ACCOUNT.id,
      ref: PAGE_B,
      url: PAGE_B_URL,
      version: 3,
      publishedAt: START + 5_000,
      access: 'public',
    })
    const disk = await readPublishedDisk()
    expect(disk).toHaveLength(1)
    expect(disk[0]).toMatchObject({
      ref: PAGE_B,
      version: 3,
      publishedAt: START + 5_000,
      access: 'public',
    })
  })

  it('forgets Page A normally on legitimate PUT A 404 when Page A is still the current record', async () => {
    const changes: ReturnType<Sharing['status']>[] = []
    const { sharing, store } = await createFixture({
      changed: (status) => changes.push(status),
      handler: async (call) => {
        if (call.method === 'POST' && call.url.includes('/api/v1/shares?access=')) {
          return {
            status: 201,
            body: { id: PAGE_A, url: PAGE_A_URL, access: 'private', code: null },
          }
        }
        if (call.method === 'GET' && call.url.endsWith('/api/v1/shares')) {
          return listing([{ id: PAGE_A, url: PAGE_A_URL, bytes: 1, access: 'private', code: null }])
        }
        if (call.method === 'PUT' && call.url.endsWith(`/api/v1/shares/${PAGE_A}`)) {
          return { status: 404, body: { error: 'not_found', message: 'Deleted remotely' } }
        }
        return { status: 500 }
      },
    })

    await sharing.publish(ARTIFACT, 1, 'kettu', 'private')
    await sharing.flush()
    expect((await readPublishedDisk()).map((p) => p.ref)).toEqual([PAGE_A])
    changes.length = 0

    const updated = await sharing.update(ARTIFACT, 2)
    expect(updated).toEqual({ failed: 'not_found', message: 'Deleted remotely' })
    expect(store.page(ARTIFACT)).toBeUndefined()
    expect(sharing.status().published).toEqual([])
    expect(changes).toHaveLength(1)
    expect(changes[0]?.published).toEqual([])

    await sharing.flush()
    expect(await readPublishedDisk()).toEqual([])
    expect(await sharing.openLink(ARTIFACT)).toMatchObject({ failed: 'not_found' })
  })

  it('refuses stale PUT 404/200 and stale setAccess when target or accountId changed even with the same ref', async () => {
    const put404Entered = deferred()
    const put404Release = deferred()
    const put200Entered = deferred()
    const put200Release = deferred()
    const patchEntered = deferred()
    const patchRelease = deferred()
    let putSeq = 0

    const handler = async (call: RecordedCall): Promise<Answer> => {
      if (call.method === 'PUT' && call.url.endsWith(`/api/v1/shares/${PAGE_A}`)) {
        if (++putSeq === 1) {
          put404Entered.resolve()
          await put404Release.promise
          return { status: 404, body: { error: 'not_found', message: 'Gone' } }
        }
        put200Entered.resolve()
        await put200Release.promise
        return { status: 200, body: {} }
      }
      if (call.method === 'PATCH' && call.url.endsWith(`/api/v1/shares/${PAGE_A}`)) {
        patchEntered.resolve()
        await patchRelease.promise
        return { body: { access: 'code', code: '1234', codeLocked: true } }
      }
      return { status: 500 }
    }

    const fx = await createFixture({ handler })
    const original: PublishedPage = {
      id: ARTIFACT,
      target: 'kettu',
      ref: PAGE_A,
      url: PAGE_A_URL,
      version: 1,
      publishedAt: START,
      accountId: ACCOUNT.id,
      accountEmail: ACCOUNT.email,
      access: 'private',
      code: null,
    }
    const replacementSameRefOtherAccount: PublishedPage = {
      ...original,
      accountId: ACCOUNT_B.id,
      accountEmail: ACCOUNT_B.email,
      version: 5,
      publishedAt: START + 3_000,
      access: 'public',
      code: null,
    }

    // 1. Stale PUT 404 must not forget a replacement record that has the same ref under a different accountId.
    fx.store.put(original)
    const stale404 = fx.sharing.update(ARTIFACT, 2)
    await put404Entered.promise
    fx.store.put(replacementSameRefOtherAccount)
    put404Release.resolve()
    expect(await stale404).toMatchObject({ failed: 'not_found' })
    expect(fx.store.page(ARTIFACT)).toEqual(replacementSameRefOtherAccount)

    // 2. Stale PUT 200 must not overwrite a replacement record that moved to Cloudflare.
    const cfReplacement: PublishedPage = {
      id: ARTIFACT,
      target: 'cloudflare',
      ref: CF_WORKER,
      url: CF_WORKER_URL,
      version: 4,
      publishedAt: START + 4_000,
      accountId: CF_ACCOUNT,
      accountEmail: null,
      access: 'public',
      code: null,
    }
    fx.store.put(original)
    const stale200 = fx.sharing.update(ARTIFACT, 2)
    await put200Entered.promise
    fx.store.put(cfReplacement)
    put200Release.resolve()
    expect('status' in (await stale200)).toBe(true)
    expect(fx.store.page(ARTIFACT)).toEqual(cfReplacement)

    // 3. Stale PATCH (setAccess) must not overwrite replacement access/code or mark replacement codeLocked.
    fx.store.put(original)
    const stalePatch = fx.sharing.setAccess(ARTIFACT, 'code')
    await patchEntered.promise
    fx.store.put(replacementSameRefOtherAccount)
    patchRelease.resolve()
    await stalePatch
    expect(fx.store.page(ARTIFACT)).toEqual(replacementSameRefOtherAccount)

    // Switch to ACCOUNT_B and confirm the stale PATCH did not set codeLocked on ACCOUNT_B's page.
    const viewB = await createFixture({
      store: fx.store,
      account: () => ACCOUNT_B,
      handler,
    })
    expect(viewB.sharing.status().published[0]).toMatchObject({
      id: ARTIFACT,
      access: 'public',
      codeLocked: false,
    })
  })

  it('serializes single-instance in-flight PUT A with unpublish + republish so Page B survives both 404 and 200', async () => {
    for (const putStatus of [404, 200] as const) {
      const subDir = await mkdtemp(join(tmpdir(), `kettu-sharing-seq-${putStatus}-`))
      const savedDir = dir
      dir = subDir
      try {
        const putEntered = deferred()
        const putRelease = deferred()
        let postSeq = 0
        const remote = new Map<
          string,
          { id: string; url: string; bytes: number; access: 'private'; code: null }
        >()

        const { sharing, store } = await createFixture({
          handler: async (call) => {
            if (call.method === 'POST' && call.url.includes('/api/v1/shares?access=')) {
              const ref = ++postSeq === 1 ? PAGE_A : PAGE_B
              const url = ref === PAGE_A ? PAGE_A_URL : PAGE_B_URL
              remote.set(ref, { id: ref, url, bytes: 1, access: 'private', code: null })
              return { status: 201, body: { id: ref, url, access: 'private', code: null } }
            }
            if (call.method === 'PUT' && call.url.endsWith(`/api/v1/shares/${PAGE_A}`)) {
              putEntered.resolve()
              await putRelease.promise
              return putStatus === 404
                ? { status: 404, body: { error: 'not_found', message: 'Gone' } }
                : { status: 200, body: {} }
            }
            if (call.method === 'DELETE' && call.url.endsWith(`/api/v1/shares/${PAGE_A}`)) {
              remote.delete(PAGE_A)
              return { status: 204 }
            }
            if (call.method === 'GET' && call.url.endsWith('/api/v1/shares')) {
              return listing([...remote.values()])
            }
            return { status: 500 }
          },
        })

        await sharing.publish(ARTIFACT, 1, 'kettu', 'private')
        const updateP = sharing.update(ARTIFACT, 2)
        await putEntered.promise

        const unpubP = sharing.unpublish(ARTIFACT)
        const repubP = sharing.publish(ARTIFACT, 2, 'kettu', 'private')

        putRelease.resolve()
        const [updateRes, unpubRes, repubRes] = await Promise.all([updateP, unpubP, repubP])
        expect(putStatus === 404 ? 'failed' in updateRes : 'status' in updateRes).toBe(true)
        expect('status' in unpubRes).toBe(true)
        expect('status' in repubRes).toBe(true)

        await sharing.flush()
        expect(store.page(ARTIFACT)).toMatchObject({ ref: PAGE_B, version: 2 })
        expect((await readPublishedDisk()).map((p) => p.ref)).toEqual([PAGE_B])
      } finally {
        dir = savedDir
        await rm(subDir, { recursive: true, force: true })
      }
    }
  })

  it('prevents an older overlapping refresh from reverting newer metadata/storage and prevents stale reconcile from unpublishing a newly published page', async () => {
    // 1. Overlapping refresh(): first list returns stale access='private' & used=1 after second list applied access='public' & used=5.
    const list1Entered = deferred()
    const list1Release = deferred()
    let listCount = 0

    const fx = await createFixture({
      handler: async (call) => {
        if (call.method === 'GET' && call.url.endsWith('/api/v1/shares')) {
          const n = ++listCount
          if (n === 1) {
            list1Entered.resolve()
            await list1Release.promise
            return {
              body: {
                pages: [{ id: PAGE_A, url: PAGE_A_URL, bytes: 1, access: 'private', code: null }],
                usage: { bytes: 1, limit: 10 },
              },
            }
          }
          return {
            body: {
              pages: [{ id: PAGE_A, url: PAGE_A_URL, bytes: 5, access: 'public', code: null }],
              usage: { bytes: 5, limit: 10 },
            },
          }
        }
        return { status: 500 }
      },
    })
    fx.store.put({
      id: ARTIFACT,
      target: 'kettu',
      ref: PAGE_A,
      url: PAGE_A_URL,
      version: 1,
      publishedAt: START - 5_000,
      accountId: ACCOUNT.id,
      accountEmail: ACCOUNT.email,
      access: 'private',
      code: null,
    })

    const staleRefresh = fx.sharing.refresh()
    await list1Entered.promise

    await fx.sharing.refresh()
    expect(fx.sharing.status().published[0]?.access).toBe('public')
    expect(fx.sharing.status().kettu.storage).toEqual({ used: 5, limit: 10 })

    list1Release.resolve()
    await staleRefresh
    expect(fx.sharing.status().published[0]?.access).toBe('public')
    expect(fx.sharing.status().kettu.storage).toEqual({ used: 5, limit: 10 })

    // 2. Stale reconcile whose host.artifacts() predates a newly published artifact must not unpublish it,
    //    and an eventually-consistent post-publish listKettu after a 1ms clock tick must not forget it.
    const artifactsEntered = deferred()
    const artifactsRelease = deferred()
    let deleteCalls = 0
    let reconcileGetCount = 0
    let tickingClock = START
    const reconcileFx = await createFixture({
      now: () => ++tickingClock,
      briefs: async () => {
        artifactsEntered.resolve()
        await artifactsRelease.promise
        // Snapshot from before ARTIFACT existed.
        return []
      },
      handler: async (call) => {
        if (call.method === 'POST' && call.url.includes('/api/v1/shares?access=')) {
          return {
            status: 201,
            body: { id: PAGE_B, url: PAGE_B_URL, access: 'private', code: null },
          }
        }
        if (call.method === 'GET' && call.url.endsWith('/api/v1/shares')) {
          // First GET (post-publish changedAt) simulates eventual consistency omitting PAGE_B even
          // when started > publishedAt; subsequent reconcile GET observes PAGE_B on the server.
          return ++reconcileGetCount === 1
            ? listing([])
            : listing([{ id: PAGE_B, url: PAGE_B_URL, bytes: 1, access: 'private', code: null }])
        }
        if (call.method === 'DELETE') {
          deleteCalls++
          return { status: 204 }
        }
        return { status: 500 }
      },
    })

    const reconcilePromise = reconcileFx.sharing.reconcile()
    await artifactsEntered.promise

    const pub = await reconcileFx.sharing.publish(ARTIFACT, 1, 'kettu', 'private')
    expect('status' in pub).toBe(true)
    expect(reconcileFx.store.page(ARTIFACT)?.ref).toBe(PAGE_B)

    artifactsRelease.resolve()
    await reconcilePromise
    expect(deleteCalls).toBe(0)
    expect(reconcileFx.store.page(ARTIFACT)?.ref).toBe(PAGE_B)
  })

  it('refuses stale Cloudflare reconcile existing() and stale Cloudflare PUT 404 after replacement', async () => {
    const CF_WORKER_OLD = 'ob-aaaaaaaaaaaaaaaa'
    const CF_WORKER_NEW = 'ob-bbbbbbbbbbbbbbbb'
    const existingEntered = deferred()
    const existingRelease = deferred()
    const putEntered = deferred()
    const putRelease = deferred()

    const fx = await createFixture({
      handler: async (call) => {
        if (call.method === 'GET' && call.url.endsWith(`/accounts/${CF_ACCOUNT}/workers/scripts`)) {
          existingEntered.resolve()
          await existingRelease.promise
          // Old worker is gone on Cloudflare, new worker wasn't queried in the stale reconcile snapshot.
          return { body: { success: true, result: [] } }
        }
        if (call.method === 'POST' && call.url.endsWith('/assets-upload-session')) {
          return { body: { success: true, result: { jwt: 'jwt', buckets: [] } } }
        }
        if (call.method === 'PUT' && call.url.endsWith(`/workers/scripts/${CF_WORKER_OLD}`)) {
          putEntered.resolve()
          await putRelease.promise
          return {
            status: 404,
            body: { success: false, errors: [{ code: 10007, message: 'Script not found' }] },
          }
        }
        if (call.method === 'GET' && call.url.endsWith('/api/v1/shares')) {
          return listing([])
        }
        return { status: 500 }
      },
    })

    await fx.store.connect(CF_ACCOUNT, 'demo', 'cf-token', false)
    const oldCfPage: PublishedPage = {
      id: ARTIFACT,
      target: 'cloudflare',
      ref: CF_WORKER_OLD,
      url: `https://${CF_WORKER_OLD}.demo.workers.dev/`,
      version: 1,
      publishedAt: START,
      accountId: CF_ACCOUNT,
      accountEmail: null,
      ownerAccountId: ACCOUNT.id,
      access: 'public',
      code: null,
    }
    const newCfPage: PublishedPage = {
      ...oldCfPage,
      ref: CF_WORKER_NEW,
      url: `https://${CF_WORKER_NEW}.demo.workers.dev/`,
      version: 2,
      publishedAt: START + 2_000,
    }

    // 1. Stale Cloudflare reconcile existing() must not forget replacement worker.
    fx.store.put(oldCfPage)
    const recP = fx.sharing.reconcile()
    await existingEntered.promise
    fx.store.put(newCfPage)
    existingRelease.resolve()
    await recP
    expect(fx.store.page(ARTIFACT)).toEqual(newCfPage)

    // 2. Stale Cloudflare PUT 404 must not forget replacement worker.
    fx.store.put(oldCfPage)
    const stalePut = fx.sharing.update(ARTIFACT, 2)
    await putEntered.promise
    fx.store.put(newCfPage)
    putRelease.resolve()
    expect(await stalePut).toMatchObject({ failed: 'not_found' })
    expect(fx.store.page(ARTIFACT)).toEqual(newCfPage)
  })
})

describe('custom access codes', () => {
  it('validates, normalizes, and randomly generates access codes across 4–16 chars', () => {
    expect(normalizeAccessCode('  Demo2026  ')).toBe('demo2026')
    expect(parseAccessCode('i0l1')).toBe('i0l1')
    expect(parseAccessCode('  Demo2026  ')).toBe('demo2026')
    expect(parseAccessCode('ProjectAlpha2026')).toBe('projectalpha2026')
    expect(ACCESS_CODE.test('k7m2')).toBe(true)
    expect(ACCESS_CODE.test('projectalpha2026')).toBe(true)

    for (const invalid of [
      '',
      '   ',
      'abc',
      'a'.repeat(17),
      'demo-2026',
      'ab cd',
      'demo!',
      '测试测试',
      null,
      undefined,
      1234,
    ]) {
      expect(parseAccessCode(invalid), JSON.stringify(invalid)).toBeNull()
    }

    for (let i = 0; i < 20; i++) {
      const code = generateRandomAccessCode()
      expect(code).toMatch(/^[2-9a-hjkmnp-z]{4}$/)
      expect(parseAccessCode(code)).toBe(code)
    }
  })

  it('publishes, updates, persists, and regenerates custom access codes', async () => {
    const contentDir = join(dir, 'custom-code-content')
    await mkdir(contentDir, { recursive: true })
    const file = join(contentDir, 'index.html')
    await writeFile(file, '<h1>Custom</h1>')

    const seen: { method: string; url: string; headers: Record<string, string>; body?: string }[] =
      []
    let activeAccess: 'private' | 'code' | 'public' = 'code'
    let activeCode: string | null = 'demo2026'
    let activeLocked = false

    const cipher = { encrypt: async (text: string) => text, decrypt: async (text: string) => text }
    const sharing = await Sharing.load({
      userDataPath: dir,
      contentDir,
      host: {
        content: async (_id, version) => ({
          kind: 'found',
          version: version ?? 1,
          title: 'Custom',
          key: 'k',
          strict: false,
          files: [{ path: 'index.html', file, size: 15 }],
          ownerAccountId: ACCOUNT.id,
        }),
        artifacts: async () => [created()],
      },
      kettu: {
        base: 'https://account.example',
        account: () => ACCOUNT,
        withToken: (call) => call('token'),
      },
      cipher,
      encryptionAvailable: async () => true,
      plainText: () => false,
      fetch: async (url, init) => {
        const headers = (init.headers ?? {}) as Record<string, string>
        const body = typeof init.body === 'string' ? init.body : undefined
        seen.push({ method: init.method ?? 'GET', url, headers, body })

        if (init.method === 'POST' && url.includes('/api/v1/shares?access=')) {
          activeCode = headers['x-share-code'] ?? 'k7m2'
          activeAccess = 'code'
          return new Response(
            JSON.stringify({ id: PAGE, url: PAGE_URL, access: activeAccess, code: activeCode }),
            { status: 201 },
          )
        }
        if (init.method === 'PATCH' && url.endsWith(`/api/v1/shares/${PAGE}`)) {
          const patch = JSON.parse(body ?? '{}') as {
            access?: 'private' | 'code' | 'public'
            code?: string
            newCode?: boolean
          }
          if (patch.access) activeAccess = patch.access
          if (patch.code) {
            activeCode = patch.code
            activeLocked = false
          } else if (patch.newCode) {
            activeCode = 'm4n7'
            activeLocked = false
          }
          return new Response(
            JSON.stringify({
              id: PAGE,
              url: PAGE_URL,
              access: activeAccess,
              code: activeAccess === 'code' ? activeCode : null,
              codeLocked: activeLocked,
            }),
            { status: 200 },
          )
        }
        if ((init.method ?? 'GET') === 'GET' && url.endsWith('/api/v1/shares')) {
          return new Response(
            JSON.stringify({
              pages: [
                {
                  id: PAGE,
                  url: PAGE_URL,
                  bytes: 15,
                  access: activeAccess,
                  code: activeAccess === 'code' ? activeCode : null,
                  codeLocked: activeLocked,
                },
              ],
              usage: { bytes: 15, limit: 100 },
            }),
            { status: 200 },
          )
        }
        return new Response(null, { status: 500 })
      },
      now: () => clock,
    })

    // 1. Invalid custom codes fail locally before any network call.
    for (const bad of ['', '   ', 'abc', 'a'.repeat(17), 'demo-2026', 'ab cd']) {
      expect(await sharing.publish(ARTIFACT, 1, 'kettu', 'code', bad)).toMatchObject({
        failed: 'invalid_code',
      })
    }
    expect(await sharing.publish(ARTIFACT, 1, 'kettu', 'public', 'demo2026')).toMatchObject({
      failed: 'invalid_code',
    })
    expect(await sharing.publish(ARTIFACT, 1, 'cloudflare', 'public', 'demo2026')).toMatchObject({
      failed: 'invalid_code',
    })
    expect(seen).toHaveLength(0)

    // 2. Publish with a custom mixed-case code with outer whitespace.
    const pub = await sharing.publish(ARTIFACT, 1, 'kettu', 'code', '  Demo2026  ')
    expect('status' in pub).toBe(true)
    if ('status' in pub) {
      expect(pub.status.published[0]).toMatchObject({ access: 'code', code: 'demo2026' })
    }
    expect(seen[0]?.headers['x-share-code']).toBe('demo2026')

    // 3. Reloading from disk preserves custom 4–16 char codes.
    await sharing.flush()
    const reloaded = await SharingStore.load(dir, cipher)
    expect(reloaded.page(ARTIFACT)).toMatchObject({ access: 'code', code: 'demo2026' })

    // 4. setCode updates an existing code-protected page to a 16-char custom code.
    expect(await sharing.setCode(ARTIFACT, 'bad!')).toMatchObject({ failed: 'invalid_code' })
    const updated = await sharing.setCode(ARTIFACT, ' ProjectAlpha2026 ')
    expect('status' in updated).toBe(true)
    if ('status' in updated) {
      expect(updated.status.published[0]).toMatchObject({
        access: 'code',
        code: 'projectalpha2026',
      })
    }
    expect(JSON.parse(seen.at(-1)?.body ?? '{}')).toEqual({ code: 'projectalpha2026' })

    // 5. setAccess rejects custom code for non-code levels, and accepts transitioning with custom code.
    expect(await sharing.setAccess(ARTIFACT, 'private', 'demo2026')).toMatchObject({
      failed: 'invalid_code',
    })
    const priv = await sharing.setAccess(ARTIFACT, 'private')
    expect('status' in priv).toBe(true)
    // setCode is refused while the page is private.
    expect(await sharing.setCode(ARTIFACT, 'team2026')).toMatchObject({ failed: 'invalid_code' })

    const backToCode = await sharing.setAccess(ARTIFACT, 'code', 'Launch01')
    expect('status' in backToCode).toBe(true)
    if ('status' in backToCode) {
      expect(backToCode.status.published[0]).toMatchObject({ access: 'code', code: 'launch01' })
    }
    expect(JSON.parse(seen.at(-1)?.body ?? '{}')).toEqual({ access: 'code', code: 'launch01' })

    // 6. newCode draws a random 4-char code again.
    const regen = await sharing.newCode(ARTIFACT)
    expect('status' in regen).toBe(true)
    if ('status' in regen) {
      expect(regen.status.published[0]).toMatchObject({ access: 'code', code: 'm4n7' })
    }
    expect(JSON.parse(seen.at(-1)?.body ?? '{}')).toEqual({ newCode: true })
  })
})
