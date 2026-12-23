// The files a Bot sends to a channel with its reply. An agent attaches them during its turn by
// their paths; they are read when the reply goes, or, for a reply the owner looks over first,
// when they send it, and only as the files the card listed.

import { createHash } from 'node:crypto'
import {
  isBotReplyFileProblem,
  isChannelFileKind,
  type BotReplyFile,
  type BotReplyFileProblem,
} from '@shared/bot-reply-files'
import type { Platform } from '@shared/platform'
import type { BotChannelReplySend } from '@shared/plugin-bot-channels'
import { HostError } from '../errors'
import type { OutboundFile } from '../plugin-runtime/outbound-files'
import type { ChannelMessageFiles } from './channels/outbound'
import {
  findLocalFile,
  readLocalFile,
  type FilePlace,
  type LocalFile,
} from './channels/local-files'
import { CHANNEL_INBOUND_MAX_FILES } from './channels/types'

/** A file kept with a reply that waits for the owner, as it was when the card was shown. */
export interface HeldReplyFile extends LocalFile {
  /** Of its bytes; empty when the file was already gone. */
  sha256: string
  /** What was wrong when the owner last pressed Send, which the card then said. */
  problem?: Exclude<BotReplyFileProblem, 'unsupported'>
}

/** Whose reply it is and where it goes. */
export interface ReplyRoute {
  sessionId: string
  botId: string
  channelKey: string
}

/** The channel a session answers, and how its reply gets there. */
export interface SessionReplyRoute {
  botId: string
  channelKey: string
  send: BotChannelReplySend
}

/** What a session has attached to its reply, and what becomes of it. */
export interface AttachedFiles {
  files: { name: string; size: number }[]
  /** Whether the channel's plugin sends files; without it only the text goes. */
  sends: boolean
  /** Whether the owner looks the reply over before it goes. */
  waits: boolean
}

/** Files read to go with a message, and how its record shows them. */
export interface ReadFiles {
  message: ChannelMessageFiles
  shown: BotReplyFile[]
}

export interface ReplyFilesHost {
  readonly platform: Platform
  /** The channel a session answers; null when it answers none. */
  route(sessionId: string): SessionReplyRoute | null
  /** Where a session's files may come from; null when the session is gone. */
  place(sessionId: string, botId: string): FilePlace | null
  /** Whether the channel's plugin sends files. */
  takesFiles(channelKey: string): boolean
}

function shownFile(file: LocalFile, problem?: BotReplyFileProblem): BotReplyFile {
  const { name, size, kind } = file
  return problem ? { name, size, kind, problem } : { name, size, kind }
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** The files kept with a waiting reply, from disk; what cannot be read is left out. */
export function parseHeldReplyFiles(raw: unknown): HeldReplyFile[] {
  if (!Array.isArray(raw)) return []
  return (raw as unknown[]).slice(0, CHANNEL_INBOUND_MAX_FILES).flatMap((item) => {
    if (typeof item !== 'object' || item === null) return []
    const { path, name, size, mimeType, kind, sha256, problem } = item as Record<string, unknown>
    if (
      typeof path !== 'string' ||
      path === '' ||
      typeof name !== 'string' ||
      typeof size !== 'number' ||
      typeof mimeType !== 'string' ||
      typeof sha256 !== 'string' ||
      !isChannelFileKind(kind)
    ) {
      return []
    }
    const file: HeldReplyFile = { path, name, size, mimeType, kind, sha256 }
    if (isBotReplyFileProblem(problem) && problem !== 'unsupported') file.problem = problem
    return [file]
  })
}

export class ReplyFiles {
  /** What each session attached in its current turn. */
  private readonly attached = new Map<string, LocalFile[]>()

  constructor(private readonly host: ReplyFilesHost) {}

  /** Finds the files of one message; rejects with every path that cannot be sent. */
  private async find(
    sessionId: string,
    botId: string,
    paths: readonly string[],
  ): Promise<LocalFile[]> {
    const place = this.host.place(sessionId, botId)
    if (!place) throw new HostError('not_found', 'This session is gone.')
    const found = new Map<string, LocalFile>()
    const problems: string[] = []
    for (const given of paths) {
      try {
        const file = await findLocalFile(given, place, this.host.platform)
        found.set(file.path, file)
      } catch (error) {
        problems.push((error as Error).message)
      }
    }
    if (problems.length > 0) throw new HostError('invalid_params', problems.join('\n'))
    return this.checkCount([...found.values()])
  }

  /** Adds files to the reply of the session's turn; no paths take back what was added. */
  async attach(sessionId: string, paths: readonly string[]): Promise<AttachedFiles> {
    const route = this.host.route(sessionId)
    if (!route) throw new HostError('restricted', 'The reply of this session goes to no channel.')
    if (route.send === 'kettu_only') {
      throw new HostError(
        'restricted',
        'The reply of this turn stays in Kettu, so there is no message to attach files to.',
      )
    }
    const found = await this.find(sessionId, route.botId, paths)
    const added = new Set(found.map((file) => file.path))
    const before = (this.attached.get(sessionId) ?? []).filter((file) => !added.has(file.path))
    const all = paths.length === 0 ? [] : this.checkCount([...before, ...found], before.length)
    this.attached.set(sessionId, all)
    return {
      files: all.map(({ name, size }) => ({ name, size })),
      sends: this.host.takesFiles(route.channelKey),
      waits: route.send === 'review_first',
    }
  }

  /** What the turn that ended attached, which the next one starts without. */
  take(sessionId: string): LocalFile[] {
    const files = this.attached.get(sessionId) ?? []
    this.attached.delete(sessionId)
    return files
  }

  /** The files at `paths`, read to go with a message now; null for a message without any. */
  async readPaths(route: ReplyRoute, paths: readonly string[]): Promise<ReadFiles | null> {
    if (paths.length === 0) return null
    return this.read(route, await this.find(route.sessionId, route.botId, paths))
  }

  /** Files found before, read to go with a message now; null for a message without any. */
  async read(route: ReplyRoute, files: readonly LocalFile[]): Promise<ReadFiles | null> {
    if (files.length === 0) return null
    const ready: OutboundFile[] = []
    const shown: BotReplyFile[] = []
    const takes = this.host.takesFiles(route.channelKey)
    for (const file of files) {
      const bytes = takes ? await this.bytesOf(route, file) : null
      if (bytes) {
        const { name, mimeType, kind } = file
        ready.push({ name, mimeType, kind, bytes })
        shown.push(shownFile({ ...file, size: bytes.byteLength }))
      } else {
        shown.push(shownFile(file, takes ? 'missing' : 'unsupported'))
      }
    }
    return { message: { ready, unsent: files.length - ready.length }, shown }
  }

  /** The files as a reply that waits for the owner keeps them, and as its card lists them. */
  async hold(
    route: ReplyRoute,
    files: readonly LocalFile[],
  ): Promise<{ held: HeldReplyFile[]; shown: BotReplyFile[] } | null> {
    if (files.length === 0) return null
    const held: HeldReplyFile[] = []
    for (const file of files) {
      const bytes = await this.bytesOf(route, file)
      held.push(
        bytes
          ? { ...file, size: bytes.byteLength, sha256: digest(bytes) }
          : { ...file, sha256: '', problem: 'missing' },
      )
    }
    return { held, shown: this.list(route.channelKey, held) }
  }

  /**
   * The files of a kept reply as the owner sends it. `told` is false when one is gone or no longer
   * the file the card listed and the card has not said so yet: nothing may go before it has.
   */
  async release(
    route: ReplyRoute,
    files: readonly HeldReplyFile[],
  ): Promise<ReadFiles & { told: boolean; held: HeldReplyFile[] }> {
    const takes = this.host.takesFiles(route.channelKey)
    const ready: OutboundFile[] = []
    const held: HeldReplyFile[] = []
    let told = true
    for (const { problem: before, ...file } of files) {
      const bytes = takes ? await this.bytesOf(route, file) : null
      const problem = !takes
        ? before
        : !bytes
          ? 'missing'
          : digest(bytes) !== file.sha256
            ? 'changed'
            : undefined
      if (takes && problem && !before) told = false
      held.push(problem ? { ...file, problem } : file)
      if (!bytes || problem) continue
      const { name, mimeType, kind } = file
      ready.push({ name, mimeType, kind, bytes })
    }
    return {
      told,
      message: { ready, unsent: files.length - ready.length },
      held,
      shown: this.list(route.channelKey, held),
    }
  }

  private list(channelKey: string, held: readonly HeldReplyFile[]): BotReplyFile[] {
    const takes = this.host.takesFiles(channelKey)
    return held.map((file) => shownFile(file, takes ? file.problem : 'unsupported'))
  }

  private async bytesOf(route: ReplyRoute, file: LocalFile): Promise<Uint8Array | null> {
    const place = this.host.place(route.sessionId, route.botId)
    return place && readLocalFile(file, place, this.host.platform)
  }

  private checkCount(files: LocalFile[], before = 0): LocalFile[] {
    if (files.length <= CHANNEL_INBOUND_MAX_FILES) return files
    throw new HostError(
      'invalid_params',
      `One message takes at most ${CHANNEL_INBOUND_MAX_FILES} files, and this makes ` +
        `${files.length}${before > 0 ? ` with the ${before} already attached` : ''}. Nothing was ` +
        'added: leave some out, or pack them into one archive.',
    )
  }
}
