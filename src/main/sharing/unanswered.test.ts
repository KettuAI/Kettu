import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ArtifactBrief } from '@shared/host-control'
import type { ShareAccess } from '@shared/sharing'
import { Sharing } from './index'
import { withMeta } from './page'

const ONE = `art_${'A'.repeat(26)}`
const TWO = `art_${'B'.repeat(26)}`
const ACCOUNT = { id: '6f9619ff-8b86-d011-b42d-00c04fc964ff', email: 'ada@example.com' }
const OTHER = { id: '7a1122bb-9c00-4d11-9e22-00c04fc964aa', email: 'bob@example.com' }
/** The size of the page these tests publish, with the policy main writes into it. */
const SIZE = Buffer.byteLength(withMeta('<h1>Hi</h1>'))
const FILE = 'published-artifacts.json'

interface Page {
  access: ShareAccess
  code: string | null
  bytes: number
  createdAt: number
  publishId: string | null
}

/** A sharing service of its own: what it has, and what becomes of the next requests. */
class Service {
  readonly pages = new Map<string, Page>()
  /**
   * `lost`: the page is made, but no answer comes back. `dropped`: nothing is made, with no answer.
   * `offline`: never left this computer.
   */
  publish: 'ok' | 'lost' | 'dropped' | 'offline' | 'refused' = 'ok'
  listing = true
  /** Whether it knows publish ids. */
  ids = false
  /** What each publish carried, and what was taken down. */
  readonly sent: (string | null)[] = []
  readonly stopped: string[] = []
  /** How often its pages were asked for, answered or not. */
  listings = 0
  /** Runs as a publish arrives. */
  arrived = async (): Promise<void> => {}
  private made = 0

  add(page: Partial<Page> = {}): string {
    const id = `page${'abcdefghijklmnopqrstuvwxyz'[this.made++]}aaaaa`
    const base = { access: 'private' as const, code: null, bytes: 1, publishId: null }
    this.pages.set(id, { ...base, createdAt: Date.now(), ...page })
    return id
  }

  readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const { pathname, searchParams } = new URL(url)
    const id = pathname.split('/')[4] ?? null
    const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
    if (init.method === 'GET') {
      this.listings++
      if (!this.listing) throw new Error('net::ERR_TIMED_OUT')
      const pages = [...this.pages].map(([ref, page]) => this.shape(ref, page))
      return answer({ pages, usage: { bytes: 1, limit: 10 } })
    }
    if (init.method === 'DELETE') {
      this.stopped.push(id!)
      this.pages.delete(id!)
      return new Response(null, { status: 204 })
    }
    if (pathname.endsWith('/open')) return answer({ url: `https://${id}.pages.example/?once=1` })
    if (this.publish === 'offline') throw new Error('net::ERR_INTERNET_DISCONNECTED')
    const key = new Headers(init.headers).get('idempotency-key')
    this.sent.push(key)
    await this.arrived()
    if (this.publish === 'dropped') throw new Error('net::ERR_CONNECTION_RESET')
    if (this.publish === 'refused') return answer({ error: 'rate_limited' }, 429)
    const known = this.ids ? [...this.pages].find(([, page]) => page.publishId === key) : undefined
    const access = searchParams.get('access') as ShareAccess
    const parts = [...(init.body as FormData).values()] as File[]
    const ref =
      known?.[0] ??
      this.add({
        access,
        code: access === 'code' ? 'k7m2' : null,
        bytes: parts.reduce((sum, part) => sum + part.size, 0),
        publishId: this.ids ? key : null,
      })
    if (this.publish === 'lost') throw new Error('net::ERR_EMPTY_RESPONSE')
    return answer(this.shape(ref, this.pages.get(ref)!), 201)
  }

  private shape(id: string, { publishId, createdAt, ...page }: Page) {
    return {
      id,
      url: `https://${id}.pages.example/`,
      createdAt: new Date(createdAt).toISOString(),
      ...page,
      ...(this.ids ? { publishId } : {}),
    }
  }
}

let dir: string
let account: typeof ACCOUNT | null
let artifacts: string[]
let started: Sharing[]

async function start(service: Service): Promise<Sharing> {
  const file = join(dir, 'index.html')
  await writeFile(file, '<h1>Hi</h1>')
  const sharing = await Sharing.load({
    userDataPath: dir,
    contentDir: dir,
    host: {
      content: async (_id, version) => ({
        kind: 'found',
        version: version ?? 1,
        title: 'Hi',
        key: 'k',
        strict: false,
        files: [{ path: 'index.html', file, size: 11 }],
      }),
      artifacts: async () =>
        artifacts.map((id): ArtifactBrief => ({
          id,
          version: 1,
          createdAt: 1,
          updatedAt: 1,
          deleted: false,
        })),
    },
    kettu: {
      base: 'https://account.example',
      account: () => account,
      withToken: (call) => call('token'),
    },
    cipher: { encrypt: async (text) => text, decrypt: async (text) => text },
    encryptionAvailable: async () => true,
    plainText: () => false,
    fetch: service.fetch,
    timers: {
      set(callback, ms) {
        const timer = setTimeout(() => {
          pendingTimers.delete(timer)
          callback()
        }, ms)
        pendingTimers.add(timer)
        return timer
      },
      clear(timer) {
        pendingTimers.delete(timer)
        clearTimeout(timer)
      },
    },
  })
  started.push(sharing)
  return sharing
}

const pendingTimers = new Set<ReturnType<typeof setTimeout>>()

/**
 * Lets time pass until `met`. Time does not wait for the disk while a timer is pending, so what
 * happens on its own is waited for by its outcome, never by a length of time.
 */
async function until(met: () => boolean): Promise<void> {
  while (!met()) {
    // Only Sharing's own waits let time pass: reading and writing files takes none, and timers
    // left by unrelated tests on the shared fake clock do not advance time here.
    if (pendingTimers.size > 0) await vi.advanceTimersByTimeAsync(100)
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/** Runs `work` while time passes, as it waits for a page that may still turn up. */
async function pass<T>(work: Promise<T>): Promise<T> {
  let done = false
  const ended = work.finally(() => (done = true))
  ended.catch(() => {})
  await until(() => done)
  return ended
}

const publish = (sharing: Sharing, id = ONE, access: ShareAccess = 'public') =>
  pass(sharing.publish(id, 1, 'kettu', access))

const restart = async (sharing: Sharing, service: Service): Promise<Sharing> => {
  await pass(sharing.flush())
  return start(service)
}

const page = (sharing: Sharing, id = ONE) =>
  sharing.status().published.find((entry) => entry.id === id)

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: 1_800_000_000_000 })
  dir = await mkdtemp(join(tmpdir(), 'kettu-unanswered-'))
  account = ACCOUNT
  artifacts = [ONE, TWO]
  started = []
  pendingTimers.clear()
})
afterEach(async () => {
  for (const sharing of started) await pass(sharing.flush())
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

describe('a first publish without an answer', () => {
  it('takes the page the service lists as the answer', async () => {
    const service = new Service()
    service.add()
    const sharing = await start(service)
    await pass(sharing.refresh())
    service.publish = 'lost'
    expect(await publish(sharing, ONE, 'code')).toHaveProperty('status')
    expect(page(sharing)).toMatchObject({ access: 'code', code: 'k7m2', version: 1 })
    expect(sharing.status().unanswered).toBeUndefined()
    // The page that was there before is not this artifact's.
    expect(sharing.status().unlinked).toHaveLength(1)
  })

  it('is neither published nor not until it is checked, and cannot be published again', async () => {
    const service = new Service()
    const sharing = await start(service)
    await pass(sharing.refresh())
    service.publish = 'lost'
    service.listing = false
    expect(await publish(sharing)).toMatchObject({ failed: 'network' })
    const waiting = [{ id: ONE, access: 'public', otherAccount: false }]
    expect(sharing.status().unanswered).toEqual(waiting)
    expect(page(sharing)).toBeUndefined()

    service.publish = 'ok'
    expect(await publish(sharing)).toHaveProperty('failed')
    expect(service.sent).toHaveLength(1)
    // The service still does not answer.
    expect((await pass(sharing.refresh())).unanswered).toEqual(waiting)
    expect(service.pages.size).toBe(1)

    service.listing = true
    await pass(sharing.refresh())
    expect(sharing.status().unanswered).toBeUndefined()
    expect(page(sharing)).toMatchObject({ access: 'public' })
    expect(await pass(sharing.unpublish(ONE))).toHaveProperty('status')
    expect(service.pages.size).toBe(0)
  })

  it('stays so over a restart, and is found after it', async () => {
    const service = new Service()
    const first = await start(service)
    await pass(first.refresh())
    service.publish = 'lost'
    service.listing = false
    await publish(first)
    const again = await restart(first, service)
    expect(again.status().unanswered).toMatchObject([{ id: ONE, access: 'public' }])
    expect(await publish(again)).toHaveProperty('failed')
    service.listing = true
    await pass(again.refresh())
    expect(page(again)).toMatchObject({ access: 'public' })
    expect(service.pages.size).toBe(1)
  })

  it('is kept on disk before it is sent, without an access code or a link', async () => {
    const service = new Service()
    const sharing = await start(service)
    await pass(sharing.refresh())
    let kept = ''
    service.arrived = async () => {
      kept = await readFile(join(dir, FILE), 'utf8')
    }
    await pass(sharing.publish(ONE, 1, 'kettu', 'code', 'demo2026'))
    expect(JSON.parse(kept)).toMatchObject({
      published: [],
      unanswered: [{ id: ONE, access: 'code', publishId: service.sent[0] }],
    })
    expect(kept).not.toMatch(/demo2026|https:/)
  })

  it('can be published again once the page is known not to be there', async () => {
    const service = new Service()
    const sharing = await start(service)
    await pass(sharing.refresh())
    service.publish = 'dropped'
    expect(await publish(sharing)).toMatchObject({ failed: 'network' })
    // A page may still turn up shortly after its answer was lost.
    expect(sharing.status().unanswered).toHaveLength(1)
    await pass(sharing.refresh())
    expect(sharing.status().unanswered).toBeUndefined()
    service.publish = 'ok'
    expect(await publish(sharing)).toHaveProperty('status')
    expect(service.pages.size).toBe(1)
    expect(new Set(service.sent).size).toBe(2)
  })

  it('finds a page that turns up only while it is being checked', async () => {
    const service = new Service()
    const sharing = await start(service)
    await pass(sharing.refresh())
    service.publish = 'dropped'
    await publish(sharing)
    const before = service.listings
    const checking = sharing.refresh()
    await until(() => service.listings > before)
    service.add({ access: 'public', bytes: SIZE })
    await pass(checking)
    expect(service.listings).toBe(before + 2)
    expect(page(sharing)).toMatchObject({ access: 'public' })
  })

  it('says for certain when nothing was sent or the service refused', async () => {
    const service = new Service()
    const sharing = await start(service)
    for (const outcome of ['offline', 'refused'] as const) {
      service.publish = outcome
      expect(await publish(sharing)).toHaveProperty('failed')
      expect(sharing.status().unanswered).toBeUndefined()
    }
  })

  it('leaves one page when the answer is lost twice', async () => {
    const service = new Service()
    const sharing = await start(service)
    await pass(sharing.refresh())
    service.publish = 'dropped'
    await publish(sharing)
    await pass(sharing.refresh())
    service.publish = 'lost'
    service.listing = false
    await publish(sharing)
    service.listing = true
    await pass(sharing.refresh())
    expect(page(sharing)).toMatchObject({ access: 'public' })
    expect(service.pages.size).toBe(1)
  })

  it('stops the page it finds, and nothing when there is none', async () => {
    const service = new Service()
    const sharing = await start(service)
    await pass(sharing.refresh())
    const before = service.add()
    await pass(sharing.refresh())
    for (const outcome of ['lost', 'dropped'] as const) {
      service.publish = outcome
      service.listing = false
      await publish(sharing)
      expect(await pass(sharing.unpublish(ONE))).toMatchObject({ failed: 'network' })
      expect(sharing.status().unanswered).toHaveLength(1)
      service.listing = true
      expect(await pass(sharing.unpublish(ONE))).toHaveProperty('status')
      expect(sharing.status().unanswered).toBeUndefined()
      expect([...service.pages.keys()]).toEqual([before])
    }
    expect(service.stopped).toHaveLength(1)
  })

  it('is not published again on its own', async () => {
    artifacts = [ONE]
    const auto = { enabled: true, confirmed: true, chosen: true, since: 0, declined: [] }
    await writeFile(
      join(dir, FILE),
      JSON.stringify({
        version: 3,
        account: null,
        published: [],
        auto: { ...auto, accountId: ACCOUNT.id },
      }),
    )
    const service = new Service()
    const sharing = await start(service)
    await pass(sharing.refresh())
    service.publish = 'lost'
    service.listing = false
    sharing.artifactsChanged()
    await until(() => service.sent.length > 0)
    // Once as the answer is lost, and then each time it would have published again.
    const before = service.listings
    await until(() => service.listings >= before + 5)
    expect(service.sent).toHaveLength(1)
    expect(sharing.status().unanswered).toMatchObject([{ id: ONE, access: 'private' }])
    service.listing = true
    await until(() => page(sharing) !== undefined)
    expect(page(sharing)).toMatchObject({ access: 'private' })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(service.sent).toHaveLength(1)
  })

  it('can only be checked by the account it was sent with', async () => {
    const service = new Service()
    const sharing = await start(service)
    await pass(sharing.refresh())
    service.publish = 'lost'
    service.listing = false
    await publish(sharing)
    service.listing = true
    for (const next of [null, OTHER]) {
      account = next
      expect(sharing.status().unanswered).toMatchObject([{ id: ONE, otherAccount: true }])
      await pass(sharing.refresh())
      expect(await publish(sharing)).toMatchObject({ failed: 'other_account' })
      expect(await pass(sharing.unpublish(ONE))).toMatchObject({ failed: 'other_account' })
      expect(service.pages.size).toBe(1)
    }
  })
})

describe('telling which page is the one', () => {
  /** Publishes with the answer lost and the pages out of reach, and then `meanwhile`. */
  async function lost(service: Service, meanwhile: () => void = () => {}, listed = true) {
    const sharing = await start(service)
    if (listed) await pass(sharing.refresh())
    service.publish = 'lost'
    service.listing = false
    await publish(sharing)
    meanwhile()
    service.listing = true
    await pass(sharing.refresh())
    return sharing
  }

  it('takes neither of two pages that are alike, and stops neither', async () => {
    const service = new Service()
    const sharing = await lost(service, () => {
      service.add({ access: 'public', bytes: SIZE })
    })
    expect(page(sharing)).toBeUndefined()
    expect(sharing.status().unanswered).toMatchObject([{ id: ONE, unmatched: true }])
    expect(sharing.status().unlinked).toHaveLength(2)
    expect(await pass(sharing.unpublish(ONE))).toHaveProperty('failed')
    expect(service.stopped).toEqual([])

    // Stopping one does not make the other the right one.
    const [first, second] = [...service.pages.keys()] as [string, string]
    expect(await pass(sharing.stopPage(first))).toHaveProperty('status')
    await pass(sharing.refresh())
    expect(page(sharing)).toBeUndefined()
    expect(sharing.status().unlinked).toMatchObject([{ ref: second }])
    // With neither left, the artifact is not published.
    await pass(sharing.stopPage(second))
    expect(sharing.status().unanswered).toBeUndefined()
    expect(sharing.status().unlinked).toBeUndefined()
  })

  it.each([
    ['another size', { bytes: SIZE + 1 }],
    ['another level', { access: 'private' as const }],
    ['another time', { createdAt: 1_800_000_000_000 - 3_600_000 }],
  ])('does not take a page of %s', async (_name, page_) => {
    const service = new Service()
    const sharing = await lost(service, () => {
      service.pages.clear()
      service.add({ access: 'public', bytes: SIZE, ...page_ })
    })
    expect(page(sharing)).toBeUndefined()
    expect(sharing.status().unanswered).toMatchObject([{ unmatched: true }])
    expect(sharing.status().unlinked).toHaveLength(1)
  })

  it('takes none when the pages before it are not known', async () => {
    const service = new Service()
    const sharing = await lost(service, undefined, false)
    expect(page(sharing)).toBeUndefined()
    expect(sharing.status().unlinked).toHaveLength(1)
  })

  it('takes none when another artifact without an answer could have made it', async () => {
    const service = new Service()
    const sharing = await start(service)
    await pass(sharing.refresh())
    service.listing = false
    service.publish = 'lost'
    await publish(sharing, ONE)
    service.publish = 'dropped'
    await publish(sharing, TWO)
    service.listing = true
    await pass(sharing.refresh())
    expect(sharing.status().published).toEqual([])
    expect(sharing.status().unanswered).toHaveLength(2)
    expect(sharing.status().unlinked).toHaveLength(1)
  })

  it('can be published again after a check that could not tell', async () => {
    const service = new Service()
    const sharing = await lost(service, () => {
      service.add({ access: 'public', bytes: SIZE })
    })
    service.publish = 'ok'
    expect(await publish(sharing)).toHaveProperty('status')
    expect(page(sharing)).toBeDefined()
    expect(sharing.status().unanswered).toBeUndefined()
    expect(sharing.status().unlinked).toHaveLength(2)
  })

  it('goes by the publish id alone with a service that knows it', async () => {
    const service = new Service()
    service.ids = true
    const alike = { access: 'public' as const, bytes: SIZE }
    const sharing = await lost(service, () => {
      service.add({ ...alike, publishId: 'another' })
      service.add(alike)
    })
    const [mine] = [...service.pages].find(([, entry]) => entry.publishId === service.sent[0])!
    expect(page(sharing)?.url).toContain(mine)
    expect(sharing.status().unlinked).toHaveLength(2)
  })

  it('never takes the page of another publish id, however alike', async () => {
    const service = new Service()
    service.ids = true
    const sharing = await lost(service, () => {
      service.pages.clear()
      service.add({ access: 'public', bytes: SIZE, publishId: 'another' })
    })
    expect(page(sharing)).toBeUndefined()
    expect(sharing.status().unanswered).toBeUndefined()
    expect(sharing.status().unlinked).toHaveLength(1)
  })

  it('lists the page of an artifact deleted meanwhile without stopping it', async () => {
    const service = new Service()
    const sharing = await lost(service, () => {
      artifacts = [TWO]
    })
    await pass(sharing.reconcile())
    expect(sharing.status().unanswered).toBeUndefined()
    expect(sharing.status().unlinked).toHaveLength(1)
    expect(service.stopped).toEqual([])
  })
})

describe('pages no artifact is known to have', () => {
  it('lists those of earlier versions, and opens and stops them only when asked', async () => {
    const service = new Service()
    const left = service.add({ access: 'code', code: 'k7m2' })
    const sharing = await start(service)
    await publish(sharing)
    await pass(sharing.refresh())
    expect(sharing.status().unlinked).toEqual([
      expect.objectContaining({ ref: left, access: 'code' }),
    ])
    expect(JSON.stringify(sharing.status().unlinked)).not.toContain('k7m2')
    expect(await sharing.openPage(left)).toEqual({
      url: `https://${left}.pages.example/?once=1`,
    })
    const [mine] = [...service.pages.keys()].filter((ref) => ref !== left)
    // An artifact's own page is stopped as the artifact's.
    expect(await sharing.stopPage(mine)).toMatchObject({ failed: 'not_found' })
    expect(await sharing.stopPage('../me')).toMatchObject({ failed: 'not_found' })
    expect(service.stopped).toEqual([])
    expect(await pass(sharing.stopPage(left))).toHaveProperty('status')
    expect(service.stopped).toEqual([left])
    expect(sharing.status().unlinked).toBeUndefined()
  })

  it('never shows the pages of one account to another', async () => {
    const service = new Service()
    service.add()
    const sharing = await start(service)
    await pass(sharing.refresh())
    expect(sharing.status().unlinked).toHaveLength(1)
    account = null
    expect(sharing.status().unlinked).toBeUndefined()
  })
})
