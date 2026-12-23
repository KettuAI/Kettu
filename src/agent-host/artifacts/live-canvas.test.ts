import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CanvasEvent } from '@shared/artifact-canvas'
import { CANVAS_FILE, parseCanvasDoc, stringifyCanvasDoc, type CanvasDoc } from '@shared/canvas-doc'
import { HostError } from '../errors'
import { startThreadService } from '../threads/service'
import { ThreadStoreError, type ThreadStore } from '../threads/store'
import { ArtifactStore } from './store'
import { ArtifactTools } from './tools'

const closers: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const close of closers.splice(0)) await close()
})

function threadsAt(folder: string) {
  const pending = new Map<number, { resolve(value: unknown): void; reject(e: unknown): void }>()
  let next = 0
  const handle = startThreadService(
    { file: path.join(folder, 'state', 'threads.db'), contentDir: path.join(folder, 'content') },
    (reply) => {
      if (reply.type !== 'result' && reply.type !== 'error') return
      const waiting = pending.get(reply.id)
      pending.delete(reply.id)
      if (reply.type === 'result') waiting?.resolve(reply.value)
      else waiting?.reject(new ThreadStoreError(reply.message, reply.code, reply.data))
    },
  )
  const send = (request: object): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = ++next
      pending.set(id, { resolve, reject })
      handle({ id, ...request } as never)
    })
  const ask = (op: string) => (name: string, params: unknown) =>
    send({ op, call: { name, params } })
  return {
    store: { artifact: ask('artifact'), runtime: ask('runtime') } as unknown as ThreadStore,
    close: () => send({ op: 'close' }),
  }
}

const EMPTY: CanvasDoc = {
  format: 1,
  canvases: [{ id: 'c1', name: 'Canvas' }],
  pages: [],
  notes: [],
}

function noteOp(id: string) {
  const note = {
    type: 'note' as const,
    id,
    canvas: 'c1',
    kind: 'text' as const,
    color: 'ink' as const,
    locked: false,
    by: null,
    x: 0,
    y: 0,
    text: id,
    size: 16,
  }
  return { op: 'add' as const, object: note }
}

/** A canvas at version 1 whose saves of the user's changes fail with `failure.error` while set. */
async function fixture() {
  const folder = await mkdtemp(path.join(tmpdir(), 'kettu-live-canvas-'))
  const threads = threadsAt(folder)
  const failure: { error: Error | null; tries: number } = { error: null, tries: 0 }
  const events: { ports: string[]; event: CanvasEvent }[] = []
  const store = new ArtifactStore({
    threads: {
      ...threads.store,
      artifact: async (name, params) => {
        if (name === 'write' && (params as { author: string | null }).author === null) {
          failure.tries++
          if (failure.error) throw failure.error
        }
        return threads.store.artifact(name, params as never)
      },
    } as ThreadStore,
    contentDir: path.join(folder, 'content'),
    log: () => {},
    changed: () => {},
    version: () => {},
    activity: () => {},
    canvas: (ports, event) => events.push({ ports: [...ports], event }),
    canvasQuietMs: 60_000,
    canvasRetryMs: 60_000,
  })
  closers.push(async () => {
    store.canvases.dropAll()
    store.stop()
    await threads.close()
    await rm(folder, { recursive: true, force: true })
  })
  const { id } = await store.create({
    project: folder,
    sessionId: 's1',
    title: 'Canvas',
    files: [{ path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(EMPTY)) }],
    pages: 0,
    note: null,
  })
  await store.watch(id, 'viewer')
  const tools = new ArtifactTools({ store, sessionTitle: () => 'Session', runningTurn: () => null })
  const call = async (name: string, input: Record<string, unknown>) => {
    const made = await tools.call({ sessionId: 's1', project: folder }, name, { id, ...input })
    return made.isError ? (made.structuredContent as { code: string; message: string }) : null
  }
  const stored = async (version?: number) => {
    const found = await store.get(id, version === undefined ? {} : { version })
    const file = found.files.find((f) => f.path === CANVAS_FILE)!
    const doc = parseCanvasDoc((await store.bytes(found, file)).toString('utf8'))
    return { version: found.version.version, notes: doc.notes.map((n) => n.id) }
  }
  const shown = async () => {
    const { doc, unsaved } = await store.canvases.state(id)
    return { notes: doc?.notes.map((n) => n.id), unsaved }
  }
  const draw = (note: string) => store.canvases.apply(id, [noteOp(note)], 'client', 1)
  return { id, store, failure, events, call, stored, shown, draw }
}

const tooLarge = () => new HostError('invalid_params', 'too large', { reason: 'too_large' })

describe("the user's canvas changes that could not be saved", () => {
  it.each([
    ['canvas operations', { canvas: [noteOp('agent')] }],
    ['files alone', { files: [{ path: 'extra.html', content: '<p>agent</p>' }] }],
  ])("stop an agent's write of %s until they are", async (_, change) => {
    const { failure, call, stored, shown, draw, events } = await fixture()
    await draw('user')
    failure.error = new Error('disk is full')

    const refused = await call('update_artifact', { base_version: 1, ...change })
    expect(refused).toMatchObject({ code: 'conflict' })
    expect(refused?.message).toContain('could not be saved yet')
    expect(await stored()).toEqual({ version: 1, notes: [] })
    expect(await shown()).toEqual({ notes: ['user'], unsaved: 'retrying' })
    expect(events.at(-1)).toMatchObject({ ports: ['viewer'], event: { unsaved: 'retrying' } })

    failure.error = null
    expect(await call('update_artifact', { base_version: 1, ...change })).toBeNull()
    expect(await stored(2)).toEqual({ version: 2, notes: ['user'] })
    const latest = await stored()
    expect(latest.version).toBe(3)
    expect(latest.notes).toEqual('canvas' in change ? ['user', 'agent'] : ['user'])
    expect(events.some(({ event }) => event.unsaved === null)).toBe(true)
    expect((await shown()).unsaved).toBeNull()
  })

  it('stay, without endless retries, when trying again cannot help', async () => {
    const { id, store, failure, call, stored, shown, draw, events } = await fixture()
    await draw('user')
    failure.error = tooLarge()

    // The last viewer closes: it hears of the failure, and the changes are there on opening again.
    store.unwatch(id, 'viewer')
    expect(await store.canvases.save(id)).toEqual({ saved: false })
    expect(events.at(-1)).toMatchObject({ ports: ['viewer'], event: { unsaved: 'too_large' } })
    const live = (store.canvases as unknown as { live: Map<string, { timer: unknown }> }).live
    expect(live.get(id)?.timer).toBeNull()
    expect(await shown()).toEqual({ notes: ['user'], unsaved: 'too_large' })
    expect(await call('update_artifact', { base_version: 1, canvas: [noteOp('a')] })).toMatchObject(
      { code: 'conflict' },
    )
    expect((await stored()).version).toBe(1)

    failure.error = null
    expect(await store.canvases.save(id)).toEqual({ saved: true })
    expect(await stored()).toEqual({ version: 2, notes: ['user'] })
  })

  it('stay across an account change that could not save them', async () => {
    const { id, store, failure, stored, shown, draw } = await fixture()
    await draw('user')
    failure.error = tooLarge()
    await store.setAccount('other')
    await store.setAccount(null)
    expect(await shown()).toEqual({ notes: ['user'], unsaved: 'too_large' })

    failure.error = null
    await store.canvases.save(id)
    expect(await stored()).toEqual({ version: 2, notes: ['user'] })
  })

  it('are not dropped by a restore they do not apply to', async () => {
    const { id, store, failure, stored, shown, draw } = await fixture()
    await draw('first')
    await store.canvases.flush(id)
    // Moves a note that version 1 does not have.
    const move = { op: 'set' as const, id: 'first', key: 'x', value: 50 }
    await store.canvases.apply(id, [move], 'client', 2)
    failure.error = new Error('disk is full')
    const restore = () => store.restore({ id, version: 1, baseVersion: 2, author: null })
    await expect(restore()).rejects.toMatchObject({ data: { reason: 'canvas_unsaved' } })
    expect((await stored()).version).toBe(2)
    expect((await shown()).notes).toEqual(['first'])

    failure.error = null
    expect(await restore()).toEqual({ version: 4 })
    expect(await stored(3)).toEqual({ version: 3, notes: ['first'] })
    expect(await stored()).toEqual({ version: 4, notes: [] })
  })

  it("stop an agent's restore, and stay on top of the user's own", async () => {
    const { id, store, failure, call, stored, shown, draw } = await fixture()
    await draw('user')
    failure.error = new Error('disk is full')
    await store.canvases.flush(id)
    expect(await call('restore_artifact_version', { version: 1, base_version: 1 })).toMatchObject({
      code: 'conflict',
    })
    expect((await stored()).version).toBe(1)

    await store.restore({ id, version: 1, baseVersion: 1, author: null })
    expect((await stored()).version).toBe(2)
    expect((await shown()).notes).toEqual(['user'])
  })
})
