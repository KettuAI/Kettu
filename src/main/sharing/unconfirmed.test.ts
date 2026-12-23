import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ShareAccess } from '@shared/sharing'
import { Sharing } from './index'

const ARTIFACT = `art_${'A'.repeat(26)}`
const PAGE = 'abcdefghijklmnopqrst'
const PAGE_URL = `https://${PAGE}.pages.example/`
const ACCOUNT = { id: '6f9619ff-8b86-d011-b42d-00c04fc964ff', email: 'ada@example.com' }

let dir: string

/** The service's own page, and what becomes of the next change and of listings. */
interface Service {
  page: { access: ShareAccess; code: string | null } | null
  /**
   * `lost`: done, but the answer never comes back. `cut`: accepted, with its body cut off.
   * `dropped`: not done, with no answer. `offline`: never left this computer. `refused`: the
   * service says no.
   */
  change: 'ok' | 'lost' | 'cut' | 'dropped' | 'offline' | 'refused'
  listing: boolean
}

async function published(access: ShareAccess, code: string | null = null): Promise<void> {
  await writeFile(
    join(dir, 'published-artifacts.json'),
    JSON.stringify({
      version: 3,
      account: null,
      auto: null,
      published: [
        {
          id: ARTIFACT,
          target: 'kettu',
          ref: PAGE,
          url: PAGE_URL,
          version: 1,
          publishedAt: 1_000,
          accountId: ACCOUNT.id,
          accountEmail: ACCOUNT.email,
          access,
          code,
        },
      ],
    }),
  )
}

async function start(service: Service): Promise<Sharing> {
  const answer = (body: unknown): Response => new Response(JSON.stringify(body))
  return Sharing.load({
    userDataPath: dir,
    contentDir: dir,
    host: { content: async () => ({ kind: 'not_found' }), artifacts: async () => null },
    kettu: {
      base: 'https://account.example',
      account: () => ACCOUNT,
      withToken: (call) => call('token'),
    },
    cipher: { encrypt: async (text) => text, decrypt: async (text) => text },
    encryptionAvailable: async () => true,
    plainText: () => false,
    fetch: async (_url, init) => {
      if (init.method === 'GET') {
        if (!service.listing) throw new Error('net::ERR_TIMED_OUT')
        const pages = service.page ? [{ id: PAGE, url: PAGE_URL, bytes: 1, ...service.page }] : []
        return answer({ pages, usage: { bytes: 1, limit: 10 } })
      }
      if (service.change === 'offline') throw new Error('net::ERR_INTERNET_DISCONNECTED')
      if (service.change === 'dropped') throw new Error('net::ERR_CONNECTION_RESET')
      if (service.change === 'refused') {
        return new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429 })
      }
      if (init.method === 'DELETE') {
        service.page = null
      } else {
        const change = JSON.parse(init.body as string) as { access?: ShareAccess; code?: string }
        const access = change.access ?? service.page!.access
        const code = access === 'code' ? (change.code ?? 'm4n7') : null
        service.page = { access, code }
      }
      if (service.change === 'lost') throw new Error('net::ERR_CONNECTION_RESET')
      if (service.change === 'cut') {
        const body = new ReadableStream({ start: (stream) => stream.error(new Error('cut')) })
        return new Response(body)
      }
      return service.page ? answer(service.page) : new Response(null, { status: 204 })
    },
  })
}

const shown = (sharing: Sharing) => sharing.status().published[0]

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'kettu-unconfirmed-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

describe('a change to a published page without an answer', () => {
  it('never leaves a page that may be public looking private, over a restart too', async () => {
    await published('private')
    const service: Service = {
      page: { access: 'private', code: null },
      change: 'lost',
      listing: false,
    }
    const sharing = await start(service)
    expect(await sharing.setAccess(ARTIFACT, 'public')).toMatchObject({ failed: 'network' })
    expect(shown(sharing)).toMatchObject({ access: 'private', unconfirmed: 'public' })
    await sharing.flush()

    const again = await start(service)
    expect(shown(again)).toMatchObject({ access: 'private', unconfirmed: 'public' })
    service.listing = true
    await again.refresh()
    expect(shown(again)).toMatchObject({ access: 'public' })
    expect(shown(again)).not.toHaveProperty('unconfirmed')
  })

  it.each(['lost', 'cut'] as const)(
    'takes what the service lists as the answer when it was %s',
    async (change) => {
      await published('public')
      const sharing = await start({
        page: { access: 'public', code: null },
        change,
        listing: true,
      })
      expect(await sharing.setAccess(ARTIFACT, 'private')).toHaveProperty('status')
      expect(shown(sharing)).toMatchObject({ access: 'private' })
      expect(shown(sharing)).not.toHaveProperty('unconfirmed')
    },
  )

  it('fails with the page still public when the service lists it so', async () => {
    await published('public')
    const sharing = await start({
      page: { access: 'public', code: null },
      change: 'dropped',
      listing: true,
    })
    expect(await sharing.setAccess(ARTIFACT, 'private')).toMatchObject({
      failed: 'network',
      unchanged: true,
    })
    expect(shown(sharing)).toMatchObject({ access: 'public' })
    expect(shown(sharing)).not.toHaveProperty('unconfirmed')
  })

  it('knows the page is as it was when the change was refused or never sent', async () => {
    await published('private')
    const service: Service = {
      page: { access: 'private', code: null },
      change: 'offline',
      listing: false,
    }
    const sharing = await start(service)
    expect(await sharing.setAccess(ARTIFACT, 'public')).toMatchObject({ failed: 'network' })
    expect(shown(sharing)).not.toHaveProperty('unconfirmed')
    service.change = 'refused'
    expect(await sharing.setAccess(ARTIFACT, 'public')).toMatchObject({ failed: 'rate_limited' })
    expect(shown(sharing)).toMatchObject({ access: 'private' })
    expect(shown(sharing)).not.toHaveProperty('unconfirmed')
  })

  it('keeps an earlier doubt when the next change is not sent', async () => {
    await published('private')
    const service: Service = {
      page: { access: 'private', code: null },
      change: 'lost',
      listing: false,
    }
    const sharing = await start(service)
    await sharing.setAccess(ARTIFACT, 'public')
    service.change = 'offline'
    await sharing.setAccess(ARTIFACT, 'private')
    expect(shown(sharing)).toMatchObject({ access: 'private', unconfirmed: 'public' })
  })

  it('shows the code the service has after a lost change of code', async () => {
    await published('code', 'k7m2')
    const service: Service = {
      page: { access: 'code', code: 'k7m2' },
      change: 'lost',
      listing: false,
    }
    const sharing = await start(service)
    expect(await sharing.setCode(ARTIFACT, 'demo2026')).toMatchObject({ failed: 'network' })
    expect(shown(sharing)).toMatchObject({ code: 'k7m2', unconfirmed: 'code' })
    service.listing = true
    await sharing.refresh()
    expect(shown(sharing)).toMatchObject({ code: 'demo2026' })
  })

  it('counts a page as stopped only once the service no longer has it', async () => {
    await published('public')
    const service: Service = {
      page: { access: 'public', code: null },
      change: 'lost',
      listing: false,
    }
    const sharing = await start(service)
    const failed = await sharing.unpublish(ARTIFACT)
    expect(failed).toMatchObject({ failed: 'network' })
    expect(failed).not.toHaveProperty('unchanged')
    expect(shown(sharing)).toMatchObject({ access: 'public', unconfirmed: 'public' })
    service.listing = true
    expect(await sharing.unpublish(ARTIFACT)).toHaveProperty('status')
    expect(shown(sharing)).toBeUndefined()
  })

  it('stops a page whose lost answer a listing makes up for, and never publishes it again', async () => {
    await published('public')
    const sharing = await start({
      page: { access: 'public', code: null },
      change: 'lost',
      listing: true,
    })
    expect(await sharing.unpublish(ARTIFACT)).toHaveProperty('status')
    expect(shown(sharing)).toBeUndefined()
    await sharing.flush()
    const file = await readFile(join(dir, 'published-artifacts.json'), 'utf8')
    expect(JSON.parse(file)).toMatchObject({ published: [], auto: { declined: [ARTIFACT] } })
  })

  it('says when the pages could not be asked about, until they can', async () => {
    await published('private')
    const service: Service = {
      page: { access: 'private', code: null },
      change: 'ok',
      listing: false,
    }
    const sharing = await start(service)
    expect((await sharing.refresh()).kettu.unreached).toBe(true)
    service.listing = true
    expect((await sharing.refresh()).kettu).not.toHaveProperty('unreached')
  })

  it('writes no access code to its record of doubt', async () => {
    await published('private')
    const sharing = await start({
      page: { access: 'private', code: null },
      change: 'lost',
      listing: false,
    })
    await sharing.setAccess(ARTIFACT, 'code', 'demo2026')
    await sharing.flush()
    const file = await readFile(join(dir, 'published-artifacts.json'), 'utf8')
    expect(JSON.parse(file)).toMatchObject({ published: [{ unconfirmed: 'code', code: null }] })
    expect(file).not.toContain('demo2026')
  })
})
