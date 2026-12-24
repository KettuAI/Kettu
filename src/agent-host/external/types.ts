// What the connection of an external Bot needs of the service its account is at. Each service has
// a client that speaks its interface; the connection turns what a client reads into the thread.

import type { ExternalProvider } from '@shared/agents'
import type {
  ExternalAbilities,
  ExternalConversation,
  ExternalSubtask,
} from '@shared/external-bots'
import type { PermissionKind } from '@shared/thread'

/** The account's own conversation, which every service has one of. */
export const MAIN_CONVERSATION = 'main'

export interface ExternalAccountInfo {
  /** The service's own id for the account, by which a second sign-in to it is recognized. */
  id: string
  name: string | null
  email: string | null
}

export interface ExternalFile {
  name: string
  mimeType: string
  /** Where the client reads its bytes; null for one that is only named. */
  source: string | null
}

export type ExternalMessage = {
  /** The service's id for it, which never changes. */
  id: string
  /** When it was sent, in ms; null when the service does not say. */
  at: number | null
} & (
  | { kind: 'user'; text: string; files: ExternalFile[]; ref: string | null }
  | {
      kind: 'agent'
      text: string
      files: ExternalFile[]
      /** The text still grows. */
      streaming: boolean
      /** The assistant wrote on its own, not in answer to a message. */
      proactive: boolean
    }
  | { kind: 'thought'; text: string }
  | {
      kind: 'step'
      title: string
      detail: string
      status: 'in_progress' | 'completed' | 'failed'
    }
  /** Work the assistant set going beside the conversation. */
  | {
      kind: 'subtask'
      title: string
      status: 'in_progress' | 'completed' | 'failed'
      subtask: ExternalSubtask
    }
  | { kind: 'error'; text: string }
)

export interface ExternalAskOption {
  id: string
  name: string | null
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'
}

/** Something the assistant waits for the user to approve. */
export interface ExternalAsk {
  id: string
  title: string
  detail: string
  /** Empty when the service takes the answer only in its own app. */
  options: ExternalAskOption[]
}

export interface ExternalRead {
  /** The latest messages, the oldest first. */
  messages: ExternalMessage[]
  /** Whether the assistant works on an answer; null when the service does not say. */
  working: boolean | null
  asks: ExternalAsk[]
}

export interface ExternalImage {
  mimeType: string
  data: Buffer
}

export interface ExternalSend {
  text: string
  images: ExternalImage[]
}

export interface ExternalSent {
  /** The conversation it went to, which a first message may have made. */
  conversation: string
  /** The service's id for the message, where the answer names it. */
  messageId: string | null
  /** What the message carries when it is read back, where the service keeps such an id. */
  ref: string | null
}

export interface ExternalClient {
  readonly provider: ExternalProvider
  readonly abilities: ExternalAbilities
  /** How long to wait between two reads of a conversation while the assistant answers. */
  readonly turnPollMs: number
  /** The same while nothing is asked of it. */
  readonly idlePollMs: number
  /** Who is signed in; rejects with `signed_out` when nobody is. */
  account(signal?: AbortSignal): Promise<ExternalAccountInfo>
  /** The account's conversations besides the main one, the latest first. */
  conversations(): Promise<ExternalConversation[]>
  read(conversation: string, limit: number): Promise<ExternalRead>
  /** `null` starts a new conversation with the message. */
  send(conversation: string | null, message: ExternalSend): Promise<ExternalSent>
  cancel?(conversation: string): Promise<void>
  answer?(conversation: string, askId: string, optionId: string): Promise<void>
  file?(source: string): Promise<Buffer>
  /** Follows whether the assistant works, for a service whose history does not say. */
  watch?(on: boolean): void
  /** Whether a read now would only wake what sleeps; polling then waits. */
  asleep?(): Promise<boolean>
  close(): void
}

export type ExternalErrorKind =
  | 'signed_out'
  | 'unreachable'
  | 'rate_limited'
  /** Whether the message arrived is not known, so it is not sent again. */
  | 'unknown_outcome'
  | 'not_found'
  | 'refused'

export class ExternalError extends Error {
  constructor(
    readonly kind: ExternalErrorKind,
    message: string,
  ) {
    super(message)
    this.name = 'ExternalError'
  }
}

export function externalErrorKind(error: unknown): ExternalErrorKind | null {
  return error instanceof ExternalError ? error.kind : null
}

export type Json = Record<string, unknown>

export function record(value: unknown): Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {}
}

export function list(value: unknown): Json[] {
  return Array.isArray(value)
    ? value.filter((item): item is Json => typeof item === 'object' && item !== null)
    : []
}

export function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

/** A time a service gives as an ISO date, seconds or milliseconds, in milliseconds. */
export function time(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.round(value < 1e11 ? value * 1000 : value)
  }
  if (typeof value !== 'string' || value.trim() === '') return null
  if (/^\d+(\.\d+)?$/.test(value)) return time(Number(value))
  const at = Date.parse(value)
  return Number.isNaN(at) ? null : at
}

export const IMAGE_TYPES: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
}

/** The answers that count for one request alone, where the service offers them. */
export function onceOptions<T extends { kind: PermissionKind }>(options: readonly T[]): T[] {
  const once = options.filter(({ kind }) => kind === 'allow_once' || kind === 'reject_once')
  return once.some(({ kind }) => kind === 'allow_once') ? once : [...options]
}
