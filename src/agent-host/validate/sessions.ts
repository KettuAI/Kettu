// Checks what the session calls take: imports, option values, answers and prompts.

import {
  MAX_IMPORT_REPLICA_TEXT_CHARS,
  MAX_IMPORT_REPLICA_TURNS,
  type ImportReplicaPayload,
  type ImportReplicaTurn,
} from '@shared/session-import'
import type { HostParams, SideChatImageInput } from '@shared/agent-host'
import { isBrowserNote } from '@shared/browser'
import { parseBotChannelKey } from '@shared/plugin-bot-channels'
import { isTerminalTarget, type McpTerminalTarget } from '@shared/mcp-terminal'
import { STEP_ALLOWED_PATH_CHARS, normalizeStepAllowedPath } from '@shared/workflow'
import {
  ATTACHMENT_LIMIT,
  browserRegionCaption,
  IMAGE_BYTES,
  MODEL_IMAGE_TYPES,
  PROMPT_BYTES,
  SIDE_IMAGE_LIMIT,
  THUMB_CHARS,
  sentBytes,
} from '@shared/attachments'
import type { ContentRef, FormValues, QuestionAnswer, UserContent } from '@shared/thread'
import { FORM_FIELDS, FORM_KEY_CHARS } from '../elicitation'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { PLUGIN_ID } from '@shared/plugins'
import { PLUGIN_REF_ID, PLUGIN_REF_LIMITS } from '@shared/plugin-refs'
import {
  TEXT_CHARS,
  ID_CHARS,
  type Fields,
  string,
  fields,
  position,
  isRecord,
  sessionId,
  PATH_CHARS,
  optionalString,
} from './fields'
import { asker } from './marketplace'

export function validateImportReplica(value: unknown): ImportReplicaPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw invalidParams('replica must be an object')
  }
  const o = value as Record<string, unknown>
  if (!Array.isArray(o.turns) || o.turns.length > MAX_IMPORT_REPLICA_TURNS) {
    throw invalidParams(
      `replica.turns must be an array of at most ${MAX_IMPORT_REPLICA_TURNS} items`,
    )
  }
  const turns: ImportReplicaTurn[] = o.turns.map((raw, index) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw invalidParams(`replica.turns[${index}] must be an object`)
    }
    const item = raw as Record<string, unknown>
    if (item.role !== 'user' && item.role !== 'assistant') {
      throw invalidParams(`replica.turns[${index}].role must be user or assistant`)
    }
    if (
      typeof item.text !== 'string' ||
      item.text.includes('\0') ||
      item.text.length > MAX_IMPORT_REPLICA_TEXT_CHARS
    ) {
      throw invalidParams(
        `replica.turns[${index}].text must be a string of at most ${MAX_IMPORT_REPLICA_TEXT_CHARS} characters`,
      )
    }
    let at: number | undefined
    if (item.at !== undefined) {
      if (typeof item.at !== 'number' || !Number.isFinite(item.at) || item.at < 0) {
        throw invalidParams(`replica.turns[${index}].at must be a non-negative number`)
      }
      at = Math.trunc(item.at)
    }
    return {
      role: item.role,
      text: item.text,
      ...(at !== undefined ? { at } : {}),
    }
  })
  let title: string | null | undefined
  if (o.title !== undefined) {
    if (o.title === null) title = null
    else if (
      typeof o.title === 'string' &&
      !o.title.includes('\0') &&
      o.title.length <= TEXT_CHARS
    ) {
      title = o.title
    } else {
      throw invalidParams(
        `replica.title must be null or a string of at most ${TEXT_CHARS} characters`,
      )
    }
  }
  let model: string | null | undefined
  if (o.model !== undefined) {
    if (o.model === null) model = null
    else if (typeof o.model === 'string' && !o.model.includes('\0') && o.model.length <= ID_CHARS) {
      model = o.model
    } else {
      throw invalidParams(
        `replica.model must be null or a string of at most ${ID_CHARS} characters`,
      )
    }
  }
  let createdAt: number | undefined
  if (o.createdAt !== undefined) {
    if (typeof o.createdAt !== 'number' || !Number.isFinite(o.createdAt) || o.createdAt < 0) {
      throw invalidParams('replica.createdAt must be a non-negative number')
    }
    createdAt = Math.trunc(o.createdAt)
  }
  let updatedAt: number | undefined
  if (o.updatedAt !== undefined) {
    if (typeof o.updatedAt !== 'number' || !Number.isFinite(o.updatedAt) || o.updatedAt < 0) {
      throw invalidParams('replica.updatedAt must be a non-negative number')
    }
    updatedAt = Math.trunc(o.updatedAt)
  }
  return {
    turns,
    ...(title !== undefined ? { title } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  }
}

// A terminal tab's name as a message carries it: its process title or the name the user gave.
const TERMINAL_NAME_CHARS = 256

const SIDE_IMAGE_NAME_CHARS = 256

const SIDE_IMAGE_MAX_BASE64 = sentBytes(IMAGE_BYTES)

const PROMPT_ITEMS = 1_000

export function botChannelKeyField(o: Fields): string {
  const channelKey = string(o, 'channelKey', 160)
  if (!parseBotChannelKey(channelKey)) {
    throw invalidParams('channelKey must be a plugin Bot channel key')
  }
  return channelKey
}

/** Optional usage drill-down filter: allows '' (unknown model / no project), rejects NUL. */
export function optionalUsageFilterValue(o: Fields, key: string, max: number): string | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw invalidParams(`${key} must be a string`)
  if (value.length > max) throw invalidParams(t('validate.tooLong', { key, max }))
  if (value.includes('\0')) throw invalidParams(`${key} must not contain a NUL character`)
  return value
}

export function terminalTarget(o: Fields): McpTerminalTarget {
  const value = string(o, 'target', ID_CHARS)
  if (!isTerminalTarget(value)) throw invalidParams('target is not an agent or an app')
  return value
}

const CONFIG_VALUES = 64

/** Config values by option id, as `sessions.setConfigOption` takes them one at a time. */
export function configValues(value: unknown): Record<string, string | boolean> {
  const o = fields(value)
  const entries = Object.entries(o)
  if (entries.length > CONFIG_VALUES)
    throw invalidParams(`options holds more than ${CONFIG_VALUES}`)
  const values: Record<string, string | boolean> = {}
  for (const [id, v] of entries) {
    if (id.length === 0 || id.length > ID_CHARS) throw invalidParams('An option id is too long')
    if (
      typeof v === 'boolean' ||
      (typeof v === 'string' && v.length > 0 && v.length <= TEXT_CHARS)
    ) {
      values[id] = v
    } else {
      throw invalidParams(`options.${id} must be 1 to ${TEXT_CHARS} characters or a boolean`)
    }
  }
  return values
}

// An ask holds a few questions; Codex's schema sets no bound, so this is generous.
const ASK_QUESTIONS = 20

const ASK_CHOICES = 100

const ANSWER_CHARS = 10_000

/** The answers to an ask's questions; their fit to the questions is checked where those are known. */
function questionAnswers(value: unknown): QuestionAnswer[] {
  if (!Array.isArray(value) || value.length > ASK_QUESTIONS) {
    throw invalidParams(`answers must be an array of at most ${ASK_QUESTIONS} answers`)
  }
  return value.map((item: unknown, index) => {
    const at = `answers[${index}]`
    const o = fields(item)
    const { choices, text } = o
    if (!Array.isArray(choices) || choices.length > ASK_CHOICES) {
      throw invalidParams(`${at}.choices must be an array of at most ${ASK_CHOICES} choices`)
    }
    if (text !== undefined && (typeof text !== 'string' || text.length > ANSWER_CHARS)) {
      throw invalidParams(`${at}.text must be a string of at most ${ANSWER_CHARS} characters`)
    }
    return {
      question: position(o, 'question'),
      choices: choices.map((choice: unknown) => position({ choice }, 'choice')),
      ...(text === undefined ? {} : { text }),
    }
  })
}

const NOTE_CHARS = 4_000

const FORM_TEXT_CHARS = 10_000

const FORM_LIST_ITEMS = 100

const FORM_LIST_ITEM_CHARS = 1_000

/** A note sent with an option, such as what to change in a plan; empty means none. */
function noteText(value: unknown): string {
  if (typeof value !== 'string' || value.length > NOTE_CHARS) {
    throw invalidParams(`note must be a string of at most ${NOTE_CHARS} characters`)
  }
  return value
}

/** A form's values by field key; their fit to the form is checked where the form is known. */
function formValues(value: unknown): FormValues {
  if (!isRecord(value)) throw invalidParams('values must be an object')
  const entries = Object.entries(value)
  if (entries.length > FORM_FIELDS) {
    throw invalidParams(`values holds more than ${FORM_FIELDS} fields`)
  }
  return Object.fromEntries(
    entries.map(([key, v]): [string, FormValues[string]] => {
      if (key.length === 0 || key.length > FORM_KEY_CHARS) {
        throw invalidParams(`A field key must be 1 to ${FORM_KEY_CHARS} characters`)
      }
      const at = `values.${key}`
      if (typeof v === 'string') {
        if (v.length > FORM_TEXT_CHARS) {
          throw invalidParams(`${at} is longer than ${FORM_TEXT_CHARS} characters`)
        }
        return [key, v]
      }
      if (typeof v === 'boolean') return [key, v]
      if (typeof v === 'number') {
        if (!Number.isFinite(v)) throw invalidParams(`${at} must be a finite number`)
        return [key, v]
      }
      if (
        Array.isArray(v) &&
        v.length <= FORM_LIST_ITEMS &&
        v.every((item) => typeof item === 'string' && item.length <= FORM_LIST_ITEM_CHARS)
      ) {
        return [key, [...(v as string[])]]
      }
      throw invalidParams(
        `${at} must be text, a number, true or false, or a list of at most ${FORM_LIST_ITEMS} texts of at most ${FORM_LIST_ITEM_CHARS} characters`,
      )
    }),
  )
}

export function stepAllowedPaths(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) {
    throw invalidParams('allowedPaths must be a list of relative file or directory paths')
  }
  if (value.length > max) {
    throw invalidParams(`allowedPaths may have at most ${max} entries`)
  }
  const normalized: string[] = []
  value.forEach((item, index) => {
    const clean = normalizeStepAllowedPath(item)
    if (clean === null) {
      throw invalidParams(
        `allowedPaths[${index}] must be a relative path without .. or absolute roots, up to ${STEP_ALLOWED_PATH_CHARS} characters`,
      )
    }
    if (!normalized.includes(clean)) normalized.push(clean)
  })
  return normalized
}

export function permissionResponseParams(params: unknown): HostParams<'permissions.respond'> {
  const o = fields(params)
  const base = { sessionId: sessionId(o), requestId: string(o, 'requestId', ID_CHARS) }
  const given = [o.optionId, o.answers, o.values].filter((value) => value !== undefined)
  if (given.length !== 1) throw invalidParams('Give one of optionId, answers and values')
  if (o.note !== undefined && o.optionId === undefined) {
    throw invalidParams('note goes only with optionId')
  }
  if (o.optionId !== undefined) {
    return {
      ...base,
      optionId: string(o, 'optionId', ID_CHARS),
      ...(o.note === undefined ? {} : { note: noteText(o.note) }),
    }
  }
  return o.answers !== undefined
    ? { ...base, answers: questionAnswers(o.answers) }
    : { ...base, values: formValues(o.values) }
}

const IMAGE_MIME = /^image\/[a-z0-9][a-z0-9.+-]*$/i

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

function contentRef(value: unknown, at: string): { ref: ContentRef; bytes: number } {
  const o = fields(value)
  switch (o.kind) {
    case 'image': {
      const mimeType = string(o, 'mimeType', ID_CHARS)
      if (!IMAGE_MIME.test(mimeType)) throw invalidParams(`${at}: ${mimeType} is not an image type`)
      const data = o.data
      if (typeof data !== 'string' || data.length === 0 || !BASE64.test(data)) {
        throw invalidParams(`${at}: image data must be base64`)
      }
      return { ref: { kind: 'image', mimeType, data }, bytes: data.length }
    }
    case 'link': {
      const uri = string(o, 'uri', PATH_CHARS)
      const name = string(o, 'name', TEXT_CHARS)
      return { ref: { kind: 'link', uri, name }, bytes: uri.length + name.length }
    }
    case 'terminal': {
      const terminalId = string(o, 'terminalId', ID_CHARS)
      const name = string(o, 'name', TERMINAL_NAME_CHARS)
      return { ref: { kind: 'terminal', terminalId, name }, bytes: terminalId.length + name.length }
    }
    case 'page': {
      const tabId = string(o, 'tabId', ID_CHARS)
      const name = string(o, 'name', TEXT_CHARS)
      return { ref: { kind: 'page', tabId, name }, bytes: tabId.length + name.length }
    }
    case 'device': {
      const deviceId = string(o, 'deviceId', ID_CHARS)
      const name = string(o, 'name', TERMINAL_NAME_CHARS)
      return { ref: { kind: 'device', deviceId, name }, bytes: deviceId.length + name.length }
    }
    case 'plugin': {
      const pluginId = string(o, 'pluginId', ID_CHARS)
      const source = string(o, 'source', ID_CHARS)
      if (!PLUGIN_ID.test(pluginId) || !PLUGIN_REF_ID.test(source)) {
        throw invalidParams(`${at}: pluginId and source must name a mention source`)
      }
      const item = string(o, 'item', PLUGIN_REF_LIMITS.itemId)
      const word = string(o, 'word', PLUGIN_REF_LIMITS.itemWord)
      if (/\s/.test(word)) throw invalidParams(`${at}: word must not hold white space`)
      const name = string(o, 'name', PLUGIN_REF_LIMITS.itemTitle)
      return {
        ref: { kind: 'plugin', pluginId, source, item, word, name, ...asker(o) },
        bytes: item.length + word.length + name.length,
      }
    }
    case 'attachment': {
      // The user supplies a note, not the file metadata: the latter still comes from the host.
      const input = fields(o.attachment)
      const attachment = attachmentStub(string(input, 'id', ID_CHARS))
      if (input.browserNote !== undefined) {
        if (!isBrowserNote(input.browserNote)) throw invalidParams(`${at}: invalid browser note`)
        attachment.browserNote = input.browserNote
      }
      if (input.browserCapture !== undefined) {
        if (input.browserCapture !== true) throw invalidParams(`${at}: invalid browser capture`)
        attachment.browserCapture = true
      }
      return {
        ref: { kind: 'attachment', attachment },
        bytes: attachment.browserNote
          ? Buffer.byteLength(browserRegionCaption(attachment.browserNote), 'utf8')
          : 0,
      }
    }
    default:
      throw invalidParams(
        `${at}: a prompt can carry images, links, terminals, tabs, devices, plugin items and attachments only`,
      )
  }
}

/** An attachment ref holding only its id, until the host fills it in from its record. */
export function attachmentStub(
  id: string,
): Extract<ContentRef, { kind: 'attachment' }>['attachment'] {
  return {
    id,
    type: 'image',
    name: '',
    uri: null,
    mimeType: null,
    size: null,
    sent: null,
    thumb: null,
    blob: null,
  }
}

export const HASH = /^[0-9a-f]{64}$/

const THUMB = /^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/

/** Validates optional image attachments on `sessions.sideAsk`. */
export function sideImages(value: unknown): { images?: SideChatImageInput[]; bytes: number } {
  if (value === undefined) return { bytes: 0 }
  if (!Array.isArray(value)) throw invalidParams('images must be an array')
  if (value.length > SIDE_IMAGE_LIMIT) {
    throw invalidParams(`images can hold at most ${SIDE_IMAGE_LIMIT} items`)
  }
  if (value.length === 0) return { bytes: 0 }
  const out: SideChatImageInput[] = []
  let totalBytes = 0
  value.forEach((item: unknown, index) => {
    const at = `images[${index}]`
    const img = fields(item)
    const mimeType = string(img, 'mimeType', ID_CHARS).toLowerCase()
    if (!MODEL_IMAGE_TYPES.includes(mimeType)) {
      throw invalidParams(`${at}: unsupported image type ${mimeType}`)
    }
    const name = optionalString(img, 'name', SIDE_IMAGE_NAME_CHARS)
    const thumb = img.thumb === undefined ? undefined : thumbnail(img)
    const hasData = img.data !== undefined
    const hasBlob = img.blob !== undefined
    if (hasData === hasBlob) {
      throw invalidParams(`${at}: image must include either data or blob`)
    }
    if (hasData) {
      const data = img.data
      if (typeof data !== 'string' || data.length === 0 || !BASE64.test(data)) {
        throw invalidParams(`${at}: image data must be base64`)
      }
      const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
      const decodedBytes = Math.floor((data.length * 3) / 4) - padding
      if (data.length > SIDE_IMAGE_MAX_BASE64 || decodedBytes <= 0 || decodedBytes > IMAGE_BYTES) {
        throw invalidParams(`${at}: image is larger than ${IMAGE_BYTES} bytes`)
      }
      totalBytes += data.length
      out.push({
        mimeType,
        data,
        ...(name !== undefined ? { name } : {}),
        ...(thumb !== undefined ? { thumb } : {}),
      })
    } else {
      const blob = string(img, 'blob', 64)
      if (!HASH.test(blob)) {
        throw invalidParams(`${at}: blob must be a sha256 hex digest`)
      }
      out.push({
        blob,
        mimeType,
        ...(name !== undefined ? { name } : {}),
        ...(thumb !== undefined ? { thumb } : {}),
      })
    }
  })
  return { images: out, bytes: totalBytes }
}

/** A thumbnail the renderer made: an image data URL, or null. */
export function thumbnail(o: Fields): string | null {
  if (o.thumb === null) return null
  const thumb = string(o, 'thumb', THUMB_CHARS)
  if (!THUMB.test(thumb)) throw invalidParams('thumb must be an image data URL')
  return thumb
}

/** Prompt content: texts, images and links, at most 10 MB in all, and not empty. */
export function promptContent(value: unknown): UserContent[] {
  if (!Array.isArray(value)) throw invalidParams('content must be an array')
  if (value.length > PROMPT_ITEMS)
    throw invalidParams(t('validate.promptItems', { max: PROMPT_ITEMS }))
  const out: UserContent[] = []
  let bytes = 0
  let attachments = 0
  let mentions = 0
  let substance = false
  value.forEach((item: unknown, index) => {
    const at = `content[${index}]`
    const o = fields(item)
    if (o.type === 'text') {
      if (typeof o.text !== 'string') throw invalidParams(`${at}.text must be a string`)
      bytes += Buffer.byteLength(o.text, 'utf8')
      if (o.text.trim() !== '') substance = true
      out.push({ type: 'text', text: o.text })
    } else if (o.type === 'ref') {
      const { ref, bytes: size } = contentRef(o.ref, at)
      bytes += size
      if (ref.kind === 'attachment' && ++attachments > ATTACHMENT_LIMIT) {
        throw invalidParams(t('validate.promptAttachments', { max: ATTACHMENT_LIMIT }))
      }
      if (ref.kind === 'plugin' && ++mentions > PLUGIN_REF_LIMITS.perMessage) {
        throw invalidParams(t('validate.promptMentions', { max: PLUGIN_REF_LIMITS.perMessage }))
      }
      substance = true
      out.push({ type: 'ref', ref })
    } else {
      throw invalidParams(`${at}.type must be text or ref`)
    }
    if (bytes > PROMPT_BYTES) throw invalidParams(t('validate.promptTooLarge'))
  })
  if (!substance) throw invalidParams(t('validate.promptEmpty'))
  return out
}

export function optionalSwitchRole(o: Record<string, unknown>): string | null | undefined {
  if (o.role === undefined) return undefined
  if (o.role === null) return null
  return string(o, 'role', ID_CHARS)
}
