import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CONTENT_MISSING } from '@shared/artifacts'
import {
  applyCanvasOps,
  CANVAS_FILE,
  parseCanvasDoc,
  stringifyCanvasDoc,
  type CanvasDoc,
} from '@shared/canvas-doc'
import { FilesService } from '../files'
import type { Exec } from '../git/exec'
import { startThreadService } from '../threads/service'
import { ThreadStoreError, type ThreadStore } from '../threads/store'
import { ArtifactProjectFiles } from './project-files'
import { ArtifactStore, type FoundVersion } from './store'
import { exportVersion } from './types/export'

const dirs: string[] = []
const closers: (() => Promise<void>)[] = []

const noGit: Exec = async () => ({
  code: null,
  stdout: '',
  stderr: '',
  failure: 'not-found',
  message: 'git is not installed',
})

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function threadsAt(folder: string): { store: ThreadStore; close: () => Promise<void> } {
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
  const ask =
    (op: 'artifact' | 'runtime') =>
    (name: string, params: unknown): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const id = ++next
        pending.set(id, { resolve, reject })
        handle({ id, op, call: { name, params } as never })
      })
  const close = (): Promise<void> =>
    new Promise((resolve, reject) => {
      const id = ++next
      pending.set(id, { resolve: () => resolve(), reject })
      handle({ id, op: 'close' })
    })
  return {
    store: {
      artifact: ask('artifact'),
      runtime: ask('runtime'),
    } as unknown as ThreadStore,
    close,
  }
}

afterEach(async () => {
  await Promise.allSettled(closers.splice(0).map((fn) => fn()))
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('reading a version whose stored file is gone', () => {
  // Reading again cannot bring the file back, so the error says so instead of failing as any read.
  it('fails as content missing', async () => {
    const contentDir = await mkdtemp(path.join(tmpdir(), 'kettu-content-'))
    dirs.push(contentDir)
    const store = new ArtifactStore({
      threads: null,
      contentDir,
      log: () => {},
      changed: () => {},
      version: () => {},
      activity: () => {},
    })
    const file = { path: 'index.html', hash: 'a'.repeat(64), size: 10 }
    const found = {
      artifact: { id: 'art_1' },
      version: { version: 2 },
      files: [file],
      type: null,
    } as unknown as FoundVersion
    await expect(store.bytes(found, file)).rejects.toMatchObject({
      code: 'internal',
      data: { reason: CONTENT_MISSING },
    })
  })
})

describe('monotonic version notifications across concurrent writes', () => {
  it('does not notify or roll back a synced document when an earlier write finishes comparison late', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-store-monotonic-'))
    dirs.push(folder)
    const project = path.join(folder, 'project')
    await mkdir(project)
    const threads = threadsAt(folder)
    const comparing = gate()
    const resume = gate()
    const commits: number[] = []
    const notified: number[] = []
    const syncs: Promise<void>[] = []

    const wrappedThreads: ThreadStore = {
      ...threads.store,
      artifact: async (name, params) => {
        const result = await threads.store.artifact(name, params as never)
        if (name === 'write') commits.push((result as { version: number }).version)
        if (name === 'get' && (params as { version?: number | null }).version === 2) {
          comparing.resolve()
          await resume.promise
        }
        return result
      },
    } as ThreadStore

    const files = new FilesService({
      exec: noGit,
      platform: process.platform === 'win32' ? 'win32' : 'darwin',
      media: async () => null,
      describeMedia: async () => null,
      trash: async () => {},
    })

    const refs: { projectFiles?: ArtifactProjectFiles } = {}
    const store = new ArtifactStore({
      threads: wrappedThreads,
      contentDir: path.join(folder, 'content'),
      log: () => {},
      changed: () => {},
      version: () => {},
      activity: () => {},
      versioned: (id, version) => {
        notified.push(version)
        if (refs.projectFiles) syncs.push(refs.projectFiles.versioned(id, version))
      },
    })
    const projectFiles = new ArtifactProjectFiles({
      userDataPath: folder,
      log: () => {},
      read: (id, version) => store.get(id, version === undefined ? {} : { version }),
      markdown: (found) => exportVersion(store, found, 'md'),
      office: async () => new Uint8Array(),
      write: (root, relative, bytes, replace, expectedStamp) =>
        files.save(root, relative, bytes, replace, expectedStamp),
      stamp: (root, relative) => files.fileStamp(root, relative),
      scratch: () => false,
      changed: () => {},
    })
    refs.projectFiles = projectFiles
    closers.push(async () => {
      await projectFiles.flush()
      store.canvases.dropAll()
      store.stop()
      await threads.close()
    })

    const { id } = await store.create({
      project,
      sessionId: 'agent',
      title: 'Plan',
      files: [
        { path: 'document.md', data: Buffer.from('# Initial Markdown\n') },
        { path: 'images/chart.png', data: Buffer.from('png-v1') },
      ],
      pages: 1,
      note: null,
      type: { name: 'document', format: 1 },
    })
    await projectFiles.save({ id, version: 1, file: 'docs/plan.md', sync: true, replace: false })

    // Agent changes only the image (v2), pausing inside post-write comparison.
    const agentWrite = store.write({
      id,
      baseVersion: 1,
      changes: [{ path: 'images/chart.png', data: Buffer.from('png-v2') }],
      pages: 1,
      author: 'agent',
      note: null,
      type: { name: 'document', format: 1 },
      editor: { session: 'agent', current: () => true },
    })
    await comparing.promise

    // User changes only document.md from v1 (disjoint rebase commits as v3 and notifies first).
    const userWrite = await store.write({
      id,
      baseVersion: 1,
      changes: [{ path: 'document.md', data: Buffer.from('# User new Markdown\n') }],
      pages: 1,
      author: null,
      note: null,
      type: { name: 'document', format: 1 },
    })
    expect(userWrite.version).toBe(3)
    await Promise.all(syncs)
    expect(await readFile(path.join(project, 'docs/plan.md'), 'utf8')).toBe('# User new Markdown\n')

    // Let v2 finish its post-write comparison; synced disk file must stay on v3.
    resume.resolve()
    await agentWrite
    await Promise.all(syncs)
    await projectFiles.flush()

    expect(commits).toEqual([2, 3])
    expect(notified).toEqual([3])
    expect(await readFile(path.join(project, 'docs/plan.md'), 'utf8')).toBe('# User new Markdown\n')
    expect(await readFile(path.join(project, 'docs/images/plan/chart.png'), 'utf8')).toBe('png-v2')
    store.stopUsing('agent')
  })
})

describe('flushing pending canvas edits before soft delete', () => {
  async function canvasFixture(label: string, options: { failWrite?: () => boolean } = {}) {
    const folder = await mkdtemp(path.join(tmpdir(), `kettu-canvas-delete-${label}-`))
    dirs.push(folder)
    const threads = threadsAt(folder)
    const logs: [string, string][] = []
    const wrappedThreads: ThreadStore = {
      ...threads.store,
      artifact: async (name, params) => {
        if (name === 'write' && options.failWrite?.()) {
          throw new Error('simulated disk error')
        }
        return threads.store.artifact(name, params as never)
      },
    } as ThreadStore
    const store = new ArtifactStore({
      threads: wrappedThreads,
      contentDir: path.join(folder, 'content'),
      log: (level, message) => logs.push([level, message]),
      changed: () => {},
      version: () => {},
      activity: () => {},
      canvas: () => {},
    })
    closers.push(async () => {
      store.canvases.dropAll()
      store.stop()
      await threads.close()
    })
    const initial: CanvasDoc = {
      format: 1,
      canvases: [{ id: 'c1', name: 'Canvas' }],
      pages: [],
      notes: [],
    }
    const { id } = await store.create({
      project: folder,
      sessionId: 'agent',
      title: 'Canvas',
      files: [{ path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(initial)) }],
      pages: 0,
      note: null,
    })
    const readStored = async () => {
      const found = await store.get(id)
      const file = found.files.find((f) => f.path === CANVAS_FILE)!
      return {
        version: found.version.version,
        deletedAt: found.artifact.deletedAt,
        doc: parseCanvasDoc((await store.bytes(found, file)).toString('utf8')),
      }
    }
    return { folder, id, store, logs, readStored }
  }

  it('saves pending canvas edits before soft delete so close and undo preserve them', async () => {
    const { id, store, logs, readStored } = await canvasFixture('undo')
    await store.watch(id, 'viewer')
    const applied = await store.canvases.apply(
      id,
      [
        {
          op: 'add',
          object: {
            type: 'note',
            id: 'n1',
            canvas: 'c1',
            kind: 'text',
            color: 'ink',
            locked: false,
            by: null,
            x: 10,
            y: 20,
            text: 'Acknowledged pending drawing',
            size: 16,
          },
        },
      ],
      'client',
      1,
    )
    expect(applied.seq).toBe(2)

    await store.delete(id)
    store.unwatch(id, 'viewer')
    await store.canvases.flush(id)
    await store.undelete(id)

    const stored = await readStored()
    const live = await store.canvases.state(id)
    expect(stored.version).toBe(2)
    expect(stored.doc.notes).toHaveLength(1)
    expect(stored.doc.notes[0]).toMatchObject({
      kind: 'text',
      text: 'Acknowledged pending drawing',
    })
    expect(live.version).toBe(2)
    expect(live.doc?.notes).toHaveLength(1)
    expect(logs.some(([, message]) => message.includes('were not saved'))).toBe(false)
  })

  it('refuses canvas edits arriving after soft delete instead of acknowledging and losing them', async () => {
    const { id, store } = await canvasFixture('after-delete')
    await store.watch(id, 'viewer')
    await store.delete(id)
    await expect(
      store.canvases.apply(
        id,
        [
          {
            op: 'add',
            object: {
              type: 'note',
              id: 'n-late',
              canvas: 'c1',
              kind: 'text',
              color: 'ink',
              locked: false,
              by: null,
              x: 0,
              y: 0,
              text: 'Late edit',
              size: 16,
            },
          },
        ],
        'client',
        1,
      ),
    ).rejects.toMatchObject({ reason: 'deleted' })
  })

  it('preserves pending canvas state and does not tombstone if pre-delete flush fails', async () => {
    let fail = true
    const { id, store, readStored } = await canvasFixture('fail-flush', {
      failWrite: () => fail,
    })
    await store.watch(id, 'viewer')
    await store.canvases.apply(
      id,
      [
        {
          op: 'add',
          object: {
            type: 'note',
            id: 'n1',
            canvas: 'c1',
            kind: 'text',
            color: 'ink',
            locked: false,
            by: null,
            x: 1,
            y: 2,
            text: 'Keep me on write failure',
            size: 16,
          },
        },
      ],
      'client',
      1,
    )

    await expect(store.delete(id)).rejects.toThrow('simulated disk error')
    // Artifact was not soft-deleted, and closing the viewer must not discard unsaved edits.
    expect((await readStored()).deletedAt).toBeNull()
    store.unwatch(id, 'viewer')
    await store.canvases.flush(id)
    expect((await store.canvases.state(id)).doc?.notes).toHaveLength(1)

    // Once storage recovers, flushing or deleting saves the retained edits cleanly.
    fail = false
    await store.delete(id)
    await store.undelete(id)
    const stored = await readStored()
    expect(stored.version).toBe(2)
    expect(stored.doc.notes).toHaveLength(1)
    expect(stored.doc.notes[0]).toMatchObject({
      kind: 'text',
      text: 'Keep me on write failure',
    })
  })

  it('does not flush pending canvas edits on an unauthorized cross-project delete', async () => {
    const { id, store, readStored } = await canvasFixture('reach')
    await store.watch(id, 'viewer')
    await store.canvases.apply(
      id,
      [
        {
          op: 'add',
          object: {
            type: 'note',
            id: 'n1',
            canvas: 'c1',
            kind: 'text',
            color: 'ink',
            locked: false,
            by: null,
            x: 5,
            y: 5,
            text: 'Pending',
            size: 16,
          },
        },
      ],
      'client',
      1,
    )

    await expect(store.delete(id, { project: '/nonexistent-other-project' })).rejects.toMatchObject(
      { reason: 'not_found' },
    )
    const stored = await readStored()
    expect(stored.version).toBe(1)
    expect(stored.deletedAt).toBeNull()
    expect((await store.canvases.state(id)).doc?.notes).toHaveLength(1)
  })
})

describe('live canvas conflict retries, failure backoff, and account switch isolation', () => {
  async function waitUntil(check: () => Promise<boolean>, timeoutMs = 1500): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await check()) return true
      await new Promise((resolve) => setTimeout(resolve, 15))
    }
    return check()
  }

  function textNoteOp(id: string, text: string) {
    return {
      op: 'add' as const,
      object: {
        type: 'note' as const,
        id,
        canvas: 'c1',
        kind: 'text' as const,
        color: 'ink' as const,
        locked: false,
        by: null,
        x: 10,
        y: 20,
        text,
        size: 16,
      },
    }
  }

  it('reloads, merges, and retries when store.write hits a concurrent version conflict', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-canvas-conflict-'))
    dirs.push(folder)
    const threads = threadsAt(folder)
    let injectedConflict = false
    const sentEvents: unknown[] = []

    const initial: CanvasDoc = {
      format: 1,
      canvases: [{ id: 'c1', name: 'Canvas' }],
      pages: [],
      notes: [],
    }
    const concurrentDoc = applyCanvasOps(initial, [textNoteOp('n-agent', 'Agent note')])

    const wrappedThreads: ThreadStore = {
      ...threads.store,
      artifact: async (name, params) => {
        if (
          name === 'write' &&
          !injectedConflict &&
          (params as { author: string | null }).author === null
        ) {
          injectedConflict = true
          // Simulate an agent committing version 2 right before the live canvas write lands.
          await threads.store.artifact('write', {
            id: (params as { id: string }).id,
            baseVersion: 1,
            changes: [{ path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(concurrentDoc)) }],
            pages: 0,
            author: 'agent',
            note: null,
            project: null,
            accountId: null,
            at: Date.now(),
          } as never)
        }
        return threads.store.artifact(name, params as never)
      },
    } as ThreadStore

    const store = new ArtifactStore({
      threads: wrappedThreads,
      contentDir: path.join(folder, 'content'),
      log: () => {},
      changed: () => {},
      version: () => {},
      activity: () => {},
      canvas: (_ports, event) => sentEvents.push(event),
    })
    closers.push(async () => {
      store.canvases.dropAll()
      store.stop()
      await threads.close()
    })

    const { id } = await store.create({
      project: folder,
      sessionId: 'agent',
      title: 'Canvas',
      files: [{ path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(initial)) }],
      pages: 0,
      note: null,
    })

    await store.watch(id, 'viewer')
    await store.canvases.apply(id, [textNoteOp('n-user', 'User note')], 'client', 1)
    await store.canvases.flush(id)

    const found = await store.get(id)
    const file = found.files.find((f) => f.path === CANVAS_FILE)!
    const saved = parseCanvasDoc((await store.bytes(found, file)).toString('utf8'))
    expect(found.version.version).toBe(3)
    expect(saved.notes.map((n) => n.id).sort()).toEqual(['n-agent', 'n-user'])
    expect(
      sentEvents.some(
        (event) =>
          typeof event === 'object' &&
          event !== null &&
          'version' in event &&
          (event as { version: number }).version === 3,
      ),
    ).toBe(true)
  })

  it('reschedules retry with backoff after transient save failure and drops after saving on close', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-canvas-retry-'))
    dirs.push(folder)
    const threads = threadsAt(folder)
    let failWrites = true
    const wrappedThreads: ThreadStore = {
      ...threads.store,
      artifact: async (name, params) => {
        if (name === 'write' && failWrites) throw new Error('temporary db lock')
        return threads.store.artifact(name, params as never)
      },
    } as ThreadStore
    const store = new ArtifactStore({
      threads: wrappedThreads,
      contentDir: path.join(folder, 'content'),
      log: () => {},
      changed: () => {},
      version: () => {},
      activity: () => {},
      canvas: () => {},
      canvasRetryMs: 25,
    })
    closers.push(async () => {
      store.canvases.dropAll()
      store.stop()
      await threads.close()
    })
    const initial: CanvasDoc = {
      format: 1,
      canvases: [{ id: 'c1', name: 'Canvas' }],
      pages: [],
      notes: [],
    }
    const { id } = await store.create({
      project: folder,
      sessionId: 'agent',
      title: 'Canvas',
      files: [{ path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(initial)) }],
      pages: 0,
      note: null,
    })

    await store.watch(id, 'viewer')
    await store.canvases.apply(id, [textNoteOp('n1', 'Retry me')], 'client', 1)
    // Last viewer closes while writes are transiently failing: edits must stay scheduled for retry.
    store.canvases.closed(id)
    await store.canvases.flush(id)

    const liveMap = (store.canvases as unknown as { live: Map<string, { timer: unknown }> }).live
    expect(liveMap.has(id)).toBe(true)
    expect(liveMap.get(id)?.timer).not.toBeNull()

    // Once storage recovers, the scheduled retry saves the version and drops the closed entry.
    failWrites = false
    const saved = await waitUntil(async () => {
      const current = await store.get(id)
      return current.version.version === 2 && !liveMap.has(id)
    })
    expect(saved).toBe(true)
    const found = await store.get(id)
    const file = found.files.find((f) => f.path === CANVAS_FILE)!
    const doc = parseCanvasDoc((await store.bytes(found, file)).toString('utf8'))
    expect(doc.notes).toHaveLength(1)
    expect(doc.notes[0]).toMatchObject({ id: 'n1', text: 'Retry me' })
  })

  it('drops live canvas immediately when save hits terminal not_found error', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-canvas-terminal-'))
    dirs.push(folder)
    const threads = threadsAt(folder)
    const store = new ArtifactStore({
      threads: threads.store,
      contentDir: path.join(folder, 'content'),
      log: () => {},
      changed: () => {},
      version: () => {},
      activity: () => {},
      canvas: () => {},
      canvasRetryMs: 20,
    })
    closers.push(async () => {
      store.canvases.dropAll()
      store.stop()
      await threads.close()
    })
    const initial: CanvasDoc = {
      format: 1,
      canvases: [{ id: 'c1', name: 'Canvas' }],
      pages: [],
      notes: [],
    }
    const { id } = await store.create({
      project: folder,
      sessionId: 'agent',
      title: 'Canvas',
      files: [{ path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(initial)) }],
      pages: 0,
      note: null,
    })

    await store.canvases.apply(id, [textNoteOp('n1', 'Ephemeral')], 'client', 1)
    // Delete the artifact directly in the underlying thread store so flush sees not_found.
    await threads.store.artifact('delete', { id, at: Date.now(), project: null, accountId: null })
    await threads.store.artifact('erase', { id, accountId: null })
    await store.canvases.flush(id)

    const liveMap = (store.canvases as unknown as { live: Map<string, unknown> }).live
    expect(liveMap.has(id)).toBe(false)
  })

  it('prevents in-flight apply() from repopulating live canvas after dropAll() and clears writer state on setAccount()', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-canvas-account-'))
    dirs.push(folder)
    const threads = threadsAt(folder)
    const getEntered = gate()
    const releaseGet = gate()
    let pauseNextGet = false
    const writingEvents: Array<{ id: string; writing: unknown }> = []

    const wrappedThreads: ThreadStore = {
      ...threads.store,
      artifact: async (name, params) => {
        if (name === 'get' && pauseNextGet) {
          pauseNextGet = false
          getEntered.resolve()
          await releaseGet.promise
        }
        return threads.store.artifact(name, params as never)
      },
    } as ThreadStore

    const store = new ArtifactStore({
      threads: wrappedThreads,
      contentDir: path.join(folder, 'content'),
      initialAccountId: 'acct-a',
      log: () => {},
      changed: () => {},
      version: () => {},
      activity: () => {},
      writing: (id, writing) => writingEvents.push({ id, writing }),
      canvas: () => {},
      canvasQuietMs: 25,
    })
    closers.push(async () => {
      store.canvases.dropAll()
      store.stop()
      await threads.close()
    })

    const initial: CanvasDoc = {
      format: 1,
      canvases: [{ id: 'c1', name: 'Canvas' }],
      pages: [],
      notes: [],
    }
    const { id } = await store.create({
      project: folder,
      sessionId: 'agent',
      title: 'Canvas',
      files: [{ path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(initial)) }],
      pages: 0,
      note: null,
    })

    // Populate users, soon timer, and writingSent before switching accounts.
    store.setWriting(id, { session: 'agent', current: () => true }, 'call-1', {
      call: 'call-1',
      live: true,
      place: { kind: 'frame', id: 'f1' },
      path: 'frame-1.html',
      name: 'Frame 1',
      text: 'hello',
      replacing: null,
    })
    expect(store.liveWriting(id, 'agent')).not.toBeNull()

    pauseNextGet = true
    const inFlightApply = store.canvases.apply(id, [textNoteOp('n1', 'Stale')], 'client', 1)
    await getEntered.promise

    store.setAccount('acct-b')
    releaseGet.resolve()
    await expect(inFlightApply).rejects.toMatchObject({ code: 'conflict' })

    const liveMap = (store.canvases as unknown as { live: Map<string, unknown> }).live
    const storeInternals = store as unknown as {
      users: Map<string, unknown>
      soon: Map<string, unknown>
      writingSent: Map<string, unknown>
    }
    expect(liveMap.size).toBe(0)
    expect(store.liveWriting(id, 'agent')).toBeNull()
    expect(storeInternals.users.size).toBe(0)
    expect(storeInternals.soon.size).toBe(0)
    expect(storeInternals.writingSent.size).toBe(0)

    // Wait past WRITING_EVERY_MS (80ms) to confirm cancelled `soon` timers do not fire late.
    const countAfterSwitch = writingEvents.length
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(writingEvents.length).toBe(countAfterSwitch)
  })
})
