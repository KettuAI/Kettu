// Summary parsers for Marketplace Bot template (`bot-template`) and Role template (`role`) listings.

import {
  BOT_TEMPLATE_AVATAR_PRESETS,
  BOT_TEMPLATE_LIMITS,
  type MarketBotTemplateAvatar,
  type MarketBotTemplateSummary,
} from '@shared/bot-templates'
import { BOT_AVATAR_PALETTES, type BotAvatarPalette, type BotAvatarPreset } from '@shared/bots'
import {
  ROLE_TEMPLATE_LIMITS,
  type MarketRoleSuggests,
  type MarketRoleSummary,
} from '@shared/role-templates'

type Fields = Record<string, unknown>

const SHA256 = /^[0-9a-f]{64}$/
const STATIC_AVATAR_TYPES = new Set(['image/png', 'image/webp', 'image/svg+xml'])

function record(value: unknown): Fields | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Fields)
    : null
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)

const nonEmptyText = (value: unknown, max: number): string | undefined => {
  const s = text(value)?.trim()
  return s && s.length <= max ? s : undefined
}

const paletteOf = (value: unknown): BotAvatarPalette | undefined =>
  BOT_AVATAR_PALETTES.find((p) => p === value)

const presetOf = (value: unknown): BotAvatarPreset | undefined =>
  BOT_TEMPLATE_AVATAR_PRESETS.find((p) => p === value)

function parseBotTemplateAvatar(
  value: unknown,
  isAllowedAssetUrl: (url: string) => boolean,
): MarketBotTemplateAvatar | undefined {
  const fields = record(value)
  if (!fields) return undefined
  if (fields.mode === 'preset') {
    const preset = presetOf(fields.preset)
    const palette = paletteOf(fields.palette)
    if (!preset || !palette) return undefined
    return { mode: 'preset', preset, palette }
  }
  if (fields.mode === 'pack') {
    const pack = nonEmptyText(fields.pack, 128)
    const avatarId = nonEmptyText(fields.avatarId, 128)
    if (!pack || !avatarId) return undefined
    const palette = paletteOf(fields.palette)
    return { mode: 'pack', pack, avatarId, ...(palette ? { palette } : {}) }
  }
  if (fields.mode === 'static') {
    const idlePath = nonEmptyText(fields.idlePath, 512)
    const idleUrl = text(fields.idleUrl)
    const idleType = text(fields.idleType)
    const idleSha256 = text(fields.idleSha256)?.toLowerCase() ?? null
    if (
      !idlePath ||
      idleUrl === null ||
      !isAllowedAssetUrl(idleUrl) ||
      idleType === null ||
      !STATIC_AVATAR_TYPES.has(idleType) ||
      idleSha256 === null ||
      !SHA256.test(idleSha256)
    ) {
      return undefined
    }
    const palette = paletteOf(fields.palette)
    return {
      mode: 'static',
      idlePath,
      idleUrl,
      idleType: idleType as 'image/png' | 'image/webp' | 'image/svg+xml',
      idleSha256,
      ...(palette ? { palette } : {}),
    }
  }
  return undefined
}

function stringList(value: unknown, maxItems: number, maxChars: number): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const item of value) {
    if (out.length >= maxItems) break
    const s = nonEmptyText(item, maxChars)
    if (s) out.push(s)
  }
  return out
}

export function parseBotTemplateSummary(
  value: unknown,
  isAllowedAssetUrl: (url: string) => boolean,
): { botTemplate?: MarketBotTemplateSummary } {
  const fields = record(value)
  if (!fields) return {}
  const rolePreview = text(fields.rolePreview)
  if (
    rolePreview === null ||
    !isCount(fields.grantsCount) ||
    !isCount(fields.skillsCount) ||
    !isCount(fields.mcpCount) ||
    !isCount(fields.routinesCount)
  ) {
    return {}
  }
  const handle = nonEmptyText(fields.handle, 64)
  const avatar = parseBotTemplateAvatar(fields.avatar, isAllowedAssetUrl)
  const starters = stringList(fields.starters, BOT_TEMPLATE_LIMITS.starters, 500)
  return {
    botTemplate: {
      ...(handle ? { handle } : {}),
      ...(avatar ? { avatar } : {}),
      rolePreview,
      hasDeliveryRule: fields.hasDeliveryRule === true,
      grantsCount: fields.grantsCount,
      skillsCount: fields.skillsCount,
      mcpCount: fields.mcpCount,
      routinesCount: fields.routinesCount,
      ...(starters.length > 0 ? { starters } : {}),
    },
  }
}

export function parseRoleSummary(value: unknown): { role?: MarketRoleSummary } {
  const fields = record(value)
  if (!fields) return {}
  const bodyPreview = text(fields.bodyPreview)
  if (bodyPreview === null) return {}
  const rawSuggests = record(fields.suggests)
  const suggests: MarketRoleSuggests = {}
  if (rawSuggests) {
    const agent = nonEmptyText(rawSuggests.agent, ROLE_TEMPLATE_LIMITS.suggestionChars)
    const model = nonEmptyText(rawSuggests.model, ROLE_TEMPLATE_LIMITS.suggestionChars)
    const effort = nonEmptyText(rawSuggests.effort, ROLE_TEMPLATE_LIMITS.suggestionChars)
    if (agent) suggests.agent = agent
    if (model) suggests.model = model
    if (effort) suggests.effort = effort
  }
  const skills = stringList(fields.skills, ROLE_TEMPLATE_LIMITS.skills, 200)
  const mcp = stringList(fields.mcp, ROLE_TEMPLATE_LIMITS.mcp, 200)
  return {
    role: {
      ...(Object.keys(suggests).length > 0 ? { suggests } : {}),
      skills,
      mcp,
      bodyPreview,
    },
  }
}
