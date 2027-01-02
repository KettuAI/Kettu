// Checks the parameters of the Bot calls.

import { normalizeBotFromTemplate } from '@shared/bot-templates'
import { isAgentId, isExternalAgent } from '@shared/agents'
import {
  MAX_BOT_TOOLS,
  normalizeBotTools,
  storedBotTools,
  type BotToolsEdit,
} from '@shared/bot-tools'
import {
  BOT_DESCRIPTION_CHARS,
  BOT_MAX_AUTHORIZED_HOSTS,
  BOT_MAX_GRANTS,
  BOT_MAX_TARGETS,
  BOT_NAME_CHARS,
  BOT_ROLE_CHARS,
  BOT_MAX_PRIVATE_EXCEPTIONS,
  BOT_WEBHOOK_AUTH_HEADER_CHARS,
  BOT_WEBHOOK_CALLS_PER_MINUTE_MAX,
  BOT_WEBHOOK_ID_RE,
  BOT_WEBHOOK_IDLE_MINUTES,
  BOT_WEBHOOK_INSTRUCTION_CHARS,
  BOT_WEBHOOK_NAME_CHARS,
  BOT_WEBHOOK_URL_CHARS,
  isBotAuthorizedHost,
  isBotGrant,
  isBotGrantLevel,
  isBotWebhookAuthMode,
  isBotWebhookCallsPerMinute,
  isBotWebhookIdleMinutes,
  normalizeBotAvatar,
  isBotHandle,
  isBotSyncMode,
  isBotTargetMode,
  isBotTargetRef,
  isBotUnassignedTargetPolicy,
  parseBotChannelProject,
  parseBotChatStart,
  normalizeBotCreatedBy,
  normalizeBotLimits,
  type BotChanges,
  type BotChatStart,
  type BotDraft,
  type BotGrant,
  type BotGrantLevel,
  type BotMoveBundle,
  type BotMoveFile,
  type BotWebhookInput,
} from '@shared/bots'
import { BOT_PAGE_MAX, type BotPageCursor } from '@shared/bot-paging'
import { isWorkflowPermissionMode, type WorkflowPermissionMode } from '@shared/permission-modes'
import { validateProjectGroupName } from '@shared/project-groups'
import { isPermissionScope } from '@shared/routines'
import { invalidParams } from '../errors'
import { type Fields, string, fields, boundedText, flag, agentId, ID_CHARS } from './fields'

/** Which Bot's list a page is of, where it starts and how long it is. */
export function botPage(o: Fields): {
  botId: string
  before?: BotPageCursor | null
  limit?: number
} {
  const botId = string(o, 'botId', ID_CHARS)
  const { limit } = o
  if (
    limit !== undefined &&
    (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > BOT_PAGE_MAX)
  ) {
    throw invalidParams(`limit must be a whole number from 1 to ${BOT_PAGE_MAX}`)
  }
  let before: BotPageCursor | null | undefined
  if (o.before === null) before = null
  else if (o.before !== undefined) {
    const cursor = fields(o.before)
    if (typeof cursor.at !== 'number' || !Number.isFinite(cursor.at)) {
      throw invalidParams('before.at must be a time')
    }
    before = { at: cursor.at, id: string(cursor, 'id', ID_CHARS) }
  }
  return {
    botId,
    ...(before !== undefined ? { before } : {}),
    ...(limit !== undefined ? { limit } : {}),
  }
}

export function webhookId(o: Fields): string {
  const value = string(o, 'webhookId', 64)
  if (!BOT_WEBHOOK_ID_RE.test(value)) throw invalidParams('webhookId must name a webhook entry')
  return value
}

/** Highest grant level an external entry (webhook or channel) may reach. */
export function externalMaxLevel(value: unknown): BotGrantLevel {
  if (!isBotGrantLevel(value)) {
    throw invalidParams('maxLevel must be read, write, commands or full')
  }
  return value
}

/** A webhook entry's fields; `partial` lets each be left out, as a change does. */
export function botWebhookInput(raw: unknown, partial: boolean): Partial<BotWebhookInput> {
  const o = fields(raw)
  const out: Partial<BotWebhookInput> = {}
  if (!partial || o.name !== undefined) out.name = string(o, 'name', BOT_WEBHOOK_NAME_CHARS)
  if (!partial || o.instruction !== undefined) {
    out.instruction = string(o, 'instruction', BOT_WEBHOOK_INSTRUCTION_CHARS)
  }
  if (o.maxLevel !== undefined) out.maxLevel = externalMaxLevel(o.maxLevel)
  if (o.callbackUrl !== undefined) {
    out.callbackUrl =
      o.callbackUrl === null ? null : boundedText(o, 'callbackUrl', BOT_WEBHOOK_URL_CHARS)
  }
  if (o.enabled !== undefined) out.enabled = flag(o, 'enabled')
  if (o.authMode !== undefined) {
    if (!isBotWebhookAuthMode(o.authMode)) {
      throw invalidParams('authMode must be signature, token or none')
    }
    out.authMode = o.authMode
  }
  if (o.authHeader !== undefined) {
    out.authHeader =
      o.authHeader === null ? null : boundedText(o, 'authHeader', BOT_WEBHOOK_AUTH_HEADER_CHARS)
  }
  if (o.project !== undefined) {
    if (o.project === null) {
      out.project = null
    } else {
      const project = parseBotChannelProject(o.project)
      if (!project) throw invalidParams('project must name a project with its path')
      out.project = project
    }
  }
  if (o.start !== undefined) {
    const start = o.start === null ? null : parseBotChatStart(o.start)
    if (o.start !== null && !start) throw invalidParams('start must be null or name an agent')
    out.start = start
  }
  if (o.callsPerMinute !== undefined) {
    if (o.callsPerMinute !== null && !isBotWebhookCallsPerMinute(o.callsPerMinute)) {
      throw invalidParams(
        `callsPerMinute must be null or a whole number from 1 to ${BOT_WEBHOOK_CALLS_PER_MINUTE_MAX}`,
      )
    }
    out.callsPerMinute = o.callsPerMinute
  }
  if (o.sessionIdleMinutes !== undefined) {
    if (o.sessionIdleMinutes !== null && !isBotWebhookIdleMinutes(o.sessionIdleMinutes)) {
      throw invalidParams(
        `sessionIdleMinutes must be null or one of ${BOT_WEBHOOK_IDLE_MINUTES.join(', ')}`,
      )
    }
    out.sessionIdleMinutes = o.sessionIdleMinutes
  }
  return out
}

/** Validates a Bot's whole list of grants. */
export function botGrants(value: unknown): BotGrant[] {
  if (!Array.isArray(value) || value.length > BOT_MAX_GRANTS || !value.every(isBotGrant)) {
    throw invalidParams(`grants must be a list of at most ${BOT_MAX_GRANTS} valid grants`)
  }
  return value
}

export function botChatStart(value: unknown): BotChatStart {
  const o = fields(value)
  for (const key of Object.keys(o)) {
    if (
      key !== 'agentId' &&
      key !== 'model' &&
      key !== 'effort' &&
      key !== 'serviceTier' &&
      key !== 'mode'
    ) {
      throw invalidParams(`Unknown chat start option "${key}"`)
    }
  }
  // A client names the Bot's own account back; there is nothing to choose for one.
  if (isAgentId(o.agentId) && isExternalAgent(o.agentId)) return {}
  return {
    ...(o.agentId === undefined ? {} : { agentId: agentId(o) }),
    ...(o.model === undefined ? {} : { model: o.model === null ? null : string(o, 'model', 200) }),
    ...(o.effort === undefined
      ? {}
      : { effort: o.effort === null ? null : string(o, 'effort', 200) }),
    ...(o.serviceTier === undefined
      ? {}
      : { serviceTier: o.serviceTier === null ? null : string(o, 'serviceTier', 200) }),
    ...(o.mode === undefined ? {} : { mode: o.mode === null ? null : string(o, 'mode', 200) }),
  }
}

export function grantLevel(value: unknown): BotGrantLevel {
  if (!isBotGrantLevel(value)) throw invalidParams('level must be read, write, commands or full')
  return value
}

/** Validates input parameters for creating a Bot. */
export function botDraft(value: unknown): BotDraft {
  const o = fields(value)
  const name = string(o, 'name', BOT_NAME_CHARS)
  const handle = string(o, 'handle', 32).toLowerCase()
  if (!isBotHandle(handle)) {
    throw invalidParams('handle must start with a letter or digit and use a-z, 0-9, -, _', {
      reason: 'invalid_handle',
    })
  }
  const description =
    o.description === undefined ? undefined : boundedText(o, 'description', BOT_DESCRIPTION_CHARS)
  const avatar = o.avatar === undefined ? undefined : normalizeBotAvatar(o.avatar)
  if (avatar === null) throw invalidParams('avatar is invalid')
  if (
    o.authorizedHosts !== undefined &&
    (!Array.isArray(o.authorizedHosts) ||
      o.authorizedHosts.length > BOT_MAX_AUTHORIZED_HOSTS ||
      !o.authorizedHosts.every(isBotAuthorizedHost))
  ) {
    throw invalidParams('authorizedHosts must be a list of valid computer/project permissions')
  }
  if (
    o.unassignedTargetPolicy !== undefined &&
    !isBotUnassignedTargetPolicy(o.unassignedTargetPolicy)
  ) {
    throw invalidParams('unassignedTargetPolicy must be ask or deny')
  }
  if (o.targetMode !== undefined && !isBotTargetMode(o.targetMode)) {
    throw invalidParams('targetMode must be local, selected, or all')
  }
  if (
    o.targets !== undefined &&
    (!Array.isArray(o.targets) ||
      o.targets.length > BOT_MAX_TARGETS ||
      !o.targets.every(isBotTargetRef))
  ) {
    throw invalidParams('targets must be a list of valid computer/project references')
  }
  if (o.scope !== undefined && !isPermissionScope(o.scope)) {
    throw invalidParams('scope is invalid')
  }
  let ownerPermissionMode: WorkflowPermissionMode | null | undefined
  if (o.ownerPermissionMode !== undefined) {
    if (o.ownerPermissionMode === null) {
      ownerPermissionMode = null
    } else if (isWorkflowPermissionMode(o.ownerPermissionMode)) {
      ownerPermissionMode = o.ownerPermissionMode
    } else {
      throw invalidParams(
        'ownerPermissionMode must be ask, accept-edits, auto, full-access or null',
      )
    }
  }
  const limits =
    o.limits === undefined
      ? undefined
      : normalizeBotLimits(fields(o.limits) as Partial<BotDraft['limits']>)
  const roleMarkdown =
    o.roleMarkdown === undefined ? undefined : boundedText(o, 'roleMarkdown', BOT_ROLE_CHARS)
  const createdBy = o.createdBy === undefined ? undefined : normalizeBotCreatedBy(o.createdBy)
  if (o.createdBy !== undefined && !createdBy) {
    throw invalidParams('createdBy is invalid')
  }
  const fromTemplate =
    o.fromTemplate === undefined ? undefined : normalizeBotFromTemplate(o.fromTemplate)
  if (o.fromTemplate !== undefined && !fromTemplate) {
    throw invalidParams('fromTemplate is invalid')
  }
  return {
    name,
    handle,
    ...(description === undefined ? {} : { description }),
    ...(avatar ? { avatar } : {}),
    agentId: agentId(o),
    ...(o.model === undefined ? {} : { model: o.model === null ? null : string(o, 'model', 200) }),
    ...(o.effort === undefined
      ? {}
      : { effort: o.effort === null ? null : string(o, 'effort', 200) }),
    ...(o.chatLevel === undefined ? {} : { chatLevel: grantLevel(o.chatLevel) }),
    ...(o.showWorkInProjects === undefined
      ? {}
      : { showWorkInProjects: flag(o, 'showWorkInProjects') }),
    ...storedBotTools(o),
    ...(o.syncMode === undefined
      ? {}
      : isBotSyncMode(o.syncMode)
        ? { syncMode: o.syncMode }
        : (() => {
            throw invalidParams('syncMode must be single_host or replica')
          })()),
    ...(o.grants === undefined ? {} : { grants: botGrants(o.grants) }),
    ...(o.authorizedHosts === undefined ? {} : { authorizedHosts: o.authorizedHosts }),
    ...(o.unassignedTargetPolicy === undefined
      ? {}
      : { unassignedTargetPolicy: o.unassignedTargetPolicy }),
    ...(o.targetMode === undefined ? {} : { targetMode: o.targetMode }),
    ...(o.targets === undefined ? {} : { targets: o.targets }),
    ...(o.scope === undefined ? {} : { scope: o.scope }),
    ...(ownerPermissionMode === undefined ? {} : { ownerPermissionMode }),
    ...(limits === undefined ? {} : { limits }),
    ...(roleMarkdown === undefined ? {} : { roleMarkdown }),
    ...(createdBy ? { createdBy } : {}),
    ...(fromTemplate ? { fromTemplate } : {}),
  }
}

/** An edit of a Bot's own skills and servers; an entry that does not read refuses it whole. */
function botToolsEdit(value: unknown): BotToolsEdit {
  const o = fields(value)
  const edit: BotToolsEdit = {}
  if (o.put !== undefined) {
    edit.put = normalizeBotTools(o.put)
    if (!Array.isArray(o.put) || edit.put.length !== o.put.length) {
      throw invalidParams('toolsEdit.put must be a list of different skills and MCP servers')
    }
  }
  if (o.remove !== undefined) {
    if (!Array.isArray(o.remove) || o.remove.length > MAX_BOT_TOOLS) {
      throw invalidParams('toolsEdit.remove must be a list')
    }
    edit.remove = o.remove.map((item) => {
      const ref = fields(item)
      if (ref.kind !== 'skill' && ref.kind !== 'mcp') {
        throw invalidParams('toolsEdit.remove must name a skill or an MCP server')
      }
      return { kind: ref.kind, id: string(ref, 'id', 512) }
    })
  }
  if (o.uninstall !== undefined && flag(o, 'uninstall')) edit.uninstall = true
  return edit
}

/** Validates partial update parameters for editing a Bot. */
export function botChanges(value: unknown): BotChanges {
  const o = fields(value)
  const known = new Set([
    'name',
    'handle',
    'description',
    'avatar',
    'agentId',
    'model',
    'effort',
    'grants',
    'authorizedHosts',
    'unassignedTargetPolicy',
    'targetMode',
    'targets',
    'scope',
    'ownerPermissionMode',
    'limits',
    'paused',
    'roleMarkdown',
    'expectedRoleHash',
    'chatLevel',
    'notify',
    'collab',
    'showWorkInProjects',
    'syncMode',
    'toolsEdit',
    'installedTools',
  ])
  for (const key of Object.keys(o)) {
    if (!known.has(key)) throw invalidParams(`Unknown Bot change "${key}"`)
  }
  const changes: BotChanges = {}
  if (o.name !== undefined) changes.name = string(o, 'name', BOT_NAME_CHARS)
  if (o.handle !== undefined) {
    const handle = string(o, 'handle', 32).toLowerCase()
    if (!isBotHandle(handle)) {
      throw invalidParams('handle must start with a letter or digit and use a-z, 0-9, -, _', {
        reason: 'invalid_handle',
      })
    }
    changes.handle = handle
  }
  if (o.description !== undefined) {
    changes.description = boundedText(o, 'description', BOT_DESCRIPTION_CHARS)
  }
  if (o.avatar !== undefined) {
    const avatar = normalizeBotAvatar(o.avatar)
    if (!avatar) throw invalidParams('avatar is invalid')
    changes.avatar = avatar
  }
  if (o.agentId !== undefined) changes.agentId = agentId(o)
  if (o.chatLevel !== undefined) {
    changes.chatLevel = o.chatLevel === null ? null : grantLevel(o.chatLevel)
  }
  if (o.model !== undefined) {
    changes.model = o.model === null ? null : string(o, 'model', 200)
  }
  if (o.effort !== undefined) {
    changes.effort = o.effort === null ? null : string(o, 'effort', 200)
  }
  if (o.grants !== undefined) changes.grants = botGrants(o.grants)
  if (o.authorizedHosts !== undefined) {
    if (
      !Array.isArray(o.authorizedHosts) ||
      o.authorizedHosts.length > BOT_MAX_AUTHORIZED_HOSTS ||
      !o.authorizedHosts.every(isBotAuthorizedHost)
    ) {
      throw invalidParams('authorizedHosts must be a list of valid computer/project permissions')
    }
    changes.authorizedHosts = o.authorizedHosts
  }
  if (o.unassignedTargetPolicy !== undefined) {
    if (!isBotUnassignedTargetPolicy(o.unassignedTargetPolicy)) {
      throw invalidParams('unassignedTargetPolicy must be ask or deny')
    }
    changes.unassignedTargetPolicy = o.unassignedTargetPolicy
  }
  if (o.targetMode !== undefined) {
    if (!isBotTargetMode(o.targetMode)) {
      throw invalidParams('targetMode must be local, selected, or all')
    }
    changes.targetMode = o.targetMode
  }
  if (o.targets !== undefined) {
    if (
      !Array.isArray(o.targets) ||
      o.targets.length > BOT_MAX_TARGETS ||
      !o.targets.every(isBotTargetRef)
    ) {
      throw invalidParams('targets must be a list of valid computer/project references')
    }
    changes.targets = o.targets
  }
  if (o.scope !== undefined) {
    if (!isPermissionScope(o.scope)) throw invalidParams('scope is invalid')
    changes.scope = o.scope
  }
  if (o.ownerPermissionMode !== undefined) {
    if (o.ownerPermissionMode === null) {
      changes.ownerPermissionMode = null
    } else if (isWorkflowPermissionMode(o.ownerPermissionMode)) {
      changes.ownerPermissionMode = o.ownerPermissionMode
    } else {
      throw invalidParams(
        'ownerPermissionMode must be ask, accept-edits, auto, full-access or null',
      )
    }
  }
  if (o.limits !== undefined) {
    changes.limits = fields(o.limits) as BotChanges['limits']
  }
  if (o.paused !== undefined) changes.paused = flag(o, 'paused')
  if (o.roleMarkdown !== undefined) {
    changes.roleMarkdown = boundedText(o, 'roleMarkdown', BOT_ROLE_CHARS)
  }
  if (o.expectedRoleHash !== undefined) {
    const hash = string(o, 'expectedRoleHash', 128)
    if (!/^[a-f0-9]{64}$/i.test(hash)) {
      throw invalidParams('expectedRoleHash must be a 64-character hex SHA-256 hash')
    }
    changes.expectedRoleHash = hash.toLowerCase()
  }
  if (o.notify !== undefined) {
    const notify = fields(o.notify)
    const moments = ['waiting', 'done', 'failed'] as const
    for (const key of Object.keys(notify)) {
      if (!(moments as readonly string[]).includes(key)) {
        throw invalidParams(`Unknown notification "${key}"`)
      }
    }
    changes.notify = {}
    for (const key of moments) {
      if (notify[key] !== undefined) changes.notify[key] = flag(notify, key)
    }
  }
  if (o.collab !== undefined) {
    const collab = fields(o.collab)
    for (const key of Object.keys(collab)) {
      if (key !== 'acceptHandoffs' && key !== 'private' && key !== 'exceptions') {
        throw invalidParams(`Unknown collaboration setting "${key}"`)
      }
    }
    changes.collab = {}
    if (collab.acceptHandoffs !== undefined) {
      changes.collab.acceptHandoffs = flag(collab, 'acceptHandoffs')
    }
    if (collab.private !== undefined) changes.collab.private = flag(collab, 'private')
    if (collab.exceptions !== undefined) {
      const list = collab.exceptions
      if (!Array.isArray(list) || list.length > BOT_MAX_PRIVATE_EXCEPTIONS) {
        throw invalidParams('exceptions must be a list of Bot ids.')
      }
      changes.collab.exceptions = list.map((id) => {
        if (typeof id !== 'string' || id.length === 0 || id.length > ID_CHARS) {
          throw invalidParams('exceptions must be a list of Bot ids.')
        }
        return id
      })
    }
  }
  if (o.showWorkInProjects !== undefined) {
    changes.showWorkInProjects = flag(o, 'showWorkInProjects')
  }
  if (o.installedTools !== undefined) changes.installedTools = flag(o, 'installedTools')
  if (o.toolsEdit !== undefined) changes.toolsEdit = botToolsEdit(o.toolsEdit)
  if (o.syncMode !== undefined) {
    if (!isBotSyncMode(o.syncMode)) {
      throw invalidParams('syncMode must be single_host or replica')
    }
    changes.syncMode = o.syncMode
  }
  return changes
}

/** A moved Bot's shape; the Bot manager reads its definition and requests as it reads its own. */
export function botMoveBundle(params: unknown): BotMoveBundle {
  const o = fields(params)
  const files = (key: string): BotMoveFile[] => {
    const list = o[key]
    if (!Array.isArray(list) || list.length > 100_000) throw invalidParams(`${key} must be a list`)
    return list.map((item) => {
      const f = fields(item)
      const pathValue = string(f, 'path', 1024)
      const dataValue = boundedText(f, 'data', 32 * 1024 * 1024)
      let kind: BotMoveFile['kind']
      if (f.kind !== undefined) {
        if (f.kind !== 'file' && f.kind !== 'symlink' && f.kind !== 'dir') {
          throw invalidParams(`${key}.kind must be file, symlink or dir`)
        }
        kind = f.kind
      }
      let mode: number | undefined
      if (f.mode !== undefined) {
        if (
          typeof f.mode !== 'number' ||
          !Number.isInteger(f.mode) ||
          f.mode < 0 ||
          f.mode > 0o777
        ) {
          throw invalidParams(`${key}.mode must be an integer between 0 and 0o777`)
        }
        mode = f.mode
      }
      let linkTarget: string | undefined
      if (kind === 'symlink') {
        linkTarget = string(f, 'linkTarget', 4096)
        if (linkTarget.includes('\0')) {
          throw invalidParams(`${key}.linkTarget must not contain NUL bytes`)
        }
      } else if (f.linkTarget !== undefined) {
        throw invalidParams(`${key}.linkTarget is only allowed for symlinks`)
      }
      return {
        path: pathValue,
        data: dataValue,
        ...(kind !== undefined ? { kind } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(linkTarget !== undefined ? { linkTarget } : {}),
      }
    })
  }
  const avatarEntry = (raw: unknown): { fileName: string; data: string } => {
    const a = fields(raw)
    return {
      fileName: string(a, 'fileName', 64),
      data: string(a, 'data', 256_000),
    }
  }
  const bot = o.bot
  if (typeof bot !== 'object' || bot === null || Array.isArray(bot)) {
    throw invalidParams('bot must be an object')
  }
  if (!Array.isArray(o.requests)) {
    throw invalidParams('requests must be a list')
  }
  const groupName = validateProjectGroupName(o.groupName)
  let avatar: BotMoveBundle['avatar'] = null
  if (o.avatar !== null && o.avatar !== undefined) {
    avatar = avatarEntry(o.avatar)
  }
  let avatarFiles: BotMoveBundle['avatarFiles']
  if (o.avatarFiles !== undefined) {
    if (!Array.isArray(o.avatarFiles) || o.avatarFiles.length > 32) {
      throw invalidParams('avatarFiles must be a list of at most 32 files')
    }
    avatarFiles = o.avatarFiles.map((item) => avatarEntry(item))
  }
  return {
    toHostId: string(o, 'toHostId', ID_CHARS),
    bot: bot as BotMoveBundle['bot'],
    roleMarkdown: typeof o.roleMarkdown === 'string' ? o.roleMarkdown : '',
    avatar,
    ...(avatarFiles !== undefined ? { avatarFiles } : {}),
    memory: files('memory'),
    workspace: files('workspace'),
    requests: o.requests as BotMoveBundle['requests'],
    // A name that does not hold leaves the Bot ungrouped; it is no reason to refuse the move.
    ...(groupName.ok ? { groupName: groupName.name } : {}),
  }
}
