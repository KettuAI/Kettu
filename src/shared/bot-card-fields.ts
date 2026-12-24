// A Bot's fields as a confirmation card shows them, before and after a change.

import { isAgentId, type AgentId } from './agents'
import type { BotToolFields } from './bot-tools'
import {
  BOT_DESCRIPTION_CHARS,
  BOT_MAX_AUTHORIZED_HOSTS,
  BOT_MAX_GRANTS,
  BOT_MAX_TARGETS,
  BOT_NAME_CHARS,
  isBotAuthorizedHost,
  isBotAvatar,
  isBotGrant,
  isBotHandle,
  isBotLimits,
  isBotTargetMode,
  isBotTargetRef,
  isBotUnassignedTargetPolicy,
  type BotAuthorizedHost,
  type BotAvatar,
  type BotGrant,
  type BotLimits,
  type BotTargetMode,
  type BotTargetRef,
  type BotUnassignedTargetPolicy,
} from './bots'
import { isPermissionScope, type PermissionScope } from './routines'

/** Snapshot of Bot fields shown on a confirmation card. */
export interface BotCardFields extends BotToolFields {
  name: string
  handle: string
  description: string
  avatar: BotAvatar
  agentId: AgentId
  model: string | null
  effort: string | null
  grants?: BotGrant[]
  authorizedHosts?: BotAuthorizedHost[]
  unassignedTargetPolicy?: BotUnassignedTargetPolicy
  targetMode?: BotTargetMode
  targets: BotTargetRef[]
  scope: PermissionScope
  limits: BotLimits
  /** Whether this Bot's new project work sessions default to appearing in outer Projects. */
  showWorkInProjects?: boolean
  roleMarkdown?: string
  /** Delete action only: keep historical work sessions as normal project sessions (default true). */
  keepSessions?: boolean
}

/** Validates a BotCardFields snapshot used by thread entries and MCP tools. */
export function isBotCardFields(value: unknown): value is BotCardFields {
  if (typeof value !== 'object' || value === null) return false
  const o = value as Record<string, unknown>
  return (
    typeof o.name === 'string' &&
    o.name.length > 0 &&
    o.name.length <= BOT_NAME_CHARS &&
    isBotHandle(o.handle) &&
    typeof o.description === 'string' &&
    o.description.length <= BOT_DESCRIPTION_CHARS &&
    isBotAvatar(o.avatar) &&
    isAgentId(o.agentId) &&
    (o.model === null || typeof o.model === 'string') &&
    (o.effort === null || typeof o.effort === 'string') &&
    (o.grants === undefined ||
      (Array.isArray(o.grants) &&
        o.grants.length <= BOT_MAX_GRANTS &&
        o.grants.every(isBotGrant))) &&
    (o.authorizedHosts === undefined ||
      (Array.isArray(o.authorizedHosts) &&
        o.authorizedHosts.length <= BOT_MAX_AUTHORIZED_HOSTS &&
        o.authorizedHosts.every(isBotAuthorizedHost))) &&
    (o.unassignedTargetPolicy === undefined ||
      isBotUnassignedTargetPolicy(o.unassignedTargetPolicy)) &&
    (o.targetMode === undefined || isBotTargetMode(o.targetMode)) &&
    Array.isArray(o.targets) &&
    o.targets.length <= BOT_MAX_TARGETS &&
    o.targets.every(isBotTargetRef) &&
    isPermissionScope(o.scope) &&
    isBotLimits(o.limits) &&
    (o.ownTools === undefined || Array.isArray(o.ownTools)) &&
    (o.roleMarkdown === undefined || typeof o.roleMarkdown === 'string') &&
    (o.keepSessions === undefined || typeof o.keepSessions === 'boolean')
  )
}
