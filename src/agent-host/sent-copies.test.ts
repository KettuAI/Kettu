import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { ThreadEntry, UserContent } from '@shared/thread'
import type { AgentManager } from './agents'
import { ATTACHMENT_MAX_AGE_MS, Attachments, sendAttachment } from './attachments'
import { Diagnostics } from './diagnostics'
import type { Projects } from './projects'
import type { ScratchFolders } from './scratch'
import { SessionManager } from './sessions'
import type { SessionEvents } from './sessions/deps'
import type { Live } from './sessions/live'
import { sessionSentRefs } from './sessions/sent-refs'
import { returnedFile, sessionsFile, type SessionRecord } from './storage'
import { inThreadWorker } from './testing/thread-worker'
import { ThreadStore } from './threads/store'

const log = (): void => {}
const cleanups: (() => Promise<unknown> | void)[] = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const record = (id: string, more: Partial<SessionRecord> = {}): SessionRecord => ({
  id,
  agentId: 'codex',
  acpSessionId: `acp-${id}`,
  projectPath: '/repo',
  title: id,
  createdAt: 1,
  updatedAt: 1,
  lastViewedAt: 1,
  parentId: null,
  origin: 'user',
  description: null,
  branch: null,
  hasMessages: true,
  ...more,
})

const sentFile = (uri: string): UserContent[] => [
  {
    type: 'ref',
    ref: {
      kind: 'attachment',
      attachment: {
        id: 'a1',
        type: 'file',
        name: 'spec.pdf',
        uri,
        mimeType: 'application/pdf',
        size: 4,
        sent: 'linked',
        thumb: null,
        blob: null,
      },
    },
  },
]

const message = (content: UserContent[], id = 'u1'): ThreadEntry => ({ kind: 'user', id, content })

/** A data folder as a start finds it: the sessions listed, their threads stored, and the copies. */
async function start(
  options: {
    records?: SessionRecord[]
    threads?: Record<string, ThreadEntry[]>
    setAside?: Record<string, ThreadEntry[]>
    sessionsJson?: string | null
    returned?: UserContent[]
    before?: (threads: ThreadStore) => Promise<unknown>
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), 'kettu-sent-copies-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  await mkdir(path.join(root, 'state'), { recursive: true })
  const json =
    options.sessionsJson === undefined
      ? JSON.stringify({ version: 1, sessions: options.records ?? [] })
      : options.sessionsJson
  if (json !== null) await writeFile(path.join(root, 'state', 'sessions.json'), json)
  if (options.returned) {
    const messages = [{ sessionId: null, content: options.returned, at: 1 }]
    await writeFile(
      path.join(root, 'state', 'returned.json'),
      JSON.stringify({ version: 1, messages }),
    )
  }
  const threads = new ThreadStore({
    file: path.join(root, 'threads.db'),
    createWorker: (data) => inThreadWorker(data),
    log,
  })
  cleanups.push(() => threads.close())
  await threads.ready
  for (const [id, entries] of Object.entries(options.threads ?? {})) {
    await threads.write(id, {
      head: { agentId: 'codex', acpSessionId: `acp-${id}` },
      entries: entries.map((entry, pos) => ({ pos, entry })),
      ...(options.setAside?.[id]
        ? { setAside: options.setAside[id].map((entry, i) => ({ pos: 100 + i, entry })) }
        : {}),
    })
  }
  await options.before?.(threads)
  const attachments = new Attachments({ userDataPath: root, log })
  await attachments.load()
  const sessions = new SessionManager({
    platform: process.platform,
    agents: {
      has: () => false,
      sessionsChanged: () => {},
      name: () => 'Codex',
      status: () => ({ capabilities: {}, limits: [] }),
    } as unknown as AgentManager,
    projects: { list: () => [], find: () => undefined } as unknown as Projects,
    scratch: { contains: () => false } as unknown as ScratchFolders,
    file: sessionsFile(root, log),
    returned: returnedFile(root, log),
    portOpen: () => false,
    threads,
    attachments,
    reportsDir: path.join(root, 'reports'),
    diagnostics: new Diagnostics(),
    git: () => null,
    events: new Proxy({} as SessionEvents, { get: () => () => {} }),
    settings: () => ({ startModes: {} }) as never,
  })
  cleanups.push(async () => {
    sessions.shutdown()
    await sessions.flush()
  })
  await sessions.load()
  const sentDir = path.join(root, 'attachments', 'sent')
  return {
    root,
    threads,
    attachments,
    sessions,
    /** A copy last sent `days` ago. */
    copy: async (digit: string, days = 31) => {
      await mkdir(sentDir, { recursive: true })
      const file = path.join(sentDir, `${digit.repeat(64)}.pdf`)
      await writeFile(file, 'data')
      const at = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
      await utimes(file, at, at)
    },
    copies: async () => (await readdir(sentDir)).map((name) => name[0]).sort(),
  }
}

const uriOf = (digit: string): string =>
  pathToFileURL(path.join(tmpdir(), 'data', 'attachments', 'sent', `${digit.repeat(64)}.pdf`)).href

describe('sent copies at a start', () => {
  it('keeps an old copy while a session refers to it, an archived one too, and drops the rest', async () => {
    const host = await start({
      records: [record('s1'), record('s2', { archivedAt: 5 }), record('s3')],
      threads: {
        s1: [message(sentFile(uriOf('a')))],
        s2: [message(sentFile(uriOf('b')))],
        // Another session's agent named the file by its path, here one of Windows.
        s3: [
          message([
            { type: 'text', text: `Read C:\\K\\attachments\\sent\\${'c'.repeat(64)}.pdf now` },
          ]),
        ],
      },
      setAside: { s3: [message(sentFile(uriOf('d')), 'u9')] },
    })
    for (const digit of ['a', 'b', 'c', 'd', 'e']) await host.copy(digit)
    await host.copy('f', 29)
    await host.attachments.sent.sweep()
    expect(await host.copies()).toEqual(['a', 'b', 'c', 'd', 'f'])
  })

  it('keeps what queued and returned messages, drafts and workflow tasks refer to', async () => {
    const host = await start({
      records: [
        record('s1', {
          hasMessages: undefined,
          queue: [{ id: 'q1', at: 1, content: sentFile(uriOf('a')) }],
        }),
      ],
      returned: sentFile(uriOf('d')),
      before: (threads) =>
        threads.task('put', {
          task: {
            id: 't1',
            projectPath: '/repo',
            status: 'running',
            updatedAt: 1,
            input: `/data/attachments/sent/${'b'.repeat(64)}.txt`,
          } as never,
        }),
    })
    for (const digit of ['a', 'b', 'c', 'd', 'e']) await host.copy(digit)
    // An edit of a sent message drafts the copy itself.
    const drafted = path.join(host.attachments.sentFolder, `${'c'.repeat(64)}.pdf`)
    await host.attachments.addPath(drafted, 'file', null)
    await host.attachments.sent.sweep()
    expect(await host.copies()).toEqual(['a', 'b', 'c', 'd'])
  })

  it('counts the messages of a thread in memory, as of a fork not stored yet', () => {
    const live = {
      id: 'f1',
      thread: {
        order: ['u1'],
        byId: { u1: message(sentFile(uriOf('a'))) },
        session: { queue: [{ id: 'q1', at: 1, content: sentFile(uriOf('b')) }] },
      },
      setAside: [{ pos: 1, entry: message(sentFile(uriOf('c')), 'u2') }],
      pendingInterSession: [],
      first: null,
      turn: null,
    } as unknown as Live
    const refs = sessionSentRefs({
      statuses: ['ok', 'missing'],
      records: new Map([['f1', record('f1')]]),
      live: new Map([['f1', live]]),
      kept: [],
    })
    expect([...refs.hashes].map((hash) => hash[0]).sort()).toEqual(['a', 'b', 'c'])
    expect(refs.stored.size).toBe(0)
  })

  it.each([
    ['is damaged', '{"version":1,"sess'],
    ['is from a newer app', '{"version":999,"sessions":[]}'],
    ['is missing', null],
  ])('removes nothing when the session list %s', async (_name, sessionsJson) => {
    const host = await start({ sessionsJson })
    await host.copy('a')
    await host.attachments.sent.sweep()
    expect(await host.copies()).toEqual(['a'])
  })

  it('removes nothing when a thread is gone or the threads cannot be read', async () => {
    const lost = await start({ records: [record('s1')] })
    await lost.copy('a')
    await lost.attachments.sent.sweep()
    expect(await lost.copies()).toEqual(['a'])

    const closed = await start()
    await closed.copy('a')
    await closed.threads.close()
    await closed.attachments.sent.sweep()
    expect(await closed.copies()).toEqual(['a'])
  })

  it('removes nothing before the sessions are read', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'kettu-sent-copies-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const dir = path.join(root, 'attachments', 'sent')
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, `${'a'.repeat(64)}.pdf`)
    await writeFile(file, 'data')
    const at = new Date(Date.now() - 2 * ATTACHMENT_MAX_AGE_MS)
    await utimes(file, at, at)
    const attachments = new Attachments({ userDataPath: root, log })
    await attachments.load()
    await attachments.sent.sweep()
    expect((await stat(file)).isFile()).toBe(true)
  })
})

describe('sent copies while part of the session list did not read', () => {
  it('stay, also in the runs after the list was written again', async () => {
    const empty = record('s3', { title: null, hasMessages: undefined })
    const list = {
      version: 1,
      sessions: [record('s1'), { ...record('s2'), origin: 'later' }, empty],
    }
    const host = await start({
      sessionsJson: JSON.stringify(list),
      threads: { s1: [], s2: [], s3: [] },
    })
    await host.copy('a')
    await host.attachments.sent.sweep()
    expect(await host.copies()).toEqual(['a'])
    // One that seems empty may have a sub-session that did not read.
    await host.sessions.removeEmptyOnce()
    expect(host.sessions.has('s3')).toBe(true)
    const again = sessionsFile(host.root, log)
    expect((await again.load()).sessions.map(({ id }) => id)).toEqual(['s1', 's3'])
    expect(again.status).toBe('ok')
    expect(again.unreadable?.any).toBe(true)
  })
})

describe('sent copies of deleted sessions', () => {
  const settled = async (host: Awaited<ReturnType<typeof start>>): Promise<void> => {
    // The answer of the thread store's removal comes before that of a later read.
    await host.threads.sentRefs(null)
    await host.attachments.sent.sessionsRemoved([], [])
  }

  it('removes a copy with the last session that refers to it, whatever its age', async () => {
    const host = await start({
      records: [record('s1'), record('s2')],
      threads: {
        s1: [message([...sentFile(uriOf('a')), ...sentFile(uriOf('b'))])],
        s2: [message(sentFile(uriOf('b')))],
      },
    })
    await host.copy('a', 1)
    await host.copy('b', 1)
    await host.copy('c', 1)
    await host.sessions.delete('s1')
    await settled(host)
    expect(await host.copies()).toEqual(['b', 'c'])
    await host.sessions.delete('s2')
    await settled(host)
    expect(await host.copies()).toEqual(['c'])
  })

  it('keeps a copy another session has sent before its message is stored', async () => {
    const host = await start({ records: [record('s1')], threads: { s1: [] } })
    const bytes = new TextEncoder().encode('%PDF').buffer as ArrayBuffer
    const send = async (sessionId: string): Promise<string> => {
      const added = await host.attachments.add(
        { bytes, mimeType: 'application/pdf', name: 'spec.pdf' },
        null,
      )
      const sent = await sendAttachment(host.attachments, host.attachments.get(added.id), null, {
        sessionId,
      })
      return sent.changes.uri!
    }
    const uri = await send('s1')
    expect(await send('s2')).toBe(uri)
    await host.attachments.sent.sessionsRemoved(['s1'], [])
    expect((await stat(fileURLToPath(uri))).isFile()).toBe(true)
    await host.attachments.sent.sessionsRemoved(['s2'], [])
    await expect(stat(fileURLToPath(uri))).rejects.toThrow()
  })
})
