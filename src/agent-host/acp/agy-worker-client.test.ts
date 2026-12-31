import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readAgyContextSnapshot, readAgyMaxGenIdx } from './agy-context'
import { readAgyDbStepSupplement } from './agy-metrics'
import { agyConversationDbFile, DEFAULT_AGY_APP_DATA_DIR } from './agy-store'
import { configureAgyWorker, runAgyWorkerRequest, stopAgyWorker } from './agy-worker-client'

const tempDirs: string[] = []

afterEach(async () => {
  await stopAgyWorker()
  vi.useRealTimers()
  configureAgyWorker(null)
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function pbVarint(value: number | bigint): Buffer {
  let remaining = BigInt.asUintN(64, BigInt(value))
  const bytes: number[] = []
  while (remaining >= 0x80n) {
    bytes.push(Number((remaining & 0x7fn) | 0x80n))
    remaining >>= 7n
  }
  bytes.push(Number(remaining))
  return Buffer.from(bytes)
}

function pbVarintField(field: number, value: number | bigint): Buffer {
  return Buffer.concat([pbVarint((BigInt(field) << 3n) | 0n), pbVarint(value)])
}

function pbBytesField(field: number, payload: Buffer): Buffer {
  return Buffer.concat([pbVarint((BigInt(field) << 3n) | 2n), pbVarint(payload.length), payload])
}

function encodeStepMeta(stepIndex: number, genMetadataIdx: number, modelUsage?: Buffer): Buffer {
  const parts = [
    pbBytesField(
      20,
      Buffer.concat([pbVarintField(2, stepIndex), pbVarintField(3, genMetadataIdx)]),
    ),
  ]
  if (modelUsage) parts.push(pbBytesField(9, modelUsage))
  return Buffer.concat(parts)
}

function encodeModelUsage(opts: {
  input: number
  cacheRead: number
  output: number
  model: string
}): Buffer {
  return Buffer.concat([
    pbBytesField(1, Buffer.from(opts.model, 'utf8')),
    pbVarintField(2, opts.input),
    pbVarintField(3, opts.output),
    pbVarintField(5, opts.cacheRead),
    pbVarintField(9, 128),
  ])
}

function encodeGenData(opts: {
  input: number
  cacheRead: number
  output: number
  maxContextTokens: number
  model: string
}): Buffer {
  const modelUsage = encodeModelUsage(opts)
  const groupTokens = opts.input + opts.cacheRead
  const group = Buffer.concat([
    pbBytesField(1, Buffer.from('Chat Messages', 'utf8')),
    pbVarintField(2, 7),
    pbVarintField(3, 0),
    pbVarintField(4, groupTokens),
  ])
  const tokenBreakdown = Buffer.concat([pbBytesField(1, group), pbVarintField(2, groupTokens)])
  const windowMeta = Buffer.concat([
    pbVarintField(1, groupTokens),
    pbBytesField(3, tokenBreakdown),
    pbVarintField(4, opts.maxContextTokens),
  ])
  const chatModel = Buffer.concat([
    pbVarintField(3, 1),
    pbBytesField(4, modelUsage),
    pbBytesField(9, pbBytesField(10, windowMeta)),
    pbBytesField(19, Buffer.from(opts.model, 'utf8')),
  ])
  return pbBytesField(1, chatModel)
}

async function createSampleAgyDb(home: string, sessionId: string): Promise<string> {
  const dbFile = agyConversationDbFile(sessionId, home, DEFAULT_AGY_APP_DATA_DIR)!
  await mkdir(path.dirname(dbFile), { recursive: true })
  const db = new DatabaseSync(dbFile)
  try {
    db.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL, status TEXT, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
    `)
    const sample = {
      input: 10_000,
      cacheRead: 5_000,
      output: 400,
      maxContextTokens: 256_000,
      model: 'gemini-3-pro',
    }
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(7, encodeGenData(sample))
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(
      3,
      15,
      'DONE',
      encodeStepMeta(3, 7, encodeModelUsage(sample)),
    )
  } finally {
    db.close()
  }
  return dbFile
}

describe('agy-worker-client crash recovery and in-process fallback', () => {
  it('keeps pending work and respawns after repeated idle exits without exhausting retries', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-idle-'))
    tempDirs.push(dir)
    const file = path.join(dir, 'worker.cjs')
    await writeFile(
      file,
      `
const { parentPort, threadId } = require('node:worker_threads')
let held
const reply = (id) => parentPort.postMessage({ id, ok: true, value: threadId })
parentPort.on('message', ({ id, dbFile }) => {
  if (dbFile === 'hold') return void (held = id)
  if (held) reply(held)
  held = undefined
  reply(id)
})
`,
    )
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    configureAgyWorker(file, 100)
    const request = (dbFile: string) => runAgyWorkerRequest<number>({ op: 'maxGenIdx', dbFile })
    const first = await request('first')
    expect(first.handled).toBe(true)
    const held = request('hold')
    vi.advanceTimersByTime(100)
    expect(await request('release')).toEqual(first)
    expect(await held).toEqual(first)
    let previous = first
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(100)
      const next = await request('next')
      expect(next.handled).toBe(true)
      expect(next).not.toEqual(previous)
      previous = next
    }
    await stopAgyWorker()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('returns { handled: false } immediately on first worker crash, startup failure, and postMessage error', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-worker-'))
    tempDirs.push(dir)

    // 1. Mid-request crash returns { handled: false } on the very first crash (does not reject).
    const crashWorker = path.join(dir, 'crash-worker.cjs')
    await writeFile(
      crashWorker,
      `
const { parentPort } = require('node:worker_threads')
parentPort.on('message', () => {
  process.exit(1)
})
`,
    )
    configureAgyWorker(crashWorker)
    const firstCrash = await runAgyWorkerRequest<number | null>({
      op: 'maxGenIdx',
      dbFile: '/tmp/none.db',
    })
    expect(firstCrash).toEqual({ handled: false })

    // 2. Startup exception in worker script also returns { handled: false } immediately.
    const startupFailWorker = path.join(dir, 'startup-fail-worker.cjs')
    await writeFile(startupFailWorker, `throw new Error('startup boom')`)
    configureAgyWorker(startupFailWorker)
    const startupFail = await runAgyWorkerRequest<number | null>({
      op: 'maxGenIdx',
      dbFile: '/tmp/none.db',
    })
    expect(startupFail).toEqual({ handled: false })

    // 3. Valid worker serves requests normally, and postMessage clone failure returns { handled: false }.
    const echoWorker = path.join(dir, 'echo-worker.cjs')
    await writeFile(
      echoWorker,
      `
const { parentPort } = require('node:worker_threads')
parentPort.on('message', (req) => {
  parentPort.postMessage({ id: req.id, ok: true, value: 42 })
})
`,
    )
    configureAgyWorker(echoWorker)
    const ok = await runAgyWorkerRequest<number>({ op: 'maxGenIdx', dbFile: '/tmp/ok.db' })
    expect(ok).toEqual({ handled: true, value: 42 })

    const uncloneable = await runAgyWorkerRequest<number>({
      op: 'maxGenIdx',
      dbFile: (() => {}) as unknown as string,
    })
    expect(uncloneable).toEqual({ handled: false })
  })

  it('falls back in-process on the very first crash for readAgyMaxGenIdx, readAgyContextSnapshot, and readAgyDbStepSupplement', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'kettu-agy-fallback-'))
    tempDirs.push(dir)
    const home = path.join(dir, 'home')
    const sessionId = '55555555-5555-5555-5555-555555555555'
    await createSampleAgyDb(home, sessionId)

    const crashWorker = path.join(dir, 'crash-each-time.cjs')
    await writeFile(
      crashWorker,
      `
const { parentPort } = require('node:worker_threads')
parentPort.on('message', () => {
  process.exit(1)
})
`,
    )
    configureAgyWorker(crashWorker)

    // Crash #1: readAgyMaxGenIdx still reads the real max gen_metadata idx in-process.
    expect(await readAgyMaxGenIdx(sessionId, home, DEFAULT_AGY_APP_DATA_DIR)).toBe(7)

    // Crash #2: readAgyContextSnapshot still returns the real context breakdown in-process.
    const snapshot = await readAgyContextSnapshot(sessionId, home, DEFAULT_AGY_APP_DATA_DIR, 1_000)
    expect(snapshot.maxGenIdx).toBe(7)
    expect(snapshot.breakdown).toMatchObject({ used: 15_000, size: 256_000 })

    // Crash #3: readAgyDbStepSupplement still returns the real model supplement in-process.
    const supplement = await readAgyDbStepSupplement(sessionId, 3, home, DEFAULT_AGY_APP_DATA_DIR)
    expect(supplement).toMatchObject({ model: 'gemini-3-pro' })
  })
})
