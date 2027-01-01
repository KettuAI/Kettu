import {
  fields,
  absolutePath,
  optionalFlag,
  string,
  ID_CHARS,
  agentId,
  none,
  sessionId,
  optionalString,
  optionalLanguageTag,
  optionalRequestId,
  type Fields,
  harnessIdField,
  agentIdField,
  ACP_ID_CHARS,
  TEXT_CHARS,
  position,
  languageTag,
  nonNegInt,
  PATH_CHARS,
  count,
  flag,
} from '../fields'
import {
  AGENT_INBOX_LIMITS,
  isSafeAgentInboxUrl,
  validateAgentInboxContext,
  validateAgentInboxLink,
  validateAgentInboxNotDone,
  validateAgentInboxSuggestions,
  validateAgentInboxTitle,
} from '@shared/agent-inbox'
import { parseBotToolSet } from '@shared/bot-tools'
import type { AutoArchiveSummaryPayload } from '@shared/session-auto-archive'
import {
  type HostParams,
  MAX_ARCHIVED_LIST_LIMIT,
  THOUGHT_TRANSLATE_MAX_CHARS,
  type SessionPinScope,
  isSessionPinScope,
} from '@shared/agent-host'
import { MAX_UNREADABLE_ID_CHARS, MAX_UNREADABLE_SEEN } from '@shared/unreadable'
import { invalidParams } from '../../errors'
import { t } from '../../i18n'
import {
  configValues,
  stepAllowedPaths,
  promptContent,
  validateImportReplica,
  optionalSwitchRole,
  sideImages,
  permissionResponseParams,
  HASH,
} from '../sessions'
import { validateOptionalSessionProvider } from '../../providers/agent-validate'
import { isPermissionScope } from '@shared/routines'
import {
  type WorkflowPermissionMode,
  isWorkflowPermissionMode,
  type ModeRank,
} from '@shared/permission-modes'
import { MAX_STEP_ALLOWED_PATHS, MAX_CHECKED_STEP_PATHS } from '@shared/workflow'
import {
  isBotSessionRef,
  BOT_MAX_AUTHORIZED_ROOTS,
  isBotWorkVisibility,
  type BotTargetAccessDecision,
  type BotHostProjectMode,
  isBotHostProjectMode,
  BOT_MAX_TARGETS,
} from '@shared/bots'
import { parseCommentBatchMessage, type CommentBatchMessage } from '@shared/artifact-comments'
import {
  type FromSession,
  parseFromSession,
  type AgentId,
  isAgentId,
  isQueuedComments,
  QUEUED_COMMENTS_TEXT,
  type ProblemReportOutcome,
} from '@shared/thread'
import type { RemoteStarterRef } from '@shared/host-dispatch'
import { IDLE_ARCHIVE_DAYS, isIdleArchiveDays } from '@shared/idle-archive'
import { inspection, worktreeRequest } from '../git'
import { isSessionGoalAction } from '@shared/session-goal'
import {
  isSessionImportTier,
  MAX_DISCOVER_LIMIT,
  MAX_IMPORT_BATCH_ITEMS,
  MAX_IMPORT_TITLES,
  MAX_IMPORT_BATCH_CONCURRENCY,
  type SessionImportBatchItem,
} from '@shared/session-import'
import { type HarnessId, isHarnessId, START_MODE_CHARS } from '@shared/agents'
import { AGENT_NAME_CHARS } from '@shared/settings'
import type { TurnUndoFileDigest } from '@shared/turn-undo'
import { SIDE_QUOTE_CHARS, PROMPT_BYTES } from '@shared/attachments'
import { TITLE_CHARS } from '../../session-tools/limits'
import { parseBotDelivery } from '@shared/bot-delivery'
import type { Platform } from '@shared/platform'
import { MAX_TERMINAL_COMMAND, replyCommandProblem } from '@shared/terminal-agent'
import { PROJECT_SCRIPT_ID_MAX, PROJECT_SCRIPT_ID_RE } from '@shared/project-scripts'
import { libraryServerId } from '../marketplace'
import { githubReferenceOf } from '@shared/git'
import { memoryDecision } from '../memory'
import { grantLevel } from '../bots'
import type { ValidatorsOf } from './types'
import { requestShapes } from './shapes'

const TURN_UNDO_TOOL_LIMIT = 500
const TURN_UNDO_DIGEST_LIMIT = 1_000
const TURN_UNDO_PATH_CHARS = 4_096
const SHA256_HEX = /^[0-9a-f]{64}$/
// A remote Bot work session's delivery note: the role file and a few lines around it.
const BOT_CONTEXT_CHARS = 24_000
// A side question, which a hidden session gets with carried context.
const SIDE_QUESTION_CHARS = 32_000
// Sessions with a draft, which the one-time removal keeps.
const KEPT_SESSIONS = 10_000
// Sessions one archive or delete may take at once, as a selection in the sidebar can.
const STAKED_SESSIONS = 10_000
// The panes a split view shows at most, which a window reports as in front.
const SHOWN_SESSIONS = 9
// What a search of the conversations takes: a few words.
const SEARCH_QUERY_CHARS = 200

// A request's byte ranges; a request holds a few dozen lines at most.
const RAW_HANDLE_CHARS = 16_384

/** Checks the parameters of the `sessions.*`, `commands.*`, `permissions.*` methods. */
/** The project a session is started from, which only means something in a folder it can have. */
function projectOwner(o: Fields, platform: Platform): { projectOwner?: string } {
  if (o.projectOwner === undefined || o.projectPath === null) return {}
  return { projectOwner: absolutePath(o, 'projectOwner', platform) }
}

export function sessionsValidators(
  platform: Platform,
): ValidatorsOf<'sessions' | 'commands' | 'permissions'> {
  const { session, queueItem } = requestShapes(platform)
  return {
    'sessions.list': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      const result: HostParams<'sessions.list'> = {}
      if (o.projectPath !== undefined) {
        result.projectPath = absolutePath(o, 'projectPath', platform)
      }
      if (o.since !== undefined) {
        if (typeof o.since !== 'number' || !Number.isSafeInteger(o.since) || o.since < 0) {
          throw invalidParams('since must be a non-negative safe integer')
        }
        result.since = o.since
      }
      const excludeArchived = optionalFlag(o, 'excludeArchived')
      if (excludeArchived !== undefined) result.excludeArchived = excludeArchived
      return result
    },
    'sessions.listArchived': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      const result: HostParams<'sessions.listArchived'> = {}
      if (o.cursor !== undefined) {
        const cursor = string(o, 'cursor', ID_CHARS + 32)
        const sep = cursor.indexOf(':')
        const tsPart = sep > 0 ? cursor.slice(0, sep) : ''
        const idPart = sep > 0 ? cursor.slice(sep + 1) : ''
        if (
          sep <= 0 ||
          !/^\d{1,16}$/.test(tsPart) ||
          idPart.length === 0 ||
          idPart.length > ID_CHARS ||
          idPart.includes('\0')
        ) {
          throw invalidParams('cursor is invalid')
        }
        result.cursor = cursor
      }
      if (o.limit !== undefined) {
        if (
          typeof o.limit !== 'number' ||
          !Number.isSafeInteger(o.limit) ||
          o.limit < 1 ||
          o.limit > MAX_ARCHIVED_LIST_LIMIT
        ) {
          throw invalidParams(`limit must be an integer between 1 and ${MAX_ARCHIVED_LIST_LIMIT}`)
        }
        result.limit = o.limit
      }
      if (o.projectPath !== undefined) {
        result.projectPath =
          o.projectPath === null ? null : absolutePath(o, 'projectPath', platform)
      }
      if (o.agentId !== undefined) {
        result.agentId = agentId(o)
      }
      if (o.query !== undefined) {
        if (typeof o.query !== 'string') throw invalidParams('query must be a string')
        if (o.query.includes('\0')) throw invalidParams('query cannot contain NUL')
        if (o.query.length > SEARCH_QUERY_CHARS) {
          throw invalidParams(t('validate.tooLong', { key: 'query', max: SEARCH_QUERY_CHARS }))
        }
        if (o.query.length > 0) result.query = o.query
      }
      const includeDescendants = optionalFlag(o, 'includeDescendants')
      if (includeDescendants !== undefined) result.includeDescendants = includeDescendants
      return result
    },
    'sessions.archivedStats': none,
    'sessions.summary': (params) => {
      const o = fields(params)
      const includeFamily = optionalFlag(o, 'includeFamily')
      return {
        sessionId: sessionId(o),
        ...(includeFamily !== undefined ? { includeFamily } : {}),
      }
    },
    'sessions.create': (params) => {
      const o = fields(params)
      const parentId = optionalString(o, 'parentId', ID_CHARS)
      const preparedId = optionalString(o, 'preparedId', ID_CHARS)
      const role = optionalString(o, 'role', ID_CHARS)
      const title = optionalString(o, 'title', 160)
      const language = optionalLanguageTag(o)
      const options = o.options === undefined ? undefined : configValues(o.options)
      const provider = validateOptionalSessionProvider(o.provider)
      let scope: import('@shared/routines').PermissionScope | undefined
      if (o.scope !== undefined) {
        if (!isPermissionScope(o.scope)) throw invalidParams('scope is invalid')
        scope = { level: o.scope.level, web: o.scope.web }
      }
      let permissionMode: WorkflowPermissionMode | null | undefined
      if (o.permissionMode !== undefined) {
        if (o.permissionMode === null) {
          permissionMode = null
        } else if (isWorkflowPermissionMode(o.permissionMode)) {
          permissionMode = o.permissionMode
        } else {
          throw invalidParams('permissionMode must be ask, accept-edits, auto, full-access or null')
        }
      }
      let allowedPaths: string[] | undefined
      if (o.allowedPaths !== undefined) {
        const normalized = stepAllowedPaths(o.allowedPaths, MAX_STEP_ALLOWED_PATHS)
        if (normalized.length > 0) allowedPaths = normalized
      }
      let bot: import('@shared/bots').BotSessionRef | undefined
      if (o.bot !== undefined) {
        if (!isBotSessionRef(o.bot) || o.bot.role !== 'work') {
          throw invalidParams('bot must be a valid Bot work session reference')
        }
        if (parentId !== undefined) {
          throw invalidParams('Bot work sessions cannot specify parentId')
        }
        bot = {
          botId: o.bot.botId,
          role: 'work',
          ...(o.bot.requestId !== undefined ? { requestId: o.bot.requestId } : {}),
          ...(o.bot.homeHostId !== undefined ? { homeHostId: o.bot.homeHostId } : {}),
          ...(o.bot.botName !== undefined ? { botName: o.bot.botName } : {}),
          ...(o.bot.botHandle !== undefined ? { botHandle: o.bot.botHandle } : {}),
          ...(o.bot.sourceKind !== undefined ? { sourceKind: o.bot.sourceKind } : {}),
          ...(o.bot.visibility !== undefined ? { visibility: o.bot.visibility } : {}),
        }
      }
      let from: FromSession | undefined
      if (o.from !== undefined) {
        const parsed = parseFromSession(o.from)
        if (!parsed) throw invalidParams('from must be a valid session origin')
        from = parsed
      }
      let remoteStartedBy: RemoteStarterRef | undefined
      if (o.remoteStartedBy !== undefined) {
        const ref = fields(o.remoteStartedBy)
        const refHostId = string(ref, 'hostId', ID_CHARS)
        const refSessionId = string(ref, 'sessionId', ID_CHARS)
        const refHostName = optionalString(ref, 'hostName', 256)
        remoteStartedBy = {
          hostId: refHostId,
          sessionId: refSessionId,
          ...(refHostName !== undefined ? { hostName: refHostName } : {}),
          ...(parseBotToolSet(ref.tools) ? { tools: parseBotToolSet(ref.tools)! } : {}),
        }
      }
      const registerProject = optionalFlag(o, 'registerProject')
      const routable = optionalFlag(o, 'routable')
      let authorizedRoots: string[] | undefined
      if (o.authorizedRoots !== undefined) {
        if (o.projectPath === null) {
          throw invalidParams('authorizedRoots requires a projectPath')
        }
        if (
          !Array.isArray(o.authorizedRoots) ||
          o.authorizedRoots.length === 0 ||
          o.authorizedRoots.length > BOT_MAX_AUTHORIZED_ROOTS
        ) {
          throw invalidParams(
            `authorizedRoots must be a list of 1 to ${BOT_MAX_AUTHORIZED_ROOTS} absolute directory paths`,
          )
        }
        const roots: string[] = []
        for (let i = 0; i < o.authorizedRoots.length; i++) {
          const root = absolutePath(o.authorizedRoots as unknown as Fields, String(i), platform)
          if (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(root)) {
            throw invalidParams(`authorizedRoots[${i}] must not contain ".." traversal segments`)
          }
          if (!roots.includes(root)) roots.push(root)
        }
        authorizedRoots = roots
      }
      const validatedProjectPath =
        o.projectPath === null ? null : absolutePath(o, 'projectPath', platform)
      if (
        authorizedRoots !== undefined &&
        validatedProjectPath !== null &&
        /(?:^|[\\/])\.\.(?:$|[\\/])/.test(validatedProjectPath)
      ) {
        throw invalidParams(
          'projectPath must not contain ".." traversal segments when authorizedRoots is set',
        )
      }
      // Only for the Bot work a home computer sends: the role file and how to deliver, at most.
      const botContext =
        bot !== undefined ? optionalString(o, 'botContext', BOT_CONTEXT_CHARS) : undefined
      const currentBranch = bot !== undefined && optionalFlag(o, 'currentBranch') === true
      return {
        agentId: agentId(o),
        // null: no project, so the host makes a scratch folder.
        projectPath: validatedProjectPath,
        ...projectOwner(o, platform),
        ...(parentId !== undefined ? { parentId } : {}),
        ...(options !== undefined ? { options } : {}),
        ...(provider !== undefined ? { provider } : {}),
        ...(o.prompt !== undefined ? { prompt: promptContent(o.prompt) } : {}),
        ...(preparedId !== undefined ? { preparedId } : {}),
        ...(role !== undefined ? { role } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(language !== undefined ? { language } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(permissionMode !== undefined ? { permissionMode } : {}),
        ...(allowedPaths !== undefined ? { allowedPaths } : {}),
        ...(bot !== undefined ? { bot } : {}),
        ...(botContext ? { botContext } : {}),
        ...(currentBranch ? { currentBranch } : {}),
        ...(registerProject !== undefined ? { registerProject } : {}),
        ...(authorizedRoots !== undefined ? { authorizedRoots } : {}),
        ...(from !== undefined ? { from } : {}),
        ...(remoteStartedBy !== undefined ? { remoteStartedBy } : {}),
        ...(bot && parseBotToolSet(o.botTools) ? { botTools: parseBotToolSet(o.botTools)! } : {}),
        ...(o.worktree !== undefined ? { worktree: worktreeRequest(o.worktree, platform) } : {}),
        ...(routable ? { routable: true as const } : {}),
        ...optionalRequestId(o),
      }
    },
    'sessions.prepare': (params) => {
      const o = fields(params)
      const parentId = optionalString(o, 'parentId', ID_CHARS)
      const options = o.options === undefined ? undefined : configValues(o.options)
      const provider = validateOptionalSessionProvider(o.provider)
      if (o.replace !== undefined && typeof o.replace !== 'boolean') {
        throw invalidParams('replace must be a boolean')
      }
      return {
        agentId: agentId(o),
        projectPath: o.projectPath === null ? null : absolutePath(o, 'projectPath', platform),
        ...projectOwner(o, platform),
        ...(parentId !== undefined ? { parentId } : {}),
        ...(options !== undefined ? { options } : {}),
        ...(provider !== undefined ? { provider } : {}),
        ...(o.replace === true ? { replace: true } : {}),
      }
    },
    'sessions.discard': (params) => ({ sessionId: sessionId(fields(params)) }),
    'sessions.import': (params) => {
      const o = fields(params)
      const projectPath =
        o.projectPath === undefined || o.projectPath === null
          ? o.projectPath
          : absolutePath(o, 'projectPath', platform)
      const overrideCwd =
        o.overrideCwd === undefined ? undefined : absolutePath(o, 'overrideCwd', platform)
      if (projectPath === null && overrideCwd !== undefined) {
        throw invalidParams('overrideCwd does not go with No project')
      }
      const sourceHarnessId =
        o.sourceHarnessId === undefined ? undefined : harnessIdField(o, 'sourceHarnessId')
      const configDir =
        o.configDir === undefined || o.configDir === null
          ? o.configDir
          : absolutePath(o, 'configDir', platform)
      const continueWithAgentId =
        o.continueWithAgentId === undefined ? undefined : agentIdField(o, 'continueWithAgentId')
      const remoteSessionId = optionalString(o, 'remoteSessionId', ACP_ID_CHARS)
      let tier: 'native' | 'resumable' | 'replica' | undefined
      if (o.tier !== undefined) {
        if (!isSessionImportTier(o.tier)) {
          throw invalidParams('tier must be one of native, resumable, or replica')
        }
        tier = o.tier
      }
      const autoAddProject = optionalFlag(o, 'autoAddProject')
      const externalWorktree = optionalFlag(o, 'externalWorktree')
      const replica = o.replica === undefined ? undefined : validateImportReplica(o.replica)
      return {
        agentId: agentId(o),
        ...(projectPath !== undefined ? { projectPath } : {}),
        acpSessionId: string(o, 'acpSessionId', ACP_ID_CHARS),
        ...(o.fork === true ? { fork: true } : {}),
        ...(tier !== undefined ? { tier } : {}),
        ...(overrideCwd !== undefined ? { overrideCwd } : {}),
        ...(sourceHarnessId !== undefined ? { sourceHarnessId } : {}),
        ...(configDir !== undefined ? { configDir } : {}),
        ...(continueWithAgentId !== undefined ? { continueWithAgentId } : {}),
        ...(autoAddProject !== undefined ? { autoAddProject } : {}),
        ...(externalWorktree === true ? { externalWorktree: true } : {}),
        ...(remoteSessionId !== undefined ? { remoteSessionId } : {}),
        ...(replica !== undefined ? { replica } : {}),
      }
    },
    'sessions.discoverImportable': (params) => {
      const o = params === undefined ? {} : fields(params)
      const projectPath =
        o.projectPath === undefined || o.projectPath === null
          ? o.projectPath
          : absolutePath(o, 'projectPath', platform)
      let agentIds: AgentId[] | undefined
      if (o.agentIds !== undefined) {
        if (!Array.isArray(o.agentIds) || o.agentIds.length > 64) {
          throw invalidParams('agentIds must be a list of at most 64 agent ids')
        }
        agentIds = o.agentIds.map((item, i) => {
          if (!isAgentId(item)) throw invalidParams(`agentIds[${i}] is not a valid agent id`)
          return item
        })
      }
      let harnessIds: HarnessId[] | undefined
      if (o.harnessIds !== undefined) {
        if (!Array.isArray(o.harnessIds) || o.harnessIds.length > 64) {
          throw invalidParams('harnessIds must be a list of at most 64 harness ids')
        }
        harnessIds = o.harnessIds.map((item, i) => {
          if (!isHarnessId(item)) throw invalidParams(`harnessIds[${i}] is not a valid harness id`)
          return item
        })
      }
      const includeUnregistered = optionalFlag(o, 'includeUnregistered')
      const includeProtocol = optionalFlag(o, 'includeProtocol')
      const hideEmpty = optionalFlag(o, 'hideEmpty')
      const hideImported = optionalFlag(o, 'hideImported')
      const query = optionalString(o, 'query', TEXT_CHARS)
      const cursor = optionalString(o, 'cursor', TEXT_CHARS)
      let updatedAfter: number | undefined
      if (o.updatedAfter !== undefined) {
        if (
          typeof o.updatedAfter !== 'number' ||
          !Number.isFinite(o.updatedAfter) ||
          o.updatedAfter < 0
        ) {
          throw invalidParams('updatedAfter must be a non-negative number')
        }
        updatedAfter = Math.trunc(o.updatedAfter)
      }
      let limit: number | undefined
      if (o.limit !== undefined) {
        if (
          typeof o.limit !== 'number' ||
          !Number.isInteger(o.limit) ||
          o.limit < 1 ||
          o.limit > MAX_DISCOVER_LIMIT
        ) {
          throw invalidParams(`limit must be an integer between 1 and ${MAX_DISCOVER_LIMIT}`)
        }
        limit = o.limit
      }
      return {
        ...(projectPath !== undefined ? { projectPath } : {}),
        ...(agentIds !== undefined ? { agentIds } : {}),
        ...(harnessIds !== undefined ? { harnessIds } : {}),
        ...(includeUnregistered !== undefined ? { includeUnregistered } : {}),
        ...(includeProtocol !== undefined ? { includeProtocol } : {}),
        ...(query !== undefined ? { query } : {}),
        ...(hideEmpty !== undefined ? { hideEmpty } : {}),
        ...(hideImported !== undefined ? { hideImported } : {}),
        ...(updatedAfter !== undefined ? { updatedAfter } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
      }
    },
    'sessions.importableTitles': (params) => {
      const { dedupeKeys } = fields(params)
      // A key has the path of a config directory in it.
      if (!Array.isArray(dedupeKeys) || dedupeKeys.length > MAX_IMPORT_TITLES) {
        throw invalidParams(`dedupeKeys must be a list of at most ${MAX_IMPORT_TITLES} keys`)
      }
      return { dedupeKeys: dedupeKeys.map((key) => string({ key }, 'key', PATH_CHARS)) }
    },
    'sessions.previewImportable': (params) => {
      const o = fields(params)
      const harnessId = harnessIdField(o, 'harnessId')
      const nativeSessionId = string(o, 'nativeSessionId', ACP_ID_CHARS)
      const agentIdValue =
        o.agentId === undefined || o.agentId === null ? o.agentId : agentIdField(o, 'agentId')
      const configDir =
        o.configDir === undefined || o.configDir === null
          ? o.configDir
          : absolutePath(o, 'configDir', platform)
      const cwd = o.cwd === undefined || o.cwd === null ? o.cwd : absolutePath(o, 'cwd', platform)
      return {
        harnessId,
        nativeSessionId,
        ...(agentIdValue !== undefined ? { agentId: agentIdValue } : {}),
        ...(configDir !== undefined ? { configDir } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
      }
    },
    'sessions.importBatch': (params) => {
      const o = fields(params)
      if (
        !Array.isArray(o.items) ||
        o.items.length === 0 ||
        o.items.length > MAX_IMPORT_BATCH_ITEMS
      ) {
        throw invalidParams(`items must contain between 1 and ${MAX_IMPORT_BATCH_ITEMS} entries`)
      }
      let concurrency: number | undefined
      if (o.concurrency !== undefined) {
        if (
          typeof o.concurrency !== 'number' ||
          !Number.isInteger(o.concurrency) ||
          o.concurrency < 1 ||
          o.concurrency > MAX_IMPORT_BATCH_CONCURRENCY
        ) {
          throw invalidParams(
            `concurrency must be an integer between 1 and ${MAX_IMPORT_BATCH_CONCURRENCY}`,
          )
        }
        concurrency = o.concurrency
      }
      const autoAddProject = optionalFlag(o, 'autoAddProject')
      const items: SessionImportBatchItem[] = o.items.map((raw, index) => {
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
          throw invalidParams(`items[${index}] must be an object`)
        }
        const entry = raw as Record<string, unknown>
        const clientKey = optionalString(entry, 'clientKey', ACP_ID_CHARS)
        const harnessIdValue =
          entry.harnessId === undefined ? undefined : harnessIdField(entry, 'harnessId')
        const agentIdValue =
          entry.agentId === undefined ? undefined : agentIdField(entry, 'agentId')
        const continueWithAgentId =
          entry.continueWithAgentId === undefined
            ? undefined
            : agentIdField(entry, 'continueWithAgentId')
        if (!agentIdValue && !continueWithAgentId && !harnessIdValue) {
          throw invalidParams(
            `items[${index}] must specify agentId, continueWithAgentId, or harnessId`,
          )
        }
        const projectPath =
          entry.projectPath === undefined || entry.projectPath === null
            ? entry.projectPath
            : absolutePath(entry, 'projectPath', platform)
        const overrideCwd =
          entry.overrideCwd === undefined ? undefined : absolutePath(entry, 'overrideCwd', platform)
        if (projectPath === null && overrideCwd !== undefined) {
          throw invalidParams(`items[${index}].overrideCwd does not go with No project`)
        }
        const configDir =
          entry.configDir === undefined || entry.configDir === null
            ? entry.configDir
            : absolutePath(entry, 'configDir', platform)
        const remoteSessionId = optionalString(entry, 'remoteSessionId', ACP_ID_CHARS)
        let tier: 'native' | 'resumable' | 'replica' | undefined
        if (entry.tier !== undefined) {
          if (!isSessionImportTier(entry.tier)) {
            throw invalidParams(`items[${index}].tier must be native, resumable, or replica`)
          }
          tier = entry.tier
        }
        const itemAutoAdd = optionalFlag(entry, 'autoAddProject')
        const replica =
          entry.replica === undefined ? undefined : validateImportReplica(entry.replica)
        return {
          ...(clientKey !== undefined ? { clientKey } : {}),
          ...(harnessIdValue !== undefined ? { harnessId: harnessIdValue } : {}),
          ...(agentIdValue !== undefined ? { agentId: agentIdValue } : {}),
          acpSessionId: string(entry, 'acpSessionId', ACP_ID_CHARS),
          ...(projectPath !== undefined ? { projectPath } : {}),
          ...(overrideCwd !== undefined ? { overrideCwd } : {}),
          ...(configDir !== undefined ? { configDir } : {}),
          ...(entry.fork === true ? { fork: true } : {}),
          ...(tier !== undefined ? { tier } : {}),
          ...(continueWithAgentId !== undefined ? { continueWithAgentId } : {}),
          ...(itemAutoAdd !== undefined ? { autoAddProject: itemAutoAdd } : {}),
          ...(remoteSessionId !== undefined ? { remoteSessionId } : {}),
          ...(replica !== undefined ? { replica } : {}),
        }
      })
      return {
        items,
        ...(concurrency !== undefined ? { concurrency } : {}),
        ...(autoAddProject !== undefined ? { autoAddProject } : {}),
      }
    },
    'sessions.registerImportConfigDir': (params) => {
      const o = fields(params)
      const harnessId = harnessIdField(o, 'harnessId')
      const configDir = absolutePath(o, 'configDir', platform)
      const name = optionalString(o, 'name', AGENT_NAME_CHARS)
      return {
        harnessId,
        configDir,
        ...(name !== undefined ? { name } : {}),
      }
    },
    'sessions.open': session,
    'sessions.snapshot': (params) => {
      const o = fields(params)
      return {
        sessionId: sessionId(o),
        ...(o.from === undefined ? {} : { from: position(o, 'from') }),
      }
    },
    'sessions.page': (params) => {
      const o = fields(params)
      return {
        sessionId: sessionId(o),
        before: position(o, 'before'),
        ...(o.from === undefined ? {} : { from: position(o, 'from') }),
      }
    },
    'sessions.pageWindow': (params) => {
      const o = fields(params)
      const before = position(o, 'before')
      const from = o.from === undefined ? undefined : position(o, 'from')
      const entryId = o.entryId === undefined ? undefined : string(o, 'entryId', ACP_ID_CHARS)
      if (from === undefined && entryId === undefined) {
        throw invalidParams('from or entryId is required')
      }
      const alignTurn = optionalFlag(o, 'alignTurn')
      return {
        sessionId: sessionId(o),
        before,
        ...(from === undefined ? {} : { from }),
        ...(entryId === undefined ? {} : { entryId }),
        ...(alignTurn === undefined ? {} : { alignTurn }),
      }
    },
    'sessions.entry': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ACP_ID_CHARS) }
    },
    'sessions.requests': session,
    'sessions.outline': session,
    'sessions.modelRequests': (params) => {
      const o = fields(params)
      // A byte offset into a session file, or OpenCode's base64url cursor.
      const before = optionalString(o, 'before', 1024)
      if (before !== undefined && !/^[A-Za-z0-9_-]+$/.test(before))
        throw invalidParams('before must be a position a page gave')
      return { sessionId: sessionId(o), ...(before === undefined ? {} : { before }) }
    },
    'sessions.modelRequestsOverview': session,
    'sessions.modelRequestRaw': (params) => {
      const o = fields(params)
      const raw = string(o, 'raw', RAW_HANDLE_CHARS)
      // Antigravity's reader routes by this prefix, so it stays on the handle passed on.
      const records = raw.replace(/^(?:tr|acp):/, '')
      if (
        records !== 'system' &&
        !/^\d+-\d+(,\d+-\d+)*$/.test(records) &&
        !/^msg_[A-Za-z0-9_]+(,msg_[A-Za-z0-9_]+)*$/.test(records)
      ) {
        throw invalidParams('raw must name records of a page')
      }
      const full = optionalFlag(o, 'full')
      return { sessionId: sessionId(o), raw, ...(full === undefined ? {} : { full }) }
    },
    'sessions.search': (params) => {
      const o = fields(params)
      const includeArchived = optionalFlag(o, 'includeArchived')
      return {
        query: string(o, 'query', SEARCH_QUERY_CHARS),
        ...(includeArchived === undefined ? {} : { includeArchived }),
      }
    },
    'sessions.find': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), query: string(o, 'query', SEARCH_QUERY_CHARS) }
    },
    'sessions.outputs': session,
    'sessions.outlineTitles': session,
    'sessions.translateThought': (params) => {
      const o = fields(params)
      const text = string(o, 'text', THOUGHT_TRANSLATE_MAX_CHARS)
      if (text.trim() === '') throw invalidParams(t('validate.empty', { key: 'text' }))
      const language = languageTag(o)
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ACP_ID_CHARS),
        text,
        language,
        ...(o.auto === true ? { auto: true } : {}),
      }
    },
    'sessions.watch': session,
    'sessions.unwatch': session,
    'sessions.show': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.sessionIds)) throw invalidParams('sessionIds must be a list')
      if (o.sessionIds.length > SHOWN_SESSIONS) {
        throw invalidParams(`sessionIds holds more than ${SHOWN_SESSIONS}`)
      }
      if (o.focused !== undefined && typeof o.focused !== 'boolean') {
        throw invalidParams('focused must be a boolean')
      }
      if (o.reminders !== undefined && typeof o.reminders !== 'boolean') {
        throw invalidParams('reminders must be a boolean')
      }
      const { opened } = o
      if (opened !== undefined && !(Array.isArray(opened) && opened.length <= SHOWN_SESSIONS)) {
        throw invalidParams(`opened must be a list of at most ${SHOWN_SESSIONS}`)
      }
      return {
        sessionIds: o.sessionIds.map((value) => sessionId({ sessionId: value })),
        ...(o.focused !== undefined ? { focused: o.focused } : {}),
        ...(opened !== undefined
          ? { opened: opened.map((value) => sessionId({ sessionId: value })) }
          : {}),
        ...(o.reminders !== undefined ? { reminders: o.reminders } : {}),
      }
    },
    'sessions.prompt': (params) => {
      const o = fields(params)
      if (o.unarchive !== undefined && typeof o.unarchive !== 'boolean') {
        throw invalidParams('unarchive must be a boolean')
      }
      const language = optionalLanguageTag(o)
      return {
        sessionId: sessionId(o),
        content: promptContent(o.content),
        ...(language !== undefined ? { language } : {}),
        ...(o.unarchive === true ? { unarchive: true } : {}),
        ...optionalRequestId(o),
      }
    },
    'sessions.send': (params) => {
      const o = fields(params)
      if (o.unarchive !== undefined && typeof o.unarchive !== 'boolean') {
        throw invalidParams('unarchive must be a boolean')
      }
      const language = optionalLanguageTag(o)
      return {
        sessionId: sessionId(o),
        content: promptContent(o.content),
        ...(language !== undefined ? { language } : {}),
        ...(o.unarchive === true ? { unarchive: true } : {}),
        ...optionalRequestId(o),
      }
    },
    'sessions.checkSend': (params) => {
      const o = fields(params)
      return { scope: string(o, 'scope', ID_CHARS), requestId: string(o, 'requestId', ID_CHARS) }
    },
    'sessions.attachEarly': session,
    'sessions.cancel': session,
    'sessions.goalAction': (params) => {
      const o = fields(params)
      if (!isSessionGoalAction(o.action)) {
        throw invalidParams('action must be pause, resume or cancel')
      }
      return { sessionId: sessionId(o), action: o.action }
    },
    'sessions.runningWork': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.sessionIds)) throw invalidParams('sessionIds must be a list')
      if (o.sessionIds.length > STAKED_SESSIONS) {
        throw invalidParams(`sessionIds holds more than ${STAKED_SESSIONS}`)
      }
      return {
        sessionIds: o.sessionIds.map((value) => sessionId({ sessionId: value })),
      }
    },
    'sessions.usages': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.sessionIds)) throw invalidParams('sessionIds must be a list')
      if (o.sessionIds.length > STAKED_SESSIONS) {
        throw invalidParams(`sessionIds holds more than ${STAKED_SESSIONS}`)
      }
      return {
        sessionIds: o.sessionIds.map((value) => sessionId({ sessionId: value })),
      }
    },
    'sessions.idleRelease': none,
    'sessions.stopTask': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), taskId: string(o, 'taskId', ID_CHARS) }
    },
    'sessions.taskOutput': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), taskId: string(o, 'taskId', ID_CHARS) }
    },
    'sessions.taskLog': (params) => {
      const o = fields(params)
      const maxBytes =
        o.maxBytes === undefined
          ? undefined
          : (() => {
              const v = nonNegInt(o, 'maxBytes')
              if (v < 1024 || v > 512 * 1024) {
                throw invalidParams('maxBytes must be between 1024 and 524288')
              }
              return v
            })()
      const beforeOffset = o.beforeOffset === undefined ? undefined : nonNegInt(o, 'beforeOffset')
      return {
        sessionId: sessionId(o),
        taskId: string(o, 'taskId', ID_CHARS),
        ...(maxBytes !== undefined ? { maxBytes } : {}),
        ...(beforeOffset !== undefined ? { beforeOffset } : {}),
      }
    },
    'sessions.retry': (params) => {
      const o = fields(params)
      if (o.startOver !== undefined && typeof o.startOver !== 'boolean') {
        throw invalidParams('startOver must be a boolean')
      }
      if (o.startOver === true) return { sessionId: sessionId(o), startOver: true }
      if (o.switchAgent === undefined) return { sessionId: sessionId(o) }
      const sw = fields(o.switchAgent)
      if (sw.summarize !== undefined && typeof sw.summarize !== 'boolean') {
        throw invalidParams('switchAgent.summarize must be a boolean')
      }
      const options = sw.options === undefined ? undefined : configValues(sw.options)
      const provider = validateOptionalSessionProvider(sw.provider)
      const role = optionalSwitchRole(sw)
      const language = optionalLanguageTag(sw)
      return {
        sessionId: sessionId(o),
        switchAgent: {
          agentId: agentId(sw),
          ...(options !== undefined ? { options } : {}),
          ...(provider !== undefined ? { provider } : {}),
          ...(role !== undefined ? { role } : {}),
          ...(sw.summarize === true ? { summarize: true } : {}),
          ...(language !== undefined ? { language } : {}),
        },
      }
    },
    'sessions.cancelContinue': session,
    'sessions.planContinue': session,
    'sessions.resumeInterrupted': session,
    'sessions.dismissInterrupted': session,
    'sessions.dismissNotice': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ACP_ID_CHARS) }
    },
    'sessions.rewind': (params) => {
      const o = fields(params)
      // An empty composer keeps nothing for Put back.
      const draft = Array.isArray(o.draft) && o.draft.length === 0 ? [] : promptContent(o.draft)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ACP_ID_CHARS), draft }
    },
    'sessions.putBack': session,
    'sessions.previewUndoTurn': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.toolIds) || o.toolIds.length === 0) {
        throw invalidParams('toolIds must be a non-empty list')
      }
      if (o.toolIds.length > TURN_UNDO_TOOL_LIMIT) {
        throw invalidParams(`toolIds must have at most ${TURN_UNDO_TOOL_LIMIT} items`)
      }
      const toolIds = o.toolIds.map((item, idx) => {
        if (typeof item !== 'string' || item === '' || item.length > ACP_ID_CHARS) {
          throw invalidParams(`toolIds[${idx}] must be a non-empty string`)
        }
        return item
      })
      return { sessionId: sessionId(o), toolIds }
    },
    'sessions.undoTurn': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.toolIds) || o.toolIds.length === 0) {
        throw invalidParams('toolIds must be a non-empty list')
      }
      if (o.toolIds.length > TURN_UNDO_TOOL_LIMIT) {
        throw invalidParams(`toolIds must have at most ${TURN_UNDO_TOOL_LIMIT} items`)
      }
      const toolIds = o.toolIds.map((item, idx) => {
        if (typeof item !== 'string' || item === '' || item.length > ACP_ID_CHARS) {
          throw invalidParams(`toolIds[${idx}] must be a non-empty string`)
        }
        return item
      })
      if (!Array.isArray(o.expectedDigests)) {
        throw invalidParams('expectedDigests must be a list')
      }
      if (o.expectedDigests.length > TURN_UNDO_DIGEST_LIMIT) {
        throw invalidParams(`expectedDigests must have at most ${TURN_UNDO_DIGEST_LIMIT} items`)
      }
      const expectedDigests: TurnUndoFileDigest[] = o.expectedDigests.map((raw, idx) => {
        const item = fields(raw)
        if (
          typeof item.path !== 'string' ||
          item.path === '' ||
          item.path.length > TURN_UNDO_PATH_CHARS ||
          item.path.includes('\0')
        ) {
          throw invalidParams(`expectedDigests[${idx}].path must be a valid path string`)
        }
        if (typeof item.exists !== 'boolean') {
          throw invalidParams(`expectedDigests[${idx}].exists must be a boolean`)
        }
        const sha256 = item.sha256
        if (sha256 !== null && (typeof sha256 !== 'string' || !SHA256_HEX.test(sha256))) {
          throw invalidParams(`expectedDigests[${idx}].sha256 must be a sha256 hex digest or null`)
        }
        const size = item.size
        if (
          size !== null &&
          (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0)
        ) {
          throw invalidParams(`expectedDigests[${idx}].size must be a non-negative integer or null`)
        }
        return { path: item.path, exists: item.exists, sha256, size }
      })
      return { sessionId: sessionId(o), toolIds, expectedDigests }
    },
    'sessions.sideAsk': (params) => {
      const o = fields(params)
      const question = o.question
      if (typeof question !== 'string') throw invalidParams('question must be a string')
      if (question.length > SIDE_QUESTION_CHARS) {
        throw invalidParams(t('validate.tooLong', { key: 'question', max: SIDE_QUESTION_CHARS }))
      }
      const { images, bytes: imageBytes } = sideImages(o.images)
      if (question.trim() === '' && !images) throw invalidParams('question must not be blank')
      const quote = optionalString(o, 'quote', SIDE_QUOTE_CHARS)
      const model = optionalString(o, 'model', ID_CHARS)
      if (model !== undefined && model.trim() === '') {
        throw invalidParams('model must not be blank')
      }
      const effort = optionalString(o, 'effort', 200)
      if (effort !== undefined && effort.trim() === '') {
        throw invalidParams('effort must not be blank')
      }
      const fast = o.fast
      if (fast !== undefined && typeof fast !== 'boolean') {
        throw invalidParams('fast must be a boolean')
      }
      const mode = o.mode
      if (mode !== undefined && mode !== 'queue' && mode !== 'steer') {
        throw invalidParams('mode must be "queue" or "steer"')
      }
      const totalBytes =
        Buffer.byteLength(question, 'utf8') +
        (quote ? Buffer.byteLength(quote, 'utf8') : 0) +
        imageBytes
      if (totalBytes > PROMPT_BYTES) throw invalidParams(t('validate.promptTooLarge'))
      return {
        sessionId: sessionId(o),
        question,
        ...(quote === undefined ? {} : { quote }),
        ...(o.agentId === undefined ? {} : { agentId: agentId(o) }),
        ...(model === undefined ? {} : { model }),
        ...(effort === undefined ? {} : { effort }),
        ...(fast === undefined ? {} : { fast }),
        ...(mode === undefined ? {} : { mode }),
        ...(images === undefined ? {} : { images }),
        ...optionalRequestId(o),
      }
    },
    'sessions.sideUnqueue': queueItem,
    'sessions.sideSteer': queueItem,
    'sessions.sideStop': session,
    'sessions.sideClear': (params) => {
      const o = fields(params)
      if (o.undo !== undefined && typeof o.undo !== 'boolean') {
        throw invalidParams('undo must be a boolean')
      }
      return { sessionId: sessionId(o), ...(o.undo === true ? { undo: true } : {}) }
    },
    'sessions.sideAgents': session,
    'sessions.sides': session,
    'sessions.sideOpen': session,
    'sessions.sideAccess': (params) => {
      const o = fields(params)
      const { access } = o
      if (access !== 'read' && access !== 'ask' && access !== 'follow') {
        throw invalidParams('access must be "read", "ask", or "follow"')
      }
      return { sessionId: sessionId(o), access }
    },
    'sessions.sideMark': (params) => {
      const o = fields(params)
      const passage = fields(o.passage)
      const start = nonNegInt(passage, 'start')
      const end = nonNegInt(passage, 'end')
      if (end <= start) throw invalidParams('end must come after start')
      return {
        sessionId: sessionId(o),
        passage: { entryId: string(passage, 'entryId', ACP_ID_CHARS), start, end },
      }
    },
    'sessions.sideKeep': session,
    'sessions.sideDigest': (params) => {
      const o = fields(params)
      const language = optionalLanguageTag(o)
      return { sessionId: sessionId(o), ...(language === undefined ? {} : { language }) }
    },
    'sessions.sideApart': session,
    'sessions.fork': (params) => {
      const o = fields(params)
      const entryId = optionalString(o, 'entryId', ACP_ID_CHARS)
      if (o.worktree !== undefined && o.worktree !== 'new' && o.worktree !== 'same') {
        throw invalidParams('worktree must be "new" or "same"')
      }
      return {
        sessionId: sessionId(o),
        ...(entryId === undefined ? {} : { entryId }),
        ...(o.worktree === undefined ? {} : { worktree: o.worktree }),
      }
    },
    'sessions.branches': session,
    'sessions.switchBranch': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), branchId: string(o, 'branchId', ACP_ID_CHARS) }
    },
    'sessions.switchAgent': (params) => {
      const o = fields(params)
      if (o.summarize !== undefined && typeof o.summarize !== 'boolean') {
        throw invalidParams('summarize must be a boolean')
      }
      if (o.unarchive !== undefined && typeof o.unarchive !== 'boolean') {
        throw invalidParams('unarchive must be a boolean')
      }
      const options = o.options === undefined ? undefined : configValues(o.options)
      const provider = validateOptionalSessionProvider(o.provider)
      const role = optionalSwitchRole(o)
      const language = optionalLanguageTag(o)
      return {
        sessionId: sessionId(o),
        agentId: agentId(o),
        content: promptContent(o.content),
        ...(options !== undefined ? { options } : {}),
        ...(provider !== undefined ? { provider } : {}),
        ...(role !== undefined ? { role } : {}),
        ...(o.summarize === true ? { summarize: true } : {}),
        ...(o.unarchive === true ? { unarchive: true } : {}),
        ...(language !== undefined ? { language } : {}),
        ...optionalRequestId(o),
      }
    },
    'sessions.delegateAgents': session,
    'sessions.delegate': (params) => {
      const o = fields(params)
      const mode = optionalString(o, 'mode', START_MODE_CHARS)
      const title = optionalString(o, 'title', TITLE_CHARS)
      if (title !== undefined && title.trim() === '') {
        throw invalidParams('title must not be blank')
      }
      const language = optionalLanguageTag(o)
      return {
        sessionId: sessionId(o),
        agentId: agentId(o),
        content: promptContent(o.content),
        ...(mode !== undefined ? { mode } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(language !== undefined ? { language } : {}),
        ...optionalRequestId(o),
      }
    },
    'sessions.recordRemoteDelegation': (params) => {
      const o = fields(params)
      const phase = o.phase
      if (phase !== 'started' && phase !== 'report') {
        throw invalidParams('phase must be started or report')
      }
      const targetHostId = o.targetHostId === null ? null : string(o, 'targetHostId', ID_CHARS)
      const targetHostPlatform = optionalString(o, 'targetHostPlatform', 64)
      const targetProjectPath =
        o.targetProjectPath === null ? null : string(o, 'targetProjectPath', PATH_CHARS)
      const targetProjectName =
        o.targetProjectName === null ? null : string(o, 'targetProjectName', 512)
      const promptPreview = optionalString(o, 'promptPreview', 512)
      const summary = optionalString(o, 'summary', TEXT_CHARS)
      const error = optionalString(o, 'error', TEXT_CHARS)
      let outcome: 'completed' | 'stopped' | 'failed' | undefined
      if (o.outcome !== undefined) {
        if (o.outcome !== 'completed' && o.outcome !== 'stopped' && o.outcome !== 'failed') {
          throw invalidParams('outcome must be completed, stopped, or failed')
        }
        outcome = o.outcome
      }
      if (phase === 'report' && outcome === undefined) {
        throw invalidParams('outcome is required when phase is report')
      }
      let at: number | undefined
      if (o.at !== undefined) {
        if (typeof o.at !== 'number' || !Number.isFinite(o.at) || o.at <= 0) {
          throw invalidParams('at must be a positive finite timestamp')
        }
        at = o.at
      }
      return {
        sessionId: sessionId(o),
        delegationId: string(o, 'delegationId', ID_CHARS),
        phase,
        targetHostId,
        targetHostName: string(o, 'targetHostName', 256),
        ...(targetHostPlatform !== undefined ? { targetHostPlatform } : {}),
        targetSessionId: string(o, 'targetSessionId', ID_CHARS),
        targetProjectPath,
        targetProjectName,
        targetAgentId: agentId(o, 'targetAgentId'),
        targetAgentName: string(o, 'targetAgentName', 256),
        targetTitle: string(o, 'targetTitle', 512),
        ...(promptPreview !== undefined ? { promptPreview } : {}),
        ...(outcome !== undefined ? { outcome } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(error !== undefined ? { error } : {}),
        ...(at !== undefined ? { at } : {}),
      }
    },
    'sessions.toolCatalog': (params) => {
      if (params === undefined || params === null) return {}
      const o = fields(params)
      return {
        ...(o.agentId === undefined ? {} : { agentId: agentId(o, 'agentId') }),
        ...(o.limits === true ? { limits: true as const } : {}),
      }
    },
    'sessions.toolInspect': session,
    'sessions.recordStepPaths': session,
    'sessions.checkStepPaths': (params) => {
      const o = fields(params)
      return {
        sessionId: sessionId(o),
        allowedPaths: stepAllowedPaths(o.allowedPaths, MAX_CHECKED_STEP_PATHS),
      }
    },
    'sessions.toolHistory': session,
    'sessions.toolSend': (params) => {
      const o = fields(params)
      const text = string(o, 'text', PROMPT_BYTES)
      let from: FromSession | undefined
      if (o.from !== undefined) {
        const parsed = parseFromSession(o.from)
        if (!parsed) throw invalidParams('from must be a valid session origin')
        from = parsed
      }
      if (o.now !== undefined && typeof o.now !== 'boolean') {
        throw invalidParams('now must be a boolean')
      }
      return {
        sessionId: sessionId(o),
        text,
        ...(from !== undefined ? { from } : {}),
        ...(o.now !== undefined ? { now: o.now } : {}),
        ...optionalRequestId(o),
      }
    },
    'sessions.botSend': (params) => {
      const o = fields(params)
      const from = parseFromSession(o.from)
      if (!from?.bot) throw invalidParams('from must be a valid session origin naming its Bot')
      if (o.now !== undefined && typeof o.now !== 'boolean') {
        throw invalidParams('now must be a boolean')
      }
      return {
        sessionId: sessionId(o),
        text: string(o, 'text', PROMPT_BYTES),
        from,
        ...(o.now !== undefined ? { now: o.now } : {}),
        ...optionalRequestId(o),
      }
    },
    'sessions.toolStop': (params) => {
      const o = fields(params)
      if (o.cascade !== undefined && typeof o.cascade !== 'boolean') {
        throw invalidParams('cascade must be a boolean')
      }
      return {
        sessionId: sessionId(o),
        ...(o.cascade !== undefined ? { cascade: o.cascade } : {}),
      }
    },
    'sessions.toolArchive': (params) => {
      const o = fields(params)
      const subSessions = optionalFlag(o, 'subSessions')
      let summary: AutoArchiveSummaryPayload | undefined
      if (o.summary !== undefined) {
        const s = fields(o.summary)
        const titleCheck = validateAgentInboxTitle(s.title)
        if (!titleCheck.ok) throw invalidParams(`summary.${titleCheck.error}`)
        const contextCheck = validateAgentInboxContext(s.context)
        if (!contextCheck.ok || !contextCheck.value) {
          throw invalidParams(
            contextCheck.ok ? 'summary.context must not be empty' : `summary.${contextCheck.error}`,
          )
        }
        const notDoneCheck = validateAgentInboxNotDone(s.notDone)
        if (!notDoneCheck.ok) throw invalidParams(`summary.${notDoneCheck.error}`)
        const linkCheck = validateAgentInboxLink(s.link)
        if (!linkCheck.ok) throw invalidParams(`summary.${linkCheck.error}`)
        const suggestionsCheck = validateAgentInboxSuggestions(s.suggestions)
        if (!suggestionsCheck.ok) throw invalidParams(`summary.${suggestionsCheck.error}`)
        let facts: AutoArchiveSummaryPayload['facts']
        if (s.facts !== undefined) {
          if (!Array.isArray(s.facts) || s.facts.length > AGENT_INBOX_LIMITS.maxFacts) {
            throw invalidParams('summary.facts must be an array of at most 12 entries')
          }
          facts = s.facts.map((raw) => {
            const f = fields(raw)
            const label = string(f, 'label', AGENT_INBOX_LIMITS.maxFactLabelChars).trim()
            if (!label) throw invalidParams('summary.facts[].label must not be empty')
            const value =
              typeof f.value === 'string'
                ? f.value.trim().slice(0, AGENT_INBOX_LIMITS.maxFactValueChars)
                : ''
            const url =
              typeof f.url === 'string' && isSafeAgentInboxUrl(f.url) ? f.url.trim() : undefined
            return {
              label,
              value,
              ...(f.mono === true ? { mono: true } : {}),
              ...(url ? { url } : {}),
            }
          })
        }
        const durationMs =
          typeof s.durationMs === 'number' && Number.isFinite(s.durationMs) && s.durationMs >= 0
            ? Math.round(s.durationMs)
            : undefined
        summary = {
          title: titleCheck.value,
          context: contextCheck.value,
          ...(notDoneCheck.value !== undefined ? { notDone: notDoneCheck.value } : {}),
          ...(facts && facts.length > 0 ? { facts } : {}),
          ...(linkCheck.value ? { link: linkCheck.value } : {}),
          ...(suggestionsCheck.value ? { suggestions: suggestionsCheck.value } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        }
      }
      return {
        sessionId: sessionId(o),
        ...(subSessions === undefined ? {} : { subSessions }),
        ...(summary !== undefined ? { summary } : {}),
      }
    },
    'sessions.toolRename': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), title: o.title === null ? null : string(o, 'title', 200) }
    },
    'sessions.toolMarkRead': session,
    'sessions.toolSwitchAgent': (params) => {
      const o = fields(params)
      const options = o.options === undefined ? undefined : configValues(o.options)
      const mode = optionalString(o, 'mode', START_MODE_CHARS)
      let maxRank: ModeRank | undefined
      if (o.maxRank !== undefined) {
        if (o.maxRank !== 1 && o.maxRank !== 2 && o.maxRank !== 3 && o.maxRank !== 4) {
          throw invalidParams('maxRank must be 1, 2, 3, or 4')
        }
        maxRank = o.maxRank
      }
      if (o.summarize !== undefined && typeof o.summarize !== 'boolean') {
        throw invalidParams('summarize must be a boolean')
      }
      const text = o.text === undefined ? undefined : string(o, 'text', PROMPT_BYTES)
      let from: FromSession | undefined
      if (o.from !== undefined) {
        const parsed = parseFromSession(o.from)
        if (!parsed) throw invalidParams('from must be a valid session origin')
        from = parsed
      }
      if (o.botUserSession !== undefined && typeof o.botUserSession !== 'boolean') {
        throw invalidParams('botUserSession must be a boolean')
      }
      if (o.botUserSession === true && !from?.bot) {
        throw invalidParams('botUserSession requires from.bot')
      }
      return {
        sessionId: sessionId(o),
        agentId: agentId(o),
        ...(options !== undefined ? { options } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(maxRank !== undefined ? { maxRank } : {}),
        ...(o.summarize === true ? { summarize: true } : {}),
        ...(text !== undefined ? { text } : {}),
        ...(from !== undefined ? { from } : {}),
        ...(o.botUserSession === true ? { botUserSession: true } : {}),
      }
    },
    'sessions.toolRespondPermission': (params) => permissionResponseParams(params),
    'sessions.copyBotWork': session,
    'sessions.deleteBotWork': session,
    'sessions.botWorkDelivery': (params) => {
      const o = fields(params)
      const id = sessionId(o)
      if (o.op === 'read') return { sessionId: id, op: 'read' as const }
      if (o.op === 'clean') {
        if (o.why !== 'merged' && o.why !== 'discarded') {
          throw invalidParams('why must be merged or discarded')
        }
        return {
          sessionId: id,
          op: 'clean' as const,
          why: o.why,
          ...(o.turnEndedAt === undefined ? {} : { turnEndedAt: count(o, 'turnEndedAt') }),
          ...(o.explain === true ? { explain: true as const } : {}),
          ...(o.expected === undefined ? {} : { expected: inspection(o.expected, platform) }),
        }
      }
      if (o.op === 'recheck_gone') {
        return {
          sessionId: id,
          op: 'recheck_gone' as const,
          ...(o.turnEndedAt === undefined ? {} : { turnEndedAt: count(o, 'turnEndedAt') }),
        }
      }
      if (o.op === 'sync') {
        const delivery = parseBotDelivery(o.delivery)
        if (!delivery) throw invalidParams('delivery must be a Bot delivery')
        return { sessionId: id, op: 'sync' as const, delivery }
      }
      throw invalidParams('op must be read, sync, clean or recheck_gone')
    },
    'sessions.dispatchRemote': (params) => {
      const o = fields(params)
      const originSessionId = string(o, 'originSessionId', ID_CHARS)
      const targetHostId = o.targetHostId === null ? null : string(o, 'targetHostId', ID_CHARS)
      const targetHostName = optionalString(o, 'targetHostName', 256)
      const rawPlatform = optionalString(o, 'targetHostPlatform', 32)
      let targetHostPlatform: Platform | undefined
      if (rawPlatform !== undefined) {
        if (rawPlatform !== 'darwin' && rawPlatform !== 'linux' && rawPlatform !== 'win32') {
          throw invalidParams('targetHostPlatform must be darwin, linux, or win32')
        }
        targetHostPlatform = rawPlatform
      }
      const targetProjectPath =
        o.targetProjectPath === null ? null : string(o, 'targetProjectPath', PATH_CHARS)
      const targetProjectName =
        o.targetProjectName === undefined || o.targetProjectName === null
          ? null
          : string(o, 'targetProjectName', 512)
      const targetAgentName = optionalString(o, 'targetAgentName', 256)
      const taskText = string(o, 'taskText', PROMPT_BYTES)
      const promptText = string(o, 'promptText', PROMPT_BYTES)
      const mode = optionalString(o, 'mode', START_MODE_CHARS)
      if (o.worktree !== undefined && typeof o.worktree !== 'boolean') {
        throw invalidParams('worktree must be a boolean')
      }
      const language = optionalLanguageTag(o)
      return {
        originSessionId,
        targetHostId,
        ...(targetHostName !== undefined ? { targetHostName } : {}),
        ...(targetHostPlatform !== undefined ? { targetHostPlatform } : {}),
        targetProjectPath,
        ...(o.targetProjectName !== undefined ? { targetProjectName } : {}),
        targetAgentId: agentId(o, 'targetAgentId'),
        ...(targetAgentName !== undefined ? { targetAgentName } : {}),
        taskText,
        promptText,
        ...(mode !== undefined ? { mode } : {}),
        ...(o.worktree !== undefined ? { worktree: o.worktree } : {}),
        ...(language !== undefined ? { language } : {}),
        ...optionalRequestId(o),
      }
    },
    'sessions.context': session,
    'sessions.contextEstimates': session,
    'sessions.queue': (params) => {
      const o = fields(params)
      if (o.comments !== undefined && !isQueuedComments(o.comments)) {
        throw invalidParams(
          `comments must be a count from 1 and a text of 1 to ${QUEUED_COMMENTS_TEXT} characters`,
        )
      }
      let commentBatch: CommentBatchMessage | undefined
      if (o.commentBatch !== undefined) {
        const parsed = parseCommentBatchMessage(o.commentBatch)
        if (!parsed) throw invalidParams('commentBatch must be a valid artifact comment batch')
        commentBatch = parsed
      }
      if (o.unarchive !== undefined && typeof o.unarchive !== 'boolean') {
        throw invalidParams('unarchive must be a boolean')
      }
      const language = optionalLanguageTag(o)
      return {
        sessionId: sessionId(o),
        content: promptContent(o.content),
        ...(o.comments === undefined
          ? {}
          : { comments: { count: o.comments.count, text: o.comments.text } }),
        ...(commentBatch !== undefined ? { commentBatch } : {}),
        ...(language !== undefined ? { language } : {}),
        ...(o.unarchive === true ? { unarchive: true } : {}),
        ...optionalRequestId(o),
      }
    },
    'sessions.runCommand': (params) => {
      const o = fields(params)
      const command = string(o, 'command', MAX_TERMINAL_COMMAND)
      const problem = replyCommandProblem(command)
      if (problem) throw invalidParams(`command cannot run: ${problem}`)
      return { sessionId: sessionId(o), command, notify: flag(o, 'notify') }
    },
    'sessions.runProjectScript': (params) => {
      const o = fields(params)
      const scriptId = string(o, 'scriptId', PROJECT_SCRIPT_ID_MAX)
      if (!PROJECT_SCRIPT_ID_RE.test(scriptId)) {
        throw invalidParams('scriptId must be a valid project script identifier')
      }
      return { sessionId: sessionId(o), scriptId }
    },
    'sessions.unqueue': (params) => {
      const o = fields(params)
      if (o.holdForUndo !== undefined && typeof o.holdForUndo !== 'boolean') {
        throw invalidParams('holdForUndo must be a boolean')
      }
      if (o.holdForEdit !== undefined && typeof o.holdForEdit !== 'boolean') {
        throw invalidParams('holdForEdit must be a boolean')
      }
      if (o.holdForUndo === true && o.holdForEdit === true) {
        throw invalidParams('holdForUndo and holdForEdit cannot both be true')
      }
      return {
        sessionId: sessionId(o),
        itemId: string(o, 'itemId', ID_CHARS),
        ...(o.holdForUndo === true ? { holdForUndo: true } : {}),
        ...(o.holdForEdit === true ? { holdForEdit: true } : {}),
      }
    },
    'sessions.restoreUnqueued': queueItem,
    'sessions.discardUnqueued': queueItem,
    'sessions.steer': (params) => {
      const o = fields(params)
      if (o.quickReply !== undefined && o.quickReply !== true) {
        throw invalidParams('quickReply must be true')
      }
      return {
        sessionId: sessionId(o),
        itemId: string(o, 'itemId', ID_CHARS),
        ...(o.quickReply === true ? { quickReply: true as const } : {}),
      }
    },
    'sessions.interruptSteer': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ACP_ID_CHARS) }
    },
    'sessions.sendOriginal': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ACP_ID_CHARS) }
    },
    'sessions.retryEmpty': (params) => {
      const o = fields(params)
      const language = optionalLanguageTag(o)
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ACP_ID_CHARS),
        ...(language !== undefined ? { language } : {}),
        ...optionalRequestId(o),
      }
    },
    'sessions.sendNow': queueItem,
    'sessions.resumeQueue': session,
    'sessions.blob': (params) => {
      const o = fields(params)
      const hash = string(o, 'hash', 64)
      if (!HASH.test(hash)) throw invalidParams('hash must be a SHA-256 in hex')
      return { sessionId: sessionId(o), hash }
    },
    'sessions.setConfigOption': (params) => {
      const o = fields(params)
      const value = o.value
      if (typeof value !== 'boolean' && typeof value !== 'string') {
        throw invalidParams('value must be a string or a boolean')
      }
      if (typeof value === 'string' && (value.length === 0 || value.length > TEXT_CHARS)) {
        throw invalidParams(`value must be 1 to ${TEXT_CHARS} characters`)
      }
      const remember = optionalFlag(o, 'remember')
      return {
        sessionId: sessionId(o),
        optionId: string(o, 'optionId', ID_CHARS),
        value,
        ...(remember !== undefined ? { remember } : {}),
      }
    },
    'sessions.refreshModels': session,
    'sessions.applyMcp': session,
    'sessions.restart': (params) => {
      const o = fields(params)
      const { when } = o
      if (when !== 'now' && when !== 'afterTurn') {
        throw invalidParams("when must be 'now' or 'afterTurn'")
      }
      return { sessionId: sessionId(o), when }
    },
    'sessions.cancelRestart': session,
    'sessions.dismissRestartHint': session,
    'sessions.mcpServers': session,
    'sessions.mcpServer': (params) => {
      const o = fields(params)
      const action = o.action
      if (action !== 'reconnect' && action !== 'off' && action !== 'on') {
        throw invalidParams('action must be reconnect, off or on')
      }
      return { sessionId: sessionId(o), serverId: libraryServerId(o), action }
    },
    'sessions.rename': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), title: o.title === null ? null : string(o, 'title', 200) }
    },
    'sessions.setBotWorkVisibility': (params) => {
      const o = fields(params)
      if (!isBotWorkVisibility(o.visibility)) {
        throw invalidParams('visibility must be bot_private or project')
      }
      return { sessionId: sessionId(o), visibility: o.visibility }
    },
    'sessions.regenerateTitle': (params) => {
      const o = fields(params)
      const language = optionalLanguageTag(o)
      return { sessionId: sessionId(o), ...(language === undefined ? {} : { language }) }
    },
    'sessions.close': session,
    'sessions.pin': (params) => {
      const o = fields(params)
      const pinned = flag(o, 'pinned')
      let scope: SessionPinScope | undefined
      if (o.scope !== undefined) {
        if (!isSessionPinScope(o.scope)) {
          throw invalidParams('scope must be global, project or sidebar')
        }
        scope = o.scope
      }
      return {
        sessionId: sessionId(o),
        pinned,
        ...(scope === undefined ? {} : { scope }),
      }
    },
    'sessions.settle': (params) => {
      const o = fields(params)
      const expectedRevision =
        o.expectedRevision === undefined ? undefined : nonNegInt(o, 'expectedRevision')
      return {
        sessionId: sessionId(o),
        settled: flag(o, 'settled'),
        ...(expectedRevision === undefined ? {} : { expectedRevision }),
      }
    },
    'sessions.undoOrganization': (params) => {
      const o = fields(params)
      return {
        sessionId: sessionId(o),
        operationId: string(o, 'operationId', ID_CHARS),
        expectedRevision: nonNegInt(o, 'expectedRevision'),
      }
    },
    'sessions.archive': (params) => {
      const o = fields(params)
      const subSessions = optionalFlag(o, 'subSessions')
      return { sessionId: sessionId(o), ...(subSessions === undefined ? {} : { subSessions }) }
    },
    'sessions.archiveCompletedSubsessions': (params) => {
      const o = fields(params)
      const includeFailed = optionalFlag(o, 'includeFailed')
      let excludeIds: string[] | undefined
      if (o.excludeIds !== undefined) {
        if (!Array.isArray(o.excludeIds) || o.excludeIds.length > 50) {
          throw invalidParams('excludeIds must be an array of at most 50 session ids')
        }
        excludeIds = o.excludeIds.map((item) => {
          if (typeof item !== 'string' || item.trim() === '' || item.length > 200) {
            throw invalidParams('excludeIds entries must be non-empty session ids')
          }
          return item.trim()
        })
      }
      return {
        sessionId: sessionId(o),
        ...(includeFailed === undefined ? {} : { includeFailed }),
        ...(excludeIds === undefined ? {} : { excludeIds }),
      }
    },
    'sessions.unarchive': session,
    'sessions.markUnread': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), unread: flag(o, 'unread') }
    },
    'sessions.dismissReference': (params) => {
      const o = fields(params)
      const url = string(o, 'url', 500)
      const ref = githubReferenceOf(url)
      if (!ref) throw invalidParams('url is not a GitHub reference')
      return { sessionId: sessionId(o), url: ref.url }
    },
    'sessions.delete': session,
    'sessions.takeReturned': (params) => {
      const o = fields(params)
      if (o.sessionId === undefined) return {}
      return { sessionId: o.sessionId === null ? null : sessionId(o) }
    },
    'sessions.reportDrafts': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.sessionIds) || o.sessionIds.length > KEPT_SESSIONS) {
        throw invalidParams(`sessionIds must be an array of at most ${KEPT_SESSIONS} session ids`)
      }
      return { sessionIds: o.sessionIds.map((value) => sessionId({ sessionId: value })) }
    },
    'sessions.unreadable': (params) => {
      const { seen } = fields(params)
      if (seen === undefined) return {}
      if (!Array.isArray(seen) || seen.length > MAX_UNREADABLE_SEEN) {
        throw invalidParams(`seen must be an array of at most ${MAX_UNREADABLE_SEEN} ids`)
      }
      return { seen: seen.map((id) => string({ id }, 'id', MAX_UNREADABLE_ID_CHARS)) }
    },
    'sessions.countInactive': (params) => {
      const { days } = fields(params)
      if (!isIdleArchiveDays(days)) {
        throw invalidParams(`days must be one of ${IDLE_ARCHIVE_DAYS.join(', ')}`)
      }
      return { days }
    },
    'sessions.removeEmpty': (params) => {
      const keep = fields(params).keep
      if (!Array.isArray(keep) || keep.length > KEPT_SESSIONS) {
        throw invalidParams(`keep must be an array of at most ${KEPT_SESSIONS} session ids`)
      }
      return {
        keep: keep.map((id: unknown, index) => {
          if (typeof id !== 'string' || id.length === 0 || id.length > ID_CHARS) {
            throw invalidParams(`keep[${index}] must be a session id`)
          }
          return id
        }),
      }
    },
    'sessions.removeAll': none,
    'commands.list': none,
    'permissions.respond': (params) => permissionResponseParams(params),
    'sessions.answerProjectMcp': (params) => {
      const o = fields(params)
      if (o.decision !== 'use' && o.decision !== 'all' && o.decision !== 'skip') {
        throw invalidParams('decision must be use, all or skip')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
    'sessions.answerProjectHooks': (params) => {
      const o = fields(params)
      if (o.decision !== 'use' && o.decision !== 'all' && o.decision !== 'skip') {
        throw invalidParams('decision must be use, all or skip')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
    'sessions.allowProjectConfig': (params) => ({ sessionId: sessionId(fields(params)) }),
    'sessions.trustGeminiFolder': (params) => {
      const o = fields(params)
      const id = sessionId(o)
      if (o.optionId === undefined && o.value === undefined) return { sessionId: id }
      const value = o.value
      if (typeof value !== 'boolean' && typeof value !== 'string') {
        throw invalidParams('value must be a string or a boolean')
      }
      if (typeof value === 'string' && (value.length === 0 || value.length > TEXT_CHARS)) {
        throw invalidParams(`value must be 1 to ${TEXT_CHARS} characters`)
      }
      return { sessionId: id, optionId: string(o, 'optionId', ID_CHARS), value }
    },
    'sessions.answerReport': (params) => {
      const o = fields(params)
      const outcome = fields(o.outcome)
      let parsed: ProblemReportOutcome
      if (outcome.kind === 'sent') {
        parsed = { kind: 'sent', reportId: string(outcome, 'reportId', ID_CHARS) }
      } else if (outcome.kind === 'saved' || outcome.kind === 'skipped') {
        parsed = { kind: outcome.kind }
      } else {
        throw invalidParams('outcome.kind must be sent, saved or skipped')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        outcome: parsed,
      }
    },
    'sessions.answerMemory': (params) => {
      const o = fields(params)
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: memoryDecision(o),
      }
    },
    'sessions.answerBotTargetAccess': (params) => {
      const o = fields(params)
      if (
        o.decision !== 'allow_once' &&
        o.decision !== 'allow_permanent' &&
        o.decision !== 'decline'
      ) {
        throw invalidParams('decision must be allow_once, allow_permanent, or decline')
      }
      const decision: BotTargetAccessDecision = o.decision
      let projectMode: BotHostProjectMode | undefined
      if (o.projectMode !== undefined) {
        if (!isBotHostProjectMode(o.projectMode)) {
          throw invalidParams('projectMode must be all_projects or selected_projects')
        }
        projectMode = o.projectMode
      }
      let projectPaths: string[] | undefined
      if (o.projectPaths !== undefined) {
        if (!Array.isArray(o.projectPaths) || o.projectPaths.length > BOT_MAX_TARGETS) {
          throw invalidParams(`projectPaths must be an array of at most ${BOT_MAX_TARGETS} paths`)
        }
        projectPaths = []
        for (const item of o.projectPaths) {
          if (typeof item !== 'string' || item.trim().length === 0 || item.length > PATH_CHARS) {
            throw invalidParams('projectPaths entries must be non-empty path strings')
          }
          projectPaths.push(item.trim())
        }
      }
      let registerProject: boolean | undefined
      if (o.registerProject !== undefined) {
        if (typeof o.registerProject !== 'boolean') {
          throw invalidParams('registerProject must be a boolean')
        }
        registerProject = o.registerProject
      }
      let unregisterProject: boolean | undefined
      if (o.unregisterProject !== undefined) {
        if (typeof o.unregisterProject !== 'boolean') {
          throw invalidParams('unregisterProject must be a boolean')
        }
        unregisterProject = o.unregisterProject
      }
      if (registerProject === true && unregisterProject === true) {
        throw invalidParams('registerProject and unregisterProject cannot both be true')
      }
      if (registerProject === true && decision !== 'allow_permanent') {
        throw invalidParams('registerProject requires decision allow_permanent')
      }
      if (unregisterProject === true && decision !== 'allow_permanent') {
        throw invalidParams('unregisterProject requires decision allow_permanent')
      }
      if (
        decision !== 'decline' &&
        (projectMode ?? 'selected_projects') === 'selected_projects' &&
        (!projectPaths || projectPaths.length === 0)
      ) {
        throw invalidParams('Select at least one project when authorizing selected_projects')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision,
        ...(projectMode === undefined ? {} : { projectMode }),
        ...(projectPaths === undefined ? {} : { projectPaths }),
        ...(o.level === undefined ? {} : { level: grantLevel(o.level) }),
        ...(registerProject === undefined ? {} : { registerProject }),
        ...(unregisterProject === undefined ? {} : { unregisterProject }),
      }
    },
    'sessions.undoMemory': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'sessions.answerBotSshAccess': (params) => {
      const o = fields(params)
      if (
        o.decision !== 'allow_once' &&
        o.decision !== 'allow_permanent' &&
        o.decision !== 'decline'
      ) {
        throw invalidParams('decision must be allow_once, allow_permanent, or decline')
      }
      if (o.level !== undefined && o.level !== 'read' && o.level !== 'exec') {
        throw invalidParams('level must be read or exec')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
        ...(o.level === undefined ? {} : { level: o.level }),
      }
    },
    'sessions.answerSshAccess': (params) => {
      const o = fields(params)
      if (o.decision !== 'allow' && o.decision !== 'allow_readonly' && o.decision !== 'deny') {
        throw invalidParams('decision must be allow, allow_readonly, or deny')
      }
      const dur = o.durationMinutes
      if (dur !== undefined && dur !== 15 && dur !== 30 && dur !== 0) {
        throw invalidParams('durationMinutes must be 15, 30, or 0')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
        ...(dur === undefined ? {} : { durationMinutes: dur }),
      }
    },
    'sessions.answerSshExec': (params) => {
      const o = fields(params)
      if (o.decision !== 'run' && o.decision !== 'deny') {
        throw invalidParams('decision must be run or deny')
      }
      if (o.canary !== undefined && typeof o.canary !== 'boolean') {
        throw invalidParams('canary must be a boolean')
      }
      if (
        o.canaryAlias !== undefined &&
        (typeof o.canaryAlias !== 'string' || o.canaryAlias.length > 80)
      ) {
        throw invalidParams('canaryAlias must be a string')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
        ...(o.canary === undefined ? {} : { canary: o.canary }),
        ...(o.canaryAlias === undefined ? {} : { canaryAlias: o.canaryAlias }),
      }
    },
    'sessions.answerSshRollout': (params) => {
      const o = fields(params)
      if (o.decision !== 'continue' && o.decision !== 'stop') {
        throw invalidParams('decision must be continue or stop')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
    'sessions.setProvider': (params) => {
      const o = fields(params)
      const provider = validateOptionalSessionProvider(o.provider)
      if (provider === undefined) throw invalidParams('provider must be an object or null')
      const sameProtocol = optionalFlag(o, 'sameProtocol')
      return {
        sessionId: sessionId(o),
        provider,
        ...(sameProtocol !== undefined ? { sameProtocol } : {}),
      }
    },
  }
}
