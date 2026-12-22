import type { McpImportChoice } from '@shared/mcp-discovery'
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
  MAX_IMPORT_REPLICA_TEXT_CHARS,
  MAX_IMPORT_REPLICA_TURNS,
  type ImportReplicaPayload,
  type ImportReplicaTurn,
  type SessionImportBatchItem,
} from '@shared/session-import'
import { AGENT_NAME_CHARS } from '@shared/settings'
import {
  isPinnedSessionSortMode,
  isSessionPinScope,
  isSessionSortMode,
  MAX_ARCHIVED_LIST_LIMIT,
  MAX_PINNED_MODELS,
  MAX_PINNED_PROJECT_ORDER,
  MAX_SESSION_ORDER,
  PINNED_NO_PROJECT_KEY,
  THOUGHT_TRANSLATE_MAX_CHARS,
  type AgentInstallMethod,
  type HostMethod,
  type HostParams,
  type PinnedSessionSortMode,
  type SessionCreateWorktree,
  type SessionPinScope,
  type SideChatImageInput,
} from '@shared/agent-host'
import { MAX_TERMINAL_COMMAND, replyCommandProblem } from '@shared/terminal-agent'
import {
  isValidSshAgentProvider,
  isValidSshHost,
  isValidSshPort,
  isValidSshUsername,
  type SshAgentProvider,
  type SshDraftLogin,
  type SshDraftProbeParams,
} from '@shared/ssh-vault'
import {
  COMMENT_CHARS,
  COMMENTS_PER_THREAD,
  THREAD_ID,
  type CommentAnchor,
  type SentCommentRef,
  type SentThreadScope,
} from '@shared/artifact-comments'
import { artifactPathProblem, isHtmlPath } from '@shared/artifact-files'
import { DOCUMENT_ENTRY } from '@shared/artifact-document-anchors'
import {
  checkedStyle,
  EDIT_TEXT_CHARS,
  SNIPPET_CHARS,
} from '@shared/artifact-runtime/page-messages'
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
  BOT_DESCRIPTION_CHARS,
  BOT_MAX_AUTHORIZED_HOSTS,
  BOT_MAX_GRANTS,
  BOT_MAX_TARGETS,
  BOT_NAME_CHARS,
  BOT_ROLE_CHARS,
  BOT_MAX_PRIVATE_EXCEPTIONS,
  BOT_WEBHOOK_AUTH_HEADER_CHARS,
  BOT_WEBHOOK_ID_RE,
  BOT_WEBHOOK_IDLE_MINUTES,
  BOT_WEBHOOK_INSTRUCTION_CHARS,
  BOT_WEBHOOK_NAME_CHARS,
  BOT_WEBHOOK_URL_CHARS,
  isBotAuthorizedHost,
  isBotGrant,
  isBotGrantLevel,
  isBotWebhookAuthMode,
  isBotWebhookIdleMinutes,
  normalizeBotAvatar,
  isBotHandle,
  isBotHostProjectMode,
  isBotSessionRef,
  isBotSyncMode,
  isBotTargetMode,
  isBotTargetRef,
  isBotUnassignedTargetPolicy,
  isBotWorkVisibility,
  normalizeBotChannelConfig,
  BOT_CHANNEL_REPLY_CHARS,
  BOT_CHAT_TITLE_CHARS,
  BOT_MAX_AUTHORIZED_ROOTS,
  normalizeBotChannels,
  normalizeBotGrantHolds,
  parseBotChannelProject,
  normalizeBotCreatedBy,
  normalizeBotLimits,
  BOT_SPACE_ADD_MAX_BYTES,
  type BotAvatarMimeType,
  type BotChannelBindingPatch,
  type BotChannelConfig,
  type BotChanges,
  type BotChatStart,
  type BotDraft,
  type BotGrant,
  type BotGrantLevel,
  type BotHostProjectMode,
  type BotMoveBundle,
  type BotMoveFile,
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
  isMemoryEntryId,
  isMemoryScope,
  MEMORY_BODY_CHARS,
  MEMORY_DESCRIPTION_CHARS,
  MEMORY_TITLE_CHARS,
  type MemoryBackendId,
  type MemoryDraft,
  type MemoryLayer,
  type MemoryLayerOverrides,
  type MemoryProvidersPatch,
  type MemoryProvidersUpdate,
  type MemoryScope,
} from '@shared/memory'
import { isValidMemoryBackendId, MEMORY_LAYERS, PLUGIN_MEMORY_LIMITS } from '@shared/plugin-memory'
import {
  catalogSkillId,
  skillNameProblem,
  skillRepositoryId,
  type ExternalSkillConflictStrategy,
  type SkillSource,
} from '@shared/marketplace'
import { MAX_TOOLS_OFF } from '@shared/mcp-insight'
import { isTerminalTarget, type McpTerminalTarget } from '@shared/mcp-terminal'
import {
  isWorkflowPermissionMode,
  type ModeRank,
  type WorkflowPermissionMode,
} from '@shared/permission-modes'
import {
  DIRECTORY_CURSOR,
  HANDLE,
  CATEGORY_SLUG,
  LISTING_ABOUT_CHARS,
  LISTING_DESCRIPTION_CHARS,
  LISTING_ID,
  PIN_PATH,
  DRAFT_ABOUT_CHARS,
  parseDraftEdits,
  LICENSE_ID,
  LISTING_CATEGORIES_MAX,
  LISTING_EXAMPLES_MAX,
  LISTING_SCREENSHOTS,
  MARKET_ICON_TYPES,
  PUBLISH_VISIBILITIES,
  LISTING_LOCALES_MAX,
  LOCALE_CODE,
  LISTING_LINE_CHARS,
  LISTING_NAME_CHARS,
  LISTING_NOTES_CHARS,
  VERSION,
  isPublishableKind,
  lineLength,
  type ListingChange,
  type ListingLocales,
  type MarketIconType,
  type ListingTextWrite,
  type ListingVisibility,
  type PublishVisibility,
  type MarketDirectorySort,
  type MarketRuntimeTier,
  type PublishListingText,
} from '@shared/market-publish'
import {
  changeEntryKey,
  GIT_GRAPH_MAX_LIMIT,
  GIT_GRAPH_MAX_SKIP,
  GITHUB_LOGIN,
  GITHUB_PULL_REQUEST_URL,
  githubReferenceOf,
  isChangeStatus,
  isProjectNewSessionWorkspace,
  isRepositoryName,
  isValidStashOid,
  isValidStashRef,
  isValidTagName,
  MAX_PUSH_TAGS,
  MAX_STASH_MESSAGE_LENGTH,
  DEFAULT_WORKTREE_SETTINGS,
  type ChangeSelection,
  type CheckRun,
  type ProjectWorktreeSettings,
  type PullRequest,
  type PullRequestAuthor,
  type PullRequestState,
  type WorktreeInspection,
  type WorktreeRepositoryInspection,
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
  AUTO_MODEL_ID_CHARS,
  MAX_AUTO_MODEL_POOL,
  MAX_CHECKED_STEP_PATHS,
  MAX_STEP_ALLOWED_PATHS,
  MAX_STEP_INPUT_ATTACHMENTS,
  MAX_WORKFLOW_DURATION_MINUTES,
  MAX_WORKFLOW_ROUNDS,
  MAX_WORKFLOW_STEPS,
  PICK_REASON_CHARS,
  STEP_ALLOWED_PATH_CHARS,
  STEP_INPUT_CHOICE_CHARS,
  TOOL_NAME,
  WORKFLOW_FILE_BYTES,
  WORKFLOW_ID_CHARS,
  TASK_NOTE_CHARS,
  TASK_TEXT_CHARS,
  TASK_TITLE_CHARS,
  isPace,
  isStepInputAttachment,
  isStepPick,
  normalizeAutoModelPool,
  normalizeStepAllowedPath,
  type AutoModelCandidate,
  type StepInputAttachment,
  type StepPick,
  type TaskStepModelPolicy,
  type TaskWorktreeChoice,
} from '@shared/workflow'
import type { ClockRequest, ClockZone } from '@shared/usage'
import {
  isPermissionScope,
  isRoutineReportPolicy,
  isSchedule,
  isTimeLimit,
  isKeptRunSessions,
  DEFAULT_KEPT_RUN_SESSIONS,
  ROUTINE_ID,
  ROUTINE_NAME_CHARS,
  ROUTINE_OPTION_CHARS,
  ROUTINE_OPTION_LIMIT,
  ROUTINE_PATH_CHARS,
  ROUTINE_READ_ROOTS_LIMIT,
  ROUTINE_REPORT_POLICIES,
  PROMPT_CHARS,
  type RoutineChanges,
  type RoutineDraft,
  type RoutineOption,
  type RoutineReportPolicy,
} from '@shared/routines'
import {
  ATTACHMENT_BYTES,
  ATTACHMENT_LIMIT,
  IMAGE_BYTES,
  MODEL_IMAGE_TYPES,
  PROMPT_BYTES,
  SIDE_IMAGE_LIMIT,
  SIDE_QUOTE_CHARS,
  THUMB_CHARS,
  sentBytes,
} from '@shared/attachments'
import { baseRefProblem, branchFormatProblem, MAX_BASE_REF_LENGTH } from '@shared/branch-name'
import type { RemoteStarterRef } from '@shared/host-dispatch'
import {
  QUEUED_COMMENTS_TEXT,
  isAgentId,
  isQueuedComments,
  parseFromSession,
  type AgentId,
  type ContentRef,
  type FormValues,
  type FromSession,
  type ProblemReportOutcome,
  type QuestionAnswer,
  type UserContent,
} from '@shared/thread'
import { FORM_FIELDS, FORM_KEY_CHARS } from './elicitation'
import { invalidParams } from './errors'
import { t } from './i18n'
import { THEME_PACKAGE_MAX_BYTES } from '@shared/themes'
import { bundleToken } from './marketplace/bundles'
import { TASK_ID } from './workflow/model'
import { isCompletablePath } from './path-completion'
import { isAbsolutePath } from './paths'
import {
  PLUGIN_ID,
  PLUGIN_ITEM_NAME,
  PLUGIN_SECRET_BYTES,
  PLUGIN_SETTING_CHARS,
  PLUGIN_SETTING_KEY,
  PLUGIN_TOKEN,
  type PluginSource,
} from '@shared/plugins'
import {
  ROLE_DESCRIPTION_CHARS,
  ROLE_FILE_BYTES,
  ROLE_SUGGESTION_CHARS,
  ROLE_TITLE_CHARS,
  countRoleChars,
  normalizeRoleOneLine,
} from '@shared/role-editor-draft'
import {
  PLUGIN_CHANNEL_ID,
  PLUGIN_NOTICE_KINDS,
  isPluginNoticeKind,
  type PluginNoticeKind,
} from '@shared/plugin-channels'
import {
  PLUGIN_ACTION_ID,
  PLUGIN_VIEW_ID,
  PLUGIN_VIEW_LIMITS,
  type PluginFormValues,
  type PluginViewParams,
} from '@shared/plugin-views'
import { PLUGIN_REF_ID, PLUGIN_REF_LIMITS } from '@shared/plugin-refs'
import {
  parseFormValues,
  parseParams as parseViewParams,
  ViewDataError,
} from './plugin-runtime/view-data'
import { validateProjectIcon, type ProjectIcon } from '@shared/project-icon'
import {
  PROJECT_SCRIPT_ID_MAX,
  PROJECT_SCRIPT_ID_RE,
  validateProjectScripts,
  type ProjectScript,
} from '@shared/project-scripts'
import { MAX_IGNORED_REPOSITORIES, normalizeRepositoryPath } from './project-repositories'
import { MAX_PROJECT_FOLDERS, PROJECT_NAME_MAX } from './projects'
import { TITLE_CHARS } from './session-tools'
import { MAX_WORKTREE_COPY_PATHS, MAX_WORKTREE_REPOSITORIES } from './storage'
import { checkIncludeEntry } from './worktrees/copy'
import { branchFromTemplate, checkWorktreeBranch } from './worktrees/names'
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

const ID_CHARS = 256
/** As many skills as the settings keep. */
const MAX_SKILL_ITEMS = 500
const ACP_ID_CHARS = 1_024

function harnessIdField(o: Record<string, unknown>, key: string): HarnessId {
  const value = o[key]
  if (!isHarnessId(value)) throw invalidParams(`${key} must be a valid harness id`)
  return value
}

function agentIdField(o: Record<string, unknown>, key: string): AgentId {
  const value = o[key]
  if (!isAgentId(value)) throw invalidParams(`${key} must be a valid agent id`)
  return value
}

function validateImportReplica(value: unknown): ImportReplicaPayload {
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
const TURN_UNDO_TOOL_LIMIT = 500
const TURN_UNDO_DIGEST_LIMIT = 1_000
const TURN_UNDO_PATH_CHARS = 4_096
const SHA256_HEX = /^[0-9a-f]{64}$/
// Windows extended-length paths go up to 32,767 characters.
const PATH_CHARS = 32_767
const TEXT_CHARS = 4_096
// A remote Bot work session's delivery note: the role file and a few lines around it.
const BOT_CONTEXT_CHARS = 24_000
// A terminal tab's name as a message carries it: its process title or the name the user gave.
const TERMINAL_NAME_CHARS = 256
// A side question, which a hidden session gets with carried context.
const SIDE_QUESTION_CHARS = 32_000
const SIDE_IMAGE_NAME_CHARS = 256
const SIDE_IMAGE_MAX_BASE64 = sentBytes(IMAGE_BYTES)
const URL_CHARS = 2_048
const PROMPT_ITEMS = 1_000
// Sessions with a draft, which the one-time removal keeps.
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

type Fields = Record<string, unknown>

// A request's byte ranges; a request holds a few dozen lines at most.
const RAW_HANDLE_CHARS = 16_384

function isRecord(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function fields(params: unknown): Fields {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    throw invalidParams('params must be an object')
  }
  return params as Fields
}

function none(params: unknown): void {
  if (params === undefined || params === null) return
  if (Object.keys(fields(params)).length > 0) throw invalidParams('This method takes no params')
}

function string(o: Fields, key: string, max: number): string {
  const value = o[key]
  if (typeof value !== 'string') throw invalidParams(`${key} must be a string`)
  if (value.length === 0) throw invalidParams(t('validate.empty', { key }))
  if (value.length > max) throw invalidParams(t('validate.tooLong', { key, max }))
  return value
}

function optionalString(o: Fields, key: string, max: number): string | undefined {
  return o[key] === undefined ? undefined : string(o, key, max)
}

const SSH_REQUEST_ID_CHARS = 128
const SSH_PASSWORD_CHARS = 4096
const SSH_PRIVATE_KEY_CHARS = 64 * 1024
const SSH_PUBLIC_KEY_CHARS = 16 * 1024
const SSH_PATH_CHARS = 4096
const SSH_KEY_ALGORITHM_RE = /^[A-Za-z0-9._@+-]{1,128}$/
const SSH_FINGERPRINT_RE = /^SHA256:[A-Za-z0-9+/]{43}$/

function sshPathField(o: Fields, key: string): string {
  const value = string(o, key, SSH_PATH_CHARS)
  if (value.includes('\0')) throw invalidParams(`${key} must not contain NUL`)
  return value
}

function sshAgentProvider(value: unknown): SshAgentProvider {
  if (!isValidSshAgentProvider(value)) {
    throw invalidParams('agentProvider must be system, 1password or custom')
  }
  return value
}

function sshDraftLogin(value: unknown): SshDraftLogin {
  const o = fields(value)
  if (o.kind === 'saved') {
    return { kind: 'saved', credentialId: string(o, 'credentialId', ID_CHARS) }
  }
  if (o.kind !== 'typed') throw invalidParams('login.kind must be saved or typed')
  const passphrase = optionalString(o, 'passphrase', SSH_PASSWORD_CHARS)
  switch (o.authType) {
    case 'managed_password':
      return {
        kind: 'typed',
        authType: 'managed_password',
        password: string(o, 'password', SSH_PASSWORD_CHARS),
      }
    case 'managed_key':
      return {
        kind: 'typed',
        authType: 'managed_key',
        privateKey: string(o, 'privateKey', SSH_PRIVATE_KEY_CHARS),
        ...(passphrase === undefined ? {} : { passphrase }),
      }
    case 'key_file':
      return {
        kind: 'typed',
        authType: 'key_file',
        keyFilePath: sshPathField(o, 'keyFilePath'),
        ...(passphrase === undefined ? {} : { passphrase }),
      }
    case 'ssh_agent': {
      const agentPublicKey = optionalString(o, 'agentPublicKey', SSH_PUBLIC_KEY_CHARS)
      return {
        kind: 'typed',
        authType: 'ssh_agent',
        agentProvider: sshAgentProvider(o.agentProvider),
        ...(o.agentSocketPath === undefined
          ? {}
          : { agentSocketPath: sshPathField(o, 'agentSocketPath') }),
        ...(agentPublicKey === undefined ? {} : { agentPublicKey }),
      }
    }
    default:
      throw invalidParams(
        'login.authType must be managed_password, managed_key, key_file or ssh_agent',
      )
  }
}

function sshDraftProbeParams(params: unknown): SshDraftProbeParams {
  const o = fields(params)
  const host = string(o, 'host', 255)
  if (!isValidSshHost(host)) throw invalidParams('host is not a valid SSH host')
  const username = string(o, 'username', 255)
  if (!isValidSshUsername(username)) throw invalidParams('username is not a valid SSH user name')
  if (typeof o.port !== 'number' || !isValidSshPort(o.port)) {
    throw invalidParams('port must be an integer from 1 to 65535')
  }
  const jumpServerId = optionalString(o, 'jumpServerId', ID_CHARS)
  let trustedKey: SshDraftProbeParams['trustedKey']
  if (o.trustedKey !== undefined) {
    const k = fields(o.trustedKey)
    const algorithm = string(k, 'algorithm', 128)
    const fingerprint = string(k, 'fingerprint', 64)
    if (!SSH_KEY_ALGORITHM_RE.test(algorithm)) {
      throw invalidParams('trustedKey.algorithm is not a key algorithm')
    }
    if (!SSH_FINGERPRINT_RE.test(fingerprint)) {
      throw invalidParams('trustedKey.fingerprint must be a SHA256 fingerprint')
    }
    trustedKey = { algorithm, fingerprint }
  }
  return {
    requestId: string(o, 'requestId', SSH_REQUEST_ID_CHARS),
    host,
    port: o.port,
    username,
    ...(jumpServerId === undefined ? {} : { jumpServerId }),
    login: sshDraftLogin(o.login),
    ...(trustedKey ? { trustedKey } : {}),
  }
}

function botChannelKeyField(o: Fields): string {
  const channelKey = string(o, 'channelKey', 160)
  if (!parseBotChannelKey(channelKey)) {
    throw invalidParams('channelKey must be a plugin Bot channel key')
  }
  return channelKey
}

/** Optional usage drill-down filter: allows '' (unknown model / no project), rejects NUL. */
function optionalUsageFilterValue(o: Fields, key: string, max: number): string | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw invalidParams(`${key} must be a string`)
  if (value.length > max) throw invalidParams(t('validate.tooLong', { key, max }))
  if (value.includes('\0')) throw invalidParams(`${key} must not contain a NUL character`)
  return value
}

const LANGUAGE_TAG = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/

function languageTag(o: Fields): string {
  const value = string(o, 'language', 35)
  if (!LANGUAGE_TAG.test(value)) throw invalidParams('language must be a language tag')
  return value
}

function optionalLanguageTag(o: Fields): string | undefined {
  return o.language === undefined ? undefined : languageTag(o)
}

function agentId(o: Fields, key = 'agentId'): AgentId {
  const value = string(o, key, ID_CHARS)
  if (!isAgentId(value)) throw invalidParams(t('agent.unknown', { agent: value }))
  return value
}

const PR_STATES = new Set<PullRequestState>(['open', 'draft', 'merged', 'closed'])
const PR_CHECK_STATES = new Set(['none', 'pending', 'passing', 'failing'])
const PR_CHECK_OUTCOMES = new Set(['passed', 'failed', 'pending'])
const PR_REVIEWS = new Set(['approved', 'changes_requested', 'review_required'])
const PR_MERGEABLES = new Set(['clean', 'conflicting', 'blocked', 'unknown'])

function nonNegInt(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidParams(`${key} must be a non-negative integer`)
  }
  return value
}

function nullableNumber(o: Fields, key: string): number | null {
  const value = o[key]
  if (value === null || value === undefined) return null
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalidParams(`${key} must be a number or null`)
  }
  return value
}

function autoFixCheckRun(value: unknown, index: number): CheckRun {
  const o = fields(value)
  const name = string(o, 'name', 256)
  const outcome = o.outcome
  if (typeof outcome !== 'string' || !PR_CHECK_OUTCOMES.has(outcome)) {
    throw invalidParams(`pr.checks.runs[${index}].outcome is invalid`)
  }
  let url: string | null = null
  if (o.url !== null && o.url !== undefined) {
    const rawUrl = string(o, 'url', URL_CHARS)
    url = rawUrl
  }
  return {
    name,
    outcome: outcome as CheckRun['outcome'],
    url,
    startedAt: nullableNumber(o, 'startedAt'),
    completedAt: nullableNumber(o, 'completedAt'),
  }
}

function autoFixAuthor(value: unknown): PullRequestAuthor | null {
  if (value === null || value === undefined) return null
  const o = fields(value)
  const login = string(o, 'login', 128)
  const name = o.name === null || o.name === undefined ? null : string(o, 'name', 256)
  const bot = o.bot
  if (typeof bot !== 'boolean') throw invalidParams('pr.author.bot must be boolean')
  return { login, name, bot }
}

function autoFixBranch(o: Fields, key: 'head' | 'base'): string {
  const value = string(o, key, 256)
  if (value.trim() !== value) throw invalidParams(`pr.${key} must not have leading/trailing space`)
  const problem = branchFormatProblem(value)
  if (problem !== null) {
    throw invalidParams(`pr.${key} is not a valid branch name (${problem})`)
  }
  return value
}

function autoFixPullRequest(value: unknown): PullRequest {
  const o = fields(value)
  const url = string(o, 'url', URL_CHARS)
  const ref = githubReferenceOf(url)
  if (!GITHUB_PULL_REQUEST_URL.test(url) || ref?.kind !== 'pull') {
    throw invalidParams('pr.url is not a GitHub pull request')
  }
  const owner = string(o, 'owner', 128)
  if (!GITHUB_LOGIN.test(owner)) throw invalidParams('pr.owner is not a GitHub login')
  const repo = string(o, 'repo', 128)
  if (!isRepositoryName(repo)) throw invalidParams('pr.repo is not a GitHub repository name')
  const num = o.number
  if (typeof num !== 'number' || !Number.isSafeInteger(num) || num <= 0) {
    throw invalidParams('pr.number must be a positive integer')
  }
  if (
    ref.owner.toLowerCase() !== owner.toLowerCase() ||
    ref.repo.toLowerCase() !== repo.toLowerCase() ||
    ref.number !== num
  ) {
    throw invalidParams('pr metadata does not match pr.url')
  }
  const state = o.state
  if (typeof state !== 'string' || !PR_STATES.has(state as PullRequestState)) {
    throw invalidParams('pr.state is invalid')
  }
  const title = typeof o.title === 'string' ? o.title.slice(0, 500) : ''
  const head = autoFixBranch(o, 'head')
  const base = autoFixBranch(o, 'base')
  const headOid = o.headOid === undefined || o.headOid === null ? null : string(o, 'headOid', 64)
  if (o.crossRepository !== undefined && typeof o.crossRepository !== 'boolean') {
    throw invalidParams('pr.crossRepository must be boolean')
  }
  const crossRepository = o.crossRepository === undefined ? undefined : o.crossRepository

  const checksObj = fields(o.checks)
  if (typeof checksObj.state !== 'string' || !PR_CHECK_STATES.has(checksObj.state)) {
    throw invalidParams('pr.checks.state is invalid')
  }
  if (checksObj.unknown !== undefined && typeof checksObj.unknown !== 'boolean') {
    throw invalidParams('pr.checks.unknown must be boolean')
  }
  if (!Array.isArray(checksObj.runs) || checksObj.runs.length > 200) {
    throw invalidParams('pr.checks.runs must be an array of at most 200 check runs')
  }
  const review = o.review === null || o.review === undefined ? null : o.review
  if (review !== null && (typeof review !== 'string' || !PR_REVIEWS.has(review))) {
    throw invalidParams('pr.review is invalid')
  }
  if (typeof o.mergeable !== 'string' || !PR_MERGEABLES.has(o.mergeable)) {
    throw invalidParams('pr.mergeable is invalid')
  }

  return {
    url,
    owner,
    repo,
    number: num,
    title,
    state: state as PullRequestState,
    head,
    base,
    headOid,
    ...(crossRepository !== undefined ? { crossRepository } : {}),
    checks: {
      state: checksObj.state as PullRequest['checks']['state'],
      ...(checksObj.unknown === true ? { unknown: true } : {}),
      passed: nonNegInt(checksObj, 'passed'),
      failed: nonNegInt(checksObj, 'failed'),
      pending: nonNegInt(checksObj, 'pending'),
      runs: checksObj.runs.map((run, i) => autoFixCheckRun(run, i)),
    },
    review: review as PullRequest['review'],
    mergeable: o.mergeable as PullRequest['mergeable'],
    updatedAt: nonNegInt(o, 'updatedAt'),
    author: autoFixAuthor(o.author),
    createdAt: nonNegInt(o, 'createdAt'),
    mergedAt: nullableNumber(o, 'mergedAt'),
    closedAt: nullableNumber(o, 'closedAt'),
    additions: nonNegInt(o, 'additions'),
    deletions: nonNegInt(o, 'deletions'),
    changedFiles: nonNegInt(o, 'changedFiles'),
  }
}

function terminalTarget(o: Fields): McpTerminalTarget {
  const value = string(o, 'target', ID_CHARS)
  if (!isTerminalTarget(value)) throw invalidParams('target is not an agent or an app')
  return value
}

const CONFIG_VALUES = 64

/** Config values by option id, as `sessions.setConfigOption` takes them one at a time. */
function configValues(value: unknown): Record<string, string | boolean> {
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

function absolutePath(o: Fields, key: string, platform: Platform): string {
  const value = string(o, key, PATH_CHARS)
  if (value.includes('\0')) throw invalidParams(`${key} contains a NUL character`)
  if (!isAbsolutePath(value, platform)) throw invalidParams(`${key} must be an absolute path`)
  return value
}

function hostFsPath(o: Fields, key: string, platform: Platform): string {
  const value = string(o, key, PATH_CHARS)
  if (value.trim().length === 0) throw invalidParams(`${key} must be a non-empty path`)
  if (value.includes('\0')) throw invalidParams(`${key} contains a NUL character`)
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) return value
  if (!isAbsolutePath(value, platform))
    throw invalidParams(`${key} must be an absolute path or ~/...`)
  return value
}

function hostFsPaths(o: Fields, key: string, platform: Platform): string[] {
  const value = o[key]
  if (!Array.isArray(value) || value.length === 0 || value.length > FILE_OPERATION_PATHS) {
    throw invalidParams(`${key} must be a list of 1 to ${FILE_OPERATION_PATHS} paths`)
  }
  return value.map((_, index) => hostFsPath(value as unknown as Fields, String(index), platform))
}

function relativePath(o: Fields, key: string, platform: Platform): string {
  const value = string(o, key, PATH_CHARS)
  if (value.includes('\0')) throw invalidParams(`${key} contains a NUL character`)
  if (isAbsolutePath(value, platform) || value.startsWith('/') || value.startsWith('\\')) {
    throw invalidParams(`${key} must be a relative path`)
  }
  return value
}

// The rows a file operation takes at once, as many as a selection in the tree may hold.
const FILE_OPERATION_PATHS = 10_000

function relativePaths(o: Fields, key: string, platform: Platform): string[] {
  const value = o[key]
  if (!Array.isArray(value) || value.length === 0 || value.length > FILE_OPERATION_PATHS) {
    throw invalidParams(`${key} must be a list of 1 to ${FILE_OPERATION_PATHS} paths`)
  }
  return value.map((_, index) => relativePath(value as unknown as Fields, String(index), platform))
}

/** A folder of the project, relative to it; '' is the project's own. */
function relativeFolder(o: Fields, key: string, platform: Platform): string {
  return o[key] === '' ? '' : relativePath(o, key, platform)
}

/** 校验 Bot 专属工作域的相对路径：禁止 NUL、绝对路径以及任何 `..` 穿越段。 */
function botWorkspacePath(o: Fields, key: string, platform: Platform): string {
  const value = relativePath(o, key, platform)
  if (value.split(/[\\/]/).includes('..')) {
    throw invalidParams(`${key} must stay inside Bot workspace`)
  }
  return value
}

/** 可选的 Bot 专属工作域相对路径（省略或空字符串表示工作域根目录）。 */
function optionalBotWorkspacePath(o: Fields, key: string, platform: Platform): string | undefined {
  if (o[key] === undefined || o[key] === '') return undefined
  return botWorkspacePath(o, key, platform)
}

/** A commit id, full or abbreviated. */
function objectId(o: Fields, key: string): string {
  const value = string(o, key, 64)
  if (!/^[0-9a-f]{4,64}$/i.test(value)) throw invalidParams(`${key} must be a commit id`)
  return value
}

/** A path as git prints it: relative to the repository root, with forward slashes. */
function gitPath(o: Fields, key: string): string {
  const value = string(o, key, PATH_CHARS)
  if (value.includes('\0')) throw invalidParams(`${key} contains a NUL character`)
  if (value.startsWith('/') || /^[A-Za-z]:/.test(value) || value.split(/[\\/]/).includes('..')) {
    throw invalidParams(`${key} must be a path inside the repository`)
  }
  return value
}

// The pull requests and issues one window shows, at most as many as a request should carry.
const WATCHED_REFERENCES = 100

// An agent's pinned models, each a value its model option takes, in their order.
function modelValues(o: Fields, key: string): string[] {
  const value = o[key]
  if (!Array.isArray(value) || value.length > MAX_PINNED_MODELS) {
    throw invalidParams(`${key} must be an array of at most ${MAX_PINNED_MODELS} models`)
  }
  const models = value.map((model: unknown, index) => {
    const at = `${key}[${index}]`
    return string({ [at]: model }, at, TEXT_CHARS)
  })
  if (new Set(models).size !== models.length) throw invalidParams(`${key} names a model twice`)
  return models
}

// The files of one commit or discard, at most as many as a request should carry.
const GIT_PATHS = 1_000

function gitPaths(o: Fields, key: string): string[] {
  const value = o[key]
  if (!Array.isArray(value) || value.length === 0 || value.length > GIT_PATHS) {
    throw invalidParams(`${key} must be an array of 1 to ${GIT_PATHS} paths`)
  }
  const paths = value.map((path: unknown, index) => {
    const at = `${key}[${index}]`
    return gitPath({ [at]: path }, at)
  })
  if (new Set(paths).size !== paths.length) throw invalidParams(`${key} names a path twice`)
  return paths
}

function gitChangeEntries(o: Fields, key: string): ChangeSelection[] {
  const value = o[key]
  if (!Array.isArray(value) || value.length === 0 || value.length > GIT_PATHS) {
    throw invalidParams(`${key} must be an array of 1 to ${GIT_PATHS} entries`)
  }
  const seen = new Set<string>()
  return value.map((item: unknown, index) => {
    const at = `${key}[${index}]`
    if (!isRecord(item)) throw invalidParams(`${at} must be an object`)
    const path = gitPath({ [`${at}.path`]: item.path }, `${at}.path`)
    const status = item.status
    if (!isChangeStatus(status)) {
      throw invalidParams(`${at}.status must be a valid change status`)
    }
    const dedupeKey = changeEntryKey({ path, status })
    if (seen.has(dedupeKey)) {
      throw invalidParams(`${key} names ${path} (${status}) twice`)
    }
    seen.add(dedupeKey)
    return { path, status }
  })
}

// A remote or branch name that cannot read as an option or carry a refspec's punctuation.
function refName(o: Fields, key: string): string {
  const value = string(o, key, ID_CHARS)
  if (value === '' || value.startsWith('-') || /[\s~^:?*[\\\0]/.test(value)) {
    throw invalidParams(`${key} is not a branch or remote name`)
  }
  return value
}

function stashRef(o: Fields, key: string): string {
  const value = string(o, key, 32)
  if (!isValidStashRef(value)) {
    throw invalidParams(`${key} must be a valid stash ref such as stash@{0}`)
  }
  return value
}

function optionalStashOid(o: Fields, key: string): string | undefined {
  if (o[key] === undefined) return undefined
  const value = string(o, key, 64)
  if (!isValidStashOid(value)) {
    throw invalidParams(`${key} must be a full commit id`)
  }
  return value.toLowerCase()
}

function optionalTagNames(o: Fields, key: string): string[] | undefined {
  if (o[key] === undefined) return undefined
  if (!Array.isArray(o[key])) throw invalidParams(`${key} must be an array`)
  if (o[key].length > MAX_PUSH_TAGS)
    throw invalidParams(`${key} has more than ${MAX_PUSH_TAGS} items`)
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of o[key]) {
    if (typeof item !== 'string' || !isValidTagName(item)) {
      throw invalidParams(`${key} contains an invalid tag name`)
    }
    if (!seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

const MAX_SETUP_COMMAND = 8192
const MAX_TEMPLATE = 200

/** A ref to cut a worktree from: never an option, a pathspec or anything with control chars. */
function baseRef(o: Fields, key: string): string {
  const value = string(o, key, MAX_BASE_REF_LENGTH)
  if (baseRefProblem(value) !== null) {
    throw invalidParams(`${key} is not a branch or commit`)
  }
  return value
}

function repositoryPaths(
  o: Fields,
  key: string,
  platform: Platform,
  allowEmpty: boolean,
): string[] {
  const value = o[key]
  if (
    !Array.isArray(value) ||
    (!allowEmpty && value.length === 0) ||
    value.length > MAX_WORKTREE_REPOSITORIES
  ) {
    throw invalidParams(
      `${key} must be a list of ${allowEmpty ? 0 : 1} to ${MAX_WORKTREE_REPOSITORIES} repository paths`,
    )
  }
  const paths = value.map((item: unknown, index) => {
    const at = `${key}[${index}]`
    return absolutePath({ [at]: item }, at, platform)
  })
  return [...new Set(paths)]
}

/** `sessions.create`'s worktree request: a new worktree cut from `base`, or an existing one by `path`. */
function worktreeRequest(value: unknown, platform: Platform): SessionCreateWorktree {
  const o = fields(value)
  if (o.path !== undefined) {
    if (o.base !== undefined || o.branch !== undefined || o.repositories !== undefined) {
      throw invalidParams('worktree.path cannot be combined with base, branch, or repositories')
    }
    return { path: absolutePath(o, 'path', platform) }
  }
  const branch = o.branch === undefined ? undefined : checkWorktreeBranch(string(o, 'branch', 100))
  const repositories =
    o.repositories === undefined ? undefined : repositoryPaths(o, 'repositories', platform, false)
  return {
    base: baseRef(o, 'base'),
    ...(branch === undefined ? {} : { branch }),
    ...(repositories === undefined ? {} : { repositories }),
  }
}

/** Task workspace choice: `false` runs in the project folder; an object creates a new worktree. */
function taskWorktreeRequest(value: unknown, platform: Platform): TaskWorktreeChoice {
  if (value === false) return false
  const o = fields(value)
  const base = o.base === undefined ? undefined : baseRef(o, 'base')
  const branch = o.branch === undefined ? undefined : checkWorktreeBranch(string(o, 'branch', 100))
  const repositories =
    o.repositories === undefined ? undefined : repositoryPaths(o, 'repositories', platform, false)
  return {
    ...(base === undefined ? {} : { base }),
    ...(branch === undefined ? {} : { branch }),
    ...(repositories === undefined ? {} : { repositories }),
  }
}

const WORKFLOW_ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const WORKFLOW_HASH = /^[0-9a-f]{64}$/

function workflowId(o: Fields): string {
  const value = string(o, 'workflowId', WORKFLOW_ID_CHARS)
  if (!WORKFLOW_ID.test(value)) throw invalidParams('workflowId is not a workflow id')
  return value
}

function taskId(o: Fields): string {
  const value = string(o, 'taskId', 20)
  if (!TASK_ID.test(value)) throw invalidParams('taskId is not a task id')
  return value
}

function stepId(o: Fields): string {
  return string(o, 'stepId', 64)
}

function optionalNote(o: Fields, key: string, max: number): string | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw invalidParams(`${key} must be a string`)
  if (value.length > max) throw invalidParams(`${key} is longer than ${max} characters`)
  return value
}

function stepPickOf(value: unknown): StepPick | null {
  if (value === null) return null
  if (!isStepPick(value))
    throw invalidParams('pick must name an agent, a model or null and an effort or null')
  const host = typeof value.host === 'string' ? value.host.trim() || null : value.host
  const project = typeof value.project === 'string' ? value.project.trim() || null : value.project
  return {
    agentId: value.agentId,
    model: value.model,
    effort: value.effort,
    ...(value.fast !== undefined ? { fast: value.fast } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(project !== undefined ? { project } : {}),
    ...(value.permissionMode !== undefined ? { permissionMode: value.permissionMode } : {}),
  }
}

function stepPicks(value: unknown): Record<string, StepPick> {
  const o = fields(value)
  const entries = Object.entries(o)
  if (entries.length > MAX_WORKFLOW_STEPS)
    throw invalidParams(`pins holds more than ${MAX_WORKFLOW_STEPS}`)
  const out: Record<string, StepPick> = {}
  for (const [key, pick] of entries) {
    if (key.length > 64) throw invalidParams('A pin names a step id that is too long')
    const checked = stepPickOf(pick)
    if (checked) out[key] = checked
  }
  return out
}

function stepRoles(value: unknown): Record<string, string | null> {
  const entries = Object.entries(fields(value))
  if (entries.length > MAX_WORKFLOW_STEPS)
    throw invalidParams(`stepRoles holds more than ${MAX_WORKFLOW_STEPS}`)
  return Object.fromEntries(
    entries.map(([key, role]) => {
      if (key.length > 64) throw invalidParams('stepRoles names a step id that is too long')
      if (role !== null && (typeof role !== 'string' || !TOOL_NAME.test(role)))
        throw invalidParams('stepRoles must hold role references or null')
      return [key, role]
    }),
  )
}

function checkRoles(value: unknown): HostParams<'tasks.checkRoles'> {
  const o = fields(value)
  return {
    ...(o.workflowId === undefined
      ? { text: string(o, 'text', WORKFLOW_FILE_BYTES) }
      : { workflowId: workflowId(o) }),
    ...(o.pins === undefined ? {} : { pins: stepPicks(o.pins) }),
    ...(o.stepOverrides === undefined ? {} : { stepOverrides: stepPicks(o.stepOverrides) }),
    ...(o.stepRoles === undefined ? {} : { stepRoles: stepRoles(o.stepRoles) }),
  }
}

function optionalWorkflowPermissionMode(o: Fields): WorkflowPermissionMode | 'inherit' | undefined {
  const value = o.permissionMode
  if (value === undefined) return undefined
  if (value === 'inherit' || isWorkflowPermissionMode(value)) return value
  throw invalidParams('permissionMode must be inherit, ask, accept-edits, auto or full-access')
}

function autoModelPoolOf(value: unknown, fieldName: string): AutoModelCandidate[] | null {
  if (value === null) return null
  if (!Array.isArray(value)) {
    throw invalidParams(`${fieldName} must be an array of { agentId, model } or null`)
  }
  if (value.length > MAX_AUTO_MODEL_POOL) {
    throw invalidParams(`${fieldName} holds more than ${MAX_AUTO_MODEL_POOL} candidates`)
  }
  const raw: AutoModelCandidate[] = value.map((item) => {
    const entry = fields(item)
    const id = agentId(entry)
    const model = string(entry, 'model', AUTO_MODEL_ID_CHARS).trim()
    if (!model) throw invalidParams(`${fieldName} model must not be empty`)
    return { agentId: id, model }
  })
  return normalizeAutoModelPool(raw) ?? []
}

function optionalTaskStepModelPolicy(o: Fields): TaskStepModelPolicy | undefined {
  const value = o.stepModel
  if (value === undefined) return undefined
  const policy = fields(value)
  if (policy.mode === 'follow') {
    if (policy.pick === undefined || policy.pick === null) return { mode: 'follow' }
    const pick = stepPickOf(policy.pick)
    if (!pick) throw invalidParams('stepModel.pick must name an agent, model and effort')
    if (pick.model !== null && pick.model.trim() === '') {
      throw invalidParams('stepModel.pick.model must not be empty')
    }
    return {
      mode: 'follow',
      pick: {
        ...pick,
        model: pick.model !== null ? pick.model.trim() : null,
        effort: pick.effort !== null ? pick.effort.trim() || null : null,
      },
    }
  }
  if (policy.mode === 'auto') {
    const pool =
      policy.pool === undefined ? undefined : autoModelPoolOf(policy.pool, 'stepModel.pool')
    return pool === undefined ? { mode: 'auto' } : { mode: 'auto', pool }
  }
  if (policy.mode === 'locked') {
    const pick = stepPickOf(policy.pick)
    if (!pick) throw invalidParams('stepModel.pick must name an agent, model and effort')
    if (pick.model !== null && pick.model.trim() === '') {
      throw invalidParams('stepModel.pick.model must not be empty')
    }
    return {
      mode: 'locked',
      pick: {
        ...pick,
        model: pick.model !== null ? pick.model.trim() : null,
        effort: pick.effort !== null ? pick.effort.trim() || null : null,
      },
    }
  }
  throw invalidParams(
    'stepModel must be { mode: "follow", pick? }, { mode: "auto", pool? } or { mode: "locked", pick }',
  )
}

function optionalStepInputAttachments(o: Fields): StepInputAttachment[] | undefined {
  const value = o.attachments
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw invalidParams('attachments must be a list')
  if (value.length > MAX_STEP_INPUT_ATTACHMENTS) {
    throw invalidParams(`at most ${MAX_STEP_INPUT_ATTACHMENTS} attachments`)
  }
  return value.map((item) => {
    if (!isStepInputAttachment(item)) {
      throw invalidParams('each attachment must have kind ("image" or "file") and non-empty name')
    }
    return {
      kind: item.kind,
      name: item.name.trim(),
      ...(item.path !== undefined ? { path: item.path } : {}),
      ...(item.mimeType !== undefined ? { mimeType: item.mimeType } : {}),
      ...(item.dataUrl !== undefined ? { dataUrl: item.dataUrl } : {}),
      ...(item.attachmentId !== undefined ? { attachmentId: item.attachmentId } : {}),
    }
  })
}

function optionalCircuitCap(o: Fields, key: string, max: number): number | null | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw invalidParams(`${key} must be an integer between 1 and ${max}, or null`)
  }
  return value
}

function optionalPositiveCap(o: Fields, key: string, max: number): number | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw invalidParams(`${key} must be an integer between 1 and ${max}`)
  }
  return value
}

function taskStart(value: unknown, platform: Platform): HostParams<'tasks.start'> {
  const o = fields(value)
  if (o.pace !== undefined && !isPace(o.pace)) {
    throw invalidParams('pace must be quick, balanced or thorough')
  }
  const pace = o.pace
  const title = optionalString(o, 'title', TASK_TITLE_CHARS)
  const paceReason = optionalNote(o, 'paceReason', PICK_REASON_CHARS)
  const from = o.from === undefined ? undefined : { sessionId: sessionId(fields(o.from)) }
  const permissionMode = optionalWorkflowPermissionMode(o)
  const stepModel = optionalTaskStepModelPolicy(o)
  const language = optionalLanguageTag(o)
  const autoAgent = optionalFlag(o, 'autoAgent')
  const ignorePlanLimits = optionalFlag(o, 'ignorePlanLimits')
  const rolesChecked = optionalFlag(o, 'rolesChecked')
  const maxRounds = optionalCircuitCap(o, 'maxRounds', MAX_WORKFLOW_ROUNDS)
  const maxDurationMinutes = optionalCircuitCap(
    o,
    'maxDurationMinutes',
    MAX_WORKFLOW_DURATION_MINUTES,
  )
  return {
    projectPath: absolutePath(o, 'projectPath', platform),
    workflowId: workflowId(o),
    text: string(o, 'text', TASK_TEXT_CHARS),
    ...(title === undefined ? {} : { title }),
    ...(pace === undefined ? {} : { pace }),
    ...(paceReason === undefined ? {} : { paceReason }),
    agentId: agentId(o),
    ...(autoAgent === undefined ? {} : { autoAgent }),
    options: configValues(o.options ?? {}),
    ...(permissionMode === undefined ? {} : { permissionMode }),
    ...(stepModel === undefined ? {} : { stepModel }),
    ...(ignorePlanLimits === undefined ? {} : { ignorePlanLimits }),
    ...(maxRounds === undefined ? {} : { maxRounds }),
    ...(maxDurationMinutes === undefined ? {} : { maxDurationMinutes }),
    ...(o.pins === undefined ? {} : { pins: stepPicks(o.pins) }),
    ...(o.stepOverrides === undefined ? {} : { stepOverrides: stepPicks(o.stepOverrides) }),
    ...(o.stepRoles === undefined ? {} : { stepRoles: stepRoles(o.stepRoles) }),
    ...(rolesChecked === undefined ? {} : { rolesChecked }),
    ...(o.worktree === undefined ? {} : { worktree: taskWorktreeRequest(o.worktree, platform) }),
    ...(from ? { from } : {}),
    ...(language === undefined ? {} : { language }),
  }
}

const SUGGESTION_ID = /^wfs-[a-z2-7]{12}$/
const SUGGESTION_ANSWERS: ReadonlySet<unknown> = new Set([
  'start',
  'decline',
  'another',
  'reconsider',
  'save',
  'not_save',
  'revoke',
])

function suggestionId(o: Fields): string {
  const id = string(o, 'id', 16)
  if (!SUGGESTION_ID.test(id)) throw invalidParams('id must name a workflow card')
  return id
}

function answerSuggestion(
  value: unknown,
  platform: Platform,
): HostParams<'workflows.answerSuggestion'> {
  const o = fields(value)
  if (!SUGGESTION_ANSWERS.has(o.answer)) {
    throw invalidParams(
      'answer must be start, decline, another, reconsider, save, not_save or revoke',
    )
  }
  const reason = optionalNote(o, 'reason', PICK_REASON_CHARS)
  const permissionMode = optionalWorkflowPermissionMode(o)
  const stepModel = optionalTaskStepModelPolicy(o)
  const maxRounds = optionalCircuitCap(o, 'maxRounds', MAX_WORKFLOW_ROUNDS)
  const maxDurationMinutes = optionalCircuitCap(
    o,
    'maxDurationMinutes',
    MAX_WORKFLOW_DURATION_MINUTES,
  )
  const language = optionalLanguageTag(o)
  return {
    id: suggestionId(o),
    answer: o.answer as HostParams<'workflows.answerSuggestion'>['answer'],
    ...(reason === undefined ? {} : { reason }),
    ...(o.agentId === undefined ? {} : { agentId: agentId(o) }),
    ...(o.options === undefined ? {} : { options: configValues(o.options) }),
    ...(permissionMode === undefined ? {} : { permissionMode }),
    ...(stepModel === undefined ? {} : { stepModel }),
    ...(maxRounds === undefined ? {} : { maxRounds }),
    ...(maxDurationMinutes === undefined ? {} : { maxDurationMinutes }),
    ...(o.worktree === undefined ? {} : { worktree: taskWorktreeRequest(o.worktree, platform) }),
    ...(language === undefined ? {} : { language }),
  }
}

function workflowAddSource(value: unknown): HostParams<'workflows.add'> {
  const o = fields(value)
  if (o.kind === 'url') return { kind: 'url', url: string(o, 'url', URL_CHARS) }
  if (o.kind === 'file') {
    return {
      kind: 'file',
      name: string(o, 'name', 255),
      text: string(o, 'text', WORKFLOW_FILE_BYTES),
    }
  }
  throw invalidParams('kind must be url or file')
}

function workflowSave(value: unknown): HostParams<'workflows.save'> {
  const o = fields(value)
  const approve = optionalFlag(o, 'approve')
  return {
    ...(o.workflowId === undefined ? {} : { workflowId: workflowId(o) }),
    text: string(o, 'text', WORKFLOW_FILE_BYTES),
    ...(approve === undefined ? {} : { approve }),
  }
}

function workflowPlan(value: unknown, platform: Platform): HostParams<'workflows.plan'> {
  const o = fields(value)
  const rawPlanId = optionalString(o, 'planId', 128)
  const planId = rawPlanId?.trim()
  if (rawPlanId !== undefined && !planId) throw invalidParams('planId must not be empty')
  const prompt = string(o, 'prompt', TASK_TEXT_CHARS).trim()
  if (!prompt) throw invalidParams('prompt must not be empty')
  const currentYaml = optionalString(o, 'currentYaml', WORKFLOW_FILE_BYTES)
  const language = optionalLanguageTag(o)
  let history: HostParams<'workflows.plan'>['history']
  if (o.history !== undefined) {
    if (!Array.isArray(o.history)) throw invalidParams('history must be a list')
    if (o.history.length > 16) throw invalidParams('history has too many items')
    history = o.history.map((item) => {
      const h = fields(item)
      if (h.role !== 'user' && h.role !== 'assistant') {
        throw invalidParams('history role must be user or assistant')
      }
      return { role: h.role, text: string(h, 'text', TASK_NOTE_CHARS) }
    })
  }
  let prefs: HostParams<'workflows.plan'>['prefs']
  if (o.prefs !== undefined) {
    const p = fields(o.prefs)
    const addReview = optionalFlag(p, 'addReview')
    const allowParallel = optionalFlag(p, 'allowParallel')
    prefs = {
      ...(addReview === undefined ? {} : { addReview }),
      ...(allowParallel === undefined ? {} : { allowParallel }),
    }
  }
  return {
    ...(planId === undefined ? {} : { planId }),
    prompt,
    ...(currentYaml === undefined ? {} : { currentYaml }),
    ...(history === undefined ? {} : { history }),
    ...(prefs === undefined ? {} : { prefs }),
    ...(language === undefined ? {} : { language }),
    ...(o.projectPath === undefined
      ? {}
      : { projectPath: absolutePath(o, 'projectPath', platform) }),
    ...(o.agentId === undefined ? {} : { agentId: agentId(o) }),
  }
}

function workflowSettingsChange(value: unknown): HostParams<'workflows.setSettings'> {
  const o = fields(value)
  const suggest = optionalFlag(o, 'suggest')
  let autoPick: Partial<Record<AgentId, boolean | null>> | undefined
  if (o.autoPick !== undefined) {
    const entries = Object.entries(fields(o.autoPick))
    if (entries.length > 64) throw invalidParams('autoPick names too many agents')
    autoPick = {}
    for (const [id, allowed] of entries) {
      if (!isAgentId(id)) throw invalidParams(t('agent.unknown', { agent: id }))
      if (allowed !== null && typeof allowed !== 'boolean') {
        throw invalidParams('autoPick values must be true, false or null')
      }
      autoPick[id] = allowed
    }
  }
  const autoModelPool =
    o.autoModelPool === undefined ? undefined : autoModelPoolOf(o.autoModelPool, 'autoModelPool')
  return {
    ...(suggest === undefined ? {} : { suggest }),
    ...(autoPick ? { autoPick } : {}),
    ...(autoModelPool === undefined ? {} : { autoModelPool }),
  }
}

function count(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidParams(`${key} must be a whole number from 0`)
  }
  return value
}

/** The state the user was shown before removing a worktree. */
function inspection(value: unknown, platform: Platform): WorktreeInspection {
  const o = fields(value)
  const head = o.head === null ? null : objectId(o, 'head')
  let repositories: WorktreeRepositoryInspection[] | undefined
  if (o.repositories !== undefined) {
    if (!Array.isArray(o.repositories) || o.repositories.length > MAX_WORKTREE_REPOSITORIES) {
      throw invalidParams(
        `expected.repositories must be a list of at most ${MAX_WORKTREE_REPOSITORIES} items`,
      )
    }
    repositories = o.repositories.map((item: unknown): WorktreeRepositoryInspection => {
      const r = fields(item)
      return {
        repo: absolutePath(r, 'repo', platform),
        path: absolutePath(r, 'path', platform),
        exists: flag(r, 'exists'),
        branchExists: flag(r, 'branchExists'),
        head: r.head === null ? null : objectId(r, 'head'),
        uncommitted: count(r, 'uncommitted'),
        unpushed: count(r, 'unpushed'),
        merged: flag(r, 'merged'),
      }
    })
  }
  return {
    exists: flag(o, 'exists'),
    branchExists: flag(o, 'branchExists'),
    head,
    uncommitted: count(o, 'uncommitted'),
    unpushed: count(o, 'unpushed'),
    merged: flag(o, 'merged'),
    ...(repositories === undefined ? {} : { repositories }),
  }
}

/** A project's worktree settings, each checked as the host will use it. */
function worktreeSettings(value: unknown, platform: Platform): ProjectWorktreeSettings {
  const o = fields(value)
  const template = o.branchTemplate
  if (typeof template !== 'string' || template.length > MAX_TEMPLATE) {
    throw invalidParams(t('validate.branchTemplate', { max: MAX_TEMPLATE }), { field: 'branch' })
  }
  // A template must give a usable name with and without an issue.
  for (const issue of ['', '1']) {
    checkWorktreeBranch(branchFromTemplate(template, { slug: 'slug', type: 'feat', issue }))
  }
  if (!Array.isArray(o.copy) || o.copy.length > MAX_WORKTREE_COPY_PATHS) {
    throw invalidParams(t('validate.copyCount', { max: MAX_WORKTREE_COPY_PATHS }), {
      field: 'copy',
    })
  }
  const copy = o.copy.map((entry) => {
    if (typeof entry !== 'string' || entry.length === 0 || entry.length > 1024) {
      throw invalidParams(t('validate.copyPaths'), { field: 'copy' })
    }
    const checked = checkIncludeEntry(entry, platform)
    if ('reason' in checked) {
      throw invalidParams(
        t('validate.copyEntry', { entry, reason: t(`worktree.includeProblem.${checked.problem}`) }),
        { field: 'copy' },
      )
    }
    return checked.path
  })
  const setup = o.setup
  if (
    setup !== null &&
    (typeof setup !== 'string' ||
      setup.trim() === '' ||
      setup.length > MAX_SETUP_COMMAND ||
      setup.includes('\0'))
  ) {
    throw invalidParams(t('validate.setupCommand', { max: MAX_SETUP_COMMAND }), { field: 'setup' })
  }
  let repositories: ProjectWorktreeSettings['repositories']
  if (o.repositories !== undefined) {
    if (o.repositories === 'all') {
      repositories = 'all'
    } else {
      repositories = repositoryPaths(o, 'repositories', platform, true)
    }
  }
  let defaultWorkspace: ProjectWorktreeSettings['defaultWorkspace']
  if (o.defaultWorkspace !== undefined) {
    if (!isProjectNewSessionWorkspace(o.defaultWorkspace)) {
      throw invalidParams(t('validate.defaultWorkspace'), { field: 'defaultWorkspace' })
    }
    defaultWorkspace = o.defaultWorkspace
  }
  const botsOnCurrentBranch = optionalFlag(o, 'botsOnCurrentBranch')
  return {
    branchTemplate: template,
    copy: [...new Set(copy)],
    setup,
    waitForSetup: flag(o, 'waitForSetup'),
    ...(repositories === undefined ? {} : { repositories }),
    ...(defaultWorkspace === undefined ? {} : { defaultWorkspace }),
    ...(botsOnCurrentBranch === undefined ? {} : { botsOnCurrentBranch }),
  }
}

/** The worktree settings a client changes, checked as `worktreeSettings` does; at least one. */
function worktreeSettingsChanges(
  value: unknown,
  platform: Platform,
): Partial<ProjectWorktreeSettings> {
  const o = fields(value)
  const checked = worktreeSettings({ ...DEFAULT_WORKTREE_SETTINGS, ...o }, platform)
  const changes = Object.fromEntries(
    Object.entries(checked).filter(([key]) => o[key] !== undefined),
  ) as Partial<ProjectWorktreeSettings>
  if (Object.keys(changes).length === 0) throw invalidParams('changes must name a setting')
  return changes
}

function position(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidParams(`${key} must be a position, a whole number from 0`)
  }
  return value
}

function time(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidParams(`${key} must be a time in ms, a whole number from 0`)
  }
  return value
}

// Fifty years of days, past any history an agent keeps.
const USAGE_DAYS = 18_263

function dayStarts(o: Fields): number[] {
  const value = o.dayStarts
  if (!Array.isArray(value) || value.length > USAGE_DAYS + 1) {
    throw invalidParams(`dayStarts must be an array of at most ${USAGE_DAYS + 1} times`)
  }
  const days = value.map((day: unknown, index) => {
    if (typeof day !== 'number' || !Number.isSafeInteger(day) || day < 0) {
      throw invalidParams(`dayStarts[${index}] must be a time in ms`)
    }
    return day
  })
  if (days.some((day, index) => index > 0 && day <= days[index - 1]!)) {
    throw invalidParams('dayStarts must ascend')
  }
  return days
}

function range(o: Fields): { from: number; to: number } {
  const from = time(o, 'from')
  const to = time(o, 'to')
  if (to < from) throw invalidParams('to must not be before from')
  return { from, to }
}

// Two changes of the clocks a year over fifty years, with room to spare.
const CLOCK_ZONES = 256
// UTC offsets run from -12:00 to +14:00, in quarter hours.
const QUARTER_MS = 900_000
const OFFSET_MIN = -720
const OFFSET_MAX = 840

function clock(value: unknown): ClockRequest {
  const o = fields(value)
  const { from, to } = range(o)
  if (!Array.isArray(o.zones) || o.zones.length === 0 || o.zones.length > CLOCK_ZONES) {
    throw invalidParams(`clock.zones must be a list of 1 to ${CLOCK_ZONES} zones`)
  }
  const zones = o.zones.map((zone: unknown, index): ClockZone => {
    const z = fields(zone)
    const start = time(z, 'from')
    if (start % QUARTER_MS !== 0) {
      throw invalidParams(`clock.zones[${index}].from must begin a quarter hour`)
    }
    const offset = z.offset
    if (
      typeof offset !== 'number' ||
      !Number.isInteger(offset) ||
      offset % 15 !== 0 ||
      offset < OFFSET_MIN ||
      offset > OFFSET_MAX
    ) {
      throw invalidParams(
        `clock.zones[${index}].offset must be quarter hours from ${OFFSET_MIN} to ${OFFSET_MAX} minutes`,
      )
    }
    return { from: start, offset }
  })
  if (zones.some((zone, index) => index > 0 && zone.from <= zones[index - 1]!.from)) {
    throw invalidParams('clock.zones must ascend')
  }
  if (zones[0]!.from > from) throw invalidParams('clock.zones must start at or before clock.from')
  return { from, to, zones }
}

function routineId(o: Fields, key = 'routineId'): string {
  const value = string(o, key, ID_CHARS)
  if (!ROUTINE_ID.test(value)) throw invalidParams(`${key} is not a routine id`)
  return value
}

/** A routine's option values, by id. */
function routineOptions(value: unknown): RoutineOption[] {
  if (!Array.isArray(value) || value.length > ROUTINE_OPTION_LIMIT) {
    throw invalidParams(`options must be a list of at most ${ROUTINE_OPTION_LIMIT}`)
  }
  return value.map((item: unknown, index) => {
    if (!isRecord(item)) throw invalidParams(`options[${index}] must be an object`)
    const option = fields(item)
    const id = string(option, 'id', ROUTINE_OPTION_CHARS)
    const v = option.value
    if (!(typeof v === 'boolean' || (typeof v === 'string' && v.length <= ROUTINE_OPTION_CHARS))) {
      throw invalidParams(
        `options[${index}].value must be a boolean or at most ${ROUTINE_OPTION_CHARS} characters`,
      )
    }
    return { id, value: v }
  })
}

function routineTrigger(value: unknown): {
  kind: 'schedule'
  schedule: import('@shared/routines').Schedule
} {
  if (!isRecord(value) || value.kind !== 'schedule' || !isSchedule(value.schedule)) {
    throw invalidParams('trigger must be a schedule')
  }
  const s = value.schedule
  let schedule: import('@shared/routines').Schedule
  switch (s.kind) {
    case 'once':
      schedule = { kind: 'once', at: s.at, ...(s.timeZone ? { timeZone: s.timeZone } : {}) }
      break
    case 'every':
      schedule = { kind: 'every', minutes: s.minutes, from: s.from }
      break
    case 'weekly':
      schedule = {
        kind: 'weekly',
        days: [...s.days],
        time: s.time,
        ...(s.timeZone ? { timeZone: s.timeZone } : {}),
      }
      break
    case 'cron':
      schedule = {
        kind: 'cron',
        expression: s.expression,
        ...(s.timeZone ? { timeZone: s.timeZone } : {}),
      }
      break
  }
  return { kind: 'schedule', schedule }
}

function routineScope(value: unknown): import('@shared/routines').PermissionScope {
  if (!isPermissionScope(value)) throw invalidParams('scope must be a permission scope')
  return value
}

function routineTimeLimit(value: unknown): import('@shared/routines').TimeLimitMinutes {
  if (!isTimeLimit(value)) throw invalidParams('timeLimitMinutes is not a time limit')
  return value
}

function routineKeptRunSessions(value: unknown): import('@shared/routines').KeptRunSessions {
  if (!isKeptRunSessions(value)) throw invalidParams('keptRunSessions is not one of the choices')
  return value
}

function routineProjectPath(o: Fields, platform: Platform): string | null {
  return o.projectPath === null ? null : absolutePath(o, 'projectPath', platform)
}

/** 校验定时任务的额外可读文件夹列表（必须为合法的本机绝对路径数组，且不超过上限）。 */
function routineReadRoots(value: unknown, platform: Platform): string[] {
  if (!Array.isArray(value)) throw invalidParams('readRoots must be a list of folder paths')
  if (value.length > ROUTINE_READ_ROOTS_LIMIT) {
    throw invalidParams(`readRoots may have at most ${ROUTINE_READ_ROOTS_LIMIT} folders`)
  }
  return value.map((item, index) => {
    if (typeof item !== 'string' || item.length === 0 || item.length > ROUTINE_PATH_CHARS) {
      throw invalidParams(`readRoots[${index}] must be a non-empty folder path`)
    }
    if (item.includes('\0')) throw invalidParams(`readRoots[${index}] contains a NUL character`)
    if (!isAbsolutePath(item, platform)) {
      throw invalidParams(`readRoots[${index}] must be an absolute path`)
    }
    return item
  })
}

function routineReportPolicy(value: unknown): RoutineReportPolicy {
  if (!isRoutineReportPolicy(value)) {
    throw invalidParams(`reportPolicy must be ${ROUTINE_REPORT_POLICIES.join(', ')}`)
  }
  return value
}

function routineDraft(value: unknown, platform: Platform): RoutineDraft {
  const o = fields(value)
  const name = o.name === undefined ? '' : o.name
  if (typeof name !== 'string' || name.length > ROUTINE_NAME_CHARS) {
    throw invalidParams(t('validate.routineName', { max: ROUTINE_NAME_CHARS }))
  }
  if (typeof o.prompt !== 'string' || o.prompt.trim() === '' || o.prompt.length > PROMPT_CHARS) {
    throw invalidParams(t('validate.routinePrompt', { max: PROMPT_CHARS }))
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
  const allowSubsessions = optionalFlag(o, 'allowSubsessions')
  const reportPolicy =
    o.reportPolicy === undefined ? undefined : routineReportPolicy(o.reportPolicy)
  const inheritBotAgent = optionalFlag(o, 'inheritBotAgent')
  const readRoots = o.readRoots === undefined ? undefined : routineReadRoots(o.readRoots, platform)
  return {
    name,
    prompt: o.prompt,
    agentId: agentId(o),
    projectPath: routineProjectPath(o, platform),
    ...(readRoots === undefined ? {} : { readRoots }),
    ...(o.botId === undefined
      ? {}
      : {
          botId: o.botId === null || o.botId === '' ? null : string(o, 'botId', ID_CHARS),
        }),
    ...(inheritBotAgent === undefined ? {} : { inheritBotAgent }),
    options: routineOptions(o.options),
    trigger: routineTrigger(o.trigger),
    scope: routineScope(o.scope),
    ...(permissionMode === undefined ? {} : { permissionMode }),
    ...(allowSubsessions === undefined ? {} : { allowSubsessions }),
    ...(reportPolicy === undefined ? {} : { reportPolicy }),
    timeLimitMinutes: routineTimeLimit(o.timeLimitMinutes),
    // Clients older than the setting send none.
    keptRunSessions:
      o.keptRunSessions === undefined
        ? DEFAULT_KEPT_RUN_SESSIONS
        : routineKeptRunSessions(o.keptRunSessions),
  }
}

/** The fields of a draft an update may change, each only when named. */
function routineChanges(value: unknown, platform: Platform): RoutineChanges {
  const o = fields(value)
  const known = new Set([
    'name',
    'prompt',
    'agentId',
    'projectPath',
    'readRoots',
    'botId',
    'inheritBotAgent',
    'options',
    'trigger',
    'scope',
    'permissionMode',
    'allowSubsessions',
    'reportPolicy',
    'timeLimitMinutes',
    'keptRunSessions',
    'enabled',
  ])
  for (const key of Object.keys(o)) {
    if (!known.has(key)) throw invalidParams(`Unknown change "${key}"`)
  }
  const changes: RoutineChanges = {}
  if (o.name !== undefined) {
    if (typeof o.name !== 'string' || o.name.length > ROUTINE_NAME_CHARS) {
      throw invalidParams(t('validate.routineName', { max: ROUTINE_NAME_CHARS }))
    }
    changes.name = o.name
  }
  if (o.prompt !== undefined) {
    if (typeof o.prompt !== 'string' || o.prompt.trim() === '' || o.prompt.length > PROMPT_CHARS) {
      throw invalidParams(t('validate.routinePrompt', { max: PROMPT_CHARS }))
    }
    changes.prompt = o.prompt
  }
  if (o.agentId !== undefined) changes.agentId = agentId(o)
  if (o.projectPath !== undefined) changes.projectPath = routineProjectPath(o, platform)
  if (o.readRoots !== undefined) changes.readRoots = routineReadRoots(o.readRoots, platform)
  if (o.botId !== undefined) {
    changes.botId = o.botId === null || o.botId === '' ? null : string(o, 'botId', ID_CHARS)
  }
  if (o.inheritBotAgent !== undefined) {
    changes.inheritBotAgent = flag(o, 'inheritBotAgent')
  }
  if (o.options !== undefined) changes.options = routineOptions(o.options)
  if (o.trigger !== undefined) changes.trigger = routineTrigger(o.trigger)
  if (o.scope !== undefined) changes.scope = routineScope(o.scope)
  if (o.permissionMode !== undefined) {
    if (o.permissionMode === null) {
      changes.permissionMode = null
    } else if (isWorkflowPermissionMode(o.permissionMode)) {
      changes.permissionMode = o.permissionMode
    } else {
      throw invalidParams('permissionMode must be ask, accept-edits, auto, full-access or null')
    }
  }
  if (o.allowSubsessions !== undefined) {
    changes.allowSubsessions = flag(o, 'allowSubsessions')
  }
  if (o.reportPolicy !== undefined) {
    changes.reportPolicy = routineReportPolicy(o.reportPolicy)
  }
  if (o.timeLimitMinutes !== undefined)
    changes.timeLimitMinutes = routineTimeLimit(o.timeLimitMinutes)
  if (o.keptRunSessions !== undefined)
    changes.keptRunSessions = routineKeptRunSessions(o.keptRunSessions)
  if (o.enabled !== undefined) changes.enabled = flag(o, 'enabled')
  return changes
}

/** Validates an optional string field with a maximum length. */
function boundedText(o: Fields, key: string, max: number): string {
  const value = o[key]
  if (typeof value !== 'string' || value.length > max) {
    throw invalidParams(`${key} must be a string of at most ${max} characters`)
  }
  return value
}

function webhookId(o: Fields): string {
  const value = string(o, 'webhookId', 64)
  if (!BOT_WEBHOOK_ID_RE.test(value)) throw invalidParams('webhookId must name a webhook entry')
  return value
}

/** Highest grant level an external entry (webhook or channel) may reach. */
function externalMaxLevel(value: unknown): BotGrantLevel {
  if (!isBotGrantLevel(value)) {
    throw invalidParams('maxLevel must be read, write, commands or full')
  }
  return value
}

/** A webhook entry's fields; `partial` lets each be left out, as a change does. */
function botWebhookInput(raw: unknown, partial: boolean): Partial<BotWebhookInput> {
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
function botGrants(value: unknown): BotGrant[] {
  if (!Array.isArray(value) || value.length > BOT_MAX_GRANTS || !value.every(isBotGrant)) {
    throw invalidParams(`grants must be a list of at most ${BOT_MAX_GRANTS} valid grants`)
  }
  return value
}

function botChatStart(value: unknown): BotChatStart {
  const o = fields(value)
  for (const key of Object.keys(o)) {
    if (key !== 'agentId' && key !== 'model' && key !== 'effort' && key !== 'mode') {
      throw invalidParams(`Unknown chat start option "${key}"`)
    }
  }
  return {
    ...(o.agentId === undefined ? {} : { agentId: agentId(o) }),
    ...(o.model === undefined ? {} : { model: o.model === null ? null : string(o, 'model', 200) }),
    ...(o.effort === undefined
      ? {}
      : { effort: o.effort === null ? null : string(o, 'effort', 200) }),
    ...(o.mode === undefined ? {} : { mode: o.mode === null ? null : string(o, 'mode', 200) }),
  }
}

function grantLevel(value: unknown): BotGrantLevel {
  if (!isBotGrantLevel(value)) throw invalidParams('level must be read, write, commands or full')
  return value
}

/** Validates input parameters for creating a Bot. */
function botDraft(value: unknown): BotDraft {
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
  }
}

/** Validates partial update parameters for editing a Bot. */
function botChanges(value: unknown): BotChanges {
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
  if (o.syncMode !== undefined) {
    if (!isBotSyncMode(o.syncMode)) {
      throw invalidParams('syncMode must be single_host or replica')
    }
    changes.syncMode = o.syncMode
  }
  return changes
}

function stepAllowedPaths(value: unknown, max: number): string[] {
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

function sessionId(o: Fields): string {
  return string(o, 'sessionId', ID_CHARS)
}

function permissionResponseParams(params: unknown): HostParams<'permissions.respond'> {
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

function optionalFlag(o: Fields, key: string): boolean | undefined {
  const value = o[key]
  if (value !== undefined && typeof value !== 'boolean')
    throw invalidParams(`${key} must be a boolean`)
  return value
}

/** A moved Bot's shape; the Bot manager reads its definition and requests as it reads its own. */
function botMoveBundle(params: unknown): BotMoveBundle {
  const o = fields(params)
  const files = (key: string): BotMoveFile[] => {
    const list = o[key]
    if (!Array.isArray(list) || list.length > 100_000) throw invalidParams(`${key} must be a list`)
    return list.map((item) => {
      const f = fields(item)
      return { path: string(f, 'path', 1024), data: string(f, 'data', 32 * 1024 * 1024) }
    })
  }
  const bot = o.bot
  if (typeof bot !== 'object' || bot === null || Array.isArray(bot)) {
    throw invalidParams('bot must be an object')
  }
  if (!Array.isArray(o.requests) || o.requests.length > 10_000) {
    throw invalidParams('requests must be a list')
  }
  let avatar: BotMoveBundle['avatar'] = null
  if (o.avatar !== null && o.avatar !== undefined) {
    const a = fields(o.avatar)
    avatar = { fileName: string(a, 'fileName', 64), data: string(a, 'data', 200_000) }
  }
  return {
    toHostId: string(o, 'toHostId', ID_CHARS),
    bot: bot as BotMoveBundle['bot'],
    roleMarkdown: typeof o.roleMarkdown === 'string' ? o.roleMarkdown : '',
    avatar,
    memory: files('memory'),
    workspace: files('workspace'),
    requests: o.requests as BotMoveBundle['requests'],
  }
}

function flag(o: Fields, key: string): boolean {
  const value = optionalFlag(o, key)
  if (value === undefined) throw invalidParams(`${key} must be a boolean`)
  return value
}

/** A browser call's or a site question's id, which the side that made it gave. */
function callId(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalidParams(`${key} must be a whole number from 1`)
  }
  return value
}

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

function artifactId(o: Fields): string {
  const value = string(o, 'id', ID_CHARS)
  if (!ARTIFACT_ID.test(value)) throw invalidParams('id is not an artifact id')
  return value
}

function version(o: Fields, key: string): number {
  const value = o[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw invalidParams(`${key} must be a version, a whole number from 1`)
  }
  return value
}

const ELEMENT_TAG = /^[a-z][a-z0-9-]{0,31}$/
const PAGE_NAME_CHARS = 200
const MAX_OFFSET = 64 * 1024 * 1024
const SENT_THREADS = 1_000

function htmlPath(o: Fields, key: string): string {
  const value = o[key]
  if (typeof value !== 'string' || artifactPathProblem(value) !== null || !isHtmlPath(value)) {
    throw invalidParams(`${key} must be the path of one of the artifact's HTML files`)
  }
  return value
}

function offset(o: Fields, key: string): number {
  const value = o[key]
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > MAX_OFFSET) {
    throw invalidParams(`${key} must be an offset in the file`)
  }
  return value as number
}

function threadId(o: Fields): string {
  const value = string(o, 'threadId', ID_CHARS)
  if (!THREAD_ID.test(value)) throw invalidParams('threadId is not a thread id')
  return value
}

function commentIndex(o: Fields): number {
  const value = o.commentN
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw invalidParams('commentN must be a non-negative integer')
  }
  return value
}

function sentCommentsList(value: unknown, threadIds: readonly string[]): SentThreadScope[] {
  if (!Array.isArray(value) || value.length > SENT_THREADS) {
    throw invalidParams(`sentComments must list at most ${SENT_THREADS} threads`)
  }
  const allowed = new Set(threadIds)
  const seen = new Set<string>()
  const scopes: SentThreadScope[] = []
  for (const item of value) {
    const entry = fields(item)
    const id = threadId(entry)
    if (!allowed.has(id)) {
      throw invalidParams('sentComments threadId must appear in threadIds')
    }
    if (seen.has(id)) {
      throw invalidParams('sentComments must not repeat a threadId')
    }
    seen.add(id)
    const rawComments = entry.comments
    if (!Array.isArray(rawComments) || rawComments.length > COMMENTS_PER_THREAD) {
      throw invalidParams(`sentComments.comments must list at most ${COMMENTS_PER_THREAD} items`)
    }
    const comments: SentCommentRef[] = []
    for (const rawRef of rawComments) {
      const ref = fields(rawRef)
      const n = ref.n
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
        throw invalidParams('sentComments comment n must be a non-negative integer')
      }
      if (ref.createdAt !== undefined) {
        if (
          typeof ref.createdAt !== 'number' ||
          !Number.isSafeInteger(ref.createdAt) ||
          ref.createdAt < 0
        ) {
          throw invalidParams('sentComments comment createdAt must be a non-negative integer')
        }
        comments.push({ n, createdAt: ref.createdAt })
      } else {
        comments.push({ n })
      }
    }
    scopes.push({ threadId: id, comments })
  }
  return scopes
}

function commentBody(o: Fields): string {
  const value = o.body
  if (typeof value !== 'string' || value.trim() === '' || longer(value, COMMENT_CHARS)) {
    throw invalidParams(t('validate.commentBody', { max: COMMENT_CHARS }))
  }
  return value
}

/** An anchor's file: one of the artifact's HTML files, or a document's Markdown. */
function anchorPath(o: Fields): string {
  return o.path === DOCUMENT_ENTRY ? DOCUMENT_ENTRY : htmlPath(o, 'path')
}

/** A new thread's anchor: what the page reported, checked and capped; never already missing. */
function commentAnchor(value: unknown): CommentAnchor {
  const o = fields(value)
  let page: CommentAnchor['page'] = null
  if (o.page !== null) {
    const p = fields(o.page)
    const number = p.number
    if (!Number.isSafeInteger(number) || (number as number) < 1 || (number as number) > 9_999) {
      throw invalidParams('anchor.page.number must be a page number')
    }
    if (p.name !== null && (typeof p.name !== 'string' || longer(p.name, PAGE_NAME_CHARS))) {
      throw invalidParams(`anchor.page.name must be text of at most ${PAGE_NAME_CHARS} characters`)
    }
    page = { number: number as number, name: p.name as string | null }
  }
  const tag = o.tag
  if (tag !== null && (typeof tag !== 'string' || !ELEMENT_TAG.test(tag))) {
    throw invalidParams('anchor.tag must be an element name')
  }
  if (typeof o.text !== 'string' || longer(o.text, SNIPPET_CHARS)) {
    throw invalidParams(`anchor.text must be text of at most ${SNIPPET_CHARS} characters`)
  }
  return {
    version: version(o, 'version'),
    path: anchorPath(o),
    page,
    offset: o.offset === null ? null : offset(o, 'offset'),
    tag: tag as string | null,
    text: o.text,
    missing: false,
  }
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
        ref: { kind: 'plugin', pluginId, source, item, word, name },
        bytes: item.length + word.length + name.length,
      }
    }
    case 'attachment': {
      // Only the id counts: the host takes everything else from its own record.
      const id = string(fields(o.attachment), 'id', ID_CHARS)
      return { ref: { kind: 'attachment', attachment: attachmentStub(id) }, bytes: 0 }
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

const HASH = /^[0-9a-f]{64}$/
const THUMB = /^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/

/** Validates optional image attachments on `sessions.sideAsk`. */
function sideImages(value: unknown): { images?: SideChatImageInput[]; bytes: number } {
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
function thumbnail(o: Fields): string | null {
  if (o.thumb === null) return null
  const thumb = string(o, 'thumb', THUMB_CHARS)
  if (!THUMB.test(thumb)) throw invalidParams('thumb must be an image data URL')
  return thumb
}

/** Bytes a renderer hands over, not empty and not too large. */
/** Bytes up to `max`; empty only when `empty`, as an uploaded file may be. */
function memoryDecision(o: Fields): 'remember' | 'skip' {
  if (o.decision !== 'remember' && o.decision !== 'skip') {
    throw invalidParams('decision must be remember or skip')
  }
  return o.decision
}

function bytes(o: Fields, key: string, max: number, empty = false): ArrayBuffer {
  const value = o[key]
  if (!(value instanceof ArrayBuffer)) throw invalidParams(`${key} must be an ArrayBuffer`)
  if (value.byteLength === 0 && !empty) throw invalidParams(`${key} must not be empty`)
  if (value.byteLength > max) throw invalidParams(`${key} is larger than ${max} bytes`)
  return value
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

type Validators = { [M in HostMethod]: (params: unknown) => HostParams<M> }

/** Params that hold at most a `refresh` flag, which skips a cache. */
function marketRead(params: unknown): { refresh?: boolean; cached?: boolean } {
  const o = params === undefined || params === null ? {} : fields(params)
  const refresh = optionalFlag(o, 'refresh')
  const cached = optionalFlag(o, 'cached')
  return {
    ...(refresh === undefined ? {} : { refresh }),
    ...(cached === undefined ? {} : { cached }),
  }
}

// What a report to the Kettu Marketplace says at most, as the service takes it.
const REPORT_CHARS = 2_000

/** A server Kettu keeps: a registry name, `manual:` and a UUID, or `kettu:` and a listing id. */
function mcpChoices(params: unknown): { choices: McpImportChoice[] } {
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
function libraryServerId(o: Fields): string {
  return string(o, 'serverId', ID_CHARS)
}

/** Which of a server's calls to read: metadata only, so nothing here reaches a server. */
function mcpCallQuery(params: unknown): import('@shared/mcp-insight').McpCallQuery {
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

function marketServerId(o: Fields): string {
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
function serverUrl(o: Fields): string {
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
function probeHeaders(raw: unknown): { name: string; value: string }[] {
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
function listingId(o: Fields): string {
  const id = string(o, 'id', ID_CHARS)
  if (!LISTING_ID.test(id)) throw invalidParams('id is not a listing of the Kettu Marketplace')
  return id
}

function sourceDraft(params: unknown): { id: string; draft: string } {
  const o = fields(params)
  const draft = string(o, 'draft', 64)
  if (!/^[A-Za-z0-9_-]+$/.test(draft)) throw invalidParams('draft is not a draft id')
  return { id: listingId(o), draft }
}

/** Where a skill to add comes from: the catalog, a github.com URL or a folder on the host. */
function skillSource(value: unknown, platform: Platform): SkillSource {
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

/** Where a plugin comes from: a folder on the host, a github.com URL or a listing. */
function pluginSource(value: unknown, platform: Platform): PluginSource {
  const o = fields(value)
  if (o.kind === 'local') return { kind: 'local', path: absolutePath(o, 'path', platform) }
  if (o.kind === 'github') {
    const url = string(o, 'url', URL_CHARS).trim()
    if (!url.startsWith('https://github.com/') || /\s/.test(url)) {
      throw invalidParams('url must be a https://github.com/ address')
    }
    return { kind: 'github', url }
  }
  if (o.kind === 'kettu') return { kind: 'kettu', id: listingId(o) }
  throw invalidParams('source.kind must be local, github or kettu')
}

function installedPlugin(params: unknown): { pluginId: string } {
  const id = string(fields(params), 'pluginId', ID_CHARS)
  if (!PLUGIN_ID.test(id)) throw invalidParams('pluginId is not a plugin')
  return { pluginId: id }
}

/** The plugin and view a request names, and the parameters the view is opened with. */
function pluginView(params: unknown): { pluginId: string; viewId: string } {
  const o = fields(params)
  const { pluginId } = installedPlugin(params)
  const viewId = string(o, 'viewId', 64)
  if (!PLUGIN_VIEW_ID.test(viewId)) throw invalidParams('viewId is not a view')
  return { pluginId, viewId }
}

function pluginActionRun(params: unknown): HostParams<'plugins.actionRun'> {
  const o = fields(params)
  const { pluginId } = installedPlugin(params)
  const actionId = string(o, 'actionId', 64)
  if (!PLUGIN_ACTION_ID.test(actionId)) throw invalidParams('actionId is not an id')
  return { pluginId, actionId }
}

function viewParams(params: unknown): PluginViewParams {
  try {
    return parseViewParams(fields(params).params, 'params')
  } catch (error) {
    if (error instanceof ViewDataError) throw invalidParams(error.message)
    throw error
  }
}

function refId(o: Fields, key: string): string {
  const value = string(o, key, 64)
  if (!PLUGIN_REF_ID.test(value)) throw invalidParams(`${key} is not an id`)
  return value
}

function pluginViewAction(params: unknown): HostParams<'plugins.viewAction'> {
  const o = fields(params)
  const action = string(o, 'action', 64)
  if (!PLUGIN_ACTION_ID.test(action)) throw invalidParams('action is not an id')
  const row = optionalString(o, 'row', PLUGIN_VIEW_LIMITS.rowId)
  let values: PluginFormValues | undefined
  if (o.values !== undefined) {
    try {
      values = parseFormValues(o.values, 'values')
    } catch (error) {
      if (error instanceof ViewDataError) throw invalidParams(error.message)
      throw error
    }
  }
  return {
    ...pluginView(params),
    params: viewParams(params),
    action,
    ...(row === undefined ? {} : { row }),
    ...(values === undefined ? {} : { values }),
  }
}

function pluginSettingKey(o: Fields): string {
  const key = string(o, 'key', 64)
  if (!PLUGIN_SETTING_KEY.test(key)) throw invalidParams('key is not a setting key')
  return key
}

function pluginChannelKinds(params: unknown): HostParams<'plugins.setChannelKinds'> {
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
function pluginToolAgents(params: unknown): HostParams<'plugins.setToolAgents'> {
  const { agents } = fields(params)
  if (agents === 'all') return { ...installedPlugin(params), agents }
  if (!Array.isArray(agents) || agents.length > 64 || !agents.every(isAgentId)) {
    throw invalidParams('agents must be "all" or a list of agents')
  }
  return { ...installedPlugin(params), agents: [...new Set(agents)] }
}

function pluginToken(params: unknown): { token: string } {
  const token = string(fields(params), 'token', ID_CHARS)
  if (!PLUGIN_TOKEN.test(token)) throw invalidParams('token must name an inspected plugin')
  return { token }
}

function listingVersion(o: Fields): string {
  const version = string(o, 'version', 64)
  if (!VERSION.test(version)) throw invalidParams('version is not a version such as 1.2.0')
  return version
}

/** One language's text a publisher writes to their listing: only the parts given, each checked. */
function listingTextWrite(value: unknown): ListingTextWrite {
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

function publisherHandle(o: Fields, key: string): string | undefined {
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

/**
 * The text a first publish lists the item with: a name, a one line that fits, an about, its
 * category and its text in other languages.
 */
function publishListingText(value: unknown): PublishListingText {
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
  }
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

function listingChange(value: unknown): ListingChange {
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

// What one import names: each agent's memory of each project, and the entries ticked for global.
const MEMORY_IMPORT_SOURCES = 1_000
const MEMORY_IMPORT_KEYS = 10_000

function memoryScope(value: unknown, platform: Platform): MemoryScope {
  if (!isMemoryScope(value)) {
    throw invalidParams(
      'scope must be { layer: global }, { layer: project, project }, or { layer: bot, botId }',
    )
  }
  if (value.layer === 'global') return { layer: 'global' }
  if (value.layer === 'bot') return { layer: 'bot', botId: value.botId }
  return { layer: 'project', project: absolutePath(value, 'project', platform) }
}

function memoryId(o: Fields, key = 'id'): string {
  const value = o[key]
  if (!isMemoryEntryId(value)) {
    throw invalidParams(`${key} is not a memory id`)
  }
  return value
}

function memoryBackendId(o: Fields, key = 'backendId'): MemoryBackendId {
  const value = o[key]
  if (!isValidMemoryBackendId(value)) {
    throw invalidParams(`${key} must be "builtin" or a valid plugin memory backend id`)
  }
  return value
}

function memoryListParams(
  params: unknown,
  platform: Platform,
): { scope: MemoryScope; query?: string; offset?: number; limit?: number } {
  const o = fields(params)
  const out: { scope: MemoryScope; query?: string; offset?: number; limit?: number } = {
    scope: memoryScope(o.scope, platform),
  }
  if (o.query !== undefined) {
    if (typeof o.query !== 'string' || longer(o.query, PLUGIN_MEMORY_LIMITS.maxQueryChars)) {
      throw invalidParams(`query must be at most ${PLUGIN_MEMORY_LIMITS.maxQueryChars} characters`)
    }
    out.query = o.query
  }
  if (o.offset !== undefined) {
    if (typeof o.offset !== 'number' || !Number.isSafeInteger(o.offset) || o.offset < 0) {
      throw invalidParams('offset must be a non-negative integer')
    }
    out.offset = o.offset
  }
  if (o.limit !== undefined) {
    if (
      typeof o.limit !== 'number' ||
      !Number.isSafeInteger(o.limit) ||
      o.limit < 1 ||
      o.limit > PLUGIN_MEMORY_LIMITS.maxListLimit
    ) {
      throw invalidParams(
        `limit must be an integer between 1 and ${PLUGIN_MEMORY_LIMITS.maxListLimit}`,
      )
    }
    out.limit = o.limit
  }
  return out
}

function memoryLayerOverrides(
  raw: unknown,
  prefix: string,
  treatUndefinedAsNull: boolean,
): MemoryLayerOverrides {
  const rawOverrides = fields(raw)
  const layerOverrides: MemoryLayerOverrides = {}
  for (const [key, value] of Object.entries(rawOverrides)) {
    if (!(MEMORY_LAYERS as readonly string[]).includes(key)) {
      throw invalidParams(`Unknown memory layer ${key}`)
    }
    const layer = key as MemoryLayer
    if (value === undefined) {
      if (treatUndefinedAsNull) layerOverrides[layer] = null
      continue
    }
    if (value === null) {
      layerOverrides[layer] = null
      continue
    }
    if (!isValidMemoryBackendId(value)) {
      throw invalidParams(`${prefix}.${layer} must be a valid backend id or null`)
    }
    layerOverrides[layer] = value
  }
  return layerOverrides
}

function memoryProvidersPatch(raw: unknown): MemoryProvidersPatch {
  const o = fields(raw)
  const patch: MemoryProvidersPatch = {}
  let hasChange = false
  if (o.defaultBackend !== undefined) {
    patch.defaultBackend = memoryBackendId(o, 'defaultBackend')
    hasChange = true
  }
  if (o.layerOverrides !== undefined) {
    const layerOverrides = memoryLayerOverrides(o.layerOverrides, 'patch.layerOverrides', false)
    if (Object.keys(layerOverrides).length > 0) {
      patch.layerOverrides = layerOverrides
      hasChange = true
    }
  }
  if (!hasChange) {
    throw invalidParams('patch must specify defaultBackend or at least one layer override')
  }
  return patch
}

function memoryProviders(params: unknown): MemoryProvidersUpdate {
  const o = fields(params)
  const patch = o.patch !== undefined ? memoryProvidersPatch(o.patch) : undefined
  if (patch !== undefined && o.defaultBackend === undefined && o.layerOverrides === undefined) {
    return { patch }
  }
  const defaultBackend = memoryBackendId(o, 'defaultBackend')
  if (o.layerOverrides === undefined) {
    return patch !== undefined ? { defaultBackend, patch } : { defaultBackend }
  }
  const layerOverrides = memoryLayerOverrides(o.layerOverrides, 'layerOverrides', true)
  return patch !== undefined
    ? { defaultBackend, layerOverrides, patch }
    : { defaultBackend, layerOverrides }
}

function memoryText(o: Fields, key: string, max: number, blank: boolean): string {
  const value = o[key]
  if (typeof value !== 'string' || longer(value, max) || (!blank && value.trim() === '')) {
    throw invalidParams(`${key} must be ${blank ? 0 : 1} to ${max} characters`)
  }
  return value
}

function memoryDraft(value: unknown): MemoryDraft {
  const o = fields(value)
  return {
    title: memoryText(o, 'title', MEMORY_TITLE_CHARS, false),
    description: memoryText(o, 'description', MEMORY_DESCRIPTION_CHARS, true),
    body: memoryText(o, 'body', MEMORY_BODY_CHARS, true),
  }
}

function optionalSwitchRole(o: Record<string, unknown>): string | null | undefined {
  if (o.role === undefined) return undefined
  if (o.role === null) return null
  return string(o, 'role', ID_CHARS)
}

function roleSlug(o: Record<string, unknown>, key: string): string {
  const value = string(o, key, 64)
  if (!PLUGIN_ITEM_NAME.test(value) || value.includes('..')) {
    throw invalidParams(t('roles.invalidSlug'))
  }
  return value
}

function roleNeedList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > 20) {
    throw invalidParams(`${field} must be a list of at most 20 names`)
  }
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '' || item.length > 200) {
      throw invalidParams(`${field} must contain non-empty names of at most 200 characters`)
    }
    const trimmed = item.trim()
    if (!out.includes(trimmed)) out.push(trimmed)
  }
  return out
}

function roleSave(params: unknown): HostParams<'roles.save'> {
  const o = fields(params)
  const slug = roleSlug(o, 'slug')
  const previousSlug = o.previousSlug === undefined ? undefined : roleSlug(o, 'previousSlug')
  if (typeof o.title !== 'string') throw invalidParams('title must be a string')
  if (
    o.title.length > ROLE_FILE_BYTES ||
    countRoleChars(normalizeRoleOneLine(o.title)) > ROLE_TITLE_CHARS
  ) {
    throw invalidParams(t('validate.tooLong', { key: 'title', max: ROLE_TITLE_CHARS }))
  }
  let description: string | undefined
  if (o.description !== undefined) {
    if (typeof o.description !== 'string') throw invalidParams('description must be a string')
    if (
      o.description.length > ROLE_FILE_BYTES ||
      countRoleChars(normalizeRoleOneLine(o.description)) > ROLE_DESCRIPTION_CHARS
    ) {
      throw invalidParams(
        t('validate.tooLong', { key: 'description', max: ROLE_DESCRIPTION_CHARS }),
      )
    }
    description = o.description
  }
  let suggests: HostParams<'roles.save'>['suggests']
  if (o.suggests !== undefined) {
    const raw = fields(o.suggests)
    const next: NonNullable<HostParams<'roles.save'>['suggests']> = {}
    for (const key of ['agent', 'model', 'effort'] as const) {
      const value = raw[key]
      if (value === undefined || value === null) continue
      if (typeof value !== 'string') throw invalidParams(`suggests.${key} must be a string`)
      if (
        value.length > ROLE_FILE_BYTES ||
        countRoleChars(normalizeRoleOneLine(value)) > ROLE_SUGGESTION_CHARS
      ) {
        throw invalidParams(
          t('validate.tooLong', { key: `suggests.${key}`, max: ROLE_SUGGESTION_CHARS }),
        )
      }
      if (value.trim() !== '') next[key] = value
    }
    suggests = next
  }
  let needs: HostParams<'roles.save'>['needs']
  if (o.needs !== undefined) {
    const raw = fields(o.needs)
    needs = {
      skills: roleNeedList(raw.skills, 'needs.skills'),
      mcp: roleNeedList(raw.mcp, 'needs.mcp'),
    }
  }
  if (typeof o.body !== 'string') throw invalidParams('body must be a string')
  if (Buffer.byteLength(o.body, 'utf8') > ROLE_FILE_BYTES * 2) {
    throw invalidParams(t('roles.tooLarge', { bytes: ROLE_FILE_BYTES }))
  }
  const normalizedBody = o.body.replace(/\r\n?/g, '\n').trim()
  if (normalizedBody === '') throw invalidParams(t('roles.noInstructions'))
  if (Buffer.byteLength(normalizedBody, 'utf8') > ROLE_FILE_BYTES) {
    throw invalidParams(t('roles.tooLarge', { bytes: ROLE_FILE_BYTES }))
  }
  return {
    slug,
    ...(previousSlug !== undefined ? { previousSlug } : {}),
    title: o.title,
    ...(description !== undefined ? { description } : {}),
    ...(suggests !== undefined ? { suggests } : {}),
    ...(needs !== undefined ? { needs } : {}),
    body: o.body,
  }
}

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
