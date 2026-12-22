// Who may do what on a Bot channel. A channel plugin lists the roles people have on its platform and
// suggests what each may do; the owner decides. Everything a message may do follows from the role its
// sender has: no answer, the agent's asking mode, or Full access.

import type { PluginTexts } from './plugins'

/** The longest `key` a channel plugin may give a message. */
export const BOT_CHANNEL_KEY_CHARS = 200

/** What a role may do: get no answer, ask the owner before each change, or act without asking. */
export const BOT_ROLE_ACCESS = ['ignore', 'ask', 'act'] as const
export type BotRoleAccess = (typeof BOT_ROLE_ACCESS)[number]
/** The access of a message that is worked on. */
export type BotTurnAccess = Exclude<BotRoleAccess, 'ignore'>

export function isBotRoleAccess(value: unknown): value is BotRoleAccess {
  return (BOT_ROLE_ACCESS as readonly unknown[]).includes(value)
}

/** The platform's chat, and the topic there, that someone asked in: their answer goes back to it. */
export interface BotAskedIn {
  chatId: string
  topicId?: string
}

export function parseAskedIn(value: unknown): BotAskedIn | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { chatId, topicId } = value as Record<string, unknown>
  if (typeof chatId !== 'string' || chatId === '') return undefined
  return { chatId, ...(typeof topicId === 'string' && topicId !== '' ? { topicId } : {}) }
}

export function isBotTurnAccess(value: unknown): value is BotTurnAccess {
  return value === 'ask' || value === 'act'
}

/** The Bot's owner, on every channel. */
export const BOT_OWNER_ROLE = 'owner'
/** Everyone else, on a channel whose plugin lists no roles. */
export const BOT_OTHER_ROLE = 'other'

export const BOT_ROLE_ID = /^[a-z][a-z0-9-]{0,39}$/
export const BOT_ROLE_LIMITS = { roles: 24, title: 40, description: 200 } as const

/** A role people have on a channel's platform. */
export interface PluginBotChannelRole {
  id: string
  /** Absent for `owner`, and for `other` on a channel that lists no roles: clients name those. */
  title?: PluginTexts
  description?: PluginTexts
  /** What the plugin suggests; the owner's choice wins. */
  default: BotRoleAccess
  /** What the owner may choose; anything when absent. */
  choices?: BotRoleAccess[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function texts(raw: unknown, max: number): PluginTexts | null | undefined {
  if (raw === undefined) return undefined
  if (typeof raw === 'string') {
    const text = raw.trim()
    return text && text.length <= max ? { en: text } : null
  }
  if (!isRecord(raw)) return null
  const out: PluginTexts = {}
  for (const [locale, value] of Object.entries(raw).slice(0, 40)) {
    if (typeof value !== 'string' || value.length > max || locale.length > 35) return null
    if (value.trim()) out[locale] = value.trim()
  }
  return Object.keys(out).length > 0 ? out : null
}

/** Roles from a manifest or a running plugin; a problem names the field it is in. */
export function parseBotChannelRoles(
  raw: unknown,
): { ok: true; roles: PluginBotChannelRole[] } | { ok: false; field: string } {
  if (!Array.isArray(raw) || raw.length > BOT_ROLE_LIMITS.roles) return { ok: false, field: '' }
  const roles: PluginBotChannelRole[] = []
  for (const [index, item] of raw.entries()) {
    const at = `[${index}]`
    if (!isRecord(item)) return { ok: false, field: at }
    const { id } = item
    if (typeof id !== 'string' || !BOT_ROLE_ID.test(id) || roles.some((role) => role.id === id)) {
      return { ok: false, field: `${at}.id` }
    }
    const title = texts(item.title, BOT_ROLE_LIMITS.title)
    if (title === null || (title === undefined && id !== BOT_OWNER_ROLE)) {
      return { ok: false, field: `${at}.title` }
    }
    const description = texts(item.description, BOT_ROLE_LIMITS.description)
    if (description === null) return { ok: false, field: `${at}.description` }
    if (!isBotRoleAccess(item.default)) return { ok: false, field: `${at}.default` }
    let choices: BotRoleAccess[] | undefined
    if (item.choices !== undefined) {
      if (
        !Array.isArray(item.choices) ||
        item.choices.length === 0 ||
        !item.choices.every(isBotRoleAccess) ||
        !item.choices.includes(item.default)
      ) {
        return { ok: false, field: `${at}.choices` }
      }
      const listed = item.choices
      choices = BOT_ROLE_ACCESS.filter((access) => listed.includes(access))
    }
    roles.push({
      id,
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      default: item.default,
      ...(choices ? { choices } : {}),
    })
  }
  return { ok: true, roles }
}

/** What of a channel's declaration its roles depend on. */
export interface BotChannelRoleSource {
  capabilities?: { pairing?: boolean }
  roles?: PluginBotChannelRole[]
}

/**
 * The roles in effect: those a running connection reported, else the manifest's. The owner is always
 * one. A channel that lists none knows its owner by pairing and everyone else as `other`; one without
 * pairing either takes whatever its plugin passes on as the owner's, as it always did.
 */
export function botChannelRoles(
  channel: BotChannelRoleSource,
  reported?: readonly PluginBotChannelRole[] | null,
): PluginBotChannelRole[] {
  const listed = reported && reported.length > 0 ? reported : (channel.roles ?? [])
  const owner = listed.find((role) => role.id === BOT_OWNER_ROLE)
  const others = listed.filter((role) => role.id !== BOT_OWNER_ROLE)
  if (listed.length === 0 && channel.capabilities?.pairing !== false) {
    others.push({ id: BOT_OTHER_ROLE, default: 'ignore' })
  }
  return [{ default: 'act', choices: ['ask', 'act'], ...owner, id: BOT_OWNER_ROLE }, ...others]
}

/** The role part of a change to an entry. */
export function rolePatchOf(patch: BotRolePatch): BotRolePatch {
  return {
    ...(patch.access ? { access: patch.access } : {}),
    ...(patch.chatAccess ? { chatAccess: patch.chatAccess } : {}),
  }
}

/** The owner's choices, by role. */
export type BotRoleChoices = Record<string, BotRoleAccess>

/** What an entry keeps of the owner's choices. */
export interface BotRoleSettings {
  /** What each role may do; a role that is absent waits for the owner to agree to it. */
  access?: BotRoleChoices
  /** Other choices for single groups or repositories, by the platform's chat id, then by role. */
  chatAccess?: Record<string, BotRoleChoices>
}

/** The nearest of `choices` that goes no further than `access`; `ignore` when none does. */
function withinChoices(
  access: BotRoleAccess,
  choices: readonly BotRoleAccess[] | undefined,
): BotRoleAccess {
  if (!choices || choices.includes(access)) return access
  for (let rank = BOT_ROLE_ACCESS.indexOf(access) - 1; rank > 0; rank--) {
    if (choices.includes(BOT_ROLE_ACCESS[rank]!)) return BOT_ROLE_ACCESS[rank]!
  }
  return 'ignore'
}

/**
 * What someone with `role` may do: the owner's choice for that chat, else for the channel. Without a
 * choice, the owner keeps what the entry was set to before roles (`ownerBefore`). Anyone else is
 * ignored until the owner agrees to the role, except on an entry from before roles whose channel took
 * everyone (`tookEveryone`): they are still answered, but change nothing without asking.
 */
export function botRoleAccess(params: {
  roles: readonly PluginBotChannelRole[]
  role: string
  settings: BotRoleSettings | undefined
  chatId?: string | null
  ownerBefore: BotTurnAccess
  tookEveryone: boolean
}): BotRoleAccess {
  const { roles, role, settings, chatId } = params
  const declared = roles.find((item) => item.id === role)
  if (!declared) return 'ignore'
  const own = chatId ? settings?.chatAccess?.[chatId] : undefined
  const chosen =
    (own && Object.hasOwn(own, role) ? own[role] : undefined) ??
    (settings?.access && Object.hasOwn(settings.access, role) ? settings.access[role] : undefined)
  const access =
    chosen ??
    (role === BOT_OWNER_ROLE
      ? params.ownerBefore
      : settings?.access === undefined && params.tookEveryone
        ? 'ask'
        : 'ignore')
  return withinChoices(access, declared.choices)
}

/** The roles the owner has not agreed to yet, as after a plugin update that added one. */
export function botRolesToAgree(
  roles: readonly PluginBotChannelRole[],
  settings: BotRoleSettings | undefined,
): PluginBotChannelRole[] {
  return roles.filter(
    (role) =>
      role.id !== BOT_OWNER_ROLE &&
      role.default !== 'ignore' &&
      !(settings?.access && Object.hasOwn(settings.access, role.id)),
  )
}

/** Every role at what the plugin suggests, as a new connection starts. */
export function suggestedRoleAccess(roles: readonly PluginBotChannelRole[]): BotRoleChoices {
  return Object.fromEntries(roles.map((role) => [role.id, role.default]))
}

/** Choices read from storage or a client: malformed ones are dropped. */
export function parseRoleChoices(raw: unknown): BotRoleChoices | null {
  if (!isRecord(raw)) return null
  const out: BotRoleChoices = {}
  for (const [role, access] of Object.entries(raw)) {
    if (BOT_ROLE_ID.test(role) && isBotRoleAccess(access)) out[role] = access
  }
  return out
}

export function parseChatRoleChoices(raw: unknown): Record<string, BotRoleChoices> | null {
  if (!isRecord(raw)) return null
  const out: Record<string, BotRoleChoices> = {}
  for (const [chatId, value] of Object.entries(raw)) {
    const choices = chatId && chatId.length <= 200 ? parseRoleChoices(value) : null
    if (choices && Object.keys(choices).length > 0) out[chatId] = choices
  }
  return Object.keys(out).length > 0 ? out : null
}

/** A change to an entry's choices: the roles given replace the kept ones, null takes one away. */
export interface BotRolePatch {
  access?: Record<string, BotRoleAccess | null>
  chatAccess?: Record<string, Record<string, BotRoleAccess | null> | null>
}

function mergedChoices(
  kept: BotRoleChoices | undefined,
  patch: Record<string, BotRoleAccess | null>,
): BotRoleChoices {
  const next: BotRoleChoices = { ...kept }
  for (const [role, access] of Object.entries(patch)) {
    if (access === null) delete next[role]
    else next[role] = access
  }
  return next
}

export function withRolePatch(settings: BotRoleSettings, patch: BotRolePatch): BotRoleSettings {
  const next: BotRoleSettings = { ...settings }
  if (patch.access) next.access = mergedChoices(settings.access, patch.access)
  if (patch.chatAccess) {
    const chats = { ...settings.chatAccess }
    for (const [chatId, change] of Object.entries(patch.chatAccess)) {
      const choices = change === null ? {} : mergedChoices(chats[chatId], change)
      if (Object.keys(choices).length > 0) chats[chatId] = choices
      else delete chats[chatId]
    }
    if (Object.keys(chats).length > 0) next.chatAccess = chats
    else delete next.chatAccess
  }
  return next
}

/** A patch from a client, checked; null when it is malformed. */
export function parseRolePatch(raw: {
  access?: unknown
  chatAccess?: unknown
}): BotRolePatch | null {
  const change = (value: unknown): Record<string, BotRoleAccess | null> | null => {
    if (!isRecord(value)) return null
    const out: Record<string, BotRoleAccess | null> = {}
    for (const [role, access] of Object.entries(value)) {
      if (!BOT_ROLE_ID.test(role) || (access !== null && !isBotRoleAccess(access))) return null
      out[role] = access
    }
    return out
  }
  const patch: BotRolePatch = {}
  if (raw.access !== undefined) {
    const access = change(raw.access)
    if (!access) return null
    patch.access = access
  }
  if (raw.chatAccess !== undefined) {
    if (!isRecord(raw.chatAccess)) return null
    patch.chatAccess = {}
    for (const [chatId, value] of Object.entries(raw.chatAccess)) {
      if (!chatId || chatId.length > 200) return null
      const access = value === null ? null : change(value)
      if (value !== null && !access) return null
      patch.chatAccess[chatId] = access
    }
  }
  return patch
}
