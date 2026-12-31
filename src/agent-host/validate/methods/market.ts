import {
  none,
  fields,
  string,
  ID_CHARS,
  optionalFlag,
  absolutePath,
  optionalString,
  agentId,
  sessionId,
  languageTag,
  URL_CHARS,
  PATH_CHARS,
  flag,
} from '../fields'
import { marketPeopleCallOf } from '@shared/market-people'
import { marketplaceAddress } from '@shared/marketplace-links'
import { COMMUNITY_TEXTS_MAX } from '@shared/market-community'
import { PLUGIN_FRAME_LIMITS } from '@shared/plugin-frame/policy'
import {
  marketRead,
  mcpChoices,
  marketServerId,
  serverUrl,
  probeHeaders,
  libraryServerId,
  mcpCallQuery,
  skillSource,
  publishFixes,
  publishListingText,
  screenshotUpload,
  listingId,
  listingVersion,
  publisherHandle,
  listingChange,
  listingTextWrite,
  sourceDraft,
  pluginSource,
  pluginInstall,
  pluginToken,
  installedPlugin,
  pluginSettingKey,
  pluginSettingValue,
  pluginChannelKinds,
  pluginListenLan,
  pluginToolAgents,
  pluginControls,
  pluginViewData,
  frameId,
  pluginFrameOpen,
  pluginFrameSay,
  pluginViewAction,
  pluginActionRun,
  pluginSlotExport,
  pluginSlotItems,
  pluginSlotRun,
  pluginSlotSearch,
  pluginsPlaced,
  refId,
  asker,
} from '../marketplace'
import { invalidParams } from '../../errors'
import { terminalTarget } from '../sessions'
import { MAX_TOOLS_OFF, type McpShownTool } from '@shared/mcp-insight'
import {
  skillRepositoryId,
  skillNameProblem,
  type ExternalSkillConflictStrategy,
} from '@shared/marketplace'
import { type AgentId, isAgentId } from '@shared/thread'
import {
  PUBLISH_VISIBILITIES,
  PUBLISHABLE_KINDS,
  LISTING_NOTES_CHARS,
  HANDLE,
  type PublishVisibility,
  isPublishableKind,
  LISTING_NAME_CHARS,
  LISTING_DESCRIPTION_CHARS,
  parseDraftEdits,
  DIRECTORY_CURSOR,
  type MarketDirectorySort,
  type MarketRuntimeTier,
  MARKET_ICON_TYPES,
  type MarketIconType,
  LOCALE_CODE,
  PIN_PATH,
  CATEGORY_SLUG,
} from '@shared/market-publish'
import { THOUGHT_TRANSLATE_MAX_CHARS } from '@shared/agent-host'
import { t } from '../../i18n'
import { bundleToken } from '../../marketplace/bundles'
import { acceptedRecall, reportActivityOf, reportCategory, reportText } from '../plugin-safety'
import { sentBytes } from '@shared/attachments'
import { THEME_PACKAGE_MAX_BYTES } from '@shared/themes'
import { CARD_LIMITS, isCardRef } from '@shared/market-cards'
import { SAVED_CARD_TABLE_LIMITS } from '@shared/reply-cards'
import {
  isValidAvatarPackId,
  isValidAvatarPackAvatarId,
  isAvatarPackImageMime,
} from '@shared/avatar-packs'
import { PLUGIN_SECRET_BYTES } from '@shared/plugins'
import { PLUGIN_REF_LIMITS } from '@shared/plugin-refs'
import type { ValidatorsOf } from './types'
import type { Platform } from '@shared/platform'

/** As many skills as the settings keep. */
const MAX_SKILL_ITEMS = 500
// The Marketplace's search, which the registry matches against server names.
const MARKET_QUERY_MIN = 3
const MARKET_QUERY_MAX = 100
// What a bundle's install form sends for its arguments: values by user_config key.
const BUNDLE_VALUES = 64
const BUNDLE_KEY = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/
const BUNDLE_VALUE_CHARS = 16_384

/** A version's icon or preview image, in full or, with a name after it, in a smaller size. */
const LISTING_IMAGE =
  /^\/api\/v1\/marketplace\/listings\/[A-Za-z0-9_-]+\/versions\/[A-Za-z0-9][A-Za-z0-9._~-]*\/(?:icon|preview)(?:\/[a-z]+)?$/

/** Whether a list or listing is wanted at once, with its pictures only named. */
function textOnly(o: Record<string, unknown>): { textOnly?: true } {
  return optionalFlag(o, 'textOnly') === true ? { textOnly: true } : {}
}

/** The changed tools a review window showed, each with the digest the host gave it. */
function cardRef(o: Record<string, unknown>): string {
  if (!isCardRef(o.ref)) throw invalidParams('ref must name a card as <author>/<card>')
  return o.ref
}

function shownTools(value: unknown): McpShownTool[] {
  if (!Array.isArray(value) || value.length > MAX_TOOLS_OFF) {
    throw invalidParams(`shown must be a list of at most ${MAX_TOOLS_OFF} tools`)
  }
  return value.map((item) => {
    const tool = fields(item)
    const digest = string(tool, 'digest', 64)
    if (!/^[0-9a-f]{64}$/.test(digest)) throw invalidParams('digest is not one of a tool')
    return { name: string(tool, 'name', 128), digest }
  })
}

/** Checks the parameters of the `mcp.*`, `market.*`, `avatarPacks.*`, `cards.*`, `botTemplates.*`, `plugins.*`, `star.*` methods. */
export function marketValidators(
  platform: Platform,
): ValidatorsOf<'mcp' | 'market' | 'avatarPacks' | 'cards' | 'botTemplates' | 'plugins' | 'star'> {
  return {
    'mcp.status': none,
    'mcp.retry': none,
    'mcp.rotateExternalToken': none,
    'market.catalog': marketRead,
    'market.search': (params) => {
      const query = fields(params).query
      const trimmed = typeof query === 'string' ? query.trim() : ''
      if (
        trimmed.length < MARKET_QUERY_MIN ||
        trimmed.length > MARKET_QUERY_MAX ||
        /\p{Cc}/u.test(trimmed)
      ) {
        throw invalidParams(
          `query must be ${MARKET_QUERY_MIN} to ${MARKET_QUERY_MAX} characters on one line`,
        )
      }
      return { query: trimmed }
    },
    'market.keys': none,
    'market.discoverMcp': none,
    'market.mcpTerminal': none,
    'market.mcpTerminalPlan': (params) => ({ target: terminalTarget(fields(params)) }),
    'market.mcpTerminalOn': (params) => {
      const o = fields(params)
      const planId = string(o, 'planId', 64)
      if (!/^[0-9a-f]{64}$/.test(planId)) throw invalidParams('planId is not a plan')
      return { target: terminalTarget(o), planId }
    },
    'market.mcpTerminalOffPlan': (params) => ({ target: terminalTarget(fields(params)) }),
    'market.mcpTerminalOff': (params) => ({ target: terminalTarget(fields(params)) }),
    'market.mcpTerminalDrift': (params) => ({ target: terminalTarget(fields(params)) }),
    'market.mcpTerminalResolve': (params) => {
      const o = fields(params)
      const choices = fields(o.choices)
      const out: Record<string, 'file' | 'kettu'> = {}
      const names = Object.keys(choices)
      if (names.length > 1000) throw invalidParams('choices names too many entries')
      for (const name of names) {
        const choice = choices[name]
        if (name.length > 256 || (choice !== 'file' && choice !== 'kettu')) {
          throw invalidParams('choices must map entry names to "file" or "kettu"')
        }
        out[name] = choice
      }
      return { target: terminalTarget(o), choices: out }
    },
    'market.mcpTerminalBackups': (params) => ({ target: terminalTarget(fields(params)) }),
    'market.mcpTerminalRestore': (params) => {
      const o = fields(params)
      const backupId = string(o, 'backupId', 64)
      if (!/^[0-9a-f-]{36}$/.test(backupId)) throw invalidParams('backupId is not a backup')
      return { target: terminalTarget(o), backupId }
    },
    'market.dismissMcpNotice': (params) => ({ id: string(fields(params), 'id', ID_CHARS) }),
    'market.importMcp': mcpChoices,
    'market.previewMcp': (params) => ({ text: string(fields(params), 'text', 131072) }),
    'market.addMcp': mcpChoices,
    'market.checkMcp': (params) => ({ serverId: libraryServerId(fields(params)) }),
    'market.mcpChecks': none,
    'market.connect': (params) => {
      const o = fields(params)
      const openOnHost = optionalFlag(o, 'openOnHost')
      return {
        serverId: marketServerId(o),
        ...(openOnHost === undefined ? {} : { openOnHost }),
      }
    },
    'market.openConnect': (params) => {
      const loginId = string(fields(params), 'loginId', ID_CHARS)
      if (!/^[0-9a-f-]{36}$/.test(loginId)) throw invalidParams('loginId is not a login of Connect')
      return { loginId }
    },
    'market.detectSignIn': (params) => {
      const o = fields(params)
      return { url: serverUrl(o), headers: probeHeaders(o.headers) }
    },
    'market.cancelConnect': (params) => {
      const loginId = string(fields(params), 'loginId', ID_CHARS)
      if (!/^[0-9a-f-]{36}$/.test(loginId)) throw invalidParams('loginId is not a login of Connect')
      return { loginId }
    },
    'market.disconnect': (params) => ({ serverId: marketServerId(fields(params)) }),
    'market.connections': none,
    'market.mcpInsight': (params) => {
      if (params === undefined || params === null) return {}
      const o = fields(params)
      return o.serverId === undefined ? {} : { serverId: libraryServerId(o) }
    },
    'market.mcpInstances': (params) => ({ serverId: libraryServerId(fields(params)) }),
    'market.mcpCalls': mcpCallQuery,
    'market.mcpLogs': (params) => ({ serverId: libraryServerId(fields(params)) }),
    'market.mcpToolChanges': none,
    'market.mcpToolDiff': (params) => ({ serverId: libraryServerId(fields(params)) }),
    'market.acceptMcpTools': (params) => {
      const o = fields(params)
      const names = o.names
      if (!Array.isArray(names) || names.length > MAX_TOOLS_OFF) {
        throw invalidParams(`names must be a list of at most ${MAX_TOOLS_OFF} tool names`)
      }
      for (const name of names) {
        if (typeof name !== 'string' || name.length === 0 || name.length > 128) {
          throw invalidParams('names must hold tool names of 1 to 128 characters')
        }
      }
      const accepted = { serverId: libraryServerId(o), names: [...new Set(names as string[])] }
      return o.shown === undefined ? accepted : { ...accepted, shown: shownTools(o.shown) }
    },
    'market.mcpStop': (params) => {
      const o = fields(params)
      const instance = string(o, 'instance', 32)
      if (!/^i\d+$/.test(instance)) throw invalidParams('instance is not an instance id')
      return { serverId: libraryServerId(o), instance }
    },
    'market.ownPlugins': (params) => {
      const refresh = optionalFlag(
        params === undefined || params === null ? {} : fields(params),
        'refresh',
      )
      return refresh === undefined ? {} : { refresh }
    },
    'market.skills': marketRead,
    'market.skillRepository': (params) => {
      const o = fields(params)
      const id = string(o, 'id', ID_CHARS)
      if (!skillRepositoryId(id)) throw invalidParams('id is not a repository such as owner/repo')
      const refresh = optionalFlag(o, 'refresh')
      return { id, ...(refresh === undefined ? {} : { refresh }) }
    },
    'market.addSkill': (params) => ({ source: skillSource(fields(params).source, platform) }),
    'market.cancelAddSkill': (params) => ({ id: string(fields(params), 'id', ID_CHARS) }),
    'market.skillFiles': (params) => {
      const o = fields(params)
      const id = string(o, 'id', ID_CHARS)
      const kind = o.kind
      if (kind !== undefined && kind !== 'installed' && kind !== 'builtin' && kind !== 'local') {
        throw invalidParams('kind must be installed, builtin or local')
      }
      const path = o.path !== undefined ? absolutePath(o, 'path', platform) : undefined
      return {
        id,
        ...(kind !== undefined ? { kind } : {}),
        ...(path !== undefined ? { path } : {}),
      }
    },
    'market.reloadSkill': (params) => ({ id: string(fields(params), 'id', ID_CHARS) }),
    'market.localSkillSources': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      if (o.ids === undefined) return {}
      if (!Array.isArray(o.ids) || o.ids.length > MAX_SKILL_ITEMS) {
        throw invalidParams(`ids must be a list of at most ${MAX_SKILL_ITEMS} skill ids`)
      }
      return { ids: o.ids.map((id) => string({ id }, 'id', ID_CHARS)) }
    },
    'market.syncLocalSkills': (params) => {
      const { items } = fields(params)
      if (!Array.isArray(items) || items.length === 0 || items.length > MAX_SKILL_ITEMS) {
        throw invalidParams(`items must be a list of 1 to ${MAX_SKILL_ITEMS} skills`)
      }
      const seen = new Set<string>()
      return {
        items: items.map((raw: unknown) => {
          const o = fields(raw)
          const id = string(o, 'id', ID_CHARS)
          if (seen.has(id)) throw invalidParams('items must name each skill once')
          seen.add(id)
          const confirmed = optionalString(o, 'confirmed', 64)
          if (confirmed !== undefined && !/^[0-9a-f]{64}$/.test(confirmed)) {
            throw invalidParams('confirmed must be a digest')
          }
          return { id, ...(confirmed !== undefined ? { confirmed } : {}) }
        }),
      }
    },
    'market.previewLocalSkill': (params) => ({
      path: absolutePath(fields(params), 'path', platform),
    }),
    'market.importExternalSkill': (params) => {
      const o = fields(params)
      const path = absolutePath(o, 'path', platform)
      let agents: 'all' | AgentId[] | undefined
      if (o.agents !== undefined) {
        if (o.agents === 'all') {
          agents = 'all'
        } else if (Array.isArray(o.agents) && o.agents.length <= 64) {
          const list: AgentId[] = []
          for (const item of o.agents) {
            if (typeof item !== 'string' || !isAgentId(item)) {
              throw invalidParams('agents must contain known agent ids')
            }
            list.push(item)
          }
          agents = [...new Set(list)]
        } else {
          throw invalidParams('agents must be "all" or a list of agent ids')
        }
      }
      const conflict = o.conflict
      if (
        conflict !== undefined &&
        conflict !== 'check' &&
        conflict !== 'replace' &&
        conflict !== 'rename'
      ) {
        throw invalidParams('conflict must be check, replace or rename')
      }
      const newName = optionalString(o, 'newName', 64)
      if (newName !== undefined && skillNameProblem(newName) !== null) {
        throw invalidParams('newName must be a valid skill name')
      }
      return {
        path,
        ...(agents !== undefined ? { agents } : {}),
        ...(conflict !== undefined ? { conflict: conflict as ExternalSkillConflictStrategy } : {}),
        ...(newName !== undefined ? { newName } : {}),
      }
    },
    'market.checkSkillUpdates': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      if (o.ids === undefined) return {}
      if (!Array.isArray(o.ids) || o.ids.length > 200) {
        throw invalidParams('ids must be a list of at most 200 skill ids')
      }
      const ids: string[] = []
      for (const raw of o.ids) {
        if (typeof raw !== 'string' || raw.length === 0 || raw.length > ID_CHARS) {
          throw invalidParams('ids must contain valid skill ids')
        }
        ids.push(raw)
      }
      return { ids: [...new Set(ids)] }
    },
    'market.skillUsage': none,
    'market.rollBackSkill': (params) => ({ id: string(fields(params), 'id', ID_CHARS) }),
    'market.restoreSkill': (params) => ({ id: string(fields(params), 'id', ID_CHARS) }),
    'market.builtinSkills': none,
    'market.skillTerminal': none,
    'market.setSkillTerminal': (params) => {
      const o = fields(params)
      if (typeof o.on !== 'boolean') throw invalidParams('on must be a boolean')
      return { agentId: agentId(o), on: o.on }
    },
    'market.commandsAndRoles': none,
    'market.answerMcpChange': (params) => {
      const o = fields(params)
      if (o.decision !== 'confirm' && o.decision !== 'decline') {
        throw invalidParams('decision must be confirm or decline')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
    'market.undoMcpChange': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'market.answerExtensionChange': (params) => {
      const o = fields(params)
      if (o.decision !== 'confirm' && o.decision !== 'decline') {
        throw invalidParams('decision must be confirm or decline')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
    'market.undoExtensionChange': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'market.answerPublish': (params) => {
      const o = fields(params)
      if (o.decision !== 'confirm' && o.decision !== 'later') {
        throw invalidParams('decision must be confirm or later')
      }
      if (o.visibility !== undefined && !PUBLISH_VISIBILITIES.includes(o.visibility as never)) {
        throw invalidParams('visibility must be public, link or private')
      }
      if (
        o.notes !== undefined &&
        (typeof o.notes !== 'string' || o.notes.length > LISTING_NOTES_CHARS)
      ) {
        throw invalidParams(`notes must be a string of at most ${LISTING_NOTES_CHARS} characters`)
      }
      const handle = optionalString(o, 'handle', 32)
      if (handle !== undefined && !HANDLE.test(handle)) {
        throw invalidParams('handle must be lowercase letters, digits and hyphens')
      }
      const listing = o.listing === undefined ? undefined : publishListingText(o.listing)
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
        ...(o.visibility !== undefined ? { visibility: o.visibility as PublishVisibility } : {}),
        ...(o.notes !== undefined ? { notes: o.notes as string } : {}),
        ...publishFixes(o),
        ...(handle !== undefined ? { handle } : {}),
        ...(listing !== undefined ? { listing } : {}),
      }
    },
    'market.publishDrafts': none,
    'market.discardPublishDraft': (params) => ({ id: string(fields(params), 'id', ID_CHARS) }),
    'market.saveDraftEdits': (params) => {
      const o = fields(params)
      const path = absolutePath(o, 'path', platform)
      const listing = o.listingId === null ? null : listingId(fields({ id: o.listingId }))
      const m = fields(o.manifest)
      if (!isPublishableKind(m.kind)) throw invalidParams('manifest.kind is not a publishable kind')
      const manifest = {
        slug: string(m, 'slug', 64),
        name: string(m, 'name', LISTING_NAME_CHARS * 4),
        kind: m.kind,
        description: optionalString(m, 'description', LISTING_DESCRIPTION_CHARS * 4) ?? '',
        version: listingVersion(m),
      }
      const edits = parseDraftEdits(o.edits)
      if (!edits) throw invalidParams('edits are not the publish page’s edits')
      return { path, listingId: listing, manifest, edits }
    },
    'market.community': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      const q = optionalString(o, 'q', MARKET_QUERY_MAX)?.trim()
      if (q !== undefined && /\p{Cc}/u.test(q)) throw invalidParams('q must be on one line')
      const kind = o.kind
      if (kind !== undefined && !isPublishableKind(kind)) {
        throw invalidParams(`kind must be one of ${PUBLISHABLE_KINDS.join(', ')}`)
      }
      const cursor = optionalString(o, 'cursor', 256)
      if (cursor !== undefined && !DIRECTORY_CURSOR.test(cursor)) {
        throw invalidParams('cursor must be one the directory gave')
      }
      const category = optionalString(o, 'category', 64)?.trim()
      if (category !== undefined && !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(category)) {
        throw invalidParams('category must be letters, digits, hyphens or underscores')
      }
      const publisher = optionalString(o, 'publisher', 64)?.trim()
      if (publisher !== undefined && !HANDLE.test(publisher)) {
        throw invalidParams('publisher must be a valid publisher handle')
      }
      const sort = o.sort
      if (
        sort !== undefined &&
        sort !== 'popular' &&
        sort !== 'recent' &&
        sort !== 'official' &&
        sort !== 'tips'
      ) {
        throw invalidParams('sort must be popular, recent, official or tips')
      }
      const runtimeTier = o.runtimeTier
      if (
        runtimeTier !== undefined &&
        runtimeTier !== 1 &&
        runtimeTier !== 2 &&
        runtimeTier !== 3
      ) {
        throw invalidParams('runtimeTier must be 1, 2 or 3')
      }
      const refresh = optionalFlag(o, 'refresh')
      return {
        ...(q ? { q } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(category ? { category } : {}),
        ...(publisher ? { publisher } : {}),
        ...(sort !== undefined ? { sort: sort as MarketDirectorySort } : {}),
        ...(runtimeTier !== undefined ? { runtimeTier: runtimeTier as MarketRuntimeTier } : {}),
        ...(cursor ? { cursor } : {}),
        ...(refresh !== undefined ? { refresh } : {}),
        ...textOnly(o),
      }
    },
    'market.communityListing': (params) => {
      const o = fields(params)
      return { id: listingId(o), ...textOnly(o) }
    },
    'market.communityTexts': (params) => {
      const { items } = fields(params)
      if (!Array.isArray(items) || items.length > COMMUNITY_TEXTS_MAX) {
        throw invalidParams(`items must be at most ${COMMUNITY_TEXTS_MAX} listings`)
      }
      return {
        items: items.map((item: unknown) => {
          const o = fields(item)
          return { id: listingId(o), version: listingVersion(o) }
        }),
      }
    },
    'market.people': (params) => {
      const o = fields(params)
      const call = marketPeopleCallOf(o.call)
      if (call === null) throw invalidParams('call must be one the Marketplace knows')
      return { call, ...textOnly(o) }
    },
    'market.sharedListing': (params) => {
      const address = marketplaceAddress(fields(params).address)
      if (address === null) throw invalidParams('address must name a Marketplace listing')
      return { address }
    },
    'market.communityNeeds': (params) => ({ id: listingId(fields(params)) }),
    'market.communityFeatured': (params) => {
      const { refresh } = marketRead(params)
      return {
        ...(refresh === undefined ? {} : { refresh }),
        ...textOnly(params === undefined || params === null ? {} : fields(params)),
      }
    },
    'market.communityWorkflow': (params) => ({ id: listingId(fields(params)) }),
    'market.communityInstalled': (params) => {
      const refresh = optionalFlag(
        params === undefined || params === null ? {} : fields(params),
        'refresh',
      )
      return refresh === undefined ? {} : { refresh }
    },
    'market.addCommunityWorkflow': (params) => {
      const o = fields(params)
      const approve = optionalFlag(o, 'approve')
      return { id: listingId(o), ...(approve !== undefined ? { approve } : {}) }
    },
    'market.translateListing': (params) => {
      const o = fields(params)
      const text = string(o, 'text', THOUGHT_TRANSLATE_MAX_CHARS)
      if (text.trim() === '') throw invalidParams(t('validate.empty', { key: 'text' }))
      return { text, language: languageTag(o) }
    },
    'market.reportCommunity': (params) => {
      const o = fields(params)
      return {
        id: listingId(o),
        message: reportText(o, 'message'),
        ...(o.category === undefined ? {} : { category: reportCategory(o) }),
        ...reportActivityOf(o),
      }
    },
    'market.bundlePrepare': (params) => ({ id: listingId(fields(params)) }),
    'market.bundlePrepareLocal': (params) => ({
      path: absolutePath(fields(params), 'path', platform),
    }),
    'market.bundleCommit': (params) => {
      const o = fields(params)
      if (!bundleToken(o.token)) throw invalidParams('token must name a staged bundle')
      const values = o.values
      if (typeof values !== 'object' || values === null || Array.isArray(values)) {
        throw invalidParams('values must be an object')
      }
      const entries = Object.entries(values)
      if (entries.length > BUNDLE_VALUES) throw invalidParams('values has too many entries')
      for (const [key, value] of entries) {
        if (!BUNDLE_KEY.test(key)) throw invalidParams('values must be keyed by user_config keys')
        if (
          typeof value !== 'string' ||
          value.length > BUNDLE_VALUE_CHARS ||
          value.includes('\0')
        ) {
          throw invalidParams(
            `values.${key} must be a string of at most ${BUNDLE_VALUE_CHARS} characters`,
          )
        }
      }
      return { token: o.token, values: Object.fromEntries(entries) as Record<string, string> }
    },
    'market.bundleCancel': (params) => {
      const o = fields(params)
      if (!bundleToken(o.token)) throw invalidParams('token must name a staged bundle')
      return { token: o.token }
    },
    'market.account': none,
    'market.published': none,
    'market.setPublisher': (params) => {
      const handle = publisherHandle(fields(params), 'handle')
      if (handle === undefined) throw invalidParams('handle must be a string')
      return { handle }
    },
    'market.updateListing': (params) => {
      const o = fields(params)
      return { id: listingId(o), change: listingChange(o.change) }
    },
    'market.uploadScreenshot': (params) => {
      const o = fields(params)
      return { id: listingId(o), ...screenshotUpload(o) }
    },
    'market.screenshot': (params) => {
      const shot = fields(fields(params).shot)
      const url = string(shot, 'url', 1024)
      if (
        !/^\/api\/v1\/marketplace\/listings\/[A-Za-z0-9_-]+\/screenshots\/[0-9a-f]{64}$/.test(
          url,
        ) &&
        !LISTING_IMAGE.test(url)
      ) {
        throw invalidParams('shot.url is not a picture of a listing')
      }
      const sha256 = string(shot, 'sha256', 64)
      if (!/^[0-9a-f]{64}$/.test(sha256)) throw invalidParams('shot.sha256 is not a SHA-256')
      if (!MARKET_ICON_TYPES.includes(shot.type as MarketIconType)) {
        throw invalidParams('shot.type must be image/png, image/jpeg or image/webp')
      }
      return { shot: { url, sha256, type: shot.type as MarketIconType } }
    },
    'market.writeListingText': (params) => {
      const o = fields(params)
      const locale = string(o, 'locale', 35)
      if (!LOCALE_CODE.test(locale)) throw invalidParams('locale must be a language code')
      return { id: listingId(o), locale, text: listingTextWrite(o.text) }
    },
    'market.withdrawVersion': (params) => {
      const o = fields(params)
      return { id: listingId(o), version: listingVersion(o) }
    },
    'market.deleteListing': (params) => ({ id: listingId(fields(params)) }),
    'market.versionFiles': (params) => {
      const o = fields(params)
      return { id: listingId(o), version: listingVersion(o) }
    },
    'market.checkFolder': (params) => {
      const o = fields(params)
      const draftId = optionalString(o, 'draftId', ID_CHARS)
      return {
        path: absolutePath(o, 'path', platform),
        ...(draftId !== undefined ? { draftId } : {}),
      }
    },
    'market.inspectGithub': (params) => {
      const o = fields(params)
      const url = string(o, 'url', URL_CHARS)
      if (url.includes('\0')) throw invalidParams('url contains a NUL character')
      return { url }
    },
    'market.inspectLocal': (params) => ({ path: absolutePath(fields(params), 'path', platform) }),
    'market.releaseLocal': (params) => ({ path: absolutePath(fields(params), 'path', platform) }),
    'market.installGithubTheme': (params) => {
      const o = fields(params)
      const url = string(o, 'url', URL_CHARS)
      if (url.includes('\0')) throw invalidParams('url contains a NUL character')
      if (o.use !== undefined && typeof o.use !== 'boolean') {
        throw invalidParams('use must be a boolean')
      }
      return { url, ...(o.use !== undefined ? { use: o.use } : {}) }
    },
    'market.installLocalTheme': (params) => {
      const o = fields(params)
      if (o.use !== undefined && typeof o.use !== 'boolean') {
        throw invalidParams('use must be a boolean')
      }
      return {
        path: absolutePath(o, 'path', platform),
        ...(o.use !== undefined ? { use: o.use } : {}),
      }
    },
    'market.localThemes': none,
    'market.checkGithubPublish': (params) => {
      const o = fields(params)
      const url = string(o, 'url', URL_CHARS)
      if (url.includes('\0')) throw invalidParams('url contains a NUL character')
      let subpath: string | undefined
      if (o.subpath !== undefined) {
        if (typeof o.subpath !== 'string' || o.subpath.length > 512) {
          throw invalidParams('subpath must be a string of at most 512 characters')
        }
        if (
          o.subpath.includes('\0') ||
          o.subpath.includes('\\') ||
          o.subpath.startsWith('/') ||
          o.subpath.split('/').some((part) => part === '..')
        ) {
          throw invalidParams('subpath contains an unsafe path segment')
        }
        subpath = o.subpath
      }
      const commit = optionalString(o, 'commit', 40)
      if (commit !== undefined && !/^[0-9a-f]{40}$/.test(commit)) {
        throw invalidParams('commit must be a full commit id')
      }
      if (o.follow !== undefined && o.follow !== 'release' && o.follow !== 'branch') {
        throw invalidParams('follow must be release or branch')
      }
      return {
        url,
        ...(o.follow !== undefined ? { follow: o.follow } : {}),
        ...(subpath !== undefined ? { subpath } : {}),
        ...(commit !== undefined ? { commit } : {}),
      }
    },
    'market.githubAccess': (params) => {
      const repository = string(fields(params), 'repository', 201)
      if (!/^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(repository)) {
        throw invalidParams('repository must be owner/repo')
      }
      return { repository }
    },
    'market.claimListing': (params) => ({ id: listingId(fields(params)) }),
    'market.createSourceDraft': (params) => ({ id: listingId(fields(params)) }),
    'market.checkSourceDraft': sourceDraft,
    'market.dismissSourceDraft': sourceDraft,
    'market.unpinField': (params) => {
      const o = fields(params)
      const path = string(o, 'path', 64)
      if (!PIN_PATH.test(path)) throw invalidParams('path must name a field of a listing')
      return { id: listingId(o), path }
    },
    'market.checkZipPublish': (params) => {
      const o = fields(params)
      const fileName = string(o, 'fileName', 256)
      if (fileName.includes('\0') || fileName.includes('/') || fileName.includes('\\')) {
        throw invalidParams('fileName must be a plain file name')
      }
      const dataBase64 = string(o, 'dataBase64', sentBytes(THEME_PACKAGE_MAX_BYTES))
      return { fileName, dataBase64 }
    },
    'market.discardPublishStaging': (params) => ({
      path: absolutePath(fields(params), 'path', platform),
    }),
    'market.convertFolder': (params) => ({ path: absolutePath(fields(params), 'path', platform) }),
    'market.convertListing': (params) => ({ id: listingId(fields(params)) }),
    'market.writeListing': (params) => {
      const o = fields(params)
      const path = absolutePath(o, 'path', platform)
      const name = string(o, 'name', LISTING_NAME_CHARS)
      const description = string(o, 'description', LISTING_DESCRIPTION_CHARS)
      const code = (key: string): string => {
        const value = string(o, key, 35)
        if (!LOCALE_CODE.test(value)) throw invalidParams(`${key} must be a language code`)
        return value
      }
      if (o.task === 'readme') {
        return { task: 'readme', path, name, description, language: code('language') }
      }
      if (o.task !== 'category') throw invalidParams('task must be category or readme')
      const categories = o.categories
      if (
        !Array.isArray(categories) ||
        categories.length === 0 ||
        categories.length > 40 ||
        !categories.every(
          (item) => typeof item === 'string' && item.length <= 40 && CATEGORY_SLUG.test(item),
        )
      ) {
        throw invalidParams('categories must be a list of at most 40 category slugs')
      }
      return { task: 'category', path, name, description, categories: categories as string[] }
    },
    'market.publishFolder': (params) => {
      const o = fields(params)
      const draftId = optionalString(o, 'draftId', ID_CHARS)
      if (o.visibility !== undefined && !PUBLISH_VISIBILITIES.includes(o.visibility as never)) {
        throw invalidParams('visibility must be public, link or private')
      }
      if (
        o.notes !== undefined &&
        (typeof o.notes !== 'string' || o.notes.length > LISTING_NOTES_CHARS)
      ) {
        throw invalidParams(`notes must be a string of at most ${LISTING_NOTES_CHARS} characters`)
      }
      const handle = publisherHandle(o, 'handle')
      const listing = o.listing === undefined ? undefined : publishListingText(o.listing)
      return {
        path: absolutePath(o, 'path', platform),
        ...(draftId !== undefined ? { draftId } : {}),
        ...(o.visibility !== undefined ? { visibility: o.visibility as PublishVisibility } : {}),
        ...(o.notes !== undefined ? { notes: o.notes as string } : {}),
        ...publishFixes(o),
        ...(o.version !== undefined ? { version: listingVersion(o) } : {}),
        ...(handle !== undefined ? { handle } : {}),
        ...(listing !== undefined ? { listing } : {}),
      }
    },
    'cards.list': (params) => {
      if (params !== undefined && params !== null) fields(params)
      return undefined
    },
    'cards.page': (params) => {
      const o = fields(params)
      if (o.waiting !== undefined && typeof o.waiting !== 'boolean') {
        throw invalidParams('waiting must be true or false')
      }
      return { ref: cardRef(o), ...(o.waiting === true ? { waiting: true } : {}) }
    },
    'cards.keep': (params) => {
      const o = fields(params)
      const word = (key: 'name' | 'description', most: number) =>
        o[key] === undefined ? {} : { [key]: string(o, key, most) }
      return {
        ref: cardRef(o),
        ...word('name', CARD_LIMITS.nameChars),
        ...word('description', CARD_LIMITS.descriptionChars),
      }
    },
    'cards.drop': (params) => ({ ref: cardRef(fields(params)) }),
    'cards.preview': (params) => ({ id: string(fields(params), 'id', 64) }),
    'cards.installFolder': (params) => ({ path: absolutePath(fields(params), 'path', platform) }),
    'cards.installMarketplace': (params) => ({ id: string(fields(params), 'id', 64) }),
    'cards.setEnabled': (params) => {
      const o = fields(params)
      if (typeof o.enabled !== 'boolean') throw invalidParams('enabled must be true or false')
      return { ref: cardRef(o), enabled: o.enabled }
    },
    'cards.remove': (params) => ({ ref: cardRef(fields(params)) }),
    'cards.saveArtifact': (params) => {
      const o = fields(params)
      const title = optionalString(o, 'title', 200)
      let source: string | undefined
      if (o.source !== undefined) {
        if (typeof o.source !== 'string' || o.source.length > 512 * 1024) {
          throw invalidParams('source must be a string of at most 524288 characters')
        }
        source = o.source
      }
      let table: { head: string[]; rows: string[][] } | undefined
      if (o.table !== undefined) {
        const { maxCols: colLimit, maxRows, maxCells, maxBudget } = SAVED_CARD_TABLE_LIMITS
        const t = fields(o.table)
        if (!Array.isArray(t.head) || t.head.length === 0 || t.head.length > colLimit) {
          throw invalidParams('table.head must be a non-empty list of column headers')
        }
        if (!Array.isArray(t.rows) || t.rows.length > maxRows) {
          throw invalidParams('table.rows must be a list of rows')
        }
        const totalRows = t.rows.length + 1
        let maxCols = t.head.length
        if (maxCols * totalRows > maxCells) {
          throw invalidParams('table has too many cells')
        }
        let cells = 0
        let budget = 4
        const head = t.head.map((cell) => {
          if (typeof cell !== 'string') throw invalidParams('table.head cells must be strings')
          cells++
          budget += cell.length + 4
          if (cells > maxCells) throw invalidParams('table has too many cells')
          if (budget > maxBudget) throw invalidParams('table exceeds size limit')
          return cell
        })
        const rows = t.rows.map((row) => {
          if (!Array.isArray(row) || row.length > colLimit) {
            throw invalidParams('table.rows entries must be lists of cell strings')
          }
          if (row.length > maxCols) {
            maxCols = row.length
            if (maxCols * totalRows > maxCells) {
              throw invalidParams('table has too many cells')
            }
          }
          budget += 4
          if (budget > maxBudget) throw invalidParams('table exceeds size limit')
          return row.map((cell) => {
            if (typeof cell !== 'string') throw invalidParams('table.rows cells must be strings')
            cells++
            budget += cell.length + 4
            if (cells > maxCells) throw invalidParams('table has too many cells')
            if (budget > maxBudget) throw invalidParams('table exceeds size limit')
            return cell
          })
        })
        table = { head, rows }
      }
      if ((source === undefined || source === '') && table === undefined) {
        throw invalidParams('source or table must be provided')
      }
      return {
        sessionId: sessionId(o),
        name: string(o, 'name', 120),
        ...(source !== undefined ? { source } : {}),
        ...(table !== undefined ? { table } : {}),
        ...(title !== undefined ? { title } : {}),
      }
    },
    'botTemplates.list': (params) => {
      if (params !== undefined && params !== null) fields(params)
      return undefined
    },
    'botTemplates.preview': (params) => ({ id: string(fields(params), 'id', 64) }),
    'botTemplates.installMarketplace': (params) => ({ id: string(fields(params), 'id', 64) }),
    'botTemplates.installFolder': (params) => ({
      path: absolutePath(fields(params), 'path', platform),
    }),
    'botTemplates.remove': (params) => ({ id: string(fields(params), 'id', 64) }),
    'botTemplates.exportFromBot': (params) => {
      const o = fields(params)
      return {
        botId: string(o, 'botId', ID_CHARS),
        targetDir: absolutePath(o, 'targetDir', platform),
      }
    },
    'botTemplates.preparePublishFromBot': (params) => ({
      botId: string(fields(params), 'botId', ID_CHARS),
    }),
    'avatarPacks.list': (params) => {
      if (params !== undefined && params !== null) fields(params)
      return undefined
    },
    'avatarPacks.installFolder': (params) => {
      const o = fields(params)
      const folderPath = string(o, 'path', PATH_CHARS)
      if (!folderPath.trim() || folderPath.includes('\0')) {
        throw invalidParams('path must be a non-empty folder path')
      }
      return { path: folderPath }
    },
    'avatarPacks.installMarketplace': (params) => ({
      id: string(fields(params), 'id', 64),
    }),
    'avatarPacks.remove': (params) => ({
      id: string(fields(params), 'id', 64),
    }),
    'avatarPacks.asset': (params) => {
      const o = fields(params)
      return {
        packId: string(o, 'packId', 64),
        path: string(o, 'path', 256),
      }
    },
    'avatarPacks.readAvatar': (params) => {
      const o = fields(params)
      const packId = string(o, 'packId', 64)
      if (!isValidAvatarPackId(packId)) {
        throw invalidParams('Invalid avatar pack id')
      }
      const avatarId = string(o, 'avatarId', 64)
      if (!isValidAvatarPackAvatarId(avatarId)) {
        throw invalidParams('Invalid avatar id')
      }
      return { packId, avatarId }
    },
    'avatarPacks.previewAsset': (params) => {
      const o = fields(params)
      const asset = fields(o.asset)
      const url = string(asset, 'url', 1024)
      const sha256 = string(asset, 'sha256', 64)
      const type = string(asset, 'type', 32)
      if (!isAvatarPackImageMime(type)) {
        throw invalidParams('asset.type must be image/png, image/webp, or image/svg+xml')
      }
      if (!/^[0-9a-f]{64}$/i.test(sha256)) {
        throw invalidParams('asset.sha256 must be a 64-character hex digest')
      }
      return { asset: { url, sha256, type } }
    },
    'plugins.list': none,
    'plugins.inspect': (params) => ({ source: pluginSource(fields(params).source, platform) }),
    'plugins.install': (params) => ({ ...pluginInstall(params), ...acceptedRecall(params) }),
    'plugins.discard': pluginToken,
    'plugins.uninstall': (params) => {
      const { pluginId } = installedPlugin(params)
      const { undoable } = fields(params)
      if (undoable !== undefined && typeof undoable !== 'boolean') {
        throw invalidParams('undoable must be a boolean')
      }
      return undoable === undefined ? { pluginId } : { pluginId, undoable }
    },
    'plugins.restore': installedPlugin,
    'plugins.setEnabled': (params) => ({
      ...installedPlugin(params),
      enabled: flag(fields(params), 'enabled'),
      ...acceptedRecall(params),
    }),
    'plugins.setSetting': (params) => {
      const o = fields(params)
      const value = pluginSettingValue(o.value)
      return { ...installedPlugin(params), key: pluginSettingKey(o), value }
    },
    'plugins.setSecret': (params) => {
      const o = fields(params)
      const value = o.value ?? null
      if (value !== null && typeof value !== 'string') {
        throw invalidParams('value must be a text, or null to clear the secret')
      }
      if (value !== null && Buffer.byteLength(value) > PLUGIN_SECRET_BYTES) {
        throw invalidParams(t('validate.tooLong', { key: 'value', max: PLUGIN_SECRET_BYTES }))
      }
      if (value === '') throw invalidParams(t('validate.empty', { key: 'value' }))
      return { ...installedPlugin(params), key: pluginSettingKey(o), value }
    },
    'plugins.setChannelKinds': pluginChannelKinds,
    'plugins.setToolAgents': pluginToolAgents,
    'plugins.setControls': pluginControls,
    'plugins.setListenLan': pluginListenLan,
    'plugins.reload': installedPlugin,
    'plugins.checkUpdates': (params) =>
      params === undefined || params === null || fields(params).pluginId === undefined
        ? {}
        : installedPlugin(params),
    'plugins.applyUpdate': installedPlugin,
    'plugins.declineUpdate': installedPlugin,
    'plugins.restoreUpdate': installedPlugin,
    'plugins.rollBack': installedPlugin,
    'plugins.startProgram': installedPlugin,
    'plugins.viewData': (params) => pluginViewData(params, platform),
    'plugins.viewAction': (params) => pluginViewAction(params, platform),
    'plugins.frameOpen': (params) => pluginFrameOpen(params, platform),
    'plugins.frameSay': pluginFrameSay,
    'plugins.frameLog': (params) => {
      const o = fields(params)
      return { frame: frameId(o), text: string(o, 'text', PLUGIN_FRAME_LIMITS.logChars) }
    },
    'plugins.frameClose': (params) => ({ frame: frameId(fields(params)) }),
    'plugins.actionRun': (params) => pluginActionRun(params, platform),
    'plugins.slotRun': (params) => pluginSlotRun(params, platform),
    'plugins.slotItems': pluginSlotItems,
    'plugins.placed': pluginsPlaced,
    'plugins.slotSearch': pluginSlotSearch,
    'plugins.slotExport': pluginSlotExport,
    'plugins.badges': none,
    'plugins.refs': none,
    'plugins.mentionSearch': (params) => {
      const o = fields(params)
      const query = o.query
      if (typeof query !== 'string' || query.length > PLUGIN_REF_LIMITS.query) {
        throw invalidParams(`query must be text of at most ${PLUGIN_REF_LIMITS.query} characters`)
      }
      return {
        ...installedPlugin(params),
        source: refId(o, 'source'),
        query,
        ...asker(params),
      }
    },
    'plugins.linkCard': (params) => {
      const o = fields(params)
      return {
        ...installedPlugin(params),
        link: refId(o, 'link'),
        url: string(o, 'url', URL_CHARS),
        ...asker(params),
      }
    },
    'plugins.resources': (params) => {
      const { kind } = fields(params)
      if (kind !== 'commands' && kind !== 'roles' && kind !== 'themes' && kind !== 'templates') {
        throw invalidParams('kind must be commands, roles, themes or templates')
      }
      return { kind }
    },
    'plugins.templates': none,
    'plugins.logs': installedPlugin,
    'plugins.clearLogs': installedPlugin,
    'plugins.activity': installedPlugin,
    'plugins.clearActivity': installedPlugin,
    'plugins.report': (params) => {
      const o = fields(params)
      return {
        ...installedPlugin(params),
        category: reportCategory(o),
        reason: reportText(o, 'reason'),
        ...reportActivityOf(o),
      }
    },
    'plugins.pendingProjectAdds': none,
    'plugins.answerProjectAdd': (params) => {
      const o = fields(params)
      return { requestId: string(o, 'requestId', ID_CHARS), allow: flag(o, 'allow') }
    },
    'star.state': none,
    'star.add': none,
    'star.dismiss': none,
    'star.opened': none,
  }
}
