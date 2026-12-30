// Checks the parameters of the Marketplace, MCP and plugin calls.

import type { McpImportChoice } from '@shared/mcp-discovery'
import type { HostParams } from '@shared/agent-host'
import { gitPluginSource } from '@shared/plugin-git'
import { catalogSkillId, type SkillSource } from '@shared/marketplace'
import {
  HANDLE,
  CATEGORY_SLUG,
  LISTING_ABOUT_CHARS,
  LISTING_DESCRIPTION_CHARS,
  LISTING_ID,
  DRAFT_ABOUT_CHARS,
  LICENSE_ID,
  LISTING_CATEGORIES_MAX,
  LISTING_EXAMPLES_MAX,
  LISTING_SCREENSHOTS,
  MARKET_ICON_TYPES,
  LISTING_LOCALES_MAX,
  LOCALE_CODE,
  LISTING_LINE_CHARS,
  LISTING_NAME_CHARS,
  PUBLISH_FIXES_MAX,
  VERSION,
  lineLength,
  publishFixesOf,
  type ListingChange,
  type ListingLocales,
  type ListingTextWrite,
  type ListingVisibility,
  type MarketIconType,
  type PublishListingText,
  type PublishScreenshot,
} from '@shared/market-publish'
import { isLocale } from '@shared/locale'
import type { Platform } from '@shared/platform'
import {
  isPluginLimit,
  isPluginWidestMode,
  PLUGIN_LIMIT_MAX,
  PLUGIN_WIDEST_MODES,
  type PluginControls,
} from '@shared/plugin-controls'
import { isAgentId } from '@shared/thread'
import { invalidParams } from '../errors'
import {
  PLUGIN_ID,
  PLUGIN_SETTING_CHARS,
  PLUGIN_SETTING_KEY,
  PLUGIN_TOKEN,
  type PluginSettingValue,
  type PluginSource,
} from '@shared/plugins'
import { modelChoice, PLUGIN_TEXT_SETTING_CHARS } from '@shared/plugin-settings'
import { t } from '../i18n'
import {
  PLUGIN_CHANNEL_ID,
  PLUGIN_NOTICE_KINDS,
  isPluginNoticeKind,
  type PluginNoticeKind,
} from '@shared/plugin-channels'
import { PLUGIN_FRAME_LIMITS } from '@shared/plugin-frame/policy'
import {
  PLUGIN_ACTION_ID,
  PLUGIN_FRAME_ID,
  PLUGIN_VIEW_ID,
  PLUGIN_VIEW_LIMITS,
  type PluginFormValues,
  type PluginViewDataInput,
  type PluginViewParams,
  type PluginViewPlace,
  type PluginAsker,
} from '@shared/plugin-views'
import { PLUGIN_REF_ID } from '@shared/plugin-refs'
import { PLUGIN_BLOCK_ID } from '@shared/plugin-page'
import { parseTableAsks } from '../plugin-runtime/page-data'
import {
  PLACED_SLOTS,
  PLUGIN_CODE_CHARS,
  PLUGIN_EXPORT_LIMITS,
  PLUGIN_ITEM_LIMITS,
  PLUGIN_SEARCH_LIMITS,
  type PluginPlacedSlot,
  type PluginSlotSubject,
  type PluginViewAbout,
} from '@shared/plugin-slot-content'
import { PLUGIN_SLOT_ENTRY_ID, PLUGIN_SLOT_LIMITS } from '@shared/plugin-slots'
import {
  parseFormValues,
  parseParams as parseViewParams,
  ViewDataError,
} from '../plugin-runtime/view-data'
import {
  fields,
  flag,
  optionalFlag,
  string,
  ID_CHARS,
  agentId,
  type Fields,
  time,
  optionalString,
  relativePath,
  URL_CHARS,
  absolutePath,
  PATH_CHARS,
} from './fields'

/** Params that hold at most a `refresh` flag, which skips a cache. */
export function marketRead(params: unknown): { refresh?: boolean; cached?: boolean } {
  const o = params === undefined || params === null ? {} : fields(params)
  const refresh = optionalFlag(o, 'refresh')
  const cached = optionalFlag(o, 'cached')
  return {
    ...(refresh === undefined ? {} : { refresh }),
    ...(cached === undefined ? {} : { cached }),
  }
}

/** A server Kettu keeps: a registry name, `manual:` and a UUID, or `kettu:` and a listing id. */
export function mcpChoices(params: unknown): { choices: McpImportChoice[] } {
  const { choices } = fields(params)
  if (!Array.isArray(choices) || choices.length === 0 || choices.length > 100) {
    throw invalidParams('Choose between 1 and 100 MCP servers.')
  }
  return {
    choices: choices.map((value: unknown) => {
      const row = fields(value)
      const id = string(row, 'id', ID_CHARS)
      const name = string(row, 'name', 48)
      const sourceId = row.sourceId === undefined ? undefined : string(row, 'sourceId', 64)
      const another = optionalFlag(row, 'another')
      const { agents } = row
      if (agents !== 'all' && (!Array.isArray(agents) || agents.length > 250)) {
        throw invalidParams('Pick all agents or a list of agents.')
      }
      return {
        id,
        name,
        sourceId,
        another,
        agents:
          agents === 'all' ? agents : agents.map((agent: unknown) => agentId({ agentId: agent })),
      }
    }),
  }
}

/** A library server's id of any source; the host looks it up among those it keeps. */
export function libraryServerId(o: Fields): string {
  return string(o, 'serverId', ID_CHARS)
}

/** Which of a server's calls to read: metadata only, so nothing here reaches a server. */
export function mcpCallQuery(params: unknown): import('@shared/mcp-insight').McpCallQuery {
  const o = fields(params)
  const query: import('@shared/mcp-insight').McpCallQuery = { serverId: libraryServerId(o) }
  const failed = optionalFlag(o, 'failed')
  if (failed !== undefined) query.failed = failed
  if (o.since !== undefined) query.since = time(o, 'since')
  if (o.before !== undefined) query.before = time(o, 'before')
  const text = optionalString(o, 'query', 200)
  if (text !== undefined) query.query = text
  if (o.limit !== undefined) {
    const limit = o.limit
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw invalidParams('limit must be a whole number from 1 to 500')
    }
    query.limit = limit
  }
  return query
}

export function marketServerId(o: Fields): string {
  const id = string(o, 'serverId', ID_CHARS)
  if (
    !/^[A-Za-z0-9.-]+\/[A-Za-z0-9._-]+$/.test(id) &&
    !/^manual:[0-9a-f-]{36}$/.test(id) &&
    !(id.startsWith('kettu:') && LISTING_ID.test(id.slice('kettu:'.length)))
  ) {
    throw invalidParams('serverId is not a server Kettu keeps')
  }
  return id
}

// A token as RFC 9110 defines a field name.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

const PROBE_HEADERS = 64

const HEADER_VALUE_CHARS = 4_096

/** A URL being added by hand, as the settings would keep it. */
export function serverUrl(o: Fields): string {
  const url = string(o, 'url', URL_CHARS)
  const parsed = URL.parse(url)
  if (
    !parsed ||
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    !parsed.hostname ||
    /\s/.test(url)
  ) {
    throw invalidParams('url must be an http or https URL')
  }
  return url
}

/** The headers typed for a server, each named once and on one line, as a request may send them. */
export function probeHeaders(raw: unknown): { name: string; value: string }[] {
  if (!Array.isArray(raw) || raw.length > PROBE_HEADERS) {
    throw invalidParams(`headers must list at most ${PROBE_HEADERS} headers`)
  }
  const seen = new Set<string>()
  return raw.map((entry) => {
    const o = fields(entry)
    const name = string(o, 'name', 128)
    if (!HEADER_NAME.test(name)) throw invalidParams('A header name is not a token')
    if (seen.has(name.toLowerCase())) throw invalidParams(`The header ${name} is named twice`)
    seen.add(name.toLowerCase())
    const { value } = o
    if (typeof value !== 'string' || value.length > HEADER_VALUE_CHARS || /[\0\r\n]/.test(value)) {
      throw invalidParams(`The header ${name} must have a value of one line`)
    }
    return { name, value }
  })
}

/** A listing of the Kettu Marketplace, by its opaque id. */
export function listingId(o: Fields): string {
  const id = string(o, 'id', ID_CHARS)
  if (!LISTING_ID.test(id)) throw invalidParams('id is not a listing of the Kettu Marketplace')
  return id
}

export function sourceDraft(params: unknown): { id: string; draft: string } {
  const o = fields(params)
  const draft = string(o, 'draft', 64)
  if (!/^[A-Za-z0-9_-]+$/.test(draft)) throw invalidParams('draft is not a draft id')
  return { id: listingId(o), draft }
}

/** Where a skill to add comes from: the catalog, a github.com URL or a folder on the host. */
export function skillSource(value: unknown, platform: Platform): SkillSource {
  const o = fields(value)
  if (o.kind === 'catalog') {
    const id = string(o, 'id', ID_CHARS)
    if (!catalogSkillId(id)) throw invalidParams('id is not a skill of the catalog')
    return { kind: 'catalog', id }
  }
  if (o.kind === 'github') {
    const url = string(o, 'url', URL_CHARS).trim()
    if (!url.startsWith('https://github.com/') || /\s/.test(url)) {
      throw invalidParams('url must be a https://github.com/ address')
    }
    return { kind: 'github', url }
  }
  if (o.kind === 'local') return { kind: 'local', path: absolutePath(o, 'path', platform) }
  if (o.kind === 'kettu') return { kind: 'kettu', id: listingId(o) }
  throw invalidParams('source.kind must be catalog, github, local or kettu')
}

/** Where a plugin comes from: a folder, a repository or a listing. */
export function pluginSource(value: unknown, platform: Platform): PluginSource {
  const o = fields(value)
  if (o.kind === 'git') {
    const source = gitPluginSource(o)
    if (!source)
      throw invalidParams('Expected an HTTPS or SSH Git address, branch or tag and relative folder')
    return source
  }
  if (o.kind === 'local') return { kind: 'local', path: absolutePath(o, 'path', platform) }
  if (o.kind === 'github') {
    const url = string(o, 'url', URL_CHARS).trim()
    if (!url.startsWith('https://github.com/') || /\s/.test(url)) {
      throw invalidParams('url must be a https://github.com/ address')
    }
    return { kind: 'github', url }
  }
  if (o.kind === 'kettu') return { kind: 'kettu', id: listingId(o) }
  throw invalidParams('source.kind must be local, github, git or kettu')
}

export function installedPlugin(params: unknown): { pluginId: string } {
  const id = string(fields(params), 'pluginId', ID_CHARS)
  if (!PLUGIN_ID.test(id)) throw invalidParams('pluginId is not a plugin')
  return { pluginId: id }
}

/** The plugin and view a request names, and the parameters the view is opened with. */
export function pluginView(params: unknown): { pluginId: string; viewId: string } {
  const o = fields(params)
  const { pluginId } = installedPlugin(params)
  const viewId = string(o, 'viewId', 64)
  if (!PLUGIN_VIEW_ID.test(viewId)) throw invalidParams('viewId is not a view')
  return { pluginId, viewId }
}

/** The session in front, or the project of a new one, as a window says it. */
function slotEntryId(o: Fields, key: string): string {
  const id = string(o, key, 64)
  if (!PLUGIN_SLOT_ENTRY_ID.test(id)) throw invalidParams(`${key} is not an id`)
  return id
}

/** What a window says a view of a slot is shown for; the host reads the rest itself. */
function viewAbout(value: unknown, platform: Platform): PluginViewAbout {
  const o = fields(value)
  const entry = slotEntryId(o, 'entry')
  switch (o.kind) {
    case 'card':
      return { kind: 'card', entry }
    case 'file': {
      const sessionId = optionalString(o, 'sessionId', ID_CHARS)
      return {
        kind: 'file',
        entry,
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
        ...(sessionId === undefined ? {} : { sessionId }),
      }
    }
    case 'code':
      return {
        kind: 'code',
        entry,
        language: string(o, 'language', 64),
        code: string(o, 'code', PLUGIN_CODE_CHARS),
      }
    case 'tool':
      return {
        kind: 'tool',
        entry,
        sessionId: string(o, 'sessionId', ID_CHARS),
        callId: string(o, 'callId', ID_CHARS),
      }
    default:
      throw invalidParams('about is not a card, a file, a code block or a tool call')
  }
}

/** The language the app that asks shows. One Kettu does not speak counts as not said. */
export function asker(params: unknown): PluginAsker {
  const { locale } = fields(params)
  return isLocale(locale) ? { locale } : {}
}

function viewPlace(o: Fields, platform: Platform): PluginViewPlace {
  const sessionId = optionalString(o, 'sessionId', ID_CHARS)
  return {
    ...(o.about === undefined ? {} : { about: viewAbout(o.about, platform) }),
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(o.projectPath === undefined
      ? {}
      : { projectPath: absolutePath(o, 'projectPath', platform) }),
  }
}

/** What a click on a slot's entry was on: what it holds, or only which one it was. */
function slotSubject(value: unknown, platform: Platform): PluginSlotSubject {
  const o = fields(value)
  switch (o.kind) {
    case 'text': {
      const text = string(o, 'text', PLUGIN_SLOT_LIMITS.text)
      return { kind: 'text', text, ...(o.cut === true ? { cut: true } : {}) }
    }
    case 'draft': {
      const { text } = o
      if (typeof text !== 'string' || text.length > PLUGIN_SLOT_LIMITS.text) {
        throw invalidParams(`text must be text of at most ${PLUGIN_SLOT_LIMITS.text} characters`)
      }
      const projectPath =
        o.projectPath === undefined ? undefined : absolutePath(o, 'projectPath', platform)
      return {
        kind: 'draft',
        text,
        ...(o.cut === true ? { cut: true } : {}),
        ...(projectPath === undefined ? {} : { projectPath }),
      }
    }
    case 'artifact':
    case 'session':
      return { kind: o.kind, id: string(o, 'id', 200) }
    case 'project':
      return { kind: 'project', path: absolutePath(o, 'path', platform) }
    case 'item': {
      const id = optionalString(o, 'id', PLUGIN_ITEM_LIMITS.id)
      return { kind: 'item', ...(id === undefined ? {} : { id }) }
    }
    case 'result':
      return { kind: 'result', id: string(o, 'id', PLUGIN_VIEW_LIMITS.rowId) }
    case 'window':
      return { kind: 'window' }
    case 'page': {
      const address = string(o, 'url', PLUGIN_SLOT_LIMITS.url)
      const url = URL.canParse(address) ? new URL(address) : null
      if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
        throw invalidParams('url is not the address of a web page')
      }
      // A name and password in the address are the user's own.
      url.username = ''
      url.password = ''
      const title = typeof o.title === 'string' ? o.title : ''
      return {
        kind: 'page',
        url: url.href,
        title: title.slice(0, PLUGIN_SLOT_LIMITS.subjectTitle),
      }
    }
    default:
      throw invalidParams('subject is not one a click can be on')
  }
}

/** A plugin's entry, and the session it shows in. */
function slotEntry(params: unknown): { pluginId: string; entryId: string; sessionId?: string } {
  const o = fields(params)
  const sessionId = optionalString(o, 'sessionId', 200)
  return {
    ...installedPlugin(params),
    entryId: slotEntryId(o, 'entryId'),
    ...(sessionId === undefined ? {} : { sessionId }),
  }
}

export function pluginSlotRun(params: unknown, platform: Platform): HostParams<'plugins.slotRun'> {
  const subject = slotSubject(fields(params).subject, platform)
  return { ...slotEntry(params), subject, ...asker(params) }
}

export function pluginSlotItems(params: unknown): HostParams<'plugins.slotItems'> {
  const fresh = optionalFlag(fields(params), 'fresh')
  return { ...slotEntry(params), ...(fresh === undefined ? {} : { fresh }), ...asker(params) }
}

export function pluginsPlaced(params: unknown): HostParams<'plugins.placed'> {
  const { slot } = fields(params)
  if (!PLACED_SLOTS.includes(slot as PluginPlacedSlot)) {
    throw invalidParams(`slot must be one of ${PLACED_SLOTS.join(', ')}`)
  }
  return { slot: slot as PluginPlacedSlot }
}

export function pluginSlotSearch(params: unknown): HostParams<'plugins.slotSearch'> {
  const { pluginId, entryId } = slotEntry(params)
  const query = string(fields(params), 'query', PLUGIN_SEARCH_LIMITS.query)
  return { pluginId, entryId, query, ...asker(params) }
}

export function pluginSlotExport(params: unknown): HostParams<'plugins.slotExport'> {
  const o = fields(params)
  const { pluginId, entryId } = slotEntry(params)
  const { of, text } = o
  if (of !== 'conversation' && of !== 'artifact') {
    throw invalidParams('of must be conversation or artifact')
  }
  const most = PLUGIN_EXPORT_LIMITS.part * PLUGIN_EXPORT_LIMITS.parts
  if (typeof text !== 'string' || text.length > most) {
    throw invalidParams(`text must be text of at most ${most} characters`)
  }
  const type = optionalString(o, 'type', 64)
  const title = typeof o.title === 'string' ? o.title.slice(0, PLUGIN_EXPORT_LIMITS.title) : ''
  return {
    pluginId,
    entryId,
    of,
    title,
    ...(type === undefined ? {} : { type }),
    text,
    ...asker(params),
  }
}

/** A field a view's own rules read, whose reason is the request's. */
function asked<T>(read: () => T): T {
  try {
    return read()
  } catch (error) {
    if (error instanceof ViewDataError) throw invalidParams(error.message)
    throw error
  }
}

export function pluginViewData(
  params: unknown,
  platform: Platform,
): HostParams<'plugins.viewData'> {
  const o = fields(params)
  const input: PluginViewDataInput = viewPlace(o, platform)
  if (o.tables !== undefined) input.tables = asked(() => parseTableAsks(o.tables, 'tables'))
  if (o.known !== undefined) {
    const { known } = o
    if (!Array.isArray(known) || known.length > PLUGIN_VIEW_LIMITS.known) {
      throw invalidParams('known must be a list of pictures')
    }
    if (!known.every((hash) => typeof hash === 'string' && hash.length <= 64)) {
      throw invalidParams('known takes only the hashes of pictures')
    }
    input.known = known as string[]
  }
  return { ...pluginView(params), params: viewParams(params), ...input, ...asker(params) }
}

export function pluginActionRun(
  params: unknown,
  platform: Platform,
): HostParams<'plugins.actionRun'> {
  const o = fields(params)
  const { pluginId } = installedPlugin(params)
  const actionId = string(o, 'actionId', 64)
  if (!PLUGIN_ACTION_ID.test(actionId)) throw invalidParams('actionId is not an id')
  return { pluginId, actionId, ...viewPlace(o, platform), ...asker(params) }
}

export function viewParams(params: unknown): PluginViewParams {
  return asked(() => parseViewParams(fields(params).params, 'params'))
}

export function refId(o: Fields, key: string): string {
  const value = string(o, key, 64)
  if (!PLUGIN_REF_ID.test(value)) throw invalidParams(`${key} is not an id`)
  return value
}

export function pluginViewAction(
  params: unknown,
  platform: Platform,
): HostParams<'plugins.viewAction'> {
  const o = fields(params)
  const action = string(o, 'action', 64)
  if (!PLUGIN_ACTION_ID.test(action)) throw invalidParams('action is not an id')
  const row = optionalString(o, 'row', PLUGIN_VIEW_LIMITS.rowId)
  const block = optionalString(o, 'block', 64)
  if (block !== undefined && !PLUGIN_BLOCK_ID.test(block)) throw invalidParams('block is not an id')
  let values: PluginFormValues | undefined
  if (o.values !== undefined) values = asked(() => parseFormValues(o.values, 'values'))
  return {
    ...pluginView(params),
    params: viewParams(params),
    ...viewPlace(o, platform),
    action,
    ...(block === undefined ? {} : { block }),
    ...(row === undefined ? {} : { row }),
    ...(values === undefined ? {} : { values }),
    ...asker(params),
  }
}

/** The id a window gave a page of a plugin it opened. */
export function frameId(o: Fields): string {
  const id = string(o, 'frame', 32)
  if (!PLUGIN_FRAME_ID.test(id)) throw invalidParams('frame is not the id of a page')
  return id
}

export function pluginFrameOpen(
  params: unknown,
  platform: Platform,
): HostParams<'plugins.frameOpen'> {
  const o = fields(params)
  return {
    ...pluginView(params),
    params: viewParams(params),
    ...viewPlace(o, platform),
    frame: frameId(o),
  }
}

export function pluginFrameSay(params: unknown): HostParams<'plugins.frameSay'> {
  const o = fields(params)
  const { message, clicked } = o
  if (typeof message !== 'string' || message.length > PLUGIN_FRAME_LIMITS.message) {
    throw invalidParams('message is not JSON of at most 1 MB')
  }
  try {
    JSON.parse(message)
  } catch {
    throw invalidParams('message is not JSON')
  }
  if (clicked !== undefined && clicked !== true) throw invalidParams('clicked must be true')
  return { frame: frameId(o), message, ...(clicked ? { clicked } : {}), ...asker(params) }
}

export function pluginSettingKey(o: Fields): string {
  const key = string(o, 'key', 64)
  if (!PLUGIN_SETTING_KEY.test(key)) throw invalidParams('key is not a setting key')
  return key
}

/** A setting's value by its shape alone: the plugin's declaration says what it takes. */
export function pluginSettingValue(value: unknown): PluginSettingValue {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    if (value.length <= PLUGIN_TEXT_SETTING_CHARS) return value
    throw invalidParams(t('validate.tooLong', { key: 'value', max: PLUGIN_TEXT_SETTING_CHARS }))
  }
  if (Array.isArray(value)) {
    const list = value as unknown[]
    if (
      list.length <= 64 &&
      list.every((item) => typeof item === 'string' && item.length <= PLUGIN_SETTING_CHARS)
    ) {
      return list as string[]
    }
  }
  const choice = modelChoice(value)
  if (!choice) throw invalidParams('value is not one a setting of a plugin takes')
  return choice
}

export function pluginChannelKinds(params: unknown): HostParams<'plugins.setChannelKinds'> {
  const o = fields(params)
  const channel = string(o, 'channel', 64)
  if (!PLUGIN_CHANNEL_ID.test(channel)) throw invalidParams('channel is not a channel id')
  const { kinds } = o
  if (!Array.isArray(kinds) || kinds.length > PLUGIN_NOTICE_KINDS.length) {
    throw invalidParams('kinds must be a list of notice kinds')
  }
  for (const kind of kinds as unknown[]) {
    if (!isPluginNoticeKind(kind)) {
      throw invalidParams(`kinds takes only ${PLUGIN_NOTICE_KINDS.join(', ')}`)
    }
  }
  return { ...installedPlugin(params), channel, kinds: kinds as PluginNoticeKind[] }
}

/** The agents a plugin's tools go to: "all", or a list of agent ids. */
export function pluginToolAgents(params: unknown): HostParams<'plugins.setToolAgents'> {
  const { agents } = fields(params)
  if (agents === 'all') return { ...installedPlugin(params), agents }
  if (!Array.isArray(agents) || agents.length > 64 || !agents.every(isAgentId)) {
    throw invalidParams('agents must be "all" or a list of agents')
  }
  return { ...installedPlugin(params), agents: [...new Set(agents)] }
}

/** What the user decides about a plugin on its page: at least one of its controls. */
export function pluginControls(params: unknown): HostParams<'plugins.setControls'> {
  const o = fields(fields(params).controls)
  const controls: Partial<PluginControls> = {}
  for (const key of ['sessionsAtOnce', 'sessionsPerDay'] as const) {
    if (o[key] === undefined) continue
    if (!isPluginLimit(o[key])) {
      throw invalidParams(`${key} must be null or a whole number from 1 to ${PLUGIN_LIMIT_MAX}`)
    }
    controls[key] = o[key]
  }
  if (o.widestMode !== undefined) {
    if (!isPluginWidestMode(o.widestMode)) {
      throw invalidParams(`widestMode must be one of ${PLUGIN_WIDEST_MODES.join(', ')}`)
    }
    controls.widestMode = o.widestMode
  }
  if (o.approves !== undefined) {
    if (typeof o.approves !== 'boolean') throw invalidParams('approves must be true or false')
    controls.approves = o.approves
  }
  if (Object.keys(controls).length === 0) throw invalidParams('controls must name what to change')
  return { ...installedPlugin(params), controls }
}

export function pluginListenLan(params: unknown): HostParams<'plugins.setListenLan'> {
  return { ...installedPlugin(params), open: flag(fields(params), 'open') }
}

export function pluginToken(params: unknown): { token: string } {
  const token = string(fields(params), 'token', ID_CHARS)
  if (!PLUGIN_TOKEN.test(token)) throw invalidParams('token must name an inspected plugin')
  return { token }
}

export function pluginInstall(params: unknown): HostParams<'plugins.install'> {
  const { required } = fields(params)
  if (required === undefined) return pluginToken(params)
  if (!Array.isArray(required) || required.length > 32) {
    throw invalidParams('required must be a list of tokens')
  }
  return {
    ...pluginToken(params),
    required: required.map((token) => pluginToken({ token }).token),
  }
}

export function listingVersion(o: Fields): string {
  const version = string(o, 'version', 64)
  if (!VERSION.test(version)) throw invalidParams('version is not a version such as 1.2.0')
  return version
}

/** One language's text a publisher writes to their listing: only the parts given, each checked. */
export function listingTextWrite(value: unknown): ListingTextWrite {
  const o = fields(value)
  const text: ListingTextWrite = {}
  const name = optionalString(o, 'name', LISTING_NAME_CHARS)
  if (name !== undefined) text.name = name
  const description = optionalString(o, 'description', LISTING_DESCRIPTION_CHARS)
  if (description !== undefined) text.description = description
  if (o.readme === null) text.readme = null
  else {
    const readme = optionalString(o, 'readme', DRAFT_ABOUT_CHARS)
    if (readme !== undefined) text.readme = readme
  }
  if (o.examples === null) text.examples = null
  else if (o.examples !== undefined) {
    if (
      !Array.isArray(o.examples) ||
      o.examples.length > 6 ||
      !o.examples.every((item) => typeof item === 'string' && item.length <= 240)
    ) {
      throw invalidParams('examples must be at most 6 short lines')
    }
    text.examples = o.examples as string[]
  }
  if (o.confirm !== undefined) {
    if (o.confirm !== true) throw invalidParams('confirm must be true when given')
    text.confirm = true
  }
  if (Object.keys(text).length === 0) throw invalidParams('text must change something')
  return text
}

export function publisherHandle(o: Fields, key: string): string | undefined {
  const handle = optionalString(o, key, 32)
  if (handle !== undefined && !HANDLE.test(handle)) {
    throw invalidParams(`${key} must be lowercase letters, digits and hyphens`)
  }
  return handle
}

/** One line of a listing, such as its name: not empty, without a line break. */
function listingLine(o: Fields, key: string, max: number): string | undefined {
  const value = optionalString(o, key, max)
  if (value !== undefined && (value.trim() === '' || /[\r\n]/.test(value))) {
    throw invalidParams(`${key} must be one line of text`)
  }
  return value
}

/** A listing's name and one line in other languages, each that fits as the original's must. */
function listingLocales(value: unknown, key: string): ListingLocales {
  const o = fields(value)
  const entries = Object.entries(o)
  if (entries.length > LISTING_LOCALES_MAX) {
    throw invalidParams(`${key} may name at most ${LISTING_LOCALES_MAX} languages`)
  }
  const out: ListingLocales = {}
  for (const [code, raw] of entries) {
    if (!LOCALE_CODE.test(code)) throw invalidParams(`${key} names a language code that is not one`)
    const text = fields(raw)
    const name = listingLine(text, 'name', LISTING_NAME_CHARS)
    const description = listingLine(text, 'description', LISTING_DESCRIPTION_CHARS)
    if (description !== undefined && lineLength(description.trim()) > LISTING_LINE_CHARS) {
      throw invalidParams(
        `${key}.${code}.description must be at most ${LISTING_LINE_CHARS} characters`,
      )
    }
    if (name === undefined && description === undefined) continue
    out[code] = {
      ...(name !== undefined ? { name: name.trim() } : {}),
      ...(description !== undefined ? { description: description.trim() } : {}),
    }
  }
  return out
}

function listingCategory(o: Fields, key: string): string | undefined {
  const value = optionalString(o, key, 40)
  if (value !== undefined && !CATEGORY_SLUG.test(value)) {
    throw invalidParams(`${key} must be lowercase letters, digits and hyphens`)
  }
  return value
}

/** The rest of a listing's text, as a first publish or a change gives it; each part optional. */
function listingExtras(o: Fields): {
  categories?: string[]
  language?: string
  examples?: string[]
  homepage?: string | null
  license?: string | null
} {
  const out: ReturnType<typeof listingExtras> = {}
  if (o.categories !== undefined) {
    if (
      !Array.isArray(o.categories) ||
      o.categories.length > LISTING_CATEGORIES_MAX ||
      !o.categories.every((item) => typeof item === 'string' && CATEGORY_SLUG.test(item))
    ) {
      throw invalidParams(`categories must be at most ${LISTING_CATEGORIES_MAX} category slugs`)
    }
    out.categories = o.categories as string[]
  }
  if (o.language !== undefined) {
    if (typeof o.language !== 'string' || !LOCALE_CODE.test(o.language)) {
      throw invalidParams('language must be a language code')
    }
    out.language = o.language
  }
  if (o.examples !== undefined) {
    if (
      !Array.isArray(o.examples) ||
      o.examples.length > LISTING_EXAMPLES_MAX ||
      !o.examples.every(
        (item) => typeof item === 'string' && item.length <= 240 && !/[\r\n]/.test(item),
      )
    ) {
      throw invalidParams(`examples must be at most ${LISTING_EXAMPLES_MAX} short lines`)
    }
    out.examples = o.examples as string[]
  }
  if (o.homepage === null) out.homepage = null
  else if (o.homepage !== undefined) {
    if (
      typeof o.homepage !== 'string' ||
      o.homepage.length > 2048 ||
      !/^https:\/\/[^\s]+$/.test(o.homepage)
    ) {
      throw invalidParams('homepage must be an https address')
    }
    out.homepage = o.homepage
  }
  if (o.license === null) out.license = null
  else if (o.license !== undefined) {
    if (typeof o.license !== 'string' || !LICENSE_ID.test(o.license)) {
      throw invalidParams('license must be an SPDX identifier such as MIT')
    }
    out.license = o.license
  }
  return out
}

/** The feedback a version settles, as a publish names it: every id one the service could give. */
export function publishFixes(o: Record<string, unknown>): { fixes?: string[] } {
  if (o.fixes === undefined) return {}
  const fixes = publishFixesOf(o.fixes)
  if (!fixes || fixes.length !== (o.fixes as unknown[]).length) {
    throw invalidParams(`fixes must be at most ${PUBLISH_FIXES_MAX} ids of feedback, each once`)
  }
  return { fixes }
}

/**
 * The text a first publish lists the item with: a name, a one line that fits, an about, its
 * category and its text in other languages.
 */
export function publishListingText(value: unknown): PublishListingText {
  const o = fields(value)
  const name = listingLine(o, 'name', LISTING_NAME_CHARS)
  const description = listingLine(o, 'description', LISTING_DESCRIPTION_CHARS)
  if (name !== undefined && lineLength(name.trim()) > LISTING_LINE_CHARS) {
    throw invalidParams(
      `listing.name must be at most ${LISTING_LINE_CHARS} characters wide (CJK counts as 2)`,
    )
  }
  if (description !== undefined && lineLength(description.trim()) > LISTING_LINE_CHARS) {
    throw invalidParams(
      `listing.description must be at most ${LISTING_LINE_CHARS} characters wide (CJK counts as 2)`,
    )
  }
  const category = listingCategory(o, 'category')
  const locales = o.locales === undefined ? undefined : listingLocales(o.locales, 'locales')
  if (
    o.about !== undefined &&
    (typeof o.about !== 'string' || o.about.length > LISTING_ABOUT_CHARS)
  ) {
    throw invalidParams(
      `listing.about must be a string of at most ${LISTING_ABOUT_CHARS} characters`,
    )
  }
  return {
    ...(name !== undefined ? { name: name.trim() } : {}),
    ...(description !== undefined ? { description: description.trim() } : {}),
    ...(o.about !== undefined ? { about: o.about as string } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(locales !== undefined ? { locales } : {}),
    ...withoutNull(listingExtras(o)),
    ...(o.screenshots !== undefined ? { screenshots: publishScreenshots(o.screenshots) } : {}),
  }
}

/** A first publish's screenshots: files of its folder by path, and images by their bytes. */
function publishScreenshots(value: unknown): PublishScreenshot[] {
  if (!Array.isArray(value) || value.length > LISTING_SCREENSHOTS.max) {
    throw invalidParams(`listing.screenshots must be at most ${LISTING_SCREENSHOTS.max} images`)
  }
  return value.map((item) => {
    const o = fields(item)
    if (o.path === undefined) return screenshotUpload(o)
    const path = string(o, 'path', PATH_CHARS)
    if (path === '') throw invalidParams('path must name a file')
    return { path }
  })
}

/** An image as it goes up: its type, and its bytes in base64. */
export function screenshotUpload(o: Fields): { type: MarketIconType; data: string } {
  if (!MARKET_ICON_TYPES.includes(o.type as MarketIconType)) {
    throw invalidParams('type must be image/png, image/jpeg or image/webp')
  }
  const data = string(o, 'data', Math.ceil((LISTING_SCREENSHOTS.bytes * 4) / 3) + 4)
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw invalidParams('data must be base64')
  return { type: o.type as MarketIconType, data }
}

/** A first publish's extras, which leave a part out rather than clear it. */
function withoutNull<T extends object>(value: T): { [K in keyof T]: Exclude<T[K], null> } {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null)) as {
    [K in keyof T]: Exclude<T[K], null>
  }
}

function screenshotHashes(value: unknown): string[] {
  if (
    !Array.isArray(value) ||
    value.length > LISTING_SCREENSHOTS.max ||
    !value.every((item) => typeof item === 'string' && /^[0-9a-f]{64}$/.test(item))
  ) {
    throw invalidParams(`screenshots must be at most ${LISTING_SCREENSHOTS.max} SHA-256 hashes`)
  }
  return value as string[]
}

const LISTING_VISIBILITIES: readonly unknown[] = ['public', 'link', 'private', 'unlisted']

export function listingChange(value: unknown): ListingChange {
  const o = fields(value)
  const name = listingLine(o, 'name', LISTING_NAME_CHARS)
  const description = listingLine(o, 'description', LISTING_DESCRIPTION_CHARS)
  // A line already listed may be longer, but one that is changed has to fit.
  if (description !== undefined && lineLength(description.trim()) > LISTING_LINE_CHARS) {
    throw invalidParams(
      `description must be at most ${LISTING_LINE_CHARS} characters wide (CJK counts as 2)`,
    )
  }
  if (
    o.about !== undefined &&
    (typeof o.about !== 'string' || o.about.length > LISTING_ABOUT_CHARS)
  ) {
    throw invalidParams(`about must be a string of at most ${LISTING_ABOUT_CHARS} characters`)
  }
  if (o.visibility !== undefined && !LISTING_VISIBILITIES.includes(o.visibility)) {
    throw invalidParams('visibility must be public, link, private or unlisted')
  }
  const category = o.category === null ? null : listingCategory(o, 'category')
  const locales =
    o.locales === undefined || o.locales === null ? o.locales : listingLocales(o.locales, 'locales')
  const change: ListingChange = {
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(o.about !== undefined ? { about: o.about as string } : {}),
    ...(o.visibility !== undefined ? { visibility: o.visibility as ListingVisibility } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(locales !== undefined ? { locales } : {}),
    ...listingExtras(o),
    ...(o.screenshots !== undefined ? { screenshots: screenshotHashes(o.screenshots) } : {}),
  }
  if (Object.keys(change).length === 0) throw invalidParams('change names nothing to change')
  return change
}
