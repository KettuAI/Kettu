// What tools/testing/core.mts puts in place of the thread database in the tests written for it, so
// that they run against kettu-core (native/core). They call it as a class that answers at once, so
// this one waits for the program: it writes and reads two named pipes without giving way.

import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, openSync, readFileSync, readSync, rmSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CoreReplies, encodeRequest, openOptions } from '../threads/core-worker'
import { ThreadDb as OwnThreadDb, ThreadDbError } from '../threads/db'
import type { StoredThread } from '../threads/model'
import type { ThreadReply, ThreadRequest, ThreadWorkerData } from '../threads/protocol'

export * from '../threads/db'

type Log = (level: 'info' | 'warn' | 'error', message: string) => void
type Message = ThreadReply & { service: string; id?: number }
type Asked = ThreadRequest extends infer R ? (R extends unknown ? Omit<R, 'id'> : never) : never

interface Pipes {
  input: number
  output: number
  /** What came after the last line. */
  rest: Buffer
}

let pipes: Pipes | null = null
let opened = 0
const chunk = Buffer.alloc(1 << 20)

function connect(): Pipes {
  const folder = mkdtempSync(join(tmpdir(), 'kettu-storetest-'))
  const [input, output] = [join(folder, 'in'), join(folder, 'out')]
  execFileSync('mkfifo', [input, output])
  const program = join(process.env.KETTU_TEST_CORE ?? '', 'storetest')
  // It ends with the tests, whose end of the pipe closes.
  spawn('/bin/sh', ['-c', 'exec "$0" < "$1" > "$2"', program, input, output], {
    stdio: ['ignore', 'ignore', 'inherit'],
  }).unref()
  const made = { input: openSync(input, 'w'), output: openSync(output, 'r'), rest: Buffer.alloc(0) }
  rmSync(folder, { recursive: true, force: true })
  return made
}

function send(message: object): void {
  pipes ??= connect()
  const line = Buffer.from(`${JSON.stringify(message)}\n`)
  for (let at = 0; at < line.length;) at += writeSync(pipes.input, line, at)
}

function receive(): Message {
  const from = pipes!
  const parts = [from.rest]
  for (;;) {
    const last = parts.at(-1)!
    const end = last.indexOf(10)
    if (end >= 0) {
      from.rest = Buffer.from(last.subarray(end + 1))
      parts[parts.length - 1] = last.subarray(0, end)
      return JSON.parse(Buffer.concat(parts).toString()) as Message
    }
    const size = readSync(from.output, chunk)
    if (size === 0) throw new Error('storetest has ended')
    parts.push(Buffer.from(chunk.subarray(0, size)))
  }
}

/** A connection of the program's. */
class Connection {
  status = 'unavailable'
  recoveries = 0
  private id = 0
  private file: string | undefined
  private closed = false
  private readonly name = `threads:${++opened}`
  private readonly replies: CoreReplies

  constructor(
    data: ThreadWorkerData,
    private readonly log: Log,
    private readonly now: () => number,
  ) {
    this.replies = new CoreReplies(log)
    send({ service: this.name, op: 'open', now: now(), ...openOptions(data) })
    for (;;) {
      const message = this.next()
      if (message.type === 'ready') {
        this.status = message.status
        return
      }
      this.note(message)
    }
  }

  private next(): Message {
    for (;;) {
      const message = receive()
      if (message.service === this.name) return message
    }
  }

  private note(message: Message): void {
    if (message.type === 'log') this.log(message.level, message.message)
    if (message.type === 'recovered') this.recoveries++
  }

  ask(question: Asked): unknown {
    if (this.closed) throw new Error('database is not open')
    const request = { ...question, id: ++this.id } as ThreadRequest
    this.replies.sent(request)
    const now = this.now()
    send({ service: this.name, now, ...encodeRequest(request) })
    // Its answer comes once all that follows the first one, such as a log line, is there.
    send({ service: this.name, now, op: 'shrinkMemory', id: -1 })
    let answer: ThreadReply | null = null
    for (;;) {
      const message = this.next()
      if (message.id === -1) break
      const reply = this.replies.read(message)
      if (reply?.type === 'result' || reply?.type === 'error') {
        answer = reply
        this.file = reply.type === 'result' ? reply.file : undefined
      } else this.note(message)
    }
    if (answer?.type === 'error') {
      throw new ThreadDbError(answer.message, answer.code as never, answer.data, answer.text)
    }
    return answer?.type === 'result' ? answer.value : null
  }

  /** Bytes in a file, which the program only names. */
  blob(sessionId: string, hash: string): unknown {
    const found = this.ask({ op: 'blob', sessionId, hash }) as object | null
    return (
      found && (this.file ? { ...found, data: new Uint8Array(readFileSync(this.file)) } : found)
    )
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    send({ service: this.name, op: 'end', now: this.now() })
    for (;;) {
      const message = this.next()
      if ((message.type as string) === 'ended') return
      this.note(message)
    }
  }
}

/** What each method asks. */
const ASKS: Record<string, (...args: never[]) => Asked> = {
  write: (sessionId, change) => ({ op: 'write', sessionId, change }),
  page: (sessionId, before = null, from = null, images = undefined, digest = undefined) => ({
    op: 'page',
    sessionId,
    before,
    from,
    images,
    digest,
  }),
  pageWindow: (sessionId, before, options, images, digest) => ({
    op: 'pageWindow',
    sessionId,
    before,
    options,
    images,
    digest,
  }),
  tail: (sessionId, from, images, digest) => ({ op: 'tail', sessionId, from, images, digest }),
  entry: (sessionId, entryId, images) => ({ op: 'entry', sessionId, entryId, images }),
  head: (sessionId) => ({ op: 'head', sessionId }),
  latestTurnReply: (sessionId) => ({ op: 'latestTurnReply', sessionId }),
  titleEntries: (sessionId) => ({ op: 'titleEntries', sessionId }),
  byKind: (sessionId, kind) => ({ op: 'byKind', sessionId, kind }),
  history: (sessionId, before, limit, cutAt = null as never) => ({
    op: 'history',
    sessionId,
    before,
    limit,
    cutAt,
  }),
  load: (sessionId) => ({ op: 'load', sessionId }),
  remove: (sessionIds) => ({ op: 'remove', sessionIds }),
  sentRefs: (after) => ({ op: 'sentRefs', after }),
  mentions: (sessionId, text) => ({ op: 'mentions', sessionId, text }),
  outline: (sessionId) => ({ op: 'outline', sessionId }),
  usages: (sessionIds) => ({ op: 'usages', sessionIds }),
  outputs: (sessionId, accountId = null as never) => ({ op: 'outputs', sessionId, accountId }),
  setOutlineTitles: (sessionId, titles) => ({ op: 'setOutlineTitles', sessionId, titles }),
  origins: (sessionId) => ({ op: 'origins', sessionId }),
  putOrigin: (sessionId, origin) => ({ op: 'putOrigin', sessionId, origin }),
  shrinkMemory: () => ({ op: 'shrinkMemory' }),
  commentBatchCall: (call) => ({ op: 'artifact', call }),
  undeleteArtifact: (id, accountId = null as never) => ({
    op: 'artifact',
    call: { name: 'undelete', params: { id, accountId } },
  }),
  eraseArtifact: (id, accountId = null as never) => ({
    op: 'artifact',
    call: { name: 'erase', params: { id, accountId } },
  }),
  purgeArtifacts: (before) => ({ op: 'artifact', call: { name: 'purge', params: { before } } }),
  claimArtifactOwners: (owners) => ({
    op: 'artifact',
    call: { name: 'claimOwners', params: { owners } },
  }),
  hiddenArtifactIds: (accountId) => ({
    op: 'artifact',
    call: { name: 'hiddenIds', params: { accountId } },
  }),
  runtime: (call) => ({ op: 'runtime', call }),
  routine: (call) => ({ op: 'routine', call }),
  task: (call) => ({ op: 'task', call }),
  autofix: (call) => ({ op: 'autofix', call }),
} as Record<string, (...args: never[]) => Asked>

/** The methods that only name a call and hand its parameters on. */
const CALLS: Record<string, [op: string, name: string]> = {
  listArtifacts: ['artifact', 'list'],
  getArtifact: ['artifact', 'get'],
  artifactVersions: ['artifact', 'versions'],
  createArtifact: ['artifact', 'create'],
  writeArtifact: ['artifact', 'write'],
  restoreArtifact: ['artifact', 'restore'],
  seeArtifact: ['artifact', 'see'],
  renameArtifact: ['artifact', 'rename'],
  deleteArtifact: ['artifact', 'delete'],
  artifactThreads: ['artifact', 'threads'],
  addThread: ['artifact', 'addThread'],
  replyThread: ['artifact', 'reply'],
  resolveThread: ['artifact', 'resolve'],
  deleteThread: ['artifact', 'deleteThread'],
  deleteComment: ['artifact', 'deleteComment'],
  markThreadsSent: ['artifact', 'markSent'],
  reanchorThreads: ['artifact', 'reanchor'],
  artifactBriefs: ['artifact', 'briefs'],
  routinePut: ['routine', 'put'],
  routinePage: ['routine', 'page'],
  routineStats: ['routine', 'stats'],
  routineBeyond: ['routine', 'beyond'],
  routineActive: ['routine', 'active'],
  routineClearSession: ['routine', 'clearSession'],
  routineMarkSeen: ['routine', 'markSeen'],
  routineDeliver: ['routine', 'deliver'],
  routineRemove: ['routine', 'remove'],
  taskPut: ['task', 'put'],
  taskAll: ['task', 'all'],
  taskRemove: ['task', 'remove'],
  autofixPut: ['autofix', 'put'],
  autofixGet: ['autofix', 'get'],
  autofixAll: ['autofix', 'all'],
  autofixActive: ['autofix', 'active'],
  autofixRemove: ['autofix', 'remove'],
}

/** They answer nothing, where the program says null. */
const SILENT = new Set(['write', 'renameArtifact', 'eraseArtifact', 'putOrigin', 'shrinkMemory'])

/** From here on a worker of Node hands a conversation over in chunks. */
const CHUNKED = 32_000

/** A window the way a worker of Node hands it over. */
function encoded(sessionId: string, thread: StoredThread | null): unknown {
  if (!thread) return null
  if (JSON.stringify(thread.entries).length < CHUNKED) return { kind: 'parsed', thread }
  const { head, session, entries, setAside, costCleared, ...window } = thread
  const entryChunks = entries.map((entry) => new TextEncoder().encode(JSON.stringify([entry])))
  const entryCount = entries.length
  return {
    kind: 'raw',
    payload: { sessionId, head, session, setAside, entryChunks, entryCount, costCleared, window },
  }
}

/**
 * The database as the program keeps it. What the program is not asked for, such as what the search
 * index of Node reads, today's class answers from the same file.
 */
function start(data: ThreadWorkerData, log: Log, now: () => number): OwnThreadDb {
  const program = new Connection(data, log, now)
  let own: OwnThreadDb | null = null
  const ownDb = (): OwnThreadDb =>
    (own ??= data.reader
      ? OwnThreadDb.openReader(data.file, log, data.storage)
      : OwnThreadDb.open(data.file, log, now, data.contentDir, data.storage))
  const methods: Record<string, unknown> = {
    blob: (sessionId: string, hash: string) => program.blob(sessionId, hash),
    windowEncoded: (sessionId: string, linkless: boolean) => {
      const thread = program.ask({ op: 'window', sessionId, linkless })
      return encoded(sessionId, thread as StoredThread | null)
    },
    isWritable: () => !data.reader && program.status !== 'newer',
    close: () => {
      own?.close()
      program.close()
    },
  }
  for (const [method, question] of Object.entries(ASKS)) {
    methods[method] = (...args: never[]) => {
      const answer = program.ask(question(...args))
      return SILENT.has(method) ? undefined : answer
    }
  }
  for (const [method, [op, name]] of Object.entries(CALLS)) {
    methods[method] = (params: unknown = {}) => {
      const answer = program.ask({ op, call: { name, params } } as Asked)
      return SILENT.has(method) ? undefined : answer
    }
  }
  return new Proxy(methods, {
    get(_, key) {
      if (typeof key === 'string' && key in methods) return methods[key]
      if (key === 'status' || key === 'recoveries') return program[key]
      const found = (ownDb() as unknown as Record<string | symbol, unknown>)[key]
      return typeof found === 'function' ? found.bind(ownDb()) : found
    },
  }) as unknown as OwnThreadDb
}

export const ThreadDb = {
  open: (
    file: string,
    log: Log,
    now: () => number = Date.now,
    contentDir: string | null = null,
    storage?: ThreadWorkerData['storage'],
  ) => start({ file, contentDir, ...(storage ? { storage } : {}) }, log, now),
  openReader: (file: string, log: Log, storage?: ThreadWorkerData['storage']) => {
    const db = start(
      { file, contentDir: null, reader: true, ...(storage ? { storage } : {}) },
      log,
      Date.now,
    )
    if (db.status === 'unavailable') throw new Error('The program could not open the database')
    return db
  },
}
