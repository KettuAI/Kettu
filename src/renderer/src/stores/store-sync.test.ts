import { EditorState } from '@codemirror/state'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FileContent } from '@shared/files'
import type { FileDiff } from '@shared/git'
import type { Attachment, SessionSnapshot } from '@shared/thread'

const hostMock = vi.fn()
const hostAtMock = vi.fn()
const attachmentHosts = new Map<string, string>()

vi.mock('@renderer/lib/host', () => ({
  host: (method: string, params?: unknown) => hostMock(method, params),
  hostAt: (hostId: string | null, method: string, params?: unknown) =>
    hostAtMock(hostId, method, params),
  errorCode: (error: unknown) =>
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code)
      : undefined,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  sessionHost: () => null,
  attachmentHost: (id: string) => attachmentHosts.get(id) ?? null,
  learnAttachmentHost: (id: string, hostId: string | null) => {
    if (hostId === null) attachmentHosts.delete(id)
    else attachmentHosts.set(id, hostId)
  },
}))

vi.mock('@renderer/lib/platform', () => ({
  isMac: true,
  isWindows: false,
  isLinux: false,
  isMod: () => false,
  isWeb: false,
  platform: 'darwin',
  hostPlatform: () => 'darwin',
  hasBand: false,
  formatShortcut: (shortcut: string) => shortcut,
}))

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flushMicrotasks = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>()
  return {
    get length() {
      return store.size
    },
    clear() {
      store.clear()
    },
    getItem(key: string) {
      return store.get(key) ?? null
    },
    key(index: number) {
      return [...store.keys()][index] ?? null
    },
    removeItem(key: string) {
      store.delete(key)
    },
    setItem(key: string, value: string) {
      store.set(key, value)
    },
  }
}

function makeSnapshot(sessionId: string, seq: number, title = `msg-${seq}`): SessionSnapshot {
  return {
    session: {
      id: sessionId,
      agentId: 'claude-code',
      projectPath: '/project',
      acpSessionId: null,
      status: 'ready',
      title,
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: 1,
      updatedAt: seq,
      parentId: null,
      origin: 'user',
      subagent: null,
      routine: null,
      queue: [],
      queuePaused: false,
      suggestion: null,
    },
    entries: [
      {
        kind: 'user',
        id: `u-${seq}`,
        content: [{ type: 'text', text: title }],
        at: seq,
      },
    ],
    seq,
    older: null,
    plan: null,
  }
}

function makeTextContent(path: string, text: string, version: string): FileContent {
  return {
    kind: 'text',
    path,
    size: text.length,
    text,
    version,
    editable: true,
  }
}

function makeDiff(path: string, newText: string): FileDiff {
  return {
    path,
    oldText: 'old\n',
    newText,
    binary: false,
    tooLarge: false,
  }
}

describe('renderer store async synchronization races', () => {
  let setUnsavedMock: ReturnType<typeof vi.fn>
  let kettuClient: 'desktop' | 'web'

  beforeEach(() => {
    vi.useFakeTimers()
    vi.resetModules()
    hostMock.mockReset()
    hostAtMock.mockReset()
    attachmentHosts.clear()
    setUnsavedMock = vi.fn()
    kettuClient = 'desktop'
    vi.stubGlobal('localStorage', createMemoryStorage())
    vi.stubGlobal('window', {
      kettu: {
        get client() {
          return kettuClient
        },
        app: {
          setUnsaved: setUnsavedMock,
        },
      },
    })
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  describe('files store autosave close race (#5991)', () => {
    it('awaits an in-flight autosave and keeps the buffer + prompts on failure instead of closing', async () => {
      const filesMod = await import('./files')
      const viewMod = await import('./view')

      const project = '/project'
      const panel = 's1'
      const path = 'notes.txt'
      const write = deferred<{ version: string; size: number }>()

      hostMock.mockImplementation((method: string) => {
        if (method === 'files.read') return Promise.resolve(makeTextContent(path, 'v0', 'v0'))
        if (method === 'files.write') return write.promise
        return Promise.resolve(undefined)
      })

      filesMod.notePanel(panel, project)
      viewMod.openFileTab(panel, { kind: 'file', id: path })
      filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      await flushMicrotasks()

      const baseState = EditorState.create({ doc: 'v0' })
      const editedState = EditorState.create({ doc: 'unsaved edit' })
      filesMod.putBuffer(project, {
        path,
        version: 'v0',
        base: baseState.doc,
        state: editedState,
        scroll: null,
        jumped: 0,
      })
      filesMod.setDirty(project, path, true)

      // Start an autosave whose host write remains pending.
      const firstAutoSave = filesMod.autoSaveFile(project, path)
      expect(filesMod.useFilesStore.getState().open[project]?.[0]?.saving).toBe(true)

      // Simulate tab close / Mod+W calling autoSaveFile while the first save is still in flight.
      let closeSettled = false
      let closedTab = false
      const closeAttempt = filesMod.autoSaveFile(project, path).then((saved) => {
        closeSettled = true
        if (saved) {
          closedTab = true
          filesMod.closeFileTab(panel, project, path)
        } else if (!filesMod.asksBeforeClose(panel, project, path)) {
          closedTab = true
          filesMod.closeFileTab(panel, project, path)
        }
        return saved
      })

      await flushMicrotasks()
      // Must wait for the pending write rather than resolving true early and discarding the buffer.
      expect(closeSettled).toBe(false)
      expect(closedTab).toBe(false)
      expect(filesMod.getBuffer(project, path)?.state.sliceDoc()).toBe('unsaved edit')

      // Fail the in-flight write: close must keep the buffer and trigger the save-changes prompt.
      write.reject(new Error('disk full'))
      expect(await firstAutoSave).toBe(false)
      expect(await closeAttempt).toBe(false)

      expect(closedTab).toBe(false)
      expect(filesMod.getBuffer(project, path)?.state.sliceDoc()).toBe('unsaved edit')
      expect(filesMod.useFilesStore.getState().open[project]?.[0]?.dirty).toBe(true)
      expect(filesMod.useFilesStore.getState().pending).toEqual({
        projectPath: project,
        panel,
        path,
      })
      expect(filesMod.unsavedFiles()).toEqual([{ projectPath: project, path }])
    })

    it('re-saves edits typed during an in-flight autosave before resolving true', async () => {
      const filesMod = await import('./files')

      const project = '/project'
      const panel = 's1'
      const path = 'draft.txt'
      const write1 = deferred<{ version: string; size: number }>()
      const write2 = deferred<{ version: string; size: number }>()
      const writtenTexts: string[] = []

      hostMock.mockImplementation((method: string, params?: { text?: string }) => {
        if (method === 'files.read') return Promise.resolve(makeTextContent(path, 'v0', 'v0'))
        if (method === 'files.write') {
          writtenTexts.push(params?.text ?? '')
          return writtenTexts.length === 1 ? write1.promise : write2.promise
        }
        return Promise.resolve(undefined)
      })

      filesMod.notePanel(panel, project)
      filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      await flushMicrotasks()

      const buffer = {
        path,
        version: 'v0',
        base: EditorState.create({ doc: 'v0' }).doc,
        state: EditorState.create({ doc: 'edit-1' }),
        scroll: null,
        jumped: 0,
      }
      filesMod.putBuffer(project, buffer)
      filesMod.setDirty(project, path, true)

      const firstSave = filesMod.autoSaveFile(project, path)
      // Additional typing occurs while write1 is still pending.
      buffer.state = EditorState.create({ doc: 'edit-2' })

      let closeResolved = false
      const closeSave = filesMod.autoSaveFile(project, path).then((ok) => {
        closeResolved = true
        return ok
      })

      // First write succeeds, but buffer still has edit-2 so autoSaveFile must run a second write.
      write1.resolve({ version: 'v1', size: 6 })
      await flushMicrotasks()
      expect(writtenTexts).toEqual(['edit-1', 'edit-2'])
      expect(closeResolved).toBe(false)

      write2.resolve({ version: 'v2', size: 6 })
      expect(await firstSave).toBe(true)
      expect(await closeSave).toBe(true)
      expect(filesMod.useFilesStore.getState().open[project]?.[0]?.dirty).toBe(false)
      expect(filesMod.useFilesStore.getState().open[project]?.[0]?.content).toMatchObject({
        kind: 'text',
        text: 'edit-2',
        version: 'v2',
      })
    })

    it('returns false without writing when a dirty file has an unresolved disk conflict', async () => {
      const filesMod = await import('./files')

      const project = '/project'
      const path = 'conflict.txt'
      hostMock.mockImplementation((method: string) => {
        if (method === 'files.read') return Promise.resolve(makeTextContent(path, 'disk-v2', 'v2'))
        return Promise.resolve(undefined)
      })

      filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      await flushMicrotasks()

      filesMod.putBuffer(project, {
        path,
        version: 'v0',
        base: EditorState.create({ doc: 'v0' }).doc,
        state: EditorState.create({ doc: 'local-edit' }),
        scroll: null,
        jumped: 0,
      })
      filesMod.setDirty(project, path, true)
      filesMod.readAgain(project, path)
      await flushMicrotasks()

      expect(filesMod.useFilesStore.getState().open[project]?.[0]?.changedOnDisk).toBe(true)
      hostMock.mockClear()

      expect(await filesMod.autoSaveFile(project, path)).toBe(false)
      expect(hostMock).not.toHaveBeenCalled()
    })
  })

  describe('files store read generation guard (#5992)', () => {
    it('discards an older file read that resolves after a save installs a newer version', async () => {
      const filesMod = await import('./files')
      const viewMod = await import('./view')

      const project = '/project'
      const panel = 's1'
      const path = 'app.ts'
      const initialRead = deferred<FileContent>()
      const staleRead = deferred<FileContent>()
      const refreshRead = deferred<FileContent>()
      let readCall = 0

      hostMock.mockImplementation((method: string) => {
        if (method === 'files.read') {
          readCall++
          if (readCall === 1) return initialRead.promise
          if (readCall === 2) return staleRead.promise
          return refreshRead.promise
        }
        if (method === 'files.write') {
          return Promise.resolve({ version: 'v1', size: 11 })
        }
        return Promise.resolve(undefined)
      })

      filesMod.notePanel(panel, project)
      viewMod.openFileTab(panel, { kind: 'file', id: path })
      filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      initialRead.resolve(makeTextContent(path, 'const v = 0', 'v0'))
      await flushMicrotasks()

      filesMod.putBuffer(project, {
        path,
        version: 'v0',
        base: EditorState.create({ doc: 'const v = 0' }).doc,
        state: EditorState.create({ doc: 'const v = 1' }),
        scroll: null,
        jumped: 0,
      })
      filesMod.setDirty(project, path, true)

      // Start a read before saving and keep its response pending.
      filesMod.readAgain(project, path)
      expect(readCall).toBe(2)

      // Save succeeds and installs version v1.
      expect(await filesMod.saveFile(project, path)).toBe(true)
      expect(filesMod.useFilesStore.getState().open[project]?.[0]?.content).toMatchObject({
        kind: 'text',
        text: 'const v = 1',
        version: 'v1',
      })

      // Trigger a post-save refresh read and let it resolve first with v1.
      filesMod.refreshFiles(project)
      expect(readCall).toBe(3)
      refreshRead.resolve(makeTextContent(path, 'const v = 1', 'v1'))
      await flushMicrotasks()

      // Resolve the older pre-save v0 read last: it must be discarded.
      staleRead.resolve(makeTextContent(path, 'const v = 0', 'v0'))
      await flushMicrotasks()

      const openFile = filesMod.useFilesStore.getState().open[project]?.[0]
      expect(openFile?.dirty).toBe(false)
      expect(openFile?.content).toMatchObject({
        kind: 'text',
        text: 'const v = 1',
        version: 'v1',
      })
    })

    it('discards a stale read error after a newer save or close/reopen', async () => {
      const filesMod = await import('./files')
      const viewMod = await import('./view')

      const project = '/project'
      const panel = 's1'
      const path = 'reopen.ts'
      const read1 = deferred<FileContent>()
      const read2 = deferred<FileContent>()
      let calls = 0

      hostMock.mockImplementation((method: string) => {
        if (method === 'files.read') {
          calls++
          return calls === 1 ? read1.promise : read2.promise
        }
        return Promise.resolve(undefined)
      })

      filesMod.notePanel(panel, project)
      viewMod.openFileTab(panel, { kind: 'file', id: path })
      filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      expect(calls).toBe(1)

      // Close and reopen while read1 is still in flight.
      filesMod.closeFileTab(panel, project, path)
      viewMod.openFileTab(panel, { kind: 'file', id: path })
      filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      expect(calls).toBe(2)

      read2.resolve(makeTextContent(path, 'fresh', 'v2'))
      await flushMicrotasks()
      read1.reject(new Error('transient read error'))
      await flushMicrotasks()

      const openFile = filesMod.useFilesStore.getState().open[project]?.[0]
      expect(openFile?.error).toBeNull()
      expect(openFile?.content).toMatchObject({ kind: 'text', text: 'fresh', version: 'v2' })
    })
  })

  describe('files store working-tree diff generation guard (#6016)', () => {
    it('discards an older working-tree diff read and stale errors once a newer read starts', async () => {
      const filesMod = await import('./files')
      const viewMod = await import('./view')

      const project = '/project'
      const panel = 's1'
      const target = {
        path: 'src/index.ts',
        oldPath: null,
        ref: null,
        projectFile: 'src/index.ts',
      }
      const key = filesMod.diffKey(project, filesMod.diffId(target))
      const diff1 = deferred<FileDiff>()
      const diff2 = deferred<FileDiff>()
      const diff3 = deferred<FileDiff>()
      let calls = 0

      hostMock.mockImplementation((method: string) => {
        if (method === 'git.fileDiff') {
          calls++
          if (calls === 1) return diff1.promise
          if (calls === 2) return diff2.promise
          return diff3.promise
        }
        return Promise.resolve(undefined)
      })

      filesMod.notePanel(panel, project)
      viewMod.openDoc(panel, {
        kind: 'diff',
        id: filesMod.diffId(target),
        ...target,
      })
      filesMod.showOpenDiff(project, target)
      expect(calls).toBe(1)

      // Trigger a second overlapping working-tree diff read via refreshFiles.
      filesMod.refreshFiles(project)
      expect(calls).toBe(2)

      // Newer diff resolves first, older diff resolves last.
      const newer = makeDiff(target.path, '@@ -1 +1 @@\n-old\n+new-v2\n')
      const older = makeDiff(target.path, '@@ -1 +1 @@\n-old\n+old-v1\n')
      diff2.resolve(newer)
      await flushMicrotasks()
      expect(filesMod.useFilesStore.getState().diffs[key]).toEqual({ result: newer, error: null })

      diff1.resolve(older)
      await flushMicrotasks()
      expect(filesMod.useFilesStore.getState().diffs[key]).toEqual({ result: newer, error: null })

      // Start a third read whose failure arrives after a fourth newer read already succeeded.
      const diff4 = deferred<FileDiff>()
      hostMock.mockImplementation((method: string) => {
        if (method === 'git.fileDiff') {
          calls++
          if (calls === 3) return diff3.promise
          return diff4.promise
        }
        return Promise.resolve(undefined)
      })
      filesMod.showOpenDiff(project, target)
      expect(calls).toBe(3)
      filesMod.refreshFiles(project)
      expect(calls).toBe(4)

      const newest = makeDiff(target.path, '@@ -1 +1 @@\n-old\n+new-v3\n')
      diff4.resolve(newest)
      await flushMicrotasks()
      diff3.reject(new Error('stale diff failure'))
      await flushMicrotasks()
      expect(filesMod.useFilesStore.getState().diffs[key]).toEqual({ result: newest, error: null })

      // Close the diff tab while a fifth read is pending; its late failure must not resurrect it.
      const diff5 = deferred<FileDiff>()
      hostMock.mockImplementation((method: string) => {
        if (method === 'git.fileDiff') {
          calls++
          return diff5.promise
        }
        return Promise.resolve(undefined)
      })
      filesMod.showOpenDiff(project, target)
      expect(calls).toBe(5)
      filesMod.closeFileDoc(panel, project, {
        kind: 'diff',
        id: filesMod.diffId(target),
        ...target,
        preview: false,
      })
      expect(filesMod.useFilesStore.getState().diffs[key]).toBeUndefined()

      diff5.reject(new Error('closed diff failure'))
      await flushMicrotasks()
      expect(filesMod.useFilesStore.getState().diffs[key]).toBeUndefined()
    })
  })

  describe('composer cancel-restore attachment reconciliation (#5993)', () => {
    it('inserts only clones whose pending placeholder remains and releases removed clones', async () => {
      const attachmentsMod = await import('@renderer/features/session/composer/attachments')
      const draftsMod = await import('@renderer/features/session/composer/drafts')
      const storeMod = await import('./attachments')

      const draft = 'session-cancel-1'
      const readA = deferred<{ mimeType: string; bytes: ArrayBuffer }>()
      const readB = deferred<{ mimeType: string; bytes: ArrayBuffer }>()
      const removedIds: string[] = []

      const makeAttachment = (id: string, name: string): Attachment => ({
        id,
        type: 'text',
        name,
        mimeType: 'text/plain',
        size: 12,
        thumb: null,
        uri: null,
        sent: 'inline',
        blob: null,
      })

      const sourceA = {
        attachment: makeAttachment('orig-a', 'first.txt'),
        pixels: null,
        scaled: null,
      }
      const sourceB = {
        attachment: makeAttachment('orig-b', 'second.txt'),
        pixels: null,
        scaled: null,
      }

      hostMock.mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === 'attachments.read') {
          return params?.id === 'orig-a' ? readA.promise : readB.promise
        }
        if (method === 'attachments.add') {
          const source = params?.source as { name: string }
          const id = source.name === 'first.txt' ? 'clone-a' : 'clone-b'
          return Promise.resolve(makeAttachment(id, source.name))
        }
        if (method === 'attachments.remove') {
          removedIds.push(String(params?.id))
          return Promise.resolve(undefined)
        }
        if (method === 'attachments.held') {
          return Promise.resolve([])
        }
        return Promise.resolve(undefined)
      })

      // Activate global draft persistence subscription just like production boot.
      await attachmentsMod.restoreDraftAttachments()

      const clone = attachmentsMod.cloneSentAttachmentsForRestore(
        draft,
        [sourceA, sourceB],
        null,
        '/project',
      )
      const onSkipped = vi.fn()
      attachmentsMod.attachClonedRestoreToDraft(draft, [sourceA, sourceB], clone, onSkipped)

      const placeholders = storeMod.draftAttachments(draft)
      expect(placeholders).toHaveLength(2)
      expect(placeholders.map((item) => item.name)).toEqual(['first.txt', 'second.txt'])
      expect(placeholders.every((item) => item.status === 'adding')).toBe(true)

      // Remove the first pending placeholder before cloning finishes.
      attachmentsMod.removeAttachment(draft, placeholders[0]!.key)
      expect(storeMod.draftAttachments(draft).map((item) => item.name)).toEqual(['second.txt'])

      // Resolve cloning for both attachments.
      readA.resolve({ mimeType: 'text/plain', bytes: new TextEncoder().encode('AAA').buffer })
      readB.resolve({ mimeType: 'text/plain', bytes: new TextEncoder().encode('BBB').buffer })
      await clone.promise
      await flushMicrotasks()

      // Only the kept attachment is restored in memory and persisted to draft storage.
      const finalItems = storeMod.draftAttachments(draft)
      expect(finalItems).toHaveLength(1)
      expect(finalItems[0]?.status).toBe('ready')
      expect(finalItems[0]?.name).toBe('second.txt')
      expect(finalItems[0]?.attachment?.id).toBe('clone-b')
      expect(draftsMod.readDraftAttachments(draft).map((item) => item.attachment.id)).toEqual([
        'clone-b',
      ])

      // Unused clone for the removed placeholder is explicitly released; kept clone is not.
      expect(removedIds).toEqual(['clone-a'])
      expect(onSkipped).not.toHaveBeenCalled()
    })

    it('reports skipped count only for remaining failed placeholders and releases all when all removed', async () => {
      const attachmentsMod = await import('@renderer/features/session/composer/attachments')
      const storeMod = await import('./attachments')

      const removedIds: string[] = []
      const makeAttachment = (id: string, name: string): Attachment => ({
        id,
        type: 'text',
        name,
        mimeType: 'text/plain',
        size: 8,
        thumb: null,
        uri: null,
        sent: 'inline',
        blob: null,
      })

      hostMock.mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === 'attachments.remove') {
          removedIds.push(String(params?.id))
          return Promise.resolve(undefined)
        }
        return Promise.resolve(undefined)
      })

      const sourceA = {
        attachment: makeAttachment('orig-1', 'one.txt'),
        pixels: null,
        scaled: null,
      }
      const sourceB = {
        attachment: makeAttachment('orig-2', 'two.txt'),
        pixels: null,
        scaled: null,
      }
      const sourceC = {
        attachment: makeAttachment('orig-3', 'three.txt'),
        pixels: null,
        scaled: null,
      }
      const cloneA = {
        attachment: makeAttachment('clone-1', 'one.txt'),
        pixels: null,
        scaled: null,
      }
      const cloneC = {
        attachment: makeAttachment('clone-3', 'three.txt'),
        pixels: null,
        scaled: null,
      }

      const d1 =
        deferred<
          import('@renderer/features/session/composer/attachments').ClonedAttachmentsResult
        >()
      const onSkipped = vi.fn()
      attachmentsMod.attachClonedRestoreToDraft(
        'session-partial',
        [sourceA, sourceB, sourceC],
        { settled: () => null, promise: d1.promise },
        onSkipped,
      )
      const [p1, , p3] = storeMod.draftAttachments('session-partial')
      // User removes p1; p2 remains and fails to clone; p3 remains and succeeds.
      attachmentsMod.removeAttachment('session-partial', p1!.key)

      d1.resolve({ restored: [cloneA, cloneC], byIndex: [cloneA, null, cloneC], skipped: 1 })
      await flushMicrotasks()

      const finalItems = storeMod.draftAttachments('session-partial')
      expect(finalItems).toHaveLength(1)
      expect(finalItems[0]?.key).toBe(p3!.key)
      expect(finalItems[0]?.attachment?.id).toBe('clone-3')
      expect(removedIds).toEqual(['clone-1'])
      expect(onSkipped).toHaveBeenCalledWith(1)

      // Second draft: user removes all pending placeholders -> all clones released, no skip toast.
      removedIds.length = 0
      const cloneD = {
        attachment: makeAttachment('clone-4', 'one.txt'),
        pixels: null,
        scaled: null,
      }
      const cloneE = {
        attachment: makeAttachment('clone-5', 'three.txt'),
        pixels: null,
        scaled: null,
      }
      const d2 =
        deferred<
          import('@renderer/features/session/composer/attachments').ClonedAttachmentsResult
        >()
      const onSkippedAllRemoved = vi.fn()
      attachmentsMod.attachClonedRestoreToDraft(
        'session-cleared',
        [sourceA, sourceC],
        { settled: () => null, promise: d2.promise },
        onSkippedAllRemoved,
      )
      for (const item of storeMod.draftAttachments('session-cleared')) {
        attachmentsMod.removeAttachment('session-cleared', item.key)
      }
      d2.resolve({ restored: [cloneD, cloneE], byIndex: [cloneD, cloneE], skipped: 0 })
      await flushMicrotasks()

      expect(storeMod.draftAttachments('session-cleared')).toEqual([])
      expect(removedIds).toEqual(['clone-4', 'clone-5'])
      expect(onSkippedAllRemoved).not.toHaveBeenCalled()
    })
  })

  describe('threads store eviction snapshot race (#5994)', () => {
    it('discards a late snapshot for an evicted unwatched replica and fetches fresh history on reentry', async () => {
      kettuClient = 'web'
      const threadsMod = await import('./threads')

      const openA1 = deferred<SessionSnapshot>()
      const openA2 = deferred<SessionSnapshot>()
      let openACalls = 0
      const unwatched: string[] = []

      hostMock.mockImplementation((method: string, params?: { sessionId?: string }) => {
        const id = params?.sessionId ?? ''
        if (method === 'sessions.unwatch') {
          unwatched.push(id)
          return Promise.resolve(undefined)
        }
        if (method === 'sessions.watch') {
          return Promise.resolve(undefined)
        }
        if (method === 'sessions.open') {
          if (id === 'A') {
            openACalls++
            return openACalls === 1 ? openA1.promise : openA2.promise
          }
          return Promise.resolve(makeSnapshot(id, 1))
        }
        return Promise.resolve(undefined)
      })

      // Open session A and leave its initial snapshot pending.
      threadsMod.keepWatched(['A'])
      void threadsMod.focusSession('A')
      expect(openACalls).toBe(1)
      expect(threadsMod.useThreadsStore.getState().replicas['A']?.status).toBe('loading')

      // Switch through B and C so web's KEEP_WATCHED_WEB=1 evicts and unwatches A.
      threadsMod.keepWatched(['B'])
      void threadsMod.focusSession('B')
      threadsMod.keepWatched(['C'])
      void threadsMod.focusSession('C')
      await flushMicrotasks()

      expect(unwatched).toContain('A')
      expect(threadsMod.useThreadsStore.getState().replicas['A']).toBeUndefined()

      // Resolve A's original seq 1 snapshot late: must NOT resurrect A in ready state.
      openA1.resolve(makeSnapshot('A', 1, 'stale-v1'))
      await flushMicrotasks()
      expect(threadsMod.useThreadsStore.getState().replicas['A']).toBeUndefined()

      // Re-enter A after host advanced to seq 2: must issue a fresh snapshot open and load seq 2.
      threadsMod.keepWatched(['A'])
      const reentry = threadsMod.focusSession('A')
      expect(openACalls).toBe(2)

      openA2.resolve(makeSnapshot('A', 2, 'fresh-v2'))
      await reentry
      await flushMicrotasks()

      const replica = threadsMod.useThreadsStore.getState().replicas['A']
      expect(replica?.status).toBe('ready')
      expect(replica?.seq).toBe(2)
      expect(replica?.state?.session.title).toBe('fresh-v2')
    })

    it('discards a pre-eviction snapshot even when the session is refocused before it settles', async () => {
      kettuClient = 'web'
      const threadsMod = await import('./threads')

      const openA1 = deferred<SessionSnapshot>()
      const openA2 = deferred<SessionSnapshot>()
      let openACalls = 0

      hostMock.mockImplementation((method: string, params?: { sessionId?: string }) => {
        const id = params?.sessionId ?? ''
        if (method === 'sessions.open') {
          if (id === 'A') {
            openACalls++
            return openACalls === 1 ? openA1.promise : openA2.promise
          }
          return Promise.resolve(makeSnapshot(id, 1))
        }
        return Promise.resolve(undefined)
      })

      threadsMod.keepWatched(['A'])
      void threadsMod.focusSession('A')
      threadsMod.keepWatched(['B'])
      void threadsMod.focusSession('B')
      threadsMod.keepWatched(['C'])
      void threadsMod.focusSession('C')
      await flushMicrotasks()
      expect(threadsMod.useThreadsStore.getState().replicas['A']).toBeUndefined()

      // Immediately return to A while openA1 is STILL pending: must start openA2.
      threadsMod.keepWatched(['A'])
      const reentry = threadsMod.focusSession('A')
      expect(openACalls).toBe(2)

      // Resolving openA2 first then openA1 last must keep seq 2.
      openA2.resolve(makeSnapshot('A', 2, 'fresh-v2'))
      await reentry
      openA1.resolve(makeSnapshot('A', 1, 'stale-v1'))
      await flushMicrotasks()

      expect(threadsMod.useThreadsStore.getState().replicas['A']?.seq).toBe(2)
      expect(threadsMod.useThreadsStore.getState().replicas['A']?.state?.session.title).toBe(
        'fresh-v2',
      )

      // A late rejection from an evicted session's snapshot must not resurrect an error replica.
      const openD1 = deferred<SessionSnapshot>()
      hostMock.mockImplementation((method: string, params?: { sessionId?: string }) => {
        const id = params?.sessionId ?? ''
        if (method === 'sessions.open') {
          return id === 'D' ? openD1.promise : Promise.resolve(makeSnapshot(id, 1))
        }
        return Promise.resolve(undefined)
      })
      threadsMod.keepWatched(['D'])
      void threadsMod.focusSession('D')
      threadsMod.keepWatched(['E'])
      void threadsMod.focusSession('E')
      threadsMod.keepWatched(['F'])
      void threadsMod.focusSession('F')
      await flushMicrotasks()
      expect(threadsMod.useThreadsStore.getState().replicas['D']).toBeUndefined()

      openD1.reject(new Error('late snapshot error'))
      await flushMicrotasks()
      expect(threadsMod.useThreadsStore.getState().replicas['D']).toBeUndefined()
    })

    it('discards late snapshot resolutions and rejections after forgetSession', async () => {
      const threadsMod = await import('./threads')

      const openResolve = deferred<SessionSnapshot>()
      const openReject = deferred<SessionSnapshot>()

      hostMock.mockImplementation((method: string, params?: { sessionId?: string }) => {
        if (method === 'sessions.open') {
          return params?.sessionId === 'S-ok' ? openResolve.promise : openReject.promise
        }
        return Promise.resolve(undefined)
      })

      void threadsMod.focusSession('S-ok')
      void threadsMod.focusSession('S-err')
      expect(threadsMod.useThreadsStore.getState().replicas['S-ok']?.status).toBe('loading')
      expect(threadsMod.useThreadsStore.getState().replicas['S-err']?.status).toBe('loading')

      threadsMod.forgetSession('S-ok')
      threadsMod.forgetSession('S-err')

      openResolve.resolve(makeSnapshot('S-ok', 1))
      openReject.reject(new Error('session deleted'))
      await flushMicrotasks()

      expect(threadsMod.useThreadsStore.getState().replicas['S-ok']).toBeUndefined()
      expect(threadsMod.useThreadsStore.getState().replicas['S-err']).toBeUndefined()
    })
  })
})
