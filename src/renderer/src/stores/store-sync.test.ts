import { EditorState } from '@codemirror/state'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  AgentStatus,
  ArchivedSessionItem,
  ArchivedSessionsPage,
  ArchivedSessionsStats,
  HostParams,
  Project,
  SessionSummary,
} from '@shared/agent-host'
import type { BotRequest, BotView } from '@shared/bots'
import type { FileContent } from '@shared/files'
import type { FileDiff } from '@shared/git'
import type { RoutineView } from '@shared/routines'
import { resolveRoutineBot } from '@shared/routine-bot'
import { ATTACHMENT_LIMIT } from '@shared/attachments'
import type {
  AgentId,
  Attachment,
  ConfigOption,
  HarnessId,
  SessionSnapshot,
  ThreadEntry,
  ThreadState,
  ToolEntry,
  UserContent,
} from '@shared/thread'
import type { TaskView } from '@shared/workflow'

const hostMock = vi.fn()
const hostAtMock = vi.fn()
const terminalsMock = vi.fn()
const terminalsAtMock = vi.fn()
const notifyTerminalMock = vi.fn()
const toastMock = vi.fn()
const attachmentHosts = new Map<string, string>()
const terminalHosts = new Map<string, string>()
const sessionHosts = new Map<string, string>()
const routineHosts = new Map<string, string>()
const ownRoutines = new Set<string>()
const taskHosts = new Map<string, string>()
const ownBots = new Set<string>()
const remoteBotHosts = new Map<string, Set<string>>()
const botRequestHosts = new Map<string, string>()

const BOT_HOST_PREFIX = 'kettu-host:'

function mockRawBotId(botId: string): string {
  let cur = botId
  while (cur.startsWith(BOT_HOST_PREFIX)) {
    const sep = cur.indexOf(':', BOT_HOST_PREFIX.length)
    if (sep <= BOT_HOST_PREFIX.length || sep + 1 >= cur.length) break
    cur = cur.slice(sep + 1)
  }
  return cur
}

function mockHostOfBotKey(botId: string): string | null {
  if (!botId.startsWith(BOT_HOST_PREFIX)) return null
  const sep = botId.indexOf(':', BOT_HOST_PREFIX.length)
  if (sep <= BOT_HOST_PREFIX.length || sep + 1 >= botId.length) return null
  return botId.slice(BOT_HOST_PREFIX.length, sep)
}

function mockBotKey(hostId: string | null, rawId: string): string {
  const raw = mockRawBotId(rawId)
  return hostId === null ? raw : `${BOT_HOST_PREFIX}${hostId}:${raw}`
}

function mockBotHost(id: string): string | null {
  const embedded = mockHostOfBotKey(id)
  if (embedded !== null) return embedded
  if (ownBots.has(id)) return null
  const hosts = remoteBotHosts.get(id)
  if (hosts && hosts.size === 1) return hosts.values().next().value ?? null
  return null
}

vi.mock('@renderer/components/ui/toast', () => ({
  toast: (...args: unknown[]) => toastMock(...args),
  undoToast: vi.fn(),
  showToast: vi.fn(),
  dismissToast: vi.fn(),
  lastingToast: vi.fn(),
  progressToast: vi.fn(),
  eventToast: vi.fn(),
  noticeToast: vi.fn(),
}))

vi.mock('@renderer/lib/host', () => ({
  host: (method: string, params?: unknown) => hostMock(method, params),
  hostAt: (hostId: string | null, method: string, params?: unknown) =>
    hostAtMock(hostId, method, params),
  terminals: (method: string, params?: unknown) => terminalsMock(method, params),
  terminalsAt: (hostId: string | null, method: string, params?: unknown) =>
    terminalsAtMock(hostId, method, params),
  notifyTerminal: (method: string, params?: unknown) => notifyTerminalMock(method, params),
  terminalHost: (id: string) => terminalHosts.get(id) ?? null,
  errorCode: (error: unknown) =>
    error && typeof error === 'object' && 'code' in error
      ? String((error as { code?: unknown }).code)
      : undefined,
  errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  isWindowRevokedError: () => false,
  artifactHost: () => null,
  learnArtifactHost: () => {},
  sessionHost: (id: string) => sessionHosts.get(id) ?? null,
  learnSessionHosts: () => {},
  routineHost: (id: string) => routineHosts.get(id) ?? null,
  learnRoutineHost: (id: string, hostId: string | null) => {
    if (hostId === null) {
      ownRoutines.add(id)
      routineHosts.delete(id)
      return true
    }
    if (ownRoutines.has(id)) return false
    routineHosts.set(id, hostId)
    return true
  },
  learnAgentInboxHost: () => {},
  botHost: (id: string) => mockBotHost(id),
  botWorkspaceHost: () => null,
  botKey: (hostId: string | null, rawId: string) => mockBotKey(hostId, rawId),
  botRequestHost: (id: string) => botRequestHosts.get(id) ?? null,
  learnBotRequestHost: (id: string, hostId: string | null) => {
    if (hostId === null) botRequestHosts.delete(id)
    else botRequestHosts.set(id, hostId)
  },
  forgetBotHost: (id: string, hostId: string | null) => {
    const embedded = mockHostOfBotKey(id)
    if (embedded !== null && embedded !== hostId) return
    const raw = mockRawBotId(id)
    if (!raw) return
    if (hostId === null) {
      ownBots.delete(raw)
      return
    }
    const hosts = remoteBotHosts.get(raw)
    if (!hosts) return
    hosts.delete(hostId)
    if (hosts.size === 0) remoteBotHosts.delete(raw)
  },
  fromHost: (_hostId: string | null, value: string) => value,
  hasBotOnHost: (id: string, hostId: string | null) => {
    const embedded = mockHostOfBotKey(id)
    if (embedded !== null && embedded !== hostId) return false
    const raw = mockRawBotId(id)
    if (!raw) return false
    if (hostId === null) return ownBots.has(raw)
    return remoteBotHosts.get(raw)?.has(hostId) ?? false
  },
  hostOfBotKey: (id: string) => mockHostOfBotKey(id),
  learnBotHost: (id: string, hostId: string | null) => {
    const embedded = mockHostOfBotKey(id)
    if (embedded !== null && embedded !== hostId) return false
    const raw = mockRawBotId(id)
    if (!raw) return false
    if (hostId === null) {
      ownBots.add(raw)
      return true
    }
    let hosts = remoteBotHosts.get(raw)
    if (!hosts) {
      hosts = new Set()
      remoteBotHosts.set(raw, hosts)
    }
    hosts.add(hostId)
    return true
  },
  attachmentHost: (id: string) => attachmentHosts.get(id) ?? null,
  learnAttachmentHost: (id: string, hostId: string | null) => {
    if (hostId === null) attachmentHosts.delete(id)
    else attachmentHosts.set(id, hostId)
  },
  taskHost: (id: string) => taskHosts.get(id) ?? null,
  learnTaskHost: (id: string, hostId: string | null) => {
    if (hostId === null) taskHosts.delete(id)
    else taskHosts.set(id, hostId)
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

describe('renderer store async synchronization races', { timeout: 20_000 }, () => {
  let setUnsavedMock: ReturnType<typeof vi.fn>
  let kettuClient: 'desktop' | 'web'

  beforeEach(() => {
    vi.useFakeTimers()
    vi.resetModules()
    hostMock.mockReset()
    hostAtMock.mockReset()
    terminalsMock.mockReset()
    terminalsAtMock.mockReset()
    notifyTerminalMock.mockReset()
    toastMock.mockReset()
    attachmentHosts.clear()
    terminalHosts.clear()
    sessionHosts.clear()
    routineHosts.clear()
    ownRoutines.clear()
    taskHosts.clear()
    ownBots.clear()
    remoteBotHosts.clear()
    botRequestHosts.clear()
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

  describe('mixed line endings in CodeMirror editor buffer and save (#7248)', () => {
    async function createTrackedEditor(raw: string) {
      const { Text } = await import('@codemirror/state')
      const { history } = await import('@codemirror/commands')
      const lineBreaksMod = await import('@renderer/features/files/code-editor-line-breaks')
      const { splitEditorText } = await import('@renderer/features/files/editor-text')
      const parsed = splitEditorText(raw)
      const state = EditorState.create({
        doc: Text.of(parsed.lines),
        extensions: [history(), lineBreaksMod.createLineBreaksExtension(parsed)],
      })
      return { state, baseDoc: state.doc, baseBreaks: parsed.breaks, lineBreaksMod }
    }

    it('splits mixed CRLF+LF into 4 physical lines, jumps to line 3, quotes single lines cleanly, and round-trips unmodified bytes', async () => {
      const raw = 'one\r\ntwo\nthree\r\nfour'
      const { state, baseDoc, baseBreaks, lineBreaksMod } = await createTrackedEditor(raw)
      const { fileQuote, lineRef, linesPassage, selectedPassage } =
        await import('@renderer/features/files/file-quote')

      expect(state.doc.lines).toBe(4)
      expect(state.doc.toJSON()).toEqual(['one', 'two', 'three', 'four'])

      // Jumping to search result line 3 lands at the start of "three", not "four".
      const line3 = state.doc.line(3)
      expect(line3.text).toBe('three')
      expect(state.doc.lineAt(line3.from).number).toBe(3)

      // Single-line gutter review references stay strictly on the single physical line.
      const line2Passage = linesPassage(state.doc, 2, 2)
      expect(line2Passage).toEqual({ lines: [2, 2], text: 'two' })
      expect(lineRef('sample.txt', line2Passage!.lines!)).toBe('sample.txt#L2')
      expect(fileQuote('sample.txt', line2Passage!)).toBe(
        '`sample.txt#L2`\n```txt startLine=2\ntwo\n```',
      )

      const line3Passage = linesPassage(state.doc, 3, 3)
      expect(line3Passage).toEqual({ lines: [3, 3], text: 'three' })
      expect(selectedPassage(state.doc, line3.from, line3.to)).toEqual({
        lines: [3, 3],
        text: 'three',
      })

      // Unmodified buffer is clean and serializes back to the exact disk bytes.
      expect(lineBreaksMod.isEditorStateDirty(state, baseDoc, baseBreaks)).toBe(false)
      expect(lineBreaksMod.serializeEditorState(state)).toBe(raw)
    })

    it('round-trips uniform CRLF, LF, CR and mixed LF+CRLF cleanly with primary endings for new lines', async () => {
      for (const { raw, expectedNewBreak } of [
        { raw: 'one\r\ntwo\r\nthree\r\nfour', expectedNewBreak: '\r\n' },
        { raw: 'one\ntwo\nthree\nfour', expectedNewBreak: '\n' },
        { raw: 'one\rtwo\rthree', expectedNewBreak: '\r' },
        { raw: 'one\ntwo\r\nthree\nfour', expectedNewBreak: '\n' },
      ]) {
        const { state, baseDoc, baseBreaks, lineBreaksMod } = await createTrackedEditor(raw)
        expect(lineBreaksMod.isEditorStateDirty(state, baseDoc, baseBreaks)).toBe(false)
        expect(lineBreaksMod.serializeEditorState(state)).toBe(raw)
        expect(state.doc.line(2).text).toBe('two')

        // Pressing Enter at EOF appends the file's primary line ending.
        const next = state.update({
          changes: { from: state.doc.length, insert: '\nfive' },
        }).state
        expect(lineBreaksMod.isEditorStateDirty(next, baseDoc, baseBreaks)).toBe(true)
        expect(lineBreaksMod.serializeEditorState(next)).toBe(`${raw}${expectedNewBreak}five`)
      }
    })

    it('preserves untouched mixed line endings on edits, Enter+Backspace, and undo/redo', async () => {
      const { insertNewline, redo, undo } = await import('@codemirror/commands')
      const raw = 'one\r\ntwo\nthree\r\nfour'
      const { baseDoc, baseBreaks, lineBreaksMod } = await createTrackedEditor(raw)
      let { state } = await createTrackedEditor(raw)
      const dispatch = (tr: import('@codemirror/state').Transaction) => {
        state = tr.state
      }
      const backspace = () => {
        const head = state.selection.main.head
        state = state.update({
          changes: { from: head - 1, to: head, insert: '' },
          selection: { anchor: head - 1 },
          userEvent: 'delete.backward',
        }).state
      }

      // Editing inside line 3 preserves every original line break.
      const line3 = state.doc.line(3)
      state = state.update({
        changes: { from: line3.from, to: line3.to, insert: 'THREE' },
      }).state
      expect(lineBreaksMod.serializeEditorState(state)).toBe('one\r\ntwo\nTHREE\r\nfour')
      expect(undo({ state, dispatch })).toBe(true)
      expect(lineBreaksMod.serializeEditorState(state)).toBe(raw)
      expect(lineBreaksMod.isEditorStateDirty(state, baseDoc, baseBreaks)).toBe(false)

      // Pressing Enter at the end of line 2 ("two\n") keeps line 2's LF intact and gives the new
      // line the primary CRLF ending; immediately pressing Backspace returns to a clean state.
      const endOfTwo = state.doc.line(2).to
      state = state.update({ selection: { anchor: endOfTwo } }).state
      expect(insertNewline({ state, dispatch })).toBe(true)
      expect(lineBreaksMod.serializeEditorState(state)).toBe('one\r\ntwo\n\r\nthree\r\nfour')
      backspace()
      expect(lineBreaksMod.serializeEditorState(state)).toBe(raw)
      expect(lineBreaksMod.isEditorStateDirty(state, baseDoc, baseBreaks)).toBe(false)

      // Typing on the newly inserted line after "two\n" keeps line 2 untouched.
      state = state.update({ selection: { anchor: state.doc.line(2).to } }).state
      expect(insertNewline({ state, dispatch })).toBe(true)
      state = state.update({
        changes: { from: state.selection.main.from, insert: 'two-b' },
      }).state
      expect(lineBreaksMod.serializeEditorState(state)).toBe('one\r\ntwo\ntwo-b\r\nthree\r\nfour')
      while (undo({ state, dispatch })) {
        if (lineBreaksMod.serializeEditorState(state) === raw) break
      }
      expect(lineBreaksMod.serializeEditorState(state)).toBe(raw)
      expect(lineBreaksMod.isEditorStateDirty(state, baseDoc, baseBreaks)).toBe(false)

      // Deleting the LF break between line 2 and line 3, then undoing and redoing restores exact breaks.
      const break2Pos = state.doc.line(2).to
      state = state.update({
        changes: { from: break2Pos, to: break2Pos + 1, insert: '' },
        userEvent: 'delete.backward',
      }).state
      expect(lineBreaksMod.serializeEditorState(state)).toBe('one\r\ntwothree\r\nfour')
      expect(undo({ state, dispatch })).toBe(true)
      expect(lineBreaksMod.serializeEditorState(state)).toBe(raw)
      expect(lineBreaksMod.isEditorStateDirty(state, baseDoc, baseBreaks)).toBe(false)
      expect(redo({ state, dispatch })).toBe(true)
      expect(lineBreaksMod.serializeEditorState(state)).toBe('one\r\ntwothree\r\nfour')
      expect(undo({ state, dispatch })).toBe(true)
      expect(lineBreaksMod.serializeEditorState(state)).toBe(raw)

      // Deleting the entire document and undoing restores every mixed break.
      state = state.update({
        changes: { from: 0, to: state.doc.length, insert: '' },
        userEvent: 'delete.selection',
      }).state
      expect(lineBreaksMod.serializeEditorState(state)).toBe('')
      expect(undo({ state, dispatch })).toBe(true)
      expect(lineBreaksMod.serializeEditorState(state)).toBe(raw)
      expect(lineBreaksMod.isEditorStateDirty(state, baseDoc, baseBreaks)).toBe(false)

      // Deleting the LF break and manually re-inserting a newline with Enter changes only that
      // break to the primary CRLF, which stays dirty even though doc lines match baseDoc.
      const break2 = state.doc.line(2).to
      state = state.update({
        changes: { from: break2, to: break2 + 1, insert: '' },
        selection: { anchor: break2 },
      }).state
      expect(insertNewline({ state, dispatch })).toBe(true)
      expect(state.doc.eq(baseDoc)).toBe(true)
      expect(lineBreaksMod.serializeEditorState(state)).toBe('one\r\ntwo\r\nthree\r\nfour')
      expect(lineBreaksMod.isEditorStateDirty(state, baseDoc, baseBreaks)).toBe(true)
    })

    it('splits pasted CRLF text cleanly inside an LF file and updates breaks on disk reload', async () => {
      const { state: lfState, lineBreaksMod } = await createTrackedEditor('alpha\nbeta\n')
      const pasted = lfState.update({
        changes: { from: lfState.doc.line(1).to, insert: '\r\nmid\r\nnext' },
      }).state
      expect(pasted.doc.toJSON()).toEqual(['alpha', 'mid', 'next', 'beta', ''])
      expect(lineBreaksMod.serializeEditorState(pasted)).toBe('alpha\nmid\nnext\nbeta\n')

      // Disk reload updating only a line ending syncs breaks cleanly without dirtying the buffer.
      const mixed = await createTrackedEditor('one\r\ntwo\nthree\r\nfour')
      const reloadSpec = lineBreaksMod.createReloadSpec(
        mixed.state.doc,
        'one\r\ntwo\r\nthree\r\nfour',
      )
      expect(reloadSpec.changes).toBeUndefined()
      const reloaded = mixed.state.update({ effects: reloadSpec.effect }).state
      expect(lineBreaksMod.serializeEditorState(reloaded)).toBe('one\r\ntwo\r\nthree\r\nfour')
      expect(
        lineBreaksMod.isEditorStateDirty(
          reloaded,
          reloaded.doc,
          lineBreaksMod.editorLineBreaks(reloaded),
        ),
      ).toBe(false)
    })

    it('saves mixed line endings through files store without rewriting untouched breaks, including concurrent edits', async () => {
      const filesMod = await import('./files')
      const raw = 'one\r\ntwo\nthree\r\nfour'
      const { state, baseDoc, baseBreaks, lineBreaksMod } = await createTrackedEditor(raw)

      const project = '/project'
      const path = 'sample.txt'
      const write1 = deferred<{ version: string; size: number }>()
      const write2 = deferred<{ version: string; size: number }>()
      const writtenTexts: string[] = []

      hostMock.mockImplementation((method: string, params?: { text?: string }) => {
        if (method === 'files.read') return Promise.resolve(makeTextContent(path, raw, 'v0'))
        if (method === 'files.write') {
          writtenTexts.push(params?.text ?? '')
          return writtenTexts.length === 1 ? write1.promise : write2.promise
        }
        return Promise.resolve(undefined)
      })

      filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      await flushMicrotasks()

      let savedBreaks: readonly import('@renderer/features/files/editor-text').LineBreak[] =
        baseBreaks
      const edited1 = state.update({
        changes: { from: state.doc.line(3).from, to: state.doc.line(3).to, insert: 'THREE' },
      }).state
      const buffer: import('./files').Buffer = {
        path,
        version: 'v0',
        base: baseDoc,
        state: edited1,
        serialize: (s) => lineBreaksMod.serializeEditorState(s),
        isDirty: (s, base) => lineBreaksMod.isEditorStateDirty(s, base, savedBreaks),
        markSaved: (s) => {
          savedBreaks = lineBreaksMod.editorLineBreaks(s)
        },
        scroll: null,
        jumped: 0,
      }
      filesMod.putBuffer(project, buffer)
      filesMod.setDirty(project, path, true)

      const saving = filesMod.saveFile(project, path)
      // Simulate another edit arriving while the first save is in flight.
      buffer.state = buffer.state.update({
        changes: { from: buffer.state.doc.line(3).to, insert: '!' },
      }).state

      write1.resolve({ version: 'v1', size: 20 })
      await flushMicrotasks()
      expect(writtenTexts).toEqual(['one\r\ntwo\nTHREE\r\nfour', 'one\r\ntwo\nTHREE!\r\nfour'])

      write2.resolve({ version: 'v2', size: 21 })
      expect(await saving).toBe(true)
      expect(filesMod.useFilesStore.getState().open[project]?.[0]?.dirty).toBe(false)
      expect(buffer.isDirty?.(buffer.state, buffer.base)).toBe(false)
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

    it('keeps visible non-layout live viewers frame-eligible while throttling background replicas', async () => {
      const rafQueue: FrameRequestCallback[] = []
      vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
        rafQueue.push(cb)
        return rafQueue.length
      })
      vi.stubGlobal('cancelAnimationFrame', () => {})

      const threadsMod = await import('./threads')
      hostMock.mockImplementation((method: string, params?: { sessionId?: string }) => {
        if (method === 'sessions.open')
          return Promise.resolve(makeSnapshot(params?.sessionId ?? '', 1))
        return Promise.resolve(undefined)
      })

      threadsMod.keepWatched(['main'])
      await threadsMod.focusSession('main')
      await threadsMod.focusSession('live')
      await threadsMod.focusSession('bg')

      const releaseLive = threadsMod.registerLiveViewer('live')
      const makeAgentPatch = (sessionId: string, seq: number, text: string) => ({
        sessionId,
        seq,
        patches: [
          {
            op: 'entry.add' as const,
            entry: {
              kind: 'agent' as const,
              id: `a-${seq}`,
              markdown: text,
              attachments: [],
              streaming: true,
              at: seq,
            },
          },
        ],
      })

      threadsMod.receiveBatch(makeAgentPatch('main', 2, 'main-stream'))
      threadsMod.receiveBatch(makeAgentPatch('live', 2, 'live-stream'))
      threadsMod.receiveBatch(makeAgentPatch('bg', 2, 'bg-stream'))

      // Run one animation frame: main (pinned) and live (viewer) flush immediately; bg waits for timer.
      const pendingFrames = rafQueue.splice(0, rafQueue.length)
      for (const cb of pendingFrames) cb(16)

      expect(threadsMod.useThreadsStore.getState().replicas['main']?.seq).toBe(2)
      expect(threadsMod.useThreadsStore.getState().replicas['live']?.seq).toBe(2)
      expect(threadsMod.useThreadsStore.getState().replicas['bg']?.seq).toBe(1)

      // Background timer flushes the hidden background session.
      vi.advanceTimersByTime(threadsMod.BACKGROUND_FLUSH_MS)
      expect(threadsMod.useThreadsStore.getState().replicas['bg']?.seq).toBe(2)

      // Once the non-layout viewer unmounts, it drops back to the background timer.
      releaseLive()
      threadsMod.receiveBatch(makeAgentPatch('main', 3, 'main-2'))
      threadsMod.receiveBatch(makeAgentPatch('live', 3, 'live-2'))
      const nextFrames = rafQueue.splice(0, rafQueue.length)
      for (const cb of nextFrames) cb(32)

      expect(threadsMod.useThreadsStore.getState().replicas['main']?.seq).toBe(3)
      expect(threadsMod.useThreadsStore.getState().replicas['live']?.seq).toBe(2)

      vi.advanceTimersByTime(threadsMod.BACKGROUND_FLUSH_MS)
      expect(threadsMod.useThreadsStore.getState().replicas['live']?.seq).toBe(3)
    })
  })

  describe('SessionIndex incremental parity and cache isolation', () => {
    const REMOTE_HOST_A = '0123456789abcdef0123456789abcdef'
    const REMOTE_HOST_B = 'fedcba9876543210fedcba9876543210'

    function mulberry32(seed: number): () => number {
      let a = seed >>> 0
      return () => {
        a = (a + 0x6d2b79f5) >>> 0
        let t = Math.imul(a ^ (a >>> 15), 1 | a)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
      }
    }

    function makeSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
      return {
        id,
        agentId: 'claude-code',
        projectPath: '/proj-a',
        scratch: false,
        title: `Session ${id}`,
        status: 'ready',
        attention: 'none',
        permissionCount: 0,
        createdAt: 100,
        updatedAt: 100,
        parentId: null,
        origin: 'user',
        routine: null,
        description: null,
        missing: false,
        branch: null,
        pr: null,
        cache: null,
        model: null,
        pinnedAt: null,
        archivedAt: null,
        acpSessionId: null,
        ...overrides,
      }
    }

    it('re-evaluates root activity and overview membership when unarchiving a middle child in R -> P -> C', async () => {
      const sessionsMod = await import('./sessions')
      const store = sessionsMod.useSessionsStore.getState()

      const root = makeSummary('R', { status: 'ready', attention: 'none', updatedAt: 10 })
      const parent = makeSummary('P', {
        parentId: 'R',
        archivedAt: 50,
        status: 'ready',
        attention: 'none',
        updatedAt: 20,
      })
      const grandchild = makeSummary('C', {
        parentId: 'P',
        archivedAt: null,
        status: 'running',
        attention: 'unread',
        updatedAt: 30,
      })

      store.upsertMany([root, parent, grandchild])
      const before = sessionsMod.useSessionsStore.getState().byId
      // Prime the index on the initial state.
      expect(sessionsMod.activeActivityTree(before).map((n) => n.summary.id)).toEqual([])
      expect(sessionsMod.activeOverviewTree(before).map((n) => n.summary.id)).toEqual([])

      // Unarchiving idle middle node P exposes active grandchild C under root R.
      store.upsert({ ...parent, archivedAt: null, updatedAt: 40 })
      const afterUnarchive = sessionsMod.useSessionsStore.getState().byId
      const freshUnarchive = { ...afterUnarchive }
      expect(sessionsMod.activeActivityTree(afterUnarchive).map((n) => n.summary.id)).toEqual(
        sessionsMod.activeActivityTree(freshUnarchive).map((n) => n.summary.id),
      )
      expect(sessionsMod.activeActivityTree(afterUnarchive).map((n) => n.summary.id)).toEqual(['R'])
      expect(sessionsMod.activeOverviewTree(afterUnarchive).map((n) => n.summary.id)).toEqual(
        sessionsMod.activeOverviewTree(freshUnarchive).map((n) => n.summary.id),
      )
      expect(sessionsMod.activeOverviewTree(afterUnarchive).map((n) => n.summary.id)).toEqual(['R'])

      // Re-archiving P hides C again so R leaves both trees.
      store.upsert({ ...parent, archivedAt: 60, updatedAt: 60 })
      const afterReArchive = sessionsMod.useSessionsStore.getState().byId
      expect(sessionsMod.activeActivityTree(afterReArchive).map((n) => n.summary.id)).toEqual([])
      expect(sessionsMod.activeOverviewTree(afterReArchive).map((n) => n.summary.id)).toEqual([])
    })

    it('drops ghost remotePersisted entries when a lazy-archive host reconnects', async () => {
      const sessionsMod = await import('./sessions')
      const { onHost } = await import('@renderer/lib/host-paths')
      let lazyOnline = false
      sessionsMod.registerSessionsArchiveBridge({
        hostSupportsLazy: (hostId) => hostId === REMOTE_HOST_A && lazyOnline,
        refreshLocal: async () => [],
        notePresent: () => {},
        scheduleStatsRefresh: () => {},
      })

      const store = sessionsMod.useSessionsStore.getState()
      const archivedA = makeSummary('rem-a', {
        projectPath: onHost(REMOTE_HOST_A, '/repo'),
        archivedAt: 500,
      })
      const archivedB = makeSummary('rem-b', {
        projectPath: onHost(REMOTE_HOST_A, '/repo'),
        archivedAt: 600,
      })
      store.upsertMany([archivedA, archivedB])

      // While host is offline (lazy unsupported), archived remote sessions are persisted.
      expect(
        sessionsMod
          .remotePersistedSummaries(sessionsMod.useSessionsStore.getState().byId)
          .map((s) => s.id)
          .sort(),
      ).toEqual(['rem-a', 'rem-b'])

      // Host reconnects with lazy-archive support enabled.
      lazyOnline = true

      // Removing rem-a and evicting rem-b must clear both from remotePersisted.
      store.remove('rem-a')
      const afterRemove = sessionsMod.useSessionsStore.getState().byId
      expect(sessionsMod.remotePersistedSummaries(afterRemove).map((s) => s.id)).toEqual(['rem-b'])

      store.evictArchivedSubtree('rem-b')
      const afterEvict = sessionsMod.useSessionsStore.getState().byId
      expect(sessionsMod.remotePersistedSummaries(afterEvict)).toEqual([])
      expect(sessionsMod.remotePersistedSummaries({ ...afterEvict })).toEqual([])
    })

    it('does not share mutable tree or archived-activity cache maps between prevIndex and nextIndex', async () => {
      const sessionsMod = await import('./sessions')
      const store = sessionsMod.useSessionsStore.getState()

      const projA: Project = {
        path: '/proj-a',
        name: 'proj-a',
        missing: false,
        lastOpenedAt: 0,
        pinnedAt: null,
        archivedAt: null,
      }
      const projB: Project = {
        path: '/proj-b',
        name: 'proj-b',
        missing: false,
        lastOpenedAt: 0,
        pinnedAt: null,
        archivedAt: null,
      }
      const projects = [projA, projB]

      store.upsertMany([
        makeSummary('p1', { projectPath: '/proj-a', updatedAt: 10 }),
        makeSummary('s1', { projectPath: '/scratch/1', scratch: true, updatedAt: 10 }),
        makeSummary('a1', { projectPath: '/proj-a', archivedAt: 100, updatedAt: 100 }),
        makeSummary('sa1', {
          projectPath: '/scratch/a1',
          scratch: true,
          archivedAt: 100,
          updatedAt: 100,
        }),
      ])
      const prevById = sessionsMod.useSessionsStore.getState().byId
      // Prime prevIndex without populating projectTrees, scratchTrees, or archived activity maps.
      sessionsMod.runningByHostKey(prevById)

      store.upsertMany([
        makeSummary('p2', { projectPath: '/proj-a', updatedAt: 20 }),
        makeSummary('s2', { projectPath: '/scratch/2', scratch: true, updatedAt: 20 }),
        makeSummary('a2', { projectPath: '/proj-b', archivedAt: 900, updatedAt: 900 }),
        makeSummary('sa2', {
          projectPath: '/scratch/a2',
          scratch: true,
          archivedAt: 900,
          updatedAt: 900,
        }),
      ])
      const nextById = sessionsMod.useSessionsStore.getState().byId

      // Populate prevById's caches AFTER nextById was derived; nextById must not see stale entries.
      expect(sessionsMod.sessionTree(prevById, '/proj-a').map((n) => n.summary.id)).toEqual(['p1'])
      expect(sessionsMod.sessionTree(nextById, '/proj-a').map((n) => n.summary.id)).toEqual([
        'p2',
        'p1',
      ])

      expect(sessionsMod.sessionTree(prevById, null, null).map((n) => n.summary.id)).toEqual(['s1'])
      expect(sessionsMod.sessionTree(nextById, null, null).map((n) => n.summary.id)).toEqual([
        's2',
        's1',
      ])

      const orderPrev = sessionsMod.hostOrderedSidebarEntries({
        mode: 'activity',
        hostId: null,
        projects,
        allProjects: projects,
        groups: [],
        noProjectPinned: false,
        away: false,
        byId: prevById,
        tasks: {},
      })
      const orderNext = sessionsMod.hostOrderedSidebarEntries({
        mode: 'activity',
        hostId: null,
        projects,
        allProjects: projects,
        groups: [],
        noProjectPinned: false,
        away: false,
        byId: nextById,
        tasks: {},
      })
      const orderNextFresh = sessionsMod.hostOrderedSidebarEntries({
        mode: 'activity',
        hostId: null,
        projects,
        allProjects: projects,
        groups: [],
        noProjectPinned: false,
        away: false,
        byId: { ...nextById },
        tasks: {},
      })
      expect(orderPrev.length).toBeGreaterThan(0)
      expect(orderNext).toEqual(orderNextFresh)
    })

    it('keeps incremental applyIndexChanges equivalent to full indexOf rebuild under randomized sequences', async () => {
      const sessionsMod = await import('./sessions')
      const { onHost } = await import('@renderer/lib/host-paths')
      const rand = mulberry32(0x5e551001)
      const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!

      const lazyHosts = new Set<string>()
      sessionsMod.registerSessionsArchiveBridge({
        hostSupportsLazy: (hostId) => hostId !== null && lazyHosts.has(hostId),
        refreshLocal: async () => [],
        notePresent: () => {},
        scheduleStatsRefresh: () => {},
      })

      const hostIds: (string | null)[] = [null, REMOTE_HOST_A, REMOTE_HOST_B]
      const projectPaths = [
        '/proj-a',
        '/proj-b',
        onHost(REMOTE_HOST_A, '/repo-1'),
        onHost(REMOTE_HOST_B, '/repo-2'),
      ]
      const origins: SessionSummary['origin'][] = [
        'user',
        'subagent',
        'bot_main',
        'bot_work',
        'routine',
        'task',
      ]
      const statuses: SessionSummary['status'][] = [
        'ready',
        'running',
        'starting',
        'awaiting_permission',
        'failed',
        'closed',
      ]
      const attentions: SessionSummary['attention'][] = ['none', 'unread', 'error', 'permission']
      const agents: SessionSummary['agentId'][] = ['claude-code', 'codex', 'pi']
      const botIds = ['bot-1', 'bot-2']

      let clock = 1000
      let seqId = 0
      const activeIds = () => Object.keys(sessionsMod.useSessionsStore.getState().byId)

      const makeRandomSummary = (id: string, parentId: string | null): SessionSummary => {
        const scratch = rand() < 0.25
        const hostId = pick(hostIds)
        const projectPath = scratch
          ? onHost(hostId, `/scratch/${id}`)
          : hostId === null
            ? pick(['/proj-a', '/proj-b'])
            : onHost(hostId, hostId === REMOTE_HOST_A ? '/repo-1' : '/repo-2')
        const origin = pick(origins)
        const hasBot = origin === 'bot_main' || origin === 'bot_work'
        const status = pick(statuses)
        const attention = pick(attentions)
        const permissionCount = rand() < 0.2 ? 1 : 0
        const pinnedAt = parentId === null && rand() < 0.2 ? ++clock : null
        const pinScope = pinnedAt !== null && rand() < 0.35 ? 'project' : undefined
        const archivedAt = rand() < 0.3 ? ++clock : null
        const now = ++clock
        return makeSummary(id, {
          agentId: pick(agents),
          projectPath,
          scratch,
          status,
          attention,
          permissionCount,
          createdAt: now,
          updatedAt: now,
          parentId,
          origin,
          bot: hasBot
            ? {
                botId: pick(botIds),
                role: origin === 'bot_main' ? 'main' : 'work',
                visibility:
                  origin === 'bot_work'
                    ? pick(['project', 'bot_private', undefined] as const)
                    : undefined,
              }
            : null,
          pinnedAt,
          ...(pinScope ? { pinScope } : {}),
          archivedAt,
          lastTurn: rand() < 0.3 ? { endedAt: now, reason: 'end_turn', summary: 'done' } : null,
          interrupted: rand() < 0.1 ? { at: now, reason: 'restart' } : null,
        })
      }

      const sortIds = (items: readonly { id: string }[]) => items.map((x) => x.id).sort()
      const serializeNode = (node: {
        summary: SessionSummary
        children: readonly unknown[]
        subagents: readonly SessionSummary[]
        permissionCount: number
        running: boolean
      }): unknown => ({
        id: node.summary.id,
        updatedAt: node.summary.updatedAt,
        permissionCount: node.permissionCount,
        running: node.running,
        subagents: node.subagents.map((s) => s.id).sort(),
        children: (node.children as (typeof node)[]).map(serializeNode),
      })
      const serializeTreeSet = (nodes: readonly { summary: SessionSummary }[]) =>
        [...nodes]
          .sort((a, b) => a.summary.id.localeCompare(b.summary.id))
          .map((n) => serializeNode(n as Parameters<typeof serializeNode>[0]))

      const assertIndexParity = (checkRemotePersisted: boolean) => {
        const live = sessionsMod.useSessionsStore.getState().byId
        const fresh = { ...live }

        expect(sortIds(sessionsMod.pinnedSummaries(live))).toEqual(
          sortIds(sessionsMod.pinnedSummaries(fresh)),
        )
        expect(sortIds(sessionsMod.needsYouSummaries(live))).toEqual(
          sortIds(sessionsMod.needsYouSummaries(fresh)),
        )
        expect(sortIds(sessionsMod.waitingSessionSummaries(live))).toEqual(
          sortIds(sessionsMod.waitingSessionSummaries(fresh)),
        )
        expect(sortIds(sessionsMod.runningNowSessionSummaries(live))).toEqual(
          sortIds(sessionsMod.runningNowSessionSummaries(fresh)),
        )
        expect([...sessionsMod.activeBrowserIdsOf(live)].sort()).toEqual(
          [...sessionsMod.activeBrowserIdsOf(fresh)].sort(),
        )
        expect(sessionsMod.runningByHostKey(live)).toBe(sessionsMod.runningByHostKey(fresh))
        expect([...sessionsMod.runningByHostCounts(live).entries()].sort()).toEqual(
          [...sessionsMod.runningByHostCounts(fresh).entries()].sort(),
        )
        expect(sessionsMod.localHarnessCounts(live)).toEqual(sessionsMod.localHarnessCounts(fresh))
        expect(sessionsMod.harnessRunningByHostKey(live)).toBe(
          sessionsMod.harnessRunningByHostKey(fresh),
        )
        if (checkRemotePersisted) {
          expect(sortIds(sessionsMod.remotePersistedSummaries(live))).toEqual(
            sortIds(sessionsMod.remotePersistedSummaries(fresh)),
          )
        }

        const liveActiveBots = [...sessionsMod.activeBotSessionsByBotId(live).entries()]
          .map(([k, v]) => [k, sortIds(v)] as const)
          .sort(([a], [b]) => a.localeCompare(b))
        const freshActiveBots = [...sessionsMod.activeBotSessionsByBotId(fresh).entries()]
          .map(([k, v]) => [k, sortIds(v)] as const)
          .sort(([a], [b]) => a.localeCompare(b))
        expect(liveActiveBots).toEqual(freshActiveBots)

        const liveBotWork = [...sessionsMod.botWorkTrees(live).entries()]
          .map(([k, v]) => [k, serializeTreeSet(v)] as const)
          .sort(([a], [b]) => a.localeCompare(b))
        const freshBotWork = [...sessionsMod.botWorkTrees(fresh).entries()]
          .map(([k, v]) => [k, serializeTreeSet(v)] as const)
          .sort(([a], [b]) => a.localeCompare(b))
        expect(liveBotWork).toEqual(freshBotWork)

        expect(serializeTreeSet(sessionsMod.activeActivityTree(live))).toEqual(
          serializeTreeSet(sessionsMod.activeActivityTree(fresh)),
        )
        expect(serializeTreeSet(sessionsMod.activeOverviewTree(live))).toEqual(
          serializeTreeSet(sessionsMod.activeOverviewTree(fresh)),
        )

        for (const p of projectPaths) {
          expect(sortIds(sessionsMod.projectSummaries(live, p))).toEqual(
            sortIds(sessionsMod.projectSummaries(fresh, p)),
          )
          expect(serializeTreeSet(sessionsMod.sessionTree(live, p))).toEqual(
            serializeTreeSet(sessionsMod.sessionTree(fresh, p)),
          )
        }
        for (const h of hostIds) {
          expect(sessionsMod.hasNoProjectSessions(live, h)).toBe(
            sessionsMod.hasNoProjectSessions(fresh, h),
          )
          expect(serializeTreeSet(sessionsMod.sessionTree(live, null, h))).toEqual(
            serializeTreeSet(sessionsMod.sessionTree(fresh, null, h)),
          )
        }
      }

      const store = sessionsMod.useSessionsStore.getState()
      // Seed an explicit 3-level chain R -> P -> C plus a handful of varied nodes.
      store.upsertMany([
        makeSummary('chain-r', { status: 'ready', attention: 'none', archivedAt: null }),
        makeSummary('chain-p', {
          parentId: 'chain-r',
          status: 'ready',
          attention: 'none',
          archivedAt: 500,
        }),
        makeSummary('chain-c', {
          parentId: 'chain-p',
          status: 'running',
          attention: 'unread',
          archivedAt: null,
        }),
      ])
      assertIndexParity(true)

      let remoteLazyDirty = false
      for (let step = 0; step < 220; step++) {
        const ids = activeIds()
        const op = rand()
        if (op < 0.22 || ids.length < 6) {
          // Add 1-3 new sessions, including nested 2nd/3rd-level children.
          const count = 1 + Math.floor(rand() * 3)
          const batch: SessionSummary[] = []
          for (let i = 0; i < count; i++) {
            const id = `s-${++seqId}`
            const existing = [...ids, ...batch.map((b) => b.id)]
            const parentId = existing.length > 0 && rand() < 0.55 ? pick(existing) : null
            batch.push(makeRandomSummary(id, parentId))
          }
          store.upsertMany(batch)
        } else if (op < 0.62) {
          // Mutate 1-3 existing sessions: archive flips, attention/permission flips, status, reparent.
          const count = 1 + Math.floor(rand() * Math.min(3, ids.length))
          const current = sessionsMod.useSessionsStore.getState().byId
          const batch: SessionSummary[] = []
          const chosen = new Set<string>()
          for (let i = 0; i < count; i++) {
            const id = pick(ids)
            if (chosen.has(id)) continue
            chosen.add(id)
            const prev = current[id]!
            const mut = rand()
            if (mut < 0.3) {
              batch.push({
                ...prev,
                archivedAt: prev.archivedAt === null ? ++clock : null,
                updatedAt: ++clock,
              })
            } else if (mut < 0.55) {
              batch.push({
                ...prev,
                attention: pick(attentions),
                permissionCount: rand() < 0.35 ? 1 : 0,
                updatedAt: ++clock,
              })
            } else if (mut < 0.78) {
              batch.push({
                ...prev,
                status: pick(statuses),
                lastTurn:
                  rand() < 0.5 ? { endedAt: ++clock, reason: 'end_turn', summary: 'ok' } : null,
                interrupted: rand() < 0.15 ? { at: ++clock, reason: 'restart' } : null,
                updatedAt: ++clock,
              })
            } else if (mut < 0.9) {
              // Reparent to another non-self session or top-level (avoiding trivial self-loop).
              const candidateParent = rand() < 0.5 ? null : pick(ids)
              batch.push({
                ...prev,
                parentId: candidateParent === id ? null : candidateParent,
                updatedAt: ++clock,
              })
            } else {
              batch.push({
                ...prev,
                pinnedAt: prev.pinnedAt === null ? ++clock : null,
                updatedAt: ++clock,
              })
            }
          }
          if (batch.length === 1) store.upsert(batch[0]!)
          else if (batch.length > 1) store.upsertMany(batch)
        } else if (op < 0.78) {
          // Remove a random session (leaf or parent with surviving children).
          store.remove(pick(ids))
        } else if (op < 0.9) {
          // Evict an archived subtree.
          const current = sessionsMod.useSessionsStore.getState().byId
          const archived = ids.filter((id) => current[id]?.archivedAt !== null)
          if (archived.length > 0) store.evictArchivedSubtree(pick(archived))
          else store.remove(pick(ids))
        } else {
          // Toggle remote host lazy-archive support and simulate host reconnect refresh via setAll.
          const remoteHost = pick([REMOTE_HOST_A, REMOTE_HOST_B])
          if (lazyHosts.has(remoteHost)) lazyHosts.delete(remoteHost)
          else lazyHosts.add(remoteHost)
          const current = sessionsMod.useSessionsStore.getState().byId
          const survivors = Object.values(current).filter(
            (s) =>
              sessionsMod.hostOfSession(s) === remoteHost &&
              (!lazyHosts.has(remoteHost) || s.archivedAt === null),
          )
          store.setAll(survivors, remoteHost)
          await flushMicrotasks()
          remoteLazyDirty = false
        }

        assertIndexParity(!remoteLazyDirty)
      }
    })
  })

  describe('editor-chips incremental fence and chip parity', () => {
    function mulberry32(seed: number): () => number {
      let a = seed >>> 0
      return () => {
        a = (a + 0x6d2b79f5) >>> 0
        let t = Math.imul(a ^ (a >>> 15), 1 | a)
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
      }
    }

    it('remaps fenced lines on net-zero line-count shifts across a fence', async () => {
      const chipsMod = await import('@renderer/features/session/composer/editor-chips')
      const hooks = chipsMod.chipHooks.of({
        commands: [],
        githubRepo: { owner: 'kettu', repo: 'app' },
        resolve: () => null,
      })

      const initialDoc = ['top-1', 'top-2', '```ts', 'const ref = #12', '```', 'bottom #34'].join(
        '\n',
      )
      let state = EditorState.create({ doc: initialDoc, extensions: [hooks] })
      let fenced: ReadonlySet<number> = chipsMod.fencedCodeLinesOfDoc(state.doc)
      let found = chipsMod.findAllChips(state, fenced)
      expect([...fenced].sort((a, b) => a - b)).toEqual([3, 4, 5])
      expect(found.map((c) => (c.kind === 'link' ? c.url : c.kind))).toEqual([
        'https://github.com/kettu/app/issues/34',
      ])

      // Single transaction deleting 1 line above the fence and inserting 1 line below it (net 0).
      const tr = state.update({
        changes: [
          { from: 0, to: state.doc.line(1).to + 1, insert: '' },
          { from: state.doc.length, to: state.doc.length, insert: '\nextra #56' },
        ],
      })
      expect(tr.startState.doc.lines).toBe(tr.state.doc.lines)

      const next = chipsMod.refindChips(found, fenced, tr)
      const freshFenced = chipsMod.fencedCodeLinesOfDoc(tr.state.doc)
      const freshChips = chipsMod.findAllChips(tr.state, freshFenced)

      expect([...next.fenced].sort((a, b) => a - b)).toEqual([2, 3, 4])
      expect([...next.fenced].sort((a, b) => a - b)).toEqual([...freshFenced].sort((a, b) => a - b))
      expect(next.chips).toEqual(freshChips)

      // Follow-up edit on the shifted bottom line (`bottom #34` now at line 5) must see unfenced.
      state = tr.state
      fenced = next.fenced
      found = next.chips
      const line5 = state.doc.line(5)
      const tr2 = state.update({
        changes: { from: line5.to, to: line5.to, insert: ' and #78' },
      })
      const next2 = chipsMod.refindChips(found, fenced, tr2)
      const freshFenced2 = chipsMod.fencedCodeLinesOfDoc(tr2.state.doc)
      expect([...next2.fenced].sort((a, b) => a - b)).toEqual(
        [...freshFenced2].sort((a, b) => a - b),
      )
      expect(next2.chips).toEqual(chipsMod.findAllChips(tr2.state, freshFenced2))
    })

    it('matches full fencedCodeLinesOfDoc and findAllChips across randomized multi-range edits', async () => {
      const chipsMod = await import('@renderer/features/session/composer/editor-chips')
      const hooks = chipsMod.chipHooks.of({
        commands: ['plan'],
        githubRepo: { owner: 'kettu', repo: 'app' },
        resolve: () => null,
      })

      const rand = mulberry32(0xc0de7777)
      const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!
      const snippets = [
        'plain text',
        '#12',
        'see #45 and #99',
        'https://example.com/path',
        '```',
        '```ts',
        '~~~',
        '  ```',
        '``',
        '\n',
        '\n#77\n',
        '\n```\n#88\n```\n',
        ' ',
        '',
      ]

      let state = EditorState.create({
        doc: ['intro #1', 'line-2', '```', 'inside #2', '```', 'after #3', 'tail'].join('\n'),
        extensions: [hooks],
      })
      let fenced: ReadonlySet<number> = chipsMod.fencedCodeLinesOfDoc(state.doc)
      let found = chipsMod.findAllChips(state, fenced)

      for (let step = 0; step < 200; step++) {
        const len = state.doc.length
        const mode = rand()
        const changes: { from: number; to: number; insert: string }[] = []

        if (mode < 0.35 && state.doc.lines >= 4) {
          // Net-zero multi-range shift: remove a line in first half, insert a line in second half.
          const delLine = 1 + Math.floor(rand() * Math.floor(state.doc.lines / 2))
          const lineInfo = state.doc.line(delLine)
          const delTo = Math.min(len, lineInfo.to + 1)
          const insLine =
            Math.max(delLine + 1, Math.floor(state.doc.lines / 2) + 1) +
            Math.floor(rand() * Math.max(1, state.doc.lines - Math.floor(state.doc.lines / 2)))
          const clampedIns = state.doc.line(Math.min(state.doc.lines, insLine))
          if (delTo < clampedIns.to) {
            changes.push(
              { from: lineInfo.from, to: delTo, insert: '' },
              { from: clampedIns.to, to: clampedIns.to, insert: `\n${pick(snippets)}` },
            )
          }
        }

        if (changes.length === 0) {
          const rangeCount = rand() < 0.4 ? 2 : 1
          const points: number[] = []
          for (let i = 0; i < rangeCount * 2; i++) {
            points.push(Math.floor(rand() * (len + 1)))
          }
          points.sort((a, b) => a - b)
          for (let i = 0; i < rangeCount; i++) {
            const from = points[i * 2]!
            const to = points[i * 2 + 1]!
            const prevEnd = changes.at(-1)?.to ?? -1
            if (from < prevEnd) continue
            changes.push({ from, to, insert: pick(snippets) })
          }
        }

        const tr = state.update({ changes })
        if (!tr.docChanged) continue
        const next = chipsMod.refindChips(found, fenced, tr)
        const freshFenced = chipsMod.fencedCodeLinesOfDoc(tr.state.doc)
        const freshChips = chipsMod.findAllChips(tr.state, freshFenced)

        expect([...next.fenced].sort((a, b) => a - b)).toEqual(
          [...freshFenced].sort((a, b) => a - b),
        )
        expect(next.chips).toEqual(freshChips)

        state = tr.state
        fenced = next.fenced
        found = next.chips
      }
    })
  })

  describe('thread-items and mention-list cache accuracy', () => {
    function makeTool(id: string, overrides: Partial<ToolEntry> = {}): ToolEntry {
      return {
        kind: 'tool',
        id,
        toolKind: 'edit',
        title: `tool-${id}`,
        status: 'completed',
        locations: [],
        content: [],
        permission: null,
        permissionResult: null,
        ...overrides,
      }
    }

    it('recomputes reply height estimates on middle-tool updates without cross-session collisions', async () => {
      const { estimateOf } = await import('@renderer/features/session/thread-items')
      const replyItem = {
        type: 'reply' as const,
        key: 'e:3',
        agentIds: [],
        endId: null,
        latest: true,
        toolIds: ['e:1', 'e:2', 'e:3'],
      }

      const t1 = makeTool('e:1', {
        content: [{ type: 'diff', path: 'src/a.ts', oldText: 'a', newText: 'b' }],
      })
      const t2Before = makeTool('e:2', { content: [] })
      const t3 = makeTool('e:3', { content: [] })
      const byIdBefore: Record<string, ThreadEntry> = { 'e:1': t1, 'e:2': t2Before, 'e:3': t3 }

      const h1 = estimateOf(replyItem, byIdBefore)

      // Update middle tool e:2 to add a second changed file while e:1 and e:3 keep the same refs.
      const t2After = makeTool('e:2', {
        content: [{ type: 'diff', path: 'src/b.ts', oldText: 'c', newText: 'd' }],
      })
      const byIdAfter: Record<string, ThreadEntry> = { 'e:1': t1, 'e:2': t2After, 'e:3': t3 }
      const h2 = estimateOf(replyItem, byIdAfter)
      expect(h2).toBeGreaterThan(h1)

      // A different session with the same itemKey and toolIds count must not collide.
      const otherById: Record<string, ThreadEntry> = {
        'e:1': makeTool('e:1', { content: [] }),
        'e:2': makeTool('e:2', { content: [] }),
        'e:3': makeTool('e:3', { content: [] }),
      }
      expect(estimateOf(replyItem, otherById)).toBeLessThan(h1)
    })

    it('invalidates used-file mention cache on active and parallel tool updates while skipping agent chunks', async () => {
      const { usedIn, threadUsedRevision } =
        await import('@renderer/features/session/composer/use-mention-list')
      const known = new Set(['src/a.ts', 'src/b.ts', 'src/c.ts'])
      const baseSession = makeSnapshot('sess-mention', 1).session

      const toolAInitial = makeTool('tool-a', {
        toolKind: 'edit',
        status: 'in_progress',
        locations: [],
      })
      const toolBCompleted = makeTool('tool-b', {
        toolKind: 'read',
        status: 'completed',
        locations: [{ path: '/project/src/b.ts' }],
      })
      const agentStream1: Extract<ThreadEntry, { kind: 'agent' }> = {
        kind: 'agent',
        id: 'agent-1',
        markdown: 'hello',
        attachments: [],
        streaming: true,
        at: 2,
      }

      const state1: ThreadState = {
        session: baseSession,
        order: ['tool-a', 'tool-b', 'agent-1'],
        byId: { 'tool-a': toolAInitial, 'tool-b': toolBCompleted, 'agent-1': agentStream1 },
      }
      const used1 = usedIn('sess-mention', state1, '/project', known)
      const rev1 = threadUsedRevision('sess-mention', state1)
      expect(used1).toEqual(['src/b.ts'])

      // Streaming agent chunk must reuse the cached array reference and revision in O(1 + k).
      const state2: ThreadState = {
        session: baseSession,
        order: state1.order,
        byId: {
          ...state1.byId,
          'agent-1': { ...agentStream1, markdown: 'hello world' },
        },
      }
      expect(usedIn('sess-mention', state2, '/project', known)).toBe(used1)
      expect(threadUsedRevision('sess-mention', state2)).toBe(rev1)

      // Earlier parallel tool A receives a path while still in_progress: must invalidate immediately.
      const toolAWithPath = makeTool('tool-a', {
        toolKind: 'edit',
        status: 'in_progress',
        locations: [{ path: '/project/src/a.ts' }],
      })
      const state3: ThreadState = {
        session: baseSession,
        order: state2.order,
        byId: { ...state2.byId, 'tool-a': toolAWithPath },
      }
      const used3 = usedIn('sess-mention', state3, '/project', known)
      const rev3 = threadUsedRevision('sess-mention', state3)
      expect(used3).toEqual(['src/b.ts', 'src/a.ts'])
      expect(rev3).not.toBe(rev1)

      // Parallel tool A completes with an additional path after tool B already settled.
      const toolADone = makeTool('tool-a', {
        toolKind: 'edit',
        status: 'completed',
        locations: [{ path: '/project/src/a.ts' }, { path: '/project/src/c.ts' }],
      })
      const state4: ThreadState = {
        session: baseSession,
        order: state3.order,
        byId: { ...state3.byId, 'tool-a': toolADone },
      }
      const used4 = usedIn('sess-mention', state4, '/project', known)
      expect(used4).toEqual(['src/b.ts', 'src/a.ts', 'src/c.ts'])
      expect(threadUsedRevision('sess-mention', state4)).not.toBe(rev3)
    })
  })

  describe('harness update cancellation and CLI settlement (#6223)', () => {
    function makeAgentStatus(id: AgentId, overrides: Partial<AgentStatus> = {}): AgentStatus {
      const harnessId = (overrides.harnessId ?? id.split('~')[0]) as HarnessId
      return {
        id,
        harnessId,
        harnessName: overrides.harnessName ?? id,
        name: overrides.name ?? id,
        isDefault: overrides.isDefault ?? !id.includes('~'),
        registered: overrides.registered ?? true,
        disabled: false,
        hidden: false,
        uninstalled: false,
        state: 'ready',
        version: '0.30.0',
        package: null,
        release: null,
        cli: null,
        update: null,
        updateCheckedAt: 1_700_000_000_000,
        updateSkipped: false,
        task: null,
        ...overrides,
      } as unknown as AgentStatus
    }

    it('coalesces concurrent cancelTask RPCs per harness in createAgentsStore and allows retries after settling', async () => {
      const { createAgentsStore } = await import('./agents')
      const claudeFirst = deferred<void>()
      const claudeSecond = deferred<void>()
      const codexFirst = deferred<void>()
      let claudeCalls = 0
      const calls: { method: string; agentId: AgentId }[] = []

      const request = vi.fn((method: string, params: unknown) => {
        const { agentId } = params as { agentId: AgentId }
        calls.push({ method, agentId })
        if (agentId.startsWith('claude-code')) {
          claudeCalls += 1
          if (claudeCalls === 1) return claudeFirst.promise
          if (claudeCalls === 2) return claudeSecond.promise
          return Promise.resolve()
        }
        return codexFirst.promise
      })

      const store = createAgentsStore(request as never)
      store.setState({
        taskErrors: {
          'claude-code': { kind: 'update', message: 'stale' },
          'claude-code~work': { kind: 'update', message: 'stale' },
        },
      })

      const p1 = store.getState().cancelTask('claude-code')
      const p2 = store.getState().cancelTask('claude-code')
      const p3 = store.getState().cancelTask('claude-code~work' as AgentId)
      const pCodex = store.getState().cancelTask('codex')

      expect(calls).toEqual([
        { method: 'agents.cancelTask', agentId: 'claude-code' },
        { method: 'agents.cancelTask', agentId: 'codex' },
      ])
      expect(store.getState().taskErrors).toEqual({})

      claudeFirst.resolve()
      codexFirst.resolve()
      await Promise.all([p1, p2, p3, pCodex])

      // Once settled, a subsequent cancellation issues a fresh RPC.
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const p4 = store.getState().cancelTask('claude-code')
        expect(calls).toHaveLength(3)
        claudeSecond.reject(new Error('transient'))
        await p4
      } finally {
        warnSpy.mockRestore()
      }
      // Rejection cleans up the in-flight slot so later calls can proceed too.
      const p5 = store.getState().cancelTask('claude-code')
      expect(calls).toHaveLength(4)
      await p5
    })

    it('does not mark cancelled local updateCli as updated, and marks it updated once cli.update clears', async () => {
      const { createAgentsStore } = await import('./agents')
      const cliOffer = { version: '0.31.0', command: 'npm install -g @openai/codex@latest' }
      const makeCodex = (hasUpdate: boolean) =>
        makeAgentStatus('codex', {
          cli: {
            command: 'codex',
            installed: {
              path: '/usr/bin/codex',
              version: hasUpdate ? '0.30.0' : '0.31.0',
              variable: null,
              problem: null,
            },
            method: 'npm',
            update: hasUpdate ? cliOffer : null,
            checkable: true,
            newerVersion: hasUpdate ? '0.31.0' : null,
          },
          task: null,
        })

      let mode: 'cancel' | 'complete' = 'cancel'
      const store = createAgentsStore(
        vi.fn(async (method: string) => {
          if (method === 'agents.updateCli') {
            // Simulate agent-host clearing h.task while keeping cli.update on abort, or clearing
            // cli.update on real completion.
            store.getState().setOne(makeCodex(mode === 'cancel'))
          }
        }) as never,
      )
      store.getState().setAll([makeCodex(true)])

      await store.getState().updateCli('codex')
      expect(store.getState().updated.codex).toBeUndefined()

      mode = 'complete'
      await store.getState().updateCli('codex')
      expect(store.getState().updated.codex).toBe(true)
    })

    it('cancels untracked running updates across local and online remote hosts, coalesces remote cancels, and resets on host close', async () => {
      const agentsMod = await import('./agents')
      const hostsMod = await import('./hosts')
      const updatesMod = await import('./updates')
      const harnessMod = await import('@renderer/features/updates/harness-updates')

      const runningUpdate = {
        kind: 'update' as const,
        state: 'running' as const,
        command: 'npm install -g codex',
        method: 'npm' as const,
        progress: [],
        error: null,
      }

      hostsMod.useHostsStore.setState({
        status: {
          self: { id: 'self', name: 'Local', platform: 'darwin', version: '0.1.0' },
          hosts: [
            {
              id: 'host-a',
              name: 'Linux A',
              platform: 'linux',
              connection: { state: 'online', relay: 'self' },
            },
            {
              id: 'host-offline',
              name: 'Offline Box',
              platform: 'linux',
              connection: { state: 'offline' },
            },
          ],
        } as never,
      })

      agentsMod.useAgentsStore.getState().setAll([
        makeAgentStatus('claude-code~work' as AgentId, {
          harnessId: 'claude-code',
          isDefault: false,
          task: runningUpdate,
        }),
        makeAgentStatus('claude-code', {
          harnessId: 'claude-code',
          isDefault: true,
          task: runningUpdate,
        }),
      ])
      agentsMod.setHostAgents('host-a', [makeAgentStatus('codex', { task: runningUpdate })])
      agentsMod.setHostAgents('host-offline', [makeAgentStatus('pi', { task: runningUpdate })])
      updatesMod.useUpdatesStore.setState({
        fleetHarnessWaiting: [],
        fleetHarnessQueued: [],
        fleetHarnessInstalling: [],
        fleetHarnessBatch: [],
      })

      const localCancel = deferred<void>()
      const remoteCancel1 = deferred<void>()
      const remoteCancel2 = deferred<void>()
      let remoteCancelCalls = 0

      hostMock.mockImplementation((method: string) => {
        if (method === 'agents.cancelTask') return localCancel.promise
        return Promise.resolve()
      })
      hostAtMock.mockImplementation((_hostId: string | null, method: string) => {
        if (method === 'agents.cancelTask') {
          remoteCancelCalls += 1
          return remoteCancelCalls === 1 ? remoteCancel1.promise : remoteCancel2.promise
        }
        return Promise.resolve()
      })

      // Even with empty fleetHarnessInstalling, stopFleetHarnessBatch cancels untracked running
      // tasks on local (deduped to default agent) and online remote host-a, skipping host-offline.
      harnessMod.stopFleetHarnessBatch()
      // Immediate second click while in-flight coalesces and sends no duplicate RPCs.
      harnessMod.stopFleetHarnessBatch()

      expect(hostMock).toHaveBeenCalledTimes(1)
      expect(hostMock).toHaveBeenCalledWith('agents.cancelTask', { agentId: 'claude-code' })
      expect(hostAtMock).toHaveBeenCalledTimes(1)
      expect(hostAtMock).toHaveBeenCalledWith('host-a', 'agents.cancelTask', { agentId: 'codex' })

      // Host disconnects while remoteCancel1 is still hung, then reconnects and user cancels again.
      harnessMod.fleetHarnessHostClosed('host-a')
      harnessMod.stopFleetHarnessUpdate('host-a', 'codex')
      expect(hostAtMock).toHaveBeenCalledTimes(2)

      // Old hung promise finally resolves: must NOT clear remoteCancel2's in-flight map entry.
      remoteCancel1.resolve()
      await flushMicrotasks()
      harnessMod.stopFleetHarnessUpdate('host-a', 'codex')
      expect(hostAtMock).toHaveBeenCalledTimes(2)

      // Once remoteCancel2 settles, another cancel call issues a fresh RPC.
      remoteCancel2.resolve()
      localCancel.resolve()
      await flushMicrotasks()
      harnessMod.stopFleetHarnessUpdate('host-a', 'codex')
      expect(hostAtMock).toHaveBeenCalledTimes(3)
    })

    it('does not mark cancelled remote updateCli as updated in runRemoteAgentUpdate', async () => {
      const agentsMod = await import('./agents')
      const hostsMod = await import('./hosts')
      const updatesMod = await import('./updates')
      const harnessMod = await import('@renderer/features/updates/harness-updates')

      const cliOffer = { version: '0.31.0', command: 'npm install -g @openai/codex@latest' }
      const makeRemoteCodex = (hasUpdate: boolean) =>
        makeAgentStatus('codex', {
          cli: {
            command: 'codex',
            installed: {
              path: '/usr/bin/codex',
              version: hasUpdate ? '0.30.0' : '0.31.0',
              variable: null,
              problem: null,
            },
            method: 'npm',
            update: hasUpdate ? cliOffer : null,
            checkable: true,
            newerVersion: hasUpdate ? '0.31.0' : null,
          },
          task: null,
        })

      hostsMod.useHostsStore.setState({
        status: {
          self: { id: 'self', name: 'Local', platform: 'darwin', version: '0.1.0' },
          hosts: [
            {
              id: 'host-a',
              name: 'Linux A',
              platform: 'linux',
              features: [],
              connection: { state: 'online', relay: 'self' },
            },
          ],
        } as never,
      })
      agentsMod.setHostAgents('host-a', [makeRemoteCodex(true)])

      let remoteMode: 'cancel' | 'complete' = 'cancel'
      hostAtMock.mockImplementation(async (hostId: string | null, method: string) => {
        if (hostId === 'host-a' && method === 'sessions.list') return []
        if (hostId === 'host-a' && method === 'agents.updateCli') {
          agentsMod.hostAgentChanged('host-a', makeRemoteCodex(remoteMode === 'cancel'))
        }
        return undefined
      })

      // Cancelled remote CLI update resolves with task=null and cli.update still present: must NOT
      // mark hostsUpdated and must drop the cancelled entry from the batch.
      harnessMod.updateFleetHarnesses([{ hostId: 'host-a', agentId: 'codex' }])
      expect(updatesMod.useUpdatesStore.getState().fleetHarnessBatch).toHaveLength(1)
      await flushMicrotasks()
      await flushMicrotasks()
      expect(agentsMod.useAgentsStore.getState().hostsUpdated['host-a']?.codex).toBeUndefined()
      expect(updatesMod.useUpdatesStore.getState().fleetHarnessBatch).toEqual([])

      // Completed remote CLI update clears cli.update: marks hostsUpdated and settles batch as updated.
      remoteMode = 'complete'
      harnessMod.updateFleetHarnesses([{ hostId: 'host-a', agentId: 'codex' }])
      await flushMicrotasks()
      await flushMicrotasks()
      expect(agentsMod.useAgentsStore.getState().hostsUpdated['host-a']?.codex).toBe(true)
      expect(updatesMod.useUpdatesStore.getState().fleetHarnessBatch).toMatchObject([
        { hostId: 'host-a', agentId: 'codex', ended: 'updated' },
      ])
    })

    it('aborts remote update cleanly when stopped while initial sessions.list is pending (#8066)', async () => {
      const agentsMod = await import('./agents')
      const hostsMod = await import('./hosts')
      const sessionsMod = await import('./sessions')
      const updatesMod = await import('./updates')
      const { fleetHarnessKey } = await import('@shared/fleet-harness-updates')
      const { onHost } = await import('@renderer/lib/host-paths')
      const harnessMod = await import('@renderer/features/updates/harness-updates')

      const hostId = '11111111111111111111111111111111'
      const hostBId = '22222222222222222222222222222222'
      const cliOffer = { version: '1.1.0', command: 'npm install -g @openai/codex@latest' }
      const makeRemoteCodex = (hasUpdate: boolean) =>
        makeAgentStatus('codex', {
          cli: {
            command: 'codex',
            installed: {
              path: '/usr/bin/codex',
              version: hasUpdate ? '1.0.0' : '1.1.0',
              variable: null,
              problem: null,
            },
            method: 'npm',
            update: hasUpdate ? cliOffer : null,
            checkable: true,
            newerVersion: hasUpdate ? '1.1.0' : null,
          },
          task: null,
        })
      const makeRemoteClaude = () =>
        makeAgentStatus('claude-code', {
          package: {
            name: '@anthropic-ai/claude-agent-sdk',
            version: '0.1.0',
            installed: true,
            isSdk: true,
          },
          update: { adapterVersion: '0.2.0', cliVersion: '2.0.0' },
          task: null,
        })

      const resetState = () => {
        harnessMod.stopFleetHarnessBatch()
        sessionsMod.useSessionsStore.setState({ byId: {} })
        hostsMod.useHostsStore.setState({
          status: {
            self: { id: 'self', name: 'Local', platform: 'darwin', version: '0.1.0' },
            hosts: [
              {
                id: hostId,
                name: 'Remote A',
                platform: 'linux',
                features: [],
                connection: { state: 'online', relay: 'self' },
              },
              {
                id: hostBId,
                name: 'Remote B',
                platform: 'linux',
                features: [],
                connection: { state: 'online', relay: 'self' },
              },
            ],
          } as never,
        })
        agentsMod.useAgentsStore.setState({ hostsUpdated: {}, hostsTaskErrors: {} })
        agentsMod.setHostAgents(hostId, [makeRemoteCodex(true), makeRemoteClaude()])
        agentsMod.setHostAgents(hostBId, [makeRemoteCodex(true)])
        updatesMod.useUpdatesStore.setState({
          fleetHarnessWaiting: [],
          fleetHarnessQueued: [],
          fleetHarnessInstalling: [],
          fleetHarnessBatch: [],
        })
      }

      // 1. Stop while remote sessions.list is pending -> zero update requests once list resolves,
      // and a subsequent fresh update click still dispatches and succeeds normally.
      resetState()
      const firstList = deferred<SessionSummary[]>()
      const secondList = deferred<SessionSummary[]>()
      let listCalls = 0
      const dispatchedUpdates: Array<{ hostId: string | null; method: string; agentId: string }> =
        []

      hostAtMock.mockImplementation(
        (targetHost: string | null, method: string, params?: unknown) => {
          if (targetHost === hostId && method === 'sessions.list') {
            listCalls += 1
            return listCalls === 1 ? firstList.promise : secondList.promise
          }
          if (method === 'agents.updateCli' || method === 'agents.update') {
            const { agentId } = params as { agentId: string }
            dispatchedUpdates.push({ hostId: targetHost, method, agentId })
            if (targetHost === hostId && agentId === 'codex') {
              agentsMod.hostAgentChanged(hostId, makeRemoteCodex(false))
            }
            return Promise.resolve()
          }
          return Promise.resolve()
        },
      )

      harnessMod.updateFleetHarnesses([{ hostId, agentId: 'codex' }])
      await flushMicrotasks()
      expect(listCalls).toBe(1)
      expect(updatesMod.useUpdatesStore.getState().fleetHarnessInstalling).toEqual([
        fleetHarnessKey(hostId, 'codex'),
      ])
      expect(dispatchedUpdates).toEqual([])

      harnessMod.stopFleetHarnessUpdate(hostId, 'codex')
      expect(updatesMod.useUpdatesStore.getState().fleetHarnessInstalling).toEqual([])
      expect(updatesMod.useUpdatesStore.getState().fleetHarnessWaiting).toEqual([])
      expect(updatesMod.useUpdatesStore.getState().fleetHarnessBatch).toEqual([])
      expect(hostAtMock).toHaveBeenCalledWith(hostId, 'agents.cancelTask', { agentId: 'codex' })

      firstList.resolve([])
      await flushMicrotasks()
      await flushMicrotasks()

      expect(dispatchedUpdates).toEqual([])
      expect(updatesMod.useUpdatesStore.getState().fleetHarnessInstalling).toEqual([])
      expect(updatesMod.useUpdatesStore.getState().fleetHarnessWaiting).toEqual([])
      expect(updatesMod.useUpdatesStore.getState().fleetHarnessBatch).toEqual([])
      expect(agentsMod.useAgentsStore.getState().hostsTaskErrors[hostId]).toBeUndefined()

      // Fresh update click afterwards works cleanly.
      harnessMod.updateFleetHarnesses([{ hostId, agentId: 'codex' }])
      await flushMicrotasks()
      expect(listCalls).toBe(2)
      expect(updatesMod.useUpdatesStore.getState().fleetHarnessInstalling).toEqual([
        fleetHarnessKey(hostId, 'codex'),
      ])
      secondList.resolve([])
      await flushMicrotasks()
      await flushMicrotasks()

      expect(dispatchedUpdates).toEqual([{ hostId, method: 'agents.updateCli', agentId: 'codex' }])
      expect(agentsMod.useAgentsStore.getState().hostsUpdated[hostId]?.codex).toBe(true)
      expect(updatesMod.useUpdatesStore.getState().fleetHarnessBatch).toMatchObject([
        { hostId, agentId: 'codex', ended: 'updated' },
      ])

      // 2. Stop while sessions.list is pending and list resolves with a running session -> must
      // NOT transition into waiting or dispatch any update.
      resetState()
      dispatchedUpdates.length = 0
      const runningList = deferred<SessionSummary[]>()
      let runningListCalls = 0
      hostAtMock.mockImplementation(
        (targetHost: string | null, method: string, params?: unknown) => {
          if (targetHost === hostId && method === 'sessions.list') {
            runningListCalls += 1
            return runningList.promise
          }
          if (method === 'agents.updateCli' || method === 'agents.update') {
            const { agentId } = params as { agentId: string }
            dispatchedUpdates.push({ hostId: targetHost, method, agentId })
          }
          return Promise.resolve()
        },
      )

      harnessMod.updateFleetHarnesses([{ hostId, agentId: 'codex' }])
      await flushMicrotasks()
      expect(runningListCalls).toBe(1)
      harnessMod.stopFleetHarnessUpdate(hostId, 'codex')
      runningList.resolve([
        {
          id: 'remote-running-1',
          agentId: 'codex',
          projectPath: onHost(hostId, '/repo'),
          scratch: false,
          title: null,
          status: 'running',
          attention: 'none',
          permissionCount: 0,
          createdAt: 1,
          updatedAt: 1,
          parentId: null,
          origin: 'user',
          routine: null,
          description: null,
          missing: false,
        } as SessionSummary,
      ])
      await flushMicrotasks()
      await flushMicrotasks()

      expect(updatesMod.useUpdatesStore.getState().fleetHarnessWaiting).toEqual([])
      expect(dispatchedUpdates).toEqual([])

      // 3. Stop while sessions.list is pending and list rejects -> must NOT record task error.
      resetState()
      const failingList = deferred<SessionSummary[]>()
      let failingListCalls = 0
      hostAtMock.mockImplementation((targetHost: string | null, method: string) => {
        if (targetHost === hostId && method === 'sessions.list') {
          failingListCalls += 1
          return failingList.promise
        }
        return Promise.resolve()
      })

      harnessMod.updateFleetHarnesses([{ hostId, agentId: 'codex' }])
      await flushMicrotasks()
      expect(failingListCalls).toBe(1)
      harnessMod.stopFleetHarnessUpdate(hostId, 'codex')
      failingList.reject(new Error('sessions.list timed out'))
      await flushMicrotasks()
      await flushMicrotasks()

      expect(agentsMod.useAgentsStore.getState().hostsTaskErrors[hostId]).toBeUndefined()
      expect(updatesMod.useUpdatesStore.getState().fleetHarnessBatch).toEqual([])

      // 4. Stop and immediately start a fresh run BEFORE the old sessions.list settles -> old
      // response must neither dispatch early nor clobber the new run, while the new run succeeds.
      resetState()
      dispatchedUpdates.length = 0
      const staleList = deferred<SessionSummary[]>()
      const freshList = deferred<SessionSummary[]>()
      let overlapCalls = 0
      hostAtMock.mockImplementation(
        (targetHost: string | null, method: string, params?: unknown) => {
          if (targetHost === hostId && method === 'sessions.list') {
            overlapCalls += 1
            return overlapCalls === 1 ? staleList.promise : freshList.promise
          }
          if (method === 'agents.updateCli' || method === 'agents.update') {
            const { agentId } = params as { agentId: string }
            dispatchedUpdates.push({ hostId: targetHost, method, agentId })
            if (targetHost === hostId && agentId === 'codex') {
              agentsMod.hostAgentChanged(hostId, makeRemoteCodex(false))
            }
          }
          return Promise.resolve()
        },
      )

      harnessMod.updateFleetHarnesses([{ hostId, agentId: 'codex' }])
      await flushMicrotasks()
      expect(overlapCalls).toBe(1)
      harnessMod.stopFleetHarnessUpdate(hostId, 'codex')
      harnessMod.updateFleetHarnesses([{ hostId, agentId: 'codex' }])
      await flushMicrotasks()
      expect(overlapCalls).toBe(2)
      expect(updatesMod.useUpdatesStore.getState().fleetHarnessInstalling).toEqual([
        fleetHarnessKey(hostId, 'codex'),
      ])

      staleList.resolve([])
      await flushMicrotasks()
      await flushMicrotasks()
      expect(dispatchedUpdates).toEqual([])
      expect(updatesMod.useUpdatesStore.getState().fleetHarnessInstalling).toEqual([
        fleetHarnessKey(hostId, 'codex'),
      ])

      freshList.resolve([])
      await flushMicrotasks()
      await flushMicrotasks()
      expect(dispatchedUpdates).toEqual([{ hostId, method: 'agents.updateCli', agentId: 'codex' }])
      expect(updatesMod.useUpdatesStore.getState().fleetHarnessInstalling).toEqual([])
      expect(updatesMod.useUpdatesStore.getState().fleetHarnessBatch).toMatchObject([
        { hostId, agentId: 'codex', ended: 'updated' },
      ])

      // 5. stopFleetHarnessBatch(hostId) aborts hostId's in-flight sessions.list and queued
      // follow-up while leaving another host's parallel update running cleanly.
      resetState()
      dispatchedUpdates.length = 0
      const hostAList = deferred<SessionSummary[]>()
      const hostBList = deferred<SessionSummary[]>()
      let hostAListCalls = 0
      let hostBListCalls = 0
      hostAtMock.mockImplementation(
        (targetHost: string | null, method: string, params?: unknown) => {
          if (targetHost === hostId && method === 'sessions.list') {
            hostAListCalls += 1
            return hostAList.promise
          }
          if (targetHost === hostBId && method === 'sessions.list') {
            hostBListCalls += 1
            return hostBList.promise
          }
          if (method === 'agents.updateCli' || method === 'agents.update') {
            const { agentId } = params as { agentId: string }
            dispatchedUpdates.push({ hostId: targetHost, method, agentId })
            if (targetHost === hostBId && agentId === 'codex') {
              agentsMod.hostAgentChanged(hostBId, makeRemoteCodex(false))
            }
          }
          return Promise.resolve()
        },
      )

      harnessMod.updateFleetHarnesses([
        { hostId, agentId: 'codex' },
        { hostId, agentId: 'claude-code' },
        { hostId: hostBId, agentId: 'codex' },
      ])
      await flushMicrotasks()
      expect(hostAListCalls).toBe(1)
      expect(hostBListCalls).toBe(1)
      harnessMod.stopFleetHarnessBatch(hostId)
      hostAList.resolve([])
      hostBList.resolve([])
      await flushMicrotasks()
      await flushMicrotasks()

      expect(dispatchedUpdates).toEqual([
        { hostId: hostBId, method: 'agents.updateCli', agentId: 'codex' },
      ])

      // 6. Disconnect + reconnect while sessions.list is pending does not dispatch stale run.
      resetState()
      dispatchedUpdates.length = 0
      const reconnectList = deferred<SessionSummary[]>()
      let reconnectListCalls = 0
      hostAtMock.mockImplementation(
        (targetHost: string | null, method: string, params?: unknown) => {
          if (targetHost === hostId && method === 'sessions.list') {
            reconnectListCalls += 1
            return reconnectList.promise
          }
          if (method === 'agents.updateCli' || method === 'agents.update') {
            const { agentId } = params as { agentId: string }
            dispatchedUpdates.push({ hostId: targetHost, method, agentId })
          }
          return Promise.resolve()
        },
      )

      harnessMod.updateFleetHarnesses([{ hostId, agentId: 'codex' }])
      await flushMicrotasks()
      expect(reconnectListCalls).toBe(1)
      harnessMod.fleetHarnessHostClosed(hostId)
      reconnectList.resolve([])
      await flushMicrotasks()
      await flushMicrotasks()
      expect(dispatchedUpdates).toEqual([])

      // 7. updateFleetHarnessNow cancelled while sessions.cancel is pending does not start update.
      resetState()
      dispatchedUpdates.length = 0
      const cancelSession = deferred<void>()
      sessionsMod.useSessionsStore.setState({
        byId: {
          'remote-running-2': {
            id: 'remote-running-2',
            agentId: 'codex',
            projectPath: onHost(hostId, '/repo'),
            scratch: false,
            title: null,
            status: 'running',
            attention: 'none',
            permissionCount: 0,
            createdAt: 1,
            updatedAt: 1,
            parentId: null,
            origin: 'user',
            routine: null,
            description: null,
            missing: false,
          } as SessionSummary,
        },
      })
      hostAtMock.mockImplementation(
        (targetHost: string | null, method: string, params?: unknown) => {
          if (targetHost === hostId && method === 'sessions.cancel') return cancelSession.promise
          if (method === 'agents.updateCli' || method === 'agents.update') {
            const { agentId } = params as { agentId: string }
            dispatchedUpdates.push({ hostId: targetHost, method, agentId })
          }
          return Promise.resolve()
        },
      )

      const nowPromise = harnessMod.updateFleetHarnessNow(hostId, 'codex')
      harnessMod.stopFleetHarnessUpdate(hostId, 'codex')
      cancelSession.resolve()
      await nowPromise
      await flushMicrotasks()
      await flushMicrotasks()
      expect(dispatchedUpdates).toEqual([])
      expect(updatesMod.useUpdatesStore.getState().fleetHarnessInstalling).toEqual([])
    })
  })

  describe('New Session custom-provider effort picks vs native prepared sessions (#6306)', () => {
    function makePreparedSummary(
      id: string,
      agentId: AgentId,
      config: ConfigOption[],
    ): SessionSummary {
      return {
        id,
        agentId,
        projectPath: '/project',
        scratch: false,
        title: null,
        status: 'ready',
        attention: 'none',
        permissionCount: 0,
        createdAt: 1,
        updatedAt: 1,
        parentId: null,
        origin: 'user',
        routine: null,
        description: null,
        missing: false,
        branch: null,
        pr: null,
        cache: null,
        model: null,
        pinnedAt: null,
        archivedAt: null,
        acpSessionId: null,
        prepared: { openedAt: 1, config, commands: [], notices: [] },
      }
    }

    it('keeps custom-provider effort picks local without dispatching to or being reverted by a native prepared session', async () => {
      const optionsMod = await import('./agent-options')
      const preparedMod = await import('@renderer/features/session/new-session/prepared')
      const startOptionsMod = await import('@renderer/features/session/new-session/start-options')

      const nativeConfig: ConfigOption[] = [
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          value: 'auto',
          choices: [
            { value: 'auto', name: 'Auto' },
            { value: 'plan', name: 'Plan' },
          ],
        },
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          value: 'native/plain',
          choices: [
            { value: 'native/plain', name: 'Native Plain' },
            { value: 'native/reasoner', name: 'Native Reasoner' },
          ],
        },
        {
          id: 'thought_level',
          name: 'Thinking',
          category: 'thought_level',
          type: 'select',
          value: 'off',
          choices: [{ value: 'off', name: 'Thinking: off' }],
        },
      ]

      optionsMod.useAgentOptionsStore.setState({
        loaded: true,
        byId: {
          pi: {
            agentId: 'pi',
            config: nativeConfig,
            levels: {
              'native/reasoner': {
                id: 'thought_level',
                name: 'Thinking',
                category: 'thought_level',
                type: 'select',
                value: 'medium',
                choices: [
                  { value: 'off', name: 'Thinking: off' },
                  { value: 'low', name: 'Thinking: low' },
                  { value: 'medium', name: 'Thinking: medium' },
                  { value: 'high', name: 'Thinking: high' },
                ],
              },
            },
            noLevels: ['native/plain'],
            remembered: {},
            observedAt: 1,
            pinned: [],
            recent: [],
          },
        },
      })

      const setOptionCalls: { sessionId: string; optionId: string; value: string | boolean }[] = []
      const failingNativeEffort = deferred<unknown>()
      let failFirstEffort = true
      hostMock.mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.prepare') {
          return Promise.resolve(makePreparedSummary('prep-1', 'pi', nativeConfig))
        }
        if (method === 'sessions.setConfigOption') {
          const call = params as { sessionId: string; optionId: string; value: string | boolean }
          setOptionCalls.push(call)
          if (call.optionId === 'thought_level' && call.value === 'high' && failFirstEffort) {
            failFirstEffort = false
            return failingNativeEffort.promise
          }
          return Promise.resolve(undefined)
        }
        return Promise.resolve(undefined)
      })

      await preparedMod.prepare({
        hostId: null,
        agentId: 'pi',
        projectPath: '/project',
        parentId: null,
      })

      // First trigger an in-flight native effort RPC that will reject (e.g. before switching to a custom provider).
      preparedMod.setOption(null, 'pi', 'thought_level', 'high')
      expect(setOptionCalls).toEqual([
        { sessionId: 'prep-1', optionId: 'thought_level', value: 'high' },
      ])

      // Now select a custom-provider thinking level with sendToPrepared: false.
      preparedMod.setOption(null, 'pi', 'thought_level', 'max', { sendToPrepared: false })
      expect(optionsMod.picksOf(optionsMod.useAgentOptionsStore.getState(), null, 'pi')).toEqual({
        thought_level: 'max',
      })
      // Must NOT send another sessions.setConfigOption RPC to the native prepared session.
      expect(setOptionCalls).toHaveLength(1)

      // Even after the earlier native RPC fails, the draft-only custom pick must stay intact and settle cleanly.
      failingNativeEffort.reject(new Error('Thinking level high is not supported by native/plain'))
      await flushMicrotasks()
      await flushMicrotasks()
      expect(optionsMod.picksOf(optionsMod.useAgentOptionsStore.getState(), null, 'pi')).toEqual({
        thought_level: 'max',
      })
      await expect(
        preparedMod.settleOptions(null, 'pi', { ignoreOptionIds: ['thought_level'] }),
      ).resolves.toBeUndefined()

      // Building create options preserves the custom-provider thought_level pick over the native 'off' prepared value.
      const state = optionsMod.useAgentOptionsStore.getState()
      const picks = optionsMod.picksOf(state, null, 'pi')
      const baseOptions = startOptionsMod.startValues(state.byId.pi, picks, {
        startMode: true,
        prepared: state.prepared?.summary?.prepared?.config,
      })
      const createOptions = { ...baseOptions, thought_level: picks?.thought_level }
      expect(createOptions.thought_level).toBe('max')

      // Switching back to a native reasoning model clears draft-only tracking and flushes the carried level.
      preparedMod.setOption(null, 'pi', 'model', 'native/reasoner')
      await preparedMod.settleOptions(null, 'pi')
      expect(setOptionCalls).toEqual([
        { sessionId: 'prep-1', optionId: 'thought_level', value: 'high' },
        { sessionId: 'prep-1', optionId: 'model', value: 'native/reasoner' },
        { sessionId: 'prep-1', optionId: 'thought_level', value: 'high' },
      ])
    })

    it('preserves draft-only effort picks across an in-flight native sessions.prepare and ignores stale thought_level refusals', async () => {
      const optionsMod = await import('./agent-options')
      const preparedMod = await import('@renderer/features/session/new-session/prepared')

      const nativeConfig: ConfigOption[] = [
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          value: 'auto',
          choices: [
            { value: 'auto', name: 'Auto' },
            { value: 'plan', name: 'Plan' },
          ],
        },
        {
          id: 'thought_level',
          name: 'Thinking',
          category: 'thought_level',
          type: 'select',
          value: 'off',
          choices: [{ value: 'off', name: 'Thinking: off' }],
        },
      ]

      const prepDeferred = deferred<SessionSummary>()
      const prepareCalls: Record<string, unknown>[] = []
      const setOptionCalls: { optionId: string; value: string | boolean }[] = []

      hostMock.mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.prepare') {
          prepareCalls.push(params ?? {})
          return prepDeferred.promise
        }
        if (method === 'sessions.setConfigOption') {
          const call = params as { optionId: string; value: string | boolean }
          setOptionCalls.push({ optionId: call.optionId, value: call.value })
          if (call.optionId === 'thought_level') {
            return Promise.reject(new Error('Unsupported thinking level'))
          }
          if (call.optionId === 'mode' && call.value === 'plan') {
            return Promise.reject(new Error('Plan mode unavailable'))
          }
          return Promise.resolve(undefined)
        }
        return Promise.resolve(undefined)
      })

      // Draft-only custom-provider effort pick set before prepare starts is omitted from sessions.prepare.
      preparedMod.setOption(null, 'pi', 'thought_level', 'high', { sendToPrepared: false })
      const preparing = preparedMod.prepare({
        hostId: null,
        agentId: 'pi',
        projectPath: '/project',
        parentId: null,
      })
      expect(prepareCalls).toEqual([{ agentId: 'pi', projectPath: '/project' }])

      // Updating the draft-only effort while prepare is still opening keeps it out of flushPicks.
      preparedMod.setOption(null, 'pi', 'thought_level', 'max', { sendToPrepared: false })
      prepDeferred.resolve(makePreparedSummary('prep-2', 'pi', nativeConfig))
      await preparing
      await flushMicrotasks()

      expect(setOptionCalls).toEqual([])
      expect(optionsMod.picksOf(optionsMod.useAgentOptionsStore.getState(), null, 'pi')).toEqual({
        thought_level: 'max',
      })

      // A stale refusal on thought_level is ignored when settleOptions ignores thought_level,
      // while a refusal on mode still surfaces.
      preparedMod.setOption(null, 'pi', 'thought_level', 'high')
      preparedMod.setOption(null, 'pi', 'mode', 'plan')
      await flushMicrotasks()
      await flushMicrotasks()
      await expect(
        preparedMod.settleOptions(null, 'pi', { ignoreOptionIds: ['thought_level'] }),
      ).rejects.toThrow('Plan mode unavailable')

      // After clearing a thought_level refusal via clearOptionRefused, settleOptions resolves cleanly.
      preparedMod.setOption(null, 'pi', 'thought_level', 'high')
      await flushMicrotasks()
      await flushMicrotasks()
      preparedMod.clearOptionRefused(null, 'pi', 'thought_level')
      await expect(preparedMod.settleOptions(null, 'pi')).resolves.toBeUndefined()
    })

    it('keeps unpicked Codex speed defaults out of startValues and picks while preserving explicit picks (#7270)', async () => {
      const optionsMod = await import('./agent-options')
      const preparedMod = await import('@renderer/features/session/new-session/prepared')
      const startOptionsMod = await import('@renderer/features/session/new-session/start-options')

      const fastOff: ConfigOption = {
        id: 'fast-mode',
        name: 'Fast mode',
        category: 'model_config',
        type: 'boolean',
        value: false,
      }
      const fastOn: ConfigOption = { ...fastOff, value: true }
      const speedStd: ConfigOption = {
        id: 'service-tier',
        name: 'Speed',
        category: 'model_config',
        type: 'select',
        value: 'default',
        choices: [
          { value: 'default', name: 'Standard' },
          { value: 'priority', name: 'Fast' },
          { value: 'ultrafast', name: 'Ultrafast' },
        ],
      }
      const codexModel: ConfigOption = {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gpt-6-luna',
        choices: [
          { value: 'gpt-6-luna', name: '6 Luna' },
          { value: 'gpt-6.3-astra', name: '6.3 Astra' },
          { value: 'gpt-6.2-sol', name: '6.2 Sol' },
        ],
      }

      const entry = {
        agentId: 'codex' as const,
        config: [codexModel],
        levels: {},
        speeds: {
          'gpt-6.3-astra': fastOff,
          'gpt-6.2-sol': speedStd,
        },
        noSpeeds: ['gpt-6-luna'],
        remembered: {},
        observedAt: 1,
        pinned: [],
        recent: [],
      }

      // 1. Switching to a speed-capable model without picking speed omits the default speed so it
      // does not pollute remembered choices or override a changed config.toml.
      expect(startOptionsMod.startValues(entry, { model: 'gpt-6.2-sol' })).toEqual({
        model: 'gpt-6.2-sol',
      })
      expect(startOptionsMod.startValues(entry, { model: 'gpt-6.3-astra' })).toEqual({
        model: 'gpt-6.3-astra',
      })

      // 2. An explicit speed pick is always sent even when it equals the cached default.
      expect(
        startOptionsMod.startValues(entry, { model: 'gpt-6.3-astra', 'fast-mode': false }),
      ).toEqual({
        model: 'gpt-6.3-astra',
        'fast-mode': false,
      })

      // 3. Switching models on a prepared session carries the live speed across model representations
      // instead of reverting to stale cached entry.speeds values.
      const carried = startOptionsMod.preparedConfig(
        [{ ...codexModel, value: 'gpt-6.3-astra' }, fastOn],
        {},
        { model: 'gpt-6.2-sol' },
        undefined,
        entry.speeds,
        entry.noSpeeds,
      )
      expect(carried.find((o) => o.id === 'service-tier')?.value).toBe('priority')

      // 4. Discarding or recreating a prepared session does not turn untouched fast-mode=false into
      // an explicit pick, while still keeping options the user actually changed via setOption.
      const prepConfig: ConfigOption[] = [{ ...codexModel, value: 'gpt-6.3-astra' }, fastOff]
      optionsMod.useAgentOptionsStore.setState({
        loaded: true,
        byId: { codex: entry },
        picks: {},
        prepared: null,
      })
      hostMock.mockImplementation((method: string) => {
        if (method === 'sessions.prepare') {
          return Promise.resolve(makePreparedSummary('prep-codex-1', 'codex', prepConfig))
        }
        return Promise.resolve(undefined)
      })

      await preparedMod.prepare({
        hostId: null,
        agentId: 'codex',
        projectPath: '/project',
        parentId: null,
      })
      // User never touched fast-mode; host drops the prepared session (e.g. after config.toml edit).
      expect(preparedMod.preparedRemoved('prep-codex-1')).toBe(true)
      expect(
        optionsMod.picksOf(optionsMod.useAgentOptionsStore.getState(), null, 'codex'),
      ).toBeUndefined()

      // When the user explicitly sets fast-mode=false on a prepared session, discarding keeps it.
      await preparedMod.prepare({
        hostId: null,
        agentId: 'codex',
        projectPath: '/project',
        parentId: null,
      })
      preparedMod.setOption(null, 'codex', 'fast-mode', false)
      await preparedMod.settleOptions(null, 'codex')
      preparedMod.discardPrepared()
      expect(optionsMod.picksOf(optionsMod.useAgentOptionsStore.getState(), null, 'codex')).toEqual(
        {
          'fast-mode': false,
        },
      )
      preparedMod.sessionStarted(null, 'codex', 'final-session')
    })

    it('exposes and propagates Codex collaboration_mode picks on New session before the first message (#7024)', async () => {
      const optionsMod = await import('./agent-options')
      const preparedMod = await import('@renderer/features/session/new-session/prepared')
      const startOptionsMod = await import('@renderer/features/session/new-session/start-options')
      const composerOptionsMod = await import('@renderer/features/session/composer/options')

      const codexMode: ConfigOption = {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        value: 'agent',
        choices: [
          { value: 'read-only', name: 'Read-only' },
          { value: 'agent', name: 'Auto review' },
        ],
      }
      const collabDefault: ConfigOption = {
        id: 'collaboration_mode',
        name: 'Collaboration mode',
        category: 'other',
        type: 'select',
        value: 'default',
        choices: [
          { value: 'default', name: 'Default' },
          { value: 'plan', name: 'Plan' },
        ],
      }
      const codexModel: ConfigOption = {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        value: 'gpt-6-luna',
        choices: [{ value: 'gpt-6-luna', name: '6 Luna' }],
      }

      const cachedConfig: ConfigOption[] = [codexMode, collabDefault, codexModel]
      const entry = {
        agentId: 'codex' as const,
        config: cachedConfig,
        levels: {},
        remembered: {},
        observedAt: 1,
        pinned: [],
        recent: [],
      }
      optionsMod.useAgentOptionsStore.setState({
        loaded: true,
        byId: { codex: entry },
        picks: {},
        prepared: null,
      })

      // 1. Even before a prepared session answers, New session exposes collaboration_mode from
      // cached startConfig, filters primary/model_config/boolean options, and omits it in workflow mode.
      const beforePrepare = startOptionsMod.startConfig(entry, undefined, { startMode: true })
      const serviceTier: ConfigOption = {
        id: 'service-tier',
        name: 'Speed',
        category: 'model_config',
        type: 'select',
        value: 'default',
        choices: [
          { value: 'default', name: 'Standard' },
          { value: 'priority', name: 'Fast' },
        ],
      }
      const boolOther: ConfigOption = {
        id: 'auto_approve',
        name: 'Auto-approve',
        category: 'other',
        type: 'boolean',
        value: false,
      }
      const secondaryProvider: ConfigOption = {
        id: 'provider',
        name: 'Provider',
        category: 'other',
        type: 'select',
        value: 'anthropic',
        choices: [
          { value: 'anthropic', name: 'Anthropic' },
          { value: 'openai', name: 'OpenAI' },
        ],
      }
      const extras = composerOptionsMod.composerExtraSelectOptions(
        [...beforePrepare, serviceTier, boolOther],
        {
          modeId: beforePrepare.find((o) => o.category === 'mode')?.id,
          modelId: beforePrepare.find((o) => o.category === 'model')?.id,
        },
      )
      expect(extras.left.map((o) => o.id)).toEqual(['collaboration_mode'])
      expect(extras.right).toEqual([])
      expect(
        composerOptionsMod.composerExtraSelectOptions(
          [...beforePrepare, secondaryProvider],
          {
            modeId: beforePrepare.find((o) => o.category === 'mode')?.id,
            modelId: beforePrepare.find((o) => o.category === 'model')?.id,
          },
          { workflowMode: true },
        ),
      ).toEqual({ left: [secondaryProvider], right: [] })
      expect(composerOptionsMod.composerExtraSelectOptions(null, {})).toEqual({
        left: [],
        right: [],
      })

      const setOptionCalls: Array<{ sessionId: string; optionId: string; value: unknown }> = []
      let prepConfig: ConfigOption[] = cachedConfig.map((o) => ({ ...o }))
      hostMock.mockImplementation((method: string, params: Record<string, unknown>) => {
        if (method === 'sessions.prepare') {
          const initialOpts = (params.options ?? {}) as Record<string, string | boolean>
          prepConfig = cachedConfig.map((o) =>
            o.id in initialOpts ? { ...o, value: initialOpts[o.id]! } : { ...o },
          )
          return Promise.resolve(makePreparedSummary('prep-collab-1', 'codex', prepConfig))
        }
        if (method === 'sessions.setConfigOption') {
          setOptionCalls.push({
            sessionId: String(params.sessionId),
            optionId: String(params.optionId),
            value: params.value,
          })
          prepConfig = prepConfig.map((o) =>
            o.id === params.optionId ? { ...o, value: params.value as string | boolean } : o,
          )
          preparedMod.receivePrepared(
            { ...makePreparedSummary(String(params.sessionId), 'codex', prepConfig), bot: null },
            null,
          )
          return Promise.resolve(undefined)
        }
        return Promise.resolve(undefined)
      })

      await preparedMod.prepare({
        hostId: null,
        agentId: 'codex',
        projectPath: '/project',
        parentId: null,
      })

      // 2. Picking Plan collaboration mode before sending dispatches to the prepared session and
      // is carried by startValues (for both adopted and non-adopted/worktree session creation).
      preparedMod.setOption(null, 'codex', 'collaboration_mode', 'plan')
      await preparedMod.settleOptions(null, 'codex')
      expect(setOptionCalls).toContainEqual({
        sessionId: 'prep-collab-1',
        optionId: 'collaboration_mode',
        value: 'plan',
      })

      const stateAfterPick = optionsMod.useAgentOptionsStore.getState()
      const preparedList = optionsMod.preparedFor(stateAfterPick, null, 'codex')?.summary?.prepared
        ?.config
      expect(preparedList?.find((o) => o.id === 'collaboration_mode')?.value).toBe('plan')
      expect(
        startOptionsMod.startValues(entry, optionsMod.picksOf(stateAfterPick, null, 'codex'), {
          startMode: true,
          prepared: preparedList,
        }),
      ).toMatchObject({ collaboration_mode: 'plan' })

      // 3. Discarding while staying on top-level New session keeps the touched collaboration_mode;
      // switching to a sub-session (`keepMode: false`) clears it so it never bleeds into children.
      preparedMod.discardPrepared({ keepMode: true })
      expect(
        optionsMod.picksOf(optionsMod.useAgentOptionsStore.getState(), null, 'codex'),
      ).toMatchObject({ collaboration_mode: 'plan' })

      optionsMod.clearModePick(null, 'codex')
      expect(
        optionsMod.picksOf(optionsMod.useAgentOptionsStore.getState(), null, 'codex'),
      ).toBeUndefined()

      preparedMod.sessionStarted(null, 'codex', 'final-collab-session')
    })
  })

  describe('files store missing & changedOnDisk recovery (#6482)', () => {
    it('resets missing to false when a missing file recovers on subsequent readOpenFile', async () => {
      const filesMod = await import('./files')

      const project = '/project'
      const panel = 's1'
      const path = 'report.docx'
      let shouldFail = true

      hostMock.mockImplementation((method: string) => {
        if (method === 'files.read') {
          if (shouldFail) {
            return Promise.reject(Object.assign(new Error('not found'), { code: 'not_found' }))
          }
          return Promise.resolve(makeTextContent(path, 'restored', 'v1'))
        }
        return Promise.resolve(undefined)
      })

      filesMod.notePanel(panel, project)
      filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      await flushMicrotasks()

      expect(filesMod.useFilesStore.getState().open[project]?.[0]?.missing).toBe(true)
      expect(filesMod.useFilesStore.getState().open[project]?.[0]?.error).toBe('not found')

      shouldFail = false
      filesMod.readAgain(project, path)
      await flushMicrotasks()

      const recovered = filesMod.useFilesStore.getState().open[project]?.[0]
      expect(recovered?.missing).toBe(false)
      expect(recovered?.error).toBeNull()
      expect(recovered?.content).toEqual(makeTextContent(path, 'restored', 'v1'))
    })

    it('clears changedOnDisk and unblocks autoSaveFile when disk reverts to buffer.version or kept', async () => {
      const filesMod = await import('./files')

      const project = '/project'
      const panel = 's1'
      const path = 'notes.txt'
      let diskContent = makeTextContent(path, 'v0', 'v0')
      const writes: string[] = []

      hostMock.mockImplementation((method: string, params?: { text?: string }) => {
        if (method === 'files.read') return Promise.resolve(diskContent)
        if (method === 'files.write') {
          writes.push(params?.text ?? '')
          return Promise.resolve({ version: 'v-saved', size: (params?.text ?? '').length })
        }
        return Promise.resolve(undefined)
      })

      filesMod.notePanel(panel, project)
      filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      await flushMicrotasks()

      const base = EditorState.create({ doc: 'v0' })
      filesMod.putBuffer(project, {
        path,
        version: 'v0',
        base: base.doc,
        state: EditorState.create({ doc: 'local edits' }),
        scroll: null,
        jumped: 0,
      })
      filesMod.setDirty(project, path, true)

      // External edit changes disk version -> marks changedOnDisk and blocks autoSaveFile.
      diskContent = makeTextContent(path, 'external', 'v1')
      filesMod.readAgain(project, path)
      await flushMicrotasks()

      let state = filesMod.useFilesStore.getState().open[project]?.[0]
      expect(state?.changedOnDisk).toBe(true)
      expect(state?.diskVersion).toBe('v1')
      expect(await filesMod.autoSaveFile(project, path)).toBe(false)
      expect(writes).toEqual([])

      // Disk file reverts to baseline buffer.version -> clears changedOnDisk and unblocks autosave.
      diskContent = makeTextContent(path, 'v0', 'v0')
      filesMod.readAgain(project, path)
      await flushMicrotasks()

      state = filesMod.useFilesStore.getState().open[project]?.[0]
      expect(state?.changedOnDisk).toBe(false)
      expect(state?.diskVersion).toBeNull()
      expect(state?.missing).toBe(false)
      expect(await filesMod.autoSaveFile(project, path)).toBe(true)
      expect(writes).toEqual(['local edits'])
    })

    it('clears missing on dirty file recovery even when disk content matches buffer.version', async () => {
      const filesMod = await import('./files')

      const project = '/project'
      const panel = 's1'
      const path = 'dirty.txt'
      let failNotFound = false

      hostMock.mockImplementation((method: string) => {
        if (method === 'files.read') {
          if (failNotFound) {
            return Promise.reject(Object.assign(new Error('missing'), { code: 'not_found' }))
          }
          return Promise.resolve(makeTextContent(path, 'v0', 'v0'))
        }
        return Promise.resolve(undefined)
      })

      filesMod.notePanel(panel, project)
      filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      await flushMicrotasks()

      filesMod.putBuffer(project, {
        path,
        version: 'v0',
        base: EditorState.create({ doc: 'v0' }).doc,
        state: EditorState.create({ doc: 'edited' }),
        scroll: null,
        jumped: 0,
      })
      filesMod.setDirty(project, path, true)

      failNotFound = true
      filesMod.readAgain(project, path)
      await flushMicrotasks()
      expect(filesMod.useFilesStore.getState().open[project]?.[0]?.missing).toBe(true)

      failNotFound = false
      filesMod.readAgain(project, path)
      await flushMicrotasks()
      const recovered = filesMod.useFilesStore.getState().open[project]?.[0]
      expect(recovered?.missing).toBe(false)
      expect(recovered?.error).toBeNull()
      expect(recovered?.changedOnDisk).toBe(false)
    })
  })

  describe('files store binary & too-large conflict resolution (#7247)', () => {
    it('lets keepEdits + saveFile overwrite a versioned binary disk change and still guards subsequent edits', async () => {
      const filesMod = await import('./files')

      const project = '/project'
      const panel = 's1'
      const path = 'sample.txt'
      let diskContent: Record<string, unknown> = makeTextContent(path, 'A', 'v-a')
      let diskVersion = 'v-a'
      const writes: Array<{ text?: string; version?: string | null }> = []

      hostMock.mockImplementation(
        (method: string, params?: { text?: string; version?: string | null }) => {
          if (method === 'files.read') return Promise.resolve(diskContent)
          if (method === 'files.write') {
            writes.push({ text: params?.text, version: params?.version })
            if (params?.version !== diskVersion) {
              return Promise.reject(
                Object.assign(new Error('changed on disk'), { code: 'conflict' }),
              )
            }
            diskVersion = `v-saved-${writes.length}`
            diskContent = makeTextContent(path, params?.text ?? '', diskVersion)
            return Promise.resolve({ version: diskVersion, size: (params?.text ?? '').length })
          }
          return Promise.resolve(undefined)
        },
      )

      filesMod.notePanel(panel, project)
      filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      await flushMicrotasks()

      filesMod.putBuffer(project, {
        path,
        version: 'v-a',
        base: EditorState.create({ doc: 'A' }).doc,
        state: EditorState.create({ doc: 'B' }),
        scroll: null,
        jumped: 0,
      })
      filesMod.setDirty(project, path, true)

      // External overwrite turns disk into binary with a verifiable version.
      diskVersion = 'v-bin-1'
      diskContent = { kind: 'binary', path, size: 4, version: 'v-bin-1' }
      filesMod.readAgain(project, path)
      await flushMicrotasks()

      let state = filesMod.useFilesStore.getState().open[project]?.[0]
      expect(state?.changedOnDisk).toBe(true)
      expect(state?.diskVersion).toBe('v-bin-1')
      expect(state?.diskKind).toBe('binary')
      expect(await filesMod.autoSaveFile(project, path)).toBe(false)
      expect(writes).toEqual([])

      // Keep mine stores the binary disk version and allows saveFile to succeed cleanly.
      expect(filesMod.keepEdits(project, path)).toBe(true)
      state = filesMod.useFilesStore.getState().open[project]?.[0]
      expect(state?.changedOnDisk).toBe(false)
      expect(state?.kept).toBe('v-bin-1')

      expect(await filesMod.saveFile(project, path)).toBe(true)
      expect(writes).toEqual([{ text: 'B', version: 'v-bin-1' }])
      state = filesMod.useFilesStore.getState().open[project]?.[0]
      expect(state?.dirty).toBe(false)
      expect(state?.changedOnDisk).toBe(false)
      expect(state?.kept).toBeNull()
      expect(state?.diskKind).toBeNull()

      // A further external modification after clicking Keep mine still triggers conflict.
      filesMod.putBuffer(project, {
        path,
        version: diskVersion,
        base: EditorState.create({ doc: 'B' }).doc,
        state: EditorState.create({ doc: 'B2' }),
        scroll: null,
        jumped: 0,
      })
      filesMod.setDirty(project, path, true)

      diskVersion = 'v-bin-2'
      diskContent = { kind: 'binary', path, size: 4, version: 'v-bin-2' }
      filesMod.readAgain(project, path)
      await flushMicrotasks()
      expect(filesMod.keepEdits(project, path)).toBe(true)

      diskVersion = 'v-bin-3'
      diskContent = { kind: 'binary', path, size: 4, version: 'v-bin-3' }
      expect(await filesMod.saveFile(project, path)).toBe(false)

      state = filesMod.useFilesStore.getState().open[project]?.[0]
      expect(state?.changedOnDisk).toBe(true)
      expect(state?.diskVersion).toBe('v-bin-3')
      expect(state?.diskKind).toBe('binary')
      expect(filesMod.getBuffer(project, path)?.state.sliceDoc()).toBe('B2')
    })

    it('lets keepEdits + autoSaveFile overwrite a versioned too-large disk change while blocking newer changes', async () => {
      const filesMod = await import('./files')

      const project = '/project'
      const panel = 's1'
      const path = 'sample.txt'
      let diskContent: Record<string, unknown> = makeTextContent(path, 'A', 'v-a')
      let diskVersion = 'v-a'
      const writes: Array<{ text?: string; version?: string | null }> = []

      hostMock.mockImplementation(
        (method: string, params?: { text?: string; version?: string | null }) => {
          if (method === 'files.read') return Promise.resolve(diskContent)
          if (method === 'files.write') {
            writes.push({ text: params?.text, version: params?.version })
            if (params?.version !== diskVersion) {
              return Promise.reject(
                Object.assign(new Error('changed on disk'), { code: 'conflict' }),
              )
            }
            diskVersion = `v-saved-${writes.length}`
            diskContent = makeTextContent(path, params?.text ?? '', diskVersion)
            return Promise.resolve({ version: diskVersion, size: (params?.text ?? '').length })
          }
          return Promise.resolve(undefined)
        },
      )

      filesMod.notePanel(panel, project)
      filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      await flushMicrotasks()

      filesMod.putBuffer(project, {
        path,
        version: 'v-a',
        base: EditorState.create({ doc: 'A' }).doc,
        state: EditorState.create({ doc: 'B' }),
        scroll: null,
        jumped: 0,
      })
      filesMod.setDirty(project, path, true)

      diskVersion = 'stat:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
      diskContent = {
        kind: 'too-large',
        path,
        size: 1_048_577,
        limit: 1_048_576,
        version: diskVersion,
      }
      filesMod.readAgain(project, path)
      await flushMicrotasks()

      let state = filesMod.useFilesStore.getState().open[project]?.[0]
      expect(state?.changedOnDisk).toBe(true)
      expect(state?.diskVersion).toBe(diskVersion)
      expect(state?.diskKind).toBe('too-large')
      expect(await filesMod.autoSaveFile(project, path)).toBe(false)

      expect(filesMod.keepEdits(project, path)).toBe(true)
      // Re-reading the same oversize version keeps changedOnDisk cleared.
      filesMod.readAgain(project, path)
      await flushMicrotasks()
      expect(filesMod.useFilesStore.getState().open[project]?.[0]?.changedOnDisk).toBe(false)

      expect(await filesMod.autoSaveFile(project, path)).toBe(true)
      expect(writes).toEqual([
        {
          text: 'B',
          version: 'stat:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        },
      ])
      state = filesMod.useFilesStore.getState().open[project]?.[0]
      expect(state?.dirty).toBe(false)
      expect(state?.changedOnDisk).toBe(false)
      expect(state?.diskKind).toBeNull()
    })

    it('avoids silent conflict loop on legacy hosts without binary/too-large version and lets users save a copy', async () => {
      const filesMod = await import('./files')

      const project = '/project'
      const panel = 's1'
      const path = 'sample.txt'
      let diskContent: FileContent = makeTextContent(path, 'A', 'v-a')
      const createdPaths: string[] = []
      const writes: Array<{ path?: string; text?: string; version?: string | null }> = []

      hostMock.mockImplementation(
        (method: string, params?: { path?: string; text?: string; version?: string | null }) => {
          if (method === 'files.read') {
            if (params?.path === path) return Promise.resolve(diskContent)
            return Promise.resolve(makeTextContent(params?.path ?? 'copy', 'B', 'v-copy'))
          }
          if (method === 'files.create') {
            if (params?.path === 'sample copy.txt') {
              return Promise.reject(
                Object.assign(new Error('already exists'), { code: 'conflict' }),
              )
            }
            if (params?.path) createdPaths.push(params.path)
            return Promise.resolve(undefined)
          }
          if (method === 'files.write') {
            writes.push({ path: params?.path, text: params?.text, version: params?.version })
            if (params?.path === path) {
              return Promise.reject(
                Object.assign(new Error('changed on disk'), { code: 'conflict' }),
              )
            }
            return Promise.resolve({ version: 'v-copy', size: (params?.text ?? '').length })
          }
          return Promise.resolve(undefined)
        },
      )

      filesMod.notePanel(panel, project)
      filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      await flushMicrotasks()

      filesMod.putBuffer(project, {
        path,
        version: 'v-a',
        base: EditorState.create({ doc: 'A' }).doc,
        state: EditorState.create({ doc: 'B' }),
        scroll: null,
        jumped: 0,
      })
      filesMod.setDirty(project, path, true)

      // Legacy host returns binary without a version token.
      diskContent = { kind: 'binary', path, size: 4 }
      filesMod.readAgain(project, path)
      await flushMicrotasks()

      let state = filesMod.useFilesStore.getState().open[project]?.[0]
      expect(state?.changedOnDisk).toBe(true)
      expect(state?.diskVersion).toBeNull()
      expect(state?.diskKind).toBe('binary')

      // keepEdits refuses to dismiss the conflict and surfaces a clear error instead of looping.
      expect(filesMod.keepEdits(project, path)).toBe(false)
      state = filesMod.useFilesStore.getState().open[project]?.[0]
      expect(state?.changedOnDisk).toBe(true)
      expect(state?.kept).toBeNull()
      expect(state?.saveError).toBeTruthy()
      expect(filesMod.getBuffer(project, path)?.state.sliceDoc()).toBe('B')

      // autoSaveFile stays blocked without hitting files.write.
      expect(await filesMod.autoSaveFile(project, path)).toBe(false)
      expect(writes).toEqual([])

      // Explicit saveFile against the legacy binary file also reports a non-null saveError.
      expect(await filesMod.saveFile(project, path)).toBe(false)
      state = filesMod.useFilesStore.getState().open[project]?.[0]
      expect(state?.changedOnDisk).toBe(true)
      expect(state?.diskVersion).toBeNull()
      expect(state?.saveError).toBeTruthy()
      expect(filesMod.getBuffer(project, path)?.state.sliceDoc()).toBe('B')

      // Switching to legacy too-large without version updates diskKind and keeps error coherent.
      const binaryError = state?.saveError
      diskContent = { kind: 'too-large', path, size: 1_048_577, limit: 1_048_576 }
      filesMod.readAgain(project, path)
      await flushMicrotasks()
      state = filesMod.useFilesStore.getState().open[project]?.[0]
      expect(state?.changedOnDisk).toBe(true)
      expect(state?.diskVersion).toBeNull()
      expect(state?.diskKind).toBe('too-large')
      expect(state?.saveError).toBeTruthy()
      expect(state?.saveError).not.toBe(binaryError)

      // Saving a copy skips existing "sample copy.txt" and preserves user edits in "sample copy 2.txt".
      const copyPath = await filesMod.saveEditsAsCopy(project, path)
      expect(copyPath).toBe('sample copy 2.txt')
      expect(createdPaths).toEqual(['sample copy 2.txt'])
      expect(writes.at(-1)).toEqual({
        path: 'sample copy 2.txt',
        text: 'B',
        version: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      })
      expect(filesMod.getBuffer(project, path)?.state.sliceDoc()).toBe('B')

      // When the disk file recovers back to the baseline text version, conflict and saveError clear.
      diskContent = makeTextContent(path, 'A', 'v-a')
      filesMod.readAgain(project, path)
      await flushMicrotasks()
      state = filesMod.useFilesStore.getState().open[project]?.[0]
      expect(state?.changedOnDisk).toBe(false)
      expect(state?.diskKind).toBeNull()
      expect(state?.saveError).toBeNull()
    })
  })

  describe('files store keepEdits undo and disk version sync (#7087)', () => {
    it('clears kept overwrite version on keyboard undo and external reload so saves carry the latest disk version', async () => {
      const filesMod = await import('./files')

      const project = '/project'
      const panel = 's1'
      const path = 'notes.txt'
      let diskText = 'A'
      let diskVersion = 'v-A'
      const writes: Array<{ text?: string; version?: string | null }> = []

      hostMock.mockImplementation(
        (method: string, params?: { text?: string; version?: string | null }) => {
          if (method === 'files.read') {
            return Promise.resolve(makeTextContent(path, diskText, diskVersion))
          }
          if (method === 'files.write') {
            writes.push({ text: params?.text, version: params?.version })
            if (params?.version !== diskVersion) {
              return Promise.reject(
                Object.assign(new Error('changed on disk'), { code: 'conflict' }),
              )
            }
            diskText = params?.text ?? ''
            diskVersion = `v-saved-${writes.length}`
            return Promise.resolve({ version: diskVersion, size: diskText.length })
          }
          return Promise.resolve(undefined)
        },
      )

      filesMod.notePanel(panel, project)
      filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      await flushMicrotasks()

      const baseA = EditorState.create({ doc: 'A' })
      const buffer: import('./files').Buffer = {
        path,
        version: 'v-A',
        base: baseA.doc,
        state: EditorState.create({ doc: 'A-local' }),
        scroll: null,
        jumped: 0,
      }
      filesMod.putBuffer(project, buffer)
      filesMod.setDirty(project, path, true)

      // External process writes B -> conflict bar appears -> user clicks "Keep mine".
      diskText = 'B'
      diskVersion = 'v-B'
      filesMod.readAgain(project, path)
      await flushMicrotasks()

      expect(filesMod.useFilesStore.getState().open[project]?.[0]).toMatchObject({
        changedOnDisk: true,
        diskVersion: 'v-B',
      })
      expect(filesMod.keepEdits(project, path)).toBe(true)
      expect(filesMod.useFilesStore.getState().open[project]?.[0]).toMatchObject({
        changedOnDisk: false,
        kept: 'v-B',
      })

      // Keyboard Cmd/Ctrl+Z undoes back to clean A before saving.
      buffer.state = baseA
      filesMod.setDirty(project, path, false)
      expect(filesMod.useFilesStore.getState().open[project]?.[0]).toMatchObject({
        dirty: false,
        changedOnDisk: false,
        diskVersion: null,
        kept: null,
      })

      // External process writes C; clean file loads C and CodeEditor syncs buffer baseline to C.
      diskText = 'C'
      diskVersion = 'v-C'
      filesMod.readAgain(project, path)
      await flushMicrotasks()

      const reloaded = filesMod.useFilesStore.getState().open[project]?.[0]
      expect(reloaded?.content).toEqual(makeTextContent(path, 'C', 'v-C'))
      expect(reloaded?.kept).toBeNull()

      const baseC = EditorState.create({ doc: 'C' })
      buffer.version = 'v-C'
      buffer.base = baseC.doc
      buffer.state = EditorState.create({ doc: 'C-manual' })
      filesMod.setDirty(project, path, true)

      // Manual save sends v-C (never stale v-B) and succeeds.
      expect(await filesMod.saveFile(project, path)).toBe(true)
      expect(writes).toEqual([{ text: 'C-manual', version: 'v-C' }])
      expect(filesMod.useFilesStore.getState().open[project]?.[0]).toMatchObject({
        dirty: false,
        kept: null,
        saveError: null,
      })

      // Subsequent edit + auto-save carries the latest saved version and succeeds.
      buffer.state = EditorState.create({ doc: 'C-auto' })
      filesMod.setDirty(project, path, true)
      expect(await filesMod.autoSaveFile(project, path)).toBe(true)
      expect(writes).toEqual([
        { text: 'C-manual', version: 'v-C' },
        { text: 'C-auto', version: 'v-saved-1' },
      ])
    })

    it('clears stale kept token on disk changes and re-evaluates conflict retries against the baseline', async () => {
      const filesMod = await import('./files')

      const project = '/project'
      const path = 'recover.txt'
      let diskText = 'A'
      let diskVersion = 'v-A'
      const writes: Array<{ text?: string; version?: string | null }> = []

      hostMock.mockImplementation(
        (method: string, params?: { text?: string; version?: string | null }) => {
          if (method === 'files.read') {
            return Promise.resolve(makeTextContent(path, diskText, diskVersion))
          }
          if (method === 'files.write') {
            writes.push({ text: params?.text, version: params?.version })
            if (params?.version !== diskVersion) {
              return Promise.reject(
                Object.assign(new Error('changed on disk'), { code: 'conflict' }),
              )
            }
            diskText = params?.text ?? ''
            diskVersion = `v-saved-${writes.length}`
            return Promise.resolve({ version: diskVersion, size: diskText.length })
          }
          return Promise.resolve(undefined)
        },
      )

      filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      await flushMicrotasks()

      const buffer: import('./files').Buffer = {
        path,
        version: 'v-A',
        base: EditorState.create({ doc: 'A' }).doc,
        state: EditorState.create({ doc: 'local-1' }),
        scroll: null,
        jumped: 0,
      }
      filesMod.putBuffer(project, buffer)
      filesMod.setDirty(project, path, true)

      // Keep mine for B, then external writes C while dirty -> kept clears and conflict bar shows C.
      diskText = 'B'
      diskVersion = 'v-B'
      filesMod.readAgain(project, path)
      await flushMicrotasks()
      expect(filesMod.keepEdits(project, path)).toBe(true)

      diskText = 'C'
      diskVersion = 'v-C'
      filesMod.readAgain(project, path)
      await flushMicrotasks()
      expect(filesMod.useFilesStore.getState().open[project]?.[0]).toMatchObject({
        changedOnDisk: true,
        diskVersion: 'v-C',
        kept: null,
      })

      // Keep mine for C, then disk reverts to baseline A before save without an intervening read:
      // save hits conflict on v-C, clears kept, re-reads A matching buffer.version, and retries with v-A.
      expect(filesMod.keepEdits(project, path)).toBe(true)
      diskText = 'A'
      diskVersion = 'v-A'
      expect(await filesMod.saveFile(project, path)).toBe(true)
      expect(writes).toEqual([
        { text: 'local-1', version: 'v-C' },
        { text: 'local-1', version: 'v-A' },
      ])
      expect(filesMod.useFilesStore.getState().open[project]?.[0]).toMatchObject({
        dirty: false,
        kept: null,
        changedOnDisk: false,
        saveError: null,
      })

      // Keep mine for D, then disk moves to E without an intervening read:
      // save hits conflict on v-D, clears kept, re-reads E, and resurfaces the conflict bar for E.
      writes.length = 0
      const savedVersion = diskVersion
      buffer.state = EditorState.create({ doc: 'local-2' })
      filesMod.setDirty(project, path, true)

      diskText = 'D'
      diskVersion = 'v-D'
      filesMod.readAgain(project, path)
      await flushMicrotasks()
      expect(filesMod.keepEdits(project, path)).toBe(true)

      diskText = 'E'
      diskVersion = 'v-E'
      expect(await filesMod.saveFile(project, path)).toBe(false)
      expect(writes).toEqual([{ text: 'local-2', version: 'v-D' }])
      expect(filesMod.useFilesStore.getState().open[project]?.[0]).toMatchObject({
        dirty: true,
        changedOnDisk: true,
        diskVersion: 'v-E',
        kept: null,
      })
      expect(buffer.version).toBe(savedVersion)
    })
  })

  describe('files store mid-save parent directory rename (#7086)', () => {
    it('migrates in-flight save across parent rename, retries remapped path on not_found, and keeps later saves working', async () => {
      const filesMod = await import('./files')
      const viewMod = await import('./view')
      const opsMod = await import('@renderer/features/files/operations')

      const project = '/project'
      const panel = 's1'
      const oldPath = 'parent/notes.txt'
      const newPath = 'moved/notes.txt'
      const firstWrite = deferred<{ version: string; size: number }>()
      const writeCalls: Array<{ path?: string; text?: string; version?: string | null }> = []

      hostMock.mockImplementation(
        (method: string, params?: { path?: string; text?: string; version?: string | null }) => {
          if (method === 'files.read') {
            return Promise.resolve(makeTextContent(params?.path ?? oldPath, 'v0', 'v0'))
          }
          if (method === 'files.write') {
            writeCalls.push({
              path: params?.path,
              text: params?.text,
              version: params?.version,
            })
            if (writeCalls.length === 1) return firstWrite.promise
            return Promise.resolve({
              version: `v-${writeCalls.length}`,
              size: (params?.text ?? '').length,
            })
          }
          if (method === 'files.rename') return Promise.resolve(undefined)
          if (method === 'files.list') {
            return Promise.resolve({
              paths: [newPath],
              folders: [],
              truncated: false,
            })
          }
          return Promise.resolve(undefined)
        },
      )

      filesMod.notePanel(panel, project)
      viewMod.openFileTab(panel, { kind: 'file', id: oldPath })
      filesMod.showOpenFile(project, { kind: 'file', id: oldPath, preview: false })
      await flushMicrotasks()

      const buffer: import('./files').Buffer = {
        path: oldPath,
        version: 'v0',
        base: EditorState.create({ doc: 'v0' }).doc,
        state: EditorState.create({ doc: 'edited-1' }),
        scroll: null,
        jumped: 0,
      }
      filesMod.putBuffer(project, buffer)
      filesMod.setDirty(project, oldPath, true)

      // Start saving parent/notes.txt and pause its write request.
      const savePromise = filesMod.saveFile(project, oldPath)
      expect(filesMod.useFilesStore.getState().open[project]?.[0]).toMatchObject({
        path: oldPath,
        saving: true,
        dirty: true,
      })

      // Rename parent -> moved while the write is still in flight.
      expect(await opsMod.renameEntry(project, 'parent', 'moved')).toBe(true)
      expect(filesMod.useFilesStore.getState().open[project]?.[0]).toMatchObject({
        path: newPath,
        saving: true,
        dirty: true,
      })

      // Resume original write with not_found (old parent folder no longer exists on disk).
      firstWrite.reject(Object.assign(new Error('not found'), { code: 'not_found' }))
      expect(await savePromise).toBe(true)

      expect(writeCalls).toEqual([
        { path: oldPath, text: 'edited-1', version: 'v0' },
        { path: newPath, text: 'edited-1', version: 'v0' },
      ])
      expect(filesMod.useFilesStore.getState().open[project]?.[0]).toMatchObject({
        path: newPath,
        saving: false,
        dirty: false,
        saveError: null,
        content: { kind: 'text', path: newPath, text: 'edited-1', version: 'v-2' },
      })

      // Subsequent manual save and auto-save on moved/notes.txt both work normally.
      buffer.state = EditorState.create({ doc: 'edited-2' })
      filesMod.setDirty(project, newPath, true)
      expect(await filesMod.saveFile(project, newPath)).toBe(true)

      buffer.state = EditorState.create({ doc: 'edited-3' })
      filesMod.setDirty(project, newPath, true)
      expect(await filesMod.autoSaveFile(project, newPath)).toBe(true)

      expect(writeCalls.slice(2)).toEqual([
        { path: newPath, text: 'edited-2', version: 'v-2' },
        { path: newPath, text: 'edited-3', version: 'v-3' },
      ])
    })

    it('clears saving on remapped path when mid-save write fails so manual and auto retries succeed', async () => {
      const filesMod = await import('./files')
      const viewMod = await import('./view')
      const opsMod = await import('@renderer/features/files/operations')

      const project = '/project'
      const panel = 's1'
      const oldPath = 'parent/notes.txt'
      const newPath = 'moved/notes.txt'
      const firstWrite = deferred<{ version: string; size: number }>()
      const writeCalls: Array<{ path?: string; text?: string }> = []

      hostMock.mockImplementation((method: string, params?: { path?: string; text?: string }) => {
        if (method === 'files.read') {
          return Promise.resolve(makeTextContent(params?.path ?? oldPath, 'v0', 'v0'))
        }
        if (method === 'files.write') {
          writeCalls.push({ path: params?.path, text: params?.text })
          if (writeCalls.length === 1) return firstWrite.promise
          return Promise.resolve({
            version: `v-${writeCalls.length}`,
            size: (params?.text ?? '').length,
          })
        }
        if (method === 'files.rename') return Promise.resolve(undefined)
        if (method === 'files.list') {
          return Promise.resolve({ paths: [newPath], folders: [], truncated: false })
        }
        return Promise.resolve(undefined)
      })

      filesMod.notePanel(panel, project)
      viewMod.openFileTab(panel, { kind: 'file', id: oldPath })
      filesMod.showOpenFile(project, { kind: 'file', id: oldPath, preview: false })
      await flushMicrotasks()

      const buffer: import('./files').Buffer = {
        path: oldPath,
        version: 'v0',
        base: EditorState.create({ doc: 'v0' }).doc,
        state: EditorState.create({ doc: 'unsaved-draft' }),
        scroll: null,
        jumped: 0,
      }
      filesMod.putBuffer(project, buffer)
      filesMod.setDirty(project, oldPath, true)

      const firstSave = filesMod.saveFile(project, oldPath)
      expect(await opsMod.renameEntry(project, 'parent', 'moved')).toBe(true)

      // Fail original write with a non-not_found error after rename.
      firstWrite.reject(new Error('temporary write failure'))
      expect(await firstSave).toBe(false)

      const afterFailure = filesMod.useFilesStore.getState().open[project]?.[0]
      expect(afterFailure).toMatchObject({
        path: newPath,
        saving: false,
        dirty: true,
        saveError: 'temporary write failure',
      })
      expect(filesMod.getBuffer(project, newPath)?.state.sliceDoc()).toBe('unsaved-draft')

      // Manual save retry succeeds on the new path.
      expect(await filesMod.saveFile(project, newPath)).toBe(true)
      expect(writeCalls).toEqual([
        { path: oldPath, text: 'unsaved-draft' },
        { path: newPath, text: 'unsaved-draft' },
      ])

      // Further edit + auto-save on blur also writes to the new path.
      buffer.state = EditorState.create({ doc: 'after-blur' })
      filesMod.setDirty(project, newPath, true)
      expect(await filesMod.autoSaveFile(project, newPath)).toBe(true)
      expect(writeCalls.at(-1)).toEqual({ path: newPath, text: 'after-blur' })
    })

    it('finishes in-flight write on remapped path, flushes concurrent typing, and clears copy-save flag on rename', async () => {
      const filesMod = await import('./files')
      const viewMod = await import('./view')
      const opsMod = await import('@renderer/features/files/operations')

      const project = '/project'
      const panel = 's1'
      const oldPath = 'parent/notes.txt'
      const newPath = 'moved/notes.txt'
      const write1 = deferred<{ version: string; size: number }>()
      const write2 = deferred<{ version: string; size: number }>()
      const writeCalls: Array<{ path?: string; text?: string }> = []

      hostMock.mockImplementation((method: string, params?: { path?: string; text?: string }) => {
        if (method === 'files.read') {
          return Promise.resolve(makeTextContent(params?.path ?? oldPath, 'v0', 'v0'))
        }
        if (method === 'files.write') {
          writeCalls.push({ path: params?.path, text: params?.text })
          if (writeCalls.length === 1) return write1.promise
          return write2.promise
        }
        if (method === 'files.rename') return Promise.resolve(undefined)
        if (method === 'files.list') {
          return Promise.resolve({ paths: [newPath], folders: [], truncated: false })
        }
        return Promise.resolve(undefined)
      })

      filesMod.notePanel(panel, project)
      viewMod.openFileTab(panel, { kind: 'file', id: oldPath })
      filesMod.showOpenFile(project, { kind: 'file', id: oldPath, preview: false })
      await flushMicrotasks()

      const buffer: import('./files').Buffer = {
        path: oldPath,
        version: 'v0',
        base: EditorState.create({ doc: 'v0' }).doc,
        state: EditorState.create({ doc: 'edit-1' }),
        scroll: null,
        jumped: 0,
      }
      filesMod.putBuffer(project, buffer)
      filesMod.setDirty(project, oldPath, true)

      const firstSave = filesMod.saveFile(project, oldPath)
      // User keeps typing while write1 is still pending, then renames the parent folder.
      buffer.state = EditorState.create({ doc: 'edit-2' })
      expect(await opsMod.renameEntry(project, 'parent', 'moved')).toBe(true)

      // Concurrent autoSaveFile on the remapped path awaits the migrated save rather than failing.
      const concurrentAuto = filesMod.autoSaveFile(project, newPath)

      write1.resolve({ version: 'v1', size: 6 })
      await flushMicrotasks()
      expect(writeCalls).toEqual([
        { path: oldPath, text: 'edit-1' },
        { path: newPath, text: 'edit-2' },
      ])

      write2.resolve({ version: 'v2', size: 6 })
      expect(await firstSave).toBe(true)
      expect(await concurrentAuto).toBe(true)
      expect(filesMod.useFilesStore.getState().open[project]?.[0]).toMatchObject({
        path: newPath,
        saving: false,
        dirty: false,
        content: { kind: 'text', path: newPath, text: 'edit-2', version: 'v2' },
      })

      // Mid-saveEditsAsCopy parent rename also clears saving on the remapped path.
      const createDeferred = deferred<void>()
      hostMock.mockImplementation((method: string) => {
        if (method === 'files.create') return createDeferred.promise
        if (method === 'files.rename') return Promise.resolve(undefined)
        if (method === 'files.list') {
          return Promise.resolve({ paths: ['moved2/notes.txt'], folders: [], truncated: false })
        }
        return Promise.resolve(undefined)
      })
      const copyPromise = filesMod.saveEditsAsCopy(project, newPath)
      expect(filesMod.useFilesStore.getState().open[project]?.[0]?.saving).toBe(true)
      expect(await opsMod.renameEntry(project, 'moved', 'moved2')).toBe(true)
      createDeferred.reject(new Error('copy failed'))
      expect(await copyPromise).toBeNull()
      expect(filesMod.useFilesStore.getState().open[project]?.[0]).toMatchObject({
        path: 'moved2/notes.txt',
        saving: false,
        saveError: 'copy failed',
      })
    })
  })

  describe('files store directory replacement of open file (#7081)', () => {
    const makeDirReadError = (path: string) =>
      Object.assign(new Error(`${path} is not a file`), {
        code: 'invalid_params',
        data: { reason: 'is_directory' },
      })

    it('preserves dirty tab, buffer, and unsaved state on refresh when file becomes a directory and allows saving a copy', async () => {
      const filesMod = await import('./files')
      const viewMod = await import('./view')

      const project = '/project'
      const panel = 's1'
      const path = 'config'
      let isDir = false
      const createdPaths: string[] = []
      const writes: Array<{ path?: string; text?: string; version?: string | null }> = []

      hostMock.mockImplementation(
        (method: string, params?: { path?: string; text?: string; version?: string | null }) => {
          if (method === 'files.read') {
            if (params?.path === path && isDir) return Promise.reject(makeDirReadError(path))
            return Promise.resolve(makeTextContent(params?.path ?? path, 'port=8080', 'v0'))
          }
          if (method === 'files.create') {
            if (params?.path) createdPaths.push(params.path)
            return Promise.resolve(undefined)
          }
          if (method === 'files.write') {
            writes.push({ path: params?.path, text: params?.text, version: params?.version })
            if (params?.path === path && isDir) return Promise.reject(makeDirReadError(path))
            return Promise.resolve({ version: 'v-copy', size: (params?.text ?? '').length })
          }
          if (method === 'files.list') {
            return Promise.resolve({ paths: [], folders: [path], truncated: false })
          }
          return Promise.resolve(undefined)
        },
      )

      viewMod.openSession(panel, project)
      filesMod.notePanel(panel, project)
      viewMod.openFileTab(panel, { kind: 'file', id: path })
      filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      await flushMicrotasks()

      filesMod.putBuffer(project, {
        path,
        version: 'v0',
        base: EditorState.create({ doc: 'port=8080' }).doc,
        state: EditorState.create({ doc: 'port=9090' }),
        scroll: null,
        jumped: 0,
      })
      filesMod.setDirty(project, path, true)

      // External process replaces `config` with a same-name directory and auto-refresh runs.
      isDir = true
      filesMod.refreshFiles(project)
      await flushMicrotasks()

      // Tab, buffer, and unsaved list remain intact; folder is not force-revealed over the editor.
      expect(viewMod.useViewStore.getState().sideDocs[panel]?.map((t) => t.id)).toContain(path)
      expect(filesMod.useFilesStore.getState().revealedFolder[panel]).toBeUndefined()
      expect(filesMod.getBuffer(project, path)?.state.sliceDoc()).toBe('port=9090')
      expect(filesMod.unsavedFiles()).toEqual([{ projectPath: project, path }])
      expect(filesMod.useFilesStore.getState().open[project]?.[0]).toMatchObject({
        path,
        dirty: true,
        changedOnDisk: true,
        diskVersion: null,
        diskKind: 'directory',
        kept: null,
        error: null,
        missing: false,
      })

      // Repeated refreshes still preserve the dirty tab and buffer.
      filesMod.readAgain(project, path)
      await flushMicrotasks()
      expect(filesMod.getBuffer(project, path)?.state.sliceDoc()).toBe('port=9090')
      expect(filesMod.unsavedFiles()).toEqual([{ projectPath: project, path }])

      // autoSaveFile skips writing and keepEdits refuses without clearing the warning.
      expect(await filesMod.autoSaveFile(project, path)).toBe(false)
      expect(writes).toEqual([])
      expect(filesMod.keepEdits(project, path)).toBe(false)
      expect(filesMod.useFilesStore.getState().open[project]?.[0]).toMatchObject({
        changedOnDisk: true,
        diskKind: 'directory',
        kept: null,
      })

      // Batch close blocks on conflict instead of silently closing the dirty tab.
      const batch = await filesMod.closeFileTabsBatch(panel, project, [path])
      expect(batch.closed).toEqual([])
      expect(batch.blocked).toHaveLength(1)
      expect(batch.blocked[0]).toMatchObject({ path, reason: 'conflict' })
      expect(filesMod.getBuffer(project, path)?.state.sliceDoc()).toBe('port=9090')

      // Save a copy writes user edits to a sibling file without dropping the dirty buffer.
      const copyPath = await filesMod.saveEditsAsCopy(project, path)
      expect(copyPath).toBe('config copy')
      expect(createdPaths).toEqual(['config copy'])
      expect(writes).toEqual([
        {
          path: 'config copy',
          text: 'port=9090',
          version: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        },
      ])
      expect(filesMod.getBuffer(project, path)?.state.sliceDoc()).toBe('port=9090')
    })

    it('handles direct saveFile hitting is_directory, recovers if file returns, and closes clean/discarded directory tabs', async () => {
      const filesMod = await import('./files')
      const viewMod = await import('./view')

      const project = '/project'
      const panel = 's1'
      const path = 'config'
      let isDir = false

      hostMock.mockImplementation((method: string, params?: { path?: string; text?: string }) => {
        if (method === 'files.read') {
          if (params?.path === path && isDir) return Promise.reject(makeDirReadError(path))
          return Promise.resolve(makeTextContent(params?.path ?? path, 'port=8080', 'v0'))
        }
        if (method === 'files.write') {
          if (params?.path === path && isDir) return Promise.reject(makeDirReadError(path))
          return Promise.resolve({ version: 'v1', size: (params?.text ?? '').length })
        }
        return Promise.resolve(undefined)
      })

      viewMod.openSession(panel, project)
      filesMod.notePanel(panel, project)
      viewMod.openFileTab(panel, { kind: 'file', id: path })
      filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      await flushMicrotasks()

      filesMod.putBuffer(project, {
        path,
        version: 'v0',
        base: EditorState.create({ doc: 'port=8080' }).doc,
        state: EditorState.create({ doc: 'port=9090' }),
        scroll: null,
        jumped: 0,
      })
      filesMod.setDirty(project, path, true)

      // Direct saveFile before refresh sees is_directory -> preserves dirty tab with directory conflict.
      isDir = true
      expect(await filesMod.saveFile(project, path)).toBe(false)
      expect(filesMod.useFilesStore.getState().open[project]?.[0]).toMatchObject({
        saving: false,
        dirty: true,
        changedOnDisk: true,
        diskVersion: null,
        diskKind: 'directory',
      })
      expect(filesMod.getBuffer(project, path)?.state.sliceDoc()).toBe('port=9090')

      // If the original file returns on disk, refresh clears the directory conflict cleanly.
      isDir = false
      filesMod.readAgain(project, path)
      await flushMicrotasks()
      expect(filesMod.useFilesStore.getState().open[project]?.[0]).toMatchObject({
        dirty: true,
        changedOnDisk: false,
        diskKind: null,
        saveError: null,
      })

      // If it becomes a directory again and user explicitly discards edits, tab closes and reveals folder.
      isDir = true
      filesMod.readAgain(project, path)
      await flushMicrotasks()
      expect(filesMod.useFilesStore.getState().open[project]?.[0]?.diskKind).toBe('directory')

      filesMod.discardEdits(project, path)
      await flushMicrotasks()
      expect(filesMod.useFilesStore.getState().open[project]).toBeUndefined()
      expect(
        viewMod.useViewStore.getState().sideDocs[panel]?.find((t) => t.id === path),
      ).toBeUndefined()
      expect(filesMod.useFilesStore.getState().revealedFolder[panel]).toMatchObject({
        root: project,
        path,
      })

      // Control: opening a clean path that is actually a directory closes the tab and reveals the folder.
      hostMock.mockImplementation((method: string) => {
        if (method === 'files.read') return Promise.reject(makeDirReadError('subdir'))
        return Promise.resolve(undefined)
      })
      viewMod.openFileTab(panel, { kind: 'file', id: 'subdir' })
      filesMod.showOpenFile(project, { kind: 'file', id: 'subdir', preview: false })
      await flushMicrotasks()
      expect(filesMod.useFilesStore.getState().open[project]).toBeUndefined()
      expect(filesMod.useFilesStore.getState().revealedFolder[panel]).toMatchObject({
        root: project,
        path: 'subdir',
      })
    })
  })

  describe('file tabbar batch close conflict & autosave failure handling (#6483)', () => {
    it('focuses and prompts conflicted dirty tabs instead of silently skipping them', async () => {
      const filesMod = await import('./files')
      const viewMod = await import('./view')

      const project = '/project'
      const panel = 's1'
      let conflictDisk = makeTextContent('conflict.ts', 'v0', 'v0')
      const writes: string[] = []

      hostMock.mockImplementation((method: string, params?: { path?: string }) => {
        if (method === 'files.read') {
          if (params?.path === 'conflict.ts') return Promise.resolve(conflictDisk)
          return Promise.resolve(makeTextContent(params?.path ?? 'x', 'clean', 'v0'))
        }
        if (method === 'files.write') {
          writes.push(params?.path ?? '')
          return Promise.resolve({ version: 'v1', size: 5 })
        }
        return Promise.resolve(undefined)
      })

      filesMod.notePanel(panel, project)
      for (const path of ['clean.ts', 'conflict.ts', 'keep.ts']) {
        viewMod.openFileTab(panel, { kind: 'file', id: path })
        filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      }
      await flushMicrotasks()

      filesMod.putBuffer(project, {
        path: 'conflict.ts',
        version: 'v0',
        base: EditorState.create({ doc: 'v0' }).doc,
        state: EditorState.create({ doc: 'local edit' }),
        scroll: null,
        jumped: 0,
      })
      filesMod.setDirty(project, 'conflict.ts', true)

      conflictDisk = makeTextContent('conflict.ts', 'disk edit', 'v2')
      filesMod.readAgain(project, 'conflict.ts')
      await flushMicrotasks()
      expect(
        filesMod.useFilesStore.getState().open[project]?.find((f) => f.path === 'conflict.ts')
          ?.changedOnDisk,
      ).toBe(true)

      viewMod.selectFileTab(panel, 'file:keep.ts')
      const result = await filesMod.closeFileTabsBatch(panel, project, ['clean.ts', 'conflict.ts'])

      expect(writes).toEqual([])
      expect(result).toEqual({
        closed: ['clean.ts'],
        blocked: [{ path: 'conflict.ts', reason: 'conflict', error: null }],
        focused: 'conflict.ts',
        prompted: 'conflict.ts',
      })
      expect(viewMod.useViewStore.getState().sideDocs[panel]?.map((t) => t.id)).toEqual([
        'conflict.ts',
        'keep.ts',
      ])
      expect(viewMod.useViewStore.getState().sideFile[panel]).toBe('file:conflict.ts')
      expect(filesMod.useFilesStore.getState().pending).toEqual({
        projectPath: project,
        panel,
        path: 'conflict.ts',
      })
      expect(filesMod.getBuffer(project, 'conflict.ts')?.state.sliceDoc()).toBe('local edit')
    })

    it('surfaces autoSaveFile failures and chains confirmation across multiple blocked tabs', async () => {
      const filesMod = await import('./files')
      const viewMod = await import('./view')

      const project = '/project'
      const panel = 's1'
      let conflictDisk = makeTextContent('race-conflict.ts', 'v0', 'v0')

      hostMock.mockImplementation((method: string, params?: { path?: string }) => {
        if (method === 'files.read') {
          if (params?.path === 'race-conflict.ts') return Promise.resolve(conflictDisk)
          return Promise.resolve(makeTextContent(params?.path ?? 'x', 'v0', 'v0'))
        }
        if (method === 'files.write') {
          if (params?.path === 'ok.ts') return Promise.resolve({ version: 'v1', size: 6 })
          if (params?.path === 'fail.ts') return Promise.reject(new Error('disk full'))
          if (params?.path === 'race-conflict.ts') {
            conflictDisk = makeTextContent('race-conflict.ts', 'external', 'v2')
            return Promise.reject(Object.assign(new Error('conflict'), { code: 'conflict' }))
          }
        }
        return Promise.resolve(undefined)
      })

      filesMod.notePanel(panel, project)
      for (const path of ['clean.ts', 'ok.ts', 'fail.ts', 'race-conflict.ts', 'keep.ts']) {
        viewMod.openFileTab(panel, { kind: 'file', id: path })
        filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      }
      await flushMicrotasks()

      for (const path of ['ok.ts', 'fail.ts', 'race-conflict.ts']) {
        filesMod.putBuffer(project, {
          path,
          version: 'v0',
          base: EditorState.create({ doc: 'v0' }).doc,
          state: EditorState.create({ doc: `edit-${path}` }),
          scroll: null,
          jumped: 0,
        })
        filesMod.setDirty(project, path, true)
      }

      viewMod.selectFileTab(panel, 'file:keep.ts')
      const result = await filesMod.closeFileTabsBatch(panel, project, [
        'clean.ts',
        'ok.ts',
        'fail.ts',
        'race-conflict.ts',
      ])

      expect(result.closed).toEqual(['clean.ts', 'ok.ts'])
      expect(result.blocked).toEqual([
        { path: 'fail.ts', reason: 'save-failed', error: 'disk full' },
        { path: 'race-conflict.ts', reason: 'conflict', error: null },
      ])
      expect(result.focused).toBe('fail.ts')
      expect(result.prompted).toBe('fail.ts')
      expect(viewMod.useViewStore.getState().sideFile[panel]).toBe('file:fail.ts')
      expect(filesMod.useFilesStore.getState().pending).toEqual({
        projectPath: project,
        panel,
        path: 'fail.ts',
      })
      expect(filesMod.useFilesStore.getState().pendingQueue).toEqual([
        { projectPath: project, panel, path: 'race-conflict.ts' },
      ])

      // Discarding the first blocked tab advances focus + prompt to the second blocked tab.
      const discarded = await filesMod.answerPending('discard')
      expect(discarded).toEqual({ projectPath: project, panel, path: 'fail.ts' })
      filesMod.closeFileTab(panel, project, discarded!.path)
      expect(viewMod.useViewStore.getState().sideFile[panel]).toBe('file:race-conflict.ts')
      expect(filesMod.useFilesStore.getState().pending).toEqual({
        projectPath: project,
        panel,
        path: 'race-conflict.ts',
      })
      expect(filesMod.useFilesStore.getState().pendingQueue).toEqual([])

      // Cancelling dismisses the prompt and leaves the conflicted tab focused for resolution.
      expect(await filesMod.answerPending('cancel')).toBeNull()
      expect(filesMod.useFilesStore.getState().pending).toBeNull()
      expect(viewMod.useViewStore.getState().sideFile[panel]).toBe('file:race-conflict.ts')
      expect(viewMod.useViewStore.getState().sideDocs[panel]?.map((t) => t.id)).toEqual([
        'race-conflict.ts',
        'keep.ts',
      ])
    })

    it('stops the pending queue when retrying save fails and advances when save succeeds', async () => {
      const filesMod = await import('./files')
      const viewMod = await import('./view')

      const project = '/project'
      const panel = 's1'
      let allowWrite = false

      hostMock.mockImplementation((method: string, params?: { path?: string }) => {
        if (method === 'files.read') {
          return Promise.resolve(makeTextContent(params?.path ?? 'x', 'v0', 'v0'))
        }
        if (method === 'files.write') {
          if (!allowWrite) return Promise.reject(new Error('permission denied'))
          return Promise.resolve({ version: 'v1', size: 5 })
        }
        return Promise.resolve(undefined)
      })

      filesMod.notePanel(panel, project)
      for (const path of ['a.ts', 'b.ts', 'keep.ts']) {
        viewMod.openFileTab(panel, { kind: 'file', id: path })
        filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      }
      await flushMicrotasks()

      for (const path of ['a.ts', 'b.ts']) {
        filesMod.putBuffer(project, {
          path,
          version: 'v0',
          base: EditorState.create({ doc: 'v0' }).doc,
          state: EditorState.create({ doc: 'edits' }),
          scroll: null,
          jumped: 0,
        })
        filesMod.setDirty(project, path, true)
      }

      await filesMod.closeFileTabsBatch(panel, project, ['a.ts', 'b.ts'])
      expect(filesMod.useFilesStore.getState().pending?.path).toBe('a.ts')
      expect(filesMod.useFilesStore.getState().pendingQueue.map((item) => item.path)).toEqual([
        'b.ts',
      ])

      // Save still fails -> stays on a.ts and clears the queue so the user sees its error bar.
      expect(await filesMod.answerPending('save')).toBeNull()
      expect(filesMod.useFilesStore.getState().pending).toBeNull()
      expect(filesMod.useFilesStore.getState().pendingQueue).toEqual([])
      expect(viewMod.useViewStore.getState().sideFile[panel]).toBe('file:a.ts')

      // Trigger again, then allow write before confirming Save -> closes a.ts and advances to b.ts.
      await filesMod.closeFileTabsBatch(panel, project, ['a.ts', 'b.ts'])
      allowWrite = true
      const saved = await filesMod.answerPending('save')
      expect(saved).toEqual({ projectPath: project, panel, path: 'a.ts' })
      filesMod.closeFileTab(panel, project, saved!.path)
      expect(filesMod.useFilesStore.getState().pending).toEqual({
        projectPath: project,
        panel,
        path: 'b.ts',
      })
      expect(viewMod.useViewStore.getState().sideFile[panel]).toBe('file:b.ts')
    })

    it('closes elsewhere-held conflicted tabs and ignores tabs closed while autosave is in flight', async () => {
      const filesMod = await import('./files')
      const viewMod = await import('./view')

      const project = '/project'
      const panelA = 's1'
      const panelB = 's2'
      const write = deferred<{ version: string; size: number }>()
      let sharedDisk = makeTextContent('shared.ts', 'v0', 'v0')

      hostMock.mockImplementation((method: string, params?: { path?: string }) => {
        if (method === 'files.read') {
          if (params?.path === 'shared.ts') return Promise.resolve(sharedDisk)
          return Promise.resolve(makeTextContent(params?.path ?? 'x', 'v0', 'v0'))
        }
        if (method === 'files.write') return write.promise
        return Promise.resolve(undefined)
      })

      filesMod.notePanel(panelA, project)
      filesMod.notePanel(panelB, project)
      viewMod.openFileTab(panelA, { kind: 'file', id: 'shared.ts' })
      viewMod.openFileTab(panelB, { kind: 'file', id: 'shared.ts' })
      viewMod.openFileTab(panelA, { kind: 'file', id: 'vanished.ts' })
      filesMod.showOpenFile(project, { kind: 'file', id: 'shared.ts', preview: false })
      filesMod.showOpenFile(project, { kind: 'file', id: 'vanished.ts', preview: false })
      await flushMicrotasks()

      for (const path of ['shared.ts', 'vanished.ts']) {
        filesMod.putBuffer(project, {
          path,
          version: 'v0',
          base: EditorState.create({ doc: 'v0' }).doc,
          state: EditorState.create({ doc: `dirty-${path}` }),
          scroll: null,
          jumped: 0,
        })
        filesMod.setDirty(project, path, true)
      }

      sharedDisk = makeTextContent('shared.ts', 'disk', 'v2')
      filesMod.readAgain(project, 'shared.ts')
      await flushMicrotasks()

      const batchPromise = filesMod.closeFileTabsBatch(panelA, project, [
        'shared.ts',
        'vanished.ts',
      ])
      // Close vanished.ts manually before its in-flight autosave rejects.
      filesMod.closeFileTab(panelA, project, 'vanished.ts')
      write.reject(new Error('network lost'))

      const result = await batchPromise
      expect(result).toEqual({
        closed: ['shared.ts'],
        blocked: [],
        focused: null,
        prompted: null,
      })
      // shared.ts stays open in panelB with its dirty buffer intact.
      expect(viewMod.useViewStore.getState().sideDocs[panelB]?.map((t) => t.id)).toEqual([
        'shared.ts',
      ])
      expect(filesMod.getBuffer(project, 'shared.ts')?.state.sliceDoc()).toBe('dirty-shared.ts')
      expect(filesMod.useFilesStore.getState().pending).toBeNull()
    })

    it('appends to pendingQueue without clobbering an already-open confirmation dialog', async () => {
      const filesMod = await import('./files')
      const viewMod = await import('./view')

      const project = '/project'
      const panel = 's1'
      let secondDisk = makeTextContent('second.ts', 'v0', 'v0')

      hostMock.mockImplementation((method: string, params?: { path?: string }) => {
        if (method === 'files.read') {
          if (params?.path === 'second.ts') return Promise.resolve(secondDisk)
          return Promise.resolve(makeTextContent(params?.path ?? 'x', 'v0', 'v0'))
        }
        return Promise.resolve(undefined)
      })

      filesMod.notePanel(panel, project)
      for (const path of ['first.ts', 'second.ts']) {
        viewMod.openFileTab(panel, { kind: 'file', id: path })
        filesMod.showOpenFile(project, { kind: 'file', id: path, preview: false })
      }
      await flushMicrotasks()

      for (const path of ['first.ts', 'second.ts']) {
        filesMod.putBuffer(project, {
          path,
          version: 'v0',
          base: EditorState.create({ doc: 'v0' }).doc,
          state: EditorState.create({ doc: `dirty-${path}` }),
          scroll: null,
          jumped: 0,
        })
        filesMod.setDirty(project, path, true)
      }

      secondDisk = makeTextContent('second.ts', 'disk', 'v2')
      filesMod.readAgain(project, 'second.ts')
      await flushMicrotasks()

      viewMod.selectFileTab(panel, 'file:first.ts')
      expect(filesMod.asksBeforeClose(panel, project, 'first.ts')).toBe(true)

      const result = await filesMod.closeFileTabsBatch(panel, project, ['second.ts'])
      expect(result).toEqual({
        closed: [],
        blocked: [{ path: 'second.ts', reason: 'conflict', error: null }],
        focused: null,
        prompted: null,
      })
      expect(filesMod.useFilesStore.getState().pending?.path).toBe('first.ts')
      expect(filesMod.useFilesStore.getState().pendingQueue).toEqual([
        { projectPath: project, panel, path: 'second.ts' },
      ])
      expect(viewMod.useViewStore.getState().sideFile[panel]).toBe('file:first.ts')
    })
  })

  describe('terminals reattach liveness & xterm WebGL disposal (#6484)', () => {
    it('skips stale replay callbacks if a terminal disappears, goes stale, or changes sink during attach', async () => {
      const termsMod = await import('./terminals')
      const hostId = 'remote-host-1'
      const makeInfo = (id: string) => ({
        id,
        projectPath: '/remote/proj',
        sessionId: 's1',
        shell: '/bin/zsh',
        title: 'zsh',
        name: null,
        namedBy: null,
        createdAt: 1,
        busy: false,
        exitCode: null,
        owner: null,
        agentAllowed: false,
        control: { kind: 'idle' as const },
        waiting: null,
        localUrl: null,
      })

      for (const id of ['t-gone', 't-stale', 't-replaced', 't-live']) {
        terminalHosts.set(id, hostId)
      }
      termsMod.useTerminalsStore.setState({
        byId: {
          't-gone': { ...makeInfo('t-gone'), activity: false, stale: false },
          't-stale': { ...makeInfo('t-stale'), activity: false, stale: false },
          't-replaced': { ...makeInfo('t-replaced'), activity: false, stale: false },
          't-live': { ...makeInfo('t-live'), activity: false, stale: false },
        },
      })

      const goneReplay = vi.fn()
      const staleReplay = vi.fn()
      const oldReplacedReplay = vi.fn()
      const newReplacedReplay = vi.fn()
      const liveReplay = vi.fn()

      termsMod.setSink('t-gone', () => {}, goneReplay)
      termsMod.setSink('t-stale', () => {}, staleReplay)
      termsMod.setSink('t-replaced', () => {}, oldReplacedReplay)
      termsMod.setSink('t-live', () => {}, liveReplay)

      const attachDeferred = new Map<string, Deferred<{ replay: string }>>()
      terminalsAtMock.mockResolvedValue([
        makeInfo('t-gone'),
        makeInfo('t-stale'),
        makeInfo('t-replaced'),
        makeInfo('t-live'),
      ])
      terminalsMock.mockImplementation((method: string, params?: { id?: string }) => {
        if (method === 'terminals.attach' && params?.id) {
          const d = deferred<{ replay: string }>()
          attachDeferred.set(params.id, d)
          return d.promise
        }
        return Promise.resolve(undefined)
      })

      const reattaching = termsMod.reattachTerminals(hostId)
      await flushMicrotasks()
      expect(attachDeferred.size).toBe(4)

      // Mutate liveness across the in-flight attach await.
      termsMod.useTerminalsStore.setState((s) => {
        const byId = { ...s.byId }
        delete byId['t-gone']
        return { byId }
      })
      termsMod.endTerminals(['t-stale'])
      termsMod.setSink('t-replaced', () => {}, newReplacedReplay)

      for (const [id, d] of attachDeferred) {
        d.resolve({ replay: `replay:${id}` })
      }
      await reattaching

      expect(goneReplay).not.toHaveBeenCalled()
      expect(staleReplay).not.toHaveBeenCalled()
      expect(oldReplacedReplay).not.toHaveBeenCalled()
      expect(newReplacedReplay).not.toHaveBeenCalled()
      expect(liveReplay).toHaveBeenCalledTimes(1)
      expect(liveReplay).toHaveBeenCalledWith('replay:t-live')
    })

    it('clears instance.visible on disposeInstance and aborts in-flight loadWebgl without leaking WebGL2 contexts', async () => {
      let webglConstructed = 0
      const addonDisposed = vi.fn()

      class FakeTerminal {
        element: HTMLElement | null = null
        cols = 80
        rows = 24
        options: Record<string, unknown> = {}
        unicode = { register: () => {}, activeVersion: '' }
        parser = { registerOscHandler: () => ({ dispose() {} }) }
        buffer = { active: { viewportY: 0, baseY: 0 } }
        loadAddon() {}
        attachCustomKeyEventHandler() {}
        onData() {}
        open(el: HTMLElement) {
          this.element = el
        }
        write() {}
        reset() {}
        resize() {}
        refresh() {}
        dispose() {}
      }
      class FakeFitAddon {
        proposeDimensions() {
          return { cols: 80, rows: 24 }
        }
      }
      class FakeWebglAddon {
        constructor() {
          webglConstructed++
        }
        onContextLoss() {}
        dispose() {
          addonDisposed()
        }
      }
      class FakeWebLinksAddon {}

      vi.doMock('@xterm/xterm', () => ({ Terminal: FakeTerminal }))
      vi.doMock('@xterm/addon-fit', () => ({ FitAddon: FakeFitAddon }))
      vi.doMock('@xterm/addon-webgl', () => ({ WebglAddon: FakeWebglAddon }))
      vi.doMock('@xterm/addon-web-links', () => ({ WebLinksAddon: FakeWebLinksAddon }))
      vi.doMock('@xterm/xterm/css/xterm.css', () => ({}))

      const makeEl = () => ({
        className: '',
        dataset: {} as Record<string, string>,
        isConnected: false,
        style: {},
        appendChild() {},
        remove() {},
        addEventListener() {},
        closest() {
          return null
        },
        querySelectorAll() {
          return []
        },
        getBoundingClientRect() {
          return { left: 0, top: 0, width: 800, height: 400 }
        },
      })
      vi.stubGlobal('document', {
        documentElement: makeEl(),
        fonts: { load: () => Promise.resolve([]) },
        createElement: () => makeEl(),
      })
      vi.stubGlobal('getComputedStyle', () => ({
        getPropertyValue: () => '',
      }))
      vi.stubGlobal(
        'MutationObserver',
        class {
          observe() {}
          disconnect() {}
        },
      )

      terminalsMock.mockResolvedValue({ replay: '' })

      const termsMod = await import('./terminals')
      const registryMod = await import('../features/terminal/xterm-registry')

      termsMod.useTerminalsStore.setState({
        byId: {
          't-webgl': {
            id: 't-webgl',
            projectPath: '/project',
            sessionId: 's1',
            shell: '/bin/zsh',
            title: 'zsh',
            name: null,
            namedBy: null,
            createdAt: 1,
            busy: false,
            exitCode: null,
            owner: null,
            agentAllowed: false,
            control: { kind: 'idle' },
            waiting: null,
            localUrl: null,
            activity: false,
            stale: false,
          },
        },
      })

      const instance = await registryMod.getInstance('t-webgl')
      const container = makeEl() as unknown as HTMLElement

      // Mount starts async loadWebgl (suspended at await loadModules()).
      registryMod.mount(instance, container, true)
      expect(instance.visible).toBe(true)

      // Dispose synchronously while loadWebgl is still in flight.
      termsMod.useTerminalsStore.setState({ byId: {} })
      expect(instance.disposed).toBe(true)
      expect(instance.visible).toBe(false)
      expect(instance.container).toBeNull()

      // Let the suspended loadWebgl continuation resume: must bail out and never construct WebglAddon.
      await flushMicrotasks()
      expect(webglConstructed).toBe(0)
      expect(instance.webgl).toBeNull()

      // Late mount attempt on the disposed instance must also be ignored.
      registryMod.mount(instance, container, true)
      await flushMicrotasks()
      expect(instance.visible).toBe(false)
      expect(webglConstructed).toBe(0)
    })
  })

  describe('settings roles host switching state isolation (#6466)', () => {
    it('discards previous host roles/rolesDir on host switch and reports error state without stale entries', async () => {
      const rolesMod = await import('../features/settings/roles/roles-section')
      const hostARole = {
        ref: 'user:reviewer',
        slug: 'reviewer',
        title: 'Reviewer',
        description: 'Reviews PRs',
        body: 'Review carefully.',
        suggests: {},
        needs: { skills: [], mcp: [] },
        origin: { kind: 'user' as const },
        file: '/host-a/roles/reviewer.md',
      }
      const hostAReady = {
        hostId: 'host-a',
        status: 'ready' as const,
        roles: [hostARole],
        rolesDir: '/host-a/roles',
        error: null,
      }

      // On host-a, roles and rolesDir render normally.
      expect(rolesMod.resolveRolesViewState(hostAReady, 'host-a', true)).toEqual({
        status: 'ready',
        roles: [hostARole],
        rolesDir: '/host-a/roles',
        error: null,
      })

      // Immediately upon switching to host-b (before host-b finishes loading), host-a state is discarded.
      expect(rolesMod.resolveRolesViewState(hostAReady, 'host-b', true)).toEqual({
        status: 'loading',
        roles: [],
        rolesDir: null,
        error: null,
      })

      // Even when inactive, host-a roles are never exposed for host-b.
      expect(rolesMod.resolveRolesViewState(hostAReady, 'host-b', false)).toEqual({
        status: 'ready',
        roles: [],
        rolesDir: null,
        error: null,
      })

      // After host-b request fails, state is error with empty roles and null rolesDir.
      const hostBFailed = {
        hostId: 'host-b',
        status: 'error' as const,
        roles: [] as [],
        rolesDir: null,
        error: 'Host unreachable',
      }
      expect(rolesMod.resolveRolesViewState(hostBFailed, 'host-b', true)).toEqual({
        status: 'error',
        roles: [],
        rolesDir: null,
        error: 'Host unreachable',
      })
    })
  })

  describe('long-session auto-fold pagination budget, replica trimming, and estimate caching (#6358)', () => {
    it('caps restingAtBottom auto loadOlder and pauses stalled collapsed turns while allowing manual pagination', async () => {
      const rp = await import('@renderer/features/session/reading-position')
      const shortViewport = { scrollTop: 0, clientHeight: 800, scrollHeight: 160 }
      const tallViewport = { scrollTop: 0, clientHeight: 800, scrollHeight: 2400 }

      // First mount on a short session (< 500 entries) allows 1 resting auto-load.
      expect(
        rp.nearStartAction(shortViewport, {
          held: false,
          returnPending: false,
          shownFrom: 0,
          hasOlder: true,
          restingAtBottom: true,
          restingAutoLoads: 0,
          loadedEntries: 102,
        }),
      ).toBe('load-older')

      // Once MAX_RESTING_AUTO_LOAD_OLDER is spent, resting auto-load pauses instead of cascading.
      const budgetSpent = {
        held: false,
        returnPending: false,
        shownFrom: 0,
        hasOlder: true,
        restingAtBottom: true,
        restingAutoLoads: rp.MAX_RESTING_AUTO_LOAD_OLDER,
        loadedEntries: 150,
      }
      expect(rp.nearStartAction(shortViewport, budgetSpent)).toBe('none')
      expect(rp.isLoadOlderAutoPaused(shortViewport, budgetSpent)).toBe(true)

      // Initial page already at PAGE_LIMIT (500 entries) triggers 0 resting auto-loads.
      const fullFirstPage = {
        held: false,
        returnPending: false,
        shownFrom: 0,
        hasOlder: true,
        restingAtBottom: true,
        restingAutoLoads: 0,
        loadedEntries: rp.MAX_RESTING_AUTO_LOAD_ENTRIES,
      }
      expect(rp.nearStartAction(shortViewport, fullFirstPage)).toBe('none')
      expect(rp.isLoadOlderAutoPaused(shortViewport, fullFirstPage)).toBe(true)

      // Already-loaded items (`shownFrom > 0`) still reveal via show-more without RPCs.
      expect(
        rp.nearStartAction(shortViewport, {
          ...fullFirstPage,
          shownFrom: 4,
        }),
      ).toBe('show-more')

      // Explicit user scroll (`restingAtBottom: false`) resumes load-older near top.
      expect(
        rp.nearStartAction(tallViewport, {
          held: false,
          returnPending: false,
          shownFrom: 0,
          hasOlder: true,
          restingAtBottom: false,
          restingAutoLoads: rp.MAX_RESTING_AUTO_LOAD_OLDER,
          loadedEntries: 600,
        }),
      ).toBe('load-older')

      // Stalled non-resting collapsed turn pauses until next scroll gesture clears the flag.
      const stalledOpts = {
        held: false,
        returnPending: false,
        shownFrom: 0,
        hasOlder: true,
        restingAtBottom: false,
        stalledWithoutScroll: true,
      }
      expect(rp.nearStartAction(tallViewport, stalledOpts)).toBe('none')
      expect(rp.isLoadOlderAutoPaused(tallViewport, stalledOpts)).toBe(true)
    })

    it('retains single-page background replicas and trims multi-page background replicas to their tail boundary', async () => {
      const threadsMod = await import('./threads')

      const makeEntries = (prefix: string, start: number, count: number): ThreadEntry[] =>
        Array.from({ length: count }, (_, i) => ({
          kind: 'thought' as const,
          id: `${prefix}-${start + i}`,
          markdown: `step ${start + i}`,
          streaming: false,
        }))

      const makePagedSnapshot = (
        sessionId: string,
        entries: ThreadEntry[],
        older: number | null,
      ): SessionSnapshot => ({
        ...makeSnapshot(sessionId, 1),
        entries,
        older,
      })

      const unwatched: string[] = []
      const opened: string[] = []
      const pageRequests: { sessionId: string; before: number }[] = []

      hostMock.mockImplementation(
        (method: string, params?: { sessionId?: string; before?: number }) => {
          const id = params?.sessionId ?? ''
          if (method === 'sessions.unwatch') {
            unwatched.push(id)
            return Promise.resolve(undefined)
          }
          if (method === 'sessions.watch') return Promise.resolve(undefined)
          if (method === 'sessions.open') {
            opened.push(id)
            if (id === 'S-single') {
              return Promise.resolve(makePagedSnapshot(id, makeEntries('s', 500, 500), 500))
            }
            if (id === 'S-multi') {
              return Promise.resolve(makePagedSnapshot(id, makeEntries('m', 1500, 500), 1500))
            }
            return Promise.resolve(makeSnapshot(id, 1))
          }
          if (method === 'sessions.page') {
            const before = params?.before ?? 0
            pageRequests.push({ sessionId: id, before })
            if (before === 1500) {
              const planEntry: ThreadEntry = {
                kind: 'plan',
                id: 'plan-1000',
                items: [{ content: 'kept plan', status: 'in_progress', priority: 'high' }],
              }
              return Promise.resolve({
                entries: [planEntry, ...makeEntries('m', 1001, 499)],
                older: 1000,
              })
            }
            if (before === 1000) {
              const olderPlan: ThreadEntry = {
                kind: 'plan',
                id: 'plan-500',
                items: [{ content: 'trimmed plan', status: 'in_progress', priority: 'high' }],
              }
              return Promise.resolve({
                entries: [olderPlan, ...makeEntries('m', 501, 499)],
                older: 500,
              })
            }
            return Promise.resolve({ entries: [], older: null })
          }
          return Promise.resolve(undefined)
        },
      )

      // 1. Single 500-entry page stays intact across switching through 2 other sessions (no eviction).
      threadsMod.keepWatched(['S-single'])
      await threadsMod.focusSession('S-single')
      expect(threadsMod.useThreadsStore.getState().replicas['S-single']?.state?.order).toHaveLength(
        500,
      )
      const tailEntryRefBefore =
        threadsMod.useThreadsStore.getState().replicas['S-single']?.state?.byId['s-999']

      // 2. Multi-page session loads 2 older pages (1,500 entries total > MAX_BACKGROUND_REPLICA_ENTRIES).
      threadsMod.keepWatched(['S-multi'])
      await threadsMod.focusSession('S-multi')
      const multiTailEntryRef =
        threadsMod.useThreadsStore.getState().replicas['S-multi']?.state?.byId['m-1999']
      await threadsMod.loadOlder('S-multi')
      await threadsMod.loadOlder('S-multi')
      expect(threadsMod.useThreadsStore.getState().replicas['S-multi']?.state?.order).toHaveLength(
        1500,
      )
      expect(threadsMod.useThreadsStore.getState().replicas['S-multi']?.older).toBe(500)

      // Switch to S-other1 then S-other2 so both S-single and S-multi become non-mostRecent background replicas.
      threadsMod.keepWatched(['S-other1'])
      await threadsMod.focusSession('S-other1')
      threadsMod.keepWatched(['S-other2'])
      await threadsMod.focusSession('S-other2')

      // S-single was NOT evicted and kept its exact entry references.
      expect(unwatched).not.toContain('S-single')
      const singleAfter = threadsMod.useThreadsStore.getState().replicas['S-single']
      expect(singleAfter?.status).toBe('ready')
      expect(singleAfter?.state?.order).toHaveLength(500)
      expect(singleAfter?.state?.byId['s-999']).toBe(tailEntryRefBefore)

      // S-multi was NOT dropped; it was trimmed back to the 1,000-entry boundary with exact `older = 1000`
      // and preserved the latest plan from the trimmed prefix in `replica.plan`.
      expect(unwatched).not.toContain('S-multi')
      const multiAfter = threadsMod.useThreadsStore.getState().replicas['S-multi']
      expect(multiAfter?.status).toBe('ready')
      expect(multiAfter?.state?.order).toHaveLength(1000)
      expect(multiAfter?.older).toBe(1000)
      expect(multiAfter?.plan?.id).toBe('plan-500')
      expect(multiAfter?.state?.byId['m-1999']).toBe(multiTailEntryRef)

      // Focusing S-multi again is a hot switch (no second sessions.open) and loadOlder resumes from older=1000.
      const opensBefore = opened.filter((id) => id === 'S-multi').length
      threadsMod.keepWatched(['S-multi'])
      await threadsMod.focusSession('S-multi')
      expect(opened.filter((id) => id === 'S-multi').length).toBe(opensBefore)

      await threadsMod.loadOlder('S-multi')
      expect(pageRequests.at(-1)).toEqual({ sessionId: 'S-multi', before: 1000 })
      expect(threadsMod.useThreadsStore.getState().replicas['S-multi']?.state?.order).toHaveLength(
        1500,
      )
      expect(threadsMod.useThreadsStore.getState().replicas['S-multi']?.older).toBe(500)
    })

    it('loads a bounded window on outline jump, supports on-demand gap loading, preserves live tail, and handles errors and legacy hosts (#6137)', async () => {
      const threadsMod = await import('@renderer/stores/threads')

      const makeEntries = (prefix: string, start: number, count: number): ThreadEntry[] =>
        Array.from({ length: count }, (_, i) => ({
          kind: 'user' as const,
          id: `${prefix}-${start + i}`,
          content: [{ type: 'text' as const, text: `msg ${start + i}` }],
        }))

      const windowCalls: Array<{
        sessionId: string
        before: number
        from?: number
        entryId?: string
        alignTurn?: boolean
      }> = []
      const pageCalls: Array<{ sessionId: string; before: number; from?: number }> = []
      const snapshotCalls: Array<{ sessionId: string; from?: number }> = []
      let failNextWindow = false
      let failNextGap = false

      hostMock.mockImplementation(
        (
          method: string,
          params?: {
            sessionId?: string
            before?: number
            from?: number
            entryId?: string
            alignTurn?: boolean
          },
        ) => {
          const id = params?.sessionId ?? ''
          if (method === 'sessions.watch' || method === 'sessions.unwatch') {
            return Promise.resolve(undefined)
          }
          if (method === 'sessions.open') {
            return Promise.resolve({
              ...makeSnapshot(id, 10),
              entries: makeEntries('e', 79500, 500),
              older: 79500,
            })
          }
          if (method === 'sessions.snapshot') {
            snapshotCalls.push({ sessionId: id, from: params?.from })
            const from = params?.from ?? 79500
            return Promise.resolve({
              ...makeSnapshot(id, 50),
              entries: makeEntries('e', from, 80002 - from),
              older: from,
            })
          }
          if (method === 'sessions.pageWindow') {
            if (id.startsWith('legacy:')) {
              return Promise.reject(
                Object.assign(new Error('Unknown method "sessions.pageWindow"'), {
                  code: 'unknown_method',
                }),
              )
            }
            windowCalls.push({
              sessionId: id,
              before: params?.before ?? 0,
              from: params?.from,
              entryId: params?.entryId,
              alignTurn: params?.alignTurn,
            })
            if (failNextWindow) {
              failNextWindow = false
              return Promise.reject(new Error('Request timed out'))
            }
            if (failNextGap && params?.alignTurn === false) {
              failNextGap = false
              return Promise.reject(new Error('Host busy'))
            }
            const start = params?.from ?? 0
            if (start === 0) {
              return Promise.resolve({
                entries: makeEntries('e', 0, 80),
                older: null,
                newer: 80,
              })
            }
            if (start === 80) {
              return Promise.resolve({
                entries: makeEntries('e', 80, 80),
                older: 80,
                newer: 160,
              })
            }
            if (start === 40000) {
              return Promise.resolve({
                entries: makeEntries('e', 40000, 80),
                older: 40000,
                newer: 40080,
              })
            }
            if (start === 40080) {
              return Promise.resolve({
                entries: makeEntries('e', 40080, 40),
                older: 40080,
                newer: null,
              })
            }
            return Promise.resolve({ entries: [], older: null, newer: null })
          }
          if (method === 'sessions.page') {
            const before = params?.before ?? 0
            pageCalls.push({ sessionId: id, before, from: params?.from })
            if (id.startsWith('legacy:')) {
              const from = params?.from ?? Math.max(0, before - 120)
              const count = Math.max(0, before - from)
              return Promise.resolve({
                entries: makeEntries('leg', from, count),
                older: from > 0 ? from : null,
              })
            }
            if (before === 79500) {
              return Promise.resolve({
                entries: makeEntries('e', 79400, 100),
                older: 79400,
              })
            }
            return Promise.resolve({ entries: [], older: null })
          }
          return Promise.resolve(undefined)
        },
      )

      // 1. Open long session at tail [79500..79999] and jump directly to pos 0.
      threadsMod.keepWatched(['S-long'])
      await threadsMod.focusSession('S-long')
      expect(threadsMod.useThreadsStore.getState().replicas['S-long']?.older).toBe(79500)

      const firstJump = await threadsMod.loadForJump('S-long', { pos: 0, entryId: 'e-0' })
      expect(firstJump).toEqual({ ok: true })
      expect(windowCalls.at(-1)).toEqual({
        sessionId: 'S-long',
        before: 79500,
        from: 0,
        entryId: undefined,
        alignTurn: true,
      })
      const afterJump = threadsMod.useThreadsStore.getState().replicas['S-long']!
      expect(afterJump.older).toBeNull()
      expect(afterJump.state?.order).toHaveLength(580)
      expect(afterJump.state?.order[0]).toBe('e-0')
      expect(afterJump.state?.order.at(-1)).toBe('e-79999')
      expect(afterJump.gap).toEqual({
        from: 80,
        before: 79500,
        beforeEntryId: 'e-79500',
        loading: false,
        failure: null,
      })

      // 2. Live streaming patches still append cleanly to the tail while viewing the jumped prefix.
      threadsMod.receiveBatch({
        sessionId: 'S-long',
        seq: 11,
        patches: [
          {
            op: 'entry.add',
            entry: {
              kind: 'agent',
              id: 'live-1',
              markdown: 'hi',
              attachments: [],
              streaming: true,
            },
          },
        ],
      })
      await flushMicrotasks()
      expect(threadsMod.useThreadsStore.getState().replicas['S-long']?.state?.order.at(-1)).toBe(
        'live-1',
      )

      // 3. On-demand gap loading forward ('after') fails cleanly with retry state, then succeeds on retry.
      failNextGap = true
      expect(await threadsMod.loadGap('S-long', 'after', true)).toBe(false)
      expect(threadsMod.useThreadsStore.getState().replicas['S-long']?.gap?.failure).toMatchObject({
        message: 'Host busy',
        direction: 'after',
        count: 1,
      })
      expect(await threadsMod.loadGap('S-long', 'after', true)).toBe(true)
      const afterForward = threadsMod.useThreadsStore.getState().replicas['S-long']!
      expect(afterForward.gap).toMatchObject({ from: 160, before: 79500, failure: null })
      expect(afterForward.state?.byId['e-159']).toBeDefined()

      // 4. On-demand gap loading backward ('before') from the live tail retreats gap.before & beforeEntryId.
      expect(await threadsMod.loadGap('S-long', 'before', true)).toBe(true)
      const afterBackward = threadsMod.useThreadsStore.getState().replicas['S-long']!
      expect(afterBackward.gap).toMatchObject({
        from: 160,
        before: 79400,
        beforeEntryId: 'e-79400',
      })
      expect(afterBackward.state?.byId['e-79400']).toBeDefined()

      // 5. Resync snapshot (seq gap) requests `from: gap.before` (NOT 0!) and preserves the jumped prefix.
      threadsMod.receiveBatch({
        sessionId: 'S-long',
        seq: 50,
        patches: [{ op: 'session.update', changes: { title: 'gap' } }],
      })
      await flushMicrotasks()
      await vi.waitFor(() => expect(snapshotCalls.length).toBe(1))
      expect(snapshotCalls[0]).toEqual({ sessionId: 'S-long', from: 79400 })
      const afterResync = threadsMod.useThreadsStore.getState().replicas['S-long']!
      expect(afterResync.older).toBeNull()
      expect(afterResync.state?.byId['e-0']).toBeDefined()
      expect(afterResync.state?.byId['e-80001']).toBeDefined()
      expect(afterResync.gap).toMatchObject({ from: 160, before: 79400, beforeEntryId: 'e-79400' })

      // 6. Jump to a mid-thread target inside the gap replaces old prefix, then gap closes when newer=null.
      failNextWindow = true
      const jumpError = await threadsMod.loadForJump('S-long', { pos: 40000, entryId: 'e-40000' })
      expect(jumpError).toEqual({ ok: false, error: 'Request timed out' })

      const midJump = await threadsMod.loadForJump('S-long', { pos: 40000, entryId: 'e-40000' })
      expect(midJump).toEqual({ ok: true })
      const afterMid = threadsMod.useThreadsStore.getState().replicas['S-long']!
      expect(afterMid.older).toBe(40000)
      expect(afterMid.state?.byId['e-0']).toBeUndefined()
      expect(afterMid.state?.byId['e-40000']).toBeDefined()
      expect(afterMid.gap).toMatchObject({ from: 40080, before: 79400 })

      expect(await threadsMod.loadGap('S-long', 'after', true)).toBe(true)
      expect(threadsMod.useThreadsStore.getState().replicas['S-long']?.gap).toBeNull()

      // 7. Jump back to pos 0 then collapseHistoryGap drops the jumped prefix and restores older=79400.
      await threadsMod.loadForJump('S-long', { pos: 0, entryId: 'e-0' })
      expect(threadsMod.useThreadsStore.getState().replicas['S-long']?.gap).not.toBeNull()
      threadsMod.collapseHistoryGap('S-long')
      const collapsed = threadsMod.useThreadsStore.getState().replicas['S-long']!
      expect(collapsed.gap).toBeNull()
      expect(collapsed.older).toBe(40000)
      expect(collapsed.state?.byId['e-0']).toBeUndefined()
      expect(collapsed.state?.order[0]).toBe('e-40000')

      // 8. Rapid superseding loadForJump discards the earlier late rejection without surfacing an error.
      let rejectSlow!: (err: Error) => void
      const slowPromise = new Promise<never>((_, reject) => {
        rejectSlow = reject
      })
      const baseImpl = hostMock.getMockImplementation()!
      hostMock.mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.pageWindow' && params?.from === 1000) return slowPromise
        return baseImpl(method, params)
      })
      const slowJump = threadsMod.loadForJump('S-long', { pos: 1000, entryId: 'e-1000' })
      const fastJump = await threadsMod.loadForJump('S-long', { pos: 0, entryId: 'e-0' })
      expect(fastJump).toEqual({ ok: true })
      rejectSlow(new Error('stale failure'))
      expect(await slowJump).toEqual({ ok: false })
      expect(
        threadsMod.useThreadsStore.getState().replicas['S-long']?.state?.byId['e-0'],
      ).toBeDefined()

      // 9. Legacy remote host returning unknown_method falls back to a bounded sessions.page slice.
      const legacyId = 'legacy:S-old'
      threadsMod.keepWatched([legacyId])
      await threadsMod.focusSession(legacyId)
      const legacyJump = await threadsMod.loadForJump(legacyId, { pos: 0, entryId: 'leg-0' })
      expect(legacyJump).toEqual({ ok: true })
      expect(pageCalls.at(-1)).toEqual({ sessionId: legacyId, before: 120, from: 0 })
      const legacyReplica = threadsMod.useThreadsStore.getState().replicas[legacyId]!
      expect(legacyReplica.state?.byId['leg-0']).toBeDefined()
      expect(legacyReplica.gap).toMatchObject({ from: 120, before: 79500 })

      // 10. Outline ReadingTracker readingAt ignores unloaded gap messages until the gap scrolls past.
      const { readingAt } = await import('@renderer/features/session/outline/rail')
      const outlineIds = ['u0', 'u1', 'u-gap-1', 'u-gap-2', 'u-tail']
      const posOf = new Map<string, number | null>([
        ['u0', 0],
        ['u1', 10],
        ['u-gap-1', 500],
        ['u-gap-2', 600],
        ['u-tail', 79500],
      ])
      const placed = new Set(['u0', 'u1', 'u-tail'])
      const passedAbove = new Set(['u0'])
      expect(
        readingAt(outlineIds, placed, passedAbove, {
          gap: { from: 80, before: 79500 },
          gapPassed: false,
          posOf,
        }),
      ).toBe('u0')
      expect(
        readingAt(outlineIds, placed, passedAbove, {
          gap: { from: 80, before: 79500 },
          gapPassed: true,
          posOf,
        }),
      ).toBe('u-gap-2')
      expect(
        readingAt(outlineIds, placed, new Set(['u0', 'u1', 'u-tail']), {
          gap: { from: 80, before: 79500 },
          gapPassed: true,
          posOf,
        }),
      ).toBe('u-tail')
    })

    it('preserves failure direction on history-gap load failure and retries from that side (#6984)', async () => {
      const threadsMod = await import('./threads')
      const makeEntries = (start: number, count: number): ThreadEntry[] =>
        Array.from({ length: count }, (_, i) => ({
          kind: 'user' as const,
          id: `e-${start + i}`,
          content: [{ type: 'text' as const, text: `msg ${start + i}` }],
        }))

      const windowCalls: Array<{ before?: number; from?: number; alignTurn?: boolean }> = []
      const pageCalls: Array<{ before?: number; from?: number }> = []
      let failPageCount = 2
      let failAfterCount = 0

      hostMock.mockImplementation(
        (
          method: string,
          params?: { sessionId?: string; before?: number; from?: number; alignTurn?: boolean },
        ) => {
          const id = params?.sessionId ?? ''
          if (method === 'sessions.watch' || method === 'sessions.unwatch') {
            return Promise.resolve(undefined)
          }
          if (method === 'sessions.open') {
            return Promise.resolve({
              ...makeSnapshot(id, 10),
              entries: makeEntries(9500, 500),
              older: 9500,
            })
          }
          if (method === 'sessions.pageWindow') {
            windowCalls.push({
              before: params?.before,
              from: params?.from,
              alignTurn: params?.alignTurn,
            })
            if (params?.alignTurn === false && failAfterCount > 0) {
              failAfterCount--
              return Promise.reject(new Error('After side failed'))
            }
            if (params?.from === 0) {
              return Promise.resolve({ entries: makeEntries(0, 80), older: null, newer: 80 })
            }
            return Promise.resolve({ entries: makeEntries(80, 80), older: 80, newer: 160 })
          }
          if (method === 'sessions.page') {
            pageCalls.push({ before: params?.before, from: params?.from })
            if (failPageCount > 0) {
              failPageCount--
              return Promise.reject(new Error('Tail page failed'))
            }
            return Promise.resolve({ entries: makeEntries(9400, 100), older: 9400 })
          }
          return Promise.resolve(undefined)
        },
      )

      threadsMod.keepWatched(['S-gap-dir'])
      await threadsMod.focusSession('S-gap-dir')
      expect(await threadsMod.loadForJump('S-gap-dir', { pos: 0, entryId: 'e-0' })).toEqual({
        ok: true,
      })
      expect(windowCalls).toHaveLength(1)

      // Loading from the live tail ('before') fails twice and records direction: 'before'.
      expect(await threadsMod.loadGap('S-gap-dir', 'before')).toBe(false)
      expect(
        threadsMod.useThreadsStore.getState().replicas['S-gap-dir']?.gap?.failure,
      ).toMatchObject({
        message: 'Tail page failed',
        direction: 'before',
        count: 1,
      })
      // Auto-retry before backoff elapses is suppressed.
      expect(threadsMod.loadGap('S-gap-dir')).toBeUndefined()

      // Forced retry with omitted direction reuses the failed 'before' side (not 'after').
      expect(await threadsMod.loadGap('S-gap-dir', undefined, true)).toBe(false)
      expect(windowCalls).toHaveLength(1)
      expect(pageCalls).toEqual([
        { before: 9500, from: undefined },
        { before: 9500, from: undefined },
      ])
      expect(
        threadsMod.useThreadsStore.getState().replicas['S-gap-dir']?.gap?.failure,
      ).toMatchObject({
        message: 'Tail page failed',
        direction: 'before',
        count: 2,
      })

      // Explicit failure on the opposite side resets backoff count and updates failure direction.
      failAfterCount = 1
      expect(await threadsMod.loadGap('S-gap-dir', 'after', true)).toBe(false)
      expect(
        threadsMod.useThreadsStore.getState().replicas['S-gap-dir']?.gap?.failure,
      ).toMatchObject({
        message: 'After side failed',
        direction: 'after',
        count: 1,
      })

      // Retrying from the live tail ('before') succeeds and retreats gap.before without touching gap.from.
      expect(await threadsMod.loadGap('S-gap-dir', 'before', true)).toBe(true)
      const afterRetry = threadsMod.useThreadsStore.getState().replicas['S-gap-dir']!
      expect(afterRetry.gap).toMatchObject({
        from: 80,
        before: 9400,
        beforeEntryId: 'e-9400',
        failure: null,
      })
      expect(afterRetry.state?.byId['e-9400']).toBeDefined()
      expect(afterRetry.state?.byId['e-80']).toBeUndefined()
    })

    it('caches estimateOf across identical and shareSignatureSlot-linked byId snapshots', async () => {
      const { estimateOf, shareSignatureSlot } =
        await import('@renderer/features/session/thread-items')
      let reads = 0
      const tool1: ToolEntry = {
        kind: 'tool',
        id: 't1',
        toolKind: 'other',
        get title() {
          reads++
          return 'Run shell'
        },
        status: 'completed',
        locations: [],
        content: [],
        permission: null,
        permissionResult: null,
      }
      const agent1: ThreadEntry = {
        kind: 'agent',
        id: 'a1',
        markdown: 'hello',
        attachments: [],
        streaming: true,
      }
      const baseSession = makeSnapshot('s-est', 1).session
      const state1: ThreadState = {
        session: baseSession,
        order: ['t1', 'a1'],
        byId: { t1: tool1, a1: agent1 },
      }
      const turnItem = {
        type: 'turn_steps' as const,
        key: 'turn:t1',
        ids: ['t1'],
        items: [],
      }

      expect(estimateOf(turnItem, state1.byId)).toBe(32)
      expect(reads).toBe(1)

      // Repeat call on the same byId (e.g. remount / re-render) hits the cache without rescanning.
      expect(estimateOf(turnItem, state1.byId)).toBe(32)
      expect(reads).toBe(1)

      // Streaming agent text delta sharing signature slot also reuses the cached turn estimate.
      const state2: ThreadState = {
        session: baseSession,
        order: state1.order,
        byId: { ...state1.byId, a1: { ...agent1, markdown: 'hello world' } },
      }
      shareSignatureSlot(state1, state2)
      expect(estimateOf(turnItem, state2.byId)).toBe(32)
      expect(reads).toBe(1)
    })
  })

  describe('Bot memory store version gating (#6540)', () => {
    it('skips redundant memory.query when cached version matches, handles mid-flight memory.changed, and honors force', async () => {
      const memStore = await import('./memory')
      const botMem = await import('@renderer/features/bots/bot-memory-store')

      const makeEntry = (id: string, title: string) => ({
        id,
        title,
        description: title,
        body: title,
        createdAt: 1,
        updatedAt: 1,
        source: { agentId: null, sessionId: null },
      })

      const firstFetch = deferred<{ items: ReturnType<typeof makeEntry>[]; hasMore: boolean }>()
      const secondFetch = deferred<{ items: ReturnType<typeof makeEntry>[]; hasMore: boolean }>()
      let queryCalls = 0

      hostAtMock.mockImplementation((hostId: string | null, method: string) => {
        if (method === 'memory.query' && hostId === null) {
          queryCalls++
          if (queryCalls === 1) return firstFetch.promise
          if (queryCalls === 2) return secondFetch.promise
          return Promise.resolve({ items: [makeEntry('m-3', 'third')], hasMore: false })
        }
        return Promise.resolve(undefined)
      })

      // 1. Concurrent callers at version 0 coalesce onto one memory.query RPC.
      const p1 = botMem.refreshBotMemory('bot-1', { home: null })
      const p2 = botMem.refreshBotMemory('bot-1', { home: null })
      expect(queryCalls).toBe(1)

      // Mid-flight memory.changed bumps version 0 -> 1 BEFORE firstFetch resolves.
      memStore.memoryChanged(null)

      firstFetch.resolve({ items: [makeEntry('m-1', 'stale-v0')], hasMore: false })
      await Promise.all([p1, p2])
      expect(botMem.useBotMemoryStore.getState().fetchedVersion['bot-1']).toEqual({
        hostKey: '',
        version: 0,
      })

      // 2. Because version was captured BEFORE the first RPC, the next call sees 0 !== 1 and refetches!
      const p3 = botMem.refreshBotMemory('bot-1', { home: null })
      expect(queryCalls).toBe(2)
      secondFetch.resolve({ items: [makeEntry('m-2', 'fresh-v1')], hasMore: false })
      const fresh = await p3
      expect(fresh.map((item) => item.id)).toEqual(['m-2'])
      expect(botMem.useBotMemoryStore.getState().fetchedVersion['bot-1']).toEqual({
        hostKey: '',
        version: 1,
      })

      // 3. Subsequent view switches at the same version (1) skip memory.query completely.
      const cached = await botMem.refreshBotMemory('bot-1', { home: null })
      expect(queryCalls).toBe(2)
      expect(cached.map((item) => item.id)).toEqual(['m-2'])

      // 4. Explicit force bypasses the version cache and issues a fresh RPC.
      const forced = await botMem.refreshBotMemory('bot-1', { home: null, force: true })
      expect(queryCalls).toBe(3)
      expect(forced.map((item) => item.id)).toEqual(['m-3'])

      // 5. Custom fetchList always runs without skipping.
      const customFetch = vi.fn(async () => [makeEntry('m-custom', 'custom')])
      const custom = await botMem.refreshBotMemory('bot-1', customFetch)
      expect(customFetch).toHaveBeenCalledTimes(1)
      expect(custom.map((item) => item.id)).toEqual(['m-custom'])
    })

    it('never downgrades a host-scoped remote Bot memory query to local null (#6843)', async () => {
      const botMem = await import('@renderer/features/bots/bot-memory-store')
      const scopedBotId = 'kettu-host:host-remote-1:bot-alpha'
      const routedHosts: Array<string | null> = []

      hostAtMock.mockImplementation((hostId: string | null, method: string) => {
        if (method === 'memory.query') {
          routedHosts.push(hostId)
          return Promise.resolve({
            items: [
              {
                id: `m-${routedHosts.length}`,
                title: 'Remote memory',
                description: 'Scoped',
                body: 'Body',
                createdAt: 1,
                updatedAt: 1,
                source: { agentId: null, sessionId: null },
              },
            ],
            hasMore: true,
          })
        }
        return Promise.resolve(undefined)
      })

      // Even if a caller passes home: null, the embedded remote host must win.
      await botMem.refreshBotMemory(scopedBotId, { home: null, force: true })
      await botMem.loadMoreBotMemory(scopedBotId, null)

      expect(routedHosts).toEqual(['host-remote-1', 'host-remote-1'])
      expect(botMem.useBotMemoryStore.getState().fetchedVersion[scopedBotId]).toEqual({
        hostKey: 'host-remote-1',
        version: 0,
      })
    })

    it('paginates past 30 builtin Bot memory entries with accurate total and ignores stale loadMore after refresh (#7172)', async () => {
      const botMem = await import('@renderer/features/bots/bot-memory-store')
      const pagedBotId = 'bot-paged-31'

      const all31 = Array.from({ length: 31 }, (_, idx) => {
        const num = String(31 - idx).padStart(2, '0')
        return {
          id: `entry-${num}`,
          title: `条目${num}`,
          description: `说明${num}`,
          body: `正文${num}`,
          createdAt: 1000 - idx,
          updatedAt: 1000 - idx,
          source: { agentId: null, sessionId: null },
        }
      })

      const staleMore = deferred<{
        items: typeof all31
        hasMore: boolean
        total: number
        mode: 'keyword'
      }>()
      let staleTriggered = false

      hostAtMock.mockImplementation(
        (
          _hostId: string | null,
          method: string,
          params?: { offset?: number; limit?: number; query?: string },
        ) => {
          if (method !== 'memory.query') return Promise.resolve(undefined)
          const offset = params?.offset ?? 0
          const limit = params?.limit ?? 30
          if (staleTriggered && offset === 30) {
            staleTriggered = false
            return staleMore.promise
          }
          const items = all31.slice(offset, offset + limit)
          return Promise.resolve({
            items,
            hasMore: offset + items.length < all31.length,
            total: all31.length,
            mode: 'keyword' as const,
          })
        },
      )

      // 1. Page 1 returns 30 items with total: 31 and hasMore: true.
      const page1 = await botMem.refreshBotMemory(pagedBotId, { home: null, force: true })
      expect(page1).toHaveLength(30)
      expect(botMem.useBotMemoryStore.getState().meta[pagedBotId]).toEqual({
        hasMore: true,
        total: 31,
        mode: 'keyword',
      })

      // 2. loadMoreBotMemory appends the 31st earliest entry and clears hasMore.
      await botMem.loadMoreBotMemory(pagedBotId, null)
      const afterMore = botMem.useBotMemoryStore.getState()
      expect(afterMore.entries[pagedBotId]).toHaveLength(31)
      expect(afterMore.entries[pagedBotId]?.at(-1)?.title).toBe('条目01')
      expect(afterMore.meta[pagedBotId]).toEqual({
        hasMore: false,
        total: 31,
        mode: 'keyword',
      })

      // 3. Stale in-flight loadMore must not overwrite a newer refreshBotMemory.
      await botMem.refreshBotMemory(pagedBotId, { home: null, force: true })
      staleTriggered = true
      const pendingMore = botMem.loadMoreBotMemory(pagedBotId, null)
      await botMem.refreshBotMemory(pagedBotId, { home: null, force: true })
      staleMore.resolve({
        items: [
          {
            id: 'stale-entry',
            title: 'Stale',
            description: '',
            body: '',
            createdAt: 1,
            updatedAt: 1,
            source: { agentId: null, sessionId: null },
          },
        ],
        hasMore: false,
        total: 99,
        mode: 'keyword',
      })
      await pendingMore
      expect(botMem.useBotMemoryStore.getState().entries[pagedBotId]).toHaveLength(30)
      expect(botMem.useBotMemoryStore.getState().meta[pagedBotId]?.total).toBe(31)
    })
  })

  describe('threads store rewatchAll generation & focusSession error recovery (#6481)', () => {
    it('starts a new-generation snapshot on rewatchAll instead of coalescing onto an older in-flight request', async () => {
      const threadsMod = await import('./threads')

      const open1 = deferred<SessionSnapshot>()
      const watch1 = deferred<undefined>()
      const snap2 = deferred<SessionSnapshot>()
      const openOther = deferred<SessionSnapshot>()
      let snapshotCalls = 0
      let watchCalls = 0

      hostMock.mockImplementation((method: string, params?: { sessionId?: string }) => {
        const id = params?.sessionId ?? ''
        if (method === 'sessions.watch') {
          if (id === 'S-rewatch') {
            watchCalls++
            // First watch is from focusSession; second is from rewatchAll.
            return watchCalls === 1 ? Promise.resolve(undefined) : watch1.promise
          }
          return Promise.resolve(undefined)
        }
        if (method === 'sessions.open') {
          if (id === 'S-rewatch') return open1.promise
          if (id === 'S-untouched') return openOther.promise
        }
        if (method === 'sessions.snapshot' && id === 'S-rewatch') {
          snapshotCalls++
          return snap2.promise
        }
        return Promise.resolve(undefined)
      })

      // Start initial opens for both sessions and leave them pending.
      const firstFocus = threadsMod.focusSession('S-rewatch')
      const otherFocus = threadsMod.focusSession('S-untouched')
      expect(threadsMod.useThreadsStore.getState().replicas['S-rewatch']?.status).toBe('loading')
      expect(threadsMod.useThreadsStore.getState().replicas['S-untouched']?.status).toBe('loading')

      // Trigger rewatchAll scoped only to S-rewatch while open1 is still in flight.
      threadsMod.rewatchAll((id) => id === 'S-rewatch')
      watch1.resolve(undefined)
      await flushMicrotasks()

      // Must issue a fresh sessions.snapshot for the bumped generation rather than reusing open1.
      expect(snapshotCalls).toBe(1)

      // Late resolution of the pre-rewatch open1 must be discarded without clearing snap2.
      open1.resolve(makeSnapshot('S-rewatch', 1, 'stale-v1'))
      await firstFocus
      await flushMicrotasks()
      expect(threadsMod.useThreadsStore.getState().replicas['S-rewatch']?.status).toBe('loading')
      expect(threadsMod.useThreadsStore.getState().replicas['S-rewatch']?.state).toBeNull()

      // Newer generation snapshot populates the replica.
      snap2.resolve(makeSnapshot('S-rewatch', 2, 'fresh-v2'))
      await flushMicrotasks()
      const rewatched = threadsMod.useThreadsStore.getState().replicas['S-rewatch']
      expect(rewatched?.status).toBe('ready')
      expect(rewatched?.seq).toBe(2)
      expect(rewatched?.state?.session.title).toBe('fresh-v2')

      // Excluded session S-untouched was unaffected by the filtered rewatchAll.
      openOther.resolve(makeSnapshot('S-untouched', 1, 'other-v1'))
      await otherFocus
      await flushMicrotasks()
      const untouched = threadsMod.useThreadsStore.getState().replicas['S-untouched']
      expect(untouched?.status).toBe('ready')
      expect(untouched?.state?.session.title).toBe('other-v1')
    })

    it('discards stale pre-rewatch snapshot rejections both before and after the new snapshot resolves', async () => {
      const threadsMod = await import('./threads')

      const open1 = deferred<SessionSnapshot>()
      const snap2 = deferred<SessionSnapshot>()
      const gapSnap = deferred<SessionSnapshot>()
      const rewatchSnap = deferred<SessionSnapshot>()
      let snapCalls = 0

      hostMock.mockImplementation((method: string, params?: { sessionId?: string }) => {
        const id = params?.sessionId ?? ''
        if (method === 'sessions.watch') return Promise.resolve(undefined)
        if (method === 'sessions.open' && id === 'S-a') return open1.promise
        if (method === 'sessions.open' && id === 'S-b') {
          return Promise.resolve(makeSnapshot('S-b', 1, 'initial-b'))
        }
        if (method === 'sessions.snapshot' && id === 'S-a') return snap2.promise
        if (method === 'sessions.snapshot' && id === 'S-b') {
          snapCalls++
          return snapCalls === 1 ? gapSnap.promise : rewatchSnap.promise
        }
        return Promise.resolve(undefined)
      })

      // Case 1: old open1 rejects BEFORE rewatchAll's snap2 resolves -> must stay loading, not error.
      const focusA = threadsMod.focusSession('S-a')
      threadsMod.rewatchAll((id) => id === 'S-a')
      await flushMicrotasks()

      open1.reject(new Error('old connection closed'))
      await focusA
      await flushMicrotasks()
      expect(threadsMod.useThreadsStore.getState().replicas['S-a']?.status).toBe('loading')
      expect(threadsMod.useThreadsStore.getState().replicas['S-a']?.error).toBeNull()

      snap2.resolve(makeSnapshot('S-a', 2, 'recovered-a'))
      await flushMicrotasks()
      expect(threadsMod.useThreadsStore.getState().replicas['S-a']?.status).toBe('ready')
      expect(threadsMod.useThreadsStore.getState().replicas['S-a']?.state?.session.title).toBe(
        'recovered-a',
      )

      // Case 2: gap refetch in flight -> rewatchAll starts newer snapshot that resolves first ->
      // late rejection of the older gap refetch must not overwrite the ready replica.
      await threadsMod.focusSession('S-b')
      threadsMod.receiveBatch({ sessionId: 'S-b', seq: 5, patches: [] })
      await flushMicrotasks()
      expect(snapCalls).toBe(1)

      threadsMod.rewatchAll((id) => id === 'S-b')
      await flushMicrotasks()
      expect(snapCalls).toBe(2)

      rewatchSnap.resolve(makeSnapshot('S-b', 6, 'fresh-b'))
      await flushMicrotasks()
      gapSnap.reject(new Error('stale gap refetch failed'))
      await flushMicrotasks()

      const replicaB = threadsMod.useThreadsStore.getState().replicas['S-b']
      expect(replicaB?.status).toBe('ready')
      expect(replicaB?.error).toBeNull()
      expect(replicaB?.seq).toBe(6)
      expect(replicaB?.state?.session.title).toBe('fresh-b')
    })

    it('resets error status to loading in focusSession for both empty and previously loaded replicas', async () => {
      const threadsMod = await import('./threads')

      const retryOpen = deferred<SessionSnapshot>()
      const retrySnap = deferred<SessionSnapshot>()
      const snapshotParams: Array<{ sessionId?: string; from?: number }> = []
      let openErrCalls = 0
      let loadedSnapCalls = 0

      hostMock.mockImplementation(
        (method: string, params?: { sessionId?: string; from?: number }) => {
          const id = params?.sessionId ?? ''
          if (method === 'sessions.watch') return Promise.resolve(undefined)
          if (method === 'sessions.open') {
            if (id === 'S-empty-err') {
              openErrCalls++
              return openErrCalls === 1
                ? Promise.reject(new Error('host offline'))
                : retryOpen.promise
            }
            if (id === 'S-loaded-err') {
              return Promise.resolve({
                ...makeSnapshot('S-loaded-err', 1, 'loaded-v1'),
                older: 500,
              })
            }
            return Promise.resolve(makeSnapshot(id, 1))
          }
          if (method === 'sessions.snapshot' && id === 'S-loaded-err') {
            snapshotParams.push(params ?? {})
            loadedSnapCalls++
            return loadedSnapCalls === 1
              ? Promise.reject(new Error('snapshot timeout'))
              : retrySnap.promise
          }
          return Promise.resolve(undefined)
        },
      )

      // 1. Initial open fails -> replica enters status: 'error' with state: null.
      await threadsMod.focusSession('S-empty-err')
      expect(threadsMod.useThreadsStore.getState().replicas['S-empty-err']).toMatchObject({
        status: 'error',
        error: 'host offline',
        state: null,
      })

      // Switch away and back while the retry open is pending -> must immediately reset to loading.
      await threadsMod.focusSession('S-other')
      const emptyRetry = threadsMod.focusSession('S-empty-err')
      expect(threadsMod.useThreadsStore.getState().replicas['S-empty-err']).toMatchObject({
        status: 'loading',
        error: null,
        state: null,
      })

      retryOpen.resolve(makeSnapshot('S-empty-err', 2, 'recovered-empty'))
      await emptyRetry
      expect(threadsMod.useThreadsStore.getState().replicas['S-empty-err']).toMatchObject({
        status: 'ready',
        error: null,
        seq: 2,
      })
      expect(
        threadsMod.useThreadsStore.getState().replicas['S-empty-err']?.state?.session.title,
      ).toBe('recovered-empty')

      // 2. Loaded replica fails on rewatch snapshot -> enters status: 'error' while retaining state/older.
      await threadsMod.focusSession('S-loaded-err')
      threadsMod.rewatchAll((id) => id === 'S-loaded-err')
      await flushMicrotasks()
      const erroredLoaded = threadsMod.useThreadsStore.getState().replicas['S-loaded-err']
      expect(erroredLoaded?.status).toBe('error')
      expect(erroredLoaded?.error).toBe('snapshot timeout')
      expect(erroredLoaded?.older).toBe(500)
      expect(erroredLoaded?.state?.session.title).toBe('loaded-v1')

      // Focusing again resets status to loading and clears error while preserving loaded state/older.
      const loadedRetry = threadsMod.focusSession('S-loaded-err')
      expect(loadedSnapCalls).toBe(2)
      const loadingLoaded = threadsMod.useThreadsStore.getState().replicas['S-loaded-err']
      expect(loadingLoaded?.status).toBe('loading')
      expect(loadingLoaded?.error).toBeNull()
      expect(loadingLoaded?.older).toBe(500)
      expect(loadingLoaded?.state?.session.title).toBe('loaded-v1')
      expect(snapshotParams.at(-1)).toEqual({ sessionId: 'S-loaded-err', from: 500 })

      retrySnap.resolve({ ...makeSnapshot('S-loaded-err', 2, 'loaded-v2'), older: 500 })
      await loadedRetry
      const readyLoaded = threadsMod.useThreadsStore.getState().replicas['S-loaded-err']
      expect(readyLoaded?.status).toBe('ready')
      expect(readyLoaded?.error).toBeNull()
      expect(readyLoaded?.seq).toBe(2)
      expect(readyLoaded?.state?.session.title).toBe('loaded-v2')
    })
  })

  describe('routines draft saver and editingDrafts races (#6337)', () => {
    const makeRoutine = (overrides: Partial<RoutineView> = {}): RoutineView => ({
      id: 'r-000000000001',
      name: 'Daily check',
      prompt: 'Check status',
      agentId: 'claude-code',
      projectPath: '/project',
      options: [],
      trigger: {
        kind: 'schedule',
        schedule: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' },
      },
      scope: { level: 'read', web: false },
      timeLimitMinutes: 60,
      keptRunSessions: 100,
      enabled: true,
      createdAt: 1000,
      updatedAt: 1000,
      checkedThrough: 1000,
      state: 'on',
      nextRunAt: null,
      pause: null,
      activeRun: null,
      lastRun: null,
      unseen: { failed: 0, ended: 0 },
      runs: 0,
      sessions: 0,
      ...overrides,
    })

    it('preserves editingDrafts across failed saves, remounts while saving, and stale completions', async () => {
      const routinesMod = await import('./routines')
      const base = makeRoutine()
      routinesMod.useRoutinesStore.setState({
        byId: { [base.id]: base },
        order: [base.id],
        editingDrafts: {},
      })

      const call1 = deferred<RoutineView>()
      const call2 = deferred<RoutineView>()
      const call3 = deferred<RoutineView>()
      let updateCount = 0
      hostMock.mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === 'routines.update') {
          updateCount++
          if (updateCount === 1) return call1.promise
          if (updateCount === 2) return call2.promise
          return call3.promise
        }
        return Promise.resolve(params)
      })

      // 1. Failed prompt save keeps both local draft and store editingDrafts intact.
      const saver1 = routinesMod.acquireRoutineDraftSaver(base.id)
      const unsub1 = saver1.subscribe(() => {})
      saver1.edit('prompt', 'Draft B')
      const failedSave = saver1.commit('prompt')
      call1.reject(new Error('host unreachable'))
      expect(await failedSave).toBe('failed')

      expect(saver1.getState().prompt.draft).toBe('Draft B')
      expect(routinesMod.useRoutinesStore.getState().editingDrafts[base.id]).toEqual({
        prompt: 'Draft B',
      })

      // Unmount and remount: draft survives in editingDrafts.
      unsub1()
      const saver2 = routinesMod.acquireRoutineDraftSaver(base.id)
      const unsub2 = saver2.subscribe(() => {})
      expect(saver2.getState().prompt.draft).toBe('Draft B')

      // 2. Retry starts RPC #2; unmount and remount before RPC #2 settles reuses the same saver.
      const retryB = saver2.commit('prompt')
      unsub2()
      const saver3 = routinesMod.acquireRoutineDraftSaver(base.id)
      expect(saver3).toBe(saver2)
      const unsub3 = saver3.subscribe(() => {})

      // Edit B -> C while save B is still in flight; late resolution of B must not wipe C.
      saver3.edit('prompt', 'Draft C')
      call2.resolve(makeRoutine({ prompt: 'Draft B', updatedAt: 2000 }))
      expect(await retryB).toBe('stale')
      expect(routinesMod.useRoutinesStore.getState().byId[base.id]?.prompt).toBe('Draft B')
      expect(saver3.getState().prompt.draft).toBe('Draft C')
      expect(routinesMod.useRoutinesStore.getState().editingDrafts[base.id]).toEqual({
        prompt: 'Draft C',
      })

      // Committing C saves cleanly and clears editingDrafts.
      const saveC = saver3.commit('prompt')
      call3.resolve(makeRoutine({ prompt: 'Draft C', updatedAt: 3000 }))
      expect(await saveC).toBe('saved')
      expect(routinesMod.useRoutinesStore.getState().byId[base.id]?.prompt).toBe('Draft C')
      expect(routinesMod.useRoutinesStore.getState().editingDrafts[base.id]).toBeUndefined()

      // 3. Routine removal disposes live draft state and clears editingDrafts.
      saver3.edit('name', 'Unsaved Rename')
      expect(routinesMod.useRoutinesStore.getState().editingDrafts[base.id]).toEqual({
        name: 'Unsaved Rename',
      })
      routinesMod.useRoutinesStore.getState().removed(base.id, null)
      expect(routinesMod.useRoutinesStore.getState().editingDrafts[base.id]).toBeUndefined()
      unsub3()
    })
  })

  describe('BotRoutinePage draft preservation and save-race coordination (#6909)', () => {
    interface HookEffectSlot {
      deps: readonly unknown[] | undefined
      create: () => void | (() => void)
      cleanup?: (() => void) | void
    }

    interface HookSubSlot {
      unsubscribe?: () => void
    }

    interface HookInstance {
      cursor: number
      states: unknown[]
      effects: (HookEffectSlot | undefined)[]
      pendingEffects: number[]
      subs: Map<number, HookSubSlot>
      mounted: boolean
      inRender: boolean
      needsRerender: boolean
      renderFn: () => unknown
      onRender?: () => void
      lastResult: unknown
    }

    interface ReactEl {
      type: unknown
      key?: string | null
      props: Record<string, unknown>
    }

    let activeHook: HookInstance | null = null

    function depsChanged(
      prev: readonly unknown[] | undefined,
      next: readonly unknown[] | undefined,
    ): boolean {
      if (!prev || !next || prev.length !== next.length) return true
      for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true
      return false
    }

    function flushHookEffects(inst: HookInstance): void {
      const queue = inst.pendingEffects.splice(0)
      for (const idx of queue) {
        const slot = inst.effects[idx]
        if (!slot) continue
        if (typeof slot.cleanup === 'function') slot.cleanup()
        slot.cleanup = slot.create()
      }
    }

    function runHookRender<T>(inst: HookInstance): T {
      let guard = 0
      do {
        if (++guard > 25) throw new Error('Too many synchronous re-renders in test hook harness')
        inst.needsRerender = false
        inst.cursor = 0
        const prev = activeHook
        activeHook = inst
        inst.inRender = true
        try {
          inst.lastResult = inst.renderFn()
        } finally {
          inst.inRender = false
          activeHook = prev
        }
      } while (inst.needsRerender && inst.mounted)
      flushHookEffects(inst)
      inst.onRender?.()
      return inst.lastResult as T
    }

    function mountComponent<T>(renderFn: () => T, onRender?: () => void) {
      const inst: HookInstance = {
        cursor: 0,
        states: [],
        effects: [],
        pendingEffects: [],
        subs: new Map(),
        mounted: true,
        inRender: false,
        needsRerender: false,
        renderFn,
        onRender,
        lastResult: undefined,
      }
      runHookRender<T>(inst)
      return {
        get current(): T {
          return inst.lastResult as T
        },
        rerender(nextRender?: () => T): T {
          if (nextRender) inst.renderFn = nextRender
          return runHookRender<T>(inst)
        },
        unmount(): void {
          inst.mounted = false
          for (const sub of inst.subs.values()) sub.unsubscribe?.()
          inst.subs.clear()
          for (const slot of inst.effects) {
            if (typeof slot?.cleanup === 'function') slot.cleanup()
          }
          inst.effects.length = 0
        },
      }
    }

    function isReactEl(node: unknown): node is ReactEl {
      return (
        typeof node === 'object' &&
        node !== null &&
        'type' in node &&
        'props' in node &&
        typeof (node as { props: unknown }).props === 'object' &&
        (node as { props: unknown }).props !== null
      )
    }

    function collectElements(
      node: unknown,
      match: (el: ReactEl) => boolean,
      out: ReactEl[] = [],
    ): ReactEl[] {
      if (Array.isArray(node)) {
        for (const child of node) collectElements(child, match, out)
        return out
      }
      if (!isReactEl(node)) return out
      if (match(node)) out.push(node)
      if ('children' in node.props) collectElements(node.props.children, match, out)
      return out
    }

    function installReactHarnessMocks(): void {
      vi.doMock('react', async () => {
        const actual = await vi.importActual<typeof import('react')>('react')
        const mocked = {
          ...actual,
          useContext: (ctx: { _currentValue?: unknown }) => {
            if (!activeHook) return actual.useContext(ctx as never)
            return ctx._currentValue ?? null
          },
          useId: () => {
            const inst = activeHook
            if (!inst) return actual.useId()
            const idx = inst.cursor++
            return `:r${idx}:`
          },
          useState: <T>(initial: T | (() => T)) => {
            const inst = activeHook
            if (!inst) return actual.useState(initial)
            const idx = inst.cursor++
            if (!(idx in inst.states)) {
              inst.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial
            }
            const setState = (next: T | ((prev: T) => T)): void => {
              if (!inst.mounted) return
              const prev = inst.states[idx] as T
              const value = typeof next === 'function' ? (next as (prev: T) => T)(prev) : next
              if (Object.is(prev, value)) return
              inst.states[idx] = value
              if (inst.inRender) {
                inst.needsRerender = true
              } else {
                runHookRender(inst)
              }
            }
            return [inst.states[idx] as T, setState] as const
          },
          useRef: <T>(initial: T) => {
            const inst = activeHook
            if (!inst) return actual.useRef(initial)
            const idx = inst.cursor++
            if (!(idx in inst.states)) inst.states[idx] = { current: initial }
            return inst.states[idx] as { current: T }
          },
          useMemo: <T>(factory: () => T, deps?: readonly unknown[]) => {
            const inst = activeHook
            if (!inst) return actual.useMemo(factory, deps as never)
            const idx = inst.cursor++
            const prev = inst.states[idx] as { value: T; deps?: readonly unknown[] } | undefined
            if (!prev || depsChanged(prev.deps, deps)) {
              const value = factory()
              inst.states[idx] = { value, deps }
              return value
            }
            return prev.value
          },
          useCallback: <T extends (...args: never[]) => unknown>(
            fn: T,
            deps?: readonly unknown[],
          ) => {
            const inst = activeHook
            if (!inst) return actual.useCallback(fn, deps as never)
            const idx = inst.cursor++
            const prev = inst.states[idx] as { value: T; deps?: readonly unknown[] } | undefined
            if (!prev || depsChanged(prev.deps, deps)) {
              inst.states[idx] = { value: fn, deps }
              return fn
            }
            return prev.value
          },
          useEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
            const inst = activeHook
            if (!inst) {
              actual.useEffect(create, deps)
              return
            }
            const idx = inst.cursor++
            const prev = inst.effects[idx]
            if (!prev || depsChanged(prev.deps, deps)) {
              inst.effects[idx] = { deps, create, cleanup: prev?.cleanup }
              inst.pendingEffects.push(idx)
            }
          },
          useLayoutEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
            const inst = activeHook
            if (!inst) {
              actual.useLayoutEffect(create, deps)
              return
            }
            const idx = inst.cursor++
            const prev = inst.effects[idx]
            if (!prev || depsChanged(prev.deps, deps)) {
              inst.effects[idx] = { deps, create, cleanup: prev?.cleanup }
              inst.pendingEffects.push(idx)
            }
          },
          useSyncExternalStore: <T>(
            subscribe: (onStoreChange: () => void) => () => void,
            getSnapshot: () => T,
          ): T => {
            const inst = activeHook
            if (!inst) return actual.useSyncExternalStore(subscribe, getSnapshot)
            const idx = inst.cursor++
            if (!inst.subs.has(idx)) {
              const slot: HookSubSlot = {}
              slot.unsubscribe = subscribe(() => {
                if (inst.mounted && !inst.inRender) runHookRender(inst)
              })
              inst.subs.set(idx, slot)
            }
            return getSnapshot()
          },
        }
        return { ...mocked, default: mocked }
      })

      vi.doMock('zustand', async () => {
        const actual = await vi.importActual<typeof import('zustand')>('zustand')
        const { createStore } =
          await vi.importActual<typeof import('zustand/vanilla')>('zustand/vanilla')
        const makeStore = <T>(initializer: import('zustand/vanilla').StateCreator<T>) => {
          const store = createStore<T>()(initializer)
          const useBound = <U = T>(selector?: (state: T) => U): U => {
            const inst = activeHook
            if (!inst) return (selector ? selector(store.getState()) : store.getState()) as U
            const idx = inst.cursor++
            if (!inst.subs.has(idx)) {
              const slot: HookSubSlot = {}
              slot.unsubscribe = store.subscribe(() => {
                if (inst.mounted && !inst.inRender) runHookRender(inst)
              })
              inst.subs.set(idx, slot)
            }
            return (selector ? selector(store.getState()) : store.getState()) as U
          }
          return Object.assign(useBound, store)
        }
        return {
          ...actual,
          create: <T>(initializer?: import('zustand/vanilla').StateCreator<T>) =>
            initializer ? makeStore(initializer) : makeStore,
        }
      })

      vi.doMock('zustand/react/shallow', () => ({
        useShallow: <T, U>(selector: (state: T) => U) => selector,
      }))

      vi.doMock('react-i18next', async () => {
        const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next')
        return {
          ...actual,
          useTranslation: () => ({
            t: (key: string, opts?: Record<string, unknown>) =>
              opts ? `${key}:${JSON.stringify(opts)}` : key,
            i18n: { language: 'en' },
          }),
        }
      })
    }

    afterEach(() => {
      activeHook = null
      vi.doUnmock('react')
      vi.doUnmock('zustand')
      vi.doUnmock('zustand/react/shallow')
      vi.doUnmock('react-i18next')
    })

    const makeBot = (overrides: Partial<BotView> = {}): BotView => ({
      id: 'bot-1',
      name: 'Release Bot',
      handle: 'release-bot',
      description: '',
      avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
      agentId: 'codex',
      model: null,
      effort: null,
      grants: [],
      limits: {
        maxDaily: null,
        maxConcurrent: null,
        timeLimitMinutes: null,
        maxUnattendedRounds: null,
      },
      paused: false,
      mainSessionId: null,
      chats: [],
      createdAt: 1,
      updatedAt: 1,
      roleMarkdown: '',
      authorizedHosts: [],
      unassignedTargetPolicy: 'ask',
      targetMode: 'local',
      targets: [],
      scope: { level: 'read', web: false },
      status: 'idle',
      unread: false,
      activeCount: 0,
      needsYouCount: 0,
      pendingHostCount: 0,
      todayCount: 0,
      memoryCount: 0,
      lastActivityAt: null,
      ...overrides,
    })

    const makeRoutine = (overrides: Partial<RoutineView> = {}): RoutineView => ({
      id: 'r-bot-1',
      name: 'Daily triage',
      prompt: 'Check open bugs',
      agentId: 'codex',
      projectPath: null,
      botId: 'bot-1',
      inheritBotAgent: true,
      options: [],
      trigger: {
        kind: 'schedule',
        schedule: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' },
      },
      scope: { level: 'read', web: false },
      timeLimitMinutes: 60,
      keptRunSessions: 100,
      enabled: true,
      createdAt: 1000,
      updatedAt: 1000,
      checkedThrough: 1000,
      state: 'on',
      nextRunAt: null,
      pause: null,
      activeRun: null,
      lastRun: null,
      unseen: { failed: 0, ended: 0 },
      runs: 0,
      sessions: 0,
      ...overrides,
    })

    async function setupBotRoutineTest(initial?: Partial<RoutineView>) {
      installReactHarnessMocks()
      const routinesMod = await import('./routines')
      const routineEntriesMod = await import('@renderer/features/bots/routine-entries')
      const kitMod = await import('@renderer/features/routines/kit')
      const rowsMod = await import('@renderer/features/settings/rows')
      const controlsMod = await import('@renderer/features/settings/controls')

      const base = makeRoutine(initial)
      const bot = makeBot()
      routinesMod.useRoutinesStore.setState({
        byId: { [base.id]: base },
        order: [base.id],
        runs: {},
        editingDrafts: {},
      })

      const updateCalls: Array<{
        changes: Record<string, unknown>
        control: Deferred<RoutineView>
      }> = []

      hostMock.mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === 'routines.runs') {
          return Promise.resolve({ runs: [], older: null })
        }
        if (method === 'routines.update') {
          const control = deferred<RoutineView>()
          updateCalls.push({
            changes: (params?.changes ?? {}) as Record<string, unknown>,
            control,
          })
          return control.promise
        }
        return Promise.resolve(undefined)
      })

      const mountPage = () => {
        let body: ReturnType<typeof mountComponent<ReactEl>> | null = null
        const page = mountComponent(
          () =>
            routineEntriesMod.BotRoutinePage({
              bot,
              home: null,
              routineId: base.id,
              onBack: () => {},
            }) as ReactEl,
          () => {
            if (body && isReactEl(page.current) && typeof page.current.type === 'function') {
              body.rerender()
            }
          },
        )
        body = mountComponent(() => {
          const el = page.current
          if (!isReactEl(el) || typeof el.type !== 'function') {
            throw new Error('Expected BotRoutinePage to render BotRoutineBody')
          }
          return (el.type as (props: Record<string, unknown>) => ReactEl)(el.props)
        })

        const getNameInput = (): ReactEl => {
          const headers = collectElements(body!.current, (el) => el.type === rowsMod.ItemPageHeader)
          expect(headers).toHaveLength(1)
          const title = headers[0]!.props.title
          if (!isReactEl(title)) throw new Error('Expected name input in ItemPageHeader.title')
          return title
        }

        const getPromptTextarea = (): ReactEl => {
          const areas = collectElements(body!.current, (el) => el.type === 'textarea')
          expect(areas).toHaveLength(1)
          return areas[0]!
        }

        const getPromptSaveButtons = (): ReactEl[] =>
          collectElements(
            body!.current,
            (el) =>
              el.type === controlsMod.SetButton && el.props.children === 'manage.routinePromptSave',
          )

        const getErrorMessages = (): unknown[] =>
          collectElements(
            body!.current,
            (el) => el.type === kitMod.Notice && el.props.tone === 'red',
          ).map((el) => el.props.children)

        return {
          getNameInput,
          getPromptTextarea,
          getPromptSaveButtons,
          getErrorMessages,
          unmount: () => {
            body!.unmount()
            page.unmount()
          },
        }
      }

      return { base, routinesMod, updateCalls, mountPage }
    }

    it('saveName clears draft on success, preserves draft on failure across remount and allows retry, and cancels cleanly on Escape', async () => {
      const { base, routinesMod, updateCalls, mountPage } = await setupBotRoutineTest()
      const view = mountPage()

      try {
        // 1. Success clears draft and updates displayed name.
        ;(view.getNameInput().props.onChange as (e: { target: { value: string } }) => void)({
          target: { value: '  Morning triage  ' },
        })
        expect(view.getNameInput().props.value).toBe('  Morning triage  ')
        ;(view.getNameInput().props.onBlur as () => void)()
        expect(updateCalls).toHaveLength(1)
        expect(updateCalls[0]!.changes).toEqual({ name: 'Morning triage' })

        updateCalls[0]!.control.resolve(makeRoutine({ name: 'Morning triage', updatedAt: 2000 }))
        await flushMicrotasks()

        expect(view.getNameInput().props.value).toBe('Morning triage')
        expect(routinesMod.useRoutinesStore.getState().editingDrafts[base.id]).toBeUndefined()
        expect(view.getErrorMessages()).toEqual([])

        // 2. Failure preserves exact user draft and shows error notice.
        ;(view.getNameInput().props.onChange as (e: { target: { value: string } }) => void)({
          target: { value: '  Weekly audit  ' },
        })
        ;(view.getNameInput().props.onBlur as () => void)()
        expect(updateCalls).toHaveLength(2)
        expect(updateCalls[1]!.changes).toEqual({ name: 'Weekly audit' })

        updateCalls[1]!.control.reject(new Error('Remote host offline'))
        await flushMicrotasks()

        expect(view.getNameInput().props.value).toBe('  Weekly audit  ')
        expect(routinesMod.useRoutinesStore.getState().editingDrafts[base.id]).toEqual({
          name: '  Weekly audit  ',
        })
        expect(view.getErrorMessages()).toEqual(['Remote host offline'])
      } finally {
        view.unmount()
      }

      // 3. Remounting after navigation keeps the failed draft and lets the user retry cleanly.
      const remounted = mountPage()
      try {
        expect(remounted.getNameInput().props.value).toBe('  Weekly audit  ')
        ;(remounted.getNameInput().props.onBlur as () => void)()
        expect(updateCalls).toHaveLength(3)
        expect(updateCalls[2]!.changes).toEqual({ name: 'Weekly audit' })

        updateCalls[2]!.control.resolve(makeRoutine({ name: 'Weekly audit', updatedAt: 3000 }))
        await flushMicrotasks()

        expect(remounted.getNameInput().props.value).toBe('Weekly audit')
        expect(routinesMod.useRoutinesStore.getState().editingDrafts[base.id]).toBeUndefined()
        expect(remounted.getErrorMessages()).toEqual([])

        // 4. Escape discards a failed name draft without issuing another RPC.
        ;(remounted.getNameInput().props.onChange as (e: { target: { value: string } }) => void)({
          target: { value: 'Bad draft' },
        })
        ;(remounted.getNameInput().props.onBlur as () => void)()
        expect(updateCalls).toHaveLength(4)
        updateCalls[3]!.control.reject(new Error('Validation error'))
        await flushMicrotasks()
        expect(remounted.getNameInput().props.value).toBe('Bad draft')
        expect(remounted.getErrorMessages()).toEqual(['Validation error'])

        const preventDefault = vi.fn()
        const blur = vi.fn(() => {
          ;(remounted.getNameInput().props.onBlur as () => void)()
        })
        ;(
          remounted.getNameInput().props.onKeyDown as (e: {
            key: string
            nativeEvent: { isComposing: boolean }
            preventDefault: () => void
            currentTarget: { blur: () => void }
          }) => void
        )({
          key: 'Escape',
          nativeEvent: { isComposing: false },
          preventDefault,
          currentTarget: { blur },
        })
        await flushMicrotasks()

        expect(preventDefault).toHaveBeenCalledOnce()
        expect(blur).toHaveBeenCalledOnce()
        expect(updateCalls).toHaveLength(4)
        expect(remounted.getNameInput().props.value).toBe('Weekly audit')
        expect(routinesMod.useRoutinesStore.getState().editingDrafts[base.id]).toBeUndefined()
        expect(remounted.getErrorMessages()).toEqual([])
      } finally {
        remounted.unmount()
      }
    })

    it('savePrompt deduplicates blur + button click, preserves draft and Save button on failure, and clears on retry success', async () => {
      const { base, routinesMod, updateCalls, mountPage } = await setupBotRoutineTest()
      const view = mountPage()

      try {
        expect(view.getPromptSaveButtons()).toHaveLength(0)

        const draftPrompt = 'Check open PRs\nReport regressions with links'
        ;(view.getPromptTextarea().props.onChange as (e: { target: { value: string } }) => void)({
          target: { value: draftPrompt },
        })
        expect(view.getPromptTextarea().props.value).toBe(draftPrompt)
        expect(view.getPromptSaveButtons()).toHaveLength(1)

        // Clicking Save blurs the textarea then invokes onClick; only one RPC should be sent.
        ;(view.getPromptTextarea().props.onBlur as () => void)()
        ;(view.getPromptSaveButtons()[0]!.props.onClick as () => void)()
        expect(updateCalls).toHaveLength(1)
        expect(updateCalls[0]!.changes).toEqual({ prompt: draftPrompt })

        // Save fails: prompt draft stays intact, Save button remains available, error notice appears.
        updateCalls[0]!.control.reject(new Error('Connection lost'))
        await flushMicrotasks()

        expect(view.getPromptTextarea().props.value).toBe(draftPrompt)
        expect(view.getPromptSaveButtons()).toHaveLength(1)
        expect(routinesMod.useRoutinesStore.getState().editingDrafts[base.id]).toEqual({
          prompt: draftPrompt,
        })
        expect(view.getErrorMessages()).toEqual(['Connection lost'])

        // Clicking Save retries and clears the draft and Save button once it succeeds.
        ;(view.getPromptSaveButtons()[0]!.props.onClick as () => void)()
        expect(updateCalls).toHaveLength(2)
        expect(updateCalls[1]!.changes).toEqual({ prompt: draftPrompt })

        updateCalls[1]!.control.resolve(makeRoutine({ prompt: draftPrompt, updatedAt: 2000 }))
        await flushMicrotasks()

        expect(view.getPromptTextarea().props.value).toBe(draftPrompt)
        expect(view.getPromptSaveButtons()).toHaveLength(0)
        expect(routinesMod.useRoutinesStore.getState().editingDrafts[base.id]).toBeUndefined()
        expect(view.getErrorMessages()).toEqual([])
      } finally {
        view.unmount()
      }
    })

    it('guards against clearing newer name or prompt edits typed while an earlier save is in flight', async () => {
      const { base, routinesMod, updateCalls, mountPage } = await setupBotRoutineTest({
        name: 'Alpha',
        prompt: 'Prompt A',
      })
      const view = mountPage()

      try {
        // 1. Concurrent name edit while RPC #1 is in flight -> late resolve of Beta must not wipe Gamma.
        ;(view.getNameInput().props.onChange as (e: { target: { value: string } }) => void)({
          target: { value: 'Beta' },
        })
        ;(view.getNameInput().props.onBlur as () => void)()
        expect(updateCalls).toHaveLength(1)
        expect(updateCalls[0]!.changes).toEqual({ name: 'Beta' })

        ;(view.getNameInput().props.onChange as (e: { target: { value: string } }) => void)({
          target: { value: 'Gamma' },
        })
        updateCalls[0]!.control.resolve(
          makeRoutine({ name: 'Beta', prompt: 'Prompt A', updatedAt: 2000 }),
        )
        await flushMicrotasks()

        expect(view.getNameInput().props.value).toBe('Gamma')
        expect(routinesMod.useRoutinesStore.getState().byId[base.id]?.name).toBe('Beta')
        expect(routinesMod.useRoutinesStore.getState().editingDrafts[base.id]).toEqual({
          name: 'Gamma',
        })
        expect(view.getErrorMessages()).toEqual([])

        // 2. Concurrent name edit while RPC #2 rejects -> late failure must not wipe Delta or show stale error.
        ;(view.getNameInput().props.onBlur as () => void)()
        expect(updateCalls).toHaveLength(2)
        expect(updateCalls[1]!.changes).toEqual({ name: 'Gamma' })

        ;(view.getNameInput().props.onChange as (e: { target: { value: string } }) => void)({
          target: { value: 'Delta' },
        })
        updateCalls[1]!.control.reject(new Error('Stale name failure'))
        await flushMicrotasks()

        expect(view.getNameInput().props.value).toBe('Delta')
        expect(routinesMod.useRoutinesStore.getState().editingDrafts[base.id]).toEqual({
          name: 'Delta',
        })
        expect(view.getErrorMessages()).toEqual([])

        // Committing Delta persists and clears name draft.
        ;(view.getNameInput().props.onBlur as () => void)()
        expect(updateCalls).toHaveLength(3)
        expect(updateCalls[2]!.changes).toEqual({ name: 'Delta' })
        updateCalls[2]!.control.resolve(
          makeRoutine({ name: 'Delta', prompt: 'Prompt A', updatedAt: 3000 }),
        )
        await flushMicrotasks()

        expect(view.getNameInput().props.value).toBe('Delta')
        expect(routinesMod.useRoutinesStore.getState().editingDrafts[base.id]).toBeUndefined()

        // 3. Concurrent prompt edit while RPC #4 resolves and RPC #5 rejects -> newer prompt stays intact.
        ;(view.getPromptTextarea().props.onChange as (e: { target: { value: string } }) => void)({
          target: { value: 'Prompt B' },
        })
        ;(view.getPromptTextarea().props.onBlur as () => void)()
        expect(updateCalls).toHaveLength(4)
        expect(updateCalls[3]!.changes).toEqual({ prompt: 'Prompt B' })

        ;(view.getPromptTextarea().props.onChange as (e: { target: { value: string } }) => void)({
          target: { value: 'Prompt C' },
        })
        updateCalls[3]!.control.resolve(
          makeRoutine({ name: 'Delta', prompt: 'Prompt B', updatedAt: 4000 }),
        )
        await flushMicrotasks()

        expect(view.getPromptTextarea().props.value).toBe('Prompt C')
        expect(view.getPromptSaveButtons()).toHaveLength(1)
        expect(routinesMod.useRoutinesStore.getState().editingDrafts[base.id]).toEqual({
          prompt: 'Prompt C',
        })

        ;(view.getPromptTextarea().props.onBlur as () => void)()
        expect(updateCalls).toHaveLength(5)
        expect(updateCalls[4]!.changes).toEqual({ prompt: 'Prompt C' })

        ;(view.getPromptTextarea().props.onChange as (e: { target: { value: string } }) => void)({
          target: { value: 'Prompt D' },
        })
        updateCalls[4]!.control.reject(new Error('Stale prompt failure'))
        await flushMicrotasks()

        expect(view.getPromptTextarea().props.value).toBe('Prompt D')
        expect(view.getPromptSaveButtons()).toHaveLength(1)
        expect(view.getErrorMessages()).toEqual([])
        expect(routinesMod.useRoutinesStore.getState().editingDrafts[base.id]).toEqual({
          prompt: 'Prompt D',
        })

        ;(view.getPromptSaveButtons()[0]!.props.onClick as () => void)()
        expect(updateCalls).toHaveLength(6)
        expect(updateCalls[5]!.changes).toEqual({ prompt: 'Prompt D' })
        updateCalls[5]!.control.resolve(
          makeRoutine({ name: 'Delta', prompt: 'Prompt D', updatedAt: 5000 }),
        )
        await flushMicrotasks()

        expect(view.getPromptTextarea().props.value).toBe('Prompt D')
        expect(view.getPromptSaveButtons()).toHaveLength(0)
        expect(routinesMod.useRoutinesStore.getState().editingDrafts[base.id]).toBeUndefined()
        expect(view.getErrorMessages()).toEqual([])
      } finally {
        view.unmount()
      }
    })
  })

  describe('remote reply file links and file index recovery (#5602)', () => {
    const REMOTE_HOST = '0123456789abcdef0123456789abcdef'

    it('resolves remote host platform from useHostsStore for parseFileRef, previewImagePath, and agentFileRef', async () => {
      const hostsMod = await import('./hosts')
      const refsMod = await import('@renderer/features/files/file-refs')

      hostsMod.useHostsStore.setState({
        status: {
          self: {
            name: 'MacA',
            systemName: 'MacA',
            platform: 'linux',
            version: '0.1.79',
            model: 'Mac',
          },
          hosts: [
            {
              id: REMOTE_HOST,
              publicKey: 'pk',
              name: 'MacB',
              platform: 'darwin',
              version: '0.1.79',
              addresses: [],
              deviceName: 'MacA',
              addedAt: 1,
              lastOnlineAt: 1,
              removed: false,
              connection: { state: 'online', peer: true, terminal: true },
            },
          ],
          plainTextKey: false,
          keyFailed: false,
        },
        kept: [],
      })

      const remoteRoot = `kettu-host:${REMOTE_HOST}:/var/folders/ab/work`
      expect(
        refsMod.parseFileRef(
          '/private/var/folders/ab/work/batch2_skc_review.html',
          remoteRoot,
          true,
        ),
      ).toEqual({
        path: 'batch2_skc_review.html',
        line: null,
        absolute: true,
        explicitRelative: false,
        trailingSlash: false,
      })

      expect(
        refsMod.parseFileRef(
          '/Users/Dev/Project/batch2_skc_review.html',
          `kettu-host:${REMOTE_HOST}:/Users/dev/project`,
          true,
        ),
      ).toEqual({
        path: 'batch2_skc_review.html',
        line: null,
        absolute: true,
        explicitRelative: false,
        trailingSlash: false,
      })

      expect(
        refsMod.previewImagePath('/private/tmp/work/img/qa-1.jpg', {
          projectPath: `kettu-host:${REMOTE_HOST}:/tmp/work`,
          path: 'docs/report.md',
        }),
      ).toBe('img/qa-1.jpg')

      expect(
        refsMod.agentFileRef('/private/var/folders/agent/plan.md', '/var/folders/agent', 'darwin'),
      ).toEqual({
        path: '/var/folders/agent/plan.md',
        line: null,
      })
    })

    it('recovers from transient remote files.list errors without retry loops and defers cooldown misses', async () => {
      const filesMod = await import('./files')
      const remoteProject = `kettu-host:${REMOTE_HOST}:/Users/dev/work`
      let listCalls = 0
      let mode: 'offline' | 'initial' | 'with-html' = 'offline'

      hostMock.mockImplementation((method: string, params?: { projectPath?: string }) => {
        if (method === 'files.list' && params?.projectPath === remoteProject) {
          listCalls++
          if (mode === 'offline') return Promise.reject(new Error('Host offline'))
          if (mode === 'initial') {
            return Promise.resolve({
              paths: ['README.md'],
              folders: [],
              ignored: [],
              ignoredFolders: [],
              truncated: false,
            })
          }
          return Promise.resolve({
            paths: ['README.md', 'batch2_skc_review.html'],
            folders: [],
            ignored: [],
            ignoredFolders: [],
            truncated: false,
          })
        }
        return Promise.resolve(undefined)
      })

      // 1. Initial mount while remote host is offline stores an error snapshot.
      const stop = filesMod.keepFilesFresh(remoteProject)
      await flushMicrotasks()
      expect(listCalls).toBe(1)
      const firstErrSnapshot = filesMod.useFilesStore.getState().byProject[remoteProject]
      expect(firstErrSnapshot?.error).toBe('Host offline')

      // Repeated identical errors reuse the same snapshot and ensureLinkChecked retries at most once.
      vi.advanceTimersByTime(2_000)
      filesMod.ensureLinkChecked(remoteProject, 'batch2_skc_review.html')
      await flushMicrotasks()
      expect(listCalls).toBe(2)
      expect(filesMod.useFilesStore.getState().byProject[remoteProject]).toBe(firstErrSnapshot)

      vi.advanceTimersByTime(2_000)
      filesMod.ensureLinkChecked(remoteProject, 'other.html')
      await flushMicrotasks()
      expect(listCalls).toBe(2)

      // 2. Once the remote host comes back, keepFilesFresh / ensureFreshFiles recover automatically.
      mode = 'initial'
      filesMod.ensureFreshFiles(remoteProject)
      await flushMicrotasks()
      expect(listCalls).toBe(3)
      expect(filesMod.useFilesStore.getState().byProject[remoteProject]?.error).toBeNull()
      expect(
        filesMod.useFilesStore.getState().byProject[remoteProject]?.known.has('README.md'),
      ).toBe(true)

      // 3. A newly generated link arriving during the 1.5s cooldown is deferred instead of dropped.
      vi.advanceTimersByTime(2_000)
      filesMod.ensureLinkChecked(remoteProject, 'missing-first.html')
      await flushMicrotasks()
      expect(listCalls).toBe(4)

      mode = 'with-html'
      vi.advanceTimersByTime(300)
      filesMod.ensureLinkChecked(remoteProject, 'batch2_skc_review.html')
      await flushMicrotasks()
      expect(listCalls).toBe(4)

      vi.advanceTimersByTime(1_300)
      await flushMicrotasks()
      expect(listCalls).toBe(5)
      expect(
        filesMod.useFilesStore
          .getState()
          .byProject[remoteProject]?.known.has('batch2_skc_review.html'),
      ).toBe(true)

      stop()
    })

    it('marks non-active cached remote projects stale on rewatchFiles so revisiting reloads newly created files', async () => {
      const filesMod = await import('./files')
      const remoteProject = `kettu-host:${REMOTE_HOST}:/Users/dev/project-b`
      let listCalls = 0
      let includeGenerated = false

      hostMock.mockImplementation((method: string, params?: { projectPath?: string }) => {
        if (method === 'files.list' && params?.projectPath === remoteProject) {
          listCalls++
          return Promise.resolve({
            paths: includeGenerated ? ['README.md', 'batch2_skc_review.html'] : ['README.md'],
            folders: [],
            ignored: [],
            ignoredFolders: [],
            truncated: false,
          })
        }
        return Promise.resolve(undefined)
      })

      // Load and leave the remote session (no longer in activeSessions).
      const stopFirst = filesMod.keepFilesFresh(remoteProject)
      await flushMicrotasks()
      expect(listCalls).toBe(1)
      stopFirst()

      // Remote host reconnects / resyncs while this project is not mounted.
      includeGenerated = true
      filesMod.rewatchFiles(REMOTE_HOST)
      await flushMicrotasks()
      expect(listCalls).toBe(1)

      // Revisiting the session must detect the stale marker and refresh immediately.
      const stopSecond = filesMod.keepFilesFresh(remoteProject)
      await flushMicrotasks()
      expect(listCalls).toBe(2)
      expect(
        filesMod.useFilesStore
          .getState()
          .byProject[remoteProject]?.known.has('batch2_skc_review.html'),
      ).toBe(true)
      stopSecond()
    })

    it('verifies unindexed ordinary relative links via files.stat, rejects missing paths, and rechecks after disk changes (#6769)', async () => {
      const filesMod = await import('./files')
      const refsMod = await import('@renderer/features/files/file-refs')
      const winProject = 'C:\\Users\\dev\\project'
      let listCalls = 0
      let statCalls = 0
      const diskFiles = new Set<string>(['docs/报告.md', 'docs/报告.docx', 'docs/报告.pdf'])
      const deferredStat: {
        resolve: ((value: { kind: 'file'; path: string } | null) => void) | null
      } = { resolve: null }

      hostMock.mockImplementation(
        (method: string, params?: { projectPath?: string; path?: string }) => {
          if (method === 'files.list' && params?.projectPath === winProject) {
            listCalls++
            // Simulate stale/incomplete index that omits freshly generated files.
            return Promise.resolve({
              paths: ['README.md'],
              folders: [],
              ignored: [],
              ignoredFolders: [],
              truncated: false,
            })
          }
          if (method === 'files.stat' && params?.projectPath === winProject) {
            statCalls++
            const target = params.path ?? ''
            if (target === 'docs/race.md') {
              return new Promise((resolve) => {
                deferredStat.resolve = resolve
              })
            }
            if (diskFiles.has(target)) return Promise.resolve({ kind: 'file', path: target })
            return Promise.resolve(null)
          }
          return Promise.resolve(undefined)
        },
      )

      const stop = filesMod.keepFilesFresh(winProject)
      await flushMicrotasks()
      expect(listCalls).toBe(1)

      // 1. Existing unindexed ordinary relative link resolves immediately via files.stat.
      const reportRef = refsMod.parseFileRef('docs/报告.md', winProject, true, 'win32')!
      expect(
        refsMod.classifyProjectRef(
          reportRef,
          filesMod.useFilesStore.getState().byProject[winProject],
          filesMod.useFilesStore.getState().folderReads[winProject],
          true,
          'win32',
          filesMod.useFilesStore.getState().linkChecks[winProject],
        ),
      ).toBeNull()

      filesMod.ensureLinkChecked(winProject, 'docs/报告.md', 'win32')
      await flushMicrotasks()
      expect(statCalls).toBe(1)
      expect(
        refsMod.classifyProjectRef(
          reportRef,
          filesMod.useFilesStore.getState().byProject[winProject],
          filesMod.useFilesStore.getState().folderReads[winProject],
          true,
          'win32',
          filesMod.useFilesStore.getState().linkChecks[winProject],
        ),
      ).toBe('file')

      // 2. Missing file records `missing`, stays non-clickable, and avoids redundant files.list scans.
      const listCallsBeforeMissing = listCalls
      filesMod.ensureLinkChecked(winProject, 'docs/不存在.md', 'win32')
      await flushMicrotasks()
      expect(filesMod.useFilesStore.getState().linkChecks[winProject]?.['docs/不存在.md']).toEqual({
        status: 'missing',
      })
      expect(listCalls).toBe(listCallsBeforeMissing)

      // 3. Stale in-flight probe superseded by filesChanged/refreshFiles is ignored cleanly.
      filesMod.ensureLinkChecked(winProject, 'docs/race.md', 'win32')
      expect(filesMod.useFilesStore.getState().linkChecks[winProject]?.['docs/race.md']).toEqual({
        status: 'checking',
      })
      diskFiles.add('docs/不存在.md')
      filesMod.refreshFiles(winProject)
      await flushMicrotasks()
      deferredStat.resolve?.(null)
      await flushMicrotasks()
      expect(
        filesMod.useFilesStore.getState().linkChecks[winProject]?.['docs/race.md'],
      ).toBeUndefined()
      // Missing entry was cleared on refresh so newly created file can now be verified.
      expect(
        filesMod.useFilesStore.getState().linkChecks[winProject]?.['docs/不存在.md'],
      ).toBeUndefined()
      filesMod.ensureLinkChecked(winProject, 'docs/不存在.md', 'win32')
      await flushMicrotasks()
      expect(filesMod.useFilesStore.getState().linkChecks[winProject]?.['docs/不存在.md']).toEqual({
        status: 'exists',
        kind: 'file',
        path: 'docs/不存在.md',
      })

      // 4. When a verified unindexed file is later deleted on disk, refreshFiles re-verifies and
      // downgrades it to missing.
      diskFiles.delete('docs/报告.md')
      filesMod.refreshFiles(winProject)
      await flushMicrotasks()
      expect(filesMod.useFilesStore.getState().linkChecks[winProject]?.['docs/报告.md']).toEqual({
        status: 'missing',
      })

      stop()
    })

    it('falls back to files.listFolder when an older remote host does not support files.stat (#6769)', async () => {
      const filesMod = await import('./files')
      const remoteProject = `kettu-host:${REMOTE_HOST}:C:\\Users\\dev\\legacy-project`
      let statCalls = 0
      let listFolderCalls = 0

      hostMock.mockImplementation(
        (method: string, params?: { projectPath?: string; path?: string }) => {
          if (method === 'files.list' && params?.projectPath === remoteProject) {
            return Promise.resolve({
              paths: ['README.md'],
              folders: [],
              ignored: [],
              ignoredFolders: [],
              truncated: false,
            })
          }
          if (method === 'files.stat' && params?.projectPath === remoteProject) {
            statCalls++
            return Promise.reject(
              Object.assign(new Error('Unknown method "files.stat"'), { code: 'unknown_method' }),
            )
          }
          if (
            method === 'files.listFolder' &&
            params?.projectPath === remoteProject &&
            params.path === 'docs'
          ) {
            listFolderCalls++
            return Promise.resolve({
              files: ['docs/报告.md'],
              folders: [],
              truncated: false,
            })
          }
          return Promise.resolve(undefined)
        },
      )

      const stop = filesMod.keepFilesFresh(remoteProject)
      await flushMicrotasks()

      filesMod.ensureLinkChecked(remoteProject, 'docs/报告.md', 'win32')
      await flushMicrotasks()
      await flushMicrotasks()
      expect(statCalls).toBe(1)
      expect(listFolderCalls).toBe(1)
      expect(filesMod.useFilesStore.getState().linkChecks[remoteProject]?.['docs/报告.md']).toEqual(
        {
          status: 'exists',
          kind: 'file',
          path: 'docs/报告.md',
        },
      )

      // Subsequent checks on the same legacy host skip files.stat and verify via files.listFolder.
      filesMod.ensureLinkChecked(remoteProject, 'docs/不存在.md', 'win32')
      await flushMicrotasks()
      await flushMicrotasks()
      expect(statCalls).toBe(1)
      expect(listFolderCalls).toBe(2)
      expect(
        filesMod.useFilesStore.getState().linkChecks[remoteProject]?.['docs/不存在.md'],
      ).toEqual({
        status: 'missing',
      })

      stop()
    })

    it('sessionWorkspaceRoots includes session folders and multi-repo worktree roots without leaking main checkout', async () => {
      const { sessionWorkspaceRoots } = await import('@renderer/features/files/multi-root')
      const remotePrimary = `kettu-host:${REMOTE_HOST}:/Users/dev/a`
      const remoteSecondary = `kettu-host:${REMOTE_HOST}:/Users/dev/b`
      expect(
        sessionWorkspaceRoots(
          remotePrimary,
          { folders: [remotePrimary, remoteSecondary], worktree: undefined },
          [],
        ),
      ).toEqual([remotePrimary, remoteSecondary])

      const wtRoot = `kettu-host:${REMOTE_HOST}:/Users/dev/.kettu/worktrees/w1`
      const wtRepoA = `${wtRoot}/repo-a`
      const wtRepoB = `${wtRoot}/repo-b`
      expect(
        sessionWorkspaceRoots(
          wtRepoA,
          {
            folders: [remotePrimary, remoteSecondary],
            worktree: {
              path: wtRoot,
              cwd: wtRepoA,
              branch: 'feat',
              base: 'dev',
              baseOid: 'abc123',
              state: 'ready',
              repositories: [
                { repo: remotePrimary, path: wtRepoA, base: 'dev', baseOid: 'abc123' },
                { repo: remoteSecondary, path: wtRepoB, base: 'dev', baseOid: 'def456' },
              ],
            },
          },
          [],
        ),
      ).toEqual([wtRepoA, wtRoot, wtRepoB])
    })
  })

  describe('batch file paste pre-validation and atomic move (#7267)', () => {
    it('rejects self-contained copy paste before calling host and succeeds on valid targets', async () => {
      const filesMod = await import('./files')
      const opsMod = await import('@renderer/features/files/operations')
      const projectPath = '/proj-batch-copy'
      filesMod.useFilesStore.setState({ clipboard: null })
      hostMock.mockImplementation((method: string) => {
        if (method === 'files.copy') return Promise.resolve(['dest/left', 'dest/z'])
        if (method === 'files.list') {
          return Promise.resolve({ paths: [], folders: [], truncated: false })
        }
        throw new Error(`unexpected method ${method}`)
      })

      opsMod.putOnClipboard(projectPath, ['left', 'z'], false)
      expect(await opsMod.pasteInto(projectPath, 'z/inside')).toEqual([])
      expect(hostMock).not.toHaveBeenCalled()
      expect(toastMock).toHaveBeenCalledTimes(1)

      // Retrying the same invalid paste still sends zero host calls.
      expect(await opsMod.pasteInto(projectPath, 'z/inside')).toEqual([])
      expect(hostMock).not.toHaveBeenCalled()
      expect(toastMock).toHaveBeenCalledTimes(2)

      // Pasting into a valid folder calls files.copy once and returns both copies.
      expect(await opsMod.pasteInto(projectPath, 'dest')).toEqual(['dest/left', 'dest/z'])
      expect(hostMock).toHaveBeenCalledWith('files.copy', {
        projectPath,
        paths: ['left', 'z'],
        folder: 'dest',
      })
      filesMod.useFilesStore.setState({ clipboard: null })
    })

    it('rejects invalid cut paste atomically, preserves clipboard on failure, and supports legacy rename fallback', async () => {
      const filesMod = await import('./files')
      const opsMod = await import('@renderer/features/files/operations')
      const projectPath = '/proj-batch-move'
      filesMod.useFilesStore.setState({ clipboard: null })

      // 1. Client pre-validation blocks self-contained cut paste with zero RPCs and keeps clipboard.
      opsMod.putOnClipboard(projectPath, ['left', 'z'], true)
      expect(await opsMod.pasteInto(projectPath, 'z/inside')).toEqual([])
      expect(hostMock).not.toHaveBeenCalled()
      expect(toastMock).toHaveBeenCalledTimes(1)
      expect(filesMod.useFilesStore.getState().clipboard).toMatchObject({
        projectPath,
        paths: ['left', 'z'],
        cut: true,
      })

      // 2. Host-side rejection (e.g. symlink alias pointing inside z) also preserves cut clipboard.
      hostMock.mockImplementation((method: string) => {
        if (method === 'files.move') {
          return Promise.reject(
            Object.assign(new Error('z cannot move into itself'), { code: 'invalid_params' }),
          )
        }
        if (method === 'files.list') {
          return Promise.resolve({ paths: [], folders: [], truncated: false })
        }
        throw new Error(`unexpected method ${method}`)
      })
      expect(await opsMod.pasteInto(projectPath, 'alias/inside')).toEqual([])
      expect(hostMock).toHaveBeenCalledWith('files.move', {
        projectPath,
        paths: ['left', 'z'],
        folder: 'alias/inside',
      })
      expect(toastMock).toHaveBeenCalledTimes(2)
      expect(filesMod.useFilesStore.getState().clipboard).toMatchObject({
        projectPath,
        paths: ['left', 'z'],
        cut: true,
      })

      // 3. Valid paste invokes atomic files.move and clears the cut clipboard on completion.
      hostMock.mockClear()
      hostMock.mockImplementation((method: string) => {
        if (method === 'files.move') return Promise.resolve(['dest/left', 'dest/z'])
        if (method === 'files.list') {
          return Promise.resolve({ paths: [], folders: [], truncated: false })
        }
        throw new Error(`unexpected method ${method}`)
      })
      expect(await opsMod.pasteInto(projectPath, 'dest')).toEqual(['dest/left', 'dest/z'])
      expect(hostMock).toHaveBeenCalledWith('files.move', {
        projectPath,
        paths: ['left', 'z'],
        folder: 'dest',
      })
      expect(filesMod.useFilesStore.getState().clipboard).toBeNull()

      // 4. Legacy remote host without files.move blocks colliding basenames before any files.rename.
      hostMock.mockClear()
      hostMock.mockImplementation((method: string) => {
        if (method === 'files.move') {
          return Promise.reject(
            Object.assign(new Error('Unknown method "files.move"'), { code: 'unknown_method' }),
          )
        }
        if (method === 'files.rename') return Promise.resolve(undefined)
        if (method === 'files.list') {
          return Promise.resolve({ paths: [], folders: [], truncated: false })
        }
        throw new Error(`unexpected method ${method}`)
      })
      opsMod.putOnClipboard(projectPath, ['dir1/dup.txt', 'dir2/dup.txt'], true)
      expect(await opsMod.pasteInto(projectPath, 'dest')).toEqual([])
      expect(hostMock).toHaveBeenCalledWith('files.move', {
        projectPath,
        paths: ['dir1/dup.txt', 'dir2/dup.txt'],
        folder: 'dest',
      })
      expect(hostMock).not.toHaveBeenCalledWith('files.rename', expect.anything())
      expect(toastMock).toHaveBeenCalledTimes(3)
      expect(filesMod.useFilesStore.getState().clipboard).toMatchObject({
        paths: ['dir1/dup.txt', 'dir2/dup.txt'],
        cut: true,
      })

      // Non-colliding move against a legacy host falls back cleanly to per-entry files.rename.
      hostMock.mockClear()
      opsMod.putOnClipboard(projectPath, ['left', 'z'], true)
      expect(await opsMod.pasteInto(projectPath, 'dest')).toEqual(['dest/left', 'dest/z'])
      expect(hostMock).toHaveBeenCalledWith('files.rename', {
        projectPath,
        from: 'left',
        to: 'dest/left',
      })
      expect(hostMock).toHaveBeenCalledWith('files.rename', {
        projectPath,
        from: 'z',
        to: 'dest/z',
      })
      expect(filesMod.useFilesStore.getState().clipboard).toBeNull()
    })

    it('uses the target host platform for legacy batch move case-collision checks (#8122)', async () => {
      const filesMod = await import('./files')
      const hostsMod = await import('./hosts')
      const webHostMod = await import('./web-host')
      const opsMod = await import('@renderer/features/files/operations')

      const MAC_HOST = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      const WIN_HOST = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
      const LINUX_HOST = 'cccccccccccccccccccccccccccccccc'
      const UNKNOWN_WIN_HOST = 'dddddddddddddddddddddddddddddddd'
      const WEB_HOST = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'

      const prevHosts = hostsMod.useHostsStore.getState()
      const prevWebHost = webHostMod.useWebHostStore.getState()

      hostMock.mockImplementation((method: string) => {
        if (method === 'files.move') {
          return Promise.reject(
            Object.assign(new Error('Unknown method "files.move"'), { code: 'unknown_method' }),
          )
        }
        if (method === 'files.rename') return Promise.resolve(undefined)
        if (method === 'files.list') {
          return Promise.resolve({ paths: [], folders: [], truncated: false })
        }
        throw new Error(`unexpected method ${method}`)
      })

      const makeRemoteHost = (
        id: string,
        name: string,
        platform: 'darwin' | 'win32' | 'linux',
      ) => ({
        id,
        publicKey: `pk-${id}`,
        name,
        platform,
        version: '0.1.70',
        addresses: [],
        deviceName: 'Local',
        addedAt: 1,
        lastOnlineAt: 1,
        removed: false,
        connection: { state: 'online' as const, peer: true as const, terminal: true as const },
      })

      try {
        hostsMod.useHostsStore.setState({
          status: {
            self: {
              name: 'Local',
              systemName: 'Local',
              platform: 'darwin',
              version: '0.1.87',
              model: 'Mac',
            },
            hosts: [
              makeRemoteHost(MAC_HOST, 'MacRemote', 'darwin'),
              makeRemoteHost(WIN_HOST, 'WinRemote', 'win32'),
              makeRemoteHost(LINUX_HOST, 'LinuxRemote', 'linux'),
            ],
            plainTextKey: false,
            keyFailed: false,
          },
          kept: [],
        })
        filesMod.useFilesStore.setState({ clipboard: null })

        // 1. Legacy macOS paired host blocks case-colliding names before any files.rename and keeps cut clipboard.
        const macProject = `kettu-host:${MAC_HOST}:/Users/dev/proj`
        hostMock.mockClear()
        toastMock.mockClear()
        opsMod.putOnClipboard(macProject, ['a/readme.txt', 'b/README.TXT'], true)
        expect(await opsMod.pasteInto(macProject, 'dest')).toEqual([])
        expect(hostMock).toHaveBeenCalledWith('files.move', {
          projectPath: macProject,
          paths: ['a/readme.txt', 'b/README.TXT'],
          folder: 'dest',
        })
        expect(hostMock).not.toHaveBeenCalledWith('files.rename', expect.anything())
        expect(toastMock).toHaveBeenCalledTimes(1)
        expect(filesMod.useFilesStore.getState().clipboard).toMatchObject({
          projectPath: macProject,
          paths: ['a/readme.txt', 'b/README.TXT'],
          cut: true,
        })

        // Direct drag-and-drop moveEntries also blocks case-colliding names on legacy macOS host.
        hostMock.mockClear()
        expect(
          await opsMod.moveEntries(macProject, ['a/readme.txt', 'b/README.TXT'], 'dest'),
        ).toEqual([])
        expect(hostMock).not.toHaveBeenCalledWith('files.rename', expect.anything())

        // 2. Legacy Windows paired host blocks case-colliding names and restores cut clipboard.
        const winProject = `kettu-host:${WIN_HOST}:C:\\Users\\dev\\proj`
        hostMock.mockClear()
        toastMock.mockClear()
        opsMod.putOnClipboard(winProject, ['a/readme.txt', 'b/README.TXT'], true)
        expect(await opsMod.pasteInto(winProject, 'dest')).toEqual([])
        expect(hostMock).not.toHaveBeenCalledWith('files.rename', expect.anything())
        expect(toastMock).toHaveBeenCalledTimes(1)
        expect(filesMod.useFilesStore.getState().clipboard).toMatchObject({
          projectPath: winProject,
          paths: ['a/readme.txt', 'b/README.TXT'],
          cut: true,
        })

        // 3. Unknown paired Windows host still infers win32 from its Windows drive path.
        const unknownWinProject = `kettu-host:${UNKNOWN_WIN_HOST}:C:\\Users\\dev\\proj`
        hostMock.mockClear()
        opsMod.putOnClipboard(unknownWinProject, ['a/readme.txt', 'b/README.TXT'], true)
        expect(await opsMod.pasteInto(unknownWinProject, 'dest')).toEqual([])
        expect(hostMock).not.toHaveBeenCalledWith('files.rename', expect.anything())
        expect(filesMod.useFilesStore.getState().clipboard).toMatchObject({
          projectPath: unknownWinProject,
          paths: ['a/readme.txt', 'b/README.TXT'],
          cut: true,
        })

        // 4. Legacy Linux paired host allows distinct-cased names even when the local desktop is darwin.
        const linuxProject = `kettu-host:${LINUX_HOST}:/home/dev/proj`
        hostMock.mockClear()
        opsMod.putOnClipboard(linuxProject, ['a/readme.txt', 'b/README.TXT'], true)
        expect(await opsMod.pasteInto(linuxProject, 'dest')).toEqual([
          'dest/readme.txt',
          'dest/README.TXT',
        ])
        expect(hostMock).toHaveBeenCalledWith('files.rename', {
          projectPath: linuxProject,
          from: 'a/readme.txt',
          to: 'dest/readme.txt',
        })
        expect(hostMock).toHaveBeenCalledWith('files.rename', {
          projectPath: linuxProject,
          from: 'b/README.TXT',
          to: 'dest/README.TXT',
        })
        expect(filesMod.useFilesStore.getState().clipboard).toBeNull()

        // 5. Explicit web host id resolves platform from useWebHostStore for both pasteInto and moveEntries.
        const webProject = '/proj-web'
        webHostMod.useWebHostStore.setState({
          host: {
            id: WEB_HOST,
            name: 'WebWin',
            platform: 'win32',
            version: '0.1.70',
            address: null,
            connection: { state: 'online', relay: 'https://relay.example' },
            lastOnlineAt: 1,
            device: { id: 'dev-1', name: 'Browser' },
          },
        })
        hostMock.mockClear()
        opsMod.putOnClipboard(webProject, ['a/readme.txt', 'b/README.TXT'], true, WEB_HOST)
        expect(await opsMod.pasteInto(webProject, 'dest', WEB_HOST)).toEqual([])
        expect(hostMock).not.toHaveBeenCalledWith('files.rename', expect.anything())
        expect(filesMod.useFilesStore.getState().clipboard).toMatchObject({
          projectPath: webProject,
          paths: ['a/readme.txt', 'b/README.TXT'],
          cut: true,
        })
        expect(
          await opsMod.moveEntries(webProject, ['a/readme.txt', 'b/README.TXT'], 'dest', WEB_HOST),
        ).toEqual([])
        expect(hostMock).not.toHaveBeenCalledWith('files.rename', expect.anything())

        webHostMod.useWebHostStore.setState({
          host: {
            id: WEB_HOST,
            name: 'WebLinux',
            platform: 'linux',
            version: '0.1.70',
            address: null,
            connection: { state: 'online', relay: 'https://relay.example' },
            lastOnlineAt: 1,
            device: { id: 'dev-1', name: 'Browser' },
          },
        })
        hostMock.mockClear()
        expect(await opsMod.pasteInto(webProject, 'dest', WEB_HOST)).toEqual([
          'dest/readme.txt',
          'dest/README.TXT',
        ])
        expect(hostMock).toHaveBeenCalledWith('files.rename', {
          projectPath: webProject,
          from: 'a/readme.txt',
          to: 'dest/readme.txt',
        })
        expect(hostMock).toHaveBeenCalledWith('files.rename', {
          projectPath: webProject,
          from: 'b/README.TXT',
          to: 'dest/README.TXT',
        })
        expect(filesMod.useFilesStore.getState().clipboard).toBeNull()
      } finally {
        filesMod.useFilesStore.setState({ clipboard: null })
        hostsMod.useHostsStore.setState({ status: prevHosts.status, kept: prevHosts.kept })
        webHostMod.useWebHostStore.setState({ host: prevWebHost.host })
      }
    })
  })

  describe('archived session summary hydration outcomes (#6485)', () => {
    function makeHydratedSummary(
      id: string,
      overrides: Partial<SessionSummary> = {},
    ): SessionSummary {
      return {
        id,
        agentId: 'claude-code',
        projectPath: '/proj-a',
        scratch: false,
        title: `Session ${id}`,
        status: 'ready',
        attention: 'none',
        permissionCount: 0,
        createdAt: 100,
        updatedAt: 100,
        parentId: null,
        origin: 'user',
        routine: null,
        description: null,
        missing: false,
        branch: null,
        pr: null,
        cache: null,
        model: null,
        pinnedAt: null,
        archivedAt: 200,
        acpSessionId: null,
        ...overrides,
      }
    }

    it('distinguishes RPC failure from confirmed missing sessions, does not poison miss cache, and recovers on retry', async () => {
      const archivedMod = await import('./archived-sessions')
      const sessionsMod = await import('./sessions')

      const parent = makeHydratedSummary('parent-1')
      const child = makeHydratedSummary('child-1', { parentId: 'parent-1' })
      const pendingError = deferred<{
        summary: SessionSummary | null
        related?: SessionSummary[]
      }>()
      let calls = 0

      hostAtMock.mockImplementation((_hostId: string | null, method: string) => {
        if (method === 'sessions.summary') {
          calls++
          if (calls === 1) return pendingError.promise
          return Promise.resolve({ summary: child, related: [parent] })
        }
        return Promise.resolve(undefined)
      })

      // Two concurrent callers share the in-flight RPC: detailed caller sees the error while legacy caller gets null.
      const detailedPromise = archivedMod.hydrateSessionSummaryResult('child-1', null, {
        includeFamily: true,
      })
      const legacyPromise = archivedMod.hydrateSessionSummary('child-1', null, {
        includeFamily: true,
      })
      expect(calls).toBe(1)

      pendingError.reject(new Error('agent host timed out'))
      expect(await detailedPromise).toEqual({
        status: 'error',
        error: 'agent host timed out',
      })
      expect(await legacyPromise).toBeNull()
      expect(sessionsMod.useSessionsStore.getState().byId['child-1']).toBeUndefined()

      // Failed RPC must not populate the negative miss cache; retry immediately hits the host and recovers.
      const recovered = await archivedMod.hydrateSessionSummaryResult('child-1', null, {
        includeFamily: true,
        force: true,
      })
      expect(calls).toBe(2)
      expect(recovered).toEqual({ status: 'found', summary: child })
      expect(sessionsMod.useSessionsStore.getState().byId['child-1']).toEqual(child)
      expect(sessionsMod.useSessionsStore.getState().byId['parent-1']).toEqual(parent)
    })

    it('returns not_found for confirmed missing sessions and caches misses unless forced', async () => {
      const archivedMod = await import('./archived-sessions')
      const sessionsMod = await import('./sessions')

      const restored = makeHydratedSummary('gone-1')
      let calls = 0

      hostAtMock.mockImplementation((_hostId: string | null, method: string) => {
        if (method === 'sessions.summary') {
          calls++
          if (calls === 1) return Promise.resolve({ summary: null })
          return Promise.resolve({ summary: restored })
        }
        return Promise.resolve(undefined)
      })

      expect(
        await archivedMod.hydrateSessionSummaryResult('gone-1', null, { includeFamily: true }),
      ).toEqual({ status: 'not_found' })
      expect(calls).toBe(1)

      // Negative cache serves subsequent non-forced lookups without extra RPCs.
      expect(
        await archivedMod.hydrateSessionSummaryResult('gone-1', null, { includeFamily: true }),
      ).toEqual({ status: 'not_found' })
      expect(calls).toBe(1)

      // Forced retry bypasses the miss cache and hydrates once present.
      expect(
        await archivedMod.hydrateSessionSummaryResult('gone-1', null, {
          includeFamily: true,
          force: true,
        }),
      ).toEqual({ status: 'found', summary: restored })
      expect(calls).toBe(2)
      expect(sessionsMod.useSessionsStore.getState().byId['gone-1']).toEqual(restored)
    })

    it('distinguishes offline remote hosts from legacy online hosts without archived-sessions-lazy', async () => {
      const archivedMod = await import('./archived-sessions')
      const hostsMod = await import('./hosts')
      const sessionsMod = await import('./sessions')

      const remoteSummary = makeHydratedSummary('remote-1', {
        projectPath: 'kettu-host:host-lazy:/proj',
      })
      let calls = 0

      hostAtMock.mockImplementation((_hostId: string | null, method: string) => {
        if (method === 'sessions.summary') {
          calls++
          return Promise.resolve({ summary: remoteSummary })
        }
        return Promise.resolve(undefined)
      })

      hostsMod.useHostsStore.setState({
        status: {
          self: { id: 'self', name: 'Local', platform: 'darwin', version: '0.1.0' },
          hosts: [
            {
              id: 'host-legacy',
              name: 'Legacy Box',
              platform: 'linux',
              connection: { state: 'online', relay: 'self' },
            },
            {
              id: 'host-lazy',
              name: 'Lazy Box',
              platform: 'linux',
              connection: { state: 'offline' },
            },
          ],
        } as never,
      })

      // Legacy online host already sent all sessions in sessions.list -> confirmed not_found without RPC.
      expect(
        await archivedMod.hydrateSessionSummaryResult('missing-legacy', 'host-legacy', {
          includeFamily: true,
        }),
      ).toEqual({ status: 'not_found' })
      expect(calls).toBe(0)

      // Offline host cannot be confirmed missing -> error result so SessionView renders retry fallback.
      const offlineResult = await archivedMod.hydrateSessionSummaryResult('remote-1', 'host-lazy', {
        includeFamily: true,
      })
      expect(offlineResult.status).toBe('error')
      expect(calls).toBe(0)

      // Once the host reconnects with lazy archived support, retry succeeds and hydrates the summary.
      hostsMod.useHostsStore.setState({
        status: {
          self: { id: 'self', name: 'Local', platform: 'darwin', version: '0.1.0' },
          hosts: [
            {
              id: 'host-lazy',
              name: 'Lazy Box',
              platform: 'linux',
              connection: {
                state: 'online',
                relay: 'self',
                features: ['archived-sessions-lazy'],
              },
            },
          ],
        } as never,
      })

      expect(
        await archivedMod.hydrateSessionSummaryResult('remote-1', 'host-lazy', {
          includeFamily: true,
          force: true,
        }),
      ).toEqual({ status: 'found', summary: remoteSummary })
      expect(calls).toBe(1)
      expect(sessionsMod.useSessionsStore.getState().byId['remote-1']).toEqual(remoteSummary)
    })
  })

  describe('Activity view classification for waiting_background Swarm coordinators (#6671)', () => {
    function makeActivitySummary(
      id: string,
      overrides: Partial<SessionSummary> = {},
    ): SessionSummary {
      return {
        id,
        title: id,
        projectPath: '/workspace/app',
        projectOwner: '/workspace/app',
        scratch: false,
        agentId: 'antigravity',
        status: 'ready',
        phase: null,
        error: null,
        attention: 'none',
        permissionCount: 0,
        origin: 'user',
        parentId: null,
        createdAt: 1_000,
        updatedAt: 2_000,
        archivedAt: null,
        stillRunning: null,
        lastTurn: null,
        ...overrides,
      } as SessionSummary
    }

    it('keeps a viewed waiting_background coordinator visible in the background bucket with or without a running worker (#6671)', async () => {
      const sessionsMod = await import('./sessions')
      const activityMod = await import('../features/sidebar/activity-sessions')

      const project: Project = {
        path: '/workspace/app',
        name: 'app',
        folders: ['/workspace/app'],
        missing: false,
        lastOpenedAt: 100,
      }

      // Case 1: coordinator is in waiting_background (viewed, attention='none', no lastTurn yet)
      // while a Swarm worker is actively running.
      const withActiveWorker: Record<string, SessionSummary> = {
        coord: makeActivitySummary('coord', {
          status: 'running',
          phase: 'waiting_background',
          attention: 'none',
          stillRunning: { commands: 0, subagents: 1, reportsBack: true },
        }),
        'worker-a': makeActivitySummary('worker-a', {
          origin: 'subagent',
          parentId: 'coord',
          status: 'running',
          phase: 'working',
        }),
        'worker-b': makeActivitySummary('worker-b', {
          origin: 'subagent',
          parentId: 'coord',
          status: 'ready',
          phase: null,
        }),
      }
      const itemsActive = activityMod.activitySessions(withActiveWorker, [project])
      expect(itemsActive.map((item) => ({ id: item.id, bucket: item.bucket }))).toEqual([
        { id: 'coord', bucket: 'background' },
      ])
      expect(activityMod.countActivityItems(withActiveWorker, {}, [project])).toMatchObject({
        background: 1,
        completed: 0,
        total: 1,
      })

      // Case 2: workers briefly report idle / stillRunning === null while the coordinator turn is
      // still open in waiting_background — must stay in 'background' without vanishing or flickering.
      const handoffGap: Record<string, SessionSummary> = {
        coord: makeActivitySummary('coord', {
          status: 'running',
          phase: 'waiting_background',
          attention: 'none',
          stillRunning: null,
          lastTurn: null,
        }),
        'worker-a': makeActivitySummary('worker-a', {
          origin: 'subagent',
          parentId: 'coord',
          status: 'ready',
          phase: null,
        }),
      }
      const gapNodes = sessionsMod.activeActivityTree(handoffGap)
      expect(gapNodes).toHaveLength(1)
      expect(activityMod.classifyActivityNode(gapNodes[0]!)).toMatchObject({
        bucket: 'background',
      })
      const itemsGap = activityMod.activitySessions(handoffGap, [project])
      expect(itemsGap.map((item) => ({ id: item.id, bucket: item.bucket }))).toEqual([
        { id: 'coord', bucket: 'background' },
      ])
      expect(activityMod.countActivityItems(handoffGap, {}, [project])).toMatchObject({
        background: 1,
        completed: 0,
        total: 1,
      })

      // Case 3: once the coordinator turn actually finishes, it transitions cleanly to 'completed'.
      const ended: Record<string, SessionSummary> = {
        coord: makeActivitySummary('coord', {
          status: 'ready',
          phase: null,
          attention: 'none',
          stillRunning: null,
          lastTurn: { reason: 'end_turn', endedAt: 3_000 },
        }),
      }
      const itemsEnded = activityMod.activitySessions(ended, [project])
      expect(itemsEnded.map((item) => ({ id: item.id, bucket: item.bucket }))).toEqual([
        { id: 'coord', bucket: 'completed' },
      ])

      // Case 4: archived waiting_background session is excluded.
      const archivedNode = {
        summary: makeActivitySummary('coord-archived', {
          status: 'running',
          phase: 'waiting_background',
          archivedAt: 4_000,
        }),
        children: [],
        subagents: [],
        permissionCount: 0,
        running: false,
        own: { permissionCount: 0, running: false },
      }
      expect(activityMod.classifyActivityNode(archivedNode)).toBeNull()

      // Case 5: non-escalated bot_work session in waiting_background stays in 'background'.
      const botWorkWaitingNode = {
        summary: makeActivitySummary('bot-work-bg', {
          origin: 'bot_work',
          status: 'running',
          phase: 'waiting_background',
          stillRunning: null,
        }),
        children: [],
        subagents: [],
        permissionCount: 0,
        running: false,
        own: { permissionCount: 0, running: false },
      }
      expect(activityMod.classifyActivityNode(botWorkWaitingNode)).toMatchObject({
        bucket: 'background',
      })
    })
  })

  describe('lazy archived sessions list pagination and retry (#6663)', () => {
    function makeArchivedItem(
      id: string,
      overrides: Partial<SessionSummary> = {},
    ): ArchivedSessionItem {
      return {
        summary: {
          id,
          agentId: 'claude-code',
          projectPath: '/proj-a',
          scratch: false,
          title: `Archived ${id}`,
          status: 'ready',
          attention: 'none',
          permissionCount: 0,
          createdAt: 100,
          updatedAt: 200,
          parentId: null,
          origin: 'user',
          routine: null,
          description: null,
          missing: false,
          branch: null,
          pr: null,
          cache: null,
          model: null,
          pinnedAt: null,
          archivedAt: 300,
          acpSessionId: null,
          ...overrides,
        },
        parentTitle: null,
        subSessionCount: 0,
      }
    }

    function makeArchivedPage(
      items: ArchivedSessionItem[],
      overrides: Partial<ArchivedSessionsPage> = {},
    ): ArchivedSessionsPage {
      return {
        items,
        nextCursor: null,
        total: items.length,
        totalArchived: items.length,
        projectFacets: [{ projectPath: '/proj-a', count: items.length }],
        agentFacets: [{ agentId: 'claude-code', count: items.length }],
        ...overrides,
      }
    }

    it('retries first-page search failure without a cursor when previous list had no nextCursor, then replaces preview', async () => {
      const archivedMod = await import('./archived-sessions')
      const calls: Array<HostParams<'sessions.listArchived'>> = []
      const retryDeferred = deferred<ArchivedSessionsPage>()

      const oldItem = makeArchivedItem('old-1', { title: 'alpha old' })
      const newItem = makeArchivedItem('new-1', { title: 'alpha fresh' })

      hostAtMock.mockImplementation(
        (_hostId: string | null, method: string, params?: HostParams<'sessions.listArchived'>) => {
          if (method !== 'sessions.listArchived') return Promise.resolve(undefined)
          calls.push({ ...(params ?? {}) })
          if (calls.length === 1) {
            return Promise.resolve(
              makeArchivedPage([oldItem], { nextCursor: null, total: 1, totalArchived: 3 }),
            )
          }
          if (calls.length === 2) {
            return Promise.reject(new Error('search request timed out'))
          }
          return retryDeferred.promise
        },
      )

      const pagination = archivedMod.createLazyArchivedPagination(null)
      const initialKey = archivedMod.buildLazyArchivedPageKey(null, null, null, '', 0)
      const initialParams = archivedMod.buildLazyArchivedPageParams(
        null,
        null,
        '',
        '__no_project__',
        50,
      )
      pagination.loadPage({ hostId: null, pageKey: initialKey, params: initialParams })
      await flushMicrotasks()

      expect(pagination.getState()).toMatchObject({
        dataPageKey: initialKey,
        settledPageKey: initialKey,
        items: [oldItem],
        nextCursor: null,
        loaded: true,
        error: null,
        errorKind: null,
      })

      // Search for a query that fails on page 1: old list stays as preview, bound to initialKey.
      const searchKey = archivedMod.buildLazyArchivedPageKey(null, null, null, 'alpha', 0)
      const searchParams = archivedMod.buildLazyArchivedPageParams(
        null,
        null,
        'alpha',
        '__no_project__',
        50,
      )
      pagination.loadPage({ hostId: null, pageKey: searchKey, params: searchParams })
      await flushMicrotasks()

      expect(pagination.getState()).toMatchObject({
        dataPageKey: initialKey,
        settledPageKey: searchKey,
        loadingPage: false,
        items: [oldItem],
        nextCursor: null,
        error: 'search request timed out',
        errorKind: 'page',
        errorPageKey: searchKey,
      })
      expect(archivedMod.canPaginateLazyArchived(pagination.getState(), null, searchKey)).toBe(
        false,
      )

      // loadMore must no-op, while retry must re-issue a cursorless first-page request.
      pagination.loadMore()
      expect(calls).toHaveLength(2)

      pagination.retry()
      expect(calls).toHaveLength(3)
      expect(calls[2]).toEqual({ limit: 50, query: 'alpha' })
      expect('cursor' in calls[2]!).toBe(false)
      expect(pagination.getState()).toMatchObject({
        loadingPage: true,
        retryingPage: true,
        error: null,
        errorKind: null,
      })

      // Duplicate retry clicks while in-flight are ignored.
      pagination.retry()
      expect(calls).toHaveLength(3)

      // Once retry succeeds, preview items, counts, facets, and cursor are replaced atomically.
      retryDeferred.resolve(
        makeArchivedPage([newItem], {
          nextCursor: 'cursor-search-2',
          total: 2,
          totalArchived: 3,
          projectFacets: [{ projectPath: '/proj-b', count: 2 }],
          agentFacets: [{ agentId: 'codex', count: 2 }],
        }),
      )
      await flushMicrotasks()

      expect(pagination.getState()).toMatchObject({
        dataPageKey: searchKey,
        settledPageKey: searchKey,
        loadingPage: false,
        retryingPage: false,
        items: [newItem],
        nextCursor: 'cursor-search-2',
        total: 2,
        totalArchived: 3,
        projectFacets: [{ projectPath: '/proj-b', count: 2 }],
        agentFacets: [{ agentId: 'codex', count: 2 }],
        error: null,
        errorKind: null,
        errorPageKey: null,
      })
      expect(archivedMod.canPaginateLazyArchived(pagination.getState(), null, searchKey)).toBe(true)
    })

    it('keeps old nextCursor bound to old query when filtered first page fails, blocks stale loadMore, and paginates new query after retry', async () => {
      const archivedMod = await import('./archived-sessions')
      const calls: Array<HostParams<'sessions.listArchived'>> = []

      const oldItem = makeArchivedItem('old-1', { projectPath: '/proj-a' })
      const filteredPage1 = makeArchivedItem('filt-1', { projectPath: '/proj-b', agentId: 'codex' })
      const filteredPage2 = makeArchivedItem('filt-2', { projectPath: '/proj-b', agentId: 'codex' })

      hostAtMock.mockImplementation(
        (_hostId: string | null, method: string, params?: HostParams<'sessions.listArchived'>) => {
          if (method !== 'sessions.listArchived') return Promise.resolve(undefined)
          calls.push({ ...(params ?? {}) })
          if (calls.length === 1) {
            return Promise.resolve(
              makeArchivedPage([oldItem], { nextCursor: 'cursor-old-page-2', total: 4 }),
            )
          }
          if (calls.length === 2) {
            return Promise.reject(new Error('temporary RPC failure'))
          }
          if (calls.length === 3) {
            return Promise.resolve(
              makeArchivedPage([filteredPage1], { nextCursor: 'cursor-new-page-2', total: 2 }),
            )
          }
          return Promise.resolve(makeArchivedPage([filteredPage2], { nextCursor: null, total: 2 }))
        },
      )

      const pagination = archivedMod.createLazyArchivedPagination(null)
      const oldKey = archivedMod.buildLazyArchivedPageKey(null, null, null, '', 0)
      pagination.loadPage({
        hostId: null,
        pageKey: oldKey,
        params: archivedMod.buildLazyArchivedPageParams(null, null, '', '__no_project__', 50),
      })
      await flushMicrotasks()

      expect(archivedMod.canPaginateLazyArchived(pagination.getState(), null, oldKey)).toBe(true)

      // Switch filters to project + agent; page 1 fails while old list + cursor-old-page-2 remain previewed.
      const filterKey = archivedMod.buildLazyArchivedPageKey(null, '/proj-b', 'codex', '', 0)
      pagination.loadPage({
        hostId: null,
        pageKey: filterKey,
        params: archivedMod.buildLazyArchivedPageParams(
          '/proj-b',
          'codex',
          '',
          '__no_project__',
          50,
        ),
      })
      await flushMicrotasks()

      expect(pagination.getState()).toMatchObject({
        dataPageKey: oldKey,
        settledPageKey: filterKey,
        items: [oldItem],
        nextCursor: 'cursor-old-page-2',
        error: 'temporary RPC failure',
        errorKind: 'page',
        errorPageKey: filterKey,
      })

      // Old cursor belongs to oldKey and MUST NOT be sent with filterKey's params.
      expect(archivedMod.canPaginateLazyArchived(pagination.getState(), null, filterKey)).toBe(
        false,
      )
      pagination.loadMore()
      expect(calls).toHaveLength(2)

      // Retry issues a cursorless page-1 request for the active filter.
      pagination.retry()
      await flushMicrotasks()

      expect(calls[2]).toEqual({ limit: 50, projectPath: '/proj-b', agentId: 'codex' })
      expect('cursor' in calls[2]!).toBe(false)
      expect(pagination.getState()).toMatchObject({
        dataPageKey: filterKey,
        items: [filteredPage1],
        nextCursor: 'cursor-new-page-2',
        error: null,
        errorKind: null,
      })

      // Now pagination uses the new query's cursor and appends page 2.
      expect(archivedMod.canPaginateLazyArchived(pagination.getState(), null, filterKey)).toBe(true)
      pagination.loadMore()
      await flushMicrotasks()

      expect(calls[3]).toEqual({
        limit: 50,
        projectPath: '/proj-b',
        agentId: 'codex',
        cursor: 'cursor-new-page-2',
      })
      expect(pagination.getState()).toMatchObject({
        items: [filteredPage1, filteredPage2],
        nextCursor: null,
        loadingMore: false,
        error: null,
      })
    })

    it('retries failed loadMore with the current query cursor and deduplicates appended items', async () => {
      const archivedMod = await import('./archived-sessions')
      const calls: Array<HostParams<'sessions.listArchived'>> = []

      const item1 = makeArchivedItem('s-1')
      const item2 = makeArchivedItem('s-2')

      hostAtMock.mockImplementation(
        (_hostId: string | null, method: string, params?: HostParams<'sessions.listArchived'>) => {
          if (method !== 'sessions.listArchived') return Promise.resolve(undefined)
          calls.push({ ...(params ?? {}) })
          if (calls.length === 1) {
            return Promise.resolve(makeArchivedPage([item1], { nextCursor: 'cursor-p2', total: 2 }))
          }
          if (calls.length === 2) {
            return Promise.reject(new Error('page 2 failed'))
          }
          return Promise.resolve(makeArchivedPage([item1, item2], { nextCursor: null, total: 2 }))
        },
      )

      const pagination = archivedMod.createLazyArchivedPagination(null)
      const key = archivedMod.buildLazyArchivedPageKey(null, '__no_project__', null, '', 0)
      pagination.loadPage({
        hostId: null,
        pageKey: key,
        params: archivedMod.buildLazyArchivedPageParams(
          '__no_project__',
          null,
          '',
          '__no_project__',
          50,
        ),
      })
      await flushMicrotasks()

      pagination.loadMore()
      await flushMicrotasks()

      expect(calls[1]).toEqual({ limit: 50, projectPath: null, cursor: 'cursor-p2' })
      expect(pagination.getState()).toMatchObject({
        dataPageKey: key,
        items: [item1],
        nextCursor: 'cursor-p2',
        loadingMore: false,
        error: 'page 2 failed',
        errorKind: 'more',
        errorPageKey: key,
      })

      // Retry resumes cursor pagination with cursor-p2 rather than reloading page 1.
      pagination.retry()
      await flushMicrotasks()

      expect(calls[2]).toEqual({ limit: 50, projectPath: null, cursor: 'cursor-p2' })
      expect(pagination.getState()).toMatchObject({
        items: [item1, item2],
        nextCursor: null,
        loadingMore: false,
        error: null,
        errorKind: null,
      })
    })

    it('reloads page 1 without cursor when reverting to a previously loaded query fails again', async () => {
      const archivedMod = await import('./archived-sessions')
      const calls: Array<HostParams<'sessions.listArchived'>> = []

      const itemA = makeArchivedItem('a-1')
      const itemAFresh = makeArchivedItem('a-2')

      hostAtMock.mockImplementation(
        (_hostId: string | null, method: string, params?: HostParams<'sessions.listArchived'>) => {
          if (method !== 'sessions.listArchived') return Promise.resolve(undefined)
          calls.push({ ...(params ?? {}) })
          if (calls.length === 1) {
            return Promise.resolve(makeArchivedPage([itemA], { nextCursor: 'cursor-a1', total: 2 }))
          }
          if (calls.length === 2) {
            return Promise.reject(new Error('query B failed'))
          }
          if (calls.length === 3) {
            return Promise.reject(new Error('query A refresh failed'))
          }
          return Promise.resolve(makeArchivedPage([itemAFresh], { nextCursor: null, total: 1 }))
        },
      )

      const pagination = archivedMod.createLazyArchivedPagination(null)
      const keyA = archivedMod.buildLazyArchivedPageKey(null, null, null, '', 0)
      const paramsA = archivedMod.buildLazyArchivedPageParams(null, null, '', '__no_project__', 50)
      const keyB = archivedMod.buildLazyArchivedPageKey(null, null, null, 'beta', 0)
      const paramsB = archivedMod.buildLazyArchivedPageParams(
        null,
        null,
        'beta',
        '__no_project__',
        50,
      )

      pagination.loadPage({ hostId: null, pageKey: keyA, params: paramsA })
      await flushMicrotasks()
      pagination.loadPage({ hostId: null, pageKey: keyB, params: paramsB })
      await flushMicrotasks()
      // Clear search back to keyA; refresh fails on page 1 even though dataPageKey === keyA.
      pagination.loadPage({ hostId: null, pageKey: keyA, params: paramsA })
      await flushMicrotasks()

      expect(pagination.getState()).toMatchObject({
        dataPageKey: keyA,
        settledPageKey: keyA,
        nextCursor: 'cursor-a1',
        error: 'query A refresh failed',
        errorKind: 'page',
        errorPageKey: keyA,
      })
      expect(archivedMod.canPaginateLazyArchived(pagination.getState(), null, keyA)).toBe(false)
      pagination.loadMore()
      expect(calls).toHaveLength(3)

      pagination.retry()
      await flushMicrotasks()

      expect(calls[3]).toEqual({ limit: 50 })
      expect('cursor' in calls[3]!).toBe(false)
      expect(pagination.getState()).toMatchObject({
        dataPageKey: keyA,
        items: [itemAFresh],
        nextCursor: null,
        error: null,
        errorKind: null,
      })
    })

    it('recovers from initial load failures, cancels stale loadMore on query change, isolates hosts, and prunes ids', async () => {
      const archivedMod = await import('./archived-sessions')
      const staleMore = deferred<ArchivedSessionsPage>()
      const calls: Array<{ hostId: string | null; params: HostParams<'sessions.listArchived'> }> =
        []

      const item1 = makeArchivedItem('s-1')
      const item2 = makeArchivedItem('s-2')
      const itemQueryB = makeArchivedItem('b-1')
      const itemHost2 = makeArchivedItem('h2-1')

      hostAtMock.mockImplementation(
        (hostId: string | null, method: string, params?: HostParams<'sessions.listArchived'>) => {
          if (method !== 'sessions.listArchived') return Promise.resolve(undefined)
          calls.push({ hostId, params: { ...(params ?? {}) } })
          if (calls.length === 1) return Promise.reject(new Error('boot fail 1'))
          if (calls.length === 2) return Promise.reject(new Error('boot fail 2'))
          if (calls.length === 3) {
            return Promise.resolve(
              makeArchivedPage([item1, item2], {
                nextCursor: 'cursor-1',
                total: 3,
                totalArchived: 4,
              }),
            )
          }
          if (calls.length === 4) return staleMore.promise
          if (calls.length === 5) {
            return Promise.resolve(makeArchivedPage([itemQueryB], { nextCursor: null, total: 1 }))
          }
          return Promise.resolve(makeArchivedPage([itemHost2], { nextCursor: null, total: 1 }))
        },
      )

      const pagination = archivedMod.createLazyArchivedPagination(null)
      const keyA = archivedMod.buildLazyArchivedPageKey(null, null, null, '', 0)
      const paramsA = archivedMod.buildLazyArchivedPageParams(null, null, '', '__no_project__', 50)
      pagination.loadPage({ hostId: null, pageKey: keyA, params: paramsA })
      await flushMicrotasks()
      expect(pagination.getState()).toMatchObject({
        loaded: false,
        items: [],
        error: 'boot fail 1',
        errorKind: 'page',
      })

      // First retry fails again, second retry succeeds.
      pagination.retry()
      await flushMicrotasks()
      expect(pagination.getState()).toMatchObject({
        error: 'boot fail 2',
        errorKind: 'page',
        retryingPage: false,
      })

      pagination.retry()
      await flushMicrotasks()
      expect(pagination.getState()).toMatchObject({
        loaded: true,
        items: [item1, item2],
        total: 3,
        totalArchived: 4,
        nextCursor: 'cursor-1',
      })

      // Prune a restored item before starting pagination.
      pagination.pruneIds(['s-1'])
      expect(pagination.getState()).toMatchObject({
        items: [item2],
        total: 2,
        totalArchived: 3,
      })

      // Start loadMore, then switch query before loadMore resolves; stale response must be ignored.
      pagination.loadMore()
      const keyB = archivedMod.buildLazyArchivedPageKey(null, null, null, 'only-b', 0)
      pagination.loadPage({
        hostId: null,
        pageKey: keyB,
        params: archivedMod.buildLazyArchivedPageParams(null, null, 'only-b', '__no_project__', 50),
      })
      staleMore.resolve(makeArchivedPage([makeArchivedItem('stale-page-2')], { nextCursor: null }))
      await flushMicrotasks()

      expect(pagination.getState()).toMatchObject({
        dataPageKey: keyB,
        items: [itemQueryB],
        nextCursor: null,
      })

      // Switching hosts resets previous host items immediately and loads the target host.
      const host2Key = archivedMod.buildLazyArchivedPageKey('host-2', null, null, '', 0)
      pagination.pause('host-2')
      expect(pagination.getState()).toMatchObject({
        hostId: 'host-2',
        items: [],
        dataPageKey: null,
        error: null,
      })
      pagination.loadPage({
        hostId: 'host-2',
        pageKey: host2Key,
        params: archivedMod.buildLazyArchivedPageParams(null, null, '', '__no_project__', 50),
      })
      await flushMicrotasks()

      expect(calls[5]).toEqual({ hostId: 'host-2', params: { limit: 50 } })
      expect(pagination.getState()).toMatchObject({
        hostId: 'host-2',
        dataPageKey: host2Key,
        items: [itemHost2],
      })
    })
  })

  describe('archived stats refresh coalescing and host forget races (#7466)', () => {
    function makeStats(total: number): ArchivedSessionsStats {
      return {
        total,
        topLevel: total,
        lastUserStartedAt: null,
        byProject: {},
        byProjectTopLevel: {},
        byBot: {},
      }
    }

    function seedLazyRemoteHost(
      hostsMod: typeof import('./hosts'),
      hostId: string,
      online = true,
    ): void {
      hostsMod.useHostsStore.setState({
        status: {
          self: { id: 'self', name: 'Local', platform: 'darwin', version: '0.1.0' },
          hosts: [
            {
              id: hostId,
              name: `Host ${hostId}`,
              platform: 'linux',
              connection: online
                ? { state: 'online', relay: 'self', features: ['archived-sessions-lazy'] }
                : { state: 'offline' },
            },
          ],
        } as never,
      })
    }

    it('coalesces multiple scheduled mutations during a slow in-flight stats refresh into one follow-up fetch', async () => {
      const archivedMod = await import('./archived-sessions')
      const req1 = deferred<ArchivedSessionsStats>()
      const req2 = deferred<ArchivedSessionsStats>()
      let calls = 0

      hostAtMock.mockImplementation((_hostId: string | null, method: string) => {
        if (method !== 'sessions.archivedStats') return Promise.resolve(undefined)
        calls++
        if (calls === 1) return req1.promise
        if (calls === 2) return req2.promise
        return Promise.resolve(makeStats(99))
      })

      const firstPromise = archivedMod.refreshArchivedStats(null)
      expect(calls).toBe(1)

      // Multiple archive/unarchive mutations occur while the initial stats RPC is still in flight.
      archivedMod.scheduleArchivedStatsRefresh(null)
      vi.advanceTimersByTime(40)
      archivedMod.scheduleArchivedStatsRefresh(null)
      vi.advanceTimersByTime(40)
      archivedMod.scheduleArchivedStatsRefresh(null)

      // The 150ms debounce fires while request 1 is still pending; no concurrent RPC starts yet.
      vi.advanceTimersByTime(210)
      await flushMicrotasks()
      expect(calls).toBe(1)

      // Request 1 finishes with stale count 1 -> triggers exactly one coalesced follow-up fetch.
      req1.resolve(makeStats(1))
      expect(await firstPromise).toEqual(makeStats(1))
      await flushMicrotasks()
      expect(calls).toBe(2)

      req2.resolve(makeStats(2))
      await flushMicrotasks()
      vi.advanceTimersByTime(500)
      await flushMicrotasks()

      expect(calls).toBe(2)
      expect(archivedMod.useArchivedStatsStore.getState().byHost['']?.total).toBe(2)
    })

    it('deduplicates clean direct refreshes and chains dirty direct refreshes onto one follow-up promise', async () => {
      const archivedMod = await import('./archived-sessions')
      const req1 = deferred<ArchivedSessionsStats>()
      const req2 = deferred<ArchivedSessionsStats>()
      let calls = 0

      hostAtMock.mockImplementation((_hostId: string | null, method: string) => {
        if (method !== 'sessions.archivedStats') return Promise.resolve(undefined)
        calls++
        return calls === 1 ? req1.promise : req2.promise
      })

      const cleanA = archivedMod.refreshArchivedStats(null)
      const cleanB = archivedMod.refreshArchivedStats(null)
      expect(calls).toBe(1)
      expect(cleanB).toBe(cleanA)

      // After a mutation, direct refreshes share one follow-up fetch instead of returning stale req1.
      archivedMod.scheduleArchivedStatsRefresh(null)
      const dirtyA = archivedMod.refreshArchivedStats(null)
      const dirtyB = archivedMod.refreshArchivedStats(null)
      expect(calls).toBe(1)
      expect(dirtyB).toBe(dirtyA)

      req1.resolve(makeStats(1))
      expect(await cleanA).toEqual(makeStats(1))
      await flushMicrotasks()
      expect(calls).toBe(2)

      req2.resolve(makeStats(2))
      expect(await dirtyA).toEqual(makeStats(2))
      expect(await dirtyB).toEqual(makeStats(2))
      vi.advanceTimersByTime(500)
      await flushMicrotasks()

      expect(calls).toBe(2)
      expect(archivedMod.useArchivedStatsStore.getState().byHost['']?.total).toBe(2)
    })

    it('keeps cache empty and suppresses follow-up fetches when a host is forgotten mid-flight', async () => {
      const archivedMod = await import('./archived-sessions')
      const hostsMod = await import('./hosts')
      const hostId = 'host-forget-7466'
      seedLazyRemoteHost(hostsMod, hostId)

      const staleReq = deferred<ArchivedSessionsStats>()
      let calls = 0

      hostAtMock.mockImplementation((targetHost: string | null, method: string) => {
        if (targetHost === hostId && method === 'sessions.archivedStats') {
          calls++
          return staleReq.promise
        }
        return Promise.resolve(undefined)
      })

      const firstPromise = archivedMod.refreshArchivedStats(hostId)
      archivedMod.scheduleArchivedStatsRefresh(hostId)
      vi.advanceTimersByTime(210)
      archivedMod.scheduleArchivedStatsRefresh(hostId)
      expect(calls).toBe(1)

      archivedMod.forgetArchivedHost(hostId)
      expect(archivedMod.useArchivedStatsStore.getState().byHost[hostId]).toBeUndefined()

      // Late resolution of the pre-forget request must neither populate cache nor start a follow-up.
      staleReq.resolve(makeStats(1))
      expect(await firstPromise).toBeNull()
      await flushMicrotasks()
      vi.advanceTimersByTime(500)
      await flushMicrotasks()

      expect(calls).toBe(1)
      expect(archivedMod.useArchivedStatsStore.getState().byHost[hostId]).toBeUndefined()
      expect(archivedMod.useArchivedStatsStore.getState().version[hostId]).toBeUndefined()
    })

    it('prevents a late pre-forget stats response from overwriting reconnected host stats', async () => {
      const archivedMod = await import('./archived-sessions')
      const hostsMod = await import('./hosts')
      const hostId = 'host-reconnect-7466'
      seedLazyRemoteHost(hostsMod, hostId)

      const reqEpoch0 = deferred<ArchivedSessionsStats>()
      const reqEpoch1 = deferred<ArchivedSessionsStats>()
      const reqEpoch2 = deferred<ArchivedSessionsStats>()
      let calls = 0

      hostAtMock.mockImplementation((targetHost: string | null, method: string) => {
        if (targetHost === hostId && method === 'sessions.archivedStats') {
          calls++
          if (calls === 1) return reqEpoch0.promise
          if (calls === 2) return reqEpoch1.promise
          return reqEpoch2.promise
        }
        return Promise.resolve(undefined)
      })

      // Epoch 0 starts a slow stats fetch (1) and records a dirty mutation.
      const p0 = archivedMod.refreshArchivedStats(hostId)
      archivedMod.scheduleArchivedStatsRefresh(hostId)
      vi.advanceTimersByTime(210)
      expect(calls).toBe(1)

      // Host is forgotten and then reconnects with the same hostId.
      archivedMod.forgetArchivedHost(hostId)
      const p1 = archivedMod.refreshArchivedStats(hostId)
      expect(calls).toBe(2)

      // New request resolves fast with 5 before the old request finishes.
      reqEpoch1.resolve(makeStats(5))
      expect(await p1).toEqual(makeStats(5))
      await flushMicrotasks()
      expect(archivedMod.useArchivedStatsStore.getState().byHost[hostId]?.total).toBe(5)
      const versionAfterReconnect = archivedMod.useArchivedStatsStore.getState().version[hostId]

      // Old request resolves late with 1: cache must remain 5 with no version bump or follow-up.
      reqEpoch0.resolve(makeStats(1))
      await p0
      await flushMicrotasks()
      vi.advanceTimersByTime(500)
      await flushMicrotasks()

      expect(calls).toBe(2)
      expect(archivedMod.useArchivedStatsStore.getState().byHost[hostId]?.total).toBe(5)
      expect(archivedMod.useArchivedStatsStore.getState().version[hostId]).toBe(
        versionAfterReconnect,
      )

      // Also verify late pre-forget resolution arriving BEFORE the reconnected request settles.
      const p1Slow = archivedMod.refreshArchivedStats(hostId)
      expect(calls).toBe(3)
      archivedMod.forgetArchivedHost(hostId)
      const reqEpoch3 = deferred<ArchivedSessionsStats>()
      hostAtMock.mockImplementation((targetHost: string | null, method: string) => {
        if (targetHost === hostId && method === 'sessions.archivedStats') {
          calls++
          return reqEpoch3.promise
        }
        return Promise.resolve(undefined)
      })
      const p3 = archivedMod.refreshArchivedStats(hostId)
      expect(calls).toBe(4)

      reqEpoch2.resolve(makeStats(2))
      await p1Slow
      await flushMicrotasks()
      expect(archivedMod.useArchivedStatsStore.getState().byHost[hostId]).toBeUndefined()

      reqEpoch3.resolve(makeStats(7))
      expect(await p3).toEqual(makeStats(7))
      expect(archivedMod.useArchivedStatsStore.getState().byHost[hostId]?.total).toBe(7)
    })

    it('discards stale hydration, host-session refresh, and lazy pagination responses after forgetArchivedHost', async () => {
      const archivedMod = await import('./archived-sessions')
      const hostsMod = await import('./hosts')
      const sessionsMod = await import('./sessions')
      const hostId = 'host-siblings-7466'
      seedLazyRemoteHost(hostsMod, hostId)

      const staleSummaryReq = deferred<{ summary: SessionSummary | null }>()
      const freshSummaryReq = deferred<{ summary: SessionSummary | null }>()
      const staleListReq = deferred<SessionSummary[]>()
      const staleStatsReq = deferred<ArchivedSessionsStats>()
      const stalePageReq = deferred<ArchivedSessionsPage>()
      let summaryCalls = 0

      hostAtMock.mockImplementation((targetHost: string | null, method: string) => {
        if (targetHost !== hostId) return Promise.resolve(undefined)
        if (method === 'sessions.summary') {
          summaryCalls++
          return summaryCalls === 1 ? staleSummaryReq.promise : freshSummaryReq.promise
        }
        if (method === 'sessions.list') return staleListReq.promise
        if (method === 'sessions.archivedStats') return staleStatsReq.promise
        if (method === 'sessions.listArchived') return stalePageReq.promise
        return Promise.resolve(undefined)
      })

      const staleSummary: SessionSummary = {
        id: 'stale-hydrated-1',
        agentId: 'claude-code',
        projectPath: `kettu-host:${hostId}:/repo`,
        scratch: false,
        title: 'Stale hydrated',
        status: 'ready',
        attention: 'none',
        permissionCount: 0,
        createdAt: 100,
        updatedAt: 100,
        parentId: null,
        origin: 'user',
        routine: null,
        description: null,
        missing: false,
        branch: null,
        pr: null,
        cache: null,
        model: null,
        pinnedAt: null,
        archivedAt: 200,
        acpSessionId: null,
      }
      const freshSummary: SessionSummary = { ...staleSummary, title: 'Fresh hydrated' }

      const hydratePromise = archivedMod.hydrateSessionSummaryResult(staleSummary.id, hostId)
      const refreshPromise = archivedMod.refreshHostSessions(hostId)
      const pagination = archivedMod.createLazyArchivedPagination(hostId)
      const pageKey = archivedMod.buildLazyArchivedPageKey(hostId, null, null, '', 0)
      pagination.loadPage({
        hostId,
        pageKey,
        params: archivedMod.buildLazyArchivedPageParams(null, null, '', '__no_project__', 50),
      })

      archivedMod.forgetArchivedHost(hostId)

      // Late responses from before forget must not repopulate sessions, stats, or pagination.
      staleSummaryReq.resolve({ summary: staleSummary })
      staleListReq.resolve([{ ...staleSummary, id: 'stale-active-1', archivedAt: null }])
      staleStatsReq.resolve(makeStats(4))
      stalePageReq.resolve({
        items: [{ summary: staleSummary, parentTitle: null, subSessionCount: 0 }],
        nextCursor: null,
        total: 1,
        totalArchived: 1,
        projectFacets: [],
        agentFacets: [],
      })

      expect((await hydratePromise).status).toBe('error')
      expect(await refreshPromise).toEqual([])
      await flushMicrotasks()

      expect(sessionsMod.useSessionsStore.getState().byId[staleSummary.id]).toBeUndefined()
      expect(sessionsMod.useSessionsStore.getState().byId['stale-active-1']).toBeUndefined()
      expect(archivedMod.useArchivedStatsStore.getState().byHost[hostId]).toBeUndefined()
      expect(pagination.getState()).toMatchObject({
        hostId,
        items: [],
        loaded: false,
        loadingPage: false,
      })

      // Reconnecting issues a fresh hydration request rather than reusing the pre-forget flight.
      const reconnectedHydrate = archivedMod.hydrateSessionSummaryResult(staleSummary.id, hostId)
      expect(summaryCalls).toBe(2)
      freshSummaryReq.resolve({ summary: freshSummary })
      expect(await reconnectedHydrate).toEqual({ status: 'found', summary: freshSummary })
      expect(sessionsMod.useSessionsStore.getState().byId[staleSummary.id]?.title).toBe(
        'Fresh hydrated',
      )
    })

    it('prevents an older stats refresh from overwriting a newer host snapshot commit', async () => {
      const archivedMod = await import('./archived-sessions')
      const hostsMod = await import('./hosts')
      const hostId = 'host-snapshot-order-7466'
      seedLazyRemoteHost(hostsMod, hostId)

      const slowRefreshStats = deferred<ArchivedSessionsStats>()
      const fastSnapshotStats = deferred<ArchivedSessionsStats>()
      let statsCalls = 0

      hostAtMock.mockImplementation((targetHost: string | null, method: string) => {
        if (targetHost !== hostId) return Promise.resolve(undefined)
        if (method === 'sessions.list') return Promise.resolve([])
        if (method === 'sessions.archivedStats') {
          statsCalls++
          return statsCalls === 1 ? slowRefreshStats.promise : fastSnapshotStats.promise
        }
        return Promise.resolve(undefined)
      })

      const slowRefresh = archivedMod.refreshArchivedStats(hostId)
      const snapshotFetch = archivedMod.fetchHostSessions(hostId)

      fastSnapshotStats.resolve(makeStats(5))
      const snapshot = await snapshotFetch
      expect(snapshot).not.toBeNull()
      archivedMod.applyHostSessionsSnapshot(hostId, snapshot!)
      expect(archivedMod.useArchivedStatsStore.getState().byHost[hostId]?.total).toBe(5)

      slowRefreshStats.resolve(makeStats(1))
      await slowRefresh
      await flushMicrotasks()

      expect(archivedMod.useArchivedStatsStore.getState().byHost[hostId]?.total).toBe(5)
    })
  })

  describe('terminal password prompt source distinction (#6709)', () => {
    it('does not auto-open or steal focus for user password prompts, only for agent-awaited prompts', async () => {
      const termsMod = await import('./terminals')
      const viewMod = await import('./view')
      const dockMod = await import('../features/session/live-dock-model')

      const closeTerminalPane = () => {
        viewMod.useViewStore.setState((s) => {
          const sidePane = { ...s.sidePane }
          const bottomTerminalOpen = { ...s.bottomTerminalOpen }
          delete sidePane[sessionId]
          delete bottomTerminalOpen[sessionId]
          return { sidePane, bottomTerminalOpen }
        })
      }

      const sessionId = 's-pw-6709'
      const projectPath = '/project'
      viewMod.openSession(sessionId, projectPath)
      closeTerminalPane()
      termsMod.useTerminalsStore.setState({ byId: {}, focusing: null, active: {}, controls: {} })

      const makeTerminalInfo = (
        id: string,
        overrides: Partial<import('@shared/terminal-host').TerminalInfo> = {},
      ): import('@shared/terminal-host').TerminalInfo => ({
        id,
        projectPath,
        sessionId,
        shell: 'zsh',
        title: 'sudo',
        name: null,
        namedBy: null,
        createdAt: 1,
        busy: true,
        exitCode: null,
        owner: null,
        agentAllowed: false,
        control: { kind: 'idle' },
        waiting: null,
        waitingSource: null,
        localUrl: null,
        ...overrides,
      })

      // 1. User-opened terminal enters password waiting -> must NOT open pane or steal focus.
      termsMod.takeTerminalEvent({ type: 'terminal.info', info: makeTerminalInfo('t-user') })
      termsMod.takeTerminalEvent({
        type: 'terminal.info',
        info: makeTerminalInfo('t-user', { waiting: 'password', waitingSource: 'user' }),
      })
      expect(viewMod.useViewStore.getState().sidePane[sessionId]).toBeUndefined()
      expect(termsMod.useTerminalsStore.getState().focusing).toBeNull()

      // Live dock must omit agent password card for user-triggered prompts.
      const userDock = dockMod.buildDockEntries({
        computer: null,
        computerWaitingApp: null,
        computerStopping: false,
        browser: null,
        devices: [],
        terminals: [
          {
            id: 't-user',
            name: 'sudo',
            control: { kind: 'idle' },
            waiting: 'password',
            waitingSource: 'user',
            owner: null,
          },
        ],
        background: null,
        hasAgent: true,
      })
      expect(userDock).toEqual([])

      // Takeover with a user password prompt must stay terminal-you (P3), never terminal-password.
      const takeoverDock = dockMod.buildDockEntries({
        computer: null,
        computerWaitingApp: null,
        computerStopping: false,
        browser: null,
        devices: [],
        terminals: [
          {
            id: 't-takeover',
            name: 'sudo',
            control: { kind: 'you', since: 1 },
            waiting: 'password',
            waitingSource: 'user',
            owner: { agentId: 'claude-code', sessionId },
          },
        ],
        background: null,
        hasAgent: true,
      })
      expect(takeoverDock.map((entry) => entry.kind)).toEqual(['terminal-you'])

      // 2. Reply-run terminal without agent wait also must NOT steal focus or show agent card.
      termsMod.takeTerminalEvent({
        type: 'terminal.info',
        info: makeTerminalInfo('t-reply', {
          owner: { agentId: 'claude-code', sessionId, fromReply: true },
        }),
      })
      closeTerminalPane()
      termsMod.useTerminalsStore.setState({ focusing: null })
      termsMod.takeTerminalEvent({
        type: 'terminal.info',
        info: makeTerminalInfo('t-reply', {
          owner: { agentId: 'claude-code', sessionId, fromReply: true },
          waiting: 'password',
          waitingSource: 'user',
        }),
      })
      expect(viewMod.useViewStore.getState().sidePane[sessionId]).toBeUndefined()
      expect(termsMod.useTerminalsStore.getState().focusing).toBeNull()

      // 3. Promoting reply terminal to waitingSource: 'agent' (e.g. via terminal_wait) opens pane and focuses it once.
      termsMod.takeTerminalEvent({
        type: 'terminal.info',
        info: makeTerminalInfo('t-reply', {
          owner: { agentId: 'claude-code', sessionId, fromReply: true },
          waiting: 'password',
          waitingSource: 'agent',
        }),
      })
      expect(viewMod.useViewStore.getState().sidePane[sessionId]).toBe('terminal')
      expect(termsMod.useTerminalsStore.getState().focusing).toBe('t-reply')

      // 4. User-allowed terminal triggered by agent opens pane, focuses it, and shows P1 dock card even after turn ends.
      closeTerminalPane()
      termsMod.useTerminalsStore.setState({ focusing: null })
      termsMod.takeTerminalEvent({
        type: 'terminal.info',
        info: makeTerminalInfo('t-allowed', {
          owner: null,
          agentAllowed: true,
          control: { kind: 'agent', acting: false },
        }),
      })
      termsMod.takeTerminalEvent({
        type: 'terminal.info',
        info: makeTerminalInfo('t-allowed', {
          owner: null,
          agentAllowed: true,
          control: { kind: 'agent', acting: false },
          waiting: 'password',
          waitingSource: 'agent',
        }),
      })
      expect(viewMod.useViewStore.getState().sidePane[sessionId]).toBe('terminal')
      expect(termsMod.useTerminalsStore.getState().focusing).toBe('t-allowed')

      // Subsequent info update (turn ended -> control: idle) must not re-open/re-focus if user closed pane.
      closeTerminalPane()
      termsMod.useTerminalsStore.setState({ focusing: null })
      termsMod.takeTerminalEvent({
        type: 'terminal.info',
        info: makeTerminalInfo('t-allowed', {
          owner: null,
          agentAllowed: true,
          control: { kind: 'idle' },
          waiting: 'password',
          waitingSource: 'agent',
        }),
      })
      expect(viewMod.useViewStore.getState().sidePane[sessionId]).toBeUndefined()
      expect(termsMod.useTerminalsStore.getState().focusing).toBeNull()

      const agentDock = dockMod.buildDockEntries({
        computer: null,
        computerWaitingApp: null,
        computerStopping: false,
        browser: null,
        devices: [],
        terminals: [
          {
            id: 't-allowed',
            name: 'sudo',
            control: { kind: 'idle' },
            waiting: 'password',
            waitingSource: 'agent',
            owner: null,
          },
        ],
        background: null,
        hasAgent: true,
      })
      expect(agentDock).toMatchObject([
        { key: 'terminal:password:t-allowed', kind: 'terminal-password', priority: 1 },
      ])
    })
  })

  describe('Bot workbench terminal auto-reveal, takeover reveal, and password input (#7956)', () => {
    it('auto-reveals terminals on arrival and password prompts only for the active Bot chat, reveals on takeOver, and unlocks typing during password prompts', async () => {
      const [termsMod, viewMod, botsMod] = await Promise.all([
        import('./terminals'),
        import('./view'),
        import('./bots'),
      ])

      const botId = 'bot-7956'
      const otherBotId = 'bot-other-7956'
      const mainChatSessionId = 's-bot-main-7956'
      const siblingChatSessionId = 's-bot-sibling-7956'
      const otherBotSessionId = 's-other-bot-7956'
      const workspacePath = '/Users/dev/.kettu/bots/bot-7956/workspace'

      const makeBot = (overrides: Partial<BotView> & { id: string }): BotView => ({
        name: 'Ops Bot',
        handle: 'ops',
        description: '',
        roleMarkdown: '',
        avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        agentId: 'claude-code',
        model: null,
        effort: null,
        grants: [],
        authorizedHosts: [],
        unassignedTargetPolicy: 'ask',
        targetMode: 'selected',
        targets: [],
        scope: { level: 'read', web: true },
        limits: {
          maxConcurrent: 2,
          maxDaily: 20,
          timeLimitMinutes: 60,
          maxUnattendedRounds: null,
        },
        paused: false,
        unread: false,
        status: 'idle',
        mainSessionId: mainChatSessionId,
        chats: [
          {
            id: 'main',
            kind: 'main',
            title: '',
            sessionId: mainChatSessionId,
            archived: false,
            createdAt: 1_000,
            updatedAt: 1_000,
          },
          {
            id: 'chat-sibling',
            kind: 'user',
            title: 'Deploy',
            sessionId: siblingChatSessionId,
            archived: false,
            createdAt: 2_000,
            updatedAt: 2_000,
          },
          {
            id: 'chat-empty',
            kind: 'user',
            title: 'Draft',
            sessionId: null,
            archived: false,
            createdAt: 3_000,
            updatedAt: 3_000,
          },
        ],
        activeCount: 0,
        needsYouCount: 0,
        pendingHostCount: 0,
        todayCount: 0,
        memoryCount: 0,
        createdAt: 1_000,
        updatedAt: 1_000,
        lastActivityAt: null,
        ...overrides,
      })

      const makeTerminalInfo = (
        id: string,
        sessionId: string,
        overrides: Partial<import('@shared/terminal-host').TerminalInfo> = {},
      ): import('@shared/terminal-host').TerminalInfo => ({
        id,
        projectPath: workspacePath,
        sessionId,
        shell: 'zsh',
        title: 'ssh',
        name: null,
        namedBy: null,
        createdAt: 1,
        busy: true,
        exitCode: null,
        owner: { agentId: 'claude-code', sessionId },
        agentAllowed: false,
        control: { kind: 'agent', acting: false },
        waiting: null,
        waitingSource: null,
        localUrl: null,
        ...overrides,
      })

      const resetTerminalsAndDock = () => {
        termsMod.useTerminalsStore.setState({
          byId: {},
          active: {},
          order: {},
          split: {},
          focusedSide: {},
          focusing: null,
          errors: {},
          controls: {},
        })
        viewMod.useViewStore.setState((s) => ({
          ...s,
          terminalPlacement: 'side',
          sidePane: {},
          bottomTerminalOpen: {},
          botManage: null,
          botPagePanel: { botId, panel: mainChatSessionId },
          settings: { ...s.settings, open: false },
        }))
      }

      botsMod.useBotsStore.setState((s) => ({
        ...s,
        byId: {
          ...s.byId,
          [botId]: makeBot({ id: botId }),
          [otherBotId]: makeBot({
            id: otherBotId,
            mainSessionId: otherBotSessionId,
            chats: [
              {
                id: 'main',
                kind: 'main',
                title: '',
                sessionId: otherBotSessionId,
                archived: false,
                createdAt: 1_000,
                updatedAt: 1_000,
              },
            ],
          }),
        },
        chatShown: { ...s.chatShown, [botId]: 'main' },
      }))

      // View Bot workbench (main.kind === 'bot') with default side terminalPlacement.
      resetTerminalsAndDock()
      viewMod.useViewStore.setState({ main: { kind: 'bot', botId } })

      // 1. Agent terminal arriving in the visible Bot main chat auto-opens bottom dock without stealing focus.
      termsMod.takeTerminalEvent({
        type: 'terminal.info',
        info: makeTerminalInfo('t-bot-main', mainChatSessionId),
      })
      expect(viewMod.useViewStore.getState().bottomTerminalOpen[mainChatSessionId]).toBe(true)
      expect(viewMod.useViewStore.getState().sidePane[mainChatSessionId]).toBeUndefined()
      expect(termsMod.useTerminalsStore.getState().active[mainChatSessionId]).toBe('t-bot-main')
      expect(termsMod.useTerminalsStore.getState().focusing).toBeNull()
      expect(termsMod.holdsTerminalInput('t-bot-main')).toBe(true)

      // 2. Hidden sibling chat and other Bot chat must NOT auto-open or steal focus.
      termsMod.takeTerminalEvent({
        type: 'terminal.info',
        info: makeTerminalInfo('t-bot-sibling', siblingChatSessionId),
      })
      termsMod.takeTerminalEvent({
        type: 'terminal.info',
        info: makeTerminalInfo('t-other-bot', otherBotSessionId),
      })
      expect(
        viewMod.useViewStore.getState().bottomTerminalOpen[siblingChatSessionId],
      ).toBeUndefined()
      expect(viewMod.useViewStore.getState().bottomTerminalOpen[otherBotSessionId]).toBeUndefined()

      // Hidden sibling chat asking for a password must also NOT open or focus.
      termsMod.takeTerminalEvent({
        type: 'terminal.info',
        info: makeTerminalInfo('t-bot-sibling', siblingChatSessionId, {
          waiting: 'password',
          waitingSource: 'agent',
        }),
      })
      expect(
        viewMod.useViewStore.getState().bottomTerminalOpen[siblingChatSessionId],
      ).toBeUndefined()
      expect(termsMod.useTerminalsStore.getState().focusing).toBeNull()

      // 3. User hides the bottom dock; when the active Bot chat terminal enters password wait, it re-opens,
      //    focuses the terminal, and unlocks keyboard input while control remains 'agent'.
      viewMod.closeBottomTerminal(mainChatSessionId)
      expect(viewMod.useViewStore.getState().bottomTerminalOpen[mainChatSessionId]).toBeUndefined()
      termsMod.takeTerminalEvent({
        type: 'terminal.info',
        info: makeTerminalInfo('t-bot-main', mainChatSessionId, {
          waiting: 'password',
          waitingSource: 'agent',
        }),
      })
      expect(viewMod.useViewStore.getState().bottomTerminalOpen[mainChatSessionId]).toBe(true)
      expect(termsMod.useTerminalsStore.getState().focusing).toBe('t-bot-main')
      expect(termsMod.holdsTerminalInput('t-bot-main')).toBe(false)

      // Once password waiting clears, agent input hold resumes.
      termsMod.takeTerminalEvent({
        type: 'terminal.info',
        info: makeTerminalInfo('t-bot-main', mainChatSessionId, {
          waiting: null,
          waitingSource: null,
        }),
      })
      expect(termsMod.holdsTerminalInput('t-bot-main')).toBe(true)

      // 4. takeOverTerminal reveals and focuses a hidden Bot terminal dock before sending terminals.takeOver.
      terminalsMock.mockResolvedValueOnce(true)
      viewMod.closeBottomTerminal(mainChatSessionId)
      termsMod.useTerminalsStore.setState({ focusing: null })
      termsMod.takeOverTerminal('t-bot-main')
      expect(viewMod.useViewStore.getState().bottomTerminalOpen[mainChatSessionId]).toBe(true)
      expect(termsMod.useTerminalsStore.getState().active[mainChatSessionId]).toBe('t-bot-main')
      expect(termsMod.useTerminalsStore.getState().focusing).toBe('t-bot-main')
      expect(terminalsMock).toHaveBeenCalledWith('terminals.takeOver', { id: 't-bot-main' })

      // 5. Removing the last Bot terminal folds bottomTerminalOpen even when terminalPlacement is 'side'.
      termsMod.takeTerminalEvent({ type: 'terminal.removed', id: 't-bot-main' })
      expect(viewMod.useViewStore.getState().bottomTerminalOpen[mainChatSessionId]).toBeUndefined()

      // 6. Switching to the sibling chat reveals terminals for that sibling chat, and hides when on empty chat or Bot settings.
      botsMod.useBotsStore.setState((s) => ({
        ...s,
        chatShown: { ...s.chatShown, [botId]: 'chat-sibling' },
      }))
      viewMod.setBotPagePanel(botId, siblingChatSessionId)
      termsMod.takeTerminalEvent({
        type: 'terminal.info',
        info: makeTerminalInfo('t-bot-sibling-2', siblingChatSessionId),
      })
      expect(viewMod.useViewStore.getState().bottomTerminalOpen[siblingChatSessionId]).toBe(true)

      // Empty chat tab: background main chat terminal must NOT reveal.
      botsMod.useBotsStore.setState((s) => ({
        ...s,
        chatShown: { ...s.chatShown, [botId]: 'chat-empty' },
      }))
      termsMod.takeTerminalEvent({
        type: 'terminal.info',
        info: makeTerminalInfo('t-bot-main-hidden', mainChatSessionId),
      })
      expect(viewMod.useViewStore.getState().bottomTerminalOpen[mainChatSessionId]).toBeUndefined()

      // Bot settings sub-page open: active chat terminal must NOT reveal.
      botsMod.useBotsStore.setState((s) => ({
        ...s,
        chatShown: { ...s.chatShown, [botId]: 'main' },
      }))
      viewMod.useViewStore.setState({ botManage: { botId, page: 'brain' } })
      termsMod.takeTerminalEvent({
        type: 'terminal.info',
        info: makeTerminalInfo('t-bot-main-settings', mainChatSessionId),
      })
      expect(viewMod.useViewStore.getState().bottomTerminalOpen[mainChatSessionId]).toBeUndefined()

      // Clean up test state.
      viewMod.useViewStore.setState({ botManage: null })
    })
  })

  describe('overview manual refresh store load outcomes (#6894)', () => {
    const REMOTE_HOST = '0123456789abcdef0123456789abcdef'

    it('propagates local and remote store load failures to refreshOverviewHosts instead of masking them', async () => {
      const [{ refreshOverviewHosts }, agentInboxMod, routinesMod, botsMod] = await Promise.all([
        import('@shared/home-inbox'),
        import('./agent-inbox'),
        import('./routines'),
        import('./bots'),
      ])

      // Reset store error slices.
      agentInboxMod.useAgentInboxStore.setState({ error: null, remoteErrors: {} })
      routinesMod.useRoutinesStore.setState({ error: null, others: {} })
      botsMod.useBotsStore.setState({ error: null, remoteErrors: {} })

      // 1. Local succeeds; remote fails agentInbox (real disconnect) and bots, while routines succeeds.
      hostAtMock.mockImplementation((hostId: string | null, method: string) => {
        if (method === 'agentInbox.list') {
          if (hostId === REMOTE_HOST) return Promise.reject(new Error('Host disconnected'))
          return Promise.resolve({ items: [] })
        }
        if (method === 'routines.list') {
          return Promise.resolve({ routines: [], problem: null, timeZone: 'UTC' })
        }
        if (method === 'bots.list') {
          if (hostId === REMOTE_HOST) return Promise.reject(new Error('Request timed out'))
          return Promise.resolve({ bots: [], requests: [], channels: [] })
        }
        return Promise.resolve({})
      })

      const partial = await refreshOverviewHosts([null, REMOTE_HOST], {
        loadAgentInbox: (hostId) => agentInboxMod.useAgentInboxStore.getState().load(hostId),
        loadRoutines: (hostId) => routinesMod.useRoutinesStore.getState().load(hostId),
        loadBots: (hostId) => botsMod.useBotsStore.getState().load(hostId),
      })

      expect(partial.status).toBe('partial')
      expect(partial.succeededHosts).toEqual([null])
      expect(partial.failedHosts).toEqual([
        {
          hostId: REMOTE_HOST,
          sources: ['agentInbox', 'bots'],
          errors: ['Host disconnected', 'Request timed out'],
        },
      ])
      expect(agentInboxMod.useAgentInboxStore.getState().remoteErrors[REMOTE_HOST]).toBe(
        'Host disconnected',
      )
      expect(botsMod.useBotsStore.getState().remoteErrors[REMOTE_HOST]).toBe('Request timed out')

      // 2. Older remote host returning unknown_method for agentInbox.list does not fail refresh.
      hostAtMock.mockImplementation((hostId: string | null, method: string) => {
        if (method === 'agentInbox.list' && hostId === REMOTE_HOST) {
          return Promise.reject(
            Object.assign(new Error('Unknown method "agentInbox.list"'), {
              code: 'unknown_method',
            }),
          )
        }
        if (method === 'agentInbox.list') return Promise.resolve({ items: [] })
        if (method === 'routines.list') {
          return Promise.resolve({ routines: [], problem: null, timeZone: 'UTC' })
        }
        if (method === 'bots.list') {
          return Promise.resolve({ bots: [], requests: [], channels: [] })
        }
        return Promise.resolve({})
      })

      const recovered = await refreshOverviewHosts([null, REMOTE_HOST], {
        loadAgentInbox: (hostId) => agentInboxMod.useAgentInboxStore.getState().load(hostId),
        loadRoutines: (hostId) => routinesMod.useRoutinesStore.getState().load(hostId),
        loadBots: (hostId) => botsMod.useBotsStore.getState().load(hostId),
      })

      expect(recovered.status).toBe('ok')
      expect(recovered.failedHosts).toEqual([])
      expect(agentInboxMod.useAgentInboxStore.getState().remoteErrors[REMOTE_HOST]).toBeUndefined()
      expect(botsMod.useBotsStore.getState().remoteErrors[REMOTE_HOST]).toBeUndefined()

      // 3. All target hosts fail all three loads -> status failed, local & remote errors recorded.
      hostAtMock.mockImplementation((_hostId: string | null, method: string) => {
        if (method === 'agentInbox.list' || method === 'routines.list' || method === 'bots.list') {
          return Promise.reject(new Error('Connection closed'))
        }
        return Promise.resolve({})
      })

      const failed = await refreshOverviewHosts([null, REMOTE_HOST], {
        loadAgentInbox: (hostId) => agentInboxMod.useAgentInboxStore.getState().load(hostId),
        loadRoutines: (hostId) => routinesMod.useRoutinesStore.getState().load(hostId),
        loadBots: (hostId) => botsMod.useBotsStore.getState().load(hostId),
      })

      expect(failed.status).toBe('failed')
      expect(failed.succeededChecks).toBe(0)
      expect(failed.failedChecks).toBe(6)
      expect(agentInboxMod.useAgentInboxStore.getState().error).toBe('Connection closed')
      expect(routinesMod.useRoutinesStore.getState().error).toBe('Connection closed')
      expect(routinesMod.useRoutinesStore.getState().others[REMOTE_HOST]?.error).toBe(
        'Connection closed',
      )
      expect(botsMod.useBotsStore.getState().error).toBe('Connection closed')
      expect(botsMod.useBotsStore.getState().remoteErrors[REMOTE_HOST]).toBe('Connection closed')

      // Closing remote host clears its cached remoteErrors in agentInbox store.
      agentInboxMod.useAgentInboxStore.getState().hostClosed(REMOTE_HOST)
      expect(agentInboxMod.useAgentInboxStore.getState().remoteErrors[REMOTE_HOST]).toBeUndefined()
    })
  })

  describe('remote client tunnel list refresh failure resilience (#6914)', () => {
    const HOST_ID = 'remote-host-6914'

    const makeTunnel = (
      id: string,
      localPort: number,
      remotePort: number,
      createdAt: number,
    ): import('@shared/remote/transfers').ClientForwardTunnel => ({
      id,
      hostId: HOST_ID,
      localHost: '127.0.0.1',
      localPort,
      remoteHost: '127.0.0.1',
      remotePort,
      via: 'direct',
      createdAt,
    })

    const makeScope = (overrides: {
      listTunnels?: ReturnType<typeof vi.fn>
      openTunnel?: ReturnType<typeof vi.fn>
      closeTunnel?: ReturnType<typeof vi.fn>
      userForwardsStatus?: ReturnType<typeof vi.fn>
      inboxStatus?: ReturnType<typeof vi.fn>
      listHostPorts?: ReturnType<typeof vi.fn>
    }) => {
      const remote = {
        userForwardsStatus:
          overrides.userForwardsStatus ??
          vi.fn().mockResolvedValue({ enabled: true, activeTunnels: [] }),
        inboxStatus:
          overrides.inboxStatus ??
          vi.fn().mockResolvedValue({
            resolvedDir: '~/Downloads/Kettu Drop',
            defaultDir: '~/Downloads/Kettu Drop',
            isCustomDir: false,
            freeBytes: 1024,
            requireConfirm: true,
            minFreeBytes: 512,
            activeTransfers: 0,
            recent: [],
          }),
        listHostPorts: overrides.listHostPorts ?? vi.fn().mockResolvedValue([]),
        listTunnels: overrides.listTunnels ?? vi.fn().mockResolvedValue([]),
        openTunnel: overrides.openTunnel ?? vi.fn(),
        closeTunnel: overrides.closeTunnel ?? vi.fn(),
      }
      return {
        scope: {
          hostId: HOST_ID,
          api: { remote },
        } as unknown as import('./host-scope').HostScope,
        remote,
      }
    }

    it('preserves existing tunnels and records refresh error when listTunnels fails after open, then reconciles on recovery', async () => {
      const mod = await import('./remote-data-services')
      const t1 = makeTunnel('t-1', 41001, 3000, 1)
      const t2 = makeTunnel('t-2', 41002, 5173, 2)
      const t3 = makeTunnel('t-3', 41003, 8080, 3)

      const listTunnels = vi
        .fn()
        .mockResolvedValueOnce([t1, t2])
        .mockRejectedValueOnce(new Error('Host disconnected'))
        .mockRejectedValueOnce(new Error('Still disconnected'))
        .mockResolvedValueOnce([t1, t3])
      const t3Updated = { ...t3, localPort: 41033 }
      const openTunnel = vi.fn().mockResolvedValueOnce(t3).mockResolvedValueOnce(t3Updated)
      const { scope } = makeScope({ listTunnels, openTunnel })

      await mod.refreshScopedRemoteData(scope, HOST_ID)
      expect(mod.useRemoteDataServicesStore.getState().byScope[HOST_ID]?.clientTunnels).toEqual([
        t1,
        t2,
      ])
      expect(mod.useRemoteDataServicesStore.getState().byScope[HOST_ID]?.clientTunnelsError).toBe(
        null,
      )

      // Opening t3 succeeds, but subsequent listTunnels fails: keep t1 & t2 and append t3.
      const opened = await mod.openScopedClientTunnel(scope, HOST_ID, { remotePort: 8080 })
      expect(opened).toEqual(t3)
      const afterOpen = mod.useRemoteDataServicesStore.getState().byScope[HOST_ID]
      expect(afterOpen?.clientTunnels).toEqual([t1, t2, t3])
      expect(afterOpen?.clientTunnelsError).toBe('Host disconnected')
      expect(afterOpen?.busy).toBe(false)

      // Upserting an existing tunnel ID updates it in place without duplicating entries.
      await mod.openScopedClientTunnel(scope, HOST_ID, { remotePort: 8080 })
      const afterUpsert = mod.useRemoteDataServicesStore.getState().byScope[HOST_ID]
      expect(afterUpsert?.clientTunnels).toEqual([t1, t2, t3Updated])
      expect(afterUpsert?.clientTunnelsError).toBe('Still disconnected')

      // Next successful refresh aligns with the host's authoritative list and clears the error.
      await mod.refreshScopedRemoteData(scope, HOST_ID)
      const afterRecovery = mod.useRemoteDataServicesStore.getState().byScope[HOST_ID]
      expect(afterRecovery?.clientTunnels).toEqual([t1, t3])
      expect(afterRecovery?.clientTunnelsError).toBeNull()
    })

    it('removes only the closed tunnel and preserves remaining tunnels when listTunnels fails after close', async () => {
      const mod = await import('./remote-data-services')
      const t1 = makeTunnel('t-1', 41001, 3000, 1)
      const t2 = makeTunnel('t-2', 41002, 5173, 2)
      const t3 = makeTunnel('t-3', 41003, 8080, 3)

      const listTunnels = vi
        .fn()
        .mockResolvedValueOnce([t1, t2, t3])
        .mockRejectedValueOnce(new Error('Timed out listing port tunnels'))
        .mockResolvedValueOnce([])
      const closeTunnel = vi.fn().mockResolvedValue(undefined)
      const { scope } = makeScope({ listTunnels, closeTunnel })

      await mod.refreshScopedRemoteData(scope, HOST_ID)
      await mod.closeScopedClientTunnel(scope, HOST_ID, t2.id)

      const afterClose = mod.useRemoteDataServicesStore.getState().byScope[HOST_ID]
      expect(afterClose?.clientTunnels).toEqual([t1, t3])
      expect(afterClose?.clientTunnelsError).toBe('Timed out listing port tunnels')
      expect(afterClose?.busy).toBe(false)

      // A genuine empty list on a later successful refresh clears both list and error.
      await mod.refreshScopedRemoteData(scope, HOST_ID)
      const afterSync = mod.useRemoteDataServicesStore.getState().byScope[HOST_ID]
      expect(afterSync?.clientTunnels).toEqual([])
      expect(afterSync?.clientTunnelsError).toBeNull()
    })

    it('preserves known tunnels and records refresh error when refreshScopedRemoteData fails listTunnels', async () => {
      const mod = await import('./remote-data-services')
      const t1 = makeTunnel('t-1', 41001, 3000, 1)
      const t2 = makeTunnel('t-2', 41002, 5173, 2)

      const listTunnels = vi
        .fn()
        .mockResolvedValueOnce([t1, t2])
        .mockRejectedValueOnce(new Error('IPC unavailable'))
        .mockRejectedValueOnce(new Error(''))
      const listHostPorts = vi
        .fn()
        .mockResolvedValueOnce([{ host: '127.0.0.1', port: 3000 }])
        .mockResolvedValueOnce([
          { host: '127.0.0.1', port: 3000 },
          { host: '127.0.0.1', port: 5173 },
        ])
        .mockRejectedValueOnce(new Error('ports probe failed'))
      const { scope } = makeScope({ listTunnels, listHostPorts })

      await mod.refreshScopedRemoteData(scope, HOST_ID)
      await mod.refreshScopedRemoteData(scope, HOST_ID)

      const afterFirstFail = mod.useRemoteDataServicesStore.getState().byScope[HOST_ID]
      expect(afterFirstFail?.clientTunnels).toEqual([t1, t2])
      expect(afterFirstFail?.clientTunnelsError).toBe('IPC unavailable')
      expect(afterFirstFail?.ports).toEqual([
        { host: '127.0.0.1', port: 3000 },
        { host: '127.0.0.1', port: 5173 },
      ])

      // Empty-message errors still produce a non-null error marker and preserve known tunnels/ports.
      await mod.refreshScopedRemoteData(scope, HOST_ID)
      const afterEmptyErr = mod.useRemoteDataServicesStore.getState().byScope[HOST_ID]
      expect(afterEmptyErr?.clientTunnels).toEqual([t1, t2])
      expect(afterEmptyErr?.clientTunnelsError).toBe('')
      expect(afterEmptyErr?.ports).toEqual([
        { host: '127.0.0.1', port: 3000 },
        { host: '127.0.0.1', port: 5173 },
      ])
    })

    it('leaves clientTunnels untouched and skips listTunnels when openTunnel or closeTunnel fails', async () => {
      const mod = await import('./remote-data-services')
      const t1 = makeTunnel('t-1', 41001, 3000, 1)
      const t2 = makeTunnel('t-2', 41002, 5173, 2)

      const listTunnels = vi.fn().mockResolvedValueOnce([t1, t2])
      const openTunnel = vi.fn().mockRejectedValueOnce(new Error('Port in use'))
      const closeTunnel = vi.fn().mockRejectedValueOnce(new Error('Close failed'))
      const { scope } = makeScope({ listTunnels, openTunnel, closeTunnel })

      await mod.refreshScopedRemoteData(scope, HOST_ID)
      listTunnels.mockClear()

      await expect(
        mod.openScopedClientTunnel(scope, HOST_ID, { remotePort: 8080 }),
      ).rejects.toThrow('Port in use')
      expect(listTunnels).not.toHaveBeenCalled()
      expect(mod.useRemoteDataServicesStore.getState().byScope[HOST_ID]?.clientTunnels).toEqual([
        t1,
        t2,
      ])
      expect(mod.useRemoteDataServicesStore.getState().byScope[HOST_ID]?.busy).toBe(false)

      await expect(mod.closeScopedClientTunnel(scope, HOST_ID, t1.id)).rejects.toThrow(
        'Close failed',
      )
      expect(listTunnels).not.toHaveBeenCalled()
      expect(mod.useRemoteDataServicesStore.getState().byScope[HOST_ID]?.clientTunnels).toEqual([
        t1,
        t2,
      ])
      expect(mod.useRemoteDataServicesStore.getState().byScope[HOST_ID]?.busy).toBe(false)
    })

    it('discards stale refreshScopedRemoteData tunnel results and errors after a newer open or close', async () => {
      const mod = await import('./remote-data-services')
      const t1 = makeTunnel('t-1', 41001, 3000, 1)
      const t2 = makeTunnel('t-2', 41002, 5173, 2)

      const staleList = deferred<import('@shared/remote/transfers').ClientForwardTunnel[]>()
      const staleErr = deferred<import('@shared/remote/transfers').ClientForwardTunnel[]>()
      const listTunnels = vi
        .fn()
        .mockResolvedValueOnce([t1])
        .mockReturnValueOnce(staleList.promise)
        .mockResolvedValueOnce([t1, t2])
        .mockReturnValueOnce(staleErr.promise)
        .mockResolvedValueOnce([t2])
      const openTunnel = vi.fn().mockResolvedValueOnce(t2)
      const closeTunnel = vi.fn().mockResolvedValueOnce(undefined)
      const { scope } = makeScope({ listTunnels, openTunnel, closeTunnel })

      await mod.refreshScopedRemoteData(scope, HOST_ID)

      // Start a slow refresh, then complete a newer open before the slow refresh returns.
      const pendingRefresh = mod.refreshScopedRemoteData(scope, HOST_ID)
      await mod.openScopedClientTunnel(scope, HOST_ID, { remotePort: 5173 })
      staleList.resolve([t1])
      await pendingRefresh

      expect(mod.useRemoteDataServicesStore.getState().byScope[HOST_ID]?.clientTunnels).toEqual([
        t1,
        t2,
      ])
      expect(
        mod.useRemoteDataServicesStore.getState().byScope[HOST_ID]?.clientTunnelsError,
      ).toBeNull()

      // Start another slow refresh that will reject, then complete a newer close first.
      const pendingErrRefresh = mod.refreshScopedRemoteData(scope, HOST_ID)
      await mod.closeScopedClientTunnel(scope, HOST_ID, t1.id)
      staleErr.reject(new Error('stale refresh failure'))
      await pendingErrRefresh

      expect(mod.useRemoteDataServicesStore.getState().byScope[HOST_ID]?.clientTunnels).toEqual([
        t2,
      ])
      expect(
        mod.useRemoteDataServicesStore.getState().byScope[HOST_ID]?.clientTunnelsError,
      ).toBeNull()
    })
  })

  describe('remote transfer tray active task retention (#7224)', () => {
    it('keeps the 1st running task cancellable after 20 more transfers start, finish, and are cleared', async () => {
      const cancelTransferMock = vi.fn().mockResolvedValue(undefined)
      const prevWindow = globalThis.window
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        writable: true,
        value: {
          kettu: {
            remote: {
              cancelTransfer: cancelTransferMock,
            },
          },
        },
      })
      try {
        const {
          cancelTransfer,
          clearCompletedTransfers,
          toggleTransferTray,
          upsertTransfer,
          useTransfersStore,
        } = await import('./transfers')

        useTransfersStore.setState({ items: [], collapsed: false })

        const makeItem = (
          id: string,
          state: import('@shared/remote/transfers').RemoteTransferState,
        ): import('@shared/remote/transfers').RemoteTransferItem => ({
          id,
          hostId: 'host-1',
          direction: 'upload',
          kind: 'file',
          name: `${id}.bin`,
          bytesDone: state === 'done' ? 64 : 0,
          bytesTotal: state === 'done' ? 64 : null,
          state,
          startedAt: 100,
          updatedAt: 100,
        })

        // 1. Start a large upload that stays in its silent pre-upload hashing phase.
        upsertTransfer(makeItem('tx-large-1', 'running'))
        // 2. Start 20 smaller uploads while the first has emitted no progress yet.
        for (let i = 2; i <= 21; i++) {
          upsertTransfer(makeItem(`tx-small-${i}`, 'running'))
        }

        const whileAllRunning = useTransfersStore.getState().items
        expect(whileAllRunning).toHaveLength(21)
        expect(whileAllRunning.filter((item) => item.state === 'running')).toHaveLength(21)
        expect(whileAllRunning.some((item) => item.id === 'tx-large-1')).toBe(true)

        // Collapsing the tray stays collapsed on progress updates to an existing running item.
        toggleTransferTray()
        expect(useTransfersStore.getState().collapsed).toBe(true)
        upsertTransfer({ ...makeItem('tx-large-1', 'running'), bytesDone: 16 })
        expect(useTransfersStore.getState().collapsed).toBe(true)

        // 3. Complete all 20 small uploads and clear finished items: tx-large-1 remains cancellable.
        for (let i = 2; i <= 21; i++) {
          upsertTransfer(makeItem(`tx-small-${i}`, 'done'))
        }
        expect(
          useTransfersStore
            .getState()
            .items.some((item) => item.id === 'tx-large-1' && item.state === 'running'),
        ).toBe(true)

        clearCompletedTransfers()
        expect(useTransfersStore.getState().items.map((item) => item.id)).toEqual(['tx-large-1'])

        await cancelTransfer('tx-large-1')
        expect(cancelTransferMock).toHaveBeenCalledTimes(1)
        expect(cancelTransferMock).toHaveBeenCalledWith('tx-large-1')
      } finally {
        Object.defineProperty(globalThis, 'window', {
          configurable: true,
          writable: true,
          value: prevWindow,
        })
      }
    })
  })

  describe('focus media cooldown and sidebar archive confirmation guard (#7136)', () => {
    const makeSummary = (id: string, parentId: string | null = null): SessionSummary => ({
      id,
      agentId: 'claude-code',
      projectPath: '/project',
      scratch: false,
      acpSessionId: null,
      status: 'ready',
      title: `Session ${id}`,
      createdAt: 100,
      updatedAt: 200,
      parentId,
      origin: 'user',
      attention: 'none',
      permissionCount: 0,
      archivedAt: null,
      pinnedAt: null,
      routine: null,
      description: null,
      missing: false,
      branch: null,
      pr: null,
      cache: null,
      model: null,
    })

    it('throttles refreshWatchedFiles media invalidation on brief focus switches while rewatchFiles invalidates immediately', async () => {
      vi.setSystemTime(300_000)
      const filesMod = await import('./files')
      const grantsMod = await import('@renderer/features/session/media/grants')

      let mediaCalls = 0
      hostMock.mockImplementation(async (method: string) => {
        if (method === 'media.open') {
          mediaCalls++
          return {
            kind: 'granted',
            grant: {
              url: `kettu-media://tok-${mediaCalls}/shot.png?v=${mediaCalls}`,
              kind: 'image',
              mimeType: 'image/png',
              size: 100 + mediaCalls,
              mtimeMs: mediaCalls,
              version: `${100 + mediaCalls}:${mediaCalls}:${mediaCalls}:h${mediaCalls}`,
            },
          }
        }
        return undefined
      })

      const unsub = grantsMod.subscribeMedia('/project', 'shot.png', 's-focus-files', () => {})
      try {
        await grantsMod.openMedia('/project', 'shot.png', 's-focus-files')
        expect(mediaCalls).toBe(1)

        // Brief focus switch right after load does not revalidate media.
        await vi.advanceTimersByTimeAsync(250)
        filesMod.refreshWatchedFiles()
        await vi.advanceTimersByTimeAsync(200)
        expect(mediaCalls).toBe(1)

        // Explicit reconnect via rewatchFiles always invalidates immediately.
        filesMod.rewatchFiles(null)
        await vi.advanceTimersByTimeAsync(150)
        expect(mediaCalls).toBe(2)

        // Focus switch shortly after reconnect stays within cooldown.
        await vi.advanceTimersByTimeAsync(1_000)
        filesMod.refreshWatchedFiles()
        await vi.advanceTimersByTimeAsync(150)
        expect(mediaCalls).toBe(2)

        // Focus switch after cooldown elapses refreshes mounted media.
        await vi.advanceTimersByTimeAsync(grantsMod.FOCUS_MEDIA_INVALIDATE_COOLDOWN_MS)
        filesMod.refreshWatchedFiles()
        await vi.advanceTimersByTimeAsync(150)
        expect(mediaCalls).toBe(3)
      } finally {
        unsub()
        grantsMod.clearMediaGrantCache()
      }
    })

    it('guards in-flight confirmArchive calls against duplicate RPCs, overlapping batches, and stacked dialogs', async () => {
      const terminalsRunning = vi.fn().mockResolvedValue(false)
      vi.stubGlobal('window', {
        kettu: {
          client: 'desktop',
          app: { setUnsaved: setUnsavedMock },
          terminals: { running: terminalsRunning },
        },
      })

      const sessionsMod = await import('./sessions')
      const archiveMod = await import('@renderer/features/sidebar/archive-confirm-model')
      sessionsMod.useSessionsStore.setState({
        byId: {
          's-a': makeSummary('s-a'),
          's-b': makeSummary('s-b'),
          's-c': makeSummary('s-c'),
          's-parent': makeSummary('s-parent'),
          's-child': makeSummary('s-child', 's-parent'),
        },
      })

      const firstWork = deferred<{ sessions: import('@shared/agent-host').RunningWork[] }>()
      const runningWorkCalls: string[][] = []
      hostAtMock.mockImplementation((_hostId: string | null, method: string, params: unknown) => {
        if (method === 'sessions.runningWork') {
          const ids = (params as { sessionIds: string[] }).sessionIds
          runningWorkCalls.push(ids)
          if (ids.includes('s-b')) return firstWork.promise
          return Promise.resolve({ sessions: [] })
        }
        return Promise.resolve(undefined)
      })

      try {
        // First archive click on s-b starts one sessions.runningWork call.
        const first = archiveMod.confirmArchive(['s-b'])
        await flushMicrotasks()
        expect(runningWorkCalls).toEqual([['s-b']])
        expect(archiveMod.useArchiveQuestion.getState().checkingIds.has('s-b')).toBe(true)
        // Before the pending threshold, pendingIds stays empty (no spinner flash on fast responses).
        expect(archiveMod.useArchiveQuestion.getState().pendingIds.size).toBe(0)

        // Repeated clicks on s-b and overlapping batches containing s-b return null with zero extra RPCs.
        expect(await archiveMod.confirmArchive(['s-b'])).toBeNull()
        expect(await archiveMod.confirmArchive(['s-a', 's-b'])).toBeNull()
        expect(runningWorkCalls).toEqual([['s-b']])

        // Advancing past ARCHIVE_PENDING_DELAY_MS surfaces pending feedback for s-b.
        await vi.advanceTimersByTimeAsync(archiveMod.ARCHIVE_PENDING_DELAY_MS)
        expect(archiveMod.useArchiveQuestion.getState().pendingIds.has('s-b')).toBe(true)

        // Disjoint session s-c can still check independently and completes quickly without pending flash.
        const disjoint = await archiveMod.confirmArchive(['s-c'])
        expect(disjoint).toEqual({ subSessions: true })
        expect(archiveMod.useArchiveQuestion.getState().pendingIds.has('s-c')).toBe(false)
        expect(archiveMod.useArchiveQuestion.getState().checkingIds.has('s-c')).toBe(false)

        // Resolving s-b's runningWork opens the confirmation dialog and immediately clears pendingIds,
        // while keeping checkingIds active until the dialog settles.
        firstWork.resolve({
          sessions: [
            {
              sessionId: 's-b',
              agentId: 'claude-code',
              title: 'Session s-b',
              turn: false,
              waiting: 0,
              commands: ['npm run dev'],
              tasks: [],
              subagents: [],
              scheduled: 0,
              unnamed: false,
            },
          ],
        })
        await vi.advanceTimersByTimeAsync(0)

        const openQuestion = archiveMod.useArchiveQuestion.getState().question
        expect(openQuestion?.kind).toBe('running')
        expect(archiveMod.useArchiveQuestion.getState().pendingIds.size).toBe(0)
        expect(archiveMod.useArchiveQuestion.getState().checkingIds.has('s-b')).toBe(true)

        // Another click on s-b while its dialog is open must not overwrite the dialog or re-query.
        expect(await archiveMod.confirmArchive(['s-b'])).toBeNull()
        expect(archiveMod.useArchiveQuestion.getState().question).toBe(openQuestion)
        expect(runningWorkCalls).toHaveLength(2)

        // Cancelling the dialog resolves null and clears checkingIds cleanly.
        openQuestion!.answer(null)
        archiveMod.useArchiveQuestion.setState({ question: null })
        expect(await first).toBeNull()
        expect(archiveMod.useArchiveQuestion.getState().checkingIds.size).toBe(0)
        expect(archiveMod.useArchiveQuestion.getState().pendingIds.size).toBe(0)

        // Parent + listed child overlap while checking; idle sub-sessions archive together without
        // asking, while running work in the tree still opens the subSessions dialog.
        const parentWork = deferred<{ sessions: import('@shared/agent-host').RunningWork[] }>()
        hostAtMock.mockImplementation((_hostId: string | null, method: string, params: unknown) => {
          if (method === 'sessions.runningWork') {
            const ids = (params as { sessionIds: string[] }).sessionIds
            if (ids.includes('s-parent')) return parentWork.promise
            return Promise.resolve({ sessions: [] })
          }
          return Promise.resolve(undefined)
        })

        const idleParentFlow = archiveMod.confirmArchive(['s-parent'])
        await flushMicrotasks()
        expect(archiveMod.useArchiveQuestion.getState().checkingIds.has('s-child')).toBe(true)
        expect(await archiveMod.confirmArchive(['s-child'])).toBeNull()
        parentWork.resolve({ sessions: [] })
        await vi.advanceTimersByTimeAsync(0)
        expect(archiveMod.useArchiveQuestion.getState().question).toBeNull()
        expect(await idleParentFlow).toEqual({ subSessions: true })
        expect(archiveMod.useArchiveQuestion.getState().checkingIds.size).toBe(0)

        const busyParentWork = deferred<{ sessions: import('@shared/agent-host').RunningWork[] }>()
        hostAtMock.mockImplementation((_hostId: string | null, method: string, params: unknown) => {
          if (method === 'sessions.runningWork') {
            const ids = (params as { sessionIds: string[] }).sessionIds
            if (ids.includes('s-parent')) return busyParentWork.promise
            return Promise.resolve({ sessions: [] })
          }
          return Promise.resolve(undefined)
        })

        const busyParentFlow = archiveMod.confirmArchive(['s-parent'])
        await flushMicrotasks()
        busyParentWork.resolve({
          sessions: [
            {
              sessionId: 's-child',
              agentId: 'claude-code',
              title: 'Session s-child',
              turn: true,
              waiting: 0,
              commands: [],
              tasks: [],
              subagents: [],
              scheduled: 0,
              unnamed: false,
            },
          ],
        })
        await vi.advanceTimersByTimeAsync(0)
        const subQuestion = archiveMod.useArchiveQuestion.getState().question
        expect(subQuestion?.kind).toBe('subSessions')
        subQuestion!.answer({ subSessions: true })
        archiveMod.useArchiveQuestion.setState({ question: null })
        expect(await busyParentFlow).toEqual({ subSessions: true })
        expect(archiveMod.useArchiveQuestion.getState().checkingIds.size).toBe(0)
      } finally {
        archiveMod.resetArchiveConfirmState()
      }
    })

    it('clears pending timers and in-flight archive state when workAtStake rejects', async () => {
      const terminalsGate = deferred<boolean>()
      vi.stubGlobal('window', {
        kettu: {
          client: 'desktop',
          app: { setUnsaved: setUnsavedMock },
          terminals: { running: vi.fn(() => terminalsGate.promise) },
        },
      })

      const sessionsMod = await import('./sessions')
      const archiveMod = await import('@renderer/features/sidebar/archive-confirm-model')
      sessionsMod.useSessionsStore.setState({
        byId: { 's-err': makeSummary('s-err') },
      })
      hostAtMock.mockImplementation((_hostId: string | null, method: string) => {
        if (method === 'sessions.runningWork') return Promise.resolve({ sessions: [] })
        return Promise.resolve(undefined)
      })

      try {
        const pending = archiveMod.confirmArchive(['s-err'])
        await flushMicrotasks()
        await vi.advanceTimersByTimeAsync(archiveMod.ARCHIVE_PENDING_DELAY_MS)
        expect(archiveMod.useArchiveQuestion.getState().pendingIds.has('s-err')).toBe(true)

        terminalsGate.reject(new Error('terminal host down'))
        await expect(pending).rejects.toThrow('terminal host down')

        // Both checkingIds and pendingIds must be completely cleared so future attempts work.
        expect(archiveMod.useArchiveQuestion.getState().checkingIds.size).toBe(0)
        expect(archiveMod.useArchiveQuestion.getState().pendingIds.size).toBe(0)
      } finally {
        archiveMod.resetArchiveConfirmState()
      }
    })
  })

  describe('fail-closed running-work checks for archive and delete (#6911)', () => {
    const makeSummary = (id: string, parentId: string | null = null): SessionSummary => ({
      id,
      agentId: 'claude-code',
      projectPath: '/project',
      scratch: false,
      acpSessionId: null,
      status: 'ready',
      title: `Session ${id}`,
      createdAt: 100,
      updatedAt: 200,
      parentId,
      origin: 'user',
      attention: 'none',
      permissionCount: 0,
      archivedAt: null,
      pinnedAt: null,
      routine: null,
      description: null,
      missing: false,
      branch: null,
      pr: null,
      cache: null,
      model: null,
    })

    it('fails closed in runningWorkOf and workAtStake on RPC errors, timeouts, unsupported hosts, malformed replies, partial host failures, and terminal list errors', async () => {
      const terminalsRunning = vi.fn().mockResolvedValue(false)
      vi.stubGlobal('window', {
        kettu: {
          client: 'desktop',
          app: { setUnsaved: setUnsavedMock },
          terminals: { running: terminalsRunning },
        },
      })

      const sessionsMod = await import('./sessions')
      const runningWorkMod = await import('@renderer/features/sidebar/running-work')
      sessionsMod.useSessionsStore.setState({
        byId: {
          's-local': makeSummary('s-local'),
          's-remote': makeSummary('s-remote'),
          's-remote-child': makeSummary('s-remote-child', 's-remote'),
          's-legacy': makeSummary('s-legacy'),
          's-bad': makeSummary('s-bad'),
        },
      })
      sessionHosts.set('s-remote', 'host-2')
      sessionHosts.set('s-remote-child', 'host-2')
      sessionHosts.set('s-legacy', 'host-old')
      sessionHosts.set('s-bad', 'host-bad')

      // 1. Explicit empty list from host is verified idle.
      hostAtMock.mockResolvedValueOnce({ sessions: [] })
      const empty = await runningWorkMod.workAtStake(['s-local'])
      expect(empty).toEqual({
        items: [],
        failedHosts: [],
        unverifiedSessionIds: [],
        unverified: false,
      })

      // 2. Single-host RPC failure (timeout / network error) marks session and its descendants unverified.
      const timeoutError = new Error('request timed out')
      hostAtMock.mockRejectedValueOnce(timeoutError)
      const failed = await runningWorkMod.workAtStake(['s-remote'])
      expect(failed.unverified).toBe(true)
      expect(failed.items).toEqual([])
      expect(failed.failedHosts).toEqual([
        { hostId: 'host-2', sessionIds: ['s-remote'], error: timeoutError },
      ])
      expect(failed.unverifiedSessionIds).toEqual(['s-remote', 's-remote-child'])

      // 3. Old host without sessions.runningWork (method-not-found rejection) also fails closed.
      const unsupportedError = Object.assign(new Error('Unknown method: sessions.runningWork'), {
        code: 'METHOD_NOT_FOUND',
      })
      hostAtMock.mockRejectedValueOnce(unsupportedError)
      const legacy = await runningWorkMod.runningWorkOf(['s-legacy'])
      expect(legacy.sessions).toEqual([])
      expect(legacy.failures).toEqual([
        { hostId: 'host-old', sessionIds: ['s-legacy'], error: unsupportedError },
      ])

      // 4. Malformed / missing `sessions` payload is treated as a failure, never as idle.
      hostAtMock.mockResolvedValueOnce({})
      const malformed = await runningWorkMod.runningWorkOf(['s-bad'])
      expect(malformed.sessions).toEqual([])
      expect(malformed.failures).toHaveLength(1)
      expect(malformed.failures[0]!.hostId).toBe('host-bad')
      expect(malformed.failures[0]!.sessionIds).toEqual(['s-bad'])

      // 5. Partial multi-host failure preserves confirmed work from healthy hosts AND marks unverified.
      const disconnectError = new Error('host-2 disconnected')
      hostAtMock.mockImplementation((hostId: string | null, method: string) => {
        if (method !== 'sessions.runningWork') return Promise.resolve(undefined)
        if (hostId === null) {
          return Promise.resolve({
            sessions: [
              {
                sessionId: 's-local',
                agentId: 'claude-code',
                title: 'Local',
                turn: false,
                waiting: 0,
                commands: ['pnpm dev'],
                tasks: [],
                subagents: [],
                scheduled: 0,
                unnamed: false,
              },
            ],
          })
        }
        return Promise.reject(disconnectError)
      })
      const partial = await runningWorkMod.workAtStake(['s-local', 's-remote'])
      expect(partial.unverified).toBe(true)
      expect(partial.items.map((item) => item.name)).toEqual(['pnpm dev'])
      expect(partial.failedHosts).toEqual([
        { hostId: 'host-2', sessionIds: ['s-remote'], error: disconnectError },
      ])
      expect(partial.unverifiedSessionIds).toEqual(['s-remote', 's-remote-child'])

      // 6. Terminal list RPC failure marks affected sessions unverified even when agent work is empty.
      terminalsRunning.mockResolvedValue(true)
      terminalsMock.mockRejectedValueOnce(new Error('terminal list failed'))
      hostAtMock.mockResolvedValueOnce({ sessions: [] })
      const terminalFailed = await runningWorkMod.workAtStake(['s-local'])
      expect(terminalFailed.unverified).toBe(true)
      expect(terminalFailed.items).toEqual([])
      expect(terminalFailed.failedHosts).toEqual([])
      expect(terminalFailed.unverifiedSessionIds).toEqual(['s-local'])
    })

    it('requires confirmation in confirmArchive when runningWork fails or partially fails across hosts and sub-session choices', async () => {
      const terminalsRunning = vi.fn().mockResolvedValue(false)
      vi.stubGlobal('window', {
        kettu: {
          client: 'desktop',
          app: { setUnsaved: setUnsavedMock },
          terminals: { running: terminalsRunning },
        },
      })

      const sessionsMod = await import('./sessions')
      const archiveMod = await import('@renderer/features/sidebar/archive-confirm-model')
      sessionsMod.useSessionsStore.setState({
        byId: {
          's-local': { ...makeSummary('s-local'), projectPath: '/repo-a' },
          's-remote': { ...makeSummary('s-remote'), projectPath: '/repo-b' },
          's-parent': { ...makeSummary('s-parent'), projectPath: '/repo-parent' },
          's-child': { ...makeSummary('s-child', 's-parent'), projectPath: '/repo-child' },
        },
      })
      sessionHosts.set('s-remote', 'host-2')

      try {
        // 1. Single session RPC failure must NOT auto-approve; it opens running/unverified dialog.
        hostAtMock.mockRejectedValueOnce(new Error('RPC timeout'))
        const failedFlow = archiveMod.confirmArchive(['s-remote'])
        await vi.advanceTimersByTimeAsync(0)
        const failedQ = archiveMod.useArchiveQuestion.getState().question
        expect(failedQ?.kind).toBe('running')
        if (failedQ?.kind === 'running') {
          expect(failedQ.items).toEqual([])
          expect(failedQ.unverified).toBe(true)
          expect(failedQ.decided).toEqual({ subSessions: true })
        }
        // Cancelling returns null.
        failedQ!.answer(null)
        archiveMod.useArchiveQuestion.setState({ question: null })
        expect(await failedFlow).toBeNull()

        // Confirming explicitly returns the decided archive answer.
        hostAtMock.mockRejectedValueOnce(new Error('Unknown method: sessions.runningWork'))
        const confirmFlow = archiveMod.confirmArchive(['s-remote'])
        await vi.advanceTimersByTimeAsync(0)
        const confirmQ = archiveMod.useArchiveQuestion.getState().question
        expect(confirmQ?.kind).toBe('running')
        confirmQ!.answer({ subSessions: true })
        archiveMod.useArchiveQuestion.setState({ question: null })
        expect(await confirmFlow).toEqual({ subSessions: true })

        // 2. Partial host failure (local idle + remote failed) still requires confirmation.
        hostAtMock.mockImplementation((hostId: string | null, method: string) => {
          if (method !== 'sessions.runningWork') return Promise.resolve(undefined)
          if (hostId === null) return Promise.resolve({ sessions: [] })
          return Promise.reject(new Error('host-2 unreachable'))
        })
        const partialFlow = archiveMod.confirmArchive(['s-local', 's-remote'])
        await vi.advanceTimersByTimeAsync(0)
        const partialQ = archiveMod.useArchiveQuestion.getState().question
        expect(partialQ?.kind).toBe('running')
        if (partialQ?.kind === 'running') {
          expect(partialQ.items).toEqual([])
          expect(partialQ.unverified).toBe(true)
        }
        partialQ!.answer(null)
        archiveMod.useArchiveQuestion.setState({ question: null })
        expect(await partialFlow).toBeNull()

        // 3. Session with sub-sessions + subSessions: true (quick archive / Archive all) must NOT
        // bypass confirmation when runningWork fails.
        hostAtMock.mockRejectedValueOnce(new Error('host disconnected'))
        const allFailedFlow = archiveMod.confirmArchive(['s-parent'], true)
        await vi.advanceTimersByTimeAsync(0)
        const allFailedQ = archiveMod.useArchiveQuestion.getState().question
        expect(allFailedQ?.kind).toBe('subSessions')
        if (allFailedQ?.kind === 'subSessions') {
          expect(allFailedQ.stops).toEqual({ all: false, alone: false })
          expect(allFailedQ.unverified).toEqual({ all: true, alone: true })
          expect(allFailedQ.subSessions).toHaveLength(1)
          expect(allFailedQ.subSessions[0]!.work).toBeNull()
          expect(allFailedQ.subSessions[0]!.unverified).toBe(true)
        }
        allFailedQ!.answer(null)
        archiveMod.useArchiveQuestion.setState({ question: null })
        expect(await allFailedFlow).toBeNull()

        // 4. Session with sub-sessions + subSessions: false ("Archive only this") also fails closed.
        hostAtMock.mockRejectedValueOnce(new Error('host disconnected'))
        const aloneFailedFlow = archiveMod.confirmArchive(['s-parent'], false)
        await vi.advanceTimersByTimeAsync(0)
        const aloneFailedQ = archiveMod.useArchiveQuestion.getState().question
        expect(aloneFailedQ?.kind).toBe('running')
        if (aloneFailedQ?.kind === 'running') {
          expect(aloneFailedQ.items).toEqual([])
          expect(aloneFailedQ.unverified).toBe(true)
          expect(aloneFailedQ.decided).toEqual({ subSessions: false })
        }
        aloneFailedQ!.answer(null)
        archiveMod.useArchiveQuestion.setState({ question: null })
        expect(await aloneFailedFlow).toBeNull()

        // 5. Only child's project terminal list fails: archiving parent alone stays verified idle,
        // while archiving all (subSessions: true) requires confirmation with unverified.alone = false.
        terminalsRunning.mockResolvedValue(true)
        hostAtMock.mockResolvedValue({ sessions: [] })
        terminalsMock.mockImplementation((_method: string, params: { projectPath?: string }) => {
          if (params?.projectPath === '/repo-child') {
            return Promise.reject(new Error('child terminal list failed'))
          }
          return Promise.resolve([])
        })
        expect(await archiveMod.confirmArchive(['s-parent'], false)).toEqual({ subSessions: false })

        const childTermFlow = archiveMod.confirmArchive(['s-parent'], true)
        await vi.advanceTimersByTimeAsync(0)
        const childTermQ = archiveMod.useArchiveQuestion.getState().question
        expect(childTermQ?.kind).toBe('subSessions')
        if (childTermQ?.kind === 'subSessions') {
          expect(childTermQ.stops).toEqual({ all: false, alone: false })
          expect(childTermQ.unverified).toEqual({ all: true, alone: false })
          expect(childTermQ.subSessions[0]!.unverified).toBe(true)
        }
        childTermQ!.answer(null)
        archiveMod.useArchiveQuestion.setState({ question: null })
        expect(await childTermFlow).toBeNull()
      } finally {
        archiveMod.resetArchiveConfirmState()
      }
    })

    it('blocks the delete fast path (canDeleteAtOnce) whenever running work is present, unverified, or failed', async () => {
      const terminalsRunning = vi.fn().mockResolvedValue(false)
      vi.stubGlobal('window', {
        kettu: {
          client: 'desktop',
          app: { setUnsaved: setUnsavedMock },
          terminals: { running: terminalsRunning },
        },
      })

      const sessionsMod = await import('./sessions')
      const runningWorkMod = await import('@renderer/features/sidebar/running-work')
      const menuModelMod = await import('@renderer/features/sidebar/session-menu-model')
      sessionsMod.useSessionsStore.setState({
        byId: {
          's-local': makeSummary('s-local'),
          's-remote': makeSummary('s-remote'),
        },
      })
      sessionHosts.set('s-remote', 'host-2')

      // Confirmed empty work + clean folder + no children allows quick delete.
      hostAtMock.mockResolvedValueOnce({ sessions: [] })
      const confirmedEmpty = await runningWorkMod.workAtStake(['s-local'])
      expect(menuModelMod.canDeleteAtOnce([0], false, confirmedEmpty)).toBe(true)

      // RPC failure / timeout / unsupported host blocks quick delete even with clean folders.
      hostAtMock.mockRejectedValueOnce(new Error('sessions.runningWork failed'))
      const failedWork = await runningWorkMod.workAtStake(['s-remote'])
      expect(failedWork.items).toEqual([])
      expect(failedWork.unverified).toBe(true)
      expect(menuModelMod.canDeleteAtOnce([0], false, failedWork)).toBe(false)

      // Partial host failure (local idle + remote failed) blocks quick delete.
      hostAtMock.mockImplementation((hostId: string | null, method: string) => {
        if (method !== 'sessions.runningWork') return Promise.resolve(undefined)
        if (hostId === null) return Promise.resolve({ sessions: [] })
        return Promise.reject(new Error('remote timeout'))
      })
      const partialWork = await runningWorkMod.workAtStake(['s-local', 's-remote'])
      expect(partialWork.unverified).toBe(true)
      expect(menuModelMod.canDeleteAtOnce([0, 0], false, partialWork)).toBe(false)

      // Confirmed running work blocks quick delete.
      hostAtMock.mockResolvedValueOnce({
        sessions: [
          {
            sessionId: 's-local',
            agentId: 'claude-code',
            title: 'Local',
            turn: true,
            waiting: 0,
            commands: [],
            tasks: [],
            subagents: [],
            scheduled: 0,
            unnamed: false,
          },
        ],
      })
      const busyWork = await runningWorkMod.workAtStake(['s-local'])
      expect(menuModelMod.canDeleteAtOnce([0], false, busyWork)).toBe(false)

      // Null fallback when workAtStake rejects unexpectedly also blocks quick delete.
      expect(menuModelMod.canDeleteAtOnce([0], false, null)).toBe(false)

      // Terminal list failure blocks quick delete even when agent runningWork succeeded empty.
      terminalsRunning.mockResolvedValue(true)
      hostAtMock.mockResolvedValueOnce({ sessions: [] })
      terminalsMock.mockRejectedValueOnce(new Error('terminal host unreachable'))
      const terminalFailed = await runningWorkMod.workAtStake(['s-local'])
      expect(terminalFailed.unverified).toBe(true)
      expect(menuModelMod.canDeleteAtOnce([0], false, terminalFailed)).toBe(false)
    })
  })

  describe('batch archive finished running-terminal guards (#7541)', () => {
    const makeSummary = (id: string, overrides: Partial<SessionSummary> = {}): SessionSummary => ({
      id,
      agentId: 'claude-code',
      projectPath: '/project',
      scratch: false,
      acpSessionId: null,
      status: 'ready',
      title: `Session ${id}`,
      createdAt: 100,
      updatedAt: 200,
      parentId: null,
      origin: 'user',
      attention: 'none',
      permissionCount: 0,
      archivedAt: null,
      pinnedAt: null,
      routine: null,
      description: null,
      missing: false,
      branch: null,
      pr: null,
      cache: null,
      model: null,
      lastTurn: { reason: 'end_turn', endedAt: 190, workedMs: 500 },
      stillRunning: null,
      ...overrides,
    })

    const makeTerminal = (
      id: string,
      sessionId: string | null,
      overrides: Partial<import('@renderer/stores/terminals').TerminalState> = {},
    ): import('@renderer/stores/terminals').TerminalState => ({
      id,
      projectPath: '/project',
      sessionId,
      owner: null,
      agentAllowed: false,
      control: { kind: 'idle' },
      waiting: null,
      shell: 'zsh',
      title: 'build',
      name: 'build',
      namedBy: null,
      busy: true,
      exitCode: null,
      createdAt: 100,
      activity: false,
      stale: false,
      localUrl: null,
      ...overrides,
    })

    const fakeT = ((key: string, params?: Record<string, unknown>) =>
      params
        ? `${key}:${JSON.stringify(params)}`
        : key) as unknown as import('i18next').TFunction<'sidebar'>

    it('archives confirmed-idle sessions and skips sessions with busy local terminals or busy descendant terminals', async () => {
      const terminalsRunning = vi.fn().mockResolvedValue(true)
      vi.stubGlobal('window', {
        kettu: {
          client: 'desktop',
          app: { setUnsaved: setUnsavedMock },
          terminals: { running: terminalsRunning },
        },
      })

      const sessionsMod = await import('./sessions')
      const terminalsMod = await import('./terminals')
      const archiveFinishedMod = await import('@renderer/features/sidebar/archive-finished')

      sessionsMod.useSessionsStore.setState({
        byId: {
          's-idle': makeSummary('s-idle', { projectPath: '/repo-idle' }),
          's-exited-term': makeSummary('s-exited-term', { projectPath: '/repo-idle' }),
          's-busy': makeSummary('s-busy', { projectPath: '/repo-busy' }),
          's-parent': makeSummary('s-parent', { projectPath: '/repo-tree' }),
          's-child': makeSummary('s-child', {
            parentId: 's-parent',
            projectPath: '/repo-tree',
          }),
        },
      })

      terminalsMod.useTerminalsStore.setState({
        byId: {
          't-exited': makeTerminal('t-exited', 's-exited-term', {
            projectPath: '/repo-idle',
            busy: false,
            exitCode: 0,
          }),
          't-stale': makeTerminal('t-stale', 's-idle', {
            projectPath: '/repo-idle',
            busy: true,
            stale: true,
          }),
          't-busy': makeTerminal('t-busy', 's-busy', {
            projectPath: '/repo-busy',
            busy: true,
            exitCode: null,
            stale: false,
          }),
          't-child-busy': makeTerminal('t-child-busy', 's-child', {
            projectPath: '/repo-tree',
            busy: true,
            exitCode: null,
            stale: false,
          }),
        },
      })

      const archivedCalls: string[] = []
      const unarchivedCalls: string[] = []
      hostAtMock.mockImplementation((_hostId: string | null, method: string) => {
        if (method === 'sessions.runningWork') return Promise.resolve({ sessions: [] })
        return Promise.resolve(undefined)
      })
      terminalsMock.mockResolvedValue([])
      hostMock.mockImplementation((method: string, params: { sessionId?: string }) => {
        if (method === 'sessions.archive' && params?.sessionId) {
          archivedCalls.push(params.sessionId)
          return Promise.resolve(undefined)
        }
        if (method === 'sessions.unarchive' && params?.sessionId) {
          unarchivedCalls.push(params.sessionId)
          return Promise.resolve(undefined)
        }
        return Promise.resolve(undefined)
      })

      try {
        // 1. Single session with busy terminal: never calls sessions.archive and warns user.
        archiveFinishedMod.archiveFinishedSessions(['s-busy'], fakeT)
        await vi.advanceTimersByTimeAsync(0)
        await flushMicrotasks()
        expect(archivedCalls).toEqual([])
        expect(toastMock).toHaveBeenCalledTimes(1)
        expect(toastMock.mock.calls[0]![0]).toBe('project.archivedFinishedSkippedOnly:{"count":1}')
        expect(toastMock.mock.calls[0]![2]).toEqual({ tone: 'warning' })

        // 2. Mixed batch: idle & exited-terminal sessions archive; busy-terminal session and
        // parent whose child has a busy terminal are both skipped.
        toastMock.mockClear()
        archiveFinishedMod.archiveFinishedSessions(
          ['s-idle', 's-exited-term', 's-busy', 's-parent'],
          fakeT,
        )
        await vi.advanceTimersByTimeAsync(0)
        await flushMicrotasks()
        expect(archivedCalls).toEqual(['s-idle', 's-exited-term'])
        expect(toastMock).toHaveBeenCalledTimes(1)
        expect(toastMock.mock.calls[0]![0]).toBe(
          'project.archivedFinishedWithSkipped:{"count":2,"skipped":2}',
        )
        expect(toastMock.mock.calls[0]![2]).toEqual({ tone: 'warning' })

        // Clicking Undo only unarchives the sessions that were actually archived.
        const undoAction = toastMock.mock.calls[0]![1] as { onClick: () => void }
        undoAction.onClick()
        await flushMicrotasks()
        expect(unarchivedCalls).toEqual(['s-idle', 's-exited-term'])
      } finally {
        archiveFinishedMod.resetArchiveFinishedState()
      }
    })

    it('loads worktree and remote-host terminals and fails closed on runningWork, terminal list, and running() errors', async () => {
      const terminalsRunning = vi.fn().mockResolvedValue(true)
      vi.stubGlobal('window', {
        kettu: {
          client: 'desktop',
          app: { setUnsaved: setUnsavedMock },
          terminals: { running: terminalsRunning },
        },
      })

      const sessionsMod = await import('./sessions')
      const hostsMod = await import('./hosts')
      const archiveFinishedMod = await import('@renderer/features/sidebar/archive-finished')

      hostsMod.noteTerminalHosts([
        {
          id: 'host-2',
          name: 'Remote Mac',
          connection: { state: 'online', via: 'direct', terminal: true },
        },
      ] as unknown as import('@shared/remote/hosts').HostStatus[])

      sessionsMod.useSessionsStore.setState({
        byId: {
          's-local-ok': makeSummary('s-local-ok', { projectPath: '/repo-ok' }),
          's-local-retry': makeSummary('s-local-retry', { projectPath: '/repo-retry' }),
          's-worktree': makeSummary('s-worktree', {
            projectPath: '/repo-main',
            worktree: {
              path: '/repo-wt/feat-7541',
              branch: 'feat/7541',
              base: 'dev',
              baseOid: 'abc1234',
              state: 'ready',
            },
          }),
          's-remote-busy': makeSummary('s-remote-busy', {
            projectPath: 'kettu-host:host-2:/remote/repo-busy',
          }),
          's-remote-fail': makeSummary('s-remote-fail', {
            projectPath: 'kettu-host:host-3:/remote/repo-fail',
          }),
          's-term-err': makeSummary('s-term-err', { projectPath: '/repo-term-err' }),
          's-term-bad': makeSummary('s-term-bad', { projectPath: '/repo-term-bad' }),
        },
      })
      sessionHosts.set('s-remote-busy', 'host-2')
      sessionHosts.set('s-remote-fail', 'host-3')

      const archivedCalls: string[] = []
      hostMock.mockImplementation((method: string, params: { sessionId?: string }) => {
        if (method === 'sessions.archive' && params?.sessionId) {
          archivedCalls.push(params.sessionId)
        }
        return Promise.resolve(undefined)
      })
      hostAtMock.mockImplementation((hostId: string | null, method: string) => {
        if (method !== 'sessions.runningWork') return Promise.resolve(undefined)
        if (hostId === 'host-3') return Promise.reject(new Error('host-3 timed out'))
        return Promise.resolve({ sessions: [] })
      })
      terminalsMock.mockImplementation((_method: string, params: { projectPath?: string }) => {
        if (params?.projectPath === '/repo-wt/feat-7541') {
          return Promise.resolve([
            makeTerminal('t-wt', 's-worktree', {
              projectPath: '/repo-wt/feat-7541',
              name: 'vite build',
            }),
          ])
        }
        if (params?.projectPath === 'kettu-host:host-2:/remote/repo-busy') {
          terminalHosts.set('t-remote', 'host-2')
          return Promise.resolve([
            makeTerminal('t-remote', 's-remote-busy', {
              projectPath: 'kettu-host:host-2:/remote/repo-busy',
              name: 'cargo test',
            }),
          ])
        }
        if (params?.projectPath === '/repo-term-err') {
          return Promise.reject(new Error('terminal list failed'))
        }
        if (params?.projectPath === '/repo-term-bad') {
          return Promise.resolve('not-an-array')
        }
        return Promise.resolve([])
      })

      try {
        archiveFinishedMod.archiveFinishedSessions(
          [
            's-local-ok',
            's-worktree',
            's-remote-busy',
            's-remote-fail',
            's-term-err',
            's-term-bad',
          ],
          fakeT,
        )
        await vi.advanceTimersByTimeAsync(0)
        await flushMicrotasks()

        // Only the verified idle local session is archived; worktree busy terminal, remote busy
        // terminal, failed remote host, failed terminal list, and malformed terminal list all skip.
        expect(archivedCalls).toEqual(['s-local-ok'])
        expect(toastMock).toHaveBeenCalledTimes(1)
        expect(toastMock.mock.calls[0]![0]).toBe(
          'project.archivedFinishedWithSkipped:{"count":1,"skipped":5}',
        )

        // When window.kettu.terminals.running() itself rejects, fail closed and release the guard
        // so a subsequent retry succeeds once the terminal host recovers.
        archivedCalls.length = 0
        toastMock.mockClear()
        terminalsRunning.mockRejectedValueOnce(new Error('terminal host crashed'))
        archiveFinishedMod.archiveFinishedSessions(['s-local-retry'], fakeT)
        await vi.advanceTimersByTimeAsync(0)
        await flushMicrotasks()
        expect(archivedCalls).toEqual([])
        expect(toastMock).toHaveBeenCalledWith('terminal host crashed', undefined, {
          tone: 'warning',
        })

        // Retry after recovery works cleanly (inFlightFinished was released).
        toastMock.mockClear()
        terminalsRunning.mockResolvedValueOnce(false)
        archiveFinishedMod.archiveFinishedSessions(['s-local-retry'], fakeT)
        await vi.advanceTimersByTimeAsync(0)
        await flushMicrotasks()
        expect(archivedCalls).toEqual(['s-local-retry'])
        expect(toastMock.mock.calls[0]![0]).toBe('project.archivedFinished:{"count":1}')

        // A session missing from useSessionsStore.byId cannot have its terminals verified and
        // must fail closed instead of being archived as idle.
        archivedCalls.length = 0
        toastMock.mockClear()
        archiveFinishedMod.archiveFinishedSessions(['s-missing-from-store'], fakeT)
        await vi.advanceTimersByTimeAsync(0)
        await flushMicrotasks()
        expect(archivedCalls).toEqual([])
        expect(toastMock.mock.calls[0]![0]).toBe('project.archivedFinishedSkippedOnly:{"count":1}')
      } finally {
        archiveFinishedMod.resetArchiveFinishedState()
        hostsMod.noteTerminalHosts([])
      }
    })

    it('fails closed on unseen host descendants and guards homologous Activity and Session Family batch archives', async () => {
      const terminalsRunning = vi.fn().mockResolvedValue(true)
      vi.stubGlobal('window', {
        kettu: {
          client: 'desktop',
          app: { setUnsaved: setUnsavedMock },
          terminals: { running: terminalsRunning },
        },
      })

      const sessionsMod = await import('./sessions')
      const terminalsMod = await import('./terminals')
      const actionsMod = await import('@renderer/app/actions')
      const archiveFinishedMod = await import('@renderer/features/sidebar/archive-finished')

      sessionsMod.useSessionsStore.setState({
        byId: {
          's-local-a': makeSummary('s-local-a', { projectPath: '/repo-a' }),
          's-remote-ok': makeSummary('s-remote-ok', {
            projectPath: 'kettu-host:host-2:/remote/ok',
          }),
          'fam-root': makeSummary('fam-root', { projectPath: '/repo-fam' }),
          'fam-idle': makeSummary('fam-idle', {
            parentId: 'fam-root',
            projectPath: '/repo-fam',
          }),
          'fam-busy': makeSummary('fam-busy', {
            parentId: 'fam-root',
            projectPath: '/repo-fam',
          }),
        },
      })
      sessionHosts.set('s-remote-ok', 'host-2')

      // 1. Unseen descendant runningWork on local host blocks local candidates while keeping
      // verified remote candidates archivable.
      hostAtMock.mockImplementation((hostId: string | null, method: string) => {
        if (method !== 'sessions.runningWork') return Promise.resolve(undefined)
        if (hostId === null) {
          return Promise.resolve({
            sessions: [
              {
                sessionId: 'unseen-child-on-local',
                agentId: 'claude-code',
                title: 'New child',
                turn: true,
                waiting: 0,
                commands: [],
                tasks: [],
                subagents: [],
                scheduled: 0,
                unnamed: false,
              },
            ],
          })
        }
        return Promise.resolve({ sessions: [] })
      })
      terminalsMock.mockResolvedValue([])

      const filtered = await archiveFinishedMod.filterArchivableFinishedSessions([
        's-local-a',
        's-remote-ok',
      ])
      expect(filtered).toEqual({
        archivable: ['s-remote-ok'],
        skipped: ['s-local-a'],
        checkError: null,
      })

      // 2. Activity View batch archive skips sessions with busy terminals while still archiving
      // verified idle sessions and completed workflow tasks.
      terminalsMod.useTerminalsStore.setState({
        byId: {
          't-fam-busy': makeTerminal('t-fam-busy', 'fam-busy', {
            projectPath: '/repo-fam',
            busy: true,
            exitCode: null,
            stale: false,
          }),
        },
      })
      hostAtMock.mockImplementation((_hostId: string | null, method: string) => {
        if (method === 'sessions.runningWork') return Promise.resolve({ sessions: [] })
        return Promise.resolve(undefined)
      })
      const archivedSessions: string[] = []
      const archivedTasks: string[] = []
      hostMock.mockImplementation((method: string, params: { sessionId?: string }) => {
        if (method === 'sessions.archive' && params?.sessionId) {
          archivedSessions.push(params.sessionId)
        }
        return Promise.resolve(undefined)
      })

      try {
        await archiveFinishedMod.archiveCompletedActivityBatch({
          sessionIds: ['s-local-a', 'fam-busy'],
          taskIds: ['task-1'],
          archiveTask: async (id) => {
            archivedTasks.push(id)
          },
          unarchiveTask: async () => undefined,
          t: fakeT,
        })
        expect(archivedSessions).toEqual(['s-local-a'])
        expect(archivedTasks).toEqual(['task-1'])
        expect(toastMock.mock.calls.at(-1)?.[0]).toBe(
          'activity.archivedCompletedWithSkipped:{"count":2,"skipped":1}',
        )

        // 3. Session Family batch archive excludes sub-sessions with busy terminals before calling
        // sessions.archiveCompletedSubsessions.
        const familyRpcParams: unknown[] = []
        hostAtMock.mockImplementation((_hostId: string | null, method: string, params: unknown) => {
          if (method === 'sessions.archiveCompletedSubsessions') {
            familyRpcParams.push(params)
            return Promise.resolve({
              archived: [{ id: 'fam-idle', title: 'Session fam-idle' }],
              skipped: [{ id: 'fam-busy', title: 'Session fam-busy', reason: 'excluded' }],
            })
          }
          return Promise.resolve(undefined)
        })

        const familyRes = await actionsMod.archiveCompletedSubsessions('fam-root', {
          includeFailed: true,
          excludeIds: ['fam-root'],
          candidateIds: ['fam-idle', 'fam-busy'],
        })
        expect(familyRpcParams).toEqual([
          {
            sessionId: 'fam-root',
            includeFailed: true,
            excludeIds: ['fam-root', 'fam-busy'],
          },
        ])
        expect(familyRes.archived).toEqual([{ id: 'fam-idle', title: 'Session fam-idle' }])
        expect(familyRes.skippedForTerminals).toBe(1)

        // 4. Session Family fails closed without calling host RPC when terminal listing fails for
        // the family project.
        familyRpcParams.length = 0
        terminalsMock.mockRejectedValueOnce(new Error('terminal list down'))
        const unverifiedFamily = await actionsMod.archiveCompletedSubsessions('fam-root', {
          includeFailed: true,
          excludeIds: ['fam-root'],
          candidateIds: ['fam-idle', 'fam-busy'],
        })
        expect(familyRpcParams).toEqual([])
        expect(unverifiedFamily.archived).toEqual([])
        expect(unverifiedFamily.skippedForTerminals).toBe(2)
      } finally {
        archiveFinishedMod.resetArchiveFinishedState()
      }
    })

    it('guards overlapping batch archive triggers and skips sessions under an active confirmArchive flow', async () => {
      const terminalsRunning = vi.fn().mockResolvedValue(false)
      vi.stubGlobal('window', {
        kettu: {
          client: 'desktop',
          app: { setUnsaved: setUnsavedMock },
          terminals: { running: terminalsRunning },
        },
      })

      const sessionsMod = await import('./sessions')
      const confirmMod = await import('@renderer/features/sidebar/archive-confirm-model')
      const archiveFinishedMod = await import('@renderer/features/sidebar/archive-finished')

      sessionsMod.useSessionsStore.setState({
        byId: {
          's-dup': makeSummary('s-dup', { projectPath: '/repo-dup' }),
          's-confirming': makeSummary('s-confirming', { projectPath: '/repo-dup' }),
        },
      })

      const confirmGate = deferred<{ sessions: import('@shared/agent-host').RunningWork[] }>()
      const batchGate = deferred<{ sessions: import('@shared/agent-host').RunningWork[] }>()
      const runningWorkCalls: string[][] = []
      hostAtMock.mockImplementation((_hostId: string | null, method: string, params: unknown) => {
        if (method !== 'sessions.runningWork') return Promise.resolve(undefined)
        const ids = (params as { sessionIds: string[] }).sessionIds
        runningWorkCalls.push(ids)
        if (ids.includes('s-confirming')) return confirmGate.promise
        return batchGate.promise
      })

      const archivedCalls: string[] = []
      hostMock.mockImplementation((method: string, params: { sessionId?: string }) => {
        if (method === 'sessions.archive' && params?.sessionId) {
          archivedCalls.push(params.sessionId)
        }
        return Promise.resolve(undefined)
      })

      try {
        // Start single-session confirmArchive on s-confirming first.
        const confirmFlow = confirmMod.confirmArchive(['s-confirming'])
        await flushMicrotasks()

        // Trigger batch archive twice in a row with both sessions: s-confirming is excluded by
        // active confirmArchive, and the second overlapping batch call sends no duplicate RPC.
        archiveFinishedMod.archiveFinishedSessions(['s-dup', 's-confirming'], fakeT)
        archiveFinishedMod.archiveFinishedSessions(['s-dup', 's-confirming'], fakeT)
        await flushMicrotasks()
        expect(runningWorkCalls).toEqual([['s-confirming'], ['s-dup']])

        batchGate.resolve({ sessions: [] })
        await vi.advanceTimersByTimeAsync(0)
        await flushMicrotasks()
        expect(archivedCalls).toEqual(['s-dup'])

        confirmGate.resolve({ sessions: [] })
        expect(await confirmFlow).toEqual({ subSessions: true })
      } finally {
        confirmMod.resetArchiveConfirmState()
        archiveFinishedMod.resetArchiveFinishedState()
      }
    })
  })

  describe('config sync master_key_exists auto-refresh and key replacement cache invalidation (#6405)', () => {
    function makeSyncState(
      overrides: Partial<import('@shared/config-sync').ConfigSyncState> = {},
    ): import('@shared/config-sync').ConfigSyncState {
      return {
        enabled: false,
        status: 'disabled',
        plan: 'pro',
        cloudOff: false,
        keyInitialized: false,
        keyFingerprint: null,
        lastKeyVerifiedAt: null,
        lastSyncAt: null,
        vaultGeneration: 1,
        objectCount: 0,
        syncedDomainCount: 12,
        usedBytes: 0,
        quotaBytes: 20 * 1024 * 1024 * 1024,
        coreDomains: {
          settings: true,
          themes: true,
          skills: true,
          mcp: true,
          workflows: true,
          'commands-roles': true,
          plugins: true,
          memory: true,
          secrets: true,
          'hosts-network': true,
          'tasks-board': true,
          'client-prefs': true,
        },
        optionalDomains: {
          botPersonas: true,
          routines: true,
          sshBookmarks: true,
          modelProviders: true,
        },
        backendId: 'kettu-cloud',
        availableBackends: [
          { id: 'kettu-cloud', name: 'Kettu Cloud', kind: 'official', requiresPro: false },
        ],
        relayPushEnabled: true,
        autoTrustPairedKeyHandoff: true,
        requireExecutableGate: false,
        pendingApprovals: [],
        conflicts: [],
        snapshots: [],
        maxSnapshots: 10,
        handoff: null,
        onlinePeers: [],
        managePlanUrl: 'https://www.kettu.sh/pricing',
        error: null,
        ...overrides,
      }
    }

    it('auto-refreshes state and switches page mode to active when enableFresh hits master_key_exists', async () => {
      const { SYNC_MASTER_KEY_EXISTS_MESSAGE } = await import('@shared/config-sync')
      const refreshedState = makeSyncState({
        enabled: false,
        status: 'disabled',
        keyInitialized: true,
        keyFingerprint: 'aa11bb22cc33dd44',
      })
      const enableFreshMock = vi.fn(async () => {
        throw new Error(SYNC_MASTER_KEY_EXISTS_MESSAGE)
      })
      const getStateMock = vi.fn(async () => refreshedState)

      vi.stubGlobal('window', {
        kettu: {
          client: 'desktop',
          app: { setUnsaved: setUnsavedMock },
          configSync: {
            enableFresh: enableFreshMock,
            getState: getStateMock,
            onChange: vi.fn(() => () => {}),
          },
        },
      })

      const syncMod = await import('./config-sync')
      syncMod.useConfigSyncStore.setState({
        state: makeSyncState({ enabled: false, keyInitialized: false }),
        loaded: true,
        busy: null,
        actionError: null,
        actionErrorFor: null,
        latestRecovery: null,
      })

      expect(syncMod.resolveSyncPageMode(syncMod.useConfigSyncStore.getState().state)).toBe(
        'onboarding',
      )

      await expect(syncMod.useConfigSyncStore.getState().enableFresh()).rejects.toThrow(
        SYNC_MASTER_KEY_EXISTS_MESSAGE,
      )

      expect(getStateMock).toHaveBeenCalledTimes(1)
      const after = syncMod.useConfigSyncStore.getState()
      expect(after.busy).toBeNull()
      expect(after.actionError).toBeNull()
      expect(after.actionErrorFor).toBeNull()
      expect(after.latestRecovery).toBeNull()
      expect(after.state?.keyInitialized).toBe(true)
      expect(syncMod.resolveSyncPageMode(after.state)).toBe('active')
    })

    it('clears cached latestRecovery when replacing the local master key via restoreWithRecoveryCode or fingerprint change', async () => {
      const replacedState = makeSyncState({
        enabled: true,
        status: 'idle',
        keyInitialized: true,
        keyFingerprint: '9988776655443322',
      })
      const restoreMock = vi.fn(async () => replacedState)
      const getStateMock = vi.fn(async () =>
        makeSyncState({
          enabled: true,
          status: 'idle',
          keyInitialized: true,
          keyFingerprint: '0011223344556677',
        }),
      )

      vi.stubGlobal('window', {
        kettu: {
          client: 'desktop',
          app: { setUnsaved: setUnsavedMock },
          configSync: {
            restoreWithRecoveryCode: restoreMock,
            getState: getStateMock,
            onChange: vi.fn(() => () => {}),
          },
        },
      })

      const syncMod = await import('./config-sync')
      const oldRecovery = {
        recoveryCode: 'KTSK-OLD1-OLD2-OLD3',
        segments: ['KTSK', 'OLD1', 'OLD2', 'OLD3'],
        fingerprint: 'aa11bb22cc33dd44',
        verifiedAt: 1_700_000_000_000,
      }
      syncMod.useConfigSyncStore.setState({
        state: makeSyncState({
          enabled: false,
          keyInitialized: true,
          keyFingerprint: oldRecovery.fingerprint,
        }),
        loaded: true,
        busy: null,
        actionError: null,
        actionErrorFor: null,
        latestRecovery: oldRecovery,
      })

      await syncMod.useConfigSyncStore.getState().restoreWithRecoveryCode('KTSK-NEW1-NEW2-NEW3')
      expect(restoreMock).toHaveBeenCalledWith('KTSK-NEW1-NEW2-NEW3')
      expect(syncMod.useConfigSyncStore.getState().latestRecovery).toBeNull()
      expect(syncMod.useConfigSyncStore.getState().state?.keyFingerprint).toBe('9988776655443322')

      // Refresh also drops cached recovery if the local key fingerprint rotated externally.
      syncMod.useConfigSyncStore.setState({
        latestRecovery: { ...oldRecovery, fingerprint: '9988776655443322' },
      })
      await syncMod.useConfigSyncStore.getState().refresh()
      expect(syncMod.useConfigSyncStore.getState().latestRecovery).toBeNull()
      expect(syncMod.useConfigSyncStore.getState().state?.keyFingerprint).toBe('0011223344556677')
    })

    it('tracks handoffRole on openKey and clears dialog-scoped errors when closing sync dialogs', async () => {
      const syncMod = await import('./config-sync')
      syncMod.useConfigSyncStore.setState({
        state: makeSyncState({ enabled: false, keyInitialized: true }),
        loaded: true,
        actionError: 'Invalid recovery code checksum',
        actionErrorFor: 'restore-code',
      })

      syncMod.useSyncDialogStore.getState().openKey('handoff')
      expect(syncMod.useSyncDialogStore.getState().dialog).toEqual({
        kind: 'key',
        mode: 'handoff',
        handoffRole: 'send',
      })

      syncMod.useSyncDialogStore.getState().close()
      expect(syncMod.useSyncDialogStore.getState().dialog).toBeNull()
      expect(syncMod.useConfigSyncStore.getState().actionError).toBeNull()

      syncMod.useConfigSyncStore.setState({
        state: makeSyncState({ enabled: false, keyInitialized: false }),
        actionError: 'Network offline',
        actionErrorFor: 'sync-now',
      })
      syncMod.useSyncDialogStore.getState().openKey('handoff')
      expect(syncMod.useSyncDialogStore.getState().dialog).toEqual({
        kind: 'key',
        mode: 'handoff',
        handoffRole: 'receive',
      })
      syncMod.useSyncDialogStore.getState().close()
      // Non-dialog errors remain intact when closing a dialog.
      expect(syncMod.useConfigSyncStore.getState().actionError).toBe('Network offline')
    })
  })

  describe('marketplace connections null-state push and OAuth install flow (#7554)', () => {
    const makeOAuthCatalogServer = (
      id = 'io.github.github/github-mcp-server',
    ): import('@shared/marketplace').CatalogServer => ({
      id,
      title: 'GitHub',
      publisher: 'github',
      official: true,
      description: 'GitHub MCP server',
      version: '1.0.0',
      updated: null,
      repository: null,
      website: 'https://github.com',
      brand: 'github',
      spec: {
        type: 'http',
        transport: 'streamable-http',
        url: 'https://api.githubcopilot.com/mcp/',
        headers: [],
        oauth: { flow: 'browser' },
      },
    })

    it('initializes connections on marketConnectionChanged when null without marking connectionsLoaded and keeps visitAuxiliary eligible', async () => {
      vi.setSystemTime(0)
      const marketMod = await import('./marketplace')

      const snapshot = deferred<import('@shared/marketplace').MarketConnections>()
      const calls: string[] = []
      const remoteRequest = vi.fn((method: string) => {
        calls.push(method)
        if (method === 'market.connections') return snapshot.promise
        if (method === 'market.mcpChecks') return Promise.resolve({})
        if (method === 'market.mcpToolChanges') return Promise.resolve([])
        if (method === 'market.discoverMcp') return Promise.resolve({ servers: [], agents: [] })
        if (method === 'market.mcpTerminal') return Promise.resolve([])
        return Promise.resolve(undefined)
      })
      const remoteStore = marketMod.createMarketplaceStore(
        remoteRequest as unknown as import('@renderer/lib/host').HostRequest,
        vi.fn().mockResolvedValue({}),
      )

      expect(remoteStore.getState().connections).toBeNull()
      expect(remoteStore.getState().connectionsLoaded).toBe(false)

      marketMod.marketConnectionChanged(
        {
          type: 'market.connectionChanged',
          serverId: 'io.github.github/github-mcp-server',
          connection: { state: 'connected', account: 'octocat' },
          loginId: 'login-null-init',
        },
        remoteStore,
      )

      // The pushed server state is visible immediately, while full snapshot load remains pending.
      expect(remoteStore.getState().connections).toEqual({
        'io.github.github/github-mcp-server': { state: 'connected', account: 'octocat' },
      })
      expect(remoteStore.getState().connectionsLoaded).toBe(false)

      // visitAuxiliary still fetches market.connections even when Date.now() is 0.
      remoteStore.getState().visitAuxiliary()
      expect(calls).toContain('market.connections')

      snapshot.resolve({
        'io.github.github/github-mcp-server': { state: 'connected', account: 'octocat' },
        'app.linear/mcp': { state: 'disconnected' },
      })
      await flushMicrotasks()

      expect(remoteStore.getState().connectionsLoaded).toBe(true)
      expect(remoteStore.getState().connectionsError).toBeNull()
      expect(remoteStore.getState().connections).toEqual({
        'io.github.github/github-mcp-server': { state: 'connected', account: 'octocat' },
        'app.linear/mcp': { state: 'disconnected' },
      })
    })

    it('preserves newer pushed connection updates over an in-flight loadConnections snapshot and keeps them on load error', async () => {
      const marketMod = await import('./marketplace')

      const read1 = deferred<import('@shared/marketplace').MarketConnections>()
      const read2 = deferred<import('@shared/marketplace').MarketConnections>()
      const read3 = deferred<import('@shared/marketplace').MarketConnections>()
      let readCount = 0

      const remoteRequest = vi.fn((method: string) => {
        if (method === 'market.connections') {
          readCount++
          if (readCount === 1) return read1.promise
          if (readCount === 2) return read2.promise
          return read3.promise
        }
        return Promise.resolve(undefined)
      })
      const remoteStore = marketMod.createMarketplaceStore(
        remoteRequest as unknown as import('@renderer/lib/host').HostRequest,
        vi.fn().mockResolvedValue({}),
      )

      // Start read1 while connections is still null, then receive newer pushes mid-flight.
      const pendingRead1 = remoteStore.getState().loadConnections()
      marketMod.marketConnectionChanged(
        {
          type: 'market.connectionChanged',
          serverId: 'server-a',
          connection: { state: 'connected', account: 'alice' },
        },
        remoteStore,
      )
      remoteStore.getState().putConnection('server-b', { state: 'disconnected' })

      // Stale snapshot must not overwrite server-a or server-b, while still adding server-c.
      read1.resolve({
        'server-a': { state: 'disconnected' },
        'server-b': { state: 'connected', account: 'stale-bob' },
        'server-c': { state: 'connected', account: 'carol' },
      })
      await pendingRead1

      expect(remoteStore.getState().connectionsLoaded).toBe(true)
      expect(remoteStore.getState().connections).toEqual({
        'server-a': { state: 'connected', account: 'alice' },
        'server-b': { state: 'disconnected' },
        'server-c': { state: 'connected', account: 'carol' },
      })

      // A later snapshot started after those pushes is authoritative (uninstalled server-a is dropped).
      const pendingRead2 = remoteStore.getState().loadConnections()
      read2.resolve({
        'server-b': { state: 'disconnected' },
        'server-c': { state: 'connected', account: 'carol' },
      })
      await pendingRead2

      expect(remoteStore.getState().connections).toEqual({
        'server-b': { state: 'disconnected' },
        'server-c': { state: 'connected', account: 'carol' },
      })

      // A failing read on a fresh store keeps pushed connection entries and leaves connectionsLoaded false.
      const freshStore = marketMod.createMarketplaceStore(
        vi.fn().mockImplementation((method: string) => {
          if (method === 'market.connections') return read3.promise
          return Promise.resolve(undefined)
        }) as unknown as import('@renderer/lib/host').HostRequest,
        vi.fn().mockResolvedValue({}),
      )
      freshStore.getState().putConnection('server-z', { state: 'connected', account: 'zoe' })
      const pendingRead3 = freshStore.getState().loadConnections()
      read3.reject(new Error('host offline'))
      await pendingRead3

      expect(freshStore.getState().connectionsLoaded).toBe(false)
      expect(freshStore.getState().connectionsError).toBe('host offline')
      expect(freshStore.getState().connections).toEqual({
        'server-z': { state: 'connected', account: 'zoe' },
      })
    })

    it('advances single-host remote OAuth install from Connecting… to ready when connections starts null and pins submittedHostId', async () => {
      vi.doMock('@renderer/components/ui/toast', () => ({ toast: vi.fn() }))
      try {
        const { create } = await import('zustand')
        const { DEFAULT_SETTINGS, applyListEdit } = await import('@shared/settings')
        const marketMod = await import('./marketplace')
        const actionsMod = await import('@renderer/features/marketplace/actions')
        const dialogStateMod = await import('@renderer/features/marketplace/install-dialog-state')

        const server = makeOAuthCatalogServer()
        const connectDeferred = deferred<import('@shared/marketplace').ConnectStart>()
        const connectParams: unknown[] = []
        const remoteRequest = vi.fn((method: string, params?: unknown) => {
          if (method === 'market.connect') {
            connectParams.push(params)
            return connectDeferred.promise
          }
          if (method === 'market.checkMcp' || method === 'market.disconnect') {
            return Promise.resolve(undefined)
          }
          return Promise.resolve(undefined)
        })
        const remoteMarketStore = marketMod.createMarketplaceStore(
          remoteRequest as unknown as import('@renderer/lib/host').HostRequest,
          vi.fn().mockResolvedValue({}),
        )
        const remoteSettingsStore = create<import('./settings').SettingsStore>()((set, get) => ({
          settings: structuredClone(DEFAULT_SETTINGS),
          loaded: true,
          load: vi.fn().mockResolvedValue(undefined),
          update: vi.fn(async (patch: import('@shared/settings').SettingsPatch) => {
            const edit = patch.marketplace?.mcpEdit
            if (edit) {
              const current = get().settings
              set({
                settings: {
                  ...current,
                  marketplace: {
                    ...current.marketplace,
                    mcp: applyListEdit(current.marketplace.mcp, edit),
                  },
                },
              })
            }
          }),
        }))
        const remoteScope = {
          hostId: 'remote-7554',
          request: remoteRequest,
          useMarketplaceStore: remoteMarketStore,
          useSettingsStore: remoteSettingsStore,
        } as unknown as import('./host-scope').HostScope

        // Submit single-host OAuth install on remote-7554 while connections is still null.
        const submittedHostId = 'remote-7554'
        const connectPromise = actionsMod.connectServer(remoteScope, server, 'all')

        // Before market.connect returns, flow is starting -> Connecting... fallback while stage stays oauth.
        const startingFlow = remoteMarketStore.getState().connecting[server.id] ?? null
        expect(startingFlow?.phase).toBe('starting')
        expect(dialogStateMod.resolveMcpInstallOAuthView(startingFlow)).toBe('connecting')
        expect(
          dialogStateMod.resolveMcpInstallEffectiveStage({
            stage: 'oauth',
            signIn: null,
            signInReady: false,
            flow: startingFlow,
            connection: remoteMarketStore.getState().connections?.[server.id] ?? null,
          }),
        ).toBe('oauth')

        await flushMicrotasks()
        // editServers added the server to remote-7554, which drops it from multi-host `targets` ([]).
        // Pinning submittedHostId keeps targetHostId on remote-7554 instead of flipping to local (null).
        expect(remoteSettingsStore.getState().settings.marketplace.mcp.map((s) => s.id)).toEqual([
          server.id,
        ])
        expect(
          dialogStateMod.resolveMcpInstallTargetHostId({
            signIn: null,
            nowId: undefined,
            submittedHostId,
            targets: [],
          }),
        ).toBe('remote-7554')
        expect(connectParams).toEqual([{ serverId: server.id, openOnHost: true }])

        // Host starts browser OAuth -> dialog shows browser waiting view.
        connectDeferred.resolve({
          loginId: 'login-remote-ok',
          kind: 'browser',
          url: 'https://github.com/login/oauth/authorize?state=ok',
          openedOnHost: true,
        })
        await flushMicrotasks()
        const waitingFlow = remoteMarketStore.getState().connecting[server.id] ?? null
        expect(waitingFlow?.phase).toBe('waiting')
        expect(dialogStateMod.resolveMcpInstallOAuthView(waitingFlow)).toBe('browser')

        // Browser OAuth completes on remote host while connections was still null.
        marketMod.marketConnectionChanged(
          {
            type: 'market.connectionChanged',
            serverId: server.id,
            loginId: 'login-remote-ok',
            connection: { state: 'connected', account: 'octocat' },
          },
          remoteMarketStore,
        )

        expect(await connectPromise).toBe(true)
        const settledFlow = remoteMarketStore.getState().connecting[server.id] ?? null
        const settledConnection = remoteMarketStore.getState().connections?.[server.id] ?? null
        expect(settledFlow).toBeNull()
        expect(settledConnection).toEqual({ state: 'connected', account: 'octocat' })
        expect(remoteMarketStore.getState().connectionsLoaded).toBe(false)

        // Dialog advances to Ready instead of stalling on Connecting...
        expect(
          dialogStateMod.resolveMcpInstallEffectiveStage({
            stage: 'oauth',
            signIn: null,
            signInReady: false,
            flow: settledFlow,
            connection: settledConnection,
          }),
        ).toBe('ready')

        // Disconnecting from a store whose connections starts null also records disconnected without
        // claiming the full connections snapshot was loaded.
        const freshDisconnectStore = marketMod.createMarketplaceStore(
          remoteRequest as unknown as import('@renderer/lib/host').HostRequest,
          vi.fn().mockResolvedValue({}),
        )
        const disconnectScope = {
          ...remoteScope,
          useMarketplaceStore: freshDisconnectStore,
        } as unknown as import('./host-scope').HostScope
        await actionsMod.disconnectServer(
          disconnectScope,
          remoteSettingsStore.getState().settings.marketplace.mcp[0]!,
        )
        expect(freshDisconnectStore.getState().connections).toEqual({
          [server.id]: { state: 'disconnected' },
        })
        expect(freshDisconnectStore.getState().connectionsLoaded).toBe(false)
      } finally {
        vi.doUnmock('@renderer/components/ui/toast')
      }
    })

    it('rolls back fresh server and enters failed state on OAuth error, needs-reconnect, or timeout from connections === null', async () => {
      vi.doMock('@renderer/components/ui/toast', () => ({ toast: vi.fn() }))
      try {
        const { create } = await import('zustand')
        const { DEFAULT_SETTINGS, applyListEdit } = await import('@shared/settings')
        const marketMod = await import('./marketplace')
        const actionsMod = await import('@renderer/features/marketplace/actions')
        const dialogStateMod = await import('@renderer/features/marketplace/install-dialog-state')

        const server = makeOAuthCatalogServer('app.linear/mcp')
        const cancelledLogins: string[] = []
        let attempt = 0
        const remoteRequest = vi.fn((method: string, params?: Record<string, unknown>) => {
          if (method === 'market.connect') {
            attempt++
            return Promise.resolve({
              loginId: `login-fail-${attempt}`,
              kind: 'browser',
              url: `https://linear.app/oauth/${attempt}`,
              openedOnHost: true,
            })
          }
          if (method === 'market.cancelConnect') {
            cancelledLogins.push(String(params?.loginId))
            return Promise.resolve(undefined)
          }
          return Promise.resolve(undefined)
        })
        const remoteMarketStore = marketMod.createMarketplaceStore(
          remoteRequest as unknown as import('@renderer/lib/host').HostRequest,
          vi.fn().mockResolvedValue({}),
        )
        const remoteSettingsStore = create<import('./settings').SettingsStore>()((set, get) => ({
          settings: structuredClone(DEFAULT_SETTINGS),
          loaded: true,
          load: vi.fn().mockResolvedValue(undefined),
          update: vi.fn(async (patch: import('@shared/settings').SettingsPatch) => {
            const edit = patch.marketplace?.mcpEdit
            if (edit) {
              const current = get().settings
              set({
                settings: {
                  ...current,
                  marketplace: {
                    ...current.marketplace,
                    mcp: applyListEdit(current.marketplace.mcp, edit),
                  },
                },
              })
            }
          }),
        }))
        const remoteScope = {
          hostId: 'remote-err',
          request: remoteRequest,
          useMarketplaceStore: remoteMarketStore,
          useSettingsStore: remoteSettingsStore,
        } as unknown as import('./host-scope').HostScope

        // 1. OAuth error event while connections is null.
        const errRun = actionsMod.connectServer(remoteScope, server, 'all')
        await flushMicrotasks()
        expect(remoteSettingsStore.getState().settings.marketplace.mcp).toHaveLength(1)

        marketMod.marketConnectionChanged(
          {
            type: 'market.connectionChanged',
            serverId: server.id,
            loginId: 'login-fail-1',
            connection: { state: 'error', message: 'Access denied' },
            error: 'Access denied',
          },
          remoteMarketStore,
        )
        expect(await errRun).toBe(false)
        // Fresh server is removed again, connection records the error, and dialog shows failed view.
        expect(remoteSettingsStore.getState().settings.marketplace.mcp).toEqual([])
        expect(remoteMarketStore.getState().connections).toEqual({
          [server.id]: { state: 'error', message: 'Access denied' },
        })
        const failedFlow = remoteMarketStore.getState().connecting[server.id] ?? null
        expect(failedFlow).toMatchObject({ phase: 'failed', error: 'Access denied', fresh: false })
        expect(dialogStateMod.resolveMcpInstallOAuthView(failedFlow)).toBe('failed')
        expect(
          dialogStateMod.resolveMcpInstallEffectiveStage({
            stage: 'oauth',
            signIn: null,
            signInReady: false,
            flow: failedFlow,
            connection: remoteMarketStore.getState().connections?.[server.id] ?? null,
          }),
        ).toBe('oauth')

        // 2. Retry hits needs-reconnect without an explicit event.error -> falls back to connection reason.
        const reconnectRun = actionsMod.connectServer(remoteScope, server, 'all')
        await flushMicrotasks()
        marketMod.marketConnectionChanged(
          {
            type: 'market.connectionChanged',
            serverId: server.id,
            loginId: 'login-fail-2',
            connection: { state: 'needs-reconnect', reason: 'Token revoked' },
          },
          remoteMarketStore,
        )
        expect(await reconnectRun).toBe(false)
        expect(remoteSettingsStore.getState().settings.marketplace.mcp).toEqual([])
        expect(remoteMarketStore.getState().connecting[server.id]).toMatchObject({
          phase: 'failed',
          error: 'Token revoked',
        })

        // 3. Retry times out after 5 minutes -> cancels login on host, drops fresh server, shows failed.
        const timeoutRun = actionsMod.connectServer(remoteScope, server, 'all')
        await flushMicrotasks()
        await vi.advanceTimersByTimeAsync(5 * 60_000)
        expect(await timeoutRun).toBe(false)
        expect(cancelledLogins).toEqual(['login-fail-3'])
        expect(remoteSettingsStore.getState().settings.marketplace.mcp).toEqual([])
        const timedOutFlow = remoteMarketStore.getState().connecting[server.id] ?? null
        expect(timedOutFlow?.phase).toBe('failed')
        expect(timedOutFlow?.error).toBeTruthy()
        expect(dialogStateMod.resolveMcpInstallOAuthView(timedOutFlow)).toBe('failed')
        expect(
          dialogStateMod.resolveMcpInstallEffectiveStage({
            stage: 'oauth',
            signIn: null,
            signInReady: false,
            flow: timedOutFlow,
            connection: remoteMarketStore.getState().connections?.[server.id] ?? null,
          }),
        ).toBe('oauth')

        // Multi-host state helpers keep agents at 'all' after the first host installs and pick the right ready host.
        const multiSignIn: import('@renderer/features/marketplace/install-dialog-state').McpInstallSignInState =
          {
            order: ['remote-a', 'remote-b'],
            outcome: { 'remote-a': 'done' },
          }
        expect(
          dialogStateMod.resolveMcpInstallAgents({
            several: false,
            signIn: multiSignIn,
            batchReady: false,
            chosenAgents: ['claude-code'],
          }),
        ).toBe('all')
        expect(
          dialogStateMod.resolveMcpInstallTargetHostId({
            signIn: multiSignIn,
            nowId: 'remote-b',
            submittedHostId: undefined,
            targets: ['remote-b'],
          }),
        ).toBe('remote-b')
        expect(dialogStateMod.resolveMcpInstallReadyHostId(['remote-a', 'remote-b'])).toBe(
          'remote-a',
        )
        expect(dialogStateMod.resolveMcpInstallReadyHostId(['remote-a', null])).toBeNull()
        expect(
          dialogStateMod.resolveMcpInstallEffectiveStage({
            stage: 'oauth',
            signIn: multiSignIn,
            signInReady: true,
            flow: null,
            connection: null,
          }),
        ).toBe('ready')
      } finally {
        vi.doUnmock('@renderer/components/ui/toast')
      }
    })

    it('routes remote hostScopeEvent market.connectionChanged into that remote store without touching LOCAL_SCOPE', async () => {
      vi.stubGlobal('window', {
        kettu: {
          client: 'desktop',
          app: { setUnsaved: setUnsavedMock },
          hosts: {
            request: vi.fn().mockResolvedValue({}),
          },
        },
      })
      hostAtMock.mockResolvedValue({ plugins: [] })

      const hostScopeMod = await import('./host-scope')
      const remoteScope = hostScopeMod.hostScope('remote-scope-7554')

      expect(remoteScope.useMarketplaceStore.getState().connections).toBeNull()
      expect(hostScopeMod.LOCAL_SCOPE.useMarketplaceStore.getState().connections).toBeNull()

      hostScopeMod.hostScopeEvent('remote-scope-7554', {
        type: 'market.connectionChanged',
        serverId: 'io.github.github/github-mcp-server',
        loginId: 'login-scope-1',
        connection: { state: 'connected', account: 'remote-octocat' },
      })

      expect(remoteScope.useMarketplaceStore.getState().connections).toEqual({
        'io.github.github/github-mcp-server': { state: 'connected', account: 'remote-octocat' },
      })
      expect(remoteScope.useMarketplaceStore.getState().connectionsLoaded).toBe(false)
      expect(hostScopeMod.LOCAL_SCOPE.useMarketplaceStore.getState().connections).toBeNull()
    })
  })

  describe('MCP install dialog Ready targetHostId resolution (#7612)', () => {
    const REMOTE_A = 'remote-a-7612'
    const REMOTE_B = 'remote-b-7612'
    const hostLabel = (id: string | null): string =>
      id === null ? 'This Mac' : id === REMOTE_A ? 'Remote A' : id === REMOTE_B ? 'Remote B' : id

    it('resolves all-remote-succeeded batch and OAuth Ready targetHostId from succeeded hosts even after reactive targets empties', async () => {
      const dialogStateMod = await import('@renderer/features/marketplace/install-dialog-state')

      // All remote hosts succeed (local unchecked): reactive `targets` drops to `[]`.
      const batchReady = dialogStateMod.resolveMcpInstallBatchReady([
        { hostId: REMOTE_A, hostName: 'Remote A', ok: true },
        { hostId: REMOTE_B, hostName: 'Remote B', ok: true },
      ])
      expect(batchReady).toEqual({
        ready: ['Remote A', 'Remote B'],
        failed: [],
        targetHostId: REMOTE_A,
      })
      expect(
        dialogStateMod.resolveMcpInstallTargetHostId({
          signIn: null,
          nowId: undefined,
          submittedHostId: undefined,
          targets: [],
          readyHostId: batchReady?.targetHostId,
        }),
      ).toBe(REMOTE_A)

      const signIn: import('@renderer/features/marketplace/install-dialog-state').McpInstallSignInState =
        {
          order: [REMOTE_A, REMOTE_B],
          outcome: { [REMOTE_A]: 'done', [REMOTE_B]: 'done' },
        }
      const signInResult = dialogStateMod.resolveMcpInstallSignInReady(signIn, hostLabel)
      expect(signInResult).toEqual({
        ready: {
          ready: ['Remote A', 'Remote B'],
          failed: [],
          targetHostId: REMOTE_A,
        },
        nothingReady: false,
      })
      expect(
        dialogStateMod.resolveMcpInstallTargetHostId({
          signIn,
          nowId: undefined,
          submittedHostId: undefined,
          targets: [],
          readyHostId: signInResult.ready?.targetHostId,
        }),
      ).toBe(REMOTE_A)
    })

    it('resolves partial-succeeded Ready targetHostId to the succeeded host instead of the failed/skipped host still in reactive targets', async () => {
      const dialogStateMod = await import('@renderer/features/marketplace/install-dialog-state')

      // 1. Remote A succeeds, Remote B fails -> reactive `targets` shrinks to `[REMOTE_B]`.
      const batchAOkBFail = dialogStateMod.resolveMcpInstallBatchReady([
        { hostId: REMOTE_A, hostName: 'Remote A', ok: true },
        { hostId: REMOTE_B, hostName: 'Remote B', ok: false, error: 'timeout' },
      ])
      expect(batchAOkBFail).toEqual({
        ready: ['Remote A'],
        failed: ['Remote B'],
        targetHostId: REMOTE_A,
      })
      expect(
        dialogStateMod.resolveMcpInstallTargetHostId({
          signIn: null,
          nowId: undefined,
          submittedHostId: undefined,
          targets: [REMOTE_B],
          readyHostId: batchAOkBFail?.targetHostId,
        }),
      ).toBe(REMOTE_A)

      // 2. Remote A fails, Remote B succeeds -> reactive `targets` shrinks to `[REMOTE_A]`.
      const batchAFailBOk = dialogStateMod.resolveMcpInstallBatchReady([
        { hostId: REMOTE_A, hostName: 'Remote A', ok: false, error: 'offline' },
        { hostId: REMOTE_B, hostName: 'Remote B', ok: true },
      ])
      expect(batchAFailBOk).toEqual({
        ready: ['Remote B'],
        failed: ['Remote A'],
        targetHostId: REMOTE_B,
      })
      expect(
        dialogStateMod.resolveMcpInstallTargetHostId({
          signIn: null,
          nowId: undefined,
          submittedHostId: undefined,
          targets: [REMOTE_A],
          readyHostId: batchAFailBOk?.targetHostId,
        }),
      ).toBe(REMOTE_B)

      // 3. Multi-host OAuth: Remote A done, Remote B skipped -> settled targetHostId must be A, never skipped B.
      const signInAOkBSkip: import('@renderer/features/marketplace/install-dialog-state').McpInstallSignInState =
        {
          order: [REMOTE_A, REMOTE_B],
          outcome: { [REMOTE_A]: 'done', [REMOTE_B]: 'skipped' },
        }
      const signInAOkRes = dialogStateMod.resolveMcpInstallSignInReady(signInAOkBSkip, hostLabel)
      expect(signInAOkRes).toEqual({
        ready: { ready: ['Remote A'], failed: ['Remote B'], targetHostId: REMOTE_A },
        nothingReady: false,
      })
      expect(
        dialogStateMod.resolveMcpInstallTargetHostId({
          signIn: signInAOkBSkip,
          nowId: undefined,
          submittedHostId: undefined,
          targets: [REMOTE_B],
          readyHostId: signInAOkRes.ready?.targetHostId,
        }),
      ).toBe(REMOTE_A)

      // 4. Multi-host OAuth: Local skipped, Remote A done -> reactive `targets` is `[null]`, Ready target must be REMOTE_A.
      const signInLocalSkipAOk: import('@renderer/features/marketplace/install-dialog-state').McpInstallSignInState =
        {
          order: [null, REMOTE_A],
          outcome: { local: 'skipped', [REMOTE_A]: 'done' },
        }
      const signInLocalSkipRes = dialogStateMod.resolveMcpInstallSignInReady(
        signInLocalSkipAOk,
        hostLabel,
      )
      expect(signInLocalSkipRes).toEqual({
        ready: { ready: ['Remote A'], failed: ['This Mac'], targetHostId: REMOTE_A },
        nothingReady: false,
      })
      expect(
        dialogStateMod.resolveMcpInstallTargetHostId({
          signIn: signInLocalSkipAOk,
          nowId: undefined,
          submittedHostId: undefined,
          targets: [null],
          readyHostId: signInLocalSkipRes.ready?.targetHostId,
        }),
      ).toBe(REMOTE_A)

      // 5. Local failed, Remote B succeeded in batch -> reactive `targets` is `[null]`, Ready target must be REMOTE_B.
      const batchLocalFailBOk = dialogStateMod.resolveMcpInstallBatchReady([
        { hostId: null, hostName: 'This Mac', ok: false, error: 'disk full' },
        { hostId: REMOTE_B, hostName: 'Remote B', ok: true },
      ])
      expect(batchLocalFailBOk).toEqual({
        ready: ['Remote B'],
        failed: ['This Mac'],
        targetHostId: REMOTE_B,
      })

      // 6. All failed (batch -> null) and all skipped (OAuth -> nothingReady: true).
      expect(
        dialogStateMod.resolveMcpInstallBatchReady([
          { hostId: REMOTE_A, hostName: 'Remote A', ok: false, error: 'err' },
          { hostId: REMOTE_B, hostName: 'Remote B', ok: false, error: 'err' },
        ]),
      ).toBeNull()
      expect(
        dialogStateMod.resolveMcpInstallSignInReady(
          {
            order: [REMOTE_A, REMOTE_B],
            outcome: { [REMOTE_A]: 'skipped', [REMOTE_B]: 'skipped' },
          },
          hostLabel,
        ),
      ).toEqual({ ready: null, nothingReady: true })
    })

    it('prefers local host when both local and remote succeed, and pins in-flight batch and single-host flows', async () => {
      const dialogStateMod = await import('@renderer/features/marketplace/install-dialog-state')

      // Local + remote both succeed regardless of ordering -> Ready prefers local (null).
      const batchLocalFirst = dialogStateMod.resolveMcpInstallBatchReady([
        { hostId: null, hostName: 'This Mac', ok: true },
        { hostId: REMOTE_A, hostName: 'Remote A', ok: true },
        { hostId: REMOTE_B, hostName: 'Remote B', ok: false, error: 'offline' },
      ])
      expect(batchLocalFirst?.targetHostId).toBeNull()
      expect(
        dialogStateMod.resolveMcpInstallTargetHostId({
          signIn: null,
          nowId: undefined,
          submittedHostId: undefined,
          targets: [REMOTE_B],
          readyHostId: batchLocalFirst?.targetHostId,
        }),
      ).toBeNull()

      const batchRemoteFirst = dialogStateMod.resolveMcpInstallBatchReady([
        { hostId: REMOTE_A, hostName: 'Remote A', ok: true },
        { hostId: null, hostName: 'This Mac', ok: true },
      ])
      expect(batchRemoteFirst?.targetHostId).toBeNull()

      const signInRemoteThenLocal: import('@renderer/features/marketplace/install-dialog-state').McpInstallSignInState =
        {
          order: [REMOTE_A, null],
          outcome: { [REMOTE_A]: 'done', local: 'done' },
        }
      const signInBothRes = dialogStateMod.resolveMcpInstallSignInReady(
        signInRemoteThenLocal,
        hostLabel,
      )
      expect(signInBothRes.ready?.targetHostId).toBeNull()
      expect(
        dialogStateMod.resolveMcpInstallTargetHostId({
          signIn: signInRemoteThenLocal,
          nowId: undefined,
          submittedHostId: undefined,
          targets: [],
          readyHostId: signInBothRes.ready?.targetHostId,
        }),
      ).toBeNull()

      // Mid-flight multi-host batch install stays pinned to batch targets and 'all' agents as completed hosts drop out.
      expect(
        dialogStateMod.resolveMcpInstallTargetHostId({
          signIn: null,
          nowId: undefined,
          submittedHostId: undefined,
          targets: [REMOTE_B],
          batchTargets: [REMOTE_A, REMOTE_B],
        }),
      ).toBe(REMOTE_A)
      expect(
        dialogStateMod.resolveMcpInstallTargetHostId({
          signIn: null,
          nowId: undefined,
          submittedHostId: undefined,
          targets: [],
          batchTargets: [REMOTE_A, REMOTE_B],
        }),
      ).toBe(REMOTE_A)
      expect(
        dialogStateMod.resolveMcpInstallAgents({
          several: false,
          signIn: null,
          batchReady: false,
          installingMany: true,
          chosenAgents: ['claude-code'],
        }),
      ).toBe('all')

      // Single-host remote install in multi-host mode stays pinned mid-install and on Ready after reactive targets empties.
      expect(
        dialogStateMod.resolveMcpInstallTargetHostId({
          signIn: null,
          nowId: undefined,
          submittedHostId: REMOTE_A,
          targets: [],
        }),
      ).toBe(REMOTE_A)
      // Single-host local install stays null.
      expect(
        dialogStateMod.resolveMcpInstallTargetHostId({
          signIn: null,
          nowId: undefined,
          submittedHostId: null,
          targets: [],
        }),
      ).toBeNull()
      // Unpinned form falls back to currently picked target.
      expect(
        dialogStateMod.resolveMcpInstallTargetHostId({
          signIn: null,
          nowId: undefined,
          submittedHostId: undefined,
          targets: [REMOTE_B],
        }),
      ).toBe(REMOTE_B)
    })

    it('keeps batch Ready targetHostId on succeeded remote host after runBatchHostInstall removes succeeded hosts from reactive choices', async () => {
      vi.doMock('@renderer/components/ui/toast', () => ({
        toast: (...args: unknown[]) => toastMock(...args),
      }))
      const { resolveComputerChoices } = await import('@shared/marketplace-computers')
      const { hostSettingsPart } = await import('@shared/remote/host-admin')
      const { DEFAULT_SETTINGS, applyListEdit } = await import('@shared/settings')
      const hostScopeMod = await import('./host-scope')
      const actionsMod = await import('@renderer/features/marketplace/actions')
      const multiHostMod = await import('@renderer/features/marketplace/multi-host')
      const dialogStateMod = await import('@renderer/features/marketplace/install-dialog-state')

      const server: import('@shared/marketplace').CatalogServer = {
        id: 'io.example/keyed-mcp-7612',
        title: 'Keyed MCP',
        publisher: 'example',
        official: false,
        description: 'Keyed test server',
        version: '1.0.0',
        updated: null,
        repository: null,
        website: null,
        brand: null,
        spec: {
          type: 'http',
          transport: 'streamable-http',
          url: 'https://mcp.example.test/mcp',
          headers: [
            {
              name: 'Authorization',
              input: true,
              secret: true,
              required: true,
              prefix: 'Bearer ',
              title: 'API Key',
              description: 'Key',
            },
          ],
        },
      }

      const hosts: import('@shared/marketplace-multi-host').MarketplaceTargetHost[] = [
        {
          id: null,
          name: 'This Mac',
          platform: 'darwin',
          remote: false,
          online: true,
          connecting: false,
          away: false,
          lastOnlineAt: null,
        },
        {
          id: REMOTE_A,
          name: 'Remote A',
          platform: 'linux',
          remote: true,
          online: true,
          connecting: false,
          away: false,
          lastOnlineAt: null,
        },
        {
          id: REMOTE_B,
          name: 'Remote B',
          platform: 'linux',
          remote: true,
          online: true,
          connecting: false,
          away: false,
          lastOnlineAt: null,
        },
      ]
      const computers: import('@shared/marketplace-computers').ComputerFacts[] = hosts.map((h) => ({
        id: h.id,
        name: h.name,
        platform: h.platform,
        thisComputer: !h.remote,
        online: h.online,
        connecting: h.connecting,
        lastOnlineAt: h.lastOnlineAt,
        desktop: !h.remote,
        owned: true,
      }))

      let failHostId: string | null = null
      const remotePartsById: Record<string, import('@shared/remote/host-admin').HostSettingsPart> =
        {
          [REMOTE_A]: hostSettingsPart(structuredClone(DEFAULT_SETTINGS)),
          [REMOTE_B]: hostSettingsPart(structuredClone(DEFAULT_SETTINGS)),
        }
      hostAtMock.mockImplementation((_hostId: string, method: string) => {
        if (method === 'agents.list') return Promise.resolve([])
        if (method === 'git.tools') {
          return Promise.resolve({
            git: { installed: true, version: '2.0.0' },
            gh: { state: 'missing' },
            glab: { state: 'missing' },
          })
        }
        if (method === 'market.plugins') return Promise.resolve({ plugins: [] })
        if (method === 'market.setKeys') return Promise.resolve([])
        return Promise.resolve(undefined)
      })
      const kettu = (window as unknown as { kettu: Record<string, unknown> }).kettu
      kettu.hosts = {
        request: vi.fn(async (hostId: string, method: string, params?: unknown) => {
          if (method === 'settings.get') {
            return structuredClone(remotePartsById[hostId]!)
          }
          if (method === 'host.info') {
            return {
              name: hostLabel(hostId),
              version: '0.1.86',
              system: 'Linux',
              userDataPath: '/tmp/kettu',
              isPackaged: true,
              sharing: false,
              updates: false,
              remoteSwitch: false,
              remoteReset: false,
              thumbnails: false,
            }
          }
          if (method === 'remote.status') return {}
          if (method === 'settings.update') {
            if (hostId === failHostId) throw new Error('remote write failed')
            const { patch } = params as { patch: import('@shared/settings').SettingsPatch }
            const current = remotePartsById[hostId]!
            const edit = patch.marketplace?.mcpEdit
            const nextMcp = edit
              ? applyListEdit(current.marketplace.mcp, edit)
              : (patch.marketplace?.mcp ?? current.marketplace.mcp)
            const nextPart = {
              ...current,
              marketplace: { ...current.marketplace, mcp: nextMcp },
            }
            remotePartsById[hostId] = nextPart
            return structuredClone(nextPart)
          }
          if (method === 'market.setKeys') return []
          return undefined
        }),
      }

      const scopeA = hostScopeMod.hostScope(REMOTE_A)
      const scopeB = hostScopeMod.hostScope(REMOTE_B)
      await flushMicrotasks()

      const computeReactiveTargets = (pickedIds: readonly (string | null)[]) => {
        const installed = new Set<string | null>()
        for (const [id, scope] of [
          [null, hostScopeMod.LOCAL_SCOPE] as const,
          [REMOTE_A, scopeA] as const,
          [REMOTE_B, scopeB] as const,
        ]) {
          if (
            scope.useSettingsStore
              .getState()
              .settings.marketplace.mcp.some((s) => s.id === server.id)
          ) {
            installed.add(id)
          }
        }
        const choices = resolveComputerChoices(computers, {}, installed)
        const pickable = new Set(choices.filter((c) => c.why.length === 0).map((c) => c.id))
        return computers.map((c) => c.id).filter((id) => pickedIds.includes(id) && pickable.has(id))
      }

      const resetHosts = () => {
        remotePartsById[REMOTE_A] = hostSettingsPart(structuredClone(DEFAULT_SETTINGS))
        remotePartsById[REMOTE_B] = hostSettingsPart(structuredClone(DEFAULT_SETTINGS))
        hostScopeMod.hostScopeEvent(REMOTE_A, {
          type: 'settings.changed',
          settings: structuredClone(remotePartsById[REMOTE_A]!),
        })
        hostScopeMod.hostScopeEvent(REMOTE_B, {
          type: 'settings.changed',
          settings: structuredClone(remotePartsById[REMOTE_B]!),
        })
      }

      // Case 1: Remote A & Remote B both succeed (local unchecked) -> reactive targets becomes [].
      resetHosts()
      failHostId = null
      const pickedRemotes: (string | null)[] = [REMOTE_A, REMOTE_B]
      const allRemoteResults = await multiHostMod.runBatchHostInstall(
        server.title,
        hosts,
        pickedRemotes,
        (scope, _host, fail) =>
          actionsMod.installServer(
            scope,
            server,
            'all',
            { Authorization: 'secret-1' },
            { silentToast: true, silentError: true, onError: fail },
          ),
        undefined,
        { silentToast: true },
      )
      expect(computeReactiveTargets(pickedRemotes)).toEqual([])
      const allRemoteReady = dialogStateMod.resolveMcpInstallBatchReady(allRemoteResults)
      expect(allRemoteReady).toEqual({
        ready: ['Remote A', 'Remote B'],
        failed: [],
        targetHostId: REMOTE_A,
      })
      expect(
        dialogStateMod.resolveMcpInstallTargetHostId({
          signIn: null,
          nowId: undefined,
          submittedHostId: undefined,
          targets: computeReactiveTargets(pickedRemotes),
          readyHostId: allRemoteReady?.targetHostId,
        }),
      ).toBe(REMOTE_A)

      // Case 2: Remote A succeeds, Remote B fails -> reactive targets becomes [REMOTE_B].
      resetHosts()
      failHostId = REMOTE_B
      const partialResults = await multiHostMod.runBatchHostInstall(
        server.title,
        hosts,
        pickedRemotes,
        (scope, _host, fail) =>
          actionsMod.installServer(
            scope,
            server,
            'all',
            { Authorization: 'secret-2' },
            { silentToast: true, silentError: true, onError: fail },
          ),
        undefined,
        { silentToast: true },
      )
      expect(computeReactiveTargets(pickedRemotes)).toEqual([REMOTE_B])
      const partialReady = dialogStateMod.resolveMcpInstallBatchReady(partialResults)
      expect(partialReady).toEqual({
        ready: ['Remote A'],
        failed: ['Remote B'],
        targetHostId: REMOTE_A,
      })
      expect(
        dialogStateMod.resolveMcpInstallTargetHostId({
          signIn: null,
          nowId: undefined,
          submittedHostId: undefined,
          targets: computeReactiveTargets(pickedRemotes),
          readyHostId: partialReady?.targetHostId,
        }),
      ).toBe(REMOTE_A)

      // Case 3: Local + Remote A both succeed -> prefers local (null) even after reactive targets empties.
      resetHosts()
      failHostId = null
      hostMock.mockResolvedValue(undefined)
      hostScopeMod.LOCAL_SCOPE.useSettingsStore.setState({
        settings: structuredClone(DEFAULT_SETTINGS),
        loaded: true,
      })
      const localSettingsState = { current: structuredClone(DEFAULT_SETTINGS) }
      const origLocalUpdate = hostScopeMod.LOCAL_SCOPE.useSettingsStore.getState().update
      hostScopeMod.LOCAL_SCOPE.useSettingsStore.setState({
        update: vi.fn(async (patch: import('@shared/settings').SettingsPatch) => {
          const edit = patch.marketplace?.mcpEdit
          const nextMcp = edit
            ? applyListEdit(localSettingsState.current.marketplace.mcp, edit)
            : (patch.marketplace?.mcp ?? localSettingsState.current.marketplace.mcp)
          localSettingsState.current = {
            ...localSettingsState.current,
            marketplace: { ...localSettingsState.current.marketplace, mcp: nextMcp },
          }
          hostScopeMod.LOCAL_SCOPE.useSettingsStore.setState({
            settings: structuredClone(localSettingsState.current),
          })
        }),
      })
      const origSetKeys = hostScopeMod.LOCAL_SCOPE.useMarketplaceStore.getState().setKeys
      hostScopeMod.LOCAL_SCOPE.useMarketplaceStore.setState({
        setKeys: vi.fn(async () => undefined),
      })
      try {
        const pickedLocalAndRemote: (string | null)[] = [null, REMOTE_A]
        const localAndRemoteResults = await multiHostMod.runBatchHostInstall(
          server.title,
          hosts,
          pickedLocalAndRemote,
          (scope, _host, fail) =>
            actionsMod.installServer(
              scope,
              server,
              'all',
              { Authorization: 'secret-3' },
              { silentToast: true, silentError: true, onError: fail },
            ),
          undefined,
          { silentToast: true },
        )
        expect(computeReactiveTargets(pickedLocalAndRemote)).toEqual([])
        const localAndRemoteReady =
          dialogStateMod.resolveMcpInstallBatchReady(localAndRemoteResults)
        expect(localAndRemoteReady).toEqual({
          ready: ['This Mac', 'Remote A'],
          failed: [],
          targetHostId: null,
        })
        expect(
          dialogStateMod.resolveMcpInstallTargetHostId({
            signIn: null,
            nowId: undefined,
            submittedHostId: undefined,
            targets: computeReactiveTargets(pickedLocalAndRemote),
            readyHostId: localAndRemoteReady?.targetHostId,
          }),
        ).toBeNull()
      } finally {
        hostScopeMod.LOCAL_SCOPE.useSettingsStore.setState({ update: origLocalUpdate })
        hostScopeMod.LOCAL_SCOPE.useMarketplaceStore.setState({ setKeys: origSetKeys })
      }
    })
  })

  describe('synced Bots remote work-request hostId forwarding (#7553)', () => {
    const HOST_A = 'a'.repeat(32)
    const HOST_B = 'b'.repeat(32)
    const SELF_ID_ON_REMOTE = 'f'.repeat(32)
    const SHARED_BOT_ID = 'bot-synced-7553'
    const PEER_BOT_ID = 'bot-peer-7553'

    const makeBot = (overrides: Partial<BotView> & { id: string }): BotView => ({
      name: 'Synced Bot',
      handle: 'dev',
      description: '',
      roleMarkdown: '',
      avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
      agentId: 'codex',
      model: null,
      effort: null,
      grants: [],
      authorizedHosts: [],
      unassignedTargetPolicy: 'ask',
      targetMode: 'selected',
      targets: [],
      scope: { level: 'read', web: true },
      limits: {
        maxConcurrent: 2,
        maxDaily: 20,
        timeLimitMinutes: 60,
        maxUnattendedRounds: null,
      },
      paused: false,
      unread: false,
      status: 'idle',
      mainSessionId: null,
      chats: [],
      activeCount: 0,
      needsYouCount: 0,
      pendingHostCount: 0,
      todayCount: 0,
      memoryCount: 0,
      createdAt: 1_000,
      updatedAt: 1_000,
      lastActivityAt: null,
      ...overrides,
    })

    const makeRequest = (
      overrides: Partial<BotRequest> & { id: string; botId: string },
    ): BotRequest => ({
      title: 'Fix build',
      prompt: 'Run checks',
      source: { kind: 'main' },
      targetHostId: null,
      targetHostName: 'Remote Mac',
      targetPlatform: 'darwin',
      projectPath: '/work/app',
      projectName: 'app',
      agentId: 'codex',
      model: null,
      scope: { level: 'read', web: true },
      worktree: false,
      branch: null,
      sessionId: null,
      status: 'waiting_host',
      summary: null,
      error: null,
      dedupKey: null,
      createdAt: 1_000,
      updatedAt: 1_000,
      startedAt: null,
      endedAt: null,
      archivedAt: null,
      ...overrides,
    })

    it('preserves remote Bot ownership and targetHostId across all 5 work-request actions when local shares the synced botId', async () => {
      const botsMod = await import('./bots')
      botsMod.followBotHosts((id) => id === HOST_A || id === HOST_B)
      const store = botsMod.useBotsStore.getState()
      const remoteBotKeyB = mockBotKey(HOST_B, SHARED_BOT_ID)
      const remotePeerKeyB = mockBotKey(HOST_B, PEER_BOT_ID)

      store.receiveBotList(
        {
          bots: [makeBot({ id: SHARED_BOT_ID, name: 'Local Bot' })],
          requests: [makeRequest({ id: 'req-local', botId: SHARED_BOT_ID, status: 'running' })],
          channels: [],
        },
        null,
      )
      store.receiveBotList(
        {
          bots: [makeBot({ id: SHARED_BOT_ID, name: 'Remote Bot B' })],
          requests: [
            makeRequest({
              id: 'req-remote',
              botId: SHARED_BOT_ID,
              targetHostId: null,
              status: 'failed',
            }),
          ],
          channels: [],
        },
        HOST_B,
      )
      const localSyncedBefore = botsMod.useBotsStore.getState().syncedAt['']
      vi.advanceTimersByTime(500)

      const cases: Array<{
        name: string
        method: string
        expectedParams: Record<string, unknown>
        run: () => Promise<BotRequest>
        response: BotRequest
        expectedStatus: BotRequest['status']
        expectedTargetHostId: string | null
      }> = [
        {
          name: 'retryPending',
          method: 'bots.retryPending',
          expectedParams: { requestId: 'req-remote' },
          run: () => botsMod.useBotsStore.getState().retryPending('req-remote'),
          response: makeRequest({
            id: 'req-remote',
            botId: SHARED_BOT_ID,
            handoffChain: [PEER_BOT_ID, SHARED_BOT_ID],
            targetHostId: null,
            status: 'queued',
          }),
          expectedStatus: 'queued',
          expectedTargetHostId: HOST_B,
        },
        {
          name: 'cancelRequest',
          method: 'bots.cancelRequest',
          expectedParams: { requestId: 'req-remote' },
          run: () => botsMod.useBotsStore.getState().cancelRequest('req-remote'),
          response: makeRequest({
            id: 'req-remote',
            botId: SHARED_BOT_ID,
            targetHostId: null,
            status: 'cancelled',
          }),
          expectedStatus: 'cancelled',
          expectedTargetHostId: HOST_B,
        },
        {
          name: 'moveToFront',
          method: 'bots.moveToFront',
          expectedParams: { requestId: 'req-remote' },
          run: () => botsMod.useBotsStore.getState().moveToFront('req-remote'),
          response: makeRequest({
            id: 'req-remote',
            botId: SHARED_BOT_ID,
            targetHostId: null,
            status: 'queued',
            updatedAt: 2_000,
          }),
          expectedStatus: 'queued',
          expectedTargetHostId: HOST_B,
        },
        {
          name: 'deliveryAction',
          method: 'bots.deliveryAction',
          expectedParams: { requestId: 'req-remote', action: 'discard' },
          run: () => botsMod.useBotsStore.getState().deliveryAction('req-remote', 'discard'),
          response: makeRequest({
            id: 'req-remote',
            botId: SHARED_BOT_ID,
            targetHostId: null,
            status: 'delivered',
          }),
          expectedStatus: 'delivered',
          expectedTargetHostId: HOST_B,
        },
        {
          name: 'moveRequest (to peer remote host)',
          method: 'bots.moveRequest',
          expectedParams: { requestId: 'req-remote', hostId: HOST_A },
          run: () => botsMod.useBotsStore.getState().moveRequest('req-remote', HOST_A),
          response: makeRequest({
            id: 'req-remote',
            botId: SHARED_BOT_ID,
            targetHostId: HOST_A,
            status: 'queued',
          }),
          expectedStatus: 'queued',
          expectedTargetHostId: HOST_A,
        },
        {
          name: 'moveRequest (to this computer as seen by HOST_B)',
          method: 'bots.moveRequest',
          expectedParams: { requestId: 'req-remote', hostId: SELF_ID_ON_REMOTE },
          run: () => botsMod.useBotsStore.getState().moveRequest('req-remote', SELF_ID_ON_REMOTE),
          response: makeRequest({
            id: 'req-remote',
            botId: SHARED_BOT_ID,
            targetHostId: SELF_ID_ON_REMOTE,
            status: 'running',
          }),
          expectedStatus: 'running',
          expectedTargetHostId: null,
        },
      ]

      for (const tc of cases) {
        hostMock.mockClear()
        hostAtMock.mockReset()
        const rpcDeferred = deferred<BotRequest>()
        hostAtMock.mockReturnValueOnce(rpcDeferred.promise)

        const pending = tc.run()
        expect(hostMock).not.toHaveBeenCalled()
        expect(hostAtMock).toHaveBeenCalledWith(HOST_B, tc.method, tc.expectedParams)

        // Simulate a live bot.request event arriving with the right hostId before the RPC resolves.
        botsMod.useBotsStore.getState().receiveRequest(tc.response, HOST_B)
        rpcDeferred.resolve({ ...tc.response })
        const returned = await pending

        expect(returned.botId, tc.name).toBe(remoteBotKeyB)
        if (tc.response.handoffChain) {
          expect(returned.handoffChain, tc.name).toEqual([remotePeerKeyB, remoteBotKeyB])
        }

        const state = botsMod.useBotsStore.getState()
        const stored = state.requestsById['req-remote']
        expect(stored, tc.name).toBeDefined()
        expect(stored?.botId, tc.name).toBe(remoteBotKeyB)
        expect(stored?.status, tc.name).toBe(tc.expectedStatus)
        expect(stored?.targetHostId, tc.name).toBe(tc.expectedTargetHostId)
        expect(
          botsMod.requestsOfBot(state.requestsById, SHARED_BOT_ID).map((r) => r.id),
          tc.name,
        ).toEqual(['req-local'])
        expect(
          botsMod.requestsOfBot(state.requestsById, remoteBotKeyB).map((r) => r.id),
          tc.name,
        ).toEqual(['req-remote'])
        expect(state.syncedAt[''], tc.name).toBe(localSyncedBefore)
      }
    })

    it('updates instead of dropping requests when the synced botId lives on two remote hosts only', async () => {
      const botsMod = await import('./bots')
      botsMod.followBotHosts((id) => id === HOST_A || id === HOST_B)
      const store = botsMod.useBotsStore.getState()
      const remoteBotKeyB = mockBotKey(HOST_B, SHARED_BOT_ID)

      store.receiveBotList(
        {
          bots: [makeBot({ id: SHARED_BOT_ID, name: 'Remote Bot A' })],
          requests: [],
          channels: [],
        },
        HOST_A,
      )
      store.receiveBotList(
        {
          bots: [makeBot({ id: SHARED_BOT_ID, name: 'Remote Bot B' })],
          requests: [makeRequest({ id: 'req-b-only', botId: SHARED_BOT_ID, status: 'failed' })],
          channels: [],
        },
        HOST_B,
      )

      // Ambiguous bare lookup across HOST_A and HOST_B resolves to null.
      expect(mockBotHost(SHARED_BOT_ID)).toBeNull()

      const actions: Array<{
        method: string
        run: () => Promise<BotRequest>
        status: BotRequest['status']
      }> = [
        {
          method: 'bots.retryPending',
          run: () => botsMod.useBotsStore.getState().retryPending('req-b-only'),
          status: 'queued',
        },
        {
          method: 'bots.moveToFront',
          run: () => botsMod.useBotsStore.getState().moveToFront('req-b-only'),
          status: 'queued',
        },
        {
          method: 'bots.deliveryAction',
          run: () => botsMod.useBotsStore.getState().deliveryAction('req-b-only', 'hold'),
          status: 'delivered',
        },
        {
          method: 'bots.moveRequest',
          run: () => botsMod.useBotsStore.getState().moveRequest('req-b-only', null),
          status: 'waiting_host',
        },
        {
          method: 'bots.cancelRequest',
          run: () => botsMod.useBotsStore.getState().cancelRequest('req-b-only'),
          status: 'cancelled',
        },
      ]

      for (const action of actions) {
        hostAtMock.mockResolvedValueOnce(
          makeRequest({
            id: 'req-b-only',
            botId: SHARED_BOT_ID,
            targetHostId: null,
            status: action.status,
          }),
        )
        await action.run()
        expect(hostAtMock).toHaveBeenLastCalledWith(HOST_B, action.method, expect.any(Object))
        const stored = botsMod.useBotsStore.getState().requestsById['req-b-only']
        expect(stored?.botId).toBe(remoteBotKeyB)
        expect(stored?.targetHostId).toBe(HOST_B)
        expect(stored?.status).toBe(action.status)
      }
    })

    it('falls back to botRequestHost when requestId is not in requestsById and keeps local Bot requests local', async () => {
      const botsMod = await import('./bots')
      botsMod.followBotHosts((id) => id === HOST_B)
      const store = botsMod.useBotsStore.getState()
      const remoteBotKeyB = mockBotKey(HOST_B, SHARED_BOT_ID)

      store.receiveBotList(
        {
          bots: [makeBot({ id: SHARED_BOT_ID, name: 'Local Bot' })],
          requests: [makeRequest({ id: 'req-local-keep', botId: SHARED_BOT_ID, status: 'failed' })],
          channels: [],
        },
        null,
      )
      store.receiveBotList(
        {
          bots: [makeBot({ id: SHARED_BOT_ID, name: 'Remote Bot B' })],
          requests: [],
          channels: [],
        },
        HOST_B,
      )

      // Request known only via botRequestHosts (e.g. learned from a thread card before bots.list).
      botRequestHosts.set('req-from-card', HOST_B)
      hostAtMock.mockResolvedValueOnce(
        makeRequest({
          id: 'req-from-card',
          botId: SHARED_BOT_ID,
          targetHostId: null,
          status: 'queued',
        }),
      )
      await botsMod.useBotsStore.getState().retryPending('req-from-card')
      expect(hostAtMock).toHaveBeenLastCalledWith(HOST_B, 'bots.retryPending', {
        requestId: 'req-from-card',
      })
      expect(botsMod.useBotsStore.getState().requestsById['req-from-card']).toMatchObject({
        botId: remoteBotKeyB,
        targetHostId: HOST_B,
        status: 'queued',
      })

      // Local Bot's own request still routes to null and keeps bare local botId and null targetHostId.
      hostAtMock.mockResolvedValueOnce(
        makeRequest({
          id: 'req-local-keep',
          botId: SHARED_BOT_ID,
          targetHostId: null,
          status: 'queued',
        }),
      )
      await botsMod.useBotsStore.getState().retryPending('req-local-keep')
      expect(hostAtMock).toHaveBeenLastCalledWith(null, 'bots.retryPending', {
        requestId: 'req-local-keep',
      })
      expect(botsMod.useBotsStore.getState().requestsById['req-local-keep']).toMatchObject({
        botId: SHARED_BOT_ID,
        targetHostId: null,
        status: 'queued',
      })
    })

    it('switches chatShown away from a chat archived via incoming bot.changed update (#7860)', async () => {
      const botsMod = await import('./bots')
      const store = botsMod.useBotsStore.getState()
      const botId = 'bot-chat-shown-sync'
      store.receiveBot(
        makeBot({
          id: botId,
          mainSessionId: 'sess-main',
          defaultChatId: 'main',
          chats: [
            {
              id: 'main',
              kind: 'main',
              sessionId: 'sess-main',
              title: 'Main',
              archived: false,
              createdAt: 1,
              updatedAt: 2,
            },
            {
              id: 'chat-2',
              kind: 'user',
              sessionId: 'sess-2',
              title: 'Side',
              archived: false,
              createdAt: 3,
              updatedAt: 4,
            },
          ],
        }),
        null,
      )
      botsMod.useBotsStore.getState().showChat(botId, 'chat-2')
      expect(botsMod.useBotsStore.getState().chatShown[botId]).toBe('chat-2')

      // Simulate bot.changed pushed after agent calls archive_session inside chat-2.
      botsMod.useBotsStore.getState().receiveBot(
        makeBot({
          id: botId,
          mainSessionId: 'sess-main',
          defaultChatId: 'main',
          chats: [
            {
              id: 'main',
              kind: 'main',
              sessionId: 'sess-main',
              title: 'Main',
              archived: false,
              createdAt: 1,
              updatedAt: 2,
            },
            {
              id: 'chat-2',
              kind: 'user',
              sessionId: 'sess-2',
              title: 'Side',
              archived: true,
              createdAt: 3,
              updatedAt: 5,
            },
          ],
        }),
        null,
      )
      expect(botsMod.useBotsStore.getState().chatShown[botId]).toBe('main')
    })

    it('keeps BotChatRenameDialog open with edited draft on handled bots.renameChat failure across workbench and sidebar callers (#8096)', async () => {
      const botsMod = await import('./bots')
      const { toast } = await import('@renderer/components/ui/toast')
      const { errorMessage } = await import('@renderer/lib/host')
      const {
        INITIAL_BOT_CHAT_RENAME_STATE,
        saveBotChatRename,
        submitBotChatRenameDialog,
        syncBotChatRenameTarget,
      } = await import('@shared/bot-chat-rename')

      const store = botsMod.useBotsStore.getState()
      const botId = 'bot-rename-dialog-regression'
      const initialChat = {
        id: 'chat-2',
        kind: 'user' as const,
        sessionId: 'sess-2',
        title: 'Old Title',
        archived: false,
        createdAt: 3,
        updatedAt: 4,
      }
      const makeBotWithChatTitle = (title: string) =>
        makeBot({
          id: botId,
          mainSessionId: 'sess-main',
          defaultChatId: 'main',
          chats: [
            {
              id: 'main',
              kind: 'main',
              sessionId: 'sess-main',
              title: 'Main',
              archived: false,
              createdAt: 1,
              updatedAt: 2,
            },
            { ...initialChat, title, updatedAt: 5 },
          ],
        })

      for (const caller of ['workbench', 'sidebar'] as const) {
        toastMock.mockClear()
        hostAtMock.mockReset()
        store.receiveBot(makeBotWithChatTitle('Old Title'), null)

        // Mirrors both ChatStripRow (workbench) and BotSubChatDialogs (sidebar) callers.
        const onSave = (target: typeof initialChat, nextTitle: string) =>
          saveBotChatRename({
            botId,
            chatId: target.id,
            nextTitle,
            renameChat: botsMod.useBotsStore.getState().renameChat,
            onError: (error) => toast(errorMessage(error), undefined, { tone: 'warning' }),
          })

        let renameTarget: typeof initialChat | null = initialChat
        let state = syncBotChatRenameTarget(
          INITIAL_BOT_CHAT_RENAME_STATE,
          renameTarget,
          'Old Title',
        )
        const onClose = vi.fn(() => {
          renameTarget = null
          state = syncBotChatRenameTarget(state, null, '')
        })

        state = { ...state, draft: `${caller} edited title` }

        // First RPC attempt fails: caller catches and toasts, dialog must stay open with draft.
        hostAtMock.mockRejectedValueOnce(new Error(`${caller}: state file read-only`))
        const failedOutcome = await submitBotChatRenameDialog({
          target: renameTarget,
          draft: state.draft,
          saving: state.saving,
          onSave,
          onClose,
          onSavingChange: (saving) => {
            state = { ...state, saving }
          },
        })

        expect(failedOutcome).toBe('failed')
        expect(onClose).not.toHaveBeenCalled()
        expect(renameTarget).toBe(initialChat)
        expect(state.draft).toBe(`${caller} edited title`)
        expect(state.saving).toBe(false)
        expect(toastMock).toHaveBeenCalledWith(`${caller}: state file read-only`, undefined, {
          tone: 'warning',
        })
        expect(
          botsMod.useBotsStore.getState().byId[botId]?.chats?.find((chat) => chat.id === 'chat-2')
            ?.title,
        ).toBe('Old Title')

        // Retry after editing or recovering succeeds: updates store and closes dialog.
        const retriedTitle = `${caller} retried title`
        state = { ...state, draft: retriedTitle }
        hostAtMock.mockResolvedValueOnce(makeBotWithChatTitle(retriedTitle))
        const savedOutcome = await submitBotChatRenameDialog({
          target: renameTarget,
          draft: state.draft,
          saving: state.saving,
          onSave,
          onClose,
          onSavingChange: (saving) => {
            state = { ...state, saving }
          },
        })

        expect(savedOutcome).toBe('saved')
        expect(onClose).toHaveBeenCalledTimes(1)
        expect(renameTarget).toBeNull()
        expect(state.saving).toBe(false)
        expect(hostAtMock).toHaveBeenLastCalledWith(null, 'bots.renameChat', {
          botId,
          chatId: 'chat-2',
          title: retriedTitle,
        })
        expect(
          botsMod.useBotsStore.getState().byId[botId]?.chats?.find((chat) => chat.id === 'chat-2')
            ?.title,
        ).toBe(retriedTitle)
      }
    })
  })

  describe('composer restoreAttachments / resetAttachments remote host routing (#7613)', () => {
    const REMOTE_HOST = '76137613761376137613761376137613'

    const makeAttachment = (id: string, name: string): Attachment => ({
      id,
      type: 'image',
      name,
      mimeType: 'image/png',
      size: 64,
      thumb: null,
      uri: null,
      sent: null,
      blob: null,
    })

    const attachmentRef = (attachment: Attachment): UserContent => ({
      type: 'ref',
      ref: { kind: 'attachment', attachment },
    })

    it('learns remote hostId in restoreAttachments, routes overflow/remove to remote host, and survives restart', async () => {
      const attachmentsMod = await import('@renderer/features/session/composer/attachments')
      const draftsMod = await import('@renderer/features/session/composer/drafts')
      const storeMod = await import('./attachments')

      const draft = 'remote-sess-restore-1'
      const removedRemote: string[] = []
      const removedLocal: string[] = []

      hostMock.mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === 'attachments.remove') removedLocal.push(String(params?.id))
        if (method === 'attachments.held') return Promise.resolve([])
        return Promise.resolve(undefined)
      })
      hostAtMock.mockImplementation(
        (hostId: string | null, method: string, params?: Record<string, unknown>) => {
          if (method === 'attachments.remove' && hostId === REMOTE_HOST) {
            removedRemote.push(String(params?.id))
          }
          if (method === 'attachments.held' && hostId === REMOTE_HOST) {
            return Promise.resolve((params?.ids as string[]) ?? [])
          }
          return Promise.resolve(undefined)
        },
      )

      await attachmentsMod.restoreDraftAttachments()

      // Fill the draft near the attachment limit, then restore two remote attachments so one fits
      // and the second overflows and must be removed on the remote host.
      const existing = Array.from({ length: ATTACHMENT_LIMIT - 1 }, (_, i) =>
        makeAttachment(`pre-${i}`, `pre-${i}.png`),
      )
      expect(
        attachmentsMod.restoreAttachments(draft, existing.map(attachmentRef), REMOTE_HOST),
      ).toBe(0)

      const keptRemote = makeAttachment('remote-keep-1', 'keep.png')
      const overflowRemote = makeAttachment('remote-overflow-1', 'overflow.png')
      const dropped = attachmentsMod.restoreAttachments(
        draft,
        [attachmentRef(keptRemote), attachmentRef(overflowRemote)],
        REMOTE_HOST,
      )
      expect(dropped).toBe(1)
      expect(attachmentHosts.get(keptRemote.id)).toBe(REMOTE_HOST)
      expect(attachmentHosts.get(overflowRemote.id)).toBe(REMOTE_HOST)
      expect(removedRemote).toEqual([overflowRemote.id])
      expect(removedLocal).toEqual([])

      // Persisted draft entries must carry hostId so a restart queries the remote host.
      draftsMod.flushDraft(draft)
      const persisted = draftsMod.readDraftAttachments(draft)
      expect(persisted).toHaveLength(ATTACHMENT_LIMIT)
      expect(persisted.every((item) => item.hostId === REMOTE_HOST)).toBe(true)

      // Removing a restored attachment from the composer routes attachments.remove to the remote host.
      const firstTile = storeMod.draftAttachments(draft)[0]!
      attachmentsMod.removeAttachment(draft, firstTile.key)
      expect(removedRemote).toEqual([overflowRemote.id, firstTile.attachment!.id])
      expect(removedLocal).toEqual([])
      draftsMod.flushDraft(draft)

      // Simulate a window restart: wipe in-memory attachment host tracking and reload modules.
      vi.resetModules()
      attachmentHosts.clear()
      hostMock.mockClear()
      hostAtMock.mockClear()

      const restartedAttachments = await import('@renderer/features/session/composer/attachments')
      const restartedStore = await import('./attachments')
      await restartedAttachments.restoreDraftAttachments()

      expect(hostMock).not.toHaveBeenCalledWith('attachments.held', expect.anything())
      expect(hostAtMock).toHaveBeenCalledWith(REMOTE_HOST, 'attachments.held', {
        ids: expect.arrayContaining([keptRemote.id]),
      })
      expect(attachmentHosts.get(keptRemote.id)).toBe(REMOTE_HOST)
      const restoredTiles = restartedStore.draftAttachments(draft)
      expect(restoredTiles.find((item) => item.attachment?.id === keptRemote.id)?.status).toBe(
        'ready',
      )
      expect(restoredTiles.every((item) => item.status === 'ready')).toBe(true)
    })

    it('learns remote hostId in resetAttachments, cleans discarded remote attachments, and survives restart', async () => {
      const attachmentsMod = await import('@renderer/features/session/composer/attachments')
      const draftsMod = await import('@renderer/features/session/composer/drafts')
      const storeMod = await import('./attachments')

      const draft = 'remote-sess-reset-1'
      const removedRemote: string[] = []
      const removedLocal: string[] = []

      hostMock.mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === 'attachments.remove') removedLocal.push(String(params?.id))
        if (method === 'attachments.held') return Promise.resolve([])
        return Promise.resolve(undefined)
      })
      hostAtMock.mockImplementation(
        (hostId: string | null, method: string, params?: Record<string, unknown>) => {
          if (method === 'attachments.remove' && hostId === REMOTE_HOST) {
            removedRemote.push(String(params?.id))
          }
          if (method === 'attachments.held' && hostId === REMOTE_HOST) {
            return Promise.resolve((params?.ids as string[]) ?? [])
          }
          return Promise.resolve(undefined)
        },
      )

      await attachmentsMod.restoreDraftAttachments()

      // Seed composer with a kept tile (missing host registration to cover legacy drafts) and a
      // rewound-message tile that Put back will discard.
      const keptAtt = makeAttachment('remote-kept', 'kept.png')
      const discardedAtt = makeAttachment('remote-discarded', 'discarded.png')
      const broughtBackAtt = makeAttachment('remote-back', 'back.png')

      attachmentsMod.restoreAttachments(
        draft,
        [attachmentRef(keptAtt), attachmentRef(discardedAtt)],
        null,
      )
      draftsMod.flushDraft(draft)
      expect(attachmentHosts.get(keptAtt.id)).toBeUndefined()

      // Put back wants [keptAtt, broughtBackAtt] on REMOTE_HOST and discards discardedAtt.
      attachmentsMod.resetAttachments(
        draft,
        [attachmentRef(keptAtt), attachmentRef(broughtBackAtt)],
        REMOTE_HOST,
      )
      draftsMod.flushDraft(draft)

      expect(removedRemote).toEqual([discardedAtt.id])
      expect(removedLocal).toEqual([])
      expect(attachmentHosts.get(keptAtt.id)).toBe(REMOTE_HOST)
      expect(attachmentHosts.get(broughtBackAtt.id)).toBe(REMOTE_HOST)
      expect(draftsMod.readDraftAttachments(draft)).toEqual([
        expect.objectContaining({
          attachment: expect.objectContaining({ id: keptAtt.id }),
          hostId: REMOTE_HOST,
        }),
        expect.objectContaining({
          attachment: expect.objectContaining({ id: broughtBackAtt.id }),
          hostId: REMOTE_HOST,
        }),
      ])

      // Removing a brought-back tile also routes to the remote host.
      const backTile = storeMod
        .draftAttachments(draft)
        .find((item) => item.attachment?.id === broughtBackAtt.id)!
      attachmentsMod.removeAttachment(draft, backTile.key)
      expect(removedRemote).toEqual([discardedAtt.id, broughtBackAtt.id])
      expect(removedLocal).toEqual([])

      // Restore broughtBackAtt again and simulate a restart.
      attachmentsMod.resetAttachments(
        draft,
        [attachmentRef(keptAtt), attachmentRef(broughtBackAtt)],
        REMOTE_HOST,
      )
      draftsMod.flushDraft(draft)

      vi.resetModules()
      attachmentHosts.clear()
      hostMock.mockClear()
      hostAtMock.mockClear()

      const restartedAttachments = await import('@renderer/features/session/composer/attachments')
      const restartedStore = await import('./attachments')
      await restartedAttachments.restoreDraftAttachments()

      expect(hostMock).not.toHaveBeenCalledWith('attachments.held', expect.anything())
      expect(hostAtMock).toHaveBeenCalledWith(REMOTE_HOST, 'attachments.held', {
        ids: [keptAtt.id, broughtBackAtt.id],
      })
      expect(attachmentHosts.get(keptAtt.id)).toBe(REMOTE_HOST)
      expect(attachmentHosts.get(broughtBackAtt.id)).toBe(REMOTE_HOST)
      expect(restartedStore.draftAttachments(draft).every((item) => item.status === 'ready')).toBe(
        true,
      )
    })

    it('propagates remote hostId through editFromMessage, putBackRewound, takeReturnedMessages, and createSession fallback', async () => {
      const attachmentsMod = await import('@renderer/features/session/composer/attachments')
      const draftsMod = await import('@renderer/features/session/composer/drafts')
      const actionsMod = await import('@renderer/app/actions')

      const remoteSessionId = 'sess-remote-7613'
      sessionHosts.set(remoteSessionId, REMOTE_HOST)

      const rewoundAtt = makeAttachment('att-rewound-1', 'rewound.png')
      const putBackAtt = makeAttachment('att-putback-1', 'putback.png')
      const returnedSessAtt = makeAttachment('att-returned-sess', 'returned-sess.png')
      const returnedNewAtt = makeAttachment('att-returned-new', 'returned-new.png')
      const failedCreateAtt = makeAttachment('att-create-fail', 'create-fail.png')
      const removedRemote: string[] = []
      const removedLocal: string[] = []

      hostMock.mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.rewind') {
          return Promise.resolve({
            content: [{ type: 'text', text: 'rewound text' }, attachmentRef(rewoundAtt)],
          })
        }
        if (method === 'sessions.putBack') {
          return Promise.resolve({
            draft: [{ type: 'text', text: 'original draft' }, attachmentRef(putBackAtt)],
          })
        }
        if (method === 'sessions.create') {
          return Promise.reject(new Error('start failed'))
        }
        if (method === 'attachments.remove') {
          removedLocal.push(String(params?.id))
        }
        if (method === 'attachments.held') {
          return Promise.resolve([])
        }
        return Promise.resolve(undefined)
      })
      hostAtMock.mockImplementation(
        (hostId: string | null, method: string, params?: Record<string, unknown>) => {
          if (method === 'sessions.takeReturned' && hostId === REMOTE_HOST) {
            if (params?.sessionId === remoteSessionId) {
              return Promise.resolve([
                {
                  sessionId: remoteSessionId,
                  content: [
                    { type: 'text', text: 'returned session prompt' },
                    attachmentRef(returnedSessAtt),
                  ],
                },
              ])
            }
            if (params?.sessionId === null) {
              return Promise.resolve([
                {
                  sessionId: null,
                  content: [
                    { type: 'text', text: 'returned new prompt' },
                    attachmentRef(returnedNewAtt),
                  ],
                },
              ])
            }
          }
          if (method === 'sessions.create' && hostId === REMOTE_HOST) {
            return Promise.reject(new Error('start failed'))
          }
          if (method === 'attachments.remove' && hostId === REMOTE_HOST) {
            removedRemote.push(String(params?.id))
          }
          return Promise.resolve(undefined)
        },
      )

      await attachmentsMod.restoreDraftAttachments()

      // 1. editFromMessage restores remote message attachment with REMOTE_HOST.
      await actionsMod.editFromMessage(remoteSessionId, 'entry-1')
      expect(attachmentHosts.get(rewoundAtt.id)).toBe(REMOTE_HOST)
      expect(draftsMod.readDraftAttachments(remoteSessionId)).toEqual([
        expect.objectContaining({
          attachment: expect.objectContaining({ id: rewoundAtt.id }),
          hostId: REMOTE_HOST,
        }),
      ])

      // 2. putBackRewound discards rewoundAtt on REMOTE_HOST and restores putBackAtt with REMOTE_HOST.
      await actionsMod.putBackRewound(remoteSessionId)
      expect(removedRemote).toEqual([rewoundAtt.id])
      expect(removedLocal).toEqual([])
      expect(attachmentHosts.get(putBackAtt.id)).toBe(REMOTE_HOST)
      expect(draftsMod.readDraftAttachments(remoteSessionId)).toEqual([
        expect.objectContaining({
          attachment: expect.objectContaining({ id: putBackAtt.id }),
          hostId: REMOTE_HOST,
        }),
      ])

      // 3. takeReturnedMessages restores remote session & remote New session attachments with REMOTE_HOST.
      await actionsMod.takeReturnedMessages(remoteSessionId, REMOTE_HOST)
      expect(attachmentHosts.get(returnedSessAtt.id)).toBe(REMOTE_HOST)
      expect(
        draftsMod
          .readDraftAttachments(remoteSessionId)
          .some((item) => item.attachment.id === returnedSessAtt.id && item.hostId === REMOTE_HOST),
      ).toBe(true)

      await actionsMod.takeReturnedMessages(null, REMOTE_HOST)
      expect(attachmentHosts.get(returnedNewAtt.id)).toBe(REMOTE_HOST)

      // 4. Failed remote createSession fallback restores prompt attachments with REMOTE_HOST.
      const remoteProject = `kettu-host:${REMOTE_HOST}:/srv/app`
      const draftKey = draftsMod.newSessionDraftId({ projectPath: remoteProject })
      await actionsMod.createSession('claude-code', remoteProject, null, [
        { type: 'text', text: 'initial prompt' },
        attachmentRef(failedCreateAtt),
      ])
      expect(attachmentHosts.get(failedCreateAtt.id)).toBe(REMOTE_HOST)
      expect(draftsMod.readDraftAttachments(draftKey)).toEqual([
        expect.objectContaining({
          attachment: expect.objectContaining({ id: failedCreateAtt.id }),
          hostId: REMOTE_HOST,
        }),
      ])
      expect(removedLocal).toEqual([])
    })
  })

  describe('marketplace store loadMcpChecks and loadMcpToolChanges snapshot merge (#7556)', () => {
    const connectedCheck = (tools = 4): import('@shared/mcp-discovery').McpCheck => ({
      state: 'connected',
      tools,
      startMs: 10,
      initializeMs: 8,
      toolsMs: 12,
    })

    const makeToolChanges = (
      serverId: string,
      added: string[],
      since = 100,
    ): import('@shared/mcp-insight').McpToolChanges => ({
      serverId,
      guard: 'hold',
      added,
      changed: [],
      removed: [],
      since,
    })

    it('overwrites stale cached error, needs-sign-in, and checking states with the host snapshot and prunes removed entries', async () => {
      const marketMod = await import('./marketplace')

      const snapshots: Record<string, import('@shared/mcp-discovery').McpCheck>[] = [
        {
          'server-err': connectedCheck(5),
          'server-auth': connectedCheck(3),
          'server-stuck': connectedCheck(2),
          'server-added': connectedCheck(1),
        },
        {},
        {},
      ]
      let call = 0
      const request = vi.fn((method: string) => {
        if (method === 'market.mcpChecks') {
          return Promise.resolve(snapshots[call++] ?? {})
        }
        return Promise.resolve(undefined)
      })
      const store = marketMod.createMarketplaceStore(
        request as unknown as import('@renderer/lib/host').HostRequest,
        vi.fn().mockResolvedValue({}),
      )

      // Seed stale failure/checking states from earlier pushes, plus an entry that will be removed.
      store.getState().mcpCheckChanged('server-err', {
        state: 'error',
        reason: 'timeout',
        seconds: 30,
      })
      store.getState().mcpCheckChanged('server-auth', { state: 'needs-sign-in' })
      store.getState().mcpCheckChanged('server-stuck', { state: 'checking' })
      store.getState().mcpCheckChanged('server-removed', { state: 'error', reason: 'exited' })

      // Fresh host snapshot replaces every stale entry and removes server-removed.
      await store.getState().loadMcpChecks()
      expect(store.getState().mcpChecks).toEqual({
        'server-err': connectedCheck(5),
        'server-auth': connectedCheck(3),
        'server-stuck': connectedCheck(2),
        'server-added': connectedCheck(1),
      })

      // Empty snapshot after host restart or uninstall clears all previously cached checks.
      await store.getState().loadMcpChecks()
      expect(store.getState().mcpChecks).toEqual({})

      // A subsequent empty snapshot when cache is already empty does not notify subscribers.
      const listener = vi.fn()
      const unsub = store.subscribe(listener)
      await store.getState().loadMcpChecks()
      unsub()
      expect(listener).not.toHaveBeenCalled()
      expect(store.getState().mcpChecks).toEqual({})
    })

    it('preserves newer mid-flight mcpCheckChanged pushes while dropping stale entries and guarding out-of-order loads', async () => {
      vi.setSystemTime(0)
      const marketMod = await import('./marketplace')

      const read1 = deferred<Record<string, import('@shared/mcp-discovery').McpCheck>>()
      const read2 = deferred<Record<string, import('@shared/mcp-discovery').McpCheck>>()
      const read3 = deferred<Record<string, import('@shared/mcp-discovery').McpCheck>>()
      const read4 = deferred<Record<string, import('@shared/mcp-discovery').McpCheck>>()
      let calls = 0

      const request = vi.fn((method: string) => {
        if (method === 'market.mcpChecks') {
          calls++
          if (calls === 1) return read1.promise
          if (calls === 2) return read2.promise
          if (calls === 3) return read3.promise
          return read4.promise
        }
        if (method === 'market.connections') return Promise.resolve({})
        if (method === 'market.mcpToolChanges') return Promise.resolve([])
        if (method === 'market.discoverMcp') return Promise.resolve({ servers: [], agents: [] })
        if (method === 'market.mcpTerminal') return Promise.resolve([])
        return Promise.resolve(undefined)
      })
      const store = marketMod.createMarketplaceStore(
        request as unknown as import('@renderer/lib/host').HostRequest,
        vi.fn().mockResolvedValue({}),
      )

      // Seed prior stale entries before read1 starts.
      store.getState().mcpCheckChanged('server-a', { state: 'error', reason: 'cannot-connect' })
      store.getState().mcpCheckChanged('server-stale', { state: 'checking' })

      const pendingRead1 = store.getState().loadMcpChecks()

      // Newer pushes arrive while read1 is in flight.
      store.getState().mcpCheckChanged('server-a', connectedCheck(6))
      store.getState().mcpCheckChanged('server-new', { state: 'checking' })

      // read1 resolves with a stale snapshot captured before the mid-flight pushes.
      read1.resolve({
        'server-a': { state: 'error', reason: 'cannot-connect' },
        'server-b': connectedCheck(2),
      })
      await pendingRead1

      // Mid-flight pushes win over read1, server-b is applied, and unpushed server-stale is pruned.
      expect(store.getState().mcpChecks).toEqual({
        'server-a': connectedCheck(6),
        'server-b': connectedCheck(2),
        'server-new': { state: 'checking' },
      })

      // Overlapping read2 and read3 started after those pushes: read3 settles first, read2 last.
      const pendingRead2 = store.getState().loadMcpChecks()
      const pendingRead3 = store.getState().loadMcpChecks()

      read3.resolve({
        'server-b': connectedCheck(2),
      })
      await pendingRead3

      // Subsequent snapshot is authoritative and drops server-a and server-new.
      expect(store.getState().mcpChecks).toEqual({
        'server-b': connectedCheck(2),
      })

      // Out-of-order older read2 must be discarded.
      read2.resolve({
        'server-a': { state: 'error', reason: 'timeout' },
      })
      await pendingRead2
      expect(store.getState().mcpChecks).toEqual({
        'server-b': connectedCheck(2),
      })

      // A failing read on a fresh store keeps pushed checks intact and leaves visitAuxiliary eligible.
      const failDeferred = deferred<Record<string, import('@shared/mcp-discovery').McpCheck>>()
      const freshCalls: string[] = []
      const freshStore = marketMod.createMarketplaceStore(
        vi.fn((method: string) => {
          freshCalls.push(method)
          if (method === 'market.mcpChecks') {
            return freshCalls.filter((m) => m === 'market.mcpChecks').length === 1
              ? failDeferred.promise
              : read4.promise
          }
          if (method === 'market.connections') return Promise.resolve({})
          if (method === 'market.mcpToolChanges') return Promise.resolve([])
          if (method === 'market.discoverMcp') return Promise.resolve({ servers: [], agents: [] })
          if (method === 'market.mcpTerminal') return Promise.resolve([])
          return Promise.resolve(undefined)
        }) as unknown as import('@renderer/lib/host').HostRequest,
        vi.fn().mockResolvedValue({}),
      )

      freshStore.getState().mcpCheckChanged('server-z', connectedCheck(9))
      const failedLoad = freshStore.getState().loadMcpChecks()
      failDeferred.reject(new Error('host offline'))
      await failedLoad

      expect(freshStore.getState().mcpChecks).toEqual({
        'server-z': connectedCheck(9),
      })

      // Because the failed load did not record auxReadAt.mcpChecks, visitAuxiliary retries.
      freshStore.getState().visitAuxiliary()
      expect(freshCalls.filter((m) => m === 'market.mcpChecks')).toHaveLength(2)
      read4.resolve({})
      await flushMicrotasks()
      expect(freshStore.getState().mcpChecks).toEqual({})
    })

    it('routes remote hostScopeEvent market.mcpCheckChanged through push-version tracking without touching LOCAL_SCOPE', async () => {
      vi.stubGlobal('window', {
        kettu: {
          client: 'desktop',
          app: { setUnsaved: setUnsavedMock },
          hosts: {
            request: vi.fn().mockResolvedValue({}),
          },
        },
      })

      const snapshot1 = deferred<Record<string, import('@shared/mcp-discovery').McpCheck>>()
      const snapshot2 = deferred<Record<string, import('@shared/mcp-discovery').McpCheck>>()
      let checkCalls = 0
      hostAtMock.mockImplementation((_hostId: string | null, method: string) => {
        if (method === 'market.mcpChecks') {
          checkCalls++
          return checkCalls === 1 ? snapshot1.promise : snapshot2.promise
        }
        if (method === 'plugins.list') return Promise.resolve({ plugins: [] })
        return Promise.resolve({})
      })

      const hostScopeMod = await import('./host-scope')
      const remoteScope = hostScopeMod.hostScope('remote-scope-7556')
      await flushMicrotasks()

      // Seed a stale error on the remote scope before snapshot1 starts.
      hostScopeMod.hostScopeEvent('remote-scope-7556', {
        type: 'market.mcpCheckChanged',
        serverId: 'server-stale',
        check: { state: 'error', reason: 'timeout' },
      })

      const pending1 = remoteScope.useMarketplaceStore.getState().loadMcpChecks()

      // Mid-flight remote push arrives via hostScopeEvent.
      hostScopeMod.hostScopeEvent('remote-scope-7556', {
        type: 'market.mcpCheckChanged',
        serverId: 'server-a',
        check: connectedCheck(7),
      })

      snapshot1.resolve({
        'server-a': { state: 'error', reason: 'cannot-connect' },
        'server-b': connectedCheck(2),
      })
      await pending1

      expect(remoteScope.useMarketplaceStore.getState().mcpChecks).toEqual({
        'server-a': connectedCheck(7),
        'server-b': connectedCheck(2),
      })
      expect(hostScopeMod.LOCAL_SCOPE.useMarketplaceStore.getState().mcpChecks).toEqual({})

      // A later empty snapshot from the remote host clears cached checks cleanly.
      const pending2 = remoteScope.useMarketplaceStore.getState().loadMcpChecks()
      snapshot2.resolve({})
      await pending2
      expect(remoteScope.useMarketplaceStore.getState().mcpChecks).toEqual({})
    })

    it('merges loadMcpToolChanges snapshots with mid-flight mcpToolsChanged updates, null clearances, and revision guards', async () => {
      vi.setSystemTime(0)
      const marketMod = await import('./marketplace')

      const read1 = deferred<import('@shared/mcp-insight').McpToolChanges[]>()
      const read2 = deferred<import('@shared/mcp-insight').McpToolChanges[]>()
      const read3 = deferred<import('@shared/mcp-insight').McpToolChanges[]>()
      let calls = 0

      const request = vi.fn((method: string) => {
        if (method === 'market.mcpToolChanges') {
          calls++
          if (calls === 1) return read1.promise
          if (calls === 2) return read2.promise
          return read3.promise
        }
        if (method === 'market.connections') return Promise.resolve({})
        if (method === 'market.mcpChecks') return Promise.resolve({})
        if (method === 'market.discoverMcp') return Promise.resolve({ servers: [], agents: [] })
        if (method === 'market.mcpTerminal') return Promise.resolve([])
        return Promise.resolve(undefined)
      })
      const store = marketMod.createMarketplaceStore(
        request as unknown as import('@renderer/lib/host').HostRequest,
        vi.fn().mockResolvedValue({}),
      )

      // Seed prior stale entries before read1 starts.
      store
        .getState()
        .mcpToolsChanged('server-stale', makeToolChanges('server-stale', ['old-tool'], 10))
      store
        .getState()
        .mcpToolsChanged(
          'server-accepted-cached',
          makeToolChanges('server-accepted-cached', ['t1'], 20),
        )

      const pendingRead1 = store.getState().loadMcpToolChanges()

      // Mid-flight: two servers are accepted (one cached, one not yet in local cache) and one drifts.
      store.getState().mcpToolsChanged('server-accepted-cached', null)
      store.getState().mcpToolsChanged('server-accepted-uncached', null)
      const freshDrift = makeToolChanges('server-drifted', ['new-tool'], 200)
      store.getState().mcpToolsChanged('server-drifted', freshDrift)

      const hostOnly = makeToolChanges('server-host', ['host-tool'], 150)
      read1.resolve([
        makeToolChanges('server-accepted-cached', ['t1'], 20),
        makeToolChanges('server-accepted-uncached', ['t2'], 30),
        makeToolChanges('server-drifted', ['stale-tool'], 50),
        hostOnly,
      ])
      await pendingRead1

      // Cleared servers stay absent, mid-flight drift wins, host-only is added, stale entry is pruned.
      expect(store.getState().mcpToolChanges).toEqual({
        'server-drifted': freshDrift,
        'server-host': hostOnly,
      })

      // Overlapping read2 and read3: older read2 settling first must not clear auxInFlight or write state.
      const pendingRead2 = store.getState().loadMcpToolChanges()
      const pendingRead3 = store.getState().loadMcpToolChanges()
      expect(calls).toBe(3)

      read2.resolve([makeToolChanges('server-stale', ['resurrected'], 1)])
      await pendingRead2
      expect(store.getState().mcpToolChanges).toEqual({
        'server-drifted': freshDrift,
        'server-host': hostOnly,
      })

      // Because read3 is still in flight, visitAuxiliary must not issue a duplicate read4.
      store.getState().visitAuxiliary()
      expect(calls).toBe(3)

      // read3 settles as authoritative empty snapshot and clears all tool-change alerts.
      read3.resolve([])
      await pendingRead3
      expect(store.getState().mcpToolChanges).toEqual({})
    })
  })

  describe('session delete, remove, and archive cache cleanup (#7720)', () => {
    function makeSession(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
      return {
        id,
        agentId: 'claude-code',
        projectPath: '/project',
        scratch: false,
        title: id,
        status: 'ready',
        attention: 'none',
        permissionCount: 0,
        createdAt: 1,
        updatedAt: 10,
        parentId: null,
        origin: 'user',
        routine: null,
        description: null,
        missing: false,
        branch: null,
        pr: null,
        cache: null,
        model: null,
        pinnedAt: null,
        archivedAt: null,
        acpSessionId: null,
        ...overrides,
      }
    }

    function makeSideImage(key: string, thumb: string, data: string) {
      return {
        key,
        name: `${key}.png`,
        status: 'ready' as const,
        mimeType: 'image/png',
        size: data.length,
        thumb,
        pixels: { width: 100, height: 100 },
        scaled: null,
        data,
        blob: null,
        error: null,
      }
    }

    it('clears side-chat drafts/images, thought translations, usage context, file reviews, reply comments, and composer draft stores on deleteSession and sessionRemoved without touching other sessions', async () => {
      const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
      try {
        const actionsMod = await import('../app/actions')
        const sessionsMod = await import('./sessions')
        const threadsMod = await import('./threads')
        const sideChatMod = await import('./side-chat')
        const thoughtsMod = await import('./thought-translations')
        const usageMod = await import('./usage')
        const fileReviewsMod = await import('./file-reviews')
        const replyCommentsMod = await import('./reply-comments')
        const draftsMod = await import('../features/session/composer/drafts')
        const mentionsMod = await import('../features/session/composer/plugin-mentions')
        const sessionMentionsMod = await import('../features/session/composer/session-mentions')
        const delegationMod = await import('../features/session/composer/delegation')

        // Seed parent + child subtree, a prefix-similar survivor ('s-parent-2'), a removed-by-host session, and an active survivor.
        sessionsMod.useSessionsStore
          .getState()
          .setAll([
            makeSession('s-parent'),
            makeSession('s-child', { parentId: 's-parent' }),
            makeSession('s-parent-2'),
            makeSession('s-rem'),
            makeSession('s-active'),
          ])
        await flushMicrotasks()

        // Seed persisted localStorage reply comments before reading via commentsOf() so module-level `stored` caches them.
        const seedStoredComment = (sessionId: string, commentId: string) => {
          localStorage.setItem(
            `draft:${sessionId}`,
            JSON.stringify({
              text: `draft-${sessionId}`,
              attachments: [],
              comments: [
                {
                  id: commentId,
                  entryId: 'e1',
                  passage: 'quoted',
                  start: 0,
                  end: 6,
                  comment: `note-${sessionId}`,
                },
              ],
            }),
          )
        }
        seedStoredComment('s-parent', 'c-parent')
        seedStoredComment('s-child', 'c-child')
        seedStoredComment('s-parent-2', 'c-parent-2')
        seedStoredComment('s-rem', 'c-rem')
        seedStoredComment('s-active', 'c-active')

        const parentStoredRef = replyCommentsMod.commentsOf('s-parent')
        const childStoredRef = replyCommentsMod.commentsOf('s-child')
        const parent2StoredRef = replyCommentsMod.commentsOf('s-parent-2')
        const remStoredRef = replyCommentsMod.commentsOf('s-rem')
        const activeStoredRef = replyCommentsMod.commentsOf('s-active')
        expect(parentStoredRef).toHaveLength(1)
        expect(childStoredRef).toHaveLength(1)

        // Also populate in-memory `bySession` on s-parent and s-active, while leaving s-child and s-rem only in module-level `stored`.
        replyCommentsMod.editComment('s-parent', 'c-parent', 'edited-parent')
        replyCommentsMod.editComment('s-active', 'c-active', 'edited-active')
        replyCommentsMod.hoverComment('c-parent')

        // Seed replicas, side-chat drafts/images/overrides/focus/seen, thought translations, usage context, file reviews, and composer draft stores.
        const allIds = ['s-parent', 's-child', 's-parent-2', 's-rem', 's-active']
        const reviewIds: Record<string, string> = {}
        for (const id of allIds) {
          threadsMod.useThreadsStore.setState((s) => ({
            replicas: {
              ...s.replicas,
              [id]: {
                state: null,
                seq: 1,
                status: 'ready',
                error: null,
                older: null,
                loadingOlder: false,
                olderFailure: null,
                gap: null,
                plan: null,
                writingStalled: false,
              },
            },
          }))
          sideChatMod.setSideDraft(id, {
            text: `side-${id}`,
            quote: `quote-${id}`,
            images: [makeSideImage(`k-${id}`, `blob:side-${id}`, `BASE64_${id}`)],
          })
          sideChatMod.setSideOverride(id, { model: `model-${id}` })
          sideChatMod.useSideChatStore.setState((s) => ({
            focus: { ...s.focus, [id]: 2 },
            seen: { ...s.seen, [id]: 100 },
          }))
          await thoughtsMod.useThoughtTranslationsStore
            .getState()
            .translate(id, 'e1', 'thinking', 'zh', async () => ({
              translation: `zh-${id}`,
              agent: 'claude-code',
            }))
          usageMod.useUsageStore.setState((s) => ({
            context: {
              ...s.context,
              [id]: { key: '10/100', breakdown: null, loading: false, error: null },
            },
          }))
          const review = fileReviewsMod.addFileReview(id, {
            projectPath: '/project',
            path: 'a.ts',
            startLine: 1,
            endLine: 2,
            text: 'const x = 1',
            comment: `review-${id}`,
          })
          reviewIds[id] = review.id
          fileReviewsMod.setReviewDraft(id, 'a.ts', 5, 6, `draft-review-${id}`)
          mentionsMod.setDraftMentions(id, [
            { pluginId: 'p1', source: 's', item: 'i1', word: 'item', name: 'Item' },
          ])
          sessionMentionsMod.setDraftSessionMentions(id, [
            {
              kind: 'session',
              id: 'sm1',
              sessionId: 'other',
              hostId: null,
              projectPath: '/project',
              projectName: 'project',
              title: 'Other',
            },
          ])
          delegationMod.setDraftDelegateTarget(id, {
            agentId: 'codex',
            name: 'Codex',
          })
        }
        fileReviewsMod.hoverFileReview(reviewIds['s-parent']!)

        // Failed delete must preserve every store and never revoke ObjectURLs.
        hostMock.mockImplementationOnce(() => Promise.reject(new Error('delete failed')))
        await expect(actionsMod.deleteSession('s-parent')).rejects.toThrow('delete failed')
        expect(revokeSpy).not.toHaveBeenCalled()
        expect(sideChatMod.useSideChatStore.getState().drafts['s-parent']).toBeDefined()
        expect(sideChatMod.useSideChatStore.getState().drafts['s-child']).toBeDefined()
        expect(usageMod.useUsageStore.getState().context['s-parent']).toBeDefined()
        expect(fileReviewsMod.useFileReviewsStore.getState().byPanel['s-parent']).toBeDefined()
        expect(
          replyCommentsMod.useReplyCommentsStore.getState().bySession['s-parent'],
        ).toBeDefined()

        // Successful delete of s-parent cleans both s-parent and s-child, keeping s-parent-2, s-rem, s-active.
        hostMock.mockResolvedValue(undefined)
        await actionsMod.deleteSession('s-parent')

        for (const gone of ['s-parent', 's-child']) {
          expect(threadsMod.useThreadsStore.getState().replicas[gone]).toBeUndefined()
          expect(sideChatMod.useSideChatStore.getState().drafts[gone]).toBeUndefined()
          expect(sideChatMod.useSideChatStore.getState().overrides[gone]).toBeUndefined()
          expect(sideChatMod.useSideChatStore.getState().focus[gone]).toBeUndefined()
          expect(sideChatMod.useSideChatStore.getState().seen[gone]).toBeUndefined()
          expect(usageMod.useUsageStore.getState().context[gone]).toBeUndefined()
          expect(fileReviewsMod.useFileReviewsStore.getState().byPanel[gone]).toBeUndefined()
          expect(
            Object.keys(fileReviewsMod.useFileReviewsStore.getState().drafts).filter((k) =>
              k.startsWith(`${gone}\0`),
            ),
          ).toEqual([])
          expect(
            Object.keys(thoughtsMod.useThoughtTranslationsStore.getState().records).filter((k) =>
              k.startsWith(`${gone}\0`),
            ),
          ).toEqual([])
          expect(replyCommentsMod.useReplyCommentsStore.getState().bySession[gone]).toBeUndefined()
          expect(replyCommentsMod.commentsOf(gone)).toEqual([])
          expect(draftsMod.readDraft(gone)).toBe('')
          expect(mentionsMod.draftMentions(gone)).toEqual([])
          expect(sessionMentionsMod.draftSessionMentions(gone)).toEqual([])
          expect(delegationMod.draftDelegateTarget(gone)).toBeNull()
        }
        // Deleted session's hovered review and reply comment were cleared.
        expect(fileReviewsMod.useFileReviewsStore.getState().hovered).toBeNull()
        expect(replyCommentsMod.useReplyCommentsStore.getState().hovered).toBeNull()
        expect(revokeSpy).toHaveBeenCalledWith('blob:side-s-parent')
        expect(revokeSpy).toHaveBeenCalledWith('blob:side-s-child')
        expect(revokeSpy).not.toHaveBeenCalledWith('blob:side-s-parent-2')
        expect(revokeSpy).not.toHaveBeenCalledWith('blob:side-s-active')

        // Active and prefix-similar sessions remain untouched.
        for (const kept of ['s-parent-2', 's-rem', 's-active']) {
          expect(threadsMod.useThreadsStore.getState().replicas[kept]).toBeDefined()
          expect(sideChatMod.useSideChatStore.getState().drafts[kept]?.text).toBe(`side-${kept}`)
          expect(sideChatMod.useSideChatStore.getState().overrides[kept]?.model).toBe(
            `model-${kept}`,
          )
          expect(sideChatMod.useSideChatStore.getState().focus[kept]).toBe(2)
          expect(sideChatMod.useSideChatStore.getState().seen[kept]).toBe(100)
          expect(usageMod.useUsageStore.getState().context[kept]).toBeDefined()
          expect(fileReviewsMod.useFileReviewsStore.getState().byPanel[kept]).toHaveLength(1)
          expect(fileReviewsMod.getReviewDraft(kept, 'a.ts', 5, 6)).toBe(`draft-review-${kept}`)
          expect(
            thoughtsMod.thoughtTranslationOf(
              thoughtsMod.useThoughtTranslationsStore.getState().records,
              kept,
              'e1',
              'thinking',
              'zh',
            ).translation,
          ).toBe(`zh-${kept}`)
          expect(mentionsMod.draftMentions(kept)).toHaveLength(1)
          expect(sessionMentionsMod.draftSessionMentions(kept)).toHaveLength(1)
          expect(delegationMod.draftDelegateTarget(kept)).toEqual({
            agentId: 'codex',
            name: 'Codex',
          })
        }
        expect(replyCommentsMod.commentsOf('s-parent-2')).toBe(parent2StoredRef)
        expect(replyCommentsMod.commentsOf('s-rem')).toBe(remStoredRef)
        expect(replyCommentsMod.commentsOf('s-active')).toHaveLength(1)
        expect(activeStoredRef).toHaveLength(1)

        // Now hover active session's review and comment, then remove s-rem via host sessionRemoved().
        fileReviewsMod.hoverFileReview(reviewIds['s-active']!)
        replyCommentsMod.hoverComment('c-active')
        revokeSpy.mockClear()

        actionsMod.sessionRemoved('s-rem')

        expect(threadsMod.useThreadsStore.getState().replicas['s-rem']).toBeUndefined()
        expect(sideChatMod.useSideChatStore.getState().drafts['s-rem']).toBeUndefined()
        expect(sideChatMod.useSideChatStore.getState().overrides['s-rem']).toBeUndefined()
        expect(sideChatMod.useSideChatStore.getState().focus['s-rem']).toBeUndefined()
        expect(sideChatMod.useSideChatStore.getState().seen['s-rem']).toBeUndefined()
        expect(usageMod.useUsageStore.getState().context['s-rem']).toBeUndefined()
        expect(fileReviewsMod.useFileReviewsStore.getState().byPanel['s-rem']).toBeUndefined()
        expect(fileReviewsMod.getReviewDraft('s-rem', 'a.ts', 5, 6)).toBe('')
        expect(replyCommentsMod.useReplyCommentsStore.getState().bySession['s-rem']).toBeUndefined()
        expect(replyCommentsMod.commentsOf('s-rem')).toEqual([])
        expect(revokeSpy).toHaveBeenCalledTimes(1)
        expect(revokeSpy).toHaveBeenCalledWith('blob:side-s-rem')

        // Active session's hovered review and reply comment are preserved when another session is removed.
        expect(fileReviewsMod.useFileReviewsStore.getState().hovered).toBe(reviewIds['s-active'])
        expect(replyCommentsMod.useReplyCommentsStore.getState().hovered).toBe('c-active')

        // Idempotent second removal does not double-revoke or error.
        revokeSpy.mockClear()
        actionsMod.sessionRemoved('s-rem')
        expect(revokeSpy).not.toHaveBeenCalled()
      } finally {
        revokeSpy.mockRestore()
      }
    })

    it('clears ephemeral caches on archiveSession and archiveMany while preserving persisted drafts and failed archives', async () => {
      const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
      try {
        const actionsMod = await import('../app/actions')
        const sessionsMod = await import('./sessions')
        const threadsMod = await import('./threads')
        const sideChatMod = await import('./side-chat')
        const thoughtsMod = await import('./thought-translations')
        const usageMod = await import('./usage')
        const fileReviewsMod = await import('./file-reviews')
        const replyCommentsMod = await import('./reply-comments')

        sessionsMod.useSessionsStore
          .getState()
          .setAll([makeSession('s-arch'), makeSession('s-batch-ok'), makeSession('s-batch-fail')])
        await flushMicrotasks()

        for (const id of ['s-arch', 's-batch-ok', 's-batch-fail']) {
          localStorage.setItem(
            `draft:${id}`,
            JSON.stringify({
              text: `keep-draft-${id}`,
              attachments: [],
              comments: [
                {
                  id: `c-${id}`,
                  entryId: 'e1',
                  passage: 'p',
                  start: 0,
                  end: 1,
                  comment: `persisted-${id}`,
                },
              ],
            }),
          )
          threadsMod.useThreadsStore.setState((s) => ({
            replicas: {
              ...s.replicas,
              [id]: {
                state: null,
                seq: 1,
                status: 'ready',
                error: null,
                older: null,
                loadingOlder: false,
                olderFailure: null,
                gap: null,
                plan: null,
                writingStalled: false,
              },
            },
          }))
          sideChatMod.setSideDraft(id, {
            text: `side-${id}`,
            images: [makeSideImage(`k-${id}`, `blob:arch-${id}`, `BIG_${id}`)],
          })
          sideChatMod.setSideOverride(id, { effort: 'high' })
          await thoughtsMod.useThoughtTranslationsStore
            .getState()
            .translate(id, 'e1', 'thought', 'zh', async () => ({
              translation: `t-${id}`,
              agent: 'claude-code',
            }))
          usageMod.useUsageStore.setState((s) => ({
            context: {
              ...s.context,
              [id]: { key: '5/100', breakdown: null, loading: false, error: null },
            },
          }))
          fileReviewsMod.addFileReview(id, {
            projectPath: '/project',
            path: 'b.ts',
            startLine: 1,
            endLine: 1,
            text: 'x',
            comment: 'c',
          })
          fileReviewsMod.setReviewDraft(id, 'b.ts', 2, 3, 'unfinished')
          // Hydrate into module-level `stored` cache.
          expect(replyCommentsMod.commentsOf(id)).toHaveLength(1)
        }

        const cachedBeforeArchive = replyCommentsMod.commentsOf('s-arch')
        hostMock.mockImplementation((method: string, params?: { sessionId?: string }) => {
          if (method === 'sessions.archive' && params?.sessionId === 's-batch-fail') {
            return Promise.reject(new Error('archive failed'))
          }
          return Promise.resolve(undefined)
        })

        await actionsMod.archiveSession('s-arch')
        await actionsMod.archiveMany(['s-batch-ok', 's-batch-fail'])

        for (const id of ['s-arch', 's-batch-ok']) {
          expect(threadsMod.useThreadsStore.getState().replicas[id]).toBeUndefined()
          expect(sideChatMod.useSideChatStore.getState().drafts[id]).toBeUndefined()
          expect(sideChatMod.useSideChatStore.getState().overrides[id]).toBeUndefined()
          expect(usageMod.useUsageStore.getState().context[id]).toBeUndefined()
          expect(fileReviewsMod.useFileReviewsStore.getState().byPanel[id]).toBeUndefined()
          expect(fileReviewsMod.getReviewDraft(id, 'b.ts', 2, 3)).toBe('')
          expect(
            Object.keys(thoughtsMod.useThoughtTranslationsStore.getState().records).filter((k) =>
              k.startsWith(`${id}\0`),
            ),
          ).toEqual([])
          expect(replyCommentsMod.useReplyCommentsStore.getState().bySession[id]).toBeUndefined()
        }
        expect(revokeSpy).toHaveBeenCalledWith('blob:arch-s-arch')
        expect(revokeSpy).toHaveBeenCalledWith('blob:arch-s-batch-ok')
        expect(revokeSpy).not.toHaveBeenCalledWith('blob:arch-s-batch-fail')

        // Module-level `stored` cache was evicted on archive, yet persisted localStorage comments remain restorable on unarchive.
        const reloadedAfterArchive = replyCommentsMod.commentsOf('s-arch')
        expect(reloadedAfterArchive).not.toBe(cachedBeforeArchive)
        expect(reloadedAfterArchive[0]?.comment).toBe('persisted-s-arch')

        // Failed archive in archiveMany stays intact across all stores.
        expect(threadsMod.useThreadsStore.getState().replicas['s-batch-fail']).toBeDefined()
        expect(sideChatMod.useSideChatStore.getState().drafts['s-batch-fail']).toBeDefined()
        expect(usageMod.useUsageStore.getState().context['s-batch-fail']).toBeDefined()
        expect(fileReviewsMod.useFileReviewsStore.getState().byPanel['s-batch-fail']).toHaveLength(
          1,
        )
      } finally {
        revokeSpy.mockRestore()
      }
    })

    it('discards late thought translations, usage context reads, and in-flight side-chat image preparations after session cleanup', async () => {
      const prepareCalls = new Map<
        string,
        Deferred<{
          thumb: string
          width: number
          height: number
          bytes: ArrayBuffer
          mimeType: string
          scaled: null
          ms: number
        }>
      >()
      vi.doMock('@renderer/features/session/composer/image-work', () => ({
        prepareImage: (blob: Blob) => {
          const d = deferred<{
            thumb: string
            width: number
            height: number
            bytes: ArrayBuffer
            mimeType: string
            scaled: null
            ms: number
          }>()
          prepareCalls.set((blob as File).name, d)
          return d.promise
        },
      }))
      const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
      try {
        const actionsMod = await import('../app/actions')
        const threadsMod = await import('./threads')
        const thoughtsMod = await import('./thought-translations')
        const usageMod = await import('./usage')
        const sideChatMod = await import('./side-chat')
        const replyCommentsMod = await import('./reply-comments')

        // 1. In-flight thought translations (resolve and reject) discarded after forgetSession.
        const tOk = deferred<{ translation: string; agent: string }>()
        const tErr = deferred<{ translation: string; agent: string }>()
        const tLive = deferred<{ translation: string; agent: string }>()
        const pOk = thoughtsMod.useThoughtTranslationsStore
          .getState()
          .translate('s-t-ok', 'e1', 'raw', 'zh', () => tOk.promise)
        const pErr = thoughtsMod.useThoughtTranslationsStore
          .getState()
          .translate('s-t-err', 'e1', 'raw', 'zh', () => tErr.promise)
        const pLive = thoughtsMod.useThoughtTranslationsStore
          .getState()
          .translate('s-t-live', 'e1', 'raw', 'zh', () => tLive.promise)

        threadsMod.forgetSession('s-t-ok')
        threadsMod.forgetSession('s-t-err')

        tOk.resolve({ translation: 'stale-ok', agent: 'claude-code' })
        tErr.reject(new Error('stale-err'))
        tLive.resolve({ translation: 'live-ok', agent: 'claude-code' })
        await Promise.all([pOk, pErr, pLive])

        expect(
          thoughtsMod.thoughtTranslationOf(
            thoughtsMod.useThoughtTranslationsStore.getState().records,
            's-t-ok',
            'e1',
            'raw',
            'zh',
          ).status,
        ).toBe('idle')
        expect(
          thoughtsMod.thoughtTranslationOf(
            thoughtsMod.useThoughtTranslationsStore.getState().records,
            's-t-err',
            'e1',
            'raw',
            'zh',
          ).status,
        ).toBe('idle')
        expect(
          thoughtsMod.thoughtTranslationOf(
            thoughtsMod.useThoughtTranslationsStore.getState().records,
            's-t-live',
            'e1',
            'raw',
            'zh',
          ).translation,
        ).toBe('live-ok')

        // 2. In-flight usage context reads (resolve and reject) discarded after forgetSession.
        const ctxOk = deferred<{ used: number; size: number; observedAt: number; parts: [] }>()
        const ctxErr = deferred<{ used: number; size: number; observedAt: number; parts: [] }>()
        const ctxLive = deferred<{ used: number; size: number; observedAt: number; parts: [] }>()
        hostMock.mockImplementation((method: string, params?: { sessionId?: string }) => {
          if (method === 'sessions.context') {
            if (params?.sessionId === 's-c-ok') return ctxOk.promise
            if (params?.sessionId === 's-c-err') return ctxErr.promise
            if (params?.sessionId === 's-c-live') return ctxLive.promise
          }
          return Promise.resolve(undefined)
        })
        usageMod.loadContext('s-c-ok', '1/10')
        usageMod.loadContext('s-c-err', '1/10')
        usageMod.loadContext('s-c-live', '1/10')

        threadsMod.forgetSession('s-c-ok')
        threadsMod.forgetSession('s-c-err')

        ctxOk.resolve({ used: 5, size: 10, observedAt: Date.now(), parts: [] })
        ctxErr.reject(new Error('gone'))
        ctxLive.resolve({ used: 7, size: 10, observedAt: Date.now(), parts: [] })
        await flushMicrotasks()

        expect(usageMod.useUsageStore.getState().context['s-c-ok']).toBeUndefined()
        expect(usageMod.useUsageStore.getState().context['s-c-err']).toBeUndefined()
        expect(usageMod.useUsageStore.getState().context['s-c-live']?.key).toBe('7/10')

        // 3. In-flight side-chat image prepareImage discarded and blob thumb revoked after sessionRemoved.
        const goneFile = new File([new Uint8Array([1, 2, 3])], 'gone.png', { type: 'image/png' })
        const liveFile = new File([new Uint8Array([4, 5, 6])], 'live.png', { type: 'image/png' })
        sideChatMod.attachSideImages('s-img-gone', [goneFile])
        sideChatMod.attachSideImages('s-img-live', [liveFile])

        actionsMod.sessionRemoved('s-img-gone')

        prepareCalls.get('gone.png')!.resolve({
          thumb: 'blob:late-gone-thumb',
          width: 10,
          height: 10,
          bytes: new Uint8Array([1, 2, 3]).buffer,
          mimeType: 'image/png',
          scaled: null,
          ms: 1,
        })
        prepareCalls.get('live.png')!.resolve({
          thumb: 'data:image/webp;base64,LIVE',
          width: 10,
          height: 10,
          bytes: new Uint8Array([4, 5, 6]).buffer,
          mimeType: 'image/png',
          scaled: null,
          ms: 1,
        })
        await flushMicrotasks()

        expect(sideChatMod.useSideChatStore.getState().drafts['s-img-gone']).toBeUndefined()
        expect(revokeSpy).toHaveBeenCalledWith('blob:late-gone-thumb')
        expect(
          sideChatMod.useSideChatStore.getState().drafts['s-img-live']?.images[0]?.status,
        ).toBe('ready')

        // 4. Empty reply-comments sessions share a stable empty reference and removeComments deletes empty bySession keys.
        const emptyA = replyCommentsMod.commentsOf('s-never-commented-a')
        const emptyB = replyCommentsMod.commentsOf('s-never-commented-b')
        expect(emptyA).toBe(emptyB)
        expect(emptyA).toEqual([])
        replyCommentsMod.addComment('s-temp', {
          id: 'c-temp',
          entryId: 'e1',
          passage: 'x',
          start: 0,
          end: 1,
          comment: 'temp',
        })
        expect(replyCommentsMod.useReplyCommentsStore.getState().bySession['s-temp']).toHaveLength(
          1,
        )
        replyCommentsMod.removeComments('s-temp')
        expect(
          replyCommentsMod.useReplyCommentsStore.getState().bySession['s-temp'],
        ).toBeUndefined()
      } finally {
        vi.doUnmock('@renderer/features/session/composer/image-work')
        revokeSpy.mockRestore()
      }
    })
  })

  describe('remote Bot blank chat slash command host routing', () => {
    it('routes commands.list to the remote Bot home host and isolates local vs remote slash command caches', async () => {
      const { resolveBotEmptyComposerTarget } = await import('@shared/sidebar-drafts')
      const { loadKettuCommands, useKettuCommandsStore } =
        await import('@renderer/stores/kettu-commands')

      const REMOTE_HOST = 'a'.repeat(32)
      const REMOTE_BOT_KEY = `kettu-host:${REMOTE_HOST}:bot-remote1`
      const localCommands = [
        { name: 'local-only', description: 'Local command', source: 'user' as const },
      ]
      const remoteCommands = [
        { name: 'remote-deploy', description: 'Remote deploy', source: 'user' as const },
      ]

      useKettuCommandsStore.setState({ byHost: {} })
      hostAtMock.mockImplementation(async (targetHostId: string | null, method: string) => {
        if (method === 'commands.list') {
          return { commands: targetHostId === REMOTE_HOST ? remoteCommands : localCommands }
        }
        return {}
      })

      const mainTarget = resolveBotEmptyComposerTarget({
        botId: REMOTE_BOT_KEY,
        chatId: 'chat-main',
        isMain: true,
        hostId: REMOTE_HOST,
      })
      const subTarget = resolveBotEmptyComposerTarget({
        botId: REMOTE_BOT_KEY,
        chatId: 'chat-sub1',
        isMain: false,
        hostId: null,
      })

      expect(mainTarget.hostId).toBe(REMOTE_HOST)
      expect(subTarget.hostId).toBe(REMOTE_HOST)

      await loadKettuCommands(mainTarget.hostId)
      expect(hostAtMock).toHaveBeenCalledWith(REMOTE_HOST, 'commands.list', undefined)
      expect(hostAtMock).not.toHaveBeenCalledWith(null, 'commands.list', undefined)
      expect(useKettuCommandsStore.getState().byHost[REMOTE_HOST]).toEqual(remoteCommands)
      expect(useKettuCommandsStore.getState().byHost['']).toBeUndefined()

      await loadKettuCommands(null)
      expect(useKettuCommandsStore.getState().byHost['']).toEqual(localCommands)
      expect(useKettuCommandsStore.getState().byHost[REMOTE_HOST]).toEqual(remoteCommands)
    })

    it('loads and isolates Bot blank-chat agent skills/commands across local and remote hosts and degrades cleanly on older hosts (#7486)', async () => {
      const { resolveBotEmptyComposerTarget } = await import('@shared/sidebar-drafts')
      const { botDraftSlashCommands } = await import('@shared/slash')
      const { botCommandsKey, forgetHostBotCommands, loadBotCommands, useBotCommandsStore } =
        await import('@renderer/stores/bot-commands')

      const REMOTE_HOST = 'b'.repeat(32)
      const REMOTE_BOT_KEY = `kettu-host:${REMOTE_HOST}:bot-remote7486`
      const LOCAL_BOT_KEY = 'bot-local7486'

      const localAgentCommands = [
        { name: 'btw', description: 'Side question' },
        { name: 'compact', description: 'Compact context' },
        { name: 'local-skill', description: 'Local skill', kind: 'skill' as const },
      ]
      const remoteAgentCommands = [
        { name: 'remote-skill', description: 'Remote skill', kind: 'skill' as const },
      ]

      useBotCommandsStore.setState({ byKey: {} })
      hostAtMock.mockReset()
      hostAtMock.mockImplementation(
        async (targetHostId: string | null, method: string, params: unknown) => {
          if (method === 'bots.listCommands') {
            const payload = params as { botId: string; agentId?: string; model?: string | null }
            if (targetHostId === REMOTE_HOST) {
              return { commands: remoteAgentCommands, seen: payload }
            }
            return { commands: localAgentCommands, seen: payload }
          }
          return {}
        },
      )

      const remoteMain = resolveBotEmptyComposerTarget({
        botId: REMOTE_BOT_KEY,
        chatId: 'chat-main',
        isMain: true,
        hostId: REMOTE_HOST,
      })
      const remoteSub = resolveBotEmptyComposerTarget({
        botId: REMOTE_BOT_KEY,
        chatId: 'chat-sub1',
        isMain: false,
        hostId: null,
      })

      // Both main and sibling blank Bot chats route bots.listCommands to the Bot's home host.
      expect(remoteMain.hostId).toBe(REMOTE_HOST)
      expect(remoteSub.hostId).toBe(REMOTE_HOST)
      await loadBotCommands(remoteMain.hostId, remoteMain.botId, 'claude-code', 'claude-opus-4-6')
      expect(hostAtMock).toHaveBeenCalledWith(REMOTE_HOST, 'bots.listCommands', {
        botId: REMOTE_BOT_KEY,
        agentId: 'claude-code',
        model: 'claude-opus-4-6',
      })

      const remoteKey = botCommandsKey(REMOTE_HOST, REMOTE_BOT_KEY, 'claude-code')
      expect(useBotCommandsStore.getState().byKey[remoteKey]).toEqual({
        commands: remoteAgentCommands,
        loaded: true,
        loading: false,
      })

      // Local Bot blank chat stays isolated from remote cache and merges into slash commands without /btw.
      await loadBotCommands(null, LOCAL_BOT_KEY, 'claude-code', null)
      const localKey = botCommandsKey(null, LOCAL_BOT_KEY, 'claude-code')
      expect(useBotCommandsStore.getState().byKey[localKey]).toEqual({
        commands: localAgentCommands,
        loaded: true,
        loading: false,
      })
      const mergedLocal = botDraftSlashCommands({
        kettu: [],
        agent: useBotCommandsStore.getState().byKey[localKey]!.commands,
      })
      expect(mergedLocal).toEqual([
        { name: 'compact', description: 'Compact context' },
        { name: 'local-skill', description: 'Local skill', kind: 'skill' },
      ])

      // Disconnecting the remote host clears only remote Bot caches, preserving local caches.
      forgetHostBotCommands(REMOTE_HOST)
      expect(useBotCommandsStore.getState().byKey[remoteKey]).toBeUndefined()
      expect(useBotCommandsStore.getState().byKey[localKey]?.commands).toEqual(localAgentCommands)

      // Older hosts that reject bots.listCommands settle loaded=true, loading=false without throwing.
      hostAtMock.mockRejectedValueOnce(new Error('Unknown method: bots.listCommands'))
      await loadBotCommands(REMOTE_HOST, REMOTE_BOT_KEY, 'codex', null)
      const fallbackKey = botCommandsKey(REMOTE_HOST, REMOTE_BOT_KEY, 'codex')
      expect(useBotCommandsStore.getState().byKey[fallbackKey]).toEqual({
        commands: [],
        loaded: true,
        loading: false,
      })
    })
  })

  describe('Bot blank-chat prepared warm-up lifecycle (#7744)', () => {
    it('deduplicates, reuses in place on model/chat change, discards on Bot/agent/host switch or leave/idle, isolates from New session, and degrades on older hosts', async () => {
      const botPrepared = await import('@renderer/features/bots/bot-prepared')
      const regularPrepared = await import('@renderer/features/session/new-session/prepared')
      const { botCommandsKey, useBotCommandsStore } = await import('@renderer/stores/bot-commands')
      const { useAgentOptionsStore } = await import('@renderer/stores/agent-options')

      botPrepared.resetBotPreparedForTests()
      useBotCommandsStore.setState({ byKey: {} })
      useAgentOptionsStore.setState({ prepared: null })
      hostAtMock.mockReset()
      hostMock.mockReset()

      let prepSeq = 0
      const calls: Array<{ hostId: string | null; method: string; params: unknown }> = []
      hostAtMock.mockImplementation(
        async (targetHostId: string | null, method: string, params: unknown) => {
          calls.push({ hostId: targetHostId, method, params })
          if (method === 'bots.prepareChat') {
            return {
              preparedId: `bot-prep-${++prepSeq}`,
              commands: [{ name: 'warm-skill', description: 'From prepared', kind: 'skill' }],
            }
          }
          if (method === 'bots.listCommands') {
            return {
              commands: [{ name: 'fallback-skill', description: 'Fallback', kind: 'skill' }],
            }
          }
          return undefined
        },
      )

      const targetA = {
        hostId: null,
        botId: 'bot-a',
        chatId: 'main',
        agentId: 'antigravity' as const,
        model: 'gemini-4-neon',
        effort: 'medium',
        mode: null,
        level: 'commands' as const,
      }

      // 1. Mount + prepare Bot A, deduplicate identical calls, populate bot-commands store.
      botPrepared.enterBotEmptyComposer()
      botPrepared.prepareBotChatFor(targetA)
      botPrepared.prepareBotChatFor({ ...targetA })
      await vi.waitFor(() => {
        expect(botPrepared.useBotPreparedStore.getState().prepared?.preparedId).toBe('bot-prep-1')
      })
      expect(calls.filter((c) => c.method === 'bots.prepareChat')).toHaveLength(1)
      expect(
        useBotCommandsStore.getState().byKey[botCommandsKey(null, 'bot-a', 'antigravity')]
          ?.commands,
      ).toEqual([{ name: 'warm-skill', description: 'From prepared', kind: 'skill' }])

      // 2. Changing model or switching to sibling blank chat on same Bot & agent does NOT discard first.
      botPrepared.prepareBotChatFor({ ...targetA, chatId: 'chat-2', model: 'gemini-4-carbon' })
      await vi.waitFor(() => {
        expect(botPrepared.useBotPreparedStore.getState().prepared?.preparedId).toBe('bot-prep-2')
      })
      expect(calls.filter((c) => c.method === 'bots.discardPrepared')).toHaveLength(0)

      // 3. Switching to Bot B immediately discards Bot A before preparing Bot B.
      botPrepared.prepareBotChatFor({ ...targetA, botId: 'bot-b' })
      await vi.waitFor(() => {
        expect(botPrepared.useBotPreparedStore.getState().prepared?.preparedId).toBe('bot-prep-3')
      })
      expect(calls).toContainEqual({
        hostId: null,
        method: 'bots.discardPrepared',
        params: { botId: 'bot-a', preparedId: 'bot-prep-2' },
      })

      // 4. Isolation: receivePrepared (New session) ignores bot_main summaries.
      useAgentOptionsStore.setState({
        prepared: {
          key: 'regular-key',
          hostId: null,
          agentId: 'antigravity',
          parentId: null,
          summary: null,
          opening: true,
          error: null,
        },
      })
      regularPrepared.receivePrepared(
        {
          id: 'bot-prep-3',
          agentId: 'antigravity',
          projectPath: '/bot/b',
          title: null,
          status: 'ready',
          origin: 'bot_main',
          createdAt: 1,
          updatedAt: 1,
          lastViewedAt: 1,
          parentId: null,
          bot: { botId: 'bot-b', role: 'main', homeHostId: null, botName: 'B', botHandle: 'b' },
          permissionCount: 0,
          unread: false,
          prepared: { config: [], commands: [], notices: [], openedAt: 1 },
        } as unknown as SessionSummary,
        null,
      )
      expect(useAgentOptionsStore.getState().prepared?.summary).toBeNull()

      // 5. Claim for send releases renderer handle WITHOUT discarding; un-adopted fallback discards.
      const discardsBeforeClaim = calls.filter((c) => c.method === 'bots.discardPrepared').length
      const claimed = botPrepared.claimBotPreparedForSend(null, 'bot-b')
      expect(claimed).toBe('bot-prep-3')
      expect(botPrepared.useBotPreparedStore.getState().prepared).toBeNull()
      expect(calls.filter((c) => c.method === 'bots.discardPrepared')).toHaveLength(
        discardsBeforeClaim,
      )

      botPrepared.botChatSessionStarted(null, 'bot-b', 'fallback-session-id', claimed)
      expect(calls).toContainEqual({
        hostId: null,
        method: 'bots.discardPrepared',
        params: { botId: 'bot-b', preparedId: 'bot-prep-3' },
      })

      // 5b. Claiming an IN-FLIGHT prepare never races a premature discard against the active send,
      // and only discards if the send later settles with a different sessionId.
      let resolveInFlightPrep!: (res: { preparedId: string }) => void
      hostAtMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveInFlightPrep = resolve
          }),
      )
      const inFlightPromise = botPrepared.prepareBotChat({ ...targetA, botId: 'bot-race' })
      expect(botPrepared.useBotPreparedStore.getState().prepared?.opening).toBe(true)
      expect(botPrepared.claimBotPreparedForSend(null, 'bot-race')).toBeNull()
      const discardsBeforeRaceReply = calls.filter(
        (c) => c.method === 'bots.discardPrepared',
      ).length
      resolveInFlightPrep({ preparedId: 'bot-prep-race' })
      await inFlightPromise
      expect(calls.filter((c) => c.method === 'bots.discardPrepared')).toHaveLength(
        discardsBeforeRaceReply,
      )

      // 6. Leave / split-pane refcount & idle timers clean up prepared sessions automatically.
      vi.useFakeTimers()
      try {
        botPrepared.enterBotEmptyComposer() // second split pane mounted (shownCount = 2)
        await botPrepared.prepareBotChat(targetA)
        expect(botPrepared.useBotPreparedStore.getState().prepared?.preparedId).toBe('bot-prep-4')

        // Closing one pane keeps the prepared session alive because another pane is still open.
        botPrepared.leaveBotEmptyComposer()
        vi.advanceTimersByTime(65_000)
        expect(botPrepared.useBotPreparedStore.getState().prepared?.preparedId).toBe('bot-prep-4')

        // Closing the last pane discards after LEFT_MS (60s).
        botPrepared.leaveBotEmptyComposer()
        vi.advanceTimersByTime(60_000)
        expect(botPrepared.useBotPreparedStore.getState().prepared).toBeNull()
        expect(calls).toContainEqual({
          hostId: null,
          method: 'bots.discardPrepared',
          params: { botId: 'bot-a', preparedId: 'bot-prep-4' },
        })

        // Idle timeout (30m) discards while in front; activity re-warms automatically.
        botPrepared.enterBotEmptyComposer()
        await botPrepared.prepareBotChat(targetA)
        expect(botPrepared.useBotPreparedStore.getState().prepared?.preparedId).toBe('bot-prep-5')
        vi.advanceTimersByTime(30 * 60_000)
        expect(botPrepared.useBotPreparedStore.getState().prepared).toBeNull()
        botPrepared.noteBotPreparedActivity()
        await Promise.resolve()
        await Promise.resolve()
        expect(botPrepared.useBotPreparedStore.getState().prepared?.preparedId).toBe('bot-prep-6')
      } finally {
        vi.useRealTimers()
      }

      // 7. Older remote host rejecting with unknown_method degrades cleanly to loadBotCommands.
      const legacyHost = 'host-legacy'
      hostAtMock.mockImplementationOnce(async () => {
        throw Object.assign(new Error('Unknown method: bots.prepareChat'), {
          code: 'unknown_method',
        })
      })
      const legacyTarget = {
        ...targetA,
        hostId: legacyHost,
        botId: `kettu-host:${legacyHost}:bot-old`,
      }
      await botPrepared.prepareBotChat(legacyTarget)
      await vi.waitFor(() => {
        expect(
          useBotCommandsStore.getState().byKey[
            botCommandsKey(legacyHost, legacyTarget.botId, 'antigravity')
          ]?.commands,
        ).toEqual([{ name: 'fallback-skill', description: 'Fallback', kind: 'skill' }])
      })
      const prepCountBeforeRepeat = calls.filter(
        (c) => c.hostId === legacyHost && c.method === 'bots.prepareChat',
      ).length
      await botPrepared.prepareBotChat(legacyTarget, true)
      expect(
        calls.filter((c) => c.hostId === legacyHost && c.method === 'bots.prepareChat'),
      ).toHaveLength(prepCountBeforeRepeat)

      botPrepared.resetBotPreparedForTests()
    })
  })

  describe('QueueStack editQueuedMessage artifact and browser annotation restore (#7717)', () => {
    const ART_DOC = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D3'
    const ART_SHEET = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D4'
    const ART_WEB = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D5'

    const makeAnnotation = (
      id: string,
      selector: string,
      text: string,
    ): import('@shared/browser').BrowserElementAnnotation => ({
      id,
      url: 'http://localhost:3000/dashboard',
      pageTitle: 'Dashboard',
      selector,
      tag: 'button',
      domId: 'save-btn',
      role: 'button',
      accessibleName: text,
      text,
      attributes: { type: 'button', title: 'Save draft' },
      rect: { x: 10, y: 20, width: 120, height: 36 },
      viewport: { width: 1280, height: 800 },
    })

    const makeQueueAttachment = (id: string, name: string): Attachment => ({
      id,
      type: 'image',
      name,
      uri: null,
      mimeType: 'image/png',
      size: 256,
      sent: null,
      thumb: null,
      blob: null,
    })

    it('restores artifact chips (including sheet), browser annotations, attachments, and clean user text without dumping internal prompt blocks', async () => {
      const actionsMod = await import('@renderer/app/actions')
      const eventsMod = await import('@renderer/app/events')
      const draftsMod = await import('@renderer/features/session/composer/drafts')
      const artifactsMod = await import('@renderer/features/session/composer/artifact-attachments')
      const browserMod = await import('@renderer/features/session/composer/browser-annotations')
      const attachmentsStore = await import('@renderer/stores/attachments')

      const sessionId = 'sess-queue-edit-7717'
      const docArtifact: import('@shared/prompt-stash').AttachedArtifact = {
        id: ART_DOC,
        title: 'Design Spec [v2]',
        kind: 'document',
      }
      const sheetArtifact: import('@shared/prompt-stash').AttachedArtifact = {
        id: ART_SHEET,
        title: 'Q4 Budget',
        kind: 'sheet',
      }
      const annotation = makeAnnotation('ba-1', 'button#save-btn', 'Save changes')
      const fileAtt = makeQueueAttachment('att-q-1', 'shot.png')

      const withBrowser = browserMod.formatBrowserAnnotationsPrompt('Check button spacing', [
        annotation,
      ])
      const wireText = artifactsMod.formatAttachedArtifactsPrompt(withBrowser, [
        docArtifact,
        sheetArtifact,
      ])

      const events: import('@renderer/app/events').AppEvent[] = []
      const stopEvents = eventsMod.onAppEvent((event) => events.push(event))
      hostMock.mockImplementation((method: string) => {
        if (method === 'sessions.unqueue') return Promise.resolve(undefined)
        return Promise.resolve(undefined)
      })

      try {
        const overflow = await actionsMod.editQueuedMessage(
          sessionId,
          {
            id: 'q-1',
            content: [
              { type: 'text', text: wireText },
              { type: 'ref', ref: { kind: 'attachment', attachment: fileAtt } },
            ],
          },
          null,
        )

        expect(overflow).toBe(0)
        expect(hostMock).toHaveBeenCalledWith('sessions.unqueue', {
          sessionId,
          itemId: 'q-1',
          holdForEdit: true,
        })
        expect(hostMock).toHaveBeenCalledWith('sessions.discardUnqueued', {
          sessionId,
          itemId: 'q-1',
        })

        const draftText = draftsMod.readDraft(sessionId)
        expect(draftText).toBe('Check button spacing')
        expect(draftText).not.toContain('Attached artifact')
        expect(draftText).not.toContain('Referenced browser element')

        expect(artifactsMod.draftArtifactAttachments(sessionId)).toEqual([
          docArtifact,
          sheetArtifact,
        ])
        expect(draftsMod.readDraftArtifacts(sessionId)).toEqual([docArtifact, sheetArtifact])

        const restoredAnnotations = browserMod.draftBrowserAnnotations(sessionId)
        expect(restoredAnnotations).toHaveLength(1)
        expect(restoredAnnotations[0]).toMatchObject({
          url: annotation.url,
          pageTitle: annotation.pageTitle,
          selector: annotation.selector,
          tag: annotation.tag,
          domId: annotation.domId,
          role: annotation.role,
          accessibleName: annotation.accessibleName,
          text: annotation.text,
          attributes: annotation.attributes,
          rect: annotation.rect,
          viewport: annotation.viewport,
        })
        expect(draftsMod.readDraftBrowserAnnotations(sessionId)).toHaveLength(1)

        expect(attachmentsStore.draftAttachments(sessionId)).toEqual([
          expect.objectContaining({
            status: 'ready',
            attachment: expect.objectContaining({ id: fileAtt.id }),
          }),
        ])
        expect(events).toEqual([{ kind: 'draft-written', draft: sessionId, focus: true }])
      } finally {
        stopEvents()
      }
    })

    it('restores chip-only queued messages without writing raw prompt text or overwriting existing draft text', async () => {
      const actionsMod = await import('@renderer/app/actions')
      const eventsMod = await import('@renderer/app/events')
      const draftsMod = await import('@renderer/features/session/composer/drafts')
      const artifactsMod = await import('@renderer/features/session/composer/artifact-attachments')
      const browserMod = await import('@renderer/features/session/composer/browser-annotations')

      const events: import('@renderer/app/events').AppEvent[] = []
      const stopEvents = eventsMod.onAppEvent((event) => events.push(event))
      hostMock.mockResolvedValue(undefined)

      try {
        // 1. Artifact-only queued item into an empty composer leaves text empty and focuses composer.
        const emptySession = 'sess-queue-chip-only-empty'
        const artifact: import('@shared/prompt-stash').AttachedArtifact = {
          id: ART_DOC,
          title: 'Architecture Doc',
          kind: 'document',
        }
        const artifactOnlyText = artifactsMod.formatAttachedArtifactsPrompt('', [artifact])

        await actionsMod.editQueuedMessage(
          emptySession,
          { id: 'q-art-only', content: [{ type: 'text', text: artifactOnlyText }] },
          null,
        )

        expect(draftsMod.readDraft(emptySession)).toBe('')
        expect(artifactsMod.draftArtifactAttachments(emptySession)).toEqual([artifact])
        expect(events).toEqual([{ kind: 'focus-composer', sessionId: emptySession }])

        // 2. Browser-annotation-only queued item preserves existing draft text and existing chips.
        events.length = 0
        const draftedSession = 'sess-queue-chip-only-drafted'
        const existingAnn = makeAnnotation('ba-existing', 'header > nav', 'Navigation')
        const queuedAnn = makeAnnotation('ba-queued', 'main > button.submit', 'Submit')
        draftsMod.writeDraft(draftedSession, 'Keep my existing draft')
        browserMod.setDraftBrowserAnnotations(draftedSession, [existingAnn])

        const browserOnlyText = browserMod.formatBrowserAnnotationsPrompt('', [queuedAnn])
        await actionsMod.editQueuedMessage(
          draftedSession,
          { id: 'q-browser-only', content: [{ type: 'text', text: browserOnlyText }] },
          null,
        )

        expect(draftsMod.readDraft(draftedSession)).toBe('Keep my existing draft')
        expect(
          browserMod.draftBrowserAnnotations(draftedSession).map((item) => item.selector),
        ).toEqual([queuedAnn.selector, existingAnn.selector])
        expect(events).toEqual([{ kind: 'focus-composer', sessionId: draftedSession }])
      } finally {
        stopEvents()
      }
    })

    it('merges into non-empty drafts, deduplicates chips, keeps link refs separate from trailing blocks, strips legacy bot context, and preserves remote hostId', async () => {
      const actionsMod = await import('@renderer/app/actions')
      const draftsMod = await import('@renderer/features/session/composer/drafts')
      const artifactsMod = await import('@renderer/features/session/composer/artifact-attachments')
      const browserMod = await import('@renderer/features/session/composer/browser-annotations')

      const REMOTE_HOST = 'b'.repeat(32)
      const sessionId = 'sess-queue-merge-remote'
      sessionHosts.set(sessionId, REMOTE_HOST)

      const existingArt: import('@shared/prompt-stash').AttachedArtifact = {
        id: ART_DOC,
        title: 'Existing Spec',
        kind: 'document',
        hostId: REMOTE_HOST,
      }
      const newArt: import('@shared/prompt-stash').AttachedArtifact = {
        id: ART_WEB,
        title: 'Live Preview',
        kind: 'web',
      }
      const existingAnn = makeAnnotation('ba-a', 'button#primary', 'Primary')
      const newAnn = makeAnnotation('ba-b', 'button#secondary', 'Secondary')

      draftsMod.writeDraft(sessionId, 'Existing note')
      artifactsMod.setDraftArtifactAttachments(sessionId, [existingArt])
      browserMod.setDraftBrowserAnnotations(sessionId, [existingAnn])

      const withBrowser = browserMod.formatBrowserAnnotationsPrompt('Queued follow-up', [
        existingAnn,
        newAnn,
      ])
      const withArtifacts = artifactsMod.formatAttachedArtifactsPrompt(withBrowser, [
        existingArt,
        newArt,
      ])
      const withLegacy = `<kettu-bot-context>internal</kettu-bot-context>\n\n${withArtifacts}`

      hostMock.mockResolvedValue(undefined)

      await actionsMod.editQueuedMessage(
        sessionId,
        {
          id: 'q-remote-1',
          content: [
            { type: 'text', text: withLegacy },
            {
              type: 'ref',
              ref: { kind: 'link', uri: 'https://example.com/pr/42', name: 'PR 42' },
            },
          ],
        },
        REMOTE_HOST,
      )

      expect(draftsMod.readDraft(sessionId)).toBe(
        'Existing note\n\nQueued follow-up https://example.com/pr/42',
      )
      expect(artifactsMod.draftArtifactAttachments(sessionId)).toEqual([
        { ...newArt, hostId: REMOTE_HOST },
        existingArt,
      ])
      expect(browserMod.draftBrowserAnnotations(sessionId).map((item) => item.selector)).toEqual([
        newAnn.selector,
        existingAnn.selector,
      ])
    })

    it('leaves composer text, chips, attachments, and events untouched when sessions.unqueue rejects', async () => {
      const actionsMod = await import('@renderer/app/actions')
      const eventsMod = await import('@renderer/app/events')
      const draftsMod = await import('@renderer/features/session/composer/drafts')
      const artifactsMod = await import('@renderer/features/session/composer/artifact-attachments')
      const browserMod = await import('@renderer/features/session/composer/browser-annotations')
      const attachmentsStore = await import('@renderer/stores/attachments')

      const sessionId = 'sess-queue-unqueue-fail'
      const artifact: import('@shared/prompt-stash').AttachedArtifact = {
        id: ART_DOC,
        title: 'Spec',
        kind: 'document',
      }
      const annotation = makeAnnotation('ba-fail', 'button#run', 'Run')
      const fileAtt = makeQueueAttachment('att-fail-1', 'fail.png')
      const wireText = artifactsMod.formatAttachedArtifactsPrompt(
        browserMod.formatBrowserAnnotationsPrompt('Should not restore', [annotation]),
        [artifact],
      )

      const events: import('@renderer/app/events').AppEvent[] = []
      const stopEvents = eventsMod.onAppEvent((event) => events.push(event))
      hostMock.mockRejectedValueOnce(new Error('already sending'))

      try {
        await expect(
          actionsMod.editQueuedMessage(
            sessionId,
            {
              id: 'q-fail',
              content: [
                { type: 'text', text: wireText },
                { type: 'ref', ref: { kind: 'attachment', attachment: fileAtt } },
              ],
            },
            null,
          ),
        ).rejects.toThrow('already sending')

        expect(draftsMod.readDraft(sessionId)).toBe('')
        expect(artifactsMod.draftArtifactAttachments(sessionId)).toEqual([])
        expect(browserMod.draftBrowserAnnotations(sessionId)).toEqual([])
        expect(attachmentsStore.draftAttachments(sessionId)).toEqual([])
        expect(events).toEqual([])
      } finally {
        stopEvents()
      }
    })
  })

  describe('editFromMessage and putBackRewound draft quote & metadata restore (#7143)', () => {
    const ART_SPEC = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D8'
    const ART_OLD = 'art_01J9Z3K4V5W6X7Y8Z9A0B1C2D9'

    const makeAttachment = (id: string, name: string): Attachment => ({
      id,
      type: 'image',
      name,
      uri: null,
      mimeType: 'image/png',
      size: 256,
      sent: null,
      thumb: null,
      blob: null,
    })

    const makeAnnotation = (
      id: string,
      selector: string,
      text: string,
    ): import('@shared/browser').BrowserElementAnnotation => ({
      id,
      url: 'http://localhost:3000/page',
      pageTitle: 'Page',
      selector,
      tag: 'button',
      domId: null,
      role: 'button',
      accessibleName: text,
      text,
      attributes: {},
      rect: { x: 0, y: 0, width: 80, height: 32 },
      viewport: { width: 1280, height: 720 },
    })

    it('preserves 0, 1, and 2 inline quotes across editFromMessage -> putBackRewound, persisted storage, and send serialization', async () => {
      const actionsMod = await import('@renderer/app/actions')
      const draftsMod = await import('@renderer/features/session/composer/drafts')
      const quotesMod = await import('@renderer/features/session/composer/draft-quotes')

      const stashedBySession = new Map<string, UserContent[]>()
      hostMock.mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.rewind') {
          const sid = String(params?.sessionId)
          if (!stashedBySession.has(sid)) {
            stashedBySession.set(sid, (params?.draft as UserContent[]) ?? [])
          }
          return Promise.resolve({
            content: [{ type: 'text', text: 'Previous user message' }],
          })
        }
        if (method === 'sessions.putBack') {
          const sid = String(params?.sessionId)
          const draft = stashedBySession.get(sid) ?? []
          stashedBySession.delete(sid)
          return Promise.resolve({ draft })
        }
        return Promise.resolve(undefined)
      })

      // 1. Control case: 0 quotes (plain text draft) — no metadata block injected, plain text restored.
      const s0 = 'sess-7143-zero'
      draftsMod.writeDraft(s0, 'Plain unsent note')
      draftsMod.flushDraft(s0)
      await actionsMod.editFromMessage(s0, 'u-1')
      expect(stashedBySession.get(s0)).toEqual([{ type: 'text', text: 'Plain unsent note' }])
      expect(draftsMod.readDraft(s0)).toBe('Previous user message\n\nPlain unsent note')
      await actionsMod.putBackRewound(s0)
      expect(draftsMod.readDraft(s0)).toBe('Plain unsent note')
      expect(quotesMod.draftQuotes(s0)).toEqual([])
      expect(draftsMod.readDraftQuotes(s0)).toEqual([])

      // 2. Single inline quote + user text (exact #7143 scenario).
      const s1 = 'sess-7143-one'
      const q1 = quotesMod.addDraftQuote(s1, '', {
        text: 'PASSAGE 1',
        entryId: 'e-agent-1',
        start: 5,
        end: 14,
        turnNumber: 1,
      })!
      const rawOne = `${quotesMod.quoteToken(q1.id)} Explain this`
      draftsMod.writeDraft(s1, rawOne)
      draftsMod.flushDraft(s1)

      expect(
        quotesMod.serializeComposerQuotes(draftsMod.readDraft(s1), quotesMod.draftQuotes(s1)),
      ).toBe('> PASSAGE 1\n\nExplain this')

      await actionsMod.editFromMessage(s1, 'u-1')
      expect(draftsMod.readDraft(s1)).toBe(`Previous user message\n\n${rawOne}`)
      expect(quotesMod.draftQuotes(s1)).toEqual([q1])

      await actionsMod.putBackRewound(s1)
      expect(draftsMod.readDraft(s1)).toBe(rawOne)
      expect(quotesMod.draftQuotes(s1)).toEqual([q1])
      expect(draftsMod.readDraftQuotes(s1)).toEqual([q1])
      expect(
        quotesMod.serializeComposerQuotes(draftsMod.readDraft(s1), quotesMod.draftQuotes(s1)),
      ).toBe('> PASSAGE 1\n\nExplain this')

      // 3. Two inline quotes + multiline passage.
      const s2 = 'sess-7143-two'
      const q2a = quotesMod.addDraftQuote(s2, '', {
        text: 'PASSAGE 1\n\nSecond paragraph',
        entryId: 'e-agent-1',
        turnNumber: 1,
      })!
      const textAfterFirst = `${quotesMod.quoteToken(q2a.id)} compare with `
      const q2b = quotesMod.addDraftQuote(s2, textAfterFirst, {
        text: 'PASSAGE 2',
        entryId: 'e-agent-2',
        turnNumber: 2,
      })!
      const rawTwo = `${textAfterFirst}${quotesMod.quoteToken(q2b.id)} please`
      draftsMod.writeDraft(s2, rawTwo)
      draftsMod.flushDraft(s2)

      await actionsMod.editFromMessage(s2, 'u-1')
      await actionsMod.putBackRewound(s2)

      expect(draftsMod.readDraft(s2)).toBe(rawTwo)
      expect(quotesMod.draftQuotes(s2)).toEqual([q2a, q2b])
      expect(draftsMod.readDraftQuotes(s2)).toEqual([q2a, q2b])
      expect(
        quotesMod.serializeComposerQuotes(draftsMod.readDraft(s2), quotesMod.draftQuotes(s2)),
      ).toBe('> PASSAGE 1\n>\n> Second paragraph\n\ncompare with\n\n> PASSAGE 2\n\nplease')

      // 4. Reload from persisted localStorage confirms quote records survived flush.
      vi.resetModules()
      const reloadedDrafts = await import('@renderer/features/session/composer/drafts')
      const reloadedQuotes = await import('@renderer/features/session/composer/draft-quotes')
      reloadedQuotes.hydrateDraftQuotes(s1)
      reloadedQuotes.hydrateDraftQuotes(s2)
      expect(reloadedDrafts.readDraftQuotes(s1)).toEqual([q1])
      expect(reloadedDrafts.readDraftQuotes(s2)).toEqual([q2a, q2b])
      expect(
        reloadedQuotes.serializeComposerQuotes(
          reloadedDrafts.readDraft(s1),
          reloadedQuotes.draftQuotes(s1),
        ),
      ).toBe('> PASSAGE 1\n\nExplain this')
      expect(
        reloadedQuotes.serializeComposerQuotes(
          reloadedDrafts.readDraft(s2),
          reloadedQuotes.draftQuotes(s2),
        ),
      ).toBe('> PASSAGE 1\n>\n> Second paragraph\n\ncompare with\n\n> PASSAGE 2\n\nplease')
    })

    it('recovers pre-edit quotes even when the composer is edited, cleared, given new quotes, or reloaded before putBackRewound', async () => {
      const actionsMod = await import('@renderer/app/actions')
      const draftsMod = await import('@renderer/features/session/composer/drafts')
      const quotesMod = await import('@renderer/features/session/composer/draft-quotes')

      let stashedDraft: UserContent[] = []
      hostMock.mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.rewind') {
          if (stashedDraft.length === 0) stashedDraft = (params?.draft as UserContent[]) ?? []
          return Promise.resolve({
            content: [{ type: 'text', text: 'Turn 2 prompt' }],
          })
        }
        if (method === 'sessions.putBack') {
          return Promise.resolve({ draft: stashedDraft })
        }
        return Promise.resolve(undefined)
      })

      const sessionId = 'sess-7143-edited-reloaded'
      const origQuote = quotesMod.addDraftQuote(sessionId, '', {
        text: 'ORIGINAL PASSAGE',
        entryId: 'e-1',
        start: 0,
        end: 16,
        turnNumber: 1,
      })!
      const origText = `${quotesMod.quoteToken(origQuote.id)} `
      draftsMod.writeDraft(sessionId, origText)
      draftsMod.flushDraft(sessionId)

      // Enter rewound state.
      await actionsMod.editFromMessage(sessionId, 'u-2')

      // While rewound: user deletes the original quote, adds a different quote, clears & flushes
      // (simulating editing/stashing/sending & failing before clicking Put back), and adds another.
      const tempQuote = quotesMod.addDraftQuote(sessionId, 'Temporary edit ', {
        text: 'TEMP QUOTE WHILE REWOUND',
      })!
      draftsMod.writeDraft(sessionId, `Temporary edit ${quotesMod.quoteToken(tempQuote.id)}`)
      draftsMod.flushDraft(sessionId)
      // Simulate full window reload while rewound (in-memory stores empty, localStorage only has tempQuote).
      vi.resetModules()
      const freshActions = await import('@renderer/app/actions')
      const freshDrafts = await import('@renderer/features/session/composer/drafts')
      const freshQuotes = await import('@renderer/features/session/composer/draft-quotes')

      freshQuotes.hydrateDraftQuotes(sessionId)
      expect(freshQuotes.draftQuotes(sessionId)).toEqual([tempQuote])

      // Click "Put back" after reload: original quote returns and temporary quote is removed.
      await freshActions.putBackRewound(sessionId)

      expect(freshDrafts.readDraft(sessionId)).toBe(origText)
      expect(freshQuotes.draftQuotes(sessionId)).toEqual([origQuote])
      expect(freshDrafts.readDraftQuotes(sessionId)).toEqual([origQuote])
      expect(
        freshQuotes.serializeComposerQuotes(
          freshDrafts.readDraft(sessionId),
          freshQuotes.draftQuotes(sessionId),
        ),
      ).toBe('> ORIGINAL PASSAGE')
    })

    it('preserves full rich unsent draft (quotes, model/session/plugin mentions, artifacts, browser annotations, attachments, delegate target) and discards rewound-message items on Put back', async () => {
      const actionsMod = await import('@renderer/app/actions')
      const draftsMod = await import('@renderer/features/session/composer/drafts')
      const quotesMod = await import('@renderer/features/session/composer/draft-quotes')
      const modelsMod = await import('@renderer/features/session/composer/model-mentions')
      const sessionsMod = await import('@renderer/features/session/composer/session-mentions')
      const pluginsMod = await import('@renderer/features/session/composer/plugin-mentions')
      const artifactsMod = await import('@renderer/features/session/composer/artifact-attachments')
      const browserMod = await import('@renderer/features/session/composer/browser-annotations')
      const delegateMod = await import('@renderer/features/session/composer/delegation')
      const attachmentsMod = await import('@renderer/features/session/composer/attachments')
      const attachmentsStore = await import('@renderer/stores/attachments')

      const sessionId = 'sess-7143-rich'
      const draftAtt = makeAttachment('att-draft-1', 'draft.png')
      const oldMsgAtt = makeAttachment('att-old-1', 'old.png')
      const draftArt: import('@shared/prompt-stash').AttachedArtifact = {
        id: ART_SPEC,
        title: 'Draft Spec',
        kind: 'document',
      }
      const oldArt: import('@shared/prompt-stash').AttachedArtifact = {
        id: ART_OLD,
        title: 'Old Msg Spec',
        kind: 'slides',
      }
      const draftAnn = makeAnnotation('ba-draft', 'button#submit', 'Submit')
      const oldAnn = makeAnnotation('ba-old', 'header > a', 'Home')
      const pluginMention: import('@shared/plugin-refs').PluginMentionRef = {
        pluginId: 'p0123456789ab',
        source: 'linear',
        item: 'ENG-42',
        word: 'ENG-42',
        name: 'Fix rewind quote loss',
      }
      const modelRef: import('@shared/model-mentions').ModelMentionRef = {
        kind: 'model',
        id: 'm11223344',
        agentId: 'claude-code',
        agentName: 'Claude Code',
        harnessId: 'claude-code',
        modelId: 'claude-opus-4-6',
        modelName: 'Opus 4.6',
        effort: 'high',
        effortLabel: 'High',
      }
      const sessionRef: import('@shared/bot-session-mentions').SessionMentionRef = {
        kind: 'session',
        id: 's11223344',
        sessionId: 'sess-linked-1',
        hostId: null,
        projectPath: '/repo/kettu',
        projectName: 'kettu',
        title: 'Linked session',
      }
      const delegateTarget: import('@shared/prompt-stash').DelegateTarget = {
        agentId: 'codex',
        name: 'Codex',
      }

      const quote = quotesMod.addDraftQuote(sessionId, '', {
        text: 'QUOTED SNIPPET',
        entryId: 'e-5',
        turnNumber: 2,
      })!
      const rawText = `${quotesMod.quoteToken(quote.id)} ask [[model:${modelRef.id}]] about [[session:${sessionRef.id}]] and @${pluginMention.word}`

      draftsMod.writeDraft(sessionId, rawText)
      modelsMod.setDraftModelMentions(sessionId, [modelRef])
      sessionsMod.setDraftSessionMentions(sessionId, [sessionRef])
      pluginsMod.setDraftMentions(sessionId, [pluginMention])
      artifactsMod.setDraftArtifactAttachments(sessionId, [draftArt])
      browserMod.setDraftBrowserAnnotations(sessionId, [draftAnn])
      delegateMod.setDraftDelegateTarget(sessionId, delegateTarget)
      attachmentsMod.restoreAttachments(
        sessionId,
        [{ type: 'ref', ref: { kind: 'attachment', attachment: draftAtt } }],
        null,
      )
      draftsMod.flushDraft(sessionId)

      let stashedDraft: UserContent[] = []
      const removedAttachments: string[] = []
      const oldMsgWire = artifactsMod.formatAttachedArtifactsPrompt(
        browserMod.formatBrowserAnnotationsPrompt('Old turn prompt', [oldAnn]),
        [oldArt],
      )
      hostMock.mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.rewind') {
          stashedDraft = (params?.draft as UserContent[]) ?? []
          return Promise.resolve({
            content: [
              { type: 'text', text: oldMsgWire },
              { type: 'ref', ref: { kind: 'attachment', attachment: oldMsgAtt } },
            ],
          })
        }
        if (method === 'sessions.putBack') {
          return Promise.resolve({ draft: stashedDraft })
        }
        if (method === 'attachments.remove') {
          removedAttachments.push(String(params?.id))
        }
        return Promise.resolve(undefined)
      })

      // Rewind merges old message above the unsent draft.
      await actionsMod.editFromMessage(sessionId, 'u-old')
      expect(draftsMod.readDraft(sessionId)).toBe(`Old turn prompt\n\n${rawText}`)
      expect(artifactsMod.draftArtifactAttachments(sessionId).map((a) => a.id)).toEqual([
        oldArt.id,
        draftArt.id,
      ])
      expect(attachmentsStore.draftAttachments(sessionId).map((a) => a.attachment?.id)).toEqual([
        oldMsgAtt.id,
        draftAtt.id,
      ])

      // Put back restores the exact pre-edit draft and discards items brought in by the historical message.
      await actionsMod.putBackRewound(sessionId)

      expect(draftsMod.readDraft(sessionId)).toBe(rawText)
      expect(quotesMod.draftQuotes(sessionId)).toEqual([quote])
      expect(modelsMod.draftModelMentions(sessionId)).toEqual([modelRef])
      expect(sessionsMod.draftSessionMentions(sessionId)).toEqual([sessionRef])
      expect(pluginsMod.draftMentions(sessionId)).toEqual([pluginMention])
      expect(artifactsMod.draftArtifactAttachments(sessionId)).toEqual([draftArt])
      expect(browserMod.draftBrowserAnnotations(sessionId).map((a) => a.selector)).toEqual([
        draftAnn.selector,
      ])
      expect(delegateMod.draftDelegateTarget(sessionId)).toEqual(delegateTarget)
      expect(attachmentsStore.draftAttachments(sessionId).map((a) => a.attachment?.id)).toEqual([
        draftAtt.id,
      ])
      expect(removedAttachments).toEqual([oldMsgAtt.id])
    })

    it('keeps first pre-edit quotes across consecutive rewinds, falls back gracefully for legacy rewound drafts, and survives failed RPCs', async () => {
      const actionsMod = await import('@renderer/app/actions')
      const draftsMod = await import('@renderer/features/session/composer/drafts')
      const quotesMod = await import('@renderer/features/session/composer/draft-quotes')

      // 1. Consecutive rewinds where host keeps `prior.draft`, plus a failed putBack retry.
      const sConsec = 'sess-7143-consecutive'
      const firstQuote = quotesMod.addDraftQuote(sConsec, '', { text: 'FIRST QUOTE' })!
      const firstDraftText = `${quotesMod.quoteToken(firstQuote.id)} original`
      draftsMod.writeDraft(sConsec, firstDraftText)
      draftsMod.flushDraft(sConsec)

      let hostStoredDraft: UserContent[] | null = null
      let failPutBackOnce = true
      hostMock.mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.rewind') {
          if (hostStoredDraft === null) hostStoredDraft = (params?.draft as UserContent[]) ?? []
          const entryId = String(params?.entryId)
          return Promise.resolve({
            content: [{ type: 'text', text: entryId === 'u-3' ? 'Turn 3' : 'Turn 1' }],
          })
        }
        if (method === 'sessions.putBack') {
          if (failPutBackOnce) {
            failPutBackOnce = false
            return Promise.reject(new Error('host busy'))
          }
          return Promise.resolve({ draft: hostStoredDraft ?? [] })
        }
        return Promise.resolve(undefined)
      })

      await actionsMod.editFromMessage(sConsec, 'u-3')
      // Add a second quote while rewound, then rewind even further to u-1.
      const secondQuote = quotesMod.addDraftQuote(sConsec, draftsMod.readDraft(sConsec), {
        text: 'SECOND QUOTE ADDED WHILE REWOUND',
      })!
      draftsMod.writeDraft(
        sConsec,
        `${draftsMod.readDraft(sConsec)} ${quotesMod.quoteToken(secondQuote.id)}`,
      )
      await actionsMod.editFromMessage(sConsec, 'u-1')

      // Failed putBack must not wipe the draft or break retry.
      await expect(actionsMod.putBackRewound(sConsec)).rejects.toThrow('host busy')
      expect(quotesMod.draftQuotes(sConsec)).toEqual([firstQuote, secondQuote])

      // Retry succeeds and restores ONLY the original pre-first-rewind draft and quote.
      await actionsMod.putBackRewound(sConsec)
      expect(draftsMod.readDraft(sConsec)).toBe(firstDraftText)
      expect(quotesMod.draftQuotes(sConsec)).toEqual([firstQuote])
      expect(
        quotesMod.serializeComposerQuotes(
          draftsMod.readDraft(sConsec),
          quotesMod.draftQuotes(sConsec),
        ),
      ).toBe('> FIRST QUOTE\n\noriginal')

      // 2. Legacy rewound draft (no `<kettu-rewound-draft>` footer) still preserves referenced quotes.
      const sLegacy = 'sess-7143-legacy'
      const legacyQuote = quotesMod.addDraftQuote(sLegacy, '', { text: 'LEGACY PASSAGE' })!
      const extraQuote = quotesMod.addDraftQuote(sLegacy, quotesMod.quoteToken(legacyQuote.id), {
        text: 'EXTRA UNREFERENCED',
      })!
      expect(extraQuote.id).not.toBe(legacyQuote.id)
      const legacyText = `${quotesMod.quoteToken(legacyQuote.id)} keep me`
      hostMock.mockImplementation((method: string) => {
        if (method === 'sessions.putBack') {
          return Promise.resolve({ draft: [{ type: 'text', text: legacyText }] })
        }
        return Promise.resolve(undefined)
      })
      await actionsMod.putBackRewound(sLegacy)
      expect(draftsMod.readDraft(sLegacy)).toBe(legacyText)
      expect(quotesMod.draftQuotes(sLegacy)).toEqual([legacyQuote])
      expect(
        quotesMod.serializeComposerQuotes(
          draftsMod.readDraft(sLegacy),
          quotesMod.draftQuotes(sLegacy),
        ),
      ).toBe('> LEGACY PASSAGE\n\nkeep me')

      // 3. Failed sessions.rewind leaves existing draft text and quotes untouched.
      const sFailRewind = 'sess-7143-fail-rewind'
      const keptQuote = quotesMod.addDraftQuote(sFailRewind, '', { text: 'KEEP ON FAIL' })!
      const keptText = `${quotesMod.quoteToken(keptQuote.id)} intact`
      draftsMod.writeDraft(sFailRewind, keptText)
      hostMock.mockRejectedValueOnce(new Error('rewind busy'))
      await expect(actionsMod.editFromMessage(sFailRewind, 'u-1')).rejects.toThrow('rewind busy')
      expect(draftsMod.readDraft(sFailRewind)).toBe(keptText)
      expect(quotesMod.draftQuotes(sFailRewind)).toEqual([keptQuote])
    })

    it('preserves unsent draft quotes across sibling restore paths (editQueuedMessage, takeReturnedMessages, restoreDraftQuotes + putBackDraft)', async () => {
      const actionsMod = await import('@renderer/app/actions')
      const draftsMod = await import('@renderer/features/session/composer/drafts')
      const quotesMod = await import('@renderer/features/session/composer/draft-quotes')

      // 1. editQueuedMessage keeps existing draft quote intact when restoring a queued message.
      const sQueue = 'sess-7143-sibling-queue'
      const qQueue = quotesMod.addDraftQuote(sQueue, '', { text: 'QUEUE DRAFT PASSAGE' })!
      draftsMod.writeDraft(sQueue, `${quotesMod.quoteToken(qQueue.id)} draft`)
      hostMock.mockResolvedValue(undefined)

      await actionsMod.editQueuedMessage(
        sQueue,
        { id: 'q-1', content: [{ type: 'text', text: 'Queued follow-up' }] },
        null,
      )
      expect(draftsMod.readDraft(sQueue)).toBe(
        `${quotesMod.quoteToken(qQueue.id)} draft\n\nQueued follow-up`,
      )
      expect(quotesMod.draftQuotes(sQueue)).toEqual([qQueue])
      expect(
        quotesMod.serializeComposerQuotes(
          draftsMod.readDraft(sQueue),
          quotesMod.draftQuotes(sQueue),
        ),
      ).toBe('> QUEUE DRAFT PASSAGE\n\ndraft\n\nQueued follow-up')

      // 2. takeReturnedMessages keeps existing draft quote intact when appending returned messages.
      const sReturned = 'sess-7143-sibling-returned'
      const qReturned = quotesMod.addDraftQuote(sReturned, '', { text: 'RETURNED PASSAGE' })!
      draftsMod.writeDraft(sReturned, `${quotesMod.quoteToken(qReturned.id)} draft`)
      hostMock.mockImplementation((method: string) => {
        if (method === 'sessions.takeReturned') {
          return Promise.resolve([
            { sessionId: sReturned, content: [{ type: 'text', text: 'Returned message' }] },
          ])
        }
        return Promise.resolve(undefined)
      })
      await actionsMod.takeReturnedMessages(sReturned, null)
      expect(draftsMod.readDraft(sReturned)).toBe(
        `${quotesMod.quoteToken(qReturned.id)} draft\n\nReturned message`,
      )
      expect(quotesMod.draftQuotes(sReturned)).toEqual([qReturned])
      expect(
        quotesMod.serializeComposerQuotes(
          draftsMod.readDraft(sReturned),
          quotesMod.draftQuotes(sReturned),
        ),
      ).toBe('> RETURNED PASSAGE\n\ndraft\n\nReturned message')

      // 3. Failed-send putBackDraft + restoreDraftQuotes preserves both failed-send and newly written quotes.
      const sFailed = 'sess-7143-sibling-failed'
      const qFailed = quotesMod.addDraftQuote(sFailed, '', { text: 'FAILED SEND QUOTE' })!
      const failedText = `${quotesMod.quoteToken(qFailed.id)} sent`
      quotesMod.setDraftQuotes(sFailed, [])
      draftsMod.clearDraft(sFailed)

      const qNew = quotesMod.addDraftQuote(sFailed, '', { text: 'NEW TYPED QUOTE' })!
      draftsMod.writeDraft(sFailed, `${quotesMod.quoteToken(qNew.id)} typed since`)

      quotesMod.restoreDraftQuotes(sFailed, [qFailed])
      actionsMod.putBackDraft(sFailed, failedText, [])

      expect(draftsMod.readDraft(sFailed)).toBe(
        `${failedText}\n\n${quotesMod.quoteToken(qNew.id)} typed since`,
      )
      expect(quotesMod.draftQuotes(sFailed)).toEqual([qFailed, qNew])
      expect(
        quotesMod.serializeComposerQuotes(
          draftsMod.readDraft(sFailed),
          quotesMod.draftQuotes(sFailed),
        ),
      ).toBe('> FAILED SEND QUOTE\n\nsent\n\n> NEW TYPED QUOTE\n\ntyped since')
    })
  })

  describe('worktree settings dialog save close guard (#7168)', () => {
    it('keeps newly opened project B settings open while updating project A cache when A finishes saving late', async () => {
      const [{ useProjectsStore }, worktreeChoice, worktreeSettings] = await Promise.all([
        import('./projects'),
        import('./worktree-choice'),
        import('@renderer/features/worktrees/worktree-settings-model'),
      ])

      const projectA = {
        path: '/repo/project-a',
        name: 'Project A',
        folders: ['/repo/project-a/sub'],
      }
      const projectB = { path: '/repo/project-b', name: 'Project B' }
      useProjectsStore.setState({
        projects: [
          { path: projectA.path, name: projectA.name, folders: projectA.folders } as Project,
          { path: projectB.path, name: projectB.name } as Project,
        ],
      })
      worktreeChoice.useWorktreeChoice.setState({
        remembered: {},
        manual: { [projectA.path]: 'worktree', [projectB.path]: 'worktree' },
        base: {},
        slug: null,
        template: {},
        templateError: {},
        settings: {},
        repositories: {},
        defaultRepositories: {},
      })
      worktreeSettings.useWorktreeSettings.setState({ shown: null })

      const saveADeferred = deferred<void>()
      const saveBDeferred = deferred<void>()
      hostMock.mockImplementation((method: string, params?: { path?: string }) => {
        if (method === 'projects.setWorktreeSettings') {
          if (params?.path === projectA.path) return saveADeferred.promise
          if (params?.path === projectB.path) return saveBDeferred.promise
        }
        return Promise.resolve(undefined)
      })

      // 1. Open Project A settings and start saving.
      const dialogA = worktreeSettings.openWorktreeSettings(projectA)
      const settingsA = {
        branchTemplate: 'first/{slug}',
        copy: ['.env'],
        setup: 'pnpm install',
        waitForSetup: true,
        defaultWorkspace: 'worktree' as const,
      }
      const saveAPromise = worktreeSettings.saveWorktreeSettings(
        dialogA.id,
        projectA.path,
        settingsA,
      )

      // 2. Cancel Project A before its save finishes, then open Project B.
      expect(worktreeSettings.closeWorktreeSettings(dialogA.id)).toBe(true)
      expect(worktreeSettings.useWorktreeSettings.getState().shown).toBeNull()

      const dialogB = worktreeSettings.openWorktreeSettings(projectB)
      expect(dialogB.id).not.toBe(dialogA.id)
      expect(worktreeSettings.useWorktreeSettings.getState().shown).toEqual(dialogB)

      // 3. Project A's slow save succeeds: A's caches update, but Project B's dialog stays open.
      saveADeferred.resolve(undefined)
      await expect(saveAPromise).resolves.toEqual({ closed: false })

      expect(worktreeSettings.useWorktreeSettings.getState().shown).toEqual(dialogB)
      const choiceState = worktreeChoice.useWorktreeChoice.getState()
      expect(choiceState.settings[projectA.path]).toEqual(settingsA)
      expect(choiceState.template[projectA.path]).toBe('first/{slug}')
      expect(choiceState.template['/repo/project-a/sub']).toBe('first/{slug}')
      expect(choiceState.manual[projectA.path]).toBeUndefined()
      expect(choiceState.manual[projectB.path]).toBe('worktree')

      // 4. Stale close with dialogA.id is ignored; saving dialogB while active closes normally.
      expect(worktreeSettings.closeWorktreeSettings(dialogA.id)).toBe(false)
      expect(worktreeSettings.useWorktreeSettings.getState().shown).toEqual(dialogB)

      const settingsB = {
        branchTemplate: 'second/{slug}',
        copy: [],
        setup: null,
        waitForSetup: true,
      }
      const saveBPromise = worktreeSettings.saveWorktreeSettings(
        dialogB.id,
        projectB.path,
        settingsB,
      )
      saveBDeferred.resolve(undefined)
      await expect(saveBPromise).resolves.toEqual({ closed: true })
      expect(worktreeSettings.useWorktreeSettings.getState().shown).toBeNull()
      expect(worktreeChoice.useWorktreeChoice.getState().settings[projectB.path]).toEqual(settingsB)
      expect(worktreeChoice.useWorktreeChoice.getState().template[projectB.path]).toBe(
        'second/{slug}',
      )
      expect(worktreeChoice.useWorktreeChoice.getState().manual[projectB.path]).toBeUndefined()
    })

    it('does not close a reopened dialog for the same project or affect project B when a late save fails', async () => {
      const [worktreeChoice, worktreeSettings] = await Promise.all([
        import('./worktree-choice'),
        import('@renderer/features/worktrees/worktree-settings-model'),
      ])

      const projectA = { path: '/repo/same-project', name: 'Same Project' }
      const projectB = { path: '/repo/other-project', name: 'Other Project' }
      worktreeChoice.useWorktreeChoice.setState({
        remembered: {},
        manual: {},
        base: {},
        slug: null,
        template: {},
        templateError: {},
        settings: {},
        repositories: {},
        defaultRepositories: {},
      })
      worktreeSettings.useWorktreeSettings.setState({ shown: null })

      const firstSave = deferred<void>()
      const failingSave = deferred<void>()
      let calls = 0
      hostMock.mockImplementation((method: string) => {
        if (method === 'projects.setWorktreeSettings') {
          calls += 1
          return calls === 1 ? firstSave.promise : failingSave.promise
        }
        return Promise.resolve(undefined)
      })

      // Reopening the same project gets a fresh id so the earlier save cannot close it.
      const firstOpen = worktreeSettings.openWorktreeSettings(projectA)
      const firstSettings = {
        branchTemplate: 'reopen/{slug}',
        copy: [],
        setup: null,
        waitForSetup: false,
      }
      const firstPromise = worktreeSettings.saveWorktreeSettings(
        firstOpen.id,
        projectA.path,
        firstSettings,
      )
      expect(worktreeSettings.closeWorktreeSettings(firstOpen.id)).toBe(true)
      const reopened = worktreeSettings.openWorktreeSettings(projectA)
      expect(reopened.id).not.toBe(firstOpen.id)

      firstSave.resolve(undefined)
      await expect(firstPromise).resolves.toEqual({ closed: false })
      expect(worktreeSettings.useWorktreeSettings.getState().shown).toEqual(reopened)
      expect(worktreeChoice.useWorktreeChoice.getState().settings[projectA.path]).toEqual(
        firstSettings,
      )

      // A failing save from a cancelled dialog leaves the newly opened Project B dialog intact.
      const failingPromise = worktreeSettings.saveWorktreeSettings(reopened.id, projectA.path, {
        ...firstSettings,
        branchTemplate: 'bad/{slug}',
      })
      expect(worktreeSettings.closeWorktreeSettings(reopened.id)).toBe(true)
      const openB = worktreeSettings.openWorktreeSettings(projectB)

      failingSave.reject(new Error('save failed'))
      await expect(failingPromise).rejects.toThrow('save failed')
      expect(worktreeSettings.useWorktreeSettings.getState().shown).toEqual(openB)
      expect(worktreeChoice.useWorktreeChoice.getState().settings[projectA.path]).toEqual(
        firstSettings,
      )
    })
  })

  describe('pending session retry preserves worktree and start configuration (#7515)', () => {
    beforeEach(() => {
      vi.doMock('@renderer/features/session/markdown/preload', () => ({
        loadMarkdown: () => Promise.resolve(undefined),
        preloadRenderers: () => {},
      }))
    })

    afterEach(() => {
      vi.doUnmock('@renderer/features/session/markdown/preload')
    })

    const makeCreatedSummary = (
      id: string,
      projectPath: string,
      agentId: AgentId = 'claude-code',
    ): SessionSummary => ({
      id,
      agentId,
      projectPath,
      scratch: false,
      acpSessionId: null,
      status: 'ready',
      title: `Session ${id}`,
      createdAt: 100,
      updatedAt: 200,
      parentId: null,
      origin: 'user',
      attention: 'none',
      permissionCount: 0,
      archivedAt: null,
      pinnedAt: null,
      routine: null,
      description: null,
      missing: false,
      branch: null,
      pr: null,
      cache: null,
      model: null,
    })

    const makeCreatedSnapshot = (
      id: string,
      projectPath: string,
      agentId: AgentId = 'claude-code',
    ): SessionSnapshot => {
      const snap = makeSnapshot(id, 1)
      return {
        ...snap,
        session: {
          ...snap.session,
          id,
          agentId,
          projectPath,
        },
      }
    }

    const settlePendingRetry = async (predicate: () => boolean): Promise<void> => {
      for (let i = 0; i < 40; i += 1) {
        await flushMicrotasks()
        if (predicate()) return
      }
    }

    it('preserves full worktree (base, branch, repositories) and createSession options across retry, isolated from caller mutation', async () => {
      const actionsMod = await import('@renderer/app/actions')
      const pendingMod = await import('./pending-sessions')
      const viewMod = await import('./view')
      const layoutMod = await import('@renderer/features/split/layout')
      const worktreeChoiceMod = await import('./worktree-choice')

      const projectPath = '/repo/workspace'
      viewMod.openNewSession(projectPath, 'claude-code')
      const paneId = layoutMod.focusedPane(viewMod.useViewStore.getState().layout).id
      worktreeChoiceMod.writeSlug('retry-worktree')
      worktreeChoiceMod.setManualWhere(projectPath, 'worktree')

      const createCalls: HostParams<'sessions.create'>[] = []
      const retryDone = deferred<SessionSummary>()
      hostMock.mockImplementation((method: string, params?: unknown) => {
        if (method === 'sessions.create') {
          createCalls.push(params as HostParams<'sessions.create'>)
          if (createCalls.length === 1) {
            return Promise.reject(
              Object.assign(new Error('Sign in required'), { code: 'auth_required' }),
            )
          }
          return retryDone.promise
        }
        if (method === 'sessions.snapshot') {
          const sessionId = (params as { sessionId?: string } | undefined)?.sessionId ?? 'sess-wt-1'
          return Promise.resolve(makeCreatedSnapshot(sessionId, projectPath))
        }
        return Promise.resolve(undefined)
      })

      const worktree = {
        base: 'origin/main',
        branch: 'feat/retry-worktree',
        repositories: ['/repo/workspace', '/repo/shared'],
      }
      const options = {
        model: 'claude-opus-4-6',
        effort: 'high',
        'service-tier': 'fast',
        mode: 'full-access',
      }
      const provider = {
        providerId: 'prov-custom',
        model: 'claude-opus-4-6',
      }
      const prompt: UserContent[] = [{ type: 'text', text: 'Investigate in isolated worktree' }]

      const firstAttempt = actionsMod.createSession(
        'claude-code',
        projectPath,
        null,
        prompt,
        options,
        'prep-stale-1',
        paneId,
        worktree,
        'reviewer',
        null,
        { draft: `new:${projectPath}`, text: 'Investigate in isolated worktree' },
        provider,
      )

      // Mutate caller-owned worktree after submission to verify PendingSession keeps an isolated copy.
      worktree.branch = 'mutated-branch'
      worktree.repositories.push('/repo/mutated')

      await firstAttempt

      expect(createCalls).toHaveLength(1)
      expect(createCalls[0]).toMatchObject({
        agentId: 'claude-code',
        projectPath,
        options,
        provider,
        prompt,
        worktree: {
          base: 'origin/main',
          branch: 'feat/retry-worktree',
          repositories: ['/repo/workspace', '/repo/shared'],
        },
        role: 'reviewer',
      })
      expect(worktreeChoiceMod.useWorktreeChoice.getState().manual[projectPath]).toBe('worktree')
      expect(worktreeChoiceMod.useWorktreeChoice.getState().slug).toBe('retry-worktree')

      const failedPending = pendingMod.pendingForPane(
        pendingMod.usePendingSession.getState(),
        paneId,
      )
      expect(failedPending).not.toBeNull()
      expect(failedPending?.error).toEqual({ message: 'Sign in required', code: 'auth_required' })
      expect(failedPending?.worktree).toEqual({
        base: 'origin/main',
        branch: 'feat/retry-worktree',
        repositories: ['/repo/workspace', '/repo/shared'],
      })

      actionsMod.retryPendingSession(failedPending!.id)
      await settlePendingRetry(() => createCalls.length === 2)

      expect(createCalls).toHaveLength(2)
      expect(createCalls[1]).toMatchObject({
        agentId: 'claude-code',
        projectPath,
        options,
        provider,
        prompt,
        worktree: {
          base: 'origin/main',
          branch: 'feat/retry-worktree',
          repositories: ['/repo/workspace', '/repo/shared'],
        },
        role: 'reviewer',
      })
      expect(createCalls[1]).not.toHaveProperty('preparedId')

      retryDone.resolve(makeCreatedSummary('sess-wt-1', projectPath))
      await settlePendingRetry(() => !pendingMod.hasPendingSessions())

      expect(pendingMod.hasPendingSessions()).toBe(false)
      expect(worktreeChoiceMod.useWorktreeChoice.getState().slug).toBeNull()
      expect(worktreeChoiceMod.useWorktreeChoice.getState().manual[projectPath]).toBeUndefined()
    })

    it('preserves worktree across consecutive retries when a retry also fails', async () => {
      const actionsMod = await import('@renderer/app/actions')
      const pendingMod = await import('./pending-sessions')
      const viewMod = await import('./view')
      const layoutMod = await import('@renderer/features/split/layout')

      const projectPath = '/repo/multi-retry'
      viewMod.openNewSession(projectPath, 'codex')
      const paneId = layoutMod.focusedPane(viewMod.useViewStore.getState().layout).id

      const createCalls: HostParams<'sessions.create'>[] = []
      const thirdAttempt = deferred<SessionSummary>()
      hostMock.mockImplementation((method: string, params?: unknown) => {
        if (method === 'sessions.create') {
          createCalls.push(params as HostParams<'sessions.create'>)
          if (createCalls.length === 1) {
            return Promise.reject(new Error('first failure'))
          }
          if (createCalls.length === 2) {
            return Promise.reject(new Error('second failure'))
          }
          return thirdAttempt.promise
        }
        if (method === 'sessions.snapshot') {
          const sessionId = (params as { sessionId?: string } | undefined)?.sessionId ?? 'sess-wt-3'
          return Promise.resolve(makeCreatedSnapshot(sessionId, projectPath, 'codex'))
        }
        return Promise.resolve(undefined)
      })

      const expectedWorktree = {
        base: 'dev',
        branch: 'fix/multi-retry',
        repositories: ['/repo/multi-retry/a', '/repo/multi-retry/b'],
      }

      await actionsMod.createSession(
        'codex',
        projectPath,
        null,
        [{ type: 'text', text: 'Retry twice' }],
        { mode: 'auto' },
        null,
        paneId,
        expectedWorktree,
      )

      const firstFailed = pendingMod.pendingForPane(pendingMod.usePendingSession.getState(), paneId)
      expect(firstFailed?.error?.message).toBe('first failure')
      expect(firstFailed?.worktree).toEqual(expectedWorktree)

      // First retry also fails and must keep worktree on the replacement PendingSession entry.
      actionsMod.retryPendingSession(firstFailed!.id)
      await settlePendingRetry(() => {
        const current = pendingMod.pendingForPane(pendingMod.usePendingSession.getState(), paneId)
        return current !== null && current.id !== firstFailed!.id && current.error !== null
      })

      const secondFailed = pendingMod.pendingForPane(
        pendingMod.usePendingSession.getState(),
        paneId,
      )
      expect(secondFailed).not.toBeNull()
      expect(secondFailed?.id).not.toBe(firstFailed?.id)
      expect(secondFailed?.error?.message).toBe('second failure')
      expect(secondFailed?.worktree).toEqual(expectedWorktree)
      expect(createCalls[1]?.worktree).toEqual(expectedWorktree)

      // Second retry via focused pane (no explicit id) must still forward the same worktree.
      actionsMod.retryPendingSession()
      await settlePendingRetry(() => createCalls.length === 3)

      expect(createCalls).toHaveLength(3)
      expect(createCalls[2]?.worktree).toEqual(expectedWorktree)

      thirdAttempt.resolve(makeCreatedSummary('sess-wt-3', projectPath, 'codex'))
      await settlePendingRetry(() => !pendingMod.hasPendingSessions())
      expect(pendingMod.hasPendingSessions()).toBe(false)
    })

    it('keeps worktree omitted for non-worktree sessions and preserves remote hostId and null provider on retry', async () => {
      const actionsMod = await import('@renderer/app/actions')
      const pendingMod = await import('./pending-sessions')
      const viewMod = await import('./view')
      const layoutMod = await import('@renderer/features/split/layout')

      const localProject = '/repo/local-only'
      viewMod.openNewSession(localProject, 'claude-code')
      const paneId = layoutMod.focusedPane(viewMod.useViewStore.getState().layout).id

      const localCalls: HostParams<'sessions.create'>[] = []
      const localRetryDone = deferred<SessionSummary>()
      hostMock.mockImplementation((method: string, params?: unknown) => {
        if (method === 'sessions.create') {
          localCalls.push(params as HostParams<'sessions.create'>)
          if (localCalls.length === 1) return Promise.reject(new Error('transient error'))
          return localRetryDone.promise
        }
        if (method === 'sessions.snapshot') {
          const sessionId =
            (params as { sessionId?: string } | undefined)?.sessionId ?? 'sess-local-1'
          return Promise.resolve(makeCreatedSnapshot(sessionId, localProject))
        }
        return Promise.resolve(undefined)
      })

      await actionsMod.createSession(
        'claude-code',
        localProject,
        null,
        [{ type: 'text', text: 'Normal local session' }],
        null,
        null,
        paneId,
        null,
      )

      const failedLocal = pendingMod.pendingForPane(pendingMod.usePendingSession.getState(), paneId)
      expect(failedLocal?.worktree).toBeNull()
      expect(localCalls[0]).not.toHaveProperty('worktree')

      actionsMod.retryPendingSession(failedLocal!.id)
      await settlePendingRetry(() => localCalls.length === 2)

      expect(localCalls[1]).not.toHaveProperty('worktree')
      localRetryDone.resolve(makeCreatedSummary('sess-local-1', localProject))
      await settlePendingRetry(() => !pendingMod.hasPendingSessions())

      // Remote scratch session (projectPath: null, targetHostId set, provider explicitly null).
      const REMOTE_HOST = 'c'.repeat(32)
      viewMod.openNewSession(null, 'claude-code', true, REMOTE_HOST)
      const remotePaneId = layoutMod.focusedPane(viewMod.useViewStore.getState().layout).id

      const remoteCalls: Array<{ hostId: string | null; params: HostParams<'sessions.create'> }> =
        []
      const remoteRetryDone = deferred<SessionSummary>()
      hostAtMock.mockImplementation((hostId: string | null, method: string, params?: unknown) => {
        if (method === 'sessions.create') {
          remoteCalls.push({ hostId, params: params as HostParams<'sessions.create'> })
          if (remoteCalls.length === 1) return Promise.reject(new Error('remote start failed'))
          return remoteRetryDone.promise
        }
        return Promise.resolve(undefined)
      })

      await actionsMod.createSession(
        'claude-code',
        null,
        null,
        [{ type: 'text', text: 'Remote scratch' }],
        { effort: 'medium' },
        null,
        remotePaneId,
        null,
        null,
        REMOTE_HOST,
        null,
        null,
      )

      const failedRemote = pendingMod.pendingForPane(
        pendingMod.usePendingSession.getState(),
        remotePaneId,
      )
      expect(failedRemote?.hostId).toBe(REMOTE_HOST)
      expect(failedRemote?.provider).toBeNull()
      expect(failedRemote?.worktree).toBeNull()

      actionsMod.retryPendingSession(failedRemote!.id)
      await settlePendingRetry(() => remoteCalls.length === 2)

      expect(remoteCalls[1]).toEqual({
        hostId: REMOTE_HOST,
        params: expect.objectContaining({
          agentId: 'claude-code',
          projectPath: null,
          options: { effort: 'medium' },
          provider: null,
        }),
      })
      expect(remoteCalls[1]?.params).not.toHaveProperty('worktree')

      remoteRetryDone.resolve(makeCreatedSummary('sess-remote-1', '/tmp/scratch'))
      await settlePendingRetry(() => !pendingMod.hasPendingSessions())
      expect(pendingMod.hasPendingSessions()).toBe(false)
    })

    it('preserves base-only worktree without adding undefined optional keys across retry', async () => {
      const actionsMod = await import('@renderer/app/actions')
      const pendingMod = await import('./pending-sessions')
      const viewMod = await import('./view')
      const layoutMod = await import('@renderer/features/split/layout')

      const projectPath = '/repo/base-only'
      viewMod.openNewSession(projectPath, 'claude-code')
      const paneId = layoutMod.focusedPane(viewMod.useViewStore.getState().layout).id

      const createCalls: HostParams<'sessions.create'>[] = []
      const retryDone = deferred<SessionSummary>()
      hostMock.mockImplementation((method: string, params?: unknown) => {
        if (method === 'sessions.create') {
          createCalls.push(params as HostParams<'sessions.create'>)
          if (createCalls.length === 1) return Promise.reject(new Error('temporary error'))
          return retryDone.promise
        }
        if (method === 'sessions.snapshot') {
          const sessionId =
            (params as { sessionId?: string } | undefined)?.sessionId ?? 'sess-base-only'
          return Promise.resolve(makeCreatedSnapshot(sessionId, projectPath))
        }
        return Promise.resolve(undefined)
      })

      await actionsMod.createSession(
        'claude-code',
        projectPath,
        null,
        [{ type: 'text', text: 'Base only worktree' }],
        null,
        null,
        paneId,
        { base: 'main' },
      )

      const failed = pendingMod.pendingForPane(pendingMod.usePendingSession.getState(), paneId)
      expect(failed?.worktree).toEqual({ base: 'main' })
      expect(Object.keys(failed?.worktree ?? {})).toEqual(['base'])

      actionsMod.retryPendingSession(failed!.id)
      await settlePendingRetry(() => createCalls.length === 2)

      expect(createCalls[1]?.worktree).toEqual({ base: 'main' })
      expect(Object.keys(createCalls[1]?.worktree ?? {})).toEqual(['base'])

      retryDone.resolve(makeCreatedSummary('sess-base-only', projectPath))
      await settlePendingRetry(() => !pendingMod.hasPendingSessions())
      expect(pendingMod.hasPendingSessions()).toBe(false)
    })
  })

  describe('Settings › Archived project-menu pre-filtering', () => {
    const REMOTE_A = 'a'.repeat(32)
    const REMOTE_B = 'b'.repeat(32)

    async function resetSettingsNavigationState(): Promise<void> {
      const viewMod = await import('./view')
      const hostScopeMod = await import('./host-scope')
      viewMod.useViewStore.setState({
        settings: { open: false, section: null, item: null },
        archivedFilter: null,
      })
      hostScopeMod.useSettingsHostStore.setState({ hostId: null })
    }

    it('opens Settings › Archived from a local project menu with projectFilter set to that project', async () => {
      await resetSettingsNavigationState()
      const viewMod = await import('./view')
      const hostScopeMod = await import('./host-scope')
      const hostSectionsMod = await import('@renderer/features/settings/host-sections')
      const archivedFilterMod = await import('@shared/archived-filter')
      const archivedMod = await import('./archived-sessions')

      hostSectionsMod.openHostSettingsItem(null, 'archived', null, {
        projectFilter: '/work/local-alpha',
      })

      expect(viewMod.useViewStore.getState().settings).toEqual({
        open: true,
        section: 'storage',
        item: 'archived',
      })
      expect(hostScopeMod.useSettingsHostStore.getState().hostId).toBeNull()

      const initial = archivedFilterMod.resolveInitialArchivedFilter(
        viewMod.useViewStore.getState().archivedFilter,
        hostScopeMod.useSettingsHostStore.getState().hostId,
      )
      expect(initial.projectFilter).toBe('/work/local-alpha')
      expect(initial.appliedSeq).toBeGreaterThan(0)
      expect(
        archivedMod.buildLazyArchivedPageParams(
          initial.projectFilter,
          null,
          '',
          archivedFilterMod.ARCHIVED_NO_PROJECT_KEY,
          50,
        ),
      ).toEqual({ limit: 50, projectPath: '/work/local-alpha' })
    })

    it('opens Settings › Archived from a remote host project menu without colliding with a same-path local project', async () => {
      await resetSettingsNavigationState()
      const viewMod = await import('./view')
      const hostScopeMod = await import('./host-scope')
      const hostSectionsMod = await import('@renderer/features/settings/host-sections')
      const hostPathsMod = await import('@renderer/lib/host-paths')
      const archivedFilterMod = await import('@shared/archived-filter')
      const archivedMod = await import('./archived-sessions')

      const sharedNativePath = '/work/shared-repo'
      const remoteProjectPath = hostPathsMod.onHost(REMOTE_A, sharedNativePath)

      hostSectionsMod.openHostSettingsItem(REMOTE_A, 'archived', null, {
        projectFilter: remoteProjectPath,
      })

      expect(viewMod.useViewStore.getState().settings).toEqual({
        open: true,
        section: 'storage',
        item: 'archived',
      })
      expect(hostScopeMod.useSettingsHostStore.getState().hostId).toBe(REMOTE_A)

      const nav = viewMod.useViewStore.getState().archivedFilter
      // On REMOTE_A, resolves to the host-qualified remote path.
      const remoteInit = archivedFilterMod.resolveInitialArchivedFilter(nav, REMOTE_A)
      expect(remoteInit.projectFilter).toBe(remoteProjectPath)
      expect(remoteInit.projectFilter).not.toBe(sharedNativePath)
      expect(
        archivedMod.buildLazyArchivedPageParams(
          remoteInit.projectFilter,
          null,
          '',
          archivedFilterMod.ARCHIVED_NO_PROJECT_KEY,
          50,
        ),
      ).toEqual({ limit: 50, projectPath: remoteProjectPath })

      // On local host or another remote host, the remote navigation NEVER leaks or collides.
      expect(archivedFilterMod.resolveInitialArchivedFilter(nav, null).projectFilter).toBeNull()
      expect(archivedFilterMod.resolveInitialArchivedFilter(nav, REMOTE_B).projectFilter).toBeNull()

      // Also works for remote "No project" group, translating to `projectPath: null` for RPC.
      hostSectionsMod.openHostSettingsItem(REMOTE_A, 'archived', null, {
        projectFilter: archivedFilterMod.ARCHIVED_NO_PROJECT_KEY,
      })
      const noProjNav = viewMod.useViewStore.getState().archivedFilter
      const noProjInit = archivedFilterMod.resolveInitialArchivedFilter(noProjNav, REMOTE_A)
      expect(noProjInit.projectFilter).toBe(archivedFilterMod.ARCHIVED_NO_PROJECT_KEY)
      expect(
        archivedMod.buildLazyArchivedPageParams(
          noProjInit.projectFilter,
          null,
          '',
          archivedFilterMod.ARCHIVED_NO_PROJECT_KEY,
          50,
        ),
      ).toEqual({ limit: 50, projectPath: null })
      expect(
        archivedFilterMod.resolveInitialArchivedFilter(noProjNav, null).projectFilter,
      ).toBeNull()
    })

    it('updates projectFilter from Project A to Project B when re-opened while Settings › Archived is already open', async () => {
      await resetSettingsNavigationState()
      const viewMod = await import('./view')
      const hostScopeMod = await import('./host-scope')
      const hostSectionsMod = await import('@renderer/features/settings/host-sections')
      const archivedFilterMod = await import('@shared/archived-filter')

      hostSectionsMod.openHostSettingsItem(null, 'archived', null, {
        projectFilter: '/work/project-a',
      })
      const init = archivedFilterMod.resolveInitialArchivedFilter(
        viewMod.useViewStore.getState().archivedFilter,
        hostScopeMod.useSettingsHostStore.getState().hostId,
      )
      expect(init.projectFilter).toBe('/work/project-a')

      // Trigger "Show archived" on Project B while Archived is already open on the same host.
      hostSectionsMod.openHostSettingsItem(null, 'archived', null, {
        projectFilter: '/work/project-b',
      })
      const synced = archivedFilterMod.reconcileArchivedSectionFilter({
        prevHostId: null,
        hostId: hostScopeMod.useSettingsHostStore.getState().hostId,
        appliedSeq: init.appliedSeq,
        navigation: viewMod.useViewStore.getState().archivedFilter,
        currentProjectFilter: init.projectFilter,
      })
      expect(synced.navigationApplied).toBe(true)
      expect(synced.hostChanged).toBe(false)
      expect(synced.nextProjectFilter).toBe('/work/project-b')
      expect(synced.resetAuxFilters).toBe(true)

      // Switching straight from local Project B to a remote project on REMOTE_A sets both host and filter.
      const remotePath = `kettu-host:${REMOTE_A}:/work/project-b`
      hostSectionsMod.openHostSettingsItem(REMOTE_A, 'archived', null, {
        projectFilter: remotePath,
      })
      expect(hostScopeMod.useSettingsHostStore.getState().hostId).toBe(REMOTE_A)
      const crossHost = archivedFilterMod.reconcileArchivedSectionFilter({
        prevHostId: null,
        hostId: hostScopeMod.useSettingsHostStore.getState().hostId,
        appliedSeq: synced.nextAppliedSeq,
        navigation: viewMod.useViewStore.getState().archivedFilter,
        currentProjectFilter: synced.nextProjectFilter,
      })
      expect(crossHost.hostChanged).toBe(true)
      expect(crossHost.navigationApplied).toBe(true)
      expect(crossHost.nextProjectFilter).toBe(remotePath)
    })

    it('clears projectFilter to null when opening Settings › Archived directly without project context', async () => {
      await resetSettingsNavigationState()
      const viewMod = await import('./view')
      const hostScopeMod = await import('./host-scope')
      const hostSectionsMod = await import('@renderer/features/settings/host-sections')
      const archivedFilterMod = await import('@shared/archived-filter')

      // Start from a project-filtered Archived view.
      hostSectionsMod.openHostSettingsItem(null, 'archived', null, {
        projectFilter: '/work/project-a',
      })
      const init = archivedFilterMod.resolveInitialArchivedFilter(
        viewMod.useViewStore.getState().archivedFilter,
        null,
      )
      expect(init.projectFilter).toBe('/work/project-a')

      // 1. Direct entry via Settings › Storage › Archived sessions (`openSettingsItem('storage', 'archived')`).
      viewMod.openSettingsItem('storage', 'archived')
      const afterStorageLink = archivedFilterMod.reconcileArchivedSectionFilter({
        prevHostId: null,
        hostId: hostScopeMod.useSettingsHostStore.getState().hostId,
        appliedSeq: init.appliedSeq,
        navigation: viewMod.useViewStore.getState().archivedFilter,
        currentProjectFilter: init.projectFilter,
      })
      expect(afterStorageLink.navigationApplied).toBe(true)
      expect(afterStorageLink.nextProjectFilter).toBeNull()

      // 2. Direct entry via `openSettings('archived')` while previously filtered.
      hostSectionsMod.openHostSettingsItem(null, 'archived', null, {
        projectFilter: '/work/project-a',
      })
      const reFiltered = archivedFilterMod.reconcileArchivedSectionFilter({
        prevHostId: null,
        hostId: null,
        appliedSeq: afterStorageLink.nextAppliedSeq,
        navigation: viewMod.useViewStore.getState().archivedFilter,
        currentProjectFilter: afterStorageLink.nextProjectFilter,
      })
      expect(reFiltered.nextProjectFilter).toBe('/work/project-a')

      viewMod.openSettings('archived')
      const afterOpenSettings = archivedFilterMod.reconcileArchivedSectionFilter({
        prevHostId: null,
        hostId: null,
        appliedSeq: reFiltered.nextAppliedSeq,
        navigation: viewMod.useViewStore.getState().archivedFilter,
        currentProjectFilter: reFiltered.nextProjectFilter,
      })
      expect(afterOpenSettings.navigationApplied).toBe(true)
      expect(afterOpenSettings.nextProjectFilter).toBeNull()

      // 3. Closing Settings and reopening via `openSettings()` (remembered section) starts unfiltered.
      hostSectionsMod.openHostSettingsItem(null, 'archived', null, {
        projectFilter: '/work/project-a',
      })
      viewMod.closeSettings()
      expect(viewMod.useViewStore.getState().archivedFilter).toBeNull()

      viewMod.openSettings()
      const afterReopen = archivedFilterMod.resolveInitialArchivedFilter(
        viewMod.useViewStore.getState().archivedFilter,
        hostScopeMod.useSettingsHostStore.getState().hostId,
      )
      expect(afterReopen.projectFilter).toBeNull()

      // 4. `openHostSettingsItem(hostId, 'archived', null)` without project context clears filter.
      hostSectionsMod.openHostSettingsItem(null, 'archived', null, {
        projectFilter: '/work/project-a',
      })
      const seqBeforeClear = viewMod.useViewStore.getState().archivedFilter!.seq
      hostSectionsMod.openHostSettingsItem(null, 'archived', null)
      const afterHostDirect = archivedFilterMod.reconcileArchivedSectionFilter({
        prevHostId: null,
        hostId: null,
        appliedSeq: seqBeforeClear,
        navigation: viewMod.useViewStore.getState().archivedFilter,
        currentProjectFilter: '/work/project-a',
      })
      expect(afterHostDirect.navigationApplied).toBe(true)
      expect(afterHostDirect.nextProjectFilter).toBeNull()
    })

    it('clears projectFilter when manually switching hosts inside Settings › Archived', async () => {
      await resetSettingsNavigationState()
      const viewMod = await import('./view')
      const hostScopeMod = await import('./host-scope')
      const hostSectionsMod = await import('@renderer/features/settings/host-sections')
      const archivedFilterMod = await import('@shared/archived-filter')

      hostSectionsMod.openHostSettingsItem(null, 'archived', null, {
        projectFilter: '/work/local-only',
      })
      const init = archivedFilterMod.resolveInitialArchivedFilter(
        viewMod.useViewStore.getState().archivedFilter,
        hostScopeMod.useSettingsHostStore.getState().hostId,
      )
      expect(init.projectFilter).toBe('/work/local-only')

      // Manual host switch via store (e.g. host scope switch / fallback) clears archivedFilter and resets filter to null.
      hostScopeMod.useSettingsHostStore.setState({ hostId: REMOTE_A })
      expect(viewMod.useViewStore.getState().archivedFilter).toBeNull()

      const afterManualHostSwitch = archivedFilterMod.reconcileArchivedSectionFilter({
        prevHostId: null,
        hostId: hostScopeMod.useSettingsHostStore.getState().hostId,
        appliedSeq: init.appliedSeq,
        navigation: viewMod.useViewStore.getState().archivedFilter,
        currentProjectFilter: init.projectFilter,
      })
      expect(afterManualHostSwitch.hostChanged).toBe(true)
      expect(afterManualHostSwitch.navigationApplied).toBe(false)
      expect(afterManualHostSwitch.nextProjectFilter).toBeNull()
      expect(afterManualHostSwitch.resetAuxFilters).toBe(true)

      // Switching back to local host manually does NOT resurrect the old local filter.
      hostScopeMod.useSettingsHostStore.setState({ hostId: null })
      const afterSwitchBack = archivedFilterMod.resolveInitialArchivedFilter(
        viewMod.useViewStore.getState().archivedFilter,
        hostScopeMod.useSettingsHostStore.getState().hostId,
      )
      expect(afterSwitchBack.projectFilter).toBeNull()

      // HostPicker (`openHostSettings`) also clears any stored archivedFilter.
      hostSectionsMod.openHostSettingsItem(null, 'archived', null, {
        projectFilter: '/work/local-only',
      })
      expect(viewMod.useViewStore.getState().archivedFilter?.projectFilter).toBe('/work/local-only')
      hostSectionsMod.openHostSettings(REMOTE_A)
      expect(hostScopeMod.useSettingsHostStore.getState().hostId).toBe(REMOTE_A)
      expect(viewMod.useViewStore.getState().archivedFilter).toBeNull()
    })
  })

  describe('marketPublished store account transitions', () => {
    type Deferred<T> = {
      promise: Promise<T>
      resolve: (value: T) => void
      reject: (reason?: unknown) => void
    }

    function deferred<T>(): Deferred<T> {
      let resolve!: (value: T) => void
      let reject!: (reason?: unknown) => void
      const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
      })
      return { promise, resolve, reject }
    }

    const ACCOUNT_A = { name: 'Alice', email: 'alice@example.com' }
    const ACCOUNT_B = { name: 'Bob', email: 'bob@example.com' }

    function publishedFixture(
      account: { name: string | null; email: string } | null,
      handle: string | null,
    ) {
      return {
        account,
        mine:
          account && handle
            ? {
                publisher: { handle, since: '2026-01-01T00:00:00.000Z' },
                listings: [],
                storage: { bytes: 0, limit: 1024 },
              }
            : null,
        error: null,
        drafts: [],
        origins: {},
      }
    }

    it('clears stale signed-out published cache when loadAccount resolves after sign-in', async () => {
      const { createPublishedStore } = await import('./market-published')
      const { isPublishedReadyForAccount, marketAccountIdentity } =
        await import('@shared/market-publish')

      const accountRes = deferred<{ account: typeof ACCOUNT_A | null }>()
      const signedOutPub = publishedFixture(null, null)
      const signedInPub = publishedFixture(ACCOUNT_A, 'alice')
      const reloadRes = deferred<typeof signedInPub>()
      let pubCalls = 0

      const request = vi.fn((method: string) => {
        if (method === 'market.account') return accountRes.promise
        if (method === 'market.published') {
          pubCalls += 1
          return pubCalls === 1 ? Promise.resolve(signedOutPub) : reloadRes.promise
        }
        throw new Error(`unexpected method ${method}`)
      })

      const store = createPublishedStore(request as never)

      // 1. Signed-out load caches `{ account: null, ... }` in `store.published`.
      await store.getState().load()
      expect(store.getState().account).toBeNull()
      expect(store.getState().published).toEqual(signedOutPub)
      expect(isPublishedReadyForAccount(store.getState().account, store.getState().published)).toBe(
        false,
      )

      // 2. Sign back in: loadAccount resolves before the fresh load() starts/finishes.
      const acctPromise = store.getState().loadAccount()
      accountRes.resolve({ account: ACCOUNT_A })
      await acctPromise

      // Stale signed-out published snapshot must be cleared immediately so YourListingsPage shows
      // loading state instead of rendering <Listings> with published.account === null.
      expect(store.getState().account).toEqual(ACCOUNT_A)
      expect(store.getState().published).toBeNull()
      expect(store.getState().error).toBeNull()
      expect(store.getState().loading).toBe(false)
      expect(isPublishedReadyForAccount(store.getState().account, store.getState().published)).toBe(
        false,
      )

      // 3. Fresh load() completes cleanly with Account A's listings.
      const loadPromise = store.getState().load()
      expect(store.getState().loading).toBe(true)
      expect(store.getState().published).toBeNull()
      reloadRes.resolve(signedInPub)
      await loadPromise

      expect(store.getState().loading).toBe(false)
      expect(store.getState().published).toEqual(signedInPub)
      expect(isPublishedReadyForAccount(store.getState().account, store.getState().published)).toBe(
        true,
      )
      expect(marketAccountIdentity(store.getState().published?.account)).toMatchObject({
        signedIn: true,
        name: 'Alice',
        email: 'alice@example.com',
        initial: 'A',
      })
    })

    it('clears Account A listings on switch to Account B and ignores late Account A load responses', async () => {
      const { createPublishedStore } = await import('./market-published')

      const pubA = publishedFixture(ACCOUNT_A, 'alice')
      const pubB = publishedFixture(ACCOUNT_B, 'bob')
      const staleLoadA = deferred<typeof pubA>()
      const loadB = deferred<typeof pubB>()
      let pubCalls = 0

      const request = vi.fn((method: string) => {
        if (method === 'market.account') return Promise.resolve({ account: ACCOUNT_B })
        if (method === 'market.published') {
          pubCalls += 1
          if (pubCalls === 1) return Promise.resolve(pubA)
          if (pubCalls === 2) return staleLoadA.promise
          return loadB.promise
        }
        throw new Error(`unexpected method ${method}`)
      })

      const store = createPublishedStore(request as never)

      // Hydrate Account A.
      await store.getState().load()
      expect(store.getState().published).toEqual(pubA)

      // Start an in-flight Account A refresh, then switch to Account B via loadAccount.
      const staleLoadPromise = store.getState().load()
      expect(store.getState().loading).toBe(true)

      await store.getState().loadAccount()
      expect(store.getState().account).toEqual(ACCOUNT_B)
      expect(store.getState().published).toBeNull()
      expect(store.getState().error).toBeNull()
      expect(store.getState().loading).toBe(false)

      // Start Account B load, then settle the late Account A load before B finishes.
      const loadBPromise = store.getState().load()
      expect(store.getState().loading).toBe(true)

      staleLoadA.resolve(pubA)
      await staleLoadPromise

      // Late Account A response must be ignored completely.
      expect(store.getState().account).toEqual(ACCOUNT_B)
      expect(store.getState().published).toBeNull()
      expect(store.getState().loading).toBe(true)

      // Account B load resolves and populates Account B state.
      loadB.resolve(pubB)
      await loadBPromise

      expect(store.getState().account).toEqual(ACCOUNT_B)
      expect(store.getState().published).toEqual(pubB)
      expect(store.getState().loading).toBe(false)
    })

    it('clears stale published on sign-out via loadAccount or unknown_method and ignores late load error', async () => {
      const { createPublishedStore } = await import('./market-published')

      const pubA = publishedFixture(ACCOUNT_A, 'alice')
      const lateLoadA = deferred<typeof pubA>()
      let pubCalls = 0
      let acctCalls = 0

      const request = vi.fn((method: string) => {
        if (method === 'market.account') {
          acctCalls += 1
          if (acctCalls === 1) return Promise.resolve({ account: null })
          return Promise.reject(Object.assign(new Error('unknown'), { code: 'unknown_method' }))
        }
        if (method === 'market.published') {
          pubCalls += 1
          if (pubCalls === 1) return Promise.resolve(pubA)
          if (pubCalls === 2) return lateLoadA.promise
          return Promise.resolve(pubA)
        }
        throw new Error(`unexpected method ${method}`)
      })

      const store = createPublishedStore(request as never)

      await store.getState().load()
      expect(store.getState().published).toEqual(pubA)

      const staleLoad = store.getState().load()
      await store.getState().loadAccount()
      expect(store.getState().account).toBeNull()
      expect(store.getState().published).toBeNull()
      expect(store.getState().loading).toBe(false)

      lateLoadA.reject(new Error('network blip'))
      await staleLoad
      expect(store.getState().error).toBeNull()
      expect(store.getState().account).toBeNull()

      // Hydrate again, then hit unknown_method on an older host.
      await store.getState().load()
      expect(store.getState().published).toEqual(pubA)
      await store.getState().loadAccount()
      expect(store.getState().account).toBeNull()
      expect(store.getState().published).toBeNull()
    })

    it('discards a pre-sign-in load that started before account was known and reloads for the signed-in account', async () => {
      const { createPublishedStore } = await import('./market-published')

      const signedOutPub = publishedFixture(null, null)
      const signedInPub = publishedFixture(ACCOUNT_A, 'alice')
      const firstLoad = deferred<typeof signedOutPub>()
      const secondLoad = deferred<typeof signedInPub>()
      let pubCalls = 0

      const request = vi.fn((method: string) => {
        if (method === 'market.account') return Promise.resolve({ account: ACCOUNT_A })
        if (method === 'market.published') {
          pubCalls += 1
          return pubCalls === 1 ? firstLoad.promise : secondLoad.promise
        }
        throw new Error(`unexpected method ${method}`)
      })

      const store = createPublishedStore(request as never)
      expect(store.getState().account).toBeUndefined()

      // Pre-sign-in load starts while account is still undefined.
      const firstLoadPromise = store.getState().load()
      // Sign-in happens and loadAccount resolves first with Account A.
      await store.getState().loadAccount()
      expect(store.getState().account).toEqual(ACCOUNT_A)
      expect(store.getState().published).toBeNull()

      // Stale signed-out load resolves; must not revert account to null or cache signed-out data.
      firstLoad.resolve(signedOutPub)
      await firstLoadPromise

      expect(store.getState().account).toEqual(ACCOUNT_A)
      expect(store.getState().published).toBeNull()
      expect(pubCalls).toBe(2)

      secondLoad.resolve(signedInPub)
      await vi.waitFor(() => {
        expect(store.getState().published).toEqual(signedInPub)
      })
      expect(store.getState().account).toEqual(ACCOUNT_A)
      expect(store.getState().loading).toBe(false)
    })

    it('ignores stale loadAccount that resolves after a newer load and keeps same-account published intact', async () => {
      const { createPublishedStore, marketPublishedChanged, publishedStore } =
        await import('./market-published')

      const staleAcct = deferred<{ account: null }>()
      const pubA = publishedFixture(ACCOUNT_A, 'alice')
      const refreshedA = publishedFixture(ACCOUNT_A, 'alice-v2')
      const refreshLoad = deferred<typeof refreshedA>()
      let acctCalls = 0
      let pubCalls = 0

      const request = vi.fn((method: string) => {
        if (method === 'market.account') {
          acctCalls += 1
          return acctCalls === 1
            ? staleAcct.promise
            : Promise.resolve({ account: { name: 'Alice', email: 'ALICE@example.com' } })
        }
        if (method === 'market.published') {
          pubCalls += 1
          return pubCalls === 1 ? Promise.resolve(pubA) : refreshLoad.promise
        }
        throw new Error(`unexpected method ${method}`)
      })

      const store = createPublishedStore(request as never)

      // Stale loadAccount starts before load().
      const staleAcctPromise = store.getState().loadAccount()
      await store.getState().load()
      expect(store.getState().account).toEqual(ACCOUNT_A)
      expect(store.getState().published).toEqual(pubA)

      // Late stale loadAccount resolves with null; must be ignored.
      staleAcct.resolve({ account: null })
      await staleAcctPromise
      expect(store.getState().account).toEqual(ACCOUNT_A)
      expect(store.getState().published).toEqual(pubA)

      // Same-account loadAccount during an in-flight refresh keeps published & loading intact.
      const refreshPromise = store.getState().load()
      await store.getState().loadAccount()
      expect(store.getState().published).toEqual(pubA)
      expect(store.getState().loading).toBe(true)

      refreshLoad.resolve(refreshedA)
      await refreshPromise
      expect(store.getState().published).toEqual(refreshedA)
      expect(store.getState().loading).toBe(false)

      // Verify marketPublishedChanged uses loadAccount when published was cleared on sign-out.
      const hostReq = vi.fn((method: string) => {
        if (method === 'market.account') return Promise.resolve({ account: null })
        return Promise.resolve(pubA)
      })
      const hostStore = publishedStore('remote-market-test-7688', hostReq as never)
      await hostStore.getState().load()
      await hostStore.getState().loadAccount()
      expect(hostStore.getState().published).toBeNull()
      hostReq.mockClear()

      marketPublishedChanged('remote-market-test-7688')
      expect(hostReq).toHaveBeenCalledWith('market.account', undefined)
    })
  })

  describe('bots store host list loading state for remote routine Bot lookup (#7376)', () => {
    const HOST_WSL = '33333333333333333333333333333333'

    function makeBotViewFixture(overrides: Partial<BotView> & { id: string }): BotView {
      return {
        name: 'Bot',
        handle: 'bot',
        description: '',
        avatar: { kind: 'preset', preset: 'fox', palette: 'fox' },
        agentId: 'codex',
        model: null,
        effort: null,
        grants: [],
        limits: {
          maxDaily: null,
          maxConcurrent: null,
          timeLimitMinutes: null,
          maxUnattendedRounds: null,
        },
        paused: false,
        mainSessionId: null,
        chats: [],
        createdAt: 1,
        updatedAt: 1,
        roleMarkdown: '',
        authorizedHosts: [],
        unassignedTargetPolicy: 'ask',
        targetMode: 'local',
        targets: [],
        scope: { level: 'read', web: false },
        status: 'idle',
        unread: false,
        activeCount: 0,
        needsYouCount: 0,
        pendingHostCount: 0,
        todayCount: 0,
        memoryCount: 0,
        lastActivityAt: null,
        ...overrides,
      }
    }

    it('tracks loadingHosts and loadedHosts across initial load, failure, and reconnect reload without false missingBot', async () => {
      const botsMod = await import('./bots')
      botsMod.useBotsStore.setState({
        byId: {},
        homes: {},
        requestsById: {},
        syncedAt: {},
        loadedHosts: {},
        loadingHosts: {},
        remoteErrors: {},
        loaded: false,
        error: null,
      })

      // 1. Failed initial remote load sets remoteErrors without marking loadedHosts.
      hostAtMock.mockRejectedValueOnce(new Error('host offline'))
      const failed = await botsMod.useBotsStore.getState().load(HOST_WSL)
      expect(failed).toEqual({ ok: false, error: 'host offline' })
      let state = botsMod.useBotsStore.getState()
      expect(HOST_WSL in state.loadedHosts).toBe(false)
      expect(HOST_WSL in state.loadingHosts).toBe(false)
      expect(state.remoteErrors[HOST_WSL]).toBe('host offline')
      expect(
        resolveRoutineBot({
          hostId: HOST_WSL,
          botId: 'bot-wsl-1',
          byId: state.byId,
          homes: state.homes,
          botsLoaded: HOST_WSL in state.loadedHosts,
          botsLoading: HOST_WSL in state.loadingHosts,
          botsError: HOST_WSL in state.remoteErrors,
        }),
      ).toMatchObject({ status: 'loading', missingBot: false })

      // 2. Successful remote load populates loadedHosts and clears remoteErrors.
      const firstLoad = deferred<{ bots: BotView[]; requests: BotRequest[]; channels: never[] }>()
      hostAtMock.mockReturnValueOnce(firstLoad.promise)
      const pendingFirst = botsMod.useBotsStore.getState().load(HOST_WSL)
      state = botsMod.useBotsStore.getState()
      expect(HOST_WSL in state.loadingHosts).toBe(true)

      firstLoad.resolve({
        bots: [makeBotViewFixture({ id: 'bot-wsl-1', name: 'WSL Helper', handle: 'wsl-helper' })],
        requests: [],
        channels: [],
      })
      await pendingFirst
      state = botsMod.useBotsStore.getState()
      expect(HOST_WSL in state.loadingHosts).toBe(false)
      expect(HOST_WSL in state.loadedHosts).toBe(true)
      expect(state.remoteErrors[HOST_WSL]).toBeUndefined()

      expect(
        resolveRoutineBot({
          hostId: HOST_WSL,
          botId: 'bot-wsl-1',
          byId: state.byId,
          homes: state.homes,
          botsLoaded: HOST_WSL in state.loadedHosts,
          botsLoading: HOST_WSL in state.loadingHosts,
          botsError: HOST_WSL in state.remoteErrors,
        }),
      ).toMatchObject({
        status: 'resolved',
        missingBot: false,
        bot: expect.objectContaining({ name: 'WSL Helper' }),
      })

      // 3. Overlapping reconnect reload keeps loadingHosts true until both settle so a newly added
      // remote routine referencing bot-wsl-2 does not flash missingBot before bots.list returns.
      const reloadA = deferred<{ bots: BotView[]; requests: BotRequest[]; channels: never[] }>()
      const reloadB = deferred<{ bots: BotView[]; requests: BotRequest[]; channels: never[] }>()
      hostAtMock.mockReturnValueOnce(reloadA.promise).mockReturnValueOnce(reloadB.promise)
      const pA = botsMod.useBotsStore.getState().load(HOST_WSL)
      const pB = botsMod.useBotsStore.getState().load(HOST_WSL)

      state = botsMod.useBotsStore.getState()
      expect(HOST_WSL in state.loadingHosts).toBe(true)
      expect(
        resolveRoutineBot({
          hostId: HOST_WSL,
          botId: 'bot-wsl-2',
          byId: state.byId,
          homes: state.homes,
          botsLoaded: HOST_WSL in state.loadedHosts,
          botsLoading: HOST_WSL in state.loadingHosts,
          botsError: HOST_WSL in state.remoteErrors,
        }),
      ).toMatchObject({ status: 'loading', missingBot: false })

      reloadA.resolve({
        bots: [makeBotViewFixture({ id: 'bot-wsl-1', name: 'WSL Helper', handle: 'wsl-helper' })],
        requests: [],
        channels: [],
      })
      await pA
      expect(HOST_WSL in botsMod.useBotsStore.getState().loadingHosts).toBe(true)

      reloadB.resolve({
        bots: [
          makeBotViewFixture({ id: 'bot-wsl-1', name: 'WSL Helper', handle: 'wsl-helper' }),
          makeBotViewFixture({ id: 'bot-wsl-2', name: 'WSL Two', handle: 'wsl-two' }),
        ],
        requests: [],
        channels: [],
      })
      await pB
      state = botsMod.useBotsStore.getState()
      expect(HOST_WSL in state.loadingHosts).toBe(false)
      expect(
        resolveRoutineBot({
          hostId: HOST_WSL,
          botId: 'bot-wsl-2',
          byId: state.byId,
          homes: state.homes,
          botsLoaded: HOST_WSL in state.loadedHosts,
          botsLoading: HOST_WSL in state.loadingHosts,
          botsError: HOST_WSL in state.remoteErrors,
        }),
      ).toMatchObject({
        status: 'resolved',
        missingBot: false,
        bot: expect.objectContaining({ name: 'WSL Two' }),
      })
      expect(
        resolveRoutineBot({
          hostId: HOST_WSL,
          botId: 'bot-deleted',
          byId: state.byId,
          homes: state.homes,
          botsLoaded: HOST_WSL in state.loadedHosts,
          botsLoading: HOST_WSL in state.loadingHosts,
          botsError: HOST_WSL in state.remoteErrors,
        }),
      ).toMatchObject({ status: 'missing', missingBot: true })
    })
  })

  describe('fleet updates remote channel isolation and update feedback (#7384)', () => {
    const NOW = 1_700_000_000_000

    beforeEach(() => {
      // Earlier suites in this file call `vi.doUnmock('@renderer/components/ui/toast')`; re-bind
      // `toast` to `toastMock` before dynamically importing `fleet-updates`.
      vi.doMock('@renderer/components/ui/toast', () => ({
        toast: (...args: unknown[]) => toastMock(...args),
      }))
    })

    function makeRemoteHost(
      id: string,
      name: string,
      version: string,
      extra: { ssh?: { target: string } } = {},
    ) {
      return {
        id,
        name,
        platform: 'linux' as const,
        version,
        addedAt: NOW - 100_000,
        connection: { state: 'online' as const, relay: 'self' as const },
        ...(extra.ssh ? { ssh: extra.ssh } : {}),
      }
    }

    function makeHostInfo(name: string, version: string, updates = true) {
      return {
        name,
        version,
        system: 'Linux 6.8 (x64)',
        userDataPath: '/home/user/.local/share/kettu',
        isPackaged: true,
        sharing: false,
        updates,
        remoteSwitch: false,
        remoteReset: true,
        thumbnails: false,
      }
    }

    function makeUpdateStatus(
      overrides: Partial<import('@shared/updates').UpdateStatus> = {},
    ): import('@shared/updates').UpdateStatus {
      return {
        current: '0.1.85',
        channel: 'stable',
        mode: 'install',
        readOnly: false,
        dismissed: null,
        updatedFrom: null,
        restartWhenIdle: null,
        phase: 'idle',
        state: { kind: 'idle', checkedAt: NOW },
        ...overrides,
      }
    }

    function installKettuBridge(requestMock: ReturnType<typeof vi.fn>) {
      const kettu = (window as unknown as { kettu: Record<string, unknown> }).kettu
      kettu.hosts = {
        request: requestMock,
        updateSsh: vi.fn(),
        reconnect: vi.fn(),
        retry: vi.fn(),
      }
      kettu.updates = {
        check: vi.fn(async () => makeUpdateStatus()),
        download: vi.fn(async () => undefined),
        cancel: vi.fn(async () => undefined),
      }
    }

    it('keeps a stable remote host on 0.1.85 up to date when local host is on beta with 0.1.86-beta available, and gives feedback if updateFleetNode is triggered', async () => {
      const requestMock = vi.fn(async (_hostId: string, method: string) => {
        if (method === 'updates.check') {
          return makeUpdateStatus({
            current: '0.1.85',
            channel: 'stable',
            phase: 'idle',
            state: { kind: 'idle', checkedAt: NOW },
          })
        }
        throw new Error(`unexpected RPC ${method}`)
      })
      installKettuBridge(requestMock)

      const { useHostsStore } = await import('./hosts')
      const { useUpdatesStore } = await import('./updates')
      const { useSettingsStore } = await import('./settings')
      const { computeFleetSummary, updateFleetNode, useFleetUpdatesStore } =
        await import('./fleet-updates')

      useSettingsStore.setState((s) => ({
        ...s,
        loaded: true,
        settings: { ...s.settings, updates: { ...s.settings.updates, channel: 'beta' } },
      }))
      useHostsStore.setState({
        status: {
          self: {
            deviceId: 'local-mac',
            name: 'MacBook',
            platform: 'darwin',
            version: '0.1.85',
          },
          hosts: [makeRemoteHost('remote-stable', 'Ubuntu Stable', '0.1.85')],
        } as never,
        sshUpdates: {},
      })
      useUpdatesStore.setState({
        status: makeUpdateStatus({
          current: '0.1.85',
          channel: 'beta',
          phase: 'available',
          state: { kind: 'available', version: '0.1.86-beta', mode: 'install' },
        }),
      })
      useFleetUpdatesStore.setState({
        hostInfos: { 'remote-stable': makeHostInfo('Ubuntu Stable', '0.1.85', true) },
        remoteStatuses: {
          'remote-stable': makeUpdateStatus({
            current: '0.1.85',
            channel: 'stable',
            phase: 'idle',
            state: { kind: 'idle', checkedAt: NOW },
          }),
        },
      })

      const summary = computeFleetSummary(NOW)
      const localNode = summary.nodes.find((n) => n.isSelf)
      const remoteNode = summary.nodes.find((n) => n.id === 'remote-stable')

      expect(localNode?.phase).toBe('available')
      expect(localNode?.targetVersion).toBe('0.1.86-beta')
      expect(remoteNode?.phase).toBe('uptodate')
      expect(remoteNode?.targetVersion).toBeNull()
      expect(remoteNode?.canTrigger).toBe(false)
      expect(summary.counts.triggerable).toBe(1)

      // Even if updateFleetNode is invoked directly on the stable host, it checks its own channel,
      // does NOT call updates.download, and surfaces a toast explaining no update exists on Stable.
      await updateFleetNode('remote-stable')
      expect(requestMock).toHaveBeenCalledWith('remote-stable', 'updates.check', undefined)
      expect(requestMock).not.toHaveBeenCalledWith('remote-stable', 'updates.download', undefined)
      expect(toastMock).toHaveBeenCalledTimes(1)
    })

    it('shows a beta remote host as updatable to 0.1.86-beta and triggers remote download cleanly', async () => {
      const requestMock = vi.fn(async (_hostId: string, method: string) => {
        if (method === 'updates.download') {
          return makeUpdateStatus({
            current: '0.1.85',
            channel: 'beta',
            phase: 'downloading',
            progress: 12,
            state: { kind: 'downloading', version: '0.1.86-beta', percent: 12, manual: true },
          })
        }
        throw new Error(`unexpected RPC ${method}`)
      })
      installKettuBridge(requestMock)

      const { useHostsStore } = await import('./hosts')
      const { useUpdatesStore } = await import('./updates')
      const { computeFleetSummary, updateFleetNode, useFleetUpdatesStore } =
        await import('./fleet-updates')

      useHostsStore.setState({
        status: {
          self: {
            deviceId: 'local-mac',
            name: 'MacBook',
            platform: 'darwin',
            version: '0.1.85',
          },
          hosts: [makeRemoteHost('remote-beta', 'Ubuntu Beta', '0.1.85')],
        } as never,
        sshUpdates: {},
      })
      useUpdatesStore.setState({
        status: makeUpdateStatus({
          current: '0.1.85',
          channel: 'beta',
          phase: 'available',
          state: { kind: 'available', version: '0.1.86-beta', mode: 'install' },
        }),
      })
      useFleetUpdatesStore.setState({
        hostInfos: { 'remote-beta': makeHostInfo('Ubuntu Beta', '0.1.85', true) },
        remoteStatuses: {
          'remote-beta': makeUpdateStatus({
            current: '0.1.85',
            channel: 'beta',
            phase: 'available',
            state: { kind: 'available', version: '0.1.86-beta', mode: 'install' },
          }),
        },
      })

      const before = computeFleetSummary(NOW).nodes.find((n) => n.id === 'remote-beta')
      expect(before?.phase).toBe('available')
      expect(before?.targetVersion).toBe('0.1.86-beta')
      expect(before?.canTrigger).toBe(true)

      await updateFleetNode('remote-beta')
      expect(requestMock).toHaveBeenCalledWith('remote-beta', 'updates.download', undefined)
      const after = computeFleetSummary(NOW).nodes.find((n) => n.id === 'remote-beta')
      expect(after?.phase).toBe('downloading')
      expect(after?.targetVersion).toBe('0.1.86-beta')
      expect(useFleetUpdatesStore.getState().localErrors['remote-beta']).toBeUndefined()
      expect(toastMock).not.toHaveBeenCalled()
    })

    it('shows 0.1.85 (not 0.1.86-beta) for a stable remote host on 0.1.84 while local is on beta, and downloads cleanly', async () => {
      const requestMock = vi.fn(async (_hostId: string, method: string) => {
        if (method === 'updates.download') {
          return makeUpdateStatus({
            current: '0.1.84',
            channel: 'stable',
            phase: 'accepted',
            state: { kind: 'available', version: '0.1.85', mode: 'install' },
          })
        }
        throw new Error(`unexpected RPC ${method}`)
      })
      installKettuBridge(requestMock)

      const { useHostsStore } = await import('./hosts')
      const { useUpdatesStore } = await import('./updates')
      const { computeFleetSummary, updateFleetNode, useFleetUpdatesStore } =
        await import('./fleet-updates')

      useHostsStore.setState({
        status: {
          self: {
            deviceId: 'local-mac',
            name: 'MacBook',
            platform: 'darwin',
            version: '0.1.85',
          },
          hosts: [makeRemoteHost('remote-stable-84', 'Ubuntu 0.1.84', '0.1.84')],
        } as never,
        sshUpdates: {},
      })
      useUpdatesStore.setState({
        status: makeUpdateStatus({
          current: '0.1.85',
          channel: 'beta',
          phase: 'available',
          state: { kind: 'available', version: '0.1.86-beta', mode: 'install' },
        }),
      })
      useFleetUpdatesStore.setState({
        hostInfos: { 'remote-stable-84': makeHostInfo('Ubuntu 0.1.84', '0.1.84', true) },
        remoteStatuses: {
          'remote-stable-84': makeUpdateStatus({
            current: '0.1.84',
            channel: 'stable',
            phase: 'available',
            state: { kind: 'available', version: '0.1.85', mode: 'install' },
          }),
        },
      })

      const before = computeFleetSummary(NOW).nodes.find((n) => n.id === 'remote-stable-84')
      expect(before?.phase).toBe('available')
      expect(before?.targetVersion).toBe('0.1.85')
      expect(before?.canTrigger).toBe(true)

      await updateFleetNode('remote-stable-84')
      expect(requestMock).toHaveBeenCalledWith('remote-stable-84', 'updates.download', undefined)
      const after = computeFleetSummary(NOW).nodes.find((n) => n.id === 'remote-stable-84')
      expect(after?.phase).toBe('downloading')
      expect(after?.targetVersion).toBe('0.1.85')
    })

    it('surfaces clear feedback when a remote host rejects updates.download or cannot accept a beta SSH fallback', async () => {
      const requestMock = vi.fn(async (hostId: string, method: string) => {
        if (hostId === 'remote-stale' && method === 'updates.download') {
          // Simulates a remote host ignoring updates.download and staying in plain available.
          return makeUpdateStatus({
            current: '0.1.84',
            channel: 'stable',
            phase: 'available',
            state: { kind: 'available', version: '0.1.85', mode: 'install' },
          })
        }
        throw new Error(`unexpected RPC ${hostId}:${method}`)
      })
      installKettuBridge(requestMock)

      const { FLEET_CHANNEL_MISMATCH_ERROR, FLEET_UPDATE_NOT_STARTED_ERROR } =
        await import('@shared/fleet-updates')
      const { useHostsStore } = await import('./hosts')
      const { useUpdatesStore } = await import('./updates')
      const { updateFleetNode, useFleetUpdatesStore } = await import('./fleet-updates')

      useHostsStore.setState({
        status: {
          self: {
            deviceId: 'local-mac',
            name: 'MacBook',
            platform: 'darwin',
            version: '0.1.86-beta',
          },
          hosts: [
            makeRemoteHost('remote-stale', 'Stale Box', '0.1.84'),
            makeRemoteHost('legacy-ssh', 'Legacy SSH', '0.1.84', { ssh: { target: 'dev@box' } }),
          ],
        } as never,
        sshUpdates: {},
      })
      useUpdatesStore.setState({
        status: makeUpdateStatus({
          current: '0.1.86-beta',
          channel: 'beta',
          phase: 'idle',
          state: { kind: 'idle', checkedAt: NOW },
        }),
      })
      useFleetUpdatesStore.setState({
        hostInfos: {
          'remote-stale': makeHostInfo('Stale Box', '0.1.84', true),
          'legacy-ssh': makeHostInfo('Legacy SSH', '0.1.84', false),
        },
        remoteStatuses: {
          'remote-stale': makeUpdateStatus({
            current: '0.1.84',
            channel: 'stable',
            phase: 'available',
            state: { kind: 'available', version: '0.1.85', mode: 'install' },
          }),
        },
      })

      await updateFleetNode('remote-stale')
      expect(useFleetUpdatesStore.getState().localErrors['remote-stale']).toBe(
        FLEET_UPDATE_NOT_STARTED_ERROR,
      )

      await updateFleetNode('legacy-ssh')
      expect(useFleetUpdatesStore.getState().localErrors['legacy-ssh']).toBe(
        FLEET_CHANNEL_MISMATCH_ERROR,
      )
      expect(
        (window as unknown as { kettu: { hosts: { updateSsh: ReturnType<typeof vi.fn> } } }).kettu
          .hosts.updateSsh,
      ).not.toHaveBeenCalled()
    })
  })

  describe('settings language preference and dismissible overlay drag suspension (#7357)', () => {
    it('applies direct transitions between system and explicit zh-CN/en preferences in useSettingsStore', async () => {
      const { DEFAULT_SETTINGS } = await import('@shared/settings')
      const { applySettings, useSettingsStore } = await import('./settings-store')
      const original = useSettingsStore.getState()
      try {
        useSettingsStore.setState({ settings: structuredClone(DEFAULT_SETTINGS), loaded: true })
        for (const locale of ['zh-CN', 'en'] as const) {
          const seen: string[] = []
          const unsub = useSettingsStore.subscribe((state, prev) => {
            if (state.settings.general.language !== prev.settings.general.language) {
              seen.push(state.settings.general.language)
            }
          })
          try {
            const explicit = structuredClone(DEFAULT_SETTINGS)
            explicit.general.language = locale
            applySettings(explicit)
            expect(useSettingsStore.getState().settings.general.language).toBe(locale)

            const system = structuredClone(DEFAULT_SETTINGS)
            system.general.language = 'system'
            applySettings(system)
            expect(useSettingsStore.getState().settings.general.language).toBe('system')

            expect(seen).toEqual([locale, 'system'])
          } finally {
            unsub()
          }
        }
      } finally {
        useSettingsStore.setState(original)
      }
    })

    it('toggles data-overlay-open on documentElement for dismissible popovers', async () => {
      const { OVERLAY_OPEN_ATTR, useOverlayStore } = await import('./overlays')
      const attrs = new Map<string, string>()
      const fakeDoc = {
        documentElement: {
          setAttribute: (name: string, value: string) => attrs.set(name, value),
          removeAttribute: (name: string) => attrs.delete(name),
        },
      }
      const prevDoc = globalThis.document
      Object.defineProperty(globalThis, 'document', {
        value: fakeDoc,
        configurable: true,
        writable: true,
      })
      try {
        useOverlayStore.getState().set('popover-7357', true, { dismissible: true })
        expect(attrs.has(OVERLAY_OPEN_ATTR)).toBe(true)

        useOverlayStore.getState().set('popover-7357', false)
        expect(attrs.has(OVERLAY_OPEN_ATTR)).toBe(false)
      } finally {
        useOverlayStore.getState().set('popover-7357', false)
        Object.defineProperty(globalThis, 'document', {
          value: prevDoc,
          configurable: true,
          writable: true,
        })
      }
    })
  })

  describe('themes store local and remote load deduplication (#7278)', () => {
    const sampleState = (name = 'Aurora'): import('@shared/themes').ThemesState => ({
      installed: [
        {
          id: 'aurora',
          theme: {
            format: 2,
            name,
            dark: { colors: { 'bg-app': '#101218', 'text-primary': '#eef2f6' } },
          },
          ignored: [],
        },
      ],
      chosen: 'kettu',
      failed: null,
    })

    it('skips redundant local themes.get calls while fresh, coalesces concurrent reads, and honors force: true', async () => {
      vi.setSystemTime(10_000)
      const firstRead = deferred<import('@shared/themes').ThemesState>()
      const secondRead = deferred<import('@shared/themes').ThemesState>()
      const forcedRead = deferred<import('@shared/themes').ThemesState>()
      const themesGet = vi
        .fn<(options?: { force?: boolean }) => Promise<import('@shared/themes').ThemesState>>()
        .mockImplementationOnce(() => firstRead.promise)
        .mockImplementationOnce(() => secondRead.promise)
        .mockImplementationOnce(() => forcedRead.promise)

      Object.assign((window as unknown as { kettu: Record<string, unknown> }).kettu, {
        themes: {
          get: themesGet,
          onChanged: vi.fn(() => () => {}),
          readCss: vi.fn(async () => null),
        },
      })

      const themesMod = await import('./themes')
      const scopeMod = await import('./host-scope')

      // Concurrent initial loads (initThemes + Marketplace entry + Installed Themes) coalesce into 1 IPC call.
      const pInit = themesMod.initThemes()
      const pNav1 = scopeMod.loadHostThemes(null)
      const pNav2 = themesMod.loadLocalThemes()
      expect(themesGet).toHaveBeenCalledTimes(1)
      expect(themesGet).toHaveBeenLastCalledWith()

      firstRead.resolve(sampleState('Aurora'))
      await Promise.all([pInit, pNav1, pNav2])
      expect(themesMod.useThemesStore.getState().loaded).toBe(true)
      const loadedStateRef = themesMod.useThemesStore.getState().state

      // Repeated passive navigation reads within LOCAL_THEMES_FRESH_MS trigger zero IPC calls.
      vi.advanceTimersByTime(themesMod.LOCAL_THEMES_FRESH_MS - 1_000)
      await scopeMod.loadHostThemes(null)
      await themesMod.loadLocalThemes()
      await scopeMod.loadHostThemes(null)
      expect(themesGet).toHaveBeenCalledTimes(1)

      // Receiving an identical themes snapshot keeps the same state reference and refreshes syncedAt.
      themesMod.receiveThemes(sampleState('Aurora'))
      expect(themesMod.useThemesStore.getState().state).toBe(loadedStateRef)

      // Once freshness expires, concurrent passive reads coalesce into 1 call, and an explicit
      // force: true arriving mid-flight queues a single follow-up forced refresh without overlapping.
      vi.advanceTimersByTime(themesMod.LOCAL_THEMES_FRESH_MS + 1)
      const pStale1 = scopeMod.loadHostThemes(null)
      const pStale2 = themesMod.loadLocalThemes()
      const pForce1 = scopeMod.loadHostThemes(null, true)
      const pForce2 = themesMod.loadLocalThemes({ force: true })
      expect(themesGet).toHaveBeenCalledTimes(2)
      expect(themesGet).toHaveBeenNthCalledWith(2)

      secondRead.resolve(sampleState('Aurora'))
      await Promise.all([pStale1, pStale2])
      await flushMicrotasks()

      expect(themesGet).toHaveBeenCalledTimes(3)
      expect(themesGet).toHaveBeenNthCalledWith(3, { force: true })

      forcedRead.resolve(sampleState('Aurora Reloaded'))
      await Promise.all([pForce1, pForce2])
      expect(themesMod.useThemesStore.getState().state.installed[0]?.theme.name).toBe(
        'Aurora Reloaded',
      )
    })

    it('deduplicates concurrent remote loadHostThemes and forwards force: true after active reads', async () => {
      hostAtMock.mockImplementation((_hostId: string, method: string) => {
        if (method === 'agents.list') return Promise.resolve([])
        if (method === 'git.tools') {
          return Promise.resolve({
            gh: { state: 'missing' },
            glab: { state: 'missing' },
          })
        }
        return Promise.resolve({})
      })
      const firstRemote = deferred<import('@shared/remote/host-admin').HostThemes>()
      const forcedRemote = deferred<import('@shared/remote/host-admin').HostThemes>()
      let themeGetCalls = 0
      const hostRequest = vi.fn<
        (hostId: string, method: string, params?: unknown) => Promise<unknown>
      >((_hostId, method) => {
        if (method === 'themes.get') {
          themeGetCalls += 1
          return themeGetCalls === 1 ? firstRemote.promise : forcedRemote.promise
        }
        return Promise.resolve({})
      })

      Object.assign((window as unknown as { kettu: Record<string, unknown> }).kettu, {
        hosts: {
          request: hostRequest,
          onEvent: vi.fn(() => () => {}),
          onStatus: vi.fn(() => () => {}),
        },
        themes: {
          get: vi.fn(async () => sampleState()),
          onChanged: vi.fn(() => () => {}),
        },
      })

      const scopeMod = await import('./host-scope')

      const p1 = scopeMod.loadHostThemes('remote-a')
      const p2 = scopeMod.loadHostThemes('remote-a')
      const pForce = scopeMod.loadHostThemes('remote-a', true)

      const getCallsBefore = hostRequest.mock.calls.filter((c) => c[1] === 'themes.get')
      expect(getCallsBefore).toHaveLength(1)
      expect(getCallsBefore[0]?.[2]).toBeUndefined()

      firstRemote.resolve({ installed: sampleState('Remote 1').installed, failed: [] })
      await Promise.all([p1, p2])
      await flushMicrotasks()

      const getCallsAfter = hostRequest.mock.calls.filter((c) => c[1] === 'themes.get')
      expect(getCallsAfter).toHaveLength(2)
      expect(getCallsAfter[1]?.[2]).toEqual({ force: true })

      forcedRemote.resolve({ installed: sampleState('Remote 2').installed, failed: [] })
      await pForce

      // Subsequent passive read is skipped once remote themes are loaded.
      await scopeMod.loadHostThemes('remote-a')
      expect(hostRequest.mock.calls.filter((c) => c[1] === 'themes.get')).toHaveLength(2)
      expect(scopeMod.getInstalledThemesForHost('remote-a')[0]?.theme.name).toBe('Remote 2')
    })
  })

  describe('Settings waiting harness update Now confirmation (#8067)', () => {
    interface HookEffectSlot {
      deps: readonly unknown[] | undefined
      create: () => void | (() => void)
      cleanup?: (() => void) | void
    }

    interface HookSubSlot {
      unsubscribe?: () => void
    }

    interface HookInstance {
      cursor: number
      states: unknown[]
      effects: (HookEffectSlot | undefined)[]
      pendingEffects: number[]
      subs: Map<number, HookSubSlot>
      mounted: boolean
      inRender: boolean
      needsRerender: boolean
      renderFn: () => unknown
      lastResult: unknown
    }

    interface ReactEl {
      type: unknown
      key?: string | null
      props: Record<string, unknown>
    }

    let activeHook: HookInstance | null = null

    function depsChanged(
      prev: readonly unknown[] | undefined,
      next: readonly unknown[] | undefined,
    ): boolean {
      if (!prev || !next || prev.length !== next.length) return true
      for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true
      return false
    }

    function flushHookEffects(inst: HookInstance): void {
      const queue = inst.pendingEffects.splice(0)
      for (const idx of queue) {
        const slot = inst.effects[idx]
        if (!slot) continue
        if (typeof slot.cleanup === 'function') slot.cleanup()
        slot.cleanup = slot.create()
      }
    }

    function runHookRender<T>(inst: HookInstance): T {
      let guard = 0
      do {
        if (++guard > 25) throw new Error('Too many synchronous re-renders in test hook harness')
        inst.needsRerender = false
        inst.cursor = 0
        const prev = activeHook
        activeHook = inst
        inst.inRender = true
        try {
          inst.lastResult = inst.renderFn()
        } finally {
          inst.inRender = false
          activeHook = prev
        }
      } while (inst.needsRerender && inst.mounted)
      flushHookEffects(inst)
      return inst.lastResult as T
    }

    function mountComponent<T>(renderFn: () => T) {
      const inst: HookInstance = {
        cursor: 0,
        states: [],
        effects: [],
        pendingEffects: [],
        subs: new Map(),
        mounted: true,
        inRender: false,
        needsRerender: false,
        renderFn,
        lastResult: undefined,
      }
      runHookRender<T>(inst)
      return {
        get current(): T {
          return inst.lastResult as T
        },
        rerender(nextRender?: () => T): T {
          if (nextRender) inst.renderFn = nextRender
          return runHookRender<T>(inst)
        },
        unmount(): void {
          inst.mounted = false
          for (const sub of inst.subs.values()) sub.unsubscribe?.()
          inst.subs.clear()
          for (const slot of inst.effects) {
            if (typeof slot?.cleanup === 'function') slot.cleanup()
          }
          inst.effects.length = 0
        },
      }
    }

    function isReactEl(node: unknown): node is ReactEl {
      return (
        typeof node === 'object' &&
        node !== null &&
        'type' in node &&
        'props' in node &&
        typeof (node as { props: unknown }).props === 'object' &&
        (node as { props: unknown }).props !== null
      )
    }

    function collectElements(
      node: unknown,
      match: (el: ReactEl) => boolean,
      out: ReactEl[] = [],
    ): ReactEl[] {
      if (Array.isArray(node)) {
        for (const child of node) collectElements(child, match, out)
        return out
      }
      if (!isReactEl(node)) return out
      if (match(node)) out.push(node)
      if ('children' in node.props) collectElements(node.props.children, match, out)
      return out
    }

    function installReactHarnessMocks(): void {
      vi.doMock('react', async () => {
        const actual = await vi.importActual<typeof import('react')>('react')
        const mocked = {
          ...actual,
          useContext: (ctx: { _currentValue?: unknown }) => {
            if (!activeHook) return actual.useContext(ctx as never)
            return ctx._currentValue ?? null
          },
          useState: <T>(initial: T | (() => T)) => {
            const inst = activeHook
            if (!inst) return actual.useState(initial)
            const idx = inst.cursor++
            if (!(idx in inst.states)) {
              inst.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial
            }
            const setState = (next: T | ((prev: T) => T)): void => {
              if (!inst.mounted) return
              const prev = inst.states[idx] as T
              const value = typeof next === 'function' ? (next as (prev: T) => T)(prev) : next
              if (Object.is(prev, value)) return
              inst.states[idx] = value
              if (inst.inRender) {
                inst.needsRerender = true
              } else {
                runHookRender(inst)
              }
            }
            return [inst.states[idx] as T, setState] as const
          },
          useRef: <T>(initial: T) => {
            const inst = activeHook
            if (!inst) return actual.useRef(initial)
            const idx = inst.cursor++
            if (!(idx in inst.states)) inst.states[idx] = { current: initial }
            return inst.states[idx] as { current: T }
          },
          useMemo: <T>(factory: () => T, deps?: readonly unknown[]) => {
            const inst = activeHook
            if (!inst) return actual.useMemo(factory, deps as never)
            const idx = inst.cursor++
            const prev = inst.states[idx] as { value: T; deps?: readonly unknown[] } | undefined
            if (!prev || depsChanged(prev.deps, deps)) {
              const value = factory()
              inst.states[idx] = { value, deps }
              return value
            }
            return prev.value
          },
          useCallback: <T extends (...args: never[]) => unknown>(
            fn: T,
            deps?: readonly unknown[],
          ) => {
            const inst = activeHook
            if (!inst) return actual.useCallback(fn, deps as never)
            const idx = inst.cursor++
            const prev = inst.states[idx] as { value: T; deps?: readonly unknown[] } | undefined
            if (!prev || depsChanged(prev.deps, deps)) {
              inst.states[idx] = { value: fn, deps }
              return fn
            }
            return prev.value
          },
          useEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
            const inst = activeHook
            if (!inst) {
              actual.useEffect(create, deps)
              return
            }
            const idx = inst.cursor++
            const prev = inst.effects[idx]
            if (!prev || depsChanged(prev.deps, deps)) {
              inst.effects[idx] = { deps, create, cleanup: prev?.cleanup }
              inst.pendingEffects.push(idx)
            }
          },
          useLayoutEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
            const inst = activeHook
            if (!inst) {
              actual.useLayoutEffect(create, deps)
              return
            }
            const idx = inst.cursor++
            const prev = inst.effects[idx]
            if (!prev || depsChanged(prev.deps, deps)) {
              inst.effects[idx] = { deps, create, cleanup: prev?.cleanup }
              inst.pendingEffects.push(idx)
            }
          },
          useSyncExternalStore: <T>(
            subscribe: (onStoreChange: () => void) => () => void,
            getSnapshot: () => T,
          ): T => {
            const inst = activeHook
            if (!inst) return actual.useSyncExternalStore(subscribe, getSnapshot)
            const idx = inst.cursor++
            if (!inst.subs.has(idx)) {
              const slot: HookSubSlot = {}
              slot.unsubscribe = subscribe(() => {
                if (inst.mounted && !inst.inRender) runHookRender(inst)
              })
              inst.subs.set(idx, slot)
            }
            return getSnapshot()
          },
        }
        return { ...mocked, default: mocked }
      })

      vi.doMock('zustand', async () => {
        const actual = await vi.importActual<typeof import('zustand')>('zustand')
        const { createStore } =
          await vi.importActual<typeof import('zustand/vanilla')>('zustand/vanilla')
        const makeStore = <T>(initializer: import('zustand/vanilla').StateCreator<T>) => {
          const store = createStore<T>()(initializer)
          const useBound = <U = T>(selector?: (state: T) => U): U => {
            const inst = activeHook
            if (!inst) return (selector ? selector(store.getState()) : store.getState()) as U
            const idx = inst.cursor++
            if (!inst.subs.has(idx)) {
              const slot: HookSubSlot = {}
              slot.unsubscribe = store.subscribe(() => {
                if (inst.mounted && !inst.inRender) runHookRender(inst)
              })
              inst.subs.set(idx, slot)
            }
            return (selector ? selector(store.getState()) : store.getState()) as U
          }
          return Object.assign(useBound, store)
        }
        return {
          ...actual,
          create: <T>(initializer?: import('zustand/vanilla').StateCreator<T>) =>
            initializer ? makeStore(initializer) : makeStore,
        }
      })

      vi.doMock('zustand/react/shallow', () => ({
        useShallow: <T, U>(selector: (state: T) => U) => selector,
      }))

      vi.doMock('react-i18next', async () => {
        const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next')
        return {
          ...actual,
          useTranslation: () => ({
            t: (key: string, opts?: Record<string, unknown>) =>
              opts ? `${key}:${JSON.stringify(opts)}` : key,
            i18n: { language: 'en' },
          }),
        }
      })
    }

    afterEach(() => {
      activeHook = null
      vi.doUnmock('react')
      vi.doUnmock('zustand')
      vi.doUnmock('zustand/react/shallow')
      vi.doUnmock('react-i18next')
    })

    function makeWaitingCodexStatus(): AgentStatus {
      return {
        id: 'codex',
        harnessId: 'codex',
        harnessName: 'Codex',
        name: 'Codex',
        isDefault: true,
        registered: true,
        disabled: false,
        hidden: false,
        uninstalled: false,
        state: 'ready',
        version: '0.30.0',
        package: null,
        release: null,
        cli: {
          command: 'codex',
          installed: {
            path: '/usr/local/bin/codex',
            version: '0.30.0',
            variable: null,
            problem: null,
          },
          method: 'npm',
          update: { version: '0.31.0', command: 'npm install -g @openai/codex@latest' },
          checkable: true,
          newerVersion: '0.31.0',
        },
        update: null,
        updateCheckedAt: 1_700_000_000_000,
        updateSkipped: false,
        task: null,
      } as unknown as AgentStatus
    }

    function makeRunningSession(
      id: string,
      agentId: AgentId,
      projectPath: string,
      status: SessionSummary['status'] = 'running',
    ): SessionSummary {
      return {
        id,
        agentId,
        projectPath,
        scratch: false,
        title: `Session ${id}`,
        status,
        attention: 'none',
        permissionCount: 0,
        createdAt: 100,
        updatedAt: 100,
        parentId: null,
        origin: 'user',
        routine: null,
        description: null,
        missing: false,
        branch: null,
        pr: null,
        cache: null,
        model: null,
        pinnedAt: null,
        archivedAt: null,
        acpSessionId: null,
      }
    }

    it('opens UpdateNowDialog from Settings › Updates and FleetUpdateCard before cancelling running sessions, keeps waiting on cancel, auto-closes when sessions finish, and cancels only matching sessions on confirm', async () => {
      installReactHarnessMocks()
      Object.assign((window as unknown as { kettu: Record<string, unknown> }).kettu, {
        updates: {
          betaStatus: vi.fn(async () => ({ eligible: false, enrolled: false, active: false })),
          onChanged: vi.fn(() => () => {}),
        },
      })

      const { onHost } = await import('@renderer/lib/host-paths')
      const { fleetHarnessKey } = await import('@shared/fleet-harness-updates')
      const agentsMod = await import('./agents')
      const hostsMod = await import('./hosts')
      const sessionsMod = await import('./sessions')
      const updatesMod = await import('./updates')
      const harnessMod = await import('@renderer/features/updates/harness-updates')
      const updatePartsMod = await import('@renderer/features/updates/update-parts')
      const alertDialogMod = await import('@renderer/components/ui/alert-dialog')
      const updatesSectionMod = await import('@renderer/features/settings/updates-section')
      const fleetCardMod = await import('@renderer/features/updates/fleet-update-card')

      const remoteHostId = 'a'.repeat(32)
      const remoteHostName = 'Linux A'
      const localKey = fleetHarnessKey(null, 'codex')
      const remoteKey = fleetHarnessKey(remoteHostId, 'codex')

      const resetFixtures = (targets: readonly ('local' | 'remote')[]) => {
        hostMock.mockReset()
        hostAtMock.mockReset()
        hostMock.mockResolvedValue(undefined)
        hostAtMock.mockImplementation(async (_hostId: string | null, method: string) => {
          if (method === 'sessions.list') return []
          return undefined
        })

        hostsMod.useHostsStore.setState({
          status: {
            self: {
              id: 'self',
              deviceId: 'dev-self',
              name: 'Mac Studio',
              platform: 'darwin',
              version: '0.1.86',
            },
            hosts: [
              {
                id: remoteHostId,
                name: remoteHostName,
                platform: 'linux',
                version: '0.1.86',
                features: [],
                connection: { state: 'online', relay: 'self' },
              },
            ],
          } as never,
        })

        agentsMod.useAgentsStore.getState().setAll([makeWaitingCodexStatus()])
        agentsMod.setHostAgents(remoteHostId, [makeWaitingCodexStatus()])

        sessionsMod.useSessionsStore.setState({
          byId: {
            'local-codex-1': makeRunningSession('local-codex-1', 'codex', '/local-proj'),
            'local-codex-2': makeRunningSession(
              'local-codex-2',
              'codex',
              '/local-proj',
              'awaiting_permission',
            ),
            'remote-codex-1': makeRunningSession(
              'remote-codex-1',
              'codex',
              onHost(remoteHostId, '/remote-proj'),
            ),
            'remote-codex-2': makeRunningSession(
              'remote-codex-2',
              'codex',
              onHost(remoteHostId, '/remote-proj'),
            ),
            'remote-claude-1': makeRunningSession(
              'remote-claude-1',
              'claude-code',
              onHost(remoteHostId, '/remote-proj'),
            ),
          },
        })

        updatesMod.useUpdatesStore.setState({
          fleetHarnessWaiting: [],
          fleetHarnessQueued: [],
          fleetHarnessInstalling: [],
          fleetHarnessBatch: [],
          harnessWaiting: [],
          harnessQueued: [],
          harnessInstalling: null,
          harnessBatch: [],
        })

        harnessMod.updateFleetHarnesses(
          targets.map((kind) => ({
            hostId: kind === 'local' ? null : remoteHostId,
            agentId: 'codex' as AgentId,
          })),
        )
      }

      const verifySurface = async (
        surfaceName: 'UpdatesOverview' | 'FleetUpdateCard',
        renderSurface: () => unknown,
        nowButtonText: string,
        scope: 'local' | 'remote',
      ) => {
        resetFixtures(['local', 'remote'])
        const targetHostId = scope === 'local' ? null : remoteHostId
        const targetHostName = scope === 'local' ? null : remoteHostName
        const targetKey = scope === 'local' ? localKey : remoteKey

        expect(updatesMod.useUpdatesStore.getState().fleetHarnessWaiting).toContain(targetKey)
        expect(hostAtMock).not.toHaveBeenCalled()

        const surface = mountComponent(renderSurface)
        try {
          const findRowNowButton = () => {
            const rows = collectElements(surface.current, (el) => el.key === `harness:${targetKey}`)
            expect(rows, `${surfaceName} missing waiting row for ${scope}`).toHaveLength(1)
            const buttons = collectElements(
              rows[0],
              (el) => el.props.children === nowButtonText && typeof el.props.onClick === 'function',
            )
            expect(buttons, `${surfaceName} missing Now button for ${scope}`).toHaveLength(1)
            return buttons[0]!
          }

          const findUpdateNowDialogs = () =>
            collectElements(surface.current, (el) => el.type === updatePartsMod.UpdateNowDialog)

          // Before clicking "Now", no UpdateNowDialog is open and zero cancel RPCs were issued.
          expect(findUpdateNowDialogs()).toHaveLength(0)

          // 1. Clicking "Now" must open UpdateNowDialog and MUST NOT call sessions.cancel.
          ;(findRowNowButton().props.onClick as () => void)()
          expect(hostAtMock).not.toHaveBeenCalled()
          expect(hostMock).not.toHaveBeenCalled()
          expect(updatesMod.useUpdatesStore.getState().fleetHarnessWaiting).toContain(targetKey)

          const openedDialogs = findUpdateNowDialogs()
          expect(openedDialogs).toHaveLength(1)
          const dialogProps = openedDialogs[0]!.props as {
            agentId: AgentId
            name: string
            hostId: string | null
            hostName: string | null
            open: boolean
            onOpenChange: (open: boolean) => void
          }
          expect(dialogProps).toMatchObject({
            agentId: 'codex',
            name: 'Codex',
            hostId: targetHostId,
            hostName: targetHostName,
            open: true,
          })

          // Render the real UpdateNowDialog to verify computer/agent/session-count copy and actions.
          const dialog = mountComponent(() => updatePartsMod.UpdateNowDialog(dialogProps))
          try {
            const roots = collectElements(
              dialog.current,
              (el) => el.type === alertDialogMod.AlertDialog,
            )
            expect(roots).toHaveLength(1)
            expect(roots[0]!.props.open).toBe(true)

            const titles = collectElements(
              dialog.current,
              (el) => el.type === alertDialogMod.AlertDialogTitle,
            )
            expect(titles).toHaveLength(1)
            const descriptions = collectElements(
              dialog.current,
              (el) => el.type === alertDialogMod.AlertDialogDescription,
            )
            expect(descriptions).toHaveLength(1)
            if (scope === 'remote') {
              expect(titles[0]!.props.children).toBe(
                `harness.nowTitleHost:${JSON.stringify({ name: 'Codex', count: 2, host: remoteHostName })}`,
              )
              expect(descriptions[0]!.props.children).toBe(
                `harness.nowBodyHost:${JSON.stringify({ name: 'Codex', host: remoteHostName })}`,
              )
            } else {
              expect(titles[0]!.props.children).toBe(
                `harness.nowTitle:${JSON.stringify({ name: 'Codex', count: 2 })}`,
              )
              expect(descriptions[0]!.props.children).toBe(
                `harness.nowBody:${JSON.stringify({ name: 'Codex' })}`,
              )
            }

            // 2. Cancelling closes the dialog, sends zero sessions.cancel, and keeps waiting.
            ;(roots[0]!.props.onOpenChange as (open: boolean) => void)(false)
            expect(findUpdateNowDialogs()[0]!.props.open).toBe(false)
            expect(hostAtMock).not.toHaveBeenCalled()
            expect(hostMock).not.toHaveBeenCalled()
            expect(updatesMod.useUpdatesStore.getState().fleetHarnessWaiting).toContain(targetKey)
          } finally {
            dialog.unmount()
          }

          // 3. Reopening and clicking Confirm cancels ONLY the 2 running Codex sessions on that
          // host and forces the immediate update.
          ;(findRowNowButton().props.onClick as () => void)()
          const reopenedProps = findUpdateNowDialogs()[0]!.props as Parameters<
            typeof updatePartsMod.UpdateNowDialog
          >[0]
          expect(reopenedProps.open).toBe(true)

          const confirmDialog = mountComponent(() => updatePartsMod.UpdateNowDialog(reopenedProps))
          try {
            const actions = collectElements(
              confirmDialog.current,
              (el) => el.type === alertDialogMod.AlertDialogAction,
            )
            expect(actions).toHaveLength(1)
            ;(actions[0]!.props.onClick as () => void)()
          } finally {
            confirmDialog.unmount()
          }

          expect(findUpdateNowDialogs()[0]!.props.open).toBe(false)
          await flushMicrotasks()
          await flushMicrotasks()

          const cancelCalls = hostAtMock.mock.calls.filter((call) => call[1] === 'sessions.cancel')
          const expectedIds =
            scope === 'local'
              ? ['local-codex-1', 'local-codex-2']
              : ['remote-codex-1', 'remote-codex-2']
          expect(cancelCalls).toEqual(
            expectedIds.map((sessionId) => [targetHostId, 'sessions.cancel', { sessionId }]),
          )
          if (scope === 'local') {
            expect(hostMock).toHaveBeenCalledWith('agents.updateCli', { agentId: 'codex' })
          } else {
            expect(hostAtMock).toHaveBeenCalledWith(remoteHostId, 'agents.updateCli', {
              agentId: 'codex',
            })
          }
          expect(updatesMod.useUpdatesStore.getState().fleetHarnessWaiting).not.toContain(targetKey)
        } finally {
          surface.unmount()
        }
      }

      await verifySurface(
        'UpdatesOverview',
        () => updatesSectionMod.UpdatesOverview(),
        'updates:harness.now',
        'local',
      )
      await verifySurface(
        'UpdatesOverview',
        () => updatesSectionMod.UpdatesOverview(),
        'updates:harness.now',
        'remote',
      )
      await verifySurface(
        'FleetUpdateCard',
        () => fleetCardMod.FleetUpdateCard(),
        'harness.now',
        'local',
      )
      await verifySurface(
        'FleetUpdateCard',
        () => fleetCardMod.FleetUpdateCard(),
        'harness.now',
        'remote',
      )

      // 4. Stale open dialog auto-closes cleanly if sessions finish on their own while reading.
      resetFixtures(['remote'])
      const overview = mountComponent(() => updatesSectionMod.UpdatesOverview())
      try {
        const row = collectElements(overview.current, (el) => el.key === `harness:${remoteKey}`)[0]!
        const nowBtn = collectElements(
          row,
          (el) =>
            el.props.children === 'updates:harness.now' && typeof el.props.onClick === 'function',
        )[0]!
        ;(nowBtn.props.onClick as () => void)()
        expect(
          collectElements(overview.current, (el) => el.type === updatePartsMod.UpdateNowDialog)[0]!
            .props.open,
        ).toBe(true)

        // One session finishes while open: count updates reactively from 2 -> 1 while staying open.
        const dialogPropsOpen = collectElements(
          overview.current,
          (el) => el.type === updatePartsMod.UpdateNowDialog,
        )[0]!.props as Parameters<typeof updatePartsMod.UpdateNowDialog>[0]
        const liveDialog = mountComponent(() => updatePartsMod.UpdateNowDialog(dialogPropsOpen))
        try {
          sessionsMod.useSessionsStore.setState((state) => ({
            byId: {
              ...state.byId,
              'remote-codex-1': { ...state.byId['remote-codex-1']!, status: 'ready' },
            },
          }))
          overview.rerender()
          expect(
            collectElements(
              overview.current,
              (el) => el.type === updatePartsMod.UpdateNowDialog,
            )[0]!.props.open,
          ).toBe(true)
          const updatedTitle = collectElements(
            liveDialog.current,
            (el) => el.type === alertDialogMod.AlertDialogTitle,
          )[0]!
          expect(updatedTitle.props.children).toBe(
            `harness.nowTitleHost:${JSON.stringify({ name: 'Codex', count: 1, host: remoteHostName })}`,
          )
        } finally {
          liveDialog.unmount()
        }

        // Remaining running Codex session on host-a finishes naturally -> item leaves `waiting`.
        sessionsMod.useSessionsStore.setState((state) => ({
          byId: {
            ...state.byId,
            'remote-codex-2': { ...state.byId['remote-codex-2']!, status: 'ready' },
          },
        }))
        overview.rerender()
        expect(
          collectElements(overview.current, (el) => el.type === updatePartsMod.UpdateNowDialog)[0]!
            .props.open,
        ).toBe(false)
        await flushMicrotasks()
        await flushMicrotasks()
        expect(hostAtMock.mock.calls.filter((call) => call[1] === 'sessions.cancel')).toHaveLength(
          0,
        )
      } finally {
        overview.unmount()
      }
    })
  })

  describe('TaskPage workbench layout and step draft persistence (#7076)', () => {
    interface HookEffectSlot {
      deps: readonly unknown[] | undefined
      create: () => void | (() => void)
      cleanup?: (() => void) | void
    }

    interface HookSubSlot {
      unsubscribe?: () => void
    }

    interface HookInstance {
      cursor: number
      states: unknown[]
      effects: (HookEffectSlot | undefined)[]
      pendingEffects: number[]
      subs: Map<number, HookSubSlot>
      mounted: boolean
      inRender: boolean
      needsRerender: boolean
      renderFn: () => unknown
      lastResult: unknown
    }

    interface ReactEl {
      type: unknown
      key?: string | null
      props: Record<string, unknown>
    }

    interface PathStep {
      type: unknown
      key: string | null
      index: number
      id: unknown
    }

    let activeHook: HookInstance | null = null

    function depsChanged(
      prev: readonly unknown[] | undefined,
      next: readonly unknown[] | undefined,
    ): boolean {
      if (!prev || !next || prev.length !== next.length) return true
      for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true
      return false
    }

    function flushHookEffects(inst: HookInstance): void {
      const queue = inst.pendingEffects.splice(0)
      for (const idx of queue) {
        const slot = inst.effects[idx]
        if (!slot) continue
        if (typeof slot.cleanup === 'function') slot.cleanup()
        slot.cleanup = slot.create()
      }
    }

    function runHookRender<T>(inst: HookInstance): T {
      let guard = 0
      do {
        if (++guard > 25) throw new Error('Too many synchronous re-renders in test hook harness')
        inst.needsRerender = false
        inst.cursor = 0
        const prev = activeHook
        activeHook = inst
        inst.inRender = true
        try {
          inst.lastResult = inst.renderFn()
        } finally {
          inst.inRender = false
          activeHook = prev
        }
      } while (inst.needsRerender && inst.mounted)
      flushHookEffects(inst)
      return inst.lastResult as T
    }

    function mountComponent<T>(renderFn: () => T) {
      const inst: HookInstance = {
        cursor: 0,
        states: [],
        effects: [],
        pendingEffects: [],
        subs: new Map(),
        mounted: true,
        inRender: false,
        needsRerender: false,
        renderFn,
        lastResult: undefined,
      }
      runHookRender<T>(inst)
      return {
        get current(): T {
          return inst.lastResult as T
        },
        rerender(nextRender?: () => T): T {
          if (nextRender) inst.renderFn = nextRender
          return runHookRender<T>(inst)
        },
        unmount(): void {
          inst.mounted = false
          for (const sub of inst.subs.values()) sub.unsubscribe?.()
          inst.subs.clear()
          for (const slot of inst.effects) {
            if (typeof slot?.cleanup === 'function') slot.cleanup()
          }
          inst.effects.length = 0
        },
      }
    }

    function isReactEl(node: unknown): node is ReactEl {
      return (
        typeof node === 'object' &&
        node !== null &&
        'type' in node &&
        'props' in node &&
        typeof (node as { props: unknown }).props === 'object' &&
        (node as { props: unknown }).props !== null
      )
    }

    function collectElements(
      node: unknown,
      match: (el: ReactEl) => boolean,
      out: ReactEl[] = [],
    ): ReactEl[] {
      if (Array.isArray(node)) {
        for (const child of node) collectElements(child, match, out)
        return out
      }
      if (!isReactEl(node)) return out
      if (match(node)) out.push(node)
      if ('children' in node.props) collectElements(node.props.children, match, out)
      return out
    }

    /**
     * Returns the React reconciliation path from root to the first element matching `match`.
     * If every ancestor keeps identical `(type, key, index)` across renders, React preserves the
     * mounted fiber and DOM node instead of unmounting and remounting it.
     */
    function findElementPath(
      node: unknown,
      match: (el: ReactEl) => boolean,
      index = 0,
      prefix: PathStep[] = [],
    ): { el: ReactEl; path: PathStep[] } | null {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          const hit = findElementPath(node[i], match, i, prefix)
          if (hit) return hit
        }
        return null
      }
      if (!isReactEl(node)) return null
      const step: PathStep = {
        type: node.type,
        key: node.key ?? null,
        index,
        id: node.props.id ?? null,
      }
      const nextPrefix = [...prefix, step]
      if (match(node)) return { el: node, path: nextPrefix }
      if ('children' in node.props) {
        return findElementPath(node.props.children, match, 0, nextPrefix)
      }
      return null
    }

    function makeTaskView(
      taskId: string,
      overrides?: {
        step1RunningSessionId?: string | null
        step2RunningSessionId?: string | null
      },
    ): TaskView {
      const runningSessionId = overrides?.step1RunningSessionId ?? null
      const step2RunningSessionId = overrides?.step2RunningSessionId ?? null
      return {
        id: taskId,
        projectPath: '/project',
        title: `Task ${taskId}`,
        workflowId: 'wf-1',
        workflowName: 'Ship Fix',
        status: 'running',
        end: null,
        steps: [
          {
            id: 'step-1',
            name: 'Plan',
            state: runningSessionId ? 'running' : 'done',
            rounds: 1,
            agentId: 'claude-code',
            sessionId: runningSessionId,
            startedAt: 110,
            endedAt: runningSessionId ? null : 150,
          },
          {
            id: 'step-2',
            name: 'Implement',
            state: step2RunningSessionId ? 'running' : 'done',
            rounds: 1,
            agentId: 'claude-code',
            sessionId: step2RunningSessionId,
            startedAt: 170,
            endedAt: step2RunningSessionId ? null : 190,
          },
        ],
        at: 1,
        needsYou: false,
        error: false,
        running: Boolean(runningSessionId || step2RunningSessionId),
        branch: 'feat/task-branch',
        worktreePath: null,
        agents: ['claude-code'],
        pinnedAt: null,
        archivedAt: null,
        unread: false,
        createdAt: 100,
        updatedAt: 200,
        text: 'Investigate and fix issue',
        workflow: {
          format: 2,
          name: 'Ship Fix',
          description: 'Test workflow',
          locales: {},
          sendBackLimit: 2,
          steps: [
            {
              id: 'step-1',
              name: 'Plan',
              prompt: 'Plan the fix',
              by: 'agent',
              handIn: 'note',
              outcomes: [],
              youReview: false,
              hint: null,
              reviewOf: [],
              tools: { mcp: [], skills: [] },
            },
            {
              id: 'step-2',
              name: 'Implement',
              prompt: 'Implement the fix',
              by: 'agent',
              handIn: 'note',
              outcomes: [],
              youReview: false,
              hint: null,
              reviewOf: [],
              tools: { mcp: [], skills: [] },
            },
          ],
        },
        workflowHash: 'hash-1',
        pins: {},
        notes: [],
        rounds: [
          {
            id: 'round-1',
            stepId: 'step-1',
            n: 1,
            state: runningSessionId ? 'working' : 'done',
            by: null,
            pickedBy: { kind: 'first' },
            reason: null,
            sessionId: runningSessionId,
            branch: null,
            queuedAt: 100,
            startedAt: 110,
            endedAt: runningSessionId ? null : 150,
            outcome: null,
            note: null,
            document: null,
            sentBack: null,
            stuck: null,
            asking: false,
            merge: null,
          },
          {
            id: 'round-2',
            stepId: 'step-2',
            n: 1,
            state: step2RunningSessionId ? 'working' : 'done',
            by: null,
            pickedBy: { kind: 'first' },
            reason: null,
            sessionId: step2RunningSessionId,
            branch: null,
            queuedAt: 160,
            startedAt: 170,
            endedAt: step2RunningSessionId ? null : 190,
            outcome: null,
            note: null,
            document: null,
            sentBack: null,
            stuck: null,
            asking: false,
            merge: null,
          },
        ],
        waiting: [],
        arrows: [],
        needs: [],
        from: null,
      }
    }

    function installTaskPageHarnessMocks(getNarrow: () => boolean): {
      defaultLayoutCalls: Array<{
        id: string
        panelIds?: string[]
        onlySaveAfterUserInteractions?: boolean
      }>
      FlowchartStub: (props: Record<string, unknown>) => null
      TaskInspectorStub: (props: Record<string, unknown>) => null
      ResizablePanelGroupStub: (props: Record<string, unknown>) => unknown
      ResizablePanelStub: (props: Record<string, unknown>) => unknown
      ResizableHandleStub: (props: Record<string, unknown>) => null
      readStepAttachmentsMock: ReturnType<typeof vi.fn>
    } {
      const defaultLayoutCalls: Array<{
        id: string
        panelIds?: string[]
        onlySaveAfterUserInteractions?: boolean
      }> = []
      const FlowchartStub = () => null
      const TaskInspectorStub = () => null
      const ResizablePanelGroupStub = (props: Record<string, unknown>) => props.children ?? null
      const ResizablePanelStub = (props: Record<string, unknown>) => props.children ?? null
      const ResizableHandleStub = () => null
      const readStepAttachmentsMock = vi.fn(async () => ({ drafts: [], errors: [] }))

      const mockEffect = (create: () => void | (() => void), deps?: readonly unknown[]) => {
        const inst = activeHook
        if (!inst) return
        const idx = inst.cursor++
        const prev = inst.effects[idx]
        if (!prev || depsChanged(prev.deps, deps)) {
          inst.effects[idx] = { deps, create, cleanup: prev?.cleanup }
          inst.pendingEffects.push(idx)
        }
      }

      vi.doMock('react', async () => {
        const actual = await vi.importActual<typeof import('react')>('react')
        const mocked = {
          ...actual,
          useContext: (ctx: { _currentValue?: unknown }) => {
            if (!activeHook) return actual.useContext(ctx as never)
            return ctx._currentValue ?? null
          },
          useState: <T>(initial: T | (() => T)) => {
            const inst = activeHook
            if (!inst) return actual.useState(initial)
            const idx = inst.cursor++
            if (!(idx in inst.states)) {
              inst.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial
            }
            const setState = (next: T | ((prev: T) => T)): void => {
              if (!inst.mounted) return
              const prev = inst.states[idx] as T
              const value = typeof next === 'function' ? (next as (prev: T) => T)(prev) : next
              if (Object.is(prev, value)) return
              inst.states[idx] = value
              if (inst.inRender) {
                inst.needsRerender = true
              } else {
                runHookRender(inst)
              }
            }
            return [inst.states[idx] as T, setState] as const
          },
          useRef: <T>(initial: T) => {
            const inst = activeHook
            if (!inst) return actual.useRef(initial)
            const idx = inst.cursor++
            if (!(idx in inst.states)) inst.states[idx] = { current: initial }
            return inst.states[idx] as { current: T }
          },
          useMemo: <T>(factory: () => T, deps?: readonly unknown[]) => {
            const inst = activeHook
            if (!inst) return actual.useMemo(factory, deps as never)
            const idx = inst.cursor++
            const prev = inst.states[idx] as { value: T; deps?: readonly unknown[] } | undefined
            if (!prev || depsChanged(prev.deps, deps)) {
              const value = factory()
              inst.states[idx] = { value, deps }
              return value
            }
            return prev.value
          },
          useCallback: <T extends (...args: never[]) => unknown>(
            fn: T,
            deps?: readonly unknown[],
          ) => {
            const inst = activeHook
            if (!inst) return actual.useCallback(fn, deps as never)
            const idx = inst.cursor++
            const prev = inst.states[idx] as { value: T; deps?: readonly unknown[] } | undefined
            if (!prev || depsChanged(prev.deps, deps)) {
              inst.states[idx] = { value: fn, deps }
              return fn
            }
            return prev.value
          },
          useEffect: mockEffect,
          useLayoutEffect: mockEffect,
          useSyncExternalStore: <T>(
            subscribe: (onStoreChange: () => void) => () => void,
            getSnapshot: () => T,
          ): T => {
            const inst = activeHook
            if (!inst) return actual.useSyncExternalStore(subscribe, getSnapshot)
            const idx = inst.cursor++
            if (!inst.subs.has(idx)) {
              const slot: HookSubSlot = {}
              slot.unsubscribe = subscribe(() => {
                if (inst.mounted && !inst.inRender) runHookRender(inst)
              })
              inst.subs.set(idx, slot)
            }
            return getSnapshot()
          },
        }
        return { ...mocked, default: mocked }
      })

      vi.doMock('zustand', async () => {
        const actual = await vi.importActual<typeof import('zustand')>('zustand')
        const { createStore } =
          await vi.importActual<typeof import('zustand/vanilla')>('zustand/vanilla')
        const makeStore = <T>(initializer: import('zustand/vanilla').StateCreator<T>) => {
          const store = createStore<T>()(initializer)
          const useBound = <U = T>(selector?: (state: T) => U): U => {
            const inst = activeHook
            if (!inst) return (selector ? selector(store.getState()) : store.getState()) as U
            const idx = inst.cursor++
            if (!inst.subs.has(idx)) {
              const slot: HookSubSlot = {}
              slot.unsubscribe = store.subscribe(() => {
                if (inst.mounted && !inst.inRender) runHookRender(inst)
              })
              inst.subs.set(idx, slot)
            }
            return (selector ? selector(store.getState()) : store.getState()) as U
          }
          return Object.assign(useBound, store)
        }
        return {
          ...actual,
          create: <T>(initializer?: import('zustand/vanilla').StateCreator<T>) =>
            initializer ? makeStore(initializer) : makeStore,
        }
      })

      vi.doMock('zustand/react/shallow', () => ({
        useShallow: <T, U>(selector: (state: T) => U) => selector,
      }))

      vi.doMock('react-i18next', async () => {
        const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next')
        return {
          ...actual,
          useTranslation: () => ({
            t: (key: string, opts?: Record<string, unknown>) =>
              opts ? `${key}:${JSON.stringify(opts)}` : key,
            i18n: { language: 'en' },
          }),
        }
      })

      vi.doMock('react-resizable-panels', () => ({
        useDefaultLayout: (opts: {
          id: string
          panelIds?: string[]
          onlySaveAfterUserInteractions?: boolean
        }) => {
          defaultLayoutCalls.push({
            id: opts.id,
            panelIds: opts.panelIds,
            onlySaveAfterUserInteractions: opts.onlySaveAfterUserInteractions,
          })
          return {
            defaultLayout: undefined,
            onLayoutChanged: vi.fn(),
          }
        },
      }))

      vi.doMock('@renderer/components/ui/resizable', () => ({
        ResizablePanelGroup: ResizablePanelGroupStub,
        ResizablePanel: ResizablePanelStub,
        ResizableHandle: ResizableHandleStub,
      }))

      vi.doMock('@renderer/features/shell/narrow', () => ({
        useNarrowWindow: () => getNarrow(),
      }))

      vi.doMock('@renderer/features/tasks/flowchart', () => ({
        Flowchart: FlowchartStub,
      }))

      vi.doMock('@renderer/features/tasks/task-inspector', () => ({
        TaskInspector: TaskInspectorStub,
      }))

      vi.doMock('@renderer/features/tasks/timeline', () => ({
        StartedFrom: () => null,
        Timeline: () => null,
      }))

      vi.doMock('@renderer/features/tasks/step-attachments', () => ({
        ensureStepAttachmentsUploaded: vi.fn(async (drafts: unknown[]) => ({
          ok: true,
          attachments: (drafts as Array<{ attachment: unknown }>).map((d) => d.attachment),
          drafts,
        })),
        readStepAttachments: readStepAttachmentsMock,
        removeStepAttachment: vi.fn(async () => {}),
      }))

      return {
        defaultLayoutCalls,
        FlowchartStub,
        TaskInspectorStub,
        ResizablePanelGroupStub,
        ResizablePanelStub,
        ResizableHandleStub,
        readStepAttachmentsMock,
      }
    }

    afterEach(() => {
      activeHook = null
      vi.doUnmock('react')
      vi.doUnmock('zustand')
      vi.doUnmock('zustand/react/shallow')
      vi.doUnmock('react-i18next')
      vi.doUnmock('react-resizable-panels')
      vi.doUnmock('@renderer/components/ui/resizable')
      vi.doUnmock('@renderer/features/shell/narrow')
      vi.doUnmock('@renderer/features/tasks/flowchart')
      vi.doUnmock('@renderer/features/tasks/task-inspector')
      vi.doUnmock('@renderer/features/tasks/timeline')
      vi.doUnmock('@renderer/features/tasks/step-attachments')
    })

    it('keeps StepActionComposer mounted in one stable tree slot and preserves unsent drafts across wide/narrow details toggles, step switches, and submit', async () => {
      vi.resetModules()
      let narrow = false
      const stubs = installTaskPageHarnessMocks(() => narrow)

      const tasksStoreMod = await import('./tasks')
      const taskPageMod = await import('@renderer/features/tasks/task-page')
      const TaskPage = taskPageMod.default

      // Start with inspector closed in persisted storage so we test closed -> open -> closed -> open.
      localStorage.setItem('kettu:task-inspector-open', '0')

      const task1View = makeTaskView('task-1')
      const task2View = makeTaskView('task-2')
      tasksStoreMod.useTasksStore.getState().receive(task1View, null)
      tasksStoreMod.useTasksStore.getState().receive(task2View, null)
      tasksStoreMod.useTasksStore.setState({ loaded: true })

      hostAtMock.mockImplementation((_hostId: string | null, method: string) => {
        if (method === 'tasks.get') return Promise.resolve(task1View)
        if (method === 'tasks.retriggerStep') return Promise.resolve(task1View)
        return Promise.resolve(undefined)
      })
      hostMock.mockImplementation(() => Promise.resolve(undefined))

      const isStepComposer = (el: ReactEl) =>
        typeof el.type === 'function' && el.type.name === 'StepActionComposer'
      const isTaskBar = (el: ReactEl) => typeof el.type === 'function' && el.type.name === 'TaskBar'

      const page = mountComponent(() => TaskPage({ taskId: 'task-1', flow: true }))
      const initialFound = findElementPath(page.current, isStepComposer)
      expect(initialFound).not.toBeNull()
      const baselinePath = initialFound!.path

      // Mount the StepActionComposer rendered by TaskPage and assert its tree path never changes.
      let composerProps = initialFound!.el.props as Record<string, unknown>
      const ComposerFn = initialFound!.el.type as (props: Record<string, unknown>) => ReactEl
      const composer = mountComponent(() => ComposerFn(composerProps))

      const syncComposerAndAssertStablePath = () => {
        const hit = findElementPath(page.current, isStepComposer)
        expect(hit).not.toBeNull()
        // Same ancestor types, keys, and child indices mean React never unmounts/remounts leftSheet.
        expect(hit!.path).toEqual(baselinePath)
        composerProps = hit!.el.props as Record<string, unknown>
        composer.rerender()
      }

      const readTextarea = () => {
        const chatComposer = collectElements(
          composer.current,
          (el) => 'field' in el.props && isReactEl(el.props.field),
        )[0]!
        return chatComposer.props.field as ReactEl
      }

      const readSendButton = () => {
        const chatComposer = collectElements(
          composer.current,
          (el) => 'send' in el.props && isReactEl(el.props.send),
        )[0]!
        return chatComposer.props.send as ReactEl
      }

      const typeDraft = (value: string) => {
        const textarea = readTextarea()
        ;(textarea.props.onChange as (event: { target: { value: string } }) => void)({
          target: { value },
        })
        composer.rerender()
      }

      const toggleInspector = () => {
        const bar = collectElements(page.current, isTaskBar)[0]!
        ;(bar.props.onToggleInspector as () => void)()
        syncComposerAndAssertStablePath()
      }

      try {
        // 1. Wide layout: closed -> type draft -> open -> edit -> close -> open.
        expect(
          collectElements(page.current, (el) => el.type === stubs.TaskInspectorStub),
        ).toHaveLength(0)
        typeDraft('wide draft before open')
        expect(readTextarea().props.value).toBe('wide draft before open')

        toggleInspector()
        expect(
          collectElements(page.current, (el) => el.type === stubs.TaskInspectorStub),
        ).toHaveLength(1)
        expect(
          collectElements(
            page.current,
            (el) => el.type === stubs.ResizablePanelStub && el.props.id === 'task-inspector',
          ),
        ).toHaveLength(1)
        expect(readTextarea().props.value).toBe('wide draft before open')

        typeDraft('wide draft edited while open')
        toggleInspector()
        expect(
          collectElements(page.current, (el) => el.type === stubs.TaskInspectorStub),
        ).toHaveLength(0)
        expect(readTextarea().props.value).toBe('wide draft edited while open')

        toggleInspector()
        expect(
          collectElements(page.current, (el) => el.type === stubs.TaskInspectorStub),
        ).toHaveLength(1)
        expect(readTextarea().props.value).toBe('wide draft edited while open')

        // 2. Breakpoint transition wide -> narrow while open, then narrow overlay close -> open -> close.
        narrow = true
        page.rerender()
        syncComposerAndAssertStablePath()
        expect(
          collectElements(
            page.current,
            (el) => el.type === stubs.ResizablePanelStub && el.props.id === 'task-inspector',
          ),
        ).toHaveLength(0)
        expect(
          collectElements(page.current, (el) => el.type === stubs.TaskInspectorStub),
        ).toHaveLength(1)
        expect(readTextarea().props.value).toBe('wide draft edited while open')

        // Close narrow overlay via TaskInspector's onClose.
        const inspectorEl = collectElements(
          page.current,
          (el) => el.type === stubs.TaskInspectorStub,
        )[0]!
        ;(inspectorEl.props.onClose as () => void)()
        syncComposerAndAssertStablePath()
        expect(
          collectElements(page.current, (el) => el.type === stubs.TaskInspectorStub),
        ).toHaveLength(0)
        expect(readTextarea().props.value).toBe('wide draft edited while open')

        // Re-open narrow overlay, edit, close again, and return to wide layout.
        toggleInspector()
        expect(
          collectElements(page.current, (el) => el.type === stubs.TaskInspectorStub),
        ).toHaveLength(1)
        expect(readTextarea().props.value).toBe('wide draft edited while open')

        toggleInspector()
        expect(readTextarea().props.value).toBe('wide draft edited while open')

        narrow = false
        page.rerender()
        syncComposerAndAssertStablePath()
        expect(readTextarea().props.value).toBe('wide draft edited while open')

        // 3. Switching steps isolates drafts per (taskId, stepId) without cross-step bleed.
        const selectStep = (stepId: string) => {
          const chart = collectElements(page.current, (el) => el.type === stubs.FlowchartStub)[0]!
          ;(chart.props.onSelectStep as (id: string) => void)(stepId)
          syncComposerAndAssertStablePath()
        }

        // Default step was step-2 (latest done step in defaultStepOf); switch to step-1.
        selectStep('step-1')
        expect(readTextarea().props.value).toBe('')
        typeDraft('draft owned by step-1')
        expect(readTextarea().props.value).toBe('draft owned by step-1')

        // Toggle details closed -> open while on step-1: step-1 draft stays intact.
        toggleInspector()
        toggleInspector()
        expect(readTextarea().props.value).toBe('draft owned by step-1')

        // Switch back to step-2: its draft is restored untouched.
        selectStep('step-2')
        expect(readTextarea().props.value).toBe('wide draft edited while open')

        // 4. Submitting step-2 via retriggerStep clears ONLY step-2 and keeps step-1 intact.
        const sendBtn = readSendButton()
        expect(sendBtn.props.disabled).toBe(false)
        await (sendBtn.props.onClick as () => Promise<void>)()
        await flushMicrotasks()
        composer.rerender()

        expect(hostAtMock).toHaveBeenCalledWith(null, 'tasks.retriggerStep', {
          taskId: 'task-1',
          stepId: 'step-2',
          text: 'wide draft edited while open',
        })
        expect(readTextarea().props.value).toBe('')

        // Step-1 draft was NOT touched by step-2's submit.
        selectStep('step-1')
        expect(readTextarea().props.value).toBe('draft owned by step-1')

        // 5. Failed submission keeps draft intact and scopes the error to step-1 only.
        hostAtMock.mockImplementationOnce(() => Promise.reject(new Error('host unavailable')))
        await (readSendButton().props.onClick as () => Promise<void>)()
        await flushMicrotasks()
        composer.rerender()

        expect(readTextarea().props.value).toBe('draft owned by step-1')
        expect(
          collectElements(composer.current, (el) => el.props.role === 'alert')[0]?.props.children,
        ).toBe('host unavailable')

        // Switching to step-2 shows no error from step-1.
        selectStep('step-2')
        expect(collectElements(composer.current, (el) => el.props.role === 'alert')).toHaveLength(0)

        // 6. Running local step sends via sessions.queue and clears text cleanly.
        const runningView = makeTaskView('task-1', { step1RunningSessionId: 'sess-live-1' })
        tasksStoreMod.useTasksStore.getState().receive(runningView, null)
        selectStep('step-1')
        await (readSendButton().props.onClick as () => Promise<void>)()
        await flushMicrotasks()
        composer.rerender()

        expect(hostMock).toHaveBeenCalledWith('sessions.queue', {
          sessionId: 'sess-live-1',
          content: [{ type: 'text', text: 'draft owned by step-1' }],
          language: 'en',
        })
        expect(readTextarea().props.value).toBe('')

        // 7. Removing task-1 prunes its drafts without affecting task-2.
        tasksStoreMod.useTasksStore.getState().setStepDraftText('task-1', 'step-1', 'stale')
        tasksStoreMod.useTasksStore.getState().setStepDraftText('task-2', 'step-1', 'keep task-2')
        tasksStoreMod.useTasksStore.getState().removed('task-1')
        expect(Object.keys(tasksStoreMod.useTasksStore.getState().stepDrafts)).toEqual([
          '6:task-2:step-1',
        ])

        // Verify useDefaultLayout always received panelIds and onlySaveAfterUserInteractions: true.
        expect(stubs.defaultLayoutCalls.length).toBeGreaterThan(0)
        expect(
          stubs.defaultLayoutCalls.every((call) => call.onlySaveAfterUserInteractions === true),
        ).toBe(true)
      } finally {
        composer.unmount()
        page.unmount()
      }
    })

    it('preserves unsent attachments across details toggles and protects concurrent edits during in-flight send', async () => {
      vi.resetModules()
      let narrow = false
      installTaskPageHarnessMocks(() => narrow)

      const tasksStoreMod = await import('./tasks')
      const taskPageMod = await import('@renderer/features/tasks/task-page')
      const TaskPage = taskPageMod.default

      localStorage.setItem('kettu:task-inspector-open', '0')
      const runningView = makeTaskView('task-att', { step1RunningSessionId: 'sess-att-1' })
      tasksStoreMod.useTasksStore.getState().receive(runningView, null)
      tasksStoreMod.useTasksStore.setState({ loaded: true })

      const queueReq = deferred<void>()
      hostMock.mockImplementation((method: string) => {
        if (method === 'sessions.queue') return queueReq.promise
        return Promise.resolve(undefined)
      })
      hostAtMock.mockImplementation((_hostId: string | null, method: string) => {
        if (method === 'tasks.get') return Promise.resolve(runningView)
        return Promise.resolve(undefined)
      })

      const isStepComposer = (el: ReactEl) =>
        typeof el.type === 'function' && el.type.name === 'StepActionComposer'
      const isTaskBar = (el: ReactEl) => typeof el.type === 'function' && el.type.name === 'TaskBar'

      const page = mountComponent(() => TaskPage({ taskId: 'task-att', flow: false }))
      const hit0 = findElementPath(page.current, isStepComposer)!
      let composerProps = hit0.el.props as Record<string, unknown>
      const ComposerFn = hit0.el.type as (props: Record<string, unknown>) => ReactEl
      const composer = mountComponent(() => ComposerFn(composerProps))

      const syncComposer = () => {
        const hit = findElementPath(page.current, isStepComposer)!
        expect(hit.path).toEqual(hit0.path)
        composerProps = hit.el.props as Record<string, unknown>
        composer.rerender()
      }

      const readTextarea = () => {
        const chatComposer = collectElements(
          composer.current,
          (el) => 'field' in el.props && isReactEl(el.props.field),
        )[0]!
        return chatComposer.props.field as ReactEl
      }

      const readSendButton = () => {
        const chatComposer = collectElements(
          composer.current,
          (el) => 'send' in el.props && isReactEl(el.props.send),
        )[0]!
        return chatComposer.props.send as ReactEl
      }

      const toggleInspector = () => {
        const bar = collectElements(page.current, isTaskBar)[0]!
        ;(bar.props.onToggleInspector as () => void)()
        syncComposer()
      }

      try {
        // Stage text + an attachment draft on the active running step (step-1).
        tasksStoreMod.useTasksStore.getState().setStepDraftText('task-att', 'step-1', 'first msg')
        tasksStoreMod.useTasksStore.getState().appendStepDraftAttachments(
          'task-att',
          'step-1',
          [
            {
              id: 'draft-att-1',
              attachment: {
                kind: 'file',
                name: 'notes.md',
                mimeType: 'text/markdown',
                attachmentId: 'host-att-1',
              },
              uploadedHostId: null,
            },
          ],
          5,
        )
        composer.rerender()

        // Toggle details on wide and narrow layouts: both text and attachment chip survive.
        toggleInspector()
        toggleInspector()
        narrow = true
        page.rerender()
        syncComposer()
        toggleInspector()
        toggleInspector()

        expect(readTextarea().props.value).toBe('first msg')
        expect(
          collectElements(composer.current, (el) => el.props.children === 'notes.md'),
        ).toHaveLength(1)

        // Start sending to the running step, then type a follow-up while sessions.queue is in flight.
        const sendPromise = (readSendButton().props.onClick as () => Promise<void>)()
        composer.rerender()
        ;(readTextarea().props.onChange as (event: { target: { value: string } }) => void)({
          target: { value: 'follow-up while sending' },
        })
        composer.rerender()

        queueReq.resolve()
        await sendPromise
        await flushMicrotasks()
        composer.rerender()

        // Newer text typed mid-flight and unsubmitted attachments are both preserved.
        expect(readTextarea().props.value).toBe('follow-up while sending')
        expect(
          collectElements(composer.current, (el) => el.props.children === 'notes.md'),
        ).toHaveLength(1)
      } finally {
        composer.unmount()
        page.unmount()
      }
    })

    it('preserves newer text (including retyped identical text) typed while sessions.queue or tasks.retriggerStep is in flight (#7077)', async () => {
      vi.resetModules()
      const narrow = false
      installTaskPageHarnessMocks(() => narrow)

      const tasksStoreMod = await import('./tasks')
      const taskPageMod = await import('@renderer/features/tasks/task-page')
      const TaskPage = taskPageMod.default

      localStorage.setItem('kettu:task-inspector-open', '0')
      const runningView = makeTaskView('task-7077', { step1RunningSessionId: 'sess-7077' })
      const completedView = makeTaskView('task-7077')
      tasksStoreMod.useTasksStore.getState().receive(runningView, null)
      tasksStoreMod.useTasksStore.setState({ loaded: true })

      let queueDeferred = deferred<void>()
      let retriggerDeferred = deferred<TaskView>()
      const sentQueueTexts: string[] = []
      const sentRetriggerPayloads: Array<Record<string, unknown>> = []

      hostMock.mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.queue') {
          const content = (params?.content ?? []) as Array<{ text?: string }>
          sentQueueTexts.push(content[0]?.text ?? '')
          return queueDeferred.promise
        }
        return Promise.resolve(undefined)
      })
      hostAtMock.mockImplementation(
        (_hostId: string | null, method: string, params?: Record<string, unknown>) => {
          if (method === 'tasks.get') return Promise.resolve(runningView)
          if (method === 'tasks.retriggerStep') {
            sentRetriggerPayloads.push(params ?? {})
            return retriggerDeferred.promise
          }
          return Promise.resolve(undefined)
        },
      )

      const isStepComposer = (el: ReactEl) =>
        typeof el.type === 'function' && el.type.name === 'StepActionComposer'

      const page = mountComponent(() => TaskPage({ taskId: 'task-7077', flow: false }))
      const hit0 = findElementPath(page.current, isStepComposer)!
      let composerProps = hit0.el.props as Record<string, unknown>
      const ComposerFn = hit0.el.type as (props: Record<string, unknown>) => ReactEl
      const composer = mountComponent(() => ComposerFn(composerProps))

      const syncComposer = () => {
        const hit = findElementPath(page.current, isStepComposer)!
        composerProps = hit.el.props as Record<string, unknown>
        composer.rerender()
      }

      const readTextarea = () => {
        const chatComposer = collectElements(
          composer.current,
          (el) => 'field' in el.props && isReactEl(el.props.field),
        )[0]!
        return chatComposer.props.field as ReactEl
      }

      const readSendButton = () => {
        const chatComposer = collectElements(
          composer.current,
          (el) => 'send' in el.props && isReactEl(el.props.send),
        )[0]!
        return chatComposer.props.send as ReactEl
      }

      const typeText = (value: string) => {
        ;(readTextarea().props.onChange as (event: { target: { value: string } }) => void)({
          target: { value },
        })
        composer.rerender()
      }

      try {
        // 1. Running local step (`sessions.queue`): send 'first', replace with 'second' mid-flight.
        typeText('first')
        const queueSend1 = (readSendButton().props.onClick as () => Promise<void>)()
        composer.rerender()
        expect(sentQueueTexts).toEqual(['first'])

        typeText('second')
        expect(readTextarea().props.value).toBe('second')

        queueDeferred.resolve()
        await queueSend1
        await flushMicrotasks()
        composer.rerender()

        expect(readTextarea().props.value).toBe('second')

        // 2. Running local step (`sessions.queue`): edit -> clear -> retype identical text mid-flight.
        queueDeferred = deferred<void>()
        typeText('first')
        const queueSend2 = (readSendButton().props.onClick as () => Promise<void>)()
        composer.rerender()
        expect(sentQueueTexts).toEqual(['first', 'first'])

        typeText('')
        typeText('first')
        queueDeferred.resolve()
        await queueSend2
        await flushMicrotasks()
        composer.rerender()

        expect(readTextarea().props.value).toBe('first')

        // 3. Running local step (`sessions.queue`): untouched text clears cleanly on resolve.
        queueDeferred = deferred<void>()
        const queueSend3 = (readSendButton().props.onClick as () => Promise<void>)()
        composer.rerender()
        queueDeferred.resolve()
        await queueSend3
        await flushMicrotasks()
        composer.rerender()
        expect(readTextarea().props.value).toBe('')

        // 4. Completed step (`tasks.retriggerStep`): send 'first' + attachment, replace with 'second' mid-flight.
        tasksStoreMod.useTasksStore.getState().receive(completedView, null)
        page.rerender()
        syncComposer()
        // Default step for completedView is step-2 (latest done step).
        typeText('first')
        tasksStoreMod.useTasksStore.getState().appendStepDraftAttachments(
          'task-7077',
          'step-2',
          [
            {
              id: 'retrigger-att-1',
              attachment: {
                kind: 'file',
                name: 'spec.md',
                mimeType: 'text/markdown',
                attachmentId: 'host-spec-1',
              },
              uploadedHostId: null,
            },
          ],
          5,
        )
        composer.rerender()

        const retriggerSend1 = (readSendButton().props.onClick as () => Promise<void>)()
        await flushMicrotasks()
        composer.rerender()
        expect(sentRetriggerPayloads).toHaveLength(1)
        expect(sentRetriggerPayloads[0]).toMatchObject({
          taskId: 'task-7077',
          stepId: 'step-2',
          text: 'first',
        })

        // Replace text with 'second' while tasks.retriggerStep is still waiting.
        typeText('second')
        expect(readTextarea().props.value).toBe('second')

        retriggerDeferred.resolve(completedView)
        await retriggerSend1
        await flushMicrotasks()
        composer.rerender()

        // 'second' is preserved while the submitted attachment is cleared.
        expect(readTextarea().props.value).toBe('second')
        expect(
          collectElements(composer.current, (el) => el.props.children === 'spec.md'),
        ).toHaveLength(0)

        // 5. Completed step (`tasks.retriggerStep`): clear -> retype identical text mid-flight preserves draft.
        retriggerDeferred = deferred<TaskView>()
        typeText('first')
        const retriggerSend2 = (readSendButton().props.onClick as () => Promise<void>)()
        await flushMicrotasks()
        composer.rerender()

        typeText('')
        typeText('first')
        retriggerDeferred.resolve(completedView)
        await retriggerSend2
        await flushMicrotasks()
        composer.rerender()
        expect(readTextarea().props.value).toBe('first')

        // 6. Completed step (`tasks.retriggerStep`): untouched draft clears cleanly on resolve.
        retriggerDeferred = deferred<TaskView>()
        const retriggerSend3 = (readSendButton().props.onClick as () => Promise<void>)()
        await flushMicrotasks()
        composer.rerender()
        retriggerDeferred.resolve(completedView)
        await retriggerSend3
        await flushMicrotasks()
        composer.rerender()
        expect(readTextarea().props.value).toBe('')

        // 7. Failed `tasks.retriggerStep` keeps mid-flight edits intact and surfaces error.
        retriggerDeferred = deferred<TaskView>()
        typeText('first')
        const retriggerSend4 = (readSendButton().props.onClick as () => Promise<void>)()
        await flushMicrotasks()
        composer.rerender()

        typeText('keep after failure')
        retriggerDeferred.reject(new Error('retrigger rejected'))
        await retriggerSend4
        await flushMicrotasks()
        composer.rerender()
        expect(readTextarea().props.value).toBe('keep after failure')
        expect(
          collectElements(composer.current, (el) => el.props.role === 'alert')[0]?.props.children,
        ).toBe('retrigger rejected')
      } finally {
        composer.unmount()
        page.unmount()
      }
    })

    it('keeps residual attachments isolated and blocks empty sessions.queue submits when switching from rerun to a running step (#7079)', async () => {
      vi.resetModules()
      const narrow = false
      const stubs = installTaskPageHarnessMocks(() => narrow)

      const tasksStoreMod = await import('./tasks')
      const taskPageMod = await import('@renderer/features/tasks/task-page')
      const TaskPage = taskPageMod.default

      // Wide screen, flowchart view, details inspector open (exact #7079 repro layout).
      localStorage.setItem('kettu:task-inspector-open', '1')
      const view = makeTaskView('task-7079', { step2RunningSessionId: 'sess-working-2' })
      tasksStoreMod.useTasksStore.getState().receive(view, null)
      tasksStoreMod.useTasksStore.setState({ loaded: true })

      const sampleDraft = {
        id: 'draft-sample',
        attachment: {
          kind: 'file' as const,
          name: 'sample.txt',
          mimeType: 'text/plain',
          attachmentId: 'host-att-sample',
        },
        uploadedHostId: null,
      }
      const delayedDraft = {
        id: 'draft-late',
        attachment: {
          kind: 'file' as const,
          name: 'late.txt',
          mimeType: 'text/plain',
          attachmentId: 'host-att-late',
        },
        uploadedHostId: null,
      }

      const queuedCalls: Array<Record<string, unknown>> = []
      const retriggerCalls: Array<Record<string, unknown>> = []
      hostMock.mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.queue') queuedCalls.push(params ?? {})
        return Promise.resolve(undefined)
      })
      hostAtMock.mockImplementation(
        (_hostId: string | null, method: string, params?: Record<string, unknown>) => {
          if (method === 'tasks.get') return Promise.resolve(view)
          if (method === 'tasks.retriggerStep') {
            retriggerCalls.push(params ?? {})
            return Promise.resolve(view)
          }
          return Promise.resolve(undefined)
        },
      )

      const isStepComposer = (el: ReactEl) =>
        typeof el.type === 'function' && el.type.name === 'StepActionComposer'
      const page = mountComponent(() => TaskPage({ taskId: 'task-7079', flow: true }))
      const hit0 = findElementPath(page.current, isStepComposer)!
      let composerProps = hit0.el.props as Record<string, unknown>
      const ComposerFn = hit0.el.type as (props: Record<string, unknown>) => ReactEl
      const composer = mountComponent(() => ComposerFn(composerProps))

      const syncComposer = () => {
        const hit = findElementPath(page.current, isStepComposer)!
        composerProps = hit.el.props as Record<string, unknown>
        composer.rerender()
      }

      const selectStep = (stepId: string) => {
        const flowEl = collectElements(page.current, (el) => el.type === stubs.FlowchartStub)[0]!
        ;(flowEl.props.onSelectStep as (id: string) => void)(stepId)
        syncComposer()
      }

      const readTextarea = () => {
        const chatComposer = collectElements(
          composer.current,
          (el) => 'field' in el.props && isReactEl(el.props.field),
        )[0]!
        return chatComposer.props.field as ReactEl
      }

      const readSendButton = () => {
        const chatComposer = collectElements(
          composer.current,
          (el) => 'send' in el.props && isReactEl(el.props.send),
        )[0]!
        return chatComposer.props.send as ReactEl
      }

      const readFileInput = () =>
        collectElements(
          composer.current,
          (el) => el.type === 'input' && el.props.type === 'file',
        )[0]!

      const typeText = (value: string) => {
        ;(readTextarea().props.onChange as (event: { target: { value: string } }) => void)({
          target: { value },
        })
        composer.rerender()
      }

      try {
        // 1. Select completed rerun step (step-1) and attach sample.txt with empty text.
        selectStep('step-1')
        stubs.readStepAttachmentsMock.mockResolvedValueOnce({ drafts: [sampleDraft], errors: [] })
        const sampleFile = { name: 'sample.txt' } as File
        await (
          readFileInput().props.onChange as (event: {
            target: { files: File[]; value: string }
          }) => Promise<void>
        )({ target: { files: [sampleFile], value: 'sample.txt' } })
        await flushMicrotasks()
        composer.rerender()

        expect(
          collectElements(composer.current, (el) => el.props.children === 'sample.txt'),
        ).toHaveLength(1)
        expect(readSendButton().props.disabled).toBe(false)

        // 2. Switch to running local step (step-2, state=working):
        //    step-1's sample.txt must NOT leak, Send stays disabled, and neither click nor Enter
        //    submits an empty sessions.queue payload.
        selectStep('step-2')
        expect(
          collectElements(composer.current, (el) => el.props.children === 'sample.txt'),
        ).toHaveLength(0)
        expect(readSendButton().props.disabled).toBe(true)

        await (readSendButton().props.onClick as () => Promise<void>)()
        ;(
          readTextarea().props.onKeyDown as (event: {
            key: string
            shiftKey: boolean
            keyCode: number
            nativeEvent: { isComposing: boolean }
            preventDefault: () => void
          }) => void
        )({
          key: 'Enter',
          shiftKey: false,
          keyCode: 13,
          nativeEvent: { isComposing: false },
          preventDefault: vi.fn(),
        })
        await flushMicrotasks()
        expect(queuedCalls).toEqual([])

        // Whitespace-only text also keeps Send disabled and never calls sessions.queue.
        typeText('   \n\t  ')
        expect(readSendButton().props.disabled).toBe(true)
        await (readSendButton().props.onClick as () => Promise<void>)()
        await flushMicrotasks()
        expect(queuedCalls).toEqual([])

        // File input change while in text-only queue mode is ignored.
        stubs.readStepAttachmentsMock.mockClear()
        await (
          readFileInput().props.onChange as (event: {
            target: { files: File[]; value: string }
          }) => Promise<void>
        )({ target: { files: [sampleFile], value: 'sample.txt' } })
        expect(stubs.readStepAttachmentsMock).not.toHaveBeenCalled()

        // 3. Even if the running local step itself already has a residual attachment in its draft,
        //    Send remains disabled while text is empty/whitespace and never sends empty text.
        tasksStoreMod.useTasksStore
          .getState()
          .appendStepDraftAttachments('task-7079', 'step-2', [sampleDraft], 5)
        typeText('')
        expect(readSendButton().props.disabled).toBe(true)
        await (readSendButton().props.onClick as () => Promise<void>)()
        await flushMicrotasks()
        expect(queuedCalls).toEqual([])

        // Typing real text enables Send and sends valid non-empty text via sessions.queue.
        typeText('please check failing tests')
        expect(readSendButton().props.disabled).toBe(false)
        await (readSendButton().props.onClick as () => Promise<void>)()
        await flushMicrotasks()
        composer.rerender()
        expect(queuedCalls).toEqual([
          {
            sessionId: 'sess-working-2',
            content: [{ type: 'text', text: 'please check failing tests' }],
            language: 'en',
          },
        ])
        // After text clears (keeping step-2's residual attachment), Send immediately disables again.
        expect(readTextarea().props.value).toBe('')
        expect(readSendButton().props.disabled).toBe(true)

        // 4. Async upload started on step-1 before switching to step-2 lands ONLY on step-1.
        selectStep('step-1')
        const pendingUpload = deferred<{ drafts: (typeof delayedDraft)[]; errors: string[] }>()
        stubs.readStepAttachmentsMock.mockReturnValueOnce(pendingUpload.promise)
        const uploadPromise = (
          readFileInput().props.onChange as (event: {
            target: { files: File[]; value: string }
          }) => Promise<void>
        )({ target: { files: [{ name: 'late.txt' } as File], value: 'late.txt' } })
        selectStep('step-2')
        pendingUpload.resolve({ drafts: [delayedDraft], errors: [] })
        await uploadPromise
        await flushMicrotasks()
        composer.rerender()
        expect(
          collectElements(composer.current, (el) => el.props.children === 'late.txt'),
        ).toHaveLength(0)
        expect(readSendButton().props.disabled).toBe(true)

        // 5. Switch back to step-1: its attachments are preserved and can retrigger without text.
        selectStep('step-1')
        expect(
          collectElements(composer.current, (el) => el.props.children === 'sample.txt'),
        ).toHaveLength(1)
        expect(
          collectElements(composer.current, (el) => el.props.children === 'late.txt'),
        ).toHaveLength(1)
        expect(readSendButton().props.disabled).toBe(false)

        // If step-1 transitions to running local in the store right before a stale click fires,
        // send() re-checks live send mode and refuses to submit empty text or retrigger.
        const step1RunningView = makeTaskView('task-7079', {
          step1RunningSessionId: 'sess-working-1',
          step2RunningSessionId: 'sess-working-2',
        })
        const staleClick = readSendButton().props.onClick as () => Promise<void>
        tasksStoreMod.useTasksStore.getState().receive(step1RunningView, null)
        await staleClick()
        await flushMicrotasks()
        expect(queuedCalls).toHaveLength(1)
        expect(retriggerCalls).toHaveLength(0)

        // Restore completed step-1 view and verify attachment-only retrigger still works cleanly.
        tasksStoreMod.useTasksStore.getState().receive(view, null)
        page.rerender()
        syncComposer()
        expect(readSendButton().props.disabled).toBe(false)
        await (readSendButton().props.onClick as () => Promise<void>)()
        await flushMicrotasks()
        expect(retriggerCalls).toEqual([
          {
            taskId: 'task-7079',
            stepId: 'step-1',
            attachments: [sampleDraft.attachment, delayedDraft.attachment],
          },
        ])
      } finally {
        composer.unmount()
        page.unmount()
      }
    })
  })

  describe('SideChat in-flight draft preservation (#7078)', () => {
    interface HookEffectSlot {
      deps: readonly unknown[] | undefined
      create: () => void | (() => void)
      cleanup?: (() => void) | void
    }

    interface HookSubSlot {
      unsubscribe?: () => void
    }

    interface HookInstance {
      cursor: number
      states: unknown[]
      effects: (HookEffectSlot | undefined)[]
      pendingEffects: number[]
      subs: Map<number, HookSubSlot>
      mounted: boolean
      inRender: boolean
      needsRerender: boolean
      renderFn: () => unknown
      lastResult: unknown
    }

    interface ReactEl {
      type: unknown
      key?: string | null
      props: Record<string, unknown>
    }

    let activeHook: HookInstance | null = null

    function depsChanged(
      prev: readonly unknown[] | undefined,
      next: readonly unknown[] | undefined,
    ): boolean {
      if (!prev || !next || prev.length !== next.length) return true
      for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true
      return false
    }

    function flushHookEffects(inst: HookInstance): void {
      const queue = inst.pendingEffects.splice(0)
      for (const idx of queue) {
        const slot = inst.effects[idx]
        if (!slot) continue
        if (typeof slot.cleanup === 'function') slot.cleanup()
        slot.cleanup = slot.create()
      }
    }

    function runHookRender<T>(inst: HookInstance): T {
      let guard = 0
      do {
        if (++guard > 25) throw new Error('Too many synchronous re-renders in test hook harness')
        inst.needsRerender = false
        inst.cursor = 0
        const prev = activeHook
        activeHook = inst
        inst.inRender = true
        try {
          inst.lastResult = inst.renderFn()
        } finally {
          inst.inRender = false
          activeHook = prev
        }
      } while (inst.needsRerender && inst.mounted)
      flushHookEffects(inst)
      return inst.lastResult as T
    }

    function mountComponent<T>(renderFn: () => T) {
      const inst: HookInstance = {
        cursor: 0,
        states: [],
        effects: [],
        pendingEffects: [],
        subs: new Map(),
        mounted: true,
        inRender: false,
        needsRerender: false,
        renderFn,
        lastResult: undefined,
      }
      runHookRender<T>(inst)
      return {
        get current(): T {
          return inst.lastResult as T
        },
        rerender(nextRender?: () => T): T {
          if (nextRender) inst.renderFn = nextRender
          return runHookRender<T>(inst)
        },
        unmount(): void {
          inst.mounted = false
          for (const sub of inst.subs.values()) sub.unsubscribe?.()
          inst.subs.clear()
          for (const slot of inst.effects) {
            if (typeof slot?.cleanup === 'function') slot.cleanup()
          }
          inst.effects.length = 0
        },
      }
    }

    function isReactEl(node: unknown): node is ReactEl {
      return (
        typeof node === 'object' &&
        node !== null &&
        'type' in node &&
        'props' in node &&
        typeof (node as { props: unknown }).props === 'object' &&
        (node as { props: unknown }).props !== null
      )
    }

    function collectElements(
      node: unknown,
      match: (el: ReactEl) => boolean,
      out: ReactEl[] = [],
    ): ReactEl[] {
      if (Array.isArray(node)) {
        for (const child of node) collectElements(child, match, out)
        return out
      }
      if (!isReactEl(node)) return out
      if (match(node)) out.push(node)
      if ('children' in node.props) collectElements(node.props.children, match, out)
      return out
    }

    function makeReadySideImage(
      key: string,
      name: string,
      thumb: string | null = null,
    ): import('./side-chat').SideDraftImage {
      return {
        key,
        name,
        status: 'ready',
        mimeType: 'image/png',
        size: 16,
        thumb,
        pixels: { width: 1, height: 1 },
        scaled: null,
        data: 'AAAA',
        blob: null,
        error: null,
      }
    }

    function installSideChatHarnessMocks(): void {
      const mockEffect = (create: () => void | (() => void), deps?: readonly unknown[]) => {
        const inst = activeHook
        if (!inst) return
        const idx = inst.cursor++
        const prev = inst.effects[idx]
        if (!prev || depsChanged(prev.deps, deps)) {
          inst.effects[idx] = { deps, create, cleanup: prev?.cleanup }
          inst.pendingEffects.push(idx)
        }
      }

      vi.doMock('react', async () => {
        const actual = await vi.importActual<typeof import('react')>('react')
        const mocked = {
          ...actual,
          memo: <T>(component: T) => component,
          useContext: (ctx: { _currentValue?: unknown }) => {
            if (!activeHook) return actual.useContext(ctx as never)
            return ctx._currentValue ?? null
          },
          useState: <T>(initial: T | (() => T)) => {
            const inst = activeHook
            if (!inst) return actual.useState(initial)
            const idx = inst.cursor++
            if (!(idx in inst.states)) {
              inst.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial
            }
            const setState = (next: T | ((prev: T) => T)): void => {
              if (!inst.mounted) return
              const prev = inst.states[idx] as T
              const value = typeof next === 'function' ? (next as (prev: T) => T)(prev) : next
              if (Object.is(prev, value)) return
              inst.states[idx] = value
              if (inst.inRender) inst.needsRerender = true
              else runHookRender(inst)
            }
            return [inst.states[idx] as T, setState] as const
          },
          useRef: <T>(initial: T) => {
            const inst = activeHook
            if (!inst) return actual.useRef(initial)
            const idx = inst.cursor++
            if (!(idx in inst.states)) inst.states[idx] = { current: initial }
            return inst.states[idx] as { current: T }
          },
          useMemo: <T>(factory: () => T, deps?: readonly unknown[]) => {
            const inst = activeHook
            if (!inst) return actual.useMemo(factory, deps as never)
            const idx = inst.cursor++
            const prev = inst.states[idx] as { value: T; deps?: readonly unknown[] } | undefined
            if (!prev || depsChanged(prev.deps, deps)) {
              const value = factory()
              inst.states[idx] = { value, deps }
              return value
            }
            return prev.value
          },
          useCallback: <T extends (...args: never[]) => unknown>(
            fn: T,
            deps?: readonly unknown[],
          ) => {
            const inst = activeHook
            if (!inst) return actual.useCallback(fn, deps as never)
            const idx = inst.cursor++
            const prev = inst.states[idx] as { value: T; deps?: readonly unknown[] } | undefined
            if (!prev || depsChanged(prev.deps, deps)) {
              inst.states[idx] = { value: fn, deps }
              return fn
            }
            return prev.value
          },
          useEffect: mockEffect,
          useLayoutEffect: mockEffect,
          useSyncExternalStore: <T>(
            subscribe: (onStoreChange: () => void) => () => void,
            getSnapshot: () => T,
          ): T => {
            const inst = activeHook
            if (!inst) return actual.useSyncExternalStore(subscribe, getSnapshot)
            const idx = inst.cursor++
            if (!inst.subs.has(idx)) {
              const slot: HookSubSlot = {}
              slot.unsubscribe = subscribe(() => {
                if (inst.mounted && !inst.inRender) runHookRender(inst)
              })
              inst.subs.set(idx, slot)
            }
            return getSnapshot()
          },
        }
        return { ...mocked, default: mocked }
      })

      vi.doMock('zustand', async () => {
        const actual = await vi.importActual<typeof import('zustand')>('zustand')
        const { createStore } =
          await vi.importActual<typeof import('zustand/vanilla')>('zustand/vanilla')
        const makeStore = <T>(initializer: import('zustand/vanilla').StateCreator<T>) => {
          const store = createStore<T>()(initializer)
          const useBound = <U = T>(selector?: (state: T) => U): U => {
            const inst = activeHook
            if (!inst) return (selector ? selector(store.getState()) : store.getState()) as U
            const idx = inst.cursor++
            if (!inst.subs.has(idx)) {
              const slot: HookSubSlot = {}
              slot.unsubscribe = store.subscribe(() => {
                if (inst.mounted && !inst.inRender) runHookRender(inst)
              })
              inst.subs.set(idx, slot)
            }
            return (selector ? selector(store.getState()) : store.getState()) as U
          }
          return Object.assign(useBound, store)
        }
        return {
          ...actual,
          create: <T>(initializer?: import('zustand/vanilla').StateCreator<T>) =>
            initializer ? makeStore(initializer) : makeStore,
        }
      })

      vi.doMock('zustand/react/shallow', () => ({
        useShallow: <T, U>(selector: (state: T) => U) => selector,
      }))

      vi.doMock('react-i18next', async () => {
        const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next')
        return {
          ...actual,
          useTranslation: () => ({
            t: (key: string, opts?: Record<string, unknown>) =>
              opts ? `${key}:${JSON.stringify(opts)}` : key,
            i18n: { language: 'en' },
          }),
        }
      })

      vi.doMock('@renderer/features/session/markdown', () => ({
        Markdown: () => null,
      }))

      vi.doMock('@renderer/features/side-chat/side-chat-controls', () => ({
        SideChatControls: () => null,
      }))
    }

    afterEach(() => {
      activeHook = null
      vi.doUnmock('react')
      vi.doUnmock('zustand')
      vi.doUnmock('zustand/react/shallow')
      vi.doUnmock('react-i18next')
      vi.doUnmock('@renderer/features/session/markdown')
      vi.doUnmock('@renderer/features/side-chat/side-chat-controls')
    })

    it('clears only submitted text, quote, and image keys in side-chat store while preserving concurrent edits', async () => {
      const sideChatMod = await import('./side-chat')
      const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
      try {
        const sid = 'sess-side-store-7078'
        const otherSid = 'sess-side-other-7078'
        sideChatMod.clearSideChatSession(sid)
        sideChatMod.clearSideChatSession(otherSid)

        // 1. Mixed text + quote + image: replace text & add a second image while first send is in flight.
        const img1 = makeReadySideImage('si-old', 'old.png', 'blob:old-thumb')
        const img2 = makeReadySideImage('si-new', 'new.png', 'blob:new-thumb')
        sideChatMod.setSideDraft(sid, { text: 'first', quote: 'old quote', images: [img1] })
        sideChatMod.setSideDraft(otherSid, { text: 'other session draft' })

        const snap1 = sideChatMod.captureSideDraft(sid)
        expect(snap1.images).toHaveLength(1)
        expect(snap1.submitted.imageKeys).toEqual(['si-old'])

        sideChatMod.setSideDraft(sid, { text: 'second' })
        sideChatMod.setSideDraft(sid, { images: [img1, img2] })
        sideChatMod.clearSubmittedSideDraft(sid, snap1.submitted)

        expect(sideChatMod.sideDraft(sid)).toEqual({
          text: 'second',
          quote: null,
          images: [img2],
        })
        expect(revokeSpy).toHaveBeenCalledWith('blob:old-thumb')
        expect(revokeSpy).not.toHaveBeenCalledWith('blob:new-thumb')
        expect(sideChatMod.sideDraft(otherSid).text).toBe('other session draft')

        // 2. Re-quoting the same passage via openSideChat while a send is in flight preserves the new quote.
        sideChatMod.setSideDraft(sid, { text: 'q-msg', quote: 'same passage', images: [] })
        const snap2 = sideChatMod.captureSideDraft(sid)
        sideChatMod.openSideChat(sid, 'same passage')
        sideChatMod.clearSubmittedSideDraft(sid, snap2.submitted)
        expect(sideChatMod.sideDraft(sid)).toEqual({
          text: '',
          quote: 'same passage',
          images: [],
        })

        // 3. Clearing -> retyping identical text while a send is in flight preserves the new draft.
        sideChatMod.setSideDraft(sid, { text: 'repeat', quote: null, images: [] })
        const snap3 = sideChatMod.captureSideDraft(sid)
        sideChatMod.setSideDraft(sid, { text: '' })
        sideChatMod.setSideDraft(sid, { text: 'repeat' })
        sideChatMod.clearSubmittedSideDraft(sid, snap3.submitted)
        expect(sideChatMod.sideDraft(sid).text).toBe('repeat')

        // 4. Clearing a session also removes its draftVersions entry.
        sideChatMod.clearSideChatSession(sid)
        expect(sideChatMod.useSideChatStore.getState().drafts[sid]).toBeUndefined()
        expect(sideChatMod.useSideChatStore.getState().draftVersions[sid]).toBeUndefined()
      } finally {
        revokeSpy.mockRestore()
      }
    })

    it('preserves newer text typed in SideChatPane while sessions.sideAsk is delayed, and still clears untouched drafts (#7078)', async () => {
      vi.resetModules()
      installSideChatHarnessMocks()

      const sessionsMod = await import('./sessions')
      const threadsMod = await import('./threads')
      const sideChatStoreMod = await import('./side-chat')
      const sideChatRailMod = await import('@renderer/features/side-chat/side-chat-rail')
      const SideChatPane = sideChatRailMod.default

      const sid = 'sess-side-rail-7078'
      sessionsMod.useSessionsStore.setState({
        byId: {
          [sid]: {
            id: sid,
            agentId: 'claude-code',
            projectPath: '/project',
            scratch: false,
            title: 'Side Chat Session',
            status: 'ready',
            attention: 'none',
            permissionCount: 0,
            createdAt: 1,
            updatedAt: 10,
            parentId: null,
            provider: null,
          } as SessionSummary,
        },
      })
      threadsMod.useThreadsStore.setState({
        replicas: {
          [sid]: {
            state: {
              session: {
                id: sid,
                agentId: 'claude-code',
                config: [],
                provider: null,
                sideChat: {
                  route: 'claude',
                  answerAgent: 'claude-code',
                  canSteer: false,
                  entries: [
                    {
                      id: 'entry-failed-1',
                      question: 'failed question',
                      quote: null,
                      answer: '',
                      status: 'failed',
                      error: 'timeout',
                      agentId: 'claude-code',
                      askedAt: 1,
                      answeredAt: 2,
                      steps: [],
                      saw: null,
                    },
                  ],
                  queue: [],
                },
              },
            },
          },
        } as never,
      })

      let askDeferred = deferred<{ outcome: 'started' }>()
      const askedQuestions: string[] = []
      hostMock.mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.sideAgents') return Promise.resolve({ agents: [] })
        if (method === 'sessions.sideAsk') {
          askedQuestions.push(String(params?.question ?? ''))
          return askDeferred.promise
        }
        return Promise.resolve(undefined)
      })

      const pane = mountComponent(() => SideChatPane({ sessionId: sid }))
      const sideChatEl = pane.current as unknown as ReactEl
      const SideChatFn = sideChatEl.type as (props: Record<string, unknown>) => ReactEl
      const sideChat = mountComponent(() => SideChatFn(sideChatEl.props))

      const findDraftTextareaEl = () =>
        collectElements(
          sideChat.current,
          (el) => typeof el.type === 'function' && el.type.name === 'SideDraftTextarea',
        )[0]!
      const DraftTextareaFn = findDraftTextareaEl().type as (
        props: Record<string, unknown>,
      ) => ReactEl
      let textareaProps = findDraftTextareaEl().props
      const draftField = mountComponent(() => DraftTextareaFn(textareaProps))

      const syncField = () => {
        sideChat.rerender()
        textareaProps = findDraftTextareaEl().props
        draftField.rerender()
      }

      const readTextarea = () => draftField.current as unknown as ReactEl
      const typeDraft = (value: string) => {
        ;(readTextarea().props.onChange as (event: { target: { value: string } }) => void)({
          target: { value },
        })
        syncField()
      }
      const clickSend = () => {
        const sendBtn = collectElements(
          sideChat.current,
          (el) => typeof el.type === 'function' && el.type.name === 'SendButton',
        )[0]!
        ;(sendBtn.props.onClick as () => void)()
        syncField()
      }

      try {
        // 1. Exact #7078 repro: submit 'first', delay sessions.sideAsk, change input to 'second', resolve.
        typeDraft('first')
        expect(readTextarea().props.value).toBe('first')
        clickSend()
        expect(askedQuestions).toEqual(['first'])

        typeDraft('second')
        expect(readTextarea().props.value).toBe('second')

        askDeferred.resolve({ outcome: 'started' })
        await flushMicrotasks()
        syncField()

        expect(askedQuestions).toEqual(['first'])
        expect(readTextarea().props.value).toBe('second')
        expect(sideChatStoreMod.sideDraft(sid).text).toBe('second')

        // 2. Edit -> clear -> retype identical text while in flight preserves the re-typed draft.
        askDeferred = deferred<{ outcome: 'started' }>()
        typeDraft('first')
        clickSend()
        expect(askedQuestions).toEqual(['first', 'first'])

        typeDraft('')
        typeDraft('first')
        askDeferred.resolve({ outcome: 'started' })
        await flushMicrotasks()
        syncField()

        expect(readTextarea().props.value).toBe('first')
        expect(sideChatStoreMod.sideDraft(sid).text).toBe('first')

        // 3. Untouched draft clears cleanly once sessions.sideAsk resolves.
        askDeferred = deferred<{ outcome: 'started' }>()
        clickSend()
        expect(askedQuestions).toEqual(['first', 'first', 'first'])

        askDeferred.resolve({ outcome: 'started' })
        await flushMicrotasks()
        syncField()

        expect(readTextarea().props.value).toBe('')
        expect(sideChatStoreMod.useSideChatStore.getState().drafts[sid]).toBeUndefined()

        // 4. Retrying a failed historical entry never wipes the current draft.
        askDeferred = deferred<{ outcome: 'started' }>()
        typeDraft('keep me during retry')
        const sideEntry = collectElements(
          sideChat.current,
          (el) => typeof el.type === 'function' && el.type.name === 'SideEntry',
        )[0]!
        ;(sideEntry.props.onRetry as (entryId: string) => void)('entry-failed-1')
        syncField()
        expect(askedQuestions).toEqual(['first', 'first', 'first', 'failed question'])

        askDeferred.resolve({ outcome: 'started' })
        await flushMicrotasks()
        syncField()
        expect(readTextarea().props.value).toBe('keep me during retry')

        // 5. Rejected sessions.sideAsk preserves draft text and surfaces the error.
        askDeferred = deferred<{ outcome: 'started' }>()
        clickSend()
        askDeferred.reject(new Error('side ask failed'))
        await flushMicrotasks()
        syncField()
        expect(readTextarea().props.value).toBe('keep me during retry')
        expect(
          collectElements(sideChat.current, (el) => el.props.role === 'alert')[0]?.props.children,
        ).toBe('side ask failed')
      } finally {
        draftField.unmount()
        sideChat.unmount()
        pane.unmount()
      }
    })
  })

  describe('multi-root pending file review jump and formatting (#7266)', () => {
    function makeMultiRootSession(
      id: string,
      overrides: Partial<SessionSummary> = {},
    ): SessionSummary {
      return {
        id,
        agentId: 'claude-code',
        projectPath: '/project',
        scratch: false,
        title: id,
        status: 'ready',
        attention: 'none',
        permissionCount: 0,
        createdAt: 1,
        updatedAt: 10,
        parentId: null,
        origin: 'user',
        routine: null,
        description: null,
        missing: false,
        branch: null,
        pr: null,
        cache: null,
        model: null,
        pinnedAt: null,
        archivedAt: null,
        acpSessionId: null,
        ...overrides,
      }
    }

    it('reopens a closed attached-folder file under its originating root at the reviewed line (Windows and POSIX)', async () => {
      const filesMod = await import('./files')
      const viewMod = await import('./view')
      const sessionsMod = await import('./sessions')
      const fileReviewsMod = await import('./file-reviews')
      const multiRootMod = await import('../features/files/multi-root')
      const reviewActionsMod = await import('../features/files/file-review-actions')

      const cases = [
        {
          label: 'Windows multi-root',
          mainRoot: 'C:\\workspace\\project-a',
          attachedRoot: 'C:\\workspace\\folder-b',
          attachedFolderName: 'folder-b',
          relPath: 'src/deep/x.ts',
          panel: 's-win-7266',
        },
        {
          label: 'POSIX multi-root',
          mainRoot: '/workspace/project-a',
          attachedRoot: '/workspace/folder-b',
          attachedFolderName: 'folder-b',
          relPath: 'src/deep/x.ts',
          panel: 's-posix-7266',
        },
      ]

      for (const tc of cases) {
        const readRequests: Array<{ projectPath: string; path: string }> = []
        hostMock.mockImplementation((method: string, params?: unknown) => {
          if (method === 'files.read') {
            const req = params as { projectPath: string; path: string }
            readRequests.push({ projectPath: req.projectPath, path: req.path })
            if (req.path.includes('\0') || req.projectPath.includes('\0')) {
              return Promise.reject(
                Object.assign(new Error('Path contains NUL byte'), { code: 'invalid_params' }),
              )
            }
            return Promise.resolve(
              makeTextContent(req.path, 'const line1 = 1\nconst line2 = 2\n', 'v1'),
            )
          }
          return Promise.resolve(undefined)
        })

        sessionsMod.useSessionsStore
          .getState()
          .setAll([makeMultiRootSession(tc.panel, { projectPath: tc.mainRoot })])
        viewMod.openSession(tc.panel, tc.mainRoot)
        filesMod.notePanel(tc.panel, tc.mainRoot)

        // 1. Open B/src/deep/x.ts from the attached root.
        filesMod.openFile(tc.mainRoot, tc.relPath, null, {
          preview: true,
          fromPanel: true,
          root: tc.attachedRoot,
        })
        await flushMicrotasks()

        const expectedTabId = multiRootMod.rootFileTabId(tc.mainRoot, tc.attachedRoot, tc.relPath)
        expect(expectedTabId).toBe(`${tc.attachedRoot}\0${tc.relPath}`)
        expect(readRequests).toEqual([{ projectPath: tc.attachedRoot, path: tc.relPath }])
        expect(filesMod.useFilesStore.getState().open[tc.mainRoot]).toEqual([
          expect.objectContaining({
            path: expectedTabId,
            root: tc.attachedRoot,
            relativePath: tc.relPath,
            error: null,
          }),
        ])

        // 2. Add an inline review on line 2; verify stored review keeps clean path + root.
        const review = fileReviewsMod.addFileReview(tc.panel, {
          projectPath: tc.mainRoot,
          root: tc.attachedRoot,
          path: tc.relPath,
          startLine: 2,
          endLine: 2,
          text: 'const line2 = 2',
          comment: `Review on ${tc.label}`,
        })
        expect(review.projectPath).toBe(tc.mainRoot)
        expect(review.root).toBe(tc.attachedRoot)
        expect(review.path).toBe(tc.relPath)
        expect(review.path).not.toContain('\0')
        expect(fileReviewsMod.fileReviewTabId(review)).toBe(expectedTabId)

        const rowLabels = reviewActionsMod.reviewDockRowLabels(review)
        expect(rowLabels.label).toBe('x.ts#L2')
        expect(rowLabels.title).toBe(`${tc.attachedFolderName}/${tc.relPath}#L2`)
        expect(rowLabels.label).not.toContain('\0')
        expect(rowLabels.title).not.toContain('\0')

        // 3. Close the file tab (no other panel holds it -> OpenFile state is released).
        filesMod.closeFileTab(tc.panel, tc.mainRoot, expectedTabId)
        expect(filesMod.useFilesStore.getState().open[tc.mainRoot]).toBeUndefined()
        expect(viewMod.fileDocsOf(viewMod.useViewStore.getState(), tc.panel)).toEqual([])

        // 4. Click the pending review jump -> must reopen B/src/deep/x.ts under root B at line 2.
        readRequests.length = 0
        reviewActionsMod.jumpToFileReview(review)
        await flushMicrotasks()

        expect(readRequests).toEqual([{ projectPath: tc.attachedRoot, path: tc.relPath }])
        const reopenedTabs = viewMod.fileDocsOf(viewMod.useViewStore.getState(), tc.panel)
        expect(reopenedTabs).toEqual([
          expect.objectContaining({
            kind: 'file',
            id: expectedTabId,
            root: tc.attachedRoot,
            filePath: tc.relPath,
          }),
        ])
        expect(viewMod.useViewStore.getState().sideFile[tc.panel]).toBe(`file:${expectedTabId}`)
        expect(filesMod.useFilesStore.getState().open[tc.mainRoot]).toEqual([
          expect.objectContaining({
            path: expectedTabId,
            root: tc.attachedRoot,
            relativePath: tc.relPath,
            line: 2,
            error: null,
            content: expect.objectContaining({
              kind: 'text',
              text: 'const line1 = 1\nconst line2 = 2\n',
            }),
          }),
        ])

        // 5. Defense in depth: closing again and calling openFile directly with a NUL-encoded
        // tab id (without options.root) also decodes and reads under root B at line 2.
        filesMod.closeFileTab(tc.panel, tc.mainRoot, expectedTabId)
        expect(filesMod.useFilesStore.getState().open[tc.mainRoot]).toBeUndefined()

        readRequests.length = 0
        filesMod.openFile(tc.mainRoot, expectedTabId, 2)
        await flushMicrotasks()

        expect(readRequests).toEqual([{ projectPath: tc.attachedRoot, path: tc.relPath }])
        expect(filesMod.useFilesStore.getState().open[tc.mainRoot]).toEqual([
          expect.objectContaining({
            path: expectedTabId,
            root: tc.attachedRoot,
            relativePath: tc.relPath,
            line: 2,
            error: null,
          }),
        ])

        fileReviewsMod.clearFileReviews(tc.panel)
      }
    })

    it('isolates same-path files across main and attached roots, keeps drafts separate, and never leaks NUL into prompts or composer drafts', async () => {
      const filesMod = await import('./files')
      const viewMod = await import('./view')
      const sessionsMod = await import('./sessions')
      const fileReviewsMod = await import('./file-reviews')
      const multiRootMod = await import('../features/files/multi-root')
      const reviewActionsMod = await import('../features/files/file-review-actions')
      const fileQuoteMod = await import('../features/files/file-quote')
      const replyQuoteMod = await import('../features/session/entries/reply-quote')
      const draftsMod = await import('../features/session/composer/drafts')

      const mainRoot = 'C:\\workspace\\project-a'
      const attachedRoot = 'C:\\workspace\\folder-b'
      const panel = 's-multi-both-7266'
      const readRequests: Array<{ projectPath: string; path: string }> = []

      hostMock.mockImplementation((method: string, params?: unknown) => {
        if (method === 'files.read') {
          const req = params as { projectPath: string; path: string }
          readRequests.push({ projectPath: req.projectPath, path: req.path })
          if (req.path.includes('\0')) {
            return Promise.reject(
              Object.assign(new Error('Path contains NUL byte'), { code: 'invalid_params' }),
            )
          }
          return Promise.resolve(makeTextContent(req.path, 'line1\nline2\n', 'v1'))
        }
        return Promise.resolve(undefined)
      })

      sessionsMod.useSessionsStore
        .getState()
        .setAll([makeMultiRootSession(panel, { projectPath: mainRoot })])
      viewMod.openSession(panel, mainRoot)
      filesMod.notePanel(panel, mainRoot)

      const attachedTabId = multiRootMod.rootFileTabId(mainRoot, attachedRoot, 'src/deep/x.ts')
      const attachedRootLevelTabId = multiRootMod.rootFileTabId(mainRoot, attachedRoot, 'x.ts')

      // Unfinished drafts on the same relative path under main vs attached roots stay isolated.
      fileReviewsMod.setReviewDraft(panel, 'src/deep/x.ts', 2, 2, 'main draft')
      fileReviewsMod.setReviewDraft(panel, attachedTabId, 2, 2, 'attached draft')

      // Even if a caller passes a legacy NUL-encoded tab id to addFileReview, it normalizes cleanly
      // and clears only the attached file's draft without touching main's draft.
      const attachedReview = fileReviewsMod.addFileReview(panel, {
        projectPath: mainRoot,
        path: attachedTabId,
        startLine: 2,
        endLine: 2,
        text: 'const b = 2',
        comment: 'Fix attached file',
      })
      expect(attachedReview.root).toBe(attachedRoot)
      expect(attachedReview.path).toBe('src/deep/x.ts')
      expect(fileReviewsMod.getReviewDraft(panel, attachedTabId, 2, 2)).toBe('')
      expect(fileReviewsMod.getReviewDraft(panel, 'src/deep/x.ts', 2, 2)).toBe('main draft')

      const mainReview = fileReviewsMod.addFileReview(panel, {
        projectPath: mainRoot,
        path: 'src/deep/x.ts',
        startLine: 2,
        endLine: 2,
        text: 'const a = 2',
        comment: 'Fix main file',
      })
      expect(mainReview.root).toBeUndefined()
      expect(mainReview.path).toBe('src/deep/x.ts')
      expect(fileReviewsMod.getReviewDraft(panel, 'src/deep/x.ts', 2, 2)).toBe('')

      // Root-level file inside a Windows attached folder never leaks drive letter or NUL in labels.
      const rootLevelReview = fileReviewsMod.addFileReview(panel, {
        projectPath: mainRoot,
        path: attachedRootLevelTabId,
        startLine: 1,
        endLine: 1,
        text: 'export const root = true',
        comment: 'Check root-level file',
      })
      const rootLevelLabels = reviewActionsMod.reviewDockRowLabels(rootLevelReview)
      expect(rootLevelLabels.label).toBe('x.ts#L1')
      expect(rootLevelLabels.title).toBe('folder-b/x.ts#L1')
      expect(rootLevelLabels.label).not.toContain('\0')
      expect(rootLevelLabels.title).not.toContain('\0')

      // Distinct file count distinguishes main/src/deep/x.ts, attached/src/deep/x.ts, attached/x.ts.
      const uniqueFiles = new Set(
        fileReviewsMod.reviewsOf(panel).map((item) => fileReviewsMod.fileReviewTabId(item)),
      )
      expect(uniqueFiles.size).toBe(3)

      // Jumping to main review reads under mainRoot; jumping to attached review reads under attachedRoot.
      reviewActionsMod.jumpToFileReview(mainReview)
      reviewActionsMod.jumpToFileReview(attachedReview)
      await flushMicrotasks()
      expect(readRequests).toEqual([
        { projectPath: mainRoot, path: 'src/deep/x.ts' },
        { projectPath: attachedRoot, path: 'src/deep/x.ts' },
      ])

      // Formatted review prompt keeps clean user-visible paths and never emits NUL separators.
      const prompt = fileQuoteMod.formatFileReviewsPrompt([attachedReview, mainReview])
      expect(prompt).not.toContain('\0')
      expect(prompt).toContain('`folder-b/src/deep/x.ts#L2`\n```ts startLine=2')
      expect(prompt).toContain('`src/deep/x.ts#L2`\n```ts startLine=2')

      // Even legacy NUL-encoded payloads passed directly to formatFileReviewsPrompt stay clean.
      const legacyPrompt = fileQuoteMod.formatFileReviewsPrompt([
        {
          projectPath: mainRoot,
          path: attachedTabId,
          startLine: 2,
          endLine: 2,
          text: 'const b = 2',
          comment: 'Legacy payload',
        },
      ])
      expect(legacyPrompt).not.toContain('\0')
      expect(legacyPrompt).toContain('`folder-b/src/deep/x.ts#L2`\n```ts startLine=2')

      // Moving reviews into the session composer preserves root + clean path across draft storage,
      // message formatting, and reopening after closing the tab.
      const draftComment = reviewActionsMod.reviewItemToDraftComment(attachedReview)
      expect(draftComment.passage).toBe('folder-b/src/deep/x.ts#L2')
      expect(draftComment.passage).not.toContain('\0')
      expect(draftComment.file).toEqual({
        projectPath: mainRoot,
        root: attachedRoot,
        path: 'src/deep/x.ts',
        startLine: 2,
        endLine: 2,
        text: 'const b = 2',
      })

      const parsedDraft = draftsMod.parseDraft(
        JSON.stringify({ text: '', attachments: [], comments: [draftComment] }),
      )
      expect(parsedDraft.comments).toHaveLength(1)
      expect(parsedDraft.comments[0]!.file).toEqual(draftComment.file)

      const composerText = replyQuoteMod.commentsMessage(parsedDraft.comments, 'Please update')
      expect(composerText).not.toContain('\0')
      expect(composerText).toContain('`folder-b/src/deep/x.ts#L2`\n```ts startLine=2')

      // Close the attached tab and reopen via the persisted composer comment's resolved target.
      filesMod.closeFileTab(panel, mainRoot, attachedTabId)
      readRequests.length = 0
      const resolvedFromDraft = fileReviewsMod.resolveFileReviewTarget(
        parsedDraft.comments[0]!.file!,
      )
      filesMod.openFile(
        resolvedFromDraft.projectPath,
        resolvedFromDraft.path,
        parsedDraft.comments[0]!.file!.startLine,
        resolvedFromDraft.root ? { root: resolvedFromDraft.root } : undefined,
      )
      await flushMicrotasks()
      expect(readRequests).toEqual([{ projectPath: attachedRoot, path: 'src/deep/x.ts' }])

      // Malformed NUL strings are not silently decoded as valid multi-root tab ids.
      expect(multiRootMod.parseRootFileTabId(mainRoot, '\0src/x.ts')).toEqual({
        root: mainRoot,
        path: '\0src/x.ts',
        isExternal: false,
      })
      expect(multiRootMod.parseRootFileTabId(mainRoot, `${attachedRoot}\0`)).toEqual({
        root: mainRoot,
        path: `${attachedRoot}\0`,
        isExternal: false,
      })
      expect(multiRootMod.parseRootFileTabId(mainRoot, `${attachedRoot}\0a\0b`)).toEqual({
        root: mainRoot,
        path: `${attachedRoot}\0a\0b`,
        isExternal: false,
      })
    })
  })

  describe('file tree clipboard, review/draft sync, and leading-space rename guards (#7236, #7237, #7238)', () => {
    it('follows cut clipboard on rename/move and clears cut/copy entries under deleted parent directories (#7236)', async () => {
      const filesMod = await import('./files')
      const hostsMod = await import('./hosts')
      const opsMod = await import('@renderer/features/files/operations')

      const projectPath = 'C:\\workspace\\proj-7236'
      const otherProject = 'C:\\workspace\\proj-other-7236'
      const LINUX_HOST = '11111111111111111111111111111111'
      const linuxProject = `kettu-host:${LINUX_HOST}:/home/dev/proj-7236`
      const prevHosts = hostsMod.useHostsStore.getState()

      // Simulate on-disk file contents so we can assert NEW at the old path is never moved.
      const disk = new Map<string, string>([['src/note.txt', 'OLD']])
      hostMock.mockImplementation((method: string, params?: unknown) => {
        if (method === 'files.rename') {
          const { from, to } = params as { from: string; to: string }
          for (const [path, content] of [...disk.entries()]) {
            if (path === from || path.startsWith(`${from}/`)) {
              disk.delete(path)
              disk.set(`${to}${path.slice(from.length)}`, content)
            }
          }
          return Promise.resolve(undefined)
        }
        if (method === 'files.move') {
          const { paths, folder } = params as { paths: string[]; folder: string }
          const arrived: string[] = []
          for (const from of paths) {
            const name = from.slice(from.lastIndexOf('/') + 1)
            const to = folder === '' ? name : `${folder}/${name}`
            for (const [path, content] of [...disk.entries()]) {
              if (path === from || path.startsWith(`${from}/`)) {
                disk.delete(path)
                disk.set(`${to}${path.slice(from.length)}`, content)
              }
            }
            arrived.push(to)
          }
          return Promise.resolve(arrived)
        }
        if (method === 'files.delete') {
          const { paths } = params as { paths: string[] }
          for (const removed of paths) {
            for (const path of [...disk.keys()]) {
              if (path === removed || path.startsWith(`${removed}/`)) disk.delete(path)
            }
          }
          return Promise.resolve(undefined)
        }
        if (method === 'files.list') {
          return Promise.resolve({ paths: [...disk.keys()], folders: ['out'], truncated: false })
        }
        throw new Error(`unexpected method ${method}`)
      })

      try {
        filesMod.useFilesStore.setState({ clipboard: null })

        // 1. Cut src/note.txt (OLD) -> rename to src/other.txt -> external creation of src/note.txt (NEW)
        // -> paste into out must move OLD (src/other.txt -> out/other.txt) and never move NEW.
        opsMod.putOnClipboard(projectPath, ['src/note.txt'], true)
        expect(await opsMod.renameEntry(projectPath, 'src/note.txt', 'src/other.txt')).toBe(true)
        expect(filesMod.useFilesStore.getState().clipboard).toMatchObject({
          projectPath,
          paths: ['src/other.txt'],
          cut: true,
        })

        disk.set('src/note.txt', 'NEW')
        hostMock.mockClear()
        expect(await opsMod.pasteInto(projectPath, 'out')).toEqual(['out/other.txt'])
        expect(hostMock).toHaveBeenCalledWith('files.move', {
          projectPath,
          paths: ['src/other.txt'],
          folder: 'out',
        })
        expect(disk.get('src/note.txt')).toBe('NEW')
        expect(disk.get('out/other.txt')).toBe('OLD')
        expect(disk.has('out/note.txt')).toBe(false)
        expect(filesMod.useFilesStore.getState().clipboard).toBeNull()

        // 2. Cut src/note.txt (OLD) -> rename parent folder src -> src2 -> create new src/note.txt (NEW)
        // -> paste into out moves src2/note.txt (OLD) and leaves NEW untouched.
        disk.clear()
        disk.set('src/note.txt', 'OLD')
        opsMod.putOnClipboard(projectPath, ['src/note.txt'], true)
        expect(await opsMod.renameEntry(projectPath, 'src', 'src2')).toBe(true)
        expect(filesMod.useFilesStore.getState().clipboard?.paths).toEqual(['src2/note.txt'])

        disk.set('src/note.txt', 'NEW')
        hostMock.mockClear()
        expect(await opsMod.pasteInto(projectPath, 'out')).toEqual(['out/note.txt'])
        expect(hostMock).toHaveBeenCalledWith('files.move', {
          projectPath,
          paths: ['src2/note.txt'],
          folder: 'out',
        })
        expect(disk.get('src/note.txt')).toBe('NEW')
        expect(disk.get('out/note.txt')).toBe('OLD')
        expect(filesMod.useFilesStore.getState().clipboard).toBeNull()

        // 3. Cut src/note.txt -> delete parent directory src -> clipboard clears completely;
        // recreating src/note.txt (NEW) and pasting sends zero RPCs and never moves NEW.
        disk.clear()
        disk.set('src/note.txt', 'OLD')
        opsMod.putOnClipboard(projectPath, ['src/note.txt'], true)
        expect(await opsMod.deleteEntries(projectPath, ['src'], false)).toBe('done')
        expect(filesMod.useFilesStore.getState().clipboard).toBeNull()
        expect(opsMod.canPaste(projectPath)).toBe(false)

        disk.set('src/note.txt', 'NEW')
        hostMock.mockClear()
        expect(await opsMod.pasteInto(projectPath, 'out')).toEqual([])
        expect(hostMock).not.toHaveBeenCalled()
        expect(disk.get('src/note.txt')).toBe('NEW')

        // 4. Copy clipboard under deleted parent directory is also cleared; sibling paths survive.
        opsMod.putOnClipboard(projectPath, ['src/note.txt', 'src2/keep.txt'], false)
        expect(await opsMod.deleteEntries(projectPath, ['src'], false)).toBe('done')
        expect(filesMod.useFilesStore.getState().clipboard).toMatchObject({
          projectPath,
          paths: ['src2/keep.txt'],
          cut: false,
        })

        // 5. Cross-project and cross-host isolation: deleting in another project never touches clipboard.
        opsMod.putOnClipboard(projectPath, ['src/note.txt'], true)
        expect(await opsMod.deleteEntries(otherProject, ['src'], false)).toBe('done')
        expect(filesMod.useFilesStore.getState().clipboard?.paths).toEqual(['src/note.txt'])

        // 6. Platform case sensitivity: Windows folds case on delete, Linux keeps exact case.
        opsMod.putOnClipboard(projectPath, ['Src/Note.txt'], true)
        expect(await opsMod.deleteEntries(projectPath, ['src'], false)).toBe('done')
        expect(filesMod.useFilesStore.getState().clipboard).toBeNull()

        hostsMod.useHostsStore.setState({
          status: {
            self: {
              name: 'Local',
              systemName: 'Local',
              platform: 'darwin',
              version: '0.1.87',
              model: 'Mac',
            },
            hosts: [
              {
                id: LINUX_HOST,
                publicKey: 'pk-linux',
                name: 'Linux',
                platform: 'linux',
                version: '0.1.87',
                addresses: [],
                deviceName: 'Local',
                addedAt: 1,
                lastOnlineAt: 1,
                removed: false,
                connection: { state: 'online', peer: true, terminal: true },
              },
            ],
            plainTextKey: false,
            keyFailed: false,
          },
          kept: [],
        })
        opsMod.putOnClipboard(linuxProject, ['Src/Note.txt'], true)
        expect(await opsMod.deleteEntries(linuxProject, ['src'], false)).toBe('done')
        expect(filesMod.useFilesStore.getState().clipboard?.paths).toEqual(['Src/Note.txt'])
        expect(await opsMod.deleteEntries(linuxProject, ['Src'], false)).toBe('done')
        expect(filesMod.useFilesStore.getState().clipboard).toBeNull()
      } finally {
        filesMod.useFilesStore.setState({ clipboard: null })
        hostsMod.useHostsStore.setState({ status: prevHosts.status, kept: prevHosts.kept })
      }
    })

    it('remaps pending file reviews and inline comment drafts on rename/move and prunes them on delete (#7237)', async () => {
      const filesMod = await import('./files')
      const viewMod = await import('./view')
      const sessionsMod = await import('./sessions')
      const fileReviewsMod = await import('./file-reviews')
      const opsMod = await import('@renderer/features/files/operations')
      const fileQuoteMod = await import('@renderer/features/files/file-quote')
      const multiRootMod = await import('@renderer/features/files/multi-root')
      const reviewActionsMod = await import('@renderer/features/files/file-review-actions')

      const mainRoot = '/workspace/proj-7237-a'
      const attachedRoot = '/workspace/proj-7237-b'
      const otherRoot = '/workspace/proj-7237-other'
      const panel = 's-7237-main'
      const otherPanel = 's-7237-other'

      hostMock.mockImplementation((method: string, params?: unknown) => {
        if (method === 'files.read') {
          const { path } = params as { path: string }
          return Promise.resolve({
            kind: 'text',
            path,
            size: 14,
            text: 'one\ntwo\nthree\n',
            version: 'v1',
            editable: true,
          })
        }
        if (method === 'files.rename' || method === 'files.delete') {
          return Promise.resolve(undefined)
        }
        if (method === 'files.move') {
          const { paths, folder } = params as { paths: string[]; folder: string }
          return Promise.resolve(
            paths.map((p) => {
              const name = p.slice(p.lastIndexOf('/') + 1)
              return folder === '' ? name : `${folder}/${name}`
            }),
          )
        }
        if (method === 'files.list') {
          return Promise.resolve({ paths: [], folders: [], truncated: false })
        }
        throw new Error(`unexpected method ${method}`)
      })

      const baseSession: Omit<SessionSummary, 'id' | 'projectPath'> = {
        agentId: 'claude-code',
        scratch: false,
        title: 'Review sync',
        status: 'ready',
        attention: 'none',
        permissionCount: 0,
        createdAt: 1,
        updatedAt: 10,
        parentId: null,
        origin: 'user' as const,
        routine: null,
        description: null,
        missing: false,
        branch: null,
        pr: null,
        cache: null,
        model: null,
        pinnedAt: null,
        archivedAt: null,
        acpSessionId: null,
      }

      sessionsMod.useSessionsStore.getState().setAll([
        { ...baseSession, id: panel, projectPath: mainRoot },
        { ...baseSession, id: otherPanel, projectPath: otherRoot },
      ])
      viewMod.openSession(panel, mainRoot)
      filesMod.notePanel(panel, mainRoot)
      filesMod.notePanel(otherPanel, otherRoot)

      try {
        // 1. Open a.ts, add pending review on line 2 + inline comment draft DRAFT on line 3.
        filesMod.openFile(mainRoot, 'a.ts', null, { fromPanel: true })
        await flushMicrotasks()
        const review = fileReviewsMod.addFileReview(panel, {
          projectPath: mainRoot,
          path: 'a.ts',
          startLine: 2,
          endLine: 2,
          text: 'two',
          comment: 'Rename target review',
        })
        fileReviewsMod.setReviewDraft(panel, 'a.ts', 3, 3, 'DRAFT', mainRoot)

        // Seed another project's panel with the exact same relative path to verify strict isolation.
        fileReviewsMod.addFileReview(otherPanel, {
          projectPath: otherRoot,
          path: 'a.ts',
          startLine: 2,
          endLine: 2,
          text: 'other two',
          comment: 'Other project review',
        })
        fileReviewsMod.setReviewDraft(otherPanel, 'a.ts', 3, 3, 'OTHER DRAFT', otherRoot)

        // Rename a.ts -> b.ts via project file tree operation.
        expect(await opsMod.renameEntry(mainRoot, 'a.ts', 'b.ts')).toBe(true)

        // Open file tab, pending review item, prompt formatting, dock labels, and inline draft all follow b.ts.
        expect(filesMod.useFilesStore.getState().open[mainRoot]?.[0]?.path).toBe('b.ts')
        const updatedReviews = fileReviewsMod.reviewsOf(panel)
        expect(updatedReviews).toHaveLength(1)
        expect(updatedReviews[0]).toMatchObject({
          id: review.id,
          projectPath: mainRoot,
          path: 'b.ts',
          startLine: 2,
          endLine: 2,
          text: 'two',
        })
        const prompt = fileQuoteMod.formatFileReviewsPrompt(updatedReviews)
        expect(prompt).toContain('`b.ts#L2`')
        expect(prompt).not.toContain('`a.ts#L2`')
        expect(reviewActionsMod.reviewDockRowLabels(updatedReviews[0]!).title).toBe('b.ts#L2')

        expect(fileReviewsMod.getReviewDraft(panel, 'b.ts', 3, 3)).toBe('DRAFT')
        // Newly created a.ts must not inherit ghost DRAFT from the renamed file.
        expect(fileReviewsMod.getReviewDraft(panel, 'a.ts', 3, 3)).toBe('')

        // Other project's review & draft remain completely untouched.
        expect(fileReviewsMod.reviewsOf(otherPanel)[0]?.path).toBe('a.ts')
        expect(fileReviewsMod.getReviewDraft(otherPanel, 'a.ts', 3, 3)).toBe('OTHER DRAFT')

        // 2. Renaming a parent directory (dirA -> dirB) remaps reviews & drafts even when the tab is closed,
        // while leaving sibling dirA2 untouched.
        fileReviewsMod.addFileReview(panel, {
          projectPath: mainRoot,
          path: 'dirA/sub/x.ts',
          startLine: 4,
          endLine: 5,
          text: 'nested',
          comment: 'Nested review',
        })
        fileReviewsMod.setReviewDraft(panel, 'dirA/sub/x.ts', 6, 6, 'NESTED DRAFT')
        fileReviewsMod.setReviewDraft(panel, 'dirA2/sub/x.ts', 6, 6, 'SIBLING DRAFT')

        expect(await opsMod.renameEntry(mainRoot, 'dirA', 'dirB')).toBe(true)
        expect(fileReviewsMod.reviewsOf(panel).map((item) => item.path)).toEqual([
          'b.ts',
          'dirB/sub/x.ts',
        ])
        expect(fileReviewsMod.getReviewDraft(panel, 'dirB/sub/x.ts', 6, 6)).toBe('NESTED DRAFT')
        expect(fileReviewsMod.getReviewDraft(panel, 'dirA/sub/x.ts', 6, 6)).toBe('')
        expect(fileReviewsMod.getReviewDraft(panel, 'dirA2/sub/x.ts', 6, 6)).toBe('SIBLING DRAFT')

        // 3. Multi-root isolation: attached folder root vs primary project root sharing the same relative path.
        const attachedTabId = multiRootMod.rootFileTabId(mainRoot, attachedRoot, 'dirB/sub/x.ts')
        filesMod.openFile(mainRoot, 'dirB/sub/x.ts', null, { fromPanel: true, root: attachedRoot })
        await flushMicrotasks()
        fileReviewsMod.addFileReview(panel, {
          projectPath: mainRoot,
          root: attachedRoot,
          path: 'dirB/sub/x.ts',
          startLine: 1,
          endLine: 1,
          text: 'attached line',
          comment: 'Attached review',
        })
        fileReviewsMod.setReviewDraft(panel, attachedTabId, 2, 2, 'ATTACHED DRAFT')

        // Moving dirB in mainRoot must not alter attachedRoot's review or draft.
        expect(await opsMod.moveEntries(mainRoot, ['dirB'], 'pkg')).toEqual(['pkg/dirB'])
        expect(fileReviewsMod.getReviewDraft(panel, 'pkg/dirB/sub/x.ts', 6, 6)).toBe('NESTED DRAFT')
        expect(fileReviewsMod.getReviewDraft(panel, attachedTabId, 2, 2)).toBe('ATTACHED DRAFT')
        expect(
          fileReviewsMod.reviewsOf(panel).find((item) => item.root === attachedRoot)?.path,
        ).toBe('dirB/sub/x.ts')

        // Renaming dirB -> dirC in attachedRoot updates attachedRoot's tab, review, and draft only.
        expect(await opsMod.renameEntry(attachedRoot, 'dirB', 'dirC')).toBe(true)
        const movedAttachedTabId = multiRootMod.rootFileTabId(
          mainRoot,
          attachedRoot,
          'dirC/sub/x.ts',
        )
        expect(
          fileReviewsMod.reviewsOf(panel).find((item) => item.root === attachedRoot)?.path,
        ).toBe('dirC/sub/x.ts')
        expect(fileReviewsMod.getReviewDraft(panel, movedAttachedTabId, 2, 2)).toBe(
          'ATTACHED DRAFT',
        )
        expect(fileReviewsMod.getReviewDraft(panel, attachedTabId, 2, 2)).toBe('')
        expect(
          filesMod.useFilesStore
            .getState()
            .open[mainRoot]?.some(
              (f) => f.path === movedAttachedTabId && f.relativePath === 'dirC/sub/x.ts',
            ),
        ).toBe(true)

        // 4. Deleting a parent folder removes pending reviews (clearing hovered) and inline drafts under it
        // so recreated files never show ghost drafts or stale badges.
        const pkgReview = fileReviewsMod
          .reviewsOf(panel)
          .find((item) => !item.root && item.path === 'pkg/dirB/sub/x.ts')!
        fileReviewsMod.hoverFileReview(pkgReview.id)
        expect(await opsMod.deleteEntries(mainRoot, ['pkg'], false)).toBe('done')
        expect(fileReviewsMod.useFileReviewsStore.getState().hovered).toBeNull()
        expect(fileReviewsMod.getReviewDraft(panel, 'pkg/dirB/sub/x.ts', 6, 6)).toBe('')
        expect(
          fileReviewsMod
            .reviewsOf(panel)
            .some((item) => !item.root && item.path.startsWith('pkg/')),
        ).toBe(false)
        // Sibling and unrelated reviews/drafts stay intact.
        expect(fileReviewsMod.getReviewDraft(panel, 'b.ts', 3, 3)).toBe('DRAFT')
        expect(fileReviewsMod.getReviewDraft(panel, movedAttachedTabId, 2, 2)).toBe(
          'ATTACHED DRAFT',
        )
      } finally {
        fileReviewsMod.clearFileReviewsSession(panel)
        fileReviewsMod.clearFileReviewsSession(otherPanel)
      }
    })

    it('does not invoke files.rename when committing an unchanged leading-space filename (#7238)', async () => {
      const { resolveTreeEditTarget } = await import('@shared/files')
      const opsMod = await import('@renderer/features/files/operations')

      const projectPath = '/workspace/proj-7238'
      hostMock.mockImplementation((method: string) => {
        if (method === 'files.rename') return Promise.resolve(undefined)
        if (method === 'files.list') {
          return Promise.resolve({ paths: [' hello.txt'], folders: [], truncated: false })
        }
        throw new Error(`unexpected method ${method}`)
      })

      const commitRename = async (currentPath: string, rawInput: string): Promise<boolean> => {
        const target = resolveTreeEditTarget(rawInput, { kind: 'rename', path: currentPath })
        if (target.kind !== 'path') return false
        return opsMod.renameEntry(projectPath, currentPath, target.path)
      }

      // Unchanged blur or Enter on ' hello.txt' and ' plain.txt' never issues files.rename.
      hostMock.mockClear()
      expect(await commitRename(' hello.txt', ' hello.txt')).toBe(false)
      expect(await commitRename(' plain.txt', ' plain.txt')).toBe(false)
      expect(await commitRename('sub/ hello.txt', ' hello.txt')).toBe(false)
      expect(await commitRename(' hello.txt', '   ')).toBe(false)
      expect(hostMock).not.toHaveBeenCalled()

      // Explicitly editing ' hello.txt' to 'hello.txt' renames it on disk.
      expect(await commitRename(' hello.txt', 'hello.txt')).toBe(true)
      expect(hostMock).toHaveBeenCalledWith('files.rename', {
        projectPath,
        from: ' hello.txt',
        to: 'hello.txt',
      })
    })
  })

  describe('agents store load lifecycle and onboarding retry/skip recovery (#7193)', () => {
    const makeRunnableAgent = (id: AgentId, overrides: Record<string, unknown> = {}): AgentStatus =>
      ({
        id,
        harnessId: id,
        name: id === 'codex' ? 'Codex' : 'Claude Code',
        harnessName: id === 'codex' ? 'Codex' : 'Claude Code',
        isDefault: true,
        registered: true,
        state: 'ready',
        installed: true,
        disabled: false,
        hidden: false,
        signIn: 'signed-in',
        limits: [],
        update: null,
        cli: null,
        task: null,
        ...overrides,
      }) as unknown as AgentStatus

    const makeEnvironment = (resolvedAt = 1_700_000_000_000) => ({
      resolvedAt,
      path: '/usr/local/bin:/usr/bin',
      shell: '/bin/zsh',
      node: null,
      npm: null,
      brew: null,
      bun: null,
      uv: null,
    })

    it('tracks idle, loading, failed, and loaded (including empty list) without conflating environment failures or stale refreshes', async () => {
      const { createAgentsStore } = await import('./agents')

      const list1 = deferred<AgentStatus[]>()
      const env1 = deferred<ReturnType<typeof makeEnvironment>>()
      const list2 = deferred<AgentStatus[]>()
      const env2 = deferred<ReturnType<typeof makeEnvironment>>()
      const list3 = deferred<AgentStatus[]>()
      const env3 = deferred<ReturnType<typeof makeEnvironment>>()
      let listCalls = 0
      let envCalls = 0

      const request = vi.fn((method: string) => {
        if (method === 'agents.list') {
          listCalls += 1
          if (listCalls === 1) return list1.promise
          if (listCalls === 2) return list2.promise
          if (listCalls === 3) return list3.promise
          return Promise.reject(new Error('background list failed'))
        }
        if (method === 'agents.environment') {
          envCalls += 1
          if (envCalls === 1) return env1.promise
          if (envCalls === 2) return env2.promise
          if (envCalls === 3) return env3.promise
          return Promise.resolve(makeEnvironment(400))
        }
        throw new Error(`unexpected method ${method}`)
      })

      const store = createAgentsStore(request as never)

      // Initial idle state before any read starts.
      expect(store.getState()).toMatchObject({
        loaded: false,
        loadStatus: 'idle',
        loadError: null,
      })

      // First refresh: environment succeeds while agents.list fails.
      const p1 = store.getState().refresh()
      expect(store.getState()).toMatchObject({
        loaded: false,
        loadStatus: 'loading',
        loadError: null,
      })

      const firstEnv = makeEnvironment(100)
      env1.resolve(firstEnv)
      await flushMicrotasks()
      expect(store.getState().environment).toEqual(firstEnv)
      expect(store.getState().loadStatus).toBe('loading')

      list1.reject(new Error('agents.list timeout'))
      await expect(p1).rejects.toThrow('agents.list timeout')
      expect(store.getState()).toMatchObject({
        loaded: false,
        loadStatus: 'failed',
        loadError: 'agents.list timeout',
        environment: firstEnv,
      })

      // Overlapping refresh guard: if refresh #3 starts before #2 settles, a late rejection from #2
      // must not overwrite #3's loading or loaded state.
      const p2 = store.getState().refresh()
      expect(store.getState()).toMatchObject({
        loaded: false,
        loadStatus: 'loading',
        loadError: null,
      })
      const p3 = store.getState().refresh()

      list2.reject(new Error('stale failure'))
      env2.resolve(makeEnvironment(200))
      await expect(p2).rejects.toThrow('stale failure')
      expect(store.getState()).toMatchObject({
        loaded: false,
        loadStatus: 'loading',
        loadError: null,
      })

      // Refresh #3 succeeds with an empty list even though its environment read fails:
      // empty list is distinct from failed/loading and environment failure does not flip loadStatus.
      list3.resolve([])
      env3.reject(new Error('env probe failed'))
      await expect(p3).rejects.toThrow('env probe failed')
      expect(store.getState()).toMatchObject({
        loaded: true,
        loadStatus: 'loaded',
        loadError: null,
        order: [],
      })

      // Once loaded, a subsequent background agents.list failure keeps the loaded list intact.
      const p4 = store.getState().refresh()
      expect(store.getState().loadStatus).toBe('loaded')
      await expect(p4).rejects.toThrow('background list failed')
      expect(store.getState()).toMatchObject({
        loaded: true,
        loadStatus: 'loaded',
        loadError: null,
      })
    })

    it('exposes Retry and Skip on initial agents.list failure, recovers on Retry, and auto-retries on Back -> Forward', async () => {
      const { createAgentsStore } = await import('./agents')
      const {
        loadOnboardingAgents,
        resolveOnboardingAgentsStep,
        selectOnboardingAgents,
        shouldLoadOnboardingAgents,
      } = await import('@renderer/features/onboarding/agents-step')

      const readStep = (store: ReturnType<typeof createAgentsStore>) => {
        const s = store.getState()
        return resolveOnboardingAgentsStep(
          s.loaded,
          s.loadStatus,
          s.loadError,
          selectOnboardingAgents(s),
        )
      }

      const list1 = deferred<AgentStatus[]>()
      const list2 = deferred<AgentStatus[]>()
      const list3 = deferred<AgentStatus[]>()
      let listCalls = 0

      const request = vi.fn((method: string) => {
        if (method === 'agents.list') {
          listCalls += 1
          if (listCalls === 1) return list1.promise
          if (listCalls === 2) return list2.promise
          return list3.promise
        }
        if (method === 'agents.environment') return Promise.resolve(makeEnvironment())
        throw new Error(`unexpected method ${method}`)
      })

      const store = createAgentsStore(request as never)
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        // 1. Bootstrap starts agents.list; entering the Agents step while in flight does not duplicate it.
        const bootstrapRead = store
          .getState()
          .refresh()
          .catch(() => {})
        expect(listCalls).toBe(1)
        expect(readStep(store)).toMatchObject({
          phase: 'loading',
          canRetry: false,
          canSkip: false,
          canStart: false,
        })
        expect(await loadOnboardingAgents(store)).toBe(false)
        expect(listCalls).toBe(1)

        // 2. Initial agents.list fails while environment succeeded -> failed phase enables Retry and Skip.
        list1.reject(new Error('host unavailable'))
        await bootstrapRead
        expect(readStep(store)).toMatchObject({
          phase: 'failed',
          error: 'host unavailable',
          canRetry: true,
          canSkip: true,
          canStart: false,
        })

        // 3. Skip fallback is actionable while in failed state.
        let finished = false
        if (readStep(store).canSkip) finished = true
        expect(finished).toBe(true)

        // 4. Clicking Retry while backend still fails coalesces concurrent clicks and returns to failed.
        const retry1 = loadOnboardingAgents(store)
        expect(listCalls).toBe(2)
        expect(readStep(store)).toMatchObject({
          phase: 'loading',
          canRetry: false,
          canSkip: false,
          canStart: false,
        })
        // Duplicate click while loading is ignored.
        expect(await loadOnboardingAgents(store)).toBe(false)
        expect(listCalls).toBe(2)

        list2.reject(new Error('still failing'))
        expect(await retry1).toBe(true)
        expect(readStep(store)).toMatchObject({
          phase: 'failed',
          error: 'still failing',
          canRetry: true,
          canSkip: true,
          canStart: false,
        })

        // 5. Backend recovers; clicking Retry recovers to ready and enables Start.
        const retry2 = loadOnboardingAgents(store)
        expect(listCalls).toBe(3)
        list3.resolve([makeRunnableAgent('codex'), makeRunnableAgent('fake-agent')])
        expect(await retry2).toBe(true)
        expect(readStep(store)).toMatchObject({
          phase: 'ready',
          error: null,
          canRetry: false,
          canSkip: false,
          canStart: true,
        })
        expect(readStep(store).agents.map((a) => a.id)).toEqual(['codex'])
        expect(shouldLoadOnboardingAgents(store.getState())).toBe(false)
      } finally {
        warnSpy.mockRestore()
      }
    })

    it('auto-retries when re-entering onboarding Agents step after Back -> Forward and handles empty-list recovery and idle direct entry', async () => {
      const { createAgentsStore } = await import('./agents')
      const { loadOnboardingAgents, resolveOnboardingAgentsStep, selectOnboardingAgents } =
        await import('@renderer/features/onboarding/agents-step')

      const readStep = (store: ReturnType<typeof createAgentsStore>) => {
        const s = store.getState()
        return resolveOnboardingAgentsStep(
          s.loaded,
          s.loadStatus,
          s.loadError,
          selectOnboardingAgents(s),
        )
      }

      let mode: 'fail' | 'empty' | 'ready' = 'fail'
      let listCalls = 0
      const request = vi.fn((method: string) => {
        if (method === 'agents.list') {
          listCalls += 1
          if (mode === 'fail') return Promise.reject(new Error('temporary outage'))
          if (mode === 'empty') return Promise.resolve([])
          return Promise.resolve([makeRunnableAgent('claude-code')])
        }
        if (method === 'agents.environment') return Promise.resolve(makeEnvironment())
        throw new Error(`unexpected method ${method}`)
      })

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        // Scenario A: idle direct entry triggers initial load; failure -> Back -> Forward after recovery.
        const store = createAgentsStore(request as never)
        expect(readStep(store).phase).toBe('loading')

        // Entering Agents step from idle initiates attempt #1 (which fails).
        expect(await loadOnboardingAgents(store)).toBe(true)
        expect(listCalls).toBe(1)
        expect(readStep(store)).toMatchObject({
          phase: 'failed',
          error: 'temporary outage',
          canRetry: true,
          canSkip: true,
          canStart: false,
        })

        // User goes Back, backend recovers with an empty list, user goes Forward -> re-entering retries.
        mode = 'empty'
        expect(await loadOnboardingAgents(store)).toBe(true)
        expect(listCalls).toBe(2)
        expect(readStep(store)).toMatchObject({
          phase: 'empty',
          error: null,
          canRetry: false,
          canSkip: true,
          canStart: false,
        })

        // Re-entering once loaded does not fire redundant requests.
        expect(await loadOnboardingAgents(store)).toBe(false)
        expect(listCalls).toBe(2)

        // Scenario B: Back -> Forward recovery directly to runnable agents.
        const store2 = createAgentsStore(request as never)
        mode = 'fail'
        await store2
          .getState()
          .refresh()
          .catch(() => {})
        expect(listCalls).toBe(3)
        expect(readStep(store2).phase).toBe('failed')

        mode = 'ready'
        expect(await loadOnboardingAgents(store2)).toBe(true)
        expect(listCalls).toBe(4)
        expect(readStep(store2)).toMatchObject({
          phase: 'ready',
          error: null,
          canRetry: false,
          canSkip: false,
          canStart: true,
        })
      } finally {
        warnSpy.mockRestore()
      }
    })
  })

  describe('PanoramaView remote routine stop routing (#7149)', () => {
    interface HookEffectSlot {
      deps: readonly unknown[] | undefined
      create: () => void | (() => void)
      cleanup?: (() => void) | void
    }

    interface HookSubSlot {
      unsubscribe?: () => void
    }

    interface HookInstance {
      cursor: number
      states: unknown[]
      effects: (HookEffectSlot | undefined)[]
      pendingEffects: number[]
      subs: Map<number, HookSubSlot>
      mounted: boolean
      inRender: boolean
      needsRerender: boolean
      renderFn: () => unknown
      lastResult: unknown
    }

    interface ReactEl {
      type: unknown
      key?: string | null
      props: Record<string, unknown>
    }

    let activeHook: HookInstance | null = null

    function depsChanged(
      prev: readonly unknown[] | undefined,
      next: readonly unknown[] | undefined,
    ): boolean {
      if (!prev || !next || prev.length !== next.length) return true
      for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true
      return false
    }

    function flushHookEffects(inst: HookInstance): void {
      const queue = inst.pendingEffects.splice(0)
      for (const idx of queue) {
        const slot = inst.effects[idx]
        if (!slot) continue
        if (typeof slot.cleanup === 'function') slot.cleanup()
        slot.cleanup = slot.create()
      }
    }

    function runHookRender<T>(inst: HookInstance): T {
      let guard = 0
      do {
        if (++guard > 25) throw new Error('Too many synchronous re-renders in test hook harness')
        inst.needsRerender = false
        inst.cursor = 0
        const prev = activeHook
        activeHook = inst
        inst.inRender = true
        try {
          inst.lastResult = inst.renderFn()
        } finally {
          inst.inRender = false
          activeHook = prev
        }
      } while (inst.needsRerender && inst.mounted)
      flushHookEffects(inst)
      return inst.lastResult as T
    }

    function mountComponent<T>(renderFn: () => T) {
      const inst: HookInstance = {
        cursor: 0,
        states: [],
        effects: [],
        pendingEffects: [],
        subs: new Map(),
        mounted: true,
        inRender: false,
        needsRerender: false,
        renderFn,
        lastResult: undefined,
      }
      runHookRender<T>(inst)
      return {
        get current(): T {
          return inst.lastResult as T
        },
        unmount(): void {
          inst.mounted = false
          for (const sub of inst.subs.values()) sub.unsubscribe?.()
          inst.subs.clear()
          for (const slot of inst.effects) {
            if (typeof slot?.cleanup === 'function') slot.cleanup()
          }
          inst.effects.length = 0
        },
      }
    }

    function isReactEl(node: unknown): node is ReactEl {
      return (
        typeof node === 'object' &&
        node !== null &&
        'type' in node &&
        'props' in node &&
        typeof (node as { props: unknown }).props === 'object' &&
        (node as { props: unknown }).props !== null
      )
    }

    function collectElements(
      node: unknown,
      match: (el: ReactEl) => boolean,
      out: ReactEl[] = [],
    ): ReactEl[] {
      if (Array.isArray(node)) {
        for (const child of node) collectElements(child, match, out)
        return out
      }
      if (!isReactEl(node)) return out
      if (match(node)) out.push(node)
      if ('children' in node.props) collectElements(node.props.children, match, out)
      return out
    }

    function installReactHarnessMocks(): void {
      vi.doMock('react', async () => {
        const actual = await vi.importActual<typeof import('react')>('react')
        const mocked = {
          ...actual,
          useContext: (ctx: { _currentValue?: unknown }) => {
            if (!activeHook) return actual.useContext(ctx as never)
            return ctx._currentValue ?? null
          },
          useState: <T>(initial: T | (() => T)) => {
            const inst = activeHook
            if (!inst) return actual.useState(initial)
            const idx = inst.cursor++
            if (!(idx in inst.states)) {
              inst.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial
            }
            const setState = (next: T | ((prev: T) => T)): void => {
              if (!inst.mounted) return
              const prev = inst.states[idx] as T
              const value = typeof next === 'function' ? (next as (prev: T) => T)(prev) : next
              if (Object.is(prev, value)) return
              inst.states[idx] = value
              if (inst.inRender) inst.needsRerender = true
              else runHookRender(inst)
            }
            return [inst.states[idx] as T, setState] as const
          },
          useRef: <T>(initial: T) => {
            const inst = activeHook
            if (!inst) return actual.useRef(initial)
            const idx = inst.cursor++
            if (!(idx in inst.states)) inst.states[idx] = { current: initial }
            return inst.states[idx] as { current: T }
          },
          useMemo: <T>(factory: () => T, deps?: readonly unknown[]) => {
            const inst = activeHook
            if (!inst) return actual.useMemo(factory, deps as never)
            const idx = inst.cursor++
            const prev = inst.states[idx] as { value: T; deps?: readonly unknown[] } | undefined
            if (!prev || depsChanged(prev.deps, deps)) {
              const value = factory()
              inst.states[idx] = { value, deps }
              return value
            }
            return prev.value
          },
          useCallback: <T extends (...args: never[]) => unknown>(
            fn: T,
            deps?: readonly unknown[],
          ) => {
            const inst = activeHook
            if (!inst) return actual.useCallback(fn, deps as never)
            const idx = inst.cursor++
            const prev = inst.states[idx] as { value: T; deps?: readonly unknown[] } | undefined
            if (!prev || depsChanged(prev.deps, deps)) {
              inst.states[idx] = { value: fn, deps }
              return fn
            }
            return prev.value
          },
          useEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
            const inst = activeHook
            if (!inst) {
              actual.useEffect(create, deps)
              return
            }
            const idx = inst.cursor++
            const prev = inst.effects[idx]
            if (!prev || depsChanged(prev.deps, deps)) {
              inst.effects[idx] = { deps, create, cleanup: prev?.cleanup }
              inst.pendingEffects.push(idx)
            }
          },
          useLayoutEffect: (create: () => void | (() => void), deps?: readonly unknown[]) => {
            const inst = activeHook
            if (!inst) {
              actual.useLayoutEffect(create, deps)
              return
            }
            const idx = inst.cursor++
            const prev = inst.effects[idx]
            if (!prev || depsChanged(prev.deps, deps)) {
              inst.effects[idx] = { deps, create, cleanup: prev?.cleanup }
              inst.pendingEffects.push(idx)
            }
          },
          useSyncExternalStore: <T>(
            subscribe: (onStoreChange: () => void) => () => void,
            getSnapshot: () => T,
          ): T => {
            const inst = activeHook
            if (!inst) return actual.useSyncExternalStore(subscribe, getSnapshot)
            const idx = inst.cursor++
            if (!inst.subs.has(idx)) {
              const slot: HookSubSlot = {}
              slot.unsubscribe = subscribe(() => {
                if (inst.mounted && !inst.inRender) runHookRender(inst)
              })
              inst.subs.set(idx, slot)
            }
            return getSnapshot()
          },
        }
        return { ...mocked, default: mocked }
      })

      vi.doMock('zustand', async () => {
        const actual = await vi.importActual<typeof import('zustand')>('zustand')
        const { createStore } =
          await vi.importActual<typeof import('zustand/vanilla')>('zustand/vanilla')
        const makeStore = <T>(initializer: import('zustand/vanilla').StateCreator<T>) => {
          const store = createStore<T>()(initializer)
          const useBound = <U = T>(selector?: (state: T) => U): U => {
            const inst = activeHook
            if (!inst) return (selector ? selector(store.getState()) : store.getState()) as U
            const idx = inst.cursor++
            if (!inst.subs.has(idx)) {
              const slot: HookSubSlot = {}
              slot.unsubscribe = store.subscribe(() => {
                if (inst.mounted && !inst.inRender) runHookRender(inst)
              })
              inst.subs.set(idx, slot)
            }
            return (selector ? selector(store.getState()) : store.getState()) as U
          }
          return Object.assign(useBound, store)
        }
        return {
          ...actual,
          create: <T>(initializer?: import('zustand/vanilla').StateCreator<T>) =>
            initializer ? makeStore(initializer) : makeStore,
        }
      })

      vi.doMock('zustand/react/shallow', () => ({
        useShallow: <T, U>(selector: (state: T) => U) => selector,
      }))

      vi.doMock('react-i18next', async () => {
        const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next')
        return {
          ...actual,
          useTranslation: () => ({
            t: (key: string, opts?: Record<string, unknown>) =>
              opts ? `${key}:${JSON.stringify(opts)}` : key,
            i18n: { language: 'en' },
          }),
        }
      })
    }

    afterEach(() => {
      activeHook = null
      vi.doUnmock('react')
      vi.doUnmock('zustand')
      vi.doUnmock('zustand/react/shallow')
      vi.doUnmock('react-i18next')
    })

    const makeRunningRoutine = (
      id: string,
      name: string,
      runId: string,
      projectPath: string | null,
      status: 'starting' | 'running' = 'starting',
    ): RoutineView => ({
      id,
      name,
      enabled: true,
      prompt: 'Check status',
      projectPath,
      agentId: 'claude-code',
      options: [],
      trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: 1000 } },
      scope: { level: 'read', web: false },
      timeLimitMinutes: 30,
      keptRunSessions: 10,
      createdAt: 1000,
      updatedAt: 2000,
      checkedThrough: 1500,
      state: 'on',
      nextRunAt: null,
      pause: null,
      activeRun: {
        id: runId,
        routineId: id,
        trigger: 'manual',
        scheduledFor: null,
        count: 1,
        status,
        reason: null,
        sessionId: null,
        startedAt: 2000,
        endedAt: null,
        workingMs: 0,
        stopReason: null,
        error: null,
        output: null,
        usage: null,
        changedFiles: [],
        seen: false,
      },
      lastRun: null,
      unseen: { failed: 0, ended: 0 },
      runs: 1,
      sessions: 0,
    })

    it('routes routine stop requests from PanoramaView to the routine owning host and matches cancelRun', async () => {
      installReactHarnessMocks()
      Object.assign(window, {
        setInterval: globalThis.setInterval.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis),
      })

      const { onHost } = await import('@renderer/lib/host-paths')
      const hostsMod = await import('./hosts')
      const routinesMod = await import('./routines')
      const { usePanoramaLiveJobs } = await import('@renderer/features/overview/use-overview')
      const { PanoramaView } = await import('@renderer/features/overview/panorama-view')

      const remoteHostId = 'b'.repeat(32)
      hostsMod.useHostsStore.setState({
        status: {
          self: {
            id: 'self',
            deviceId: 'dev-self',
            name: 'MacBook',
            platform: 'darwin',
            version: '0.1.88',
          },
          hosts: [
            {
              id: remoteHostId,
              name: 'Linux Worker',
              platform: 'linux',
              version: '0.1.88',
              features: [],
              connection: { state: 'online', relay: 'self' },
            },
          ],
        } as never,
      })

      hostMock.mockResolvedValue(undefined)
      hostAtMock.mockImplementation(async (_hostId: string | null, method: string) => {
        if (method === 'host.load.watch') {
          return {
            load: {
              at: Date.now(),
              cpu: { percent: 12 },
              memory: { used: 100, total: 1000 },
            },
          }
        }
        if (method === 'artifacts.list' || method === 'artifacts.hidden') return []
        return undefined
      })

      const remoteRoutine = makeRunningRoutine(
        'r-remote-proj',
        'Remote Nightly Check',
        'run-remote-starting',
        onHost(remoteHostId, '/work/remote-repo'),
        'starting',
      )
      const remoteScratchRoutine = makeRunningRoutine(
        'r-remote-scratch',
        'Remote Scratch Job',
        'run-remote-scratch',
        null,
        'running',
      )
      const localRoutine = makeRunningRoutine(
        'r-local-proj',
        'Local Health Check',
        'run-local-running',
        '/work/local-repo',
        'running',
      )

      routinesMod.useRoutinesStore.getState().receive(remoteRoutine, remoteHostId)
      routinesMod.useRoutinesStore.getState().receive(remoteScratchRoutine, remoteHostId)
      routinesMod.useRoutinesStore.getState().receive(localRoutine, null)

      const jobsHook = mountComponent(() => usePanoramaLiveJobs(null))
      const liveJobs = jobsHook.current
      const jobByRoutine = new Map(liveJobs.map((j) => [j.targetId, j]))
      expect(jobByRoutine.get('r-remote-proj')).toMatchObject({
        kind: 'routine',
        targetId: 'r-remote-proj',
        runId: 'run-remote-starting',
        hostId: remoteHostId,
        canStop: true,
      })
      expect(jobByRoutine.get('r-remote-scratch')).toMatchObject({
        kind: 'routine',
        targetId: 'r-remote-scratch',
        runId: 'run-remote-scratch',
        hostId: remoteHostId,
        canStop: true,
      })
      expect(jobByRoutine.get('r-local-proj')).toMatchObject({
        kind: 'routine',
        targetId: 'r-local-proj',
        runId: 'run-local-running',
        hostId: null,
        canStop: true,
      })

      const view = mountComponent(() =>
        PanoramaView({
          hostFilter: null,
          loading: false,
          reviewCounts: { blocking: 0, delivery: 0, failure: 0, total: 0 },
          liveJobs,
          onGoToReview: () => {},
        }),
      )

      const findStopButtonFor = (jobId: string): ReactEl => {
        const rows = collectElements(
          view.current,
          (el) => el.type === 'div' && el.props.className === 'k-ov-live-row' && el.key === jobId,
        )
        expect(rows).toHaveLength(1)
        const buttons = collectElements(
          rows[0]!,
          (el) => el.props.children === 'workbench.panorama.live.stop',
        )
        expect(buttons).toHaveLength(1)
        return buttons[0]!
      }

      try {
        hostMock.mockClear()
        hostAtMock.mockClear()

        // 1. Stopping a remote project routine routes routines.cancelRun to remoteHostId.
        const remoteStopBtn = findStopButtonFor(jobByRoutine.get('r-remote-proj')!.id)
        ;(remoteStopBtn.props.onClick as () => void)()
        await flushMicrotasks()

        const cancelCallsAfterRemote = hostAtMock.mock.calls.filter(
          (call) => call[1] === 'routines.cancelRun',
        )
        expect(cancelCallsAfterRemote).toEqual([
          [remoteHostId, 'routines.cancelRun', { runId: 'run-remote-starting' }],
        ])
        expect(hostMock.mock.calls.filter((call) => call[0] === 'routines.cancelRun')).toHaveLength(
          0,
        )

        // 2. Stopping a remote scratch routine (projectPath: null) also routes to remoteHostId.
        hostAtMock.mockClear()
        const remoteScratchStopBtn = findStopButtonFor(jobByRoutine.get('r-remote-scratch')!.id)
        ;(remoteScratchStopBtn.props.onClick as () => void)()
        await flushMicrotasks()

        expect(hostAtMock.mock.calls.filter((call) => call[1] === 'routines.cancelRun')).toEqual([
          [remoteHostId, 'routines.cancelRun', { runId: 'run-remote-scratch' }],
        ])

        // 3. Stopping a local routine routes routines.cancelRun to null (this computer).
        hostAtMock.mockClear()
        const localStopBtn = findStopButtonFor(jobByRoutine.get('r-local-proj')!.id)
        ;(localStopBtn.props.onClick as () => void)()
        await flushMicrotasks()

        expect(hostAtMock.mock.calls.filter((call) => call[1] === 'routines.cancelRun')).toEqual([
          [null, 'routines.cancelRun', { runId: 'run-local-running' }],
        ])

        // 4. Matches RoutinePage's store entry point for the same remote run.
        hostAtMock.mockClear()
        await routinesMod.useRoutinesStore
          .getState()
          .cancelRun(remoteRoutine.id, remoteRoutine.activeRun!.id)
        expect(hostAtMock.mock.calls.filter((call) => call[1] === 'routines.cancelRun')).toEqual([
          [remoteHostId, 'routines.cancelRun', { runId: 'run-remote-starting' }],
        ])

        // 5. Remote cancel failures surface via toast and release busy state for retry.
        hostAtMock.mockImplementationOnce(async (_hostId: string | null, method: string) => {
          if (method === 'routines.cancelRun') throw new Error('Remote host busy')
          return undefined
        })
        toastMock.mockClear()
        hostAtMock.mockClear()
        ;(findStopButtonFor(jobByRoutine.get('r-remote-proj')!.id).props.onClick as () => void)()
        await flushMicrotasks()

        expect(toastMock).toHaveBeenCalledWith('Remote host busy')
        expect(hostAtMock.mock.calls.filter((call) => call[1] === 'routines.cancelRun')).toEqual([
          [remoteHostId, 'routines.cancelRun', { runId: 'run-remote-starting' }],
        ])

        hostAtMock.mockClear()
        ;(findStopButtonFor(jobByRoutine.get('r-remote-proj')!.id).props.onClick as () => void)()
        await flushMicrotasks()

        expect(hostAtMock.mock.calls.filter((call) => call[1] === 'routines.cancelRun')).toEqual([
          [remoteHostId, 'routines.cancelRun', { runId: 'run-remote-starting' }],
        ])
      } finally {
        view.unmount()
        jobsHook.unmount()
      }
    })

    it('tracks live job and upcoming routine actions independently per row in PanoramaView (#7151)', async () => {
      installReactHarnessMocks()
      Object.assign(window, {
        setInterval: globalThis.setInterval.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis),
      })

      const routinesMod = await import('./routines')
      const { PanoramaView } = await import('@renderer/features/overview/panorama-view')

      const now = Date.now()
      const makeIdleRoutine = (id: string, name: string, nextRunAt: number): RoutineView => ({
        id,
        name,
        enabled: true,
        prompt: 'Run check',
        projectPath: '/work/repo',
        agentId: 'claude-code',
        options: [],
        trigger: { kind: 'schedule', schedule: { kind: 'every', minutes: 60, from: 1000 } },
        scope: { level: 'read', web: false },
        timeLimitMinutes: 30,
        keptRunSessions: 10,
        createdAt: 1000,
        updatedAt: 2000,
        checkedThrough: 1500,
        state: 'on',
        nextRunAt,
        pause: null,
        activeRun: null,
        lastRun: null,
        unseen: { failed: 0, ended: 0 },
        runs: 0,
        sessions: 0,
      })

      routinesMod.useRoutinesStore
        .getState()
        .receive(makeIdleRoutine('rt-idle-1', 'Nightly Lint', now + 10 * 60_000), null)
      routinesMod.useRoutinesStore
        .getState()
        .receive(makeIdleRoutine('rt-idle-2', 'Weekly Audit', now + 20 * 60_000), null)

      const cancelJob1 = deferred<void>()
      const cancelJob2 = deferred<void>()
      const resumeJob3 = deferred<void>()
      const runNow1 = deferred<RoutineView['activeRun']>()
      const runNow2 = deferred<RoutineView['activeRun']>()

      hostMock.mockImplementation((method: string, params?: unknown) => {
        if (method === 'sessions.cancel') {
          const sid = (params as { sessionId?: string })?.sessionId
          if (sid === 'sess-live-1') return cancelJob1.promise
          if (sid === 'sess-live-2') return cancelJob2.promise
        }
        if (method === 'sessions.resumeInterrupted') {
          const sid = (params as { sessionId?: string })?.sessionId
          if (sid === 'sess-paused-3') return resumeJob3.promise
        }
        if (method === 'routines.runNow') {
          const rid = (params as { routineId?: string })?.routineId
          if (rid === 'rt-idle-1') return runNow1.promise
          if (rid === 'rt-idle-2') return runNow2.promise
        }
        return Promise.resolve(undefined)
      })
      hostAtMock.mockImplementation(async (_hostId: string | null, method: string) => {
        if (method === 'host.load.watch') {
          return {
            load: {
              at: Date.now(),
              cpu: { percent: 15 },
              memory: { used: 100, total: 1000 },
            },
          }
        }
        if (method === 'artifacts.list' || method === 'artifacts.hidden') return []
        return undefined
      })

      const liveJobs: import('@renderer/features/overview/use-overview').PanoramaLiveJob[] = [
        {
          id: 'session:sess-live-1',
          kind: 'session',
          targetId: 'sess-live-1',
          sessionId: 'sess-live-1',
          runId: null,
          botId: null,
          agentId: 'claude-code',
          agentHostId: null,
          taskId: null,
          projectPath: '/work/repo',
          projectLabel: 'repo',
          hostId: null,
          title: 'First live job',
          stepBadge: 'Session',
          shimmer: 'Working',
          startedAt: now - 5_000,
          state: 'running',
          canStop: true,
          canCancel: false,
          canResume: false,
        },
        {
          id: 'session:sess-live-2',
          kind: 'session',
          targetId: 'sess-live-2',
          sessionId: 'sess-live-2',
          runId: null,
          botId: null,
          agentId: 'claude-code',
          agentHostId: null,
          taskId: null,
          projectPath: '/work/repo',
          projectLabel: 'repo',
          hostId: null,
          title: 'Second live job',
          stepBadge: 'Session',
          shimmer: 'Working',
          startedAt: now - 4_000,
          state: 'running',
          canStop: true,
          canCancel: false,
          canResume: false,
        },
        {
          id: 'session:sess-paused-3',
          kind: 'session',
          targetId: 'sess-paused-3',
          sessionId: 'sess-paused-3',
          runId: null,
          botId: null,
          agentId: 'claude-code',
          agentHostId: null,
          taskId: null,
          projectPath: '/work/repo',
          projectLabel: 'repo',
          hostId: null,
          title: 'Paused live job',
          stepBadge: 'Session',
          shimmer: 'Paused',
          startedAt: now - 3_000,
          state: 'paused',
          canStop: false,
          canCancel: false,
          canResume: true,
        },
      ]

      const view = mountComponent(() =>
        PanoramaView({
          hostFilter: null,
          loading: false,
          reviewCounts: { blocking: 0, delivery: 0, failure: 0, total: 0 },
          liveJobs,
          onGoToReview: () => {},
        }),
      )

      const findLiveActionButton = (jobId: string, label: string): ReactEl => {
        const rows = collectElements(
          view.current,
          (el) => el.type === 'div' && el.props.className === 'k-ov-live-row' && el.key === jobId,
        )
        expect(rows).toHaveLength(1)
        const buttons = collectElements(rows[0]!, (el) => el.props.children === label)
        expect(buttons).toHaveLength(1)
        return buttons[0]!
      }

      const findRunNowButton = (routineId: string): ReactEl => {
        const rows = collectElements(
          view.current,
          (el) =>
            el.type === 'div' && el.props.className === 'k-ov-routine-row' && el.key === routineId,
        )
        expect(rows).toHaveLength(1)
        const buttons = collectElements(
          rows[0]!,
          (el) => el.props.children === 'workbench.panorama.routines.runNow',
        )
        expect(buttons).toHaveLength(1)
        return buttons[0]!
      }

      try {
        hostMock.mockClear()
        toastMock.mockClear()

        // 1. Clicking Stop on live job 1 disables only job 1; job 2 and job 3 remain enabled.
        const stop1 = findLiveActionButton('session:sess-live-1', 'workbench.panorama.live.stop')
        ;(stop1.props.onClick as () => void)()

        expect(
          findLiveActionButton('session:sess-live-1', 'workbench.panorama.live.stop').props
            .disabled,
        ).toBe(true)
        expect(
          findLiveActionButton('session:sess-live-2', 'workbench.panorama.live.stop').props
            .disabled,
        ).toBe(false)
        expect(
          findLiveActionButton('session:sess-paused-3', 'workbench.panorama.live.resume').props
            .disabled,
        ).toBe(false)

        // Duplicate click on in-flight job 1 is ignored.
        ;(
          findLiveActionButton('session:sess-live-1', 'workbench.panorama.live.stop').props
            .onClick as () => void
        )()
        expect(hostMock.mock.calls.filter((call) => call[0] === 'sessions.cancel')).toHaveLength(1)

        // 2. While job 1 is still pending, clicking Stop on job 2 and Resume on job 3 both dispatch immediately.
        ;(
          findLiveActionButton('session:sess-live-2', 'workbench.panorama.live.stop').props
            .onClick as () => void
        )()
        ;(
          findLiveActionButton('session:sess-paused-3', 'workbench.panorama.live.resume').props
            .onClick as () => void
        )()

        expect(hostMock.mock.calls.filter((call) => call[0] === 'sessions.cancel')).toEqual([
          ['sessions.cancel', { sessionId: 'sess-live-1' }],
          ['sessions.cancel', { sessionId: 'sess-live-2' }],
        ])
        expect(
          hostMock.mock.calls.filter((call) => call[0] === 'sessions.resumeInterrupted'),
        ).toEqual([['sessions.resumeInterrupted', { sessionId: 'sess-paused-3' }]])
        expect(
          findLiveActionButton('session:sess-live-2', 'workbench.panorama.live.stop').props
            .disabled,
        ).toBe(true)
        expect(
          findLiveActionButton('session:sess-paused-3', 'workbench.panorama.live.resume').props
            .disabled,
        ).toBe(true)

        // 3. Out-of-order completion: resolving job 2 only clears job 2's busy state.
        cancelJob2.resolve(undefined)
        await flushMicrotasks()
        expect(
          findLiveActionButton('session:sess-live-2', 'workbench.panorama.live.stop').props
            .disabled,
        ).toBe(false)
        expect(
          findLiveActionButton('session:sess-live-1', 'workbench.panorama.live.stop').props
            .disabled,
        ).toBe(true)
        expect(
          findLiveActionButton('session:sess-paused-3', 'workbench.panorama.live.resume').props
            .disabled,
        ).toBe(true)

        // 4. Rejecting job 1 surfaces toast and clears only job 1; job 3 stays busy until settled.
        cancelJob1.reject(new Error('Cancel timed out'))
        await flushMicrotasks()
        expect(toastMock).toHaveBeenCalledWith('Cancel timed out')
        expect(
          findLiveActionButton('session:sess-live-1', 'workbench.panorama.live.stop').props
            .disabled,
        ).toBe(false)
        expect(
          findLiveActionButton('session:sess-paused-3', 'workbench.panorama.live.resume').props
            .disabled,
        ).toBe(true)

        resumeJob3.resolve(undefined)
        await flushMicrotasks()
        expect(
          findLiveActionButton('session:sess-paused-3', 'workbench.panorama.live.resume').props
            .disabled,
        ).toBe(false)

        // 5. Upcoming routines: clicking "Run now" on routine 1 leaves routine 2 clickable and dispatches both.
        hostMock.mockClear()
        toastMock.mockClear()

        ;(findRunNowButton('rt-idle-1').props.onClick as () => void)()
        expect(findRunNowButton('rt-idle-1').props.disabled).toBe(true)
        expect(findRunNowButton('rt-idle-2').props.disabled).toBe(false)

        // Duplicate click on pending routine 1 does not send a second request.
        ;(findRunNowButton('rt-idle-1').props.onClick as () => void)()
        expect(hostMock.mock.calls.filter((call) => call[0] === 'routines.runNow')).toEqual([
          ['routines.runNow', { routineId: 'rt-idle-1' }],
        ])

        // While routine 1 is still pending, clicking "Run now" on routine 2 dispatches immediately.
        ;(findRunNowButton('rt-idle-2').props.onClick as () => void)()
        expect(hostMock.mock.calls.filter((call) => call[0] === 'routines.runNow')).toEqual([
          ['routines.runNow', { routineId: 'rt-idle-1' }],
          ['routines.runNow', { routineId: 'rt-idle-2' }],
        ])
        expect(findRunNowButton('rt-idle-1').props.disabled).toBe(true)
        expect(findRunNowButton('rt-idle-2').props.disabled).toBe(true)

        // Out-of-order rejection on routine 2 releases only routine 2; routine 1 stays disabled.
        runNow2.reject(new Error('Routine host offline'))
        await flushMicrotasks()
        expect(toastMock).toHaveBeenCalledWith('Routine host offline')
        expect(findRunNowButton('rt-idle-2').props.disabled).toBe(false)
        expect(findRunNowButton('rt-idle-1').props.disabled).toBe(true)

        // Resolving routine 1 updates its activeRun (so it remains disabled as running) and toasts.
        runNow1.resolve({
          id: 'run-started-1',
          routineId: 'rt-idle-1',
          trigger: 'manual',
          scheduledFor: null,
          count: 1,
          status: 'starting',
          reason: null,
          sessionId: null,
          startedAt: now,
          endedAt: null,
          workingMs: 0,
          stopReason: null,
          error: null,
          output: null,
          usage: null,
          changedFiles: [],
          seen: false,
        })
        await flushMicrotasks()
        expect(toastMock).toHaveBeenCalledWith(
          'workbench.panorama.routines.startedToast:{"name":"Nightly Lint"}',
        )
        expect(findRunNowButton('rt-idle-1').props.disabled).toBe(true)
        expect(findRunNowButton('rt-idle-2').props.disabled).toBe(false)
      } finally {
        view.unmount()
      }
    })

    it('renders destructive Cancel with confirmation dialog for Panorama workflows and auto-dismisses stale dialogs (#6463)', async () => {
      installReactHarnessMocks()
      Object.assign(window, {
        setInterval: globalThis.setInterval.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis),
      })

      const tasksMod = await import('./tasks')
      const { usePanoramaLiveJobs } = await import('@renderer/features/overview/use-overview')
      const { PanoramaView } = await import('@renderer/features/overview/panorama-view')
      const { CancelTaskDialog } = await import('@renderer/features/tasks/task-menu')
      const alertDialogMod = await import('@renderer/components/ui/alert-dialog')

      const makeWorkflowTaskView = (
        id: string,
        title: string,
        overrides: Partial<TaskView> = {},
      ): TaskView => ({
        id,
        projectPath: '/work/repo',
        title,
        workflowId: 'wf-ship',
        workflowName: 'Ship Fix',
        status: 'running',
        end: null,
        steps: [
          {
            id: 'step-1',
            name: 'Implement',
            state: 'running',
            rounds: 1,
            agentId: 'claude-code',
            sessionId: `sess-${id}`,
            startedAt: 1_000,
            endedAt: null,
          },
        ],
        at: 0,
        needsYou: false,
        error: false,
        running: true,
        branch: null,
        worktreePath: null,
        agents: ['claude-code'],
        pinnedAt: null,
        archivedAt: null,
        unread: false,
        createdAt: 1_000,
        updatedAt: 2_000,
        text: title,
        workflow: {
          format: 2,
          name: 'Ship Fix',
          description: 'Test workflow',
          locales: {},
          sendBackLimit: 2,
          steps: [
            {
              id: 'step-1',
              name: 'Implement',
              prompt: 'Implement the fix',
              by: 'agent',
              handIn: 'note',
              outcomes: [],
              youReview: false,
              hint: null,
              reviewOf: [],
              tools: { mcp: [], skills: [] },
            },
          ],
        },
        workflowHash: 'hash-wf',
        pins: {},
        notes: [],
        rounds: [],
        waiting: [],
        arrows: [],
        needs: [],
        from: null,
        ...overrides,
      })

      const wfRunning1 = makeWorkflowTaskView('wf-1', 'Ship Auth Fix', { branch: 'fix/auth' })
      const wfRunning2 = makeWorkflowTaskView('wf-2', 'Refactor Router')
      const wfNeedsYou = makeWorkflowTaskView('wf-wait', 'Review Design', {
        needsYou: true,
        steps: [
          {
            id: 'step-1',
            name: 'Review',
            state: 'needs_you',
            rounds: 1,
            agentId: 'claude-code',
            sessionId: 'sess-wf-wait',
            startedAt: 1_000,
            endedAt: null,
          },
        ],
      })
      const wfErrored = makeWorkflowTaskView('wf-err', 'Run Migration', {
        error: true,
        steps: [
          {
            id: 'step-1',
            name: 'Migrate',
            state: 'error',
            rounds: 1,
            agentId: 'claude-code',
            sessionId: 'sess-wf-err',
            startedAt: 1_000,
            endedAt: null,
          },
        ],
      })

      tasksMod.useTasksStore.getState().receive(wfRunning1, null)
      tasksMod.useTasksStore.getState().receive(wfRunning2, null)
      tasksMod.useTasksStore.getState().receive(wfNeedsYou, null)
      tasksMod.useTasksStore.getState().receive(wfErrored, null)

      const cancelWf1 = deferred<TaskView>()
      const cancelWf2 = deferred<TaskView>()
      hostMock.mockImplementation((method: string, params?: unknown) => {
        if (method === 'tasks.cancel') {
          const taskId = (params as { taskId?: string })?.taskId
          if (taskId === 'wf-1') return cancelWf1.promise
          if (taskId === 'wf-2') return cancelWf2.promise
        }
        return Promise.resolve(undefined)
      })
      hostAtMock.mockImplementation(async (_hostId: string | null, method: string) => {
        if (method === 'host.load.watch') {
          return {
            load: {
              at: Date.now(),
              cpu: { percent: 10 },
              memory: { used: 100, total: 1000 },
            },
          }
        }
        if (method === 'artifacts.list' || method === 'artifacts.hidden') return []
        return undefined
      })

      const mounted = mountComponent(() => {
        const liveJobs = usePanoramaLiveJobs(null)
        return {
          liveJobs,
          tree: PanoramaView({
            hostFilter: null,
            loading: false,
            reviewCounts: { blocking: 0, delivery: 0, failure: 0, total: 0 },
            liveJobs,
            onGoToReview: () => {},
          }),
        }
      })

      const findWorkflowRow = (taskId: string): ReactEl => {
        const rows = collectElements(
          mounted.current.tree,
          (el) =>
            el.type === 'div' &&
            el.props.className === 'k-ov-live-row' &&
            el.key === `task:${taskId}`,
        )
        expect(rows).toHaveLength(1)
        return rows[0]!
      }

      const findCancelDialog = (): ReactEl | null => {
        const dialogs = collectElements(mounted.current.tree, (el) => el.type === CancelTaskDialog)
        expect(dialogs.length).toBeLessThanOrEqual(1)
        return dialogs[0] ?? null
      }

      try {
        hostMock.mockClear()
        toastMock.mockClear()

        // 1. usePanoramaLiveJobs exposes canCancel only on running workflows and never canPause.
        const byTask = new Map(mounted.current.liveJobs.map((j) => [j.targetId, j]))
        expect(byTask.get('wf-1')).toMatchObject({
          kind: 'workflow',
          state: 'running',
          canStop: false,
          canCancel: true,
          canResume: false,
        })
        expect('canPause' in byTask.get('wf-1')!).toBe(false)
        expect(byTask.get('wf-wait')).toMatchObject({
          kind: 'workflow',
          state: 'needs-you',
          canStop: false,
          canCancel: false,
          canResume: false,
        })
        expect(byTask.get('wf-err')).toMatchObject({
          kind: 'workflow',
          state: 'paused',
          canStop: false,
          canCancel: false,
          canResume: false,
        })

        // 2. Running workflow renders destructive-tint Cancel with aria-label and never Pause/Stop.
        const wf1Row = findWorkflowRow('wf-1')
        const wf1CancelBtns = collectElements(
          wf1Row,
          (el) => el.props.children === 'workbench.panorama.live.cancel',
        )
        expect(wf1CancelBtns).toHaveLength(1)
        expect(wf1CancelBtns[0]!.props.variant).toBe('destructive-tint')
        expect(wf1CancelBtns[0]!.props['aria-label']).toBe(
          'workbench.panorama.live.cancelWorkflowAria:{"name":"Ship Auth Fix"}',
        )
        expect(
          collectElements(
            wf1Row,
            (el) =>
              el.props.children === 'workbench.panorama.live.pause' ||
              el.props.children === 'workbench.panorama.live.stop',
          ),
        ).toHaveLength(0)

        // Needs-you and errored workflows render neither Cancel nor Pause.
        for (const nonRunningId of ['wf-wait', 'wf-err']) {
          const row = findWorkflowRow(nonRunningId)
          expect(
            collectElements(
              row,
              (el) =>
                el.props.children === 'workbench.panorama.live.cancel' ||
                el.props.children === 'workbench.panorama.live.pause' ||
                el.props.children === 'workbench.panorama.live.stop',
            ),
          ).toHaveLength(0)
        }

        // 3. Clicking Cancel opens CancelTaskDialog without invoking tasks.cancel immediately.
        ;(wf1CancelBtns[0]!.props.onClick as () => void)()
        expect(hostMock.mock.calls.filter((call) => call[0] === 'tasks.cancel')).toHaveLength(0)

        const openedDialog = findCancelDialog()
        expect(openedDialog).not.toBeNull()
        expect(openedDialog!.props.open).toBe(true)
        expect((openedDialog!.props.task as TaskView).id).toBe('wf-1')

        // 4. Inspect rendered CancelTaskDialog: branch copy, dismiss button, destructive confirm.
        const dialogMount = mountComponent(() =>
          CancelTaskDialog(openedDialog!.props as Parameters<typeof CancelTaskDialog>[0]),
        )
        try {
          const desc = collectElements(
            dialogMount.current,
            (el) => el.type === alertDialogMod.AlertDialogDescription,
          )
          expect(desc[0]?.props.children).toBe('menu.cancelBodyBranch')

          const dismissBtns = collectElements(
            dialogMount.current,
            (el) => el.type === alertDialogMod.AlertDialogCancel,
          )
          expect(dismissBtns).toHaveLength(1)

          const confirmBtns = collectElements(
            dialogMount.current,
            (el) => el.type === alertDialogMod.AlertDialogAction,
          )
          expect(confirmBtns).toHaveLength(1)
          expect(confirmBtns[0]!.props.variant).toBe('destructive')

          // Dismissing closes the dialog without cancelling the workflow.
          ;(openedDialog!.props.onOpenChange as (open: boolean) => void)(false)
          expect(findCancelDialog()).toBeNull()
          expect(hostMock.mock.calls.filter((call) => call[0] === 'tasks.cancel')).toHaveLength(0)
        } finally {
          dialogMount.unmount()
        }

        // 5. Re-open for wf-1 and confirm; only wf-1 becomes busy while wf-2 stays actionable.
        const wf1BtnAgain = collectElements(
          findWorkflowRow('wf-1'),
          (el) => el.props.children === 'workbench.panorama.live.cancel',
        )[0]!
        ;(wf1BtnAgain.props.onClick as () => void)()
        const confirmDialog1 = findCancelDialog()
        expect(confirmDialog1).not.toBeNull()

        const dialogMount1 = mountComponent(() =>
          CancelTaskDialog(confirmDialog1!.props as Parameters<typeof CancelTaskDialog>[0]),
        )
        try {
          const confirmBtn1 = collectElements(
            dialogMount1.current,
            (el) => el.type === alertDialogMod.AlertDialogAction,
          )[0]!
          ;(confirmBtn1.props.onClick as () => void)()
        } finally {
          dialogMount1.unmount()
        }

        expect(findCancelDialog()).toBeNull()
        expect(hostMock.mock.calls.filter((call) => call[0] === 'tasks.cancel')).toEqual([
          ['tasks.cancel', { taskId: 'wf-1' }],
        ])
        expect(
          collectElements(
            findWorkflowRow('wf-1'),
            (el) => el.props.children === 'workbench.panorama.live.cancel',
          )[0]!.props.disabled,
        ).toBe(true)
        expect(
          collectElements(
            findWorkflowRow('wf-2'),
            (el) => el.props.children === 'workbench.panorama.live.cancel',
          )[0]!.props.disabled,
        ).toBe(false)

        // Clicking busy wf-1 again does not reopen dialog or dispatch a duplicate tasks.cancel.
        ;(
          collectElements(
            findWorkflowRow('wf-1'),
            (el) => el.props.children === 'workbench.panorama.live.cancel',
          )[0]!.props.onClick as () => void
        )()
        expect(findCancelDialog()).toBeNull()
        expect(hostMock.mock.calls.filter((call) => call[0] === 'tasks.cancel')).toHaveLength(1)

        // 6. While wf-1 is in flight, wf-2 opens its own confirmation dialog (non-branch copy).
        const wf2Btn = collectElements(
          findWorkflowRow('wf-2'),
          (el) => el.props.children === 'workbench.panorama.live.cancel',
        )[0]!
        ;(wf2Btn.props.onClick as () => void)()
        const confirmDialog2 = findCancelDialog()
        expect((confirmDialog2?.props.task as TaskView | undefined)?.id).toBe('wf-2')

        // Stale dialog auto-dismissal: transitioning wf-2 to needs-you dismisses the dialog.
        tasksMod.useTasksStore.getState().receive(
          {
            ...wfRunning2,
            needsYou: true,
            updatedAt: 3_000,
          },
          null,
        )
        expect(findCancelDialog()).toBeNull()

        // Even when wf-2 returns to running, the dismissed stale dialog does NOT reopen.
        tasksMod.useTasksStore.getState().receive(
          {
            ...wfRunning2,
            needsYou: false,
            updatedAt: 4_000,
          },
          null,
        )
        expect(findCancelDialog()).toBeNull()

        // Confirming wf-2 now cancels wf-2 independently and updates store + toast on resolve.
        ;(
          collectElements(
            findWorkflowRow('wf-2'),
            (el) => el.props.children === 'workbench.panorama.live.cancel',
          )[0]!.props.onClick as () => void
        )()
        const confirmDialog2Again = findCancelDialog()
        expect((confirmDialog2Again?.props.task as TaskView | undefined)?.id).toBe('wf-2')
        const dialogMount2 = mountComponent(() =>
          CancelTaskDialog(confirmDialog2Again!.props as Parameters<typeof CancelTaskDialog>[0]),
        )
        try {
          const desc2 = collectElements(
            dialogMount2.current,
            (el) => el.type === alertDialogMod.AlertDialogDescription,
          )
          expect(desc2[0]?.props.children).toBe('menu.cancelBody')
          const confirmBtn2 = collectElements(
            dialogMount2.current,
            (el) => el.type === alertDialogMod.AlertDialogAction,
          )[0]!
          ;(confirmBtn2.props.onClick as () => void)()
        } finally {
          dialogMount2.unmount()
        }

        expect(hostMock.mock.calls.filter((call) => call[0] === 'tasks.cancel')).toEqual([
          ['tasks.cancel', { taskId: 'wf-1' }],
          ['tasks.cancel', { taskId: 'wf-2' }],
        ])

        // Rejecting wf-1 surfaces error toast and releases wf-1 busy state for retry.
        cancelWf1.reject(new Error('Cancel failed'))
        await flushMicrotasks()
        expect(toastMock).toHaveBeenCalledWith('Cancel failed')
        expect(
          collectElements(
            findWorkflowRow('wf-1'),
            (el) => el.props.children === 'workbench.panorama.live.cancel',
          )[0]!.props.disabled,
        ).toBe(false)

        // Resolving wf-2 marks it cancelled in store, removes it from live rows, and toasts.
        cancelWf2.resolve({
          ...wfRunning2,
          status: 'cancelled',
          running: false,
          updatedAt: 5_000,
        })
        await flushMicrotasks()
        expect(tasksMod.useTasksStore.getState().summaries['wf-2']?.status).toBe('cancelled')
        expect(toastMock).toHaveBeenCalledWith(
          'workbench.panorama.live.cancelledToast:{"name":"Refactor Router"}',
        )
        expect(mounted.current.liveJobs.some((j) => j.targetId === 'wf-2')).toBe(false)
      } finally {
        mounted.unmount()
      }
    })

    it('rolls back failed remote archiveReports in OverviewPage, keeps the archive button, and retries failed hosts (#7150)', async () => {
      installReactHarnessMocks()
      const origResizeObserver = globalThis.ResizeObserver
      class FakeResizeObserver {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      }
      globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver
      Object.assign(window, {
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
        setInterval: globalThis.setInterval.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis),
        addEventListener: () => {},
        removeEventListener: () => {},
      })

      const hostsMod = await import('./hosts')
      const agentInboxMod = await import('./agent-inbox')
      const overviewUiMod = await import('@renderer/features/overview/use-overview')
      const { default: OverviewPage } = await import('@renderer/features/overview/overview-page')

      const remoteHostId = 'c'.repeat(32)
      hostsMod.useHostsStore.setState({
        status: {
          self: {
            id: 'self',
            deviceId: 'dev-self',
            name: 'MacBook',
            platform: 'darwin',
            version: '0.1.88',
          },
          hosts: [
            {
              id: remoteHostId,
              name: 'Linux Worker',
              platform: 'linux',
              version: '0.1.88',
              features: [],
              connection: { state: 'online', relay: 'self' },
            },
          ],
        } as never,
      })

      const remoteReport: import('@shared/agent-inbox').AgentInboxItem = {
        id: 'ibx-remote-report-1',
        sessionId: 'sess-remote-1',
        kind: 'report',
        renderKind: 'report',
        title: 'Build completed on Linux Worker',
        taskTitle: 'CI pipeline',
        projectPath: '/work/remote-repo',
        status: 'open',
        unread: true,
        createdAt: 1000,
        updatedAt: 2000,
      }

      agentInboxMod.useAgentInboxStore.setState({
        byId: { [remoteReport.id]: remoteReport },
        hosts: { [remoteReport.id]: remoteHostId },
        loadedHosts: { local: true, [remoteHostId]: true },
        loaded: true,
        error: null,
        remoteErrors: {},
      })
      overviewUiMod.useOverviewUiStore.setState({
        tab: 'review',
        tabLocked: true,
        hostFilter: remoteHostId,
      })

      let failArchive = true
      let failList = true
      hostAtMock.mockImplementation(async (hostId: string | null, method: string) => {
        if (method === 'agentInbox.archiveReports' && hostId === remoteHostId) {
          if (failArchive) throw new Error('Remote daemon unreachable')
          return { count: 1 }
        }
        if (method === 'agentInbox.list' && hostId === remoteHostId) {
          if (failList) throw new Error('Remote list failed')
          return { items: [remoteReport] }
        }
        return undefined
      })

      const page = mountComponent(() => OverviewPage())

      const findArchiveButton = (): ReactEl | undefined => {
        const buttons = collectElements(
          page.current,
          (el) => el.props.title === 'workbench.topbar.archiveReportsHint',
        )
        return buttons[0]
      }

      const flushAllMicrotasks = async (): Promise<void> => {
        for (let i = 0; i < 12; i++) await Promise.resolve()
      }

      try {
        toastMock.mockClear()
        hostAtMock.mockClear()

        // 1. Archive button is visible for the open remote report.
        const initialBtn = findArchiveButton()
        expect(initialBtn).toBeDefined()

        // 2. Click Archive while BOTH archiveReports and follow-up list fail.
        ;(initialBtn!.props.onClick as () => void)()
        await flushAllMicrotasks()

        // Record is rolled back to open (NOT stuck as done), and the Archive button stays visible.
        const storedAfterFail = agentInboxMod.useAgentInboxStore.getState().byId[remoteReport.id]
        expect(storedAfterFail).toBe(remoteReport)
        expect(storedAfterFail?.status).toBe('open')
        expect(storedAfterFail?.done).toBeUndefined()
        expect(findArchiveButton()).toBeDefined()
        expect(findArchiveButton()!.props.disabled).toBe(false)

        // Warning toast names the failed host, includes the error detail, and exposes a Retry action.
        expect(toastMock).toHaveBeenCalledTimes(1)
        const [title, action, options] = toastMock.mock.calls[0] as [
          string,
          { label: string; onClick: () => void } | undefined,
          { tone?: string; description?: string } | undefined,
        ]
        expect(title).toBe('workbench.topbar.archiveReportsFailedHostToast:{"host":"Linux Worker"}')
        expect(options).toEqual({
          tone: 'warning',
          description: 'Remote daemon unreachable',
        })
        expect(action?.label).toBe('inbox.retry')
        expect(typeof action?.onClick).toBe('function')

        // 3. Clicking Retry once the remote host recovers archives the report cleanly.
        failArchive = false
        failList = false
        toastMock.mockClear()
        hostAtMock.mockClear()

        action!.onClick()
        await flushAllMicrotasks()

        expect(
          hostAtMock.mock.calls.filter((call) => call[1] === 'agentInbox.archiveReports'),
        ).toEqual([[remoteHostId, 'agentInbox.archiveReports', {}]])
        expect(agentInboxMod.useAgentInboxStore.getState().byId[remoteReport.id]?.status).toBe(
          'done',
        )
        expect(findArchiveButton()).toBeUndefined()
        expect(toastMock).toHaveBeenCalledWith('workbench.topbar.archivedReportsToast:{"count":1}')

        // 4. Multi-host partial failure: local succeeds while remote fails -> partial warning toast
        //    reports the failed host, keeps remote open, and Retry targets only the failed host.
        const localReport2: import('@shared/agent-inbox').AgentInboxItem = {
          ...remoteReport,
          id: 'ibx-local-report-2',
          sessionId: 'sess-local-2',
          projectPath: '/work/local-repo',
          title: 'Local report',
        }
        const remoteReport2: import('@shared/agent-inbox').AgentInboxItem = {
          ...remoteReport,
          id: 'ibx-remote-report-2',
          sessionId: 'sess-remote-2',
          title: 'Remote report 2',
        }
        agentInboxMod.useAgentInboxStore.setState({
          byId: {
            [localReport2.id]: localReport2,
            [remoteReport2.id]: remoteReport2,
          },
          hosts: {
            [localReport2.id]: null,
            [remoteReport2.id]: remoteHostId,
          },
          loadedHosts: { local: true, [remoteHostId]: true },
          loaded: true,
          error: null,
          remoteErrors: {},
        })
        overviewUiMod.useOverviewUiStore.setState({
          tab: 'review',
          tabLocked: true,
          hostFilter: null,
        })

        let failPartialRemote = true
        hostAtMock.mockImplementation(async (hostId: string | null, method: string) => {
          if (method === 'agentInbox.archiveReports') {
            if (hostId === null) return { count: 1 }
            if (hostId === remoteHostId) {
              if (failPartialRemote) throw new Error('Timed out')
              return { count: 1 }
            }
          }
          if (method === 'agentInbox.list' && hostId === remoteHostId) {
            throw new Error('Offline')
          }
          return undefined
        })
        toastMock.mockClear()
        hostAtMock.mockClear()

        const partialBtn = findArchiveButton()
        expect(partialBtn).toBeDefined()
        ;(partialBtn!.props.onClick as () => void)()
        await flushAllMicrotasks()

        expect(agentInboxMod.useAgentInboxStore.getState().byId[localReport2.id]?.status).toBe(
          'done',
        )
        expect(agentInboxMod.useAgentInboxStore.getState().byId[remoteReport2.id]).toBe(
          remoteReport2,
        )
        expect(toastMock).toHaveBeenCalledTimes(1)
        const [partialTitle, partialAction, partialOpts] = toastMock.mock.calls[0] as [
          string,
          { label: string; onClick: () => void } | undefined,
          { tone?: string; description?: string } | undefined,
        ]
        expect(partialTitle).toBe(
          'workbench.topbar.archiveReportsPartialHostToast:{"count":1,"host":"Linux Worker"}',
        )
        expect(partialOpts).toEqual({ tone: 'warning', description: 'Timed out' })
        expect(partialAction?.label).toBe('inbox.retry')

        failPartialRemote = false
        toastMock.mockClear()
        hostAtMock.mockClear()

        partialAction!.onClick()
        await flushAllMicrotasks()

        expect(
          hostAtMock.mock.calls.filter((call) => call[1] === 'agentInbox.archiveReports'),
        ).toEqual([[remoteHostId, 'agentInbox.archiveReports', {}]])
        expect(agentInboxMod.useAgentInboxStore.getState().byId[remoteReport2.id]?.status).toBe(
          'done',
        )
        expect(toastMock).toHaveBeenCalledWith('workbench.topbar.archivedReportsToast:{"count":1}')
      } finally {
        page.unmount()
        globalThis.ResizeObserver = origResizeObserver
      }
    })

    it('preserves non-recommended decision selection from thread card into enlarged compare view and syncs back on close/switch (#7103)', async () => {
      installReactHarnessMocks()
      const origAddEventListener = window.addEventListener
      const origRemoveEventListener = window.removeEventListener
      Object.assign(window, {
        addEventListener: () => {},
        removeEventListener: () => {},
      })

      try {
        const { DecisionFullCard, DecisionThreadCard } =
          await import('@renderer/features/session/decision/decision-card')
        const { DecisionCompareStage } =
          await import('@renderer/features/session/decision/decision-preview')
        const selectionMod = await import('@renderer/stores/decision-selection')
        const threadsMod = await import('@renderer/stores/threads')
        const overviewUiMod = await import('@renderer/features/overview/use-overview')
        const viewMod = await import('@renderer/stores/view')

        const renderThreadCard = (
          DecisionThreadCard as unknown as {
            type?: (props: {
              sessionId: string
              entryId: string
              agentName: string
              onEnlarge?: (entry: import('@shared/thread').DecisionEntry) => void
            }) => unknown
          }
        ).type!

        const IMG_A = 'a'.repeat(64)
        const IMG_B = 'b'.repeat(64)
        const IMG_C = 'c'.repeat(64)

        const makeDecisionEntry = (
          id: string,
          opts: {
            version?: number
            recommendedA?: boolean
            includeC?: boolean
            status?: import('@shared/decision').DecisionStatus
            answer?: import('@shared/decision').DecisionAnswer | null
            history?: import('@shared/decision').DecisionSnapshot[]
          } = {},
        ): import('@shared/thread').DecisionEntry => {
          const options: import('@shared/decision').DecisionOption[] = [
            {
              id: 'A',
              label: 'Option A',
              summary: 'Summary A',
              then: 'Apply A',
              ...(opts.recommendedA ? { recommended: true as const } : {}),
              preview: {
                kind: 'image',
                blob: IMG_A,
                mimeType: 'image/png',
                width: 200,
                height: 120,
              },
            },
            {
              id: 'B',
              label: 'Option B',
              summary: 'Summary B',
              then: 'Apply B',
              preview: {
                kind: 'image',
                blob: IMG_B,
                mimeType: 'image/png',
                width: 200,
                height: 120,
              },
            },
            ...(opts.includeC
              ? [
                  {
                    id: 'C',
                    label: 'Option C',
                    summary: 'Summary C',
                    then: 'Apply C',
                    preview: {
                      kind: 'image' as const,
                      blob: IMG_C,
                      mimeType: 'image/png',
                      width: 200,
                      height: 120,
                    },
                  },
                ]
              : []),
          ]
          return {
            kind: 'decision',
            id,
            format: 1,
            version: opts.version ?? 1,
            title: 'Choose layout',
            context: 'Compare the visual options.',
            options,
            compare: 'swipe',
            blocking: true,
            status: opts.status ?? 'waiting',
            answer: opts.answer ?? null,
            fallbackMarkdown: '',
            after: null,
            at: 1000,
            ...(opts.history ? { history: opts.history } : {}),
          }
        }

        const seedThreadEntry = (
          sessionId: string,
          entry: import('@shared/thread').DecisionEntry,
        ) => {
          threadsMod.useThreadsStore.setState((s) => ({
            replicas: {
              ...s.replicas,
              [sessionId]: {
                status: 'ready',
                seq: 1,
                state: {
                  session: { id: sessionId } as never,
                  byId: { [entry.id]: entry },
                  order: [entry.id],
                },
                error: null,
                older: null,
                loadingOlder: false,
                olderFailure: null,
                gap: null,
                plan: null,
                writingStalled: false,
              },
            },
          }))
        }

        const answerCalls: unknown[] = []
        hostMock.mockImplementation((method: string, params?: unknown) => {
          if (method === 'decisions.answer') {
            answerCalls.push(params)
            return Promise.resolve({ ok: true })
          }
          return Promise.resolve(undefined)
        })

        const resetAll = () => {
          selectionMod.useDecisionSelectionStore.setState({ byKey: {} })
          overviewUiMod.useOverviewUiStore.setState({
            tab: 'review',
            tabLocked: false,
            pickedOpen: null,
            enlargedKey: null,
          })
          answerCalls.length = 0
        }

        const findCompareStage = (tree: unknown) =>
          collectElements(tree, (el) => el.type === DecisionCompareStage)[0]
        const findPrimaryButton = (tree: unknown) =>
          collectElements(
            tree,
            (el) =>
              typeof el.props.className === 'string' &&
              el.props.className.includes('ks-dec__btn--primary'),
          )[0]
        const findThumbCards = (tree: unknown) =>
          collectElements(tree, (el) => el.props.className === 'ks-dec-thread__thumb-card')
        const findEnlargeButton = (tree: unknown) =>
          collectElements(
            tree,
            (el) =>
              el.type === 'button' &&
              typeof el.props.className === 'string' &&
              el.props.className.includes('ks-dec__btn--sm') &&
              !el.props.className.includes('ks-dec__btn--primary'),
          )[0]

        // 1. Recommended A, user clicks non-recommended B thumbnail in thread card -> enlarged view
        //    preserves B (does not reset to A) and confirming submits optionId: 'B'.
        resetAll()
        const entryRec = makeDecisionEntry('dec-layout', { recommendedA: true, includeC: true })
        seedThreadEntry('sess-1', entryRec)

        const threadCard = mountComponent(() =>
          renderThreadCard({ sessionId: 'sess-1', entryId: 'dec-layout', agentName: 'Claude' }),
        )
        try {
          const thumbs = findThumbCards(threadCard.current)
          expect(thumbs).toHaveLength(3)
          expect(thumbs[0]!.props['data-picked']).toBe(true)
          expect(thumbs[1]!.props['data-picked']).toBe(false)

          // Click thumbnail B: selects B and opens Overview enlarged compare without submitting.
          ;(thumbs[1]!.props.onClick as () => void)()
          expect(answerCalls).toEqual([])
          expect(overviewUiMod.useOverviewUiStore.getState().enlargedKey).toBe('sess-1:dec-layout')
          expect(viewMod.useViewStore.getState().main.kind).toBe('overview')
        } finally {
          threadCard.unmount()
        }

        const enlargedCard = mountComponent(() =>
          DecisionFullCard({
            sessionId: 'sess-1',
            entry: entryRec,
            agentName: 'Claude',
            enlarged: true,
            onCloseEnlarge: () => overviewUiMod.useOverviewUiStore.getState().setEnlargedKey(null),
          }),
        )
        try {
          const stage = findCompareStage(enlargedCard.current)
          expect(stage?.props.selectedId).toBe('B')
          const primary = findPrimaryButton(enlargedCard.current)
          expect(primary?.props.disabled).toBe(false)
          const primaryLabel = collectElements(primary, (el) => el.type === 'span')[0]
          expect(primaryLabel?.props.children).toBe('decision.pickLetterAndGo:{"letter":"B"}')

          // Confirm directly from enlarged view -> submits B, NOT recommended A.
          ;(primary!.props.onClick as () => void)()
          await Promise.resolve()
          await Promise.resolve()
          expect(answerCalls).toEqual([
            { sessionId: 'sess-1', entryId: 'dec-layout', kind: 'pick', optionId: 'B' },
          ])
        } finally {
          enlargedCard.unmount()
        }

        // After undoing back to waiting at the same version, B remains selected.
        const enlargedAfterUndo = mountComponent(() =>
          DecisionFullCard({
            sessionId: 'sess-1',
            entry: entryRec,
            agentName: 'Claude',
            enlarged: true,
          }),
        )
        try {
          expect(findCompareStage(enlargedAfterUndo.current)?.props.selectedId).toBe('B')
        } finally {
          enlargedAfterUndo.unmount()
        }

        // 2. Switching option inside enlarged view syncs cleanly back to embedded Overview card and
        //    session thread card after closing enlarged view, and embedded -> enlarged also preserves.
        resetAll()
        seedThreadEntry('sess-1', entryRec)

        const embeddedCard1 = mountComponent(() =>
          DecisionFullCard({
            sessionId: 'sess-1',
            entry: entryRec,
            agentName: 'Claude',
            embedded: true,
            onEnlarge: () =>
              overviewUiMod.useOverviewUiStore.getState().setEnlargedKey('sess-1:dec-layout'),
          }),
        )
        try {
          // Pick B in embedded Overview card.
          const stage = findCompareStage(embeddedCard1.current)
          expect(stage?.props.selectedId).toBe('A')
          ;(stage!.props.onSelect as (id: string) => void)('B')
          expect(findCompareStage(embeddedCard1.current)?.props.selectedId).toBe('B')
        } finally {
          embeddedCard1.unmount()
        }

        const enlargedCard2 = mountComponent(() =>
          DecisionFullCard({
            sessionId: 'sess-1',
            entry: entryRec,
            agentName: 'Claude',
            enlarged: true,
            onCloseEnlarge: () => overviewUiMod.useOverviewUiStore.getState().setEnlargedKey(null),
          }),
        )
        try {
          // Enlarged view preserves B from embedded card, then user switches to C and closes.
          const stage = findCompareStage(enlargedCard2.current)
          expect(stage?.props.selectedId).toBe('B')
          ;(stage!.props.onSelect as (id: string) => void)('C')
          expect(findCompareStage(enlargedCard2.current)?.props.selectedId).toBe('C')
        } finally {
          enlargedCard2.unmount()
        }

        // Both re-mounted embedded Overview card and session thread card sync to C.
        const embeddedCard2 = mountComponent(() =>
          DecisionFullCard({
            sessionId: 'sess-1',
            entry: entryRec,
            agentName: 'Claude',
            embedded: true,
          }),
        )
        const threadCardAfter = mountComponent(() =>
          renderThreadCard({ sessionId: 'sess-1', entryId: 'dec-layout', agentName: 'Claude' }),
        )
        try {
          expect(findCompareStage(embeddedCard2.current)?.props.selectedId).toBe('C')
          const thumbs = findThumbCards(threadCardAfter.current)
          expect(thumbs[2]!.props['data-picked']).toBe(true)
          expect(thumbs[0]!.props['data-picked']).toBe(false)
        } finally {
          embeddedCard2.unmount()
          threadCardAfter.unmount()
        }

        // 3. Without any recommended option: clicking "Enlarge to compare" directly keeps selection
        //    empty & primary disabled; clicking B thumbnail selects B & enables primary submit.
        resetAll()
        const entryNoRec = makeDecisionEntry('dec-norec', { recommendedA: false })
        seedThreadEntry('sess-2', entryNoRec)

        const threadNoRec = mountComponent(() =>
          renderThreadCard({ sessionId: 'sess-2', entryId: 'dec-norec', agentName: 'Claude' }),
        )
        try {
          ;(findEnlargeButton(threadNoRec.current)!.props.onClick as () => void)()
        } finally {
          threadNoRec.unmount()
        }

        const enlargedNoRecUnpicked = mountComponent(() =>
          DecisionFullCard({
            sessionId: 'sess-2',
            entry: entryNoRec,
            agentName: 'Claude',
            enlarged: true,
          }),
        )
        try {
          expect(findCompareStage(enlargedNoRecUnpicked.current)?.props.selectedId).toBeNull()
          expect(findPrimaryButton(enlargedNoRecUnpicked.current)?.props.disabled).toBe(true)
        } finally {
          enlargedNoRecUnpicked.unmount()
        }

        const threadNoRecPickB = mountComponent(() =>
          renderThreadCard({ sessionId: 'sess-2', entryId: 'dec-norec', agentName: 'Claude' }),
        )
        try {
          const thumbs = findThumbCards(threadNoRecPickB.current)
          ;(thumbs[1]!.props.onClick as () => void)()
        } finally {
          threadNoRecPickB.unmount()
        }

        const enlargedNoRecPicked = mountComponent(() =>
          DecisionFullCard({
            sessionId: 'sess-2',
            entry: entryNoRec,
            agentName: 'Claude',
            enlarged: true,
          }),
        )
        try {
          expect(findCompareStage(enlargedNoRecPicked.current)?.props.selectedId).toBe('B')
          const primary = findPrimaryButton(enlargedNoRecPicked.current)
          expect(primary?.props.disabled).toBe(false)
          ;(primary!.props.onClick as () => void)()
          await Promise.resolve()
          await Promise.resolve()
          expect(answerCalls).toEqual([
            { sessionId: 'sess-2', entryId: 'dec-norec', kind: 'pick', optionId: 'B' },
          ])
        } finally {
          enlargedNoRecPicked.unmount()
        }

        // 4. Isolation across sessions with the same entryId, and version bump (v1 -> v2) reset.
        resetAll()
        const sharedIdEntryV1 = makeDecisionEntry('same-id', { version: 1, recommendedA: true })
        const sharedIdEntryV2 = makeDecisionEntry('same-id', {
          version: 2,
          recommendedA: true,
          history: [
            {
              version: 1,
              title: sharedIdEntryV1.title,
              context: sharedIdEntryV1.context,
              options: sharedIdEntryV1.options,
              compare: sharedIdEntryV1.compare,
              status: 'withdrawn',
              answer: null,
              fallbackMarkdown: '',
              at: 900,
            },
          ],
        })
        selectionMod.selectDecisionOption('sess-a', 'same-id', 1, 'B')

        const sessBCard = mountComponent(() =>
          DecisionFullCard({
            sessionId: 'sess-b',
            entry: sharedIdEntryV1,
            agentName: 'Claude',
            enlarged: true,
          }),
        )
        const sessAV2Card = mountComponent(() =>
          DecisionFullCard({
            sessionId: 'sess-a',
            entry: sharedIdEntryV2,
            agentName: 'Claude',
            enlarged: true,
          }),
        )
        try {
          // Different session with same entryId stays on its own default (A).
          expect(findCompareStage(sessBCard.current)?.props.selectedId).toBe('A')
          // Version bump on sess-a does not leak v1's selection 'B' into v2; defaults cleanly to A.
          expect(findCompareStage(sessAV2Card.current)?.props.selectedId).toBe('A')

          // Picking B on v2, switching to view historical v1, then returning to v2 preserves B.
          ;(findCompareStage(sessAV2Card.current)!.props.onSelect as (id: string) => void)('B')
          expect(findCompareStage(sessAV2Card.current)?.props.selectedId).toBe('B')
          const versionBtns = collectElements(
            sessAV2Card.current,
            (el) => el.props.className === 'ks-dec__version-btn',
          )
          expect(versionBtns).toHaveLength(2)
          ;(versionBtns[0]!.props.onClick as () => void)()
          ;(versionBtns[1]!.props.onClick as () => void)()
          expect(findCompareStage(sessAV2Card.current)?.props.selectedId).toBe('B')
        } finally {
          sessBCard.unmount()
          sessAV2Card.unmount()
        }
      } finally {
        Object.assign(window, {
          addEventListener: origAddEventListener,
          removeEventListener: origRemoveEventListener,
        })
      }
    })
  })

  describe('agentInbox bulk archiveReports rollback and failure reporting (#7150)', () => {
    const REMOTE_HOST = 'd'.repeat(32)

    const makeReport = (
      id: string,
      overrides: Partial<import('@shared/agent-inbox').AgentInboxItem> = {},
    ): import('@shared/agent-inbox').AgentInboxItem => ({
      id,
      sessionId: `sess-${id}`,
      kind: 'report',
      renderKind: 'report',
      title: `Report ${id}`,
      taskTitle: 'Task',
      projectPath: '/work/repo',
      status: 'open',
      unread: true,
      createdAt: 1000,
      updatedAt: 2000,
      ...overrides,
    })

    it('rolls back remote reports when archiveReports and follow-up list both fail, while preserving live updates and succeeded hosts', async () => {
      const agentInboxMod = await import('./agent-inbox')

      const localReport = makeReport('rep-local')
      const remoteA = makeReport('rep-remote-a')
      const remoteB = makeReport('rep-remote-b')
      const remoteC = makeReport('rep-remote-c')

      agentInboxMod.useAgentInboxStore.setState({
        byId: {
          [localReport.id]: localReport,
          [remoteA.id]: remoteA,
          [remoteB.id]: remoteB,
          [remoteC.id]: remoteC,
        },
        hosts: {
          [localReport.id]: null,
          [remoteA.id]: REMOTE_HOST,
          [remoteB.id]: REMOTE_HOST,
          [remoteC.id]: REMOTE_HOST,
        },
        loadedHosts: { local: true, [REMOTE_HOST]: true },
        loaded: true,
        error: null,
        remoteErrors: {},
      })

      const remoteArchiveDeferred = deferred<{ count: number }>()
      hostAtMock.mockImplementation((hostId: string | null, method: string) => {
        if (method === 'agentInbox.archiveReports') {
          if (hostId === null) return Promise.resolve({ count: 1 })
          if (hostId === REMOTE_HOST) return remoteArchiveDeferred.promise
        }
        if (method === 'agentInbox.list' && hostId === REMOTE_HOST) {
          return Promise.reject(new Error('Refresh also failed'))
        }
        return Promise.resolve({ items: [] })
      })

      const archivePromise = agentInboxMod.useAgentInboxStore.getState().archiveReports()

      // While remote archive is in flight, remoteB gets a newer live update and remoteC is deleted.
      const newerRemoteB: import('@shared/agent-inbox').AgentInboxItem = {
        ...remoteB,
        title: 'Updated mid-flight',
        updatedAt: 9_000,
      }
      agentInboxMod.useAgentInboxStore.getState().receive({ item: newerRemoteB }, REMOTE_HOST)
      agentInboxMod.useAgentInboxStore.getState().receive({ removedId: remoteC.id }, REMOTE_HOST)

      remoteArchiveDeferred.reject(new Error('Host disconnected'))
      const result = await archivePromise

      expect(result).toEqual({
        status: 'partial',
        archived: 1,
        succeededHosts: [null],
        failedHosts: [
          {
            hostId: REMOTE_HOST,
            error: 'Host disconnected',
            reloadFailed: true,
            rolledBackCount: 1,
          },
        ],
      })

      const stateAfter = agentInboxMod.useAgentInboxStore.getState()
      // Succeeded local host stays done.
      expect(stateAfter.byId[localReport.id]?.status).toBe('done')
      // Untouched failed remote report rolls back to original open record.
      expect(stateAfter.byId[remoteA.id]).toBe(remoteA)
      expect(stateAfter.byId[remoteA.id]?.status).toBe('open')
      // Newer live update is preserved; deleted report stays deleted.
      expect(stateAfter.byId[remoteB.id]).toBe(newerRemoteB)
      expect(stateAfter.byId[remoteC.id]).toBeUndefined()
      expect(stateAfter.remoteErrors[REMOTE_HOST]).toBe('Refresh also failed')

      // Retrying strictly for the failed host succeeds without re-archiving local host.
      hostAtMock.mockClear()
      hostAtMock.mockImplementation(async (hostId: string | null, method: string) => {
        if (method === 'agentInbox.archiveReports' && hostId === REMOTE_HOST) {
          return { count: 2 }
        }
        return { items: [] }
      })

      const retryResult = await agentInboxMod.useAgentInboxStore
        .getState()
        .archiveReports({ hostIds: [REMOTE_HOST] })

      expect(retryResult).toEqual({
        status: 'ok',
        archived: 2,
        succeededHosts: [REMOTE_HOST],
        failedHosts: [],
      })
      expect(
        hostAtMock.mock.calls.filter((call) => call[1] === 'agentInbox.archiveReports'),
      ).toEqual([[REMOTE_HOST, 'agentInbox.archiveReports', {}]])
      expect(agentInboxMod.useAgentInboxStore.getState().byId[remoteA.id]?.status).toBe('done')
      expect(agentInboxMod.useAgentInboxStore.getState().byId[remoteB.id]?.status).toBe('done')
    })

    it('preserves server truth when archiveReports fails but follow-up list succeeds, and rolls back when list returns unknown_method', async () => {
      const agentInboxMod = await import('./agent-inbox')

      const remoteReport = makeReport('rep-remote-reload')
      agentInboxMod.useAgentInboxStore.setState({
        byId: { [remoteReport.id]: remoteReport },
        hosts: { [remoteReport.id]: REMOTE_HOST },
        loadedHosts: { [REMOTE_HOST]: true },
        loaded: true,
        error: null,
        remoteErrors: {},
      })

      // Case 1: archiveReports fails, follow-up list succeeds returning fresh server open record.
      const freshServerCopy: import('@shared/agent-inbox').AgentInboxItem = {
        ...remoteReport,
        title: 'Fresh from server',
      }
      hostAtMock.mockImplementation((hostId: string | null, method: string) => {
        if (method === 'agentInbox.archiveReports' && hostId === REMOTE_HOST) {
          return Promise.reject(new Error('Permission denied'))
        }
        if (method === 'agentInbox.list' && hostId === REMOTE_HOST) {
          return Promise.resolve({ items: [freshServerCopy] })
        }
        return Promise.resolve({ items: [] })
      })

      const reloadOkResult = await agentInboxMod.useAgentInboxStore
        .getState()
        .archiveReports({ hostId: REMOTE_HOST })

      expect(reloadOkResult).toEqual({
        status: 'failed',
        archived: 0,
        succeededHosts: [],
        failedHosts: [
          {
            hostId: REMOTE_HOST,
            error: 'Permission denied',
            reloadFailed: false,
            rolledBackCount: 0,
          },
        ],
      })
      expect(agentInboxMod.useAgentInboxStore.getState().byId[remoteReport.id]).toBe(
        freshServerCopy,
      )

      // Case 2: archiveReports fails and older remote host returns unknown_method on list
      // (load returns ok without rewriting items) -> still rolls back optimistic done item.
      hostAtMock.mockImplementation((hostId: string | null, method: string) => {
        if (method === 'agentInbox.archiveReports' && hostId === REMOTE_HOST) {
          return Promise.reject(
            Object.assign(new Error('Unknown method "agentInbox.archiveReports"'), {
              code: 'unknown_method',
            }),
          )
        }
        if (method === 'agentInbox.list' && hostId === REMOTE_HOST) {
          return Promise.reject(
            Object.assign(new Error('Unknown method "agentInbox.list"'), {
              code: 'unknown_method',
            }),
          )
        }
        return Promise.resolve({ items: [] })
      })

      const unsupportedResult = await agentInboxMod.useAgentInboxStore
        .getState()
        .archiveReports({ hostId: REMOTE_HOST })

      expect(unsupportedResult.status).toBe('failed')
      expect(unsupportedResult.failedHosts).toHaveLength(1)
      expect(unsupportedResult.failedHosts[0]?.rolledBackCount).toBe(1)
      expect(agentInboxMod.useAgentInboxStore.getState().byId[remoteReport.id]).toBe(
        freshServerCopy,
      )
      expect(agentInboxMod.useAgentInboxStore.getState().byId[remoteReport.id]?.status).toBe('open')
    })
  })

  describe('swarm coordinator action draft preservation (#7175) and stale focus cleanup (#7178)', () => {
    it('appends switch-model instruction while preserving unsent text, comments, attachments, and persisted draft (#7175)', async () => {
      const draftsMod = await import('@renderer/features/session/composer/drafts')
      const swarmModelMod = await import('@renderer/features/swarm/swarm-model')
      const useSwarmMod = await import('@renderer/features/swarm/use-swarm')

      const coordId = 'sess-swarm-coord-7175'
      const existingText = 'Keep this unsent review note [[quote:q-1]]'
      const existingComment: import('@renderer/features/session/composer/drafts').DraftComment = {
        id: 'c-1',
        entryId: 'e-1',
        passage: 'old passage',
        start: 0,
        end: 11,
        comment: 'Double check this edge case',
      }
      const existingAttachment: import('@shared/prompt-stash').SavedAttachment = {
        attachment: {
          id: 'att-1',
          type: 'file',
          name: 'spec.md',
          uri: 'file:///tmp/spec.md',
          mimeType: 'text/markdown',
          size: 128,
          sent: null,
          thumb: null,
          blob: null,
        },
        pixels: null,
        scaled: null,
      }
      const existingQuote: import('@shared/prompt-stash').DraftQuote = {
        id: 'q-1',
        text: 'old passage',
        entryId: 'e-1',
        start: 0,
        end: 11,
      }

      draftsMod.writeDraft(coordId, existingText)
      draftsMod.writeDraftComments(coordId, [existingComment])
      draftsMod.writeDraftAttachments(coordId, [existingAttachment])
      draftsMod.writeDraftQuotes(coordId, [existingQuote])

      const expectedInstruction = swarmModelMod.buildCoordinatorActionDraft(
        'switch-model',
        'web',
        'gemini-4-neon',
        'zh-CN',
      )
      const nextText = useSwarmMod.appendCoordinatorActionDraft(
        coordId,
        'switch-model',
        { name: 'web', model: 'gemini-4-neon' },
        'zh-CN',
      )

      const expectedMerged = `${existingText}\n\n${expectedInstruction}`
      expect(nextText).toBe(expectedMerged)
      expect(draftsMod.readDraft(coordId)).toBe(expectedMerged)
      expect(draftsMod.readDraftComments(coordId)).toEqual([existingComment])
      expect(draftsMod.readDraftAttachments(coordId)).toEqual([existingAttachment])
      expect(draftsMod.readDraftQuotes(coordId)).toEqual([existingQuote])

      // Advance past the 300 ms debounce window and verify persisted localStorage JSON.
      vi.advanceTimersByTime(300)
      const rawStored = localStorage.getItem(`draft:${coordId}`)
      expect(rawStored).not.toBeNull()
      const parsedStored = draftsMod.parseDraft(rawStored!)
      expect(parsedStored.text).toBe(expectedMerged)
      expect(parsedStored.comments).toEqual([existingComment])
      expect(parsedStored.attachments).toEqual([existingAttachment])
      expect(parsedStored.quotes).toEqual([existingQuote])

      // Empty and whitespace-only drafts prefill cleanly without leading blank lines.
      const emptyCoordId = 'sess-swarm-coord-empty-7175'
      draftsMod.writeDraft(emptyCoordId, '   \n  ')
      const emptyResult = useSwarmMod.appendCoordinatorActionDraft(
        emptyCoordId,
        'switch-model',
        { name: 'api', model: null },
        'en',
      )
      expect(emptyResult).toBe(
        swarmModelMod.buildCoordinatorActionDraft('switch-model', 'api', null, 'en'),
      )
      expect(draftsMod.readDraft(emptyCoordId)).toBe(emptyResult)
    })

    it('clears persisted swarm focus when an unposted removed member disappears, and keeps focus for posted members (#7178)', async () => {
      const swarmStoreMod = await import('@renderer/features/swarm/swarm-store')
      const swarmId = 'swarm-store-7178'

      swarmStoreMod.setSwarmFocus(swarmId, 'web')
      expect(swarmStoreMod.useSwarmUiStore.getState().focusBySwarm[swarmId]).toBe('web')

      // Unposted killed web disappears from visible lane agents -> store resets to null (Everyone).
      const cleared = swarmStoreMod.reconcileSwarmFocus(
        swarmId,
        [{ id: 'coordinator' }, { id: 'api' }],
        [
          { from: 'coordinator', to: 'web' },
          { from: 'api', to: 'coordinator' },
        ],
      )
      expect(cleared).toBeNull()
      expect(swarmStoreMod.useSwarmUiStore.getState().focusBySwarm[swarmId]).toBeNull()

      // Posted killed web stays in lane agents -> focus is preserved.
      swarmStoreMod.setSwarmFocus(swarmId, 'web')
      const kept = swarmStoreMod.reconcileSwarmFocus(
        swarmId,
        [{ id: 'coordinator' }, { id: 'api' }, { id: 'web' }],
        [{ from: 'web', to: 'coordinator' }],
      )
      expect(kept).toBe('web')
      expect(swarmStoreMod.useSwarmUiStore.getState().focusBySwarm[swarmId]).toBe('web')

      // Focusing "you" stays valid while any message addresses "you".
      swarmStoreMod.setSwarmFocus(swarmId, 'you')
      expect(
        swarmStoreMod.reconcileSwarmFocus(
          swarmId,
          [{ id: 'coordinator' }, { id: 'api' }],
          [{ from: 'api', to: 'you' }],
        ),
      ).toBe('you')
      expect(swarmStoreMod.useSwarmUiStore.getState().focusBySwarm[swarmId]).toBe('you')
    })
  })

  describe('split-pane history swap, retained terminal open, dock move, and tab order (#7164-#7167)', () => {
    const PROJECT = '/tmp/project-split-terminal'
    const SPLIT_SIZE = { width: 1400, height: 900 }

    const makeTerminal = (
      id: string,
      sessionId: string,
      createdAt: number,
    ): import('./terminals').TerminalState => ({
      id,
      projectPath: PROJECT,
      sessionId,
      shell: 'zsh',
      title: id,
      createdAt,
      busy: false,
      exitCode: null,
      owner: null,
      agentAllowed: false,
      control: { kind: 'idle' },
      waiting: null,
      waitingSource: null,
      name: null,
      namedBy: null,
      localUrl: null,
      activity: false,
      stale: false,
    })

    const stubWideWindow = () => {
      vi.stubGlobal('window', {
        innerWidth: 1600,
        innerHeight: 1000,
        matchMedia: vi.fn(() => ({
          matches: false,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        })),
      })
    }

    afterEach(() => {
      vi.unstubAllGlobals()
    })

    it('restores swapped split panes and recorded focus on Back, Back menu goTo, and Forward (#7164)', async () => {
      const [viewMod, layoutMod] = await Promise.all([
        import('./view'),
        import('@renderer/features/split/layout'),
      ])
      const alwaysShow = () => true

      const resetTwoPaneSplit = (focusedSession: 'A' | 'B') => {
        const initial = layoutMod.createLayout({
          kind: 'session',
          sessionId: 'A',
          projectPath: PROJECT,
        })
        const split = layoutMod.openBeside(
          initial,
          { kind: 'session', sessionId: 'B', projectPath: PROJECT },
          'right',
          SPLIT_SIZE,
        )!
        const [paneLeft, paneRight] = layoutMod.allPanes(split)
        const withFocus = layoutMod.focusPane(
          split,
          focusedSession === 'A' ? paneLeft!.id : paneRight!.id,
        )
        viewMod.restoreLayout(withFocus)
        viewMod.useViewStore.setState({
          history: { back: [], forward: [] },
          settings: { open: false, section: null, item: null, row: null },
        })
        return { paneLeft: paneLeft!.id, paneRight: paneRight!.id }
      }

      // 1. Start Left A / Right B with focus on A; drag A onto B center to swap -> Left B / Right A (focus A).
      const { paneLeft, paneRight } = resetTwoPaneSplit('A')
      viewMod.dropViewAt(
        { kind: 'session', sessionId: 'A', projectPath: PROJECT },
        { paneId: paneRight, side: 'center' },
        SPLIT_SIZE,
      )
      const afterSwap = viewMod.useViewStore.getState()
      expect(layoutMod.allPanes(afterSwap.layout).map((p) => p.view)).toEqual([
        { kind: 'session', sessionId: 'B', projectPath: PROJECT },
        { kind: 'session', sessionId: 'A', projectPath: PROJECT },
      ])
      expect(afterSwap.layout.focus).toBe(paneRight)
      expect(afterSwap.history.back.at(-1)?.place).toEqual({ kind: 'session', sessionId: 'A' })

      // Back restores Left A / Right B and focuses A (not B).
      viewMod.goBack(alwaysShow)
      const afterBack = viewMod.useViewStore.getState()
      expect(layoutMod.allPanes(afterBack.layout).map((p) => p.view)).toEqual([
        { kind: 'session', sessionId: 'A', projectPath: PROJECT },
        { kind: 'session', sessionId: 'B', projectPath: PROJECT },
      ])
      expect(afterBack.layout.focus).toBe(paneLeft)
      expect(afterBack.main).toEqual({ kind: 'session', sessionId: 'A' })

      // Forward re-applies the swap cleanly.
      viewMod.goForward(alwaysShow)
      const afterForward = viewMod.useViewStore.getState()
      expect(layoutMod.allPanes(afterForward.layout).map((p) => p.view)).toEqual([
        { kind: 'session', sessionId: 'B', projectPath: PROJECT },
        { kind: 'session', sessionId: 'A', projectPath: PROJECT },
      ])
      expect(afterForward.layout.focus).toBe(paneRight)

      // Selecting the step directly from the Back menu via goTo also restores layout and focus A.
      const backStep = viewMod.useViewStore.getState().history.back.at(-1)!
      expect(viewMod.goTo('back', backStep, alwaysShow)).toBe(true)
      const afterMenuJump = viewMod.useViewStore.getState()
      expect(layoutMod.allPanes(afterMenuJump.layout).map((p) => p.view)).toEqual([
        { kind: 'session', sessionId: 'A', projectPath: PROJECT },
        { kind: 'session', sessionId: 'B', projectPath: PROJECT },
      ])
      expect(afterMenuJump.layout.focus).toBe(paneLeft)
      expect(afterMenuJump.main).toEqual({ kind: 'session', sessionId: 'A' })

      // 2. Focus originally on B before dragging A onto B: Back restores Left A / Right B with focus on B.
      const focusB = resetTwoPaneSplit('B')
      viewMod.dropViewAt(
        { kind: 'session', sessionId: 'A', projectPath: PROJECT },
        { paneId: focusB.paneRight, side: 'center' },
        SPLIT_SIZE,
      )
      expect(viewMod.useViewStore.getState().history.back.at(-1)?.place).toEqual({
        kind: 'session',
        sessionId: 'B',
      })
      viewMod.goBack(alwaysShow)
      expect(layoutMod.allPanes(viewMod.useViewStore.getState().layout).map((p) => p.view)).toEqual(
        [
          { kind: 'session', sessionId: 'A', projectPath: PROJECT },
          { kind: 'session', sessionId: 'B', projectPath: PROJECT },
        ],
      )
      expect(viewMod.useViewStore.getState().layout.focus).toBe(focusB.paneRight)
      expect(viewMod.useViewStore.getState().main).toEqual({ kind: 'session', sessionId: 'B' })

      // 3. Replacing A with external session C still restores A on Back.
      const ext = resetTwoPaneSplit('A')
      viewMod.dropViewAt(
        { kind: 'session', sessionId: 'C', projectPath: PROJECT },
        { paneId: ext.paneLeft, side: 'center' },
        SPLIT_SIZE,
      )
      viewMod.goBack(alwaysShow)
      expect(layoutMod.allPanes(viewMod.useViewStore.getState().layout).map((p) => p.view)).toEqual(
        [
          { kind: 'session', sessionId: 'A', projectPath: PROJECT },
          { kind: 'session', sessionId: 'B', projectPath: PROJECT },
        ],
      )
      expect(viewMod.useViewStore.getState().layout.focus).toBe(ext.paneLeft)

      // 4. Duplicate outside restoration scope: when A is already shown in a third pane outside
      //    the step's panes, Back skips creating duplicate sessions and redirects focus to A's pane.
      const baseThree = layoutMod.createLayout({
        kind: 'session',
        sessionId: 'B',
        projectPath: PROJECT,
      })
      const two = layoutMod.openBeside(
        baseThree,
        { kind: 'session', sessionId: 'C', projectPath: PROJECT },
        'right',
        SPLIT_SIZE,
      )!
      const three = layoutMod.openBeside(
        two,
        { kind: 'session', sessionId: 'A', projectPath: PROJECT },
        'right',
        SPLIT_SIZE,
      )!
      const [p1, p2, p3] = layoutMod.allPanes(three)
      viewMod.restoreLayout(layoutMod.focusPane(three, p2!.id))
      viewMod.useViewStore.setState({
        history: {
          back: [
            {
              page: null,
              panes: [
                { id: p1!.id, view: { kind: 'session', sessionId: 'A', projectPath: PROJECT } },
                { id: p2!.id, view: { kind: 'session', sessionId: 'B', projectPath: PROJECT } },
              ],
              focus: p1!.id,
              place: { kind: 'session', sessionId: 'A' },
              at: 1,
            },
          ],
          forward: [],
        },
      })
      viewMod.goBack(alwaysShow)
      const afterConflict = viewMod.useViewStore.getState()
      expect(layoutMod.allPanes(afterConflict.layout).map((p) => p.view)).toEqual([
        { kind: 'session', sessionId: 'B', projectPath: PROJECT },
        { kind: 'session', sessionId: 'C', projectPath: PROJECT },
        { kind: 'session', sessionId: 'A', projectPath: PROJECT },
      ])
      expect(afterConflict.layout.focus).toBe(p3!.id)
      expect(afterConflict.main).toEqual({ kind: 'session', sessionId: 'A' })

      // 5. Closing one of the swapped panes after swap still restores the recorded focused session.
      const closedCase = resetTwoPaneSplit('A')
      viewMod.dropViewAt(
        { kind: 'session', sessionId: 'A', projectPath: PROJECT },
        { paneId: closedCase.paneRight, side: 'center' },
        SPLIT_SIZE,
      )
      viewMod.closeLayoutSession('A')
      viewMod.goBack(alwaysShow)
      const afterClosedBack = viewMod.useViewStore.getState()
      expect(layoutMod.allPanes(afterClosedBack.layout)).toHaveLength(1)
      expect(afterClosedBack.main).toEqual({ kind: 'session', sessionId: 'A' })
    })

    it('creates a terminal on first explicit open for split session B while session A retains a side panel (#7165)', async () => {
      stubWideWindow()
      const [viewMod, termsMod, layoutMod] = await Promise.all([
        import('./view'),
        import('./terminals'),
        import('@renderer/features/split/layout'),
      ])

      const createdInfo = makeTerminal('term-b-1', 'B', 1_000)
      terminalsMock.mockReset()
      terminalsMock.mockImplementation((method: string, params: { sessionId?: string }) => {
        if (method === 'terminals.create') {
          return Promise.resolve({ ...createdInfo, sessionId: params.sessionId ?? null })
        }
        return Promise.resolve([])
      })

      const resetSplitWithRetained = (retainedKind: 'files' | 'terminal') => {
        termsMod.useTerminalsStore.setState({
          byId: {},
          active: {},
          order: {},
          split: {},
          focusedSide: {},
          focusing: null,
          errors: {},
          controls: {},
        })
        viewMod.clearTerminalOpenRequest('A')
        viewMod.clearTerminalOpenRequest('B')
        const single = layoutMod.createLayout({
          kind: 'session',
          sessionId: 'A',
          projectPath: PROJECT,
        })
        viewMod.restoreLayout(single)
        viewMod.useViewStore.setState({
          terminalPlacement: 'side',
          sidePane: { A: retainedKind },
          sideLast: {},
          sideTabs: retainedKind === 'files' ? { A: ['files'] } : {},
          sideOrder: {},
          sideDocs: {},
          sideDoc: {},
          bottomTerminalOpen: {},
          retainedSidePanel: null,
        })
        // Split session B onto the right; B takes focus while A's side panel stays retained.
        viewMod.openInSplit(
          { kind: 'session', sessionId: 'B', projectPath: PROJECT },
          'right',
          SPLIT_SIZE,
        )
        const state = viewMod.useViewStore.getState()
        const resolved = viewMod.resolveSplitSidePanel(state, { compact: false, phone: false })
        expect(resolved.panel).toBe('A')
        expect(resolved.retained).toBe(true)
      }

      // 1. A retains 'files', focus is on B (no terminals): first toggleTerminal('B') creates B's terminal.
      resetSplitWithRetained('files')
      viewMod.toggleTerminal('B')
      expect(viewMod.useViewStore.getState().sidePane['B']).toBe('terminal')
      expect(viewMod.useViewStore.getState().retainedSidePanel).toBeNull()

      const trackedFromFiles = termsMod.trackTerminalOpen(
        { panel: 'A', open: false },
        { panel: 'B', open: true },
        false,
      )
      expect(trackedFromFiles).toEqual({ opening: true, explicitOpen: true })

      // Second StrictMode/effect pass on the same open preserves explicitOpen.
      expect(
        termsMod.trackTerminalOpen(
          { panel: 'B', open: true },
          { panel: 'B', open: true },
          trackedFromFiles.opening,
        ),
      ).toEqual({ opening: true, explicitOpen: true })

      termsMod.finishTerminalLoad(PROJECT, 'B', {
        explicitOpen: trackedFromFiles.explicitOpen,
        stale: false,
        loaded: true,
      })
      await vi.waitFor(() => {
        expect(terminalsMock).toHaveBeenCalledWith(
          'terminals.create',
          expect.objectContaining({ projectPath: PROJECT, sessionId: 'B' }),
        )
      })
      expect(viewMod.useViewStore.getState().sidePane['B']).toBe('terminal')

      // 2. A retains 'terminal', focus is on B (no terminals): panel changes A->B while open stays true->true.
      terminalsMock.mockClear()
      resetSplitWithRetained('terminal')
      viewMod.toggleTerminal('B')
      const trackedFromTerminal = termsMod.trackTerminalOpen(
        { panel: 'A', open: true },
        { panel: 'B', open: true },
        false,
      )
      expect(trackedFromTerminal).toEqual({ opening: true, explicitOpen: true })
      termsMod.finishTerminalLoad(PROJECT, 'B', {
        explicitOpen: trackedFromTerminal.explicitOpen,
        stale: false,
        loaded: true,
      })
      await vi.waitFor(() => {
        expect(terminalsMock).toHaveBeenCalledTimes(1)
      })

      // 3. Passive switch/restore (B already has sidePane['B']='terminal' without toggleTerminal)
      //    must NOT create a terminal and must fold B's empty terminal pane.
      terminalsMock.mockClear()
      resetSplitWithRetained('files')
      viewMod.useViewStore.setState((s) => ({
        sidePane: { ...s.sidePane, B: 'terminal' },
      }))
      const passive = termsMod.trackTerminalOpen(
        { panel: 'A', open: false },
        { panel: 'B', open: true },
        false,
      )
      expect(passive).toEqual({ opening: false, explicitOpen: false })
      termsMod.finishTerminalLoad(PROJECT, 'B', {
        explicitOpen: passive.explicitOpen,
        stale: false,
        loaded: true,
      })
      expect(terminalsMock).not.toHaveBeenCalled()
      expect(viewMod.useViewStore.getState().sidePane['B']).not.toBe('terminal')

      // 4. Load failure / stale response guards remain intact, and an unconsumed request clears on close.
      terminalsMock.mockClear()
      resetSplitWithRetained('files')
      viewMod.toggleTerminal('B')
      const failedRun = termsMod.trackTerminalOpen(
        { panel: 'A', open: false },
        { panel: 'B', open: true },
        false,
      )
      expect(failedRun.explicitOpen).toBe(true)
      termsMod.finishTerminalLoad(PROJECT, 'B', {
        explicitOpen: failedRun.explicitOpen,
        stale: false,
        loaded: false,
      })
      termsMod.finishTerminalLoad(PROJECT, 'B', {
        explicitOpen: failedRun.explicitOpen,
        stale: true,
        loaded: true,
      })
      expect(terminalsMock).not.toHaveBeenCalled()
      expect(viewMod.useViewStore.getState().sidePane['B']).toBe('terminal')

      // Switching away and passively back to B does not re-trigger the already consumed request.
      expect(
        termsMod.trackTerminalOpen({ panel: 'A', open: false }, { panel: 'B', open: true }, false),
      ).toEqual({ opening: false, explicitOpen: false })

      // Closing before consumption drops the pending request so a passive reopen does not auto-create.
      resetSplitWithRetained('files')
      viewMod.toggleTerminal('B')
      viewMod.closeSidePanel('B')
      expect(
        termsMod.trackTerminalOpen({ panel: 'A', open: false }, { panel: 'B', open: true }, false),
      ).toEqual({ opening: false, explicitOpen: false })
    })

    it('focuses the owning split pane when moving an unfocused retained terminal to the bottom dock (#7166)', async () => {
      stubWideWindow()
      const [viewMod, termsMod, layoutMod, openSurfacesMod] = await Promise.all([
        import('./view'),
        import('./terminals'),
        import('@renderer/features/split/layout'),
        import('@renderer/features/shell/open-surfaces'),
      ])

      const setupUnfocusedRetainedTerminal = (withFilesTab: boolean) => {
        const t1 = makeTerminal('term-a-1', 'A', 1_000)
        termsMod.useTerminalsStore.setState({
          byId: { [t1.id]: { ...t1, activity: false, stale: false } },
          active: { A: t1.id },
          order: {},
          split: {},
          focusedSide: {},
          focusing: null,
          errors: {},
          controls: {},
        })
        const single = layoutMod.createLayout({
          kind: 'session',
          sessionId: 'A',
          projectPath: PROJECT,
        })
        viewMod.restoreLayout(single)
        viewMod.useViewStore.setState({
          terminalPlacement: 'side',
          sidePane: { A: 'terminal' },
          sideLast: {},
          sideTabs: withFilesTab ? { A: ['files'] } : {},
          sideOrder: withFilesTab
            ? { A: ['files:', `terminal:${t1.id}`] }
            : { A: [`terminal:${t1.id}`] },
          sideDocs: {},
          sideDoc: {},
          bottomTerminalOpen: {},
          sidePaneMaximized: false,
          retainedSidePanel: null,
        })
        // Split session B to the right; focus moves to B while A's terminal stays retained on the right.
        viewMod.openInSplit(
          { kind: 'session', sessionId: 'B', projectPath: PROJECT },
          'right',
          SPLIT_SIZE,
        )
        const [paneA, paneB] = layoutMod.allPanes(viewMod.useViewStore.getState().layout)
        expect(viewMod.useViewStore.getState().layout.focus).toBe(paneB!.id)
        expect(viewMod.useViewStore.getState().retainedSidePanel).toEqual({
          paneId: paneA!.id,
          panel: 'A',
        })
        return { paneA: paneA!.id, paneB: paneB!.id, termId: t1.id }
      }

      // 1. A only has its terminal tab open; moving to bottom from retained side panel focuses A so bottom dock shows immediately.
      const solo = setupUnfocusedRetainedTerminal(false)
      openSurfacesMod.moveTerminalPlacement('bottom', 'A')
      const afterSolo = viewMod.useViewStore.getState()
      expect(afterSolo.terminalPlacement).toBe('bottom')
      expect(afterSolo.layout.focus).toBe(solo.paneA)
      expect(afterSolo.main).toEqual({ kind: 'session', sessionId: 'A' })
      expect(afterSolo.retainedSidePanel).toBeNull()
      expect(afterSolo.sidePane['A']).toBeUndefined()
      expect(afterSolo.bottomTerminalOpen['A']).toBe(true)
      expect(viewMod.isBottomTerminalOpen(afterSolo, 'A')).toBe(true)
      expect(termsMod.terminalsOf(termsMod.useTerminalsStore.getState().byId, 'A')).toHaveLength(1)
      expect(termsMod.useTerminalsStore.getState().focusing).toBe(solo.termId)

      // 2. A also has a Files tab; moving to bottom keeps Files open on the right, focuses A, and opens A's bottom dock.
      const withFiles = setupUnfocusedRetainedTerminal(true)
      openSurfacesMod.moveTerminalPlacement('bottom', 'A')
      const afterWithFiles = viewMod.useViewStore.getState()
      expect(afterWithFiles.terminalPlacement).toBe('bottom')
      expect(afterWithFiles.layout.focus).toBe(withFiles.paneA)
      expect(afterWithFiles.retainedSidePanel).toBeNull()
      expect(afterWithFiles.sidePane['A']).toBe('files')
      expect(afterWithFiles.bottomTerminalOpen['A']).toBe(true)
      expect(termsMod.useTerminalsStore.getState().focusing).toBe(withFiles.termId)

      // 3. Moving A's bottom terminal back to side while B has a retained side panel clears retention and displays A's terminal.
      viewMod.useViewStore.setState({
        sidePane: { B: 'files' },
        sideTabs: { B: ['files'] },
        retainedSidePanel: { paneId: withFiles.paneB, panel: 'B' },
      })
      openSurfacesMod.moveTerminalPlacement('side', 'A')
      const afterBackToSide = viewMod.useViewStore.getState()
      expect(afterBackToSide.terminalPlacement).toBe('side')
      expect(afterBackToSide.sidePane['A']).toBe('terminal')
      expect(afterBackToSide.bottomTerminalOpen).toEqual({})
      expect(afterBackToSide.retainedSidePanel).toBeNull()
    })

    it('preserves manually dragged terminal tab order and selection across side <-> bottom moves (#7167)', async () => {
      stubWideWindow()
      const [viewMod, termsMod, surfaceTabsMod, openSurfacesMod] = await Promise.all([
        import('./view'),
        import('./terminals'),
        import('./surface-tabs'),
        import('@renderer/features/shell/open-surfaces'),
      ])

      const t1 = makeTerminal('T1', 'A', 100)
      const t2 = makeTerminal('T2', 'A', 200)
      const t3 = makeTerminal('T3', 'A', 300)
      const b1 = makeTerminal('B1', 'B', 100)
      const b2 = makeTerminal('B2', 'B', 200)

      // 1. Two terminals in side panel: drag T2 before T1, move to bottom, reorder in bottom, move back to side.
      termsMod.useTerminalsStore.setState({
        byId: {
          T1: { ...t1, activity: false, stale: false },
          T2: { ...t2, activity: false, stale: false },
        },
        active: { A: 'T2' },
        order: {},
        split: {},
        focusedSide: {},
        focusing: null,
        errors: {},
        controls: {},
      })
      viewMod.useViewStore.setState({
        terminalPlacement: 'side',
        sidePane: { A: 'terminal' },
        sideTabs: {},
        sideOrder: { A: ['terminal:T1', 'terminal:T2'] },
        sideDocs: {},
        sideDoc: {},
        bottomTerminalOpen: {},
      })

      surfaceTabsMod.moveSurfaceTab('A', ['terminal:T1', 'terminal:T2'], 'terminal:T2', 0)
      expect(viewMod.useViewStore.getState().sideOrder['A']).toEqual(['terminal:T2', 'terminal:T1'])

      openSurfacesMod.moveTerminalPlacement('bottom', 'A')
      expect(
        termsMod
          .terminalsOf(
            termsMod.useTerminalsStore.getState().byId,
            'A',
            termsMod.useTerminalsStore.getState().order['A'],
          )
          .map((t) => t.id),
      ).toEqual(['T2', 'T1'])
      expect(termsMod.useTerminalsStore.getState().active['A']).toBe('T2')
      expect(termsMod.useTerminalsStore.getState().focusing).toBe('T2')

      // Drag T1 back ahead of T2 in the bottom dock, then move back to side.
      termsMod.moveTerminal('A', 'T1', 0)
      openSurfacesMod.moveTerminalPlacement('side', 'A')
      expect(
        surfaceTabsMod.arrangeSurfaceKeys(viewMod.useViewStore.getState().sideOrder['A'], [
          'terminal:T1',
          'terminal:T2',
        ]),
      ).toEqual(['terminal:T1', 'terminal:T2'])
      expect(termsMod.useTerminalsStore.getState().active['A']).toBe('T2')

      // 2. Mixed with files + second panel affected globally: preserve terminal relative order and non-terminal relative positions.
      termsMod.useTerminalsStore.setState({
        byId: {
          T1: { ...t1, activity: false, stale: false },
          T2: { ...t2, activity: false, stale: false },
          T3: { ...t3, activity: false, stale: false },
          B1: { ...b1, activity: false, stale: false },
          B2: { ...b2, activity: false, stale: false },
        },
        active: { A: 'T3', B: 'B2' },
        order: {},
        split: {},
        focusedSide: {},
        focusing: null,
        errors: {},
        controls: {},
      })
      viewMod.useViewStore.setState({
        terminalPlacement: 'side',
        sidePane: { A: 'terminal', B: 'terminal' },
        sideTabs: { A: ['files'], B: ['git'] },
        sideDocs: {
          A: [{ kind: 'file', id: `${PROJECT}/a.ts`, preview: false }],
          B: [{ kind: 'file', id: `${PROJECT}/b.ts`, preview: false }],
        },
        sideOrder: {
          A: ['files:', 'terminal:T3', `file:${PROJECT}/a.ts`, 'terminal:T1', 'terminal:T2'],
          B: [`file:${PROJECT}/b.ts`, 'terminal:B2', 'git:', 'terminal:B1'],
        },
        sideDoc: {},
        bottomTerminalOpen: {},
      })

      // Move to bottom from panel A: both A and B sync their side order into terminals.order.
      openSurfacesMod.moveTerminalPlacement('bottom', 'A')
      expect(
        termsMod
          .terminalsOf(
            termsMod.useTerminalsStore.getState().byId,
            'A',
            termsMod.useTerminalsStore.getState().order['A'],
          )
          .map((t) => t.id),
      ).toEqual(['T3', 'T1', 'T2'])
      expect(
        termsMod
          .terminalsOf(
            termsMod.useTerminalsStore.getState().byId,
            'B',
            termsMod.useTerminalsStore.getState().order['B'],
          )
          .map((t) => t.id),
      ).toEqual(['B2', 'B1'])
      expect(termsMod.useTerminalsStore.getState().active['A']).toBe('T3')

      // Simulate SurfaceTabs re-recording remaining non-terminal tabs in A while docked at bottom.
      surfaceTabsMod.recordSurfaceOrder('A', ['files:', `file:${PROJECT}/a.ts`])

      // Reorder terminals in bottom dock for both A and B, then move back to side.
      termsMod.moveTerminal('A', 'T2', 0) // T2, T3, T1
      termsMod.moveTerminal('B', 'B1', 0) // B1, B2
      openSurfacesMod.moveTerminalPlacement('side', 'A')

      const finalOrderA = viewMod.useViewStore.getState().sideOrder['A'] ?? []
      expect(finalOrderA.filter((k) => !k.startsWith('terminal:'))).toEqual([
        'files:',
        `file:${PROJECT}/a.ts`,
      ])
      expect(finalOrderA.filter((k) => k.startsWith('terminal:'))).toEqual([
        'terminal:T2',
        'terminal:T3',
        'terminal:T1',
      ])

      const finalOrderB = viewMod.useViewStore.getState().sideOrder['B'] ?? []
      expect(finalOrderB.filter((k) => !k.startsWith('terminal:'))).toEqual([
        `file:${PROJECT}/b.ts`,
        'git:',
      ])
      expect(finalOrderB.filter((k) => k.startsWith('terminal:'))).toEqual([
        'terminal:B1',
        'terminal:B2',
      ])
      expect(termsMod.useTerminalsStore.getState().active['A']).toBe('T3')
      expect(termsMod.useTerminalsStore.getState().focusing).toBe('T3')
    })
  })

  describe('marketplace plugin notifications, community search paging, and stale MCP detail (#7156, #7157, #7158)', () => {
    function makeDeferred<T>() {
      let resolve!: (value: T) => void
      let reject!: (reason?: unknown) => void
      const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
      })
      return { promise, resolve, reject }
    }

    it('serializes rapid plugin channel toggles into marketplace store without overwriting the first choice (#7156)', async () => {
      const marketMod = await import('@renderer/stores/marketplace')
      const { createPluginChannelKindsPool } = await import('@shared/plugin-channels')
      type PluginNoticeKind = import('@shared/plugin-channels').PluginNoticeKind
      type InstalledKettuPlugin = import('@shared/plugins').InstalledKettuPlugin

      const makePlugin = (kinds: PluginNoticeKind[]): InstalledKettuPlugin => ({
        id: 'acme-notify',
        source: { kind: 'local', path: '/tmp/acme-notify' },
        development: false,
        enabled: true,
        installedAt: 1,
        updatedAt: 1,
        revision: 'rev-1',
        origin: null,
        kept: { skills: [], servers: [], workflows: [] },
        previous: null,
        held: null,
        updateError: null,
        contents: {
          name: 'acme-notify',
          title: 'Acme Notify',
          description: 'Test notification plugin',
          version: '1.0.0',
          author: null,
          homepage: null,
          repository: null,
          license: null,
          titles: {},
          descriptions: {},
          kettu: null,
          icon: null,
          skills: [],
          servers: [],
          workflows: [],
          themes: [],
          commands: [],
          roles: [],
          templates: [],
          script: null,
          events: [],
          settings: [],
          permissions: [],
          tools: [],
          views: [],
          mentions: [],
          links: [],
          channels: [{ id: 'alerts', title: { en: 'Alerts' } }],
          hooks: false,
          warnings: [],
        },
        values: {},
        secretsSet: [],
        channelKinds: kinds.length > 0 ? { alerts: [...kinds] } : {},
      })

      let hostKinds: PluginNoticeKind[] | undefined
      const sent: PluginNoticeKind[][] = []
      const gates: Array<ReturnType<typeof makeDeferred<InstalledKettuPlugin>>> = []
      const request = vi.fn((method: string, params?: unknown) => {
        if (method === 'plugins.setChannelKinds') {
          const { kinds } = params as { kinds: PluginNoticeKind[] }
          sent.push([...kinds])
          const gate = makeDeferred<InstalledKettuPlugin>()
          gates.push(gate)
          return gate.promise
        }
        return Promise.resolve(undefined)
      })
      const store = marketMod.createMarketplaceStore(
        request as unknown as import('@renderer/lib/host').HostRequest,
        vi.fn().mockResolvedValue({}),
      )
      store.getState().putPlugin(makePlugin([]))

      const pool = createPluginChannelKindsPool<InstalledKettuPlugin>({
        onSaved: (plugin) => store.getState().putPlugin(plugin),
      })
      const queue = pool.get(
        'acme-notify\0alerts',
        (kinds) =>
          request('plugins.setChannelKinds', {
            pluginId: 'acme-notify',
            channel: 'alerts',
            kinds,
          }) as Promise<InstalledKettuPlugin>,
      )

      const stored = () =>
        store.getState().plugins?.find((p) => p.id === 'acme-notify')?.channelKinds?.alerts ?? []

      const first = queue.toggle(stored(), 'turnEnded', true)
      const second = queue.toggle(stored(), 'error', true)
      expect(sent).toEqual([['turnEnded']])

      // Host applies full-array replacement for request #1.
      hostKinds = [...sent[0]!]
      gates[0]!.resolve(makePlugin(hostKinds))
      await Promise.resolve()
      await Promise.resolve()

      // Request #2 merges both switches instead of replacing with ['error'] alone.
      expect(sent).toEqual([['turnEnded'], ['turnEnded', 'error']])
      hostKinds = [...sent[1]!]
      gates[1]!.resolve(makePlugin(hostKinds))

      expect(await first).toBeNull()
      expect(await second).toBeNull()
      expect(hostKinds).toEqual(['turnEnded', 'error'])
      expect(stored()).toEqual(['turnEnded', 'error'])
    })

    it('paginates unified community search results with retry and exposes later-page categories (#7157)', async () => {
      const marketMod = await import('@renderer/stores/marketplace')
      const discoverMod = await import('@renderer/features/marketplace/discover-model')
      type CommunityItem = import('@shared/market-community').CommunityItem

      const makeItem = (id: string, kind: 'skill' | 'theme'): CommunityItem => ({
        id,
        slug: id,
        kind,
        name: `Shared ${id}`,
        description: `Shared ${kind} description`,
        handle: 'kettu',
        official: true,
        installs: 10,
        version: '1.0.0',
        updatedAt: '2026-12-01T00:00:00.000Z',
        visibility: 'public',
      })

      const page1Skills = Array.from({ length: 24 }, (_, idx) =>
        makeItem(`skill-${idx + 1}`, 'skill'),
      )
      const page2Theme = makeItem('theme-1', 'theme')
      let page2Attempts = 0
      const staleGate = makeDeferred<{
        signedIn: boolean
        items: CommunityItem[]
        yours: CommunityItem[]
        next: string | null
        total: number | null
        error: string | null
      }>()

      const request = vi.fn((method: string, params?: unknown) => {
        if (method === 'market.community') {
          const { q, cursor } = (params ?? {}) as { q?: string; cursor?: string }
          if (q === 'shared' && !cursor) {
            return Promise.resolve({
              signedIn: true,
              items: page1Skills,
              yours: [],
              next: 'cursor-2',
              total: null,
              error: null,
            })
          }
          if (q === 'shared' && cursor === 'cursor-2') {
            page2Attempts++
            if (page2Attempts === 1) {
              return Promise.reject(new Error('temporary failure'))
            }
            return Promise.resolve({
              signedIn: true,
              items: [page2Theme],
              yours: [],
              next: null,
              total: null,
              error: null,
            })
          }
          if (q === 'old-query' && !cursor) {
            return Promise.resolve({
              signedIn: true,
              items: [makeItem('old-skill', 'skill')],
              yours: [],
              next: 'old-cursor',
              total: null,
              error: null,
            })
          }
          if (q === 'old-query' && cursor === 'old-cursor') {
            return staleGate.promise
          }
          if (q === 'new-query' && !cursor) {
            return Promise.resolve({
              signedIn: true,
              items: [makeItem('new-skill', 'skill')],
              yours: [],
              next: null,
              total: null,
              error: null,
            })
          }
        }
        return Promise.resolve(undefined)
      })

      const store = marketMod.createMarketplaceStore(
        request as unknown as import('@renderer/lib/host').HostRequest,
        vi.fn().mockResolvedValue({}),
      )

      const sources = () => ({
        catalog: null,
        catalogPending: false,
        skills: null,
        skillsPending: false,
        workflows: [],
        workflowsPending: false,
        nativePlugins: [],
        search: store.getState().search,
        communityPages: store.getState().communityPages,
      })

      await store.getState().loadCommunity({ q: 'shared' })
      const buckets1 = discoverMod.buildSearchBuckets(sources(), 'shared', 'shared', 'en')
      expect(buckets1.counts.all).toBe(24)
      expect(buckets1.counts.skills).toBe(24)
      expect(buckets1.counts.themes).toBe(0)
      expect(buckets1.hasMorePages).toBe(true)
      expect(buckets1.moreError).toBeNull()
      expect(buckets1.communityScope).toEqual({ q: 'shared' })

      // First loadMore fails -> error is surfaced while keeping page 1 items and cursor intact for retry.
      await store.getState().loadMoreCommunity(buckets1.communityScope!)
      const bucketsFailed = discoverMod.buildSearchBuckets(sources(), 'shared', 'shared', 'en')
      expect(bucketsFailed.counts.all).toBe(24)
      expect(bucketsFailed.hasMorePages).toBe(true)
      expect(bucketsFailed.moreError).toBe('temporary failure')

      // Retrying loadMore succeeds -> page 2 theme appears and cursor closes.
      await store.getState().loadMoreCommunity(bucketsFailed.communityScope!)
      const buckets2 = discoverMod.buildSearchBuckets(sources(), 'shared', 'shared', 'en')
      expect(buckets2.counts.all).toBe(25)
      expect(buckets2.counts.skills).toBe(24)
      expect(buckets2.counts.themes).toBe(1)
      expect(buckets2.hasMorePages).toBe(false)
      expect(buckets2.moreError).toBeNull()

      // Stale loadMoreCommunity from an earlier query resolving after switching queries must not overwrite state.
      await store.getState().loadCommunity({ q: 'old-query' })
      const staleMore = store.getState().loadMoreCommunity({ q: 'old-query' })
      await store.getState().loadCommunity({ q: 'new-query' })
      staleGate.resolve({
        signedIn: true,
        items: [makeItem('late-item', 'theme')],
        yours: [],
        next: null,
        total: null,
        error: null,
      })
      await staleMore
      const newKey = marketMod.communityScopeKey({ q: 'new-query' })
      expect(store.getState().communityPages[newKey]?.items.map((item) => item.id)).toEqual([
        'new-skill',
      ])
    })

    it('keeps clicked online MCP search cards resolvable while the next query is pending and after it returns empty (#7158)', async () => {
      const marketMod = await import('@renderer/stores/marketplace')
      const discoverMod = await import('@renderer/features/marketplace/discover-model')
      const modelMod = await import('@renderer/features/marketplace/model')
      type CatalogServer = import('@shared/marketplace').CatalogServer

      const alphaPapers: CatalogServer = {
        id: 'io.example/alpha-papers',
        title: 'Alpha Papers',
        publisher: 'example',
        official: false,
        description: 'Search academic papers',
        version: '1.0.0',
        updated: null,
        repository: null,
        website: null,
        brand: null,
        spec: {
          type: 'http',
          transport: 'streamable-http',
          url: 'https://example.com/mcp',
          headers: [],
        },
      }

      const bravoGate = makeDeferred<{
        query: string
        items: CatalogServer[]
        error: string | null
      }>()
      const request = vi.fn((method: string, params?: unknown) => {
        if (method === 'market.search') {
          const { query } = params as { query: string }
          if (query === 'alpha') {
            return Promise.resolve({ query: 'alpha', items: [alphaPapers], error: null })
          }
          if (query === 'bravo') {
            return bravoGate.promise
          }
        }
        return Promise.resolve(undefined)
      })

      const store = marketMod.createMarketplaceStore(
        request as unknown as import('@renderer/lib/host').HostRequest,
        vi.fn().mockResolvedValue({}),
      )
      const scope = {
        useMarketplaceStore: store,
      } as unknown as import('@renderer/stores/host-scope').HostScope

      // 1. Search "alpha" -> Alpha Papers appears and opens cleanly.
      await store.getState().find('alpha')
      expect(modelMod.catalogEntry(scope, alphaPapers.id)).toEqual(alphaPapers)
      expect(modelMod.findListing(scope, alphaPapers.id, [])?.title).toBe('Alpha Papers')

      // 2. Edit search to "bravo" -> while in flight, previousResult keeps Alpha Papers visible in the list.
      const bravoPending = store.getState().find('bravo')
      const pendingBuckets = discoverMod.buildSearchBuckets(
        {
          catalog: null,
          catalogPending: false,
          skills: null,
          skillsPending: false,
          workflows: [],
          workflowsPending: false,
          nativePlugins: [],
          search: store.getState().search,
          communityPages: {},
        },
        'bravo',
        'bravo',
        'en',
      )
      expect(pendingBuckets.byKind.mcp.map((entry) => entry.key)).toEqual([`mcp:${alphaPapers.id}`])

      // Even before snapshotting, detail lookup resolves from previousResult while in flight.
      expect(modelMod.catalogEntry(scope, alphaPapers.id)).toEqual(alphaPapers)
      expect(modelMod.findListing(scope, alphaPapers.id, [])?.title).toBe('Alpha Papers')

      // Clicking the visible card snapshots it in the store before opening the detail page.
      store.getState().rememberServer(alphaPapers)

      // 3. "bravo" resolves with an empty list -> Alpha Papers disappears from search results,
      //    but the opened detail page still resolves its entry and listing cleanly.
      bravoGate.resolve({ query: 'bravo', items: [], error: null })
      await bravoPending
      const settledBuckets = discoverMod.buildSearchBuckets(
        {
          catalog: null,
          catalogPending: false,
          skills: null,
          skillsPending: false,
          workflows: [],
          workflowsPending: false,
          nativePlugins: [],
          search: store.getState().search,
          communityPages: {},
        },
        'bravo',
        'bravo',
        'en',
      )
      expect(settledBuckets.byKind.mcp).toEqual([])
      expect(modelMod.catalogEntry(scope, alphaPapers.id)).toEqual(alphaPapers)
      expect(modelMod.findListing(scope, alphaPapers.id, [])?.title).toBe('Alpha Papers')

      // 4. Clearing search still preserves the opened server snapshot.
      store.getState().clearSearch()
      expect(modelMod.catalogEntry(scope, alphaPapers.id)).toEqual(alphaPapers)
    })
  })

  describe('New session copied quote expansion and draft recovery (#7092)', () => {
    beforeEach(() => {
      vi.doMock('@renderer/features/session/markdown/preload', () => ({
        loadMarkdown: () => Promise.resolve(undefined),
        preloadRenderers: () => {},
      }))
    })

    afterEach(() => {
      vi.doUnmock('@renderer/features/session/markdown/preload')
    })

    it('expands pasted inline quote chips into Markdown blockquotes in first message while preserving raw chips on failure recovery', async () => {
      const actionsMod = await import('@renderer/app/actions')
      const draftsMod = await import('@renderer/features/session/composer/drafts')
      const quotesMod = await import('@renderer/features/session/composer/draft-quotes')
      const modelsMod = await import('@renderer/features/session/composer/model-mentions')
      const chipsMod = await import('@renderer/features/session/composer/chips')
      const firstPromptMod = await import('@renderer/features/session/new-session/first-prompt')
      const viewMod = await import('./view')
      const layoutMod = await import('@renderer/features/split/layout')

      const projectPath = '/repo/quote-new-session'
      const draftKey = draftsMod.newSessionDraftId({ projectPath })

      // 1. Copy a quote block from an existing session and paste it structurally into a new session.
      const sourceSession = 'sess-quote-source'
      const copiedQuote = quotesMod.addDraftQuote(sourceSession, '', {
        text: '原文中的里程碑',
        entryId: 'entry-1',
        turnNumber: 1,
      })!
      const rawCopied = quotesMod.quoteToken(copiedQuote.id)
      const encoded = quotesMod.encodeClipboardQuotes(rawCopied, [copiedQuote])
      expect(encoded).not.toBeNull()
      const decoded = quotesMod.decodeClipboardQuotes(encoded!)
      expect(decoded).not.toBeNull()

      const pastedPureQuote = quotesMod.importDraftQuotes(
        draftKey,
        '',
        decoded!.raw,
        decoded!.quotes,
      )
      draftsMod.writeDraft(draftKey, pastedPureQuote)
      draftsMod.flushDraft(draftKey)

      const builtPure = firstPromptMod.buildNewSessionFirstPrompt({
        rawText: pastedPureQuote,
        quotes: quotesMod.draftQuotes(draftKey),
        modelMentions: [],
        browserAnnotations: [],
        artifacts: [],
        attachments: [],
        surfaces: chipsMod.NO_SURFACES,
        pluginMentions: [],
      })
      expect(builtPure.baseText).toBe('> 原文中的里程碑')
      expect(builtPure.content).toEqual([{ type: 'text', text: '> 原文中的里程碑' }])
      expect(builtPure.text).not.toContain('[[quote:')

      // 2. Submit through createSession: first attempt fails -> raw chip and quote metadata restore;
      //    second attempt succeeds -> sessions.create receives expanded blockquote and clears draft.
      viewMod.openNewSession(projectPath, 'claude-code')
      const paneId = layoutMod.focusedPane(viewMod.useViewStore.getState().layout).id
      const createCalls: HostParams<'sessions.create'>[] = []
      hostMock.mockImplementation((method: string, params?: unknown) => {
        if (method === 'sessions.create') {
          createCalls.push(params as HostParams<'sessions.create'>)
          if (createCalls.length === 1) return Promise.reject(new Error('temporary create failure'))
          return Promise.resolve({
            id: 'sess-created-7092',
            agentId: 'claude-code',
            projectPath,
            scratch: false,
            acpSessionId: null,
            status: 'ready',
            title: 'Quote session',
            createdAt: 100,
            updatedAt: 200,
            parentId: null,
            origin: 'user',
            attention: 'none',
            permissionCount: 0,
            archivedAt: null,
            pinnedAt: null,
            routine: null,
            description: null,
            missing: false,
            branch: null,
            pr: null,
            cache: null,
            model: null,
          } satisfies SessionSummary)
        }
        if (method === 'sessions.snapshot') {
          return Promise.resolve(makeSnapshot('sess-created-7092', 1))
        }
        return Promise.resolve(undefined)
      })

      await actionsMod.startNewSession(
        'claude-code',
        projectPath,
        builtPure.content,
        null,
        null,
        null,
        null,
        null,
        paneId,
        { draft: draftKey, text: builtPure.baseText },
      )
      expect(createCalls).toHaveLength(1)
      expect(createCalls[0]!.prompt).toEqual([{ type: 'text', text: '> 原文中的里程碑' }])
      // Failed create must restore the raw quote chip token and its quote entry, not raw placeholder loss.
      expect(draftsMod.readDraft(draftKey)).toBe(pastedPureQuote)
      expect(quotesMod.draftQuotes(draftKey)).toEqual([
        expect.objectContaining({ text: '原文中的里程碑' }),
      ])

      // Retry after clearing draft: if retry also fails, empty-draft fallback writes expanded blockquote
      // rather than an unresolved `[[quote:...]]` placeholder.
      quotesMod.setDraftQuotes(draftKey, [])
      draftsMod.clearDraft(draftKey)
      hostMock.mockRejectedValueOnce(new Error('second failure'))
      await actionsMod.createSession(
        'claude-code',
        projectPath,
        null,
        builtPure.content,
        null,
        null,
        paneId,
        null,
        null,
        null,
        { draft: draftKey, text: builtPure.baseText },
      )
      expect(draftsMod.readDraft(draftKey)).toBe('> 原文中的里程碑')
      expect(draftsMod.readDraft(draftKey)).not.toContain('[[quote:')

      // 3. Mixed body text + multiple quotes + model mention expands cleanly in order.
      const mixedKey = draftsMod.newSessionDraftId({ projectPath: '/repo/quote-mixed' })
      const qA = quotesMod.addDraftQuote(mixedKey, '', { text: 'First milestone\nLine two' })!
      const qB = quotesMod.addDraftQuote(mixedKey, quotesMod.quoteToken(qA.id), {
        text: 'Second milestone',
      })!
      const modelToken = modelsMod.addDraftModelMention(mixedKey, '', {
        agentId: 'codex',
        agentName: 'Codex',
        harnessId: 'codex',
        modelId: 'gpt-5',
        modelName: 'GPT-5',
      })!
      const mixedRaw = `Compare ${quotesMod.quoteToken(qA.id)} with ${quotesMod.quoteToken(qB.id)} using ${modelToken}`
      draftsMod.writeDraft(mixedKey, mixedRaw)
      draftsMod.flushDraft(mixedKey)

      const builtMixed = firstPromptMod.buildNewSessionFirstPrompt({
        rawText: mixedRaw,
        quotes: quotesMod.draftQuotes(mixedKey),
        modelMentions: modelsMod.draftModelMentions(mixedKey),
        browserAnnotations: [],
        artifacts: [],
        attachments: [],
        surfaces: chipsMod.NO_SURFACES,
        pluginMentions: [],
      })
      expect(builtMixed.baseText).toContain(
        'Compare\n\n> First milestone\n> Line two\n\nwith\n\n> Second milestone\n\nusing ',
      )
      expect(builtMixed.baseText).not.toContain('[[quote:')
      expect(builtMixed.baseText).not.toContain('[[model:')

      await actionsMod.createSession(
        'claude-code',
        '/repo/quote-mixed',
        null,
        builtMixed.content,
        null,
        null,
        '',
        null,
        null,
        null,
        { draft: mixedKey, text: builtMixed.baseText },
      )
      // Successful create matched draftIsPrompt and cleared the mixed draft cleanly.
      expect(draftsMod.readDraft(mixedKey)).toBe('')
      expect(quotesMod.draftQuotes(mixedKey)).toEqual([])
      expect(modelsMod.draftModelMentions(mixedKey)).toEqual([])
    })
  })

  describe('editQueuedMessage session-switch persistence and attachment cap guards (#7083, #7082)', () => {
    const makeAtt = (id: string, name = `${id}.png`): Attachment => ({
      id,
      type: 'image',
      name,
      uri: null,
      mimeType: 'image/png',
      size: 256,
      sent: null,
      thumb: null,
      blob: null,
    })

    const makeDraftTile = (id: string) => ({
      key: `tile-${id}`,
      name: `${id}.png`,
      kind: 'image' as const,
      status: 'ready' as const,
      attachment: makeAtt(id),
      thumb: null,
      size: 256,
      pixels: null,
      scaled: null,
      error: null,
    })

    it('merges dequeued text into session A persisted draft when switching to session B while unqueue is in flight (#7083)', async () => {
      const actionsMod = await import('@renderer/app/actions')
      const eventsMod = await import('@renderer/app/events')
      const draftsMod = await import('@renderer/features/session/composer/drafts')
      const viewMod = await import('./view')

      const sessionA = 'sess-7083-a'
      const sessionB = 'sess-7083-b'

      viewMod.openSession(sessionA, '/repo/a')
      draftsMod.writeDraft(sessionA, 'existing')
      draftsMod.flushDraft(sessionA)

      const unqueueGate = deferred<void>()
      const hostCalls: Array<{ method: string; params: unknown }> = []
      hostMock.mockImplementation((method: string, params?: unknown) => {
        hostCalls.push({ method, params })
        if (method === 'sessions.unqueue') return unqueueGate.promise
        return Promise.resolve(undefined)
      })

      const events: import('@renderer/app/events').AppEvent[] = []
      const stopEvents = eventsMod.onAppEvent((event) => events.push(event))

      try {
        const editing = actionsMod.editQueuedMessage(
          sessionA,
          { id: 'q-7083', content: [{ type: 'text', text: 'queued' }] },
          null,
        )

        // Immediately switch to session B before sessions.unqueue returns (unmounting A's composer).
        viewMod.openSession(sessionB, '/repo/b')
        draftsMod.flushDraft(sessionA)

        unqueueGate.resolve(undefined)
        const overflow = await editing
        expect(overflow).toBe(0)

        // Session A persisted draft holds both existing + queued; session B stays untouched.
        expect(draftsMod.readDraft(sessionA)).toBe('existing\n\nqueued')
        expect(draftsMod.readDraft(sessionB)).toBe('')
        expect(events).toEqual([{ kind: 'draft-written', draft: sessionA, focus: true }])
        expect(hostCalls).toEqual([
          {
            method: 'sessions.unqueue',
            params: { sessionId: sessionA, itemId: 'q-7083', holdForEdit: true },
          },
          {
            method: 'sessions.discardUnqueued',
            params: { sessionId: sessionA, itemId: 'q-7083' },
          },
        ])

        // Simulate switching back to A after full module reload: persisted localStorage holds both.
        vi.resetModules()
        const reloadedDrafts = await import('@renderer/features/session/composer/drafts')
        expect(reloadedDrafts.readDraft(sessionA)).toBe('existing\n\nqueued')
        expect(reloadedDrafts.readDraft(sessionB)).toBe('')
      } finally {
        stopEvents()
      }
    })

    it('blocks editing a queued screenshot before unqueue when draft already has 20 attachments and allows 19+1 or text-only (#7082)', async () => {
      const actionsMod = await import('@renderer/app/actions')
      const draftsMod = await import('@renderer/features/session/composer/drafts')
      const attachmentsStore = await import('@renderer/stores/attachments')

      const sessionFull = 'sess-7082-full'
      const existing20 = Array.from({ length: ATTACHMENT_LIMIT }, (_, i) =>
        makeDraftTile(`att-draft-${i}`),
      )
      attachmentsStore.setDraftAttachments(sessionFull, existing20)
      draftsMod.writeDraft(sessionFull, 'full draft')

      const removedIds: string[] = []
      const unqueueCalls: unknown[] = []
      hostMock.mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.unqueue') unqueueCalls.push(params)
        if (method === 'attachments.remove') removedIds.push(String(params?.id))
        return Promise.resolve(undefined)
      })

      const queuedShot = makeAtt('att-queued-shot', 'screenshot.png')
      const overflowFull = await actionsMod.editQueuedMessage(
        sessionFull,
        {
          id: 'q-shot-full',
          content: [
            { type: 'text', text: 'Queued with shot' },
            { type: 'ref', ref: { kind: 'attachment', attachment: queuedShot } },
          ],
        },
        null,
      )
      expect(overflowFull).toBe(1)
      expect(unqueueCalls).toEqual([])
      expect(removedIds).toEqual([])
      expect(draftsMod.readDraft(sessionFull)).toBe('full draft')
      expect(attachmentsStore.draftAttachments(sessionFull)).toHaveLength(ATTACHMENT_LIMIT)

      // Text-only queued message still restores even when draft has 20 attachments.
      const overflowTextOnly = await actionsMod.editQueuedMessage(
        sessionFull,
        {
          id: 'q-text-only',
          content: [{ type: 'text', text: 'Plain text queued' }],
        },
        null,
      )
      expect(overflowTextOnly).toBe(0)
      expect(unqueueCalls).toHaveLength(1)
      expect(removedIds).toEqual([])
      expect(draftsMod.readDraft(sessionFull)).toBe('full draft\n\nPlain text queued')
      expect(attachmentsStore.draftAttachments(sessionFull)).toHaveLength(ATTACHMENT_LIMIT)

      // With 19 existing attachments: a 2-attachment queued item is blocked pre-flight,
      // while a 1-attachment queued item succeeds without deleting any cache record.
      const session19 = 'sess-7082-19'
      attachmentsStore.setDraftAttachments(
        session19,
        Array.from({ length: ATTACHMENT_LIMIT - 1 }, (_, i) => makeDraftTile(`att-19-${i}`)),
      )
      unqueueCalls.length = 0
      removedIds.length = 0

      const overflow19Plus2 = await actionsMod.editQueuedMessage(
        session19,
        {
          id: 'q-two-shots',
          content: [
            { type: 'ref', ref: { kind: 'attachment', attachment: makeAtt('att-q-a') } },
            { type: 'ref', ref: { kind: 'attachment', attachment: makeAtt('att-q-b') } },
          ],
        },
        null,
      )
      expect(overflow19Plus2).toBe(1)
      expect(unqueueCalls).toEqual([])
      expect(removedIds).toEqual([])

      const overflow19Plus1 = await actionsMod.editQueuedMessage(
        session19,
        {
          id: 'q-one-shot',
          content: [{ type: 'ref', ref: { kind: 'attachment', attachment: queuedShot } }],
        },
        null,
      )
      expect(overflow19Plus1).toBe(0)
      expect(unqueueCalls).toEqual([
        { sessionId: session19, itemId: 'q-one-shot', holdForEdit: true },
      ])
      expect(removedIds).toEqual([])
      expect(attachmentsStore.draftAttachments(session19)).toHaveLength(ATTACHMENT_LIMIT)
      expect(
        attachmentsStore
          .draftAttachments(session19)
          .some((item) => item.attachment?.id === queuedShot.id),
      ).toBe(true)
    })

    it('rolls back unqueue without deleting attachment cache if draft fills up while unqueue is in flight, and reserves slots against concurrent edits (#7082)', async () => {
      const actionsMod = await import('@renderer/app/actions')
      const draftsMod = await import('@renderer/features/session/composer/drafts')
      const attachmentsStore = await import('@renderer/stores/attachments')

      const sessionId = 'sess-7082-race'
      const initial19 = Array.from({ length: ATTACHMENT_LIMIT - 1 }, (_, i) =>
        makeDraftTile(`att-race-${i}`),
      )
      attachmentsStore.setDraftAttachments(sessionId, initial19)
      draftsMod.writeDraft(sessionId, 'race draft')

      const unqueueGate = deferred<void>()
      const removedIds: string[] = []
      const restoreCalls: unknown[] = []
      const discardCalls: unknown[] = []
      const unqueueCalls: unknown[] = []

      hostMock.mockImplementation((method: string, params?: Record<string, unknown>) => {
        if (method === 'sessions.unqueue') {
          unqueueCalls.push(params)
          return unqueueGate.promise
        }
        if (method === 'sessions.restoreUnqueued') {
          restoreCalls.push(params)
          return Promise.resolve({ restored: true })
        }
        if (method === 'sessions.discardUnqueued') {
          discardCalls.push(params)
          return Promise.resolve(undefined)
        }
        if (method === 'attachments.remove') {
          removedIds.push(String(params?.id))
          return Promise.resolve(undefined)
        }
        return Promise.resolve(undefined)
      })

      const shot1 = makeAtt('att-race-shot-1', 'shot1.png')
      const shot2 = makeAtt('att-race-shot-2', 'shot2.png')

      // Start editing first queued item (19 + 1 = 20 -> passes pre-flight and reserves 1 slot).
      const editFirst = actionsMod.editQueuedMessage(
        sessionId,
        {
          id: 'q-race-1',
          content: [
            { type: 'text', text: 'First shot text' },
            { type: 'ref', ref: { kind: 'attachment', attachment: shot1 } },
          ],
        },
        null,
      )

      // Concurrent edit of second queued item sees 19 + 1 reserved + 1 = 21 -> rejected pre-flight!
      const overflowSecond = await actionsMod.editQueuedMessage(
        sessionId,
        {
          id: 'q-race-2',
          content: [{ type: 'ref', ref: { kind: 'attachment', attachment: shot2 } }],
        },
        null,
      )
      expect(overflowSecond).toBe(1)
      expect(unqueueCalls).toEqual([{ sessionId, itemId: 'q-race-1', holdForEdit: true }])

      // While first unqueue is still in flight, user adds a 20th attachment directly to the draft.
      attachmentsStore.setDraftAttachments(sessionId, [...initial19, makeDraftTile('att-user-20')])

      // First unqueue resolves -> post-unqueue re-check detects overflow, rolls back via
      // sessions.restoreUnqueued, keeps draft untouched, and NEVER calls attachments.remove.
      unqueueGate.resolve(undefined)
      const overflowFirst = await editFirst
      expect(overflowFirst).toBe(1)
      expect(restoreCalls).toEqual([{ sessionId, itemId: 'q-race-1' }])
      expect(discardCalls).toEqual([])
      expect(removedIds).toEqual([])
      expect(draftsMod.readDraft(sessionId)).toBe('race draft')
      expect(attachmentsStore.draftAttachments(sessionId)).toHaveLength(ATTACHMENT_LIMIT)
      expect(
        attachmentsStore
          .draftAttachments(sessionId)
          .some((item) => item.attachment?.id === shot1.id),
      ).toBe(false)
    })
  })

  describe('CommandLogsDialog stop state and error isolation (#7080)', () => {
    interface HookEffectSlot {
      deps: readonly unknown[] | undefined
      create: () => void | (() => void)
      cleanup?: (() => void) | void
    }

    interface HookInstance {
      cursor: number
      states: unknown[]
      effects: (HookEffectSlot | undefined)[]
      pendingEffects: number[]
      mounted: boolean
      inRender: boolean
      needsRerender: boolean
      renderFn: () => unknown
      lastResult: unknown
    }

    interface ReactEl {
      type: unknown
      props: Record<string, unknown>
    }

    let activeHook: HookInstance | null = null

    function depsChanged(
      prev: readonly unknown[] | undefined,
      next: readonly unknown[] | undefined,
    ): boolean {
      if (!prev || !next || prev.length !== next.length) return true
      for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true
      return false
    }

    function flushHookEffects(inst: HookInstance): void {
      const queue = inst.pendingEffects.splice(0)
      for (const idx of queue) {
        const slot = inst.effects[idx]
        if (!slot) continue
        if (typeof slot.cleanup === 'function') slot.cleanup()
        slot.cleanup = slot.create()
      }
    }

    function runHookRender<T>(inst: HookInstance): T {
      let guard = 0
      do {
        if (++guard > 25) throw new Error('Too many synchronous re-renders in dialog test harness')
        inst.needsRerender = false
        inst.cursor = 0
        const prev = activeHook
        activeHook = inst
        inst.inRender = true
        try {
          inst.lastResult = inst.renderFn()
        } finally {
          inst.inRender = false
          activeHook = prev
        }
      } while (inst.needsRerender && inst.mounted)
      flushHookEffects(inst)
      return inst.lastResult as T
    }

    function mountDialog<T>(renderFn: () => T) {
      const inst: HookInstance = {
        cursor: 0,
        states: [],
        effects: [],
        pendingEffects: [],
        mounted: true,
        inRender: false,
        needsRerender: false,
        renderFn,
        lastResult: undefined,
      }
      runHookRender<T>(inst)
      return {
        get current(): T {
          return inst.lastResult as T
        },
        rerender(): T {
          return runHookRender<T>(inst)
        },
        unmount(): void {
          inst.mounted = false
          for (const slot of inst.effects) {
            if (typeof slot?.cleanup === 'function') slot.cleanup()
          }
          inst.effects.length = 0
          inst.pendingEffects.length = 0
        },
      }
    }

    function isReactEl(node: unknown): node is ReactEl {
      return (
        typeof node === 'object' &&
        node !== null &&
        'type' in node &&
        'props' in node &&
        typeof (node as { props: unknown }).props === 'object' &&
        (node as { props: unknown }).props !== null
      )
    }

    function collectElements(
      node: unknown,
      match: (el: ReactEl) => boolean,
      out: ReactEl[] = [],
    ): ReactEl[] {
      if (Array.isArray(node)) {
        for (const child of node) collectElements(child, match, out)
        return out
      }
      if (!isReactEl(node)) return out
      if (match(node)) out.push(node)
      if ('children' in node.props) collectElements(node.props.children, match, out)
      return out
    }

    function extractText(node: unknown): string {
      if (typeof node === 'string' || typeof node === 'number') return String(node)
      if (Array.isArray(node)) return node.map(extractText).join('')
      if (isReactEl(node) && 'children' in node.props) return extractText(node.props.children)
      return ''
    }

    afterEach(() => {
      activeHook = null
      vi.unstubAllGlobals()
      vi.doUnmock('react')
      vi.doUnmock('react-i18next')
      vi.doUnmock('@renderer/components/ui/button')
      vi.doUnmock('@renderer/components/ui/dialog')
      vi.doUnmock('@renderer/features/board/use-task-log')
    })

    it('keeps task B stop button enabled, ask_agent label accurate, and error banner isolated when task A settles after switching (#7080)', async () => {
      vi.resetModules()
      vi.stubGlobal('window', {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })

      vi.doMock('react', async () => {
        const actual = await vi.importActual<typeof import('react')>('react')
        const mockEffect = (create: () => void | (() => void), deps?: readonly unknown[]) => {
          const inst = activeHook
          if (!inst) return
          const idx = inst.cursor++
          const prev = inst.effects[idx]
          if (!prev || depsChanged(prev.deps, deps)) {
            inst.effects[idx] = { deps, create, cleanup: prev?.cleanup }
            inst.pendingEffects.push(idx)
          }
        }
        const mocked = {
          ...actual,
          memo: <T>(component: T) => component,
          useState: <T>(initial: T | (() => T)) => {
            const inst = activeHook
            if (!inst) return actual.useState(initial)
            const idx = inst.cursor++
            if (!(idx in inst.states)) {
              inst.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial
            }
            const setState = (next: T | ((prev: T) => T)): void => {
              if (!inst.mounted) return
              const prev = inst.states[idx] as T
              const value = typeof next === 'function' ? (next as (prev: T) => T)(prev) : next
              if (Object.is(prev, value)) return
              inst.states[idx] = value
              if (inst.inRender) {
                inst.needsRerender = true
              } else {
                runHookRender(inst)
              }
            }
            return [inst.states[idx] as T, setState] as const
          },
          useRef: <T>(initial: T) => {
            const inst = activeHook
            if (!inst) return actual.useRef(initial)
            const idx = inst.cursor++
            if (!(idx in inst.states)) inst.states[idx] = { current: initial }
            return inst.states[idx] as { current: T }
          },
          useMemo: <T>(factory: () => T, deps?: readonly unknown[]) => {
            const inst = activeHook
            if (!inst) return actual.useMemo(factory, deps as never)
            const idx = inst.cursor++
            const prev = inst.states[idx] as { value: T; deps?: readonly unknown[] } | undefined
            if (!prev || depsChanged(prev.deps, deps)) {
              const value = factory()
              inst.states[idx] = { value, deps }
              return value
            }
            return prev.value
          },
          useCallback: <T extends (...args: never[]) => unknown>(
            fn: T,
            deps?: readonly unknown[],
          ) => {
            const inst = activeHook
            if (!inst) return actual.useCallback(fn, deps as never)
            const idx = inst.cursor++
            const prev = inst.states[idx] as { value: T; deps?: readonly unknown[] } | undefined
            if (!prev || depsChanged(prev.deps, deps)) {
              inst.states[idx] = { value: fn, deps }
              return fn
            }
            return prev.value
          },
          useEffect: mockEffect,
          useLayoutEffect: mockEffect,
        }
        return { ...mocked, default: mocked }
      })

      vi.doMock('react-i18next', async () => {
        const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next')
        return {
          ...actual,
          useTranslation: () => ({
            t: (key: string, opts?: Record<string, unknown>) =>
              opts ? `${key}:${JSON.stringify(opts)}` : key,
          }),
        }
      })

      const ButtonStub = (props: Record<string, unknown>) => props
      vi.doMock('@renderer/components/ui/button', () => ({ Button: ButtonStub }))
      vi.doMock('@renderer/components/ui/dialog', () => ({
        Dialog: (props: Record<string, unknown>) => props.children ?? null,
        DialogContent: (props: Record<string, unknown>) => props.children ?? null,
        DialogHeader: (props: Record<string, unknown>) => props.children ?? null,
        DialogTitle: (props: Record<string, unknown>) => props.children ?? null,
      }))
      vi.doMock('@renderer/features/board/use-task-log', () => ({
        useCommandLog: () => ({
          text: '',
          startOffset: 0,
          endOffset: 0,
          shownBytes: 0,
          totalBytes: 0,
          hasEarlier: false,
          logPath: null,
          loading: false,
          loadingEarlier: false,
          error: null,
          earlierError: null,
          loadEarlier: vi.fn(),
        }),
      }))

      const { CommandLogsDialog } = await import('@renderer/features/board/command-logs-dialog')
      type SessionCommandRun =
        import('@renderer/features/board/command-runs-model').SessionCommandRun

      const stopA1 = deferred<void>()
      const stopA2 = deferred<void>()
      let attempt = 0
      hostMock.mockImplementation(
        (method: string, params: { sessionId: string; taskId: string }) => {
          expect(method).toBe('sessions.stopTask')
          expect(params).toEqual({ sessionId: 'sess-7080', taskId: 'task-a' })
          attempt += 1
          return attempt === 1 ? stopA1.promise : stopA2.promise
        },
      )

      const runA: SessionCommandRun = {
        id: 'task-a',
        taskId: 'task-a',
        kind: 'shell',
        title: 'Task A',
        command: 'pnpm dev',
        status: 'running',
        startedAt: 1_700_000_000_000,
        endedAt: null,
        durationMs: null,
        exitCode: null,
        summary: null,
        isBackground: true,
        isSchedule: false,
        outputReadable: true,
        stopCapability: 'process_tree',
        entryOutput: null,
        seq: 1,
      }
      const runB: SessionCommandRun = {
        ...runA,
        id: 'task-b',
        taskId: 'task-b',
        title: 'Task B (ask_agent)',
        stopCapability: 'ask_agent',
        seq: 2,
      }
      const runs = [runA, runB]
      let openRunId: string | null = 'task-a'

      const dialog = mountDialog(() =>
        CommandLogsDialog({
          sessionId: 'sess-7080',
          runs,
          openRunId,
          onOpenChange: vi.fn(),
          onSelectRun: (nextId) => {
            openRunId = nextId
          },
        }),
      )

      const findStopButton = () => {
        const headerActs = collectElements(
          dialog.current,
          (el) => el.type === 'div' && el.props.className === 'kl-header-acts',
        )[0]!
        const buttons = collectElements(headerActs, (el) => el.type === ButtonStub)
        return buttons[buttons.length - 1]!
      }

      const findAlerts = () => collectElements(dialog.current, (el) => el.props.role === 'alert')

      try {
        // 1. Click Stop on A, switch to ask_agent B before A returns, then resolve A.
        expect(findStopButton().props.disabled).toBe(false)
        ;(findStopButton().props.onClick as () => void)()
        expect(findStopButton().props.disabled).toBe(true)

        openRunId = 'task-b'
        dialog.rerender()
        expect(findStopButton().props.disabled).toBe(false)
        expect(extractText(findStopButton())).toContain('actions.requestCancel')
        expect(extractText(findStopButton())).not.toContain('actions.cancelRequested')
        expect(findAlerts()).toHaveLength(0)

        stopA1.resolve()
        await flushMicrotasks()
        expect(findStopButton().props.disabled).toBe(false)
        expect(extractText(findStopButton())).toContain('actions.requestCancel')
        expect(extractText(findStopButton())).not.toContain('actions.cancelRequested')
        expect(findAlerts()).toHaveLength(0)

        // 2. Click Stop on A again, switch to B before A returns, then reject A.
        openRunId = 'task-a'
        dialog.rerender()
        ;(findStopButton().props.onClick as () => void)()
        expect(findStopButton().props.disabled).toBe(true)

        openRunId = 'task-b'
        dialog.rerender()
        expect(findStopButton().props.disabled).toBe(false)

        stopA2.reject(new Error('stop task A failed'))
        await flushMicrotasks()
        expect(findStopButton().props.disabled).toBe(false)
        expect(extractText(findStopButton())).toContain('actions.requestCancel')
        expect(findAlerts()).toHaveLength(0)

        // Switching back to A reveals A's own error alert.
        openRunId = 'task-a'
        dialog.rerender()
        expect(findStopButton().props.disabled).toBe(false)
        expect(findAlerts().map((el) => extractText(el))).toEqual(['stop task A failed'])
        expect(hostMock).toHaveBeenCalledTimes(2)
      } finally {
        dialog.unmount()
      }
    })
  })
})
