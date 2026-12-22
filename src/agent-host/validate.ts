// Hand-written guards for every request on the agent host port. A validator returns a fresh
// params object with only the known fields, or throws `invalid_params` before anything runs.

import { isHarnessId, START_MODE_CHARS, type HarnessId } from '@shared/agents'
import {
  isMigrationSourceId,
  MIGRATION_MAX_BOTS,
  validateMigrationPlanV1,
  type MigrationApplyOptions,
  type MigrationBotImportOverride,
} from '@shared/migration-contract'
import {
  isSessionImportTier,
  MAX_DISCOVER_LIMIT,
  MAX_IMPORT_BATCH_CONCURRENCY,
  MAX_IMPORT_BATCH_ITEMS,
  type SessionImportBatchItem,
} from '@shared/session-import'
import { AGENT_NAME_CHARS } from '@shared/settings'
import {
  isPinnedSessionSortMode,
  isSessionPinScope,
  isSessionSortMode,
  MAX_ARCHIVED_LIST_LIMIT,
  MAX_PINNED_PROJECT_ORDER,
  MAX_SESSION_ORDER,
  PINNED_NO_PROJECT_KEY,
  THOUGHT_TRANSLATE_MAX_CHARS,
  type AgentInstallMethod,
  type HostMethod,
  type HostParams,
  type PinnedSessionSortMode,
  type SessionPinScope,
} from '@shared/agent-host'
import { MAX_TERMINAL_COMMAND, replyCommandProblem } from '@shared/terminal-agent'
import { artifactPathProblem } from '@shared/artifact-files'
import { checkedStyle, EDIT_TEXT_CHARS } from '@shared/artifact-runtime/page-messages'
import { ARTIFACT_ID, ARTIFACT_TITLE_CHARS, longer } from '@shared/artifacts'
import { EXPORT_FORMATS, type ArtifactExportFormat } from '@shared/artifact-types'
import { CanvasError, parseCanvasOps, type CanvasOp } from '@shared/canvas-doc'
import { PARAMS_MAX, type ParamValue } from '@shared/artifact-params'
import { parseArtifactPosition } from '@shared/artifact-positions'
import { projectFileProblem } from '@shared/artifact-project-file'
import { officeFileProblem } from '@shared/artifact-office-file'
import {
  isAvatarPackImageMime,
  isValidAvatarPackAvatarId,
  isValidAvatarPackId,
  validatePackAvatarBundle,
  type PackAvatarBundle,
} from '@shared/avatar-packs'
import {
  BOT_AVATAR_MIME_TYPES,
  BOT_MAX_TARGETS,
  BOT_NAME_CHARS,
  normalizeBotAvatar,
  isBotHostProjectMode,
  isBotSessionRef,
  isBotWorkVisibility,
  normalizeBotChannelConfig,
  BOT_CHANNEL_REPLY_CHARS,
  BOT_CHAT_TITLE_CHARS,
  BOT_MAX_AUTHORIZED_ROOTS,
  normalizeBotChannels,
  normalizeBotGrantHolds,
  parseBotChannelProject,
  BOT_SPACE_ADD_MAX_BYTES,
  type BotAvatarMimeType,
  type BotChannelBindingPatch,
  type BotChannelConfig,
  type BotHostProjectMode,
  type BotTargetAccessDecision,
  isBotAvatarPalette,
  type BotWebhookInput,
} from '@shared/bots'
import { isBotDeliveryAction, parseBotDelivery } from '@shared/bot-delivery'
import {
  parseSessionBrowserTabs,
  type BrowserCallAnswer,
  type BrowserOriginAnswer,
  type BrowserOriginDecision,
} from '@shared/browser'
import {
  isBotChannelReplyLength,
  isBotChannelReplySend,
  parseBotChannelKey,
} from '@shared/plugin-bot-channels'
import { isControlOutcome, isSurfaceAccessDecision } from '@shared/control'
import {
  isComputerAppDecision,
  isComputerToolName,
  type RemoteComputerCaller,
  type RemoteComputerControlAction,
} from '@shared/computer-use'
import { FILE_READ_LIMIT, fileReadLimit, type ProjectFolderLink } from '@shared/files'
import {
  FOLDER_NAME_MAX_CHARS,
  folderNameErrorMessage,
  validateFolderName,
} from '@shared/folder-name'
import { GENUI_KEY_PATTERN, GENUI_LIMITS, validateGenUiState, type GenUiState } from '@shared/genui'
import { DECISION_LIMITS } from '@shared/decision'
import { AGENT_INBOX_LIMITS, validateAgentInboxAnswer } from '@shared/agent-inbox'
import type { TurnUndoFileDigest } from '@shared/turn-undo'
import {
  skillNameProblem,
  skillRepositoryId,
  type ExternalSkillConflictStrategy,
} from '@shared/marketplace'
import { MAX_TOOLS_OFF } from '@shared/mcp-insight'
import {
  isWorkflowPermissionMode,
  type ModeRank,
  type WorkflowPermissionMode,
} from '@shared/permission-modes'
import {
  DIRECTORY_CURSOR,
  HANDLE,
  CATEGORY_SLUG,
  LISTING_DESCRIPTION_CHARS,
  PIN_PATH,
  parseDraftEdits,
  LISTING_SCREENSHOTS,
  MARKET_ICON_TYPES,
  PUBLISH_VISIBILITIES,
  LOCALE_CODE,
  LISTING_NAME_CHARS,
  LISTING_NOTES_CHARS,
  isPublishableKind,
  type MarketIconType,
  type PublishVisibility,
  type MarketDirectorySort,
  type MarketRuntimeTier,
} from '@shared/market-publish'
import {
  GIT_GRAPH_MAX_LIMIT,
  GIT_GRAPH_MAX_SKIP,
  GITHUB_LOGIN,
  GITHUB_PULL_REQUEST_URL,
  githubReferenceOf,
  isRepositoryName,
  MAX_STASH_MESSAGE_LENGTH,
} from '@shared/git'
import type { Platform } from '@shared/platform'
import {
  isValidProjectGroupId,
  MAX_PROJECT_GROUP_NAME,
  MAX_PROJECT_GROUPS,
  validateProjectGroupName,
} from '@shared/project-groups'
import { REPORT_ERROR_MAX, REPORT_ORIGINS, type ReportOrigin } from '@shared/report'
import {
  MAX_CHECKED_STEP_PATHS,
  MAX_STEP_ALLOWED_PATHS,
  MAX_WORKFLOW_DURATION_MINUTES,
  MAX_WORKFLOW_ROUNDS,
  STEP_INPUT_CHOICE_CHARS,
  TASK_NOTE_CHARS,
  TASK_TEXT_CHARS,
  TASK_TITLE_CHARS,
} from '@shared/workflow'
import { isPermissionScope } from '@shared/routines'
import { ATTACHMENT_BYTES, PROMPT_BYTES, SIDE_QUOTE_CHARS, sentBytes } from '@shared/attachments'
import type { RemoteStarterRef } from '@shared/host-dispatch'
import {
  QUEUED_COMMENTS_TEXT,
  isAgentId,
  isQueuedComments,
  parseFromSession,
  type AgentId,
  type FromSession,
  type ProblemReportOutcome,
} from '@shared/thread'
import { invalidParams } from './errors'
import { t } from './i18n'
import { THEME_PACKAGE_MAX_BYTES } from '@shared/themes'
import { bundleToken } from './marketplace/bundles'
import { isCompletablePath } from './path-completion'
import { isAbsolutePath } from './paths'
import { PLUGIN_SECRET_BYTES, PLUGIN_SETTING_CHARS } from '@shared/plugins'
import { PLUGIN_REF_LIMITS } from '@shared/plugin-refs'
import { validateProjectIcon, type ProjectIcon } from '@shared/project-icon'
import {
  PROJECT_SCRIPT_ID_MAX,
  PROJECT_SCRIPT_ID_RE,
  validateProjectScripts,
  type ProjectScript,
} from '@shared/project-scripts'
import { MAX_IGNORED_REPOSITORIES, normalizeRepositoryPath } from './project-repositories'
import { MAX_PROJECT_FOLDERS, PROJECT_NAME_MAX } from './projects'
import { TITLE_CHARS } from './session-tools/limits'
import { SHEET_LIMITS, type SheetResults } from '@shared/artifact-sheet'
import {
  validateApiKeyValue,
  validateEndpoints,
  validateProviderCreate,
  validateProviderId,
  validateProviderRefreshModels,
  validateProviderSyncApply,
  validateProviderTest,
  validateProviderUpdate,
} from './providers/validate'
import {
  validateAgentProviderAgentParam,
  validateAgentProviderDisconnect,
  validateAgentProviderImport,
  validateAgentProviderSetDefault,
  validateAgentProviderSetOfficialDisabled,
  validateAgentProvidersSetSelected,
  validateAgentProviderUpdateBinding,
  validateOptionalSessionProvider,
  validateProvidersDiscover,
} from './providers/agent-validate'
import {
  absolutePath,
  fields,
  optionalString,
  ID_CHARS,
  sessionId,
  agentId,
  optionalFlag,
  string,
  type Fields,
  PATH_CHARS,
  none,
  TEXT_CHARS,
  flag,
  languageTag,
  URL_CHARS,
  relativePath,
  optionalLanguageTag,
  harnessIdField,
  agentIdField,
  ACP_ID_CHARS,
  position,
  nonNegInt,
  count,
  boundedText,
  optionalBotWorkspacePath,
  botWorkspacePath,
  bytes,
  optionalNote,
  hostFsPath,
  relativePaths,
  relativeFolder,
  hostFsPaths,
  version,
  callId,
} from './validate/fields'
import {
  artifactId,
  commentAnchor,
  commentBody,
  threadId,
  commentIndex,
  SENT_THREADS,
  sentCommentsList,
  htmlPath,
  offset,
} from './validate/artifacts'
import {
  modelValues,
  worktreeSettings,
  worktreeSettingsChanges,
  worktreeRequest,
  inspection,
  baseRef,
  optionalTagNames,
  refName,
  objectId,
  gitPaths,
  gitPath,
  gitChangeEntries,
  optionalStashOid,
  stashRef,
  WATCHED_REFERENCES,
} from './validate/git'
import {
  marketRead,
  mcpChoices,
  marketServerId,
  serverUrl,
  probeHeaders,
  libraryServerId,
  mcpCallQuery,
  skillSource,
  publishListingText,
  listingId,
  listingVersion,
  publisherHandle,
  listingChange,
  listingTextWrite,
  sourceDraft,
  pluginSource,
  pluginToken,
  installedPlugin,
  pluginSettingKey,
  pluginChannelKinds,
  pluginToolAgents,
  pluginView,
  viewParams,
  pluginViewAction,
  pluginActionRun,
  refId,
} from './validate/marketplace'
import {
  terminalTarget,
  configValues,
  stepAllowedPaths,
  promptContent,
  validateImportReplica,
  optionalSwitchRole,
  sideImages,
  permissionResponseParams,
  HASH,
  botChannelKeyField,
  optionalUsageFilterValue,
  thumbnail,
} from './validate/sessions'
import { routineDraft, routineId, routineChanges } from './validate/routines'
import {
  botDraft,
  botChanges,
  botChatStart,
  grantLevel,
  botMoveBundle,
  externalMaxLevel,
  botWebhookInput,
  webhookId,
  botGrants,
} from './validate/bots'
import {
  memoryDecision,
  memoryListParams,
  memoryScope,
  memoryId,
  memoryDraft,
  memoryProviders,
  memoryBackendId,
} from './validate/memory'
import { roleSave, roleSlug } from './validate/roles'
import {
  workflowId,
  workflowAddSource,
  workflowSave,
  workflowPlan,
  WORKFLOW_HASH,
  stepId,
  stepPickOf,
  workflowSettingsChange,
  suggestionId,
  answerSuggestion,
  taskId,
  checkRoles,
  taskStart,
  optionalStepInputAttachments,
  optionalPositiveCap,
  autoModelPoolOf,
} from './validate/workflows'
import { autoFixPullRequest } from './validate/autofix'
import { dayStarts, range, clock } from './validate/usage'
import {
  sshDraftProbeParams,
  SSH_REQUEST_ID_CHARS,
  sshAgentProvider,
  sshPathField,
} from './validate/ssh'
/** As many skills as the settings keep. */
const MAX_SKILL_ITEMS = 500
const TURN_UNDO_TOOL_LIMIT = 500
const TURN_UNDO_DIGEST_LIMIT = 1_000
const TURN_UNDO_PATH_CHARS = 4_096
const SHA256_HEX = /^[0-9a-f]{64}$/
// A remote Bot work session's delivery note: the role file and a few lines around it.
const BOT_CONTEXT_CHARS = 24_000
// A side question, which a hidden session gets with carried context.
const SIDE_QUESTION_CHARS = 32_000
// Sessions with a draft, as a client names them.
const KEPT_SESSIONS = 10_000
// Sessions one archive or delete may take at once, as a selection in the sidebar can.
const STAKED_SESSIONS = 10_000
// The panes a split view shows at most, which a window reports as in front.
const SHOWN_SESSIONS = 9
// The Marketplace's search, which the registry matches against server names.
const MARKET_QUERY_MIN = 3
const MARKET_QUERY_MAX = 100
// What a search of the conversations takes: a few words.
const SEARCH_QUERY_CHARS = 200
// What a bundle's install form sends for its arguments: values by user_config key.
const BUNDLE_VALUES = 64
const BUNDLE_KEY = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/
const BUNDLE_VALUE_CHARS = 16_384
// Attachments the drafts name, checked once at launch.
const HELD_ATTACHMENTS = 100_000
const INSTALL_METHODS: ReadonlySet<unknown> = new Set<AgentInstallMethod['id']>([
  'archive',
  'brew',
  'script',
  'winget',
  'npm',
])

// A request's byte ranges; a request holds a few dozen lines at most.
const RAW_HANDLE_CHARS = 16_384

const ORIGIN_ANSWERS: ReadonlySet<unknown> = new Set<BrowserOriginAnswer>([
  'session',
  'project',
  'deny',
  'timeout',
])
const ORIGIN_DECISIONS: ReadonlySet<unknown> = new Set<BrowserOriginDecision>([
  'session',
  'project',
  'deny',
])

/** An http(s) origin as a browser names it: scheme, host and port alone. */
function isOrigin(value: string): boolean {
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === value
  } catch {
    return false
  }
}

type Validators = { [M in HostMethod]: (params: unknown) => HostParams<M> }

// What a report to the Kettu Marketplace says at most, as the service takes it.
const REPORT_CHARS = 2_000

// What one import names: each agent's memory of each project, and the entries ticked for global.
const MEMORY_IMPORT_SOURCES = 1_000
const MEMORY_IMPORT_KEYS = 10_000

export function createValidators(platform: Platform): Validators {
  const project = (params: unknown): { projectPath: string } => ({
    projectPath: absolutePath(fields(params), 'projectPath', platform),
  })
  const watching = (params: unknown): { projectPath: string; watcher?: string } => {
    const o = fields(params)
    const watcher = optionalString(o, 'watcher', ID_CHARS)
    return {
      projectPath: absolutePath(o, 'projectPath', platform),
      ...(watcher === undefined ? {} : { watcher }),
    }
  }
  const folder = (params: unknown): { path: string } => ({
    path: absolutePath(fields(params), 'path', platform),
  })
  const session = (params: unknown): { sessionId: string } => ({
    sessionId: sessionId(fields(params)),
  })
  const agent = (params: unknown): { agentId: AgentId } => ({ agentId: agentId(fields(params)) })
  const agentWithForce = (params: unknown): { agentId: AgentId; force?: boolean } => {
    const o = fields(params)
    const force = optionalFlag(o, 'force')
    return { agentId: agentId(o), ...(force !== undefined ? { force } : {}) }
  }
  const artifact = (params: unknown): { id: string } => ({ id: artifactId(fields(params)) })
  const queueItem = (params: unknown): { sessionId: string; itemId: string } => {
    const o = fields(params)
    return { sessionId: sessionId(o), itemId: string(o, 'itemId', ID_CHARS) }
  }
  const mediaFile = (o: Fields): { projectPath: string; path: string } => {
    const written = string(o, 'path', PATH_CHARS)
    if (written.includes('\0')) throw invalidParams('path contains a NUL character')
    return { projectPath: absolutePath(o, 'projectPath', platform), path: written }
  }

  return {
    'agents.list': none,
    'agents.check': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      return o.agentId === undefined ? {} : { agentId: agentId(o) }
    },
    'agents.reloadEnvironment': none,
    'agents.detectedPrograms': none,
    'agents.environment': none,
    'proxy.status': none,
    'proxy.test': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      const parsedAgentId = o.agentId === undefined ? undefined : agentId(o)
      const url = optionalString(o, 'url', 2048)
      if (url !== undefined && /[\r\n\0]/.test(url)) {
        throw invalidParams('url must be a single-line proxy URL')
      }
      return {
        ...(parsedAgentId !== undefined ? { agentId: parsedAgentId } : {}),
        ...(url !== undefined ? { url } : {}),
      }
    },
    'agents.authenticate': (params) => {
      const o = fields(params)
      return { agentId: agentId(o), methodId: string(o, 'methodId', ID_CHARS) }
    },
    'agents.cancelSignIn': agent,
    'agents.startAgyLogin': agent,
    'agents.finishAgyLogin': (params) => {
      const o = fields(params)
      const code = string(o, 'code', 8192)
      if (!code.trim() || /[\r\n\0]/.test(code)) {
        throw invalidParams('code must be a single-line authorization code or callback URL')
      }
      return { agentId: agentId(o), code }
    },
    'agents.cancelAgyLogin': agent,
    'agents.probeAgyFolder': (params) => {
      const o = fields(params)
      return { folder: absolutePath(o, 'folder', platform) }
    },
    'agents.logout': agent,
    'agents.clearCredentials': agent,
    'agents.checkSharedAccount': (params) => {
      const o = fields(params)
      return {
        agentId: agentId(o),
        ...(o.accept !== undefined ? { accept: string(o, 'accept', 512) } : {}),
      }
    },
    'agents.providerAction': (params) => {
      const o = fields(params)
      const providerId = string(o, 'providerId', ID_CHARS)
      if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(providerId)) {
        throw invalidParams('providerId contains invalid characters')
      }
      const action = o.action
      if (action !== 'logout' && action !== 'activate' && action !== 'set-key') {
        throw invalidParams('action must be logout, activate or set-key')
      }
      const base = { agentId: agentId(o), providerId, action }
      if (action === 'set-key') {
        if (o.credentialId !== undefined) throw invalidParams('set-key takes no credentialId')
        const key = string(o, 'key', 4096)
        if (/[\r\n\0]/.test(key) || !key.trim()) throw invalidParams('key is invalid')
        return { ...base, action, key }
      }
      if (o.key !== undefined) throw invalidParams('Only set-key accepts a key')
      return { ...base, action, credentialId: string(o, 'credentialId', ID_CHARS) }
    },
    'agents.retry': agent,
    'agents.reinstall': agent,
    'agents.checkUpdates': none,
    'agents.skipUpdate': agent,
    'agents.unskipUpdate': agent,
    'agents.update': agent,
    'agents.updateCli': agent,
    'agents.setApiKey': (params) => {
      const o = fields(params)
      const baseUrl = optionalString(o, 'baseUrl', 2048)
      const model = optionalString(o, 'model', 256)
      return {
        agentId: agentId(o),
        key: string(o, 'key', 4096),
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(model !== undefined ? { model } : {}),
      }
    },
    'agents.clearApiKey': agent,
    'agents.install': (params) => {
      const o = fields(params)
      const method = o.method
      if (method !== undefined && !INSTALL_METHODS.has(method)) {
        throw invalidParams('method must be archive, brew, script, winget or npm')
      }
      return {
        agentId: agentId(o),
        ...(method !== undefined ? { method: method as AgentInstallMethod['id'] } : {}),
      }
    },
    'agents.installOffer': agent,
    'agents.cancelTask': agent,
    'agents.uninstall': (params) => {
      const o = fields(params)
      if (o.removeProgram !== undefined && typeof o.removeProgram !== 'boolean') {
        throw invalidParams('removeProgram must be a boolean')
      }
      return {
        agentId: agentId(o),
        ...(o.removeProgram !== undefined ? { removeProgram: o.removeProgram as boolean } : {}),
      }
    },
    'agents.readOptions': (params) => {
      const o = fields(params)
      return {
        agentId: agentId(o),
        projectPath: o.projectPath === null ? null : absolutePath(o, 'projectPath', platform),
      }
    },
    'agents.readFirstOptions': agent,
    'agents.refreshLimits': agentWithForce,
    'agents.spendReset': (params) => {
      const o = fields(params)
      const creditId = string(o, 'creditId', ID_CHARS)
      if (!/^[\w-]+$/.test(creditId)) throw invalidParams('creditId is not a credit id')
      const requestId = string(o, 'requestId', ID_CHARS)
      // The vendor's idempotency key is a UUID v4, so a retry carries the same one.
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId)
      ) {
        throw invalidParams('requestId must be a UUID v4')
      }
      return { agentId: agentId(o), creditId, requestId }
    },
    'agents.details': agent,
    'agents.claudeSettings': agent,
    'agents.setClaudeSetting': (params) => {
      const o = fields(params)
      const change = fields(o.change)
      if (change.setting === 'promptCacheTtl') {
        const value = change.value
        if (value !== null && value !== '5m' && value !== '1h') {
          throw invalidParams('change.value must be 5m, 1h or null')
        }
        return { agentId: agentId(o), change: { setting: 'promptCacheTtl', value } }
      }
      if (change.setting !== 'autoCompactWindow') {
        throw invalidParams('change.setting must be autoCompactWindow or promptCacheTtl')
      }
      const value = change.value
      if (value !== null && typeof value !== 'number') {
        throw invalidParams('change.value must be a number or null')
      }
      return {
        agentId: agentId(o),
        change: {
          setting: 'autoCompactWindow',
          model: change.model === null ? null : string(change, 'model', 256),
          value,
        },
      }
    },
    'agents.autoCompact': agent,
    'agents.setAutoCompact': (params) => {
      const o = fields(params)
      const change = fields(o.change)
      const value = change.value
      if (value !== null && (typeof value !== 'number' || !Number.isInteger(value))) {
        throw invalidParams('change.value must be a whole number or null')
      }
      return {
        agentId: agentId(o),
        change: { model: change.model === null ? null : string(change, 'model', 256), value },
      }
    },
    'agents.codebuddySettings': agent,
    'agents.setCodebuddySite': (params) => {
      const o = fields(params)
      const change = fields(o.change)
      if (
        change.site !== 'automatic' &&
        change.site !== 'international' &&
        change.site !== 'china'
      ) {
        throw invalidParams('change.site must be international, china or automatic')
      }
      return { agentId: agentId(o), change: { site: change.site } }
    },
    'agents.refreshAccount': (params) => {
      const o = fields(params)
      const force = optionalFlag(o, 'force')
      const afterSignIn = optionalFlag(o, 'afterSignIn')
      return {
        agentId: agentId(o),
        ...(force !== undefined ? { force } : {}),
        ...(afterSignIn !== undefined ? { afterSignIn } : {}),
      }
    },
    'agents.options': none,
    'agents.pinModel': (params) => {
      const o = fields(params)
      return {
        agentId: agentId(o),
        model: string(o, 'model', TEXT_CHARS),
        pinned: flag(o, 'pinned'),
      }
    },
    'agents.setPinnedModels': (params) => {
      const o = fields(params)
      const reorder = optionalFlag(o, 'reorder')
      return {
        agentId: agentId(o),
        models: modelValues(o, 'models'),
        ...(reorder !== undefined ? { reorder } : {}),
      }
    },
    'agents.lightAgents': none,
    'agents.draftReport': (params) => {
      const o = fields(params)
      const absent = (key: string): boolean => o[key] === null || o[key] === undefined
      if (!absent('origin') && !(REPORT_ORIGINS as readonly unknown[]).includes(o.origin))
        throw invalidParams('origin is not a place reports open from')
      const error = o.error
      if (!absent('error') && (typeof error !== 'string' || error.length > REPORT_ERROR_MAX))
        throw invalidParams(`error must be text of at most ${REPORT_ERROR_MAX} characters`)
      const language = languageTag(o)
      return {
        origin: absent('origin') ? null : (o.origin as ReportOrigin),
        sessionId: absent('sessionId') ? null : sessionId(o),
        agentId: absent('agentId') ? null : agentId(o),
        error: absent('error') ? null : (error as string),
        language,
      }
    },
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
    'market.checkMcp': (params) => ({ serverId: marketServerId(fields(params)) }),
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
      return { serverId: libraryServerId(o), names: [...new Set(names as string[])] }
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
    'settings.answerChange': (params) => {
      const o = fields(params)
      if (o.decision !== 'change' && o.decision !== 'keep') {
        throw invalidParams('decision must be change or keep')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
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
    'settings.undoChange': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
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
        throw invalidParams('kind must be skill, workflow, mcp-server, agent-plugin or theme')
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
      if (sort !== undefined && sort !== 'popular' && sort !== 'recent' && sort !== 'official') {
        throw invalidParams('sort must be popular, recent or official')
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
      }
    },
    'market.communityListing': (params) => ({ id: listingId(fields(params)) }),
    'market.communityFeatured': (params) => {
      const { refresh } = marketRead(params)
      return refresh === undefined ? {} : { refresh }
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
      const message = string(o, 'message', REPORT_CHARS).trim()
      if (message === '') throw invalidParams('message must say what the problem is')
      return { id: listingId(o), message }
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
      if (!MARKET_ICON_TYPES.includes(o.type as MarketIconType)) {
        throw invalidParams('type must be image/png, image/jpeg or image/webp')
      }
      const data = string(o, 'data', Math.ceil((LISTING_SCREENSHOTS.bytes * 4) / 3) + 4)
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw invalidParams('data must be base64')
      return { id: listingId(o), type: o.type as MarketIconType, data }
    },
    'market.screenshot': (params) => {
      const shot = fields(fields(params).shot)
      const url = string(shot, 'url', 1024)
      if (
        !/^\/api\/v1\/marketplace\/listings\/[A-Za-z0-9_-]+\/screenshots\/[0-9a-f]{64}$/.test(url)
      ) {
        throw invalidParams('shot.url is not a listing screenshot')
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
        ...(handle !== undefined ? { handle } : {}),
        ...(listing !== undefined ? { listing } : {}),
      }
    },
    'agents.listSessions': (params) => {
      const o = fields(params)
      const cursor = optionalString(o, 'cursor', TEXT_CHARS)
      return {
        agentId: agentId(o),
        projectPath: absolutePath(o, 'projectPath', platform),
        ...(cursor !== undefined ? { cursor } : {}),
        ...(o.allFolders === true ? { allFolders: true } : {}),
      }
    },
    'projects.list': none,
    'projects.add': folder,
    'projects.update': (params) => {
      const o = fields(params)
      const path = absolutePath(o, 'path', platform)
      let name: string | null | undefined
      if (o.name !== undefined) {
        if (o.name === null) {
          name = null
        } else if (typeof o.name === 'string') {
          if (o.name.includes('\0')) throw invalidParams('name contains a NUL character')
          if (o.name.trim().length > PROJECT_NAME_MAX) {
            throw invalidParams(t('project.nameTooLong', { max: PROJECT_NAME_MAX }))
          }
          name = o.name
        } else {
          throw invalidParams('name must be a string or null')
        }
      }
      let folders: string[] | undefined
      if (o.folders !== undefined) {
        if (!Array.isArray(o.folders)) throw invalidParams('folders must be a list')
        if (o.folders.length === 0) throw invalidParams(t('project.atLeastOneFolder'))
        if (o.folders.length > MAX_PROJECT_FOLDERS) {
          throw invalidParams(`folders holds more than ${MAX_PROJECT_FOLDERS}`)
        }
        folders = o.folders.map((item, index) => {
          if (typeof item !== 'string' || item.length === 0) {
            throw invalidParams(`folders[${index}] must be a non-empty string`)
          }
          if (item.length > PATH_CHARS) {
            throw invalidParams(
              t('validate.tooLong', { key: `folders[${index}]`, max: PATH_CHARS }),
            )
          }
          if (item.includes('\0')) throw invalidParams(`folders[${index}] contains a NUL character`)
          if (!isAbsolutePath(item, platform)) {
            throw invalidParams(`folders[${index}] must be an absolute path`)
          }
          return item
        })
      }
      let icon: ProjectIcon | null | undefined
      if (o.icon !== undefined) {
        if (o.icon === null) {
          icon = null
        } else {
          const checked = validateProjectIcon(o.icon)
          if (!checked.ok) throw invalidParams(checked.reason)
          icon = checked.icon
        }
      }
      let ignoreRepositories: string[] | undefined
      if (o.ignoreRepositories !== undefined) {
        if (!Array.isArray(o.ignoreRepositories)) {
          throw invalidParams('ignoreRepositories must be a list')
        }
        if (o.ignoreRepositories.length > MAX_IGNORED_REPOSITORIES) {
          throw invalidParams(`ignoreRepositories holds more than ${MAX_IGNORED_REPOSITORIES}`)
        }
        ignoreRepositories = o.ignoreRepositories.map((item, index) => {
          if (typeof item !== 'string' || item.length === 0) {
            throw invalidParams(`ignoreRepositories[${index}] must be a non-empty string`)
          }
          if (item.length > PATH_CHARS) {
            throw invalidParams(
              t('validate.tooLong', { key: `ignoreRepositories[${index}]`, max: PATH_CHARS }),
            )
          }
          const normalized = normalizeRepositoryPath(item)
          if (normalized === null) {
            throw invalidParams(
              `ignoreRepositories[${index}] must be a relative path inside the project`,
            )
          }
          return normalized
        })
      }
      let scripts: ProjectScript[] | undefined
      if (o.scripts !== undefined) {
        const checked = validateProjectScripts(o.scripts)
        if (!checked.ok) throw invalidParams(checked.reason)
        scripts = checked.scripts
      }
      let groupId: string | null | undefined
      if (o.groupId !== undefined) {
        if (o.groupId === null) {
          groupId = null
        } else if (isValidProjectGroupId(o.groupId)) {
          groupId = o.groupId
        } else {
          throw invalidParams('groupId must be a valid project group id or null')
        }
      }
      let folderLink: ProjectFolderLink | undefined
      if (o.folderLink !== undefined) {
        const link = fields(o.folderLink)
        folderLink = {
          projectPath: absolutePath(link, 'projectPath', platform),
          path: relativePath(link, 'path', platform),
          target: absolutePath(link, 'target', platform),
        }
      }
      return {
        path,
        ...(name !== undefined ? { name } : {}),
        ...(folders !== undefined ? { folders } : {}),
        ...(icon !== undefined ? { icon } : {}),
        ...(ignoreRepositories !== undefined ? { ignoreRepositories } : {}),
        ...(scripts !== undefined ? { scripts } : {}),
        ...(groupId !== undefined ? { groupId } : {}),
        ...(folderLink !== undefined ? { folderLink } : {}),
      }
    },
    'projects.rescan': folder,
    'projects.detectIcons': folder,
    'projects.deepScan': (params) => {
      const o = fields(params)
      const path = absolutePath(o, 'path', platform)
      const scanId = optionalString(o, 'scanId', ID_CHARS)
      return {
        path,
        ...(scanId !== undefined ? { scanId } : {}),
      }
    },
    'projects.cancelDeepScan': (params) => {
      const o = fields(params)
      const path = absolutePath(o, 'path', platform)
      const scanId = optionalString(o, 'scanId', ID_CHARS)
      return {
        path,
        ...(scanId !== undefined ? { scanId } : {}),
      }
    },
    'projects.addRepository': (params) => {
      const o = fields(params)
      return {
        path: absolutePath(o, 'path', platform),
        repositoryPath: absolutePath(o, 'repositoryPath', platform),
      }
    },
    'projects.remove': folder,
    'projects.archive': folder,
    'projects.unarchive': folder,
    'projects.touch': folder,
    'projects.pin': (params) => {
      const o = fields(params)
      return {
        path: o.path === null ? null : absolutePath(o, 'path', platform),
        pinned: flag(o, 'pinned'),
      }
    },
    'projects.move': (params) => {
      const o = fields(params)
      let groupId: string | null | undefined
      if (o.groupId !== undefined) {
        if (o.groupId === null) {
          groupId = null
        } else if (isValidProjectGroupId(o.groupId)) {
          groupId = o.groupId
        } else {
          throw invalidParams('groupId must be a valid project group id or null')
        }
      }
      return {
        path: absolutePath(o, 'path', platform),
        before: o.before === null ? null : absolutePath(o, 'before', platform),
        ...(groupId !== undefined ? { groupId } : {}),
      }
    },
    'projects.groups': none,
    'projects.createGroup': (params) => {
      const o = fields(params)
      const checked = validateProjectGroupName(o.name)
      if (!checked.ok) {
        if (checked.reason === 'too_long') {
          throw invalidParams(t('project.groupNameTooLong', { max: MAX_PROJECT_GROUP_NAME }))
        }
        throw invalidParams(t('project.groupNameEmpty'))
      }
      return { name: checked.name }
    },
    'projects.renameGroup': (params) => {
      const o = fields(params)
      if (!isValidProjectGroupId(o.id)) {
        throw invalidParams('id must be a valid project group id')
      }
      const checked = validateProjectGroupName(o.name)
      if (!checked.ok) {
        if (checked.reason === 'too_long') {
          throw invalidParams(t('project.groupNameTooLong', { max: MAX_PROJECT_GROUP_NAME }))
        }
        throw invalidParams(t('project.groupNameEmpty'))
      }
      return { id: o.id, name: checked.name }
    },
    'projects.deleteGroup': (params) => {
      const o = fields(params)
      if (!isValidProjectGroupId(o.id)) {
        throw invalidParams('id must be a valid project group id')
      }
      return { id: o.id }
    },
    'projects.reorderGroups': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.ids) || o.ids.length > MAX_PROJECT_GROUPS) {
        throw invalidParams(`ids must be an array of at most ${MAX_PROJECT_GROUPS} group ids`)
      }
      const seen = new Set<string>()
      const ids: string[] = []
      for (const entry of o.ids) {
        if (!isValidProjectGroupId(entry)) {
          throw invalidParams('each ids entry must be a valid project group id')
        }
        if (!seen.has(entry)) {
          seen.add(entry)
          ids.push(entry)
        }
      }
      return { ids }
    },
    'projects.setPinnedOrder': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.order) || o.order.length > MAX_PINNED_PROJECT_ORDER) {
        throw invalidParams(`order must be an array of at most ${MAX_PINNED_PROJECT_ORDER} entries`)
      }
      const seen = new Set<string>()
      const order: string[] = []
      for (const entry of o.order) {
        if (
          typeof entry !== 'string' ||
          entry.length === 0 ||
          entry.length > PATH_CHARS ||
          entry.includes('\0')
        ) {
          throw invalidParams('each order entry must be a valid pinned project key')
        }
        const valid =
          entry === PINNED_NO_PROJECT_KEY ||
          /^no-project:[0-9a-f]{32}$/.test(entry) ||
          /^kettu-host:[0-9a-f]{32}:[\s\S]+$/.test(entry) ||
          isAbsolutePath(entry, platform)
        if (!valid) {
          throw invalidParams('each order entry must be an absolute path or pinned folder key')
        }
        if (!seen.has(entry)) {
          seen.add(entry)
          order.push(entry)
        }
      }
      return { order }
    },
    'projects.setSessionSort': (params) => {
      const o = fields(params)
      const pinned = o.pinned === undefined ? undefined : flag(o, 'pinned')
      const rawSort = o.sort
      let sort: PinnedSessionSortMode
      let path: string | null | undefined
      if (pinned === true) {
        if (o.path !== undefined) throw invalidParams('path must be omitted when pinned is true')
        if (!isPinnedSessionSortMode(rawSort)) {
          throw invalidParams('sort must be one of pin, activity, created, name, custom')
        }
        sort = rawSort
      } else {
        if (!isSessionSortMode(rawSort)) {
          throw invalidParams('sort must be one of activity, created, name, custom')
        }
        sort = rawSort
        path = o.path === null ? null : absolutePath(o, 'path', platform)
      }
      let order: string[] | undefined
      if (o.order !== undefined) {
        if (!Array.isArray(o.order) || o.order.length > MAX_SESSION_ORDER) {
          throw invalidParams(`order must be an array of at most ${MAX_SESSION_ORDER} ids`)
        }
        const seen = new Set<string>()
        order = []
        for (const entry of o.order) {
          if (typeof entry !== 'string' || entry.length === 0 || entry.length > 200) {
            throw invalidParams('each order entry must be a non-empty string up to 200 chars')
          }
          if (!seen.has(entry)) {
            seen.add(entry)
            order.push(entry)
          }
        }
      }
      return {
        ...(path !== undefined ? { path } : {}),
        ...(pinned !== undefined ? { pinned } : {}),
        sort,
        ...(order !== undefined ? { order } : {}),
      }
    },
    'projects.noProject': none,
    'projects.worktreeSettings': folder,
    'projects.setWorktreeSettings': (params) => {
      const o = fields(params)
      return {
        path: absolutePath(o, 'path', platform),
        settings: worktreeSettings(o.settings, platform),
      }
    },
    'projects.updateWorktreeSettings': (params) => {
      const o = fields(params)
      return {
        path: absolutePath(o, 'path', platform),
        changes: worktreeSettingsChanges(o.changes, platform),
      }
    },
    'projects.mcp': folder,
    'paths.complete': (params) => {
      const value = string(fields(params), 'path', PATH_CHARS)
      if (value.includes('\0')) throw invalidParams('path contains a NUL character')
      if (!isCompletablePath(value, platform)) {
        throw invalidParams('path must be an absolute path or start with ~')
      }
      return { path: value }
    },
    'paths.drives': none,
    'paths.mkdir': (params) => {
      const o = fields(params)
      const parent = string(o, 'parent', PATH_CHARS)
      if (parent.includes('\0')) throw invalidParams('parent contains a NUL character')
      if (!isCompletablePath(parent, platform)) {
        throw invalidParams('parent must be an absolute path or start with ~')
      }
      const name = string(o, 'name', FOLDER_NAME_MAX_CHARS)
      const problem = validateFolderName(name, platform)
      if (problem !== null) throw invalidParams(folderNameErrorMessage(problem))
      return { parent, name }
    },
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
        }
      }
      const requestId = optionalString(o, 'requestId', ID_CHARS)
      if (requestId !== undefined && !requestId.trim()) {
        throw invalidParams('requestId must not be blank')
      }
      const registerProject = optionalFlag(o, 'registerProject')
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
        ...(o.worktree !== undefined ? { worktree: worktreeRequest(o.worktree, platform) } : {}),
        ...(requestId !== undefined ? { requestId } : {}),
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
      }
    },
    'sessions.prompt': (params) => {
      const o = fields(params)
      const language = optionalLanguageTag(o)
      return {
        sessionId: sessionId(o),
        content: promptContent(o.content),
        ...(language !== undefined ? { language } : {}),
      }
    },
    'sessions.attachEarly': session,
    'sessions.setDrafts': (params) => {
      const { sessionIds } = fields(params)
      if (!Array.isArray(sessionIds)) throw invalidParams('sessionIds must be a list')
      if (sessionIds.length > KEPT_SESSIONS) {
        throw invalidParams(`sessionIds holds more than ${KEPT_SESSIONS}`)
      }
      return { sessionIds: sessionIds.map((value) => sessionId({ sessionId: value })) }
    },
    'sessions.cancel': session,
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
    'host.load.watch': none,
    'host.load.unwatch': none,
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
    'worktrees.inspect': session,
    'worktrees.remove': (params) => {
      const o = fields(params)
      if (o.branch !== 'keep' && o.branch !== 'delete') {
        throw invalidParams('branch must be "keep" or "delete"')
      }
      return {
        sessionId: sessionId(o),
        branch: o.branch,
        expected: inspection(o.expected, platform),
      }
    },
    'worktrees.retrySetup': session,
    'worktrees.skipSetup': session,
    'worktrees.setupLog': (params) => {
      const o = fields(params)
      return {
        sessionId: sessionId(o),
        ...(o.from === undefined ? {} : { from: count(o, 'from') }),
      }
    },
    'worktrees.addRepository': (params) => {
      const o = fields(params)
      const base = o.base === undefined ? undefined : baseRef(o, 'base')
      return {
        sessionId: sessionId(o),
        repositoryPath: absolutePath(o, 'repositoryPath', platform),
        ...(base === undefined ? {} : { base }),
      }
    },
    'sessions.switchAgent': (params) => {
      const o = fields(params)
      if (o.summarize !== undefined && typeof o.summarize !== 'boolean') {
        throw invalidParams('summarize must be a boolean')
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
        ...(language !== undefined ? { language } : {}),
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
      return { sessionId: sessionId(o), ...(subSessions === undefined ? {} : { subSessions }) }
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
        }
      }
      if (o.op === 'sync') {
        const delivery = parseBotDelivery(o.delivery)
        if (!delivery) throw invalidParams('delivery must be a Bot delivery')
        return { sessionId: id, op: 'sync' as const, delivery }
      }
      throw invalidParams('op must be read, sync or clean')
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
      const language = optionalLanguageTag(o)
      let requestId: string | undefined
      if (o.requestId !== undefined) {
        requestId = string(o, 'requestId', ID_CHARS)
        if (!requestId.trim()) throw invalidParams('requestId must not be blank')
      }
      return {
        sessionId: sessionId(o),
        content: promptContent(o.content),
        ...(o.comments === undefined
          ? {}
          : { comments: { count: o.comments.count, text: o.comments.text } }),
        ...(language !== undefined ? { language } : {}),
        ...(requestId !== undefined ? { requestId } : {}),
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
    'sessions.steer': queueItem,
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
      return { sessionId: sessionId(o), optionId: string(o, 'optionId', ID_CHARS), value }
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
          throw invalidParams('scope must be global or project')
        }
        scope = o.scope
      }
      return {
        sessionId: sessionId(o),
        pinned,
        ...(scope === undefined ? {} : { scope }),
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
    'routines.list': none,
    'routines.create': (params) => routineDraft(params, platform),
    'routines.update': (params) => {
      const o = fields(params)
      return { routineId: routineId(o), changes: routineChanges(o.changes, platform) }
    },
    'routines.delete': (params) => ({ routineId: routineId(fields(params)) }),
    'routines.runNow': (params) => ({ routineId: routineId(fields(params)) }),
    'routines.answerChange': (params) => {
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
    'routines.cancelRun': (params) => ({ runId: string(fields(params), 'runId', ID_CHARS) }),
    'routines.runs': (params) => {
      const o = fields(params)
      return {
        routineId: routineId(o),
        ...(o.before === undefined ? {} : { before: position(o, 'before') }),
      }
    },
    'routines.markSeen': (params) => ({ routineId: routineId(fields(params)) }),
    'bots.list': none,
    'bots.get': (params) => ({ botId: string(fields(params), 'botId', ID_CHARS) }),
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
        ...(o.agentId === undefined ? {} : { agentId: agentId(o) }),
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
      return {
        botId: string(o, 'botId', ID_CHARS),
        chatId: string(o, 'chatId', ID_CHARS),
        text,
        ...(content === undefined ? {} : { content }),
        ...(o.start === undefined ? {} : { start: botChatStart(o.start) }),
        ...(preparedId === undefined ? {} : { preparedId }),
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
        title: typeof o.title === 'string' ? o.title.trim().slice(0, BOT_CHAT_TITLE_CHARS) : '',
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
      return { requestId: string(o, 'requestId', ID_CHARS), action: o.action }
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
    'bots.dismissIdle': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.botIds) || o.botIds.length > 200) {
        throw invalidParams('botIds must be an array of at most 200 Bot IDs')
      }
      const botIds: string[] = []
      for (const item of o.botIds) {
        if (typeof item !== 'string' || item.trim().length === 0 || item.length > ID_CHARS) {
          throw invalidParams('Each botId must be a non-empty string')
        }
        botIds.push(item.trim())
      }
      return { botIds }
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
      return { botId, channelKey, binding }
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
    'plugins.list': none,
    'plugins.inspect': (params) => ({ source: pluginSource(fields(params).source, platform) }),
    'plugins.install': pluginToken,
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
    }),
    'plugins.setSetting': (params) => {
      const o = fields(params)
      const value = o.value
      if (typeof value !== 'boolean' && typeof value !== 'string') {
        throw invalidParams('value must be a text or true or false')
      }
      if (typeof value === 'string' && value.length > PLUGIN_SETTING_CHARS) {
        throw invalidParams(t('validate.tooLong', { key: 'value', max: PLUGIN_SETTING_CHARS }))
      }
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
    'plugins.reload': installedPlugin,
    'plugins.checkUpdates': (params) =>
      params === undefined || params === null || fields(params).pluginId === undefined
        ? {}
        : installedPlugin(params),
    'plugins.applyUpdate': installedPlugin,
    'plugins.declineUpdate': installedPlugin,
    'plugins.restoreUpdate': installedPlugin,
    'plugins.rollBack': installedPlugin,
    'plugins.viewData': (params) => ({ ...pluginView(params), params: viewParams(params) }),
    'plugins.viewAction': pluginViewAction,
    'plugins.actionRun': pluginActionRun,
    'plugins.refs': none,
    'plugins.mentionSearch': (params) => {
      const o = fields(params)
      const query = o.query
      if (typeof query !== 'string' || query.length > PLUGIN_REF_LIMITS.query) {
        throw invalidParams(`query must be text of at most ${PLUGIN_REF_LIMITS.query} characters`)
      }
      return { ...installedPlugin(params), source: refId(o, 'source'), query }
    },
    'plugins.linkCard': (params) => {
      const o = fields(params)
      return {
        ...installedPlugin(params),
        link: refId(o, 'link'),
        url: string(o, 'url', URL_CHARS),
      }
    },
    'links.preview': (params) => ({
      url: string(fields(params), 'url', URL_CHARS),
    }),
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
    'plugins.pendingProjectAdds': none,
    'plugins.answerProjectAdd': (params) => {
      const o = fields(params)
      return { requestId: string(o, 'requestId', ID_CHARS), allow: flag(o, 'allow') }
    },
    'commands.list': none,
    'roles.list': none,
    'roles.listEditable': none,
    'roles.save': roleSave,
    'roles.delete': (params) => ({ slug: roleSlug(fields(params), 'slug') }),
    'workflows.list': none,
    'workflows.read': (params) => ({ workflowId: workflowId(fields(params)) }),
    'workflows.add': workflowAddSource,
    'workflows.save': workflowSave,
    'workflows.plan': (params) => workflowPlan(params, platform),
    'workflows.cancelPlan': (params) => {
      const planId = string(fields(params), 'planId', 128).trim()
      if (!planId) throw invalidParams('planId must not be empty')
      return { planId }
    },
    'workflows.update': (params) => ({ workflowId: workflowId(fields(params)) }),
    'workflows.approve': (params) => {
      const o = fields(params)
      const hash = string(o, 'hash', 64)
      if (!WORKFLOW_HASH.test(hash)) throw invalidParams('hash must be a SHA-256 in hex')
      return { workflowId: workflowId(o), hash }
    },
    'workflows.keepMine': (params) => {
      const o = fields(params)
      const hash = string(o, 'hash', 64)
      if (!WORKFLOW_HASH.test(hash)) throw invalidParams('hash must be a SHA-256 in hex')
      return { workflowId: workflowId(o), hash }
    },
    'workflows.undoApprove': (params) => {
      const o = fields(params)
      return { workflowId: workflowId(o), copyId: string(o, 'copyId', 64) }
    },
    'workflows.remove': (params) => ({ workflowId: workflowId(fields(params)) }),
    'workflows.pin': (params) => {
      const o = fields(params)
      return { workflowId: workflowId(o), stepId: stepId(o), pick: stepPickOf(o.pick ?? null) }
    },
    'workflows.setEnabled': (params) => {
      const o = fields(params)
      return { workflowId: workflowId(o), enabled: flag(o, 'enabled') }
    },
    'workflows.settings': none,
    'workflows.setSettings': workflowSettingsChange,
    'workflows.suggestions': (params) => ({ sessionId: sessionId(fields(params)) }),
    'workflows.suggestionFile': (params) => ({ id: suggestionId(fields(params)) }),
    'workflows.answerSuggestion': (params) => answerSuggestion(params, platform),
    'tasks.list': none,
    'tasks.get': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.sessions': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.checkRoles': checkRoles,
    'tasks.start': (params) => taskStart(params, platform),
    'tasks.review': (params) => {
      const o = fields(params)
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return {
        taskId: taskId(o),
        roundId: string(o, 'roundId', 64),
        approve: flag(o, 'approve'),
        ...(note === undefined ? {} : { note }),
      }
    },
    'tasks.answer': (params) => {
      const o = fields(params)
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return {
        taskId: taskId(o),
        roundId: string(o, 'roundId', 64),
        outcome: string(o, 'outcome', 60),
        ...(note === undefined ? {} : { note }),
      }
    },
    'tasks.triggerInput': (params) => {
      const o = fields(params)
      const roundId = optionalString(o, 'roundId', 64)
      const text = optionalNote(o, 'text', TASK_TEXT_CHARS)
      const choice = optionalString(o, 'choice', STEP_INPUT_CHOICE_CHARS)
      const outcome = optionalString(o, 'outcome', 60)
      const attachments = optionalStepInputAttachments(o)
      return {
        taskId: taskId(o),
        stepId: stepId(o),
        ...(roundId === undefined ? {} : { roundId }),
        ...(text === undefined ? {} : { text }),
        ...(choice === undefined ? {} : { choice }),
        ...(outcome === undefined ? {} : { outcome }),
        ...(attachments === undefined ? {} : { attachments }),
      }
    },
    'tasks.completeStep': (params) => {
      const o = fields(params)
      const roundId = optionalString(o, 'roundId', 64)
      const outcome = optionalString(o, 'outcome', 60)
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return {
        taskId: taskId(o),
        stepId: stepId(o),
        ...(roundId === undefined ? {} : { roundId }),
        ...(outcome === undefined ? {} : { outcome }),
        ...(note === undefined ? {} : { note }),
      }
    },
    'tasks.retriggerStep': (params) => {
      const o = fields(params)
      const text = optionalNote(o, 'text', TASK_TEXT_CHARS)
      const choice = optionalString(o, 'choice', STEP_INPUT_CHOICE_CHARS)
      const outcome = optionalString(o, 'outcome', 60)
      const attachments = optionalStepInputAttachments(o)
      return {
        taskId: taskId(o),
        stepId: stepId(o),
        ...(text === undefined ? {} : { text }),
        ...(choice === undefined ? {} : { choice }),
        ...(outcome === undefined ? {} : { outcome }),
        ...(attachments === undefined ? {} : { attachments }),
      }
    },
    'tasks.retry': (params) => {
      const o = fields(params)
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return { taskId: taskId(o), stepId: stepId(o), ...(note === undefined ? {} : { note }) }
    },
    'tasks.clearAsking': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), roundId: string(o, 'roundId', 64) }
    },
    'tasks.reopenRound': (params) => {
      const o = fields(params)
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return {
        taskId: taskId(o),
        roundId: string(o, 'roundId', 64),
        ...(note === undefined ? {} : { note }),
      }
    },
    'tasks.runLocal': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), stepId: stepId(o) }
    },
    'tasks.extendSendBackLimit': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), stepId: stepId(o) }
    },
    'tasks.extendCircuitBreaker': (params) => {
      const o = fields(params)
      const addRounds = optionalPositiveCap(o, 'addRounds', MAX_WORKFLOW_ROUNDS)
      const addDurationMinutes = optionalPositiveCap(
        o,
        'addDurationMinutes',
        MAX_WORKFLOW_DURATION_MINUTES,
      )
      const unlimited = optionalFlag(o, 'unlimited')
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return {
        taskId: taskId(o),
        ...(addRounds === undefined ? {} : { addRounds }),
        ...(addDurationMinutes === undefined ? {} : { addDurationMinutes }),
        ...(unlimited === undefined ? {} : { unlimited }),
        ...(note === undefined ? {} : { note }),
      }
    },
    'tasks.ignorePlanLimits': (params) => {
      const o = fields(params)
      const step = o.stepId === undefined ? undefined : stepId(o)
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return {
        taskId: taskId(o),
        ...(step === undefined ? {} : { stepId: step }),
        ...(note === undefined ? {} : { note }),
      }
    },
    'tasks.setAutoPool': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), pool: autoModelPoolOf(o.pool, 'pool') }
    },
    'tasks.allowSharedReview': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), stepId: stepId(o) }
    },
    'tasks.cancel': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.delete': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.note': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), text: string(o, 'text', TASK_NOTE_CHARS) }
    },
    'tasks.pin': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), stepId: stepId(o), pick: stepPickOf(o.pick ?? null) }
    },
    'tasks.saveWorkflow': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.publishWorkflow': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.update': (params) => {
      const o = fields(params)
      const title = optionalString(o, 'title', TASK_TITLE_CHARS)
      const pinned = optionalFlag(o, 'pinned')
      const archived = optionalFlag(o, 'archived')
      const unread = optionalFlag(o, 'unread')
      let permissionMode: WorkflowPermissionMode | undefined
      if (o.permissionMode !== undefined) {
        if (!isWorkflowPermissionMode(o.permissionMode)) {
          throw invalidParams('permissionMode must be ask, accept-edits, auto or full-access')
        }
        permissionMode = o.permissionMode
      }
      return {
        taskId: taskId(o),
        ...(title === undefined ? {} : { title }),
        ...(pinned === undefined ? {} : { pinned }),
        ...(archived === undefined ? {} : { archived }),
        ...(unread === undefined ? {} : { unread }),
        ...(permissionMode === undefined ? {} : { permissionMode }),
      }
    },
    'permissions.respond': (params) => permissionResponseParams(params),
    'git.status': watching,
    'git.repositories': project,
    'git.unwatch': watching,
    'git.fetch': project,
    'git.pull': project,
    'git.push': (params) => {
      const o = fields(params)
      const tags = optionalTagNames(o, 'tags')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        remote: refName(o, 'remote'),
        branch: refName(o, 'branch'),
        ...(tags === undefined ? {} : { tags }),
      }
    },
    'git.pushTags': (params) => {
      const o = fields(params)
      const branch = o.branch === undefined ? undefined : refName(o, 'branch')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        remote: refName(o, 'remote'),
        ...(branch === undefined ? {} : { branch }),
      }
    },
    'git.publish': (params) => {
      const o = fields(params)
      const name = string(o, 'name', 100)
      if (!isRepositoryName(name)) {
        throw invalidParams('name is not a repository name')
      }
      if (o.visibility !== 'private' && o.visibility !== 'public') {
        throw invalidParams('visibility must be private or public')
      }
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        name,
        visibility: o.visibility,
      }
    },
    'git.createPullRequest': (params) => {
      const o = fields(params)
      const title = string(o, 'title', 256)
      if (title.trim() === '') throw invalidParams('title must not be blank')
      const body = o.body === '' ? '' : string(o, 'body', 65_536)
      const base = refName(o, 'base')
      if (typeof o.draft !== 'boolean') throw invalidParams('draft must be a boolean')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        title,
        body,
        base,
        draft: o.draft,
      }
    },
    'git.commit': (params) => {
      const o = fields(params)
      return { projectPath: absolutePath(o, 'projectPath', platform), oid: objectId(o, 'oid') }
    },
    'git.changes': project,
    'git.commitMessage': (params) => {
      const o = fields(params)
      return { projectPath: absolutePath(o, 'projectPath', platform), paths: gitPaths(o, 'paths') }
    },
    'git.pullRequestDraft': (params) => {
      const o = fields(params)
      return { projectPath: absolutePath(o, 'projectPath', platform), base: refName(o, 'base') }
    },
    'git.incoming': (params) => {
      const o = fields(params)
      if (o.from !== 'upstream' && o.from !== 'base')
        throw invalidParams('from must be upstream or base')
      return { projectPath: absolutePath(o, 'projectPath', platform), from: o.from }
    },
    'git.fileDiff': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: gitPath(o, 'path'),
        oldPath: o.oldPath === null || o.oldPath === undefined ? null : gitPath(o, 'oldPath'),
        ref: o.ref === null || o.ref === undefined ? null : objectId(o, 'ref'),
      }
    },
    'git.branches': project,
    'git.graph': (params) => {
      const o = fields(params)
      const projectPath = absolutePath(o, 'projectPath', platform)
      let limit: number | undefined
      if (o.limit !== undefined) {
        if (
          typeof o.limit !== 'number' ||
          !Number.isSafeInteger(o.limit) ||
          o.limit < 1 ||
          o.limit > GIT_GRAPH_MAX_LIMIT
        ) {
          throw invalidParams(`limit must be an integer between 1 and ${GIT_GRAPH_MAX_LIMIT}`)
        }
        limit = o.limit
      }
      let skip: number | undefined
      if (o.skip !== undefined) {
        if (
          typeof o.skip !== 'number' ||
          !Number.isSafeInteger(o.skip) ||
          o.skip < 0 ||
          o.skip > GIT_GRAPH_MAX_SKIP
        ) {
          throw invalidParams(`skip must be an integer between 0 and ${GIT_GRAPH_MAX_SKIP}`)
        }
        skip = o.skip
      }
      return {
        projectPath,
        ...(limit === undefined ? {} : { limit }),
        ...(skip === undefined ? {} : { skip }),
      }
    },
    'git.switchBranch': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        branch: refName(o, 'branch'),
        create: flag(o, 'create'),
      }
    },
    'git.publishBranch': (params) => {
      const o = fields(params)
      const tags = optionalTagNames(o, 'tags')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        remote: refName(o, 'remote'),
        ...(tags === undefined ? {} : { tags }),
      }
    },
    'git.commitChanges': (params) => {
      const o = fields(params)
      const message = string(o, 'message', 65_536)
      if (message.trim() === '') throw invalidParams('message must not be blank')
      if (message.includes('\0')) throw invalidParams('message contains a NUL character')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        message,
        paths: gitPaths(o, 'paths'),
      }
    },
    'git.discardChanges': (params) => {
      const o = fields(params)
      const projectPath = absolutePath(o, 'projectPath', platform)
      const entries = o.entries !== undefined ? gitChangeEntries(o, 'entries') : undefined
      if (entries !== undefined) {
        const paths = o.paths !== undefined ? gitPaths(o, 'paths') : undefined
        if (paths !== undefined) {
          const entryPaths = new Set(entries.map((entry) => entry.path))
          if (paths.length !== entryPaths.size || paths.some((p) => !entryPaths.has(p))) {
            throw invalidParams('paths must match the unique paths in entries')
          }
        }
        return {
          projectPath,
          ...(paths !== undefined ? { paths } : {}),
          entries,
        }
      }
      return { projectPath, paths: gitPaths(o, 'paths') }
    },
    'git.stashes': project,
    'git.stashPush': (params) => {
      const o = fields(params)
      let message: string | undefined
      if (o.message !== undefined) {
        const raw = o.message === '' ? '' : string(o, 'message', MAX_STASH_MESSAGE_LENGTH)
        if (raw.includes('\0') || raw.includes('\r') || raw.includes('\n')) {
          throw invalidParams('message must not contain NUL or newline characters')
        }
        const trimmed = raw.trim()
        if (trimmed !== '') message = trimmed
      }
      const includeUntracked = optionalFlag(o, 'includeUntracked')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        ...(message === undefined ? {} : { message }),
        ...(includeUntracked === undefined ? {} : { includeUntracked }),
      }
    },
    'git.stashApply': (params) => {
      const o = fields(params)
      const oid = optionalStashOid(o, 'oid')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        ref: stashRef(o, 'ref'),
        ...(oid === undefined ? {} : { oid }),
      }
    },
    'git.stashPop': (params) => {
      const o = fields(params)
      const oid = optionalStashOid(o, 'oid')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        ref: stashRef(o, 'ref'),
        ...(oid === undefined ? {} : { oid }),
      }
    },
    'git.stashDrop': (params) => {
      const o = fields(params)
      const oid = optionalStashOid(o, 'oid')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        ref: stashRef(o, 'ref'),
        ...(oid === undefined ? {} : { oid }),
      }
    },
    'git.pullRequest': (params) => {
      const o = fields(params)
      const url = string(o, 'url', URL_CHARS)
      if (!GITHUB_PULL_REQUEST_URL.test(url))
        throw invalidParams('url is not a GitHub pull request')
      if (o.fresh !== undefined && typeof o.fresh !== 'boolean') {
        throw invalidParams('fresh must be a boolean')
      }
      return o.fresh === undefined ? { url } : { url, fresh: o.fresh }
    },
    'git.issue': (params) => {
      const o = fields(params)
      const url = string(o, 'url', URL_CHARS)
      if (githubReferenceOf(url)?.kind !== 'issue') throw invalidParams('url is not a GitHub issue')
      if (o.fresh !== undefined && typeof o.fresh !== 'boolean') {
        throw invalidParams('fresh must be a boolean')
      }
      return o.fresh === undefined ? { url } : { url, fresh: o.fresh }
    },
    'git.stack': (params) => {
      const o = fields(params)
      const url = string(o, 'url', URL_CHARS)
      if (githubReferenceOf(url)?.kind !== 'stack') {
        throw invalidParams('url is not a GitHub pull request stack')
      }
      if (o.fresh !== undefined && typeof o.fresh !== 'boolean') {
        throw invalidParams('fresh must be a boolean')
      }
      return o.fresh === undefined ? { url } : { url, fresh: o.fresh }
    },
    'git.searchReferences': (params) => {
      const o = fields(params)
      const owner = string(o, 'owner', 128)
      if (!GITHUB_LOGIN.test(owner)) throw invalidParams('owner is not a GitHub login')
      const repo = string(o, 'repo', 128)
      if (!isRepositoryName(repo)) throw invalidParams('repo is not a GitHub repository name')
      const query = o.query
      if (typeof query !== 'string') throw invalidParams('query must be a string')
      if (query.length > 120) throw invalidParams(t('validate.tooLong', { key: 'query', max: 120 }))
      if (query.includes('\0')) throw invalidParams('query contains a NUL character')
      return { owner, repo, query }
    },
    'git.watchReferences': (params) => {
      const o = fields(params)
      const parseUrlList = (raw: unknown, fieldName: string): string[] => {
        if (!Array.isArray(raw) || raw.length > WATCHED_REFERENCES) {
          throw invalidParams(
            `${fieldName} must be an array of at most ${WATCHED_REFERENCES} addresses`,
          )
        }
        return raw.map((url: unknown, index) => {
          const at = `${fieldName}[${index}]`
          const checked = string({ [at]: url }, at, URL_CHARS)
          if (!githubReferenceOf(checked)) throw invalidParams(`${at} is not a GitHub reference`)
          return checked
        })
      }
      const urls = parseUrlList(o.urls, 'urls')
      if (o.refresh !== undefined && typeof o.refresh !== 'boolean') {
        throw invalidParams('refresh must be a boolean')
      }
      return {
        urls,
        ...(o.boardUrls === undefined ? {} : { boardUrls: parseUrlList(o.boardUrls, 'boardUrls') }),
        ...(o.refresh === undefined ? {} : { refresh: o.refresh }),
      }
    },
    'git.avatarUrl': (params) => {
      const login = string(fields(params), 'login', 128)
      if (!GITHUB_LOGIN.test(login)) throw invalidParams('login is not a GitHub login')
      return { login }
    },
    'git.currentPullRequest': project,
    'git.tools': none,
    'autofix.toggle': (params) => {
      const o = fields(params)
      const projectPath = absolutePath(o, 'projectPath', platform)
      const pr = autoFixPullRequest(o.pr)
      if (o.enabled !== undefined && typeof o.enabled !== 'boolean') {
        throw invalidParams('enabled must be boolean')
      }
      return {
        projectPath,
        pr,
        ...(o.enabled === undefined ? {} : { enabled: o.enabled }),
      }
    },
    'autofix.retry': (params) => {
      const o = fields(params)
      const prUrl = string(o, 'prUrl', URL_CHARS)
      const ref = githubReferenceOf(prUrl)
      if (!GITHUB_PULL_REQUEST_URL.test(prUrl) || ref?.kind !== 'pull') {
        throw invalidParams('prUrl is not a GitHub pull request')
      }
      return { prUrl }
    },
    'autofix.snapshot': (params) => {
      if (params === undefined || params === null) return undefined
      const o = fields(params)
      return o.projectPath === undefined
        ? {}
        : { projectPath: absolutePath(o, 'projectPath', platform) }
    },
    'star.state': none,
    'star.add': none,
    'star.dismiss': none,
    'star.opened': none,
    'media.open': (params) => {
      const o = fields(params)
      return { ...mediaFile(o), sessionId: sessionId(o) }
    },
    'media.authorize': (params) => {
      const o = fields(params)
      const grantSessionId = optionalString(o, 'grantSessionId', ID_CHARS)
      return {
        ...mediaFile(o),
        ...(o.sessionId === undefined ? {} : { sessionId: sessionId(o) }),
        ...(grantSessionId === undefined ? {} : { grantSessionId }),
      }
    },
    'usage.summary': (params) => {
      const o = fields(params)
      if (o.scope !== 'computer' && o.scope !== 'kettu') {
        throw invalidParams('scope must be computer or kettu')
      }
      const model = optionalUsageFilterValue(o, 'model', 512)
      const project = optionalUsageFilterValue(o, 'project', PATH_CHARS)
      return {
        dayStarts: dayStarts(o),
        ...range(o),
        scope: o.scope,
        ...(o.clock === undefined ? {} : { clock: clock(o.clock) }),
        ...(model === undefined ? {} : { model }),
        ...(project === undefined ? {} : { project }),
      }
    },
    'usage.total': (params) => range(fields(params)),
    'usage.status': none,
    'usage.sync': none,
    'usage.reimport': agent,
    'usage.clearRecord': none,
    'usage.externalQuotas': none,
    'usage.refreshExternalQuotas': (params) => {
      if (params === undefined || params === null) return undefined
      const o = fields(params)
      const out: { sourceKey?: string; force?: boolean } = {}
      if (o.sourceKey !== undefined) {
        out.sourceKey = string(o, 'sourceKey', ID_CHARS)
      }
      if (o.force !== undefined) {
        if (typeof o.force !== 'boolean') throw invalidParams('force must be a boolean')
        out.force = o.force
      }
      return out
    },
    'attachments.add': (params) => {
      const o = fields(params)
      const source = fields(o.source)
      return {
        source:
          source.grantId !== undefined
            ? { grantId: string(source, 'grantId', ID_CHARS) }
            : source.projectPath !== undefined
              ? {
                  projectPath: absolutePath(source, 'projectPath', platform),
                  path: relativePath(source, 'path', platform),
                }
              : source.folderPath !== undefined
                ? { folderPath: absolutePath(source, 'folderPath', platform) }
                : source.filePath !== undefined
                  ? { filePath: absolutePath(source, 'filePath', platform) }
                  : {
                      bytes: bytes(source, 'bytes', ATTACHMENT_BYTES),
                      mimeType: string(source, 'mimeType', ID_CHARS),
                      name: string(source, 'name', TEXT_CHARS),
                    },
        thumb: thumbnail(o),
      }
    },
    'attachments.read': (params) => ({ id: string(fields(params), 'id', ID_CHARS) }),
    'attachments.update': (params) => {
      const o = fields(params)
      let scaled = null
      if (o.scaled !== null) {
        const image = fields(o.scaled)
        scaled = {
          bytes: bytes(image, 'bytes', ATTACHMENT_BYTES),
          mimeType: string(image, 'mimeType', ID_CHARS),
        }
      }
      return { id: string(o, 'id', ID_CHARS), thumb: thumbnail(o), scaled }
    },
    'attachments.remove': (params) => ({ id: string(fields(params), 'id', ID_CHARS) }),
    'attachments.held': (params) => {
      const ids = fields(params).ids
      if (!Array.isArray(ids) || ids.length > HELD_ATTACHMENTS) {
        throw invalidParams(`ids must be an array of at most ${HELD_ATTACHMENTS} attachment ids`)
      }
      return {
        ids: ids.map((id: unknown, index) => {
          if (typeof id !== 'string' || id.length === 0 || id.length > ID_CHARS) {
            throw invalidParams(`ids[${index}] must be an attachment id`)
          }
          return id
        }),
      }
    },
    'files.list': (params) => {
      const o = fields(params)
      const known = optionalString(o, 'known', ID_CHARS)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        ...(known === undefined ? {} : { known }),
      }
    },
    'files.watch': project,
    'files.unwatch': project,
    'files.listFolder': (params) => {
      const o = fields(params)
      const sid = optionalString(o, 'sessionId', ID_CHARS)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
        ...(sid === undefined ? {} : { sessionId: sid }),
      }
    },
    'files.stat': (params) => {
      const o = fields(params)
      const sid = optionalString(o, 'sessionId', ID_CHARS)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
        ...(sid === undefined ? {} : { sessionId: sid }),
      }
    },
    'files.statOutside': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: hostFsPath(o, 'path', platform),
      }
    },
    'files.linkTarget': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
      }
    },
    'files.read': (params) => {
      const o = fields(params)
      const asText = optionalFlag(o, 'asText')
      const sid = optionalString(o, 'sessionId', ID_CHARS)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
        ...(asText === undefined ? {} : { asText }),
        ...(sid === undefined ? {} : { sessionId: sid }),
      }
    },
    'files.search': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        query: string(o, 'query', TEXT_CHARS),
      }
    },
    'files.agentFolder': session,
    'files.readAgentFile': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), path: absolutePath(o, 'path', platform) }
    },
    'files.write': (params) => {
      const o = fields(params)
      // An empty file is text too, so `string` does not fit; the host checks the size in bytes.
      if (typeof o.text !== 'string') throw invalidParams('text must be a string')
      const path = relativePath(o, 'path', platform)
      const writeLimit = fileReadLimit(path)
      if (o.text.length > writeLimit) {
        throw invalidParams(
          writeLimit === FILE_READ_LIMIT
            ? t('validate.textTooLarge')
            : t('files.textTooLarge', { bytes: writeLimit }),
        )
      }
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path,
        text: o.text,
        version: o.version === null ? null : string(o, 'version', ID_CHARS),
      }
    },
    'files.create': (params) => {
      const o = fields(params)
      if (o.kind !== 'file' && o.kind !== 'folder')
        throw invalidParams('kind must be file or folder')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
        kind: o.kind,
      }
    },
    'files.rename': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        from: relativePath(o, 'from', platform),
        to: relativePath(o, 'to', platform),
      }
    },
    'files.move': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        paths: relativePaths(o, 'paths', platform),
        folder: relativeFolder(o, 'folder', platform),
      }
    },
    'files.copy': (params) => {
      const o = fields(params)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        paths: relativePaths(o, 'paths', platform),
        folder: relativeFolder(o, 'folder', platform),
      }
    },
    'files.upload': (params) => {
      const o = fields(params)
      const source = fields(o.source)
      const replace = optionalFlag(o, 'replace')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path: relativePath(o, 'path', platform),
        source:
          source.grantId !== undefined
            ? { grantId: string(source, 'grantId', ID_CHARS) }
            : { bytes: bytes(source, 'bytes', ATTACHMENT_BYTES, true) },
        ...(replace === undefined ? {} : { replace }),
      }
    },
    'files.delete': (params) => {
      const o = fields(params)
      const permanently = optionalFlag(o, 'permanently')
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        paths: relativePaths(o, 'paths', platform),
        ...(permanently === undefined ? {} : { permanently }),
      }
    },
    'files.preview': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), path: relativePath(o, 'path', platform) }
    },
    'fs.roots': none,
    'fs.listDir': (params) => {
      const o = fields(params)
      const includeHidden = optionalFlag(o, 'includeHidden')
      let limit: number | undefined
      if (o.limit !== undefined) {
        if (
          typeof o.limit !== 'number' ||
          !Number.isSafeInteger(o.limit) ||
          o.limit < 1 ||
          o.limit > 5_000
        ) {
          throw invalidParams('limit must be an integer between 1 and 5000')
        }
        limit = o.limit
      }
      return {
        path: hostFsPath(o, 'path', platform),
        ...(includeHidden === undefined ? {} : { includeHidden }),
        ...(limit === undefined ? {} : { limit }),
      }
    },
    'fs.stat': (params) => {
      const o = fields(params)
      return { path: hostFsPath(o, 'path', platform) }
    },
    'fs.read': (params) => {
      const o = fields(params)
      const asText = optionalFlag(o, 'asText')
      return {
        path: hostFsPath(o, 'path', platform),
        ...(asText === undefined ? {} : { asText }),
      }
    },
    'fs.write': (params) => {
      const o = fields(params)
      if (typeof o.text !== 'string') throw invalidParams('text must be a string')
      const target = hostFsPath(o, 'path', platform)
      const writeLimit = fileReadLimit(target)
      if (o.text.length > writeLimit) {
        throw invalidParams(
          writeLimit === FILE_READ_LIMIT
            ? t('validate.textTooLarge')
            : t('files.textTooLarge', { bytes: writeLimit }),
        )
      }
      return {
        path: target,
        text: o.text,
        version: o.version === null ? null : string(o, 'version', ID_CHARS),
      }
    },
    'fs.mkdir': (params) => {
      const o = fields(params)
      return { path: hostFsPath(o, 'path', platform) }
    },
    'fs.rename': (params) => {
      const o = fields(params)
      return {
        from: hostFsPath(o, 'from', platform),
        to: hostFsPath(o, 'to', platform),
      }
    },
    'fs.delete': (params) => {
      const o = fields(params)
      const permanently = optionalFlag(o, 'permanently')
      return {
        paths: hostFsPaths(o, 'paths', platform),
        ...(permanently === undefined ? {} : { permanently }),
      }
    },
    'artifacts.list': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      const deleted = optionalFlag(o, 'deleted')
      return deleted === undefined ? {} : { deleted }
    },
    'artifacts.hidden': none,
    'artifacts.read': (params) => {
      const o = fields(params)
      return {
        id: artifactId(o),
        ...(o.version === undefined ? {} : { version: version(o, 'version') }),
      }
    },
    'artifacts.file': (params) => {
      const o = fields(params)
      const path = o.path
      if (typeof path !== 'string' || artifactPathProblem(path) !== null) {
        throw invalidParams("path must be a path of one of the artifact's files")
      }
      return { id: artifactId(o), version: version(o, 'version'), path }
    },
    'artifacts.content': (params) => {
      const o = fields(params)
      return {
        id: artifactId(o),
        ...(o.version === undefined ? {} : { version: version(o, 'version') }),
      }
    },
    'artifacts.versions': artifact,
    'artifacts.changes': (params) => {
      const o = fields(params)
      const from = version(o, 'from')
      const to = version(o, 'to')
      if (from === to) throw invalidParams('from and to must be two different versions')
      return { id: artifactId(o), from, to }
    },
    'artifacts.rename': (params) => {
      const o = fields(params)
      const title = o.title
      if (typeof title !== 'string' || title.trim() === '' || longer(title, ARTIFACT_TITLE_CHARS)) {
        throw invalidParams(t('validate.artifactTitle', { max: ARTIFACT_TITLE_CHARS }))
      }
      return { id: artifactId(o), title }
    },
    'artifacts.saveToProject': (params) => {
      const o = fields(params)
      const path = o.path
      const problem = typeof path === 'string' ? projectFileProblem(path) : 'must be a string'
      if (problem !== null) throw invalidParams(`path ${problem}`)
      return {
        id: artifactId(o),
        version: version(o, 'version'),
        path: path as string,
        sync: flag(o, 'sync'),
        replace: flag(o, 'replace'),
      }
    },
    'artifacts.stopSync': artifact,
    'artifacts.openOfficeFile': (params) => {
      const o = fields(params)
      const path = relativePath(o, 'path', platform)
      const problem = officeFileProblem(path)
      if (problem !== null) throw invalidParams(`path ${problem}`)
      return {
        projectPath: absolutePath(o, 'projectPath', platform),
        path,
        sync: flag(o, 'sync'),
      }
    },
    'artifacts.officeSummary': (params) => {
      const o = fields(params)
      const path = relativePath(o, 'path', platform)
      const problem = officeFileProblem(path)
      if (problem !== null) throw invalidParams(`path ${problem}`)
      return { projectPath: absolutePath(o, 'projectPath', platform), path }
    },
    'artifacts.saveBack': (params) => {
      const o = fields(params)
      const sync = optionalFlag(o, 'sync')
      const ask = optionalFlag(o, 'ask')
      const replace = optionalFlag(o, 'replace')
      return {
        id: artifactId(o),
        version: version(o, 'version'),
        ...(sync === undefined ? {} : { sync }),
        ...(ask === undefined ? {} : { ask }),
        ...(replace === undefined ? {} : { replace }),
      }
    },
    'artifacts.delete': (params) => {
      const o = fields(params)
      const permanently = optionalFlag(o, 'permanently')
      return { id: artifactId(o), ...(permanently === undefined ? {} : { permanently }) }
    },
    'artifacts.undelete': artifact,
    'artifacts.restoreVersion': (params) => {
      const o = fields(params)
      return {
        id: artifactId(o),
        version: version(o, 'version'),
        baseVersion: version(o, 'baseVersion'),
      }
    },
    'artifacts.watch': artifact,
    'artifacts.unwatch': artifact,
    'artifacts.comments': artifact,
    'artifacts.comment': (params) => {
      const o = fields(params)
      return { id: artifactId(o), anchor: commentAnchor(o.anchor), body: commentBody(o) }
    },
    'artifacts.reply': (params) => {
      const o = fields(params)
      return { id: artifactId(o), threadId: threadId(o), body: commentBody(o) }
    },
    'artifacts.resolve': (params) => {
      const o = fields(params)
      return { id: artifactId(o), threadId: threadId(o), resolved: flag(o, 'resolved') }
    },
    'artifacts.deleteComment': (params) => {
      const o = fields(params)
      return { id: artifactId(o), threadId: threadId(o) }
    },
    'artifacts.deleteCommentMessage': (params) => {
      const o = fields(params)
      return { id: artifactId(o), threadId: threadId(o), commentN: commentIndex(o) }
    },
    'artifacts.repin': (params) => {
      const o = fields(params)
      return { id: artifactId(o), threadId: threadId(o), anchor: commentAnchor(o.anchor) }
    },
    'artifacts.markSent': (params) => {
      const o = fields(params)
      const ids = o.threadIds
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > SENT_THREADS) {
        throw invalidParams(`threadIds must list 1 to ${SENT_THREADS} threads`)
      }
      const threadIds = ids.map((value: unknown) => threadId({ threadId: value }))
      const sentComments =
        o.sentComments === undefined ? undefined : sentCommentsList(o.sentComments, threadIds)
      return {
        id: artifactId(o),
        threadIds,
        sessionId: sessionId(o),
        ...(sentComments !== undefined ? { sentComments } : {}),
      }
    },
    'artifacts.editElement': (params) => {
      const o = fields(params)
      const style = o.style === null ? null : checkedStyle(o.style)
      if (o.style !== null && !style) {
        throw invalidParams('style may set only the editable properties, to values they take')
      }
      const text = o.text
      if (text !== null && (typeof text !== 'string' || text.length > EDIT_TEXT_CHARS)) {
        throw invalidParams(`text must be text of at most ${EDIT_TEXT_CHARS} characters, or null`)
      }
      if (style === null && text === null) throw invalidParams('Give a style, a text or both')
      return {
        id: artifactId(o),
        baseVersion: version(o, 'baseVersion'),
        path: htmlPath(o, 'path'),
        offset: offset(o, 'offset'),
        style,
        text: text as string | null,
      }
    },
    'artifacts.view': (params) => {
      const o = fields(params)
      const page = o.page
      if (page !== null && (typeof page !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(page))) {
        throw invalidParams('page must be a canvas page id or null')
      }
      return { id: artifactId(o), page: page as string | null }
    },
    'artifacts.seen': (params) => {
      const o = fields(params)
      return { id: artifactId(o), version: version(o, 'version') }
    },
    'artifacts.position': (params) => ({ id: artifactId(fields(params)) }),
    'artifacts.keepPosition': (params) => {
      const o = fields(params)
      const position = parseArtifactPosition(o.position)
      if (!position) {
        throw invalidParams('position must be a place in the artifact, with a canvas page camera')
      }
      return { id: artifactId(o), position }
    },
    'artifacts.setParams': (params) => {
      const o = fields(params)
      const values = o.values
      if (typeof values !== 'object' || values === null || Array.isArray(values)) {
        throw invalidParams('values must be an object of parameter names and values')
      }
      const entries = Object.entries(values as Record<string, unknown>)
      if (entries.length === 0 || entries.length > PARAMS_MAX) {
        throw invalidParams(`values must set 1 to ${PARAMS_MAX} parameters`)
      }
      for (const [name, value] of entries) {
        if (!/^[a-z][a-z0-9-]{0,31}$/.test(name))
          throw invalidParams(`${name} is not a parameter name`)
        if (
          typeof value !== 'boolean' &&
          !(typeof value === 'number' && Number.isFinite(value)) &&
          !(typeof value === 'string' && value.length <= 200)
        ) {
          throw invalidParams(`${name} must be a string, a number or true or false`)
        }
      }
      return {
        id: artifactId(o),
        baseVersion: version(o, 'baseVersion'),
        path: htmlPath(o, 'path'),
        values: values as Record<string, ParamValue>,
      }
    },
    'artifacts.canvas': artifact,
    'artifacts.canvasConvert': artifact,
    'artifacts.canvasOps': (params) => {
      const o = fields(params)
      let ops: CanvasOp[]
      try {
        ops = parseCanvasOps(o.ops)
      } catch (error) {
        if (error instanceof CanvasError) throw invalidParams(error.message)
        throw error
      }
      if (ops.length === 0) throw invalidParams('Give at least one canvas operation')
      const clientSeq = o.clientSeq
      if (typeof clientSeq !== 'number' || !Number.isSafeInteger(clientSeq) || clientSeq < 0) {
        throw invalidParams('clientSeq must be a whole number from 0')
      }
      return { id: artifactId(o), ops, client: string(o, 'client', ID_CHARS), clientSeq }
    },
    // The message is the page's, which the runtime itself checks.
    'artifacts.runtime': (params) => {
      const o = fields(params)
      const artifactId = string(o, 'artifactId', ID_CHARS)
      if (!ARTIFACT_ID.test(artifactId)) throw invalidParams('artifactId is not an artifact id')
      const stream = optionalString(o, 'stream', ID_CHARS)
      return { artifactId, message: o.message, ...(stream === undefined ? {} : { stream }) }
    },
    'artifacts.consent': (params) => {
      const o = fields(params)
      return { requestId: string(o, 'requestId', ID_CHARS), allow: flag(o, 'allow') }
    },
    'artifacts.consents': none,
    'artifacts.revokeConsent': artifact,
    'artifacts.export': (params) => {
      const o = fields(params)
      const format = o.format
      // The type decides which of them a version takes; the host refuses the others.
      const formats = new Set<unknown>(Object.values(EXPORT_FORMATS).flat())
      if (!formats.has(format)) {
        throw invalidParams(`format must be one of ${[...formats].join(', ')}`)
      }
      const sheet = o.sheet
      if (
        sheet !== undefined &&
        (!Number.isSafeInteger(sheet) ||
          (sheet as number) < 0 ||
          (sheet as number) >= SHEET_LIMITS.sheets)
      ) {
        throw invalidParams(`sheet must be a sheet's index from 0 to ${SHEET_LIMITS.sheets - 1}`)
      }
      const results = o.results
      if (
        results !== undefined &&
        (!Array.isArray(results) ||
          results.length > SHEET_LIMITS.sheets ||
          !results.every((r) => typeof r === 'object' && r !== null && !Array.isArray(r)))
      ) {
        throw invalidParams("results must be a list of each sheet's results by cell")
      }
      return {
        id: artifactId(o),
        version: version(o, 'version'),
        format: format as ArtifactExportFormat,
        ...(sheet !== undefined && { sheet: sheet as number }),
        // Each result is checked against the version's own formula cells when it is written.
        ...(results !== undefined && { results: results as SheetResults }),
      }
    },
    // The host checks the answer's shape as it checks main's.
    'browser.answer': (params) => {
      const o = fields(params)
      return { callId: callId(o, 'callId'), answer: fields(o.answer) as BrowserCallAnswer }
    },
    'browser.waiting': (params) => {
      const o = fields(params)
      return { callId: callId(o, 'callId'), waiting: flag(o, 'waiting') }
    },
    'browser.origin': (params) => {
      const o = fields(params)
      const origin = string(o, 'origin', URL_CHARS)
      if (!isOrigin(origin)) throw invalidParams('origin must be an http or https origin')
      return { sessionId: sessionId(o), requestId: callId(o, 'requestId'), origin }
    },
    'browser.originSettled': (params) => {
      const o = fields(params)
      if (!ORIGIN_ANSWERS.has(o.decision)) {
        throw invalidParams('decision must be session, project, deny or timeout')
      }
      return {
        requestId: callId(o, 'requestId'),
        decision: o.decision as BrowserOriginAnswer,
      }
    },
    'browser.handedBack': (params) => {
      const o = fields(params)
      const durationMs = o.durationMs
      if (typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs < 0) {
        throw invalidParams('durationMs must be a whole number of milliseconds')
      }
      return { sessionId: sessionId(o), durationMs }
    },
    'browser.askSettled': (params) => {
      const o = fields(params)
      if (!isControlOutcome(o.outcome)) throw invalidParams('outcome must be done or skipped')
      return { sessionId: sessionId(o), outcome: o.outcome }
    },
    'browser.tabs': (params) => ({ sessionId: sessionId(fields(params)) }),
    'browser.reportTabs': (params) => {
      const o = fields(params)
      const tabs = parseSessionBrowserTabs(o.tabs)
      if (!tabs) throw invalidParams('tabs must be a list of browser tabs')
      return { sessionId: sessionId(o), tabs }
    },
    'browser.bind': (params) => ({ sessionId: sessionId(fields(params)) }),
    'control.answerAsk': (params) => {
      const o = fields(params)
      if (!isControlOutcome(o.outcome)) throw invalidParams('outcome must be done or skipped')
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        outcome: o.outcome,
      }
    },
    'browser.answerOrigin': (params) => {
      const o = fields(params)
      if (!ORIGIN_DECISIONS.has(o.decision)) {
        throw invalidParams('decision must be session, project or deny')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision as BrowserOriginDecision,
      }
    },
    'devices.allowed': (params) => {
      fields(params ?? {})
      return {}
    },
    'devices.forget': (params) => {
      const o = fields(params)
      const deviceId = string(o, 'deviceId', 256)
      if (!/^(ios-sim|ios|android|avd):[\w.:\-@]+$/.test(deviceId)) {
        throw invalidParams('deviceId is not a device id')
      }
      return { deviceId }
    },
    'devices.revokeAccess': (params) => {
      const o = fields(params)
      const deviceId = string(o, 'deviceId', 256)
      if (!/^(ios-sim|ios|android|avd):[\w.:\-@]+$/.test(deviceId)) {
        throw invalidParams('deviceId is not a device id')
      }
      return { sessionId: sessionId(o), deviceId }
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
    'terminals.revokeAccess': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), terminalId: string(o, 'terminalId', ID_CHARS) }
    },
    'devices.answerAccess': (params) => {
      const o = fields(params)
      if (o.decision !== 'session' && o.decision !== 'always' && o.decision !== 'deny') {
        throw invalidParams('decision must be session, always or deny')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
    'computer.answerApp': (params) => {
      const o = fields(params)
      if (!isComputerAppDecision(o.decision)) {
        throw invalidParams('decision must be session, always or deny')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        decision: o.decision,
      }
    },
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
    'projectConfig.consents': none,
    'projectConfig.allow': (params) => ({
      folder: absolutePath(fields(params), 'folder', platform),
    }),
    'projectConfig.reset': (params) => ({
      folder: absolutePath(fields(params), 'folder', platform),
    }),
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
    'ssh.listLeases': (params) => {
      if (params === undefined) return undefined
      const o = fields(params)
      return o.sessionId === undefined ? {} : { sessionId: sessionId(o) }
    },
    'ssh.revokeLease': (params) => {
      const o = fields(params)
      const leaseId = o.leaseId
      const all = o.all
      if (
        leaseId !== undefined &&
        (typeof leaseId !== 'string' || leaseId.trim().length === 0 || leaseId.length > ID_CHARS)
      ) {
        throw invalidParams('leaseId must be a valid string')
      }
      if (all !== undefined && typeof all !== 'boolean') {
        throw invalidParams('all must be a boolean')
      }
      if (all === true) {
        if (leaseId !== undefined) {
          throw invalidParams('leaseId must be omitted when all is true')
        }
        return { all: true }
      }
      if (leaseId === undefined) {
        throw invalidParams('leaseId or all: true is required')
      }
      return all === false ? { leaseId, all: false } : { leaseId }
    },
    'ssh.listForwards': (params) => {
      if (params === undefined) return undefined
      const o = fields(params)
      return o.sessionId === undefined ? {} : { sessionId: sessionId(o) }
    },
    'ssh.stopForward': (params) => {
      const o = fields(params)
      if (
        o.id !== undefined &&
        (typeof o.id !== 'string' || o.id.length === 0 || o.id.length > ID_CHARS)
      ) {
        throw invalidParams('id must be a valid string')
      }
      if (o.all !== undefined && typeof o.all !== 'boolean') {
        throw invalidParams('all must be a boolean')
      }
      return {
        ...(o.id === undefined ? {} : { id: o.id }),
        ...(o.sessionId === undefined ? {} : { sessionId: sessionId(o) }),
        ...(o.all === undefined ? {} : { all: o.all }),
      }
    },
    'ssh.probeServers': (params) => {
      const o = fields(params)
      if (!Array.isArray(o.serverIds) || o.serverIds.length === 0 || o.serverIds.length > 100) {
        throw invalidParams('serverIds must be an array of 1 to 100 ids')
      }
      const ids: string[] = []
      for (const item of o.serverIds) {
        if (typeof item !== 'string' || item.length === 0 || item.length > ID_CHARS) {
          throw invalidParams('serverIds must contain valid id strings')
        }
        ids.push(item)
      }
      return { serverIds: ids }
    },
    'ssh.probeDraft': sshDraftProbeParams,
    'ssh.cancelDraftProbe': (params) => ({
      requestId: string(fields(params), 'requestId', SSH_REQUEST_ID_CHARS),
    }),
    'ssh.listKeyFiles': none,
    'ssh.listAgentKeys': (params) => {
      const o = fields(params)
      return {
        agentProvider: sshAgentProvider(o.agentProvider),
        ...(o.agentSocketPath === undefined
          ? {}
          : { agentSocketPath: sshPathField(o, 'agentSocketPath') }),
      }
    },
    'memory.overview': none,
    'memory.list': (params) => memoryListParams(params, platform),
    'memory.query': (params) => memoryListParams(params, platform),
    'memory.get': (params) => {
      const o = fields(params)
      return { scope: memoryScope(o.scope, platform), id: memoryId(o) }
    },
    'memory.save': (params) => {
      const o = fields(params)
      if (o.id !== null && o.id !== undefined && typeof o.id !== 'string') {
        throw invalidParams('id must be a memory id or null')
      }
      return {
        scope: memoryScope(o.scope, platform),
        id: o.id === null || o.id === undefined ? null : memoryId(o),
        draft: memoryDraft(o.draft),
      }
    },
    'memory.remove': (params) => {
      const o = fields(params)
      return { scope: memoryScope(o.scope, platform), id: memoryId(o) }
    },
    'memory.moveToGlobal': (params) => {
      const o = fields(params)
      return { project: absolutePath(o, 'project', platform), id: memoryId(o) }
    },
    'memory.setEnabled': (params) => ({ enabled: flag(fields(params), 'enabled') }),
    'memory.setBotEnabled': (params) => ({ enabled: flag(fields(params), 'enabled') }),
    'memory.setProviders': (params) => memoryProviders(params),
    'memory.backendStatus': (params) => ({ backendId: memoryBackendId(fields(params)) }),
    'memory.importScan': none,
    'memory.import': (params) => {
      const o = fields(params)
      const { sources, global } = o
      if (!Array.isArray(sources) || sources.length > MEMORY_IMPORT_SOURCES) {
        throw invalidParams(`sources must be an array of at most ${MEMORY_IMPORT_SOURCES}`)
      }
      if (!Array.isArray(global) || global.length > MEMORY_IMPORT_KEYS) {
        throw invalidParams(`global must be an array of at most ${MEMORY_IMPORT_KEYS} keys`)
      }
      return {
        sources: sources.map((item: unknown) => {
          const source = fields(item)
          return {
            agentId: agentId(source),
            project: absolutePath(source, 'project', platform),
          }
        }),
        global: global.map((key: unknown) => string({ key }, 'key', ID_CHARS)),
      }
    },
    'computer.stop': (params) => ({ sessionId: sessionId(fields(params)) }),
    'computer.takeOver': (params) => ({ sessionId: sessionId(fields(params)) }),
    'computer.handBack': (params) => ({ sessionId: sessionId(fields(params)) }),
    'computer.show': (params) => ({ sessionId: sessionId(fields(params)) }),
    'computer.declineSetup': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'computer.remoteCall': (params) => {
      const o = fields(params)
      const tool = o.tool
      if (typeof tool !== 'string' || !isComputerToolName(tool)) {
        throw invalidParams('tool must be a computer_* tool name')
      }
      const rawCaller = fields(o.caller)
      const caller: RemoteComputerCaller = {
        sourceHostName: string(rawCaller, 'sourceHostName', 200),
        sourceSessionId: string(rawCaller, 'sourceSessionId', ID_CHARS),
        agentId: optionalString(rawCaller, 'agentId', 120) ?? '',
        agentName: string(rawCaller, 'agentName', 200),
        sessionTitle: optionalString(rawCaller, 'sessionTitle', 300) ?? '',
      }
      const rawInput = o.input
      if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) {
        throw invalidParams('input must be an object')
      }
      return { caller, tool, input: rawInput as Record<string, unknown> }
    },
    'computer.remoteControl': (params) => {
      const o = fields(params)
      const sourceSessionId = string(o, 'sourceSessionId', ID_CHARS)
      const action = o.action
      if (
        action !== 'take-over' &&
        action !== 'hand-back' &&
        action !== 'stop' &&
        action !== 'release'
      ) {
        throw invalidParams('action must be "take-over", "hand-back", "stop", or "release"')
      }
      return { sourceSessionId, action: action as RemoteComputerControlAction }
    },
    'fileAccess.decline': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'fileAccess.pickFile': (params) => {
      const o = fields(params)
      const pathValue = optionalString(o, 'path', 4_096)
      const runningSend = o.runningSend
      if (runningSend !== undefined && runningSend !== 'queue' && runningSend !== 'steer') {
        throw invalidParams('runningSend must be "queue" or "steer"')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        ...(pathValue ? { path: pathValue } : {}),
        ...(runningSend ? { runningSend } : {}),
      }
    },
    'fileAccess.probe': (params) => {
      const o = params === undefined || params === null ? {} : fields(params)
      const sid = o.sessionId === undefined ? undefined : sessionId(o)
      const eid = optionalString(o, 'entryId', ID_CHARS)
      return {
        ...(sid !== undefined ? { sessionId: sid } : {}),
        ...(eid !== undefined ? { entryId: eid } : {}),
      }
    },
    'fileAccess.reopen': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'fileAccess.dismissFallback': (params) => {
      const o = fields(params)
      return { sessionId: sessionId(o), entryId: string(o, 'entryId', ID_CHARS) }
    },
    'fileAccess.completeFallback': (params) => {
      const o = fields(params)
      const runningSend = o.runningSend
      if (runningSend !== undefined && runningSend !== 'queue' && runningSend !== 'steer') {
        throw invalidParams('runningSend must be "queue" or "steer"')
      }
      return {
        sessionId: sessionId(o),
        entryId: string(o, 'entryId', ID_CHARS),
        ...(runningSend ? { runningSend } : {}),
      }
    },
    'providers.list': none,
    'providers.get': (params) => ({ providerId: validateProviderId(fields(params).providerId) }),
    'providers.presets': (params) => {
      if (params === undefined || params === null) return undefined
      const o = fields(params)
      const refresh = optionalFlag(o, 'refresh')
      return refresh === undefined ? {} : { refresh }
    },
    'providers.create': validateProviderCreate,
    'providers.update': validateProviderUpdate,
    'providers.setKey': (params) => {
      const o = fields(params)
      return {
        providerId: validateProviderId(o.providerId),
        apiKey: validateApiKeyValue(o.apiKey),
      }
    },
    'providers.confirmKey': (params) => {
      const o = fields(params)
      return {
        providerId: validateProviderId(o.providerId),
        endpoints: validateEndpoints(o.endpoints, true),
      }
    },
    'providers.clearKey': (params) => ({
      providerId: validateProviderId(fields(params).providerId),
    }),
    'providers.remove': (params) => ({
      providerId: validateProviderId(fields(params).providerId),
    }),
    'providers.test': validateProviderTest,
    'providers.refreshBalance': (params) => ({
      providerId: validateProviderId(fields(params).providerId),
    }),
    'providers.syncModels': (params) => ({
      providerId: validateProviderId(fields(params).providerId),
    }),
    'providers.applyModelSync': validateProviderSyncApply,
    'providers.refreshModels': validateProviderRefreshModels,
    'providers.discover': validateProvidersDiscover,
    'providers.import': validateAgentProviderImport,
    'agentProviders.listAll': none,
    'agentProviders.get': validateAgentProviderAgentParam,
    'agentProviders.setSelected': validateAgentProvidersSetSelected,
    'agentProviders.updateBinding': validateAgentProviderUpdateBinding,
    'agentProviders.disconnect': validateAgentProviderDisconnect,
    'agentProviders.setDefault': validateAgentProviderSetDefault,
    'agentProviders.setOfficialDisabled': validateAgentProviderSetOfficialDisabled,
    'agentProviders.discover': validateAgentProviderAgentParam,
    'agentProviders.import': validateAgentProviderImport,
    'protocolBridge.ensure': none,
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
    'migration.detect': none,
    'migration.cacheStatus': none,
    'migration.clearCache': none,
    'migration.scan': (params) => {
      const o = fields(params)
      const scanId = string(o, 'scanId', ID_CHARS)
      if (!isMigrationSourceId(o.source)) {
        throw invalidParams('source must be one of orca, t3, or paseo')
      }
      const sourceDir =
        o.sourceDir === undefined ? undefined : absolutePath(o, 'sourceDir', platform)
      return {
        scanId,
        source: o.source,
        ...(sourceDir !== undefined ? { sourceDir } : {}),
      }
    },
    'migration.cancelScan': (params) => {
      const o = fields(params)
      return { scanId: string(o, 'scanId', ID_CHARS) }
    },
    'migration.inspectOffline': (params) => {
      const o = fields(params)
      return {
        scanId: string(o, 'scanId', ID_CHARS),
        targetPath: absolutePath(o, 'targetPath', platform),
      }
    },
    'migration.apply': (params) => {
      const o = fields(params)
      const validated = validateMigrationPlanV1(o.plan)
      if (!validated.ok) throw invalidParams(validated.error)
      const offlineHandle =
        o.offlineHandle === undefined ? undefined : string(o, 'offlineHandle', ID_CHARS)
      const rawOpts = fields(o.options)
      let botOverrides: MigrationBotImportOverride[] | undefined
      if (rawOpts.botOverrides !== undefined) {
        if (
          !Array.isArray(rawOpts.botOverrides) ||
          rawOpts.botOverrides.length > MIGRATION_MAX_BOTS
        ) {
          throw invalidParams('botOverrides must be a bounded array')
        }
        botOverrides = rawOpts.botOverrides.map((entry) => {
          const item = fields(entry)
          const botId = string(item, 'botId', 256)
          const name = item.name === undefined ? undefined : string(item, 'name', BOT_NAME_CHARS)
          const handle = item.handle === undefined ? undefined : string(item, 'handle', 128)
          let avatar = undefined
          if (item.avatar !== undefined) {
            const normalized = normalizeBotAvatar(item.avatar)
            if (!normalized || (normalized.kind !== 'preset' && normalized.kind !== 'monogram')) {
              throw invalidParams('botOverrides[].avatar must be a preset or monogram avatar')
            }
            avatar = normalized
          }
          const grants =
            item.grants === undefined
              ? undefined
              : botGrants(item.grants).filter((g) => g.kind === 'project')
          return {
            botId,
            ...(name !== undefined ? { name } : {}),
            ...(handle !== undefined ? { handle } : {}),
            ...(avatar !== undefined ? { avatar } : {}),
            ...(grants !== undefined ? { grants } : {}),
          }
        })
      }
      const options: MigrationApplyOptions = {
        importProjects: rawOpts.importProjects === true,
        importSessions: rawOpts.importSessions === true,
        importBots: rawOpts.importBots === true,
        importRepoInitScripts: rawOpts.importRepoInitScripts === true,
        ...(typeof rawOpts.clearCacheAfter === 'boolean'
          ? { clearCacheAfter: rawOpts.clearCacheAfter }
          : {}),
        ...(botOverrides !== undefined ? { botOverrides } : {}),
      }
      return {
        plan: validated.plan,
        ...(offlineHandle !== undefined ? { offlineHandle } : {}),
        options,
      }
    },
  }
}
