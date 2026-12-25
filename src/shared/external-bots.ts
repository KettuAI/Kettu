// External Bots: Bots whose assistant lives in an account of the user's at another service. Kettu
// passes the user's words on and shows what comes back; role, memory and tools stay over there.

import { EXTERNAL_PROVIDERS, type AgentId, type ExternalProvider } from './agents'
import {
  normalizeBotAvatar,
  type Bot,
  type BotAvatar,
  type BotAvatarPalette,
  type BotChat,
  type BotView,
} from './bots'

export {
  EXTERNAL_PROVIDERS,
  externalProvider,
  isExternalAgent,
  type ExternalProvider,
} from './agents'

export function isExternalProvider(value: unknown): value is ExternalProvider {
  return (EXTERNAL_PROVIDERS as readonly unknown[]).includes(value)
}

/** What a service lets another program do in an account. */
export interface ExternalAbilities {
  /** The account has conversations besides its main one. */
  conversations: boolean
  /** A new conversation can be started. */
  newConversation: boolean
  images: boolean
  /** What the assistant asks the user to approve can be answered here. */
  approvals: boolean
  /** An answer under way can be stopped, rather than only waited for no longer. */
  cancel: boolean
}

export const EXTERNAL_ABILITIES: Readonly<Record<ExternalProvider, ExternalAbilities>> = {
  muse: {
    conversations: true,
    newConversation: true,
    images: true,
    approvals: true,
    cancel: true,
  },
  cue: {
    conversations: true,
    newConversation: false,
    images: true,
    approvals: true,
    cancel: true,
  },
  dots: {
    conversations: false,
    newConversation: false,
    images: false,
    approvals: false,
    cancel: false,
  },
}

/** Whether the user can start another conversation with a Bot. */
export function canStartChat(bot: { external?: ExternalBotAccount }): boolean {
  return !bot.external || EXTERNAL_ABILITIES[bot.external.provider].newConversation
}

/** What the services are called, which no language translates. */
export const EXTERNAL_NAMES: Readonly<Record<ExternalProvider, string>> = {
  muse: 'Muse',
  cue: 'cue',
  dots: 'dots',
}

/** Where the user goes on in the service's own app. */
export const EXTERNAL_LINKS: Readonly<Record<ExternalProvider, string>> = {
  muse: 'https://muse.ai',
  cue: 'https://manus.im/app',
  dots: 'https://chatgpt.com/dots',
}

/** Where the user makes the key cue is signed in to with. */
export const CUE_KEY_PAGE = 'https://manus.im/app#settings/developers'

/** The colors that tell several accounts of one service apart, the same as an agent's. */
export const EXTERNAL_COLORS = ['teal', 'violet', 'amber', 'rose', 'green', 'slate'] as const
export type ExternalColor = (typeof EXTERNAL_COLORS)[number]

export function isExternalColor(value: unknown): value is ExternalColor {
  return (EXTERNAL_COLORS as readonly unknown[]).includes(value)
}

/** One conversation of the account. */
export interface ExternalConversation {
  id: string
  title: string
  updatedAt: number | null
}

/**
 * - `ready`: signed in and answering.
 * - `signed_out`: the sign-in ran out or was taken back, so nothing can be sent.
 * - `unreachable`: the service does not answer now.
 */
export type ExternalState = 'ready' | 'signed_out' | 'unreachable'

const COLOR_PALETTE: Readonly<Record<ExternalColor, BotAvatarPalette>> = {
  teal: 'cyan',
  violet: 'plum',
  amber: 'amber',
  rose: 'rose',
  green: 'sage',
  slate: 'slate',
}

/**
 * The avatar an external Bot has until the user picks another. A client that knows external Bots
 * draws the service's own mark in its place.
 */
export function externalAvatar(provider: ExternalProvider, color?: ExternalColor): BotAvatar {
  return {
    kind: 'monogram',
    text: monogramOf(provider),
    palette: color ? COLOR_PALETTE[color] : 'slate',
  }
}

const monogramOf = (provider: ExternalProvider): string =>
  EXTERNAL_NAMES[provider].slice(0, 1).toUpperCase()

/** Whether an external Bot still shows the service's own mark. */
export function showsExternalMark(provider: ExternalProvider, avatar: BotAvatar): boolean {
  return avatar.kind === 'monogram' && avatar.text === monogramOf(provider)
}

/** The account as `bot.json` keeps it. */
export interface ExternalBotAccount {
  provider: ExternalProvider
  /** The avatar's ground; absent for the only account of a service. */
  color?: ExternalColor
  /** Leaves out what the assistant sends on its own while nobody asked. */
  receiveOff?: true
  /** The Bots that may hand work to it without asking each time. */
  handoffAllowed?: ExternalHandoffAllowed[]
}

export interface ExternalHandoffAllowed {
  botId: string
  /** When the user allowed it. */
  at: number
}

/** How an account does, as clients get to know it. */
export interface ExternalBotState {
  state: ExternalState
  /** What the service said, for a state other than `ready`. */
  detail: string | null
  /** Who is signed in, as the service calls them. */
  accountName: string | null
  /** When the service last answered; null while it has not since Kettu started. */
  syncedAt: number | null
}

/** What keeps a Bot's account from taking messages, null while nothing does. */
export function externalTrouble(
  bot: Pick<BotView, 'externalState'>,
): Exclude<ExternalState, 'ready'> | null {
  const state = bot.externalState?.state ?? 'ready'
  return state === 'ready' ? null : state
}

/** Which conversation of the account a chat stands for; see `conversationOfChat`. */
export interface ExternalChatRef {
  /** Null for a new one, which its first message makes. */
  id: string | null
  /**
   * The job last done there, whose answer went back: what the assistant adds on its own goes to
   * the same place, until someone else says something in the conversation.
   */
  job?: ExternalChatJob
}

export interface ExternalChatJob {
  id: string
  title: string
  /** The session that handed the job over. */
  sessionId: string
  /** When it was handed over. */
  at: number
  /** The job began with someone other than the user. */
  outside?: true
}

/** The account's own conversation, by the id every client of a service gives it. */
export const EXTERNAL_MAIN = 'main'

export function parseExternalChatRef(value: unknown): ExternalChatRef | null {
  if (typeof value !== 'object' || value === null) return null
  const { id, job: rawJob } = value as Record<string, unknown>
  if (id === null) return { id }
  if (typeof id !== 'string' || id === '' || id.length > 256) return null
  const job = parseChatJob(rawJob)
  return { id, ...(job ? { job } : {}) }
}

function parseChatJob(value: unknown): ExternalChatJob | null {
  if (typeof value !== 'object' || value === null) return null
  const { id, title, sessionId, at, outside } = value as Record<string, unknown>
  if (typeof id !== 'string' || typeof title !== 'string' || typeof sessionId !== 'string') {
    return null
  }
  return {
    id,
    title,
    sessionId,
    at: typeof at === 'number' && Number.isFinite(at) ? at : 0,
    ...(outside === true ? { outside: true as const } : {}),
  }
}

/**
 * The conversation a chat of an external Bot stands for, null for a new one. A chat that names none
 * is the one a Bot always has: the account's main conversation, unless another open chat is that.
 */
export function conversationOfChat(
  bot: Pick<Bot, 'chats' | 'external'>,
  chat: BotChat,
): string | null {
  if (chat.external) return chat.external.id
  const taken = (bot.chats ?? []).some(
    (one) => one.id !== chat.id && !one.archived && one.external?.id === EXTERNAL_MAIN,
  )
  if (!taken || !bot.external) return EXTERNAL_MAIN
  return EXTERNAL_ABILITIES[bot.external.provider].newConversation ? null : EXTERNAL_MAIN
}

/** Whether a chat of an external Bot is the account's main conversation; undefined for other Bots. */
export function externalPlace(
  bot: Pick<Bot, 'chats' | 'external'>,
  chat: BotChat,
): 'main' | 'other' | undefined {
  if (!bot.external) return undefined
  return conversationOfChat(bot, chat) === EXTERNAL_MAIN ? 'main' : 'other'
}

/** The conversations of the account, for the menu that switches between them. */
export interface ExternalConversationList {
  conversations: (ExternalConversation & {
    /** The chat it is open in here; null while it is not. */
    chatId: string | null
  })[]
}

/**
 * A sign-in under way.
 * - `preparing`: what the sign-in runs on is being fetched, `percent` of it.
 * - `waiting`: the user signs in, in the window the service opened or on the page at `url`, which
 *   the client that asked opens.
 * - `checking`: the service is asked who signed in.
 * - `connected`: `botId` is the Bot made for the account, or signed in again.
 * - `duplicate`: `botId` already is that account's Bot, and none was made.
 */
export type ExternalConnectPhase =
  | { phase: 'preparing'; percent: number | null }
  | { phase: 'waiting'; url: string | null }
  | { phase: 'checking' }
  | { phase: 'connected'; botId: string }
  | { phase: 'duplicate'; botId: string }
  | { phase: 'failed'; reason: ExternalConnectFailure; message: string }
  | { phase: 'cancelled' }

export type ExternalConnectFailure =
  | 'signed_out'
  | 'wrong_key'
  | 'other_account'
  | 'no_browser'
  | 'no_codex'
  | 'no_dot'
  | 'not_for_computer'
  | 'unreachable'
  | 'failed'

export type ExternalConnectState = { connectId: string } & ExternalConnectPhase

export interface ExternalConnectRequest {
  provider: ExternalProvider
  /** Signs in again for this Bot instead of making one. */
  botId?: string
  name?: string
  color?: ExternalColor
  /** The key the user made at the service, where that is how one signs in. */
  apiKey?: string
  /** dots: signs in on a page of its own instead of taking the computer's Codex sign-in. */
  ownSignIn?: true
}

/** What the page that connects an account shows before the user starts, for the service asked of. */
export interface ExternalConnectOptions {
  muse?: {
    /** There is a program for this computer, and it was not withdrawn. */
    available: boolean
    installed: boolean
    version: string
  }
  dots?: {
    /** The Codex sign-in of this computer, which an account at dots goes by. */
    codex: 'signed_in' | 'signed_out' | 'missing'
    email: string | null
  }
}

export const EXTERNAL_KEY_CHARS = 512

/** The name a new Bot of the service gets, numbered from the second one on. */
export function externalBotName(provider: ExternalProvider, taken: readonly string[]): string {
  const base = EXTERNAL_NAMES[provider]
  const used = new Set(taken.map((name) => name.trim().toLowerCase()))
  if (!used.has(base.toLowerCase())) return base
  for (let n = 2; ; n++) {
    const name = `${base} ${n}`
    if (!used.has(name.toLowerCase())) return name
  }
}

export function parseExternalAccount(value: unknown): ExternalBotAccount | null {
  if (typeof value !== 'object' || value === null) return null
  const { provider, color, receiveOff, handoffAllowed } = value as Record<string, unknown>
  if (!isExternalProvider(provider)) return null
  const allowed = new Map<string, ExternalHandoffAllowed>()
  for (const item of Array.isArray(handoffAllowed) ? handoffAllowed.slice(0, 200) : []) {
    const { botId, at } = (item ?? {}) as Record<string, unknown>
    if (typeof botId !== 'string' || botId === '') continue
    allowed.set(botId, { botId, at: typeof at === 'number' && Number.isFinite(at) ? at : 0 })
  }
  return {
    provider,
    ...(isExternalColor(color) ? { color } : {}),
    ...(receiveOff === true ? { receiveOff: true as const } : {}),
    ...(allowed.size > 0 ? { handoffAllowed: [...allowed.values()] } : {}),
  }
}

/** Shown on a message that was written in the service's own app. */
export interface FromExternalApp {
  provider: ExternalProvider
}

/** On a message that is a job handed to an external Bot: which one, and who handed it over. */
export interface FromExternalJob {
  id: string
  /** The Bot that did; null for the agent of one of the user's own sessions. */
  botId: string | null
  name: string
  avatar?: BotAvatar
  agentId?: AgentId
  /** The user's own `@handle`, whose words these are. */
  own?: true
}

/** Work an assistant set going beside its conversation, as far as the service tells of it. */
export interface ExternalSubtask {
  title: string
  /** When it last did something; for one that is over, when it ended. */
  at: number | null
  /** What it said on the way, the oldest first. */
  steps: { at: number | null; text: string }[]
}

export function isExternalSubtask(value: unknown): value is ExternalSubtask {
  if (typeof value !== 'object' || value === null) return false
  const { title, at, steps } = value as Record<string, unknown>
  const time = (one: unknown): boolean => one === null || typeof one === 'number'
  if (typeof title !== 'string' || !time(at) || !Array.isArray(steps)) return false
  return steps.every((step: unknown) => {
    if (typeof step !== 'object' || step === null) return false
    const one = step as Record<string, unknown>
    return typeof one.text === 'string' && time(one.at)
  })
}

export function parseFromExternalJob(value: unknown): FromExternalJob | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { id, botId, name, avatar, agentId, own } = value as Record<string, unknown>
  if (typeof id !== 'string' || id === '' || typeof name !== 'string') return undefined
  const face = normalizeBotAvatar(avatar)
  return {
    id,
    botId: typeof botId === 'string' && botId !== '' ? botId : null,
    name,
    ...(face ? { avatar: face } : {}),
    ...(typeof agentId === 'string' ? { agentId: agentId as AgentId } : {}),
    ...(own === true ? { own: true as const } : {}),
  }
}

/** What a client asks about external Bots; part of the host's contract. */
export interface ExternalBotContract {
  'bots.externalOptions': {
    params: { provider: ExternalProvider }
    result: ExternalConnectOptions
  }
  /** Starts a sign-in, which goes on by itself; `bot.externalConnect` events tell how it goes. */
  'bots.externalConnect': { params: ExternalConnectRequest; result: { connectId: string } }
  'bots.externalConnectState': {
    params: { connectId: string }
    result: ExternalConnectState | null
  }
  'bots.externalConnectCancel': { params: { connectId: string }; result: void }
  'bots.externalConversations': { params: { botId: string }; result: ExternalConversationList }
  /** Opens a conversation of the account as a chat, bringing back one that was put away. */
  'bots.externalOpen': {
    params: { botId: string; conversation: string }
    result: { chatId: string; bot: BotView }
  }
  'bots.externalUpdate': { params: ExternalBotChanges; result: BotView }
  /** Tries again now to reach the service. */
  'bots.externalRetry': { params: { botId: string }; result: void }
}

export const EXTERNAL_BOT_METHODS = [
  'bots.externalOptions',
  'bots.externalConnect',
  'bots.externalConnectState',
  'bots.externalConnectCancel',
  'bots.externalConversations',
  'bots.externalOpen',
  'bots.externalUpdate',
  'bots.externalRetry',
] as const satisfies readonly (keyof ExternalBotContract)[]

export interface ExternalBotChanges {
  botId: string
  /** Whether what the assistant sends on its own arrives. */
  receive?: boolean
  /** The ground of the service's mark, which becomes the avatar again; null for the plain one. */
  color?: ExternalColor | null
  /** A Bot that has to ask the user again before it hands work to this one. */
  revokeHandoff?: string
}

/** How a sign-in goes, to every client of the host. */
export type ExternalConnectEvent = { type: 'bot.externalConnect'; state: ExternalConnectState }
