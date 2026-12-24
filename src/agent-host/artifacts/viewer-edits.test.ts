import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CANVAS_FILE } from '@shared/canvas-doc'
import { contentNamespace } from '@shared/artifact-runtime/content'
import type { CapabilityTransport } from '@shared/artifact-runtime/capabilities'
import type { ArtifactTypeName } from '@shared/artifact-types'
import { startThreadService } from '../threads/service'
import { ThreadStoreError, type ThreadStore } from '../threads/store'
import { ArtifactStore } from './store'
import { ArtifactTools } from './tools'
import { ArtifactTypes } from './types/registry'
import { contentCapability } from './types/capability'
import { writeContent } from './types/writes'
import type { CapabilityContext } from './runtime/dispatcher'
import { saveFirst } from './viewer-edits'

const closers: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of closers.splice(0)) await close()
})

function threadsAt(folder: string): { store: ThreadStore; close(): Promise<unknown> } {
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

type Saves = () => Promise<unknown>

/** An artifact service, and windows that hold edits until they are asked to save them. */
async function fixture(waitMs = 2_000) {
  const folder = await mkdtemp(path.join(tmpdir(), 'kettu-viewer-edits-'))
  const threads = threadsAt(folder)
  const windows = new Map<string, Saves | null>()
  const clock = { now: 1_000 }
  const asked: string[] = []
  const store = new ArtifactStore({
    threads: threads.store,
    contentDir: path.join(folder, 'content'),
    log: () => {},
    changed: () => {},
    version: () => {},
    activity: () => {},
    editsWaitMs: waitMs,
    now: () => clock.now,
    saveEdits: (portId, { id, client, ask }) => {
      asked.push(client)
      const save = windows.get(client)
      if (!save) return
      void save().then(
        () => store.edits.report(id, portId, client, 'saved', ask),
        () => store.edits.report(id, portId, client, 'pending', ask),
      )
    },
  })
  closers.push(async () => {
    store.canvases.dropAll()
    store.stop()
    await threads.close()
    await rm(folder, { recursive: true, force: true })
  })
  const tools = new ArtifactTools({ store, sessionTitle: () => 'Session', runningTurn: () => null })
  const caller = { sessionId: 's1', project: folder }
  const call = async (name: string, input: Record<string, unknown>) => {
    const made = await tools.call(caller, name, input)
    return {
      ...(made.structuredContent as Record<string, unknown>),
      said: made.content[0],
    } as unknown as {
      id: string
      version: number
      text: string
      unsaved_edits?: boolean
      code?: string
      said: { text: string }
    }
  }
  const typed = async (type: ArtifactTypeName, file: string, content: string) =>
    (
      await call('create_artifact_from_type', {
        type,
        title: 'Made',
        files: [{ path: file, content }],
      })
    ).id
  /** A window holding an edit, which `save` writes; null for one that never answers. */
  const holds = (id: string, client: string, save: Saves | null, port = `port-${client}`) => {
    windows.set(client, save)
    store.edits.report(id, port, client, 'pending')
  }
  const textAt = async (id: string, version: number, file: string) => {
    const found = await store.get(id, { version })
    return (
      await store.bytes(
        found,
        found.files.find((f) => f.path === file)!,
      )
    ).toString('utf8')
  }
  const types = new ArtifactTypes()
  const write = (id: string, baseVersion: number, text: string, client?: string) =>
    writeContent(store, types, { id, baseVersion, text, client })
  return { store, clock, asked, call, typed, holds, textAt, write }
}

const deck = (title: string) => JSON.stringify({ slides: [{ layout: 'title', title, notes: '' }] })
const book = (value: number) => JSON.stringify({ sheets: [{ name: 'Q4', cells: { A1: value } }] })
const PAGE = '<!doctype html><html><head></head><body><h1>Before</h1></body></html>'
const PARAMS =
  '<script type="application/json" data-kettu-params>{"size":{"type":"number","value":1,"min":0,"max":9}}</script>'

describe('an export right after an edit in an open viewer', () => {
  it.each([
    ['document', 'document.md', '# Before\n', '# After\n'],
    ['slides', 'slides.json', deck('Before'), deck('After')],
    ['sheet', 'workbook.json', book(1), book(2)],
  ] as const)('takes the %s with the edit', async (type, file, before, after) => {
    const { store, typed, holds, textAt, write } = await fixture()
    const id = await typed(type, file, before)
    holds(id, 'window', () => write(id, 1, after))
    expect(await saveFirst(store, id)).toEqual({ version: 2, unsaved: null })
    expect(await textAt(id, 2, file)).toBe(after)
  })

  it('takes the web page with the element changed in the edit panel', async () => {
    const { store, call, holds, textAt } = await fixture()
    const { id } = await call('create_artifact', { title: 'Page', html: PAGE })
    holds(id, 'window', () =>
      store.editElement({
        id,
        baseVersion: 1,
        path: 'index.html',
        offset: PAGE.indexOf('<h1>'),
        change: { style: null, text: 'After' },
      }),
    )
    expect(await saveFirst(store, id)).toEqual({ version: 2, unsaved: null })
    expect(await textAt(id, 2, 'index.html')).toContain('<h1>After</h1>')
  })

  it('takes the canvas with the settings changed in a frame', async () => {
    const { store, call, holds, textAt } = await fixture()
    const { id } = await call('create_artifact', {
      title: 'Canvas',
      files: [
        {
          path: CANVAS_FILE,
          content: JSON.stringify({
            format: 1,
            canvases: [{ id: 'c1', name: 'Canvas' }],
            pages: [
              {
                id: 'p1',
                canvas: 'c1',
                name: 'One',
                file: 'one.html',
                x: 0,
                y: 0,
                width: 400,
                height: 300,
              },
            ],
            notes: [],
          }),
        },
        { path: 'one.html', content: PAGE.replace('</head>', `${PARAMS}</head>`) },
      ],
    })
    holds(id, 'window', () =>
      store.setParams({ id, baseVersion: 1, path: 'one.html', values: { size: 7 } }),
    )
    expect(await saveFirst(store, id)).toEqual({ version: 2, unsaved: null })
    expect(await textAt(id, 2, 'one.html')).toContain('7')
  })

  it('waits for every window and device holding edits, asked over a shared connection too', async () => {
    const { store, typed, holds, textAt, write } = await fixture()
    const id = await typed('document', 'document.md', 'Start\n')
    holds(id, 'one', () => write(id, 1, 'One\n'), 'shared')
    holds(
      id,
      'two',
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 60))
        await write(id, 2, 'Two\n')
      },
      'shared',
    )
    // Two exports at once.
    const both = await Promise.all([saveFirst(store, id), saveFirst(store, id)])
    expect(both.map((one) => one.unsaved)).not.toContain('no_answer')
    expect(await textAt(id, 3, 'document.md')).toBe('Two\n')
  })

  it('makes no version when nobody holds edits, and asks nobody', async () => {
    const { store, asked, typed, holds } = await fixture()
    const id = await typed('document', 'document.md', 'Start\n')
    expect(await saveFirst(store, id)).toEqual({ version: 1, unsaved: null })
    holds(id, 'window', null)
    store.edits.report(id, 'port-window', 'window', 'saved')
    expect(await saveFirst(store, id)).toEqual({ version: 1, unsaved: null })
    expect(asked).toEqual([])
  })

  it('stops when the save fails, as when a newer version came first, until it goes through', async () => {
    const { store, typed, holds, write } = await fixture()
    const id = await typed('document', 'document.md', 'Start\n')
    await write(id, 1, 'Elsewhere\n')
    holds(id, 'window', () => write(id, 1, 'Mine\n'))
    expect(await saveFirst(store, id)).toEqual({ version: 2, unsaved: 'failed' })
    expect(await saveFirst(store, id)).toEqual({ version: 2, unsaved: 'failed' })
    holds(id, 'window', () => write(id, 2, 'Mine\n'))
    expect(await saveFirst(store, id)).toEqual({ version: 3, unsaved: null })
  })

  it('stops when a viewer never answers, each time, until it has been silent for long', async () => {
    const { store, clock, typed, holds } = await fixture(20)
    const id = await typed('sheet', 'workbook.json', book(1))
    holds(id, 'stuck', null)
    expect(await saveFirst(store, id)).toEqual({ version: 1, unsaved: 'no_answer' })
    expect(await saveFirst(store, id)).toEqual({ version: 1, unsaved: 'no_answer' })
    clock.now += 60_000
    expect(await saveFirst(store, id)).toEqual({ version: 1, unsaved: null })
  })

  it('takes what a closing viewer saves as it goes, and says once when that did not arrive', async () => {
    const { store, typed, holds, write } = await fixture(200)
    const id = await typed('document', 'document.md', 'Start\n')
    holds(id, 'window', null)
    const asked = saveFirst(store, id)
    store.portClosed('port-window')
    await write(id, 1, 'As it closed\n', 'window')
    expect(await asked).toEqual({ version: 2, unsaved: null })

    holds(id, 'window', null)
    store.edits.report(id, 'port-window', 'window', 'left')
    expect(await saveFirst(store, id)).toEqual({ version: 2, unsaved: 'no_answer' })
    expect(await saveFirst(store, id)).toEqual({ version: 2, unsaved: null })
  })
})

describe('a window that went away with edits', () => {
  it("counts only its own save, not another window's or a version restored", async () => {
    const { store, call, typed, holds, write } = await fixture(20)
    const id = await typed('document', 'document.md', 'Start\n')
    for (const client of ['gone', 'also-gone', 'open']) holds(id, client, null)
    store.edits.report(id, 'port-gone', 'gone', 'left')
    store.edits.report(id, 'port-also-gone', 'also-gone', 'left')

    await write(id, 1, 'Of the open one\n', 'open')
    store.edits.report(id, 'port-open', 'open', 'saved')
    await write(id, 2, 'Of one not named\n')
    await store.restore({ id, version: 1, baseVersion: 3, author: null })
    await write(id, 4, 'Of one of the two\n', 'also-gone')
    expect(await saveFirst(store, id)).toEqual({ version: 5, unsaved: 'no_answer' })

    holds(id, 'gone', null)
    store.edits.report(id, 'port-gone', 'gone', 'left')
    await write(id, 5, 'Its own\n', 'gone')
    expect(await saveFirst(store, id)).toEqual({ version: 6, unsaved: null })

    const { id: page } = await call('create_artifact', { title: 'Page', html: PAGE })
    holds(page, 'gone', null)
    store.edits.report(page, 'port-gone', 'gone', 'left')
    const change = { style: null, text: 'After' }
    const edit = { id: page, path: 'index.html', offset: PAGE.indexOf('<h1>'), change }
    await store.editElement({ ...edit, baseVersion: 1, client: 'open' })
    expect(store.edits.has(page)).toBe(true)
    await store.editElement({ ...edit, baseVersion: 2, client: 'gone' })
    expect(store.edits.has(page)).toBe(false)
  })

  it('is named by the viewer that writes, where the host takes the name', async () => {
    const { store, typed, holds } = await fixture()
    const id = await typed('document', 'document.md', 'Start\n')
    holds(id, 'gone', null)
    store.edits.report(id, 'port-gone', 'gone', 'left')
    const handler = contentCapability({ store, types: new ArtifactTypes() })
    const ctx = { artifactId: id, version: 1 } as CapabilityContext
    const calls: string[] = []
    const viewer = (ops: readonly string[]) =>
      contentNamespace(ops, {
        call: (_: string, op: string, args: unknown) => {
          calls.push(op)
          return handler.call(ctx, op, args)
        },
      } as unknown as CapabilityTransport)!
    // A host from before it takes the write as ever.
    await viewer(['read', 'write']).write(1, 'One\n', undefined, 'gone')
    expect(store.edits.has(id)).toBe(true)
    await expect(
      handler.call(ctx, 'writeAs', { baseVersion: 2, text: 'x', client: 'a b' }),
    ).rejects.toMatchObject({ code: 'invalid' })
    await viewer(handler.ops).write(2, 'Two\n', undefined, 'gone')
    expect(store.edits.has(id)).toBe(false)
    expect(calls).toEqual(['write', 'writeAs'])
  })
})

describe('an agent reading an artifact a viewer holds edits of', () => {
  it('gets the stored version, told that newer edits are not saved yet', async () => {
    const { store, asked, call, typed, holds, write } = await fixture()
    const id = await typed('document', 'document.md', 'Start\n')
    expect(await call('read_artifact', { id })).not.toHaveProperty('unsaved_edits')

    holds(id, 'window', () => write(id, 1, 'After\n'))
    const read = await call('read_artifact', { id })
    expect(read).toMatchObject({ version: 1, text: 'Start\n', unsaved_edits: true })
    expect(read.said.text).toContain('not saved yet')
    expect(asked).toEqual([])

    await saveFirst(store, id)
    const after = await call('read_artifact', { id })
    expect(after).toMatchObject({ version: 2, text: 'After\n' })
    expect(after).not.toHaveProperty('unsaved_edits')
    expect(await call('read_artifact', { id, version: 1 })).not.toHaveProperty('unsaved_edits')
  })
})
