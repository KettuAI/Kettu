// An account at Muse, through `mused mcp`: one process that answers one call at a time and keeps
// the account's sign-in in a folder of its own. None of its tools for files or commands on this
// computer is used, and it is never told of the user's folders.

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { EXTERNAL_ABILITIES, type ExternalConversation } from '@shared/external-bots'
import type { HostedSpawn } from '../../driver'
import type { Env } from '../../find-command'
import { LineRpc } from '../line-rpc'
import {
  ExternalError,
  IMAGE_TYPES,
  list,
  MAIN_CONVERSATION,
  record,
  text,
  time,
  type ExternalAccountInfo,
  type ExternalAsk,
  type ExternalClient,
  type ExternalMessage,
  type ExternalRead,
  type ExternalSend,
  type ExternalSent,
  type Json,
} from '../types'
import { approvalDecision, pendingApprovals } from './approvals'
import { ENDED, eventSession, readEvents } from './events'
import { musedEnv, musedSignIn } from './program'

const CALL_MS = 60_000
/** Waking the assistant's computer and uploading images take longer than a read. */
const SLOW_MS = 240_000
const MAX_FILE = 20 * 1024 * 1024

export interface MuseClientOptions {
  folder: string
  env: Env
  spawn: HostedSpawn
  program(signal?: AbortSignal): Promise<string>
}

/** The error of an answer that says it failed; null for one that worked. */
export function museError(answer: Json): ExternalError | null {
  if (answer.ok !== false) return null
  const code = text(answer.code)
  const message = text(answer.error) ?? 'Muse refused the request'
  if (code === 'auth_error') return new ExternalError('signed_out', message)
  if (code === 'vm_unavailable') return new ExternalError('unreachable', message)
  if (code === 'invalid_arguments' || code === 'path_not_allowed') {
    return new ExternalError('refused', message)
  }
  if (/\b(?:401|403|unauthorized)\b/i.test(message)) return new ExternalError('signed_out', message)
  if (/\b404\b|not found/i.test(message)) return new ExternalError('not_found', message)
  return new ExternalError('unreachable', message)
}

/** An id that says who it is, which one that mused blanked out does not. */
function stableId(value: unknown): string | null {
  const id = text(value)
  return id && !/redacted|\*{3}/i.test(id) ? id : null
}

export class MuseClient implements ExternalClient {
  readonly provider = 'muse' as const
  readonly abilities = EXTERNAL_ABILITIES.muse
  readonly turnPollMs = 1200
  readonly idlePollMs = 45_000
  private rpc: Promise<LineRpc> | null = null
  private rpcStop: (() => void) | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private stopping = false
  /** The id the main conversation goes by in the events and approvals, once one named it. */
  private mainId: string | null = null
  private known = new Set<string>()
  /** Last seen streaming snapshot per conversation, to avoid extra thread polls while growing. */
  private readonly growing = new Map<string, string>()

  constructor(private readonly options: MuseClientOptions) {}

  async account(): Promise<ExternalAccountInfo> {
    const status = await this.call('muse_status', { check_vm: true }, CALL_MS, false)
    if (status.authenticated !== true) {
      throw new ExternalError('signed_out', text(status.auth_error) ?? 'Not signed in to Muse')
    }
    const identity = record(status.identity)
    const person = { ...identity, ...record(identity.user) }
    // The status names the assistant's computer only while that runs. It sleeps when nobody talks to
    // the assistant, so its id is then taken from the sign-in, or else from waking it.
    const id =
      stableId(status.vm_id) ??
      (await this.signedInComputer()) ??
      [person.user_id, person.id, person.email].map(stableId).find(Boolean) ??
      stableId((await this.call('muse_wake', { wait_ready: false }, SLOW_MS)).vm_id)
    if (!id) throw new ExternalError('unreachable', 'Muse did not say whose account this is')
    return { id, name: text(person.name), email: text(person.email) }
  }

  /** The id of the assistant's computer as `mused login` kept it with the sign-in. */
  private async signedInComputer(): Promise<string | null> {
    try {
      const saved = await readFile(musedSignIn(this.options.folder), 'utf8')
      return stableId(record(JSON.parse(saved)).vm_id)
    } catch {
      return null
    }
  }

  async conversations(): Promise<ExternalConversation[]> {
    const answer = await this.threads()
    const found = list(answer.threads).flatMap((item): ExternalConversation[] => {
      const id = text(item.session_id) ?? text(item.id) ?? text(item.chat_id)
      if (id && item.is_primary === true) this.mainId = id
      if (!id || id === this.mainId) return []
      const at = time(item.updated_at_ms) ?? time(item.created_at_ms)
      return [{ id, title: text(item.title) ?? text(item.name) ?? '', updatedAt: at }]
    })
    this.known = new Set(found.map((item) => item.id))
    return found.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  }

  async read(conversation: string, limit: number): Promise<ExternalRead> {
    const answer = await this.call('muse_history', { ...this.at(conversation), limit })
    const events = list(answer.events)
    if (conversation === MAIN_CONVERSATION) {
      this.mainId ??= events.map(eventSession).find((id) => id !== null) ?? null
    }
    const { unshown, ...read } = readEvents(events)
    if (!read.working) {
      this.growing.delete(conversation)
      return read
    }
    const lastUser = read.messages.findLastIndex((item) => item.kind === 'user')
    const tail = read.messages.slice(lastUser + 1)
    const replied =
      unshown.length > 0 || tail.some((item) => item.kind === 'agent' && !item.proactive)
    const streaming = tail.filter(
      (item): item is Extract<ExternalMessage, { kind: 'agent' }> =>
        item.kind === 'agent' && item.streaming,
    )
    if (streaming.length > 0 || unshown.length > 0) {
      const signature = streaming
        .map(
          (item) =>
            `${item.id}\0${item.text}\0${item.files.map((file) => file.source ?? file.name).join('\x1f')}`,
        )
        .concat(unshown)
        .join('\0\0')
      if (this.growing.get(conversation) !== signature) {
        this.growing.set(conversation, signature)
        return { ...read, asks: await this.asks(conversation) }
      }
    } else {
      this.growing.delete(conversation)
    }
    if (await this.ended(conversation, replied)) {
      const messages = read.messages.some((item) => item.kind === 'agent' && item.streaming)
        ? read.messages.map((item) =>
            item.kind === 'agent' && item.streaming ? { ...item, streaming: false } : item,
          )
        : read.messages
      return { ...read, working: false, messages }
    }
    // Something to approve holds the answer up, so it is asked for only while one is awaited.
    return { ...read, asks: await this.asks(conversation) }
  }

  /** Whether the thread status says the turn is over (file-only answer or interrupted reply). */
  private async ended(conversation: string, replied: boolean): Promise<boolean> {
    const threads = list((await this.threads()).threads)
    const thread = threads.find((item) =>
      conversation === MAIN_CONVERSATION
        ? item.is_primary === true || (this.mainId !== null && item.session_id === this.mainId)
        : item.session_id === conversation,
    )
    const status = text(thread?.status)?.trim().toLowerCase()
    if (!status) return false
    if (status === 'interrupted') return true
    return replied && ENDED.has(status)
  }

  private threads(): Promise<Json> {
    return this.call('muse_threads', { include_archived: false, limit: 200 })
  }

  async send(conversation: string | null, message: ExternalSend): Promise<ExternalSent> {
    let target = conversation
    if (target === null) {
      const title = message.text.trim().split('\n')[0]!.slice(0, 80)
      const made = await this.call('muse_thread_create', title ? { title } : {}, SLOW_MS)
      target = text(made.session_id) ?? text(made.id) ?? text(record(made.session).session_id)
      if (!target) throw new ExternalError('unreachable', 'Muse did not name the new conversation')
      this.known.add(target)
    }
    const files = await this.keepImages(message)
    try {
      await this.call(
        'muse_send',
        {
          message: message.text,
          ...this.at(target),
          ...(files.length > 0 ? { images: files } : {}),
          wait: false,
          download_media: false,
        },
        SLOW_MS,
      ).catch((error: unknown) => {
        // Past this point the message may have arrived, and it must not be sent twice.
        if (error instanceof ExternalError && error.kind === 'unreachable') {
          throw new ExternalError('unknown_outcome', error.message)
        }
        throw error
      })
    } finally {
      await Promise.all(files.map((file) => rm(file, { force: true })))
    }
    return { conversation: target, messageId: null, ref: null }
  }

  async cancel(conversation: string): Promise<void> {
    const session = conversation === MAIN_CONVERSATION ? this.mainId : conversation
    await this.raw('chat.cancel', { body: session ? { session_id: session } : {} })
  }

  async answer(_conversation: string, askId: string, optionId: string): Promise<void> {
    await this.raw('egress.approval.decide', {
      path_params: { approval_id: askId },
      body: approvalDecision(optionId),
    })
  }

  async file(source: string): Promise<Buffer> {
    const folder = path.join(this.options.folder, 'files')
    await mkdir(folder, { recursive: true, mode: 0o700 })
    const file = path.join(folder, `in-${randomUUID()}`)
    try {
      await this.call('muse_download', { remote_path: source, dest_path: file }, SLOW_MS)
      const data = await readFile(file)
      if (data.length > MAX_FILE) throw new ExternalError('refused', 'The file is too large')
      return data
    } finally {
      await rm(file, { force: true })
    }
  }

  async asleep(): Promise<boolean> {
    const status = await this.call('muse_status', { check_vm: true }, CALL_MS, false)
    if (status.authenticated === false) {
      throw new ExternalError('signed_out', text(status.auth_error) ?? 'Not signed in to Muse')
    }
    return status.vm_status !== 'online'
  }

  close(): void {
    this.stopping = true
    this.growing.clear()
    const stop = this.rpcStop
    this.rpc = null
    this.rpcStop = null
    stop?.()
  }

  /** The approvals of a conversation; the main one also gets those no other one is known to have. */
  private async asks(conversation: string): Promise<ExternalAsk[]> {
    const answer = await this.raw('egress.approvals', {}).catch(() => null)
    if (answer === null) return []
    return pendingApprovals(answer, (session) =>
      conversation === MAIN_CONVERSATION
        ? session === null || !this.known.has(session)
        : session === conversation,
    )
  }

  private at(conversation: string): Json {
    return conversation === MAIN_CONVERSATION ? {} : { session_id: conversation }
  }

  /** mused reads a file only in its own folders, so the images are put there first. */
  private async keepImages(message: ExternalSend): Promise<string[]> {
    if (message.images.length === 0) return []
    const folder = path.join(this.options.folder, 'files')
    await mkdir(folder, { recursive: true, mode: 0o700 })
    return Promise.all(
      message.images.map(async (image) => {
        const ending = IMAGE_TYPES[image.mimeType] ?? '.png'
        const file = path.join(folder, `out-${randomUUID()}${ending}`)
        await writeFile(file, image.data, { mode: 0o600 })
        return file
      }),
    )
  }

  private async raw(method: string, args: Json): Promise<unknown> {
    return (await this.call('muse_raw', { method, ...args, timeout: 30 })).result
  }

  /** Calls one of its tools, in turn, since it takes the next call only after the last one. */
  private call(name: string, args: Json, ms = CALL_MS, failed = true): Promise<Json> {
    const run = async (): Promise<Json> => {
      const rpc = await this.start()
      const result = record(await rpc.request('tools/call', { name, arguments: args }, ms))
      const answer = record(result.structuredContent ?? this.parse(result))
      const error = failed ? museError(answer) : null
      if (error) throw error
      return answer
    }
    const next = this.queue.then(run, run)
    this.queue = next.catch(() => {})
    return next
  }

  private parse(result: Json): unknown {
    const first = text(list(result.content)[0]?.text)
    if (!first) return {}
    try {
      return JSON.parse(first)
    } catch {
      return { ok: false, error: first }
    }
  }

  private start(): Promise<LineRpc> {
    if (this.stopping) return Promise.reject(new ExternalError('unreachable', 'Stopping'))
    if (this.rpc) return this.rpc
    const abort = new AbortController()
    let liveRpc: LineRpc | null = null
    const stop = (): void => {
      liveRpc?.close()
      abort.abort()
    }
    const starting = (async () => {
      const { folder, env, spawn } = this.options
      const command = await this.options.program(abort.signal)
      if (this.stopping || abort.signal.aborted) {
        throw new ExternalError('unreachable', 'Stopping')
      }
      await mkdir(path.join(folder, 'files'), { recursive: true, mode: 0o700 })
      if (this.stopping || abort.signal.aborted) {
        throw new ExternalError('unreachable', 'Stopping')
      }
      const child = spawn({
        command,
        args: ['mcp', '--enable-raw'],
        cwd: path.join(folder, 'files'),
        env: musedEnv(env, folder),
        signal: abort.signal,
      })
      const rpc = new LineRpc(child)
      liveRpc = rpc
      void rpc.closed.then(() => {
        if (this.rpc === starting) {
          this.rpc = null
          this.rpcStop = null
        }
      })
      await rpc.request(
        'initialize',
        {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'Kettu', version: '1' },
        },
        CALL_MS,
      )
      if (this.stopping || abort.signal.aborted) {
        throw new ExternalError('unreachable', 'Stopping')
      }
      rpc.notify('notifications/initialized')
      return rpc
    })().catch((error: unknown) => {
      stop()
      if (this.rpc === starting) {
        this.rpc = null
        this.rpcStop = null
      }
      throw error
    })
    this.rpc = starting
    this.rpcStop = stop
    return starting
  }
}
