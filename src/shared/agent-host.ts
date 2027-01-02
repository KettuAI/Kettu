import type {
  AgentCliManual,
  InstalledCli,
  HarnessReason,
  UnusedProgramReason,
} from './installed-program'
import type { AgentGateway, AgentGatewayModels, AgentGatewayUpdate } from './agent-gateway'
import type { SessionHome } from './at-limit'
import type { BotToolSet } from './bot-tools'
import {
  BOT_REMOTE_HANDOFF_METHODS,
  type BotRemoteHandoffContract,
  type BotRemoteHandoffEvent,
} from './bot-remote-handoff'
import { AVATAR_PACK_METHODS, type AvatarPackContract } from './avatar-pack-calls'
import type { PackAvatarBundle } from './avatar-packs'
import { CARD_METHODS, type CardContract } from './market-card-calls'
import {
  TEMPLATE_METHODS,
  type EditableKettuRole,
  type KettuRole,
  type RoleNeeds,
  type SaveKettuRoleParams,
  type TemplateContract,
} from './market-template-calls'
import type {
  GitAmendCommitParams,
  GitCommitChangesParams,
  GitCommitMessageParams,
} from './diff-change'
import type { GitSwitchContract } from './git-switch'
import { GIT_GRAPH_METHODS, type GitGraphContract } from './git-graph-filter'
import type { IdleArchiveDays } from './idle-archive'
import {
  backgroundWorkState,
  isScheduledOnlyBackground,
  type BackgroundWorkState,
} from './scheduled-tasks'
export { backgroundWorkState, isScheduledOnlyBackground, type BackgroundWorkState }
import type { CommentBatchMessage } from './artifact-comments'
import type { KettuBuiltinGroup } from './kettu-builtin'
import type { McpCheck, McpDiscovery, McpDiscoveryRow, McpImportChoice } from './mcp-discovery'
import type {
  McpTerminalBackup,
  McpTerminalChoice,
  McpTerminalDrift,
  McpTerminalOffPlan,
  McpTerminalPlan,
  McpTerminalRow,
  McpTerminalTarget,
} from './mcp-terminal'
import type {
  DetectedSource,
  MigratedBot,
  MigratedBotMemory,
  MigratedBotRoutine,
  MigratedProject,
  MigratedRepoInitScript,
  MigratedSession,
  MigratedTranscriptTurn,
  MigrationApplyOptions,
  MigrationApplyParams,
  MigrationApplyPhase,
  MigrationApplyResult,
  MigrationCacheStatus,
  MigrationCancelApplyParams,
  MigrationCancelScanParams,
  MigrationDetectResult,
  MigrationImportTier,
  MigrationInspectOfflineParams,
  MigrationPlanPreview,
  MigrationPlanV1,
  MigrationPreviewSummary,
  MigrationProgressEvent,
  MigrationProgressStage,
  MigrationScanParams,
  MigrationSourceId,
  MigrationWarning,
  MigratorBundleInfo,
  MigratorReleaseManifest,
  SkippedItem,
  SkippedItemCategory,
} from './migration-contract'
export type {
  DetectedSource,
  MigratedBot,
  MigratedBotMemory,
  MigratedBotRoutine,
  MigratedProject,
  MigratedRepoInitScript,
  MigratedSession,
  MigratedTranscriptTurn,
  MigrationApplyOptions,
  MigrationApplyParams,
  MigrationApplyPhase,
  MigrationApplyResult,
  MigrationCacheStatus,
  MigrationCancelApplyParams,
  MigrationCancelScanParams,
  MigrationDetectResult,
  MigrationImportTier,
  MigrationInspectOfflineParams,
  MigrationPlanPreview,
  MigrationPlanV1,
  MigrationPreviewSummary,
  MigrationProgressEvent,
  MigrationProgressStage,
  MigrationScanParams,
  MigrationSourceId,
  MigrationWarning,
  MigratorBundleInfo,
  MigratorReleaseManifest,
  SkippedItem,
  SkippedItemCategory,
}
import type { DiagramEmbedContract, DiagramExportPictures } from './diagram-embed'
import type { DshHarnessDiagnostics } from './dsh-diagnostics'
export type * from './dsh-diagnostics'
import type { SessionChangeOutcome } from './session-change'
import type { SessionFailureReason } from './session-failure'
import type {
  DiscoverImportableParams,
  ImportableTitlesParams,
  ImportableTitlesResult,
  DiscoverImportableResult,
  DiscoveredImportProject,
  DiscoveredImportSession,
  DiscoveryWarning,
  ImportReplicaPayload,
  ImportReplicaTurn,
  PreviewImportableParams,
  PreviewTurn,
  RegisterImportConfigDirParams,
  RegisterImportConfigDirResult,
  SessionDiscoveryChannel,
  SessionImportBatchItem,
  SessionImportBatchItemResult,
  SessionImportBatchParams,
  SessionImportBatchResult,
  SessionImportInfo,
  SessionImportItemErrorCode,
  SessionImportParams,
  SessionImportPreview,
  SessionImportTier,
  UnregisteredConfigDir,
} from './session-import'

export type * from './installed-program'

export type {
  DiscoverImportableParams,
  DiscoverImportableResult,
  DiscoveredImportProject,
  DiscoveredImportSession,
  DiscoveryWarning,
  ImportReplicaPayload,
  ImportReplicaTurn,
  PreviewImportableParams,
  PreviewTurn,
  RegisterImportConfigDirParams,
  RegisterImportConfigDirResult,
  SessionDiscoveryChannel,
  SessionImportBatchItem,
  SessionImportBatchItemResult,
  SessionImportBatchParams,
  SessionImportBatchResult,
  SessionImportInfo,
  SessionImportItemErrorCode,
  SessionImportParams,
  SessionImportPreview,
  SessionImportTier,
  UnregisteredConfigDir,
}
import type { ProxyHealthStatus, ProxyTestParams, ProxyTestResult } from './proxy-health'
import type { SkillTerminalRow } from './skill-terminal'
// The contract between the renderer and the agent host, over the agent host port.

import type { CodebuddyShellOverride, CodebuddySite, PromptCacheTtl } from './agents'
import type { CompactUnit } from './auto-compact'
import type {
  AutoFixRetryParams,
  AutoFixSnapshotParams,
  AutoFixToggleParams,
  AutoFixWatch,
} from './autofix'
import type { DeviceAccessDecision } from './device-agent'
import type {
  ComputerToolName,
  RemoteComputerCallResult,
  RemoteComputerCaller,
  RemoteComputerControlAction,
  RemoteComputerHoldSnapshot,
} from './computer-use'
import type { CliAgentsCommand } from './cli-agents'
import type { ExternalMcpStatus } from './external-mcp'
import type { ExternalQuotaRefreshInput, ExternalQuotaSnapshot } from './external-quotas'
import type {
  SshAccessLease,
  SshAgentKeysResult,
  SshAgentProvider,
  SshDraftProbeParams,
  SshDraftProbeResult,
  SshLeaseDurationMinutes,
  SshLocalKeyFile,
  SshPortForward,
  SshRevokeLeaseParams,
  SshTestResult,
} from './ssh-vault'
import type { SshSignInAsk, SshSignInEnd } from './ssh-sign-in'
import type {
  AgentDefaultProviderChoice,
  AgentProviderBindingUpdateInput,
  AgentProviderImportResult,
  AgentProviderSelectionInput,
  AgentProvidersConfig,
  DiscoveredConfigProvider,
  ProviderMoved,
  SessionProviderSwitchResult,
} from './agent-providers'
import type {
  ModelProvider as ProviderEntry,
  ProviderBalance as ProviderBalanceReading,
  ProviderCreateInput,
  ProviderEndpoints,
  ProviderDiscoverInput,
  ProviderImportInput,
  ProviderImportResult,
  ProviderPresetsState,
  ProviderRefreshBalancesInput,
  ProviderRefreshModelsInput,
  ProviderRefreshModelsResult,
  ProviderSyncApplyInput,
  ProviderSyncModelsResult,
  ProviderTestInput,
  ProviderTestResult,
  ProviderUpdatePatch,
} from './providers'
import type { GenUiState } from './genui'
import type { DecisionAnswerKind } from './decision'
import type {
  AgentInboxAnswer,
  AgentInboxArchiveReportsParams,
  AgentInboxArchiveReportsResult,
  AgentInboxItem,
  AgentInboxListStatus,
  AgentInboxSender,
} from './agent-inbox'
import type { SessionReminder, SessionReminderHow, SetReminderParams } from './session-reminders'
import type { ArtifactChanges } from './artifact-changes'
import type { OfficeSummary } from './artifact-office-file'
import type { ArtifactConsentAsk, ArtifactConsentRow, RuntimeAnswer } from './artifact-capabilities'
import type {
  ArtifactContent,
  ArtifactSession,
  ArtifactSummary,
  ArtifactWritingPlace,
  VersionSummary,
} from './artifacts'
import {
  ARTIFACT_COMMENT_BATCH_METHODS,
  type ArtifactCommentsContract,
  type CommentBatch,
} from './artifact-comments'
import type { CanvasEvent } from './artifact-canvas'
import type { ArtifactEditsContract } from './artifact-edits'
import type { ArtifactPosition } from './artifact-positions'
import type { ArtifactExportFormat, ArtifactOf, ArtifactTypeInfo } from './artifact-types'
import type { SheetResults } from './artifact-sheet'
import type { BotDeliveryAction } from './bot-delivery'
import type {
  BotChannelGroupsQuery,
  BotChannelGroupsResult,
  BotChatsQuery,
  BotChatsResult,
  BotKeptWork,
  BotRequestsQuery,
  BotRequestsResult,
  BotWebhookCallsQuery,
  BotWebhookCallsResult,
} from './bot-paging'
import type {
  BotAvatarMimeType,
  BotAvatarPalette,
  BotChannelBindingPatch,
  BotChannelConfig,
  BotChannelView,
  BotChanges,
  BotChatStart,
  BotDraft,
  BotGrantLevel,
  BotGrantRef,
  BotHostProjectMode,
  BotList,
  BotMoveBundle,
  BotMoveInResult,
  BotPairingCode,
  BotWorkVisibility,
  BotRequest,
  BotSessionRef,
  BotSshGrantLevel,
  BotTargetAccessDecision,
  BotView,
  BotWebhookInput,
  BotWorkDeliveryAnswer,
  BotWorkDeliveryOp,
  BotMemoryProposal,
  BotSpaceList,
  BotWorkspaceEntry,
  BotWorkspaceFileContent,
  BotWorkspaceList,
} from './bots'
import type {
  BrowserCallAnswer,
  BrowserDeviceCall,
  BrowserOriginAnswer,
  BrowserOriginDecision,
  SessionBrowserTab,
} from './browser'
export type { SessionBrowserTab } from './browser'
import type { ComputerAppDecision } from './computer-use'
import type { ControlOutcome, SurfaceAccessDecision } from './control'
import type { ContextBreakdown, ContextEstimates } from './context'
import type { TextEncoding } from './text-encoding'
import type {
  DeviceFileContent,
  FileContent,
  FileList,
  FileSearch,
  FileWritten,
  FolderList,
  HostFsListDirResult,
  HostFsRootsResult,
  HostFsStatResult,
  ProjectFolderLink,
  ProjectLinkTarget,
  OutsidePathStat,
  ProjectPathStat,
} from './files'
import type { ArtifactContentFile, BackgroundWork } from './host-control'
import type {
  RemoteAgentCatalog,
  RemoteDispatchParams,
  RemoteDispatchResult,
  RemoteHistoryTurn,
  RemoteSessionInspect,
  RemoteStepPaths,
  RemoteStarterRef,
  RemoteToolDelivery,
  RemoteToolMarkReadResult,
  RemoteToolStopResult,
  RemoteToolSwitchAgentResult,
  ToolSendParams,
} from './host-dispatch'
import type { HostLoad, HostLoadWatch } from './host-load'
import type { IdleReleaseState } from './idle-release'
import type { WorkCause } from './perf'
import type { ModeRank, WorkflowPermissionMode } from './permission-modes'
import type { AgentProtocol } from './agent-protocol'
export type { AgentProtocol } from './agent-protocol'
import type { ArtifactShelf, ArtifactShelfPatch } from './artifact-shelf'
import type { BotGroup, BotGroupsState } from './bot-groups'
import {
  EXTERNAL_BOT_METHODS,
  type ExternalBotContract,
  type ExternalConnectEvent,
} from './external-bots'
import type { ProjectGroup } from './project-groups'
export {
  MAX_PROJECT_GROUP_ID,
  MAX_PROJECT_GROUP_NAME,
  MAX_PROJECT_GROUPS,
  type ProjectGroup,
} from './project-groups'
import type { DetectedProjectIcon, ProjectIcon } from './project-icon'
import type { NoProject } from './no-project'
export type { NoProject } from './no-project'
import type {
  ProjectFolderChange,
  ProjectFolderCheck,
  ProjectFolderMove,
  ProjectOpenCheck,
} from './project-move'
export type {
  DetectedProjectIcon,
  ProjectIcon,
  ProjectIconColor,
  ProjectIconImageMimeType,
  ProjectIconName,
  ProjectIconSourceMimeType,
} from './project-icon'
import type { ProjectScript } from './project-scripts'
import type { ProtocolBridgeStatus } from './protocol-bridge'
export type { ProjectScript, ProjectScriptIcon } from './project-scripts'
export type { SessionInterrupted, SessionInterruptedReason, TurnWaitState } from './thread'
import type {
  AgentOwnPlugins,
  BuiltinSkillsResult,
  CatalogServer,
  CommandsAndRolesResult,
  ConnectStart,
  ExternalSkillConflictStrategy,
  ExternalSkillImportResult,
  LocalSkillPreview,
  MarketCatalog,
  MarketConnection,
  MarketConnections,
  MarketKeyState,
  MarketSearch,
  LocalSkillSourcesResult,
  LocalSkillSyncItem,
  LocalSkillSyncResult,
  MarketSkill,
  MarketSkillRepository,
  MarketSkills,
  MarketSkillUsageResult,
  McpOAuth,
  SkillFilesResult,
  SkillSource,
  SkillUpdatesResult,
} from './marketplace'
import type {
  ListingOrigins,
  LocalThemePublishCandidate,
  MarketInspectGithubResult,
  MarketInspectItem,
  MarketInspectLocalResult,
  MarketInspectSummary,
  PublishCandidate,
  PublishThemeCheckSummary,
} from './market-inspect'
export type {
  LocalThemePublishCandidate,
  MarketInspectGithubResult,
  MarketInspectItem,
  MarketInspectLocalResult,
  MarketInspectSummary,
  PublishCandidate,
  PublishThemeCheckSummary,
}
import type { ThemeInstallResult } from './themes'
import type { PublishListingFacts } from './listing-manifest'
import type {
  GithubAccess,
  ListingChange,
  ListingTextWrite,
  MarketAccount,
  MarketDirectorySort,
  MarketIcon,
  MarketIconType,
  MarketLocaleText,
  MarketProblem,
  MarketPublished,
  MarketPublisher,
  MarketRuntimeTier,
  MarketSharedListing,
  MarketVersionFiles,
  MineListing,
  PublishDraft,
  PublishDraftEdits,
  PublishListingText,
  PublishManifest,
  PublishResult,
  PublishVisibility,
  PublishableKind,
  SourceDraft,
  SourceFollow,
} from './market-publish'
import type { MarketPeopleAnswer, MarketPeopleCall } from './market-people'
import type { PluginReportEntry } from './plugin-activity'
import type { UnreadableNotice } from './unreadable'
import type { ConvertFrom, PluginConverted } from './plugin-convert'
import type {
  BundlePlan,
  CommunityDirectory,
  CommunityInstalled,
  CommunityItem,
  CommunityListing,
  CommunityNeeds,
  CommunityWorkflow,
} from './market-community'
import type { WebLinkPreviewResult } from './plugin-refs'
import { PLUGIN_METHODS, type PluginContract } from './plugin-contract'
import type { PluginReportCategory } from './plugin-recalls'
import type { PluginUiEvent } from './plugin-slot-content'
import type { PluginFrameToldEvent, PluginViewChangedEvent } from './plugin-views'
import type { PluginEvent } from './plugins'
import type { MediaAuthorization, MediaOpenResult } from './media'
import type {
  McpCallQuery,
  McpCallRecord,
  McpInstanceInfo,
  McpServerInsight,
  McpServerLog,
  McpToolChanges,
  McpToolDiff,
  McpToolsAcceptance,
  SessionMcpServer,
} from './mcp-insight'
import type { ModelRequestRaw, ModelRequestsOverview, ModelRequestsPage } from './model-requests'
import type {
  MemoryDecision,
  MemoryBackendId,
  MemoryBackendStatusResponse,
  MemoryDraft,
  MemoryEntry,
  MemoryImportResult,
  MemoryImportScan,
  MemoryListResult,
  MemoryOverview,
  MemoryProvidersConfig,
  MemoryProvidersUpdate,
  MemoryScope,
} from './memory'
import type { GitDiscussionsContract } from './git-discussions'
import { GIT_COMMIT_ACTION_METHODS } from './git'
import type {
  BranchList,
  ChangedFile,
  ChangeSelection,
  CommitAuthorAvatarLookupEntry,
  CommitDetails,
  GitDiffContract,
  GitOperation,
  GitStatus,
  GitTools,
  IssueLookup,
  LogCommit,
  MergeOptions,
  PullRequest,
  PullRequestStackLookup,
  PullRequestState,
  PushTag,
  ProjectWorktreeSettings,
  ReferenceLookup,
  ProjectRepositorySource,
  RepositoryReferenceSearchResult,
  RepositorySummary,
  RepositoryVisibility,
  SessionWorktree,
  WorktreeInspection,
  GitCommitActionContract,
  GitStashContract,
} from './git'
import type { PortConnectionState } from './port-rpc'
import type { PathCompletion, PathPlaces } from './remote/host-admin'
import type { RemoteImageAsk, RemoteImageResult } from './remote-images'
import type { ReportOrigin } from './report'
import type { RoutineChat, RoutineChats } from './routine-delivery'
import type {
  KeptRunSessions,
  PermissionScope,
  RoutineChanges,
  RoutineDraft,
  RoutineRef,
  RoutineRun,
  RoutineView,
  RunPage,
  RoutinesProblem,
} from './routines'
import type { AgentColor } from './settings'
import type { CatalogSection } from './settings-catalog'
import type { SwarmBadgeSummary } from './swarm'
export type { SwarmBadgeSummary } from './swarm'
import type { SessionGoal, SessionGoalAction } from './session-goal'
export type { SessionGoal, SessionGoalAction } from './session-goal'
import type {
  AllowProjectConfigResult,
  ProjectConfigConsentRow,
  TrustGeminiFolderResult,
} from './project-config-consent'
export type {
  AllowProjectConfigResult,
  ProjectConfigConsentRow,
  ProjectConfigConsentStatus,
  ProjectConfigSkippedView,
  TrustGeminiFolderResult,
} from './project-config-consent'
import type { ProjectMcpOverview } from './project-mcp-view'
export type {
  ProjectDeclaredMcpConsent,
  ProjectDeclaredMcpServer,
  ProjectMcpOverview,
} from './project-mcp-view'
import type { ProjectSkillOverview } from './project-skill-view'
export type { ProjectOwnSkill, ProjectSkillOverview } from './project-skill-view'
import type { TurnPhase } from './turn-phase'
import { SIDE_METHODS, type SideContract, type SideSession } from './side-sessions'
import type { TurnUndoFileDigest, TurnUndoPreview, TurnUndoResult } from './turn-undo'
import type {
  ApprovedWorkflow,
  ApprovedWorkflowEntry,
  PendingWorkflowRead,
  RoleCheck,
  SessionTaskRef,
  WorkflowAddSource,
  WorkflowPlanParams,
  WorkflowPlanResult,
  WorkflowSaveParams,
  WorkflowSaveResult,
  WireWorkflowEntry,
  AutoModelCandidate,
  WorkflowSettings,
  WorkflowSettingsChange,
  WorkflowSuggestion,
  StepInputAttachment,
  StepPick,
  TaskStart,
  TaskStepModelPolicy,
  TaskSummary,
  TaskView,
  TaskLeftWorktree,
  TaskWorktreeRemoved,
  TaskWorktreeChoice,
} from './workflow'
import type { ClockRequest, UsageScope, UsageStatus, UsageSummary, UsageTotal } from './usage'
import type {
  AgentId,
  BotSshAccessDecision,
  HarnessId,
  Attachment,
  ConfigOption,
  DigestedPage,
  DigestedPageWindow,
  DigestedSnapshot,
  OlderPage,
  PageWindow,
  PatchBatch,
  PlanItem,
  PromptCache,
  QueuedComments,
  ProjectHooksDecision,
  ProjectMcpDecision,
  ProblemReportOutcome,
  QuestionAnswer,
  RemoteDelegationOutcome,
  RemoteDelegationPhase,
  FormValues,
  FromSession,
  MarketPublishAsk,
  SessionInterrupted,
  SessionProviderView,
  SessionSnapshot,
  SessionRestartState,
  SessionStatus,
  SessionUsage,
  SlashCommand,
  CommandOrigin,
  StopReason,
  ThreadEntry,
  ToolEntry,
  ToolKind,
  TurnWaitState,
  UserContent,
} from './thread'

/** Maximum characters of a displayed thinking summary accepted for translation. */
export const THOUGHT_TRANSLATE_MAX_CHARS = 60_000

export interface AttachmentBytes {
  mimeType: string
  bytes: ArrayBuffer
}

export interface AgentAccount {
  kind: 'account' | 'api_key' | 'external' | 'gateway' | 'none'
  label: string // "Claude Max", "ChatGPT Plus", "Anthropic API key"
  /** CodeBuddy sign-in supplied the label, rather than billing. */
  nicknameLabel?: true
  /** Local config (such as Droid `customModels`) makes the agent usable without vendor sign-in. */
  localConfig?: true
  email: string | null
  /** The subscription's multiple of the base plan, such as "5x" of Claude Max; absent when unknown. */
  tier?: string
  /**
   * An opaque hash of the vendor's own id for the account, the same on every computer, for an agent
   * whose sign-in may name no email or whose email may have several workspaces. Only for comparing
   * accounts: never shown, logged or reported.
   */
  id?: string
}

export interface PlanLimit {
  window: 'five_hour' | 'seven_day' | 'seven_day_opus' | 'seven_day_sonnet' | (string & {})
  label: string // "5-hour", "Weekly", "Weekly · Opus"
  usedPercent: number | null
  resetsAt: number | null
  state: 'ok' | 'warning' | 'reached' // from `status`: allowed, allowed_warning, rejected
  observedAt: number
  amount?: { used: number; total: number; unit: string }
  /**
   * The models a group's window counts, by the names the agent gives them, such as Antigravity's
   * "Gemini 3.8 Flash"; absent for a window that counts the whole plan.
   */
  models?: string[]
  /**
   * Set while extra usage covers this used-up window: the plan refuses requests and extra usage
   * lets them through. It ends with an event that says extra usage is not in use, when the window
   * resets, or when a read shows it not used up.
   */
  extraUsage?: true
}

/** The rate-limit reset credits an account holds: spending one restarts its windows at once. */
export interface PlanResets {
  count: number
  /**
   * Each credit and when it runs out, null for never: the soonest first, those that never run out
   * last. Absent when only the number could be read, so the expiries are unknown.
   */
  each?: { id: string; until: number | null }[]
  observedAt: number
}

/** Why the last read of the reset credits fell short: the sign-in, their details, or the read. */
export type ResetsError = 'sign-in-expired' | 'details' | 'failed'

/** The vendor's answer to spending a reset credit; only `reset` started the windows again. */
export type ResetSpendCode = 'reset' | 'nothing_to_reset' | 'no_credit' | 'already_redeemed'

export type LimitsReason =
  | 'vendor-disallows'
  | 'harness-does-not-offer'
  | 'administrator-managed'
  | 'model-provider-managed'
  | 'not-yet-supported'
  // Signed in with an API key or a cloud project, whose use the provider's console shows.
  | 'console-managed'
  // The vendor refuses the account because it does not serve its region.
  | 'region-unavailable'

/** Why a harness cannot run on a model API of the user's own, for the line on its page. */
export type ModelApiReason =
  // Only the vendor's own models run on it.
  | 'vendor-models-only'
  // Custom models are open to partners the vendor approved.
  | 'approved-partners'
  // Every request goes through the vendor's cloud and the account connected to it.
  | 'vendor-cloud'
  // Every request goes to the vendor's own gateway.
  | 'vendor-gateway'
  // Own keys are set on the vendor's account and run by its servers.
  | 'vendor-account'
  // A key the vendor's own sign-in stored is used ahead of any endpoint it is given.
  | 'stored-key-first'
  // A custom endpoint is reached only through a switch the vendor keeps for testing.
  | 'test-switch-only'

/** Structured recovery details paired with a failed plan limits read. */
export interface LimitsErrorAction {
  kind: 'verify-account'
  /** Optional vendor account verification URL (validated https URL). */
  url?: string
  /** Optional vendor help URL (validated https URL). */
  learnMoreUrl?: string
}

export interface ProviderBalance {
  label: string
  amount: number
  currency: string
  /** Optional expiry timestamp in epoch ms when expiring credits or funds run out. */
  expiresAt?: number | null
}

export interface AgentProvider {
  id: string
  name: string
  methods: { type: 'key' | 'oauth' | 'command' | 'external' | 'env'; label: string }[]
  accounts: {
    id: string | null
    label: string
    method: 'key' | 'oauth' | 'external' | 'env'
    needsAuth: boolean
    active?: boolean
  }[]
  loginCommand: string
  usage: {
    state: 'ready' | 'unsupported' | 'error'
    limits: PlanLimit[]
    balances: ProviderBalance[]
    observedAt: number
    error: string | null
    /**
     * An opaque hash of the vendor's own id for the workspace the numbers are of, the same on every
     * computer; absent when the vendor did not name it. Only for comparing: never shown, logged or
     * reported.
     */
    workspace?: string
  } | null
}

/** A provider an agent lists models from, as the agent names it, and how many it lists. */
export interface ModelProvider {
  id: string
  models: number
}

export interface AgentProviderAction {
  agentId: AgentId
  providerId: string
  action: 'logout' | 'activate' | 'set-key'
  credentialId?: string
  key?: string
}

/** One compressed segment of an agent's native conversation tree inside a single session (Pi). */
export interface SessionBranchNode {
  /** Native entry id at the end of this branch segment (target for switching). */
  id: string
  /** Parent segment id in the displayed tree, or null for a top-level segment. */
  parentId: string | null
  /** Native bookmark label attached to this segment, if any. */
  label: string | null
  /** Concise prompt or reply snippet identifying this branch segment. */
  preview: string
  /** Entry role that produced `preview`, used as a fallback label when `preview` is empty. */
  previewRole: 'user' | 'assistant' | 'summary' | 'system'
  /** Latest activity timestamp in epoch ms, or null if absent. */
  timestamp: number | null
  /** Number of user prompts inside this branch segment. */
  turnCount: number
  /** Tree depth for indentation (0 for top-level branches). */
  depth: number
  /** True when this segment ends at a leaf with no child branches. */
  isLeaf: boolean
  /** True when the session's active native leaf sits at or inside this segment. */
  isCurrent: boolean
  /** True when this segment lies on the active root-to-leaf path. */
  onActivePath: boolean
}

/** Native branches inside a single session, returned by `sessions.branches` and `sessions.switchBranch`. */
export interface SessionBranchesResult {
  /** Current active native leaf entry id, or null when empty or at root. */
  activeLeafId: string | null
  /** Number of leaf branches in the native session tree. */
  branchCount: number
  /** True when the session tree has more than one branch (forked or multi-root). */
  hasBranches: boolean
  /** Pre-order list of branch segments ready to render. */
  nodes: SessionBranchNode[]
}

/** A user message in the message outline: its first line and the title a model wrote, if any. */
export interface OutlineEntry {
  pos: number
  entryId: string
  text: string
  title: string | null
  /** The message's text as far as the outline reads it, which its filter matches; older hosts leave it out. */
  body?: string
  /** When it was sent; absent for messages stored without a time and from older hosts. */
  at?: number
  /** True when steered into a running turn rather than starting a turn of its own; older hosts leave it out. */
  steered?: true
}

export interface OutlineTitle {
  pos: number
  title: string
}

/** Default and maximum page sizes for `sessions.listArchived`. */
export const DEFAULT_ARCHIVED_LIST_LIMIT = 50
export const MAX_ARCHIVED_LIST_LIMIT = 200

/** The latest message of a session that holds every word of a search. */
export interface ConversationHit {
  sessionId: string
  pos: number
  entryId: string
  role: 'user' | 'agent'
  /** The message's text around the first match, on one line and cut at both ends. */
  snippet: string
  /** How many of the session's messages hold every word; absent from hosts before it was sent. */
  matches?: number
  /**
   * Session summary attached for archived hits so clients omitting archived sessions from
   * startup sync can render titles and open them without an extra round-trip; absent on older hosts.
   */
  summary?: SessionSummary
  /** True when the matched session is archived itself or under an archived parent; absent on older hosts. */
  archived?: boolean
}

/** One entry returned by `sessions.listArchived`. */
export interface ArchivedSessionItem {
  summary: SessionSummary
  /** Title of the unarchived parent when this sub-session was archived on its own. */
  parentTitle: string | null
  /** Number of non-subagent sub-sessions archived together under this session. */
  subSessionCount: number
}

/** Cursor-paginated archived sessions page returned by `sessions.listArchived`. */
export interface ArchivedSessionsPage {
  items: ArchivedSessionItem[]
  /** Opaque cursor for fetching the next page, or null when no further pages exist. */
  nextCursor: string | null
  /** Total archived entries matching the active filters across all pages. */
  total: number
  /** Total archived entries on this host before filters, for headers and empty states. */
  totalArchived: number
  /** Distinct project facet counts matching `query` + `agentId` (ignoring `projectPath`). */
  projectFacets: Array<{ projectPath: string | null; count: number }>
  /** Distinct agent facet counts matching `query` + `projectPath` (ignoring `agentId`). */
  agentFacets: Array<{ agentId: AgentId; count: number }>
}

/** Lightweight aggregate stats over archived sessions, returned by `sessions.archivedStats`. */
export interface ArchivedSessionsStats {
  /** Total listed archived sessions (including archived descendants and subagents). */
  total: number
  /** Total top-level archived entries shown in Settings > Archived. */
  topLevel: number
  /** Latest `createdAt` across archived user-started non-prepared sessions, or null if none. */
  lastUserStartedAt: number | null
  /** Archived non-scratch, non-subagent, non-prepared session counts keyed by owning project path. */
  byProject: Record<string, number>
  /** Archived top-level project-listed session counts keyed by owning project path. */
  byProjectTopLevel: Record<string, number>
  /** Archived Bot session counts keyed by botId. */
  byBot: Record<string, { mainChats: number; workSessions: number }>
}

/** Single-session summary lookup returned by `sessions.summary`. */
export interface SessionSummaryResult {
  summary: SessionSummary | null
  /** Ancestor summaries (and archived descendants when `includeFamily` is true). */
  related?: SessionSummary[]
}

/** A message of one session that holds every word of a search in it. */
export interface SessionFindMatch {
  pos: number
  entryId: string
  role: 'user' | 'agent'
  /** How many matching occurrences appear in this message; absent from older hosts. */
  occurrences?: number
}

/** The search index is still being built: sessions done of those it started with. */
export interface SearchIndexing {
  done: number
  total: number
}

export type { ContextBreakdown, ContextList } from './context'

export type AgentState =
  | 'not-installed'
  | 'node-missing'
  | 'node-outdated'
  | 'available'
  | 'installing'
  | 'starting'
  | 'ready'
  | 'stopping'
  | 'failed'

export interface AgentAuthMethod {
  id: string
  name: string
  description?: string
  type: 'agent' | 'terminal' | 'env'
  envVars?: { name: string; optional: boolean; set: boolean }[]
  command?: string // for terminal methods: the agent's named command or its launch, quoted
  // For agent methods: hands its sign-in page to the client that asked, which opens it there.
  delegated?: boolean
}

/** A newer adapter or CLI than the installed one, found by `agents.checkUpdates`. */
export interface AgentUpdate {
  adapterVersion: string // the adapter version a fresh install takes
  cliVersion: string | null // the CLI that install carries, such as Claude Code or Codex
}

/** An install or update Kettu runs for an agent at the user's request. */
export interface AgentTask {
  kind: 'install' | 'update'
  state: 'running' | 'failed'
  command: string // what runs, quoted for the platform
  method: ProgramMethod | null // the route a binary agent's install or a program's update took
  progress: string[] // the latest output lines
  error: string | null // why it failed, in the user's terms
  network?: boolean // nothing came through the network, so a retry or the proxy may help
}

/**
 * Why Kettu's own install of a harness moved to another version: the ACP Registry lists it, Kettu's
 * compatibility manifest recommends it, the manifest says the one before does not work, or this
 * build of Kettu bundles it.
 */
export type VersionMoveReason = 'registry' | 'manifest' | 'broken' | 'bundled'

/**
 * What came of reading an agent's options by hand: they were read, they are read once its running
 * sessions are done, or the agent gives none without a session of the user's.
 */
export type OptionsRefresh = 'read' | 'later' | 'unread'

/** The user's own program a start runs, such as Claude Code's or Codex's CLI. */
export interface AgentCli {
  command: string // looked up on PATH, such as claude
  installed: InstalledCli | null // null: none found
  // How it was installed, read from where it lives; null when Kettu cannot tell.
  method: ProgramMethod | null
  // A newer version, from the daily check, and the command that updates it the way it was
  // installed; null when up to date, unchecked, or the way is unknown.
  update: { version: string; command: string } | null
  // Whether its newer versions can be read, by how it was installed; absent on older hosts.
  checkable?: boolean
  // A newer version found by the last check, even when Kettu cannot run an update command for how
  // the program was installed; null when current or unchecked, absent on older hosts.
  newerVersion?: string | null
  // Why no command updates it, beside `newerVersion`; absent on older hosts.
  manual?: AgentCliManual
  // The command that installs a program that cannot run again, the way it was installed.
  reinstall?: string
}

/** A way Kettu can install a harness's program, such as OpenCode, in the order it prefers them. */
export interface AgentInstallMethod {
  id: 'brew' | 'npm' | 'script' | 'winget' | 'archive'
  label: string // what the page shows for the route: its command, or the archive's file name
  command: string // quoted for the platform, as the page shows it
  available: boolean // the tool it needs was found on the agent environment's PATH
}

/**
 * How the user's own program was installed: a route Kettu installs by, or a global install of
 * another package manager, which updates and removes it with its own commands.
 */
export type ProgramMethod = AgentInstallMethod['id'] | 'pnpm' | 'bun' | 'yarn'

/**
 * Where an install downloads from: the npm registry the user's npm configuration names for the
 * package (null when it could not be read), a release file the ACP Registry lists at its vendor's
 * address, the vendor's own address, Homebrew, WinGet, or PyPI through uv.
 */
export type InstallSource =
  | { kind: 'npm'; registry: string | null }
  | { kind: 'registry'; url: string }
  | { kind: 'vendor'; url: string }
  | { kind: 'brew' }
  | { kind: 'winget' }
  | { kind: 'pypi' }

/** Something an install needs on the computer, and whether it is there. */
export type InstallNeed =
  // `minimum` is the harness's own, such as 22.19.0; `found` the version on PATH.
  | { kind: 'node'; minimum: string | null; found: string | null; ok: boolean }
  | { kind: 'npm'; ok: boolean }
  | { kind: 'uv'; minimum?: string | null; found?: string | null; ok: boolean }

/** What one way of installing a harness brings, which the install window shows before it runs. */
export interface InstallDetails {
  /** An npm or uvx package or a release archive, by name; a vendor's command, which its route holds. */
  what: { kind: 'npm' | 'uvx' | 'archive'; name: string } | { kind: 'command' }
  /** The version it installs; null where the vendor's route takes its newest. */
  version: string | null
  source: InstallSource
  /** The folder it goes into; null where the route does not say, as for uv's cache or WinGet. */
  folder: string | null
  /** In bytes, when known; `packageOnly` when the package's dependencies are not counted. */
  size: { bytes: number; packageOnly: boolean } | null
  needs: InstallNeed[]
}

/** A way the install window offers to install a harness. */
export interface InstallRoute {
  /**
   * `copy` is Kettu's own install of the harness's npm or uvx package, which `agents.install` takes
   * without a method; the others are its methods.
   */
  id: 'copy' | AgentInstallMethod['id']
  /** The command it runs, or the archive's address, quoted for the platform; null for `copy`. */
  command: string | null
  /** The tool it runs with was found on the agent environment's PATH. */
  available: boolean
  /** Nothing installs now: uv fetches a uvx package the first time a session starts. */
  firstStart?: true
  details: InstallDetails
}

/** The ways to install a harness, the recommended first. */
export interface InstallOffer {
  routes: InstallRoute[]
  /** The vendor's install page; absent when it has none, and on older hosts. */
  guide?: string
}

/** Probe summary of an existing folder chosen for an isolated Google Antigravity account. */
export interface AgyFolderProbe {
  hasToken: boolean
  usable: boolean
  email: string | null
  hasConfig: boolean
  hasSessions: boolean
}

/** Isolation status and fallback terminal commands for a Google Antigravity agent. */
export interface AgyIsolationInfo {
  mode: 'file' | 'keychain'
  supported: boolean
  minVersion: string
  sharedConfig: boolean
  tokenPresent: boolean
  terminalCommand: string | null
  loginCommands: {
    posix: string
    powershell: string
    cmd: string
  }
}

export interface AgentStatus {
  id: AgentId
  name: string // the agent's: the harness's own for its default agent
  harnessId: HarnessId
  harnessName: string
  isDefault: boolean
  /** The plugin that added it, whose agent leaves with it; `icon` is an image URL. */
  plugin?: { id: string; name: string; icon: string | null }
  registered?: boolean // absent on older hosts; catalog entries are not necessarily agents
  uninstalled?: boolean // removed from Kettu; Install brings it back
  /** The command that removes the user's own program, when its install route has one. */
  uninstallCommand?: string | null
  hidden: boolean // a default agent hidden from the agent menu
  disabled?: boolean // turned off in Settings: never starts; absent on older hosts
  color?: AgentColor // an added agent's dot on its mark; absent for a harness's default agent
  // Whether Kettu handed this agent's harness an API key; null for a harness that takes none.
  apiKey: { set: boolean; providers: boolean } | null
  state: AgentState
  // From `initialize`, a binary agent's `--version`, or the `requires` program's (Pi's `pi`); for
  // Kettu's own install of a program that reports none, the release it installed.
  version: string | null
  // The adapter a start runs, the version it wants until one is installed; `isCli` for a package
  // that is the agent's CLI itself, which runs with no adapter, and `isSdk` for the agent's SDK,
  // which Kettu loads itself and which runs the agent's CLI.
  package: {
    name: string
    version: string
    installed: boolean
    isCli?: true
    isSdk?: true
  } | null
  // Kettu's own install that a start runs, a release archive or a uvx package, and its version;
  // `registry` when the ACP Registry lists its updates. Null while the user's own program runs or
  // nothing is installed, and absent on older hosts.
  release?: { version: string; registry: boolean } | null
  signIn: 'unknown' | 'signed-in' | 'required'
  /**
   * True once a live request (such as `session/prompt`) failed with 401/`auth_required`,
   * blocking local-only probes like `session/new` or cached user info from flipping `signIn`
   * back to `'signed-in'` until real authentication or a prompt succeeds.
   */
  credentialExpired?: boolean
  /**
   * True when `credentialExpired` is active and the host supports safely removing the agent's
   * local credential file on explicit user action.
   */
  canClearCredentials?: boolean
  authMethods: AgentAuthMethod[]
  canLogout: boolean
  account: AgentAccount | null // what the agent reports through `_auth/status_update`
  gateway?: AgentGateway // the one its own configuration names; absent on older hosts
  providers?: AgentProvider[]
  providersError?: string | null
  /**
   * The providers a harness that signs in to each one itself has models from, as it names them,
   * with how many models each lists (Pi); null until it first listed them, absent for the others
   * and on older hosts.
   */
  modelProviders?: ModelProvider[] | null
  /** A harness's balance at its vendor, read on its own: DeepSeek Harness's API key or account. */
  balance?: AgentProvider['usage']
  balances?: ProviderBalance[]
  limitsReason?: LimitsReason
  /** Why the harness cannot take a model API; set only for one that cannot. */
  modelApiReason?: ModelApiReason
  /** Legacy flag sent by older hosts when per-agent Antigravity plan-limit reading was turned off. */
  limitsOff?: boolean
  /** True when the agent's official/native source is disabled in Model Providers settings. */
  officialDisabled?: boolean
  /** True when the agent has at least one routable bound Model API provider. */
  hasUsableProvider?: boolean
  /** Its sign-in and session history are shared with the vendor's own apps (Antigravity). */
  sharesSignIn?: boolean
  /** Antigravity account isolation state and fallback CLI commands; absent for other harnesses. */
  isolation?: AgyIsolationInfo
  /**
   * Accounts its vendor moved to another harness: that harness, who this one is still for, and
   * whether the agent refused its signed-in account as one of them (Gemini CLI to Antigravity).
   */
  movedAccounts?: { to: HarnessId; audience: string; refused: boolean }
  /** A known platform-specific caveat shown on the harness's page in Settings > Harnesses. */
  harnessNote?: { title: string; body: string } | null
  limits: PlanLimit[] // subscription windows, see plan limits in the session model
  limitsError?: string // why the last limits read failed, until one succeeds; `limits` stay
  /** The agent was switched to another account, whose limits are still being read. */
  limitsPending?: true
  /**
   * The harness's short-lived token ran out, which only its next run renews: no failure, and
   * `limits` stay as last read until then.
   */
  limitsAwaitRun?: true
  /** Structured recovery action paired with `limitsError`, such as vendor account verification. */
  limitsErrorAction?: LimitsErrorAction
  /** Codex's reset credits on a ChatGPT sign-in; absent when none were read or it holds none. */
  resets?: PlanResets
  resetsError?: ResetsError
  detail: string | null // install hint or error message
  // Why it cannot run while `state` is `not-installed`, `node-missing` or `node-outdated`; null
  // otherwise, and absent on older hosts, which say it in `detail` alone.
  reason?: HarnessReason | null
  installUrl: string | null
  installNotice?: string | null // the vendor installer's effects, shown before installation
  progress: string[] // latest npm output or stderr lines while installing or starting
  launchCommand: string // as shown in Settings › Agents, quoted for the platform
  // The protocol Kettu uses to drive this harness: active while running, or chosen for the
  // installed version; null when a preferred protocol depends on an unknown version, and absent on
  // older hosts.
  protocol?: AgentProtocol | null
  binaryOverride: string | null // the program picked in Settings, if any
  // Where that program is now, when it is in a Windows app package that an update moved.
  movedBinary?: { from: string; to: string }
  binaryCommand: string | null // the command a binary agent's launch runs; null for the others
  // The harness's program as its page names it, which one picked in Settings replaces; `onPath`
  // when Kettu looks for the user's own on PATH first. Null for a harness that runs none of its
  // own, and absent on older hosts.
  program?: { command: string; onPath: boolean } | null
  // The user's own program of a harness Kettu installs too, found but not run, and why: Kettu's
  // own install runs instead, or Install is offered. Null when there is none, and absent on older
  // hosts.
  unusedProgram?: {
    command: string
    path: string
    version: string | null
    why: UnusedProgramReason
  } | null
  // Where that program was found: on PATH, the one picked in Settings or Kettu's install; null
  // while none was, and for the others.
  binaryPath?: string | null
  update: AgentUpdate | null // from the last update check; null when up to date or unchecked
  // When that check finished; null for a binary agent unless Kettu installed it from the registry
  updateCheckedAt: number | null
  // How Kettu's own install of a harness follows the version it is given, from the ACP Registry or
  // Kettu's compatibility manifest (`follows`): whether it updates by itself, its last move, when
  // and why (`withdrawn` when it went back to an older version), whether the update on offer
  // goes back to an older version, and why, and whether it is an archive without a SHA-256 for
  // this platform (`noChecksum`), which only installs by hand. Null for the other harnesses, and
  // absent on older hosts; `follows`, the reasons and `noChecksum` are absent on older hosts too.
  automatic?: {
    on: boolean
    moved: {
      from: string
      to: string
      at: number
      withdrawn: boolean
      reason?: VersionMoveReason
    } | null
    back: boolean
    backReason?: VersionMoveReason
    follows?: 'registry' | 'kettu'
    noChecksum?: true
  } | null
  // The user's own program is a version Kettu's compatibility manifest says does not work:
  // `broken` when it names it, else it is outside `supported`; `recommended` is the version Kettu
  // checked last. Null when it is fine or not known, and absent on older hosts.
  versionWarning?: {
    version: string
    broken: boolean
    supported: string | null
    recommended: string | null
  } | null
  // A new version of Kettu's own install that failed to start, why, and the version that runs in
  // its place; null when none did, and absent on older hosts.
  failedVersion?: { version: string; reason: string; runs: string | null } | null
  updateSkipped: boolean // the user dismissed this update in the sidebar's notice
  // The host does not look for newer versions by itself: only the agent's own page shows an update,
  // one the user checked for by hand. Absent while it does, and on older hosts.
  updateChecksOff?: true
  task: AgentTask | null
  installMethods: AgentInstallMethod[] // a binary agent's ways to install; empty for the others
  cli: AgentCli | null // the user's own program a harness runs; null for the others
  // The configuration folder a start uses and the one the running process uses (null while none
  // runs); null for an agent whose folder cannot be chosen. `created`: Kettu made it.
  configDir: { runs: string; active: string | null; created: boolean } | null
  // Whether a start gets Kettu's MCP server, and whether the running process got it (null
  // while none runs).
  kettuServer: { runs: boolean; active: boolean | null }
  // Whether a session of the agent gets the skills turned on for it; absent on older hosts.
  skills?: boolean
  // Whether the agent can follow a terminal the user runs a reply's block in: it has Kettu's
  // server (the running process, or a start while none runs) with `terminal_wait` and
  // `terminal_read` on. Absent on older hosts, which always tell it.
  followsTerminals?: boolean
  capabilities: {
    loadSession: boolean
    listSessions: boolean
    listAllSessions?: boolean // lists sessions across every folder, for moved/worktree imports
    /** True when the host can discover this agent's local sessions directly from disk without spawning it. */
    diskDiscovery?: boolean
    /** True when disk discovery unlocks cross-folder (`allFolders: true`) session listing for this agent. */
    diskListAllSessions?: boolean
    resumeSession: boolean
    closeSession: boolean
    deleteSession: boolean
    forkSession: boolean
    forkAtMessage: boolean // `session/fork` up to a message, through the adapters' fork point
    /** 上游仅原生支持末尾分叉时，历史消息点分叉自动降级为携带截断上下文的新会话。 */
    forkAtMessageFallback?: boolean
    steering: boolean // `_session/steering` into a running turn
    quickReply?: boolean // non-interrupting mid-turn quick reply (e.g. Claude Code `quick_reply_v1`)
    rewind?: boolean // cuts a session's conversation before a turn, for an edit from a message
    rewindFiles?: boolean // that cut also takes back the files the agent changed since
    branches?: boolean // browses and switches native conversation branches inside one session
    additionalDirectories?: boolean // grants additional project directories outside cwd
    reports: boolean // plan limits from its own report (`/usage`, `/status`)
    context: boolean // what fills the context from its own report (`/context`)
    liveContext: boolean // what fills the context from its connection through a running turn
    contextEstimates?: boolean
    account: boolean // names its account through `_auth/status_update` as it starts
    authStatus?: boolean // supports ACP's draft `auth/status`
    mcpHttp: boolean | null // MCP servers over HTTP: from `initialize` or the one remembered
    prompt: PromptCapabilities | null // what a prompt may carry; null until the agent has started
  }
}

/** ACP's `promptCapabilities`: the content a prompt may carry besides text and links. */
export interface PromptCapabilities {
  image: boolean
  audio: boolean
  embeddedContext: boolean
  /** Accepts embedded binary media resources (`application/pdf`, `video/*`, `audio/*`), e.g. agy 1.5.27+. */
  embeddedMedia?: boolean
}

/**
 * What New session shows for an agent before a session exists, since ACP lists the options only in
 * answer to `session/new`. See config options in the session model.
 */
export interface AgentOptions {
  agentId: AgentId
  config: ConfigOption[] // from the agent's last `session/new`, at the agent's own values
  levels: Record<string, ConfigOption> // the `thought_level` option each model offered, by model
  /** 已观测到不提供 `thought_level` 的模型值列表，避免回退显示默认模型的思考等级。 */
  noLevels?: string[]
  /** 每个模型对应的速度档位选项（如 Codex 的 `fast-mode` 开关或 `service-tier` 分段选择），按模型值索引。 */
  speeds?: Record<string, ConfigOption>
  /** 已观测到不提供速度档位的模型值列表，避免回退显示默认模型的速度选项。 */
  noSpeeds?: string[]
  remembered: Record<string, string | boolean> // the user's last values, by option id
  /** Last manually chosen `thought_level` value per model (keyed by model value or encoded provider choice). */
  rememberedEfforts?: Record<string, string>
  // The agent's own values in each folder, by `pathKey`, as its last `session/new` there gave them.
  defaults?: Record<string, Record<string, string | boolean>>
  observedAt: number
  provisional?: boolean // from a loaded or resumed session, so not the agent's own defaults
  // The models the user pinned to the top of its model menu, by value, in the order pinned.
  pinned?: string[]
  // The models its sessions last started on or switched to, by value, the latest first.
  recent?: string[]
  // Models the agent's program names that `config` lacks, by their ids there: Cursor lists them only
  // once a session is opened. `passedModels` are those a session was opened without.
  newModels?: string[]
  passedModels?: string[]
  // The permission mode its new sessions start in, from the host's settings: sent with the
  // options, never stored with them.
  startMode?: string
}

/** How many models an agent's model menu may have pinned, all of them in its main list. */
export const MAX_PINNED_MODELS = 8
/** The most a host takes that does not say how many, as `HostInfo.maxPinnedModels` does. */
export const LEGACY_MAX_PINNED_MODELS = 4
/**
 * The pins to keep when a client sets `models` as the whole list. One that knows of only
 * `LEGACY_MAX_PINNED_MODELS` shows no more than that and sends back just those, so the pins past
 * them stay, after the ones it sent. An empty list clears them all.
 */
export function mergePinnedModels(pinned: readonly string[], models: readonly string[]): string[] {
  const sent = new Set(models)
  if (sent.size === 0 || sent.size > LEGACY_MAX_PINNED_MODELS) return [...sent]
  return [...new Set([...sent, ...pinned.slice(LEGACY_MAX_PINNED_MODELS)])]
}
/**
 * `pinned` with the models `order` names in that order, in the places they held between them. A pin
 * `order` leaves out keeps its place, and a model that is no pin is not added.
 */
export function reorderPinnedModels(pinned: readonly string[], order: readonly string[]): string[] {
  const moved = [...new Set(order)].filter((model) => pinned.includes(model))
  const moving = new Set(moved)
  let next = 0
  return pinned.map((model) => (moving.has(model) ? moved[next++]! : model))
}

/** How many of an agent's recently used models the host keeps. */
export const MAX_RECENT_MODELS = 8

/** An agent's page in Settings › Agents: what its status leaves out, read when the page opens. */
export interface AgentDetails {
  /** The CLI an adapter runs, such as Claude Code inside its ACP adapter; null for the others. */
  cliVersion: string | null
  config: AgentConfigItem[]
  /** Read-only profile, plugin, and load diagnostics for DeepSeek Harness. */
  dsh?: DshHarnessDiagnostics
}

/** One model's row of a Claude Code agent's auto-compact window setting. */
export interface ClaudeCompactRow {
  /** The model id as the settings file keys it, without a date or a context suffix. */
  model: string
  /** The name the agent lists it by; null for a model only the file names. */
  name: string | null
  /** The window in tokens the file saves for it; null when it saves none, so Claude Code picks. */
  window: number | null
}

/** The two settings a Claude Code agent's page edits, as its user settings file holds them. */
export interface ClaudeSettings {
  /** The window the file saves for every model without a row of its own; null when it has none. */
  defaultWindow: number | null
  compact: ClaudeCompactRow[]
  /** The file's `promptCacheTtl`; null when it has none. */
  promptCacheTtl: PromptCacheTtl | null
}

/** One change to those settings; a null value removes the key, and a null model means all. */
export type ClaudeSettingChange =
  | { setting: 'autoCompactWindow'; model: string | null; value: number | null }
  | { setting: 'promptCacheTtl'; value: PromptCacheTtl | null }

/** One model's row of an agent's auto-compact setting. */
export interface AutoCompactRow {
  /** The model as the harness's file keys it. */
  model: string
  /** The name the agent lists it by; null for a model only the file names. */
  name: string | null
  /** The value in the setting's unit; null when the file holds none, so the harness picks. */
  value: number | null
  /** What the file holds when it is no number of the unit, shown as written. */
  other: string | null
}

/** When an agent's harness compacts on its own, as its configuration holds it, in its own unit. */
export interface AutoCompactSettings {
  unit: CompactUnit
  /** The range a value is written in: tokens, or a whole percent for `percent`. */
  min: number
  max: number
  /** The value for every model without a row of its own; null when none is set. */
  all: number | null
  allOther: string | null
  /** A row per model for a harness that sets one per model; null when it sets one for all. */
  models: AutoCompactRow[] | null
  /** The file the value is kept in; null when the harness writes its own configuration. */
  file: string | null
}

/** One change; a null value removes the key, so the harness picks, and a null model means all. */
export interface AutoCompactChange {
  model: string | null
  value: number | null
}

/** What a Codebuddy Code agent's page edits in its settings file, and what overrides it. */
export interface CodebuddySettings {
  /**
   * The site the file names; `automatic` when it names none, so the agent follows its sign-in,
   * and `other` for a deployment Settings does not offer, whose value is `otherSite`.
   */
  site: CodebuddySite | 'automatic' | 'other'
  otherSite: string | null
  /** Shell variables set where the agent runs that win over these settings. */
  shellOverrides: CodebuddyShellOverride[]
}

/** The site to write; `automatic` removes the key. */
export type CodebuddySiteChange = { site: CodebuddySite | 'automatic' }

/** A place the agent reads its own configuration from, in the order Settings lists them. */
export interface AgentConfigItem {
  id: 'folder' | 'settings' | 'instructions'
  path: string
  exists: boolean
  env: string | null // the variable that moved it, such as CLAUDE_CONFIG_DIR; null at the default
  chosen: boolean // the agent's own folder, set by Kettu, whose env is then null
}

/** Kettu 内置 MCP 工具在市场详情页上的能力分组。 */
export type McpToolGroup = KettuBuiltinGroup | 'plugins'

export interface McpToolSummary {
  name: string
  description: string
  group: McpToolGroup
  /** It waits for the user's answer in the session before it acts. */
  asks: boolean
  /** 工具声明序列化为 JSON 后的 UTF-8 字节数（与第三方 MCP 同口径），旧宿主可缺省。 */
  bytes?: number
  /** 当前是否被主机全局配置关闭（整组关闭或单工具关闭），旧宿主可缺省。 */
  off?: boolean
  /** 是否标记为 Claude Code 首轮预加载（anthropic/alwaysLoad）。 */
  alwaysLoad?: boolean
  /** 是否属于 Antigravity 核心直出工具清单（CORE_TOOLS）。 */
  core?: boolean
  /** 是否在全量声明型 Agent 中折叠至网关后（TIERED_TOOLS）。 */
  tiered?: boolean
  /** 是否带有只读标注（annotations.readOnlyHint）。 */
  readOnly?: boolean
  /** 协议基础设施工具（如 read_kettu_guide、list_skills、suggest_next_message），随上层开关自动显隐不可单独关闭。 */
  locked?: boolean
}

/** What the publish page asks a lightweight model to write for a listing; nothing is saved. */
export type ListingWriteRequest =
  | {
      task: 'category'
      /** The folder on the host, whose files the model reads for context. */
      path: string
      name: string
      description: string
      /** Category slugs to pick one from. */
      categories: string[]
    }
  | {
      task: 'readme'
      path: string
      name: string
      description: string
      /** The language to write it in. */
      language: string
    }

/** What a lightweight model wrote for a listing: only the parts its task asked for are set. */
export interface ListingWritten {
  category: string | null
  readme: string | null
}

/**
 * A folder checked for Marketplace › Published's From a folder: what the confirmation shows, as a
 * session's card does, and what keeps it from being published. `ask` is null when the folder is
 * nothing Kettu can publish.
 */
export interface PublishPlan {
  ask: MarketPublishAsk | null
  /** The longer text the folder gave for the listing's about, when its one line is shorter. */
  about?: string
  /**
   * The listing's text as the folder gives it, by language, with what keeps a first publish back
   * (`issues`) and the interface languages it leaves to machine translation.
   */
  listing?: PublishListingFacts
  /** Whether a first publish takes screenshots; hosts before 0.1.105 leave it out. */
  takesScreenshots?: boolean
  /** The files name no version, so the publisher picks the number of a new one. */
  picksVersion?: boolean
  /** A skill's `SKILL.md` as it reads, unless it is too long to show. */
  skillFile?: string
  problems: MarketProblem[]
  /** The folder is a plugin of this harness, which converts into a Kettu plugin. */
  convertible?: ConvertFrom
  /** Multi-package root folder or GitHub repo: valid publishable subpackages to choose from. */
  candidates?: PublishCandidate[]
  /** Managed temp folder staged from a GitHub snapshot or `.zip` archive; passed to `publishFolder`. */
  stagedPath?: string
  /** Human-readable origin label for staged snapshots (e.g. `github.com/owner/repo@a4f91c2`). */
  sourceLabel?: string
  /** GitHub repository metadata when checked via `market.checkGithubPublish`. */
  github?: {
    owner: string
    repo: string
    ref: string | null
    commit: string | null
    canonicalUrl: string
    subpath: string
    /** The release's tag, when the address was one's page or the listing follows releases. */
    tag?: string
    /** What stands between the account and publishing the repository, when the service can say. */
    access?: GithubAccess
    /** What new versions will follow, when the service can bring them. */
    follow?: SourceFollow
  }
  /** Where the repository gave each field. */
  origins?: ListingOrigins
  /**
   * The repository's READMEs the page shows but does not edit, by language: those in other
   * languages, and under '' the original when it is longer than `about` may be.
   */
  readmes?: Record<string, string>
}

/** For Marketplace › Installed: Kettu's own server, and where each agent keeps its own servers. */
export interface McpStatus {
  servers: {
    name: string // as agents know it: kettu
    title: string // Kettu
    builtIn: boolean // Kettu's own; the only server today
    running: boolean // it listens on 127.0.0.1
    error: string | null // why it does not, from its last try
    tools: McpToolSummary[] // as tools/list answers them, first sentence each
  }[]
  places: {
    agentId: AgentId // each agent that keeps MCP servers of its own in a file, in catalog order
    path: string // that file, found as the agent finds it
    exists: boolean
    env: string | null // the variable that moved it, such as CLAUDE_CONFIG_DIR; null at the default
    chosen: boolean // in the agent's own folder, set by Kettu, whose env is then null
    project: string // a project's own file, relative to its folder, such as .mcp.json
    listCommand: string | null // what lists them with their status in a session, /mcp, or null
  }[]
  /** 对外开放给本机其他 Agent 的 Kettu 内置 MCP 实时状态与连接信息。 */
  external?: ExternalMcpStatus
  /** What runs `kettu agents` here; null when this build has no command line, absent from older hosts. */
  cli?: CliAgentsCommand | null
}

/** Where the agent environment came from, for Settings › Agents. */
/** The GitHub star prompt as this host keeps it. */
export interface GitHubStarState {
  /** Whether gh can star here; null until it has been asked, when a click tries it anyway. */
  gh: boolean | null
  starred: boolean
  /** The one-time card over the account row shows. */
  card: boolean
  /** New session's line shows. */
  line: boolean
}

export interface EnvironmentInfo {
  source: 'pending' | 'login-shell' | 'inherited' | 'fallback'
  shell: string | null
  resolvedAt: number | null
  durationMs: number | null
  warning: string | null // why it fell back, or a note such as the Windows PATH hint
  /** The last read failed, for the reason in `warning`. Hosts before 0.1.104 leave it out. */
  readFailed?: boolean
  nodeVersion: string | null
  npmPath: string | null
}

import type {
  HostPinScope,
  PinnedProjectSortMode,
  PinnedSessionSortMode,
  SessionPinScope,
  SessionSortMode,
} from './pin-types'
export * from './pin-types'

export interface Project {
  path: string
  name: string
  /** True when `name` is a user-defined display name rather than the folder basename. */
  customName?: true
  /** Custom sidebar icon (built-in icon with optional color, emoji, or cached image). Absent for the default folder. */
  icon?: ProjectIcon
  /**
   * All associated source folders for the project, starting with `path`, when the project has
   * additional source folders. Absent for single-folder projects and on older hosts.
   */
  folders?: string[]
  /** Subset of `folders` whose directories do not currently exist on disk (absent when none). */
  missingFolders?: string[]
  missing: boolean // the folder no longer exists
  lastOpenedAt: number
  /** Most recent conversation or workflow task activity timestamp (ms), including archived items. */
  lastActivityAt?: number
  pinnedAt?: number | null // absent on hosts that do not support project pins
  /** `'sidebar'` when pinned globally in Pinned; absent when unpinned or pinned on its computer. */
  pinScope?: 'sidebar'
  archivedAt?: number | null // absent on hosts that do not support project archiving
  // Its place in the host's order: null until the user moves a project there, absent on hosts
  // that cannot reorder projects. `projects.list` already gives them in this order.
  order?: number | null
  /** Optional sidebar project group ID on this host (omitted when ungrouped). */
  groupId?: string
  /** How this project's sessions and tasks are ordered; absent on hosts that lack session sorting. */
  sessionSort?: SessionSortMode
  /** Ordered row IDs (sessions and tasks) kept for `custom` sort (absent until custom-ordered). */
  sessionOrder?: string[]
  /**
   * The project folder, the repositories found inside it and the added folders, each once; the
   * project's repositories are the ones with `git`. Absent on older hosts and until the host has
   * looked, which a client treats as a project of one repository.
   */
  repositories?: ProjectRepository[]
  /** Relative paths of discovered repositories excluded by the user (absent when none). */
  ignoreRepositories?: string[]
  /**
   * External folders listed by `.code-workspace` files in the project folder that exist on disk
   * and are not yet added to the project. Suggested only; never auto-authorized.
   */
  suggestedFolders?: SuggestedFolder[]
  /** 项目级自定义一键脚本列表，按用户配置的顺序展示（未配置时省略）。 */
  scripts?: ProjectScript[]
  /** Project-level override for new sessions' default workspace; omitted when inheriting global. */
  worktreeDefault?: 'local' | 'worktree'
  /** Project-level default repositories for multi-repo worktrees; omitted when using the default <= 8 rule. */
  worktreeRepositories?: 'all' | string[]
  /** Bots may work on the current branch here when they ask to; absent when off and on older hosts. */
  botsOnCurrentBranch?: true
}

/** One external folder suggested by a `.code-workspace` file in the project folder. */
export interface SuggestedFolder {
  path: string // absolute
  name: string // workspace entry label or folder basename
}

/** One folder of a project's repository list. */
export interface ProjectRepository {
  path: string // absolute
  name: string // the folder's name
  source: ProjectRepositorySource
  git: boolean // false for a project folder or an added folder that is no repository
  missing?: true
}

/** Progress snapshot emitted while an on-demand deep repository scan runs for a project. */
export interface ProjectDeepScanProgress {
  path: string
  scanId: string
  scannedDirs: number
  maxDirs: number
  foundCount: number
  currentDepth: number
  maxDepth: number
  done?: boolean
}

/** Summary returned when an on-demand deep repository scan finishes or is cancelled. */
export interface ProjectDeepScanResult {
  project: Project
  scannedDirs: number
  maxDirs: number
  maxDepth: number
  /** Absolute paths of newly remembered repositories added by this scan. */
  added: string[]
  /** Total valid repositories discovered within the scan bounds. */
  foundCount: number
  truncated: boolean
  cancelled: boolean
}

/** Summary returned when a user manually chooses a Git repository folder inside a project. */
export interface ProjectAddRepositoryResult {
  project: Project
  /** Canonical absolute path of the selected repository root. */
  repositoryPath: string
  /** True when the repository was already known in the project's repository list. */
  alreadyPresent: boolean
}

export type SessionAttention = 'none' | 'permission' | 'unread' | 'error'

/**
 * The `reason` in the `data` of the `not_found` that `sessions.create` fails with when its new
 * session was deleted, or its project removed, while it started: nothing is left to show.
 */
export const REMOVED_WHILE_STARTING = 'removed_while_starting'

/**
 * The `reason` in the `data` of the `not_found` that `permissions.respond` and
 * `browser.answerOrigin` and `computer.answerApp` fail with when another window or device answered
 * first; `device` there is
 * the one that did, null for a host's window.
 */
export const ALREADY_ANSWERED = 'already_answered'

/**
 * The `reason` in the `data` of the `not_found` a queued message's requests fail with when it was
 * sent or taken out already; hosts before it answer with a bare `not_found`.
 */
export const NOT_QUEUED = 'not_queued'

/** A message the host kept to give back, to a session's composer or New session's (null). */
export interface ReturnedMessage {
  sessionId: string | null
  content: UserContent[]
}

/** One of a session's pull requests for its sidebar row; `state` null until gh has answered. */
export interface SessionPullRequest {
  url: string
  owner: string
  repo: string
  number: number
  state: PullRequestState | null
  failing: boolean // an open one has a failing check
}

import type {
  AutoArchiveSummaryPayload,
  SessionAutoArchived,
  SessionSendParams,
} from './session-auto-archive'
export type { SessionAutoArchived } from './session-auto-archive'
export interface SessionSummary {
  id: string
  agentId: AgentId
  /** The agent, model and level the user chose, while another agent has the session after a limit. */
  home?: SessionHome
  projectPath: string
  /** Primary path of the owning project when `projectPath` is one of its additional source folders. */
  projectOwner?: string
  /** Authorized directory snapshot captured when this session was created (omitted for single-folder sessions). */
  folders?: string[]
  scratch: boolean // started with No project: projectPath is its own scratch folder
  title: string | null
  status: SessionStatus
  /** 会话当前或最近一次失败的具体错误信息（仅存在错误时提供，旧版本宿主可能省略）。 */
  error?: string | null
  attention: SessionAttention
  // The user marked it unread, which lasts until they open it again. `attention` still names a wait
  // or a failure first; absent otherwise and from older hosts
  manualUnread?: true
  /** A card about a folder's own settings waits in it, or only below, in one started from it. */
  folderAsk?: 'here' | 'below'
  // What waits for the user in this session alone: its requests, and on newer hosts its workflow
  // suggestions that wait for an answer, until answered or the session's next turn starts
  permissionCount: number
  /**
   * Bot 工作会话（`bot_work`）中不经 Bot 接管或上报、须由用户直接就地处理的等待项数量
   * （如浏览器站点授权、应用/设备/界面授权、控制交接、决策/GenUI 卡片或工作流建议）；仅在值大于 0 时提供。
   */
  directPermissionCount?: number
  createdAt: number
  updatedAt: number
  parentId: string | null
  origin: 'user' | 'subagent' | 'routine' | 'task' | 'bot_main' | 'bot_work'
  routine: RoutineRef | null // a routine's run, listed under its routine rather than its project
  task?: SessionTaskRef | null // a workflow step's session, listed under its task; absent from older hosts
  bot?: BotSessionRef | null // Owning Bot metadata for bot_main and bot_work sessions
  missingBotTools?: string[] // The sending Bot's skills and servers this computer does not have
  /** A chat kept here, archived and read-only, whose Bot lives on another computer now. */
  botMoved?: true
  /** A webhook's work session whose permissions the owner never changed, so its calls may go on in it. */
  botOutsideOnly?: true
  /** A webhook's work session whose computer runs each call at that call's own level. */
  botOutsideTurns?: true
  /** Webhook calls the session took but never ran, by delivery id, the latest last. */
  botDroppedCalls?: string[]
  /** Set on a side chat and its subagents, sent in `session.side` and in no list of sessions. */
  side?: SideSession | null
  description: string | null // a subagent's purpose, as its parent described it
  missing: boolean // a subagent the parent's replay did not mention
  branch: string | null // the branch checked out when its last turn ended
  pr: { number: number; state: PullRequestState; url: string } | null
  prs?: SessionPullRequest[] // opened in it, then its branch's; absent from older hosts
  dismissedReferences?: string[] // GitHub PR/issue/stack URLs manually detached from this session
  cache: PromptCache | null // the main thread's prompt cache as its last turn or request left it
  model: string | null // the model option then, for an estimate of the cache's lifetime
  /** Confirmed active reasoning effort of this session; null when unsupported or unconfirmed, absent on older hosts. */
  effort?: string | null
  /** 会话选用的第三方模型服务商；为 null 或缺省表示走默认透传或官方登录。 */
  provider?: SessionProviderView | null
  pinnedAt: number | null // when the user pinned it; a top-level session only
  pinScope?: SessionPinScope // 'project' top of project/No project; omitted/'global' on its computer; 'sidebar' global Pinned
  archivedAt: number | null // when the user archived it; off the sidebar while set
  autoArchived?: SessionAutoArchived | null
  acpSessionId: string | null // the harness's own id for it, which its CLI resumes; null until known
  /** Set on untouched bot_main sessions that have no conversation content yet. */
  empty?: true
  prepared?: PreparedInfo // a prepared session, outside the index until its first message
  worktree?: SessionWorktree // the worktree it works in; absent when it works in projectPath
  /** True when imported from an external Git worktree that Kettu never auto-cleans. */
  externalWorktree?: true
  /** Import metadata (tier, original tool history marker, source harness); absent on non-imported sessions. */
  importInfo?: SessionImportInfo | null
  agentWorktree?: { path: string; branch: string | null } // one its agent made for this subagent
  // Its latest plan's progress; null without one and for a closed session; absent from older hosts
  plan?: PlanProgress | null
  // When its running turn started; null between turns; absent from older hosts
  turnStartedAt?: number | null
  // The tool its running turn calls now; null while none runs; absent from older hosts
  activity?: SessionActivity | null
  // What its running turn does now, as the thread's nine dots act it out; null between turns;
  // absent from older hosts
  phase?: TurnPhase['phase'] | null
  // Live model-wait / stream-retry progress when the running turn waits silently or retries;
  // null otherwise; absent from older hosts
  modelWait?: TurnWaitState | null
  // How its last turn ended; null while a turn runs and before any ended; absent from older hosts
  lastTurn?: LastTurn | null
  // When the user last wrote in it themselves, starting a turn or joining one, by its computer's
  // clock: after `lastTurn.endedAt`, the running turn is theirs; null when they never did; absent
  // from hosts before 0.1.104
  userTurnAt?: number | null
  // Background work currently running for this session (between turns and during active turns);
  // null when nothing runs in the background; absent from older hosts
  stillRunning?: StillRunning | null
  // A restart of its agent the user asked for that waits or is under way; absent otherwise
  restart?: SessionRestartState
  // Set on a Bot's session between turns while sub-sessions it started, its subagents or reports
  // owed to it still run, so its work is not done yet; absent otherwise and from older hosts
  workPending?: true
  // When a Bot's work session for another computer last reported its change ready to deliver,
  // which that computer then reads; absent otherwise and from older hosts
  botDeliveryAt?: number
  // When the user last sent a Bot's work for another computer on, by its clock, so it runs again
  botResumedAt?: number
  // Set once the user looked at a Bot's work session after its last change
  botSeen?: true
  // Set when a restart, update or crash cut off a running turn; absent from older hosts
  interrupted?: SessionInterrupted | null
  /** 活跃或历史 Swarm 协同的轻量徽标摘要；非 Swarm 会话缺省或为 null。 */
  swarm?: SwarmBadgeSummary | null
  /** Active or paused native harness goal (e.g. Kimi Code); absent or null when none. */
  goal?: SessionGoal | null
}

/**
 * Whether a session shows as failed. One that could not start stays failed until it is retried,
 * but once the failure was seen the user's own unread mark shows instead.
 */
export function showsFailure(
  summary: Pick<SessionSummary, 'status' | 'attention' | 'manualUnread'>,
): boolean {
  if (summary.attention === 'error') return true
  return (
    summary.status === 'failed' &&
    !(summary.manualUnread === true && summary.attention === 'unread')
  )
}

/**
 * What a session's agent currently runs in the background, by its own reports: the background
 * tasks the session board lists and the subagents at work. Agents that list no tasks count
 * subagents alone, or mark `unnamed` when idle-waiting on background work without listed commands
 * or sub-agents (such as scheduled timers).
 */
export interface StillRunning {
  commands: number
  subagents: number
  /** Running monitors (e.g. timeout-watched commands). Optional for older hosts. */
  monitors?: number
  /** Running workflows, counted under `commands` by older hosts. */
  workflows?: number
  /** Waiting scheduled timers or recurring crons. Optional for older hosts. */
  scheduled?: number
  /** Earliest next trigger time (epoch ms) across waiting scheduled jobs, when known. */
  nextScheduledAt?: number
  /** The agent starts a turn of its own to report once that work ends. */
  reportsBack: boolean
  /** Background work without a listed command or sub-agent (e.g. a timer or internal task). */
  unnamed?: boolean
}

/**
 * Whether a session is idle-waiting on background work while its underlying prompt stays open
 * (e.g. Antigravity holding `session/prompt` open for sub-agents, background commands, or timers).
 */
export function isWaitingBackground(summary: Pick<SessionSummary, 'status' | 'phase'>): boolean {
  return summary.status === 'running' && summary.phase === 'waiting_background'
}

/**
 * How many tasks a session left running once its turn ended, as its notification counts them.
 * Schedules are not counted: a recurring one never ends.
 */
export function backgroundTaskCount(still: StillRunning | null | undefined): number {
  if (!still) return 0
  return still.commands + still.subagents + (still.monitors ?? 0) + (still.workflows ?? 0)
}

/** Whether a session's reply is in but its background work goes on, so it is not done yet. */
export function repliedWithBackgroundWork(
  summary: Pick<SessionSummary, 'status' | 'phase' | 'stillRunning'>,
): boolean {
  if (isActivelyRunning(summary)) return false
  if (backgroundTaskCount(summary.stillRunning) > 0) return true
  return summary.stillRunning !== null && isWaitingBackground(summary)
}

/**
 * Unified classification of a session's post-turn background state: actively executing work
 * (`'running'`), waiting-for-time scheduled jobs only (`'scheduled'`), or idle (`'none'`).
 */
export function sessionBackgroundWorkState(
  summary: Pick<SessionSummary, 'status' | 'phase' | 'stillRunning'>,
): BackgroundWorkState {
  if (summary.stillRunning != null) return backgroundWorkState(summary.stillRunning)
  if (summary.stillRunning === null) return 'none'
  return isWaitingBackground(summary) ? 'running' : 'none'
}

/**
 * Whether a session currently has actively executing background work (non-daemon commands,
 * sub-agents, monitors, workflows, or an unnamed wait). Waiting scheduled timers/crons alone
 * return false here; use `sessionBackgroundWorkState` to distinguish `'scheduled'` from `'none'`.
 */
export function hasActiveBackgroundWork(
  summary: Pick<SessionSummary, 'status' | 'phase' | 'stillRunning'>,
): boolean {
  return sessionBackgroundWorkState(summary) === 'running'
}

/**
 * Whether a session is actively running a turn (as opposed to idle or only waiting on background
 * work).
 */
export function isActivelyRunning(summary: Pick<SessionSummary, 'status' | 'phase'>): boolean {
  return (
    summary.status === 'awaiting_permission' ||
    (summary.status === 'running' && summary.phase !== 'waiting_background')
  )
}

import type { ContinuePausedInfo } from './continue-paused'
export {
  CONTINUE_PAUSED_REASONS,
  isContinuePausedInfo,
  isContinuePausedReason,
  sanitizeContinuePaused,
  type ContinuePausedInfo,
  type ContinuePausedReason,
} from './continue-paused'

/**
 * How a session's last turn ended. `failed` and `limit` are turns that ended with an error, the
 * latter refused by a used-up plan limit window; the others are the agent's own stop reasons.
 */
export interface LastTurn {
  reason: StopReason | 'failed' | 'limit'
  /** True when the user explicitly stopped this turn (Stop / Esc) rather than a system abort. */
  cancelledByUser?: true
  /** When it ended, in ms since the epoch. */
  endedAt: number
  /** How long the turn worked, in ms, when known. */
  workedMs?: number
  /** Count of files modified during the turn, when known. */
  changedFiles?: number
  /** Plain one-line reply summary for completed turns, when available. */
  summary?: string
  /** Process exit code extracted from a failed turn, when known. */
  exitCode?: number
  /** The error's first line, for `failed` and `limit`. */
  error?: string
  /** Allowlisted structured failure category when the turn failed, if reliably classified. */
  failureReason?: SessionFailureReason
  /** Explicit-source epoch ms when retrying is expected to succeed, for classified failures. */
  retryAt?: number
  /** The window that stopped it, for `limit`. */
  limit?: LastTurnLimit
  /**
   * When Kettu sends the session a message to carry on once the window has reset, in ms since the
   * epoch; null once the user chose not to or Kettu paused auto-continue, absent when none is
   * planned.
   */
  continuesAt?: number | null
  /** Agent that will carry the session on at `continuesAt` when it differs from the current one. */
  continuesBy?: AgentId
  /**
   * Structured reason why Kettu paused automatic continue instead of scheduling it (for example,
   * when prompt cache expiry on a heavy context is guaranteed by reset time).
   */
  continuePaused?: ContinuePausedInfo
}

export interface LastTurnLimit {
  window: PlanLimit['window']
  /** The window's name, such as "5-hour". */
  label: string
  /** The account as the agent names it, or the agent's name without one. */
  account: string
  /** When the window resets, in ms since the epoch; null when unknown. */
  resetsAt: number | null
}

/**
 * What ending a session's agent stops: its turn, what waits for the user's answer and what it runs
 * in the background. Its subagents count with it; the commands of its terminals are not here.
 */
export interface RunningWork extends BackgroundWork {
  sessionId: string
  agentId: AgentId
  title: string | null
  turn: boolean
  /** Requests waiting for the user: approvals, questions, plan approvals and MCP requests. */
  waiting: number
}

/** Live or stored usage of one session, for rolling up a session family. */
export interface SessionUsageItem {
  sessionId: string
  usage: SessionUsage | null
}

export type { SideChatAgent, SideChatAskResult, SideChatImageInput } from './side-sessions'

/** An agent the lightweight tasks' model may be pinned to: one that can ask in a hidden session. */
export interface LightAgent {
  agentId: AgentId
  name: string
}

/** Availability status of a delegation target agent on this host, matching `list_agents`. */
export type DelegateAgentStatus = 'ready' | 'needs_sign_in' | 'installing' | 'failed'

/** Why a session cannot manually delegate tasks to another agent. */
export type DelegateUnavailableReason =
  'not_user_session' | 'nested_session' | 'archived' | 'project_archived'

/** A permission mode a delegated child session can start in under #2727 rules. */
export interface DelegateModeOption {
  id: string
  name: string
  description: string
}

/** An agent on the session's host that the user can manually delegate a task to. */
export interface DelegateTargetAgent {
  id: AgentId
  name: string
  harnessId: HarnessId
  harnessName: string
  isCurrent: boolean
  status: DelegateAgentStatus
  /** Permission modes allowed by #2727 for this parent session; empty for unranked harnesses. */
  modes: DelegateModeOption[]
  /** Default mode the delegated child inherits under #2727; null for unranked harnesses. */
  inheritedMode: { id: string; name: string } | null
}

/** Available delegation targets and eligibility for a parent session on this host. */
export interface DelegateAgentsResult {
  canDelegate: boolean
  reason?: DelegateUnavailableReason
  agents: DelegateTargetAgent[]
}

/** Parameters for recording a user-initiated cross-host delegation or its outcome in an origin session. */
export interface RemoteDelegationRecordParams {
  sessionId: string
  delegationId: string
  phase: RemoteDelegationPhase
  targetHostId: string | null
  targetHostName: string
  targetHostPlatform?: string
  targetSessionId: string
  targetProjectPath: string | null
  targetProjectName: string | null
  targetAgentId: AgentId
  targetAgentName: string
  targetTitle: string
  promptPreview?: string
  outcome?: RemoteDelegationOutcome
  summary?: string
  error?: string
  at?: number
}

/**
 * The tool call a session's main thread runs now, as its summary carries it: the latest one to
 * start of those still running. It changes when a call starts or ends, not with its output.
 */
export interface SessionActivity {
  /** The call's entry in the thread. */
  entryId: string
  toolKind: ToolKind
  title: string
  /** Its key argument: a command's first line, a file's path, a search's words or an address. */
  detail: string | null
  /** When the call started, in ms since the epoch. */
  startedAt: number
}

/** How far a session's latest plan got, as its summary carries it. */
export interface PlanProgress {
  done: number
  total: number
  /** The step in progress, by its index from 0, and the first line of its text; null for none. */
  current: { index: number; text: string } | null
  /** 最近一个已完成步骤的序号与首行摘要，用于全部完成或推进中呈现步骤轨迹。 */
  lastCompleted?: { index: number; text: string } | null
}

/** What a session made, read from its stored thread for its card in the sidebar. */
export interface SessionOutputs {
  /** The artifacts its turns wrote and did not delete, by their latest write, latest first. */
  artifacts: { id: string; title: string }[]
  /** The github.com pull requests and issues its replies link, canonical, latest first. */
  references: string[]
  /** The start of its last reply, in Markdown. */
  reply: string | null
  /** How long its last ended turn took, in ms. */
  turnMs: number | null
  /** Its latest plan's items; absent from older hosts. */
  plan?: PlanItem[] | null
  /** When its running turn started; absent from older hosts. */
  turnStartedAt?: number | null
}

/**
 * Why a prepared session starts with another value than the one chosen: the agent does not offer
 * it, refused it, or a change outside Kettu replaced a remembered one. Names, not values.
 */
export interface StartNotice {
  reason: 'not_offered' | 'refused' | 'replaced'
  optionId: string
  category: ConfigOption['category']
  option: string
  type: 'select' | 'boolean'
  wanted: string | boolean
  actual: string | boolean | null // null when the session has no such option
}

/** One of Kettu's commands that a file holds, a plugin's or the user's own. */
export interface KettuCommand {
  /** The command's own name, as its file names it. */
  name: string
  description: string
  /** The arguments it takes, as `<file> [focus]`. */
  inputHint?: string
  origin: CommandOrigin
}

/** What a role suggests for the session it starts; each is a hint the person starting it may change. */
export interface RoleSuggests {
  /** An agent's id, or a harness's id for the first agent of that harness. */
  agent?: string
  /** A model's id or name as the agent lists it. */
  model?: string
  effort?: string
}

/** One of Kettu's roles that a file holds, a plugin's or the user's own. */
export type { EditableKettuRole, KettuRole, RoleNeeds, SaveKettuRoleParams }

/**
 * What only a prepared session carries: New session shows its options and slash commands before
 * the first message.
 */
export interface PreparedInfo {
  config: ConfigOption[]
  /** The slash commands its agent reported; absent from older hosts. */
  commands?: SlashCommand[]
  notices: StartNotice[]
  openedAt: number
}

export interface ImportableSession {
  acpSessionId: string
  title: string | null
  updatedAt: string | null
  imported: boolean // already in the session index
  /** Original working directory the agent recorded for this session, when known. */
  cwd?: string | null
  /** Kettu project path this session is already imported under, when already in Kettu. */
  importedProjectPath?: string | null
  /** Its prompt cache as its last request left it, for a Claude Code session used in the last hour. */
  cache?: PromptCache | null
  /** A Claude Code process outside Kettu, such as a terminal, still has it open. */
  held?: boolean
  /** Harness that produced this session. */
  harnessId?: HarnessId
  /** Creation timestamp (ISO 8601) when available from disk metadata. */
  createdAt?: string | null
  /** Short first-prompt snippet read from disk metadata when available. */
  firstPrompt?: string | null
  /** Model identifier recorded for the session, when known. */
  model?: string | null
  /** Estimated message count when known from local disk metadata. */
  messageCount?: number | null
  /** Discovered config directory for this session, when applicable. */
  configDir?: string | null
  /** Canonical config directory key used for deduplication. */
  canonicalConfigDir?: string
  /** True when the session belongs to an unregistered isolated CLI config directory. */
  unregisteredConfigDir?: boolean
  /** Main repository root when `cwd` is an external linked Git worktree. */
  attributedProjectPath?: string | null
  /** Linked worktree root when `externalWorktree` is true. */
  worktreePath?: string | null
  /** Git branch name read read-only from `.git`, when known. */
  worktreeBranch?: string | null
  /** True when `cwd` resides in an external linked Git worktree. */
  externalWorktree?: boolean
  /** Recommended import tier (`native`, `resumable`, or `replica`). */
  tier?: SessionImportTier
  /** True when earlier transcript history stays in the original tool (Tier B). */
  historyInOriginalTool?: boolean
  /** Remote session ID when distinct from `acpSessionId` (for example ZCode `zcodeSid`). */
  remoteSessionId?: string | null
  /** Discovery channel that produced this entry (`disk`, `protocol`, or `merged`). */
  channel?: SessionDiscoveryChannel
  /** Canonical cross-source deduplication key `(harnessId, canonicalConfigDir, nativeSessionId)`. */
  dedupeKey?: string
  /** True when the recorded `cwd` no longer exists on disk. */
  cwdMissing?: boolean
}

export interface TrafficRecord {
  at: number
  direction: 'in' | 'out'
  method: string | null
  size: number
  message: unknown
}

export interface AgentDiagnostics {
  status: AgentStatus
  capabilities: unknown
  traffic: TrafficRecord[]
  stderr: string
  events: { at: number; event: string; detail?: string }[]
  /** The installed adapter's `installed.json` and `package-lock.json`, for a package agent. */
  adapter: { installed: unknown; lock: unknown } | null
}

/**
 * The routines and, when `routines.json` could not be read, what became of it: the page says so
 * above the empty list and New routine still works.
 */
export interface RoutineList {
  routines: RoutineView[]
  problem: RoutinesProblem | null
  /** The host's IANA time zone, used when previewing legacy schedules that store none. */
  timeZone?: string
}

export interface DiagnosticsBundle {
  createdAt: number
  appVersion: string
  platform: string
  environment: { PATH: string | null; SHELL: string | null; node: string | null }
  environmentInfo: EnvironmentInfo
  agents: AgentDiagnostics[]
  sessions: SessionSummary[]
  log: {
    at: number
    level: 'info' | 'warn' | 'error'
    message: string
    data?: Record<string, unknown>
  }[]
  /** The last stderr of each MCP server instance, keys masked; absent from older hosts. */
  mcpLogs?: (McpServerLog & { server: string })[]
}

/** Optional agent/account handoff parameters consumed before re-running a failed turn on retry. */
export interface RetrySwitchAgentParams {
  agentId: AgentId
  options?: Record<string, string | boolean>
  /** Target third-party model provider; null switches explicitly back to official login. */
  provider?: SessionProviderView | null
  /** Target role reference, null to exit the current role, or undefined to keep it. */
  role?: string | null
  summarize?: boolean
  language?: string
}

/** Every request the agent host accepts, keyed by method name. */
/** `sessions.create`'s worktree choice: a new worktree cut from `base`, or an existing one by `path`. */
export type SessionCreateWorktree =
  { base: string; branch?: string; repositories?: string[] } | { path: string }

export interface HostContract
  extends
    PluginContract,
    ArtifactEditsContract,
    ArtifactCommentsContract,
    DiagramEmbedContract,
    GitDiffContract,
    GitDiscussionsContract,
    GitSwitchContract,
    GitStashContract,
    GitCommitActionContract,
    GitGraphContract,
    ExternalBotContract,
    SideContract,
    AvatarPackContract,
    CardContract,
    TemplateContract,
    BotRemoteHandoffContract {
  'agents.list': { params: void; result: AgentStatus[] }
  'agents.check': { params: { agentId?: AgentId }; result: AgentStatus[] }
  'agents.reloadEnvironment': { params: void; result: AgentStatus[] }
  // Detects again, then names the harnesses whose user program is found, in the order to add them.
  'agents.detectedPrograms': { params: void; result: HarnessId[] }
  'agents.environment': { params: void; result: EnvironmentInfo }
  'proxy.status': { params: void; result: ProxyHealthStatus }
  'proxy.test': { params: ProxyTestParams; result: ProxyTestResult }
  // Its page, when it hands one over, comes to the asking port as `agents.signInLink`. A paired
  // device may not run an agent method that opens a browser on this computer instead.
  'agents.authenticate': { params: { agentId: AgentId; methodId: string }; result: void }
  // Stops the agent's sign-in in progress, whose `agents.authenticate` then rejects.
  'agents.cancelSignIn': { params: { agentId: AgentId }; result: void }
  // Starts `agy acp --login` for an Antigravity agent and returns the Google OAuth URL.
  'agents.startAgyLogin': { params: { agentId: AgentId }; result: { url: string } }
  // Submits the authorization code or callback URL to the running `agy acp --login` process.
  'agents.finishAgyLogin': {
    params: { agentId: AgentId; code: string }
    result: { email: string | null }
  }
  // Stops an in-progress `agy acp --login` process for this agent.
  'agents.cancelAgyLogin': { params: { agentId: AgentId }; result: void }
  // Probes an existing folder for Antigravity tokens, config and sessions before adding it.
  'agents.probeAgyFolder': { params: { folder: string }; result: AgyFolderProbe }
  'agents.logout': { params: { agentId: AgentId }; result: void }
  /** Removes expired local credentials for an agent that supports explicit recovery cleanup. */
  'agents.clearCredentials': { params: { agentId: AgentId }; result: void }
  // The account a sign-in shared with the vendor's own apps was changed to outside Kettu, null when
  // the user knows it. `accept` is the changed account the user chose to go on with.
  'agents.checkSharedAccount': {
    params: { agentId: AgentId; accept?: string }
    result: { account: string | null }
  }
  'agents.providerAction': { params: AgentProviderAction; result: void }
  'agents.retry': { params: { agentId: AgentId }; result: void }
  'agents.reinstall': { params: { agentId: AgentId }; result: void }
  // Asks npm for each package agent's latest adapter and the CLI it carries.
  'agents.checkUpdates': { params: void; result: AgentStatus[] }
  // Skips the agent's current update in the sidebar's notice, until a newer one.
  'agents.skipUpdate': { params: { agentId: AgentId }; result: void }
  // Offers the skipped update in the sidebar's notice again.
  'agents.unskipUpdate': { params: { agentId: AgentId }; result: void }
  // Both resolve once the task is done or cancelled, and reject with its error.
  'agents.update': { params: { agentId: AgentId }; result: void }
  // Updates the user's own program (Claude Code, Codex, OpenCode) the way it was installed.
  'agents.updateCli': { params: { agentId: AgentId }; result: void }
  // Hands the agent's harness an API key to keep; Kettu keeps no copy and never reads it back.
  'agents.setApiKey': {
    params: { agentId: AgentId; key: string; baseUrl?: string; model?: string }
    result: void
  }
  'agents.clearApiKey': { params: { agentId: AgentId }; result: void }
  'agents.install': {
    params: { agentId: AgentId; method?: AgentInstallMethod['id'] }
    result: void
  }
  // What each way of installing the harness brings, for the install window before it runs.
  'agents.installOffer': { params: { agentId: AgentId }; result: InstallOffer }
  // Removes Kettu's copy for the harness, and its own program too when asked.
  'agents.uninstall': {
    params: { agentId: AgentId; removeProgram?: boolean }
    result: { command: string | null; error: string | null }
  }
  // Stops a running task, or clears a failed one.
  'agents.cancelTask': { params: { agentId: AgentId }; result: void }
  // Reads the options of a running agent again, in the project's folder, when they are stale.
  'agents.readOptions': { params: { agentId: AgentId; projectPath: string | null }; result: void }
  // Reads the options of an agent none are cached for, starting it if need be, before New session
  // has a folder; rejects with the reason.
  'agents.readFirstOptions': { params: { agentId: AgentId }; result: void }
  // Reads an agent's options now, however fresh the kept ones are; rejects with the reason.
  'agents.refreshOptions': { params: { agentId: AgentId }; result: OptionsRefresh }
  // Looks for kept model lists that are out of date, as after an update of an agent's program, and
  // reads only those again in the background; what changed comes with `agent.options`.
  'agents.checkOptions': { params: void; result: void }
  'agents.refreshLimits': { params: { agentId: AgentId; force?: boolean }; result: void }
  /** Spends one reset credit, which cannot be undone; `requestId` makes a retry spend no second. */
  'agents.spendReset': {
    params: { agentId: AgentId; creditId: string; requestId: string }
    result: { code: ResetSpendCode }
  }
  'agents.details': { params: { agentId: AgentId }; result: AgentDetails }
  // A Claude Code agent's auto-compact windows and prompt cache duration, read from its settings
  // file; rejects with the reason when the file cannot be read.
  'agents.claudeSettings': { params: { agentId: AgentId }; result: ClaudeSettings }
  // Writes one of them into that file and nothing else in it.
  'agents.setClaudeSetting': {
    params: { agentId: AgentId; change: ClaudeSettingChange }
    result: void
  }
  // When the agent's harness compacts, read from its configuration in the harness's own unit;
  // rejects with the reason when that cannot be read.
  'agents.autoCompact': { params: { agentId: AgentId }; result: AutoCompactSettings }
  // Writes one value there and nothing else.
  'agents.setAutoCompact': { params: { agentId: AgentId; change: AutoCompactChange }; result: void }
  // A Codebuddy Code agent's site, read from its settings file, and what overrides it; rejects
  // with the reason when the file cannot be read.
  'agents.codebuddySettings': { params: { agentId: AgentId }; result: CodebuddySettings }
  // Writes the site into that file and nothing else in it.
  'agents.setCodebuddySite': {
    params: { agentId: AgentId; change: CodebuddySiteChange }
    result: void
  }
  'agents.refreshAccount': {
    params: { agentId: AgentId; force?: boolean; afterSignIn?: boolean }
    result: void
  }
  'agents.listSessions': {
    params: { agentId: AgentId; projectPath: string; cursor?: string; allFolders?: boolean }
    result: { sessions: ImportableSession[]; nextCursor: string | null }
  }
  // The models of the gateway the agent's configuration names, and which of them its menu lists.
  // `refreshGateway` asks the gateway first: at once with `force`, else unless it just did.
  'agents.gatewayModels': { params: { agentId: AgentId }; result: AgentGatewayModels }
  'agents.refreshGateway': { params: { agentId: AgentId; force?: boolean }; result: void }
  'agents.updateGateway': { params: AgentGatewayUpdate; result: AgentGatewayModels }
  'agents.options': { params: void; result: AgentOptions[] }
  // Pins a model to the top of the agent's model menu, or unpins it; one more than the host's
  // `maxPinnedModels` is refused.
  'agents.pinModel': { params: { agentId: AgentId; model: string; pinned: boolean }; result: void }
  // Sets the agent's pins in the order given, at most the host's `maxPinnedModels`, or clears them
  // with none; older hosts lack it, as their info's `pinnedModels` says. A list of up to four leaves
  // the pins past the fourth, which older clients do not show: drop one with `agents.pinModel`. With `reorder` it only orders the pins the host
  // has, never adding or dropping one; hosts before it take `models` as the whole list, so it
  // names every pin the client knows of.
  'agents.setPinnedModels': {
    params: { agentId: AgentId; models: string[]; reorder?: boolean }
    result: void
  }
  // The agents the lightweight tasks' model may be pinned to; older hosts lack it.
  'agents.lightAgents': { params: void; result: { agents: LightAgent[] } }
  // A draft of a problem report's description, written by the agent the report is about, else the
  // one new sessions start with, from where the report was opened, the error and the host's recent
  // warnings, with the name of the agent that wrote it; a null draft when there is neither an error nor a
  // recent record to write from. `language` is the tag the user reads.
  'agents.draftReport': {
    params: {
      origin: ReportOrigin | null
      sessionId: string | null
      agentId: AgentId | null
      error: string | null
      language: string
    }
    result: { draft: string | null; agent: string | null; fallbackFrom?: string | null }
  }
  // For Marketplace › Installed: Kettu's own server and each agent's own file.
  // Neither starts an agent, and neither reads an agent's configuration file.
  'mcp.status': { params: void; result: McpStatus }
  // Listens again when Kettu's MCP server does not, then sends main its port.
  'mcp.retry': { params: void; result: McpStatus }
  // 轮换对外开放 Kettu MCP 本地 HTTP 端点的 Bearer Token，立即踢掉旧令牌会话。
  'mcp.rotateExternalToken': { params: void; result: McpStatus }
  // The Marketplace's catalog of MCP servers from the registry, cached for a day; refresh skips the
  // cache, and cached answers from it however old, unless there is none.
  'market.catalog': { params: { refresh?: boolean; cached?: boolean }; result: MarketCatalog }
  // The registry's servers whose name has `query` in it, for the Marketplace's search.
  'market.search': { params: { query: string }; result: MarketSearch }
  // Which inputs of the servers Kettu keeps have a value; never the values.
  'market.keys': { params: void; result: MarketKeyState }
  'market.discoverMcp': { params: void; result: McpDiscovery }
  'market.dismissMcpNotice': { params: { id: string }; result: void }
  'market.importMcp': { params: { choices: McpImportChoice[] }; result: string[] }
  'market.mcpTerminal': { params: void; result: McpTerminalRow[] }
  'market.mcpTerminalPlan': { params: { target: McpTerminalTarget }; result: McpTerminalPlan }
  'market.mcpTerminalOn': { params: { target: McpTerminalTarget; planId: string }; result: void }
  'market.mcpTerminalOffPlan': { params: { target: McpTerminalTarget }; result: McpTerminalOffPlan }
  'market.mcpTerminalOff': { params: { target: McpTerminalTarget }; result: void }
  'market.mcpTerminalDrift': { params: { target: McpTerminalTarget }; result: McpTerminalDrift[] }
  'market.mcpTerminalResolve': {
    params: { target: McpTerminalTarget; choices: Record<string, McpTerminalChoice> }
    result: void
  }
  'market.mcpTerminalBackups': {
    params: { target: McpTerminalTarget }
    result: McpTerminalBackup[]
  }
  'market.mcpTerminalRestore': {
    params: { target: McpTerminalTarget; backupId: string }
    result: void
  }
  'market.previewMcp': { params: { text: string }; result: McpDiscoveryRow[] }
  'market.addMcp': { params: { choices: McpImportChoice[] }; result: string[] }
  'market.checkMcp': { params: { serverId: string }; result: void }
  'market.mcpChecks': { params: void; result: Record<string, McpCheck> }
  // Signs in to a server Kettu keeps that uses OAuth; it must already be in the settings. The window
  // opens the browser page or shows the code; `market.connectionChanged` tells how it ended.
  // 当远程设备或远端桌面传入 `openOnHost: true` 时，由宿主机尝试在本地浏览器打开授权页并返回 `openedOnHost`。
  'market.connect': { params: { serverId: string; openOnHost?: boolean }; result: ConnectStart }
  // 重新在宿主机浏览器中打开进行中的 OAuth 浏览器登录页（仅允许按活跃 loginId 查询，不接受外部 URL）。
  'market.openConnect': { params: { loginId: string }; result: { opened: boolean } }
  // How a URL the user is adding by hand signs in, asked with the headers they typed: an OAuth flow
  // Kettu can do, or null when it needs none or offers none Kettu can do.
  'market.detectSignIn': {
    params: { url: string; headers: { name: string; value: string }[] }
    result: { oauth: McpOAuth | null }
  }
  'market.cancelConnect': { params: { loginId: string }; result: void }
  // Clears a server's tokens and keeps the server; every agent loses it at once.
  'market.disconnect': { params: { serverId: string }; result: void }
  'market.connections': { params: void; result: MarketConnections }
  // Each library server's state, tools and per-agent context as the router knows them, or one's.
  'market.mcpInsight': { params: { serverId?: string }; result: McpServerInsight[] }
  // The processes and connections a server has now.
  'market.mcpInstances': { params: { serverId: string }; result: McpInstanceInfo[] }
  // A server's recent calls, newest first: metadata only.
  'market.mcpCalls': { params: McpCallQuery; result: { calls: McpCallRecord[] } }
  // The last stderr of each instance of a command server, its keys masked.
  'market.mcpLogs': { params: { serverId: string }; result: McpServerLog[] }
  // Stops one instance; the next request of its sessions starts it again.
  'market.mcpStop': { params: { serverId: string; instance: string }; result: void }
  // Any window's or device's answer to a card an agent's MCP tool shows: do it or not; the first
  // counts.
  'market.answerMcpChange': {
    params: { sessionId: string; entryId: string; decision: 'confirm' | 'decline' }
    result: void
  }
  // Undo on the line of an agent's switches: puts back what they did, unless one changed since.
  'market.undoMcpChange': { params: { sessionId: string; entryId: string }; result: void }
  // Any window's or device's answer to an extension install or switch card; the first counts.
  'market.answerExtensionChange': {
    params: { sessionId: string; entryId: string; decision: 'confirm' | 'decline' }
    result: void
  }
  // Undo on an extension install or switch line: restores prior state unless modified since.
  'market.undoExtensionChange': { params: { sessionId: string; entryId: string }; result: void }
  // How each library server's tools differ from those the user accepted, for those that do.
  'market.mcpToolChanges': { params: void; result: McpToolChanges[] }
  // One server's changed tools as accepted and as listed now.
  'market.mcpToolDiff': { params: { serverId: string }; result: McpToolDiff[] }
  // Accepts these tools as they were shown; agents then list its tools again.
  'market.acceptMcpTools': { params: McpToolsAcceptance; result: void }
  // The plugins each Claude Code and Codex agent has of its own, which Kettu only lists.
  'market.ownPlugins': { params: { refresh?: boolean }; result: AgentOwnPlugins }
  // The skills catalog and each agent's own skills.
  'market.skills': { params: { refresh?: boolean; cached?: boolean }; result: MarketSkills }
  // One repository of the skills catalog, `<owner>/<repo>`, read as market.skills reads each.
  'market.skillRepository': {
    params: { id: string; refresh?: boolean }
    result: MarketSkillRepository
  }
  // Copies a skill's files onto the host; the caller then adds the entry to settings.marketplace.skills.
  'market.addSkill': { params: { source: SkillSource }; result: MarketSkill }
  // Stops the download a catalog skill's market.addSkill waits on, which then fails as cancelled.
  'market.cancelAddSkill': { params: { id: string }; result: void }
  // 读取已安装、内置或本地技能的 SKILL.md 正文与文件树（限大小并防路径穿越）。
  'market.skillFiles': {
    params: { id: string; kind?: 'installed' | 'builtin' | 'local'; path?: string }
    result: SkillFilesResult
  }
  // 从原始本地目录或托管目录重新读取 SKILL.md 元数据并写回更新。
  'market.reloadSkill': { params: { id: string }; result: MarketSkill }
  // Compares skills added from local folders with those folders, all of them without `ids`.
  'market.localSkillSources': { params: { ids?: string[] }; result: LocalSkillSourcesResult }
  // Brings skills in line with their local folders, each on its own; one result per item.
  'market.syncLocalSkills': {
    params: { items: LocalSkillSyncItem[] }
    result: { results: LocalSkillSyncResult[] }
  }
  // 预检本地技能文件夹（解析 SKILL.md、文件清单与同名冲突），不落盘。
  'market.previewLocalSkill': { params: { path: string }; result: LocalSkillPreview }
  // 从外部 Agent 目录一键导入技能到 Kettu 托管库，支持同名冲突检查、覆盖或重命名。
  'market.importExternalSkill': {
    params: {
      path: string
      agents?: 'all' | AgentId[]
      conflict?: ExternalSkillConflictStrategy
      newName?: string
    }
    result: ExternalSkillImportResult
  }
  // 批量检查已安装托管技能（catalog / github / kettu）的上游更新。
  'market.checkSkillUpdates': { params: { ids?: string[] }; result: SkillUpdatesResult }
  // Returns tracked Skill last-used timestamps and recent 7-day rollbackable Skill updates.
  'market.skillUsage': { params: void; result: MarketSkillUsageResult }
  // Rolls back a recently updated Skill to its previous version on disk.
  'market.rollBackSkill': { params: { id: string }; result: MarketSkill }
  /** Takes back a skill removed in the last minutes, as it was, while its files are kept. */
  'market.restoreSkill': { params: { id: string }; result: MarketSkill }
  // 读取 Kettu 内置 kettu-* 技能列表、启停状态及文件内容。
  'market.builtinSkills': { params: void; result: BuiltinSkillsResult }
  // 列出当前主机各 Agent 终端 CLI 目录的受管 Skills 软链同步状态。
  'market.skillTerminal': { params: void; result: SkillTerminalRow[] }
  // 开启或关闭指定 Agent 的终端 Skills 目录受管软链同步（关闭即精准移除受管软链）。
  'market.setSkillTerminal': {
    params: { agentId: AgentId; on: boolean }
    result: SkillTerminalRow[]
  }
  // 扫描并返回当前主机已安装的自定义 Commands 与 Roles（含来源与文件路径）。
  'market.commandsAndRoles': { params: void; result: CommandsAndRolesResult }
  // Any window's or device's answer to a Marketplace card: Publish (or Unlist) or Not now; the
  // first counts. On a first publish, Publish carries the publisher name, which is set before
  // anything else and refused with the reason when the service does not take it, and the listing's
  // text as the publish page left it.
  'market.answerPublish': {
    params: {
      sessionId: string
      entryId: string
      decision: 'confirm' | 'later'
      visibility?: PublishVisibility
      notes?: string
      /** The feedback this version settles, in place of what the agent named. */
      fixes?: string[]
      handle?: string
      listing?: PublishListingText
    }
    result: void
  }
  // Any window's or device's answer to a card an agent's change_settings shows: Change or Don't
  // change; the first counts.
  'settings.answerChange': {
    params: { sessionId: string; entryId: string; decision: 'change' | 'keep' }
    result: void
  }
  // Undo on a settings line: the rows go back to what they were, refused with `conflict` once one
  // of them changed again since, which takes the undo away.
  'settings.undoChange': { params: { sessionId: string; entryId: string }; result: void }
  // What was put off or refused, newest first, kept on the host to publish later.
  'market.publishDrafts': { params: void; result: { drafts: PublishDraft[] } }
  'market.discardPublishDraft': { params: { id: string }; result: void }
  /** Keeps the publish page's edits with the folder's draft, making one when it has none. */
  'market.saveDraftEdits': {
    params: {
      path: string
      listingId: string | null
      manifest: Pick<PublishManifest, 'slug' | 'name' | 'kind' | 'description' | 'version'>
      edits: PublishDraftEdits
    }
    result: PublishDraft
  }
  // The Kettu Marketplace's public listings and the account's own Only me ones, matching `q` and
  // of `kind` when given, read again after a few minutes or on `refresh`. Reads no file of any.
  // With `textOnly`, as in the calls below, the answer never waits for a picture: it only names
  // them, and the client asks for each one it shows with `market.screenshot` or
  // `avatarPacks.previewAsset`.
  'market.community': {
    params: {
      q?: string
      kind?: PublishableKind
      category?: string
      publisher?: string
      sort?: MarketDirectorySort
      runtimeTier?: MarketRuntimeTier
      cursor?: string
      refresh?: boolean
      textOnly?: boolean
    }
    result: CommunityDirectory
  }
  'market.communityListing': {
    params: { id: string; textOnly?: boolean }
    result: CommunityListing
  }
  /** The names and lines workflow listings have in their own files, by listing id. */
  'market.communityTexts': {
    params: { items: { id: string; version: string }[] }
    result: Record<string, Record<string, MarketLocaleText>>
  }
  /**
   * The people side of the Marketplace: publishers, feedback, counts and tips. A failure is an
   * answer, so a client tells a service without a part from one that could not be reached.
   */
  'market.people': {
    params: { call: MarketPeopleCall; textOnly?: boolean }
    result: MarketPeopleAnswer
  }
  /** The listing a `kettu://marketplace/...` link names; nothing is installed or counted. */
  'market.sharedListing': { params: { address: string }; result: MarketSharedListing }
  /** Whether the host's Kettu is too old to install a listing's current version. */
  'market.communityNeeds': { params: { id: string }; result: CommunityNeeds }
  // What a person at Kettu picked for Discover's Featured, in order; empty when nobody did.
  'market.communityFeatured': {
    params: { refresh?: boolean; textOnly?: boolean }
    result: CommunityItem[]
  }
  // A workflow listing's flow for its page, before it is added: only the current version's
  // `workflow.yaml` is read, checked and parsed; nothing is kept on the host or run.
  'market.communityWorkflow': { params: { id: string }; result: CommunityWorkflow }
  // Where every item installed from the Kettu Marketplace stands with its listing.
  'market.communityInstalled': { params: { refresh?: boolean }; result: CommunityInstalled }
  // Downloads a workflow listing's current version, checks every file and the workflow, and writes
  // it into the workflow library; when `approve` is true, approves it in one step.
  'market.addCommunityWorkflow': {
    params: { id: string; approve?: boolean }
    result: WireWorkflowEntry
  }
  // Reports a listing; an older host reads only the message.
  'market.reportCommunity': {
    params: {
      id: string
      message: string
      category?: PluginReportCategory
      activity?: PluginReportEntry[]
    }
    result: void
  }
  // A listing's description in `language` (a BCP 47 tag), translated by the lightweight model for
  // its page on demand; nothing is stored.
  'market.translateListing': {
    params: { text: string; language: string }
    result: { translation: string }
  }
  // A server listing's MCP bundle, in two steps: prepare downloads, checks and stages it and says
  // what it runs and asks for, running nothing; commit moves it into place with the values its
  // arguments take and gives the server to keep; cancel removes what was staged.
  'market.bundlePrepare': { params: { id: string }; result: BundlePlan }
  // 校验并暂存本机磁盘上的 .mcpb 包，不启动进程；用户确认后走 market.bundleCommit 安装。
  'market.bundlePrepareLocal': { params: { path: string }; result: BundlePlan }
  'market.bundleCommit': {
    params: { token: string; values: Record<string, string> }
    result: CatalogServer
  }
  'market.bundleCancel': { params: { token: string }; result: void }
  // Marketplace › Published: the host's Kettu account while it is signed in with Kettu's services
  // on, which alone shows the tab; then what it published, its drafts and where each came from.
  'market.account': { params: void; result: { account: MarketAccount | null } }
  'market.published': { params: void; result: MarketPublished }
  'market.setPublisher': { params: { handle: string }; result: MarketPublisher }
  'market.updateListing': { params: { id: string; change: ListingChange }; result: MineListing }
  'market.writeListingText': {
    params: { id: string; locale: string; text: ListingTextWrite }
    result: MineListing
  }
  /** Adds a screenshot, the image's bytes in base64, after the listing's others. */
  'market.uploadScreenshot': {
    params: { id: string; type: MarketIconType; data: string }
    result: MineListing
  }
  /**
   * A listing's screenshot, icon or preview image as a checked data URL; null when it did not come
   * or did not pass.
   */
  'market.screenshot': { params: { shot: MarketIcon }; result: string | null }
  'market.withdrawVersion': { params: { id: string; version: string }; result: MineListing }
  'market.deleteListing': { params: { id: string }; result: void }
  'market.versionFiles': { params: { id: string; version: string }; result: MarketVersionFiles }
  // From a folder: the check and what to confirm, then the publish once the user confirmed it, as
  // a session's card does; a draft's own notes, visibility and session go with it.
  'market.checkFolder': { params: { path: string; draftId?: string }; result: PublishPlan }
  // Inspects a public GitHub repo/branch/tag/subpath for single or multi-package install candidates.
  'market.inspectGithub': { params: { url: string }; result: MarketInspectGithubResult }
  // Inspects a local folder or file (.zip/.json/.yaml/.mcpb) to identify its asset kind(s).
  'market.inspectLocal': { params: { path: string }; result: MarketInspectLocalResult }
  // Removes the unpacked copy of a .zip whose skill, at `path`, is not being installed after all.
  'market.releaseLocal': { params: { path: string }; result: void }
  // Installs a validated theme package or single JSON theme directly from a GitHub URL.
  'market.installGithubTheme': {
    params: { url: string; use?: boolean }
    result: ThemeInstallResult
  }
  // Installs a validated theme folder, .zip, or .json file at an absolute path on this host.
  'market.installLocalTheme': {
    params: { path: string; use?: boolean }
    result: ThemeInstallResult
  }
  // Lists local user-installed themes on this host with their publishable paths.
  'market.localThemes': { params: void; result: { themes: LocalThemePublishCandidate[] } }
  // Downloads a public GitHub repo/ref/subpath snapshot into managed temp staging and checks it for publish.
  // `commit`, from the answer that listed several items, has the picked one read from the same commit.
  'market.checkGithubPublish': {
    params: { url: string; subpath?: string; commit?: string; follow?: SourceFollow }
    result: PublishPlan
  }
  // What stands between the account and a repository, `owner/repo`, asked of the service again.
  'market.githubAccess': { params: { repository: string }; result: GithubAccess }
  // Takes over another publisher's listing of a repository the account manages.
  'market.claimListing': { params: { id: string }; result: MineListing }
  // A listing that follows a repository: a draft of its branch as it is now, or null when the
  // current version is of that commit; a waiting draft staged and checked for the publish page;
  // one put away; and a changed field set back to follow the repository.
  'market.createSourceDraft': { params: { id: string }; result: SourceDraft | null }
  'market.checkSourceDraft': { params: { id: string; draft: string }; result: PublishPlan }
  'market.dismissSourceDraft': { params: { id: string; draft: string }; result: void }
  'market.unpinField': { params: { id: string; path: string }; result: MineListing }
  // Safely unpacks an uploaded .zip archive into managed temp staging and checks it for publish.
  'market.checkZipPublish': {
    params: { fileName: string; dataBase64: string }
    result: PublishPlan
  }
  // Removes a previously staged publish temp directory when the user cancels or steps back.
  'market.discardPublishStaging': { params: { path: string }; result: void }
  // A Claude Code or Codex plugin's folder, or one of the account's own listings of such a plugin,
  // written as a Kettu plugin into a new folder; the original is not changed.
  'market.convertFolder': { params: { path: string }; result: PluginConverted }
  'market.convertListing': { params: { id: string }; result: PluginConverted }
  // A lightweight model writes a listing's text in place on the publish page, saving nothing:
  // `prepare` translates the name and one line into `languages` and picks one of `categories`;
  // `readme` writes the README in `language` from the folder's own files.
  'market.writeListing': {
    params: ListingWriteRequest
    result: ListingWritten
  }
  'market.publishFolder': {
    params: {
      path: string
      draftId?: string
      visibility?: PublishVisibility
      notes?: string
      /** Ids of the listing's open feedback this version settles. */
      fixes?: string[]
      /** The number to give it, where `PublishPlan.picksVersion` says that one can be picked. */
      version?: string
      handle?: string
      // A first publish's name, one line and about, as the review page's form changed them.
      listing?: PublishListingText
    }
    // `held` is the version the service holds for review, which it lists only after it.
    result: PublishResult
  }
  'projects.list': { params: void; result: Project[] }
  'projects.refreshMissing': { params: { path?: string } | void; result: Project[] }
  // Whether to ask the user first, as the folder is an extra one of a project that lost its own.
  'projects.checkOpen': { params: { path: string }; result: ProjectOpenCheck }
  // Opens the project whose own folder it is, or makes it one, also when other projects have it as
  // an extra folder. When those all lost their own folder one of them opens instead, since not every
  // client can ask; `asNew` makes it a project of its own then too.
  'projects.add': { params: { path: string; asNew?: boolean }; result: Project }
  'projects.update': {
    params: {
      path: string
      name?: string | null
      folders?: string[]
      icon?: ProjectIcon | null
      // Paths relative to the project folder of found repositories to leave out.
      ignoreRepositories?: string[]
      // 项目级自定义一键脚本列表；传空数组表示清空全部自定义脚本。
      scripts?: ProjectScript[]
      // Optional sidebar project group ID on this host; null ungroups the project.
      groupId?: string | null
      // The link the one new folder of `folders` was found through. It is resolved again before the
      // folder is added, which fails with `conflict` when it no longer leads to `target`.
      folderLink?: ProjectFolderLink
    }
    result: Project
  }
  // Looks for the project's repositories again now, instead of waiting for a folder to change.
  'projects.rescan': { params: { path: string }; result: Project }
  // Scans common logo and favicon paths inside a project folder and returns safe candidates.
  'projects.detectIcons': { params: { path: string }; result: DetectedProjectIcon[] }
  // Runs an on-demand bounded deep scan (up to 6 levels / 500 directories) inside the project
  // folder and persists newly discovered nested repositories on the project.
  'projects.deepScan': { params: { path: string; scanId?: string }; result: ProjectDeepScanResult }
  // Cancels an in-flight on-demand deep repository scan for the project.
  'projects.cancelDeepScan': {
    params: { path: string; scanId?: string }
    result: { cancelled: boolean }
  }
  // Persists a manually chosen Git repository located inside the project or its added folders.
  'projects.addRepository': {
    params: { path: string; repositoryPath: string }
    result: ProjectAddRepositoryResult
  }
  // Whether the project can have the folder `to` in place of its own, and what would follow it.
  'projects.checkFolder': { params: { path: string; to: string }; result: ProjectFolderCheck }
  // Gives the project the folder `to`: waits for the work on this host to end, taking no new work,
  // then starts the host again with everything moved, or with everything as it was.
  'projects.changeFolder': { params: { path: string; to: string }; result: ProjectFolderChange }
  // The change under way on this host and how the last one ended.
  'projects.folderChange': { params: void; result: ProjectFolderChange }
  // Stops the wait; `cancelled` is false once the change is being made.
  'projects.cancelFolderChange': { params: void; result: { cancelled: boolean } }
  'projects.remove': { params: { path: string }; result: void }
  'projects.archive': { params: { path: string }; result: Project }
  'projects.unarchive': { params: { path: string }; result: Project }
  'projects.touch': { params: { path: string }; result: void }
  // A null path pins the No project group. `scope` defaults to `'global'` (on its computer).
  'projects.pin': {
    params: { path: string | null; pinned: boolean; scope?: HostPinScope }
    result: void
  }
  // Pins or unpins a sidebar project group globally in the top Pinned section.
  'projects.pinGroup': {
    params: { id: string; pinned: boolean; pinnedAt?: number }
    result: ProjectGroup
  }
  // Puts a project just before another of the same host, or last with a null `before`,
  // optionally assigning or clearing its sidebar project group atomically.
  'projects.move': {
    params: { path: string; before: string | null; groupId?: string | null }
    result: void
  }
  // Named sidebar project groups on this host, ordered by display position.
  'projects.groups': { params: void; result: ProjectGroup[] }
  'projects.createGroup': { params: { name: string }; result: ProjectGroup }
  'projects.renameGroup': { params: { id: string; name: string }; result: ProjectGroup }
  // Dissolves a group without deleting or archiving any projects inside it.
  'projects.deleteGroup': { params: { id: string }; result: void }
  'projects.reorderGroups': { params: { ids: string[] }; result: ProjectGroup[] }
  // Saves the custom order of pinned projects and No project groups in the sidebar's Pinned group.
  'projects.setPinnedOrder': { params: { order: string[] }; result: void }
  // Updates how the sidebar's Pinned section sorts its pinned projects, optionally saving order.
  'projects.setPinnedProjectSort': {
    params: { sort: PinnedProjectSortMode; order?: string[] }
    result: void
  }
  // Saves the custom order of pinned Bots and Bot groups on the local host.
  'projects.setPinnedBotOrder': { params: { order: string[] }; result: void }
  /**
   * Moves made on another host, with their folders as this computer names them, for the order of
   * pinned projects it keeps. Each is made once, whichever window or device tells of it.
   */
  'projects.followMoves': { params: { moves: ProjectFolderMove[] }; result: void }
  // Updates how a project, No project (`path: null`), or the Pinned group (`pinned: true`)
  // sorts its sessions and tasks, optionally saving a custom row order.
  'projects.setSessionSort': {
    params: {
      path?: string | null
      pinned?: boolean
      sort: PinnedSessionSortMode
      order?: string[]
    }
    result: void
  }
  'projects.noProject': { params: void; result: NoProject }
  // How the project names and prepares its sessions' worktrees.
  'projects.worktreeSettings': { params: { path: string }; result: ProjectWorktreeSettings }
  // A device needs the owner's leave to use the terminal to change these, as they run a command.
  'projects.setWorktreeSettings': {
    params: { path: string; settings: ProjectWorktreeSettings }
    result: void
  }
  // Changes only the settings `changes` names, on top of what the host has now, and answers them
  // all. A host from before it takes only the whole of them, through `projects.setWorktreeSettings`.
  'projects.updateWorktreeSettings': {
    params: { path: string; changes: Partial<ProjectWorktreeSettings> }
    result: ProjectWorktreeSettings
  }
  // Read-only overview of project-declared MCP servers (`.mcp.json`, etc.) and folder consent status.
  'projects.mcp': { params: { path: string }; result: ProjectMcpOverview }
  // The skills the project's own folder brings (`.claude/skills`, `.agents/skills`, etc.), which
  // agents find by themselves. It only reads. Older hosts lack it, so a client lists none.
  'projects.skills': { params: { path: string }; result: ProjectSkillOverview }
  // The entries of a folder on the host that start as `path`'s last part does, for a path being
  // typed: absolute, or `~` for the home folder. It only reads; a folder it cannot read lists none.
  'paths.complete': { params: { path: string }; result: PathCompletion }
  // A Windows host's drives that answer now, by their roots (`C:\`), to go up past a drive's root;
  // other systems list none. Older hosts lack it, as their info's `drives` says.
  'paths.drives': { params: void; result: string[] }
  // The home folder and the mounted data disks, for a folder picker to start from. Older hosts
  // lack it, as their info's `places` says.
  'paths.places': { params: void; result: PathPlaces }
  // Creates a single new folder named `name` directly inside `parent` on the host. Older hosts
  // lack it, as their info's `mkdir` says.
  'paths.mkdir': { params: { parent: string; name: string }; result: { path: string } }
  // Returns full array when `since` is omitted or delta sync result when `since` is given.
  // When `excludeArchived` is true, archived sessions (and archived descendants) are omitted.
  'sessions.list': {
    params: { projectPath?: string; since?: number; excludeArchived?: boolean }
    result: SessionSummary[]
    deviceResult: SessionSummary[] | SessionListDelta
  }
  // Cursor-paginated archived session listing and filtering for Settings > Archived and Search.
  'sessions.listArchived': {
    params: {
      cursor?: string
      limit?: number
      projectPath?: string | null
      agentId?: AgentId
      query?: string
      includeDescendants?: boolean
    }
    result: ArchivedSessionsPage
  }
  // Lightweight aggregate stats over archived sessions for greeting and confirmation counts.
  'sessions.archivedStats': {
    params: void
    result: ArchivedSessionsStats
  }
  // Single-session summary lookup for on-demand hydration of archived sessions.
  'sessions.summary': {
    params: { sessionId: string; includeFamily?: boolean }
    result: SessionSummaryResult
  }
  'sessions.create': {
    // projectPath null: No project, in a new scratch folder.
    // options: config values to start with, by option id.
    // prompt: the first message, sent as the first turn once the session has started.
    // preparedId: the window's prepared session, adopted instead of a new `session/new`.
    params: {
      agentId: AgentId
      projectPath: string | null
      // The own folder of the project it is started from, since several may have `projectPath`;
      // left out or not one that has it, the host picks the project.
      projectOwner?: string
      parentId?: string
      options?: Record<string, string | boolean>
      /** 显式指定本次会话使用的模型服务商；传 null 表示显式切回官方账号；省略时沿用默认配置且不强制隔离。 */
      provider?: SessionProviderView | null
      prompt?: UserContent[]
      preparedId?: string
      // A new worktree, cut from `base`, to work in; `branch` is the user's name for its branch,
      // and `repositories` lists selected source repository roots for multi-repository projects.
      // Or `{ path }` to start a new session in an existing active worktree.
      worktree?: SessionCreateWorktree
      // A role to start as, by its `ref`: its instructions go to the agent with the session.
      role?: string
      // Optional explicit session title (used by remote Bot work dispatches).
      title?: string
      // Optional BCP 47 UI language tag of the client sending the first message, used for
      // auto-generated session titles; older clients omit it and fall back to the host locale.
      language?: string
      // Optional permission ceiling enforced on the session (e.g. remote Bot work sessions).
      scope?: PermissionScope
      // Optional owner-only permission preset for Bot work sessions (ignored for non-main sources).
      permissionMode?: WorkflowPermissionMode | null
      // Optional relative file/folder allowlist constraining auto-approved edits (e.g. remote workflow steps).
      allowedPaths?: string[]
      // Optional Bot ownership metadata for remote Bot work sessions (`origin: 'bot_work'`).
      bot?: BotSessionRef
      // What a remote Bot work session is told about delivering its change, as its home would.
      botContext?: string
      // A Bot asks to work on the project's current branch instead of in a worktree. The host
      // follows it only where the project's own setting allows it.
      currentBranch?: boolean
      // Set false to skip adding the folder to the main sidebar project list (used by Bot extra folders).
      registerProject?: boolean
      // Optional authorized grant roots that must contain the resolved `projectPath` via realpath
      // (used by remote Bot subdirectory dispatches to prevent symlink escapes).
      authorizedRoots?: string[]
      // 跨主机创建会话时的来源标注（携带源主机与源会话标题）。
      from?: FromSession
      // 跨主机派生来源标识，用于在目标机限制最大跳数为 1，避免跨机环路套娃。
      remoteStartedBy?: RemoteStarterRef
      botTools?: BotToolSet
      // Optional client-generated id of the start; a retry with the same one gets the session an
      // earlier request made or is making, as when its answer was lost, instead of a second one.
      requestId?: string
      // The user took the agent that was set instead of picking one for this session, so a plugin
      // they let route turns may start it on an account that stands in for it.
      routable?: true
    }
    result: SessionSummary
  }
  // Routines: the saved prompts and their runs. See routines.
  'routines.list': { params: void; result: RoutineList }
  'routines.create': { params: RoutineDraft; result: RoutineView }
  'routines.update': { params: { routineId: string; changes: RoutineChanges }; result: RoutineView }
  'routines.delete': { params: { routineId: string }; result: void }
  // The chats of a Bot that the owner may have its Routines send their results to.
  'routines.deliveryTargets': {
    params: { botId: string }
    result: RoutineChats
  }
  // The owner's pick among them, or null for none. Only Kettu's own pages may set it.
  'routines.setDelivery': {
    params: { routineId: string; to: RoutineChat | null }
    result: RoutineView
  }
  // `busy` while the routine already has an active run.
  'routines.runNow': { params: { routineId: string }; result: RoutineRun }
  // Any window's or device's answer to a card an agent's Routine tool shows: do it or not; the
  // first counts.
  'routines.answerChange': {
    params: { sessionId: string; entryId: string; decision: 'confirm' | 'decline' }
    result: void
  }
  // Drops a queued run, or stops a working one as Stop does.
  'routines.cancelRun': { params: { runId: string }; result: void }
  'routines.runs': {
    params: { routineId: string; before?: number }
    result: RunPage
  }
  // How many sessions keeping only so many runs would delete now.
  'routines.countRemoved': {
    params: { routineId: string; keptRunSessions: KeptRunSessions }
    result: { count: number }
  }
  // The routine's page is shown: its ended runs count as seen.
  'routines.markSeen': { params: { routineId: string }; result: void }
  // Bots: persistent coordinators, external channels, and dispatch ledger.
  'bots.list': { params: void; result: BotList }
  'bots.get': { params: { botId: string }; result: BotView }
  /** What a Bot's view leaves out of lists that grow without end, a page at a time. */
  'bots.chats': { params: BotChatsQuery; result: BotChatsResult }
  'bots.requests': { params: BotRequestsQuery; result: BotRequestsResult }
  'bots.keptWork': { params: { botId: string }; result: BotKeptWork }
  'bots.webhookCalls': { params: BotWebhookCallsQuery; result: BotWebhookCallsResult }
  'bots.channelGroups': { params: BotChannelGroupsQuery; result: BotChannelGroupsResult }
  /**
   * Reports which Bot workbench this port currently shows (null when viewing another page), and
   * which of its chats by session ID (the main chat when absent). `opened` says whether the user
   * just opened that chat, as for `sessions.show`; without it, a chat that comes into view was.
   */
  'bots.show': {
    params: { botId: string | null; chatSessionId?: string | null; opened?: boolean }
    result: void
  }
  'bots.create': { params: BotDraft; result: BotView }
  'bots.update': { params: { botId: string; changes: BotChanges }; result: BotView }
  /**
   * Deletes a Bot with its chats, memory, space, entries and work record. The work sessions it ran
   * in projects stay as the user's own unless `keepSessions` is false; work in its space goes too.
   */
  'bots.delete': { params: { botId: string; keepSessions?: boolean }; result: void }
  /** A zip of the Bot's definition, ROLE.md, chats, memory and space, for keeping before a delete. */
  'bots.export': { params: { botId: string }; result: { fileName: string; bytes: ArrayBuffer } }
  'bots.setPaused': { params: { botId: string; paused: boolean }; result: BotView }
  'bots.sendMain': {
    params: {
      botId: string
      text: string
      content?: UserContent[]
      sourceSessionId?: string
      sourceHostId?: string | null
      start?: BotChatStart
      preparedId?: string
      requestId?: string
    }
    result: { sessionId: string; bot: BotView }
  }
  'bots.resetMain': { params: { botId: string }; result: BotView }
  /** Opens a new chat beside the main one, or the empty one already open. */
  'bots.newChat': { params: { botId: string }; result: { chatId: string; bot: BotView } }
  /** Pre-warms a Bot blank chat session in its workspace so the first send adopts it immediately. */
  'bots.prepareChat': {
    params: {
      botId: string
      chatId?: string
      start?: BotChatStart
      replace?: boolean
    }
    result: { preparedId: string | null; commands?: SlashCommand[] }
  }
  /** Discards an un-adopted prepared session for a Bot blank chat on the calling port. */
  'bots.discardPrepared': {
    params: { botId: string; preparedId?: string }
    result: void
  }
  /** Lists agent slash commands and skills available to a blank Bot chat before its first turn. */
  'bots.listCommands': {
    params: { botId: string; agentId?: AgentId; model?: string | null }
    result: { commands: SlashCommand[] }
  }
  /** Sends the user's message into one of a Bot's chats; the first one can pick its agent. */
  'bots.sendChat': {
    params: {
      botId: string
      chatId: string
      text: string
      language?: string
      content?: UserContent[]
      start?: BotChatStart
      preparedId?: string
      requestId?: string
    }
    result: { sessionId: string; bot: BotView }
  }
  /** 归档任意对话（含默认对话）；未完成工作回报自动迁往新默认对话。 */
  'bots.archiveChat': { params: { botId: string; chatId: string }; result: BotView }
  /** 永久删除任意对话（活跃或已归档），不影响 Bot 记忆、空间与运行中的工作会话。 */
  'bots.deleteChat': { params: { botId: string; chatId: string }; result: BotView }
  /** 重命名 Bot 对话并同步对应会话标题。 */
  'bots.renameChat': { params: { botId: string; chatId: string; title: string }; result: BotView }
  /** 将指定未归档个人对话设为默认对话（接收 @mention 与后台回报）。 */
  'bots.setDefaultChat': { params: { botId: string; chatId: string }; result: BotView }
  'bots.restoreChat': { params: { botId: string; chatId: string }; result: BotView }
  /** Sets one chat's level; the Bot's default for new chats stays as it is. */
  'bots.setChatLevel': {
    params: { botId: string; chatId: string; level: BotGrantLevel }
    result: BotView
  }
  'bots.dispatch': {
    params: {
      botId: string
      targetHostId: string | null
      projectPath: string
      title: string
      prompt: string
      agentId?: AgentId
      model?: string | null
      worktree?: boolean
      sourceSessionId?: string
      sourceHostId?: string | null
    }
    result: BotRequest
  }
  'bots.retryPending': { params: { requestId: string }; result: BotRequest }
  'bots.cancelRequest': { params: { requestId: string }; result: BotRequest }
  /** The user's answer on a delivery card. */
  'bots.deliveryAction': {
    // `expected` is what the user was shown before `discard`; without it, a worktree whose work
    // would be lost stays. `note` travels with actions that message the Bot work session.
    params: {
      requestId: string
      action: BotDeliveryAction
      expected?: WorktreeInspection
      note?: string
    }
    result: BotRequest
  }
  // Moves work waiting for its computer to another computer, null for this one.
  'bots.moveRequest': { params: { requestId: string; hostId: string | null }; result: BotRequest }
  'bots.moveToFront': { params: { requestId: string }; result: BotRequest }
  // Moves a Bot whose work has finished to another home computer.
  'bots.moveHome': { params: { botId: string; hostId: string }; result: void }
  // From the computer a Bot moves away from: takes the Bot in here.
  'bots.moveIn': { params: BotMoveBundle; result: BotMoveInResult }
  'bots.archiveDone': { params: { botId: string }; result: { archived: number } }
  /** Dismisses finished or approval-timed-out requests from the Tasks panel without deleting history. */
  'bots.archiveRequests': {
    params: { requestIds: string[] }
    result: { requests: BotRequest[] }
  }
  /** 停止残余工作会话、清理未交付临时工作树并将任务彻底移出当前清单。 */
  'bots.cleanupRequests': {
    params: { requestIds: string[] }
    result: { requests: BotRequest[] }
  }
  /** Restores previously dismissed Bot requests back into the Tasks panel. */
  'bots.unarchiveRequests': {
    params: { requestIds: string[] }
    result: { requests: BotRequest[] }
  }
  /** Permanently deletes ended Bot work records and their linked work sessions. */
  'bots.deleteRequests': {
    params: { requestIds: string[] }
    result: { deletedRequestIds: string[]; deletedSessionIds: string[] }
  }
  'bots.answerChange': {
    params: {
      sessionId: string
      entryId: string
      decision: 'confirm' | 'decline'
      keepSessions?: boolean
      /** Set when the user edited the proposal on New Bot and created it there. */
      createdBotId?: string
    }
    result: void
  }
  /** Marks the named idle Bots dismissed until they work and go idle for 30 days again. */
  'bots.dismissIdle': { params: { botIds: string[] }; result: { dismissed: number } }
  // The sidebar groups of the Bots that live on this host.
  'bots.groups': { params: void; result: BotGroupsState }
  'bots.createGroup': { params: { name: string; botIds?: string[] }; result: BotGroup }
  'bots.renameGroup': { params: { id: string; name: string }; result: BotGroup }
  // Dissolves a group; its Bots, their chats and settings stay as they are.
  'bots.deleteGroup': { params: { id: string }; result: void }
  'bots.reorderGroups': { params: { ids: string[] }; result: BotGroup[] }
  'bots.setGroup': { params: { botId: string; groupId: string | null }; result: void }
  'bots.pin': { params: { botId: string; pinned: boolean; scope?: HostPinScope }; result: void }
  'bots.pinGroup': { params: { id: string; pinned: boolean }; result: BotGroup }
  'bots.uploadAvatar': {
    params: {
      botId: string
      mimeType: BotAvatarMimeType
      dataBase64: string
      crop?: { x: number; y: number; scale: number }
    }
    result: BotView
  }
  'bots.applyPackAvatar': {
    params: {
      botId: string
      packId: string
      avatarId: string
      palette?: BotAvatarPalette
      /** Optional self-contained character bundle transferred when the pack lives on another host. */
      bundle?: PackAvatarBundle
    }
    result: BotView
  }
  'bots.readAvatar': {
    params: { botId: string; file?: string }
    result: { dataUrl: string } | null
  }
  /** Detaches a single Bot work session and promotes it to a regular user project session. */
  'bots.detachSession': { params: { sessionId: string }; result: { ok: boolean } }
  /** Stops a Bot work session and copies its full conversation into a new user session in the project. */
  'bots.copyAsMySession': {
    params: { sessionId: string }
    result: { session: SessionSummary; hostId: string | null }
  }
  /** Lists all installed Bot channel plugins with shared config and live connection status. */
  'bots.channelsList': { params: void; result: BotChannelView[] }
  /** Updates host-level shared config (enabled, defaultBotId, ownerIds, group rules) for a channel plugin. */
  'bots.channelConfigure': {
    params: { channelKey: string; config: Partial<BotChannelConfig> }
    result: BotChannelView
  }
  /**
   * Updates a single Bot's entry on an installed channel plugin: on or off, how group replies go
   * back, its ceiling, scope, the agent its new chats start on and its project.
   */
  'bots.channelBind': {
    params: { botId: string; channelKey: string; binding: BotChannelBindingPatch }
    result: BotView
  }
  /** The user confirms an authorization an update raised, which then takes effect as it is. */
  'bots.grantConfirm': {
    params: { botId: string; grant: BotGrantRef }
    result: BotView
  }
  /** Joins, or declines, a group the Bot's own bot was mentioned in; joining takes that mention. */
  'bots.channelGroupAnswer': {
    params: { botId: string; channelKey: string; chatId: string; join: boolean }
    result: { ok: true }
  }
  /** Takes a group off an entry's list; a later mention there asks the owner again. */
  'bots.channelGroupRemove': {
    params: { botId: string; channelKey: string; chatId: string }
    result: { ok: true }
  }
  /** Sends a group reply kept for the owner, with the owner's copy when given, or keeps it in Kettu. */
  'bots.channelReplyAnswer': {
    params: { botId: string; replyId: string; action: 'send' | 'keep'; text?: string }
    result: BotView
  }
  /**
   * Runs the channel plugin's `botChannel.test` hook: on that Bot's own connection when `botId` is
   * given, else on a shared app's settings.
   */
  'bots.channelTest': {
    params: { channelKey: string; botId?: string }
    result: { ok: boolean; label?: string; error?: string; conflict?: boolean }
  }
  /** Makes a 6-digit `/pair <code>` code for that Bot's own connection, or for a shared app. */
  'bots.channelPairStart': {
    params: { channelKey: string; botId?: string }
    result: BotPairingCode
  }
  /**
   * Connects a Bot's own bot or app to a chat channel with its credentials, which go to the key
   * store; credentials left out keep what is kept. Refused for a bot another Bot uses.
   */
  'bots.channelConnect': {
    params: { botId: string; channelKey: string; credentials: Record<string, string> }
    result: BotView
  }
  /** Disconnects a Bot's own bot or app and forgets its credentials. */
  'bots.channelDisconnect': {
    params: { botId: string; channelKey: string }
    result: BotView
  }
  /** Unbinds an owner account from a Bot's own connection. */
  'bots.channelOwnerUnbind': {
    params: { botId: string; channelKey: string; ownerId: string }
    result: { ok: true }
  }
  /** Adds a webhook entry; the result holds its secret, which nothing shows again. */
  'bots.webhookCreate': {
    params: { botId: string; webhook: BotWebhookInput }
    result: { bot: BotView; webhookId: string; url: string; secret: string }
  }
  'bots.webhookUpdate': {
    params: { botId: string; webhookId: string; changes: Partial<BotWebhookInput> }
    result: BotView
  }
  /** Makes a new secret for a webhook entry; the old one stops working at once. */
  'bots.webhookRotate': {
    params: { botId: string; webhookId: string }
    result: { bot: BotView; url: string; secret: string }
  }
  'bots.webhookRemove': {
    params: { botId: string; webhookId: string }
    result: BotView
  }
  /** 列出 Bot 专属工作域（workspace/）下的目录与文件。 */
  'bots.workspaceList': {
    params: { botId: string; path?: string }
    result: BotWorkspaceList
  }
  /** 读取 Bot 专属工作域中的单个文本文件内容（最多 512 KB）。 */
  'bots.workspaceRead': {
    params: { botId: string; path: string }
    result: BotWorkspaceFileContent
  }
  /** 删除 Bot 专属工作域指定条目，省略 path 时清空根目录但保留目录本身。 */
  'bots.workspaceClean': {
    params: { botId: string; path?: string }
    result: { removed: number }
  }
  /** 在宿主机文件管理器中打开 Bot 专属工作域或高亮指定文件。 */
  'bots.workspaceReveal': {
    params: { botId: string; path?: string }
    result: { ok: boolean }
  }
  /** The three parts of a Bot's space: notes, what the user sent and temporary files. */
  'bots.spaceList': { params: { botId: string }; result: BotSpaceList }
  /** Hands a file the user dropped into the Bot's space, kept with what the user sent. */
  'bots.spaceAdd': {
    params: { botId: string; name: string; bytes: ArrayBuffer }
    result: BotWorkspaceEntry
  }
  /** Bot memories outside sessions proposed, waiting for the user's answer. */
  'bots.memoryProposals': { params: { botId: string }; result: BotMemoryProposal[] }
  /** Answers a proposed Bot memory from the Bot's panel, as its card in the thread would. */
  'bots.answerMemoryProposal': {
    params: { botId: string; sessionId: string; entryId: string; decision: MemoryDecision }
    result: void
  }
  // Automatic Open Graph / meta preview for an ordinary public web link in a reply.
  'links.preview': {
    params: { url: string }
    result: WebLinkPreviewResult
  }
  // A picture of a reply that lies on the web, kept with the session once it was loaded; its bytes
  // are read with `sessions.blob`.
  'links.image': {
    params: { sessionId: string; url: string; ask: RemoteImageAsk }
    result: RemoteImageResult
  }
  'links.cancelImage': { params: { sessionId: string; url: string }; result: void }
  // Kettu's commands that the plugins that are on and the user's own folder hold, for the slash list.
  'commands.list': { params: void; result: { commands: KettuCommand[] } }
  // Kettu's roles that the plugins that are on and the user's own folder hold, for New session and sessions.
  'roles.list': { params: void; result: { roles: KettuRole[] } }
  // Full role definitions (including instructions and dependencies) for Settings > Roles.
  'roles.listEditable': {
    params: void
    result: { roles: EditableKettuRole[]; rolesDir: string; occupiedSlugs?: string[] }
  }
  // Creates or updates a user-authored role Markdown file under marketplace/roles/<slug>.md.
  'roles.save': { params: SaveKettuRoleParams; result: { role: EditableKettuRole } }
  // Deletes a user-authored role Markdown file under marketplace/roles/<slug>.md.
  'roles.delete': { params: { slug: string }; result: void }
  // Workflows: the user's library. See workflow; an older host also sends the ones it shipped with.
  'workflows.list': { params: void; result: WireWorkflowEntry[] }
  'workflows.read': {
    params: { workflowId: string }
    result: {
      entry: WireWorkflowEntry
      text: string | null
      /**
       * What was approved before the file changed; null while unapproved or unchanged. Absent from
       * an older host.
       */
      approved?: ApprovedWorkflow | null
      /** A new version waiting for approval beside the approved one. Absent from an older host. */
      pending?: PendingWorkflowRead | null
    }
  }
  // Unapproved until `workflows.approve` names the hash the user was shown.
  'workflows.add': { params: WorkflowAddSource; result: WireWorkflowEntry }
  // Creates or updates a user-authored workflow YAML from the editor and optionally approves it.
  'workflows.save': { params: WorkflowSaveParams; result: WorkflowSaveResult }
  // Generates or refines a format: 2 workflow YAML in place for Stage 1 planning.
  'workflows.plan': { params: WorkflowPlanParams; result: WorkflowPlanResult }
  // Cancels an in-flight `workflows.plan` request identified by its client-provided `planId`.
  'workflows.cancelPlan': { params: { planId: string }; result: { cancelled: boolean } }
  // Reads a GitHub workflow again; a changed file waits for approval again.
  'workflows.update': {
    params: { workflowId: string }
    result: { entry: WireWorkflowEntry; changed: boolean }
  }
  // Approves the file the user was shown; naming a waiting version's hash makes it the one used.
  'workflows.approve': {
    params: { workflowId: string; hash: string }
    result: ApprovedWorkflowEntry<WireWorkflowEntry>
  }
  // Keeps the user's own file over the waiting version of that hash, which is not offered again. An
  // older host has no such method and leaves `keepable` off its waiting versions.
  'workflows.keepMine': {
    params: { workflowId: string; hash: string }
    result: WireWorkflowEntry
  }
  // Puts back the user's file an approval replaced, its approval and the waiting version with it.
  'workflows.undoApprove': {
    params: { workflowId: string; copyId: string }
    result: WireWorkflowEntry
  }
  'workflows.remove': { params: { workflowId: string }; result: void }
  // Who does a step for every task of the workflow; null goes back to Auto.
  'workflows.pin': {
    params: { workflowId: string; stepId: string; pick: StepPick | null }
    result: WireWorkflowEntry
  }
  // 切换工作流启用或隐藏状态；关闭后新建会话与 Agent 建议自动过滤该工作流。
  'workflows.setEnabled': {
    params: { workflowId: string; enabled: boolean }
    result: WireWorkflowEntry
  }
  'workflows.settings': { params: void; result: WorkflowSettings }
  'workflows.setSettings': { params: WorkflowSettingsChange; result: WorkflowSettings }
  // The cards the workflow tools leave in a session: a suggestion to run a requirement through a
  // workflow, and a workflow an agent wrote for the user to keep.
  'workflows.suggestions': { params: { sessionId: string }; result: WorkflowSuggestion[] }
  // The file a card drew, for View file.
  'workflows.suggestionFile': { params: { id: string }; result: { text: string } }
  // Start (Retry after a failed item) answers once Start is under way; `workflows.suggestion`
  // events follow its items. Decline is Do it here, reconsider is Use it instead.
  'workflows.answerSuggestion': {
    params: {
      id: string
      answer: 'start' | 'decline' | 'another' | 'reconsider' | 'save' | 'not_save' | 'revoke'
      // Optional short reason when manually revoking a suggestion card.
      reason?: string
      // The first step's agent and its option values, as the session runs them.
      agentId?: AgentId
      options?: Record<string, string | boolean>
      // Explicit task-level permission override for `start`, or `'inherit'` for the source session.
      permissionMode?: WorkflowPermissionMode | 'inherit'
      // Optional per-task step model policy for `start`: Auto or locked Agent/model/effort.
      stepModel?: TaskStepModelPolicy
      // Optional global circuit breaker overrides for `start` (`null` clears workflow default).
      maxRounds?: number | null
      maxDurationMinutes?: number | null
      // Optional workspace selection for `start`: `false` runs in the project folder, or worktree options.
      worktree?: TaskWorktreeChoice
      // Steps the user left out on the card, by id, for `start`.
      skip?: string[]
      // Optional BCP 47 UI language tag of the client starting the task, for auto-generated titles.
      language?: string
    }
    result: WorkflowSuggestion
  }
  // Tasks: a requirement run through a workflow, one session per step.
  'tasks.list': { params: void; result: TaskSummary[] }
  'tasks.get': { params: { taskId: string }; result: TaskView }
  // The summaries of its steps' sessions still there, which the session list leaves out.
  'tasks.sessions': { params: { taskId: string }; result: SessionSummary[] }
  // Which roles its steps name are missing on the computers they run on, for a library workflow
  // or the text of one not saved yet, with the choices the start would be given.
  'tasks.checkRoles': {
    params: Pick<TaskStart, 'pins' | 'stepOverrides' | 'stepRoles'> &
      ({ workflowId: string } | { text: string })
    result: RoleCheck
  }
  // `from` is the session whose agent suggested it.
  'tasks.start': {
    params: TaskStart & { from?: { sessionId: string }; requestId?: string }
    result: TaskView
  }
  // Approves what a step handed in, or sends it back to the same step with a note.
  'tasks.review': {
    params: { taskId: string; roundId: string; approve: boolean; note?: string }
    result: TaskView
  }
  // The user's outcome on a step the workflow gives them.
  'tasks.answer': {
    params: { taskId: string; roundId: string; outcome: string; note?: string }
    result: TaskView
  }
  // Submits user input (text, choice, attachments) on an `input` step and immediately advances.
  'tasks.triggerInput': {
    params: {
      taskId: string
      stepId: string
      roundId?: string
      text?: string
      choice?: string
      outcome?: string
      attachments?: StepInputAttachment[]
      requestId?: string
    }
    result: TaskView
  }
  // Explicitly completes an active `collab` (interactive) step and advances to the next step.
  'tasks.completeStep': {
    params: {
      taskId: string
      stepId: string
      roundId?: string
      outcome?: string
      note?: string
    }
    result: TaskView
  }
  // Retriggers any step with new user instructions/attachments, stopping downstream work and re-running.
  'tasks.retriggerStep': {
    params: {
      taskId: string
      stepId: string
      text?: string
      choice?: string
      outcome?: string
      attachments?: StepInputAttachment[]
      /** The same for a call repeated because its answer was lost, which runs once. */
      requestId?: string
    }
    result: TaskView
  }
  // Leaves a step out, or takes it in again with `skip: false`. A step at work stops and the task
  // goes on after it with every change kept; taking in a step already passed stops what came after.
  'tasks.skipStep': {
    params: { taskId: string; stepId: string; skip: boolean }
    result: TaskView
  }
  // Ends the task as done where it is: what runs stops, the steps after it are not done.
  'tasks.finishEarly': { params: { taskId: string }; result: TaskView }
  // Gives a finished step another of its outcomes and goes on from there, stopping what came after.
  'tasks.changeOutcome': {
    params: { taskId: string; stepId: string; outcome: string; note?: string }
    result: TaskView
  }
  // Lets a step that waits for the user, or is held by them, go on.
  'tasks.retry': { params: { taskId: string; stepId: string; note?: string }; result: TaskView }
  // 清除失效或卡死的异步待答标志并唤醒当前步骤续报（兜底 KR-P4SZS2）。
  'tasks.clearAsking': { params: { taskId: string; roundId: string }; result: TaskView }
  // 从失步/异常停止的轮次原地重开该步骤继续执行（兜底 KR-N4KHC3）。
  'tasks.reopenRound': {
    params: { taskId: string; roundId: string; note?: string }
    result: TaskView
  }
  // 远端主机离线时将该步骤降级切回本机继续执行。
  'tasks.runLocal': { params: { taskId: string; stepId: string }; result: TaskView }
  // 退回达到上限后单次追加 +1 轮上限并继续推进。
  'tasks.extendSendBackLimit': { params: { taskId: string; stepId: string }; result: TaskView }
  // 命中全局时长或轮数熔断后，由人工追加轮数/时长（或解除上限）并恢复推进。
  'tasks.extendCircuitBreaker': {
    params: {
      taskId: string
      addRounds?: number
      addDurationMinutes?: number
      unlimited?: boolean
      note?: string
    }
    result: TaskView
  }
  // 为本次工作流标记跳过本地套餐限额预检并立即恢复当前受限步骤。
  'tasks.ignorePlanLimits': {
    params: { taskId: string; stepId?: string; note?: string }
    result: TaskView
  }
  // Adjusts a running task's effective Auto candidate pool without modifying global settings.
  'tasks.setAutoPool': {
    params: { taskId: string; pool: AutoModelCandidate[] | null }
    result: TaskView
  }
  // Explicitly permits same-model review for a step blocked by a review-separation pool conflict.
  'tasks.allowSharedReview': {
    params: { taskId: string; stepId: string }
    result: TaskView
  }
  'tasks.cancel': { params: { taskId: string }; result: TaskView }
  // What removing a branch worktree an ended task left would lose, then its removal as shown.
  'tasks.inspectWorktree': { params: { taskId: string; lane: string }; result: WorktreeInspection }
  'tasks.leftWorktrees': { params: { taskId: string }; result: TaskLeftWorktree[] }
  'tasks.removeWorktree': {
    params: { taskId: string; lane: string; expected: WorktreeInspection }
    result: TaskWorktreeRemoved
  }
  // A task that is not running, with its steps' sessions.
  'tasks.delete': { params: { taskId: string }; result: void }
  // A note for the running steps and every later one.
  'tasks.note': { params: { taskId: string; text: string }; result: TaskView }
  // Who does a step for this task only; null goes back to what the workflow's page says.
  'tasks.pin': {
    params: { taskId: string; stepId: string; pick: StepPick | null }
    result: TaskView
  }
  'tasks.update': {
    params: {
      taskId: string
      title?: string
      pinned?: boolean
      pinScope?: SessionPinScope
      archived?: boolean
      unread?: boolean
      permissionMode?: WorkflowPermissionMode
    }
    result: TaskView
  }
  // Save as my workflow: the workflow an agent wrote for a task that ended done, into the library.
  'tasks.saveWorkflow': { params: { taskId: string }; result: WireWorkflowEntry }
  // Publish to the Marketplace: asks the agent of the conversation the task started from to make
  // that workflow general and publish it, which waits for the user in its card.
  'tasks.publishWorkflow': { params: { taskId: string }; result: void }
  // The window's prepared session for New session; `replace` opens a new one even when it holds one.
  'sessions.prepare': {
    params: {
      agentId: AgentId
      projectPath: string | null
      projectOwner?: string // as in sessions.create
      parentId?: string
      options?: Record<string, string | boolean>
      /** 显式指定预建会话使用的模型服务商；传 null 表示显式切回官方账号；省略时沿用默认配置。 */
      provider?: SessionProviderView | null
      replace?: boolean
    }
    result: SessionSummary
  }
  'sessions.discard': { params: { sessionId: string }; result: void }
  // `fork`: a copy of the session is imported instead, for one another program still has open.
  'sessions.import': {
    params: SessionImportParams
    result: SessionSummary
  }
  // Dual-channel (disk primary, protocol fallback) Session Import 2.0 discovery across harnesses.
  'sessions.discoverImportable': {
    params: DiscoverImportableParams
    result: DiscoverImportableResult
  }
  // Reads on for the titles of listed sessions marked `titlePending`, a few at a time.
  'sessions.importableTitles': {
    params: ImportableTitlesParams
    result: ImportableTitlesResult
  }
  // Ephemeral on-demand preview for a discovered importable session (never persisted or logged).
  'sessions.previewImportable': {
    params: PreviewImportableParams
    result: SessionImportPreview
  }
  // Bounded concurrent batch import without re-paginating `listSessions` per item.
  'sessions.importBatch': {
    params: SessionImportBatchParams
    result: SessionImportBatchResult<SessionSummary>
  }
  // Registers an isolated CLI config directory as an independent Kettu Agent without copying credentials.
  'sessions.registerImportConfigDir': {
    params: RegisterImportConfigDirParams
    result: RegisterImportConfigDirResult
  }
  'sessions.open': {
    params: { sessionId: string }
    result: SessionSnapshot
    deviceResult: SessionSnapshot | DigestedSnapshot
  }
  // With `from`, every entry from that position on, as a replica that holds older pages needs.
  'sessions.snapshot': {
    params: { sessionId: string; from?: number }
    result: SessionSnapshot
    deviceResult: SessionSnapshot | DigestedSnapshot
  }
  // With `from`, reaching back toward the turn holding that position (bounded by PAGE_LIMIT).
  'sessions.page': {
    params: { sessionId: string; before: number; from?: number }
    result: OlderPage
    deviceResult: OlderPage | DigestedPage
  }
  // A bounded window around `from` or `entryId` strictly below `before`, for outline/search jumps
  // and on-demand gap loading without pulling the entire intervening history.
  'sessions.pageWindow': {
    params: {
      sessionId: string
      before: number
      from?: number
      entryId?: string
      alignTurn?: boolean
    }
    result: PageWindow
    deviceResult: PageWindow | DigestedPageWindow
  }
  // One entry whole, as a device whose page held its tool output as a digest opens it.
  'sessions.entry': { params: { sessionId: string; entryId: string }; result: ThreadEntry }
  // What waits for the user's answer in the session, in thread order: what its summary's
  // `permissionCount` counts. No entries for a closed session, where none waits. `askedAt`: when
  // each began to wait, by entry id, in ms since the epoch; absent from older hosts.
  // `suggestions`: the workflow suggestions that wait for Start or Do it here, which the count
  // includes, until answered or the session's next turn starts; `workflows.answerSuggestion`
  // answers them, and one a turn passed too. Absent from older hosts.
  'sessions.requests': {
    params: { sessionId: string }
    result: {
      entries: ThreadEntry[]
      askedAt?: Record<string, number>
      suggestions?: WorkflowSuggestion[]
    }
  }
  'sessions.outline': { params: { sessionId: string }; result: { entries: OutlineEntry[] } }
  // The session's requests to its model, read from the agent's own record of the session: the
  // newest page, or the one before `before`. Null when Kettu cannot read this agent's record.
  'sessions.modelRequests': {
    params: { sessionId: string; before?: string }
    result: ModelRequestsPage | null
  }
  // What the whole record holds beyond its pages: the request count, the cost the agent reckons
  // and the system prompt and tools. Null as for `sessions.modelRequests`.
  'sessions.modelRequestsOverview': {
    params: { sessionId: string }
    result: ModelRequestsOverview | null
  }
  // A request's records as the agent wrote them, `raw` naming them as a page gave it, or `system`
  // for the system prompt and tools; long strings folded unless `full`.
  'sessions.modelRequestRaw': {
    params: { sessionId: string; raw: string; full?: boolean }
    result: ModelRequestRaw
  }
  // The sessions whose messages hold every word of `query`, most recently updated first, each
  // with its latest such message; the sessions a session list shows, at most 100. Empty for a
  // query of fewer than 2 characters. Set `includeArchived` to also search archived sessions and
  // sessions inside archived projects on demand. `indexing` is present while the index is built,
  // and the hits may then be fewer than there are.
  'sessions.search': {
    params: { query: string; includeArchived?: boolean }
    result: { hits: ConversationHit[]; indexing?: SearchIndexing | null }
  }
  // The messages of one session that hold every word of `query`, oldest first, for finding in the
  // session on screen: user messages and replies as in `sessions.search`, at most 500, the
  // newest when there are more (`capped`). Empty for a query of fewer than 2 characters.
  'sessions.find': {
    params: { sessionId: string; query: string }
    result: { matches: SessionFindMatch[]; capped: boolean; indexing?: SearchIndexing | null }
  }
  // What the session made, for its card in the sidebar; empty for a session without a thread.
  'sessions.outputs': { params: { sessionId: string }; result: SessionOutputs }
  // Summarizes the messages without a title; empty while a summary of the session runs.
  'sessions.outlineTitles': { params: { sessionId: string }; result: { titles: OutlineTitle[] } }
  // Translates a displayed thinking summary into `language` (a BCP 47 tag) using the configured
  // thinking translation model (or falling back to the lightweight task model) without mutating
  // the stored thread entry. `auto` marks one nobody asked for, which runs once for every window:
  // asked again, it answers with the first outcome, and with `unavailable` without a usable agent.
  'sessions.translateThought': {
    params: {
      sessionId: string
      entryId: string
      text: string
      language: string
      auto?: boolean
    }
    result: {
      translation: string
      agent: string
      model?: string | null
      fallbackFrom?: string | null
    }
  }
  'sessions.watch': { params: { sessionId: string }; result: void }
  'sessions.unwatch': { params: { sessionId: string }; result: void }
  // The sessions a port shows in front, none for a page; a turn that ends out of view is unread.
  // `focused` reports whether that window has OS focus (defaults to true when omitted). `opened`
  // names those the user just opened, which ends their manual unread mark; without it, as from an
  // older client, each one that comes into view counts as opened. `reminders` says that the client
  // shows reminders itself, so opening a session does not handle its due one.
  'sessions.show': {
    params: { sessionIds: string[]; focused?: boolean; opened?: string[]; reminders?: boolean }
    result: void
  }
  'sessions.prompt': { params: SessionSendParams; result: void }
  'sessions.send': { params: SessionSendParams; result: { itemId: string | null } }
  /**
   * Whether a message sent with `requestId` ran, for a client that got no answer to it. `scope` is
   * what it was to: the id of its session, Bot or task, or the method for a start of one.
   */
  'sessions.checkSend': {
    params: { scope: string; requestId: string }
    result: { sent: boolean; pending?: boolean }
  }
  // The user started typing in it: a Claude Code session whose agent was let go attaches now, so
  // the message need not wait for its start. Nothing is sent; unused, it is let go again.
  'sessions.attachEarly': { params: { sessionId: string }; result: void }
  'sessions.cancel': { params: { sessionId: string }; result: void }
  'sessions.goalAction': {
    params: { sessionId: string; action: SessionGoalAction }
    result: SessionGoal | null
  }
  // What ending these sessions and their sub-sessions would stop, for the ones with any.
  'sessions.runningWork': { params: { sessionIds: string[] }; result: { sessions: RunningWork[] } }
  // Live or stored usage for these sessions, for rolling up a session family's tokens and cost.
  'sessions.usages': { params: { sessionIds: string[] }; result: { sessions: SessionUsageItem[] } }
  // The memory state, the rule idle Claude Code sessions follow and any version in fallback.
  'sessions.idleRelease': { params: void; result: IdleReleaseState }
  // A window of this computer has drawn what it opened with, so the host goes on with what it put
  // off at its start.
  'launch.shown': { params: void; result: void }
  // The host's load now, then `host.load` every LOAD_READ_MS to this port until the watch's lease
  // of LOAD_LEASE_MS ends; asking again renews it. The host reads its load only while watched.
  'host.load.watch': { params: void; result: HostLoadWatch }
  'host.load.unwatch': { params: void; result: void }
  // Stops one background task of the session, as the session board's Stop does.
  'sessions.stopTask': { params: { sessionId: string; taskId: string }; result: void }
  // The end of a background task's output, at most 8 KiB, for the session board.
  'sessions.taskOutput': {
    params: { sessionId: string; taskId: string }
    result: { output: string; truncated: boolean }
  }
  // 后台任务完整运行日志的分段读取接口（突破 8 KiB 限制，支持按字节偏移向前分页加载）。
  'sessions.taskLog': {
    params: { sessionId: string; taskId: string; maxBytes?: number; beforeOffset?: number }
    result: TaskLogResult
  }
  'sessions.retry': {
    // `startOver` goes on in a new conversation of the agent, where the error offers it.
    params: { sessionId: string; switchAgent?: RetrySwitchAgentParams; startOver?: boolean }
    result: void
  }
  // Drops the continuation Kettu planned after the plan window that stopped the last turn resets.
  'sessions.cancelContinue': { params: { sessionId: string }; result: void }
  'sessions.planContinue': { params: { sessionId: string }; result: void }
  // Explicitly resumes a session interrupted by a host restart, update, or crash.
  'sessions.resumeInterrupted': { params: { sessionId: string }; result: { resumed: boolean } }
  // Dismisses the interrupted-by-restart marker on a session without sending a prompt.
  'sessions.dismissInterrupted': { params: { sessionId: string }; result: void }
  // Permanently dismisses a recovered `turn_failed` notice entry and broadcasts the update.
  'sessions.dismissNotice': { params: { sessionId: string; entryId: string }; result: void }
  // Takes the session back to before `entryId`, one of the user's messages: the turns from it on
  // are set aside until the next send, and its content comes back for the composer. `draft` is
  // what the composer held, which Put back gives back.
  'sessions.rewind': {
    params: { sessionId: string; entryId: string; draft: UserContent[] }
    result: { content: UserContent[] }
  }
  // Brings back the turns an edit set aside, with the draft the composer held before it.
  'sessions.putBack': { params: { sessionId: string }; result: { draft: UserContent[] } }
  // Previews undoing the file changes of one turn without writing to disk.
  'sessions.previewUndoTurn': {
    params: { sessionId: string; toolIds: string[] }
    result: TurnUndoPreview
  }
  // Re-verifies current disk files against `expectedDigests` and applies the turn undo all-or-nothing.
  'sessions.undoTurn': {
    params: { sessionId: string; toolIds: string[]; expectedDigests: TurnUndoFileDigest[] }
    result: TurnUndoResult
  }
  // `entryId`: a reply's agent message, to fork the session up to its turn; see the session model.
  // A fork of a session in a worktree gets its own, from the source's branch, unless `same`.
  'sessions.fork': {
    params: { sessionId: string; entryId?: string; worktree?: 'new' | 'same' }
    result: SessionSummary
  }
  // Reads the native conversation branch tree inside a single session (Pi).
  'sessions.branches': {
    params: { sessionId: string }
    result: SessionBranchesResult
  }
  // Switches the session's active native branch to `branchId`, syncing history and next-turn context.
  'sessions.switchBranch': {
    params: { sessionId: string; branchId: string }
    result: SessionBranchesResult
  }
  // What removing the session's worktree would lose, and the other sessions still in it.
  'worktrees.inspect': {
    params: { sessionId: string }
    result: WorktreeInspection & { others: string[] }
  }
  // Removes it, and its branch when `delete` and safe; refused with `conflict` when it changed
  // since `expected` was read.
  'worktrees.remove': {
    params: { sessionId: string; branch: 'keep' | 'delete'; expected: WorktreeInspection }
    result: SessionSummary
  }
  'worktrees.retrySetup': { params: { sessionId: string }; result: void }
  // Goes on without the setup command; what waited for it is sent.
  'worktrees.skipSetup': { params: { sessionId: string }; result: void }
  // The output kept of the last setup run, or with `from` what it wrote after that offset:
  // `log` starts at `start` and ends at `end`, counted in characters from the run's start, and a
  // `start` other than `from` means the kept output no longer reaches back there.
  'worktrees.setupLog': {
    params: { sessionId: string; from?: number }
    result: { log: string; start?: number; end?: number }
  }
  // Adds another project repository into a running task-folder worktree on the same branch.
  'worktrees.addRepository': {
    params: { sessionId: string; repositoryPath: string; base?: string }
    result: SessionWorktree
  }
  // Hands the session to another agent or role between turns and sends `content` as its first turn;
  // `options` are the values chosen for that agent, `summarize` asks it to summarize first.
  'sessions.switchAgent': {
    params: {
      sessionId: string
      agentId: AgentId
      content: UserContent[]
      options?: Record<string, string | boolean>
      /** Target third-party model provider; null switches explicitly back to official login. */
      provider?: SessionProviderView | null
      /** Target role reference, null to exit the current role, or undefined to keep it. */
      role?: string | null
      summarize?: boolean
      language?: string
      requestId?: string
      unarchive?: boolean
    }
    result: void
  }
  // Lists agents on this host that the user can manually delegate a task to from `sessionId`,
  // along with each target's #2727 effective permission mode and ceiling.
  'sessions.delegateAgents': {
    params: { sessionId: string }
    result: DelegateAgentsResult
  }
  // Spawns a delegated child session directly for `agentId` under `sessionId` in the same host
  // and project, enforcing #2727 permission inheritance and reporting completion or failure back.
  'sessions.delegate': {
    params: {
      sessionId: string
      agentId: AgentId
      content: UserContent[]
      mode?: string
      title?: string
      language?: string
      requestId?: string
    }
    result: SessionSummary
  }
  // Records a user-initiated cross-host delegation notice or completion/failure report in the
  // origin session's thread (idempotent by delegationId + phase).
  'sessions.recordRemoteDelegation': {
    params: RemoteDelegationRecordParams
    result: { entryId: string }
  }
  // 统一跨机调度 RPC：返回本机可用 Agent、选项缓存与角色列表。
  'sessions.toolCatalog': {
    params: { agentId?: AgentId; limits?: true }
    result: RemoteAgentCatalog
  }
  // 统一跨机调度 RPC：返回单会话摘要、最新完整回复、权限模式与模型选项。
  'sessions.toolInspect': {
    params: { sessionId: string }
    result: RemoteSessionInspect
  }
  // Records the files again before a paired computer's step sends its next round to the session.
  'sessions.recordStepPaths': {
    params: { sessionId: string }
    result: { recorded: boolean }
  }
  // The files changed since then that `allowedPaths` does not cover.
  'sessions.checkStepPaths': {
    params: { sessionId: string; allowedPaths: string[] }
    result: RemoteStepPaths
  }
  // 统一跨机调度 RPC：返回单会话的全部格式化轮次历史，用于远端分页读取。
  'sessions.toolHistory': {
    params: { sessionId: string }
    result: { turns: RemoteHistoryTurn[] }
  }
  // 统一跨机调度 RPC：向任意会话发送后续消息或紧急插话（含来源标注）。
  'sessions.toolSend': {
    params: ToolSendParams
    result: RemoteToolDelivery
  }
  // A Bot's message into one of the user's sessions, as a turn of its own at most at the Bot's level.
  'sessions.botSend': {
    params: ToolSendParams & { from: FromSession }
    result: RemoteToolDelivery
  }
  // 统一跨机调度 RPC：停止目标会话及其可选级联子代理与后台任务。
  'sessions.toolStop': {
    params: { sessionId: string; cascade?: boolean }
    result: RemoteToolStopResult
  }
  /** Internal tool/Bot archive RPC for remote work sessions without bypassing user read-only guards. */
  'sessions.toolArchive': {
    params: { sessionId: string; subSessions?: boolean; summary?: AutoArchiveSummaryPayload }
    result: void
  }
  /** Internal tool/Bot rename RPC for remote work sessions without bypassing user read-only guards. */
  'sessions.toolRename': {
    params: { sessionId: string; title: string | null }
    result: void
  }
  /** 统一跨机调度 RPC：受控清除目标会话的未读标记（严禁误清除等待审批或错误状态）。 */
  'sessions.toolMarkRead': {
    params: { sessionId: string }
    result: RemoteToolMarkReadResult
  }
  /** 统一跨机调度 RPC：原地切换目标会话的智能体、模型、思考强度、速度档位或权限模式，可选附带续跑消息。 */
  'sessions.toolSwitchAgent': {
    params: {
      sessionId: string
      agentId: AgentId
      options?: Record<string, string | boolean>
      mode?: string
      maxRank?: ModeRank
      summarize?: boolean
      text?: string
      from?: FromSession
      botUserSession?: boolean
    }
    result: RemoteToolSwitchAgentResult
  }
  /** Internal Bot RPC forwarding a Bot or escalated user decision back to a remote work session. */
  'sessions.toolRespondPermission': {
    params: {
      sessionId: string
      requestId: string
      optionId?: string
      note?: string
      answers?: QuestionAnswer[]
      values?: FormValues
    }
    result: { permissionResult: NonNullable<ToolEntry['permissionResult']> }
  }
  /** Copies a local Bot work session into a normal user session in the same project, stopping the original. */
  'sessions.copyBotWork': {
    params: { sessionId: string }
    result: { session: SessionSummary }
  }
  /** Permanently deletes a local Bot work session without bypassing user read-only guards for regular callers. */
  'sessions.deleteBotWork': {
    params: { sessionId: string }
    result: void
  }
  /** The delivery of a Bot work session another computer started: read, answered or cleaned up there. */
  'sessions.botWorkDelivery': {
    params: { sessionId: string } & BotWorkDeliveryOp
    result: BotWorkDeliveryAnswer
  }
  // 主机侧统一手动跨机委派入口（收编原前端 localStorage 跨机委派逻辑）。
  'sessions.dispatchRemote': {
    params: RemoteDispatchParams
    result: RemoteDispatchResult
  }
  'sessions.context': { params: { sessionId: string }; result: ContextBreakdown | null }
  'sessions.contextEstimates': { params: { sessionId: string }; result: ContextEstimates | null }
  'sessions.queue': {
    /** `comments` for a message built from comments on passages, which its queue row shows. */
    params: {
      sessionId: string
      content: UserContent[]
      comments?: QueuedComments
      commentBatch?: CommentBatchMessage
      language?: string
      /**
       * The client's id of this message, as on every other method that sends one: a retry with it
       * gets the first answer and runs nothing, after a restart of the host too.
       */
      requestId?: string
      unarchive?: boolean
    }
    result: { itemId: string | null } // null when it was sent at once
  }
  /**
   * Runs a shell code block of the session's agent's reply in a new terminal of the session, and
   * unless `notify` is false tells the agent which, queued while a turn runs. `notified` is false
   * when that message could not go, or the agent cannot follow terminals (`followsTerminals`),
   * while the terminal runs anyway.
   */
  'sessions.runCommand': {
    params: { sessionId: string; command: string; notify: boolean }
    result: { terminalId: string; notified: boolean }
  }
  /**
   * 在当前会话的工作目录（含 worktree）对应的内置终端中一键运行已持久化的项目脚本。
   */
  'sessions.runProjectScript': {
    params: { sessionId: string; scriptId: string }
    result: { terminalId: string }
  }
  'sessions.unqueue': {
    params: { sessionId: string; itemId: string; holdForUndo?: boolean; holdForEdit?: boolean }
    result: void
  }
  'sessions.restoreUnqueued': {
    params: { sessionId: string; itemId: string }
    result: { restored: boolean }
  }
  'sessions.discardUnqueued': {
    params: { sessionId: string; itemId: string }
    result: void
  }
  'sessions.steer': {
    params: { sessionId: string; itemId: string; quickReply?: true }
    result: void
  }
  /** Escalates an unread non-interrupting quick-reply steer to an immediate interrupting steer. */
  'sessions.interruptSteer': {
    params: { sessionId: string; entryId: string }
    result: { interrupted: boolean }
  }
  /** Sends a message plugins changed again as the user wrote it, queued while a turn runs. */
  'sessions.sendOriginal': { params: { sessionId: string; entryId: string }; result: void }
  /**
   * Sends the message of the latest turn again as it was, where that turn ended with an empty
   * reply; `entryId` is its `turn_end`. Refused while a turn runs.
   */
  'sessions.retryEmpty': {
    params: { sessionId: string; entryId: string; language?: string; requestId?: string }
    result: void
  }
  // Steers where the agent can; otherwise stops the turn and sends the prompt as the next one.
  'sessions.sendNow': { params: { sessionId: string; itemId: string }; result: void }
  'sessions.resumeQueue': { params: { sessionId: string }; result: void }
  // An image or pasted text the thread store keeps for a sent attachment, by its hash.
  'sessions.blob': { params: { sessionId: string; hash: string }; result: AttachmentBytes }
  'sessions.setConfigOption': {
    params: {
      sessionId: string
      optionId: string
      value: string | boolean
      remember?: boolean
    }
    result: void
  }
  // Lists the models the agent offers now in a session that listed them when it attached.
  'sessions.refreshModels': { params: { sessionId: string }; result: void }
  /**
   * Use now: the agent lets go of the session between turns, so its next attach has the
   * library's MCP servers as they are.
   */
  'sessions.applyMcp': { params: { sessionId: string }; result: void }
  /**
   * Ends the session's agent and opens the same session again with the extensions as they are.
   * While a turn runs, `now` stops it and `afterTurn` waits for its end. Answers once accepted;
   * `SessionView.restart` tells how it goes.
   */
  'sessions.restart': { params: { sessionId: string; when: 'now' | 'afterTurn' }; result: void }
  // Takes back a restart that still waits for the turn.
  'sessions.cancelRestart': { params: { sessionId: string }; result: void }
  // Hides `SessionView.restartHint` until the extensions change again.
  'sessions.dismissRestartHint': { params: { sessionId: string }; result: void }
  // The library servers the session's agent was handed, with their state.
  'sessions.mcpServers': { params: { sessionId: string }; result: SessionMcpServer[] }
  // Reconnects one, or turns it off or on for this session alone.
  'sessions.mcpServer': {
    params: { sessionId: string; serverId: string; action: 'reconnect' | 'off' | 'on' }
    result: void
  }
  // title null: back to the agent's title.
  'sessions.rename': { params: { sessionId: string; title: string | null }; result: void }
  // Toggles a Bot work session between Bot-private and Project-visible collaborative state in place.
  'sessions.setBotWorkVisibility': {
    params: { sessionId: string; visibility: BotWorkVisibility }
    result: void
  }
  // Regenerates the session's title with the configured lightweight model from its conversation
  // context in `language` (or the host's UI language when omitted), overriding any previous title.
  'sessions.regenerateTitle': {
    params: { sessionId: string; language?: string }
    result: { title: string; agent?: string; fallbackFrom?: string }
  }
  'sessions.close': { params: { sessionId: string }; result: void }
  'sessions.pin': {
    params: { sessionId: string; pinned: boolean; scope?: SessionPinScope }
    result: void
  }
  /**
   * `subSessions: false` archives the session alone, its sub-sessions staying in the list on their
   * own until it is restored; without it, its whole tree is archived.
   */
  'sessions.archive': {
    params: { sessionId: string; subSessions?: boolean }
    result: SessionChangeOutcome | undefined
  }
  /**
   * Archives all idle/completed direct sub-sessions started by `sessionId` without affecting
   * running sub-sessions or unrelated user sessions.
   */
  'sessions.archiveCompletedSubsessions': {
    params: { sessionId: string; includeFailed?: boolean; excludeIds?: string[] }
    result: {
      archived: Array<{ id: string; title: string }>
      skipped: Array<{ id: string; title: string; reason: string }>
    }
  }
  'sessions.unarchive': { params: { sessionId: string }; result: SessionChangeOutcome | undefined }
  // unread false: seen, as showing it would mark it.
  'sessions.markUnread': { params: { sessionId: string; unread: boolean }; result: void }
  // Detaches a GitHub PR, issue or stack URL from the session's board and sidebar references.
  'sessions.dismissReference': { params: { sessionId: string; url: string }; result: void }
  'sessions.delete': { params: { sessionId: string }; result: SessionChangeOutcome | undefined }
  // Once per index: the sessions left with no message go, except `keep`, those with a draft.
  'sessions.removeEmpty': { params: { keep: string[] }; result: void }
  // The sessions this client holds an unsent draft for, all of them, which are not archived on
  // their own; ids that are not this host's are left out.
  'sessions.reportDrafts': { params: { sessionIds: string[] }; result: void }
  // The damaged files the user has not been told of; `seen` marks those with these ids as told.
  'sessions.unreadable': { params: { seen?: string[] }; result: UnreadableNotice[] }
  // How many sessions archiving after these days without activity would take now.
  'sessions.countInactive': { params: { days: IdleArchiveDays }; result: { count: number } }
  // Messages the host kept to give back, oldest first, for a session or for New session (null);
  // with no sessionId, every one.
  'sessions.takeReturned': { params: { sessionId?: string | null }; result: ReturnedMessage[] }
  'sessions.removeAll': { params: void; result: void }
  // One of `optionId`, `answers` and `values`: a question's answers go together, only those given;
  // `values` submits an MCP server's form. `note` goes with an option that takes one.
  'permissions.respond': {
    params: {
      sessionId: string
      requestId: string
      optionId?: string
      note?: string
      answers?: QuestionAnswer[]
      values?: FormValues
    }
    result: void
  }
  // Reading the status also keeps the project live on the connection, until `git.unwatch`. A
  // client that watches a project from several screens gives each a `watcher` of its own, which
  // `git.unwatch` names, so one screen leaving leaves the others watching.
  'git.status': { params: { projectPath: string; watcher?: string }; result: GitStatus }
  // One summary per git repository of the project, read once and cached briefly; it keeps none
  // of them live, which `git.status` on its `root` does. With `repositories`, only of those named,
  // by their paths; hosts from before it answer with all of them.
  'git.repositories': {
    params: { projectPath: string; repositories?: string[] }
    result: RepositorySummary[]
  }
  'git.unwatch': { params: { projectPath: string; watcher?: string }; result: void }
  'git.fetch': { params: { projectPath: string }; result: GitOperation }
  'git.pull': { params: { projectPath: string }; result: GitOperation }
  // Publishes the branch when it has no upstream; optional tags push atomically with the branch.
  'git.push': {
    params: { projectPath: string; remote: string; branch: string; tags?: string[] }
    result: GitOperation
  }
  // On-demand detection of local tags on unpushed commits missing from the target remote.
  'git.pushTags': {
    params: { projectPath: string; remote: string; branch?: string }
    result: PushTag[]
  }
  'git.publish': {
    params: { projectPath: string; name: string; visibility: RepositoryVisibility }
    result: GitOperation
  }
  'git.createPullRequest': {
    params: { projectPath: string; title: string; body: string; base: string; draft: boolean }
    /** `existing` when the branch already had this one open, so none was created. */
    result: PullRequest & { existing?: boolean }
  }
  // How the checked out branch's pull request at `url` can be merged, read from the platform now.
  'git.mergeOptions': { params: { projectPath: string; url: string }; result: MergeOptions }
  'git.commit': { params: { projectPath: string; oid: string }; result: CommitDetails }
  'git.changes': { params: { projectPath: string }; result: ChangedFile[] }
  // A commit message for the files' working tree changes, paths as `git.commitChanges` takes them,
  // written by the project's preferred agent from the diffs and the repository's recent commits.
  'git.commitMessage': { params: GitCommitMessageParams; result: string }
  // A pull request's title and description for the branch against `base`, written by the
  // project's preferred agent from the branch's commits and files.
  'git.pullRequestDraft': {
    params: { projectPath: string; base: string }
    result: { title: string; body: string; agent?: string; fallbackFrom?: string }
  }
  'git.incoming': {
    params: { projectPath: string; from: 'upstream' | 'base' }
    result: LogCommit[]
  }
  'git.branches': { params: { projectPath: string }; result: BranchList }
  // Pushes the branch, which has no upstream yet, to one of the repository's remotes and tracks it.
  'git.publishBranch': {
    params: { projectPath: string; remote: string; tags?: string[] }
    result: GitOperation
  }
  // Commits the files' working tree changes, paths relative to the repository root, and nothing else.
  'git.commitChanges': { params: GitCommitChangesParams; result: GitOperation }
  // Amends HEAD with the selected files' working tree changes after re-verifying inside the git
  // lock that HEAD still matches `expectedHead`, is not pushed to any remote, and is not a merge commit.
  'git.amendCommit': { params: GitAmendCommitParams; result: GitOperation }
  'git.init': { params: { projectPath: string }; result: GitOperation }
  // Puts the files back as HEAD has them; an untracked or added file is removed.
  // `entries` names exact `(path, status)` records; `paths` alone is refused when ambiguous.
  'git.discardChanges': {
    params: { projectPath: string; paths?: string[]; entries?: ChangeSelection[] }
    result: GitOperation
  }
  'git.pullRequest': { params: { url: string; fresh?: boolean }; result: PullRequest }
  // A github.com issue URL, which may turn out to be a pull request.
  'git.issue': { params: { url: string; fresh?: boolean }; result: IssueLookup }
  // A github.com pull request stack URL; degrades cleanly when unsupported or unreadable.
  'git.stack': { params: { url: string; fresh?: boolean }; result: PullRequestStackLookup }
  // Lists recent issues/PRs for a GitHub repository, or searches them by number or title.
  'git.searchReferences': {
    params: { owner: string; repo: string; query: string }
    result: RepositoryReferenceSearchResult
  }
  'git.watchReferences': {
    params: { urls: string[]; boardUrls?: string[]; refresh?: boolean }
    result: void
  }
  // A chip's author; null when GitHub's avatar host has no picture for the login.
  'git.avatarUrl': { params: { login: string }; result: string | null }
  // Commit author and co-author GitHub avatars looked up via the user's gh for rows in view.
  'git.commitAuthorAvatars': {
    params: { projectPath: string; commits: CommitAuthorAvatarLookupEntry[] }
    result: Record<string, string | null>
  }
  'git.currentPullRequest': { params: { projectPath: string }; result: PullRequest | null }
  'git.tools': { params: void; result: GitTools }
  'autofix.toggle': { params: AutoFixToggleParams; result: AutoFixWatch }
  'autofix.retry': { params: AutoFixRetryParams; result: AutoFixWatch }
  'autofix.snapshot': { params: AutoFixSnapshotParams | void; result: AutoFixWatch[] }
  // Kettu's own repository through this host's gh; the repository is fixed, never a parameter.
  'star.state': { params: void; result: GitHubStarState }
  // Stars it on the user's click; false when gh could not, and the client opens the page instead.
  'star.add': { params: void; result: boolean }
  // The card or New session's line was closed.
  'star.dismiss': { params: void; result: void }
  // The repository page opened in place of a star, so the prompts end.
  'star.opened': { params: void; result: void }
  // A draft's attachment, kept until it is sent or removed; see attachments in the session model.
  // `grantId`: a file or folder main granted for a pick or a drop. `projectPath` and `path`: one
  // an `@` mention named, relative to the project and checked as `files.read` checks a path.
  // `folderPath`: an existing readable folder on this host, chosen for temporary session-only
  // attachment from a remote or web composer without changing sidebar project settings.
  // `filePath`: an existing readable file on this host, chosen from a remote or web composer's
  // host file browser without uploading through the controlling device.
  'attachments.add': {
    params: {
      source:
        | { bytes: ArrayBuffer; mimeType: string; name: string }
        | { grantId: string }
        | { projectPath: string; path: string }
        | { folderPath: string }
        | { filePath: string }
      thumb: string | null
    }
    result: Attachment
  }
  'attachments.read': { params: { id: string }; result: AttachmentBytes }
  // An image's thumbnail, and its bytes scaled to fit when it was too large: `scaled` null keeps them.
  'attachments.update': {
    params: {
      id: string
      thumb: string | null
      scaled: { bytes: ArrayBuffer; mimeType: string } | null
    }
    result: Attachment
  }
  'attachments.remove': { params: { id: string }; result: void }
  // The ids of these the host still holds, for the drafts that name them; each is kept from now.
  'attachments.held': { params: { ids: string[] }; result: string[] }
  // `known` is the digest of the list the caller holds: while it is still right the answer says so
  // and leaves the list out, which is megabytes in a large project. Nobody waits for a `background`
  // one: its reads let the host's other work go first.
  'files.list': {
    params: { projectPath: string; known?: string; background?: boolean }
    result: FileList
  }
  // Keeps the connection told, with `files.changed`, when the project's folder changes on disk,
  // until `files.unwatch`.
  'files.watch': { params: { projectPath: string }; result: void }
  'files.unwatch': { params: { projectPath: string }; result: void }
  // A folder's direct children, for an ignored or truncated folder that `files.list` leaves unread.
  // Optional `sessionId` allows read-only access inside directories granted to that session's Bot.
  'files.listFolder': {
    params: { projectPath: string; path: string; sessionId?: string }
    result: FolderList
  }
  // Lightweight existence and kind check for a relative path strictly inside the project root.
  'files.stat': {
    params: { projectPath: string; path: string; sessionId?: string }
    result: ProjectPathStat | null
  }
  // Whether an absolute or `~/` path a reply names outside the project exists, and nothing else of it.
  // Null too for network and device paths, which are never looked up.
  'files.statOutside': {
    params: { projectPath: string; path: string }
    result: OutsidePathStat | null
  }
  // Where a link the user opened leads, when that is a folder outside the project.
  'files.linkTarget': {
    params: { projectPath: string; path: string }
    result: ProjectLinkTarget
  }
  // `asText` reads a media file as any other file, as an SVG's source.
  'files.read': {
    params: { projectPath: string; path: string; asText?: boolean; sessionId?: string }
    result: FileContent
    deviceResult: DeviceFileContent
  }
  'files.search': { params: { projectPath: string; query: string }; result: FileSearch }
  // The folder where the session's agent keeps files of its own outside the project, such as agy's
  // Plan mode plan; null when it keeps none.
  'files.agentFolder': { params: { sessionId: string }; result: string | null }
  // A file of that folder, by its absolute path; read-only and never media.
  'files.readAgentFile': { params: { sessionId: string; path: string }; result: FileContent }
  // The encoding a file is shown in, kept with its project and tried first for the project's other
  // files that are not UTF-8; null recognizes them again. The file itself never changes. With
  // `repository`, `path` is relative to the repository's root, as in `git.fileDiff`.
  'files.setEncoding': {
    params: {
      projectPath: string
      path: string
      encoding: TextEncoding | null
      repository?: boolean
      sessionId?: string
    }
    result: void
  }
  // A null `version` overwrites whatever the file holds.
  'files.write': {
    params: { projectPath: string; path: string; text: string; version: string | null }
    result: FileWritten
  }
  // A new empty file or folder; the folders above it are made when missing. Never replaces one.
  'files.create': {
    params: { projectPath: string; path: string; kind: 'file' | 'folder' }
    result: void
  }
  // Renames or moves a file or folder, a link itself rather than what it points to; the folders
  // above `to` are made when missing. `conflict` when something is at `to` already.
  'files.rename': { params: { projectPath: string; from: string; to: string }; result: void }
  // Moves each into `folder` ('' is the project's), validating the entire batch before mutating;
  // entries already directly in `folder` are skipped. Returns the moved paths, in order.
  'files.move': {
    params: { projectPath: string; paths: string[]; folder: string }
    result: string[]
  }
  // Copies each into `folder` ('' is the project's), naming a copy `name copy.ext` when its name
  // is taken there; the copies' paths, in order.
  'files.copy': {
    params: { projectPath: string; paths: string[]; folder: string }
    result: string[]
  }
  // A file the user dropped or chose, put at `path` in a folder that is there: its bytes, or a file
  // or folder main granted for a drop, copied. `conflict` when something is at `path` and `replace`
  // is not set; a replaced folder takes the dropped one's files, replacing those of the same names.
  'files.upload': {
    params: {
      projectPath: string
      path: string
      source: { bytes: ArrayBuffer } | { grantId: string }
      replace?: boolean
    }
    result: void
  }
  // To the system's trash, or for good with `permanently`; what is gone already is skipped.
  // `unavailable` when the host could not put them in a trash.
  'files.delete': {
    params: { projectPath: string; paths: string[]; permanently?: boolean }
    result: void
  }
  // The address at which the agent host serves an HTML file of the session's folder, read-only on
  // the loopback address, for Kettu's browser (or a paired desktop client forwarding that port).
  'files.preview': { params: { sessionId: string; path: string }; result: string }
  // Host-wide filesystem browsing and editing outside project roots (for local windows and paired
  // owner devices). Paths may be absolute or `~`/`~/...`.
  'fs.roots': { params: void; result: HostFsRootsResult }
  'fs.listDir': {
    params: { path: string; includeHidden?: boolean; limit?: number }
    result: HostFsListDirResult
  }
  'fs.stat': { params: { path: string }; result: HostFsStatResult }
  'fs.read': {
    params: { path: string; asText?: boolean }
    result: FileContent
    deviceResult: DeviceFileContent
  }
  'fs.write': {
    params: { path: string; text: string; version: string | null }
    result: FileWritten
  }
  'fs.mkdir': { params: { path: string }; result: void }
  'fs.rename': { params: { from: string; to: string }; result: void }
  'fs.delete': { params: { paths: string[]; permanently?: boolean }; result: void }
  // `path` as the thread writes it: absolute, `~/`, a `file:` URI, or relative to `projectPath`,
  // the session's folder. `sessionId` lets a file outside it through when that thread names it.
  'media.open': {
    params: { projectPath: string; path: string; sessionId: string }
    result: MediaOpenResult
  }
  // The same file and check for a paired device's remote host, which streams it from the real
  // path in the answer; main is granted nothing, and a window is refused. Without `sessionId`,
  // only a file in the project is let through, as for `files.read`. Optional `grantSessionId`
  // authorizes reading from a directory granted to that session's Bot without weakening containment.
  'media.authorize': {
    params: { projectPath: string; path: string; sessionId?: string; grantSessionId?: string }
    result: MediaAuthorization
  }
  // `dayStarts`: the periods to sum, local days or a day's hours, as n + 1 ascending boundaries.
  // `clock`: a range to sum by hour of the day as well.
  // `model` / `project`: optional drill-down filters ('' stands for unknown model / no project).
  'usage.summary': {
    params: {
      dayStarts: number[]
      from: number
      to: number
      scope: UsageScope
      clock?: ClockRequest
      model?: string
      project?: string
    }
    result: UsageSummary
  }
  'usage.total': { params: { from: number; to: number }; result: UsageTotal }
  'usage.status': { params: void; result: UsageStatus }
  // Resolves once the scan is done; does nothing while Usage on this computer is off.
  'usage.sync': { params: void; result: void }
  'usage.reimport': { params: { agentId: AgentId }; result: void }
  'usage.clearRecord': { params: void; result: void }
  'usage.externalQuotas': { params: void; result: ExternalQuotaSnapshot }
  'usage.refreshExternalQuotas': {
    params: ExternalQuotaRefreshInput | void
    result: ExternalQuotaSnapshot
  }
  // Every artifact, newest first, or the deleted ones, latest first; `types` as in `ArtifactOf`.
  'artifacts.list': { params: { deleted?: boolean; types?: string[] }; result: ArtifactSummary[] }
  // Opaque ids of artifacts owned by another Kettu account and hidden from the current account.
  'artifacts.hidden': { params: void; result: string[] }
  // The latest version without `version`.
  'artifacts.read': { params: ArtifactOf; result: ArtifactContent }
  // The bytes of one file of a version, as an export takes them.
  'artifacts.file': {
    params: { id: string; version: number; path: string }
    result: { type: string; bytes: ArrayBuffer }
  }
  // Where a version's files lie on disk, for a paired device's remote host to serve them to its
  // frames; a window is refused, and the device never sees the answer.
  'artifacts.content': {
    params: { id: string; version?: number }
    result: {
      version: number
      title: string
      key: string
      strict: boolean
      files: ArtifactContentFile[]
      type?: ArtifactTypeInfo | null
    }
  }
  // Newest first.
  'artifacts.versions': { params: { id: string }; result: VersionSummary[] }
  // What changed from version `from` to `to`, any two versions, worked out from their content as
  // the shared comparison does; null when nothing did.
  'artifacts.changes': {
    params: { id: string; from: number; to: number; types?: string[] }
    result: { changes: ArtifactChanges | null }
  }
  'artifacts.rename': { params: { id: string; title: string }; result: void }
  // A document's version written into its project as `path`, a `.md` file relative to the
  // project, with its pictures under `images/` beside it; `conflict` when a file is there and
  // `replace` is false. With `sync`, every later version is written there too. The answer is the
  // path written.
  'artifacts.saveToProject': {
    params: { id: string; version: number; path: string; sync: boolean; replace: boolean }
    result: { path: string }
  }
  // Stops writing new versions to the file `projectFile` names, or `officeFile`; the file stays.
  'artifacts.stopSync': { params: { id: string }; result: void }
  // A Word, PowerPoint, Excel or CSV file of the project at `projectPath` opened as a document,
  // slides or sheet artifact in that project, linked to the file as its `officeFile`; with `sync`
  // every version is written back to it. The answer is the new artifact.
  'artifacts.openOfficeFile': {
    params: { projectPath: string; path: string; sync: boolean }
    result: { id: string }
  }
  // What an Office file of the project at `projectPath` holds, counted by the conversion
  // `artifacts.openOfficeFile` runs, so the user sees what comes in before it is opened.
  'artifacts.officeSummary': {
    params: { projectPath: string; path: string }
    result: OfficeSummary
  }
  // A version written over the `officeFile` it was opened from, in that file's format; `sync` and
  // `ask` change how later saves go where given. The answer is the path written. A file changed
  // outside Kettu since it was opened or last written is `conflict` unless `replace`; one that was
  // not all read in, which the `officeFile`'s `lost` says, is refused either way.
  'artifacts.saveBack': {
    params: { id: string; version: number; sync?: boolean; ask?: boolean; replace?: boolean }
    result: { path: string }
  }
  // Permanently only from Recently deleted.
  'artifacts.delete': { params: { id: string; permanently?: boolean }; result: void }
  'artifacts.undelete': { params: { id: string }; result: void }
  // How the user keeps this host's artifacts: folders, pins and their own order.
  'artifacts.shelf': { params: void; result: ArtifactShelf }
  // Changes it; every port hears the change as `artifacts.shelf`.
  'artifacts.changeShelf': { params: { patch: ArtifactShelfPatch }; result: void }
  // Authored by the user; `conflict` when `baseVersion` is not the latest.
  'artifacts.restoreVersion': {
    params: { id: string; version: number; baseVersion: number }
    result: { version: number }
  }
  // Each watch counts as a viewer, and brings `artifacts.version`.
  'artifacts.watch': { params: { id: string }; result: void }
  'artifacts.unwatch': { params: { id: string }; result: void }
  // The canvas page this client shows the artifact at, for the others' faces and agents' reads.
  'artifacts.view': { params: { id: string; page: string | null }; result: void }
  // A viewer of the owner's, in the main area or a side panel, has `version` open; a card in a
  // thread is no viewer. The seen version moves forward to it, never past the latest, and every
  // port hears `artifacts.seen`. The answer is the version now recorded.
  'artifacts.seen': { params: { id: string; version: number }; result: { seen: number | null } }
  // Where the asking device last left the artifact, which a viewer opened from a list lands on;
  // null when it never left it anywhere. This computer's own windows count as one device.
  'artifacts.position': { params: { id: string }; result: ArtifactPosition | null }
  // Where the asking device leaves the artifact now, kept across restarts.
  'artifacts.keepPosition': { params: { id: string; position: ArtifactPosition }; result: void }
  // A page's message to the runtime from a frame a paired device's remote host serves, which names
  // the artifact by the frame; a window is refused. A stream's events come as `artifacts.runtime`
  // under `stream`, the port's own name for it, and the answer is its end.
  'artifacts.runtime': {
    params: { artifactId: string; message: unknown; stream?: string }
    result: RuntimeAnswer
  }
  // The user's answer to an `artifacts.consentAsked`; the first answer counts.
  'artifacts.consent': { params: { requestId: string; allow: boolean }; result: void }
  // What the user allowed which artifacts, for Settings › Artifacts.
  'artifacts.consents': { params: void; result: ArtifactConsentRow[] }
  // Takes back everything the user allowed the artifact.
  'artifacts.revokeConsent': { params: { id: string }; result: void }
  // Converts a typed version to an export format (sheet: CSV index; results: formula values; diagrams: PNGs).
  'artifacts.export': {
    params: {
      id: string
      version: number
      format: ArtifactExportFormat
      sheet?: number
      results?: SheetResults
      diagrams?: DiagramExportPictures
    }
    result: { title: string; files: { path: string; bytes: ArrayBuffer }[] }
  }
  // A desktop app's side of the browser calls the host sent its port, as main's is for the host's
  // own windows: the answer, the call's wait on a new site, and the site's question and its end,
  // which the session's thread shows. A window is refused them.
  'browser.answer': { params: { callId: number; answer: BrowserCallAnswer }; result: void }
  'browser.waiting': { params: { callId: number; waiting: boolean }; result: void }
  'browser.origin': {
    params: { sessionId: string; requestId: number; origin: string }
    result: void
  }
  'browser.originSettled': {
    params: { requestId: number; decision: BrowserOriginAnswer }
    result: void
  }
  // The desktop app's user handed its page back after taking it over in the session's turn.
  'browser.handedBack': { params: { sessionId: string; durationMs: number }; result: void }
  // The desktop app's user answered a step on its page while no ask call waited for it.
  'browser.askSettled': { params: { sessionId: string; outcome: ControlOutcome }; result: void }
  // The session's browser tabs reported by a desktop app, for any client to list and reference.
  'browser.tabs': { params: { sessionId: string }; result: { tabs: SessionBrowserTab[] } }
  // A paired desktop app reports its current browser tabs for one session; empty clears them.
  'browser.reportTabs': { params: { sessionId: string; tabs: SessionBrowserTab[] }; result: void }
  // A paired desktop app explicitly binds this session's browser route to its own browser.
  'browser.bind': { params: { sessionId: string }; result: void }
  // Any window's or device's Done or Skip on the card of a step an agent asked the user to do,
  // which goes to the page; the first counts.
  'control.answerAsk': {
    params: { sessionId: string; entryId: string; outcome: ControlOutcome }
    result: void
  }
  // Persists local interactive state changes on an inline GenUI card without waking the agent.
  'genui.saveState': {
    params: { sessionId: string; entryId: string; state: GenUiState }
    result: void
  }
  // Submits a user action from an inline GenUI card (settles blocking wait or triggers passive turn).
  'genui.submit': {
    params: {
      sessionId: string
      entryId: string
      action: string
      label?: string
      summary?: string
      state: GenUiState
      payload?: GenUiState
    }
    result: void
  }
  // Dismisses a blocking GenUI card without submitting so the waiting turn can continue cleanly.
  'genui.dismiss': {
    params: { sessionId: string; entryId: string }
    result: void
  }
  // Promotes an inline GenUI card (especially Tier-2 HTML) into a versioned project Artifact.
  'genui.promote': {
    params: { sessionId: string; entryId: string; state?: GenUiState }
    result: { artifactId: string; version: number }
  }
  // Answers a visual decision card (`pick`, `revise` with required note, or `none`); first answer wins.
  'decisions.answer': {
    params: {
      sessionId: string
      entryId: string
      kind: DecisionAnswerKind
      optionId?: string
      note?: string
    }
    result: { answeredAt: number; undoUntil: number }
  }
  // Undoes the latest decision answer: cancels dispatch within 1.2 s, or sends an undo notice after.
  'decisions.undo': {
    params: { sessionId: string; entryId: string }
    result: { dispatched: boolean }
  }
  // Non-blocking Agent inbox messages (`post_inbox` and auto turn-end/failure reports).
  // With `page` it answers that many items and the cursor of the next page; hosts before 0.1.98
  // take no notice of it and answer everything, as every host does for a client that omits it.
  'agentInbox.list': {
    params: {
      status?: AgentInboxListStatus
      limit?: number
      page?: number
      cursor?: string
      finished?: true
    }
    result: { items: AgentInboxItem[]; nextCursor?: string; muted?: AgentInboxSender[] }
  }
  'agentInbox.mute': {
    params: { sender: AgentInboxSender; muted: boolean }
    result: { muted: AgentInboxSender[] }
  }
  'agentInbox.removeSender': {
    params: { sender: AgentInboxSender }
    result: { removedIds: string[]; undoUntil: number }
  }
  'agentInbox.restoreSender': {
    params: { sender: AgentInboxSender }
    result: { items: AgentInboxItem[] }
  }
  'agentInbox.answer': {
    params: { id: string; answer: AgentInboxAnswer; label?: string }
    result: { item: AgentInboxItem }
  }
  'agentInbox.markRead': {
    params: { id: string; unread?: boolean }
    result: { item: AgentInboxItem }
  }
  'agentInbox.markAllRead': {
    params: Record<string, never>
    result: { count: number }
  }
  'agentInbox.later': {
    params: { id: string; until?: number }
    result: { item: AgentInboxItem }
  }
  'agentInbox.reopen': {
    params: { id: string }
    result: { item: AgentInboxItem }
  }
  'agentInbox.archive': {
    params: { id: string }
    result: { item: AgentInboxItem }
  }
  'agentInbox.archiveReports': {
    params: AgentInboxArchiveReportsParams
    result: AgentInboxArchiveReportsResult
  }
  // Reminders beside sessions, on hosts of `SESSION_REMINDERS_SINCE`: one open for each session.
  'reminders.list': { params: Record<string, never>; result: { reminders: SessionReminder[] } }
  'reminders.set': { params: SetReminderParams; result: { reminder: SessionReminder } }
  // Answers what `reminders.undo` takes; null when none waited.
  'reminders.cancel': {
    params: { sessionId: string }
    result: { cancelled: { id: string; updatedAt: number } | null }
  }
  // The first to handle a due one counts; everyone after is answered what it is by then.
  'reminders.complete': {
    params: { sessionId: string; id: string; how: SessionReminderHow }
    result: { reminder: SessionReminder }
  }
  // The start of the last thing the session's agent said, for a due reminder to show.
  'reminders.lastReply': { params: { sessionId: string }; result: { text: string | null } }
  // Takes back the change that left the reminder at `updatedAt`, while nothing changed it since.
  'reminders.undo': {
    params: { sessionId: string; id: string; updatedAt: number }
    result: { reminder: SessionReminder | null }
  }
  // Any window's or device's answer to a new site's card, `entryId`, which goes to the page that
  // asked; the first counts, as for `permissions.respond`.
  'browser.answerOrigin': {
    params: { sessionId: string; entryId: string; decision: BrowserOriginDecision }
    result: void
  }
  // Any window's or device's answer to a mobile device card; the first counts.
  'devices.answerAccess': {
    params: { sessionId: string; entryId: string; decision: DeviceAccessDecision }
    result: void
  }
  // Any window's or device's answer to a card asking whether the agent may use a terminal or a
  // browser tab the user opened, or rename a terminal of theirs; the first counts.
  'surfaces.answerAccess': {
    params: { sessionId: string; entryId: string; decision: SurfaceAccessDecision }
    result: void
  }
  // Takes back the use of a terminal the user opened from the session's agent, which asks again.
  'terminals.revokeAccess': { params: { sessionId: string; terminalId: string }; result: void }
  // Takes back the allow a session's agent has for a device, so its next use asks again.
  'devices.revokeAccess': { params: { sessionId: string; deviceId: string }; result: void }
  // The mobile devices agents may always use on this host, and taking one off that list.
  'devices.allowed': { params: Record<string, never>; result: { deviceIds: string[] } }
  'devices.forget': { params: { deviceId: string }; result: void }
  // Any window's or device's answer to a session's first use of an app, `entryId`, which goes to
  // the call that asked; the first counts, as for `permissions.respond`.
  'computer.answerApp': {
    params: { sessionId: string; entryId: string; decision: ComputerAppDecision }
    result: void
  }
  // Any window's or device's answer to a card holding the MCP servers a session's folder declares
  // itself; the first counts, as for `permissions.respond`, and settles the folder's other cards.
  'sessions.answerProjectMcp': {
    params: { sessionId: string; entryId: string; decision: ProjectMcpDecision }
    result: void
  }
  // The same for a card holding the hooks a session's folder declares in its own settings.
  'sessions.answerProjectHooks': {
    params: { sessionId: string; entryId: string; decision: ProjectHooksDecision }
    result: void
  }
  // One-click allow & reload for a session whose project config was previously skipped.
  'sessions.allowProjectConfig': {
    params: { sessionId: string }
    result: AllowProjectConfigResult
  }
  // Trust the session's folder in Gemini CLI's trustedFolders.json and optionally retry a mode switch.
  'sessions.trustGeminiFolder': {
    params: { sessionId: string; optionId?: string; value?: string | boolean }
    result: TrustGeminiFolderResult
  }
  // Settings › Project config: inspect, switch to allowed, or reset per-folder authorization decisions.
  'projectConfig.consents': { params: void; result: ProjectConfigConsentRow[] }
  'projectConfig.allow': { params: { folder: string }; result: void }
  'projectConfig.reset': { params: { folder: string }; result: void }
  // What became of a problem report the agent drafted, from the window or device that sent, saved
  // or dropped it; the first answer counts.
  'sessions.answerReport': {
    params: { sessionId: string; entryId: string; outcome: ProblemReportOutcome }
    result: void
  }
  // The answer to an agent's proposed write to global memory, from the window or device that gave
  // it first; `remember` writes it.
  'sessions.answerMemory': {
    params: { sessionId: string; entryId: string; decision: MemoryDecision }
    result: void
  }
  // The user's answer to a Bot's Just-In-Time target computer/project authorization card.
  'sessions.answerBotTargetAccess': {
    params: {
      sessionId: string
      entryId: string
      decision: BotTargetAccessDecision
      projectMode?: BotHostProjectMode
      projectPaths?: string[]
      /** A lower level than the card asked for; the card's level when absent. */
      level?: BotGrantLevel
      /** When true with `allow_permanent` on an unregistered local folder, registers it as a sidebar project. */
      registerProject?: boolean
      /** When true with `allow_permanent` on an unregister-project card, unregisters the selected sidebar projects. */
      unregisterProject?: boolean
    }
    result: void
  }
  // The user's answer to a Bot's ask for an SSH server: Deny, Just this once or Add to grants.
  'sessions.answerBotSshAccess': {
    params: {
      sessionId: string
      entryId: string
      decision: BotSshAccessDecision
      /** Read-only instead of the exec the card asked for; the card's level when absent. */
      level?: BotSshGrantLevel
    }
    result: void
  }
  // Takes an agent's project memory write back, while the entry is as that write left it.
  'sessions.undoMemory': {
    params: { sessionId: string; entryId: string }
    result: void
  }
  // Settings › Memory: the switch, global memory, the projects with their counts, and how many
  // entries the agents' own memories hold that could be imported.
  'memory.overview': { params: void; result: MemoryOverview }
  'memory.list': {
    params: { scope: MemoryScope; query?: string; offset?: number; limit?: number }
    result: MemoryEntry[]
  }
  // Paged / semantic memory listing with `hasMore`, `total`, and search `mode` metadata.
  'memory.query': {
    params: { scope: MemoryScope; query?: string; offset?: number; limit?: number }
    result: MemoryListResult
  }
  // Reads one entry by scope and ID (builtin or external backend ID); null when absent.
  'memory.get': { params: { scope: MemoryScope; id: string }; result: MemoryEntry | null }
  // Writes the user's entry: a new one when `id` is null, else that entry changed.
  'memory.save': {
    params: { scope: MemoryScope; id: string | null; draft: MemoryDraft }
    result: MemoryEntry
  }
  'memory.remove': { params: { scope: MemoryScope; id: string }; result: void }
  'memory.undo': { params: { undo: string }; result: 'undone' | 'changed' | 'gone' }
  // Moves a project's entry to global memory; the user asking is the consent global writes need.
  'memory.moveToGlobal': { params: { project: string; id: string }; result: MemoryEntry }
  // Off: no index and no memory tools, and each harness keeps its own memory as it had it.
  'memory.setEnabled': { params: { enabled: boolean }; result: void }
  'memory.setBotEnabled': { params: { enabled: boolean }; result: void }
  // Updates per-layer memory backend routing (`defaultBackend` + optional `layerOverrides`),
  // supporting either full replacement config or a backward-compatible incremental `patch`.
  'memory.setProviders': { params: MemoryProvidersUpdate; result: MemoryProvidersConfig }
  // Probes live health, counts, and quota for `'builtin'` or an installed memory backend plugin.
  'memory.backendStatus': {
    params: { backendId: MemoryBackendId }
    result: MemoryBackendStatusResponse
  }
  // What the agents' own memories hold for projects Kettu knows, not yet imported.
  'memory.importScan': { params: void; result: MemoryImportScan }
  // Copies those sources into their projects' memory; `global` names the entries the user ticked
  // to go to global memory instead. The originals stay as they are.
  'memory.import': {
    params: { sources: { agentId: AgentId; project: string }[]; global: string[] }
    result: MemoryImportResult
  }
  // The label's Stop using: the session stops using the computer for the rest of its turn.
  'computer.stop': {
    params: { sessionId: string }
    result: void
  }
  // Take over: the user holds the app the session uses, and its calls wait until Hand back.
  'computer.takeOver': {
    params: { sessionId: string }
    result: void
  }
  'computer.handBack': {
    params: { sessionId: string }
    result: void
  }
  // Show app: brings the window the session uses to the front; from this computer's windows only.
  'computer.show': {
    params: { sessionId: string }
    result: void
  }
  // Not now on a setup card, `entryId`, from any window or device: the call that waits on it fails.
  'computer.declineSetup': {
    params: { sessionId: string; entryId: string }
    result: void
  }
  // Cross-host Computer use: a paired computer's local Agent invokes a `computer_*` tool on this host.
  'computer.remoteCall': {
    params: {
      caller: RemoteComputerCaller
      tool: ComputerToolName
      input: Record<string, unknown>
    }
    result: RemoteComputerCallResult
  }
  // Cross-host Computer use control: Take over, Hand back, Stop or Release from the calling session.
  'computer.remoteControl': {
    params: {
      sourceSessionId: string
      action: RemoteComputerControlAction
    }
    result: { hold: RemoteComputerHoldSnapshot | null }
  }
  // macOS file access cards: decline, single-file picker copy, live probe, reopen, and fallback actions.
  'fileAccess.decline': {
    params: { sessionId: string; entryId: string }
    result: void
  }
  'fileAccess.pickFile': {
    params: {
      sessionId: string
      entryId: string
      path?: string
      runningSend?: 'queue' | 'steer' | 'quickReply'
    }
    result: { cancelled: boolean; copiedPath?: string }
  }
  'fileAccess.probe': {
    params: { sessionId?: string; entryId?: string }
    result: { granted: boolean }
  }
  'fileAccess.reopen': {
    params: { sessionId: string; entryId: string }
    result: { ok: boolean }
  }
  'fileAccess.dismissFallback': {
    params: { sessionId: string; entryId: string }
    result: void
  }
  'fileAccess.completeFallback': {
    params: {
      sessionId: string
      entryId: string
      runningSend?: 'queue' | 'steer' | 'quickReply'
    }
    result: { sent: boolean }
  }
  // Managed SSH Servers: session approval card answers, active leases, and live connection probes.
  'sessions.answerSshAccess': {
    params: {
      sessionId: string
      entryId: string
      decision: 'allow' | 'allow_readonly' | 'deny'
      durationMinutes?: SshLeaseDurationMinutes
    }
    result: void
  }
  'sessions.answerSshExec': {
    params: {
      sessionId: string
      entryId: string
      decision: 'run' | 'deny'
      canary?: boolean
      canaryAlias?: string
    }
    result: void
  }
  'sessions.answerSshRollout': {
    params: {
      sessionId: string
      entryId: string
      decision: 'continue' | 'stop'
    }
    result: void
  }
  'ssh.listLeases': {
    params: { sessionId?: string } | void
    result: SshAccessLease[]
  }
  'ssh.revokeLease': {
    params: SshRevokeLeaseParams
    result: { revoked: number }
  }
  'ssh.listForwards': {
    params: { sessionId?: string } | void
    result: SshPortForward[]
  }
  'ssh.stopForward': {
    params: { id?: string; sessionId?: string; all?: boolean }
    result: { stopped: number }
  }
  /** With `signIn`, the window that asks shows what the server asks only the user, like a code. */
  'ssh.probeServers': {
    params: { serverIds: string[]; signIn?: boolean }
    result: SshTestResult[]
  }
  /** Checks a server that is not saved yet; sends no secret before its host key is trusted. */
  'ssh.probeDraft': {
    params: SshDraftProbeParams
    result: SshDraftProbeResult
  }
  'ssh.cancelDraftProbe': {
    params: { requestId: string }
    result: void
  }
  /**
   * This window has the user at it and takes the sign-in `ssh.signInOffer` told of; `taken` is
   * false when another window did, or it is over.
   */
  'ssh.claimSignIn': {
    params: { askId: string }
    result: { taken: boolean }
  }
  /** The user's own answers to one round of a server's questions, or null when they cancelled. */
  'ssh.answerSignIn': {
    params: { askId: string; round: number; answers: string[] | null }
    result: { accepted: boolean }
  }
  /** Private key files in this computer's `~/.ssh`, without their contents. */
  'ssh.listKeyFiles': {
    params: void
    result: SshLocalKeyFile[]
  }
  'ssh.listAgentKeys': {
    params: { agentProvider: SshAgentProvider; agentSocketPath?: string }
    result: SshAgentKeysResult
  }
  // 本机静态模型服务商库（不含自建运行时网关）。
  'providers.list': { params: void; result: ProviderEntry[] }
  'providers.get': { params: { providerId: string }; result: ProviderEntry | null }
  'providers.presets': { params: { refresh?: boolean } | void; result: ProviderPresetsState }
  'providers.create': { params: ProviderCreateInput; result: ProviderEntry }
  'providers.update': {
    params: { providerId: string; patch: ProviderUpdatePatch }
    result: ProviderEntry
  }
  'providers.setKey': {
    params: { providerId: string; apiKey: string }
    result: ProviderEntry
  }
  /** Uses the saved key with `endpoints`, which have to be the provider's current ones. */
  'providers.confirmKey': {
    params: { providerId: string; endpoints: ProviderEndpoints }
    result: ProviderEntry
  }
  'providers.clearKey': { params: { providerId: string }; result: ProviderEntry }
  'providers.remove': { params: { providerId: string }; result: void }
  'providers.test': { params: ProviderTestInput; result: ProviderTestResult }
  'providers.refreshBalance': {
    params: { providerId: string }
    result: ProviderBalanceReading | null
  }
  /** Reads the balances that are due; the host limits how often, so clients ask on every opening. */
  'providers.refreshBalances': {
    params: ProviderRefreshBalancesInput | undefined
    result: void
  }
  'providers.syncModels': { params: { providerId: string }; result: ProviderSyncModelsResult }
  'providers.applyModelSync': { params: ProviderSyncApplyInput; result: ProviderEntry }
  'providers.refreshModels': {
    params: ProviderRefreshModelsInput | undefined
    result: ProviderRefreshModelsResult
  }
  'providers.discover': {
    params: ProviderDiscoverInput | undefined
    result: DiscoveredConfigProvider[]
  }
  'providers.import': { params: ProviderImportInput; result: ProviderImportResult }
  'agentProviders.listAll': { params: void; result: Partial<Record<AgentId, AgentProvidersConfig>> }
  'agentProviders.get': { params: { agentId: AgentId }; result: AgentProvidersConfig }
  'agentProviders.setSelected': {
    params: { agentId: AgentId; selections: AgentProviderSelectionInput[] }
    result: AgentProvidersConfig
  }
  'agentProviders.updateBinding': {
    params: { agentId: AgentId; binding: AgentProviderBindingUpdateInput }
    result: AgentProvidersConfig
  }
  'agentProviders.disconnect': {
    params: { agentId: AgentId; providerId: string }
    result: AgentProvidersConfig
  }
  'agentProviders.setDefault': {
    params: { agentId: AgentId; choice: AgentDefaultProviderChoice | null }
    result: AgentProvidersConfig
  }
  'agentProviders.setOfficialDisabled': {
    params: { agentId: AgentId; disabled: boolean }
    result: AgentProvidersConfig
  }
  'agentProviders.discover': {
    params: { agentId: AgentId }
    result: DiscoveredConfigProvider[]
  }
  'agentProviders.import': {
    params: {
      agentId: AgentId
      discoveredId: string
      name: string
      bindAgent?: boolean
    }
    result: AgentProviderImportResult
  }
  // Installs the protocol converter when it is missing; answers once it is there or failed.
  'protocolBridge.ensure': { params: void; result: ProtocolBridgeStatus }
  'sessions.setProvider': {
    params: {
      sessionId: string
      provider: SessionProviderView | null
      sameProtocol?: boolean
    }
    result: SessionProviderSwitchResult
  }
  // External workbench migration (#3451): millisecond directory check, on-demand verified migrator,
  // offline bundle inspection, idempotent apply, and cache management.
  'migration.detect': { params: void; result: MigrationDetectResult }
  'migration.cacheStatus': { params: void; result: MigrationCacheStatus }
  'migration.clearCache': { params: void; result: { cleared: boolean } }
  'migration.scan': { params: MigrationScanParams; result: MigrationPlanPreview }
  'migration.cancelScan': { params: MigrationCancelScanParams; result: { cancelled: boolean } }
  'migration.inspectOffline': {
    params: MigrationInspectOfflineParams
    result: MigrationPlanPreview
  }
  'migration.apply': { params: MigrationApplyParams; result: MigrationApplyResult }
  'migration.cancelApply': { params: MigrationCancelApplyParams; result: { cancelled: boolean } }
}

export type HostMethod = keyof HostContract
export type HostParams<M extends HostMethod> = HostContract[M]['params']
export type HostResult<M extends HostMethod> = HostContract[M]['result']
/** What a paired device's port gets: a method's `deviceResult` where it has one, else its result. */
export type DeviceResult<M extends HostMethod> = HostContract[M] extends { deviceResult: infer R }
  ? R
  : HostResult<M>

export const HOST_METHODS = [
  'agents.list',
  'agents.check',
  'agents.reloadEnvironment',
  'agents.detectedPrograms',
  'agents.environment',
  'proxy.status',
  'proxy.test',
  'agents.authenticate',
  'agents.cancelSignIn',
  'agents.startAgyLogin',
  'agents.finishAgyLogin',
  'agents.cancelAgyLogin',
  'agents.probeAgyFolder',
  'agents.logout',
  'agents.clearCredentials',
  'agents.checkSharedAccount',
  'agents.providerAction',
  'agents.retry',
  'agents.reinstall',
  'agents.checkUpdates',
  'agents.skipUpdate',
  'agents.unskipUpdate',
  'agents.update',
  'agents.updateCli',
  'agents.setApiKey',
  'agents.clearApiKey',
  'agents.install',
  'agents.installOffer',
  'agents.uninstall',
  'agents.cancelTask',
  'agents.readOptions',
  'agents.readFirstOptions',
  'agents.refreshOptions',
  'agents.checkOptions',
  'agents.gatewayModels',
  'agents.refreshGateway',
  'agents.updateGateway',
  'agents.refreshLimits',
  'agents.spendReset',
  'agents.details',
  'agents.claudeSettings',
  'agents.setClaudeSetting',
  'agents.autoCompact',
  'agents.setAutoCompact',
  'agents.codebuddySettings',
  'agents.setCodebuddySite',
  'agents.refreshAccount',
  'agents.listSessions',
  'agents.options',
  'agents.pinModel',
  'agents.setPinnedModels',
  'agents.lightAgents',
  'agents.draftReport',
  'mcp.status',
  'mcp.retry',
  'mcp.rotateExternalToken',
  'market.catalog',
  'market.search',
  'market.keys',
  'market.discoverMcp',
  'market.dismissMcpNotice',
  'market.importMcp',
  'market.mcpTerminal',
  'market.mcpTerminalPlan',
  'market.mcpTerminalOn',
  'market.mcpTerminalOffPlan',
  'market.mcpTerminalOff',
  'market.mcpTerminalDrift',
  'market.mcpTerminalResolve',
  'market.mcpTerminalBackups',
  'market.mcpTerminalRestore',
  'market.previewMcp',
  'market.addMcp',
  'market.checkMcp',
  'market.mcpChecks',
  'market.connect',
  'market.openConnect',
  'market.detectSignIn',
  'market.cancelConnect',
  'market.disconnect',
  'market.connections',
  'market.mcpInsight',
  'market.mcpInstances',
  'market.mcpCalls',
  'market.mcpLogs',
  'market.mcpStop',
  'market.answerMcpChange',
  'market.undoMcpChange',
  'market.answerExtensionChange',
  'market.undoExtensionChange',
  'market.mcpToolChanges',
  'market.mcpToolDiff',
  'market.acceptMcpTools',
  'market.ownPlugins',
  'market.skills',
  'market.skillRepository',
  'market.addSkill',
  'market.cancelAddSkill',
  'market.skillFiles',
  'market.reloadSkill',
  'market.localSkillSources',
  'market.syncLocalSkills',
  'market.previewLocalSkill',
  'market.importExternalSkill',
  'market.checkSkillUpdates',
  'market.skillUsage',
  'market.rollBackSkill',
  'market.restoreSkill',
  'market.builtinSkills',
  'market.skillTerminal',
  'market.setSkillTerminal',
  'market.commandsAndRoles',
  'market.answerPublish',
  'market.writeListing',
  'settings.answerChange',
  'settings.undoChange',
  'market.publishDrafts',
  'market.discardPublishDraft',
  'market.saveDraftEdits',
  'market.community',
  'market.communityListing',
  'market.communityTexts',
  'market.people',
  'market.sharedListing',
  'market.communityNeeds',
  'market.communityFeatured',
  'market.communityWorkflow',
  'market.communityInstalled',
  'market.addCommunityWorkflow',
  'market.reportCommunity',
  'market.translateListing',
  'market.bundlePrepare',
  'market.bundlePrepareLocal',
  'market.bundleCommit',
  'market.bundleCancel',
  'market.account',
  'market.published',
  'market.setPublisher',
  'market.updateListing',
  'market.writeListingText',
  'market.uploadScreenshot',
  'market.screenshot',
  'market.withdrawVersion',
  'market.deleteListing',
  'market.versionFiles',
  'market.checkFolder',
  'market.inspectGithub',
  'market.inspectLocal',
  'market.releaseLocal',
  'market.installGithubTheme',
  'market.installLocalTheme',
  'market.localThemes',
  'market.checkGithubPublish',
  'market.githubAccess',
  'market.claimListing',
  'market.createSourceDraft',
  'market.checkSourceDraft',
  'market.dismissSourceDraft',
  'market.unpinField',
  'market.checkZipPublish',
  'market.discardPublishStaging',
  'market.convertFolder',
  'market.convertListing',
  'market.publishFolder',
  'projects.list',
  'projects.refreshMissing',
  'projects.add',
  'projects.update',
  'projects.rescan',
  'projects.detectIcons',
  'projects.deepScan',
  'projects.cancelDeepScan',
  'projects.addRepository',
  'projects.checkFolder',
  'projects.checkOpen',
  'projects.changeFolder',
  'projects.folderChange',
  'projects.cancelFolderChange',
  'projects.remove',
  'projects.archive',
  'projects.unarchive',
  'projects.touch',
  'projects.pin',
  'projects.pinGroup',
  'projects.move',
  'projects.groups',
  'projects.createGroup',
  'projects.renameGroup',
  'projects.deleteGroup',
  'projects.reorderGroups',
  'projects.setPinnedOrder',
  'projects.setPinnedProjectSort',
  'projects.setPinnedBotOrder',
  'projects.followMoves',
  'projects.setSessionSort',
  'projects.noProject',
  'projects.worktreeSettings',
  'projects.setWorktreeSettings',
  'projects.updateWorktreeSettings',
  'projects.mcp',
  'projects.skills',
  'paths.complete',
  'paths.drives',
  'paths.places',
  'paths.mkdir',
  'sessions.list',
  'sessions.listArchived',
  'sessions.archivedStats',
  'sessions.summary',
  'sessions.create',
  'sessions.prepare',
  'sessions.discard',
  'sessions.import',
  'sessions.discoverImportable',
  'sessions.importableTitles',
  'sessions.previewImportable',
  'sessions.importBatch',
  'sessions.registerImportConfigDir',
  'sessions.open',
  'sessions.snapshot',
  'sessions.page',
  'sessions.pageWindow',
  'sessions.entry',
  'sessions.requests',
  'sessions.outline',
  'sessions.modelRequests',
  'sessions.modelRequestsOverview',
  'sessions.modelRequestRaw',
  'sessions.search',
  'sessions.find',
  'sessions.outputs',
  'sessions.outlineTitles',
  'sessions.translateThought',
  'sessions.watch',
  'sessions.unwatch',
  'sessions.show',
  'sessions.prompt',
  'sessions.send',
  'sessions.checkSend',
  'sessions.attachEarly',
  'sessions.cancel',
  'sessions.goalAction',
  'sessions.runningWork',
  'sessions.usages',
  'sessions.idleRelease',
  'launch.shown',
  'host.load.watch',
  'host.load.unwatch',
  'sessions.stopTask',
  'sessions.taskOutput',
  'sessions.taskLog',
  ...SIDE_METHODS,
  'sessions.retry',
  'sessions.cancelContinue',
  'sessions.planContinue',
  'sessions.resumeInterrupted',
  'sessions.dismissInterrupted',
  'sessions.dismissNotice',
  'sessions.rewind',
  'sessions.putBack',
  'sessions.previewUndoTurn',
  'sessions.undoTurn',
  'sessions.fork',
  'sessions.branches',
  'sessions.switchBranch',
  'worktrees.inspect',
  'worktrees.remove',
  'worktrees.retrySetup',
  'worktrees.skipSetup',
  'worktrees.setupLog',
  'worktrees.addRepository',
  'sessions.switchAgent',
  'sessions.delegateAgents',
  'sessions.delegate',
  'sessions.recordRemoteDelegation',
  'sessions.toolCatalog',
  'sessions.toolInspect',
  'sessions.recordStepPaths',
  'sessions.checkStepPaths',
  'sessions.toolHistory',
  'sessions.toolSend',
  'sessions.botSend',
  'sessions.toolStop',
  'sessions.toolArchive',
  'sessions.toolRename',
  'sessions.toolMarkRead',
  'sessions.toolSwitchAgent',
  'sessions.toolRespondPermission',
  'sessions.copyBotWork',
  'sessions.deleteBotWork',
  'sessions.botWorkDelivery',
  'sessions.dispatchRemote',
  'sessions.context',
  'sessions.contextEstimates',
  'sessions.queue',
  'sessions.runCommand',
  'sessions.runProjectScript',
  'sessions.unqueue',
  'sessions.restoreUnqueued',
  'sessions.discardUnqueued',
  'sessions.steer',
  'sessions.interruptSteer',
  'sessions.sendOriginal',
  'sessions.retryEmpty',
  'sessions.sendNow',
  'sessions.resumeQueue',
  'sessions.blob',
  'sessions.setConfigOption',
  'sessions.refreshModels',
  'sessions.applyMcp',
  'sessions.restart',
  'sessions.cancelRestart',
  'sessions.dismissRestartHint',
  'sessions.mcpServers',
  'sessions.mcpServer',
  'sessions.rename',
  'sessions.setBotWorkVisibility',
  'sessions.regenerateTitle',
  'sessions.close',
  'sessions.pin',
  'sessions.archive',
  'sessions.archiveCompletedSubsessions',
  'sessions.unarchive',
  'sessions.markUnread',
  'sessions.dismissReference',
  'sessions.delete',
  'sessions.reportDrafts',
  'sessions.unreadable',
  'sessions.countInactive',
  'sessions.removeEmpty',
  'sessions.takeReturned',
  'sessions.removeAll',
  'routines.list',
  'routines.create',
  'routines.update',
  'routines.delete',
  'routines.deliveryTargets',
  'routines.setDelivery',
  'routines.runNow',
  'routines.answerChange',
  'routines.cancelRun',
  'routines.runs',
  'routines.countRemoved',
  'routines.markSeen',
  'bots.list',
  'bots.get',
  'bots.chats',
  'bots.requests',
  'bots.keptWork',
  'bots.webhookCalls',
  'bots.channelGroups',
  'bots.show',
  'bots.create',
  'bots.update',
  'bots.delete',
  'bots.export',
  'bots.setPaused',
  'bots.sendMain',
  'bots.resetMain',
  'bots.newChat',
  ...EXTERNAL_BOT_METHODS,
  'bots.prepareChat',
  'bots.discardPrepared',
  'bots.listCommands',
  'bots.sendChat',
  'bots.archiveChat',
  'bots.deleteChat',
  'bots.renameChat',
  'bots.setDefaultChat',
  'bots.restoreChat',
  'bots.setChatLevel',
  'bots.dispatch',
  'bots.retryPending',
  'bots.cancelRequest',
  'bots.deliveryAction',
  'bots.moveRequest',
  'bots.moveToFront',
  'bots.moveHome',
  'bots.moveIn',
  'bots.archiveDone',
  'bots.archiveRequests',
  'bots.cleanupRequests',
  'bots.unarchiveRequests',
  'bots.deleteRequests',
  'bots.answerChange',
  'bots.dismissIdle',
  'bots.groups',
  'bots.createGroup',
  'bots.renameGroup',
  'bots.deleteGroup',
  'bots.reorderGroups',
  'bots.setGroup',
  'bots.pin',
  'bots.pinGroup',
  'bots.uploadAvatar',
  'bots.applyPackAvatar',
  'bots.readAvatar',
  ...AVATAR_PACK_METHODS,
  ...CARD_METHODS,
  ...TEMPLATE_METHODS,
  ...BOT_REMOTE_HANDOFF_METHODS,
  'bots.detachSession',
  'bots.copyAsMySession',
  'bots.channelsList',
  'bots.channelConfigure',
  'bots.channelBind',
  'bots.grantConfirm',
  'bots.channelTest',
  'bots.channelPairStart',
  'bots.channelConnect',
  'bots.channelDisconnect',
  'bots.channelOwnerUnbind',
  'bots.channelGroupAnswer',
  'bots.channelGroupRemove',
  'bots.channelReplyAnswer',
  'bots.webhookCreate',
  'bots.webhookUpdate',
  'bots.webhookRotate',
  'bots.webhookRemove',
  'bots.workspaceList',
  'bots.workspaceRead',
  'bots.workspaceClean',
  'bots.workspaceReveal',
  'bots.spaceList',
  'bots.spaceAdd',
  'bots.memoryProposals',
  'bots.answerMemoryProposal',
  ...PLUGIN_METHODS,
  'links.preview',
  'links.image',
  'links.cancelImage',
  'commands.list',
  'roles.list',
  'roles.listEditable',
  'roles.save',
  'roles.delete',
  'workflows.list',
  'workflows.read',
  'workflows.add',
  'workflows.save',
  'workflows.plan',
  'workflows.cancelPlan',
  'workflows.update',
  'workflows.approve',
  'workflows.keepMine',
  'workflows.undoApprove',
  'workflows.remove',
  'workflows.pin',
  'workflows.setEnabled',
  'workflows.settings',
  'workflows.setSettings',
  'workflows.suggestions',
  'workflows.suggestionFile',
  'workflows.answerSuggestion',
  'tasks.list',
  'tasks.get',
  'tasks.sessions',
  'tasks.checkRoles',
  'tasks.start',
  'tasks.review',
  'tasks.answer',
  'tasks.triggerInput',
  'tasks.completeStep',
  'tasks.retriggerStep',
  'tasks.skipStep',
  'tasks.finishEarly',
  'tasks.changeOutcome',
  'tasks.retry',
  'tasks.clearAsking',
  'tasks.reopenRound',
  'tasks.runLocal',
  'tasks.extendSendBackLimit',
  'tasks.extendCircuitBreaker',
  'tasks.ignorePlanLimits',
  'tasks.setAutoPool',
  'tasks.allowSharedReview',
  'tasks.cancel',
  'tasks.inspectWorktree',
  'tasks.leftWorktrees',
  'tasks.removeWorktree',
  'tasks.delete',
  'tasks.note',
  'tasks.pin',
  'tasks.update',
  'tasks.saveWorkflow',
  'tasks.publishWorkflow',
  'permissions.respond',
  'git.status',
  'git.repositories',
  'git.unwatch',
  'git.fetch',
  'git.pull',
  'git.push',
  'git.pushTags',
  'git.publish',
  'git.createPullRequest',
  'git.mergeOptions',
  'git.mergePullRequest',
  'git.checkFailures',
  'git.pullRequestFiles',
  'git.pullRequestDiscussions',
  'git.replyPullRequestDiscussion',
  'git.resolvePullRequestDiscussion',
  'git.commit',
  'git.changes',
  'git.commitMessage',
  'git.pullRequestDraft',
  'git.incoming',
  'git.fileDiff',
  'git.diffImages',
  'git.revertDiffChange',
  'git.undoRevertDiffChange',
  'git.branches',
  ...GIT_GRAPH_METHODS,
  'git.switchBranch',
  'git.createBranchWorktree',
  'git.publishBranch',
  'git.commitChanges',
  'git.amendCommit',
  'git.init',
  'git.discardChanges',
  'git.stashes',
  'git.stashPush',
  'git.stashApply',
  'git.stashPop',
  'git.stashDrop',
  ...GIT_COMMIT_ACTION_METHODS,
  'git.pullRequest',
  'git.issue',
  'git.stack',
  'git.searchReferences',
  'git.watchReferences',
  'git.avatarUrl',
  'git.commitAuthorAvatars',
  'git.currentPullRequest',
  'git.tools',
  'autofix.toggle',
  'autofix.retry',
  'autofix.snapshot',
  'star.state',
  'star.add',
  'star.dismiss',
  'star.opened',
  'attachments.add',
  'attachments.read',
  'attachments.update',
  'attachments.remove',
  'attachments.held',
  'files.list',
  'files.watch',
  'files.unwatch',
  'files.listFolder',
  'files.stat',
  'files.statOutside',
  'files.linkTarget',
  'files.read',
  'files.search',
  'files.agentFolder',
  'files.readAgentFile',
  'files.setEncoding',
  'files.write',
  'files.create',
  'files.rename',
  'files.move',
  'files.copy',
  'files.upload',
  'files.delete',
  'files.preview',
  'fs.roots',
  'fs.listDir',
  'fs.stat',
  'fs.read',
  'fs.write',
  'fs.mkdir',
  'fs.rename',
  'fs.delete',
  'media.open',
  'media.authorize',
  'usage.summary',
  'usage.total',
  'usage.status',
  'usage.sync',
  'usage.reimport',
  'usage.clearRecord',
  'usage.externalQuotas',
  'usage.refreshExternalQuotas',
  'artifacts.list',
  'artifacts.hidden',
  'artifacts.read',
  'artifacts.file',
  'artifacts.content',
  'artifacts.versions',
  'artifacts.changes',
  'artifacts.rename',
  'artifacts.saveToProject',
  'artifacts.stopSync',
  'artifacts.openOfficeFile',
  'artifacts.officeSummary',
  'artifacts.saveBack',
  'artifacts.delete',
  'artifacts.undelete',
  'artifacts.shelf',
  'artifacts.changeShelf',
  'artifacts.restoreVersion',
  'artifacts.watch',
  'artifacts.unwatch',
  'artifacts.comments',
  'artifacts.comment',
  'artifacts.reply',
  'artifacts.resolve',
  'artifacts.deleteComment',
  'artifacts.deleteCommentMessage',
  'artifacts.markSent',
  'artifacts.repin',
  ...ARTIFACT_COMMENT_BATCH_METHODS,
  'artifacts.editElement',
  'artifacts.writeDiagram',
  'artifacts.view',
  'artifacts.seen',
  'artifacts.position',
  'artifacts.keepPosition',
  'artifacts.setParams',
  'artifacts.canvas',
  'artifacts.canvasOps',
  'artifacts.canvasSave',
  'artifacts.canvasConvert',
  'artifacts.edits',
  'artifacts.saveFirst',
  'artifacts.runtime',
  'artifacts.consent',
  'artifacts.consents',
  'artifacts.revokeConsent',
  'artifacts.export',
  'artifacts.embeddedDiagrams',
  'artifacts.createDiagram',
  'browser.answer',
  'browser.waiting',
  'browser.origin',
  'browser.originSettled',
  'browser.handedBack',
  'browser.askSettled',
  'browser.tabs',
  'browser.reportTabs',
  'browser.bind',
  'control.answerAsk',
  'genui.saveState',
  'genui.submit',
  'genui.dismiss',
  'genui.promote',
  'decisions.answer',
  'decisions.undo',
  'agentInbox.list',
  'agentInbox.answer',
  'agentInbox.markRead',
  'agentInbox.markAllRead',
  'agentInbox.later',
  'agentInbox.reopen',
  'agentInbox.archive',
  'agentInbox.archiveReports',
  'agentInbox.mute',
  'agentInbox.removeSender',
  'agentInbox.restoreSender',
  'reminders.list',
  'reminders.set',
  'reminders.cancel',
  'reminders.complete',
  'reminders.lastReply',
  'reminders.undo',
  'browser.answerOrigin',
  'devices.answerAccess',
  'devices.revokeAccess',
  'surfaces.answerAccess',
  'terminals.revokeAccess',
  'devices.allowed',
  'devices.forget',
  'computer.answerApp',
  'sessions.answerProjectMcp',
  'sessions.answerProjectHooks',
  'sessions.allowProjectConfig',
  'sessions.trustGeminiFolder',
  'projectConfig.consents',
  'projectConfig.allow',
  'projectConfig.reset',
  'sessions.answerReport',
  'sessions.answerMemory',
  'sessions.answerBotTargetAccess',
  'sessions.answerBotSshAccess',
  'sessions.undoMemory',
  'memory.overview',
  'memory.list',
  'memory.query',
  'memory.get',
  'memory.save',
  'memory.remove',
  'memory.undo',
  'memory.moveToGlobal',
  'memory.setEnabled',
  'memory.setBotEnabled',
  'memory.setProviders',
  'memory.backendStatus',
  'memory.importScan',
  'memory.import',
  'computer.stop',
  'computer.takeOver',
  'computer.handBack',
  'computer.show',
  'computer.declineSetup',
  'computer.remoteCall',
  'computer.remoteControl',
  'fileAccess.decline',
  'fileAccess.pickFile',
  'fileAccess.probe',
  'fileAccess.reopen',
  'fileAccess.dismissFallback',
  'fileAccess.completeFallback',
  'sessions.answerSshAccess',
  'sessions.answerSshExec',
  'sessions.answerSshRollout',
  'ssh.listLeases',
  'ssh.revokeLease',
  'ssh.listForwards',
  'ssh.stopForward',
  'ssh.probeServers',
  'ssh.probeDraft',
  'ssh.cancelDraftProbe',
  'ssh.claimSignIn',
  'ssh.answerSignIn',
  'ssh.listKeyFiles',
  'ssh.listAgentKeys',
  'providers.list',
  'providers.get',
  'providers.presets',
  'providers.create',
  'providers.update',
  'providers.setKey',
  'providers.confirmKey',
  'providers.clearKey',
  'providers.remove',
  'providers.test',
  'providers.refreshBalance',
  'providers.refreshBalances',
  'providers.syncModels',
  'providers.applyModelSync',
  'providers.refreshModels',
  'providers.discover',
  'providers.import',
  'agentProviders.listAll',
  'agentProviders.get',
  'agentProviders.setSelected',
  'agentProviders.updateBinding',
  'agentProviders.disconnect',
  'agentProviders.setDefault',
  'agentProviders.setOfficialDisabled',
  'agentProviders.discover',
  'agentProviders.import',
  'protocolBridge.ensure',
  'sessions.setProvider',
  'migration.detect',
  'migration.cacheStatus',
  'migration.clearCache',
  'migration.scan',
  'migration.cancelScan',
  'migration.inspectOffline',
  'migration.apply',
  'migration.cancelApply',
] as const satisfies readonly HostMethod[]

/** `sessions.list({ since })` 返回的修订号增量同步结果。 */
export interface SessionListDelta {
  /** 主机当前列表修订号，单调递增；客户端保存后作为下次请求的 `since`。 */
  revision: number
  /** 为 `true` 时表示已回退全量列表，客户端应以 `changed` 全量替换本地缓存。 */
  full: boolean
  /** `full` 为 `true` 时为全部符合条件的会话摘要；否则仅为修订号大于 `since` 的变更会话。 */
  changed: SessionSummary[]
  /** 修订号大于 `since` 且已删除的会话 ID；`full` 为 `true` 时为空数组。 */
  removed: string[]
}

/** One that has a session in front: the host's own windows as one, or a paired device. */
export type SessionViewer =
  { kind: 'host' } | { kind: 'device'; id: string; name: string; deviceKind?: string }

export type HostEvent =
  | { type: 'session.patches'; batch: PatchBatch }
  | { type: 'session.summary'; summary: SessionSummary; rev?: number }
  // A side chat or a subagent in one changed: a client that shows none takes no notice of it.
  | { type: 'session.side'; summary: SessionSummary }
  // prepared: discarded before its first message, so nothing that still comes for it lists it.
  | { type: 'session.removed'; sessionId: string; rev?: number; prepared?: true }
  | { type: 'session.returned'; sessionId: string | null }
  | {
      type: 'session.returnedCleared'
      sessionId: string
      text?: string
      attachmentIds?: string[]
    }
  // To a port that watches the session: the others that have it in front, never the port's own
  // computer or device.
  | { type: 'session.viewers'; sessionId: string; viewers: SessionViewer[] }
  | { type: 'agent.status'; status: AgentStatus }
  | { type: 'agent.removed'; agentId: AgentId }
  | { type: 'agent.options'; options: AgentOptions }
  | { type: 'ssh.leases'; leases: SshAccessLease[] }
  | { type: 'ssh.forwards'; forwards: SshPortForward[] }
  /** A server asks for the user; a window with the user at it takes it by `ssh.claimSignIn`. */
  | { type: 'ssh.signInOffer'; askId: string }
  /** The questions, only to the window that took the sign-in. */
  | { type: 'ssh.signInAsk'; ask: SshSignInAsk }
  | { type: 'ssh.signInEnded'; askId: string; reason: SshSignInEnd }
  // To the port whose `agents.authenticate` runs: the agent's sign-in page, for its device to open.
  | { type: 'agents.signInLink'; agentId: AgentId; url: string }
  // `noProject` is absent from hosts that cannot pin No project; `projectGroups` is absent from
  // older hosts that do not support named project groups.
  | {
      type: 'projects.changed'
      projects: Project[]
      noProject?: NoProject
      projectGroups?: ProjectGroup[]
    }
  | { type: 'projects.deepScanProgress'; progress: ProjectDeepScanProgress }
  | { type: 'projects.folderChangeChanged'; change: ProjectFolderChange }
  | { type: 'environment.changed'; info: EnvironmentInfo }
  | { type: 'proxy.healthChanged'; status: ProxyHealthStatus }
  | { type: 'git.changed'; status: GitStatus }
  | { type: 'git.pr'; projectPath: string; pr: PullRequest | null }
  | { type: 'git.reference'; url: string; found: ReferenceLookup } // to the ports watching `url`
  | { type: 'git.tools'; tools: GitTools }
  | { type: 'autofix.changed'; watch: AutoFixWatch }
  // To the ports watching the project's files, by the path each named it: list and read them again.
  | { type: 'files.changed'; projectPath: string }
  | { type: 'star.changed'; state: GitHubStarState }
  | { type: 'usage.changed' } // the figures changed; a page showing them reads again
  | { type: 'usage.externalQuotasChanged' } // external quota sources or cached cards changed
  | { type: 'market.discoveryChanged' }
  | { type: 'market.skillTerminalChanged' }
  // How many files of a catalog skill the host has read, a few times a second while it reads them.
  | { type: 'market.skillProgress'; id: string; done: number; total: number }
  | { type: 'market.pluginProgress'; id: string; done: number; total: number }
  | { type: 'market.mcpCheckChanged'; serverId: string; check: McpCheck }
  | { type: 'market.mcpToolsChanged'; serverId: string; changes: McpToolChanges | null }
  | { type: 'market.keysChanged' } // the Marketplace's keys changed; a page showing them reads again
  // The account, what it published or the drafts changed; Marketplace › Published reads again.
  | { type: 'market.publishedChanged' }
  // To the windows showing a session: its agent's open_settings, Settings at a row.
  | { type: 'settings.open'; section: CatalogSection; item: string | null; row: string }
  | PluginEvent
  | PluginUiEvent
  | PluginFrameToldEvent
  | PluginViewChangedEvent // a plugin has new data for its views; a window showing one reads it again
  | { type: 'memory.changed' } // Kettu's memory or its switch changed; a page showing it reads again
  | { type: 'cards.changed' } // The cards for replies changed; a view of them reads them again
  | { type: 'botTemplates.changed' } // The downloaded Bot templates changed
  | { type: 'roles.changed' } // The host's roles (user or Marketplace) changed
  // A server's sign-in changed; `loginId` and `error` close a Connect the window started.
  | {
      type: 'market.connectionChanged'
      serverId: string
      connection: MarketConnection
      loginId?: string
      error?: string
    }
  | { type: 'usage.status'; status: UsageStatus }
  | { type: 'idleRelease.changed'; state: IdleReleaseState }
  // To a port watching the host's load: the reading.
  | { type: 'host.load'; load: HostLoad }
  | { type: 'artifacts.changed' } // the list changed; a page showing it reads again
  // To every port: what a change of the shelf set. Applying it twice changes nothing.
  | { type: 'artifacts.shelf'; patch: ArtifactShelfPatch }
  | { type: 'artifacts.version'; id: string; version: number }
  // To every port: the owner's seen version of the artifact moved, as `artifacts.seen` recorded it.
  | { type: 'artifacts.seen'; id: string; version: number }
  // Syncing an Office file stopped on its own: the file changed outside Kettu, or holds more than
  // was read in; older hosts send no reason and mean the first.
  | {
      type: 'artifacts.syncStopped'
      id: string
      path: string
      reason?: 'changed' | 'incomplete'
    }
  // To every port: where agents write the artifact now, null once none does. Hearing it does not
  // count as showing the artifact.
  | { type: 'artifacts.writing'; id: string; writing: ArtifactWritingPlace | null }
  // `clients` are the other clients showing it, as `session.viewers` names them for the receiver.
  | {
      type: 'artifacts.activity'
      id: string
      viewers: number
      clients: Array<SessionViewer & { page: string | null }>
      sessions: ArtifactSession[]
    }
  // To the ports watching the artifact: its comments changed, so they read them again.
  | { type: 'artifacts.comments'; id: string }
  // To every port: a comment batch finished or stopped, so off-screen viewers can notify the user.
  | { type: 'artifacts.commentBatch'; id: string; batch: CommentBatch }
  // To the ports watching a canvas: operations in the order they applied, or its document again.
  | ({ type: 'artifacts.canvas' } & CanvasEvent)
  // To a port one of whose windows, `client`, holds edits: it saves them now and answers.
  | { type: 'artifacts.saveEdits'; id: string; client: string; ask: number }
  // A stream's event or end, to the port that asked under `stream`.
  | { type: 'artifacts.runtime'; stream: string; answer: RuntimeAnswer }
  // To the ports showing the artifact on the client a page asked from: the user's consent, asked
  // outside the page. `settled` ends it everywhere; `reload` when the page stopped waiting before
  // the user allowed it, so the page loads again to use what it may now.
  | { type: 'artifacts.consentAsked'; ask: ArtifactConsentAsk }
  | { type: 'artifacts.consentSettled'; requestId: string; artifactId: string; reload: boolean }
  // What Settings › Artifacts lists changed.
  | { type: 'artifacts.consentsChanged' }
  // What Settings › Project config lists changed (`folder` and `action` optional for older hosts).
  | {
      type: 'projectConfig.consentsChanged'
      folder?: string
      action?: 'allow' | 'reset' | 'answer'
    }
  | { type: 'routine.changed'; routine: RoutineView } // a routine, its state or its next run
  | { type: 'routine.removed'; routineId: string }
  | { type: 'task.changed'; task: TaskView }
  | { type: 'task.removed'; taskId: string }
  | { type: 'workflows.changed' } // the workflow library or its settings changed; a page showing it reads again
  | { type: 'workflows.suggestion'; suggestion: WorkflowSuggestion } // a card's answer or Start's progress
  | { type: 'routine.run'; run: RoutineRun } // a run's status changed
  | { type: 'bot.changed'; bot: BotView } // Bot definition, role, channels or aggregate status changed
  | { type: 'bot.removed'; botId: string }
  | { type: 'bot.groupsChanged'; state: BotGroupsState } // This host's Bot groups or who is in them changed
  | ExternalConnectEvent
  | { type: 'bot.request'; request: BotRequest } // Dispatched work or offline pending item updated
  | { type: 'bot.requestsRemoved'; botId: string; requestIds: string[] }
  | BotRemoteHandoffEvent
  | { type: 'bot.memoryProposals'; botId: string; proposals: BotMemoryProposal[] } // Bot memories waiting for the user
  | { type: 'bot.channelsChanged'; channels: BotChannelView[] } // Plugin Bot channel states or config changed
  | { type: 'bot.targetsChanged' } // This computer's target metadata (such as its display name) changed
  // To the port of the desktop app that sent the turn: a call for its main to run on the session's
  // page, answered by `browser.answer`.
  | { type: 'browser.call'; call: BrowserDeviceCall }
  // To that port: the answer a window or device gave its page's new site, for its main to give.
  | {
      type: 'browser.originDecided'
      sessionId: string
      requestId: number
      decision: BrowserOriginDecision
    }
  // To that port: the last running turn that used the session's page ended.
  | { type: 'browser.turnEnded'; sessionId: string }
  // To that port: Done or Skip on the card of the step the agent asked for on the page.
  | { type: 'browser.askAnswered'; sessionId: string; outcome: ControlOutcome }
  // To ports watching or showing a session: the session's reported browser tabs changed.
  | { type: 'browser.tabs'; sessionId: string; tabs: SessionBrowserTab[] }
  /** `moved` when a provider got another id, for what a client keeps by id itself. */
  | { type: 'providers.changed'; moved?: ProviderMoved }
  | { type: 'agentProviders.changed'; agentId: AgentId }
  // The protocol converter's download started, moved on, finished or failed.
  | { type: 'protocolBridge.changed'; status: ProtocolBridgeStatus }
  // On-demand external workbench migration scan progress (download, SHA-256 verify, isolated scan).
  | { type: 'migration.progress'; progress: MigrationProgressEvent }
  // Non-blocking Agent inbox item created/updated, removed, or all marked read.
  | {
      type: 'agentInbox.changed'
      item?: AgentInboxItem
      removedId?: string
      allRead?: boolean
      muted?: AgentInboxSender[]
    }
  | { type: 'reminder.changed'; reminder?: SessionReminder; removedId?: string }

/** 后台任务完整运行日志的分段读取结果（供居中日志弹窗按需向前分页加载与实时跟随）。 */
export interface TaskLogResult {
  output: string
  /** 当前片段在完整日志中的起始字节偏移（>= 0），用于继续向前分页加载。 */
  startOffset: number
  /** 当前片段在完整日志中的结束字节偏移。 */
  endOffset: number
  /** 日志总字节数。 */
  totalBytes: number
  /** 是否存在更早的未加载日志（`startOffset > 0` 或底层缓冲已截断）。 */
  hasEarlier: boolean
  /** 脱敏展示用的本地日志文件路径（可选，例如 `~/.gemini/.../task-88.log`）。 */
  logPath?: string | null
}

export interface AgentsApi {
  request<M extends HostMethod>(
    method: M,
    params: HostParams<M>,
    cause?: WorkCause,
  ): Promise<HostResult<M>>
  onEvent(listener: (event: HostEvent) => void): () => void
  /** Calls the listener with the current state, if there is one yet, and then on every change. */
  onConnection(listener: (state: PortConnectionState) => void): () => void
  /**
   * Calls the listener with since when (epoch ms) this computer's host has not answered, null while
   * it does, and then on every change.
   */
  onSilent(listener: (since: number | null) => void): () => void
  /**
   * Starts the host again after it failed (crashed too often), or in place of one that does not
   * answer, which ends the turns running in it; does nothing otherwise.
   */
  restart(): Promise<void>
}
