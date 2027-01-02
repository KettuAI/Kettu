import {
  fields,
  sessionId,
  string,
  ID_CHARS,
  optionalString,
  optionalLanguageTag,
  optionalRequestId,
  optionalFlag,
  none,
  flag,
  boundedText,
  TEXT_CHARS,
  agentId,
  PATH_CHARS,
  optionalBotWorkspacePath,
  botWorkspacePath,
  bytes,
} from '../fields'
import { validateGenUiState, GENUI_KEY_PATTERN, GENUI_LIMITS, type GenUiState } from '@shared/genui'
import { invalidParams } from '../../errors'
import { DECISION_LIMITS } from '@shared/decision'
import { isHostPinScope, type HostParams, type HostPinScope } from '@shared/agent-host'
import {
  AGENT_INBOX_LIMITS,
  validateAgentInboxAnswer,
  validateAgentInboxSender,
} from '@shared/agent-inbox'
import {
  botDraft,
  botChanges,
  botChatStart,
  grantLevel,
  botMoveBundle,
  botPage,
  externalMaxLevel,
  botWebhookInput,
  webhookId,
} from '../bots'
import { botGroupId, botGroupName, botIdList } from '../bot-groups'
import { promptContent, botChannelKeyField } from '../sessions'
import { t } from '../../i18n'
import {
  BOT_CHAT_TITLE_CHARS,
  BOT_AVATAR_MIME_TYPES,
  type BotAvatarMimeType,
  isBotAvatarPalette,
  normalizeBotChannelConfig,
  type BotChannelConfig,
  type BotChannelBindingPatch,
  parseBotChannelProject,
  normalizeBotChannels,
  normalizeBotGrantHolds,
  BOT_CHANNEL_REPLY_CHARS,
  type BotWebhookInput,
  BOT_SPACE_ADD_MAX_BYTES,
} from '@shared/bots'
import { MAX_PROJECT_GROUPS } from '@shared/project-groups'
import { parseRolePatch } from '@shared/bot-channel-roles'
import { isBotDeliveryAction } from '@shared/bot-delivery'
import { BOT_REQUEST_ARCHIVE_BATCH_LIMIT } from '@shared/bot-paging'
import {
  isValidAvatarPackId,
  isValidAvatarPackAvatarId,
  type PackAvatarBundle,
  validatePackAvatarBundle,
} from '@shared/avatar-packs'
import {
  parseBotChannelKey,
  isBotChannelReplyLength,
  isBotChannelReplySend,
} from '@shared/plugin-bot-channels'
import { memoryDecision } from '../memory'
import { externalBotValidators } from '../external-bots'
import { isControlOutcome, isSurfaceAccessDecision } from '@shared/control'
import type { ValidatorsOf } from './types'
import type { Platform } from '@shared/platform'
import { inspection } from '../git'
import { cutText } from '@shared/whole-text'

/** Checks the parameters of the `genui.*`, `decisions.*`, `agentInbox.*`, `bots.*`, `control.*`, `surfaces.*` methods. */
export function botsValidators(
  platform: Platform,
): ValidatorsOf<'genui' | 'decisions' | 'agentInbox' | 'bots' | 'control' | 'surfaces'> {
  return {
    'genui.saveState': (params) => {
      const o = fields(params)
      const checked = validateGenUiState(o.state)
      if (!checked.ok) throw invalidParams(checked.error)
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        state: checked.value,
      }
    },
    'genui.submit': (params) => {
      const o = fields(params)
      const action = string(o, 'action', 64)
      if (!GENUI_KEY_PATTERN.test(action)) {
        throw invalidParams('action must be a valid identifier')
      }
      const checkedState = validateGenUiState(o.state)
      if (!checkedState.ok) throw invalidParams(checkedState.error)
      let payload: Record<string, string | number | boolean | null | string[]> | undefined
      if (o.payload !== undefined) {
        const checkedPayload = validateGenUiState(o.payload)
        if (!checkedPayload.ok) throw invalidParams(checkedPayload.error)
        payload = checkedPayload.value
      }
      const label = optionalString(o, 'label', GENUI_LIMITS.maxLabelChars)
      const summary = optionalString(o, 'summary', GENUI_LIMITS.maxSummaryChars)
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        action,
        state: checkedState.value,
        ...(label !== undefined ? { label } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(payload !== undefined ? { payload } : {}),
      }
    },
    'genui.dismiss': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'genui.promote': (params) => {
      const o = fields(params)
      let state: GenUiState | undefined
      if (o.state !== undefined) {
        const checked = validateGenUiState(o.state)
        if (!checked.ok) throw invalidParams(checked.error)
        state = checked.value
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        ...(state !== undefined ? { state } : {}),
      }
    },
    'decisions.answer': (params) => {
      const o = fields(params)
      if (o.kind !== 'pick' && o.kind !== 'revise' && o.kind !== 'none') {
        throw invalidParams('kind must be pick, revise, or none')
      }
      const optionId = optionalString(o, 'optionId', DECISION_LIMITS.maxOptionIdChars)
      const note = optionalString(o, 'note', DECISION_LIMITS.maxNoteChars)
      if (o.kind === 'pick' && !optionId) {
        throw invalidParams('optionId is required when kind is pick')
      }
      if (o.kind === 'revise' && (!note || note.trim() === '')) {
        throw invalidParams('note is required when kind is revise')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        kind: o.kind,
        ...(optionId !== undefined ? { optionId } : {}),
        ...(note !== undefined ? { note } : {}),
      }
    },
    'decisions.undo': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'agentInbox.list': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      const result: HostParams<'agentInbox.list'> = {}
      if (o.status !== undefined) {
        if (o.status !== 'open' && o.status !== 'done' && o.status !== 'all') {
          throw invalidParams('status must be open, done, or all')
        }
        result.status = o.status
      }
      if (o.limit !== undefined) {
        if (
          typeof o.limit !== 'number' ||
          !Number.isSafeInteger(o.limit) ||
          o.limit < 1 ||
          o.limit > AGENT_INBOX_LIMITS.maxListLimit
        ) {
          throw invalidParams(
            `limit must be an integer between 1 and ${AGENT_INBOX_LIMITS.maxListLimit}`,
          )
        }
        result.limit = o.limit
      }
      if (o.page !== undefined) {
        if (
          typeof o.page !== 'number' ||
          !Number.isSafeInteger(o.page) ||
          o.page < 1 ||
          o.page > AGENT_INBOX_LIMITS.maxListLimit
        ) {
          throw invalidParams(
            `page must be an integer between 1 and ${AGENT_INBOX_LIMITS.maxListLimit}`,
          )
        }
        result.page = o.page
      }
      if (o.cursor !== undefined) {
        if (result.page === undefined) throw invalidParams('cursor needs page')
        result.cursor = string(o, 'cursor', AGENT_INBOX_LIMITS.maxCursorChars)
      }
      if (o.finished !== undefined) {
        if (o.finished !== true) throw invalidParams('finished must be true')
        result.finished = true
      }
      return result
    },
    'agentInbox.answer': (params) => {
      const o = fields(params)
      const id = string(o, 'id', AGENT_INBOX_LIMITS.maxIdChars)
      const checked = validateAgentInboxAnswer(o.answer)
      if (!checked.ok) throw invalidParams(checked.error)
      const label = optionalString(o, 'label', AGENT_INBOX_LIMITS.maxLabelChars)
      return {
        id,
        answer: checked.value,
        ...(label !== undefined ? { label } : {}),
      }
    },
    'agentInbox.markRead': (params) => {
      const o = fields(params)
      const id = string(o, 'id', AGENT_INBOX_LIMITS.maxIdChars)
      const unread = optionalFlag(o, 'unread')
      return unread === undefined ? { id } : { id, unread }
    },
    'agentInbox.markAllRead': (params) => {
      fields(params ?? {})
      return {}
    },
    'agentInbox.later': (params) => {
      const o = fields(params)
      const id = string(o, 'id', AGENT_INBOX_LIMITS.maxIdChars)
      if (o.until !== undefined) {
        if (typeof o.until !== 'number' || !Number.isFinite(o.until) || o.until <= 0) {
          throw invalidParams('until must be a positive timestamp')
        }
        return { id, until: o.until }
      }
      return { id }
    },
    'agentInbox.reopen': (params) => {
      const o = fields(params)
      return { id: string(o, 'id', AGENT_INBOX_LIMITS.maxIdChars) }
    },
    'agentInbox.archive': (params) => {
      const o = fields(params)
      return { id: string(o, 'id', AGENT_INBOX_LIMITS.maxIdChars) }
    },
    'agentInbox.archiveReports': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      const autoGeneratedOnly = optionalFlag(o, 'autoGeneratedOnly')
      return autoGeneratedOnly === undefined ? {} : { autoGeneratedOnly }
    },
    'agentInbox.mute': (params) => {
      const o = fields(params)
      const sender = validateAgentInboxSender(o.sender)
      if (!sender.ok) throw invalidParams(sender.error)
      return { sender: sender.value, muted: flag(o, 'muted') }
    },
    'agentInbox.removeSender': (params) => {
      const o = fields(params)
      const sender = validateAgentInboxSender(o.sender)
      if (!sender.ok) throw invalidParams(sender.error)
      return { sender: sender.value }
    },
    'agentInbox.restoreSender': (params) => {
      const o = fields(params)
      const sender = validateAgentInboxSender(o.sender)
      if (!sender.ok) throw invalidParams(sender.error)
      return { sender: sender.value }
    },
    'bots.list': none,
    'bots.get': (params) => ({ botId: string(fields(params), 'botId', ID_CHARS) }),
    'bots.chats': (params) => {
      const o = fields(params)
      const archived = optionalFlag(o, 'archived')
      const chatId = optionalString(o, 'chatId', ID_CHARS)
      const sessionId = optionalString(o, 'sessionId', ID_CHARS)
      return {
        ...botPage(o),
        ...(archived !== undefined ? { archived } : {}),
        ...(chatId !== undefined ? { chatId } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
      }
    },
    'bots.requests': (params) => {
      const o = fields(params)
      const requestId = optionalString(o, 'requestId', ID_CHARS)
      const sessionId = optionalString(o, 'sessionId', ID_CHARS)
      return {
        ...botPage(o),
        ...(requestId !== undefined ? { requestId } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
      }
    },
    'bots.keptWork': (params) => ({ botId: string(fields(params), 'botId', ID_CHARS) }),
    'bots.webhookCalls': (params) => {
      const o = fields(params)
      return { ...botPage(o), webhookId: webhookId(o) }
    },
    'bots.channelGroups': (params) => {
      const o = fields(params)
      return { ...botPage(o), channelKey: botChannelKeyField(o) }
    },
    'bots.show': (params) => {
      const o = fields(params)
      const opened = optionalFlag(o, 'opened')
      return {
        botId: o.botId === null ? null : string(o, 'botId', ID_CHARS),
        ...(o.chatSessionId === undefined || o.chatSessionId === null
          ? {}
          : { chatSessionId: string(o, 'chatSessionId', ID_CHARS) }),
        ...(opened === undefined ? {} : { opened }),
      }
    },
    'bots.create': (params) => botDraft(params),
    'bots.update': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        changes: botChanges(o.changes),
      }
    },
    'bots.delete': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        ...(o.keepSessions === undefined ? {} : { keepSessions: flag(o, 'keepSessions') }),
      }
    },
    'bots.export': (params) => ({ botId: string(fields(params), 'botId', ID_CHARS) }),
    'bots.setPaused': (params) => {
      const o = fields(params)
      return { botId: string(o, 'botId', ID_CHARS), paused: flag(o, 'paused') }
    },
    'bots.sendMain': (params) => {
      const o = fields(params)
      const text = boundedText(o, 'text', TEXT_CHARS)
      const content = o.content === undefined ? undefined : promptContent(o.content)
      if (content === undefined && text.trim() === '') {
        throw invalidParams(t('validate.promptEmpty'))
      }
      const preparedId = optionalString(o, 'preparedId', ID_CHARS)
      return {
        botId: string(o, 'botId', ID_CHARS),
        text,
        ...(content === undefined ? {} : { content }),
        ...(o.sourceSessionId === undefined
          ? {}
          : { sourceSessionId: string(o, 'sourceSessionId', ID_CHARS) }),
        ...(o.sourceHostId === undefined
          ? {}
          : {
              sourceHostId: o.sourceHostId === null ? null : string(o, 'sourceHostId', ID_CHARS),
            }),
        ...(o.start === undefined ? {} : { start: botChatStart(o.start) }),
        ...(preparedId === undefined ? {} : { preparedId }),
      }
    },
    'bots.resetMain': (params) => ({ botId: string(fields(params), 'botId', ID_CHARS) }),
    ...externalBotValidators,
    'bots.newChat': (params) => ({ botId: string(fields(params), 'botId', ID_CHARS) }),
    'bots.prepareChat': (params) => {
      const o = fields(params)
      const chatId = optionalString(o, 'chatId', ID_CHARS)
      if (o.replace !== undefined && typeof o.replace !== 'boolean') {
        throw invalidParams('replace must be a boolean')
      }
      return {
        botId: string(o, 'botId', ID_CHARS),
        ...(chatId === undefined ? {} : { chatId }),
        ...(o.start === undefined ? {} : { start: botChatStart(o.start) }),
        ...(o.replace === true ? { replace: true } : {}),
      }
    },
    'bots.discardPrepared': (params) => {
      const o = fields(params)
      const preparedId = optionalString(o, 'preparedId', ID_CHARS)
      return {
        botId: string(o, 'botId', ID_CHARS),
        ...(preparedId === undefined ? {} : { preparedId }),
      }
    },
    'bots.listCommands': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        ...(o.agentId === undefined ? {} : botChatStart({ agentId: o.agentId })),
        ...(o.model === undefined
          ? {}
          : { model: o.model === null ? null : string(o, 'model', 200) }),
      }
    },
    'bots.sendChat': (params) => {
      const o = fields(params)
      const text = boundedText(o, 'text', TEXT_CHARS)
      const content = o.content === undefined ? undefined : promptContent(o.content)
      if (content === undefined && text.trim() === '') {
        throw invalidParams(t('validate.promptEmpty'))
      }
      const preparedId = optionalString(o, 'preparedId', ID_CHARS)
      const language = optionalLanguageTag(o)
      return {
        botId: string(o, 'botId', ID_CHARS),
        chatId: string(o, 'chatId', ID_CHARS),
        text,
        ...(language !== undefined ? { language } : {}),
        ...(content === undefined ? {} : { content }),
        ...(o.start === undefined ? {} : { start: botChatStart(o.start) }),
        ...(preparedId === undefined ? {} : { preparedId }),
        ...optionalRequestId(o),
      }
    },
    'bots.archiveChat': (params) => {
      const o = fields(params)
      return { botId: string(o, 'botId', ID_CHARS), chatId: string(o, 'chatId', ID_CHARS) }
    },
    'bots.deleteChat': (params) => {
      const o = fields(params)
      return { botId: string(o, 'botId', ID_CHARS), chatId: string(o, 'chatId', ID_CHARS) }
    },
    'bots.renameChat': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        chatId: string(o, 'chatId', ID_CHARS),
        title: typeof o.title === 'string' ? cutText(o.title.trim(), BOT_CHAT_TITLE_CHARS) : '',
      }
    },
    'bots.setDefaultChat': (params) => {
      const o = fields(params)
      return { botId: string(o, 'botId', ID_CHARS), chatId: string(o, 'chatId', ID_CHARS) }
    },
    'bots.restoreChat': (params) => {
      const o = fields(params)
      return { botId: string(o, 'botId', ID_CHARS), chatId: string(o, 'chatId', ID_CHARS) }
    },
    'bots.setChatLevel': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        chatId: string(o, 'chatId', ID_CHARS),
        level: grantLevel(o.level),
      }
    },
    'bots.dispatch': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        targetHostId: o.targetHostId === null ? null : string(o, 'targetHostId', ID_CHARS),
        projectPath: string(o, 'projectPath', PATH_CHARS),
        title: string(o, 'title', 160),
        prompt: string(o, 'prompt', 40_000),
        ...(o.agentId === undefined ? {} : { agentId: agentId(o) }),
        ...(o.model === undefined
          ? {}
          : { model: o.model === null ? null : string(o, 'model', 200) }),
        ...(o.worktree === undefined ? {} : { worktree: flag(o, 'worktree') }),
        ...(o.sourceSessionId === undefined
          ? {}
          : { sourceSessionId: string(o, 'sourceSessionId', ID_CHARS) }),
        ...(o.sourceHostId === undefined
          ? {}
          : {
              sourceHostId: o.sourceHostId === null ? null : string(o, 'sourceHostId', ID_CHARS),
            }),
      }
    },
    'bots.retryPending': (params) => ({ requestId: string(fields(params), 'requestId', ID_CHARS) }),
    'bots.cancelRequest': (params) => ({
      requestId: string(fields(params), 'requestId', ID_CHARS),
    }),
    'bots.deliveryAction': (params) => {
      const o = fields(params)
      if (!isBotDeliveryAction(o.action)) throw invalidParams('action is not a delivery action.')
      const note = optionalString(o, 'note', TEXT_CHARS)
      return {
        requestId: string(o, 'requestId', ID_CHARS),
        action: o.action,
        ...(o.expected === undefined ? {} : { expected: inspection(o.expected, platform) }),
        ...(note === undefined ? {} : { note }),
      }
    },
    'bots.moveRequest': (params) => {
      const o = fields(params)
      return {
        requestId: string(o, 'requestId', ID_CHARS),
        hostId: o.hostId === null ? null : string(o, 'hostId', ID_CHARS),
      }
    },
    'bots.moveToFront': (params) => ({
      requestId: string(fields(params), 'requestId', ID_CHARS),
    }),
    'bots.moveHome': (params) => {
      const o = fields(params)
      return { botId: string(o, 'botId', ID_CHARS), hostId: string(o, 'hostId', ID_CHARS) }
    },
    'bots.moveIn': (params) => botMoveBundle(params),
    'bots.archiveDone': (params) => ({ botId: string(fields(params), 'botId', ID_CHARS) }),
    'bots.archiveRequests': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.requestIds) || o.requestIds.length > BOT_REQUEST_ARCHIVE_BATCH_LIMIT) {
        throw invalidParams(
          `requestIds must be an array of at most ${BOT_REQUEST_ARCHIVE_BATCH_LIMIT} request IDs`,
        )
      }
      const requestIds: string[] = []
      for (const item of o.requestIds) {
        if (typeof item !== 'string' || item.trim().length === 0 || item.length > ID_CHARS) {
          throw invalidParams('Each requestId must be a non-empty string')
        }
        requestIds.push(item.trim())
      }
      return { requestIds }
    },
    'bots.cleanupRequests': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.requestIds) || o.requestIds.length > 200) {
        throw invalidParams('requestIds must be an array of at most 200 request IDs')
      }
      const requestIds: string[] = []
      for (const item of o.requestIds) {
        if (typeof item !== 'string' || item.trim().length === 0 || item.length > ID_CHARS) {
          throw invalidParams('Each requestId must be a non-empty string')
        }
        requestIds.push(item.trim())
      }
      return { requestIds }
    },
    'bots.unarchiveRequests': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.requestIds) || o.requestIds.length > BOT_REQUEST_ARCHIVE_BATCH_LIMIT) {
        throw invalidParams(
          `requestIds must be an array of at most ${BOT_REQUEST_ARCHIVE_BATCH_LIMIT} request IDs`,
        )
      }
      const requestIds: string[] = []
      for (const item of o.requestIds) {
        if (typeof item !== 'string' || item.trim().length === 0 || item.length > ID_CHARS) {
          throw invalidParams('Each requestId must be a non-empty string')
        }
        requestIds.push(item.trim())
      }
      return { requestIds }
    },
    'bots.deleteRequests': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.requestIds) || o.requestIds.length > 200) {
        throw invalidParams('requestIds must be an array of at most 200 request IDs')
      }
      const requestIds: string[] = []
      for (const item of o.requestIds) {
        if (typeof item !== 'string' || item.trim().length === 0 || item.length > ID_CHARS) {
          throw invalidParams('Each requestId must be a non-empty string')
        }
        requestIds.push(item.trim())
      }
      return { requestIds }
    },
    'bots.answerChange': (params) => {
      const o = fields(params)
      if (o.decision !== 'confirm' && o.decision !== 'decline') {
        throw invalidParams('decision must be confirm or decline')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
        ...(o.keepSessions === undefined ? {} : { keepSessions: flag(o, 'keepSessions') }),
        ...(o.createdBotId === undefined
          ? {}
          : { createdBotId: string(o, 'createdBotId', ID_CHARS) }),
      }
    },
    'bots.groups': none,
    'bots.createGroup': (params) => {
      const o = fields(params)
      const name = botGroupName(o.name)
      return { name, ...(o.botIds === undefined ? {} : { botIds: botIdList(o.botIds, 1000) }) }
    },
    'bots.renameGroup': (params) => {
      const o = fields(params)
      return { id: botGroupId(o.id), name: botGroupName(o.name) }
    },
    'bots.deleteGroup': (params) => ({ id: botGroupId(fields(params).id) }),
    'bots.reorderGroups': (params) => {
      const { ids } = fields(params)
      if (!Array.isArray(ids) || ids.length > MAX_PROJECT_GROUPS) {
        throw invalidParams(`ids must be an array of at most ${MAX_PROJECT_GROUPS} group ids`)
      }
      return { ids: ids.map(botGroupId) }
    },
    'bots.setGroup': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        groupId: o.groupId === null ? null : botGroupId(o.groupId),
      }
    },
    'bots.pin': (params) => {
      const o = fields(params)
      let scope: HostPinScope | undefined
      if (o.scope !== undefined) {
        if (!isHostPinScope(o.scope)) {
          throw invalidParams('scope must be global or sidebar')
        }
        scope = o.scope
      }
      return {
        botId: string(o, 'botId', ID_CHARS),
        pinned: flag(o, 'pinned'),
        ...(scope !== undefined ? { scope } : {}),
      }
    },
    'bots.pinGroup': (params) => {
      const o = fields(params)
      return { id: botGroupId(o.id), pinned: flag(o, 'pinned') }
    },
    'bots.dismissIdle': (params) => {
      const o = fields(params)
      return { botIds: botIdList(o.botIds, 200) }
    },
    'bots.uploadAvatar': (params) => {
      const o = fields(params)
      const mime = o.mimeType
      if (
        typeof mime !== 'string' ||
        !(BOT_AVATAR_MIME_TYPES as readonly string[]).includes(mime)
      ) {
        throw invalidParams('mimeType must be image/webp, image/png or image/jpeg')
      }
      const dataBase64 = string(o, 'dataBase64', 120_000)
      let crop: { x: number; y: number; scale: number } | undefined
      if (o.crop !== undefined) {
        const c = fields(o.crop)
        if (
          typeof c.x !== 'number' ||
          typeof c.y !== 'number' ||
          typeof c.scale !== 'number' ||
          !Number.isFinite(c.x) ||
          !Number.isFinite(c.y) ||
          !Number.isFinite(c.scale)
        ) {
          throw invalidParams('crop must have numeric x, y and scale')
        }
        crop = { x: c.x, y: c.y, scale: c.scale }
      }
      return {
        botId: string(o, 'botId', ID_CHARS),
        mimeType: mime as BotAvatarMimeType,
        dataBase64,
        ...(crop ? { crop } : {}),
      }
    },
    'bots.applyPackAvatar': (params) => {
      const o = fields(params)
      const packId = string(o, 'packId', 64)
      if (!isValidAvatarPackId(packId)) {
        throw invalidParams('Invalid avatar pack id')
      }
      const avatarId = string(o, 'avatarId', 64)
      if (!isValidAvatarPackAvatarId(avatarId)) {
        throw invalidParams('Invalid avatar id')
      }
      const palette = optionalString(o, 'palette', 32)
      if (palette !== undefined && !isBotAvatarPalette(palette)) {
        throw invalidParams('Invalid Bot avatar palette')
      }
      let bundle: PackAvatarBundle | undefined
      if (o.bundle !== undefined) {
        const checked = validatePackAvatarBundle(o.bundle)
        if (!checked.ok) throw invalidParams(checked.message)
        bundle = checked.bundle
      }
      return {
        botId: string(o, 'botId', ID_CHARS),
        packId,
        avatarId,
        ...(palette !== undefined ? { palette } : {}),
        ...(bundle !== undefined ? { bundle } : {}),
      }
    },
    'bots.readAvatar': (params) => {
      const o = fields(params)
      const file = optionalString(o, 'file', 120)
      return {
        botId: string(o, 'botId', ID_CHARS),
        ...(file !== undefined ? { file } : {}),
      }
    },
    'bots.listTargets': (params) => {
      if (params === undefined || params === null) return undefined
      const o = fields(params)
      const botId = optionalString(o, 'botId', ID_CHARS)
      const force = optionalFlag(o, 'force')
      if (botId === undefined && force === undefined) return undefined
      return {
        ...(botId !== undefined ? { botId } : {}),
        ...(force !== undefined ? { force } : {}),
      }
    },
    'bots.checkFolder': (params) => {
      const o = fields(params)
      const rawPath = string(o, 'path', PATH_CHARS)
      if (!rawPath.trim() || rawPath.includes('\0')) {
        throw invalidParams('path must be a non-empty folder path')
      }
      return {
        hostId: o.hostId === null ? null : string(o, 'hostId', ID_CHARS),
        path: rawPath,
      }
    },
    'bots.handoff': (params) => {
      const o = fields(params)
      const text = boundedText(o, 'text', TEXT_CHARS)
      const content = o.content === undefined ? undefined : promptContent(o.content)
      if (content === undefined && text.trim() === '') {
        throw invalidParams(t('validate.promptEmpty'))
      }
      return {
        botId: string(o, 'botId', ID_CHARS),
        sessionId: sessionId(o),
        text,
        ...(content === undefined ? {} : { content }),
        ...(o.contextSummary === undefined
          ? {}
          : { contextSummary: boundedText(o, 'contextSummary', 8_000) }),
        ...optionalRequestId(o),
      }
    },
    'bots.agentHandoff': (params) => {
      const o = fields(params)
      const text = boundedText(o, 'text', TEXT_CHARS)
      if (text.trim() === '') throw invalidParams(t('validate.promptEmpty'))
      const origin = o.origin
      if (origin !== 'owner' && origin !== 'routine' && origin !== 'outside') {
        throw invalidParams('origin must be owner, routine, or outside')
      }
      if (!Array.isArray(o.chain) || o.chain.length > 50) {
        throw invalidParams('chain must be an array of Bot ids')
      }
      const chain: string[] = []
      for (const item of o.chain) {
        if (typeof item !== 'string' || item.length === 0 || item.length > ID_CHARS) {
          throw invalidParams('chain entries must be non-empty Bot ids')
        }
        chain.push(item)
      }
      const fromBotId = o.fromBotId === null ? null : string(o, 'fromBotId', ID_CHARS)
      const sourceHostName = optionalString(o, 'sourceHostName', 200)
      const contextSummary =
        o.contextSummary === undefined ? undefined : boundedText(o, 'contextSummary', 8_000)
      const title = optionalString(o, 'title', 160)
      const mode = optionalString(o, 'mode', 64)
      const fromBotName = optionalString(o, 'fromBotName', 200)
      const fromBotHandle = optionalString(o, 'fromBotHandle', 64)
      const senderLabel = optionalString(o, 'senderLabel', 200)
      const allowedByOwner = optionalFlag(o, 'allowedByOwner')
      return {
        botId: string(o, 'botId', ID_CHARS),
        sourceSessionId: string(o, 'sourceSessionId', ID_CHARS),
        sourceHostId: string(o, 'sourceHostId', ID_CHARS),
        ...(sourceHostName !== undefined ? { sourceHostName } : {}),
        text,
        ...(contextSummary !== undefined ? { contextSummary } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(mode !== undefined ? { mode } : {}),
        callerLevel: grantLevel(o.callerLevel),
        origin,
        chain,
        fromBotId,
        ...(fromBotName !== undefined ? { fromBotName } : {}),
        ...(fromBotHandle !== undefined ? { fromBotHandle } : {}),
        ...(senderLabel !== undefined ? { senderLabel } : {}),
        ...(allowedByOwner === true ? { allowedByOwner: true as const } : {}),
        ...optionalRequestId(o),
      }
    },
    'bots.agentHandoffResult': (params) => {
      const o = fields(params)
      return { handoffId: string(o, 'handoffId', ID_CHARS) }
    },
    'bots.agentHandoffFollowUp': (params) => {
      const o = fields(params)
      const text = boundedText(o, 'text', TEXT_CHARS)
      if (text.trim() === '') throw invalidParams(t('validate.promptEmpty'))
      const now = optionalFlag(o, 'now')
      return {
        handoffId: string(o, 'handoffId', ID_CHARS),
        sourceSessionId: string(o, 'sourceSessionId', ID_CHARS),
        text,
        ...(now !== undefined ? { now } : {}),
      }
    },
    'bots.detachSession': (params) => ({ sessionId: sessionId(fields(params)) }),
    'bots.copyAsMySession': (params) => ({ sessionId: sessionId(fields(params)) }),
    'bots.channelsList': none,
    'bots.channelConfigure': (params) => {
      const o = fields(params)
      const channelKey = string(o, 'channelKey', 160)
      if (!parseBotChannelKey(channelKey)) {
        throw invalidParams('channelKey must be a plugin Bot channel key')
      }
      const rawConfig = fields(o.config)
      const normalized = normalizeBotChannelConfig(rawConfig)
      const config: Partial<BotChannelConfig> = {}
      if ('enabled' in rawConfig) config.enabled = normalized.enabled
      if ('defaultBotId' in rawConfig) config.defaultBotId = normalized.defaultBotId
      if ('ownerIds' in rawConfig) config.ownerIds = normalized.ownerIds
      if ('allowGroupMention' in rawConfig) config.allowGroupMention = normalized.allowGroupMention
      if ('allowedChatIds' in rawConfig) config.allowedChatIds = normalized.allowedChatIds
      return { channelKey, config }
    },
    'bots.channelBind': (params) => {
      const o = fields(params)
      const botId = string(o, 'botId', ID_CHARS)
      const channelKey = string(o, 'channelKey', 160)
      if (!parseBotChannelKey(channelKey)) {
        throw invalidParams('channelKey must be a plugin Bot channel key')
      }
      const raw = fields(o.binding)
      const binding: BotChannelBindingPatch = {}
      if ('enabled' in raw) binding.enabled = raw.enabled === true
      if ('replyMode' in raw) {
        // Clients from before group replies could wait sent `summary` or `full`: sent at that length.
        if (isBotChannelReplyLength(raw.replyMode)) {
          binding.replyMode = 'auto'
          binding.replyLength = raw.replyMode
        } else if (isBotChannelReplySend(raw.replyMode)) {
          binding.replyMode = raw.replyMode
        } else {
          throw invalidParams('replyMode must be review_first, auto or kettu_only')
        }
      }
      if ('replyLength' in raw) {
        if (!isBotChannelReplyLength(raw.replyLength)) {
          throw invalidParams('replyLength must be summary or full')
        }
        binding.replyLength = raw.replyLength
      }
      if ('start' in raw) {
        if (raw.start === null) binding.start = null
        else {
          const start = botChatStart(raw.start)
          if (!start.agentId) throw invalidParams('start must name an agent')
          binding.start = start
        }
      }
      if ('project' in raw) {
        if (raw.project === null) binding.project = null
        else {
          const project = parseBotChannelProject(raw.project)
          if (!project) throw invalidParams('project must name a host and a path')
          binding.project = project
        }
      }
      if ('scope' in raw) {
        const normalized = normalizeBotChannels({
          [channelKey]: { enabled: true, scope: raw.scope },
        })
        binding.scope = normalized[channelKey]?.scope ?? []
      }
      if (raw.maxLevel !== undefined) binding.maxLevel = externalMaxLevel(raw.maxLevel)
      const roles = parseRolePatch(raw)
      if (!roles) throw invalidParams('access must be ignore, ask or act by role')
      return { botId, channelKey, binding: { ...binding, ...roles } }
    },
    'bots.grantConfirm': (params) => {
      const o = fields(params)
      const [grant] = normalizeBotGrantHolds([o.grant])
      if (!grant) throw invalidParams('grant must name an SSH server, a channel or a webhook')
      return { botId: string(o, 'botId', ID_CHARS), grant }
    },
    'bots.channelTest': (params) => {
      const o = fields(params)
      const botId = optionalString(o, 'botId', ID_CHARS)
      return { channelKey: botChannelKeyField(o), ...(botId ? { botId } : {}) }
    },
    'bots.channelPairStart': (params) => {
      const o = fields(params)
      const botId = optionalString(o, 'botId', ID_CHARS)
      return { channelKey: botChannelKeyField(o), ...(botId ? { botId } : {}) }
    },
    'bots.channelConnect': (params) => {
      const o = fields(params)
      const raw = fields(o.credentials)
      const entries = Object.entries(raw)
      if (entries.length > 16) throw invalidParams('Too many credentials')
      const credentials: Record<string, string> = {}
      for (const [key, value] of entries) {
        if (!/^[a-z][a-zA-Z0-9_]{0,63}$/.test(key) || typeof value !== 'string') {
          throw invalidParams('credentials must be texts by field key')
        }
        if (value.length > 4096) throw invalidParams(`${key} is too long`)
        credentials[key] = value
      }
      return {
        botId: string(o, 'botId', ID_CHARS),
        channelKey: botChannelKeyField(o),
        credentials,
      }
    },
    'bots.channelDisconnect': (params) => {
      const o = fields(params)
      return { botId: string(o, 'botId', ID_CHARS), channelKey: botChannelKeyField(o) }
    },
    'bots.channelOwnerUnbind': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        channelKey: botChannelKeyField(o),
        ownerId: string(o, 'ownerId', 200),
      }
    },
    'bots.channelGroupAnswer': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        channelKey: botChannelKeyField(o),
        chatId: string(o, 'chatId', 200),
        join: flag(o, 'join'),
      }
    },
    'bots.channelGroupRemove': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        channelKey: botChannelKeyField(o),
        chatId: string(o, 'chatId', 200),
      }
    },
    'bots.channelReplyAnswer': (params) => {
      const o = fields(params)
      if (o.action !== 'send' && o.action !== 'keep') {
        throw invalidParams('action must be send or keep')
      }
      return {
        botId: string(o, 'botId', ID_CHARS),
        replyId: string(o, 'replyId', ID_CHARS),
        action: o.action,
        ...(o.text === undefined ? {} : { text: string(o, 'text', BOT_CHANNEL_REPLY_CHARS) }),
      }
    },
    'bots.webhookCreate': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        webhook: botWebhookInput(o.webhook, false) as BotWebhookInput,
      }
    },
    'bots.webhookUpdate': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        webhookId: webhookId(o),
        changes: botWebhookInput(o.changes, true),
      }
    },
    'bots.webhookRotate': (params) => {
      const o = fields(params)
      return { botId: string(o, 'botId', ID_CHARS), webhookId: webhookId(o) }
    },
    'bots.webhookRemove': (params) => {
      const o = fields(params)
      return { botId: string(o, 'botId', ID_CHARS), webhookId: webhookId(o) }
    },
    'bots.workspaceList': (params) => {
      const o = fields(params)
      const rel = optionalBotWorkspacePath(o, 'path', platform)
      return {
        botId: string(o, 'botId', ID_CHARS),
        ...(rel === undefined ? {} : { path: rel }),
      }
    },
    'bots.workspaceRead': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        path: botWorkspacePath(o, 'path', platform),
      }
    },
    'bots.workspaceClean': (params) => {
      const o = fields(params)
      const rel = optionalBotWorkspacePath(o, 'path', platform)
      return {
        botId: string(o, 'botId', ID_CHARS),
        ...(rel === undefined ? {} : { path: rel }),
      }
    },
    'bots.workspaceReveal': (params) => {
      const o = fields(params)
      const rel = optionalBotWorkspacePath(o, 'path', platform)
      return {
        botId: string(o, 'botId', ID_CHARS),
        ...(rel === undefined ? {} : { path: rel }),
      }
    },
    'bots.spaceList': (params) => ({ botId: string(fields(params), 'botId', ID_CHARS) }),
    'bots.spaceAdd': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        name: string(o, 'name', TEXT_CHARS),
        bytes: bytes(o, 'bytes', BOT_SPACE_ADD_MAX_BYTES),
      }
    },
    'bots.memoryProposals': (params) => ({ botId: string(fields(params), 'botId', ID_CHARS) }),
    'bots.answerMemoryProposal': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: memoryDecision(o),
      }
    },
    'control.answerAsk': (params) => {
      const o = fields(params)
      if (!isControlOutcome(o.outcome)) throw invalidParams('outcome must be done or skipped')
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        outcome: o.outcome,
      }
    },
    'surfaces.answerAccess': (params) => {
      const o = fields(params)
      if (!isSurfaceAccessDecision(o.decision))
        throw invalidParams('decision must be allow or deny')
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
  }
}
