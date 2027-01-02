import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
  symlinkSync,
} from 'node:fs'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { botChats, parseBotChat, type BotChat, type BotRequest } from '@shared/bots'
import type { BotToolItem } from '@shared/bot-tools'
import { tempFolder } from '../testing/temp'
import { localBotRecords } from './bot-records'
import type { BotRecordStore } from './records/calls'
import { BotDirCleanupError, BotStorage } from './storage'

const BOT = 'bot-aabbcc112233'
const stores: BotStorage[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close()
})

/** A store whose database takes no calls while `down` is set. */
function flakyRecords(dir: string): BotRecordStore & { down: boolean } {
  const real = localBotRecords(dir, () => {})
  return {
    down: false,
    async call(name, params) {
      if (this.down) throw new Error('disk full')
      return real.call(name, params)
    },
    close: () => real.close!(),
  }
}

function openStorage(dir: string, records?: BotRecordStore): BotStorage {
  const store = new BotStorage(dir, () => {}, records ? { records } : undefined)
  stores.push(store)
  return store
}

const chat = (n: number, over: Partial<BotChat> = {}): BotChat => ({
  id: `chat-${n}`,
  kind: 'user',
  sessionId: `s-${n}`,
  title: `Chat ${n}`,
  archived: false,
  createdAt: n,
  updatedAt: n,
  ...over,
})

const botFile = (dir: string) => path.join(dir, 'bots', BOT, 'bot.json')
const requestsFile = (dir: string) => path.join(dir, 'state', 'bots-requests.json')

/** A Bot as a version from before the database saved it, with all its chats in its file. */
function writeOlderBot(dir: string, chats: readonly BotChat[]): void {
  mkdirSync(path.dirname(botFile(dir)), { recursive: true })
  writeFileSync(
    botFile(dir),
    JSON.stringify({
      id: BOT,
      name: 'Dev',
      handle: 'dev',
      description: '',
      avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
      agentId: 'claude-code',
      model: null,
      effort: null,
      mainSessionId: null,
      paused: false,
      limits: {},
      limitsVersion: 1,
      createdAt: 1,
      updatedAt: 1,
      chats,
    }),
  )
}

const request = (n: number, over: Partial<BotRequest> = {}): BotRequest =>
  ({
    id: `req-${n}`,
    botId: BOT,
    title: `Work ${n}`,
    prompt: 'Do it',
    source: { kind: 'main' },
    agentId: 'claude-code',
    model: null,
    targetHostId: null,
    targetHostName: 'This computer',
    targetPlatform: 'darwin',
    projectPath: '/work/app',
    projectName: 'app',
    sessionId: `w-${n}`,
    status: 'delivered',
    createdAt: n,
    updatedAt: n,
    startedAt: n,
    endedAt: n,
    archivedAt: null,
    ...over,
  }) as BotRequest

function writeOlderRequests(dir: string, requests: readonly unknown[]): void {
  mkdirSync(path.dirname(requestsFile(dir)), { recursive: true })
  writeFileSync(requestsFile(dir), JSON.stringify({ version: 1, requests }))
}

const fileChats = (dir: string): string[] =>
  (JSON.parse(readFileSync(botFile(dir), 'utf8')) as { chats: BotChat[] }).chats.map(({ id }) => id)

describe('chats of a Bot saved before the database', () => {
  const many = Array.from({ length: 600 }, (_, n) => chat(n + 1))

  it('move over whole, and the file keeps only the latest from the next save on', async () => {
    const dir = await tempFolder('kettu-bot-storage-')
    writeOlderBot(dir, many)
    const [stored] = await openStorage(dir).loadAllBots()
    expect(new Set(stored!.bot.chats!.map(({ id }) => id)).size).toBe(600)
    expect(fileChats(dir)).toHaveLength(600)

    await stores[0]!.saveBotConfig(stored!.bot)
    expect(fileChats(dir).length).toBeLessThan(20)
    const [again] = await openStorage(dir).loadAllBots()
    expect(again!.bot.chats).toEqual(stored!.bot.chats)
  })

  it('stay in the file while the database fails, and move once it works', async () => {
    const dir = await tempFolder('kettu-bot-storage-')
    writeOlderBot(dir, many)
    const records = flakyRecords(dir)
    records.down = true
    const store = openStorage(dir, records)
    const [stored] = await store.loadAllBots()
    expect(stored!.bot.chats).toHaveLength(600)
    await store.saveBotConfig(stored!.bot)
    expect(fileChats(dir)).toHaveLength(600)

    records.down = false
    await store.saveBotConfig(stored!.bot)
    expect(fileChats(dir).length).toBeLessThan(20)
    const [again] = await openStorage(dir).loadAllBots()
    expect(again!.bot.chats).toHaveLength(600)
  })

  it('leave out only the ones that do not read', async () => {
    const dir = await tempFolder('kettu-bot-storage-')
    writeOlderBot(dir, [chat(1), { id: 7 } as unknown as BotChat, chat(2)])
    const [stored] = await openStorage(dir).loadAllBots()
    expect(
      botChats(stored!.bot)
        .map(({ id }) => id)
        .sort(),
    ).toEqual(['chat-1', 'chat-2'])
  })

  it('go on from what an older version did after a downgrade', async () => {
    const dir = await tempFolder('kettu-bot-storage-')
    writeOlderBot(dir, many)
    const store = openStorage(dir)
    const [stored] = await store.loadAllBots()
    await store.saveBotConfig(stored!.bot)
    await store.leaveForOlder([stored!.bot], [], new Set())
    const left = fileChats(dir)
    expect(left).toHaveLength(500)
    expect(left).toContain('chat-600')
    expect(left).not.toContain('chat-50')

    // The older version renames one chat and adds another; it knows nothing of the database.
    const kept = many.slice(-500).map((item) => ({ ...item }))
    kept[0] = { ...kept[0]!, title: 'Renamed', updatedAt: 9_000 }
    writeOlderBot(dir, [...kept, chat(601, { updatedAt: 9_001 })])
    const [back] = await openStorage(dir).loadAllBots()
    expect(back!.bot.chats).toHaveLength(601)
    expect(back!.bot.chats!.find(({ id }) => id === kept[0]!.id)?.title).toBe('Renamed')
  })
})

describe('an external Bot', () => {
  const save = (dir: string, agentId: string, external?: object): void => {
    writeOlderBot(dir, [chat(1), { ...chat(2), external: { id: 'talk-1' } } as BotChat])
    const saved = JSON.parse(readFileSync(botFile(dir), 'utf8')) as object
    writeFileSync(botFile(dir), JSON.stringify({ ...saved, agentId, external }))
  }

  it('keeps its account and which conversation each chat is', async () => {
    const dir = await tempFolder('kettu-bot-storage-')
    save(dir, 'external~muse-0123456789ab', { provider: 'muse', receiveOff: true })
    const store = openStorage(dir)
    const [stored] = await store.loadAllBots()
    expect(stored!.bot.external).toEqual({ provider: 'muse', receiveOff: true })
    const job = { id: 'ho-1', title: 'Hotel', sessionId: 's', at: 1 }
    const chats = stored!.bot.chats!.map((one) =>
      one.external ? { ...one, external: { ...one.external, job } } : one,
    )
    await store.saveBotConfig({ ...stored!.bot, chats })
    const [again] = await openStorage(dir).loadAllBots()
    expect(again!.bot.chats!.flatMap((one) => one.external ?? [])).toEqual([{ id: 'talk-1', job }])
  })

  it('is not read without its account, nor another Bot with one', async () => {
    const dir = await tempFolder('kettu-bot-storage-')
    save(dir, 'external~muse-0123456789ab')
    expect(await openStorage(dir).loadAllBots()).toEqual([])
    const other = await tempFolder('kettu-bot-storage-')
    save(other, 'claude-code', { provider: 'muse' })
    const [stored] = await openStorage(other).loadAllBots()
    expect(stored!.bot.external).toBeUndefined()
  })
})

describe('requests saved before the database', () => {
  it('move over and their file goes', async () => {
    const dir = await tempFolder('kettu-bot-storage-')
    writeOlderRequests(dir, [request(1), request(2, { status: 'running', endedAt: null })])
    const loaded = await openStorage(dir).loadRequests()
    expect(loaded.map(({ id }) => id).sort()).toEqual(['req-1', 'req-2'])
    expect(existsSync(requestsFile(dir))).toBe(false)
    const again = await openStorage(dir).loadRequests()
    expect(again.map(({ id }) => id).sort()).toEqual(['req-1', 'req-2'])
  })

  it('keep their file aside when part of it does not read', async () => {
    const dir = await tempFolder('kettu-bot-storage-')
    writeOlderRequests(dir, [request(1), { id: 'broken' }])
    const loaded = await openStorage(dir).loadRequests()
    expect(loaded.map(({ id }) => id)).toEqual(['req-1'])
    expect(existsSync(requestsFile(dir))).toBe(false)
    const aside = readdirSync(path.join(dir, 'state')).find((name) => name.includes('.corrupt-'))
    expect(readFileSync(path.join(dir, 'state', aside!), 'utf8')).toContain('broken')
  })

  it('leave the file as it was when the move fails, and try again on the next start', async () => {
    const dir = await tempFolder('kettu-bot-storage-')
    writeOlderRequests(dir, [request(1), request(2)])
    const before = readFileSync(requestsFile(dir), 'utf8')
    const records = flakyRecords(dir)
    records.down = true
    const loaded = await openStorage(dir, records).loadRequests()
    expect(loaded).toHaveLength(2)
    expect(readFileSync(requestsFile(dir), 'utf8')).toBe(before)

    const again = await openStorage(dir).loadRequests()
    expect(again).toHaveLength(2)
    expect(existsSync(requestsFile(dir))).toBe(false)
  })

  it('repeat a move that stopped before the file went without losing a later change', async () => {
    const dir = await tempFolder('kettu-bot-storage-')
    writeOlderRequests(dir, [request(1), request(2)])
    const store = openStorage(dir)
    await store.loadRequests()
    await store.saveRequests([request(1, { title: 'Later', updatedAt: 50 })])
    await store.close()

    writeOlderRequests(dir, [request(1), request(2)])
    const loaded = await openStorage(dir).loadRequests()
    expect(loaded.find(({ id }) => id === 'req-1')?.title).toBe('Later')
  })

  it('leave the newest and the open ones for an older version, whose texts come back whole', async () => {
    const dir = await tempFolder('kettu-bot-storage-')
    const prompt = 'long '.repeat(4_000)
    const all = Array.from({ length: 700 }, (_, n) => request(n + 1, { prompt }))
    all[0] = request(1, { prompt, status: 'running', endedAt: null })
    const store = openStorage(dir)
    await store.saveRequests(all)
    await store.leaveForOlder([], [all[0]!], new Set())
    const left = JSON.parse(readFileSync(requestsFile(dir), 'utf8')) as { requests: BotRequest[] }
    expect(left.requests).toHaveLength(500)
    expect(left.requests.some(({ id }) => id === 'req-1')).toBe(true)
    await store.close()

    const again = openStorage(dir)
    await again.loadRequests()
    const page = await again.requests.requestPage(BOT, null, 100)
    expect(page!.requests.every((item) => item.prompt === prompt)).toBe(true)
    expect((await again.records.allRequests(BOT))!).toHaveLength(700)
  })
})

describe("a Bot's own skills and servers", () => {
  const pdf: BotToolItem = { kind: 'skill', id: 'a/b:pdf', name: 'pdf', source: 'catalog' }
  const patch = (dir: string, over: object): void => {
    const saved = JSON.parse(readFileSync(botFile(dir), 'utf8')) as object
    writeFileSync(botFile(dir), JSON.stringify({ ...saved, ...over }))
  }
  const read = async (dir: string) => (await openStorage(dir).loadAllBots())[0]!.bot

  it('are none for a Bot saved before them, whose older lists stay unread', async () => {
    const dir = await tempFolder('kettu-bot-storage-')
    writeOlderBot(dir, [])
    patch(dir, { skills: ['pdf'], mcp: { mode: 'only', servers: ['exa'] } })
    const bot = await read(dir)
    expect(bot.id).toBe(BOT)
    expect([bot.ownTools, bot.installedTools]).toEqual([undefined, undefined])
  })

  it('are kept, without the entries that do not read or what an entry may not hold', async () => {
    const dir = await tempFolder('kettu-bot-storage-')
    writeOlderBot(dir, [])
    const later = { kind: 'later', id: 'x', name: 'x', source: 'catalog' }
    patch(dir, { ownTools: [{ ...pdf, token: 'secret' }, later], installedTools: false })
    const bot = await read(dir)
    expect([bot.ownTools, bot.installedTools]).toEqual([[pdf], false])
  })
})

describe('Bot files that do not read whole', () => {
  const handoffsFile = (dir: string) => path.join(dir, 'state', 'bots-handoffs.json')
  const copiesOf = (dir: string, file: string): string[] =>
    readdirSync(path.join(dir, 'state'))
      .filter((name) => name.startsWith(`${path.basename(file)}.corrupt-`))
      .map((name) => readFileSync(path.join(dir, 'state', name), 'utf8'))
  const handoff = (n: number, over: object = {}) => ({
    id: `handoff-${n}`,
    botId: BOT,
    sourceSessionId: 's-1',
    entryId: `e-${n}`,
    prompt: 'Look',
    phase: 'awaiting_main',
    requestIds: [],
    createdAt: n,
    updatedAt: n,
    ...over,
  })
  const writeHandoffs = (dir: string, text: string): void => {
    mkdirSync(path.join(dir, 'state'), { recursive: true })
    writeFileSync(handoffsFile(dir), text)
  }

  it('keep a copy of the hand-offs, the others, and the one that did not read', async () => {
    const dir = await tempFolder('kettu-bot-storage-')
    const later = handoff(2, { phase: 'later_phase' })
    const text = JSON.stringify({ version: 1, handoffs: [handoff(1), later, handoff(3)] })
    writeHandoffs(dir, text)
    const store = openStorage(dir)
    const { handoffs } = await store.loadHandoffLedger()
    expect(handoffs.map(({ id }) => id)).toEqual(['handoff-1', 'handoff-3'])
    await store.saveHandoffs(handoffs)
    expect(copiesOf(dir, handoffsFile(dir))).toEqual([text])
    expect(store.unreadable[1].notices()).toMatchObject([{ kind: 'botHandoffs', entries: 1 }])

    // As a version that knows the phase finds it.
    const kept = path.join(dir, 'state', 'bots-handoffs-unreadable.json')
    writeFileSync(kept, readFileSync(kept, 'utf8').replace('later_phase', 'waiting_requests'))
    const back = await openStorage(dir).loadHandoffs()
    expect(back.map(({ id }) => id).sort()).toEqual(['handoff-1', 'handoff-2', 'handoff-3'])
    expect(readFileSync(handoffsFile(dir), 'utf8')).toContain('handoff-2')
  })

  it('keep one copy of hand-offs that are not JSON', async () => {
    const dir = await tempFolder('kettu-bot-storage-')
    writeHandoffs(dir, '{"version":1,"hand')
    for (let run = 0; run < 2; run++) {
      expect(await openStorage(dir).loadHandoffs()).toEqual([])
    }
    await openStorage(dir).saveHandoffs([])
    expect(copiesOf(dir, handoffsFile(dir))).toEqual(['{"version":1,"hand'])
  })

  it('keep a copy of hand-offs whose child outcomes are no object, with the other lists', async () => {
    for (const damaged of [null, [], 'text', 7]) {
      const dir = await tempFolder('kettu-bot-storage-')
      const view = {
        id: 'ended-1',
        fromBotId: null,
        toBotId: BOT,
        fromSessionId: 's-1',
        title: 'Look',
        status: 'completed',
        createdAt: 1,
        endedAt: 2,
      }
      const text = JSON.stringify({
        version: 1,
        handoffs: [handoff(1)],
        history: [view],
        requestChildHandoffs: damaged,
      })
      writeHandoffs(dir, text)
      const store = openStorage(dir)
      const ledger = await store.loadHandoffLedger()
      expect(ledger.handoffs.map(({ id }) => id)).toEqual(['handoff-1'])
      expect(ledger.requestChildHandoffs).toEqual({})
      await store.saveHandoffs(ledger.handoffs, ledger.history, ledger.requestChildHandoffs)
      expect(copiesOf(dir, handoffsFile(dir))).toEqual([text])
      expect(store.unreadable[1].notices()).toMatchObject([{ kind: 'botHandoffs', entries: null }])
      // The other lists read as they do from a file without the damage.
      writeHandoffs(dir, JSON.stringify({ version: 1, handoffs: [handoff(1)], history: [view] }))
      const whole = await openStorage(dir).loadHandoffLedger()
      expect(ledger.history).toEqual(whole.history)
      expect(whole.history).toHaveLength(1)
    }
  })

  it('keep a copy of the requests before a database that takes none has them rewritten', async () => {
    const dir = await tempFolder('kettu-bot-storage-')
    writeOlderRequests(dir, [request(1), { id: 'broken' }])
    const before = readFileSync(requestsFile(dir), 'utf8')
    const records = flakyRecords(dir)
    records.down = true
    const store = openStorage(dir, records)
    const loaded = await store.loadRequests()
    await store.saveRequests([...loaded, request(2)])
    expect(readFileSync(requestsFile(dir), 'utf8')).not.toContain('broken')
    expect(copiesOf(dir, requestsFile(dir))).toEqual([before])
    expect(store.unreadable[0].notices()).toMatchObject([{ kind: 'botRequests', entries: 1 }])
  })
})

describe('BotStorage.saveAvatar MIME sniffing', () => {
  const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
  const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
  const WEBP_BYTES = Buffer.from([
    0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
  ])

  it('stores bytes under their sniffed image extension when declared MIME mismatches', async () => {
    const dir = await tempFolder('kettu-bot-avatar-sniff-')
    const store = openStorage(dir)

    // Safari fallback: PNG bytes declared as image/webp must be stored as .png.
    const pngFile = await store.saveAvatar(BOT, 'image/webp', PNG_BYTES.toString('base64'))
    expect(pngFile).toMatch(/^avatar\.[0-9a-f]{12}\.png$/)
    expect(await store.readAvatarDataUrl(BOT, pngFile)).toBe(
      `data:image/png;base64,${PNG_BYTES.toString('base64')}`,
    )

    // JPEG bytes declared as image/webp must be stored as .jpg.
    const jpegFile = await store.saveAvatar(BOT, 'image/webp', JPEG_BYTES.toString('base64'))
    expect(jpegFile).toMatch(/^avatar\.[0-9a-f]{12}\.jpg$/)
    expect(await store.readAvatarDataUrl(BOT, jpegFile)).toBe(
      `data:image/jpeg;base64,${JPEG_BYTES.toString('base64')}`,
    )

    // Matching WebP bytes stay .webp.
    const webpFile = await store.saveAvatar(BOT, 'image/webp', WEBP_BYTES.toString('base64'))
    expect(webpFile).toMatch(/^avatar\.[0-9a-f]{12}\.webp$/)
    expect(await store.readAvatarDataUrl(BOT, webpFile)).toBe(
      `data:image/webp;base64,${WEBP_BYTES.toString('base64')}`,
    )
  })

  it('rejects bytes whose header is not an allowed avatar image format', async () => {
    const dir = await tempFolder('kettu-bot-avatar-reject-')
    const store = openStorage(dir)
    const badPayloads = [
      Buffer.from('GIF89a\x01\x00\x01\x00', 'latin1'),
      Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8'),
      Buffer.from('plain text payload', 'utf8'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0b]),
      Buffer.from([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45]),
    ]

    for (const payload of badPayloads) {
      await expect(store.saveAvatar(BOT, 'image/png', payload.toString('base64'))).rejects.toThrow(
        /Unsupported avatar image format/,
      )
    }
  })

  it('leaves previously stored legacy misnamed files untouched on disk', async () => {
    const dir = await tempFolder('kettu-bot-avatar-legacy-')
    const store = openStorage(dir)
    const botDir = store.botDir(BOT)
    mkdirSync(botDir, { recursive: true })
    const legacyFile = 'avatar.deadbeef1234.webp'
    writeFileSync(path.join(botDir, legacyFile), PNG_BYTES)

    // Reading an older file keeps working without mutating it on disk.
    expect(await store.readAvatarDataUrl(BOT, legacyFile)).toBe(
      `data:image/webp;base64,${PNG_BYTES.toString('base64')}`,
    )
    expect(readFileSync(path.join(botDir, legacyFile))).toEqual(PNG_BYTES)
  })
})

describe('BotStorage.deleteBotDir busy-folder handling on Windows (#13689)', () => {
  const busyError = (): NodeJS.ErrnoException =>
    Object.assign(new Error('EBUSY: resource busy or locked, rmdir'), { code: 'EBUSY' })

  it('retries a transient EBUSY with backoff and still removes the folder', async () => {
    const dir = await tempFolder('kettu-bot-delete-busy-')
    const store = openStorage(dir)
    writeOlderBot(dir, [])
    mkdirSync(path.join(store.botDir(BOT), 'workspace'), { recursive: true })
    const real = store.removeBotDirTree.bind(store)
    let calls = 0
    const spy = vi.spyOn(store, 'removeBotDirTree').mockImplementation(async (target) => {
      calls += 1
      if (calls <= 2) throw busyError()
      return real(target)
    })
    try {
      await store.deleteBotDir(BOT, { retryDelaysMs: [1, 1, 1] })
    } finally {
      spy.mockRestore()
    }
    expect(calls).toBe(3)
    expect(existsSync(store.botDir(BOT))).toBe(false)
  })

  it('retires the on-disk identity so a persistently locked folder cannot reload as a ghost', async () => {
    const dir = await tempFolder('kettu-bot-delete-locked-')
    const store = openStorage(dir)
    writeOlderBot(dir, [])
    mkdirSync(path.join(store.botDir(BOT), 'workspace'), { recursive: true })
    const saved = chat(1)
    await store.records.saveList('chat', BOT, [{ id: saved.id, at: saved.updatedAt, value: saved }])
    const spy = vi.spyOn(store, 'removeBotDirTree').mockRejectedValue(busyError())
    try {
      await expect(store.deleteBotDir(BOT, { retryDelaysMs: [1, 1] })).rejects.toThrow(
        BotDirCleanupError,
      )
    } finally {
      spy.mockRestore()
    }
    // The folder may stay behind, but it must no longer load as a Bot.
    expect(existsSync(path.join(store.botDir(BOT), 'bot.json'))).toBe(false)
    expect(await store.loadAllBots()).toEqual([])
    expect((await store.records.readLists('chat', parseBotChat)).has(BOT)).toBe(false)
  })

  it('propagates retirement-phase failures instead of masking them as cleanup errors', async () => {
    const dir = await tempFolder('kettu-bot-delete-rename-fail-')
    const store = openStorage(dir)
    writeOlderBot(dir, [])
    const eperm = Object.assign(new Error('EPERM: operation not permitted, rename'), {
      code: 'EPERM',
    })
    const spy = vi.spyOn(store, 'renamePath').mockRejectedValue(eperm)
    const error = await store.deleteBotDir(BOT).then(
      () => null,
      (e: unknown) => e,
    )
    spy.mockRestore()
    expect(String(error)).toMatch(/EPERM/)
    expect(error).not.toBeInstanceOf(BotDirCleanupError)
    // Retirement never happened: the identity is still on disk and reloadable.
    expect(existsSync(path.join(store.botDir(BOT), 'bot.json'))).toBe(true)
  })

  it('never deletes a same-ID Bot synced back during the cleanup backoff (#13689)', async () => {
    const dir = await tempFolder('kettu-bot-delete-resync-')
    const store = openStorage(dir)
    writeOlderBot(dir, [])
    const real = store.removeBotDirTree.bind(store)
    let calls = 0
    const spy = vi.spyOn(store, 'removeBotDirTree').mockImplementation(async (target) => {
      calls += 1
      if (calls === 1) {
        // A sync upsert recreates the Bot at its original path while cleanup backs off.
        writeOlderBot(dir, [])
        throw busyError()
      }
      return real(target)
    })
    try {
      await store.deleteBotDir(BOT, { retryDelaysMs: [1, 1, 1] })
    } finally {
      spy.mockRestore()
    }
    expect(existsSync(path.join(store.botDir(BOT), 'bot.json'))).toBe(true)
    expect((await store.loadAllBots()).map((b) => b.bot.id)).toEqual([BOT])
  })

  it('drops a linked Bot root without touching its external target (#13689)', async () => {
    const dir = await tempFolder('kettu-bot-delete-linked-')
    const store = openStorage(dir)
    const outside = await tempFolder('kettu-bot-delete-linked-target-')
    writeFileSync(path.join(outside, 'secret.txt'), 'must-keep')
    mkdirSync(path.dirname(store.botDir(BOT)), { recursive: true })
    symlinkSync(outside, store.botDir(BOT), 'junction')
    await store.deleteBotDir(BOT)
    expect(existsSync(store.botDir(BOT))).toBe(false)
    expect(readFileSync(path.join(outside, 'secret.txt'), 'utf8')).toBe('must-keep')
    expect(await store.loadAllBots()).toEqual([])
  })
})
