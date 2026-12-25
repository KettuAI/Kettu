import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CANVAS_BLANK_PAGE, type CanvasEvent } from '@shared/artifact-canvas'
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
  const read = async (input: Record<string, unknown> = {}) => {
    const caller = { sessionId: 's1', project: folder }
    const made = await tools.call(caller, 'read_artifact', { id, ...input })
    const { version, text } = made.structuredContent as { version: number; text: string }
    return { version, notes: parseCanvasDoc(text).notes.map((n) => n.id) }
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
  return { id, store, tools, failure, events, call, read, stored, shown, draw }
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
    expect(await store.canvases.save(id)).toMatchObject({ saved: false, unsaved: 'too_large' })
    expect(events.at(-1)).toMatchObject({ ports: ['viewer'], event: { unsaved: 'too_large' } })
    const live = (store.canvases as unknown as { live: Map<string, { timer: unknown }> }).live
    expect(live.get(id)?.timer).toBeNull()
    expect(await shown()).toEqual({ notes: ['user'], unsaved: 'too_large' })
    expect(await call('update_artifact', { base_version: 1, canvas: [noteOp('a')] })).toMatchObject(
      { code: 'conflict' },
    )
    expect((await stored()).version).toBe(1)

    failure.error = null
    expect(await store.canvases.save(id)).toMatchObject({ saved: true, version: 2 })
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

describe('a reader of the latest version', () => {
  const saved = (version: number) => ({ saved: true, version, unsaved: null })

  it('gets the version that holds the changes of every client, and no empty one', async () => {
    const { id, store, stored, draw } = await fixture()
    await store.watch(id, 'other-computer')
    await draw('here')
    await store.canvases.apply(id, [noteOp('there')], 'other-client', 1)
    // Both ask at once, as two windows exporting do.
    const asked = await Promise.all([store.canvases.save(id), store.canvases.save(id)])
    expect(asked).toEqual([saved(2), saved(2)])
    expect(await stored(2)).toEqual({ version: 2, notes: ['here', 'there'] })

    expect(await store.canvases.save(id)).toEqual(saved(2))
    expect((await stored()).version).toBe(2)
  })

  it('gets the changes made before it asked, and leaves later ones for the next version', async () => {
    const { id, store, stored, shown, draw } = await fixture()
    void draw('before')
    const asked = store.canvases.save(id)
    const later = draw('after')
    expect(await asked).toEqual(saved(2))
    expect(await stored(2)).toEqual({ version: 2, notes: ['before'] })
    await later
    expect((await shown()).notes).toEqual(['before', 'after'])
    expect(await store.canvases.save(id)).toEqual(saved(3))
  })

  it('gets the latest version of a canvas nobody has open', async () => {
    const { id, store } = await fixture()
    store.unwatch(id, 'viewer')
    expect(await store.canvases.save(id)).toEqual(saved(1))
  })

  it('is an agent too, which can still read a version it names', async () => {
    const { failure, call, read, stored, draw } = await fixture()
    await draw('first')
    expect(await read({ version: 1 })).toEqual({ version: 1, notes: [] })
    expect((await stored()).version).toBe(1)
    expect(await read()).toEqual({ version: 2, notes: ['first'] })
    expect(await read()).toEqual({ version: 2, notes: ['first'] })

    await draw('second')
    failure.error = new Error('disk is full')
    const refused = await call('read_artifact', {})
    expect(refused).toMatchObject({ code: 'conflict' })
    expect(refused?.message).toContain('version 2')
    expect(await read({ version: 2 })).toEqual({ version: 2, notes: ['first'] })

    failure.error = null
    expect(await read()).toEqual({ version: 3, notes: ['first', 'second'] })
  })

  it('of another project neither reads nor saves the canvas', async () => {
    const { id, tools, stored, draw } = await fixture()
    await draw('user')
    const caller = { sessionId: 's2', project: '/elsewhere' }
    const made = await tools.call(caller, 'read_artifact', { id })
    expect(made.structuredContent).toMatchObject({ code: 'not_found' })
    expect((await stored()).version).toBe(1)
  })
})

describe('concurrent frame arrangement and agent frame writes', () => {
  async function multiFrameFixture() {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-canvas-merge-'))
    const threads = threadsAt(folder)
    const doc: CanvasDoc = {
      format: 1,
      canvases: [{ id: 'c1', name: 'Main' }],
      pages: [
        {
          id: 'pa',
          canvas: 'c1',
          name: 'Home',
          file: 'a.html',
          x: 0,
          y: 0,
          width: 400,
          height: 800,
          locked: false,
        },
        {
          id: 'pb',
          canvas: 'c1',
          name: 'Detail',
          file: 'b.html',
          x: 520,
          y: 0,
          width: 400,
          height: 800,
          locked: false,
        },
        {
          id: 'pc',
          canvas: 'c1',
          name: 'Profile',
          file: 'c.html',
          x: 1040,
          y: 0,
          width: 400,
          height: 800,
          locked: false,
        },
      ],
      notes: [],
    }
    const events: { ports: string[]; event: CanvasEvent }[] = []
    const store = new ArtifactStore({
      threads: threads.store,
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
      title: 'Board',
      files: [
        { path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(doc)) },
        { path: 'a.html', data: Buffer.from('<h1>Home v1</h1>') },
        { path: 'b.html', data: Buffer.from('<h1>Detail v1</h1>') },
        { path: 'c.html', data: Buffer.from('<h1>Profile v1</h1>') },
      ],
      pages: 3,
      note: null,
    })
    await store.watch(id, 'viewer')
    const tools = new ArtifactTools({ store, sessionTitle: () => 'Agent', runningTurn: () => null })
    const agentUpdate = async (input: Record<string, unknown>) => {
      const res = await tools.call({ sessionId: 's1', project: folder }, 'update_artifact', {
        id,
        ...input,
      })
      return res.isError ? (res.structuredContent as { code: string; message: string }) : null
    }
    const readHead = async () => {
      const found = await store.get(id)
      const canvasFile = found.files.find((f) => f.path === CANVAS_FILE)!
      const parsed = parseCanvasDoc((await store.bytes(found, canvasFile)).toString('utf8'))
      const html = async (filePath: string) => {
        const entry = found.files.find((f) => f.path === filePath)
        return entry ? (await store.bytes(found, entry)).toString('utf8') : null
      }
      return { version: found.version.version, doc: parsed, html }
    }
    return { id, folder, store, events, agentUpdate, readHead }
  }

  it('merges user pending move, add, tidy, and delete with an agent edit to another frame (user first)', async () => {
    const { id, store, agentUpdate, readHead } = await multiFrameFixture()
    // User moves pa, adds a blank frame pd, and deletes pc — all still pending before autosave.
    await store.canvases.apply(
      id,
      [
        { op: 'set', id: 'pa', key: 'x', value: 180 },
        { op: 'set', id: 'pa', key: 'y', value: 240 },
        {
          op: 'add',
          object: {
            type: 'page',
            id: 'pd',
            canvas: 'c1',
            name: 'Desktop',
            file: 'pd.html',
            x: 1600,
            y: 0,
            width: 1440,
            height: 900,
            locked: false,
          },
        },
        { op: 'remove', id: 'pc' },
      ],
      'client',
      1,
    )

    // Agent writes pb's HTML from base_version 1 while user's changes were pending.
    expect(
      await agentUpdate({
        base_version: 1,
        files: [{ path: 'b.html', content: '<h1>Detail v2 from agent</h1>' }],
      }),
    ).toBeNull()

    const head = await readHead()
    expect(head.version).toBe(3)
    expect(head.doc.pages.map((p) => p.id)).toEqual(['pa', 'pb', 'pd'])
    expect(head.doc.pages.find((p) => p.id === 'pa')).toMatchObject({ x: 180, y: 240 })
    expect(await head.html('b.html')).toBe('<h1>Detail v2 from agent</h1>')
    expect(await head.html('pd.html')).toBe(CANVAS_BLANK_PAGE)
  })

  it('merges when user already saved arrangement v2 and agent writes another frame from v1', async () => {
    const { id, store, agentUpdate, readHead } = await multiFrameFixture()
    await store.canvases.apply(
      id,
      [
        { op: 'set', id: 'pa', key: 'x', value: 60 },
        { op: 'set', id: 'pb', key: 'x', value: 640 },
      ],
      'client',
      1,
    )
    await store.canvases.flush(id)
    expect((await readHead()).version).toBe(2)

    // Agent still had base_version 1 when it finished writing b.html.
    expect(
      await agentUpdate({
        base_version: 1,
        edits: [{ path: 'b.html', old_text: 'Detail v1', new_text: 'Detail v2' }],
      }),
    ).toBeNull()

    const head = await readHead()
    expect(head.version).toBe(3)
    expect(head.doc.pages.find((p) => p.id === 'pa')).toMatchObject({ x: 60 })
    expect(head.doc.pages.find((p) => p.id === 'pb')).toMatchObject({ x: 640 })
    expect(await head.html('b.html')).toBe('<h1>Detail v2</h1>')
  })

  it('merges when agent lands v2 (HTML + canvas add) before user pending ops flush (agent first)', async () => {
    const { id, folder, store, readHead } = await multiFrameFixture()
    // User applies pending move + delete on v1 (not flushed yet).
    await store.canvases.apply(
      id,
      [
        { op: 'set', id: 'pa', key: 'x', value: 250 },
        { op: 'set', id: 'pa', key: 'y', value: 120 },
        { op: 'remove', id: 'pc' },
      ],
      'client',
      1,
    )

    // Simulate agent landing v2 directly in the store (changing b.html AND adding frame pe in canvas.json)
    // before the user's pending ops save.
    const v1 = await store.get(id)
    const v1Doc = parseCanvasDoc(
      (
        await store.bytes(
          v1,
          v1.files.find((f) => f.path === CANVAS_FILE)!,
        )
      ).toString('utf8'),
    )
    const v2Doc: CanvasDoc = {
      ...v1Doc,
      pages: [
        ...v1Doc.pages,
        {
          id: 'pe',
          canvas: 'c1',
          name: 'Agent Added',
          file: 'e.html',
          x: 2000,
          y: 0,
          width: 400,
          height: 800,
          locked: false,
        },
      ],
    }
    await store.write({
      id,
      baseVersion: 1,
      project: folder,
      author: 's1',
      note: 'agent updated b and added e',
      pages: v2Doc.pages.length,
      changes: [
        { path: 'b.html', data: Buffer.from('<h1>Detail v2 concurrent</h1>') },
        { path: 'e.html', data: Buffer.from('<h1>Agent Added</h1>') },
        { path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(v2Doc)) },
      ],
    })

    // Now user's pending ops flush: they must rebase on v2 without losing b.html or pe.
    await store.canvases.flush(id)

    const head = await readHead()
    expect(head.version).toBe(3)
    expect(head.doc.pages.map((p) => p.id)).toEqual(['pa', 'pb', 'pe'])
    expect(head.doc.pages.find((p) => p.id === 'pa')).toMatchObject({ x: 250, y: 120 })
    expect(await head.html('b.html')).toBe('<h1>Detail v2 concurrent</h1>')
    expect(await head.html('e.html')).toBe('<h1>Agent Added</h1>')
  })

  it('restores a deleted frame with its original HTML intact via undo, keeping concurrent agent edits', async () => {
    const { id, store, agentUpdate, readHead } = await multiFrameFixture()
    const before = (await readHead()).doc
    const removed = before.pages.find((p) => p.id === 'pc')!
    await store.canvases.apply(id, [{ op: 'remove', id: 'pc' }], 'client', 1)
    await store.canvases.flush(id)
    expect((await readHead()).doc.pages.map((p) => p.id)).toEqual(['pa', 'pb'])

    // Agent updates b.html while pc is deleted.
    expect(
      await agentUpdate({
        base_version: 2,
        files: [{ path: 'b.html', content: '<h1>Detail after delete</h1>' }],
      }),
    ).toBeNull()

    // User undoes the delete: adds pc back at index 2.
    await store.canvases.apply(
      id,
      [
        { op: 'add', object: { type: 'page', ...removed } },
        { op: 'order', id: 'pc', index: 2 },
      ],
      'client',
      2,
    )
    await store.canvases.flush(id)

    const head = await readHead()
    expect(head.doc.pages.map((p) => p.id)).toEqual(['pa', 'pb', 'pc'])
    expect(await head.html('c.html')).toBe('<h1>Profile v1</h1>')
    expect(await head.html('b.html')).toBe('<h1>Detail after delete</h1>')
  })

  it('coalesces consecutive moves into one version and skips writing when undone back to base', async () => {
    const { id, store, readHead } = await multiFrameFixture()
    await store.canvases.apply(id, [{ op: 'set', id: 'pa', key: 'x', value: 100 }], 'client', 1)
    await store.canvases.apply(id, [{ op: 'set', id: 'pa', key: 'x', value: 220 }], 'client', 2)
    await store.canvases.apply(id, [{ op: 'set', id: 'pa', key: 'x', value: 340 }], 'client', 3)
    await store.canvases.flush(id)
    expect((await readHead()).version).toBe(2)
    expect((await readHead()).doc.pages.find((p) => p.id === 'pa')?.x).toBe(340)

    // Move and immediately undo before flush: no empty v3 should be created.
    await store.canvases.apply(id, [{ op: 'set', id: 'pa', key: 'x', value: 500 }], 'client', 4)
    await store.canvases.apply(id, [{ op: 'set', id: 'pa', key: 'x', value: 340 }], 'client', 5)
    await store.canvases.flush(id)
    expect((await readHead()).version).toBe(2)
  })

  it('emits savedSeq only when user pending ops actually save, not when an agent version arrives first', async () => {
    const { id, folder, store, events, readHead } = await multiFrameFixture()
    const { seq: moveSeq } = await store.canvases.apply(
      id,
      [{ op: 'set', id: 'pa', key: 'x', value: 180 }],
      'client',
      1,
    )
    events.length = 0

    // Agent lands v2 directly while user's move is still pending.
    await store.write({
      id,
      baseVersion: 1,
      project: folder,
      author: 's1',
      note: 'agent edit',
      pages: 3,
      changes: [{ path: 'b.html', data: Buffer.from('<h1>Agent v2</h1>') }],
    })
    // Wait a tick for versioned() to reload and broadcast sendDoc.
    await store.canvases.state(id)
    expect(events.some(({ event }) => event.savedSeq !== undefined)).toBe(false)

    // Now flush user's pending move: must emit savedSeq >= moveSeq with savedVersion = 3.
    await store.canvases.flush(id)
    expect((await readHead()).version).toBe(3)
    const savedEvent = events.findLast(({ event }) => event.savedSeq !== undefined)?.event
    expect(savedEvent).toMatchObject({ savedVersion: 3 })
    expect(savedEvent!.savedSeq).toBeGreaterThanOrEqual(moveSeq)
  })
})
