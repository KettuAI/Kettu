import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { snapshotSentComments } from '@shared/artifact-comments'
import { paramsRange, parseParams } from '@shared/artifact-params'
import { createArtifactTweakCoordinator } from '@shared/artifact-tweak-saver'
import { CONTENT_MISSING } from '@shared/artifacts'
import {
  applyCanvasOps,
  CANVAS_FILE,
  CANVAS_LIMITS,
  parseCanvasDoc,
  parseCanvasOps,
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
      bytes: async () => new Uint8Array(),
      lost: async () => [],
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
  async function waitUntil(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<boolean> {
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

  it('flushes dirty live canvas edits on sign-out and preserves them on immediate re-login (#7471)', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-canvas-signout-'))
    dirs.push(folder)
    const threads = threadsAt(folder)
    const logs: [string, string][] = []
    const store = new ArtifactStore({
      threads: threads.store,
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

    store.setAccount('A')
    const empty = stringifyCanvasDoc(parseCanvasDoc('{}'))
    const { id } = await store.create({
      project: folder,
      sessionId: 'agent',
      title: 'Canvas',
      files: [{ path: CANVAS_FILE, data: Buffer.from(empty, 'utf8') }],
      pages: 0,
      note: null,
    })
    await store.watch(id, 'viewer')

    const op = {
      op: 'add',
      object: {
        type: 'note',
        kind: 'text',
        id: 'n1',
        x: 0,
        y: 0,
        text: 'hello',
        color: 'ink',
        canvas: 'canvas-1',
      },
    }
    const ack = await store.canvases.apply(id, parseCanvasOps([op]), 'v', 1)
    expect(ack.seq).toBe(2)
    const before = await store.canvases.state(id)
    expect(before.doc?.notes).toHaveLength(1)

    // Keep the viewer open within the default 30s autosave debounce window and switch accounts
    // synchronously back-to-back without awaiting.
    store.setAccount(null)
    store.setAccount('A')

    await store.watch(id, 'viewer')
    const reopened = await store.canvases.state(id)
    const versions = await store.versions(id)
    const stored = await store.get(id)
    const canvasFile = stored.files.find((f) => f.path === CANVAS_FILE)!
    const storedDoc = parseCanvasDoc((await store.bytes(stored, canvasFile)).toString('utf8'))

    expect(reopened.version).toBe(2)
    expect(reopened.doc?.notes).toHaveLength(1)
    expect(reopened.doc?.notes[0]).toMatchObject({ id: 'n1', kind: 'text', text: 'hello' })
    expect(versions.map((v) => v.version)).toEqual([2, 1])
    expect(stored.artifact.head).toBe(2)
    expect(storedDoc.notes).toHaveLength(1)
    expect(storedDoc.notes[0]).toMatchObject({ id: 'n1', text: 'hello' })
    expect(logs.some(([, message]) => message.includes('were not saved'))).toBe(false)
  })

  it('flushes dirty canvases strictly under outgoing account ownership across A -> B -> A switches', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-canvas-switch-aba-'))
    dirs.push(folder)
    const threads = threadsAt(folder)
    const writes: Array<{ id: string; accountId: string | null }> = []
    const versionEvents: Array<{ id: string; version: number; active: string | null }> = []
    let storeRef: ArtifactStore | null = null

    const wrappedThreads: ThreadStore = {
      ...threads.store,
      artifact: async (name, params) => {
        if (name === 'write') {
          const writeParams = params as { id: string; accountId?: string | null }
          writes.push({ id: writeParams.id, accountId: writeParams.accountId ?? null })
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
      version: (_ports, id, version) =>
        versionEvents.push({ id, version, active: storeRef?.account() ?? null }),
      activity: () => {},
      canvas: () => {},
    })
    storeRef = store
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
    const { id: idA } = await store.create({
      project: folder,
      sessionId: 'agent',
      title: 'Canvas A',
      files: [{ path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(initial)) }],
      pages: 0,
      note: null,
    })
    await store.watch(idA, 'viewer-a')
    await store.canvases.apply(idA, [textNoteOp('na1', 'Private A note')], 'client-a', 1)

    // Switch A -> B: A's dirty canvas must flush under acct-a and remain invisible to acct-b.
    store.setAccount('acct-b')
    expect((await store.list()).map((item) => item.id)).toEqual([])
    await expect(store.get(idA)).rejects.toMatchObject({ reason: 'not_found' })
    await expect(store.versions(idA)).rejects.toMatchObject({ reason: 'not_found' })
    await expect(store.canvases.state(idA)).rejects.toMatchObject({ reason: 'not_found' })
    await expect(store.watch(idA, 'viewer-b')).rejects.toMatchObject({ reason: 'not_found' })
    expect(writes).toEqual([{ id: idA, accountId: 'acct-a' }])
    expect(versionEvents.filter((event) => event.active === 'acct-b')).toEqual([])

    // Account B edits its own canvas.
    const { id: idB } = await store.create({
      project: folder,
      sessionId: 'agent',
      title: 'Canvas B',
      files: [{ path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(initial)) }],
      pages: 0,
      note: null,
    })
    await store.watch(idB, 'viewer-b')
    await store.canvases.apply(idB, [textNoteOp('nb1', 'Private B note')], 'client-b', 1)

    // Switch B -> A: A's note is persisted at version 2 and B's canvas flushes under acct-b only.
    store.setAccount('acct-a')
    const stateA = await store.canvases.state(idA)
    expect(stateA.version).toBe(2)
    expect(stateA.doc?.notes).toHaveLength(1)
    expect(stateA.doc?.notes[0]).toMatchObject({ id: 'na1', text: 'Private A note' })
    expect((await store.versions(idA)).map((v) => v.version)).toEqual([2, 1])
    await expect(store.get(idB)).rejects.toMatchObject({ reason: 'not_found' })
    expect(writes).toEqual([
      { id: idA, accountId: 'acct-a' },
      { id: idB, accountId: 'acct-b' },
    ])

    // Switch back to B: B's note is persisted at version 2.
    store.setAccount('acct-b')
    const stateB = await store.canvases.state(idB)
    expect(stateB.version).toBe(2)
    expect(stateB.doc?.notes).toHaveLength(1)
    expect(stateB.doc?.notes[0]).toMatchObject({ id: 'nb1', text: 'Private B note' })
  })

  it('rejects concurrent in-flight apply() and serializes new-account apply() behind outgoing flush', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-canvas-concurrent-switch-'))
    dirs.push(folder)
    const threads = threadsAt(folder)
    const getEntered = gate()
    const releaseGet = gate()
    let pauseNextGet = false
    let pauseWrites = false
    const writeGates: Array<{
      entered: ReturnType<typeof gate>
      release: ReturnType<typeof gate>
    }> = []
    let pausedWriteCount = 0

    const wrappedThreads: ThreadStore = {
      ...threads.store,
      artifact: async (name, params) => {
        if (name === 'get' && pauseNextGet) {
          pauseNextGet = false
          getEntered.resolve()
          await releaseGet.promise
        }
        if (name === 'write' && pauseWrites) {
          const slot = writeGates[pausedWriteCount++]
          if (slot) {
            slot.entered.resolve()
            await slot.release.promise
          }
        }
        return threads.store.artifact(name, params as never)
      },
    } as ThreadStore

    const store = new ArtifactStore({
      threads: wrappedThreads,
      contentDir: path.join(folder, 'content'),
      initialAccountId: null,
      log: () => {},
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
    // Create an unowned local canvas first (visible to both accounts), then an acct-a canvas.
    const { id: localId } = await store.create({
      project: folder,
      sessionId: 'agent',
      title: 'Local Canvas',
      files: [{ path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(initial)) }],
      pages: 0,
      note: null,
    })

    store.setAccount('acct-a')
    const { id: ownedId } = await store.create({
      project: folder,
      sessionId: 'agent',
      title: 'Owned Canvas',
      files: [{ path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(initial)) }],
      pages: 0,
      note: null,
    })

    await store.watch(ownedId, 'viewer')
    await store.watch(localId, 'viewer')
    await store.canvases.apply(ownedId, [textNoteOp('owned-a', 'Acked owned A')], 'client-a', 1)
    await store.canvases.apply(localId, [textNoteOp('local-a', 'Acked local A')], 'client-a', 2)

    // Start an unacknowledged apply() on the already-dirty owned canvas and pause its load.
    pauseNextGet = true
    const staleApply = store.canvases.apply(
      ownedId,
      [textNoteOp('stale-a', 'Should reject')],
      'client-a',
      3,
    )
    await getEntered.promise

    // Pause both outgoing flush writes so we can issue concurrent acct-b applies mid-transition.
    writeGates.push({ entered: gate(), release: gate() }, { entered: gate(), release: gate() })
    pauseWrites = true

    const switching = store.setAccount('acct-b')
    releaseGet.resolve()
    await expect(staleApply).rejects.toMatchObject({ code: 'conflict' })
    await Promise.all(writeGates.map((slot) => slot.entered.promise))

    // While acct-a's outgoing flush is still mid-write, acct-b attempts to edit both canvases.
    const leakedApply = store.canvases.apply(
      ownedId,
      [textNoteOp('bad-b', 'Must not leak')],
      'client-b',
      1,
    )
    const localApplyB = store.canvases.apply(
      localId,
      [textNoteOp('local-b', 'Valid local B')],
      'client-b',
      2,
    )

    // Release acct-a's outgoing writes and verify strict ordering & isolation.
    pauseWrites = false
    for (const slot of writeGates) slot.release.resolve()
    await switching

    await expect(leakedApply).rejects.toMatchObject({ reason: 'not_found' })
    await expect(localApplyB).resolves.toMatchObject({ seq: 2 })

    // Switch back to acct-a: ownedId has only the acknowledged note; localId merges both A and B.
    store.setAccount('acct-a')
    const ownedState = await store.canvases.state(ownedId)
    expect(ownedState.version).toBe(2)
    expect(ownedState.doc?.notes.map((n) => n.id)).toEqual(['owned-a'])

    const localState = await store.canvases.state(localId)
    expect(localState.version).toBe(3)
    expect(localState.doc?.notes.map((n) => n.id)).toEqual(['local-a', 'local-b'])
  })

  it('does not write a duplicate version when an active flush is already mid-write on setAccount()', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-canvas-midwrite-switch-'))
    dirs.push(folder)
    const threads = threadsAt(folder)
    const writeEntered = gate()
    const releaseWrite = gate()
    let pauseNextWrite = false
    let writeCount = 0

    const wrappedThreads: ThreadStore = {
      ...threads.store,
      artifact: async (name, params) => {
        if (name === 'write') {
          writeCount += 1
          if (pauseNextWrite) {
            pauseNextWrite = false
            writeEntered.resolve()
            await releaseWrite.promise
          }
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
    await store.watch(id, 'viewer')
    await store.canvases.apply(id, [textNoteOp('n1', 'Single commit')], 'client', 1)

    pauseNextWrite = true
    const activeFlush = store.canvases.flush(id)
    await writeEntered.promise

    store.setAccount(null)
    store.setAccount('acct-a')
    releaseWrite.resolve()
    await activeFlush

    const state = await store.canvases.state(id)
    const versions = await store.versions(id)
    expect(writeCount).toBe(1)
    expect(state.version).toBe(2)
    expect(state.doc?.notes).toHaveLength(1)
    expect(versions.map((v) => v.version)).toEqual([2, 1])
  })

  it('logs flush failures on account change without crashing or leaking edits across accounts and recovers when storage returns', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-canvas-fail-switch-'))
    dirs.push(folder)
    const threads = threadsAt(folder)
    const logs: [string, string][] = []
    const writeAccounts: Array<string | null> = []
    let failWrites = false

    const wrappedThreads: ThreadStore = {
      ...threads.store,
      artifact: async (name, params) => {
        if (name === 'write') {
          writeAccounts.push((params as { accountId?: string | null }).accountId ?? null)
          if (failWrites) throw new Error('simulated disk error')
        }
        return threads.store.artifact(name, params as never)
      },
    } as ThreadStore

    const store = new ArtifactStore({
      threads: wrappedThreads,
      contentDir: path.join(folder, 'content'),
      initialAccountId: 'acct-a',
      log: (level, message) => logs.push([level, message]),
      changed: () => {},
      version: () => {},
      activity: () => {},
      canvas: () => {},
      canvasRetryMs: 10_000,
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
      title: 'Canvas A',
      files: [{ path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(initial)) }],
      pages: 0,
      note: null,
    })
    await store.watch(id, 'viewer')
    await store.canvases.apply(id, [textNoteOp('n1', 'Survive disk outage')], 'client', 1)

    failWrites = true
    await store.setAccount('acct-b')

    const liveMap = (store.canvases as unknown as { live: Map<string, unknown> }).live
    expect(liveMap.size).toBe(0)
    expect(
      logs.some(
        ([level, message]) =>
          level === 'warn' &&
          message.includes('were not saved before account change') &&
          message.includes('simulated disk error'),
      ),
    ).toBe(true)
    expect(writeAccounts).toEqual(['acct-a'])

    // Account B sees nothing of A's canvas or unsaved edits.
    expect(await store.list()).toEqual([])
    await expect(store.get(id)).rejects.toMatchObject({ reason: 'not_found' })
    await expect(store.canvases.state(id)).rejects.toMatchObject({ reason: 'not_found' })

    // Re-signing into A while storage is still failing still restores A's unsaved edits safely.
    await store.setAccount('acct-a')
    const stillUnsaved = await store.canvases.state(id)
    expect(stillUnsaved.version).toBe(1)
    expect(stillUnsaved.doc?.notes).toHaveLength(1)
    expect(stillUnsaved.doc?.notes[0]).toMatchObject({ id: 'n1', text: 'Survive disk outage' })

    // Switching back to B again still does not leak A's edits.
    await store.setAccount('acct-b')
    await expect(store.canvases.state(id)).rejects.toMatchObject({ reason: 'not_found' })

    // Once storage recovers, signing back into A immediately flushes and persists version 2.
    failWrites = false
    store.setAccount('acct-a')
    const versions = await store.versions(id)
    const recovered = await store.canvases.state(id)
    expect(versions.map((v) => v.version)).toEqual([2, 1])
    expect(recovered.version).toBe(2)
    expect(recovered.doc?.notes).toHaveLength(1)
    expect(recovered.doc?.notes[0]).toMatchObject({ id: 'n1', text: 'Survive disk outage' })
    expect(writeAccounts.every((accountId) => accountId === 'acct-a')).toBe(true)
  })

  it('retries failed outgoing canvas flush in the background under original account without leaking while signed out', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-canvas-bg-retry-'))
    dirs.push(folder)
    const threads = threadsAt(folder)
    let failWrites = false

    const wrappedThreads: ThreadStore = {
      ...threads.store,
      artifact: async (name, params) => {
        if (name === 'write' && failWrites) throw new Error('temporary lock')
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
      title: 'Canvas A',
      files: [{ path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(initial)) }],
      pages: 0,
      note: null,
    })
    await store.watch(id, 'viewer')
    await store.canvases.apply(id, [textNoteOp('n1', 'Background retry')], 'client', 1)

    failWrites = true
    await store.setAccount(null)
    await expect(store.get(id)).rejects.toMatchObject({ reason: 'not_found' })

    const retainedMap = (store.canvases as unknown as { retained: Map<string, unknown> }).retained
    expect(retainedMap.size).toBe(1)

    // Storage recovers while signed out: retry saves under acct-a and clears retained state.
    failWrites = false
    const cleared = await waitUntil(async () => retainedMap.size === 0)
    expect(cleared).toBe(true)
    await expect(store.get(id)).rejects.toMatchObject({ reason: 'not_found' })

    store.setAccount('acct-a')
    const stored = await store.get(id)
    expect(stored.version.version).toBe(2)
    const file = stored.files.find((f) => f.path === CANVAS_FILE)!
    const doc = parseCanvasDoc((await store.bytes(stored, file)).toString('utf8'))
    expect(doc.notes).toHaveLength(1)
    expect(doc.notes[0]).toMatchObject({ id: 'n1', text: 'Background retry' })
  })
})

describe('canvas serialized size limits and recovery (#7470)', () => {
  const penPoints = Array.from({ length: 9000 }, (_, j) => (j % 3 === 2 ? 0.5 : j))

  function penStrokeOp(id: string) {
    return parseCanvasOps([
      {
        op: 'add',
        object: {
          type: 'note',
          kind: 'pen',
          canvas: 'canvas-1',
          id,
          points: penPoints,
          color: 'ink',
        },
      },
    ])
  }

  it('rejects the 43rd stroke before acknowledgement and keeps the 42-stroke canvas flushable and reopenable', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-canvas-limit-7470-'))
    dirs.push(folder)
    const threads = threadsAt(folder)
    const events: unknown[] = []
    const store = new ArtifactStore({
      threads: threads.store,
      contentDir: path.join(folder, 'content'),
      log: () => {},
      changed: () => {},
      version: () => {},
      activity: () => {},
      canvas: (_ports, event) => events.push(event),
    })
    closers.push(async () => {
      store.canvases.dropAll()
      store.stop()
      await threads.close()
    })

    const { id } = await store.create({
      project: folder,
      sessionId: 'agent',
      title: 'Pen Canvas',
      files: [{ path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(parseCanvasDoc('{}'))) }],
      pages: 0,
      note: null,
    })
    await store.watch(id, 'viewer')

    for (let i = 0; i < 42; i++) {
      const ack = await store.canvases.apply(id, penStrokeOp(`n${i}`), 'v', i)
      expect(ack.seq).toBe(i + 2)
    }
    const eventsAfter42 = events.length

    await expect(store.canvases.apply(id, penStrokeOp('n42'), 'v', 42)).rejects.toMatchObject({
      code: 'invalid_params',
      message: 'the canvas document is too large',
      data: { reason: 'too_large', limit: CANVAS_LIMITS.chars },
    })
    expect(events.length).toBe(eventsAfter42)

    const liveBeforeClose = await store.canvases.state(id)
    expect(liveBeforeClose.seq).toBe(43)
    expect(liveBeforeClose.doc?.notes).toHaveLength(42)

    store.unwatch(id, 'viewer')
    await store.canvases.flush(id)

    const stored = await store.get(id)
    const canvasFile = stored.files.find((f) => f.path === CANVAS_FILE)!
    expect(stored.artifact.head).toBe(2)
    expect(canvasFile.size).toBeLessThanOrEqual(CANVAS_LIMITS.chars)

    const reopened = await store.canvases.state(id)
    expect(reopened.version).toBe(2)
    expect(reopened.doc?.notes).toHaveLength(42)

    // Removing a stroke makes room to add another and save cleanly.
    await store.watch(id, 'viewer')
    await store.canvases.apply(id, [{ op: 'remove', id: 'n0' }], 'v', 43)
    const added = await store.canvases.apply(id, penStrokeOp('n42'), 'v', 44)
    expect(added.seq).toBe(3)
    store.unwatch(id, 'viewer')
    await store.canvases.flush(id)
    const reopenedAgain = await store.canvases.state(id)
    expect(reopenedAgain.version).toBe(3)
    expect(reopenedAgain.doc?.notes).toHaveLength(42)
    expect(reopenedAgain.doc?.notes.some((n) => n.id === 'n42')).toBe(true)
  })

  it('drops overflowing pending ops during concurrent reload-and-merge so the persisted version stays readable', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-canvas-merge-limit-'))
    dirs.push(folder)
    const threads = threadsAt(folder)
    let injectedConflict = false
    const agentDoc: CanvasDoc = {
      format: 1,
      canvases: [{ id: 'canvas-1', name: 'Page 1' }],
      pages: [],
      notes: Array.from({ length: 25 }, (_, i) => ({
        id: `agent-${i}`,
        canvas: 'canvas-1',
        color: 'ink',
        locked: false,
        by: 'agent',
        kind: 'pen',
        points: penPoints,
        width: 4,
        marker: false,
      })),
    }

    const wrappedThreads: ThreadStore = {
      ...threads.store,
      artifact: async (name, params) => {
        if (
          name === 'write' &&
          !injectedConflict &&
          (params as { author: string | null }).author === null
        ) {
          injectedConflict = true
          await threads.store.artifact('write', {
            id: (params as { id: string }).id,
            baseVersion: 1,
            changes: [{ path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(agentDoc)) }],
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
      canvas: () => {},
    })
    closers.push(async () => {
      store.canvases.dropAll()
      store.stop()
      await threads.close()
    })

    const { id } = await store.create({
      project: folder,
      sessionId: 'agent',
      title: 'Concurrent Pen Canvas',
      files: [{ path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(parseCanvasDoc('{}'))) }],
      pages: 0,
      note: null,
    })
    await store.watch(id, 'viewer')

    // User adds 25 strokes (valid on v1); combined with the agent's 25 strokes (50 total) overflows.
    for (let i = 0; i < 25; i++) {
      await store.canvases.apply(id, penStrokeOp(`user-${i}`), 'v', i)
    }

    store.unwatch(id, 'viewer')
    await store.canvases.flush(id)

    const reopened = await store.canvases.state(id)
    expect(reopened.version).toBe(3)
    expect(reopened.doc?.notes.length).toBe(42)
    expect(reopened.doc?.notes.filter((n) => n.id.startsWith('agent-'))).toHaveLength(25)
    expect(reopened.doc?.notes.filter((n) => n.id.startsWith('user-'))).toHaveLength(17)
  })

  it('blocks direct store persistence of oversized canvas.json and recovers pre-existing oversized versions via restore', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-canvas-store-guard-'))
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
    })
    closers.push(async () => {
      store.canvases.dropAll()
      store.stop()
      await threads.close()
    })

    const oversizedDoc: CanvasDoc = {
      format: 1,
      canvases: [{ id: 'canvas-1', name: 'Page 1' }],
      pages: [],
      notes: Array.from({ length: 43 }, (_, i) => ({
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
    const oversizedBytes = Buffer.from(JSON.stringify(oversizedDoc, null, 2) + '\n', 'utf8')
    expect(oversizedBytes.length).toBeGreaterThan(CANVAS_LIMITS.chars)

    await expect(
      store.create({
        project: folder,
        sessionId: 'agent',
        title: 'Too Big',
        files: [{ path: CANVAS_FILE, data: oversizedBytes }],
        pages: 0,
        note: null,
      }),
    ).rejects.toMatchObject({
      code: 'invalid_params',
      data: { reason: 'too_large', limit: CANVAS_LIMITS.chars },
    })

    const { id } = await store.create({
      project: folder,
      sessionId: 'agent',
      title: 'Recoverable Canvas',
      files: [{ path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(parseCanvasDoc('{}'))) }],
      pages: 0,
      note: null,
    })

    await expect(
      store.write({
        id,
        baseVersion: 1,
        changes: [{ path: CANVAS_FILE, data: oversizedBytes }],
        pages: 0,
        author: 'agent',
        note: null,
      }),
    ).rejects.toMatchObject({
      code: 'invalid_params',
      data: { reason: 'too_large', limit: CANVAS_LIMITS.chars },
    })
    expect((await store.get(id)).artifact.head).toBe(1)

    // Seed a pre-existing oversized head version directly in storage (simulating an older release).
    await threads.store.artifact('write', {
      id,
      baseVersion: 1,
      changes: [{ path: CANVAS_FILE, data: oversizedBytes }],
      pages: 0,
      author: null,
      note: null,
      project: null,
      accountId: null,
      at: Date.now(),
    } as never)

    await expect(store.canvases.state(id)).rejects.toMatchObject({
      code: 'invalid_params',
      data: { reason: 'too_large', limit: CANVAS_LIMITS.chars },
    })

    // Restoring v1 recovers the canvas cleanly as v3.
    const restored = await store.restore({ id, version: 1, baseVersion: 2, author: null })
    expect(restored.version).toBe(3)
    const recovered = await store.canvases.state(id)
    expect(recovered.version).toBe(3)
    expect(recovered.doc?.notes).toEqual([])
  })
})

describe('canvas Tweak frame-scoped undo with ArtifactStore (#8080)', () => {
  const frameHtml = (heading: string, accent: string, radius: number) =>
    `<!doctype html><html><head><script type="application/json" data-kettu-params>${JSON.stringify({
      accent: { type: 'color', value: accent },
      radius: { type: 'number', value: radius, min: 0, max: 32, step: 1 },
    })}</script></head><body><h1>${heading}</h1></body></html>`

  const readText = async (store: ArtifactStore, id: string, filePath: string): Promise<string> => {
    const found = await store.get(id)
    const file = found.files.find((f) => f.path === filePath)
    if (!file) throw new Error(`missing file ${filePath}`)
    return (await store.bytes(found, file)).toString('utf8')
  }

  const readParams = async (
    store: ArtifactStore,
    id: string,
    filePath: string,
  ): Promise<Record<string, unknown>> => {
    const html = await readText(store, id, filePath)
    const range = paramsRange(html)
    if (!range) return {}
    return Object.fromEntries(
      parseParams(html.slice(range.start, range.end)).map((p) => [p.name, p.value]),
    )
  }

  it('reverts only frame A params to baseline without reverting interleaved updates to frame B or canvas.json', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-tweak-undo-'))
    dirs.push(folder)
    const threads = threadsAt(folder)
    closers.push(threads.close)
    const store = new ArtifactStore({
      threads: threads.store,
      contentDir: path.join(folder, 'content'),
      log: () => {},
      changed: () => {},
      version: () => {},
      activity: () => {},
    })

    const initialDoc: CanvasDoc = {
      format: 1,
      canvases: [{ id: 'c1', name: 'Main' }],
      pages: [
        {
          id: 'p_a',
          canvas: 'c1',
          name: 'Frame A',
          file: 'frames/a.html',
          x: 0,
          y: 0,
          width: 400,
          height: 300,
          locked: false,
        },
        {
          id: 'p_b',
          canvas: 'c1',
          name: 'Frame B',
          file: 'frames/b.html',
          x: 440,
          y: 0,
          width: 400,
          height: 300,
          locked: false,
        },
      ],
      notes: [],
    }
    const { id } = await store.create({
      project: folder,
      sessionId: 'agent',
      title: 'Two-frame Canvas',
      files: [
        { path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(initialDoc), 'utf8') },
        { path: 'frames/a.html', data: Buffer.from(frameHtml('Frame A v1', '#111111', 8), 'utf8') },
        { path: 'frames/b.html', data: Buffer.from(frameHtml('Frame B v1', '#0000ff', 4), 'utf8') },
      ],
      pages: 2,
      note: null,
    })

    const coordinator = createArtifactTweakCoordinator()
    const baseline = { accent: '#111111', radius: 8 }
    const sessionA = coordinator.open({
      artifactId: id,
      frameKey: 'params:p_a',
      path: 'frames/a.html',
      version: 1,
      save: (input) => store.setParams(input),
      isConflict: (reason) =>
        typeof reason === 'object' &&
        reason !== null &&
        (reason as { code?: string }).code === 'conflict',
      onPending: () => {},
      onWrote: () => {},
      onFailed: (reason) => {
        throw reason
      },
      onKeepUnsaved: () => {},
      onDropUnsaved: () => {},
    })
    sessionA.attach()

    // 1. User tweaks Frame A accent -> v2.
    sessionA.change({ accent: '#222222' })
    await sessionA.flush()
    expect((await store.get(id)).artifact.head).toBe(2)

    // 2. Agent updates Frame B and canvas.json -> v3.
    const updatedDoc: CanvasDoc = {
      ...initialDoc,
      pages: initialDoc.pages.map((p) => (p.id === 'p_b' ? { ...p, name: 'Frame B Updated' } : p)),
    }
    await store.write({
      id,
      baseVersion: 2,
      changes: [
        {
          path: 'frames/b.html',
          data: Buffer.from(frameHtml('Frame B v2', '#00ff00', 12), 'utf8'),
        },
        { path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(updatedDoc), 'utf8') },
      ],
      pages: 2,
      author: 'agent',
      note: 'Update Frame B',
    })
    expect((await store.get(id)).artifact.head).toBe(3)
    sessionA.setVersion(3)

    // 3. User tweaks Frame A radius -> v4 (mirrors the exact #8080 multi-edit repro).
    sessionA.change({ radius: 16 })
    await sessionA.flush()
    expect((await store.get(id)).artifact.head).toBe(4)

    // 4. User clicks Undo on Frame A -> writes v5 with Frame A back at baseline, preserving Frame B and canvas.json.
    const undone = await sessionA.undo(baseline)
    expect(undone).toEqual({ version: 5 })
    expect(await readParams(store, id, 'frames/a.html')).toEqual({ accent: '#111111', radius: 8 })
    expect(await readText(store, id, 'frames/b.html')).toContain('<h1>Frame B v2</h1>')
    expect(await readParams(store, id, 'frames/b.html')).toEqual({ accent: '#00ff00', radius: 12 })
    expect(parseCanvasDoc(await readText(store, id, CANVAS_FILE)).pages[1]?.name).toBe(
      'Frame B Updated',
    )

    sessionA.dispose()
  })

  it('undoes frame A immediately after an interleaved frame B update even with a stale viewer version, while rejecting unseen same-frame conflicts', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-tweak-undo-conflict-'))
    dirs.push(folder)
    const threads = threadsAt(folder)
    closers.push(threads.close)
    const store = new ArtifactStore({
      threads: threads.store,
      contentDir: path.join(folder, 'content'),
      log: () => {},
      changed: () => {},
      version: () => {},
      activity: () => {},
    })

    const initialDoc: CanvasDoc = {
      format: 1,
      canvases: [{ id: 'c1', name: 'Main' }],
      pages: [
        {
          id: 'p_a',
          canvas: 'c1',
          name: 'Frame A',
          file: 'frames/a.html',
          x: 0,
          y: 0,
          width: 400,
          height: 300,
          locked: false,
        },
        {
          id: 'p_b',
          canvas: 'c1',
          name: 'Frame B',
          file: 'frames/b.html',
          x: 440,
          y: 0,
          width: 400,
          height: 300,
          locked: false,
        },
      ],
      notes: [],
    }
    const { id } = await store.create({
      project: folder,
      sessionId: 'agent',
      title: 'Immediate Undo Canvas',
      files: [
        { path: CANVAS_FILE, data: Buffer.from(stringifyCanvasDoc(initialDoc), 'utf8') },
        { path: 'frames/a.html', data: Buffer.from(frameHtml('Frame A v1', '#111111', 8), 'utf8') },
        { path: 'frames/b.html', data: Buffer.from(frameHtml('Frame B v1', '#0000ff', 4), 'utf8') },
      ],
      pages: 2,
      note: null,
    })

    const coordinator = createArtifactTweakCoordinator()
    const baseline = { accent: '#111111', radius: 8 }
    const sessionA = coordinator.open({
      artifactId: id,
      frameKey: 'params:p_a',
      path: 'frames/a.html',
      version: 1,
      save: (input) => store.setParams(input),
      isConflict: (reason) =>
        typeof reason === 'object' &&
        reason !== null &&
        (reason as { code?: string }).code === 'conflict',
      onPending: () => {},
      onWrote: () => {},
      onFailed: (reason) => {
        throw reason
      },
      onKeepUnsaved: () => {},
      onDropUnsaved: () => {},
    })
    sessionA.attach()

    // Tweak Frame A -> v2.
    sessionA.change({ accent: '#222222' })
    await sessionA.flush()

    // Agent updates Frame B -> v3; viewer has NOT yet pushed setVersion(3) to sessionA.
    await store.write({
      id,
      baseVersion: 2,
      changes: [
        {
          path: 'frames/b.html',
          data: Buffer.from(frameHtml('Frame B v2', '#00ff00', 12), 'utf8'),
        },
      ],
      pages: 2,
      author: 'agent',
      note: null,
    })

    // Immediate undo of Frame A succeeds cleanly on v3 without touching Frame B.
    await expect(sessionA.undo(baseline)).resolves.toEqual({ version: 4 })
    expect(await readParams(store, id, 'frames/a.html')).toEqual(baseline)
    expect(await readText(store, id, 'frames/b.html')).toContain('<h1>Frame B v2</h1>')

    // Now tweak Frame A again -> v5, then agent modifies frames/a.html itself -> v6 (unseen by sessionA).
    sessionA.setVersion(4)
    sessionA.change({ accent: '#333333' })
    await sessionA.flush()
    expect((await store.get(id)).artifact.head).toBe(5)

    await store.write({
      id,
      baseVersion: 5,
      changes: [
        {
          path: 'frames/a.html',
          data: Buffer.from(frameHtml('Frame A agent edit', '#333333', 8), 'utf8'),
        },
      ],
      pages: 2,
      author: 'agent',
      note: null,
    })
    expect((await store.get(id)).artifact.head).toBe(6)

    // Unseen edit to frames/a.html itself must surface conflict instead of silently overwriting.
    await expect(sessionA.undo(baseline)).rejects.toMatchObject({ code: 'conflict' })
    expect((await store.get(id)).artifact.head).toBe(6)

    // Once sessionA observes v6, retrying undo reverts params to baseline while keeping agent's HTML edit.
    sessionA.setVersion(6)
    await expect(sessionA.undo(baseline)).resolves.toEqual({ version: 7 })
    expect(await readParams(store, id, 'frames/a.html')).toEqual(baseline)
    expect(await readText(store, id, 'frames/a.html')).toContain('<h1>Frame A agent edit</h1>')
    expect(await readText(store, id, 'frames/b.html')).toContain('<h1>Frame B v2</h1>')

    sessionA.dispose()
  })
})

describe('the version its owner has looked at', () => {
  // The viewer marks what is new since this version, so it has to outlive a restart.
  it('outlives a restart and only moves forward', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-seen-'))
    dirs.push(folder)
    const told: number[] = []
    const opened = (): { store: ArtifactStore; close: () => Promise<void> } => {
      const threads = threadsAt(folder)
      const store = new ArtifactStore({
        threads: threads.store,
        contentDir: path.join(folder, 'content'),
        log: () => {},
        changed: () => {},
        version: () => {},
        activity: () => {},
        seen: (_id, version) => told.push(version),
      })
      return {
        store,
        close: async () => {
          store.stop()
          await threads.close()
        },
      }
    }
    const first = opened()
    const page = (text: string) => [{ path: 'index.html', data: Buffer.from(text) }]
    const { id } = await first.store.create({
      project: folder,
      sessionId: 'agent',
      title: 'Page',
      files: page('one'),
      pages: 1,
      note: null,
    })
    for (const [at, text] of ['two', 'three'].entries()) {
      await first.store.write({
        id,
        baseVersion: at + 1,
        changes: page(text),
        pages: 1,
        author: 'agent',
        note: null,
        editor: { session: 'agent', current: () => true },
      })
    }
    expect(await first.store.see(id, 2)).toBe(2)
    await first.close()

    const second = opened()
    closers.push(second.close)
    expect(await second.store.see(id, 1)).toBe(2)
    expect(await second.store.see(id, 9)).toBe(3)
    expect(told).toEqual([2, 3])
  })
})

describe('comment batches, active thread tracking, stop, queueing, and reload recovery', () => {
  const anchor = (text: string, offset: number) => ({
    version: 1,
    path: 'index.html',
    page: null,
    offset,
    tag: 'p',
    text,
    missing: false,
  })

  it('tracks a batch lifecycle, tags versions, exposes activeThreadId without guessing, and settles unreached threads back to draft', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-comment-batch-'))
    dirs.push(folder)
    const threads = threadsAt(folder)
    const activities: {
      sessions: {
        sessionId: string
        activeThreadId?: string | null
        activeBatchId?: string | null
      }[]
    }[] = []
    const batchEvents: string[] = []
    const store = new ArtifactStore({
      threads: threads.store,
      contentDir: path.join(folder, 'content'),
      log: () => {},
      changed: () => {},
      version: () => {},
      activity: (_ports, activity) => activities.push({ sessions: activity.sessions }),
      commentBatch: (_id, batch) => batchEvents.push(`${batch.id}:${batch.status}`),
    })
    closers.push(async () => {
      store.stop()
      await threads.close()
    })

    const { id } = await store.create({
      project: folder,
      sessionId: 's1',
      title: 'Page',
      files: [{ path: 'index.html', data: Buffer.from('<p>Alpha</p><p>Beta</p><p>Gamma</p>') }],
      pages: 1,
      note: null,
    })
    await store.watch(id, 'p1')

    const t1 = await store.addThread(id, {
      anchor: anchor('Alpha', 0),
      author: { person: 'owner', session: null },
      body: 'Change alpha',
    })
    const t2 = await store.addThread(id, {
      anchor: anchor('Beta', 12),
      author: { person: 'owner', session: null },
      body: 'Change beta',
    })
    const t3 = await store.addThread(id, {
      anchor: anchor('Gamma', 23),
      author: { person: 'owner', session: null },
      body: 'Change gamma',
    })

    // Inline draft edit works before sending.
    const edited = await store.editComment(id, t1.id, 0, 'Change alpha text')
    expect(edited.comments[0]?.body).toBe('Change alpha text')

    const batch = await store.startCommentBatch({
      id,
      threadIds: [t1.id, t2.id, t3.id],
      sessionId: 's1',
      note: 'First pass',
    })
    expect(batch).toMatchObject({ status: 'running', beforeVersion: 1, note: 'First pass' })

    // Editing an already-sent comment is refused.
    await expect(store.editComment(id, t1.id, 0, 'Too late')).rejects.toMatchObject({
      code: 'conflict',
    })

    // Ambiguous write matching all three does NOT set activeThreadId (never guesses).
    const turn = { session: 's1', current: () => true }
    store.setWriting(id, turn, 'call-ambig', {
      call: 'call-ambig',
      live: true,
      path: 'index.html',
      text: '',
      replacing: null,
      place: { kind: 'file', path: 'index.html' },
    })
    await new Promise((r) => setTimeout(r, 120))
    expect(activities.at(-1)?.sessions[0]?.activeThreadId ?? null).toBeNull()
    expect(activities.at(-1)?.sessions[0]?.activeBatchId).toBe(batch.id)

    // Unambiguous write replacing 'Alpha' identifies t1.
    store.setWriting(id, turn, 'call-t1', {
      call: 'call-t1',
      live: true,
      path: 'index.html',
      text: 'Alpha 2',
      place: { kind: 'file', path: 'index.html' },
      replacing: 'Alpha',
    })
    await new Promise((r) => setTimeout(r, 120))
    expect(activities.at(-1)?.sessions[0]?.activeThreadId).toBe(t1.id)

    // Agent writes v2 (tagged with batch.id), marks t1 changed, asks on t2, never reaches t3.
    const v2 = await store.write({
      id,
      baseVersion: 1,
      changes: [{ path: 'index.html', data: Buffer.from('<p>Alpha 2</p><p>Beta</p><p>Gamma</p>') }],
      pages: 1,
      author: 's1',
      note: 'Updated alpha',
      editor: turn,
    })
    expect(v2.version).toBe(2)
    await store.markThreadChanged(id, t1.id, 's1')
    await store.reply(id, t2.id, {
      author: { person: 'owner', session: 's1' },
      body: 'What should Beta say?',
    })

    store.stopUsing('s1')
    await new Promise((r) => setTimeout(r, 50))

    const versions = await store.versions(id)
    expect(versions[0]).toMatchObject({ version: 2, batchId: batch.id })

    const [finished] = await store.commentBatches(id)
    expect(finished).toMatchObject({
      id: batch.id,
      status: 'completed',
      beforeVersion: 1,
      afterVersion: 2,
    })
    expect(finished?.items.map((i) => [i.threadId, i.outcome])).toEqual([
      [t1.id, 'changed'],
      [t2.id, 'asked'],
      [t3.id, 'returned'],
    ])

    const after = await store.threads(id)
    const byId = new Map(after.map((t) => [t.id, t]))
    expect(byId.get(t1.id)).toMatchObject({
      resolvedAt: null,
      changedBy: 's1',
      beforeVersion: 1,
      afterVersion: 2,
    })
    expect(byId.get(t2.id)?.sentTo).toBe('s1')
    // Unreached t3 was returned to draft (not lost!) and can be edited again.
    expect(byId.get(t3.id)).toMatchObject({ sentAt: null, sentTo: null })
    expect(byId.get(t3.id)?.batchId ?? null).toBeNull()
    expect(byId.get(t3.id)?.comments[0]?.sentAt).toBeNull()

    await store.dismissCommentBatch(id, batch.id)
    const [dismissed] = await store.commentBatches(id)
    expect(dismissed?.reviewDismissedAt).not.toBeNull()
    expect(batchEvents).toContain(`${batch.id}:running`)
    expect(batchEvents).toContain(`${batch.id}:completed`)
  })

  it('handles Stop, a queued second batch while running, and restart reconciliation without losing comments', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-comment-stop-'))
    dirs.push(folder)
    let running = false
    let queued = false
    const cancelled: string[] = []
    const openStore = () => {
      const threads = threadsAt(folder)
      const store = new ArtifactStore({
        threads: threads.store,
        contentDir: path.join(folder, 'content'),
        log: () => {},
        changed: () => {},
        version: () => {},
        activity: () => {},
        cancelSession: async (sid) => {
          cancelled.push(sid)
          running = false
          queued = false
        },
        isSessionRunning: () => running,
        hasQueuedMessages: () => queued,
      })
      return {
        store,
        close: async () => {
          store.stop()
          await threads.close()
        },
      }
    }

    const first = openStore()
    const { id } = await first.store.create({
      project: folder,
      sessionId: 's1',
      title: 'Page',
      files: [{ path: 'index.html', data: Buffer.from('<p>One</p><p>Two</p><p>Three</p>') }],
      pages: 1,
      note: null,
    })
    const t1 = await first.store.addThread(id, {
      anchor: anchor('One', 0),
      author: { person: 'owner', session: null },
      body: 'Fix one',
    })
    const t2 = await first.store.addThread(id, {
      anchor: anchor('Two', 10),
      author: { person: 'owner', session: null },
      body: 'Fix two',
    })
    const t3 = await first.store.addThread(id, {
      anchor: anchor('Three', 20),
      author: { person: 'owner', session: null },
      body: 'Fix three',
    })

    // Start Batch 1, then queue Batch 2 while Batch 1 is running.
    const b1 = await first.store.startCommentBatch({
      id,
      threadIds: [t1.id, t2.id],
      sessionId: 's1',
    })
    running = true
    const b2 = await first.store.startCommentBatch({
      id,
      threadIds: [t3.id],
      sessionId: 's1',
    })
    queued = true
    expect(b1.status).toBe('running')
    expect(b2.status).toBe('queued')

    // Batch 1 marks t1 changed, finishes normally; Batch 2 promotes to running with new head.
    await first.store.write({
      id,
      baseVersion: 1,
      changes: [{ path: 'index.html', data: Buffer.from('<p>One v2</p><p>Two</p><p>Three</p>') }],
      pages: 1,
      author: 's1',
      note: null,
      editor: { session: 's1', current: () => true },
    })
    await first.store.markThreadChanged(id, t1.id, 's1')
    first.store.stopUsing('s1')
    await new Promise((r) => setTimeout(r, 50))

    const midBatches = await first.store.commentBatches(id)
    expect(midBatches.find((b) => b.id === b1.id)?.status).toBe('completed')
    expect(midBatches.find((b) => b.id === b2.id)).toMatchObject({
      status: 'running',
      beforeVersion: 2,
    })

    // Stop Batch 2 mid-flight -> cancels session and returns t3 to draft.
    const stopped = await first.store.stopCommentBatch(id, b2.id)
    expect(cancelled).toEqual(['s1'])
    expect(stopped.status).toBe('stopped')
    const afterStop = await first.store.threads(id)
    expect(afterStop.find((t) => t.id === t3.id)?.sentAt).toBeNull()
    expect(afterStop.find((t) => t.id === t2.id)?.sentAt).toBeNull()
    expect(afterStop.find((t) => t.id === t1.id)?.changedAt).not.toBeNull()

    // Start Batch 3 and simulate process restart where s1 is dead -> reconcile returns t3 to draft.
    await first.store.startCommentBatch({
      id,
      threadIds: [t3.id],
      sessionId: 's1',
    })
    await first.close()

    running = false
    queued = false
    const second = openStore()
    closers.push(second.close)
    const afterRestart = await second.store.commentBatches(id)
    expect(afterRestart.every((b) => b.status === 'completed' || b.status === 'stopped')).toBe(true)
    const threadsAfterRestart = await second.store.threads(id)
    expect(threadsAfterRestart.find((t) => t.id === t3.id)?.sentAt).toBeNull()
  })

  it('keeps queued batch 2 paused when batch 1 is stopped, promotes on resume, returns on queue drop, ignores unrelated turns, reconciles unarrived sends, and preserves whole-page anchors', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-comment-queue-bind-'))
    dirs.push(folder)
    const runningIds = new Set<string>()
    const queuedIds = new Set<string>()
    const delivered = new Set<string>()
    let paused = false
    const cancelled: string[] = []
    const threads = threadsAt(folder)
    const store = new ArtifactStore({
      threads: threads.store,
      contentDir: path.join(folder, 'content'),
      log: () => {},
      changed: () => {},
      version: () => {},
      activity: () => {},
      cancelSession: async (sid) => {
        cancelled.push(sid)
        // Mirrors Sessions.cancel: stops the running turn and pauses the remaining queue.
        runningIds.clear()
        if (queuedIds.size > 0) paused = true
      },
      isSessionRunning: () => runningIds.size > 0,
      hasQueuedMessages: () => queuedIds.size > 0,
      runningCommentBatchIds: () => new Set(runningIds),
      queuedCommentBatchIds: () => new Set(queuedIds),
      isQueuePaused: () => paused,
      wasRequestDelivered: async (_sid, reqId) => delivered.has(reqId),
    })
    closers.push(async () => {
      store.stop()
      await threads.close()
    })

    const { id } = await store.create({
      project: folder,
      sessionId: 's1',
      title: 'Page',
      files: [{ path: 'index.html', data: Buffer.from('<body><p>Alpha</p><p>Beta</p></body>') }],
      pages: 1,
      note: null,
    })
    const t1 = await store.addThread(id, {
      anchor: anchor('Alpha', 6),
      author: { person: 'owner', session: null },
      body: 'Change alpha',
    })
    const t2 = await store.addThread(id, {
      anchor: anchor('Beta', 18),
      author: { person: 'owner', session: null },
      body: 'Change beta',
    })
    const tWhole = await store.addThread(id, {
      anchor: {
        version: 1,
        path: 'index.html',
        page: null,
        offset: 0,
        tag: 'body',
        text: 'Alpha Beta',
        missing: false,
      },
      author: { person: 'owner', session: null },
      body: 'Whole page note',
    })

    // 1. Start Batch 1 and begin its turn; queue Batch 2 while Batch 1 is running.
    const b1 = await store.startCommentBatch({
      id,
      threadIds: [t1.id],
      sessionId: 's1',
      requestId: 'req-1',
    })
    delivered.add('req-1')
    runningIds.add(b1.id)
    store.onCommentBatchTurnStarted('s1', b1.id)
    await new Promise((r) => setTimeout(r, 30))

    const b2 = await store.startCommentBatch({
      id,
      threadIds: [t2.id],
      sessionId: 's1',
      requestId: 'req-2',
    })
    delivered.add('req-2')
    queuedIds.add(b2.id)

    // 2. An unrelated earlier turn ending must NOT settle b1 or b2.
    store.onCommentBatchTurnEnded('s1', ['bat_01J9Z3K4V5W6X7Y8Z9A0B1C2D9'])
    await new Promise((r) => setTimeout(r, 30))
    const afterUnrelated = await store.commentBatches(id)
    expect(afterUnrelated.find((b) => b.id === b1.id)?.status).toBe('running')
    expect(afterUnrelated.find((b) => b.id === b2.id)?.status).toBe('queued')

    // 3. Stopping Batch 1 stops ONLY Batch 1; Batch 2 remains queued with queuePaused = true.
    await store.stopCommentBatch(id, b1.id)
    expect(cancelled).toEqual(['s1'])
    const afterStop1 = await store.commentBatches(id)
    expect(afterStop1.find((b) => b.id === b1.id)?.status).toBe('stopped')
    expect(afterStop1.find((b) => b.id === b2.id)).toMatchObject({
      status: 'queued',
      queuePaused: true,
    })
    const threadsAfterStop1 = await store.threads(id)
    expect(threadsAfterStop1.find((t) => t.id === t1.id)?.sentAt).toBeNull()
    expect(threadsAfterStop1.find((t) => t.id === t2.id)?.sentAt).not.toBeNull()

    // 4. Resuming the queue starts Batch 2's turn and completes it cleanly.
    paused = false
    queuedIds.delete(b2.id)
    runningIds.add(b2.id)
    store.onCommentBatchQueueChanged('s1')
    store.onCommentBatchTurnStarted('s1', b2.id)
    await new Promise((r) => setTimeout(r, 30))
    await store.write({
      id,
      baseVersion: 1,
      changes: [
        { path: 'index.html', data: Buffer.from('<body><p>Alpha</p><p>Beta v2</p></body>') },
      ],
      pages: 1,
      author: 's1',
      note: null,
      editor: { session: 's1', current: () => true },
    })
    await store.markThreadChanged(id, t2.id, 's1')
    runningIds.delete(b2.id)
    store.onCommentBatchTurnEnded('s1', [b2.id])
    await new Promise((r) => setTimeout(r, 40))

    const afterB2 = await store.commentBatches(id)
    expect(afterB2.find((b) => b.id === b2.id)).toMatchObject({
      status: 'completed',
      afterVersion: 2,
    })

    // 4b. Whole-page body anchor stays non-missing even after content inside body changed.
    const threadsV2 = await store.threads(id)
    expect(threadsV2.find((t) => t.id === tWhole.id)?.anchor.missing).toBe(false)

    // 5. Removing a queued batch message drops the batch and returns its thread to draft.
    const b3 = await store.startCommentBatch({
      id,
      threadIds: [t1.id],
      sessionId: 's1',
      requestId: 'req-3',
    })
    queuedIds.add(b3.id)
    queuedIds.delete(b3.id)
    store.onCommentBatchDropped('s1', b3.id)
    await new Promise((r) => setTimeout(r, 30))
    const afterDrop = await store.commentBatches(id)
    expect(afterDrop.find((b) => b.id === b3.id)?.status).toBe('stopped')
    const threadsAfterDrop = await store.threads(id)
    expect(threadsAfterDrop.find((t) => t.id === t1.id)?.sentAt).toBeNull()

    // 6. Reconciling an unarrived mayHaveArrived send rolls back to draft immediately.
    const b4 = await store.startCommentBatch({
      id,
      threadIds: [t1.id],
      sessionId: 's1',
      requestId: 'req-never-arrived',
    })
    const reconciled = await store.reconcileCommentBatch(id, b4.id, 'req-never-arrived')
    expect(reconciled?.status).toBe('stopped')
    const threadsAfterReconcile = await store.threads(id)
    expect(threadsAfterReconcile.find((t) => t.id === t1.id)?.sentAt).toBeNull()
  })

  it('removes a stopped queued comment batch from the session queue without cancelling an unrelated turn (#11430)', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-comment-stop-queued-'))
    dirs.push(folder)
    const runningIds = new Set<string>()
    const queuedIds = new Set<string>()
    const removedQueued: Array<{ sessionId: string; batchId: string }> = []
    const cancelled: string[] = []
    const threads = threadsAt(folder)
    const store = new ArtifactStore({
      threads: threads.store,
      contentDir: path.join(folder, 'content'),
      log: () => {},
      changed: () => {},
      version: () => {},
      activity: () => {},
      cancelSession: async (sid) => {
        cancelled.push(sid)
      },
      removeQueuedCommentBatch: (sid, batchId) => {
        removedQueued.push({ sessionId: sid, batchId })
        return queuedIds.delete(batchId)
      },
      isSessionRunning: () => true,
      hasQueuedMessages: () => queuedIds.size > 0,
      runningCommentBatchIds: () => new Set(runningIds),
      queuedCommentBatchIds: () => new Set(queuedIds),
      isQueuePaused: () => false,
    })
    closers.push(async () => {
      store.stop()
      await threads.close()
    })

    const { id } = await store.create({
      project: folder,
      sessionId: 's1',
      title: 'Page',
      files: [{ path: 'index.html', data: Buffer.from('<p>One</p><p>Two</p>') }],
      pages: 1,
      note: null,
    })
    const t1 = await store.addThread(id, {
      anchor: anchor('One', 0),
      author: { person: 'owner', session: null },
      body: 'Fix one',
    })
    const t2 = await store.addThread(id, {
      anchor: anchor('Two', 10),
      author: { person: 'owner', session: null },
      body: 'Fix two',
    })

    // Unrelated turn is running on s1 (runningIds is empty); queue B1 and B2.
    const b1 = await store.startCommentBatch({
      id,
      threadIds: [t1.id],
      sessionId: 's1',
    })
    queuedIds.add(b1.id)
    const b2 = await store.startCommentBatch({
      id,
      threadIds: [t2.id],
      sessionId: 's1',
    })
    queuedIds.add(b2.id)
    expect(b1.status).toBe('queued')
    expect(b2.status).toBe('queued')

    // Stop B1 while queued -> removes ONLY B1 from the session queue, never cancels s1, returns t1 to draft, keeps B2 queued.
    const stopped = await store.stopCommentBatch(id, b1.id)
    expect(stopped.status).toBe('stopped')
    expect(cancelled).toEqual([])
    expect(removedQueued).toEqual([{ sessionId: 's1', batchId: b1.id }])
    expect([...queuedIds]).toEqual([b2.id])

    const afterStop = await store.threads(id)
    expect(afterStop.find((t) => t.id === t1.id)?.sentAt).toBeNull()
    expect(afterStop.find((t) => t.id === t2.id)?.sentAt).not.toBeNull()
    const afterBatches = await store.commentBatches(id)
    expect(afterBatches.find((b) => b.id === b1.id)?.status).toBe('stopped')
    expect(afterBatches.find((b) => b.id === b2.id)?.status).toBe('queued')
  })

  it('preserves follow-up queued batch ownership when removing an older or newer batch on the same thread (#11456)', async () => {
    const folder = await mkdtemp(path.join(tmpdir(), 'kettu-comment-multi-batch-'))
    dirs.push(folder)
    let clock = 10
    const runningIds = new Set<string>()
    const queuedIds = new Set<string>()
    const threads = threadsAt(folder)
    const store = new ArtifactStore({
      threads: threads.store,
      contentDir: path.join(folder, 'content'),
      log: () => {},
      changed: () => {},
      version: () => {},
      activity: () => {},
      now: () => clock,
      isSessionRunning: () => true,
      hasQueuedMessages: () => queuedIds.size > 0,
      runningCommentBatchIds: () => new Set(runningIds),
      queuedCommentBatchIds: () => new Set(queuedIds),
      isQueuePaused: () => false,
    })
    closers.push(async () => {
      store.stop()
      await threads.close()
    })

    const { id } = await store.create({
      project: folder,
      sessionId: 's1',
      title: 'Page',
      files: [{ path: 'index.html', data: Buffer.from('<p>Alpha</p><p>Beta</p><p>Gamma</p>') }],
      pages: 1,
      note: null,
    })

    // Scenario A: B1 (t=10) and B2 (t=20) on same thread; drop B1 -> only comment 0 returns to draft.
    const tA = await store.addThread(id, {
      anchor: anchor('Alpha', 0),
      author: { person: 'owner', session: null },
      body: 'First request',
    })
    clock = 10
    const bA1 = await store.startCommentBatch({
      id,
      threadIds: [tA.id],
      sessionId: 's1',
      sentComments: snapshotSentComments([tA]),
    })
    queuedIds.add(bA1.id)

    clock = 15
    const tAWithReply = await store.reply(id, tA.id, {
      author: { person: 'owner', session: null },
      body: 'Follow-up detail',
    })
    clock = 20
    const bA2 = await store.startCommentBatch({
      id,
      threadIds: [tA.id],
      sessionId: 's1',
      sentComments: snapshotSentComments([tAWithReply]),
    })
    queuedIds.add(bA2.id)

    clock = 25
    queuedIds.delete(bA1.id)
    store.onCommentBatchDropped('s1', bA1.id)
    await new Promise((r) => setTimeout(r, 40))

    const [threadAAfterDropB1] = (await store.threads(id)).filter((t) => t.id === tA.id)
    expect(threadAAfterDropB1?.batchId).toBe(bA2.id)
    expect(threadAAfterDropB1?.comments.map((c) => c.sentAt)).toEqual([null, 20])
    expect(snapshotSentComments([threadAAfterDropB1!])).toEqual([
      {
        threadId: tA.id,
        comments: [{ n: 0, createdAt: threadAAfterDropB1!.comments[0]!.createdAt }],
      },
    ])
    // Comment 0 (returned to draft) is editable; comment 1 (still queued in B2) is NOT editable.
    await expect(store.editComment(id, tA.id, 0, 'Edited first')).resolves.toMatchObject({
      id: tA.id,
    })
    await expect(store.editComment(id, tA.id, 1, 'Should fail')).rejects.toMatchObject({
      code: 'conflict',
    })

    // When B2 later runs and marks tA changed, B2 completes with outcome 'changed'.
    clock = 30
    queuedIds.delete(bA2.id)
    runningIds.add(bA2.id)
    store.onCommentBatchTurnStarted('s1', bA2.id)
    await new Promise((r) => setTimeout(r, 30))
    await store.markThreadChanged(id, tA.id, 's1')
    runningIds.delete(bA2.id)
    store.onCommentBatchTurnEnded('s1', [bA2.id])
    await new Promise((r) => setTimeout(r, 40))
    const batchesA = await store.commentBatches(id)
    expect(batchesA.find((b) => b.id === bA2.id)?.status).toBe('completed')
    expect(batchesA.find((b) => b.id === bA2.id)?.items).toEqual([
      expect.objectContaining({ threadId: tA.id, outcome: 'changed' }),
    ])

    // Scenario B: B1 (t=40) and B2 (t=50) on same thread; drop B2 -> only comment 1 returns to draft and thread.batchId restores to B1.
    clock = 35
    const tB = await store.addThread(id, {
      anchor: anchor('Beta', 12),
      author: { person: 'owner', session: null },
      body: 'Beta first',
    })
    clock = 40
    const bB1 = await store.startCommentBatch({
      id,
      threadIds: [tB.id],
      sessionId: 's1',
      sentComments: snapshotSentComments([tB]),
    })
    queuedIds.add(bB1.id)

    clock = 45
    const tBWithReply = await store.reply(id, tB.id, {
      author: { person: 'owner', session: null },
      body: 'Beta follow-up',
    })
    clock = 50
    const bB2 = await store.startCommentBatch({
      id,
      threadIds: [tB.id],
      sessionId: 's1',
      sentComments: snapshotSentComments([tBWithReply]),
    })
    queuedIds.add(bB2.id)

    clock = 55
    queuedIds.delete(bB2.id)
    store.onCommentBatchDropped('s1', bB2.id)
    await new Promise((r) => setTimeout(r, 40))

    const [threadBAfterDropB2] = (await store.threads(id)).filter((t) => t.id === tB.id)
    expect(threadBAfterDropB2?.batchId).toBe(bB1.id)
    expect(threadBAfterDropB2?.comments.map((c) => c.sentAt)).toEqual([40, null])
    await expect(store.editComment(id, tB.id, 0, 'Locked in B1')).rejects.toMatchObject({
      code: 'conflict',
    })
    await expect(store.editComment(id, tB.id, 1, 'Editable draft')).resolves.toMatchObject({
      id: tB.id,
    })

    // Scenario C: Same timestamp (t=60) for both B1 and B2; drop B1 still clears ONLY comment 0.
    clock = 60
    const tC = await store.addThread(id, {
      anchor: anchor('Gamma', 24),
      author: { person: 'owner', session: null },
      body: 'Gamma first',
    })
    const bC1 = await store.startCommentBatch({
      id,
      threadIds: [tC.id],
      sessionId: 's1',
      sentComments: snapshotSentComments([tC]),
    })
    queuedIds.add(bC1.id)
    const tCWithReply = await store.reply(id, tC.id, {
      author: { person: 'owner', session: null },
      body: 'Gamma second',
    })
    const bC2 = await store.startCommentBatch({
      id,
      threadIds: [tC.id],
      sessionId: 's1',
      sentComments: snapshotSentComments([tCWithReply]),
    })
    queuedIds.add(bC2.id)

    queuedIds.delete(bC1.id)
    store.onCommentBatchDropped('s1', bC1.id)
    await new Promise((r) => setTimeout(r, 40))

    const [threadCAfterDropB1] = (await store.threads(id)).filter((t) => t.id === tC.id)
    expect(threadCAfterDropB1?.batchId).toBe(bC2.id)
    expect(threadCAfterDropB1?.comments.map((c) => c.sentAt)).toEqual([null, 60])
  })
})
