import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CANVAS_SPLIT_NOTE } from '@shared/artifact-canvas'
import { CANVAS_FILE, CANVAS_LIMITS, parseCanvasDoc, type CanvasDoc } from '@shared/canvas-doc'
import { isPending } from '@shared/artifact-comments'
import { startThreadService } from '../threads/service'
import { ThreadStoreError, type ThreadStore } from '../threads/store'
import { versionInHand, type ArtifactSession, type ArtifactWritingPlace } from '@shared/artifacts'
import { ArtifactStore } from './store'
import { ArtifactWriters } from './writers'
import type { PluginTemplate } from './plugin-templates'
import { ArtifactTools, TOOLS, type Caller } from './tools'
import { ArtifactTypes } from './types/registry'
import { contentCapability } from './types/capability'
import { writeContent } from './types/writes'
import { exportVersion } from './types/export'
import { changesFor, forCaller } from './known-types'
import type { ArtifactTypeName } from '@shared/artifact-types'
import { type Diagram, isPlaced, parseDiagram } from '@shared/diagram/format'
import { readMermaid } from '@shared/diagram/mermaid'

let dir: string
let work: string
let tools: ArtifactTools
let store: ArtifactStore
let threads: ThreadStore
let caller: Caller

/** The thread service in this thread, answering as the worker would. */
function threadsAt(folder: string): ThreadStore {
  const pending = new Map<number, { resolve(value: unknown): void; reject(e: unknown): void }>()
  let next = 0
  const handle = startThreadService(
    { file: path.join(folder, 'threads.db'), contentDir: path.join(folder, 'content') },
    (reply) => {
      if (reply.type !== 'result' && reply.type !== 'error') return
      const waiting = pending.get(reply.id)
      pending.delete(reply.id)
      if (reply.type === 'result') waiting?.resolve(reply.value)
      else waiting?.reject(new ThreadStoreError(reply.message, reply.code, reply.data))
    },
  )
  const ask =
    (op: 'artifact' | 'runtime') =>
    (name: string, params: unknown): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const id = ++next
        pending.set(id, { resolve, reject })
        handle({ id, op, call: { name, params } as never })
      })
  return { artifact: ask('artifact'), runtime: ask('runtime') } as unknown as ThreadStore
}

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'kettu-artifact-tools-'))
  work = path.join(dir, 'work')
  mkdirSync(path.join(work, 'assets'), { recursive: true })
  writeFileSync(path.join(work, 'app.js'), 'console.log(1)')
  writeFileSync(path.join(dir, 'secret.txt'), 'secret')
  threads = threadsAt(dir)
  store = new ArtifactStore({
    threads,
    contentDir: path.join(dir, 'content'),
    log: () => {},
    changed: () => {},
    version: () => {},
    activity: () => {},
  })
  tools = new ArtifactTools({ store, sessionTitle: () => 'Session', runningTurn: () => null })
  caller = { sessionId: 's1', project: work }
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

async function call(name: string, input: unknown) {
  const result = await tools.call(caller, name, input)
  return {
    error: result.isError ? (result.structuredContent as { code: string; message: string }) : null,
    value: result.structuredContent as Record<string, unknown>,
  }
}

async function create(input: Record<string, unknown>): Promise<string> {
  const { error, value } = await call('create_artifact', { title: 'Report', ...input })
  expect(error).toBeNull()
  return value.id as string
}

async function count(): Promise<number> {
  return (await store.list({ project: work })).length
}

describe('the artifact tools', () => {
  it.each([
    ['a path out of it', '../secret.txt'],
    ['an absolute path out of it', '__SECRET__'],
    ['a link inside that points out', 'leak.txt'],
    ['a folder', 'assets'],
    ['a file that is not there', 'missing.png'],
  ])('refuse a source that is %s, and make nothing', async (_, source) => {
    symlinkSync(path.join(dir, 'secret.txt'), path.join(work, 'leak.txt'))
    const given = source === '__SECRET__' ? path.join(dir, 'secret.txt') : source
    const { error } = await call('create_artifact', {
      title: 'Report',
      files: [
        { path: 'index.html', content: '<p>hi</p>' },
        { path: 'data.txt', source: given },
      ],
    })
    expect(error?.code).toBe('invalid')
    expect(await count()).toBe(0)
  })

  it('take a link inside the working directory that stays inside it', async () => {
    symlinkSync(path.join(work, 'app.js'), path.join(work, 'alias.js'))
    const id = await create({ html: '<p>hi</p>', files: [{ path: 'a.js', source: 'alias.js' }] })
    const { value } = await call('read_artifact', { id, path: 'a.js' })
    expect(value.text).toBe('console.log(1)')
  })

  it.each([
    ['_kettu/runtime.js', 'Kettu keeps'],
    ['_kettuish.css', 'Kettu keeps'],
    ['/abs.css', 'relative'],
    ['a/../b.css', '..'],
    ['a\\b.css', 'backslash'],
    ['a//b.css', 'empty segment'],
    ['what?.css', 'backslash'],
    ['CON.html', 'Windows reserved'],
    ['nul.txt', 'Windows reserved'],
    ['assets/PRN.png', 'Windows reserved'],
    ['COM1/data.json', 'Windows reserved'],
    ['lpt9', 'Windows reserved'],
    ['aux .txt', 'Windows reserved'],
    ['con .html', 'Windows reserved'],
    ['COM\u00b9.txt', 'Windows reserved'],
    ['LPT\u00b3.txt', 'Windows reserved'],
    ['CONIN$', 'Windows reserved'],
    ['CONOUT$.html', 'Windows reserved'],
    [`${'漢'.repeat(100)}.txt`, '255 UTF-8 bytes'],
    [`${'😀'.repeat(100)}.txt`, '255 UTF-8 bytes'],
  ])('refuse the path %s', async (bad, says) => {
    const { error } = await call('create_artifact', {
      title: 'Report',
      files: [
        { path: 'index.html', content: '<p>hi</p>' },
        { path: bad, content: 'x' },
      ],
    })
    expect(error?.code).toBe('invalid')
    expect(error?.message).toContain(says)
    expect(await count()).toBe(0)
  })

  it('allows normal short non-ASCII paths and preserves legacy artifacts with reserved or long names during reads and updates', async () => {
    const normalId = await create({
      html: '<p>ok</p>',
      files: [{ path: '说明.txt', content: 'notes' }],
    })
    const { value: normalRead } = await call('read_artifact', { id: normalId, path: '说明.txt' })
    expect(normalRead.text).toBe('notes')

    const longLegacy = `${'漢'.repeat(100)}.txt`
    const legacy = await store.create({
      title: 'Legacy',
      note: null,
      project: caller.project,
      sessionId: 'sess-1',
      files: [
        { path: 'index.html', data: Buffer.from('<p>v1</p>') },
        { path: 'CON.html', data: Buffer.from('<p>legacy-con</p>') },
        { path: longLegacy, data: Buffer.from('legacy-long') },
      ],
      pages: 1,
    })

    // Existing legacy files stay readable.
    expect((await call('read_artifact', { id: legacy.id, path: 'CON.html' })).value.text).toBe(
      '<p>legacy-con</p>',
    )
    expect((await call('read_artifact', { id: legacy.id, path: longLegacy })).value.text).toBe(
      'legacy-long',
    )

    // Updating another file leaves untouched legacy files intact without failing.
    const untouched = await call('update_artifact', {
      id: legacy.id,
      base_version: 1,
      html: '<p>v2</p>',
    })
    expect(untouched.error).toBeNull()
    expect(untouched.value.version).toBe(2)

    // Adding a newly reserved or overlong file in update_artifact is refused.
    const addedBad = await call('update_artifact', {
      id: legacy.id,
      base_version: 2,
      files: [{ path: 'PRN.txt', content: 'bad' }],
    })
    expect(addedBad.error?.code).toBe('invalid')
    expect(addedBad.error?.message).toContain('Windows reserved')

    const addedLong = await call('update_artifact', {
      id: legacy.id,
      base_version: 2,
      files: [{ path: `${'漢'.repeat(90)}.txt`, content: 'bad' }],
    })
    expect(addedLong.error?.code).toBe('invalid')
    expect(addedLong.error?.message).toContain('255 UTF-8 bytes')

    // Removing an existing legacy file succeeds.
    const removed = await call('update_artifact', {
      id: legacy.id,
      base_version: 2,
      files: [{ path: 'CON.html', remove: true }],
    })
    expect(removed.error).toBeNull()
    expect(removed.value.version).toBe(3)
  })
})

describe("the host's records of an artifact", () => {
  it('compares any two of its versions from their stored files', async () => {
    const id = await create({ html: '<p>1</p>', files: [{ path: 'a.css', content: 'a' }] })
    for (const [base, html] of [
      [1, '<p>2</p>'],
      [2, '<p>3</p>'],
    ] as const) {
      const { error } = await call('update_artifact', { id, base_version: base, html })
      expect(error).toBeNull()
    }
    expect(await store.changes(id, 1, 3)).toEqual({ kind: 'files', paths: ['index.html'] })
    expect(await store.changes(id, 3, 1)).toEqual({ kind: 'files', paths: ['index.html'] })
    await expect(store.changes(id, 1, 9)).rejects.toMatchObject({ reason: 'not_found' })
    // Another project's session reaches none of it.
    await expect(store.changes(id, 1, 2, { project: '/elsewhere' })).rejects.toMatchObject({
      reason: 'not_found',
    })
  })
})

describe('converting an old canvas when it opens', () => {
  const legacy =
    '<!DOCTYPE html><html><head><style>p{color:red}</style></head><body>' +
    '<section data-page="Welcome" data-page-size="390x844"><p>hi</p></section>' +
    '<section data-page="Plan"><p>plan</p></section></body></html>'

  it('writes the canvas document as one new version, and only once', async () => {
    const id = await create({ html: legacy })
    expect(await store.canvases.convert(id)).toEqual({ version: 2, from: 1 })
    const found = await store.get(id)
    expect(found.version.note).toBe(CANVAS_SPLIT_NOTE)
    const paths = found.files.map((f) => f.path).sort()
    expect(paths).toEqual(['canvas.json', 'plan.html', 'welcome.html'])
    const doc = JSON.parse(
      (
        await store.bytes(
          found,
          found.files.find((f) => f.path === 'canvas.json')!,
        )
      ).toString(),
    )
    expect(doc.pages.map((p: { name: string }) => p.name)).toEqual(['Welcome', 'Plan'])
    // Opening it again finds a canvas document and writes nothing.
    expect(await store.canvases.convert(id)).toEqual({ version: 2, from: null })
    expect((await store.get(id)).artifact.head).toBe(2)
  })

  it('refuses a page that is no canvas', async () => {
    const id = await create({ html: '<p>one page</p>' })
    await expect(store.canvases.convert(id)).rejects.toMatchObject({ code: 'invalid_params' })
    expect((await store.get(id)).artifact.head).toBe(1)
  })
})

describe('the links in the artifact tools results', () => {
  const page = (id: string, file: string, x: number) => ({
    id,
    canvas: 'c1',
    name: id.toUpperCase(),
    file,
    x,
    y: 0,
    width: 390,
    height: 844,
    locked: false,
  })

  it('name every frame on create and read, and the frames a version changed on update', async () => {
    const doc = {
      format: 1,
      canvases: [{ id: 'c1', name: 'Home' }],
      pages: [page('pa', 'a.html', 0), page('pb', 'b.html', 500)],
      notes: [],
    }
    const { error, value } = await call('create_artifact', {
      title: 'App',
      files: [
        { path: 'canvas.json', content: JSON.stringify(doc) },
        { path: 'a.html', content: '<p>a</p>' },
        { path: 'b.html', content: '<p>b</p>' },
      ],
    })
    expect(error).toBeNull()
    const id = value.id as string
    expect(value.link).toBe(`kettu://artifact/${id}`)
    expect(value.places).toEqual([
      { kind: 'frame', name: 'Home · PA', link: `kettu://artifact/${id}/frame/pa` },
      { kind: 'frame', name: 'Home · PB', link: `kettu://artifact/${id}/frame/pb` },
    ])
    expect(value.places_more).toBe(0)
    expect((await call('read_artifact', { id })).value.places).toHaveLength(2)
    const updated = await call('update_artifact', {
      id,
      base_version: 1,
      files: [{ path: 'b.html', content: '<p>b2</p>' }],
    })
    expect(updated.value.places).toEqual([
      { kind: 'frame', name: 'Home · PB', link: `kettu://artifact/${id}/frame/pb` },
    ])
  })

  it("name a document's sections", async () => {
    const { value } = await call('create_artifact_from_type', {
      type: 'document',
      title: 'Plan',
      files: [{ path: 'document.md', content: '# Plan\n\nText.\n\n## Risks\n\nNone.\n' }],
    })
    const id = value.id as string
    expect(value.places).toEqual([
      { kind: 'section', name: 'Plan', link: `kettu://artifact/${id}/section/plan` },
      { kind: 'section', name: 'Risks', link: `kettu://artifact/${id}/section/risks` },
    ])
  })
})

describe('the pieces an agent holds while its turn writes', () => {
  let turn: object | null
  let held: unknown[]

  beforeEach(() => {
    turn = {}
    held = []
    store = new ArtifactStore({
      threads: threadsAt(dir),
      contentDir: path.join(dir, 'content'),
      log: () => {},
      changed: () => {},
      version: () => {},
      activity: (_, activity) => held.push(activity.sessions.map((s) => s.held ?? [])),
      canvasQuietMs: 60_000,
    })
    tools = new ArtifactTools({ store, sessionTitle: () => 'Session', runningTurn: () => turn })
  })

  /** Ends the turn, which lets go of what it held, and starts the next one. */
  function nextTurn(): void {
    store.stopUsing('s1')
    turn = {}
  }

  const page = (id: string, file: string) => ({
    id,
    canvas: 'c1',
    name: id,
    file,
    x: 0,
    y: 0,
    width: 390,
    height: 844,
    locked: false,
  })

  it("refuses the user's edits of a frame the turn wrote, and lets the rest and comments be", async () => {
    const doc = {
      format: 1,
      canvases: [{ id: 'c1', name: 'Home' }],
      pages: [page('pa', 'a.html'), page('pb', 'b.html')],
      notes: [],
    }
    const id = await create({
      files: [
        { path: 'canvas.json', content: JSON.stringify(doc) },
        { path: 'a.html', content: '<p>a</p>' },
        { path: 'b.html', content: '<p>b</p>' },
      ],
    })
    // A new artifact is the turn's whole.
    expect(store.held(id)).toEqual([{ sessionId: 's1', pieces: [{ kind: 'whole' }] }])
    await expect(
      store.canvases.apply(id, [{ op: 'set', id: 'pa', key: 'x', value: 9 }], 'c', 1),
    ).rejects.toMatchObject({ reason: 'conflict' })
    nextTurn()
    expect(store.held(id)).toEqual([])

    const { error } = await call('update_artifact', {
      id,
      base_version: 1,
      files: [{ path: 'b.html', content: '<p>b2</p>' }],
    })
    expect(error).toBeNull()
    expect(store.held(id)).toEqual([
      { sessionId: 's1', pieces: [{ kind: 'frame', id: 'pb', file: 'b.html' }] },
    ])
    const refused = { reason: 'conflict', state: { version: 2, held: [{ sessionId: 's1' }] } }
    await expect(
      store.editElement({
        id,
        baseVersion: 2,
        path: 'b.html',
        offset: 0,
        change: { style: null, text: 'x' },
      }),
    ).rejects.toMatchObject(refused)
    // A frame an agent is writing can still be moved in canvas.json, while deleting it is refused.
    await expect(
      store.canvases.apply(id, [{ op: 'set', id: 'pb', key: 'x', value: 420 }], 'c', 2),
    ).resolves.toMatchObject({ seq: expect.any(Number) })
    await expect(
      store.canvases.apply(id, [{ op: 'remove', id: 'pb' }], 'c', 3),
    ).rejects.toMatchObject(refused)
    // Removing the sheet would remove the held frame with it.
    await expect(
      store.canvases.apply(id, [{ op: 'remove', id: 'c1' }], 'c', 4),
    ).rejects.toMatchObject(refused)
    // The frame the turn did not write stays movable and removable.
    await expect(
      store.canvases.apply(id, [{ op: 'set', id: 'pa', key: 'x', value: 9 }], 'c', 5),
    ).resolves.toMatchObject({ seq: expect.any(Number) })
    const anchor = { version: 2, path: 'b.html', page: null, offset: null, tag: null, text: '' }
    await expect(
      store.addThread(id, {
        anchor: { ...anchor, missing: false },
        author: { person: 'owner', session: null },
        body: 'Nice',
      }),
    ).resolves.toMatchObject({ comments: [{ body: 'Nice' }] })

    nextTurn()
    // While an agent's live call streams to pb (before its version lands in held), moving pb is
    // allowed and deleting pb is refused.
    const liveTurn = turn
    store.setWriting(id, { session: 's1', current: () => turn === liveTurn }, 'call-pb', {
      call: 'call-pb',
      live: true,
      path: 'b.html',
      place: { kind: 'frame', id: 'pb' },
      text: '<p>streaming</p>',
      replacing: null,
    })
    await expect(
      store.canvases.apply(id, [{ op: 'set', id: 'pb', key: 'y', value: 60 }], 'c', 6),
    ).resolves.toMatchObject({ seq: expect.any(Number) })
    await expect(
      store.canvases.apply(id, [{ op: 'remove', id: 'pb' }], 'c', 7),
    ).rejects.toMatchObject({ reason: 'conflict' })
    store.setWriting(id, { session: 's1', current: () => turn === liveTurn }, 'call-pb', null)

    await expect(
      store.canvases.apply(id, [{ op: 'remove', id: 'pb' }], 'c', 8),
    ).resolves.toMatchObject({ seq: expect.any(Number) })
  })

  it("refuses the user's edits of a section the turn wrote, by what the edit changes", async () => {
    const types = new ArtifactTypes()
    const { value } = await call('create_artifact_from_type', {
      type: 'document',
      title: 'Plan',
      files: [{ path: 'document.md', content: '# Plan\n\nText.\n\n## Risks\n\nNone.\n' }],
    })
    const id = value.id as string
    nextTurn()
    await store.watch(id, 'port')
    const { error } = await call('update_artifact', {
      id,
      base_version: 1,
      files: [{ path: 'document.md', content: '# Plan\n\nText.\n\n## Risks\n\nSome.\n' }],
    })
    expect(error).toBeNull()
    expect(store.held(id)[0]?.pieces).toEqual([{ kind: 'section', slug: 'risks' }])
    expect(held.at(-1)).toEqual([[{ kind: 'section', slug: 'risks' }]])

    await expect(
      writeContent(store, types, {
        id,
        baseVersion: 2,
        text: '# Plan\n\nText.\n\n## Risks\n\nMany.\n',
      }),
    ).rejects.toMatchObject({ reason: 'conflict', english: expect.stringContaining('turn') })
    await expect(
      writeContent(store, types, {
        id,
        baseVersion: 2,
        text: '# Plan\n\nMore text.\n\n## Risks\n\nSome.\n',
      }),
    ).resolves.toEqual({ version: 3 })
  })

  it('holds the slides a turn wrote, one removed from the end included', async () => {
    const types = new ArtifactTypes()
    const deck = (...titles: string[]) =>
      JSON.stringify({ slides: titles.map((title) => ({ layout: 'title', title })) })
    const { value, error } = await call('create_artifact_from_type', {
      type: 'slides',
      title: 'Deck',
      files: [{ path: 'slides.json', content: deck('A', 'B', 'C') }],
    })
    expect(error).toBeNull()
    const id = value.id as string
    nextTurn()
    await call('update_artifact', {
      id,
      base_version: 1,
      files: [{ path: 'slides.json', content: deck('A', 'B', 'C2') }],
    })
    expect(store.held(id)[0]?.pieces).toEqual([{ kind: 'slide', number: 3 }])
    await expect(
      writeContent(store, types, { id, baseVersion: 2, text: deck('A', 'B') }),
    ).rejects.toMatchObject({ reason: 'conflict' })
    await expect(
      writeContent(store, types, { id, baseVersion: 2, text: deck('A2', 'B', 'C2') }),
    ).resolves.toEqual({ version: 3 })
  })
  it("adds only new pictures under images/ with the user's content", async () => {
    const types = new ArtifactTypes()
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    const deck = (image?: string) =>
      JSON.stringify({
        slides: [
          {
            layout: 'blank',
            ...(image && {
              elements: [{ type: 'image', x: 10, y: 10, w: 100, h: 100, image }],
            }),
          },
        ],
      })
    const { value } = await call('create_artifact_from_type', {
      type: 'slides',
      title: 'Deck',
      files: [{ path: 'slides.json', content: deck() }],
    })
    const id = value.id as string
    nextTurn()
    const content = contentCapability({ store, types })
    const ctx = {
      artifactId: id,
      project: null,
      version: 1,
      declared: ['content'],
      client: 'desktop',
      signal: new AbortController().signal,
    }
    const write = (version: number, text: string, files: unknown) =>
      content.call(ctx, 'write', { baseVersion: version, text, files })

    await expect(
      write(1, deck('images/a.png'), [{ path: 'images/a.png', data: png.toString('base64') }]),
    ).resolves.toEqual({ version: 2 })
    const found = await store.get(id)
    const file = found.files.find((f) => f.path === 'images/a.png')!
    expect(Buffer.compare(await store.bytes(found, file), png)).toBe(0)

    // A picture the version holds is never replaced, nor anything but a picture added.
    await expect(
      write(2, deck('images/a.png'), [{ path: 'images/a.png', data: png.toString('base64') }]),
    ).rejects.toMatchObject({ code: 'invalid' })
    await expect(
      write(2, deck('images/a.png'), [{ path: 'notes.txt', data: png.toString('base64') }]),
    ).rejects.toMatchObject({ code: 'invalid' })
    await expect(
      write(2, deck('images/b.png'), [
        { path: 'images/b.png', data: Buffer.from('not a picture').toString('base64') },
      ]),
    ).rejects.toMatchObject({ code: 'invalid' })
    await expect(
      write(2, deck('images/b.png'), [{ path: 'images/b.png', data: 'not base64!' }]),
    ).rejects.toMatchObject({ code: 'invalid' })
    // A deck naming a picture that is not there is refused as before.
    await expect(write(2, deck('images/c.png'), [])).rejects.toMatchObject({ code: 'invalid' })
    expect((await store.get(id)).artifact.head).toBe(2)
  })

  it('makes a sheet from workbook.json or a CSV, and refuses a workbook that does not fit', async () => {
    const made = await call('create_artifact_from_type', {
      type: 'sheet',
      title: 'Budget',
      files: [
        {
          path: 'workbook.json',
          content: JSON.stringify({ sheets: [{ name: 'Q4', cells: { A1: 1, A2: '=A1*2' } }] }),
        },
      ],
    })
    expect(made.error).toBeNull()
    expect(made.value).toMatchObject({ type: 'sheet', places: [{ kind: 'sheet', name: 'Q4' }] })

    const fromCsv = await call('create_artifact_from_type', {
      type: 'sheet',
      title: 'Roster',
      files: [{ path: 'roster.csv', content: 'Name,Age\nAda,36\n' }],
    })
    expect(fromCsv.error).toBeNull()
    const read = await store.get(fromCsv.value.id as string)
    expect(read.files.map((f) => f.path)).toEqual(['workbook.json'])

    const bad = await call('create_artifact_from_type', {
      type: 'sheet',
      title: 'Bad',
      files: [
        {
          path: 'workbook.json',
          content: JSON.stringify({ sheets: [{ name: 'Q4', cells: { b2: 1 } }] }),
        },
      ],
    })
    expect(bad.error?.message).toContain('b2')
  })
})

describe('a diagram', () => {
  const FLOW = `flowchart LR
  subgraph shop [Shop]
    ask([Asked]) --> check{Within 30 days?}
  end
  subgraph bank [Bank]
    pay[Pay back]
  end
  check -->|yes| pay`

  const make = (files: unknown) =>
    call('create_artifact_from_type', { type: 'diagram', title: 'Refunds', files })
  const read = async (id: string, version?: number) => {
    const found = await store.get(id, version === undefined ? {} : { version })
    expect(found.files.map((f) => f.path)).toEqual(['diagram.json'])
    const parsed = parseDiagram((await store.bytes(found, found.files[0]!)).toString('utf8'))
    if (!('diagram' in parsed)) throw new Error(parsed.problems.join(' '))
    return parsed.diagram
  }

  it('is made from Mermaid or JSON, placed, and one changed step moves no other', async () => {
    const made = await make([{ path: 'diagram.mmd', content: FLOW }])
    expect(made.error).toBeNull()
    expect(made.value).toMatchObject({ type: 'diagram' })
    const id = made.value.id as string
    const first = await read(id)
    expect(first.pages[0]!.nodes.map((n) => n.id).toSorted()).toEqual(
      ['ask', 'bank', 'check', 'pay', 'shop'].toSorted(),
    )
    expect(first.pages[0]!.nodes.every(isPlaced)).toBe(true)

    // Without positions, as an agent writes it.
    const bare = {
      pages: first.pages.map((page) => ({
        ...page,
        nodes: page.nodes.map((n) => ({
          ...n,
          x: undefined,
          y: undefined,
          w: undefined,
          h: undefined,
        })),
      })),
    }
    const json = await make([{ path: 'diagram.json', content: JSON.stringify(bare) }])
    expect(json.error).toBeNull()
    expect((await read(json.value.id as string)).pages[0]!.nodes.every(isPlaced)).toBe(true)

    // The page again as Mermaid, one step renamed and one added.
    const changed = await call('update_artifact', {
      id,
      base_version: 1,
      files: [
        {
          path: 'diagram.mmd',
          content: FLOW.replace('Pay back', 'Refund').replace('pay[', 'log[(Ledger)]\n    pay['),
        },
      ],
    })
    expect(changed.error).toBeNull()
    const second = await read(id)
    const boxes = (d: Diagram) =>
      Object.fromEntries(
        d.pages[0]!.nodes.filter((n) => n.shape !== 'lane').map(({ id: node, x, y, w, h }) => [
          node,
          { x, y, w, h },
        ]),
      )
    expect(boxes(second)).toMatchObject(boxes(first))
    expect(second.pages[0]!.nodes.find((n) => n.id === 'pay')!.text).toBe('Refund')
    expect(second.pages[0]!.nodes.find((n) => n.id === 'log')).toMatchObject({ shape: 'data' })
    expect(changed.value.places).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'node', name: 'Refund' })]),
    )

    // And the whole file without positions: the nodes it still names stay where they were.
    const again = await call('update_artifact', {
      id,
      base_version: 2,
      files: [{ path: 'diagram.json', content: JSON.stringify(bare) }],
    })
    expect(again.error).toBeNull()
    expect(boxes(await read(id))).toEqual(boxes(first))
  })

  it('names the lines, fields and limits a refused write has to fix, and stores nothing', async () => {
    const refused = async (files: unknown) => {
      const { error } = await make(files)
      expect(error?.code).toBe('invalid')
      return error!.message
    }
    expect(
      await refused([{ path: 'diagram.mmd', content: 'flowchart LR\na --> b\na ==?? b' }]),
    ).toMatch(/line 3/i)
    expect(await refused([{ path: 'diagram.mmd', content: 'sequenceDiagram\nA->>B: hi' }])).toMatch(
      /line 1/i,
    )
    const page = (nodes: unknown[], edges: unknown[] = []) => [
      {
        path: 'diagram.json',
        content: JSON.stringify({ pages: [{ id: 'p', name: 'P', nodes, edges }] }),
      },
    ]
    expect(await refused(page([{ id: 'a', shape: 'blob', text: 'A' }]))).toContain('nodes[0].shape')
    expect(
      await refused(page([{ id: 'a', shape: 'step', text: 'A' }], [{ from: 'a', to: 'gone' }])),
    ).toContain('gone')
    const many = Array.from({ length: 301 }, (_, i) => ({ id: `n${i}`, shape: 'step', text: 'x' }))
    expect(await refused(page(many))).toContain('300')
    expect(
      await refused([
        { path: 'diagram.mmd', content: FLOW },
        { path: 'diagram.json', content: '{}' },
      ]),
    ).toContain('not both')
    expect(
      await refused([
        ...page([{ id: 'a', shape: 'step', text: 'A' }]),
        { path: 'extra.svg', content: '<svg onload="alert(1)"/>' },
      ]),
    ).toContain('extra.svg')
    expect(await count()).toBe(0)
  })

  it('tells of Mermaid lines it leaves out', async () => {
    const result = await tools.call(caller, 'create_artifact_from_type', {
      type: 'diagram',
      title: 'Styled',
      files: [
        { path: 'diagram.mmd', content: 'flowchart LR\na --> b\nclick a "https://example.com"' },
      ],
    })
    expect(result.isError).toBeFalsy()
    const said = result.content.map((c) => ('text' in c ? c.text : '')).join('')
    expect(said).toMatch(/Not taken as written: .*line 3/i)
  })

  it('keeps a comment on its nodes through versions, and says when they are gone', async () => {
    const { value } = await make([{ path: 'diagram.mmd', content: FLOW }])
    const id = value.id as string
    const page = (await read(id)).pages[0]!
    await store.addThread(id, {
      anchor: {
        version: 1,
        path: 'index.html',
        page: { number: 1, name: page.name },
        offset: null,
        tag: 'node',
        text: 'Pay back',
        nodes: { page: page.id, ids: ['pay'] },
        missing: false,
      },
      author: { person: 'owner', session: null },
      body: 'Who signs this?',
    })
    const update = (base: number, content: string) =>
      call('update_artifact', {
        id,
        base_version: base,
        files: [{ path: 'diagram.mmd', content }],
      })
    await update(1, FLOW.replace('Pay back', 'Refund'))
    expect((await store.threads(id))[0]!.anchor).toMatchObject({
      version: 2,
      text: 'Refund',
      missing: false,
    })
    const comments = await call('read_comments', { id })
    expect(comments.error).toBeNull()
    expect(JSON.stringify(comments.value)).toContain('"nodes":["pay"]')
    await update(2, 'flowchart LR\nask --> check')
    expect((await store.threads(id))[0]!.anchor.missing).toBe(true)
  })

  it('exports a page as SVG without scripts and as Mermaid that reads back', async () => {
    const { value } = await make([
      { path: 'diagram.mmd', content: 'flowchart LR\na["<script>x</script>"] --> b' },
    ])
    const found = await store.get(value.id as string)
    const [svg] = await exportVersion(store, found, 'svg')
    const text = Buffer.from(svg!.bytes).toString('utf8')
    expect(text).toMatch(/^<svg/)
    expect(text).not.toMatch(/<script|<image|<foreignObject|href=|url\(\s*['"]?http/i)
    const [mmd] = await exportVersion(store, found, 'mmd')
    const back = readMermaid(Buffer.from(mmd!.bytes).toString('utf8'))
    expect(back.problems).toEqual([])
    expect(back.page!.nodes.find((n) => n.id === 'a')!.text).toBe('<script>x</script>')
  })

  it('shows as a plain page of files to an app that has no viewer for it', () => {
    const nodes = { kind: 'nodes' as const, nodes: [] }
    const typeFor = (type: ArtifactTypeName, device: string | null, known?: string[]) =>
      forCaller({ type }, device, known).type
    expect(typeFor('diagram', null)).toBe('diagram')
    expect(typeFor('diagram', 'phone')).toBeNull()
    expect(typeFor('diagram', 'phone', ['document'])).toBeNull()
    expect(typeFor('diagram', 'laptop', ['diagram'])).toBe('diagram')
    expect(typeFor('sheet', 'phone')).toBe('sheet')
    expect(changesFor(nodes, 'phone', undefined)).toEqual({
      kind: 'files',
      paths: ['diagram.json'],
    })
    expect(changesFor(nodes, 'laptop', ['diagram'])).toBe(nodes)
  })
})

describe('pinning a thread again', () => {
  it('keeps the thread with its new anchor, found again from then on', async () => {
    const id = await create({ html: '<h1>Title</h1><p>Body</p>' })
    const anchor = {
      version: 1,
      path: 'index.html',
      page: null,
      offset: null,
      tag: null,
      text: '',
      missing: false,
    }
    const thread = await store.addThread(id, {
      anchor,
      author: { person: 'owner', session: null },
      body: 'Shorter',
    })
    const placed = await store.repin(id, thread.id, {
      ...anchor,
      offset: 0,
      tag: 'h1',
      text: 'Title',
      missing: true,
    })
    expect(placed.anchor).toMatchObject({ offset: 0, tag: 'h1', missing: false })
    const [kept] = await store.threads(id)
    expect(kept).toMatchObject({ id: thread.id, anchor: { offset: 0, tag: 'h1', missing: false } })
    expect(kept?.comments).toHaveLength(1)
    await expect(store.repin(id, 'thr_01J9Z3K4V5W6X7Y8Z9A0B1C2D3', anchor)).rejects.toMatchObject({
      code: 'not_found',
    })
  })
})

describe('a thread whose element a version removed', () => {
  it('is looked for again in each new version, and placed once the element is back', async () => {
    const id = await create({ html: '<h1>Title</h1><p>Body</p>' })
    const thread = await store.addThread(id, {
      anchor: {
        version: 1,
        path: 'index.html',
        page: null,
        offset: 14,
        tag: 'p',
        text: 'Body',
        missing: false,
      },
      author: { person: 'owner', session: null },
      body: 'Shorter',
    })
    await call('update_artifact', { id, base_version: 1, html: '<h1>Title</h1>' })
    const [gone] = await store.threads(id)
    expect(gone?.anchor).toMatchObject({ version: 2, missing: true })

    // A version that still lacks the element is recorded once, not on every read.
    await call('update_artifact', { id, base_version: 2, html: '<h1>Other</h1>' })
    await store.threads(id)
    const calls: string[] = []
    const threads = (store as unknown as { deps: { threads: ThreadStore } }).deps.threads
    const artifact = threads.artifact
    threads.artifact = ((name: string, params: unknown) => {
      calls.push(name)
      return artifact(name as never, params as never)
    }) as ThreadStore['artifact']
    const [still] = await store.threads(id)
    expect(still?.anchor).toMatchObject({ version: 3, missing: true })
    expect(calls).not.toContain('reanchor')

    await store.restore({ id, version: 1, baseVersion: 3, author: null })
    const [back] = await store.threads(id)
    expect(back).toMatchObject({
      id: thread.id,
      anchor: { version: 4, offset: 14, tag: 'p', text: 'Body', missing: false },
    })
    const [stored] = await store.threads(id)
    expect(stored?.anchor).toMatchObject({ version: 4, offset: 14, missing: false })
  })
})

describe('a thread in a frame the canvas no longer lists', () => {
  it('is marked removed though the file stays, and placed once the frame is back', async () => {
    const page = (id: string, file: string) => ({
      id,
      canvas: 'c1',
      name: id,
      file,
      x: 0,
      y: 0,
      width: 390,
      height: 844,
      locked: false,
    })
    const doc = {
      format: 1,
      canvases: [{ id: 'c1', name: 'Home' }],
      pages: [page('pa', 'a.html'), page('pb', 'b.html')],
      notes: [],
    }
    const id = await create({
      files: [
        { path: 'canvas.json', content: JSON.stringify(doc) },
        { path: 'a.html', content: '<p>a</p>' },
        { path: 'b.html', content: '<h1>B</h1><p>Body</p>' },
      ],
    })
    const anchor = { version: 1, page: null, missing: false }
    const author = { person: 'owner' as const, session: null }
    const inB = await store.addThread(id, {
      anchor: { ...anchor, path: 'b.html', offset: 10, tag: 'p', text: 'Body' },
      author,
      body: 'Shorter',
    })
    const inA = await store.addThread(id, {
      anchor: { ...anchor, path: 'a.html', offset: 0, tag: 'p', text: 'a' },
      author,
      body: 'Longer',
    })
    const removed = await call('update_artifact', {
      id,
      base_version: 1,
      canvas: [{ op: 'remove', id: 'pb' }],
    })
    expect(removed.error).toBeNull()
    const found = await store.get(id)
    expect(found.files.map((f) => f.path)).toContain('b.html')

    const gone = await store.threads(id)
    expect(gone.find((t) => t.id === inB.id)?.anchor).toMatchObject({ version: 2, missing: true })
    expect(gone.find((t) => t.id === inA.id)?.anchor).toMatchObject({
      version: 2,
      offset: 0,
      missing: false,
    })

    await store.restore({ id, version: 1, baseVersion: 2, author: null })
    const back = await store.threads(id)
    expect(back.find((t) => t.id === inB.id)?.anchor).toMatchObject({
      version: 3,
      offset: 10,
      missing: false,
    })
  })
})

describe('reopening a resolved thread', () => {
  it('clears sent metadata so it is pending again even when its original element is gone', async () => {
    const id = await create({ html: '<h1>Title</h1><p>Body</p>' })
    const thread = await store.addThread(id, {
      anchor: {
        version: 1,
        path: 'index.html',
        page: null,
        offset: 14,
        tag: 'p',
        text: 'Body',
        missing: false,
      },
      author: { person: 'owner', session: null },
      body: 'Tighten this paragraph',
    })
    await store.markSent(id, [thread.id], caller.sessionId)
    expect(
      (await call('reply_comment', { id, thread: thread.id, text: 'Updated' })).error,
    ).toBeNull()
    expect((await call('resolve_comment', { id, thread: thread.id })).error).toBeNull()

    // Agent resolve_comment marks the thread as changed (awaiting user review), not resolved.
    const [changed] = await store.threads(id)
    expect(changed?.resolvedAt).toBeNull()
    expect(changed?.changedAt).not.toBeNull()
    expect(changed?.changedBy).toBe(caller.sessionId)

    // Only the user resolves the thread.
    await store.resolve(id, thread.id, true)

    // An HTML edit removes the original paragraph so the anchor becomes missing.
    await call('update_artifact', { id, base_version: 1, html: '<h1>Title</h1>' })
    const [resolvedGone] = await store.threads(id)
    expect(resolvedGone).toMatchObject({
      id: thread.id,
      anchor: { version: 2, missing: true },
      sentTo: caller.sessionId,
    })
    expect(resolvedGone?.resolvedAt).not.toBeNull()
    expect(resolvedGone?.sentAt).not.toBeNull()
    expect(isPending(resolvedGone!)).toBe(false)

    // Reopening clears sentAt and sentTo so the user can send it again immediately.
    const reopened = await store.resolve(id, thread.id, false)
    expect(reopened).toMatchObject({
      id: thread.id,
      resolvedAt: null,
      sentAt: null,
      sentTo: null,
      anchor: { version: 2, missing: true },
    })
    expect(isPending(reopened)).toBe(true)

    const [stored] = await store.threads(id)
    expect(stored).toMatchObject({ resolvedAt: null, sentAt: null, sentTo: null })
    expect(isPending(stored!)).toBe(true)
  })
})

describe('resolve_comment marks changed without resolving', () => {
  it('marks open thread changed for user review and leaves already-resolved threads resolved', async () => {
    const id = await create({ html: '<h1>Title</h1><p>Body</p>' })
    const open = await store.addThread(id, {
      anchor: {
        version: 1,
        path: 'index.html',
        page: null,
        offset: 14,
        tag: 'p',
        text: 'Body',
        missing: false,
      },
      author: { person: 'owner', session: null },
      body: 'Polish wording',
    })
    const batch = await store.startCommentBatch({
      id,
      threadIds: [open.id],
      sessionId: caller.sessionId,
      note: 'Quick pass',
    })
    await call('update_artifact', { id, base_version: 1, html: '<h1>Title</h1><p>Crisp body</p>' })
    const res = await call('resolve_comment', { id, thread: open.id })
    expect(res.error).toBeNull()
    expect(res.value).toMatchObject({ id, thread: open.id })

    const read = await call('read_comments', { id })
    expect(read.error).toBeNull()
    expect(
      (read.value as { threads: { changed: boolean; resolved: boolean }[] }).threads[0],
    ).toMatchObject({
      changed: true,
      resolved: false,
    })

    const [afterChange] = await store.threads(id)
    expect(afterChange).toMatchObject({
      id: open.id,
      resolvedAt: null,
      changedBy: caller.sessionId,
      batchId: batch.id,
      beforeVersion: 1,
      afterVersion: 2,
    })
    expect(afterChange?.changedAt).not.toBeNull()

    // Once user resolves it, calling resolve_comment again keeps it resolved.
    await store.resolve(id, open.id, true)
    const afterResolve = await call('resolve_comment', { id, thread: open.id })
    expect(afterResolve.error).toBeNull()
    const [stillResolved] = await store.threads(id)
    expect(stillResolved?.resolvedAt).not.toBeNull()
    expect(stillResolved?.changedAt ?? null).toBeNull()
  })
})

describe('deleting a comment thread', () => {
  it('removes the thread and its replies from storage and notifies watchers', async () => {
    const id = await create({ html: '<h1>Title</h1><p>Body</p>' })
    const anchor = {
      version: 1,
      path: 'index.html',
      page: null,
      offset: 14,
      tag: 'p',
      text: 'Body',
      missing: false,
    }
    const first = await store.addThread(id, {
      anchor,
      author: { person: 'owner', session: null },
      body: 'Accidental comment',
    })
    const second = await store.addThread(id, {
      anchor,
      author: { person: 'owner', session: null },
      body: 'Keep this comment',
    })
    await store.reply(id, first.id, {
      author: { person: 'owner', session: caller.sessionId },
      body: 'Agent reply',
    })

    const notified: string[] = []
    const deps = (
      store as unknown as { deps: { comments?: (ports: Iterable<string>, id: string) => void } }
    ).deps
    const prevComments = deps.comments
    deps.comments = (_ports, artifactId) => {
      notified.push(artifactId)
    }
    store.watch(id, 'port-1')
    try {
      await store.deleteThread(id, first.id)
    } finally {
      store.unwatch(id, 'port-1')
      deps.comments = prevComments
    }

    expect(notified).toEqual([id])
    const remaining = await store.threads(id)
    expect(remaining.map((t) => t.id)).toEqual([second.id])
    await expect(store.deleteThread(id, first.id)).rejects.toMatchObject({ code: 'not_found' })
  })

  it('deletes individual unsent comments, notifies watchers, restores sent state, and refuses sent/agent history', async () => {
    const id = await create({ html: '<h1>Title</h1><p>Body</p>' })
    const anchor = {
      version: 1,
      path: 'index.html',
      page: null,
      offset: 14,
      tag: 'p',
      text: 'Body',
      missing: false,
    }
    const thread = await store.addThread(id, {
      anchor,
      author: { person: 'owner', session: null },
      body: 'First sent comment',
    })
    await store.markSent(id, [thread.id], caller.sessionId)
    await store.reply(id, thread.id, {
      author: { person: 'owner', session: caller.sessionId },
      body: 'Agent reply',
    })
    await store.reply(id, thread.id, {
      author: { person: 'owner', session: null },
      body: 'Unsent follow-up 1',
    })
    const withFollowUps = await store.reply(id, thread.id, {
      author: { person: 'owner', session: null },
      body: 'Unsent follow-up 2',
    })
    expect(isPending(withFollowUps)).toBe(true)
    expect(withFollowUps.comments.map((c) => [c.n, c.sentAt !== null])).toEqual([
      [0, true],
      [1, false],
      [2, false],
      [3, false],
    ])

    await expect(store.deleteComment(id, thread.id, 0)).rejects.toMatchObject({
      reason: 'conflict',
    })
    await expect(store.deleteComment(id, thread.id, 1)).rejects.toMatchObject({
      reason: 'conflict',
    })

    const notified: string[] = []
    const deps = (
      store as unknown as { deps: { comments?: (ports: Iterable<string>, id: string) => void } }
    ).deps
    const prevComments = deps.comments
    deps.comments = (_ports, artifactId) => {
      notified.push(artifactId)
    }
    store.watch(id, 'port-1')
    try {
      const afterOne = await store.deleteComment(id, thread.id, 2)
      expect(afterOne).not.toBeNull()
      expect(isPending(afterOne!)).toBe(true)
      expect(afterOne!.comments.map((c) => c.n)).toEqual([0, 1, 3])

      const afterAll = await store.deleteComment(id, thread.id, 3)
      expect(afterAll).not.toBeNull()
      expect(isPending(afterAll!)).toBe(false)
      expect(afterAll!.sentTo).toBe(caller.sessionId)

      const solo = await store.addThread(id, {
        anchor,
        author: { person: 'owner', session: null },
        body: 'Single unsent draft',
      })
      const removedThread = await store.deleteComment(id, solo.id, 0)
      expect(removedThread).toBeNull()
      expect((await store.threads(id)).map((t) => t.id)).toEqual([thread.id])
    } finally {
      store.unwatch(id, 'port-1')
      deps.comments = prevComments
    }

    expect(notified).toEqual([id, id, id, id])
  })

  it('treats null optional arguments as omitted across artifact tools', async () => {
    const created = await tools.call(caller, 'create_artifact', {
      title: 'Null optional test',
      html: '<p>Hello</p>',
      files: null,
      capabilities: null,
      note: null,
    })
    expect(created.isError).toBeUndefined()
    const id = (created.structuredContent as { id: string }).id

    const read = await tools.call(caller, 'read_artifact', {
      id,
      version: null,
      path: null,
      offset: null,
      limit: null,
    })
    expect(read.isError).toBeUndefined()

    const updated = await tools.call(caller, 'update_artifact', {
      id,
      base_version: 1,
      html: null,
      files: null,
      edits: [{ path: null, old_text: 'Hello', new_text: 'World' }],
      capabilities: null,
      canvas: null,
      title: null,
      note: null,
    })
    expect(updated.isError).toBeUndefined()

    const listed = await tools.call(caller, 'list_artifacts', { query: null, limit: null })
    expect(listed.isError).toBeUndefined()

    const comments = await tools.call(caller, 'read_comments', { id, resolved: null })
    expect(comments.isError).toBeUndefined()
  })

  it('includes file text, pagination offset, ids, versions and comment threads in content text', async () => {
    const textOf = (result: Awaited<ReturnType<ArtifactTools['call']>>) =>
      result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n')

    const created = await tools.call(caller, 'create_artifact', {
      title: 'Dashboard',
      html: '<h1>Hello World</h1>',
      files: [{ path: 'styles.css', content: 'h1 { color: red; }' }],
      note: 'Initial draft',
    })
    const id = (created.structuredContent as { id: string }).id

    const readPage = await tools.call(caller, 'read_artifact', { id, offset: 0, limit: 10 })
    const readText = textOf(readPage)
    expect(readText).toContain('Files: index.html')
    expect(readText).toContain('styles.css')
    expect(readText).toContain('read on from offset 10')
    expect(readText).toContain('<h1>Hello ')
    expect(readPage.structuredContent).toMatchObject({
      id,
      text: '<h1>Hello ',
      next_offset: 10,
    })

    const listed = await tools.call(caller, 'list_artifacts', {})
    expect(textOf(listed)).toContain(`- ${id} "Dashboard"`)
    expect(listed.structuredContent).toMatchObject({
      artifacts: [expect.objectContaining({ id, title: 'Dashboard' })],
    })

    const versions = await tools.call(caller, 'list_artifact_versions', { id })
    expect(textOf(versions)).toContain('- v1 (')
    expect(textOf(versions)).toContain('Initial draft')

    const thread = await store.addThread(id, {
      anchor: {
        version: 1,
        path: 'index.html',
        page: null,
        offset: 0,
        tag: 'h1',
        text: 'Hello World',
        missing: false,
      },
      author: { person: 'owner', session: null },
      body: 'Make the title shorter',
    })
    const comments = await tools.call(caller, 'read_comments', { id })
    const commentsText = textOf(comments)
    expect(commentsText).toContain(thread.id)
    expect(commentsText).toContain('index.html')
    expect(commentsText).toContain('<h1> @0')
    expect(commentsText).toContain('Make the title shorter')
    expect(comments.structuredContent).toMatchObject({
      threads: [expect.objectContaining({ thread: thread.id })],
    })
  })
})

describe('where an agent is writing, as the viewers see it', () => {
  let turn: object | null
  let seen: ArtifactSession[][]
  let told: (ArtifactWritingPlace | null)[]
  let writers: ArtifactWriters

  beforeEach(() => {
    turn = {}
    seen = []
    told = []
    store = new ArtifactStore({
      threads: threadsAt(dir),
      contentDir: path.join(dir, 'content'),
      log: () => {},
      changed: () => {},
      version: () => {},
      activity: (_, activity) => seen.push(activity.sessions),
      writing: (_, writing) => told.push(writing),
    })
    const sessionTurn = (sessionId: string) =>
      turn ? { session: sessionId, current: () => turn !== null } : undefined
    writers = new ArtifactWriters({ store, log: () => {}, turn: sessionTurn })
    tools = new ArtifactTools({
      store,
      sessionTitle: () => 'Session',
      runningTurn: () => turn,
      writers,
    })
  })

  const latest = () => seen.at(-1)?.[0]?.writing

  it('shows a streamed edit in its section with its text so far, faded once it lands', async () => {
    const md = '# Plan\n\nText.\n\n## Rollout\n\nShip behind the flag.\n'
    const { value } = await call('create_artifact_from_type', {
      type: 'document',
      title: 'Plan',
      files: [{ path: 'document.md', content: md }],
    })
    const id = value.id as string
    store.stopUsing('s1')
    await store.watch(id, 'port')
    const args = `{"id":"${id}","base_version":1,"edits":[{"old_text":"behind the flag.","new_text":"behind the flag. Pinned ro`
    writers.streamed('s1', 'tu1', 'update_artifact', args, 'delta')
    await vi.waitFor(() => expect(latest()).toBeDefined())
    const place = {
      kind: 'section',
      slug: 'rollout',
      paragraph: { number: 1, slug: 'ship-behind-the-flag' },
    }
    expect(latest()).toEqual({
      call: 'tu1',
      place,
      path: 'document.md',
      text: 'behind the flag. Pinned ro',
      replacing: 'behind the flag.',
      live: true,
      name: 'Rollout',
    })
    // Every window hears where it is written, once per place, without watching it.
    expect(told).toEqual([{ place, name: 'Rollout' }])
    writers.streamed('s1', 'tu1', 'update_artifact', `${args}ws"}]}`, 'done')
    const { error } = await call('update_artifact', {
      id,
      base_version: 1,
      edits: [{ old_text: 'behind the flag.', new_text: 'behind the flag. Pinned rows' }],
    })
    expect(error).toBeNull()
    await vi.waitFor(() =>
      expect(latest()).toMatchObject({
        call: 'tu1',
        text: 'behind the flag. Pinned rows',
        live: false,
      }),
    )
    store.stopUsing('s1')
    expect(seen.at(-1)).toEqual([])
    expect(told).toEqual([{ place, name: 'Rollout' }, null])
  })

  it("places a whole call when it reaches Kettu, and takes a failed one's place away", async () => {
    const id = await create({ html: '<p>hi</p>' })
    store.stopUsing('s1')
    await store.watch(id, 'port')
    const input = { id, base_version: 1, edits: [{ old_text: 'hi', new_text: 'hello' }] }
    const settle = writers.called('s1', 'update_artifact', input)
    await vi.waitFor(() =>
      expect(latest()).toMatchObject({
        place: { kind: 'file', path: 'index.html' },
        text: null,
        live: true,
      }),
    )
    settle(false)
    await vi.waitFor(() => expect(latest()).toBeUndefined())
    // A call that already landed gets no live place from a read that comes after it.
    const { reads } = writers as unknown as { reads: Map<string, number> }
    await vi.waitFor(() => expect(reads.size).toBe(0))
    writers.called('s1', 'update_artifact', input)(true)
    expect(reads.size).toBe(1)
    await vi.waitFor(() => expect(reads.size).toBe(0))
    expect(store.liveWriting(id, 's1')).toBeNull()
  })

  it('names the next version only while a write is going on', async () => {
    const id = await create({ html: '<p>v1</p>' })
    await store.watch(id, 'port')
    const named = (head: number, sessionId = 's1') => {
      const session = seen.at(-1)?.find((s) => s.sessionId === sessionId)
      expect(session?.editing).toBe(true)
      return versionInHand(head, session?.writing)
    }
    const shows = (head: number, version: number, sessionId = 's1') =>
      vi.waitFor(() => expect(named(head, sessionId)).toBe(version), { timeout: 10_000 })
    let calls = 0
    const edit = (version: number, sessionId = 's1') => {
      const input = {
        id,
        base_version: version,
        edits: [{ old_text: `v${version}`, new_text: `v${version + 1}` }],
      }
      const call = `tu${++calls}`
      writers.streamed(sessionId, call, 'update_artifact', JSON.stringify(input), 'done')
      return () => tools.call({ ...caller, sessionId }, 'update_artifact', input)
    }

    // The turn that made it still runs.
    expect(named(1)).toBe(1)

    for (const head of [1, 2]) {
      const land = edit(head)
      await shows(head, head + 1)
      expect((await land()).isError).toBeFalsy()
      await shows(head + 1, head + 1)
    }

    // One that fails, here on an old base, leaves the latest.
    const stale = edit(1)
    await shows(3, 4)
    expect((await stale()).isError).toBe(true)
    await shows(3, 3)

    // Another session's write is its own: the first one stays on the latest.
    const other = edit(3, 's2')
    await shows(3, 4, 's2')
    expect(named(3)).toBe(3)
    expect((await other()).isError).toBeFalsy()
    await shows(4, 4, 's2')
    await shows(4, 4)
  })
})

describe('blank optional arguments on artifact tools', () => {
  it('treats empty and whitespace-only template and reference arguments as omitted', async () => {
    for (const blank of ['', '   ']) {
      const readDoc = await call('read_artifact_type', {
        type: 'document',
        template: blank,
        reference: blank,
      })
      expect(readDoc.error).toBeNull()
      expect(readDoc.value.type).toBe('document')
      expect(readDoc.value.template).toBeUndefined()

      const readSlides = await call('read_artifact_type', {
        type: 'slides',
        template: blank,
        reference: blank,
      })
      expect(readSlides.error).toBeNull()
      expect(readSlides.value.type).toBe('slides')
      expect(readSlides.value.template).toBeUndefined()

      const createdDoc = await call('create_artifact_from_type', {
        type: 'document',
        template: blank,
        title: `Doc ${blank.length}`,
        files: [{ path: 'document.md', content: '# Doc\n' }],
      })
      expect(createdDoc.error).toBeNull()
      expect(createdDoc.value.type).toBe('document')

      const createdSlides = await call('create_artifact_from_type', {
        type: 'slides',
        template: blank,
        title: `Deck ${blank.length}`,
        files: [
          {
            path: 'slides.json',
            content: JSON.stringify({ slides: [{ layout: 'title', title: 'Hello' }] }),
          },
        ],
      })
      expect(createdSlides.error).toBeNull()
      expect(createdSlides.value.type).toBe('slides')
    }
  })

  it('supports plugin templates when type is blank and still falls back when template is blank', async () => {
    const starter = Buffer.from('# Weekly\n')
    const weekly: PluginTemplate = {
      id: 'acme:weekly',
      pluginId: 'p000000000001',
      plugin: 'Acme',
      title: 'Weekly report',
      summary: 'A weekly status report',
      type: 'document',
      guidance: 'Summarize this week.',
      files: [{ path: 'document.md', size: starter.length }],
      folder: null,
    }
    const withTemplates = new ArtifactTools({
      store,
      sessionTitle: () => 'Session',
      runningTurn: () => null,
      templates: {
        list: async () => [weekly],
        starters: async () => [{ path: 'document.md', data: starter }],
      },
    })
    const invoke = async (name: string, input: unknown) => {
      const result = await withTemplates.call(caller, name, input)
      return {
        error: result.isError
          ? (result.structuredContent as { code: string; message: string })
          : null,
        value: result.structuredContent as Record<string, unknown>,
      }
    }

    const baseDoc = await invoke('read_artifact_type', { type: 'document', template: '' })
    expect(baseDoc.error).toBeNull()
    expect(baseDoc.value.type).toBe('document')
    expect(baseDoc.value.template).toBeUndefined()

    const byTemplateOnly = await invoke('read_artifact_type', { type: '', template: 'acme:weekly' })
    expect(byTemplateOnly.error).toBeNull()
    expect(byTemplateOnly.value).toMatchObject({ type: 'document', template: 'acme:weekly' })

    const byBlankType = await invoke('create_artifact_from_type', {
      type: '   ',
      template: 'acme:weekly',
      title: 'Week 1',
    })
    expect(byBlankType.error).toBeNull()
    expect(byBlankType.value.type).toBe('document')

    const bothBlank = await invoke('read_artifact_type', { type: '', template: '' })
    expect(bothBlank.error?.code).toBe('invalid')
    expect(bothBlank.error?.message).toContain('type must be one of')

    const mismatch = await invoke('read_artifact_type', { type: 'slides', template: 'acme:weekly' })
    expect(mismatch.error?.code).toBe('invalid')
    expect(mismatch.error?.message).toContain('makes a document')
  })

  it.each(['missing-tpl', 123, {}, true])(
    'rejects invalid template value %j on read_artifact_type and create_artifact_from_type',
    async (badTemplate) => {
      const readRes = await call('read_artifact_type', {
        type: 'document',
        template: badTemplate,
      })
      expect(readRes.error?.code).toBe('invalid')
      expect(readRes.error?.message).toContain('There is no template')

      const createRes = await call('create_artifact_from_type', {
        type: 'document',
        template: badTemplate,
        title: 'Bad Template',
        files: [{ path: 'document.md', content: '# Hi\n' }],
      })
      expect(createRes.error?.code).toBe('invalid')
      expect(createRes.error?.message).toContain('There is no template')
    },
  )

  it.each(['missing-ref', 123])(
    'still rejects invalid reference value %j on read_artifact_type',
    async (badReference) => {
      const res = await call('read_artifact_type', {
        type: 'document',
        reference: badReference,
      })
      expect(res.error?.code).toBe('invalid')
      expect(res.error?.message).toContain('has no reference')
    },
  )

  it('treats blank optional path arguments as omitted on read_artifact and update_artifact edits', async () => {
    const id = await create({ html: '<p>Hello</p>' })
    for (const blank of ['', '   ']) {
      const readRes = await call('read_artifact', { id, path: blank })
      expect(readRes.error).toBeNull()
      expect(readRes.value.path).toBe('index.html')
      expect(readRes.value.text).toBe('<p>Hello</p>')
    }

    const editEmpty = await call('update_artifact', {
      id,
      base_version: 1,
      edits: [{ path: '', old_text: 'Hello', new_text: 'World' }],
    })
    expect(editEmpty.error).toBeNull()

    const editSpaces = await call('update_artifact', {
      id,
      base_version: 2,
      edits: [{ path: '   ', old_text: 'World', new_text: 'Again' }],
    })
    expect(editSpaces.error).toBeNull()

    const badPath = await call('read_artifact', { id, path: 123 })
    expect(badPath.error?.code).toBe('invalid')
  })

  it('ignores blank optional source/content and remove: false in files specs across create and update', async () => {
    const created = await call('create_artifact', {
      title: 'Strict schema create',
      files: [
        { path: 'index.html', content: '<p>Hello</p>', source: '' },
        { path: 'notes.txt', content: 'Note', source: '   ' },
        { path: 'from-source.js', source: 'app.js', content: '' },
        { path: 'from-source-space.js', source: 'app.js', content: '   ' },
        { path: 'empty.txt', content: '' },
      ],
    })
    expect(created.error).toBeNull()
    const id = created.value.id as string

    expect((await call('read_artifact', { id, path: 'index.html' })).value.text).toBe(
      '<p>Hello</p>',
    )
    expect((await call('read_artifact', { id, path: 'notes.txt' })).value.text).toBe('Note')
    expect((await call('read_artifact', { id, path: 'from-source.js' })).value.text).toBe(
      'console.log(1)',
    )
    expect((await call('read_artifact', { id, path: 'from-source-space.js' })).value.text).toBe(
      'console.log(1)',
    )
    expect((await call('read_artifact', { id, path: 'empty.txt' })).value.text).toBe('')

    const updated = await call('update_artifact', {
      id,
      base_version: 1,
      files: [
        { path: 'index.html', content: '<p>Updated</p>', source: '', remove: false },
        { path: 'reloaded.js', source: 'app.js', content: '', remove: false },
        { path: 'notes.txt', content: '', source: '', remove: false },
        { path: 'from-source-space.js', remove: true, content: '', source: '' },
      ],
    })
    expect(updated.error).toBeNull()

    expect((await call('read_artifact', { id, path: 'index.html' })).value.text).toBe(
      '<p>Updated</p>',
    )
    expect((await call('read_artifact', { id, path: 'reloaded.js' })).value.text).toBe(
      'console.log(1)',
    )
    expect((await call('read_artifact', { id, path: 'notes.txt' })).value.text).toBe('')
    expect((await call('read_artifact', { id, path: 'from-source-space.js' })).error?.code).toBe(
      'not_found',
    )

    const cleared = await call('update_artifact', {
      id,
      base_version: 2,
      files: [{ path: 'reloaded.js', content: '' }],
    })
    expect(cleared.error).toBeNull()
    expect((await call('read_artifact', { id, path: 'reloaded.js' })).value.text).toBe('')

    const typed = await call('create_artifact_from_type', {
      type: 'document',
      title: 'Strict schema doc',
      files: [{ path: 'document.md', content: '# Title\n', source: '' }],
    })
    expect(typed.error).toBeNull()
  })

  it('still rejects conflicting or missing file spec fields', async () => {
    const id = await create({ html: '<p>Hello</p>' })

    const bothCreate = await call('create_artifact', {
      title: 'Conflict',
      files: [{ path: 'index.html', content: '<p>Hi</p>', source: 'app.js' }],
    })
    expect(bothCreate.error?.code).toBe('invalid')
    expect(bothCreate.error?.message).toContain('give exactly one of content or source')

    const contentAndRemove = await call('update_artifact', {
      id,
      base_version: 1,
      files: [{ path: 'index.html', content: '<p>Hi</p>', remove: true }],
    })
    expect(contentAndRemove.error?.code).toBe('invalid')
    expect(contentAndRemove.error?.message).toContain(
      'give exactly one of content, source or remove',
    )

    const sourceAndRemove = await call('update_artifact', {
      id,
      base_version: 1,
      files: [{ path: 'a.js', source: 'app.js', remove: true }],
    })
    expect(sourceAndRemove.error?.code).toBe('invalid')
    expect(sourceAndRemove.error?.message).toContain(
      'give exactly one of content, source or remove',
    )

    const blankSourceOnly = await call('create_artifact', {
      title: 'Blank source only',
      files: [{ path: 'index.html', source: '' }],
    })
    expect(blankSourceOnly.error?.code).toBe('invalid')
    expect(blankSourceOnly.error?.message).toContain('give exactly one of content or source')

    const falseRemoveOnly = await call('update_artifact', {
      id,
      base_version: 1,
      files: [{ path: 'index.html', remove: false }],
    })
    expect(falseRemoveOnly.error?.code).toBe('invalid')
    expect(falseRemoveOnly.error?.message).toContain(
      'give exactly one of content, source or remove',
    )

    const invalidRemoveType = await call('update_artifact', {
      id,
      base_version: 1,
      files: [{ path: 'index.html', remove: 'yes' }],
    })
    expect(invalidRemoveType.error?.code).toBe('invalid')
    expect(invalidRemoveType.error?.message).toContain('remove must be true')

    const invalidSourceType = await call('create_artifact', {
      title: 'Bad source type',
      files: [{ path: 'index.html', source: 123 }],
    })
    expect(invalidSourceType.error?.code).toBe('invalid')
    expect(invalidSourceType.error?.message).toContain('source must be a path')
  })

  it('keeps optional file and update fields optional in MCP tool schemas without empty-default traps', () => {
    type ObjSchema = {
      properties?: Record<string, Record<string, unknown>>
      required?: string[]
    }
    const toolSchema = (name: string) =>
      TOOLS.find((tool) => tool.name === name)?.inputSchema as ObjSchema

    for (const name of ['create_artifact_from_type', 'create_artifact', 'update_artifact']) {
      const schema = toolSchema(name)
      const files = schema.properties?.files as {
        minItems?: number
        description?: string
        items?: ObjSchema
      }
      expect(files.minItems).toBeUndefined()
      expect(files.items?.required).toEqual(['path'])
      expect(files.items?.properties?.source?.minLength).toBeUndefined()
      expect(files.items?.properties?.content?.minLength).toBeUndefined()
    }

    const typedFiles = toolSchema('create_artifact_from_type').properties?.files as {
      description?: string
    }
    expect(typedFiles.description).toContain('document.md')
    expect(typedFiles.description).not.toContain('index.html')

    const readSchema = toolSchema('read_artifact')
    expect(readSchema.properties?.path?.minLength).toBeUndefined()

    const updateSchema = toolSchema('update_artifact')
    expect(updateSchema.properties?.title?.minLength).toBeUndefined()
    expect(updateSchema.properties?.edits?.minItems).toBeUndefined()
    expect(updateSchema.properties?.canvas?.minItems).toBeUndefined()
    const editItems = (updateSchema.properties?.edits as { items?: ObjSchema }).items
    expect(editItems?.properties?.path?.minLength).toBeUndefined()
  })

  it('imports typed documents from source with blank content/template and handles empty optional arrays', async () => {
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    )
    writeFileSync(path.join(work, 'spec.md'), '# Spec\n\n![Flow](images/flow.png)\n')
    writeFileSync(path.join(work, 'flow.png'), png)

    const imported = await call('create_artifact_from_type', {
      type: 'document',
      template: '',
      title: 'Workflow Spec',
      note: '',
      files: [
        { path: 'document.md', content: '', source: 'spec.md' },
        { path: 'images/flow.png', content: '', source: 'flow.png' },
      ],
    })
    expect(imported.error).toBeNull()
    const docId = imported.value.id as string
    expect((await call('read_artifact', { id: docId })).value.text).toBe(
      '# Spec\n\n![Flow](images/flow.png)\n',
    )

    // Strict-schema update on a typed document fills unused optional fields with empty defaults.
    writeFileSync(path.join(work, 'spec-v2.md'), '# Spec v2\n\nUpdated body.\n')
    const updatedViaFile = await call('update_artifact', {
      id: docId,
      base_version: 1,
      title: '',
      html: '',
      note: '',
      files: [{ path: 'document.md', content: '', source: 'spec-v2.md', remove: false }],
      edits: [],
      canvas: [],
    })
    expect(updatedViaFile.error).toBeNull()
    expect((await call('read_artifact', { id: docId })).value.text).toBe(
      '# Spec v2\n\nUpdated body.\n',
    )

    const updatedViaEdit = await call('update_artifact', {
      id: docId,
      base_version: 2,
      title: '',
      html: '',
      note: '',
      files: [],
      edits: [{ path: '', old_text: 'Updated body.', new_text: 'Final body.' }],
      canvas: [],
    })
    expect(updatedViaEdit.error).toBeNull()
    expect((await call('read_artifact', { id: docId })).value.text).toBe(
      '# Spec v2\n\nFinal body.\n',
    )

    const renamed = await call('update_artifact', {
      id: docId,
      title: 'Workflow Spec Final',
      html: '',
      files: [],
      edits: [],
      capabilities: [],
      canvas: [],
      note: '',
    })
    expect(renamed.error).toBeNull()
    expect((await call('read_artifact', { id: docId })).value.title).toBe('Workflow Spec Final')

    // Empty files array without a template is still rejected; with a template it uses starters.
    const emptyFilesNoTemplate = await call('create_artifact_from_type', {
      type: 'document',
      template: '',
      title: 'Missing files',
      files: [],
    })
    expect(emptyFilesNoTemplate.error?.code).toBe('invalid')

    const starter = Buffer.from('# Weekly\n')
    const weekly: PluginTemplate = {
      id: 'acme:weekly',
      pluginId: 'p000000000001',
      plugin: 'Acme',
      title: 'Weekly report',
      summary: 'A weekly status report',
      type: 'document',
      guidance: 'Summarize this week.',
      files: [{ path: 'document.md', size: starter.length }],
      folder: null,
    }
    const withTemplates = new ArtifactTools({
      store,
      sessionTitle: () => 'Session',
      runningTurn: () => null,
      templates: {
        list: async () => [weekly],
        starters: async () => [{ path: 'document.md', data: starter }],
      },
    })
    const fromTemplateEmptyFiles = await withTemplates.call(caller, 'create_artifact_from_type', {
      type: 'document',
      template: 'acme:weekly',
      title: 'Week 2',
      files: [],
      note: '',
    })
    expect(fromTemplateEmptyFiles.isError).toBeUndefined()

    // Strict-schema empty defaults on create_artifact and explicit conflict rejections.
    const htmlWithEmptyFiles = await call('create_artifact', {
      title: 'HTML page',
      html: '<p>Hello</p>',
      files: [],
      note: '',
    })
    expect(htmlWithEmptyFiles.error).toBeNull()

    const filesWithBlankHtml = await call('create_artifact', {
      title: 'Files page',
      html: '',
      files: [{ path: 'index.html', content: '<p>From files</p>', source: '' }],
      note: '',
    })
    expect(filesWithBlankHtml.error).toBeNull()
    expect(
      (await call('read_artifact', { id: filesWithBlankHtml.value.id as string })).value.text,
    ).toBe('<p>From files</p>')

    const canvasWithBlankHtml = await call('create_artifact', {
      title: 'Canvas page',
      html: '',
      files: [
        {
          path: 'canvas.json',
          content: JSON.stringify({
            format: 1,
            canvases: [{ id: 'c1', name: 'Home' }],
            pages: [
              {
                id: 'p1',
                canvas: 'c1',
                name: 'P1',
                file: 'p1.html',
                x: 0,
                y: 0,
                width: 390,
                height: 844,
                locked: false,
              },
            ],
            notes: [],
          }),
          source: '',
        },
        { path: 'p1.html', content: '<p>One</p>', source: '' },
      ],
    })
    expect(canvasWithBlankHtml.error).toBeNull()
    const canvasFiles = (await store.get(canvasWithBlankHtml.value.id as string)).files.map(
      (file) => file.path,
    )
    expect(canvasFiles).not.toContain('index.html')

    // Genuine conflicts and empty-only calls are still rejected.
    expect(
      (await call('create_artifact', { title: 'Empty files only', files: [] })).error?.code,
    ).toBe('invalid')
    expect(
      (
        await call('create_artifact', {
          title: 'HTML conflict',
          html: '<p>A</p>',
          files: [{ path: 'index.html', content: '<p>B</p>' }],
        })
      ).error?.code,
    ).toBe('invalid')
    expect((await call('update_artifact', { id: docId, title: '' })).error?.code).toBe('invalid')
    expect(
      (await call('update_artifact', { id: docId, base_version: 3, files: [] })).error?.code,
    ).toBe('invalid')
    expect(
      (await call('update_artifact', { id: docId, base_version: 3, edits: [] })).error?.code,
    ).toBe('invalid')
    expect(
      (
        await call('update_artifact', {
          id: docId,
          title: 'Conflict rename',
          files: [{ path: 'document.md', content: '# X' }],
        })
      ).error?.code,
    ).toBe('invalid')
  })
})

describe('canvas serialized size limits via artifact tools (#7470)', () => {
  const penPoints = Array.from({ length: 9000 }, (_, j) => (j % 3 === 2 ? 0.5 : j))

  function oversizedCanvasDoc(strokeCount: number): CanvasDoc {
    return {
      format: 1,
      canvases: [{ id: 'canvas-1', name: 'Page 1' }],
      pages: [],
      notes: Array.from({ length: strokeCount }, (_, i) => ({
        id: `n${i}`,
        canvas: 'canvas-1',
        color: 'ink',
        locked: false,
        by: null,
        kind: 'pen',
        points: penPoints,
        width: 4,
        marker: false,
      })),
    }
  }

  it('refuses create_artifact when compact canvas.json expands past the read limit on storage', async () => {
    const compact = JSON.stringify(oversizedCanvasDoc(43))
    expect(compact.length).toBeLessThan(CANVAS_LIMITS.chars)

    const created = await call('create_artifact', {
      title: 'Compact Oversized Canvas',
      files: [{ path: CANVAS_FILE, content: compact }],
    })
    expect(created.error?.code).toBe('too_large')
    expect(await store.list({ project: work })).toEqual([])
  })

  it('refuses update_artifact canvas ops that overflow the read limit and keeps head readable', async () => {
    const created = await call('create_artifact', {
      title: 'Near Limit Canvas',
      files: [{ path: CANVAS_FILE, content: JSON.stringify(oversizedCanvasDoc(42)) }],
    })
    expect(created.error).toBeNull()
    const id = created.value.id as string

    const updated = await call('update_artifact', {
      id,
      base_version: 1,
      canvas: [
        {
          op: 'add',
          object: {
            type: 'note',
            kind: 'pen',
            canvas: 'canvas-1',
            id: 'n42',
            points: penPoints,
            color: 'ink',
          },
        },
      ],
    })
    expect(updated.error?.code).toBe('too_large')

    const found = await store.get(id)
    expect(found.artifact.head).toBe(1)
    const state = await store.canvases.state(id)
    expect(state.version).toBe(1)
    expect(state.doc?.notes).toHaveLength(42)
  })

  it('allows update_artifact to repair a pre-existing oversized canvas.json by replacing the file', async () => {
    const created = await call('create_artifact', {
      title: 'Legacy Oversized Canvas',
      files: [{ path: CANVAS_FILE, content: JSON.stringify(parseCanvasDoc('{}')) }],
    })
    expect(created.error).toBeNull()
    const id = created.value.id as string

    const rawOversized = Buffer.from(JSON.stringify(oversizedCanvasDoc(43), null, 2) + '\n', 'utf8')
    await threads.artifact('write', {
      id,
      baseVersion: 1,
      changes: [{ path: CANVAS_FILE, data: rawOversized }],
      pages: 0,
      author: null,
      note: null,
      project: null,
      accountId: null,
      at: Date.now(),
    } as never)

    const repaired = await call('update_artifact', {
      id,
      base_version: 2,
      files: [{ path: CANVAS_FILE, content: JSON.stringify(parseCanvasDoc('{}')) }],
    })
    expect(repaired.error).toBeNull()
    expect(repaired.value.version).toBe(3)
    const state = await store.canvases.state(id)
    expect(state.version).toBe(3)
    expect(state.doc?.notes).toEqual([])
  })
})
