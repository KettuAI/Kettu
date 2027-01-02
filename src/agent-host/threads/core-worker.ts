// The thread database kept by `kettu-core` (native/core), which takes the place of a thread worker.
// What makes an entry valid changes with the app, so it is checked here.

import { readFile } from 'node:fs/promises'
import { ARTIFACT_TYPES } from '@shared/artifact-types'
import type { ArtifactState } from '@shared/artifacts'
import {
  isThreadEntry,
  stripLegacyBotContextFromEntry,
  type SessionUsage,
  type ThreadEntry,
} from '@shared/thread'
import {
  estimateSessionCostFromTurns,
  hasReportedSessionCost,
  resolveSessionUsageCost,
  type TurnCostSample,
} from '@shared/turn-usage'
import { BOT_RECORDS_SCHEMA } from '../bots/records/schema'
import type { CoreMessage, CoreProgram, CoreService } from '../core/program'
import type { HostMessage } from '../i18n'
import { titleWithoutAhead } from '../session-updates'
import { blobsDirForDb } from './blob-store'
import { autofixAnswer, routineAnswer, taskAnswer } from './core-records'
import {
  parseStoredSession,
  type OutlineRow,
  type PositionedEntry,
  type StoredOutputs,
  type StoredSession,
  type StoredThread,
  type ThreadHead,
  type ThreadPage,
} from './model'
import { originOf } from './origins'
import type { ThreadErrorCode, ThreadReply, ThreadRequest, ThreadWorkerData } from './protocol'
import { schemaSteps } from './schema'
import type { ThreadWorker } from './store'

/** What the program opens the database with. */
export function openOptions(data: ThreadWorkerData): object {
  const { file, contentDir, reader, storage } = data
  const blobsDir = storage?.blobsDir === undefined ? blobsDirForDb(file) : storage.blobsDir
  return {
    file,
    contentDir: contentDir ?? '',
    blobsDir: blobsDir ?? '',
    ...(reader ? { reader } : {}),
    ...(storage?.entryFormat === 'legacy' ? { legacyEntries: true } : {}),
    ...(storage?.externalBlobs === false ? { mediaInside: true } : {}),
    schema: schemaSteps(),
    artifactTypes: ARTIFACT_TYPES,
    botsSchema: BOT_RECORDS_SCHEMA,
  }
}

const base64 = (data: Uint8Array): string =>
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64')

/** Bytes go as base64. */
function withBytes(key: string, value: unknown, of: Record<string, unknown>): unknown {
  const before = of[key]
  return before instanceof Uint8Array ? base64(before) : value
}

/** A request as the program takes it. */
export function encodeRequest(request: ThreadRequest): object {
  switch (request.op) {
    case 'write': {
      const { change } = request
      if (!change.blobs?.length) return request
      const blobs = change.blobs.map((blob) => ({ ...blob, data: base64(blob.data) }))
      return { ...request, change: { ...change, blobs } }
    }
    case 'artifact':
    case 'runtime':
      return JSON.parse(
        JSON.stringify(request, function (this: Record<string, unknown>, key, value) {
          return withBytes(key, value, this)
        }),
      ) as object
    default:
      return request
  }
}

type CoreReply = CoreMessage & Record<string, unknown>

/** What a stored conversation begins with in every answer. */
interface View {
  head: ThreadHead
  session?: unknown
  /** The session's cost is another agent's or provider's, and counts no more. */
  costCleared?: boolean
}
interface Page extends View {
  entries: unknown[]
  from: number
  older: number | null
  newer: number | null
  plan: unknown
}
type Part = View & { entries: unknown[] }

/** Reads the program's replies, each after the request it answers. */
export class CoreReplies {
  private readonly asked = new Map<number, ThreadRequest>()
  /** The entries of answers on their way, and whether one was damaged. */
  private readonly parts = new Map<number, { entries: PositionedEntry[]; damaged: boolean }>()

  constructor(private readonly log: (level: 'info' | 'warn' | 'error', message: string) => void) {}

  sent(request: ThreadRequest): void {
    this.asked.set(request.id, request)
  }

  /** What a message comes to, or null for a part of an answer; `file` holds the bytes of a blob. */
  read(message: CoreReply): (ThreadReply & { file?: string }) | null {
    const id = message.id as number
    const request = this.asked.get(id)
    switch (message.type) {
      case 'part':
        if (request && 'sessionId' in request) this.entriesOf(request, message.entries as unknown[])
        return null
      case 'result': {
        const value = message.value ?? null
        if (request?.op === 'blob' && value) {
          const { file, data, ...blob } = value as { file?: string; data?: string }
          this.drop(id)
          return file !== undefined
            ? { type: 'result', id, value: blob, file }
            : { type: 'result', id, value: { ...blob, data: bytesOf(data ?? '') } }
        }
        const answer = request ? this.answer(request, value) : null
        this.drop(id)
        return { type: 'result', id, value: answer }
      }
      case 'error':
        this.drop(id)
        return {
          type: 'error',
          id,
          message: message.message as string,
          code: (message.code ?? null) as ThreadErrorCode | null,
          ...(message.data ? { data: message.data as ArtifactState } : {}),
          ...(message.text ? { text: message.text as HostMessage } : {}),
        }
      default:
        return message as unknown as ThreadReply
    }
  }

  private drop(id: number): void {
    this.asked.delete(id)
    this.parts.delete(id)
  }

  private answer(request: ThreadRequest, value: unknown): unknown {
    if (value === null) return null
    switch (request.op) {
      case 'page':
      case 'pageWindow':
      case 'tail':
        return this.page(request, value as Page)
      case 'entry': {
        const { head, entries } = value as Part
        const [found] = this.entriesOf(request, entries).entries
        return found ? { head, entry: found.entry } : null
      }
      case 'titleEntries': {
        const { head, entries } = value as Part
        return { head, entries: this.entriesOf(request, entries).entries.map((e) => e.entry) }
      }
      case 'byKind':
      case 'history': {
        const part = value as Part
        return { ...part, entries: this.entriesOf(request, part.entries).entries }
      }
      case 'head': {
        const view = value as View
        const session = this.sessionOf(request.sessionId, view)
        return session && { ...view.head, session }
      }
      case 'outline': {
        const { entries, ...view } = value as View & { entries: OutlineRow[] }
        const session = this.sessionOf(request.sessionId, view)
        if (!session) return null
        for (const row of entries) {
          if (row.title !== null) row.title = titleWithoutAhead(row.title).trim() || null
        }
        return { head: view.head, session, entries }
      }
      case 'outputs': {
        const { head, plan, ...outputs } = value as StoredOutputs['outputs'] & View
        const entry = plan && this.entryOf(request.sessionId, plan)?.entry
        return { head, outputs: { ...outputs, plan: entry?.kind === 'plan' ? entry.items : null } }
      }
      case 'usages':
        return this.usages(value as Record<string, (View & { turns: TurnCostSample[] }) | null>)
      case 'load':
      case 'window':
        return this.thread(request, value as View & { setAside: unknown[]; window?: object })
      case 'routine':
        return routineAnswer(request.call.name, value)
      case 'task':
        return taskAnswer(request.call.name, value, this.log)
      case 'autofix':
        return autofixAnswer(request.call.name, value)
      case 'origins':
        return (value as { text: string; origin: object }[]).flatMap(({ text, origin: stored }) => {
          const origin = originOf({ ...stored, kind: 'user', id: '', content: [] })
          return origin ? [{ text, origin }] : []
        })
      default:
        return value
    }
  }

  private sessionOf(sessionId: string, view: View): StoredSession | null {
    const session = parseStoredSession(view.session)
    if (!session) this.log('error', `The stored session view of ${sessionId} does not parse`)
    else if (view.costCleared && session.usage) session.usage.cost = null
    return session
  }

  /** An entry as the app takes it, or null for a damaged one. */
  private entryOf(sessionId: string, item: unknown): PositionedEntry | null {
    const { pos, entry } = item as { pos: number; entry: unknown }
    if (isThreadEntry(entry) || isDigestedEntry(entry)) {
      return { pos, entry: stripLegacyBotContextFromEntry(entry as ThreadEntry) }
    }
    this.log('error', `Entry ${pos} of session ${sessionId} does not parse`)
    return null
  }

  /** The sound ones of an answer's entries, after those that came ahead of it. */
  private entriesOf(
    request: ThreadRequest & { sessionId: string },
    items: readonly unknown[],
  ): { entries: PositionedEntry[]; damaged: boolean } {
    const all = this.parts.get(request.id) ?? { entries: [], damaged: false }
    this.parts.set(request.id, all)
    for (const item of items) {
      const entry = this.entryOf(request.sessionId, item)
      if (entry) all.entries.push(entry)
      else all.damaged = true
    }
    return all
  }

  private page(
    request: Extract<ThreadRequest, { op: 'page' | 'pageWindow' | 'tail' }>,
    page: Page,
  ): ThreadPage | null {
    const { sessionId, digest } = request
    const session = this.sessionOf(sessionId, page)
    if (!session) return null
    const { entries, damaged } = this.entriesOf(request, page.entries)
    if (damaged) return null
    const plan = page.plan ? this.entryOf(sessionId, page.plan)?.entry : null
    return {
      head: page.head,
      session,
      entries: entries.map((e) => e.entry),
      from: page.from,
      older: page.older,
      plan: plan?.kind === 'plan' ? plan : null,
      ...(request.op === 'pageWindow' ? { newer: page.newer } : {}),
      ...(digest ? { digested: true } : {}),
    }
  }

  private thread(
    request: Extract<ThreadRequest, { op: 'load' | 'window' }>,
    { setAside, window, ...view }: View & { setAside: unknown[]; window?: object },
  ): StoredThread | null {
    const { sessionId } = request
    const session = this.sessionOf(sessionId, view)
    const { entries, damaged } = this.entriesOf(request, [])
    if (!session || damaged) return null
    return {
      ...window,
      ...(view.costCleared && { costCleared: true }),
      head: view.head,
      session,
      entries,
      setAside: setAside.flatMap((item) => this.entryOf(sessionId, item) ?? []),
    }
  }

  private usages(
    stored: Record<string, (View & { turns: TurnCostSample[] }) | null>,
  ): Record<string, SessionUsage | null> {
    const usages: Record<string, SessionUsage | null> = {}
    for (const [sessionId, view] of Object.entries(stored)) {
      const session = view && this.sessionOf(sessionId, view)
      if (!session) {
        usages[sessionId] = null
        continue
      }
      const { agentId } = view.head
      const { usage } = session
      const estimated =
        usage && hasReportedSessionCost(usage.cost, agentId)
          ? null
          : estimateSessionCostFromTurns(view.turns)
      usages[sessionId] = resolveSessionUsageCost(usage, estimated, { agentId })
    }
    return usages
  }
}

/** Bytes in memory of their own, which others may take over. */
function bytesOf(base64: string): Uint8Array {
  return new Uint8Array(Buffer.from(base64, 'base64'))
}

/** A tool call some of whose outputs are digests, which are no content of a stored one. */
function isDigestedEntry(entry: unknown): boolean {
  const { kind, content } = (entry ?? {}) as { kind?: unknown; content?: unknown }
  if (kind !== 'tool' || !Array.isArray(content)) return false
  const whole = content.filter((item: { type?: unknown } | null) => item?.type !== 'digest')
  return whole.length < content.length && isThreadEntry({ ...(entry as object), content: whole })
}

/** How long the service may take to end before nobody waits for it any more. */
const END_MS = 2_000
let opened = 0

/**
 * A service of the program in place of a thread worker. When it does not open the database, a worker
 * of Node takes its place; when the program fails later, this one has stopped.
 */
class CoreThreadWorker implements ThreadWorker {
  private readonly replies = new CoreReplies((level, message) =>
    this.tell({ type: 'log', level, message }),
  )
  /** What it was asked until it is open, for the worker that may take its place. */
  private early: ThreadRequest[] | null = []
  private instead: ThreadWorker | null = null
  private service: CoreService | null = null
  private tell: (reply: ThreadReply) => void = () => {}
  private exited: (error: Error | null) => void = () => {}
  private ending: Promise<unknown> | null = null

  constructor(private readonly inNode: () => ThreadWorker) {}

  open(program: CoreProgram, data: ThreadWorkerData): boolean {
    this.service = program.open(`threads:${++opened}`, openOptions(data), {
      message: (message) => this.receive(message),
      failed: (reason) => {
        this.service = null
        if (this.early) this.takeOver()
        else this.exited(new Error(reason))
      },
    })
    return this.service !== null
  }

  postMessage(request: ThreadRequest): void {
    if (this.instead) {
      this.instead.postMessage(request)
      return
    }
    if (request.op === 'close') {
      void this.terminate().then(() => this.tell({ type: 'result', id: request.id, value: null }))
      return
    }
    this.early?.push(request)
    this.replies.sent(request)
    this.service?.send(encodeRequest(request))
  }

  onMessage(listener: (reply: ThreadReply) => void): void {
    this.tell = listener
  }

  onExit(listener: (error: Error | null) => void): void {
    this.exited = listener
  }

  terminate(): Promise<unknown> {
    if (this.instead) return this.instead.terminate()
    return (this.ending ??= Promise.race([
      this.service?.close(),
      new Promise((resolve) => setTimeout(resolve, END_MS).unref()),
    ]))
  }

  private takeOver(): void {
    const requests = this.early ?? []
    this.early = null
    void this.service?.close()
    this.service = null
    if (this.ending) return
    const worker = (this.instead = this.inNode())
    worker.onMessage(this.tell)
    worker.onExit(this.exited)
    for (const request of requests) worker.postMessage(request)
  }

  private receive(message: CoreMessage): void {
    if (message.type === 'ready') {
      if ((message as CoreReply).status === 'unavailable') {
        this.takeOver()
        return
      }
      this.early = null
    }
    let reply: ReturnType<CoreReplies['read']>
    try {
      reply = this.replies.read(message as CoreReply)
    } catch (error) {
      const { id } = message as CoreReply
      reply = { type: 'error', id: id as number, message: (error as Error).message, code: null }
    }
    if (reply?.type === 'result' && reply.file !== undefined) void this.tellFile(reply, reply.file)
    else if (reply) this.tell(reply)
  }

  /** A picture or page, whose bytes the program leaves where they are. */
  private async tellFile(
    { id, value }: Extract<ThreadReply, { type: 'result' }>,
    file: string,
  ): Promise<void> {
    const read = await readFile(file).catch(() => null)
    const data = read && new Uint8Array(read.buffer, read.byteOffset, read.byteLength)
    this.tell({ type: 'result', id, value: data && { ...(value as object), data } })
  }
}

/** Null when the program cannot be asked. */
export function coreThreadWorker(
  program: CoreProgram,
  data: ThreadWorkerData,
  inNode: () => ThreadWorker,
): ThreadWorker | null {
  const worker = new CoreThreadWorker(inNode)
  return worker.open(program, data) ? worker : null
}
