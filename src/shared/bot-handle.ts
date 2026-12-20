// Pure Bot @handle normalization, host-scoped uniqueness checks, and structured mutation error
// classification shared across Create Bot, Bot Settings, and tests.

import {
  BOT_NAME_CHARS,
  isBotChangeFailReason,
  isBotHandle,
  type BotChangeFailReason,
} from './bots'
import { formatPortErrorMessage, portErrorCode } from './port-rpc'

export interface BotHandleOwner {
  id: string
  name: string
  handle: string
}

export interface BotHandleConflictOptions {
  /** Target home host ID (`null` for this computer). */
  hostId?: string | null
  /** Map from Bot ID to its home host ID (`null` for this computer). */
  homes?: Readonly<Record<string, string | null>>
  /** Existing Bot ID to ignore when editing that Bot's own handle. */
  excludeBotId?: string | null
}

export type BotHandleValidation<T extends BotHandleOwner = BotHandleOwner> =
  | { status: 'ok'; normalized: string; conflict: null }
  | { status: 'invalid'; normalized: string; conflict: null }
  | { status: 'taken'; normalized: string; conflict: T }

export type BotMutationErrorField = 'handle' | 'name' | null

export type BotMutationErrorI18nKey =
  | 'errors.handleTaken'
  | 'errors.handleTakenUnnamed'
  | 'errors.invalidHandle'
  | 'errors.invalidName'
  | 'errors.agentUnusable'
  | 'errors.unsafeFolder'
  | 'errors.notFound'
  | 'errors.roleConflict'

export interface ParsedBotMutationError {
  reason: BotChangeFailReason
  handle?: string
}

export interface BotMutationErrorDescriptor {
  reason: BotChangeFailReason
  field: BotMutationErrorField
  /** Translation key within the `bots` i18n namespace. */
  i18nKey: BotMutationErrorI18nKey
  params: {
    handle?: string
    max?: number
  }
}

export type BotErrorTranslator = (
  key: BotMutationErrorI18nKey,
  params?: Record<string, unknown>,
) => string

// Matches legacy English duplicate-handle messages from older paired hosts or forwarded remote calls
// when structured `data.reason` metadata is not present.
const LEGACY_HANDLE_TAKEN_RE =
  /(?:A Bot with handle|Another Bot here already uses)\s+@([a-z0-9][a-z0-9_-]{0,31})\b/i

/** Normalizes a user-entered Bot handle by trimming whitespace, stripping leading `@`, and lowercasing. */
export function normalizeBotHandle(input: string): string {
  return input.trim().replace(/^@+/, '').trim().toLowerCase()
}

/** Sanitizes live handle input without stripping trailing characters mid-typing. */
export function sanitizeBotHandleInput(input: string): string {
  return input.replace(/^@+/, '').toLowerCase()
}

/**
 * Finds another Bot on the same home host that already uses `rawHandle` (case-insensitive and
 * `@`-normalized). Returns `null` when `rawHandle` is not a syntactically valid handle or has no
 * conflict on the target host.
 */
export function findBotHandleConflict<T extends BotHandleOwner>(
  rawHandle: string,
  bots: Readonly<Record<string, T>> | readonly T[],
  options: BotHandleConflictOptions = {},
): T | null {
  const normalized = normalizeBotHandle(rawHandle)
  if (!isBotHandle(normalized)) return null

  const targetHost = options.hostId ?? null
  const homes = options.homes
  const excludeBotId = options.excludeBotId ?? null
  const list = Array.isArray(bots) ? bots : Object.values(bots)

  for (const bot of list) {
    if (excludeBotId !== null && bot.id === excludeBotId) continue
    if (homes !== undefined && (homes[bot.id] ?? null) !== targetHost) continue
    if (normalizeBotHandle(bot.handle) === normalized) return bot
  }
  return null
}

/** Validates a Bot handle's syntax and checks host-scoped uniqueness against loaded Bots. */
export function validateBotHandle<T extends BotHandleOwner>(
  rawHandle: string,
  bots: Readonly<Record<string, T>> | readonly T[],
  options: BotHandleConflictOptions = {},
): BotHandleValidation<T> {
  const normalized = normalizeBotHandle(rawHandle)
  if (!isBotHandle(normalized)) {
    return { status: 'invalid', normalized, conflict: null }
  }
  const conflict = findBotHandleConflict(normalized, bots, options)
  if (conflict) {
    return { status: 'taken', normalized, conflict }
  }
  return { status: 'ok', normalized, conflict: null }
}

function errorDataObject(error: unknown): Record<string, unknown> | null {
  if (typeof error !== 'object' || error === null || !('data' in error)) return null
  const data = (error as { data?: unknown }).data
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null
  return data as Record<string, unknown>
}

/**
 * Extracts a structured Bot mutation failure reason (and optional conflicting handle) from a
 * `HostError`, `PortRequestError`, Electron preload plain `PortRejection`, or legacy English
 * duplicate-handle conflict error.
 */
export function parseBotMutationError(error: unknown): ParsedBotMutationError | null {
  const data = errorDataObject(error)
  if (data && isBotChangeFailReason(data.reason)) {
    const rawHandle = typeof data.handle === 'string' ? normalizeBotHandle(data.handle) : ''
    return {
      reason: data.reason,
      ...(rawHandle ? { handle: rawHandle } : {}),
    }
  }

  const code = portErrorCode(error)
  if (code === null || code === 'conflict') {
    const rawMessage = formatPortErrorMessage(error)
    const match = LEGACY_HANDLE_TAKEN_RE.exec(rawMessage)
    if (match?.[1]) {
      return {
        reason: 'handle_taken',
        handle: match[1].toLowerCase(),
      }
    }
  }

  return null
}

/** Maps a parsed Bot mutation error to its `bots` locale key, interpolation params, and UI field. */
export function describeBotMutationError(
  error: unknown,
  fallbackHandle?: string | null,
): BotMutationErrorDescriptor | null {
  const parsed = parseBotMutationError(error)
  if (!parsed) return null

  switch (parsed.reason) {
    case 'handle_taken': {
      const handle =
        parsed.handle || (fallbackHandle ? normalizeBotHandle(fallbackHandle) : '') || undefined
      return {
        reason: 'handle_taken',
        field: 'handle',
        i18nKey: handle ? 'errors.handleTaken' : 'errors.handleTakenUnnamed',
        params: handle ? { handle } : {},
      }
    }
    case 'invalid_handle':
      return {
        reason: 'invalid_handle',
        field: 'handle',
        i18nKey: 'errors.invalidHandle',
        params: {},
      }
    case 'invalid_name':
      return {
        reason: 'invalid_name',
        field: 'name',
        i18nKey: 'errors.invalidName',
        params: { max: BOT_NAME_CHARS },
      }
    case 'agent_unusable':
      return {
        reason: 'agent_unusable',
        field: null,
        i18nKey: 'errors.agentUnusable',
        params: {},
      }
    case 'unsafe_folder':
      return {
        reason: 'unsafe_folder',
        field: null,
        i18nKey: 'errors.unsafeFolder',
        params: {},
      }
    case 'not_found':
      return {
        reason: 'not_found',
        field: null,
        i18nKey: 'errors.notFound',
        params: {},
      }
    case 'role_conflict':
      return {
        reason: 'role_conflict',
        field: null,
        i18nKey: 'errors.roleConflict',
        params: {},
      }
  }
}

/**
 * Formats a failed Bot mutation error in the user's language when it carries a recognized Bot
 * failure reason, falling back to `fallbackMessage(error)` otherwise.
 */
export function formatBotMutationError(
  error: unknown,
  translate: BotErrorTranslator,
  fallbackMessage: (error: unknown) => string,
  options?: { fallbackHandle?: string | null },
): { message: string; descriptor: BotMutationErrorDescriptor | null } {
  const descriptor = describeBotMutationError(error, options?.fallbackHandle)
  if (!descriptor) {
    return { message: fallbackMessage(error), descriptor: null }
  }
  return {
    message: translate(descriptor.i18nKey, descriptor.params),
    descriptor,
  }
}
