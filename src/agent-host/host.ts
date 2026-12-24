import { randomUUID as mcpId } from 'node:crypto'
import { githubReferenceOf } from '@shared/git'
import type { ProjectFolderLink, ProjectLinkTarget } from '@shared/files'
import { checkBotExtraFolderSafety } from '@shared/bots'
import type {
  McpCheck,
  McpConfigSource,
  McpDiscoveryRow,
  McpImportChoice,
} from '@shared/mcp-discovery'
// The agent host, assembled: state, agents, sessions, git and the ports. start.ts runs it in
// the utility process or under Node.js; tests run it in-process with fakes for the launcher,
// shell and git.

import {
  DEVICE_ACCESS_WAIT_MS,
  type DeviceCall,
  type DeviceCallAnswer,
  type DeviceLeaseHolder,
} from '@shared/device-agent'
import type { ProtocolBridgeStatus } from '@shared/protocol-bridge'
import type { TerminalCall, TerminalCallAnswer } from '@shared/terminal-agent'
import { DeviceAccessStore } from './devices/access'
import { ArtifactPositionStore, LOCAL_DEVICE } from './artifacts/positions'
import { ArtifactProjectFiles, csvShapeOf } from './artifacts/project-files'
import { changesFor, forCaller } from './artifacts/known-types'
import { officeFileLost, officeSummary } from './artifacts/office-summary'
import { officeFormatOf, type OfficeSummary } from '@shared/artifact-office-file'
import type nodeNet from 'node:net'
import os from 'node:os'
import path from 'node:path'
import type tls from 'node:tls'
import { mkdir, readFile, realpath, stat } from 'node:fs/promises'
import WebSocket from 'ws'
import {
  hasActiveBackgroundWork,
  type AgentOptions,
  type AgentStatus,
  type DiagnosticsBundle,
  type HostEvent,
  type HostParams,
  type HostResult,
  type LocalThemePublishCandidate,
  type McpStatus,
} from '@shared/agent-host'
import { OWNER } from '@shared/artifact-comments'
import { carriesTool } from '@shared/bot-tools'
import { flushLog, logFolder, logSecrets, redactLogText, writeLog } from '@shared/log/process-log'
import {
  carryOf,
  servedInProject,
  toolInfos,
  turnTokens,
  type McpRunState,
  type McpServerInsight,
  type McpToolInfo,
  type SessionMcpServer,
} from '@shared/mcp-insight'
import { channelTrigger, PLUGIN_CHANNEL_EVENT } from '@shared/plugin-channels'
import {
  PLUGIN_REMOTE_MESSAGE_EVENT,
  type PluginRemoteAnswer,
  type PluginRemoteCall,
} from '@shared/plugin-remote'
import type { PluginSyncBackendCall } from '@shared/plugin-sync'
import { serverSecretKeys } from '@shared/plugin-secret-refs'
import { PLUGIN_THEMES_FILE } from '@shared/plugin-themes'
import {
  PLUGIN_LOG_BUFFER_LIMIT,
  type AgentToPluginHost,
  type PluginDeadline,
} from '@shared/plugin-host'
import type { InstalledKettuPlugin } from '@shared/plugins'
import { authorOfCaller, pluginOfCaller } from '@shared/plugin-caller'
import { createRedactor, type Redactor } from '@shared/log/redact'
import { writeReport } from '@shared/log/report-bundle'
import { parseReportRequest } from '@shared/report'
import {
  harnessOf,
  takesOptionalPermissionModes,
  takesStartMode,
  type HarnessId,
} from '@shared/agents'
import type { RuntimeAnswer } from '@shared/artifact-capabilities'
import { ARTIFACT_ENTRY, artifactFileType, DISK_FILE_BYTES } from '@shared/artifact-files'
import { type ArtifactImportResult, NO_SESSION } from '@shared/artifacts'
import type { AttachmentGrant } from '@shared/attachments'
import { workerOfSummary } from '@shared/bot-worker'
import {
  BOT_EXPORT_MAX_BYTES,
  BOT_MOVE_MAX_BYTES,
  isWorkingSessionStatus,
  parseBotAccountContext,
  shouldExcludeArchivedBotWorkFromSearch,
  type BotRemoteAnswer,
  type BotRemoteCall,
  type BotRemoteEvent,
} from '@shared/bots'
import type {
  HostBridgeAnswer,
  HostBridgeCall,
  HostBridgeEvent,
  RemoteAgentCatalog,
  RemoteHistoryTurn,
} from '@shared/host-dispatch'
import {
  siteOf,
  type BrowserCallAnswer,
  type BrowserCallRequest,
  type BrowserOriginAnswer,
  type SessionBrowserTab,
} from '@shared/browser'
import {
  isControlOutcome,
  isControlStep,
  SURFACE_ACCESS_WAIT_MS,
  type ControlOutcome,
} from '@shared/control'
import type { HostSyncApplyRequest } from '@shared/config-sync-bridge'
import type {
  AgentProcess,
  AttentionFront,
  ArtifactContentResult,
  ArtifactEmbeddedDiagramsResult,
  ArtifactExportResult,
  ArtifactListResult,
  ComputerControlAction,
  HostThemeSummary,
  HostToMain,
  MainToHost,
  ReportBuildResult,
  SettingFacts,
  SettingsCall,
  SettingsCallAnswer,
  SettingsSnapshot,
  ThemeCall,
  ThemeCallAnswer,
  ThemeCallResult,
} from '@shared/host-control'
import { unansweredCall } from '@shared/host-reach'
import { effectiveIdleArchiveDays } from '@shared/idle-archive'
import { CONTENT_ENTRIES, CURRENT_FORMATS, type ArtifactExportFormat } from '@shared/artifact-types'
import {
  isComputerScreenToolName,
  type ComputerFrame,
  type ComputerHold,
  type RemoteComputerCallResult,
  type RemoteComputerHoldSnapshot,
} from '@shared/computer-use'
import { isNonLimitTurnError, limitsHoldingModel } from '@shared/plan-limits'
import { sessionModel } from '@shared/session-groups'
import type { PortChannel } from '@shared/port-channel'
import type { FromPort } from '@shared/port-rpc'
import type { PortDevice } from '@shared/remote/device'
import type { MemoryProvidersConfig } from '@shared/plugin-memory'
import { DEFAULT_SETTINGS, piPermissionModesEnabled, type HostSettings } from '@shared/settings'
import {
  runOf,
  serverFor,
  serverName,
  specInputs,
  type CatalogServer,
  type MarketConnection,
  MARKET_NAME,
  type MarketServer,
  type MarketSkill,
} from '@shared/marketplace'
import { listingIdOf } from '@shared/market-community'
import {
  HANDLE,
  MARKET_WAIT_MS,
  type MarketAccount,
  type MarketCall,
  type MarketCallAnswer,
  type MarketResults,
} from '@shared/market-publish'
import type {
  AgentId,
  FormValues,
  FromDevice,
  FromKettuEvent,
  FromSession,
  QuestionAnswer,
  UserContent,
} from '@shared/thread'
import { TranslationRuns } from '@shared/thought-auto-translate'
import {
  defaultAgentInboxAnswerLabel,
  formatAgentInboxFollowUpPrompt,
  shouldNotifySessionOnInboxAnswer,
  type AgentInboxAnswer,
  type AgentInboxItem,
} from '@shared/agent-inbox'
import { AgentFiles } from './agent-files'
import { agentOptionsFile, AgentOptionsStore, startModeIn } from './agent-options'
import { shouldSuppressBotWorkAttention } from './attention'
import { formatHistoryTurn } from './carried-context'
import { SessionDispatcher } from './session-dispatcher'
import { dispatchOnce } from './sessions/dispatch-once'
import { toolAgentStatus } from './session-tools/status'
import { FULL_ACCESS_RANK, isRanked, unrankedModeAllowed, type ModeRank } from './started-mode'
import { workflowPermissionRank } from '@shared/permission-modes'
import {
  offered,
  offeredEffortOptionId,
  offeredServiceTierMeta,
  unrankedModesOf,
} from './started-options'
import { clearFlagSettings, flagSettingsFolder } from './claude/flag-settings'
import { listedModels } from './claude/user-settings'
import { STOP_TIMINGS } from './agent-process'
import { AgentTrees } from './agent-trees'
import type { DiagramExportPictures } from '@shared/diagram-embed'
import { readDocumentFile, readImport, readSheetFile, readSlidesFile } from './artifacts/import'
import { createDiagramArtifact, resolveEmbeddedDiagrams } from './artifacts/embedded-diagrams'
import { readLegacyKettuOwners } from './artifacts/legacy-owners'
import { PluginTemplates } from './artifacts/plugin-templates'
import { ArtifactConsents } from './artifacts/runtime/consent'
import type { DeclaredArtifact } from './artifacts/runtime/calls'
import { ArtifactWriters } from './artifacts/writers'
import { ArtifactData } from './artifacts/runtime/data'
import { dbCapability } from './artifacts/runtime/db-capability'
import {
  CapabilityError,
  registerCapability,
  RuntimeDispatcher,
  RuntimeRequests,
} from './artifacts/runtime/dispatcher'
import { filesCapability } from './artifacts/runtime/files-capability'
import {
  sampleCapability,
  type SampleAgent,
  type SampleQuestion,
} from './artifacts/runtime/sample-capability'
import { buildGenUiStandaloneArtifactHtml, type GenUiState } from '@shared/genui'
import { ArtifactService, SERVICE_NAME } from './artifacts/service'
import { GENUI_WAIT_MS, GenUiTools } from './genui/tools'
import { CANVAS_FILE, parseCanvasDoc } from '@shared/canvas-doc'
import { DECISION_WAIT_MS, DecisionTools, type DecisionRenderedPng } from './decision/tools'
import { agentInboxFile, AgentInboxStore, reconcileOpenAgentInbox } from './inbox/store'
import { ReminderService } from './reminders/service'
import { remindersFile } from './reminders/store'
import { InboxTools, type PostInboxRequest, type PostInboxResult } from './inbox/tools'
import {
  classifyProtectedPath,
  type FileAccessCopiedFile,
  type FileAccessMode,
  type FileAccessStatus,
} from '@shared/file-access'
import { removeSessionAttachmentCopies } from './file-access/copy'
import { probeFullDiskAccess } from './file-access/probe'
import { consumeFileAccessReopen, saveFileAccessReopen } from './file-access/reopen'
import { FileAccessTools } from './file-access/service'
import { SshTools } from './ssh/tools'
import { SshSignIns } from './ssh/sign-in'
import { probeSshDraft } from './ssh/draft-probe'
import { listLocalSshKeyFiles, listSshAgentKeys } from './ssh/local-keys'
import type { SshSecretsPush, SshVaultSnapshot } from '@shared/ssh-vault'
import { ArtifactError, ArtifactStore, versionSummary } from './artifacts/store'
import { unsavedHandlers } from './artifacts/unsaved-handlers'
import { registerContentCapability } from './artifacts/types/capability'
import { ExportError, exportVersion, savedVersion } from './artifacts/types/export'
import { ArtifactTypes } from './artifacts/types/registry'
import { upgradeContent } from './artifacts/types/writes'
import { AgentManager } from './agents'
import { processLauncher } from './agent-manager/deps'
import { buildCatalog, configFolders, type AgentDefinition } from './catalog'
import { MAIN_BROWSER_SOURCE, SessionBrowserTabs } from './browser-tabs'
import {
  answerOf,
  BROWSER_GONE,
  browserInUse,
  browserTarget,
  DeviceBrowserCalls,
  routeOfTarget,
  SessionBrowserRoutes,
  shouldBindBrowserRoute,
  type BrowserRoute,
  type BrowserTarget,
} from './device-browser'
import { BrowserTurns } from './browser-turns'
import { writeCommitMessage } from './commit-message'
import { writeListing } from './marketplace/listing-writer'
import { writePullRequestDraft } from './pull-request-draft'
import { writePlannedWorkflow } from './workflow/planner'
import {
  COMMIT_MESSAGE_ERROR_KEYS,
  formatHiddenLightTargetError,
  MARKET_LISTING_ERROR_KEYS,
  formatLightFallbackFrom,
  HiddenLightExecutionError,
  HiddenLightTargetError,
  inspectLightAgent,
  LISTING_TRANSLATION_ERROR_KEYS,
  PULL_REQUEST_DRAFT_ERROR_KEYS,
  REPORT_DRAFT_ERROR_KEYS,
  runHiddenLightTask,
  supportsHiddenCandidate,
  THOUGHT_TRANSLATION_ERROR_KEYS,
  type HiddenLightErrorKeys,
  type LightAgentCandidateInfo,
  type LightTarget,
} from './light-model'
import { reportDraftPrompt, writeReportDraft } from './report-draft'
import {
  listingTranslationPrompt,
  runThoughtTranslationWithFallback,
  translationFailureLog,
} from './thought-translation'
import { Diagnostics } from './diagnostics'
import { isDiskFullError } from './disk-full'
import { HostError, invalidParams, notFound } from './errors'
import { setLocale, t, tSettings, tSettingsEnglish } from './i18n'
import { answerFileList, FilesService } from './files'
import { statOutsidePath } from './outside-path'
import { FilesWatches } from './files-watch'
import { HostFsService } from './host-fs'
import { HtmlPreviews } from './html-preview'
import { LiveActivityReport } from './live-activity'
import { MediaService } from './media'
import { MemoryService } from './memory/service'
import { isMemoryToolName } from './memory/tools'
import { catalogFile, MarketCatalogService } from './marketplace/catalog'
import { bundlesFile, MarketBundlesService } from './marketplace/bundles'
import { MarketCommunityService } from './marketplace/community'
import { MarketIcons } from './marketplace/icons'
import { MarketConnectionsService } from './marketplace/connections'
import { createPublicFetch } from './marketplace/mcp-fetch'
import { logText } from './localized-error'
import { parseSignIns } from './marketplace/oauth'
import { createHash, randomBytes } from 'node:crypto'
import { Answers, answersFile, specDigest } from './mcp-router/answers'
import { McpRouter } from './mcp-router/router'
import { McpCalls } from './mcp-router/calls'
import {
  PROJECT_SERVER,
  ToolChanges,
  toolGuard,
  toolsFile,
  trustedSource,
} from './mcp-router/tool-changes'
import type { CodexRequest } from './codex/rpc'
import { OwnPluginsService } from './marketplace/own-plugins'
import { MarketSkillsService, skillFor, skillsCatalogFile } from './marketplace/skills'
import { SkillUsageStore, skillUsageFile } from './marketplace/skill-usage'
import { extractUsedSkillNamesFromEntry } from '@shared/skill-usage'
import { CommandsService } from './commands/service'
import { RolesService } from './roles/service'
import { PluginRecalls, recallsFile } from './plugins/recalls'
import { pluginReportCall } from './plugins/report'
import { PluginsService } from './plugins/service'
import { PluginThemeIndex } from './plugins/theme-index'
import { pluginsFile as kettuPluginsFile } from './plugins/store'
import { PublishDrafts } from './marketplace/publish-drafts'
import { PluginConverter } from './marketplace/plugin-conversions'
import {
  extractGithubThemeFiles,
  inspectGithubToAdd,
  inspectLocalPath,
} from './marketplace/inspect'
import { GithubPublish } from './marketplace/github-publish'
import { PublishStaging } from './marketplace/publish-staging'
import { MarketCallError, MarketTools } from './marketplace/publish-tools'
import { ROUTINE_WAIT_MS, RoutineTools } from './routines/tools'
import { BotLibrary } from './host/bot-library'
import { BotAdds } from './marketplace/bot-adds'
import { MCP_WAIT_MS, McpStaleUndo, McpTools } from './marketplace/mcp-tools'
import {
  EXTENSION_WAIT_MS,
  ExtensionStaleUndo,
  ExtensionTools,
} from './marketplace/extension-tools'
import { BotManager } from './bots/manager'
import { dropAddedWorkspaces } from './bots/own-workspace'
import { resultsSinceMessage } from './bots/routine-results'
import type { BotRecordStore } from './bots/records/calls'
import { pinnedConnect } from '../remote-host/relay-net'
import { WebhookConnector, webhookHostId } from './bots/webhooks'
import { spaceHold } from './bots/temp-rounds'
import { BotTools, HANDOFF_TO_BOT } from './bots/tools'
import { BotWorkUserSends } from './bots/user-send'
import { workStateOf } from './bots/work-state'
import { memoryRowPatch } from './settings/memory-rows'
import {
  SETTINGS_WAIT_MS,
  SettingsTools,
  StaleUndo,
  type LocalFacts,
  type SettingsTarget,
} from './settings/tools'
import {
  ALL_TRANSPORTS,
  keyState,
  GATED_SERVER_BYTES,
  libraryServers,
  serverMasker,
  parseMarketKeys,
  serverCommand,
  serverHeaders,
  type MarketKeys,
} from './marketplace/servers'
import { missingSecrets, withPluginSecrets } from './marketplace/plugin-keys'
import {
  McpDiscoveryService,
  readConfiguredMcpNames,
  readOwnMcpServers,
  seenMcpFile,
  type PreparedMcpImport,
} from './marketplace/mcp-discovery'
import {
  codexProjectMcpPaths,
  harnessProjectMcpPaths,
  mcpConfigPaths,
} from './marketplace/mcp-config-paths'
import { parseMcpPaste } from './marketplace/mcp-paste'
import { importedServer, type ConfiguredMcp, type McpConfigFile } from './marketplace/mcp-config'
import { findCommand, isExecutableFile, type Env } from './find-command'
import type { GitServiceApi } from './git/api'
import { createExec, type ExecRunner } from './git/exec'
import { GitRetains } from './git/retains'
import type { SkillsListResponse } from './codex/protocol'
import { completePath, createDirectory, listDrives } from './path-completion'
import { listPlaces } from './host-places'
import { folderName, isInside, pathKey, samePath } from './paths'
import { NO_CHOICE, type EncodingChoice } from './text-encoding/decode'
import { isInsisted, readRemembered } from './text-encoding/remembered'
import { FileEncodingStore } from './text-encoding/store'
import { isInRepository } from './project-repositories'
import { PluginChannels } from './plugin-runtime/channels'
import { CardImageProxy } from './plugin-runtime/card-images'
import { PluginHostClient } from './plugin-runtime/client'
import { PluginHooks, type RequestFacts } from './plugin-runtime/hooks'
import { WorkspaceWatch } from './plugin-runtime/workspace-watch'
import { InstalledScripts } from './plugin-runtime/installed'
import { PluginRefs } from './plugin-runtime/refs'
import { PluginFiles } from './plugin-runtime/files'
import { OutboundFiles } from './plugin-runtime/outbound-files'
import { PluginProjectAddService } from './plugin-runtime/projects-api'
import { agentLimitWindows } from './plugin-runtime/usage-api'
import { createPluginApi, type ColorMode } from './plugin-runtime/functions'
import { PluginActivityStore } from './plugin-runtime/activity'
import { botSshDeps, givenTools } from './host/bot-ssh'
import { pluginCatalog } from './host/plugin-catalog'
import { pluginChoiceHandlers } from './host/plugin-choices'
import { createPluginControl } from './host/plugin-control'
import { PluginEventSender } from './host/plugin-events'
import { createPluginData } from './host/plugin-data'
import { createPluginDomains, optionParts, type PluginHostParts } from './host/plugin-domains'
import { createPluginNative } from './host/plugin-native'
import { PluginInterface } from './host/plugin-interface'
import { createPluginViews } from './host/plugin-views'
import { createBinaryHttpsTransport } from './plugin-runtime/network'
import { PluginSystemBridge } from './plugin-runtime/system-bridge'
import { findListing } from './plugins/requirements'
import { PluginStorage } from './plugin-runtime/storage'
import { PluginMemoryBackendDispatcher } from './plugin-runtime/memory-backend'
import { PluginQuotaSourceDispatcher } from './plugin-runtime/quota-source'
import { ExternalQuotaRegistry } from './external-quotas'
import { PluginSyncBackendDispatcher } from './plugin-runtime/sync-backend'
import { AgentHostSyncBridge } from './sync-bridge'
import { watchSyncedChanges, type SyncedChanges } from './sync-changes'
import { PluginTools } from './plugin-runtime/tools'
import { createPluginTransports, type PluginTransports } from './plugin-runtime/transports'
import { PluginWebSockets } from './plugin-runtime/ws'
import { WebPreviewService } from './web-preview'
import { PreparedRecords, preparedFile, settingsTargets } from './prepared'
import { processControl } from './process-tree'
import { ProjectHooksAnswers } from './project-hooks'
import {
  codexDiscovery,
  codexUntrusted,
  folderNotice,
  folderServers,
  folderSettings,
  geminiConfigDir,
  geminiForcedUntrustedEnv,
  geminiTrusted,
  geminiTrustListPath,
  grokTrusted,
  projectRoots,
  trustGeminiFolder,
  type FolderDeclared,
  type FolderServer,
} from './project-settings'
import { ProjectMcpAnswers } from './project-mcp'
import { shownOptions } from './host/shown-options'
import { beginFolderChange, HostFolderChange } from './host/folder-change'
import { TerminalRuns } from './host/terminal-runs'
import { sweepLeftoverWritesLater } from './host/leftover-writes'
import { stopForPairedHost } from './host/tool-stop'
import { stopSessionTree } from './sessions/remote-cascade'
import { Projects } from './projects'
import type { ProjectFolderChangeResult, ProjectFolderMove } from '@shared/project-move'
import { stopAgyWorker } from './acp/agy-worker-client'
import { claudeOutside } from './outside-sessions'
import { claudeCacheTtl, createClaudeTranscriptPathCache } from './prompt-cache'
import { HostNetwork, installNetwork, systemProxySources } from './network'
import { ProxyHealthMonitor } from './proxy-health'
import { QUIT_LIMITS, runQuitStage, type QuitStep } from './quit'
import type { SystemProxyResolver } from './proxy-resolve'
import { claudeModelRequests } from './model-requests/claude'
import { claudeSubagentRecord } from './claude/subagent-record'
import { clineModelRequests } from './model-requests/cline'
import { antigravityModelRequests } from './model-requests/antigravity'
import { codexModelRequests } from './model-requests/codex'
import { opencodeModelRequests } from './model-requests/opencode'
import { ompModelRequests } from './model-requests/omp'
import { piModelRequests } from './model-requests/pi'
import { byHarness } from './model-requests/reader'
import { AcpMessages, acpModelRequests } from './model-requests/acp-messages'
import { IdleRelease } from './idle-release'
import { runningSessionsFile } from './sessions/running-file'
import { IDLE_DAY_MS, IdleArchiver } from './sessions/idle-archive'
import { LoadMonitor } from './load/monitor'
import { SystemReader } from './load/system'
import { PortHub, type Handlers } from './rpc'
import {
  Attachments,
  materializeStepAttachment,
  readMaterializedAttachmentText,
  toArrayBuffer,
} from './attachments'
import { RoutinesManager } from './routines/manager'
import { routineBots } from './host/routine-bots'
import { routineSessions, runViewed } from './host/routine-sessions'
import { AutoFixService } from './autofix/service'
import { taskWorktreeRemoval } from './workflow/branch-worktrees'
import { TaskEngine, type TaskSessionHooksRef, type WrittenDocument } from './workflow/engine'
import {
  DEFAULT_WORKFLOW_STEP_AGENT,
  keptTool,
  type SuggestedTool,
  type WorkflowSettings,
  type TaskSummary,
  type TaskView,
  type WorkflowEntry,
} from '@shared/workflow'
import { STEP_HARNESSES } from './workflow/picks'
import { createTaskGit } from './workflow/git'
import { optionsOfPick, pickOfOptions, workflowAgents } from './workflow/host-agents'
import { approveForAgent, saveForAgent } from './workflow/agent-approval'
import { WorkflowLibrary, workflowsFile } from './workflow/library'
import { WorkflowSuggestions, suggestionsFile } from './workflow/suggestions'
import { needsYouBody } from './workflow/ask-user'
import { publishWorkflowPrompt } from './workflow/prompts'
import {
  finalStepDisplayName,
  formatWorkflowCompletionReport,
  selectFinalTaskRounds,
  workflowCompletionFromSession,
  type FinalStepOutcome,
} from './workflow/completion-report'
import { deliveryOf } from './workflow/views'
import type { RoutineSessionHooksRef } from './routines/hooks'
import { ScratchFolders } from './scratch'
import { createWorktreeGit } from './worktrees/git'
import { WorktreeManager } from './worktrees/manager'
import { ComputerDriver, probePermissions } from './computer/driver'
import { ComputerToolsRouter } from './computer/remote-router'
import { ComputerUse } from './computer/service'
import { SessionFiles } from './session-files'
import { SessionToolSets } from './sessions/session-tool-sets'
import { SessionManager } from './sessions'
import type { SessionMcp } from './sessions/deps'
import {
  canonicalizeConfigDir,
  primaryConfigDirFor,
  suggestAgentNameForConfigDir,
} from './session-import/config-dirs'
import { SessionImportDiscoveryService } from './session-import/discovery-service'
import { MigrationService, MigratorRunner } from './migration'
import { MULTI_AGENT_HARNESSES } from '@shared/agents'
import type {
  RegisterImportConfigDirParams,
  RegisterImportConfigDirResult,
} from '@shared/agent-host'
import { EnvironmentService } from './shell-env'
import { hasUsableBoundProvider, type AgentProvidersConfig } from '@shared/agent-providers'
import { ProviderLibrary, type ProviderLibraryService } from './providers'
import { refuseOfPlugin, type ProviderPatch } from './plugin-runtime/provider-additions'
import { mergeProviderToolOptions } from './providers/tool-options'
import {
  ProtocolBridgeInstallError,
  ProtocolBridgeSupervisor,
  protocolBridgeReason,
  type ProtocolBridgeAnswer,
} from './bridge'
import type { SessionProviderLaunchSpec } from './providers/adapters'
import { CodexTerminalCatalogs } from './providers/codex-terminal-catalog'
import { AgentProviderManager } from './providers/manager'
import { migrateLegacyAgentApiKeys, type LegacyApiKeyAgent } from './providers/migration'
import { ProviderModelWatch } from './providers/model-watch'
import { createHostProviderLibraryPort } from './providers/port'
import { ProviderReferences } from './providers/references'
import { stopLeftoverGateways } from './providers/hermes-gateway'
import { privateRunsFolder, sweepPrivateRuns } from './providers/private-run'
import { hasDeviceTools } from '../device-host/discovery'
import {
  agentProcessesFile,
  agentProvidersFile,
  agentsFile,
  agentUpdatesFile,
  observeStorageWrites,
  projectsFile,
  projectHooksFile,
  projectMcpFile,
  registryListingFile,
  harnessManifestFile,
  returnedFile,
  routinesFile,
  sessionsFile,
  type AgentProvidersFile,
  type AgentsFile,
  type AgentUpdatesFile,
  type JsonFile,
  type ProjectRecord,
  type RegistryListingFile,
  type HarnessManifestFile,
  type LogFn,
} from './storage'
import { sendsFile } from './sends'
import { fromThere, sideOverrides, startTaskOnce } from './host/sent-once'
import { GitHubStar, gitHubStarFile } from './github-star'
import { ThreadStore } from './threads/store'
import { UsageManager } from './usage/manager'
import { recordHidden } from './usage/record'
import type { SessionStart } from './turn-origin'
import { unreadableNotices } from './unreadable'
import { consumeUpdateResume } from './update-resume'
import { LimitNotices, limitNoticeText, type LimitNotice } from './limit-notices'
import { LOG_READERS } from './usage/readers'
import { AGY_EXTRA_HOMES_ENV } from './usage/readers/antigravity'
import { UsageStore } from './usage/store'
import { createValidators } from './validate'
import { backupKey, providerTerminalBackupsFile, SealedConfigBackups } from './config-backup'
import {
  bridgeDataArg,
  McpTerminal,
  McpTerminalStale,
  newTerminalKey,
  terminalGets,
  terminalLedgerFile,
  writeConnectFile,
} from './marketplace/mcp-terminal'
import { SkillTerminalService, skillTerminalLedgerFile } from './marketplace/skill-terminal'
import {
  loadOrCreateExternalMcpToken,
  readExternalMcpToken,
  rotateExternalMcpToken,
} from './external-mcp-token'
import { resolveCliAgentsSettings, type CliAgentsCommand } from '@shared/cli-agents'
import {
  EXTERNAL_MCP_SERVER_NAME,
  isExternalStarter,
  resolveExternalMcpSettings,
  type ExternalMcpStatus,
} from '@shared/external-mcp'
import { cliAgentsCommand, type CliSessionEvent } from './cli-agents'
import type { RouterCaller } from './mcp-router/router'
import { installedTerminalApps } from './marketplace/mcp-terminal-apps'
import {
  formatMcpTerminalError,
  isTerminalTarget,
  MCP_TERMINAL_APPS,
  terminalApp,
  type McpTerminalApp,
  type McpTerminalTarget,
} from '@shared/mcp-terminal'
import {
  type McpHanded,
  type SessionToolNames,
  connectorUrl,
  sharedWith,
  FOLDER_HELD_HARNESSES,
  QUESTION_HARNESSES,
  fromDevice,
  imagesFor,
  digestsFor,
  memoryCall,
  browserApp,
  BY_USER,
} from './host/helpers'
import { sessionChangeRequests } from './host/session-changes'
import { BridgeCalls } from './host/bridge-calls'
import { mainPausedCheck } from './host/main-paused'
import { McpProblems } from './host/mcp-problems'
import { sessionOwnMcp } from './host/session-own-mcp'
import { type HostOptions, harnessesFolder, moveHarnessInstalls } from './host/options'
import {
  LIMIT_MERGE_MS,
  LIMIT_FAILED_WITHIN_MS,
  FAILURE_CHECK_MS,
  PLUGIN_REMOTE_INBOX_SEND_TIMEOUT_MS,
  PLUGIN_REMOTE_TIMEOUT_MS,
  LAST_EDITS_MS,
  OPTIONS_FRESH_MS,
} from './host/timings'

/** The viewer of an MCP server's changed tools in this computer's own windows, not a device. */
const THIS_COMPUTER = 'this-computer'

export class AgentHost {
  readonly diagnostics: Diagnostics
  /** What each ACP session sent and received since the host started, for the Requests pane. */
  private readonly acpMessages = new AcpMessages()
  private readonly limitNotices = new LimitNotices()
  /** Each agent's session whose turn failed last, which a used-up window's notice may stand for. */
  private readonly lastFailed = new Map<AgentId, { sessionId: string; at: number }>()
  /** The session a used-up window stopped, by the window's key, which its reset opens. */
  private readonly stoppedBy = new Map<string, string>()
  /** Post-update session recovery run for this launch; resolves immediately when none was pending. */
  private updateResumePromise: Promise<void> = Promise.resolve()
  readonly env: EnvironmentService
  /** 主机上是否找到了设备工具；探测完成前为 null，按找到处理。 */
  private devicesFound: boolean | null = null
  readonly projects: Projects
  /** The change of a project's folder under way, which holds every new run. */
  private readonly folderChange: HostFolderChange
  readonly scratch: ScratchFolders
  private readonly worktrees: WorktreeManager
  readonly agents: AgentManager
  /** What the agents last reported about their accounts and plans, kept across runs. */
  private readonly remembered: JsonFile<AgentsFile>
  /** What the last update check found, so a found update shows after a restart. */
  private readonly updates: JsonFile<AgentUpdatesFile>
  private readonly registryListing: JsonFile<RegistryListingFile>
  private readonly harnessManifest: JsonFile<HarnessManifestFile>
  private readonly star: GitHubStar
  /** Each agent's config options from its last new session, for New session. */
  private readonly agentOptions: AgentOptionsStore
  /** New session's prepared sessions not yet adopted or removed, for the host after a crash. */
  private readonly preparedRecords: PreparedRecords
  /** The agent processes and what they leave behind, until seen gone. */
  private readonly trees: AgentTrees
  readonly sessions: SessionManager
  private readonly toolSets: SessionToolSets
  private readonly importDiscovery: SessionImportDiscoveryService
  readonly migration: MigrationService
  /** When idle Claude Code sessions let their agent go, by the setting and the system's memory. */
  private readonly idleRelease: IdleRelease
  /** The computer's load, read only while a client watches it. */
  private readonly load: LoadMonitor
  private readonly system: SystemReader
  /** Whether the computer runs on battery, as main says on Windows; null until it has. */
  private onBattery: boolean | null = null
  /** The saved routines and the lifecycle of their runs. */
  readonly routines: RoutinesManager
  /** The user's workflow library. */
  readonly workflowLibrary: WorkflowLibrary
  private readonly activeWorkflowPlans = new Map<string, AbortController>()
  /** The tasks that run through workflows. */
  readonly tasks: TaskEngine
  /** Automated PR CI / Review monitor and repair orchestrator. */
  readonly autofix: AutoFixService
  /** The cards the workflow tools leave in sessions, their answers and Start. */
  readonly workflowSuggestions: WorkflowSuggestions
  /** The attachments of drafts and queued prompts, until sent or removed. */
  readonly attachments: Attachments
  /** Every session's thread, read a page at a time, in a worker of its own. */
  readonly threads: ThreadStore | null
  /** Kettu's record and the agents' logs, in a worker of its own. */
  readonly usage: UsageManager
  /** Every project's artifacts, kept in the thread database and the data folder. */
  readonly artifacts: ArtifactStore
  /** The `kettu` MCP server, through which the sessions' agents reach the artifacts. */
  readonly artifactService: ArtifactService
  /** Kettu's memory of the user and of each project, which every session is handed. */
  readonly memory: MemoryService
  /** The artifacts' own data, which their pages and the agents read and write. */
  private readonly artifactData: ArtifactData
  private readonly artifactWriters: ArtifactWriters
  /** Agents using the desktop apps of this computer; null on a host without the driver. */
  private readonly computer: ComputerUse | null
  /** Routes `computer_*` calls locally or across HostBridge when targeting a paired host. */
  private readonly computerRouter: ComputerToolsRouter
  private localComputerHold: ComputerHold | null = null
  private remoteComputerHold: ComputerHold | null = null
  /** What the user allowed the artifacts' pages, and the questions asking for it. */
  private readonly consents: ArtifactConsents
  /** The page runtime's requests in flight, from main and from devices' remote hosts. */
  private readonly runtimeRequests: RuntimeRequests
  /** The types artifacts are made from: their formats, guidance and exports. */
  readonly artifactTypes = new ArtifactTypes()
  /** Validated artifact templates provided by enabled plugins. */
  private readonly pluginTemplates: PluginTemplates
  readonly hub: PortHub
  /** This start of the host, told with what counts from it: the sessions' snapshots and patches. */
  private readonly epoch = randomBytes(6).toString('base64url')
  private settings: HostSettings
  private readonly git: GitServiceApi | null
  /** Runs git for the project's files, with the agent environment. */
  private readonly execRunner: ExecRunner
  private readonly files: FilesService
  private readonly hostFs: HostFsService
  /** The projects whose folders ports watch for the Files pane. */
  private readonly fileWatches: FilesWatches
  private readonly agentFiles: AgentFiles
  private readonly sessionFiles: SessionFiles
  /** Grants for the media a thread names and the Files pane opens, which main serves. */
  private readonly media: MediaService
  /** Archives the sessions left without activity for as long as the user chose. */
  private readonly idleArchiver = new IdleArchiver({
    now: () => Date.now(),
    days: () =>
      effectiveIdleArchiveDays(
        this.settings.archiveInactiveDays,
        this.settings.archiveInactiveConfirmedDays,
      ),
    connected: () => this.hub.interactivePorts().length > 0,
    candidates: (idleMs) => this.sessions.inactiveSessions(idleMs),
    archive: (sessionId, idleMs, wanted) =>
      this.sessions.archiveInactive(sessionId, idleMs, wanted),
    log: (level, message) => this.diagnostics.log(level, message),
  })
  private readonly htmlPreviews: HtmlPreviews
  private gitUnsubscribe: (() => void)[] = []
  /** Ports keeping a project's git status live, by path key. */
  private readonly gitRetains = new GitRetains()
  /** Browser calls awaiting main's answer, by the id the call was given. */
  private readonly browserCalls = new Map<number, (answer: BrowserCallAnswer) => void>()
  private readonly deviceCalls = new Map<number, (answer: DeviceCallAnswer) => void>()
  private sessionsLoaded = false
  private readonly terminalCalls = new Map<number, (answer: TerminalCallAnswer) => void>()
  /** Calls to paired computers through the parent, with what it answers after their limit. */
  private readonly bridgeCalls = new BridgeCalls({
    send: (message) => this.options.send(message),
    log: (level, message) => this.diagnostics.log(level, message),
    lateDispatch: (late) => this.bots.onLateRemoteDispatchResult(late),
    lateBotTargets: (data) => this.bots.lateTargets(data),
    lateTargets: (data, hostsOnly) => this.dispatcher.lateTargets(data, hostsOnly),
    mainPaused: () => this.mainPaused(),
  })
  /** Whether macOS paused main, this host's parent, which then answers nothing. */
  private readonly mainPaused: () => boolean
  /** What cloud sync covers and changed here; a quit has it told at once. */
  readonly syncedChanges: SyncedChanges
  /** 插件远程数据原语调用挂起表（`host:plugin-remote-call` ↔ `plugin-remote-result`）。 */
  private readonly pluginRemoteCalls = new Map<number, (answer: PluginRemoteAnswer) => void>()
  private nextPluginRemoteCall = 1
  private lastPluginStateJson = ''
  private enabledPluginIds = new Set<string>()
  private dispatcherNeedsBridgeEvents = false
  private botWorking = false
  private tasksNeedBridgeEvents = false
  private bridgeEventsNeeded = false
  private nextTerminalCall = 1
  // Sessions whose running turn used a terminal, told to the terminal host when the turn ends.
  private readonly terminalTurns = new Set<string>()
  // Terminals the user referenced in a message, by id, with the session it went to; null for New
  // session's, whose terminals go to the session it creates. Each allows that session's agent.
  private readonly sharedTerminals = new Map<string, string | null>()
  // Browser tabs and devices the user referenced the same way.
  private readonly sharedTabs = new Map<string, string | null>()
  private readonly sharedDevices = new Map<string, string | null>()
  /** Sessions whose running turn acted on a device, which the device host hears the end of. */
  private readonly deviceTurns = new Set<string>()
  private nextDeviceCall = 1
  private readonly deviceAccess: DeviceAccessStore
  /** Where each of the owner's devices last left each artifact. */
  private readonly artifactPositions: ArtifactPositionStore
  private readonly fileEncodings: FileEncodingStore
  private readonly artifactProjectFiles: ArtifactProjectFiles
  /** Browser calls sent to the desktop apps that sent their turns. */
  private readonly deviceBrowser: DeviceBrowserCalls
  /** The running turns that use each session's page, whose end ends the page's agent state. */
  private readonly browserTurns = new BrowserTurns()
  /** Sticky bound browser routes per page session, preventing cross-device hijack. */
  private readonly browserRoutes = new SessionBrowserRoutes()
  /** Each session's open browser tabs reported by main or paired desktop apps. */
  private readonly browserTabs = new SessionBrowserTabs()
  /** The site each session's page last showed, from its calls' answers, which an asked step names. */
  private readonly browserSites = new Map<string, string>()
  /** In-flight `browser_ask_user` calls per page session, to detect idle-gap answers. */
  private readonly browserAsksInFlight = new Map<string, number>()
  /** Pages whose ask was answered while no `browser_ask_user` waited, awaiting next ask or move-on. */
  private readonly browserAskAnsweredPending = new Set<string>()
  /** The values of the Marketplace servers' inputs from main, held only in memory. */
  private marketKeys: MarketKeys = new Map()
  /** The servers' own inputs in the key store; `marketKeys` has the plugins' secrets as well. */
  private marketInputs: MarketKeys = new Map()
  /**
   * Servers of a folder's own files the user let start, which Kettu runs as it does the library's,
   * by id, with the values their files give; kept in memory only, and read again at each attach.
   */
  private readonly projectServers = new Map<string, MarketServer>()
  private readonly projectKeys = new Map<string, ReadonlyMap<string, string>>()
  private readonly mcpDiscovery: McpDiscoveryService
  private readonly mcpDrafts = new Map<string, Map<string, ConfiguredMcp>>()
  private readonly mcpCheckStates = new Map<string, McpCheck>()
  /** The checks going now, by server id, which a second ask joins. */
  private readonly mcpChecking = new Map<string, Promise<McpCheck>>()
  private readonly inFlightListingTranslations = new Map<string, Promise<{ translation: string }>>()
  private readonly thoughtTranslations = new TranslationRuns<{
    translation: string
    agent: string
    model: string | null
    fallbackFrom?: string
  }>()
  /** When each server was last checked after a failed call. */
  private readonly failureChecks = new Map<string, number>()
  private readonly mcpInstallCalls = new Map<number, (error: string | null) => void>()
  private nextMcpInstall = 1
  private readonly mcpTerminal: McpTerminal
  /** The connect file's key, which a terminal's bridge brings; new at each start of the service. */
  private terminalKey: string | null = null
  /** 外部 MCP 本地 HTTP 端点的独立 Bearer Token 内存缓存。 */
  private externalMcpToken: string | null = null
  /** 串行追踪最新一次外部 MCP 配置同步，确保状态查询总能读到落稳结果。 */
  private externalMcpSyncChain: Promise<void> = Promise.resolve()
  /** Active event-driven listeners for local `kettu agents wait` requests. */
  private readonly cliSessionListeners = new Set<(event: CliSessionEvent) => void>()
  private appsSeen: { at: number; apps: Promise<McpTerminalApp[]> } | null = null
  private backupKey: Buffer | null = null
  private readonly mcpBackupKeyCalls = new Map<number, (error: string | null) => void>()
  /** Who waits for the library to hold a change, checked as each settings change arrives. */
  private libraryWaiters = new Set<() => boolean>()
  private agentEnvKeys: Record<string, Record<string, string>> = {}
  /** The secrets the plugins declare, by plugin then key, as main's key store holds them. */
  private pluginSecrets: Record<string, Record<string, string>> = {}
  /**
   * The memory routing an undoable uninstall reset, by plugin: what it was and what the reset left,
   * so Undo can put it back while nothing changed it since.
   */
  private readonly heldRouting = new Map<
    string,
    { before: MemoryProvidersConfig; after: MemoryProvidersConfig }
  >()
  /** Plugin secret changes awaiting main's answer: null once the store holds it, else why not. */
  private readonly pluginSecretCalls = new Map<number, (error: string | null) => void>()
  private nextPluginSecretCall = 1
  /** The secrets of the Bots' webhook entries, by entry id, as main's key store holds them. */
  private botWebhookSecrets: Record<string, string> = {}
  private readonly botWebhookSecretCalls = new Map<number, (error: string | null) => void>()
  private nextBotWebhookSecretCall = 1
  /** Each Bot channel connection's credentials, by connection id, as main's key store holds them. */
  private botChannelSecrets: Record<string, Record<string, string>> = {}
  private botChannelSecretsLoaded = false
  private readonly botChannelSecretCalls = new Map<number, (error: string | null) => void>()
  private nextBotChannelSecretCall = 1
  private readonly providerKeyCalls = new Map<number, (error: string | null) => void>()
  private nextProviderKeyCall = 1
  /** The Kettu account signed in on this host, null for none; webhook entries need one. */
  private accountId: string | null = null
  /** Brings the calls to the Bots' webhook entries from Kettu's connector service. */
  private readonly webhookConnector: WebhookConnector
  private webhookRoute: HostSettings['webhookRoute'] = undefined
  private webhookHost: Promise<string> | null = null
  /** The Marketplace's catalog of MCP servers, from the registry. */
  private readonly marketCatalog: MarketCatalogService
  /** The host's proxy-aware fetch and anti-DNS-rebinding public fetch for remote MCP checks. */
  private readonly net: typeof fetch
  private readonly releaseNetwork: () => void
  private readonly publicNet: typeof fetch
  /** Tracks active proxy TCP reachability, recovery polling, and Settings connection tests. */
  private readonly proxyHealth: ProxyHealthMonitor
  /** The sign-ins of the Marketplace's OAuth servers. */
  private readonly marketConnections: MarketConnectionsService
  private readonly mcpAnswers: Answers
  private readonly mcpToolChanges: ToolChanges
  private readonly mcpRouter: McpRouter
  /** The record of tool calls through the router. */
  private readonly mcpCalls: McpCalls
  /** The library servers each session's agent was handed at its last attach, by server id. */
  private readonly sessionMcp = new Map<string, Map<string, McpHanded>>()
  private readonly mcpProblems = new McpProblems({
    handed: (sessionId) => this.sessionMcp.get(sessionId),
    server: (id) => this.routedServers().find((server) => server.id === id),
    state: (server) => this.mcpState(server),
    changes: (server) => this.mcpToolChanges.changes(server.id, toolGuard(server)),
    off: (sessionId) => this.mcpRouter.offIn(sessionId),
    mask: (id) => this.mcpMask(id),
  })
  /** The tools those servers gave it as last known, by server id. */
  private readonly sessionToolNames = new Map<string, Map<string, SessionToolNames>>()
  /** The bridge program, once it is found where main said; null without one. */
  private mcpBridge: string | null = null
  /** The daemon's `kettu`, which its entries in agents' files run in place of the bridge. */
  private mcpCommand: string | null = null
  /** The sign-ins sent to main that no push has carried back yet, by server id. */
  private readonly unkept = new Map<string, { state: string | null; pushes: number }>()
  /** The plugins Claude Code and Codex agents have of their own, which Kettu only lists. */
  private readonly ownPlugins: OwnPluginsService
  /** The skills catalog, the skills Kettu keeps, and what each agent gets of them. */
  private readonly marketSkills: MarketSkillsService
  /** Per-skill last-used timestamps kept for the Installed › Skills view. */
  private readonly skillUsage: SkillUsageStore
  /** E2EE 云同步在 agent-host 侧的 5 域读写桥接协调器。 */
  private readonly syncBridge: AgentHostSyncBridge
  /** 按 Agent 可选开启的终端 CLI Skills 目录受管软链同步服务。 */
  private readonly skillTerminal: SkillTerminalService
  /** The Kettu Marketplace's listings and the downloads of their files. */
  private readonly marketIcons: MarketIcons
  private readonly marketCommunity: MarketCommunityService
  private readonly marketBundles: MarketBundlesService
  private readonly plugins: PluginsService
  private readonly pluginRecalls: PluginRecalls
  /** Kettu's own slash commands: the plugins' and the user's own. */
  private readonly commands: CommandsService
  /** Kettu's own roles: the plugins' and the user's own. */
  private readonly roles: RolesService
  /** The host's Kettu account from main, while signed in with Kettu's services on. */
  private marketAccount: MarketAccount | null = null
  /** Marketplace API calls awaiting main's answer. */
  private readonly marketCalls = new Map<number, (answer: MarketCallAnswer) => void>()
  private nextMarketCall = 1
  /** Trash calls awaiting main's answer: null once done, else why not. */
  private readonly trashCalls = new Map<number, (error: string | null) => void>()
  private nextTrashCall = 1
  /** Pending reveal-path requests awaiting main's answer. */
  private readonly revealCalls = new Map<number, (ok: boolean) => void>()
  private nextRevealCall = 1
  /** 等待主进程或 daemon 应答的宿主机浏览器打开请求。 */
  private readonly openBrowserCalls = new Map<number, (ok: boolean) => void>()
  private nextOpenBrowserCall = 1
  /** Pending offscreen PNG renders for decision card previews awaiting main's answer. */
  private readonly decisionRenderCalls = new Map<
    number,
    (png: DecisionRenderedPng | null) => void
  >()
  private nextDecisionRenderCall = 1
  /** Pending main-process macOS file access helper calls. */
  private readonly fileAccessProbeCalls = new Map<number, (status: FileAccessStatus) => void>()
  private readonly fileAccessPickCalls = new Map<
    number,
    (res: { copied?: FileAccessCopiedFile; cancelled?: boolean; error?: string }) => void
  >()
  private readonly fileAccessCopyProtectedCalls = new Map<
    number,
    (res: { copiedPath: string | null; error?: string }) => void
  >()
  private readonly fileAccessReopenCalls = new Map<
    number,
    (res: { ok: boolean; error?: string }) => void
  >()
  private nextFileAccessCall = 1
  /** Pending OS system proxy lookups awaiting main's or the daemon's answer. */
  private readonly proxyCalls = new Map<number, (proxy: string | null) => void>()
  private nextProxyCall = 1
  /** Protocol converter installs awaiting main's or the daemon's answer. */
  private readonly protocolBridgeCalls = new Map<
    number,
    { progress: (percent: number) => void; settle: (answer: ProtocolBridgeAnswer) => void }
  >()
  private nextProtocolBridgeCall = 1
  private protocolBridgeInstall: Promise<string> | null = null
  private protocolBridgeStatus: ProtocolBridgeStatus = { state: 'idle' }
  /** Settings calls awaiting main's or the daemon's answer. */
  private readonly settingsCalls = new Map<number, (answer: SettingsCallAnswer) => void>()
  private nextSettingsCall = 1
  /** Theme calls awaiting main's or the daemon's answer. */
  private readonly themeCalls = new Map<number, (answer: ThemeCallAnswer) => void>()
  private nextThemeCall = 1
  /** The settings tools of Kettu's MCP service. */
  private readonly settingsTools: SettingsTools
  private readonly routineTools: RoutineTools
  /** The MCP library tools of Kettu's MCP service. */
  private readonly botAdds: BotAdds
  private readonly mcpTools: McpTools
  /** Built-in Marketplace extension tools (Plugins, Skills, Themes). */
  private readonly extensionTools: ExtensionTools
  /** Long-lived cross-computer Bot coordinator and MCP tool group. */
  readonly bots: BotManager
  /** What the user sends to Bots' work sessions, which starts ended work again. */
  private readonly userSends: BotWorkUserSends
  private readonly terminalRuns: TerminalRuns
  private readonly botTools: BotTools
  /** 统一跨会话与跨主机调度内核。 */
  readonly dispatcher: SessionDispatcher
  /** In-session Generative Interactive UI (`render_ui`) tool group. */
  private readonly genuiTools: GenUiTools
  /** Visual decision (`request_decision`) tool group. */
  private readonly decisionTools: DecisionTools
  /** Persistent non-blocking Agent inbox store (`post_inbox` and auto turn reports). */
  readonly agentInbox: AgentInboxStore
  readonly reminders: ReminderService
  /** Non-blocking Agent inbox (`post_inbox`) tool group. */
  private readonly inboxTools: InboxTools
  /** macOS file access (`request_file_access`) tool service. */
  private readonly fileAccessTools: FileAccessTools
  /** Managed SSH Servers tool group, pool, and lease manager. */
  private readonly sshTools: SshTools
  private readonly sshSignIns: SshSignIns
  /** 本机静态模型服务商库（不含自建运行时网关）。 */
  readonly providers: ProviderLibraryService
  private readonly providerLibrary: ProviderLibrary
  /** 持久化的各智能体模型服务商绑定与历史迁移标志。 */
  private readonly agentProvidersStore: JsonFile<AgentProvidersFile>
  private agentProvidersData: AgentProvidersFile = { version: 1, legacyMigrated: false, agents: {} }
  /** 协调智能体服务商绑定、加密终端直写、只读发现与 OpenCode 进程级配置注入。 */
  readonly agentProviders: AgentProviderManager
  private readonly providerReferences: ProviderReferences
  private readonly providerModelWatch: ProviderModelWatch
  readonly protocolBridge: ProtocolBridgeSupervisor
  private sshVault: SshVaultSnapshot = {
    enabled: false,
    servers: [],
    credentials: [],
    plainTextSecrets: false,
  }
  private sshSecrets: SshSecretsPush = { byId: {}, plainText: false }
  /** The Add server dialog's checks in flight, by request id, so a closed dialog can stop one. */
  private readonly sshDraftProbes = new Map<string, AbortController>()
  /** What was put off or refused, to publish later. */
  private readonly publishDrafts: PublishDrafts
  /** Managed temp staging directories for GitHub snapshots and `.zip` publish flows. */
  private readonly publishStaging: PublishStaging
  private readonly githubPublish: GithubPublish
  /** The Marketplace tools of Kettu's MCP service. */
  private readonly marketTools: MarketTools
  private readonly pluginConverter: PluginConverter
  /** What each plugin's script keeps for itself, in its own folder. */
  private readonly pluginStorage = new PluginStorage(
    (pluginId) => this.plugins.folderOf(pluginId),
    (level, message) => writeLog(level, 'plugins', message),
  )
  /** The themes the plugins that are on bring, listed where main or the daemon reads them. */
  private readonly pluginThemes: PluginThemeIndex
  /** What plugins' scripts reach over http, through the agents' current proxy. */
  private readonly pluginNet: PluginTransports
  /** What plugins downloaded with `network.download`, until they hand it to Kettu. */
  private readonly pluginFiles = new PluginFiles()
  /** The files of the messages plugins are sending now, which `network.upload` reads. */
  private readonly outboundFiles = new OutboundFiles()
  /** User-confirmed project additions requested by plugins via `projects.add`. */
  private readonly pluginProjectAdds = new PluginProjectAddService({
    platform: () => this.options.platform,
    userDataPath: () => this.options.userDataPath,
    hostName: () => this.localHostName(),
    projects: () => this.projects.list(),
    addProject: (canonicalPath, options) => this.projects.add(canonicalPath, options),
    pluginInfo: (pluginId) => this.plugins.infoOf(pluginId, this.settings.locale),
    interactivePorts: () => this.hub.interactivePorts(),
    isInteractivePort: (portId) => this.hub.isInteractivePort(portId),
    broadcast: (event) => this.hub.broadcast(event),
    log: (level, message) => writeLog(level, 'plugins', message),
  })
  /** Safe image validator/proxy shared by plugin link cards and default web link previews. */
  private readonly cardImages: CardImageProxy
  /** Automatic Open Graph / meta preview service for ordinary public web links. */
  private readonly webPreviews: WebPreviewService
  /** Host-managed WebSockets opened by plugins via `network.ws.*`. */
  private readonly pluginWebSockets: PluginWebSockets
  /** What each plugin did, as its calls report it. */
  private readonly pluginActivity = new PluginActivityStore({
    folder: (pluginId) => this.plugins.folderOf(pluginId),
    clean: (target) => this.redactPluginLog(target),
    log: (level, message) => writeLog(level, 'plugins', message),
  })
  /** Projects, sessions and use as plugins may see them. */
  private readonly pluginData = createPluginData(() => ({
    platform: this.options.platform,
    projects: this.projects,
    sessions: this.sessions,
    usage: this.usage,
    scratch: (folder) => this.scratch.contains(folder),
  }))
  /** Sessions as plugins may start and steer them, and what the user set about each plugin. */
  private readonly pluginControl = createPluginControl(() => ({
    activity: this.pluginActivity,
    agents: this.agents,
    defaultAgent: this.settings.defaultAgent,
    optionsOf: (agentId) => this.toolAgentOptions(agentId),
    plugins: this.plugins,
    projects: this.projects,
    sessions: this.sessions,
    dispatcher: this.dispatcher,
  }))
  /** The parts of Kettu plugins may use, each with what it cleans up when a plugin stops. */
  private readonly pluginDomains = createPluginDomains(() => this.pluginParts())
  /** What plugins ask of the system, which main does and answers. */
  readonly pluginSystem = new PluginSystemBridge((message) => this.options.send(message))
  /** The plugin host, which runs the scripts of the installed plugins that are on. */
  private readonly pluginHost: PluginHostClient = new PluginHostClient({
    want: (run) => this.options.send({ type: 'host:plugin-host', run }),
    functions: createPluginApi({
      locale: () => this.settings.locale,
      colorMode: () => this.colorMode,
      sessions: { ...this.pluginData.sessions, ...this.pluginControl.sessions },
      own: {
        setting: (pluginId, key) => this.plugins.settingValue(pluginId, key),
        secret: (pluginId, key) => this.pluginSecret(pluginId, key),
        storage: this.pluginStorage,
        setStatus: (pluginId, value) => this.plugins.setStatus(pluginId, value),
      },
      channels: {
        answer: (pluginId, request, decision, from) =>
          this.pluginChannels.answer(pluginId, request, decision, from),
      },
      transport: (request) => this.pluginNet.text(request),
      customOrigins: (pluginId) => this.pluginNetworkOrigins(pluginId),
      customTransport: (request) => this.pluginNet.customText(request),
      isSyncBackend: (pluginId) => this.plugins.syncBackendOf(pluginId) !== null,
      answered: (pluginId, status) => this.pluginSyncBackends.noteAnswer(pluginId, status),
      files: this.pluginFiles,
      outboundFiles: this.outboundFiles,
      binaryTransport: (request) => this.pluginNet.binary(request),
      customBinaryTransport: (request) => this.pluginNet.customBinary(request),
      ws: new Proxy({} as PluginWebSockets, {
        get: (_, prop) => {
          const target = this.pluginWebSockets as unknown as Record<PropertyKey, unknown>
          const val = target[prop]
          return typeof val === 'function' ? val.bind(this.pluginWebSockets) : val
        },
      }),
      bots: {
        list: (pluginId, options) => this.bots.channels.handlePluginList(pluginId, options),
        inbound: (pluginId, message) => this.bots.channels.handlePluginInbound(pluginId, message),
        channelStatus: (pluginId, options) =>
          this.bots.channels.handlePluginStatus(pluginId, options),
        credentials: (pluginId, options) =>
          this.bots.channels.handlePluginCredentials(pluginId, options),
      },
      connector: {
        session: async () => {
          const res = await this.botRemoteCall({ kind: 'account_context' })
          const { hostId, accessToken } = parseBotAccountContext(res, os.hostname())
          return {
            signedIn: accessToken !== null,
            connectorUrl: connectorUrl(),
            hostId,
            accessToken,
          }
        },
      },
      remote: {
        call: (pluginId, call) => this.pluginRemoteCall(pluginId, call),
      },
      usage: {
        hostId: () => os.hostname(),
        cachedLimits: (agentId) => this.agents.cachedUsageLimits(agentId),
        agentOrder: () => this.settings.agentOrder,
        buckets: this.pluginData.buckets,
      },
      providers: {
        list: () => this.providerLibrary.list(),
      },
      quota: {
        hasQuotaSource: (pluginId) => this.plugins.quotaSourceOf(pluginId) !== null,
        onInvalidate: (pluginId) => this.externalQuotas.invalidatePlugin(pluginId),
      },
      projects: this.pluginProjectAdds,
      projectRefs: this.pluginData.refs,
      domains: this.pluginDomains.calls,
    }),
    activity: { record: (pluginId, fact) => this.pluginActivity.record(pluginId, fact) },
    onStatus: (statuses, dropped = []) => {
      const active = new Set<string>()
      for (const st of statuses) {
        if (st.state === 'active') {
          active.add(st.id)
          this.pluginDomains.loaded(st.id)
        } else {
          this.pluginWebSockets.closeAll(st.id)
          this.pluginFiles.clear(st.id)
          this.pluginProjectAdds.pluginStopped(st.id)
          this.pluginDomains.stopped(st.id)
        }
      }
      for (const id of dropped) {
        if (active.has(id)) continue
        this.pluginWebSockets.closeAll(id)
        this.pluginFiles.clear(id)
        this.pluginProjectAdds.pluginStopped(id)
        this.pluginDomains.stopped(id)
      }
      // Wait for an in-flight script reload pass to finish before broadcasting so windows never
      // read during the unregister -> register window.
      if (!this.pluginScripts.syncing) {
        this.memory.invalidateOverviewCache()
        this.externalQuotas?.reconcileSources()
        this.hub.broadcast({ type: 'plugins.changed' })
      }
    },
    redact: (_pluginId, text) => this.redactPluginLog(text),
    log: (level, message) => writeLog(level, 'plugins', message),
  })
  private readonly pluginScripts = new InstalledScripts(this.pluginHost, (pluginId, error) =>
    writeLog('warn', 'plugins', `Could not unload ${pluginId}: ${(error as Error).message}`),
  )
  private readonly pluginNative = createPluginNative(
    () => this.pluginParts(),
    this.pluginScripts,
    this.pluginDomains,
  )
  /** Waits for any queued script sync to settle before waking a plugin script. */
  private readonly readyPluginHost = {
    activate: async (pluginId: string, trigger: string): Promise<void> => {
      await this.pluginScripts.whenReady()
      return this.pluginHost.activate(pluginId, trigger)
    },
    call: (pluginId: string, name: string, args: unknown[]) =>
      this.pluginHost.call(pluginId, name, args),
    hookReply: (pluginId: string, name: string, payload: unknown, deadline?: PluginDeadline) =>
      this.pluginHost.hookReply(pluginId, name, payload, deadline),
  }
  /** The tools of the plugins that are on, which Kettu's MCP service lists. */
  private readonly pluginTools = new PluginTools({
    installed: () => this.plugins.tools(),
    agentOf: (sessionId) => this.sessions.sessionAgent(sessionId),
    holdOf: (sessionId) => this.sessions.routineHold(sessionId),
    client: this.readyPluginHost,
    log: (level, message) => writeLog(level, 'plugins', message),
  })
  /** What a plugin's mention sources and links ask of its script, and what it answers. */
  private readonly pluginRefs = new PluginRefs({
    client: this.readyPluginHost,
    source: (pluginId) => this.plugins.refSources().find((s) => s.pluginId === pluginId) ?? null,
    permissions: (pluginId) => this.plugins.permissionsOf(pluginId),
    customOrigins: (pluginId) => this.plugins.customOrigins(pluginId),
    images: { resolve: (raw, auth) => this.cardImages.resolve(raw, auth) },
    locale: () => this.settings.locale,
    log: (level, message) => writeLog(level, 'plugins', message),
  })
  /** The window's color mode, from main; null under the daemon, which has no window. */
  private colorMode: ColorMode | null = null
  private pluginSyncSeq = 0
  private lastPluginTools = ''
  private pluginSecretsLoaded = false
  private pluginLogRedactor: Redactor | null = null
  private readonly pendingPluginSecrets = new Map<string, number>()
  private readonly pluginEvents = new PluginEventSender(this.pluginHost, (level, message) =>
    writeLog(level, 'plugins', message),
  )
  /** Kettu's own events as the plugins that name them hear of them. */
  private readonly pluginHooks = new PluginHooks({
    client: this.pluginHost,
    refs: this.pluginRefs,
    infos: this.pluginData.infos,
    ...this.pluginControl.hooks,
    log: (level, message) => writeLog(level, 'plugins', message),
  })
  /** Tells plugins which of the lists they read changed. */
  private readonly pluginWorkspace = new WorkspaceWatch({
    wanted: () => this.pluginHooks.wants('workspace.changed'),
    tell: (lists) => this.pluginHooks.emit('workspace.changed', null, { lists }),
    fromPlugins: (kind) => this.plugins.resources(kind),
  })
  /** Kettu's notices as the channels of plugins hear of them, and the answers relayed from there. */
  private readonly pluginChannels = new PluginChannels({
    routes: () => this.plugins.channelRoutes(),
    deliver: (pluginId, channel, notice) =>
      this.pluginHooks.tell(pluginId, channelTrigger(channel), PLUGIN_CHANNEL_EVENT, notice),
    relay: (sessionId, requestId, optionId, relay) =>
      this.sessions.relayPermission(sessionId, requestId, optionId, relay),
    title: (pluginId) => this.plugins.titleOf(pluginId),
    plain: (kind) => t(`plugins.channelTitle.${kind}`),
  })
  /** What a plugin's views are asked of its script, and what it answers. */
  private readonly pluginViews = createPluginViews(() => this.pluginParts(), {
    client: this.readyPluginHost,
    images: { resolve: (raw, auth) => this.cardImages.resolve(raw, auth) },
    inFolder: (folder, sessionId, read) => this.filesReadCall(folder, sessionId, read),
  })
  /** What plugins put into the interface, and the clicks they answer. */
  private readonly pluginInterface = new PluginInterface(() => this.pluginParts(), this.pluginViews)
  /** 第三方插件提供的可插拔 E2EE 云同步存储后端调度器。 */
  private readonly pluginSyncBackends = new PluginSyncBackendDispatcher({
    client: this.readyPluginHost,
    syncBackendOf: (pluginId) => this.plugins.syncBackendOf(pluginId),
    log: (level, message) => writeLog(level, 'plugins', message),
  })
  /** Dispatcher for pluggable `memoryBackend` plugins. */
  private readonly pluginMemoryBackends = new PluginMemoryBackendDispatcher({
    client: this.readyPluginHost,
    memoryBackendOf: (pluginId) => this.plugins.memoryBackendOf(pluginId),
    log: (level, message) => writeLog(level, 'plugins', message),
  })
  /** Dispatcher for pluggable `quotaSource` plugins. */
  private readonly pluginQuotaSources = new PluginQuotaSourceDispatcher({
    client: this.readyPluginHost,
    quotaSourceOf: (pluginId) => this.plugins.quotaSourceOf(pluginId, this.settings.locale),
    log: (level, message) => writeLog(level, 'plugins', message),
    redact: (text) => this.redactPluginLog(text),
  })
  /** Unified registry for external quota sources (Tier 2 `quotaSource` plugins + HTTP `quotaSpec`). */
  private readonly externalQuotas: ExternalQuotaRegistry
  private lastProcesses = '[]'
  private sentFolders: string | null = null
  private activityTimer: NodeJS.Timeout | null = null
  private readonly activityReport = new LiveActivityReport()
  private liveActivityEnabled: boolean
  private stopping: Promise<void> | null = null
  private readonly stopStorageWatch: () => void
  private readonly catalog: readonly AgentDefinition[]

  private constructor(
    private readonly options: HostOptions,
    folderMoves: readonly ProjectFolderMove[] = [],
    lastFolderChange: ProjectFolderChangeResult | null = null,
  ) {
    const { platform } = options
    this.folderChange = new HostFolderChange(
      {
        options,
        projects: () => this.projects,
        sessions: () => this.sessions,
        routines: () => this.routines,
        tasks: () => this.tasks,
        bots: () => this.bots,
        agents: () => this.agents,
        terminalCall: (call) => this.terminalCall(call),
        changed: (change) => this.broadcast({ type: 'projects.folderChangeChanged', change }),
        shutdown: () => this.shutdown(),
      },
      lastFolderChange,
    )
    this.settings = options.settings
    this.liveActivityEnabled = options.liveActivityEnabled ?? true
    setLocale(options.settings.locale)
    this.diagnostics = new Diagnostics({ mirrorTraffic: options.mirrorTraffic ?? false })
    this.mainPaused = mainPausedCheck(options.processControlPath, process.ppid, (level, message) =>
      this.diagnostics.log(level, message),
    )
    const log = this.diagnostics.log.bind(this.diagnostics)
    this.env = new EnvironmentService({
      platform,
      nodeRuntime: options.nodeRuntime,
      baseEnv: options.baseEnv,
      terminalShellPath: options.settings.terminalShellPath ?? null,
      onGitBashWarning: (warning) => log('warn', warning),
      // On a fresh Windows install, read registry PATH once so newly installed CLIs are visible.
      ...(!options.settings.initialSetupDone ? { readRegistryOnStart: true } : {}),
      ...(options.resolveEnv ? { resolve: options.resolveEnv } : {}),
      ...(options.probeNode ? { probe: options.probeNode } : {}),
    })
    const catalog = buildCatalog(options.fakeAgentPath)
    this.catalog = catalog
    this.env.setProxy(options.settings.proxy)
    this.env.setOwnRelayUrls(
      options.settings.ownRelayUrls ??
        (options.settings.ownRelayUrl ? [options.settings.ownRelayUrl] : []),
    )
    this.env.setAgentProxies(options.settings.agentProxies ?? {})
    this.env.setConfigFolders(configFolders(catalog, options.settings))
    // 只查文件，在 shell 环境就绪后探测一次：没有设备工具的主机不必向 agent 列出 device_* 工具。
    void this.env
      .ready()
      .then(() => hasDeviceTools(this.env.agentEnv(), platform))
      .then(
        (found) => {
          this.devicesFound = found
        },
        (error: unknown) =>
          log('warn', `Cannot look for device tools: ${(error as Error).message}`),
      )
    const ready = (): Promise<void> => this.env.ready()
    this.execRunner = createExec(() => this.env.agentEnv() as NodeJS.ProcessEnv, { ready })
    const resolveSystemProxy: SystemProxyResolver | undefined =
      options.resolveSystemProxy || options.canResolveSystemProxy
        ? (url) => this.resolveSystemProxy(url)
        : undefined
    const network = new HostNetwork({
      env: this.env,
      platform,
      ...(resolveSystemProxy ? { resolveSystemProxy } : {}),
      ...systemProxySources(
        options,
        () => this.providerLibrary.list(),
        () => this.settings.marketplace.mcp,
      ),
    })
    this.releaseNetwork = installNetwork(network)
    this.proxyHealth = new ProxyHealthMonitor({
      settings: () => this.settings,
      env: (agentId) => network.route(agentId).env(),
      platform,
      ...(resolveSystemProxy ? { resolveSystemProxy } : {}),
      agentIds: () => this.agents?.ids() ?? [],
      onChange: (status) => this.hub.broadcast({ type: 'proxy.healthChanged', status }),
      onRecovered: (info) => this.agents?.onProxyRecovered(info),
      log: (level, message) => writeLog(level, 'proxy', message),
    })
    const net = network.fetch
    const viaProxy = network.route()
    const publicNet = createPublicFetch(viaProxy)
    this.net = net
    this.publicNet = publicNet
    this.pluginNet = createPluginTransports(viaProxy)
    this.cardImages = new CardImageProxy({
      transport: createBinaryHttpsTransport(viaProxy),
      customTransport: this.pluginNet.customBinary,
      publicTransport: this.pluginNet.binary,
    })
    this.webPreviews = new WebPreviewService({
      transport: this.pluginNet.binary,
      images: this.cardImages,
      log: (level, message) => writeLog(level, 'host', message),
    })
    this.pluginWebSockets = new PluginWebSockets({
      deliver: (pluginId, event, payload) => this.pluginEvents.to(pluginId, event, payload),
      customOrigins: (pluginId) => this.pluginNetworkOrigins(pluginId),
      ...viaProxy,
      log: (level, message) => writeLog(level, 'plugins', message),
    })
    this.media = new MediaService({
      platform,
      homeDir: options.homeDir ?? os.homedir(),
      names: (sessionId, text) => this.sessions.names(sessionId, text),
      grant: (grant) => options.send({ type: 'host:media-grant', grant }),
    })
    this.htmlPreviews = new HtmlPreviews({
      platform,
      folderOf: (sessionId) => this.sessions.openWorkFolder(sessionId),
      log: (level, message) => writeLog(level, 'host', message),
    })
    this.files = new FilesService({
      exec: this.execRunner.exec,
      platform,
      media: (real, info) => this.media.grantFile(real, info, null, true),
      describeMedia: (real, info) => this.media.describe(real, info, true),
      trash: (paths) => this.trash(paths),
    })
    this.hostFs = new HostFsService({
      platform,
      homeDir: () => options.homeDir ?? os.homedir(),
      media: (real, info) => this.media.grantFile(real, info, null, true),
      describeMedia: (real, info) => this.media.describe(real, info, true),
      trash: (paths) => this.trash(paths),
    })
    this.fileWatches = new FilesWatches({
      platform,
      changed: (portId, projectPath) =>
        this.hub.send([portId], { type: 'files.changed', projectPath }),
      log: (level, message) => writeLog(level, 'host', message),
    })
    this.agentFiles = new AgentFiles({
      platform,
      homeDir: options.homeDir ?? os.homedir(),
      session: (sessionId) => this.sessions.agentSession(sessionId),
      read: (real, shown) => this.files.readAllowed(real, shown),
    })
    this.sessionFiles = new SessionFiles({
      platform,
      folder: (sessionId) => this.sessions.workFolder(sessionId),
      read: (folder, relative) =>
        this.filesCall(folder, (root) => this.files.read(root, relative, true)),
    })
    this.deviceAccess = new DeviceAccessStore(options.userDataPath, log)
    this.artifactPositions = new ArtifactPositionStore(options.userDataPath, log)
    this.fileEncodings = new FileEncodingStore(options.userDataPath, log)
    this.publishDrafts = new PublishDrafts(options.userDataPath, log)
    this.publishStaging = new PublishStaging()
    this.githubPublish = new GithubPublish({
      staging: this.publishStaging,
      appVersion: options.appVersion,
      check: (folder, github) => this.marketTools.checkFolder(folder, null, github),
      access: (repository) => this.marketTools.githubAccess(repository),
    })
    this.pluginConverter = new PluginConverter({
      call: (call) => this.marketCall(call),
      appVersion: options.appVersion,
      folder: path.join(options.userDataPath, 'plugin-conversions'),
      platform: options.platform,
      staging: this.publishStaging,
    })
    const marketIcons = new MarketIcons({
      dir: path.join(options.userDataPath, 'marketplace-icons'),
      log,
      call: (call) => this.marketCall(call),
    })
    this.marketIcons = marketIcons
    this.marketTools = new MarketTools({
      account: () => this.marketAccount,
      call: (call) => this.marketCall(call),
      ask: (sessionId, ask) => this.sessions.marketAsked(sessionId, ask, MARKET_WAIT_MS),
      // An external MCP client never counts as Full access or Auto.
      gate: (sessionId, action) =>
        isExternalStarter(sessionId) ? 'default' : this.sessions.gate(sessionId, action),
      record: (sessionId, ask) => this.sessions.marketRecorded(sessionId, ask),
      settle: (sessionId, entryId, outcome) =>
        this.sessions.marketSettled(sessionId, entryId, outcome),
      tell: (sessionId, text) => {
        this.sessions.sendCardAnswer(sessionId, text).catch((error: unknown) => {
          log('warn', `Could not tell a session about its card: ${(error as Error).message}`)
        })
      },
      drafts: this.publishDrafts,
      changed: () => this.hub.broadcast({ type: 'market.publishedChanged' }),
      agentOf: (sessionId) => this.sessions.sessionAgent(sessionId),
      sessionTitle: (sessionId) => this.sessions.title(sessionId),
      taskWorkflow: async (taskId) => {
        const draft = this.tasks.writtenDraft(taskId)
        if (!draft) return null
        const text = await this.workflowSuggestions.draftText(draft)
        return { title: this.tasks.get(taskId).title, text }
      },
      taskWorkflowFolder: (taskId) => {
        try {
          return this.tasks.writtenDraft(taskId) ? this.taskPublishFolder(taskId) : null
        } catch (error) {
          if (error instanceof HostError && error.code === 'not_found') return null
          throw error
        }
      },
      converter: this.pluginConverter,
      appVersion: options.appVersion,
      home: options.homeDir ?? os.homedir(),
      icon: (icon) => marketIcons.waited(icon),
    })
    this.settingsTools = new SettingsTools({
      platform,
      read: () => this.settingsCall({ kind: 'read' }),
      apply: (patch) => this.settingsCall({ kind: 'change', patch }),
      pluginCeiling: (id, agentId) => this.sessions.steering.ceiling(id, agentId, null),
      setPluginSetting: async (pluginId, key, value) => {
        await this.plugins.setSettingScalar(pluginId, key, value)
      },
      setMemorySetting: async (id, value) => {
        const patch = memoryRowPatch(id, value)
        if (patch) await this.memory.setProviders({ patch })
        this.hub.broadcast({ type: 'plugins.changed' })
      },
      local: () => this.settingsLocal(),
      directAccess: (sessionId) => this.sessions.directConfigAccess(sessionId),
      gate: (sessionId, action) => this.sessions.gate(sessionId, action),
      isBotWork: (sessionId) => this.sessions.isBotWork(sessionId),
      ask: (sessionId, ask) => this.sessions.settingsAsked(sessionId, ask, SETTINGS_WAIT_MS),
      recorded: (sessionId, items) => this.sessions.settingsRecorded(sessionId, items),
      settle: (sessionId, entryId, outcome) =>
        this.sessions.settingsSettled(sessionId, entryId, outcome),
      open: (sessionId, target) => this.openSettings(sessionId, target),
      words: tSettings,
      english: tSettingsEnglish,
    })
    this.genuiTools = new GenUiTools({
      create: (sessionId, request) => this.sessions.genuiCreated(sessionId, request, GENUI_WAIT_MS),
      update: (sessionId, entryId, request) =>
        this.sessions.genuiUpdated(sessionId, entryId, request, GENUI_WAIT_MS),
    })
    this.fileAccessTools = new FileAccessTools({
      platform: options.platform,
      isDesktopApp: options.isDesktopApp === true || options.hasMainBrowser === true,
      homeDir: options.homeDir ?? os.homedir(),
      probeFullDiskAccess: () => this.probeFileAccess(),
      asked: (sessionId, requestId, info) =>
        this.sessions.fileAccessAsked(sessionId, requestId, info),
      settled: (requestId, info) => this.sessions.fileAccessSettled(requestId, info),
      ownerSession: (sessionId) => this.sessions.browserSession(sessionId),
    })
    this.decisionTools = new DecisionTools({
      platform: options.platform,
      resolveArtifactFrame: (_sessionId, projectPath, artifactId, frame) =>
        this.resolveDecisionArtifactFrame(projectPath, artifactId, frame),
      renderPreviewPng: (target) => this.renderDecisionPreviewPng(target),
      create: (sessionId, request) =>
        this.sessions.decisionCreated(sessionId, request, DECISION_WAIT_MS),
      update: (sessionId, entryId, request) =>
        this.sessions.decisionUpdated(sessionId, entryId, request, DECISION_WAIT_MS),
      withdraw: (sessionId, entryId) => this.sessions.decisionWithdrawn(sessionId, entryId),
      existingTitleAndContext: (sessionId, entryId) =>
        this.sessions.decisionTitleAndContext(sessionId, entryId),
    })
    this.agentInbox = new AgentInboxStore({
      file: agentInboxFile(options.userDataPath, log),
      onChanged: (event) => this.hub.broadcast(event),
    })
    this.reminders = new ReminderService({
      file: remindersFile(options.userDataPath, log),
      sessions: {
        has: (id) => this.sessions.has(id),
        isUnreadable: (id) => this.sessions.isUnreadable(id),
        isSessionArchived: (id) => this.sessions.isSessionArchived(id),
        markUnread: (id, unread) => this.sessions.markUnread(id, unread),
        lastReply: (id) => this.sessions.lastReply(id),
        summary: (id) => this.sessions.summary(id),
      },
      changed: (event) => this.hub.broadcast(event),
      front: (sessionId) => this.front(sessionId),
      attend: (message) => this.attend(message),
      seen: (sessionId) => options.send({ type: 'host:seen', sessionId }),
      locale: () => this.settings.locale,
    })
    this.inboxTools = new InboxTools({
      platform: options.platform,
      resolveArtifactFrame: (_sessionId, projectPath, artifactId, frame) =>
        this.resolveDecisionArtifactFrame(projectPath, artifactId, frame),
      resolveArtifactInfo: (projectPath, artifactId) =>
        this.resolveInboxArtifactInfo(projectPath, artifactId),
      renderPreviewPng: (target) => this.renderDecisionPreviewPng(target),
      post: (sessionId, request) => this.postInboxFromTool(sessionId, request),
    })
    this.sshTools = new SshTools({
      hostName: () => this.localHostName() || 'This computer',
      vault: () => this.sshVault,
      secrets: () => this.sshSecrets,
      sessionMode: (sessionId) => this.sessions.sshSessionMode(sessionId),
      askAccess: (sessionId, draft) => this.sessions.sshAccessAsked(sessionId, draft),
      settleAccess: (sessionId, entryId, outcome, device) =>
        this.sessions.sshAccessSettled(sessionId, entryId, outcome, device),
      markLeaseRevokedOnEntry: (sessionId, leaseId, closed) =>
        this.sessions.sshLeaseRevoked(sessionId, leaseId, closed),
      askExec: (sessionId, draft) => this.sessions.sshExecAsked(sessionId, draft),
      recordExecDirect: (sessionId, draft) => this.sessions.sshExecDirect(sessionId, draft),
      updateExec: (sessionId, entryId, changes) =>
        this.sessions.sshExecUpdated(sessionId, entryId, changes),
      askRollout: (sessionId, entryId) => this.sessions.sshRolloutAsked(sessionId, entryId),
      recordAlert: (sessionId, draft) => this.sessions.sshAlertRecorded(sessionId, draft),
      audit: (record) => this.options.send({ type: 'host:ssh-audit', record }),
      onLeasesChanged: (leases) => this.hub.broadcast({ type: 'ssh.leases', leases }),
      onForwardsChanged: (forwards) => this.hub.broadcast({ type: 'ssh.forwards', forwards }),
      ...botSshDeps(() => ({ bots: this.bots, sessions: this.sessions })),
      tell: (sessionId, text) =>
        this.sessions.sendCardAnswer(sessionId, text).catch((error: unknown) => {
          log('warn', `Could not tell a session about its SSH card: ${(error as Error).message}`)
        }),
      outcomeSettled: (sessionId) => this.sessions.sshOutcomeSettled(sessionId),
      signIn: (sessionId) => this.sshSignIns.forSession(sessionId),
      systemTransport: { dataPath: options.userDataPath },
    })
    this.sshSignIns = new SshSignIns({
      send: (portIds, event) => this.hub.send(portIds, event),
      attended: (sessionId) => this.sessions.turnOrigin(sessionId) === 'owner',
      ports: (sessionId) => {
        // Windows of this computer, and the desktop app of paired ones; a phone shows no dialog.
        const able = this.hub.interactivePorts().filter((id) => {
          const device = this.hub.deviceOf(id)
          return this.hub.isUserPort(id) && (device === null || device.browser === true)
        })
        const showing = new Set(this.sessions.showing(sessionId))
        return {
          first: able.filter((id) => showing.has(id)),
          others: able.filter((id) => !showing.has(id)),
        }
      },
    })
    this.routineTools = new RoutineTools({
      list: () => this.routines.list(),
      create: (draft, by) => this.routines.create(draft, by),
      update: (routineId, changes, by) => this.routines.update(routineId, changes, by),
      delete: (routineId) => this.routines.delete(routineId),
      runNow: async (routineId, by, sessionId) => {
        const run = await this.routines.runNow(routineId, by)
        this.sessions.followedBrowser.workStarted(run.id, { sessionId })
        return run
      },
      holdOf: (sessionId) => this.sessions.routineHold(sessionId),
      agents: () => this.agents.statuses(),
      agentOptions: (agentId) => this.toolAgentOptions(agentId),
      hasRawOptions: (agentId) => this.agentOptions.withConfig(agentId) !== null,
      optionsStale: (agentId) =>
        this.agentProviders?.isOfficialDisabled(agentId)
          ? Promise.resolve(false)
          : this.agents.hasStaleConfigOptions(agentId),
      readOptions: (agentId) =>
        this.agentProviders?.isOfficialDisabled(agentId)
          ? Promise.resolve()
          : this.agents.readFirstOptions(agentId),
      sessionAgent: (sessionId) => this.callerAgent(sessionId),
      sessionProject: (sessionId) => {
        const projectPath = this.sessions.sessionProject(sessionId)
        return projectPath === null ? null : (this.projects.find(projectPath)?.path ?? null)
      },
      sessionBot: (sessionId) => {
        const botId = this.bots.botIdOfChat(sessionId) ?? this.bots.botIdOfMainSession(sessionId)
        if (!botId) return null
        return this.sessions.isExternalBotSession(sessionId) ? null : botId
      },
      listBots: async () =>
        (await this.bots.list()).bots.map((bot) => ({
          id: bot.id,
          handle: bot.handle,
          name: bot.name,
          agentId: bot.agentId,
          model: bot.model,
          effort: bot.effort,
        })),
      botRoutineGrantLevel: (botId, projectPath) => this.bots.routineGrantLevel(botId, projectPath),
      canSeeBot: (sessionId, botId) => this.bots.canSeeBot(sessionId, botId),
      project: async (value) => {
        const found = this.projects.find(value)
        if (found) return found.path
        const canonical = await this.projects.resolveDirectory(value).catch(() => null)
        return canonical === null ? null : (this.projects.find(canonical)?.path ?? null)
      },
      folder: (value) => this.projects.resolveDirectory(value).catch(() => null),
      ask: (sessionId, ask) => this.sessions.routineAsked(sessionId, ask, ROUTINE_WAIT_MS),
      settle: (sessionId, entryId, outcome) =>
        this.sessions.routineSettled(sessionId, entryId, outcome),
      directApply: (sessionId) => this.sessions.directConfigAccess(sessionId),
      gate: (sessionId, action) => this.sessions.gate(sessionId, action),
      recordApplied: (sessionId, ask, outcome) =>
        this.sessions.routineApplied(sessionId, ask, outcome),
    })
    const botLibrary = new BotLibrary({
      library: () => this.settings.marketplace,
      change: (marketplace) => this.settingsCall({ kind: 'change', patch: { marketplace } }),
    })
    this.botAdds = new BotAdds({
      record: (sessionId) => this.sessions.toolRecord(sessionId),
      botAbove: (record) => this.sessions.botAbove(record),
      fromOutside: (sessionId) => this.sessions.turnOrigin(sessionId) === 'outside',
      bot: (botId) => this.bots.toolFields(botId),
      change: (botId, toolsEdit) => this.bots.update(botId, { toolsEdit }),
      uninstall: (item) => botLibrary.released([item], this.bots.ownTools.all(), true),
    })
    this.mcpTools = new McpTools({
      bots: this.botAdds,
      servers: () => this.settings.marketplace.mcp,
      insight: (serverId) => this.mcpInsight(serverId)[0] ?? null,
      lastCheck: (serverId) => this.mcpCheckStates.get(serverId) ?? null,
      check: (server, project) =>
        this.checkMcpServer(server, this.marketKeys.get(server.id) ?? new Map(), project),
      failedCalls: (serverId, limit) => this.mcpCalls.list({ serverId, failed: true, limit }),
      logs: (serverId) => this.mcpLogs().filter((log) => log.serverId === serverId),
      mask: (serverId) => this.mcpMask(serverId),
      keysSet: (serverId) =>
        keyState(this.settings.marketplace.mcp, this.marketKeys)[serverId] ?? [],
      waitsFor: (server) => missingSecrets(server, this.marketKeys.get(server.id)),
      agents: () => this.agents.statuses(),
      project: async (value) => {
        const found = this.projects.find(value)
        if (found) return found.path
        const canonical = await this.projects.resolveDirectory(value).catch(() => null)
        return canonical === null ? null : (this.projects.find(canonical)?.path ?? null)
      },
      sessionFolder: (sessionId) =>
        this.sessions.sessionFolder(sessionId) ?? this.sessions.sessionProject(sessionId),
      detectSignIn: (url) => this.marketConnections.detect(url, {}),
      catalogServer: async (id) => {
        const catalog = await this.marketCatalog.catalog(false, true)
        const listed = catalog.sections.flatMap((section) => section.items)
        const found = listed.find((item) => item.id === id)
        if (found) return found
        const search = await this.marketCatalog.search(id.split('/').pop() ?? id)
        return search.items.find((item) => item.id === id) ?? null
      },
      put: async (servers) => {
        await this.settingsCall({
          kind: 'change',
          patch: { marketplace: { mcpEdit: { put: servers } } },
        })
      },
      directSwitch: (sessionId) => this.sessions.directConfigAccess(sessionId),
      gate: (sessionId, action) => this.sessions.gate(sessionId, action),
      recorded: (sessionId, ask, restore) => this.sessions.mcpRecorded(sessionId, ask, restore),
      ask: (sessionId, ask) => this.sessions.mcpAsked(sessionId, ask, MCP_WAIT_MS),
      settle: (sessionId, entryId, outcome, restore) =>
        this.sessions.mcpSettled(sessionId, entryId, outcome, restore),
    })
    this.extensionTools = new ExtensionTools({
      bots: this.botAdds,
      wroteIn: (sessionId, folder) => {
        const own = this.sessions.sessionFolder(sessionId)
        return own !== null && isInside(folder, own, this.options.platform ?? process.platform)
      },
      searchCommunity: (query) => this.marketCommunity.directory(query),
      getListing: (id) => this.marketCommunity.listing(id),
      skillCatalog: async () => {
        const res = await this.marketSkills.skills(false, true)
        return { catalog: res.catalog, error: res.error }
      },
      searchMcpCatalog: async (query) => {
        if (query) {
          const res = await this.marketCatalog.search(query)
          return { items: res.items, error: res.error }
        }
        const catalog = await this.marketCatalog.catalog(false, true)
        const seen = new Set<string>()
        const items = catalog.sections.flatMap((section) =>
          section.items.filter((item) => {
            if (seen.has(item.id)) return false
            seen.add(item.id)
            return true
          }),
        )
        return { items, error: catalog.error }
      },
      mcpServers: () => this.settings.marketplace.mcp,
      listPlugins: () => this.plugins.list(),
      inspectPlugin: (source) => this.plugins.inspect(source),
      pluginChanges: (token) => this.plugins.changes(token),
      installPlugin: async (token) => {
        const plugin = await this.plugins.install(token)
        await this.pluginScripts.whenReady()
        // A script stopped for crashing runs again once its folder is loaded again.
        if (plugin.contents.script) await this.pluginHost.enable(plugin.id)
        return this.plugins.view(plugin.id)
      },
      startPlugin: async (id) => {
        const script = this.plugins.scripts().find((item) => item.id === id)
        if (!script) return 'no-script'
        const trigger = script.activation[0]
        if (trigger === undefined) return 'no-trigger'
        await this.pluginHost.activate(id, trigger)
        return 'started'
      },
      pluginLogs: (id) => this.pluginHost.logs(id),
      pluginView: (id, view, params) => this.pluginViews.data(id, view, params),
      pluginAction: (id, action) => this.pluginViews.run(id, action),
      discardPlugin: (token) => this.plugins.discard(token),
      uninstallPlugin: (id) => this.plugins.uninstall(id),
      setPluginEnabled: (id, enabled) => this.pluginNative.setEnabled(id, enabled),
      setPluginToolAgents: (id, agents) => this.plugins.setToolAgents(id, agents),
      listSkills: () => this.settings.marketplace.skills,
      builtinSkills: () => this.marketSkills.builtinSkills().skills,
      disabledBuiltinSkills: () => this.settings.marketplace.disabledBuiltinSkills ?? [],
      previewLocalSkill: (folder) => this.marketSkills.previewLocalSkill(folder),
      releaseLocalSkill: (folder) => this.marketSkills.releaseLocal(folder),
      addSkill: (source) => this.marketSkills.add(source),
      putSkills: async (skills) => {
        await this.settingsCall({
          kind: 'change',
          patch: { marketplace: { skillsEdit: { put: skills } } },
        })
        await this.marketSkills.sync()
      },
      removeSkills: async (ids) => {
        await this.settingsCall({
          kind: 'change',
          patch: { marketplace: { skillsEdit: { remove: ids } } },
        })
        await this.marketSkills.sync()
      },
      setDisabledBuiltinSkills: async (names) => {
        await this.settingsCall({
          kind: 'change',
          patch: { marketplace: { disabledBuiltinSkills: names } },
        })
      },
      listThemes: async () => {
        const res = await this.themeCall({ kind: 'list' })
        if (res.kind !== 'list') throw new Error('Unexpected theme list response.')
        return { chosen: res.chosen, themes: res.themes }
      },
      installMarketplaceTheme: async (listingId, use) => {
        const res = await this.themeCall({ kind: 'installMarketplace', listingId, use })
        if (res.kind !== 'installMarketplace') {
          throw new Error('Unexpected theme install response.')
        }
        return { result: res.result, chosen: res.chosen }
      },
      removeTheme: async (id) => {
        const res = await this.themeCall({ kind: 'remove', id })
        if (res.kind !== 'remove') throw new Error('Unexpected theme remove response.')
        return res.removed
      },
      setActiveTheme: async (id) => {
        await this.settingsCall({
          kind: 'change',
          patch: { appearance: { colorTheme: id } },
        })
      },
      agents: () => this.agents.statuses(),
      directAccess: (sessionId) => this.sessions.directConfigAccess(sessionId),
      gate: (sessionId, action) => this.sessions.gate(sessionId, action),
      fullAccess: (sessionId) => this.sessions.isSessionFullAccess(sessionId),
      isBotWork: (sessionId) => this.sessions.isBotWork(sessionId),
      approvePluginWorkflows: (call, workflowIds, version) =>
        approveForAgent(
          {
            library: this.workflowLibrary,
            record: (sessionId, approved) => this.sessions.workflowApproved(sessionId, approved),
          },
          call,
          (entry) => workflowIds.includes(entry.id),
          { version },
        ),
      recorded: (sessionId, ask, outcome, restore) =>
        this.sessions.extensionRecorded(sessionId, ask, outcome, restore),
      ask: (sessionId, ask) => this.sessions.extensionAsked(sessionId, ask, EXTENSION_WAIT_MS),
      settle: (sessionId, entryId, outcome, restore, install) =>
        this.sessions.extensionSettled(sessionId, entryId, outcome, restore, install),
    })
    this.botTools = new BotTools({
      library: () => this.settings.marketplace,
      fromOutside: (sessionId) => this.sessions.turnOrigin(sessionId) === 'outside',
      list: () => this.bots.list(),
      get: (botId) => this.bots.get(botId),
      findByHandle: async (handle) => {
        const found = this.bots.findByHandle(handle)
        return found ? this.bots.get(found.id) : null
      },
      create: (draft) => this.bots.create(draft),
      update: (botId, changes) => this.bots.update(botId, changes),
      checkCreate: (draft) => this.bots.checkCreate(draft),
      checkUpdate: (botId, changes) => this.bots.checkUpdate(botId, changes),
      resolveAgentSwitch: (current, changes) => this.bots.resolveAgentSwitch(current, changes),
      delete: (botId) => this.bots.delete(botId),
      inspectTargetAccess: (params) => this.bots.inspectTargetAccess(params),
      inspectRegisterProject: (params) => this.bots.inspectRegisterProject(params),
      inspectUnregisterProjects: (params) => this.bots.inspectUnregisterProjects(params),
      applyUnregisterProjects: (params) => this.bots.applyUnregisterProjects(params),
      applyTargetAccessGrant: (params) => this.bots.applyTargetAccessGrant(params),
      accessWaitMs: (sessionId) =>
        this.bots.accessWaitMs(this.sessions.botRefOf(sessionId), sessionId),
      workOf: (botId, requestId) => this.bots.workOf(botId, requestId),
      readWorkReply: (botId, requestId) => this.bots.readRequestReply(botId, requestId),
      answerWorkRequest: (params) => this.bots.answerWorkRequestFromBot(params),
      escalateWorkRequest: (params) => this.bots.escalateWorkRequestFromBot(params),
      reportDelivery: (sessionId, report) =>
        this.sessions.isRemoteBotWork(sessionId)
          ? this.sessions.reportRemoteBotDelivery(sessionId, report)
          : this.bots.reportDelivery(sessionId, report),
      handoff: (params) => this.bots.handoff(params),
      handoffAsk: (params) => this.bots.handoffAsk(params),
      canSeeBot: (sessionId, botId) => this.bots.canSeeBot(sessionId, botId),
      countSessions: (botId) => this.bots.countSessions(botId),
      allowAgentHandoff: () => this.settings.bots?.allowAgentHandoff !== false,
      canCreateBot: (sessionId) =>
        (pluginOfCaller(sessionId) !== null && this.sessions.turnOrigin(sessionId) !== 'outside') ||
        (this.sessions.isUserMessageTurn(sessionId) && !this.bots.isHandoffMainTurn(sessionId)),
      mustConfirmCreateBot: (sessionId) => this.sessions.isSubOrDerivedSession(sessionId),
      canOpenBotChat: (sessionId) =>
        this.sessions.isUserBotMainTurn(sessionId) && this.bots.canOpenSiblingChat(sessionId),
      openBotChat: (params) => this.bots.openSiblingChat(params),
      canSendBotChannelMessage: (sessionId) =>
        this.sessions.isUserMessageTurn(sessionId) &&
        !this.sessions.isSubOrDerivedSession(sessionId) &&
        this.bots.canSendProactiveChannelMessage(sessionId),
      listBotChannelTargets: (botId) => this.bots.listPairedChannelTargets(botId),
      sendBotChannelMessage: (params) => this.bots.sendProactiveChannelMessage(params),
      answersChannel: (sessionId) => this.bots.answersChannel(sessionId),
      attachReplyFiles: (sessionId, paths) => this.bots.attachReplyFiles(sessionId, paths),
      createProposer: (sessionId, grants) =>
        this.bots.enrichCreateProposal({
          sessionId,
          grants,
          sessionTitle: this.sessions.sessionTitle(sessionId),
          requestSnippet: this.sessions.currentTurnPromptSnippet(sessionId),
          sshServerName: (serverId) => this.sshVault.servers.find((s) => s.id === serverId)?.alias,
        }),
      botIdOfSession: (sessionId) =>
        this.bots.botIdOfMainSession(sessionId) ?? this.sessions.botIdOfSession(sessionId),
      sessionAgent: (sessionId) => this.sessions.sessionAgent(sessionId),
      agents: () => this.agents.statuses(),
      ask: (sessionId, ask, waitMs) => this.sessions.botAsked(sessionId, ask, waitMs),
      settle: (sessionId, entryId, outcome) =>
        this.sessions.botSettled(sessionId, entryId, outcome),
      gate: (sessionId, action) => this.sessions.gate(sessionId, action),
      canAutoApplyBotChange: (sessionId) => this.sessions.directConfigAccess(sessionId),
      canAutoApplySelfUpdate: (sessionId) =>
        this.settings.strictPermissions !== true &&
        this.sessions.isOwnerDirectBotMain(sessionId) &&
        this.sessions.starterRank(sessionId) === 4,
      recordApplied: (sessionId, ask, outcome) => {
        this.sessions.botChangeApplied(sessionId, ask, outcome)
      },
      canAutoApproveTargetAccess: (sessionId) =>
        this.sessions.isOwnerDirectBotMain(sessionId) &&
        this.sessions.directConfigAccess(sessionId) &&
        !this.bots.isHandoffMainTurn(sessionId),
      recordTargetAccessApplied: (sessionId, ask, outcome) => {
        this.sessions.botTargetAccessApplied(sessionId, ask, outcome)
      },
      askTargetAccess: (sessionId, ask, waitMs) => {
        const asked = this.sessions.botTargetAccessAsked(sessionId, ask, waitMs)
        if (asked) {
          const changed = () => void this.bots.viewChanged(ask.botId).catch(() => {})
          changed()
          void asked.answer.finally(changed)
        }
        return asked
      },
      settleTargetAccess: (sessionId, entryId, outcome) =>
        this.sessions.botTargetAccessSettled(sessionId, entryId, outcome),
      tell: (sessionId, text) => {
        this.sessions.sendCardAnswer(sessionId, text).catch((error: unknown) => {
          log(
            'warn',
            `Could not tell session ${sessionId} about its Bot grant card: ${(error as Error).message}`,
          )
        })
      },
    })
    this.projects = new Projects({
      file: projectsFile(options.userDataPath, log),
      platform,
      exec: this.execRunner.exec,
      moves: folderMoves,
      checkFolder: (canonical) => {
        if (this.scratch.conflictsWithActiveDirectRoot(canonical)) {
          throw invalidParams(t('project.conflictsWithDirectScratch', { path: canonical }))
        }
      },
    })
    this.scratch = new ScratchFolders(
      path.join(options.userDataPath, 'scratch'),
      platform,
      undefined,
      {
        customRoot: options.settings.scratchRoot ?? null,
        sessionSubdirs: options.settings.scratchSessionSubdirs ?? true,
        registeredProjectPaths: () => this.projects.paths(),
      },
    )
    this.remembered = agentsFile(options.userDataPath, log)
    this.updates = agentUpdatesFile(options.userDataPath, log)
    this.registryListing = registryListingFile(options.userDataPath, log)
    this.harnessManifest = harnessManifestFile(options.userDataPath, log)
    this.providerLibrary = new ProviderLibrary({
      userDataPath: options.userDataPath,
      saveSecretKey: (providerId, apiKey, addresses) =>
        this.askProviderKey(providerId, apiKey, addresses),
      fetch: net,
      userAgent: options.userAgent,
      canUseDownloadService: () => this.settings.downloadService,
      log: (level, message) => writeLog(level, 'providers', message),
    })
    this.providers = this.providerLibrary
    this.agentProvidersStore = agentProvidersFile(options.userDataPath, log)
    this.providerLibrary.onChange(() => {
      this.agents?.refreshProviderStates()
      this.externalQuotas?.reconcileSources()
      this.hub.broadcast({ type: 'providers.changed' })
    })
    this.providerLibrary.onModelsChecked(() => this.hub.broadcast({ type: 'providers.changed' }))
    this.providerModelWatch = new ProviderModelWatch(this.providerLibrary)
    this.star = new GitHubStar({
      file: gitHubStarFile(options.userDataPath, log),
      git: () => this.git,
      changed: (state) => this.broadcast({ type: 'star.changed', state }),
      log,
    })
    this.agentOptions = new AgentOptionsStore({
      file: agentOptionsFile(options.userDataPath, log),
      changed: (changed) => this.sendOptions(changed.agentId, changed),
    })
    this.preparedRecords = new PreparedRecords(preparedFile(options.userDataPath, log))
    this.marketCatalog = new MarketCatalogService({
      file: catalogFile(options.userDataPath, log),
      log,
      fetch: net,
    })
    this.marketConnections = new MarketConnectionsService({
      log,
      servers: () => this.settings.marketplace.mcp,
      headers: (server) =>
        serverHeaders(server, this.marketKeys, { env: this.env.agentEnv(), platform }),
      keep: (serverId, state) => this.keepSignIn(serverId, state),
      changed: (serverId, connection, loginId, error) =>
        this.connectionChanged(serverId, connection, loginId, error),
      openBrowser: (url) => this.openBrowser(url),
      focusWindow: () => this.focusWindow(),
      fetch: net,
      publicFetch: publicNet,
    })
    const signsIn = (server: MarketServer): boolean =>
      this.marketConnections.access(server) === 'proxy'
    this.mcpCalls = new McpCalls(path.join(options.userDataPath, 'state', 'mcp-calls'), log)
    const home = options.homeDir ?? os.homedir()
    this.mcpAnswers = new Answers(answersFile(options.userDataPath, log))
    this.mcpToolChanges = new ToolChanges(toolsFile(options.userDataPath, log), {
      changed: (serverId) => this.mcpToolsChanged(serverId),
      redefined: (serverId) => this.tellMcpToolChanges(serverId),
    })
    this.trees = new AgentTrees({
      file: agentProcessesFile(options.userDataPath, log),
      control: options.processControl ?? processControl(platform),
      graceMs: STOP_TIMINGS.termMs,
      ...(options.treeNoteMs !== undefined ? { noteMs: options.treeNoteMs } : {}),
      log,
    })
    this.mcpRouter = new McpRouter({
      ready,
      servers: () => this.routedServers(),
      command: (server) =>
        serverCommand(
          server,
          this.routedKeys(),
          this.env.agentEnv(),
          options.nodeRuntime,
          platform,
        ),
      headers: (server) =>
        serverHeaders(server, this.routedKeys(), { env: this.env.agentEnv(), platform }),
      mask: (serverId) => this.mcpMask(serverId),
      signsIn,
      token: (serverId) => this.marketConnections.token(serverId),
      refused: (serverId, used) => this.marketConnections.refused(serverId, used),
      answers: this.mcpAnswers,
      tools: this.mcpToolChanges,
      called: ({ serverId, sessionId, outcome, terminal }) => {
        if (outcome.result === 'error') this.checkAfterFailure(serverId, sessionId)
        void this.mcpCalls.add({
          at: outcome.at,
          serverId,
          sessionId,
          agentId: sessionId ? this.sessions.sessionAgent(sessionId) : (terminal?.agentId ?? null),
          ...(terminal ? { folder: terminal.folder } : {}),
          ...(terminal?.app ? { app: terminal.app } : {}),
          tool: outcome.tool,
          ms: outcome.ms,
          bytes: outcome.bytes,
          result: outcome.result,
          ...(outcome.error !== undefined ? { error: this.mcpMask(serverId)(outcome.error) } : {}),
        })
      },
      appVersion: options.appVersion,
      home,
      log,
      fetch: net,
      publicFetch: publicNet,
      declaredLocal: (server) => this.plugins.declaresLocal(server),
      processes: { platform, trees: this.trees },
    })
    this.mcpDiscovery = new McpDiscoveryService({
      seen: seenMcpFile(options.userDataPath, log),
      files: () =>
        mcpConfigPaths(
          platform,
          home,
          this.agents.mcpDiscoveryAgents(),
          this.projects
            .list()
            .filter((project) => project.archivedAt == null)
            .map(({ path }) => path),
          (name, agent) => this.env.get(name, agent),
        ),
      library: () => this.settings.marketplace.mcp,
      changed: () => {
        this.hub.broadcast({ type: 'market.discoveryChanged' })
        void this.mcpTerminal.rows().catch(() => {})
      },
    })
    const settingsUnread = (): boolean => this.settings.unread === true
    this.mcpTerminal = new McpTerminal({
      settingsUnread,
      dataPath: options.userDataPath,
      log,
      ledger: terminalLedgerFile(options.userDataPath, log),
      library: () => this.settings.marketplace.mcp,
      owners: async () => [
        ...this.agents
          .mcpDiscoveryAgents()
          .map(({ id, harness, folder }) => ({ id, harness, app: null, folder })),
        ...(await this.terminalApps()).map((app) => ({
          id: `app:${app}` as const,
          harness: null,
          app,
          folder: null,
        })),
      ],
      files: (target) => {
        const app = terminalApp(target)
        const paths = (
          agents: ReturnType<AgentManager['mcpDiscoveryAgents']>,
          agentOnly: boolean,
        ): McpConfigFile[] =>
          mcpConfigPaths(
            platform,
            home,
            agents,
            [],
            (name, agent) => this.env.get(name, agent),
            agentOnly,
          )
        return app
          ? paths([], false).filter((file) => file.app === MCP_TERMINAL_APPS[app] && !file.project)
          : paths(
              this.agents.mcpDiscoveryAgents().filter(({ id }) => id === target),
              true,
            )
      },
      claudeSettings: (agentId) => {
        const configured = this.env.get('CLAUDE_CONFIG_DIR', agentId)?.trim()
        const folder =
          this.agents.configFolder(agentId) ??
          (configured ? path.resolve(home, configured) : path.join(home, '.claude'))
        return path.join(folder, 'settings.json')
      },
      launch: () => {
        const command = this.mcpCommand ?? this.mcpBridge
        return command ? { command, args: ['mcp', 'connect'] } : null
      },
      dataArg: () => bridgeDataArg(platform, home, process.env, options.userDataPath),
      key: () => this.backupKey,
      importOwn: (target, items) => this.importOwnMcp(target, items),
      giveTo: (agentId, serverIds) => this.giveMcpTo(agentId, serverIds),
      changed: () => this.hub.broadcast({ type: 'market.discoveryChanged' }),
    })
    this.ownPlugins = new OwnPluginsService({
      platform,
      agents: () => this.installedAgents(['claude-code', 'codex']),
      program: (agentId) => this.agents.harnessProgram(agentId),
      appServer: (agentId) => this.appServer(agentId),
    })
    this.marketCommunity = new MarketCommunityService({
      userDataPath: options.userDataPath,
      appVersion: options.appVersion,
      log,
      account: () => this.marketAccount,
      catalogEnabled: () => this.settings.marketplaceCatalog !== false,
      call: (call) => this.marketCall(call),
      kept: () => [
        ...[...this.settings.marketplace.skills, ...this.settings.marketplace.mcp].flatMap(
          (item) => listingIdOf(item.id) ?? [],
        ),
        ...this.workflowLibrary.listingIds(),
      ],
      installWorkflow: (text, origin) => this.workflowLibrary.installListing(text, origin),
      approveWorkflow: (id, hash) => this.workflowLibrary.approve(id, hash),
      icon: (icon) => marketIcons.waited(icon),
      themeImage: (image) => marketIcons.waitedPreview(image),
      avatarAsset: (asset) => marketIcons.waitedAvatarAsset(asset),
    })
    this.marketBundles = new MarketBundlesService({
      userDataPath: options.userDataPath,
      file: bundlesFile(options.userDataPath, log),
      log,
      platform,
      home,
      nodeVersion: process.versions.node,
      listing: (id) => this.marketCommunity.listing(id),
      download: (id, kind) => this.marketCommunity.download(id, kind),
      find: (command) =>
        findCommand(command, {
          platform,
          env: this.env.agentEnv() as Env,
          isExecutable: (file) => isExecutableFile(file, platform),
        }),
      settingsUnread,
      servers: () => this.settings.marketplace.mcp,
      fetch: net,
    })
    void this.marketBundles.sweep()
    this.marketSkills = new MarketSkillsService({
      settingsUnread,
      userDataPath: options.userDataPath,
      file: skillsCatalogFile(options.userDataPath, log),
      log,
      platform,
      home,
      settings: () => this.settings.marketplace.skills,
      agents: () => this.agents.ids().filter((id) => !this.settings.disabledAgents.includes(id)),
      configFolder: (agentId) => this.agents.configFolder(agentId),
      codexSkills: async (agentId) => {
        if ((await this.installedAgents(['codex'], [agentId])).length === 0) return null
        return (await this.appServer(agentId))<SkillsListResponse>('skills/list', { cwds: [home] })
      },
      kettu: (id) => this.marketCommunity.download(id, 'skill'),
      kettuLatestVersion: async (listingId) => {
        const result = await this.marketCommunity.listing(listingId)
        return result.state === 'listed' ? result.listing.version : null
      },
      ownSkills: () => this.artifactService.guideFlags,
      inspect: (target, keep) => inspectLocalPath(target, options.appVersion, keep),
      kettuOn: (agentId) => !this.settings.mcp.kettu.off.includes(agentId),
      fetch: net,
      progress: (id, done, total) =>
        this.hub.broadcast({ type: 'market.skillProgress', id, done, total }),
    })
    this.skillUsage = new SkillUsageStore(
      skillUsageFile(options.userDataPath, log),
      undefined,
      settingsUnread,
    )
    this.skillTerminal = new SkillTerminalService({
      settingsUnread,
      log,
      ledger: skillTerminalLedgerFile(options.userDataPath, log),
      platform,
      home,
      storeRoot: this.marketSkills.managedStoreRoot(),
      agents: () => this.agents.ids().filter((id) => !this.settings.disabledAgents.includes(id)),
      configFolder: (agentId) => this.agents.configFolder(agentId),
      skills: () => this.settings.marketplace.skills,
      skillDir: (skill) => this.marketSkills.managedSkillDir(skill),
      changed: () => this.hub.broadcast({ type: 'market.skillTerminalChanged' }),
    })
    this.attachments = new Attachments({ userDataPath: options.userDataPath, log })
    const contentDir = path.join(options.userDataPath, 'artifacts', 'content')
    this.threads = options.threadWorker
      ? new ThreadStore({
          file: path.join(options.userDataPath, 'state', 'threads.db'),
          contentDir,
          createWorker: options.threadWorker,
          deferSearchIndex: true,
          log,
        })
      : null
    this.artifacts = new ArtifactStore({
      threads: this.threads,
      contentDir,
      log,
      initialAccountId: options.accountId ?? null,
      changed: () => {
        this.hub.broadcast({ type: 'artifacts.changed' })
        this.options.send({ type: 'host:artifacts-changed' })
      },
      accountChanged: () => {
        this.runtimeRequests.abortAll()
        this.hub.broadcast({ type: 'artifacts.consentsChanged' })
      },
      version: (portIds, id, version) =>
        this.hub.send(portIds, { type: 'artifacts.version', id, version }),
      versioned: (id, version) => void this.artifactProjectFiles.versioned(id, version),
      // Each port hears of the other clients showing the artifact, named as it knows them.
      activity: (portIds, activity) => {
        const showing = [...portIds]
        for (const portId of showing) {
          this.hub.send([portId], {
            type: 'artifacts.activity',
            ...activity,
            clients: this.hub.viewers(showing, portId).map((viewer) => ({
              ...viewer,
              page:
                activity.pages.get(
                  showing.find((p) =>
                    viewer.kind === 'host'
                      ? !this.hub.deviceOf(p)
                      : this.hub.deviceOf(p)?.id === viewer.id,
                  ) ?? '',
                ) ?? null,
            })),
          })
        }
      },
      comments: (portIds, id) => this.hub.send(portIds, { type: 'artifacts.comments', id }),
      commentBatch: (id, batch) =>
        this.hub.broadcast({ type: 'artifacts.commentBatch', id, batch }),
      cancelSession: (sessionId) => this.sessions.cancel(sessionId),
      isSessionRunning: (sessionId) => this.sessions.runningTurn(sessionId) !== null,
      hasQueuedMessages: (sessionId) => this.sessions.commentBatchState(sessionId).hasQueued,
      runningCommentBatchIds: (sessionId) => this.sessions.commentBatchState(sessionId).running,
      queuedCommentBatchIds: (sessionId) => this.sessions.commentBatchState(sessionId).queued,
      isQueuePaused: (sessionId) => this.sessions.commentBatchState(sessionId).paused,
      wasRequestDelivered: (sessionId, requestId) => this.sessions.sends.ran(sessionId, requestId),
      seen: (id, version) => this.hub.broadcast({ type: 'artifacts.seen', id, version }),
      writing: (id, writing) => this.hub.broadcast({ type: 'artifacts.writing', id, writing }),
      canvas: (portIds, event) => this.hub.send(portIds, { type: 'artifacts.canvas', ...event }),
      saveEdits: (portId, request) =>
        this.hub.send([portId], { type: 'artifacts.saveEdits', ...request }),
      unwatched: (id) => this.consents.unwatched(id),
    })
    this.artifactData = new ArtifactData({ store: this.artifacts })
    this.artifactProjectFiles = new ArtifactProjectFiles({
      userDataPath: options.userDataPath,
      log,
      read: (id, version) => this.artifacts.read(id, version === undefined ? {} : { version }),
      markdown: (found) => exportVersion(this.artifacts, found, 'md'),
      office: (found, format, file) => savedVersion(this.artifacts, found, format, file),
      write: (project, relative, bytes, replace, expectedStamp) =>
        this.filesCall(project, (root) =>
          this.files.save(root, relative, bytes, replace, expectedStamp),
        ),
      stamp: (project, relative) =>
        this.filesCall(project, (root) => this.files.fileStamp(root, relative)),
      scratch: (project) => this.scratch.contains(project),
      changed: () => {
        this.hub.broadcast({ type: 'artifacts.changed' })
        this.options.send({ type: 'host:artifacts-changed' })
      },
      bytes: (project, relative) =>
        this.filesCall(project, (root) => this.files.fileBytes(root, relative, DISK_FILE_BYTES)),
      lost: officeFileLost,
      syncStopped: (id, file, reason) =>
        this.hub.broadcast({ type: 'artifacts.syncStopped', id, path: file, reason }),
    })
    this.artifactWriters = new ArtifactWriters({
      store: this.artifacts,
      log,
      turn: (sessionId) => {
        const turn = this.sessions.runningTurn(sessionId)
        return turn === null
          ? undefined
          : { session: sessionId, current: () => this.sessions.runningTurn(sessionId) === turn }
      },
    })
    registerContentCapability({ store: this.artifacts, types: this.artifactTypes })
    const computer = options.computer ?? null
    this.computer = computer
      ? new ComputerUse({
          platform,
          driver: new ComputerDriver({ path: computer.driverPath, log, platform }),
          self: { pids: [computer.selfPid, process.pid], ids: computer.selfIds },
          settings: () => this.settings.computerUse,
          allowAppsDirectly: (sessionId) =>
            this.sessions.surfaceAccessOf(sessionId).fullAccess ||
            this.sessions.relaxedSurfaceAccess(sessionId),
          turnRefusal: (sessionId) => this.sessions.computerRefusal(sessionId),
          sessionTitle: (sessionId) => this.sessions.title(sessionId) ?? 'Untitled',
          asked: (sessionId, requestId, app) =>
            this.sessions.computerAppAsked(sessionId, requestId, app),
          settled: (requestId, answer) => this.sessions.computerAppSettled(requestId, answer),
          allowAlways: (app) => options.send({ type: 'host:computer-app-allow', app }),
          using: (sessionId, view) => this.sessions.computerUsing(sessionId, view),
          permissions: () => probePermissions({ path: computer.driverPath, log, platform }),
          setupAsked: (sessionId, requestId, steps) =>
            this.sessions.computerSetupAsked(sessionId, requestId, steps),
          setupDone: (requestId, done) => this.sessions.computerSetupDone(requestId, done),
          setupSettled: (requestId, outcome) =>
            this.sessions.computerSetupSettled(requestId, outcome),
          stopped: (sessionId) => this.sessions.computerStopped(sessionId),
          handedBack: (sessionId, durationMs) =>
            this.sessions.controlHandedBack(sessionId, 'computer', durationMs),
          paused: (sessionId, app) => this.sessions.controlPaused(sessionId, 'computer', app),
          agent: (sessionId) => ({
            id: this.sessions.sessionAgent(sessionId) ?? '',
            name: this.sessions.agentName(sessionId),
          }),
          held: (hold) => {
            this.localComputerHold = hold
            options.send({
              type: 'host:computer-hold',
              hold: this.localComputerHold ?? this.remoteComputerHold,
            })
          },
          hostName: () => this.localHostName(),
          strictPermissions: () => this.settings.strictPermissions === true,
          log,
        })
      : null
    this.memory = new MemoryService({
      root: path.join(options.userDataPath, 'memory'),
      log,
      projects: () => this.projects.list().map(({ path, name }) => ({ path, name })),
      claudeAgents: () => this.claudeAgents(),
      botName: (botId) => this.bots.nameOf(botId),
      locale: () => this.settings.locale,
      plugins: {
        memoryBackends: (locale) => this.plugins.memoryBackends(locale),
        memoryBackendOf: (pluginId) => this.plugins.memoryBackendOf(pluginId),
      },
      dispatcher: this.pluginMemoryBackends,
    })
    this.memory.onChange(() => this.hub.broadcast({ type: 'memory.changed' }))
    this.externalQuotas = new ExternalQuotaRegistry({
      locale: () => this.settings.locale,
      pluginQuotaSources: (locale) => this.plugins.quotaSources(locale),
      readPluginQuota: (pluginId, reason, force) =>
        this.pluginQuotaSources.read(pluginId, reason, force),
      listProviders: () => this.providerLibrary.list(),
      providerSecretKey: (providerId) => this.providerLibrary.getSecretKey(providerId),
      fetchFn: net,
      log: (level, message) => writeLog(level, 'usage', message),
    })
    this.externalQuotas.onChange(() => this.hub.broadcast({ type: 'usage.externalQuotasChanged' }))
    this.workflowLibrary = new WorkflowLibrary({
      dir: path.join(options.userDataPath, 'workflows'),
      approvedDir: path.join(options.userDataPath, 'workflow-approved'),
      replacedDir: path.join(options.userDataPath, 'workflow-replaced'),
      file: workflowsFile(options.userDataPath, log),
      knownTools: () => ({
        mcp: new Set(this.settings.marketplace.mcp.flatMap((server) => [server.name, server.id])),
        skills: new Set(
          this.settings.marketplace.skills.flatMap((skill) => [skill.name, skill.id]),
        ),
      }),
      log,
      changed: () => this.broadcast({ type: 'workflows.changed' }),
      pluginOn: (pluginId) => this.plugins.on(pluginId),
      fetch: net,
    })
    this.pluginThemes = new PluginThemeIndex({
      file: path.join(options.userDataPath, PLUGIN_THEMES_FILE),
      resources: () => this.plugins.resources('themes'),
      changed: () => options.send({ type: 'host:plugin-themes' }),
      log: (level, message) => writeLog(level, 'plugins', message),
    })
    this.plugins = new PluginsService({
      userDataPath: options.userDataPath,
      file: kettuPluginsFile(options.userDataPath, log),
      unpacked: this.marketSkills.unpacked,
      log,
      appVersion: options.appVersion,
      platform,
      settings: async () => {
        const { marketplace } = (await this.settingsCall({ kind: 'read' })).file
        return { skills: marketplace.skills, servers: marketplace.mcp }
      },
      editSettings: async ({ skills, servers }) => {
        await this.settingsCall({
          kind: 'change',
          plugins: true,
          patch: {
            marketplace: {
              ...(skills ? { skillsEdit: skills } : {}),
              ...(servers ? { mcpEdit: servers } : {}),
            },
          },
        })
      },
      keepSkill: (id, name, files) => this.marketSkills.keepFiles(id, name, files),
      workflows: {
        install: (text, origin) => this.workflowLibrary.installPlugin(text, origin),
        remove: (pluginId, keep) => this.workflowLibrary.removePlugin(pluginId, keep),
        changed: () => this.workflowLibrary.pluginChanged(),
      },
      kettu: (id) => this.marketCommunity.download(id, 'agent-plugin'),
      listing: (id) => this.marketCommunity.listing(id),
      listingNamed: (publisher, name) =>
        findListing((query) => this.marketCommunity.directory(query), publisher, name),
      settingTargets: {
        homeDir: options.homeDir ?? os.homedir(),
        platform,
        hasAgent: (id) => this.agents.has(id as AgentId),
        hasProvider: (id) => this.providerLibrary.get(id) !== null,
      },
      count: (id, version, reason) => void this.marketCommunity.count(id, version, reason),
      page: (pluginId) => this.pluginDomains.page(pluginId),
      scriptState: (pluginId) =>
        this.pluginHost.status().find((plugin) => plugin.id === pluginId)?.state ?? 'idle',
      desktop: options.isDesktopApp === true,
      program: (pluginId) => this.pluginNative.programs.status(pluginId),
      secretsSet: (pluginId) => Object.keys(this.pluginSecrets[pluginId] ?? {}),
      removed: (pluginId, options) => this.pluginRemoved(pluginId, options?.keepSecrets === true),
      purged: (pluginId) => {
        this.heldRouting.delete(pluginId)
        this.clearPluginSecrets(pluginId)
      },
      activeMemoryLayers: (pluginId) => this.memory.activeLayersForPlugin(pluginId),
      settingChanged: async (pluginId, key) => {
        await this.pluginSettingEvent(pluginId, key, false)
        void this.bots.syncChannels()
      },
      autoUpdateSafeExtensions: () => this.settings.autoUpdateSafeExtensions !== false,
      changed: () => {
        this.syncPluginsChanged()
        void this.pluginThemes.sync()
        void this.bots.syncChannels()
      },
      fetch: net,
      recalls: { list: () => this.pluginRecalls.list(), fresh: () => this.pluginRecalls.fresh() },
    })
    this.pluginRecalls = new PluginRecalls({
      file: recallsFile(options.userDataPath, log),
      fetch: (etag) => this.marketCall({ kind: 'recalls', etag }),
      allowed: () => this.settings.marketplaceCatalog !== false,
      apply: (list) => {
        this.applyRecalls()
        options.send({ type: 'host:plugin-recalls', list })
      },
      log,
    })
    this.roles = new RolesService({
      userDataPath: options.userDataPath,
      plugins: () => this.plugins.resources('roles'),
      kept: () => ({
        skills: this.settings.marketplace.skills,
        mcp: this.settings.marketplace.mcp,
      }),
      changed: () => this.pluginWorkspace.note('roles'),
      log,
    })
    this.commands = new CommandsService({
      userDataPath: options.userDataPath,
      plugins: () => this.plugins.resources('commands'),
      kept: () => ({
        skills: this.settings.marketplace.skills,
        mcp: this.settings.marketplace.mcp,
      }),
      log,
    })
    this.dispatcher = new SessionDispatcher({
      userDataPath: options.userDataPath,
      platform,
      hostId: () => os.hostname(),
      hostName: () => this.localHostName(),
      toolsOf: (sessionId) => this.toolSets.setOf(this.sessions.toolRecord(sessionId)),
      projects: () => this.projects.list(),
      projectsScanned: () => this.projects.listScanned(),
      agents: () => this.agents.statuses(),
      localWorkingSessions: () => this.sessions.countWorkingSessions(),
      agentOptions: (agentId) => this.toolAgentOptions(agentId),
      roles: () => this.roles.list(),
      bridge: (call) => this.hostBridgeCall(call),
      onEventsNeeded: (needed) => {
        this.dispatcherNeedsBridgeEvents = needed
        this.syncBridgeEventsNeeded()
      },
      sessionTitle: (sessionId) => this.sessions.title(sessionId) ?? 'Session',
      turnFromOutside: (sessionId) => this.sessions.turnOrigin(sessionId) === 'outside',
      recordDelegation: (params) => this.sessions.recordRemoteDelegation(params),
      deliverRemoteReport: (params) => this.sessions.deliverCrossHostReport(params),
      createLocalSession: (params) => this.sessions.create(params),
      log,
    })
    this.computerRouter = new ComputerToolsRouter({
      local: this.computer,
      enabled: () => this.settings.computerUse.enabled,
      resolveHost: (hostRef) => this.dispatcher.resolveHost(hostRef),
      bridge: (call) => this.hostBridgeCall(call),
      localHostName: () => this.localHostName(),
      turnRefusal: (sessionId) => this.sessions.computerRefusal(sessionId),
      sessionTitle: (sessionId) => this.sessions.title(sessionId) ?? 'Untitled',
      agent: (sessionId) => ({
        id: this.sessions.sessionAgent(sessionId) ?? '',
        name: this.sessions.agentName(sessionId),
      }),
      using: (sessionId, view) => this.sessions.computerUsing(sessionId, view),
      stopped: (sessionId) => this.sessions.computerStopped(sessionId),
      held: (hold) => {
        this.remoteComputerHold = hold
        options.send({
          type: 'host:computer-hold',
          hold: this.localComputerHold ?? this.remoteComputerHold,
        })
      },
      log,
    })
    this.artifactService = new ArtifactService({
      platform,
      workflow: {
        library: this.workflowLibrary,
        marketplace: this.marketCommunity,
        platform,
        report: (sessionId, input, options) => this.tasks.report(sessionId, input, options),
        pick: (sessionId, picks) => this.tasks.pick(sessionId, picks),
        suggestions: {
          suggest: (sessionId, input) => this.workflowSuggestions.suggest(sessionId, input),
          draft: (sessionId, text) => this.workflowSuggestions.draft(sessionId, text),
          keep: (sessionId, text) => this.workflowSuggestions.keep(sessionId, text),
          revoke: (id, by, options) => this.workflowSuggestions.revoke(id, by, options),
          revokeSession: (sessionId, by, reason) =>
            this.workflowSuggestions.revokeSession(sessionId, by, reason),
          inspectDraft: (sessionId, draftId, options) =>
            this.workflowSuggestions.inspectDraft(sessionId, draftId, options),
        },
        tasks: {
          list: () => this.tasks.list(),
          get: (taskId) => this.tasks.get(taskId),
          canAccess: (caller, task) => {
            if (caller.external) return false
            const callerBotId =
              this.bots.botIdOfMainSession(caller.sessionId) ??
              this.sessions.botIdOfSession(caller.sessionId)
            if (callerBotId) {
              if (task.from?.sessionId) {
                const taskBotId =
                  this.bots.botIdOfMainSession(task.from.sessionId) ??
                  this.sessions.botIdOfSession(task.from.sessionId)
                if (taskBotId === callerBotId) return true
                if (taskBotId !== null) return false
              }
              if (caller.project !== '' && samePath(task.projectPath, caller.project, platform)) {
                return true
              }
              return (
                this.bots.userSessionLevel(
                  callerBotId,
                  caller.sessionId,
                  this.sessions.botRefOf(caller.sessionId),
                  { hostId: null, projectPath: task.projectPath, platform },
                ) !== null
              )
            }
            if (task.from?.sessionId === caller.sessionId) return true
            return caller.project !== '' && samePath(task.projectPath, caller.project, platform)
          },
        },
        isStep: (sessionId) =>
          (this.tasks?.refOf(sessionId) ?? null) !== null ||
          this.sessions.isTaskStepSession(sessionId),
        agentOf: (sessionId) => this.callerAgent(sessionId),
        approvesWorkflows: (sessionId) => this.sessions.gatePasses(sessionId, 'workflow.approve'),
        saveApproved: async (sessionId, text) => {
          const agentId = this.callerAgent(sessionId)
          if (!agentId) return null
          return saveForAgent(
            {
              library: this.workflowLibrary,
              record: (id, approved) => this.sessions.workflowApproved(id, approved),
            },
            { sessionId: authorOfCaller(sessionId), direct: true },
            text,
            agentId,
          )
        },
        enabled: () => this.settings.workflow.enabled !== false,
      },
      workflowCalled: (sessionId, name, result) =>
        this.sessions.workflowToolCalled(sessionId, name, result),
      data: this.artifactData,
      store: this.artifacts,
      writers: this.artifactWriters,
      types: this.artifactTypes,
      templates: (this.pluginTemplates = new PluginTemplates({
        resources: () => this.plugins.resources('templates'),
        log,
      })),
      sessionTitle: (sessionId) => this.sessions.title(sessionId),
      pluginTitle: (pluginId) => this.plugins.titleOf(pluginId),
      runningTurn: (sessionId) => this.sessions.runningTurn(sessionId),
      documentCreated: async (id) => {
        if (!this.settings.documentProjectFiles) return null
        try {
          return await this.artifactProjectFiles.saveNew(id)
        } catch (error) {
          log('warn', `Could not save ${id} into its project: ${(error as Error).message}`)
          return null
        }
      },
      sessionOf: (process, id) => this.sessions.sessionOf(process, id),
      subagentCall: (process, id) => this.sessions.isSubagentCall(process, id),
      plan: { set: (sessionId, items) => this.sessions.planSet(sessionId, items) },
      suggest: { note: (sessionId, message) => this.sessions.noteSuggestion(sessionId, message) },
      report: { add: (sessionId, draft) => this.sessions.reportDrafted(sessionId, draft) },
      memory: {
        service: this.memory,
        projectOf: (caller) => this.projects.find(caller.project)?.path ?? null,
        botOf: (caller) =>
          this.bots.botIdOfMainSession(caller.sessionId) ??
          this.bots.botIdOfChat(caller.sessionId) ??
          this.sessions.botIdOfSession(caller.sessionId),
        requiresConfirmation: ({ sessionId }) => {
          if (this.sessions.isSessionFullAccess(sessionId)) return false
          if (!this.sessions.isExternalBotSession(sessionId)) return false
          // A turn the owner typed there still asks: the session holds someone else's text.
          if (this.sessions.turnOrigin(sessionId) === 'owner') return true
          return (this.bots.outsideLevelOf(sessionId) ?? 'read') === 'read'
        },
        directGlobal: (caller) => {
          const gate = this.sessions.gate(caller.sessionId, 'memory.global')
          return (
            gate === 'allow' ||
            (gate === 'default' && this.sessions.directConfigAccess(caller.sessionId))
          )
        },
        written: (sessionId, write) => {
          const { action, title, undo } = write
          const plugin = pluginOfCaller(sessionId)
          if (plugin === null) this.sessions.memoryWritten(sessionId, write)
          else if (action === 'forget' && undo !== null) {
            const name = this.plugins.titleOf(plugin) ?? plugin
            this.hub.broadcast({ type: 'memory.forgotten', plugin: name, title, undo })
          }
        },
        proposed: (sessionId, proposal) =>
          this.sessions.memoryProposed(sessionId, proposal, (entryId) => {
            if (proposal.layer !== 'bot') return
            this.bots.noteMemoryProposal(sessionId, entryId, {
              title: proposal.draft?.title ?? proposal.title,
              description: proposal.draft?.description ?? '',
            })
          }),
        agentOf: (sessionId) => this.sessions.sessionAgent(sessionId),
      },
      wrote: (sessionId, write) => this.sessions.artifactWritten(sessionId, write),
      browserCall: (request, caller) => this.browserCall(request, caller),
      browserAccess: {
        fullAccess: (sessionId) =>
          isExternalStarter(sessionId)
            ? false
            : this.sessions.surfaceAccessOf(sessionId).fullAccess ||
              this.sessions.relaxedSurfaceAccess(sessionId),
        uploadDirect: (sessionId) =>
          !isExternalStarter(sessionId) && this.sessions.gatePasses(sessionId, 'browser.upload'),
        ask: (sessionId, tab) =>
          this.sessions.surfaceAccessAsked(
            sessionId,
            { surface: 'browser', id: tab.id, name: tab.title },
            { readOnly: false },
            SURFACE_ACCESS_WAIT_MS,
          ),
        askTarget: (sessionId, target) =>
          this.sessions.surfaceAccessAsked(
            sessionId,
            { surface: 'browser', id: target.id, name: target.name },
            { readOnly: false, browserTarget: true },
            SURFACE_ACCESS_WAIT_MS,
          ),
        askUpload: (sessionId, upload) =>
          this.sessions.surfaceAccessAsked(
            sessionId,
            { surface: 'browser', id: upload.id, name: upload.site },
            {
              readOnly: false,
              browserUpload: {
                url: upload.url,
                files: upload.files.map((file) => ({
                  path: file.path,
                  name: file.name,
                  size: file.size,
                })),
              },
            },
            SURFACE_ACCESS_WAIT_MS,
          ),
        used: (sessionId, title) => this.sessions.surfaceUsed(sessionId, 'browser', title),
        shared: (sessionId, tabId) => sharedWith(this.sharedTabs, tabId, sessionId),
      },
      browserSession: (sessionId) => this.sessions.browserSession(sessionId),
      devices: {
        call: (call) => this.deviceCall(call),
        agentName: (sessionId) =>
          isExternalStarter(sessionId) ? 'External MCP' : this.sessions.agentName(sessionId),
        ask: (sessionId, deviceId, deviceName) =>
          this.sessions.deviceAccessAsked(sessionId, deviceId, deviceName, DEVICE_ACCESS_WAIT_MS),
        alwaysAllowed: (deviceId) => this.deviceAccess.has(deviceId),
        fullAccess: (sessionId) =>
          isExternalStarter(sessionId)
            ? false
            : this.sessions.surfaceAccessOf(sessionId).fullAccess ||
              this.sessions.relaxedSurfaceAccess(sessionId),
        physicalDirect: (sessionId) =>
          !isExternalStarter(sessionId) && this.sessions.gatePasses(sessionId, 'device.physical'),
        used: (sessionId, name) => this.sessions.surfaceUsed(sessionId, 'device', name),
        shared: (sessionId, deviceId) => sharedWith(this.sharedDevices, deviceId, sessionId),
        allowAlways: (deviceId) => this.deviceAccess.add(deviceId),
        found: () => this.devicesFound !== false,
        inspectHolder: (sessionId) => this.inspectDeviceLeaseHolder(sessionId),
      },
      terminals: {
        call: (call) => this.terminalCall(call),
        agentOf: (sessionId) => this.callerAgent(sessionId),
        accessOf: (sessionId) => {
          if (isExternalStarter(sessionId)) return { planning: false, fullAccess: false }
          const access = this.sessions.surfaceAccessOf(sessionId)
          if (!access.planning && this.sessions.relaxedSurfaceAccess(sessionId)) {
            return { planning: false, fullAccess: true }
          }
          return access
        },
        ask: (sessionId, terminal, ask) =>
          this.sessions.surfaceAccessAsked(
            sessionId,
            { surface: 'terminal', id: terminal.id, name: terminal.name ?? terminal.title },
            ask,
            SURFACE_ACCESS_WAIT_MS,
          ),
        used: (sessionId, terminal) =>
          this.sessions.surfaceUsed(sessionId, 'terminal', terminal.name ?? terminal.title),
        shared: (sessionId, terminalId) => sharedWith(this.sharedTerminals, terminalId, sessionId),
        passwords: () => this.settings.agentPasswords,
      },
      sessionProject: (sessionId) => this.sessions.sessionProject(sessionId),
      sessionFolder: (sessionId) => this.sessions.sessionFolder(sessionId),
      ...(this.computer ? { computer: this.computerRouter } : {}),
      market: this.marketTools,
      extensions: this.extensionTools,
      settings: this.settingsTools,
      routines: this.routineTools,
      mcp: this.mcpTools,
      bots: this.botTools,
      genui: this.genuiTools,
      decision: this.decisionTools,
      inbox: this.inboxTools,
      fileAccess: this.fileAccessTools,
      ssh: this.sshTools,
      plugins: this.pluginTools,
      skills: {
        of: (sessionId) => {
          if (isExternalStarter(sessionId)) return this.marketSkills.externalSkills()
          const agentId = this.sessions.sessionAgent(sessionId)
          if (!agentId) return null
          const task = this.sessions.sessionTask(sessionId)
          const step = task ? (this.tasks.toolsOf(task)?.skills ?? []) : []
          const added = this.sessions.sessionCommandTools(sessionId)?.skills ?? []
          const carry = this.toolSets.carryOf(this.sessions.toolRecord(sessionId))
          return this.marketSkills.sessionSkills(agentId, [...step, ...added], carry)
        },
        onRead: (skillName) => {
          void this.skillUsage.recordUsedByName([skillName], this.settings.marketplace.skills)
        },
      },
      router: this.mcpRouter,
      terminal: {
        key: () => this.terminalKey,
        caller: (agent, cwd) => this.terminalCaller(agent, cwd),
      },
      external: {
        resolveContext: (rawDir) => this.resolveExternalMcpContext(rawDir),
        onDisconnect: (connId) => this.releaseExternalMcpResources(connId),
      },
      libraryServer: (serverId) =>
        this.settings.marketplace.mcp.find((server) => server.id === serverId) ?? null,
      builtinFilter: () => this.settings.mcp.kettu,
      disabledBuiltinSkills: () => this.settings.marketplace.disabledBuiltinSkills,
      cliAgents: {
        permissionCount: (sessionId) => this.sessions.permissionCount(sessionId),
        pendingCount: (sessionId) => this.sessions.pendingInterSessionOf(sessionId).length,
        subscribeSessionEvents: (listener) => {
          this.cliSessionListeners.add(listener)
          const unsubscribeRemote = this.dispatcher.subscribeSessionEvents(listener)
          return () => {
            this.cliSessionListeners.delete(listener)
            unsubscribeRemote()
          }
        },
      },
      sessions: {
        info: (sessionId) => this.sessions.sessionInfo(sessionId),
        list: (projectPath) => this.sessions.toolSessions(projectPath),
        listAll: () => this.sessions.allToolSessions(),
        lastReply: (sessionId) => this.sessions.lastReply(sessionId),
        rename: (sessionId, title, options) => {
          this.sessions.renameByAgent(sessionId, title, options)
          if (options?.ownSession) {
            void this.bots.syncChatRenamedFromSession(sessionId, title)
          }
        },
        work: (sessionId) => this.sessions.runningWork([sessionId]),
        archiveAfterTurn: (sessionId, agentName) =>
          this.sessions.archiveWhenIdle(sessionId, agentName),
        archiveNow: (sessionId, agentName) => this.sessions.archiveStarted(sessionId, agentName),
        autoArchiveSettings: () => ({
          finishedSessions:
            this.settings.autoArchiveFinishedSessions ??
            DEFAULT_SETTINGS.general.autoArchiveFinishedSessions,
          finishedBotWork: this.settings.autoArchiveFinishedBotWork === true,
        }),
        unarchive: (sessionId) => this.sessions.unarchive(sessionId),
        markRead: (sessionId, options) => this.sessions.markReadFromTool(sessionId, options),
        start: async (callerId, params) => {
          // 传入目标路径或新建 worktree 前先等待 PATH 就绪，确保 Git worktree 归属探测可靠找到 git。
          if (params.worktree || typeof params.projectPath === 'string') await this.env.ready()
          return this.sessions.startFromTool(callerId, params)
        },
        carried: (callerId, agentId) => this.sessions.carriedOptions(callerId, agentId),
        agentOptions: (agentId) => this.toolAgentOptions(agentId),
        hasRawOptions: (agentId) => this.agentOptions.withConfig(agentId) !== null,
        optionsStale: (agentId) =>
          this.agentProviders?.isOfficialDisabled(agentId)
            ? Promise.resolve(false)
            : this.agents.hasStaleConfigOptions(agentId),
        readOptions: (agentId) =>
          this.agentProviders?.isOfficialDisabled(agentId)
            ? Promise.resolve()
            : this.agents.readFirstOptions(agentId),
        choices: (sessionId) => this.sessions.toolChoices(sessionId),
        held: (sessionId) => this.sessions.firstHeld(sessionId),
        send: (sessionId, text, from, now) =>
          this.sessions.sendFromTool(sessionId, text, from, now),
        switchAgent: (sessionId, params) => this.sessions.switchAgentFromTool(sessionId, params),
        stop: (sessionId, cascade, refusal) =>
          stopSessionTree(this.sessions, this.dispatcher, sessionId, cascade, refusal),
        beginStop: (params) => this.bots.beginSessionStop(params),
        finishStop: (params) => this.bots.finishSessionStop(params),
        cancelStop: (stopId) => this.bots.cancelSessionStop(stopId),
        dropPendingReports: (sessionId, stoppedSessionIds, hostId) =>
          this.sessions.dropPendingReports(sessionId, new Set(stoppedSessionIds), hostId ?? null),
        started: (callerId) => this.sessions.startedBy(callerId),
        usages: (sessionIds) => this.sessions.usages(sessionIds),
        limits: () => this.settings.startedSessions,
        name: (sessionId) => this.sessions.toolName(sessionId),
        agentName: (sessionId) => this.sessions.agentName(sessionId),
        agentLabel: (agentId) => this.agents.name(agentId),
        agents: () => this.agents.statuses(),
        planLimits: (agentId) => agentLimitWindows(this.agents.cachedUsageLimits(agentId)),
        cameThroughChannel: (sessionId) => this.sessions.cameThroughChannel(sessionId),
        defaultAgent: () => this.settings.defaultAgent,
        roles: () => this.roles.list(),
        role: (ref) => this.roles.get(ref),
        history: (sessionId, before, limit) =>
          this.sessions.historyTurnPage(sessionId, before, limit),
        mode: (sessionId) => this.sessions.toolMode(sessionId),
        permission: (sessionId) => this.sessions.toolPermission(sessionId),
        botWorkPermission: (sessionId, hostId) =>
          this.bots?.workPermissionForSession(hostId ?? null, sessionId) ?? null,
        starterRank: (sessionId) =>
          this.sessions.has(sessionId) ? this.sessions.starterRank(sessionId) : null,
        inheritanceScope: (callerId, target) => this.sessions.inheritanceScope(callerId, target),
        plugins: () => this.sessions.steering,
        offersFullAccess: (agentId) => this.agents.offersFullAccess(agentId),
        piPermissionModes: () => piPermissionModesEnabled(this.settings),
        startMode: (agentId) => startModeIn(this.settings, agentId),
        defaultMode: (agentId, callerId) =>
          this.agents.defaultMode(agentId, this.sessions.workFolder(callerId)),
        dispatcher: this.dispatcher,
        botIdOfSession: (sessionId) =>
          this.bots.botIdOfMainSession(sessionId) ?? this.sessions.botIdOfSession(sessionId),
        isOwnerDirectBot: (sessionId) => this.sessions.isOwnerDirectBotMain(sessionId),
        isDirectUserTurn: (sessionId) => this.sessions.isDirectUserSessionTurn(sessionId),
        setBotWorkVisibility: (sessionId, visibility) => {
          this.sessions.setBotWorkVisibility(sessionId, visibility)
        },
        botFolderWork: (sessionId) => this.bots.isFolderWorkSession(sessionId),
        botFolderWorkLevel: (sessionId, botId) => this.bots.folderWorkLevel(sessionId, botId),
        botUserSessionLevel: (callerId, target) => {
          const botId =
            this.bots.botIdOfMainSession(callerId) ?? this.sessions.botIdOfSession(callerId)
          if (!botId) return null
          return this.bots.userSessionLevel(
            botId,
            callerId,
            this.sessions.botRefOf(callerId),
            target,
          )
        },
        requestBotGrant: async (callerId, target, level, reason) => {
          const answer = await this.botTools.requestForDispatch(
            { sessionId: callerId, project: '' },
            { hostId: target.hostId, projectPath: target.projectPath, level, reason },
          )
          if (answer.kind === 'granted') return null
          return answer.waiting
            ? `${answer.message} Call the tool again with the same arguments to keep waiting.`
            : answer.message
        },
        botSender: (botId) => this.bots.senderOf(botId),
        sendFromBot: (sessionId, text, from, options) =>
          this.sessions.sendFromBot(sessionId, text, from, options),
        handoffFollowUp: (callerSessionId, targetSessionId, text, now) =>
          this.bots.handoffFollowUp(callerSessionId, targetSessionId, text, now),
        rearmBotWork: (targetHostId, sessionId) =>
          this.bots.rearmForRework(targetHostId, sessionId),
        botReportsWorkTo: (targetHostId, sessionId, callerSessionId) =>
          this.bots.reportsWorkSessionTo(targetHostId, sessionId, callerSessionId),
        botFollowUpReport: (targetHostId, sessionId, options) =>
          this.bots.keepFollowUpReport(targetHostId, sessionId, options),
        canHandOff: (sessionId) =>
          this.settings.bots?.allowAgentHandoff !== false &&
          this.artifactService.offersTool(sessionId, HANDOFF_TO_BOT),
        botTargets: (botId, sessionId) => this.bots.listTargets(botId, sessionId),
        botDispatch: async (params) => {
          const started = await this.bots.dispatchAsking(
            {
              botId: params.botId,
              targetHostId: params.hostId,
              projectPath: params.projectPath,
              ...(params.workspace ? { workspace: true as const } : {}),
              title: params.title,
              prompt: params.prompt,
              ...(params.agentId ? { agentId: params.agentId } : {}),
              ...(params.model !== undefined ? { model: params.model } : {}),
              ...(params.effort !== undefined ? { effort: params.effort } : {}),
              ...(params.mode !== undefined ? { mode: params.mode } : {}),
              ...(params.serviceTier !== undefined ? { serviceTier: params.serviceTier } : {}),
              ...(params.role !== undefined ? { role: params.role } : {}),
              worktree: params.worktree === true,
              ...(params.currentBranch ? { currentBranch: true as const } : {}),
              ...(params.repositories ? { repositories: params.repositories } : {}),
              ...(params.baseBranch !== undefined ? { baseBranch: params.baseBranch } : {}),
              ...(params.visibility ? { visibility: params.visibility } : {}),
              ...(params.retryOf ? { retryOf: params.retryOf } : {}),
              ...(params.after ? { after: params.after } : {}),
              ...(params.report === false ? { report: false as const } : {}),
              ...(params.fromFolderWork
                ? { parentSessionId: params.sourceSessionId }
                : { source: { kind: 'main', sessionId: params.sourceSessionId, hostId: null } }),
            },
            params.sourceSessionId,
            (ask) =>
              this.botTools.requestForDispatch(
                { sessionId: params.sourceSessionId, project: '' },
                {
                  ...ask,
                  level: params.fromFolderWork
                    ? this.bots.folderDispatchLevel(params.sourceSessionId)
                    : this.bots.mainDispatchLevel(params.botId, params.sourceSessionId),
                  reason: t('bot.work.startAsk', { title: params.title }),
                },
              ),
          )
          if (!started.ok) {
            return {
              requestId: '',
              sessionId: null,
              status: 'failed' as const,
              targetHostName: started.hostName,
              projectName: params.workspace ? '' : params.projectPath,
              branch: null,
              error: started.error,
              ...(started.code === 'invalid_params' ? { errorCode: 'invalid' as const } : {}),
            }
          }
          const req = started.request
          return {
            requestId: req.id,
            sessionId: req.sessionId,
            status: req.status,
            targetHostName: req.targetHostName,
            projectName: req.projectName,
            projectPath: req.projectPath,
            ...(req.workspace ? { workspace: true as const } : {}),
            branch: req.branch,
            worktree: req.worktree,
            error: req.error,
            waitsFor: req.waitsFor ?? null,
            ...(req.level ? { level: req.level } : {}),
            scopeLevel: req.scope.level,
            ...(req.requestedMode ? { requestedMode: req.requestedMode } : {}),
          }
        },
      },
      log,
      appVersion: options.appVersion,
    })
    const usageStore = options.usageWorker
      ? new UsageStore({
          file: path.join(options.userDataPath, 'state', 'usage.db'),
          createWorker: options.usageWorker,
          log,
          onChanged: () => this.usage.rowsChanged(),
          onProgress: (progress) => this.usage.progressed(progress),
          onStatus: (status) => this.usage.storeStatus(status),
        })
      : null
    this.usage = new UsageManager({
      store: usageStore,
      readers: options.usageReaders ?? LOG_READERS,
      addedAgents: options.settings.addedAgents.map((agent) => agent.id),
      fromComputer: options.settings.usage.fromComputer,
      disabledLogAgents: options.settings.usage.disabledLogAgents ?? [],
      customLogPaths: options.settings.usage.customLogPaths ?? {},
      agentOrder: () => this.settings.agentOrder,
      platform,
      home: options.homeDir ?? os.homedir(),
      env: async (agentId) => {
        await this.env.ready()
        const resolved = this.env.agentEnv(agentId)
        if (agentId !== 'antigravity') return resolved
        // 携带每个附加 Antigravity 账号的 agentId 与隔离目录，避免其日志被错归到主账号 antigravity。
        const extraHomes = this.settings.addedAgents
          .filter((agent) => harnessOf(agent.id) === 'antigravity')
          .map((agent) => ({ agentId: agent.id, home: agent.configDir }))
        if (extraHomes.length === 0) return resolved
        return { ...resolved, [AGY_EXTRA_HOMES_ENV]: JSON.stringify(extraHomes) }
      },
      isScratch: (folder) => this.scratch.contains(folder),
      worktreeProject: (folder) => this.sessions.worktreeProject(folder),
      pluginName: (pluginId) =>
        this.plugins.titleOf(pluginId, this.settings.locale) ?? t('plugins.removed'),
      log,
      changed: () => this.hub.broadcast({ type: 'usage.changed' }),
      status: (status) => this.hub.broadcast({ type: 'usage.status', status }),
      ...(options.usageTimings ? { timings: options.usageTimings } : {}),
    })
    const adaptersDir = harnessesFolder(options)
    this.agents = new AgentManager({
      catalog,
      platform,
      nodeRuntime: options.nodeRuntime,
      appVersion: options.appVersion,
      env: this.env,
      network,
      diagnostics: this.diagnostics,
      acpMessages: this.acpMessages,
      hiddenUsage: (agentId, turn, sessionId) =>
        this.usage.record(recordHidden(agentId, turn, sessionId, Date.now())),
      launcher: options.launcher ?? processLauncher(platform),
      settings: () => this.settings,
      toolPlugins: () => this.pluginHooks.wants('session.beforeTool'),
      reportsDir: path.join(options.userDataPath, 'agent-reports'),
      adaptersDir,
      sessionRouterPath: options.sessionRouterPath ?? null,
      clineHostPath: options.clineHostPath ?? null,
      claudeSettingsDir: flagSettingsFolder(options.userDataPath),
      providerRunsDir: privateRunsFolder(options.userDataPath),
      ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
      ...(options.detect ? { detect: options.detect } : {}),
      ...(options.protocols ? { protocols: options.protocols } : {}),
      ...(options.drivers ? { drivers: options.drivers } : {}),
      ...(options.agentTimings ? { timings: options.agentTimings } : {}),
      status: (status) => {
        this.hub.broadcast({ type: 'agent.status', status })
        this.limitsNoticed(status)
        this.routines.limitsChanged(status.id)
        this.tasks?.recheck()
        this.scheduleActivity()
      },
      removed: (agentId) => this.hub.broadcast({ type: 'agent.removed', agentId }),
      processes: (processes) => this.reportProcesses(processes),
      trees: this.trees,
      authCommands: (commands) => options.send({ type: 'host:auth-commands', commands }),
      remember: (file) => this.remembered.save(file),
      rememberUpdates: (file) => this.updates.save(file),
      rememberRegistry: (file) => this.registryListing.save(file),
      rememberManifest: (file) => this.harnessManifest.save(file),
      ...(options.userAgent ? { userAgent: options.userAgent } : {}),
      launchEnv: (agentId, env) => {
        const withSkills = this.marketSkills.launchEnv(agentId, env)
        const withEnvKeys = { ...withSkills, ...(this.agentEnvKeys[agentId] ?? {}) }
        return this.agentProviders
          ? this.agentProviders.launchEnv(agentId, withEnvKeys)
          : withEnvKeys
      },
      envKeyIsSet: (agentId, variable) =>
        typeof this.agentEnvKeys[agentId]?.[variable] === 'string',
      isOfficialDisabled: (agentId) => this.agentProviders?.isOfficialDisabled(agentId) ?? false,
      hasUsableBoundProvider: (agentId) => this.hasUsableBoundProviderFor(agentId),
      proxyHealth: this.proxyHealth,
    })
    const routineHooks: RoutineSessionHooksRef = { current: null }
    const taskHooks: TaskSessionHooksRef = { current: null }
    this.worktrees = new WorktreeManager({
      git: createWorktreeGit({
        exec: this.execRunner.exec,
        platform,
        homeDir: options.homeDir ?? os.homedir(),
        log,
      }),
      platform,
      settings: (projectPath) => this.projects.worktreeSettings(projectPath),
      root: () => this.settings.git.worktreeRoot,
      projectRepositories: async (projectPath) => {
        const record =
          this.projects.find(projectPath) ?? (await this.projects.matchRepository(projectPath))
        if (!record) return null
        const repositories = await this.projects.repositoriesOf(record)
        return {
          projectRoot: record.path,
          repositories: repositories
            .filter((repository) => repository.git && repository.missing !== true)
            .map((repository) => repository.path),
          ...(record.ignoreRepositories && record.ignoreRepositories.length > 0
            ? { ignoreRepositories: [...record.ignoreRepositories] }
            : {}),
        }
      },
      env: async () => {
        await this.env.ready()
        return this.env.agentEnv() as NodeJS.ProcessEnv
      },
      takenByPullRequest: (projectPath, branch) =>
        this.git?.branchPullRequests(projectPath).has(branch) ?? false,
      log,
    })
    this.idleRelease = new IdleRelease({
      platform,
      settings: () => this.settings.idleSessions,
      log: (level, message) => this.diagnostics.log(level, message),
      changed: () => {
        this.sessions.idleRulesChanged()
        this.hub.broadcast({ type: 'idleRelease.changed', state: this.idleRelease.state() })
      },
    })
    this.system = new SystemReader({
      platform,
      // The volumes that hold a project, the worktrees or Kettu's data.
      folders: () => [
        options.userDataPath,
        ...this.projects.paths(),
        ...(this.settings.git.worktreeRoot ? [this.settings.git.worktreeRoot] : []),
      ],
      onBattery: () => this.onBattery,
      log: (level, message) => this.diagnostics.log(level, message),
    })
    this.load = new LoadMonitor({
      source: {
        sample: () => this.system.sample(),
        read: (from, to) => this.system.read(from, to),
        forget: () => this.system.forget(),
      },
      send: (portIds, event) => this.hub.send(portIds, event),
      log: (level, message) => this.diagnostics.log(level, message),
    })
    this.protocolBridge = new ProtocolBridgeSupervisor({
      resolveHelper: () =>
        this.installProtocolBridge().catch((error: unknown) => {
          throw new Error(protocolBridgeReason(error))
        }),
      spawnHelper: options.spawnProtocolBridge,
      resolveProxy: async (url, agentId) => {
        try {
          return (await network.proxyFor(new URL(url), agentId as AgentId | undefined)).url
        } catch {
          return null
        }
      },
      log: (level, message) => this.diagnostics.log(level, message),
    })
    this.agentProviders = new AgentProviderManager({
      agents: {
        harnessOf: (agentId) => (this.agents.has(agentId) ? harnessOf(agentId) : null),
        nameOf: (agentId) => this.agents.name(agentId),
        envOf: (agentId) => this.env.agentEnv(agentId) as Env,
        configDirOf: (agentId) => this.agents.configFolder(agentId),
        listAgentIds: () => this.agents.ids(),
      },
      persistence: {
        read: (agentId) => this.agentProvidersData.agents[agentId] ?? { bindings: [] },
        write: async (agentId, config) => {
          this.agentProvidersData = {
            ...this.agentProvidersData,
            agents: {
              ...this.agentProvidersData.agents,
              [agentId]: config,
            },
          }
          this.agentProvidersStore.save(this.agentProvidersData)
        },
        readAll: () => ({ ...this.agentProvidersData.agents }),
      },
      platform,
      home,
      port: createHostProviderLibraryPort(this.providers, (listener) =>
        this.providerLibrary.onChange(listener),
      ),
      harnessHomes: path.join(options.userDataPath, 'harness-homes'),
      backups: new SealedConfigBackups({
        folder: path.join(options.userDataPath, 'provider-terminal-backups'),
        ledger: providerTerminalBackupsFile(options.userDataPath, log),
        log,
        key: () => this.backupKey,
        ensureKey: () => this.ensureBackupKey(),
      }),
      codexCatalogs: new CodexTerminalCatalogs({
        userDataPath: options.userDataPath,
        platform,
        programOf: (agentId) => this.agents.harnessProgram(agentId),
      }),
      bridge: this.protocolBridge,
      log: (level, message) => this.diagnostics.log(level, message),
      onChange: (agentId, config) => {
        this.agents.officialDisabledChanged(agentId, config.officialDisabled === true)
        this.hub.broadcast({ type: 'agentProviders.changed', agentId })
        this.routines?.limitsChanged(agentId)
      },
      onOpenCodeEnvChanged: (agentId) => this.agents.agentEnvChanged(agentId).catch(() => {}),
      onTerminalConfigChanged: (agentId, cleared) =>
        this.agents.terminalConfigChanged(agentId, cleared).catch(() => {}),
    })
    this.providerReferences = new ProviderReferences({
      providers: () => this.providerLibrary.list(),
      listComplete: () => this.providerLibrary.listComplete,
      trustList: () => this.providerLibrary.trustList(),
      allBound: () =>
        Object.values(this.agentProvidersData.agents).flatMap((config) =>
          (config?.bindings ?? []).map((binding) => binding.providerId),
        ),
      unbind: (providerId) => this.agentProviders.handleProviderRemoved(providerId),
      log: (message) => this.diagnostics.log('warn', message),
    })
    const claudeTranscriptCache = createClaudeTranscriptPathCache()
    this.importDiscovery = new SessionImportDiscoveryService({
      platform,
      home: options.homeDir ?? os.homedir(),
      env: async () => {
        await this.env.ready()
        return this.env.agentEnv('claude-code')
      },
      settings: () => this.settings,
      ownPids: () => new Set(this.agents.processes().map((entry) => entry.pid)),
      listAgents: () =>
        this.agents.statuses().map((status) => ({
          id: status.id,
          harnessId: harnessOf(status.id),
          disabled: status.disabled === true,
          configDir: this.agents.configFolder(status.id),
          protocolListSessions: status.capabilities.listSessions,
          protocolListAllSessions: status.capabilities.listAllSessions === true,
          protocolLoadSession: status.capabilities.loadSession,
          protocolResumeSession: status.capabilities.resumeSession,
        })),
      runningRuntime: (agentId) => this.agents.runtime(agentId) ?? null,
      ensureRuntime: (agentId) => this.agents.ensureReady(agentId),
      isProjectRegistered: (folderPath) => this.projects.find(folderPath) !== undefined,
      findImported: (lookup) => this.sessions.findImportedSession(lookup),
    })

    this.toolSets = new SessionToolSets({
      library: () => this.settings.marketplace,
      bot: (botId) => this.bots.toolFields(botId),
      botAbove: (record) => this.sessions.botAbove(record),
      ready: (serverId) => {
        const server = this.settings.marketplace.mcp.find((item) => item.id === serverId)
        const keys = this.marketKeys.get(serverId)
        return [
          this.marketConnections.view()[serverId]?.state ?? '',
          server ? missingSecrets(server, keys).length : '',
        ].join(':')
      },
    })
    this.sessions = new SessionManager({
      runsHeld: () => this.runsHeld(),
      platform,
      appVersion: options.appVersion,
      userDataPath: options.userDataPath,
      agents: this.agents,
      sessionStart: (sessionId) => this.sessionStart(sessionId),
      importDiscovery: this.importDiscovery,
      computerUseEnabled: () => this.settings.computerUse.enabled,
      agentProviders: this.agentProviders,
      providerUsed: (providerId) => {
        void this.providers.refreshBalances({ providerIds: [providerId] })
      },
      protocolBridge: this.protocolBridge,
      projects: this.projects,
      scratch: this.scratch,
      worktrees: this.worktrees,
      stepGit: createTaskGit(this.execRunner.exec),
      artifactAccount: () => this.artifacts.account(),
      onThreadHistoryChanged: (sessionId) => this.media.forgetSession(sessionId),
      onThreadEntry: (_sessionId, _agentId, entry) => {
        const installed = this.settings.marketplace.skills
        if (installed.length === 0) return
        const known = new Set(installed.map((skill) => skill.name))
        const used = extractUsedSkillNamesFromEntry(entry, known)
        if (used.length > 0) {
          void this.skillUsage.recordUsedByName(used, installed)
        }
      },
      artifactWrite: (sessionId, write) =>
        this.artifactWriters.streamed(sessionId, write.call, write.tool, write.json, write.phase),
      commentBatches: {
        turnStarted: (sessionId, batchId) =>
          this.artifacts.onCommentBatchTurnStarted(sessionId, batchId),
        turnEnded: (sessionId, batchIds) =>
          this.artifacts.onCommentBatchTurnEnded(sessionId, batchIds),
        dropped: (sessionId, batchId) => this.artifacts.onCommentBatchDropped(sessionId, batchId),
        queueChanged: (sessionId) => this.artifacts.onCommentBatchQueueChanged(sessionId),
      },
      file: sessionsFile(options.userDataPath, log),
      runningSessions: runningSessionsFile(options.userDataPath, log),
      returned: returnedFile(options.userDataPath, log),
      sends: sendsFile(options.userDataPath, log),
      projectMcp: new ProjectMcpAnswers(projectMcpFile(options.userDataPath, log)),
      projectHooks: new ProjectHooksAnswers(projectHooksFile(options.userDataPath, log)),
      onProjectConfigConsentsChanged: (change) =>
        this.hub.broadcast({ type: 'projectConfig.consentsChanged', ...change }),
      folderDeclared: async (cwd, agentId) => {
        // Grok loads a repository's own servers only where the user trusts it in Grok, by its
        // root. Kettu never grants that trust, which Grok would keep for good, so it runs the ones
        // the user allows, and none Grok starts itself in a repository the user trusted.
        const grokDeclared = async (agent: AgentId, folder: string): Promise<FolderDeclared> => {
          const root = (await projectRoots(folder, platform))[0] ?? folder
          const store = path.join(
            this.env.get('GROK_HOME', agent)?.trim() || path.join(home, '.grok'),
            'trusted_folders.toml',
          )
          const [atRoot, here, trusted] = await Promise.all([
            folderServers(root, platform),
            root === folder ? Promise.resolve([]) : folderServers(folder, platform),
            grokTrusted(store, folder, platform),
          ])
          const own = new Set(
            harnessProjectMcpPaths('grok', root, platform).map((file) =>
              path.relative(root, file.path),
            ),
          )
          const selfRun = new Set(
            trusted
              ? atRoot
                  .filter((server) => server.files.some((file) => own.has(file)))
                  .map((server) => server.digest)
              : [],
          )
          const seen = new Set(atRoot.map((server) => server.digest))
          const servers = [...atRoot, ...here.filter((server) => !seen.has(server.digest))]
          return {
            servers: servers.filter((server) => !selfRun.has(server.digest)),
            settings: null,
            harnessServers: [],
            harnessDigests: [],
            turnsOff: true,
          }
        }
        const codexConfigFile = (agent: AgentId): string | null =>
          mcpConfigPaths(
            platform,
            home,
            this.agents.mcpDiscoveryAgents().filter(({ id }) => id === agent),
            [],
            (name, of) => this.env.get(name, of),
            true,
          ).find((file) => file.layout === 'codex')?.path ?? null
        const harness = harnessOf(agentId)
        if (harness === 'grok') return grokDeclared(agentId, cwd)
        if (harness === 'gemini') {
          // Its own folder trust holds the folder; Kettu only keeps its `.env` from where it is
          // not trusted.
          const variable = (name: string) => this.env.get(name, agentId)
          const gemini = geminiConfigDir(home, variable, platform)
          const ownTrust = await geminiTrusted(
            {
              trustList: geminiTrustListPath(home, variable, platform),
              settings: path.join(gemini, 'settings.json'),
            },
            cwd,
            variable,
            platform,
          )
          return {
            servers: [],
            settings: null,
            harnessServers: [],
            harnessDigests: [],
            turnsOff: true,
            ownTrust,
          }
        }
        // The other harnesses start what their own files declare, so Kettu running them too
        // would start them twice.
        if (!FOLDER_HELD_HARNESSES.has(harness)) {
          return {
            servers: [],
            settings: null,
            harnessServers: [],
            harnessDigests: [],
            turnsOff: true,
            notice: await folderNotice(harness, cwd, platform),
          }
        }
        const codexConfig = harness === 'codex' ? codexConfigFile(agentId) : null
        const discovery = codexConfig ? await codexDiscovery(codexConfig, platform) : undefined
        const ownFiles =
          harness === 'codex'
            ? codexProjectMcpPaths(await projectRoots(cwd, platform, discovery?.markers), platform)
            : harnessProjectMcpPaths(harness, cwd, platform)
        const [servers, found, ownNames, untrusted] = await Promise.all([
          folderServers(cwd, platform),
          folderSettings(harness, cwd, platform, home, discovery),
          // Codex would start one Kettu cannot read or list too, so it turns off every name.
          harness === 'codex'
            ? readConfiguredMcpNames(ownFiles)
            : readOwnMcpServers(ownFiles).then((own) => own.map((server) => server.name)),
          codexConfig ? codexUntrusted(codexConfig, cwd, platform) : false,
        ])
        // What the user's own Codex keeps untrusted never loads, so there is nothing to ask.
        const settings = untrusted ? null : found
        const relative = new Set(
          ownFiles.map((file) => path.relative(cwd, file.path) || path.basename(file.path)),
        )
        return {
          servers,
          settings,
          harnessServers: ownNames,
          harnessDigests: servers
            .filter((server) => server.files.some((file) => relative.has(file)))
            .map((server) => server.digest),
          // OpenCode, Kilo Code, Kiro CLI and DevEco Code have no way to turn one of a folder's
          // servers off that Kettu checked.
          turnsOff: !['opencode', 'kilo', 'kiro', 'deveco'].includes(harness),
        }
      },
      trustGeminiFolder: async (agentId, cwd) => {
        const variable = (name: string) => this.env.get(name, agentId)
        const forcedEnv = geminiForcedUntrustedEnv(variable)
        if (forcedEnv) {
          throw new HostError(
            'invalid_params',
            `Gemini CLI folder trust is overridden by environment variable ${forcedEnv}.`,
          )
        }
        const trustList = geminiTrustListPath(home, variable, platform)
        return trustGeminiFolder(trustList, cwd, platform)
      },
      portOpen: (portId) => this.hub.has(portId),
      portDevice: (portId) => this.hub.deviceOf(portId),
      browserInUse: (id) =>
        browserInUse(this.sessions.browserSender(id), this.hub, this.browserRoutes.get(id)),
      hasOwnBrowser: options.hasMainBrowser === true,
      hasLocalPort: () => this.hub.hasLocalWindowPort(),
      threads: this.threads,
      agentFile: (sessionId, file) =>
        this.agentFiles.read(sessionId, file).then(
          (content) => (content.kind === 'text' ? content.text : null),
          (error: unknown) => {
            log('warn', `Could not read ${file}: ${(error as Error).message}`)
            return null
          },
        ),
      projectFile: (sessionId, file) =>
        this.sessionFiles.text(sessionId, file).catch((error: unknown) => {
          log('warn', `Could not read ${file}: ${(error as Error).message}`)
          return null
        }),
      reportsDir: path.join(options.userDataPath, 'agent-reports'),
      attachments: this.attachments,
      fileAccess: {
        isDesktopApp: options.isDesktopApp === true || options.hasMainBrowser === true,
        homeDir: options.homeDir ?? os.homedir(),
        probeFullDiskAccess: () => this.probeFileAccess(),
        copyProtectedPath: (sourcePath, sentDir) =>
          this.copyProtectedAttachmentViaMain(sourcePath, sentDir),
        removeSessionCopies: (sessionId) =>
          removeSessionAttachmentCopies(options.userDataPath, sessionId),
        stopped: (sessionId) => this.fileAccessTools.stopped(sessionId),
      },
      mcp: {
        servers: (sessionId, record, connection, suggests, plan = true) => {
          // Third-party custom providers on Claude Code often do not support Anthropic's Tool
          // Search `defer_loading` beta and fall back to eagerly declaring every MCP tool schema
          // on every turn. Use Kettu's compact `core` gateway listing for them so only core tools
          // are declared upfront while all remaining enabled Kettu tools stay reachable through
          // `call_kettu_tool`.
          const harness = harnessOf(record.agentId)
          const listing =
            record.provider && harness === 'claude-code'
              ? 'core'
              : this.agents.toolListing(record.agentId)
          const skills = this.marketSkills.loadsSkills(record.agentId)
          const geminiSchema = harness === 'antigravity' || harness === 'gemini'
          return this.agents.mcpServersByName(record.agentId)
            ? this.artifactService.folderServers(
                connection,
                record.projectPath,
                sessionId,
                listing,
                suggests,
                plan,
                skills,
                geminiSchema,
              )
            : this.artifactService.servers(
                sessionId,
                record.projectPath,
                listing,
                suggests,
                plan,
                skills,
                geminiSchema,
              )
        },
        directTools: (sessionId) => this.artifactService.directToolsForSession(sessionId),
        library: async (sessionId, record, connection, transports, taken, project, aside) => {
          const handed = new Map<string, McpHanded>()
          if (!aside) {
            this.mcpProblems.start(sessionId)
            this.sessionMcp.set(sessionId, handed)
            this.sessionToolNames.delete(sessionId)
          }
          const folder =
            record.worktree && record.worktree.removed !== 'branch'
              ? (record.worktree.cwd ?? record.worktree.path)
              : record.projectPath
          const declared = project.map((server) => this.projectServer(server, folder))
          const library = [...this.settings.marketplace.mcp, ...declared]
          if (library.length === 0) return []
          const realFolder = folder ? await realpath(folder).catch(() => null) : null
          const projects = [...new Set([folder, realFolder].filter((p): p is string => Boolean(p)))]
          const own = await sessionOwnMcp({
            platform,
            home,
            agents: this.agents
              .mcpDiscoveryAgents()
              .filter(({ id }) => id === record.agentId)
              .map((agent) => (record.configDir ? { ...agent, folder: record.configDir } : agent)),
            agentId: record.agentId,
            folder,
            projects,
            getEnv: (name, agent) => this.env.get(name, agent),
          })
          return libraryServers(library, this.routedKeys(), record.agentId, transports, {
            platform,
            taken,
            project: record.projectPath,
            handed: (server, name, how) => {
              handed.set(server.id, { name, how })
              if (how === 'own' && !aside) this.mcpProblems.ownRun(sessionId, server)
            },
            skipped: (server, why) => !aside && this.mcpProblems.skip(sessionId, server, why),
            ...own,
            holds: (server) => this.mcpProblems.holdsBack(sessionId, server),
            copies: (server, names) => !aside && this.mcpProblems.copy(sessionId, server, names),
            env: this.env.agentEnv(),
            node: options.nodeRuntime,
            carry: this.toolSets.carryOf(record),
            also: [
              // The project's own, which no Bot leaves out.
              ...declared.map((server) => server.id),
              ...(record.task ? (this.tasks.toolsOf(record.task)?.mcp ?? []) : []),
              ...(record.commandTools?.mcp ?? []),
            ],
            oauth: { access: (server) => this.marketConnections.access(server) },
            router: this.artifactService.routerAccess(
              sessionId,
              record.projectPath,
              this.agents.mcpServersByName(record.agentId) ? connection : null,
            ),
            bridge: this.mcpBridge,
            ...(this.agents.toolGateway(record.agentId)
              ? { gateway: { known: (server) => this.mcpRouter.knownTools(server) } }
              : {}),
            fellBack: (server, why) =>
              this.diagnostics.log(
                'warn',
                `MCP server ${server.name} for ${record.agentId}: ${why}`,
              ),
          })
        },
        extensionPrint: (record) => this.extensionPrint(record),
        toolNames: (sessionId) => this.toolNamesOf(sessionId),
        problems: (sessionId) => this.mcpProblems.of(sessionId),
        libraryPrint: (record) => {
          const also = [
            ...(record.task ? (this.tasks.toolsOf(record.task)?.mcp ?? []) : []),
            ...(record.commandTools?.mcp ?? []),
          ]
          const carry = this.toolSets.carryOf(record)
          const handed = this.settings.marketplace.mcp.filter((server) => {
            const named = server.on && (also.includes(server.name) || also.includes(server.id))
            return named || carriesTool('mcp', server, carry, record.agentId, record.projectPath)
          })
          return Object.fromEntries(
            handed.map((server) => [
              server.name,
              createHash('sha256')
                .update(
                  JSON.stringify([
                    server.spec,
                    runOf(server).mode === 'agent',
                    this.mcpProblems.outdated(record.id, server),
                  ]),
                )
                .digest('hex')
                .slice(0, 16),
            ]),
          )
        },
        detached: (sessionId) => {
          this.mcpProblems.detached(sessionId)
          this.artifactService.revoke(sessionId)
          this.artifacts.stopUsing(sessionId)
          this.computer?.forget(sessionId)
          this.computerRouter.forget(sessionId)
          this.fileAccessTools.sessionLeft(sessionId)
          this.browserSites.delete(sessionId)
          this.browserAsksInFlight.delete(sessionId)
          this.browserAskAnsweredPending.delete(sessionId)
        },
        hasConnected: (sessionId) => this.artifactService.hasSessionConnected(sessionId),
        given: (id) => givenTools(this.artifactService, this.sshVault, this, id),
        toolsChanged: (sessionId) => {
          void this.artifactService.notifySessionToolsChanged(sessionId)
        },
        guide: (agentId, suggests, plan = true, record, sessionId) => {
          const listing =
            record?.provider && harnessOf(agentId) === 'claude-code'
              ? 'core'
              : this.agents.toolListing(agentId)
          return this.artifactService.guidePrompt(
            this.marketSkills.loadsSkills(agentId),
            listing,
            suggests,
            plan,
            sessionId,
          )
        },
        builtinsOff: (sessionId) => this.artifactService.builtinsOff(sessionId),
        memoryDisabled: () => this.artifactService.isMemoryGroupDisabled(),
        memoryTools: (sessionId) => this.artifactService.memoryAccessFor(sessionId),
        turnEnded: (sessionId) => {
          this.emitCliSessionEvent({ hostId: null, sessionId, kind: 'turn_ended' })
          this.artifacts.stopUsing(sessionId)
          this.computer?.turnEnded(sessionId)
          this.computerRouter.turnEnded(sessionId)
          this.browserTurnEnded(sessionId)
          this.marketTools.turnEnded(sessionId)
          this.settingsTools.turnEnded(sessionId)
          this.routineTools.turnEnded(sessionId)
          this.mcpTools.turnEnded(sessionId)
          this.extensionTools.turnEnded(sessionId)
          this.botTools.turnEnded(sessionId)
          this.genuiTools.turnEnded(sessionId)
          this.decisionTools.turnEnded(sessionId)
          this.fileAccessTools.turnEnded(sessionId)
          this.sshTools.abortTurn(sessionId)
          if (this.deviceTurns.delete(sessionId)) {
            this.options.send({ type: 'host:device-turn-ended', sessionId })
          }
          if (this.terminalTurns.delete(sessionId)) {
            this.options.send({ type: 'host:terminal-turn-ended', sessionId })
          }
        },
      },
      botTools: this.toolSets,
      skills: (record, kettu) =>
        this.marketSkills.sessionOptions(
          record.agentId,
          kettu,
          [
            ...(record.task ? (this.tasks.toolsOf(record.task)?.skills ?? []) : []),
            ...(record.commandTools?.skills ?? []),
          ],
          this.toolSets.carryOf(record),
        ),
      toolSkills: (record) =>
        this.settings.mcp.kettu.off.includes(record.agentId)
          ? null
          : this.marketSkills.sessionSkills(
              record.agentId,
              [
                ...(record.task ? (this.tasks.toolsOf(record.task)?.skills ?? []) : []),
                ...(record.commandTools?.skills ?? []),
              ],
              this.toolSets.carryOf(record),
            ),
      roles: {
        resolve: (ref) => this.roles.resolve(ref),
        find: (ref) => this.roles.find(ref),
      },
      plugins: this.pluginHooks,
      commands: {
        expand: (text, own) => this.commands.expand(text, own),
        extra: (agentId, needs, of) => {
          const { skills, mcp } = this.settings.marketplace
          const carry = this.toolSets.carryOf(of)
          const kept = <T extends { id: string; name: string }>(list: readonly T[], name: string) =>
            list.find((item) => item.name === name || item.id === name)
          return {
            skills: needs.skills.filter((name) => {
              const skill = kept(skills, name)
              return !!skill && !carriesTool('skill', skill, carry, agentId)
            }),
            mcp: needs.mcp.filter((name) => {
              const server = kept(mcp, name)
              return !!server && !carriesTool('mcp', server, carry, agentId)
            }),
          }
        },
      },
      memory: this.memory,
      usage: this.usage,
      cacheTtl:
        options.cacheTtl ??
        claudeCacheTtl({
          platform,
          home: options.homeDir ?? os.homedir(),
          env: async () => {
            await this.env.ready()
            return this.env.agentEnv('claude-code')
          },
          transcriptCache: claudeTranscriptCache,
          log,
        }),
      subagentRecord: claudeSubagentRecord({
        platform,
        home: options.homeDir ?? os.homedir(),
        env: async () => {
          await this.env.ready()
          return this.env.agentEnv('claude-code')
        },
      }),
      modelRequests: byHarness(
        {
          'claude-code': claudeModelRequests({
            platform,
            home: options.homeDir ?? os.homedir(),
            env: async () => {
              await this.env.ready()
              return this.env.agentEnv('claude-code')
            },
          }),
          codex: codexModelRequests({
            home: options.homeDir ?? os.homedir(),
            env: async () => {
              await this.env.ready()
              return this.env.agentEnv('codex')
            },
          }),
          opencode: opencodeModelRequests({ sessions: (agentId) => this.agents.openCode(agentId) }),
          pi: piModelRequests({
            platform,
            home: options.homeDir ?? os.homedir(),
            env: async (agentId) => {
              await this.env.ready()
              return this.env.agentEnv(agentId)
            },
          }),
          omp: ompModelRequests({
            platform,
            home: options.homeDir ?? os.homedir(),
            env: async (agentId) => {
              await this.env.ready()
              return this.env.agentEnv(agentId)
            },
            memory: acpModelRequests(this.acpMessages),
            mask: createRedactor({ secrets: logSecrets }),
          }),
          cline: clineModelRequests({
            home: options.homeDir ?? os.homedir(),
            env: async () => {
              await this.env.ready()
              return this.env.agentEnv('cline')
            },
          }),
          antigravity: antigravityModelRequests({
            home: options.homeDir ?? os.homedir(),
            fallback: acpModelRequests(this.acpMessages),
          }),
        },
        acpModelRequests(this.acpMessages),
      ),
      outside:
        options.outside ??
        claudeOutside({
          platform,
          home: options.homeDir ?? os.homedir(),
          env: async () => {
            await this.env.ready()
            return this.env.agentEnv('claude-code')
          },
          piEnv: async (agentId) => {
            await this.env.ready()
            return this.env.agentEnv(agentId)
          },
          codexEnv: async (agentId) => {
            await this.env.ready()
            return this.env.agentEnv(agentId)
          },
          ownPids: () => new Set(this.agents.processes().map((entry) => entry.pid)),
          transcriptCache: claudeTranscriptCache,
          log,
        }),
      idleRelease: this.idleRelease,
      diagnostics: this.diagnostics,
      git: () => this.git,
      options: this.agentOptions,
      settings: () => this.settings,
      ...(options.sessionTimings ? { timings: options.sessionTimings } : {}),
      prepared: this.preparedRecords,
      settingsTargets: (agentId, folder) =>
        settingsTargets(
          agentId,
          folder,
          (name) => this.env.get(name, agentId),
          options.homeDir ?? os.homedir(),
          platform,
          this.agents.runningConfig(agentId)?.chosen ?? null,
        ),
      routine: routineHooks,
      botMainScope: (botId, agentId, sessionId) =>
        this.bots?.mainSessionScope(botId, agentId, sessionId) ?? null,
      botChatLevel: (botId, sessionId) => this.bots?.chatLevel(botId, sessionId) ?? null,
      botChatCeiling: (botId, sessionId) => this.bots?.chatCeiling(botId, sessionId) ?? 'full',
      botTurnCeiling: (sessionId, sender) => this.bots?.turnCeiling(sessionId, sender) ?? null,
      botChatName: (botId, sessionId) => this.bots?.chatName(botId, sessionId) ?? null,
      botChatAutoTitleEligible: (sessionId, botId) =>
        this.bots?.canAutoTitleChatSession(sessionId, botId) ?? false,
      onBotChatTitleChanged: (sessionId, title, source) => {
        void this.bots
          ?.syncChatTitleFromSession(sessionId, title, source)
          .catch((error: unknown) => {
            log(
              'warn',
              `Failed to sync auto-generated title for Bot chat ${sessionId}: ${String(error)}`,
            )
          })
      },
      botReadRoots: (botId, sessionId) => this.bots?.readRoots(botId, sessionId) ?? [],
      botWriteRoots: (botId, sessionId) => this.bots?.writeRoots(botId, sessionId) ?? [],
      botHasMcpToolGrant: (botId, server, tool) =>
        this.bots?.hasMcpToolGrant(botId, server, tool) ?? false,
      grantBotMcpTool: (botId, server, tool) =>
        this.bots?.grantMcpTool(botId, server, tool) ?? Promise.resolve(false),
      restoreBotChat: (sessionId) =>
        this.bots?.restoreChatBySession(sessionId) ?? Promise.resolve(false),
      onBotChatArchived: (sessionId) =>
        this.bots?.syncChatArchivedFromSession(sessionId) ?? Promise.resolve(false),
      botMainContext: (botId, sessionId, options) =>
        this.bots?.mainContextPreamble(botId, sessionId, options) ?? Promise.resolve(null),
      botWorkContext: (botId, sessionId) =>
        this.bots?.workContext(botId, sessionId) ?? Promise.resolve(null),
      botMentionTargets: (sessionId, handles) =>
        this.bots?.mentionTargetsForSession(sessionId, handles) ?? Promise.resolve([]),
      sshOutcomeOwed: (sessionId) => this.sshTools.owesOutcome(sessionId),
      turnStopped: (sessionId) => this.sshTools.turnStopped(sessionId),
      botMainHasActiveWork: (sessionId) =>
        this.bots?.hasActiveWorkForMainSession(sessionId) ?? false,
      botMainServingHandoff: (sessionId) => this.bots?.isMainServingHandoff(sessionId) ?? false,
      botMainReportedWorkSessions: (sessionId) =>
        this.bots?.settledWorkSessionsForSession(sessionId) ?? [],
      botPaused: (botId) => this.bots?.isPaused(botId) ?? false,
      botWorkHasActiveRequest: (sessionId) =>
        this.bots?.hasActiveRequestForWorkSession(sessionId) ?? false,
      botWorkHasUnfinishedRequest: (sessionId) =>
        this.bots?.hasUnfinishedRequestForWorkSession(sessionId) ?? false,
      botWorkSuperseded: (sessionId) => this.bots?.isWorkSessionSuperseded(sessionId) ?? false,
      botWorkReportsTo: (workSessionId, callerSessionId) =>
        this.bots?.reportsWorkSessionTo(null, workSessionId, callerSessionId) ?? false,
      botWorkFrom: (bot, level) => this.bots?.workFrom(bot, level) ?? null,
      botWorkPermission: (sessionId) =>
        this.bots?.workPermissionForSession(null, sessionId) ?? null,
      sessionInUse: (sessionId) =>
        this.agentInbox.hasOpenFor(sessionId) ||
        this.dispatcher.hasOpenDispatchFrom(sessionId) ||
        this.tasks.hasOpenTaskOf(sessionId) ||
        this.bots.hasOpenWorkFrom(sessionId),
      terminalsOpen: (sessionId) => this.terminalsOpen(sessionId),
      workflowStepActive: (sessionId) => this.tasks?.isActiveStepSession(sessionId) ?? false,
      botWorkPermissionRequested: (snapshot) => {
        void this.bots?.onWorkPermissionRequested(snapshot).catch((error: unknown) => {
          log(
            'warn',
            `Failed to handle Bot work permission ${snapshot.requestId}: ${String(error)}`,
          )
        })
      },
      botChatFileSent: (sessionId, name, bytes, mimeType) => {
        void this.bots?.keepSentFile(sessionId, name, bytes, mimeType)
      },
      botWorkPermissionSettled: (workSessionId, requestId, result) => {
        void this.bots
          ?.onWorkPermissionSettled(workSessionId, requestId, result)
          .catch((error: unknown) => {
            log('warn', `Failed to settle Bot work permission ${requestId}: ${String(error)}`)
          })
      },
      botWorkRequestAnswered: (mainSessionId, requestId, answer, device) =>
        this.bots.answerEscalatedWorkRequest(mainSessionId, requestId, answer, device),
      botDefaultWorkVisibility: (botId) => this.bots?.defaultWorkVisibility(botId) ?? 'bot_private',
      onBotWorkVisibilityChanged: (workSessionId, visibility) => {
        this.bots?.onWorkVisibilityChanged(workSessionId, visibility)
      },
      botWorkComputerAppRequested: (info) => {
        void this.bots?.onWorkComputerAppRequested(info).catch((error: unknown) => {
          log(
            'warn',
            `Failed to escalate Bot work Computer Use app request ${info.requestId}: ${String(error)}`,
          )
        })
      },
      botWorkComputerSetupRequested: (info) => {
        void this.bots?.onWorkComputerSetupRequested(info).catch((error: unknown) => {
          log(
            'warn',
            `Failed to escalate Bot work Computer Use setup request ${info.requestId}: ${String(error)}`,
          )
        })
      },
      botWorkComputerRequestSettled: (workSessionId, key) => {
        this.bots?.onWorkComputerRequestSettled(workSessionId, key)
      },
      showingPorts: (sessionId) => this.bots?.showingPortsForMainSession(sessionId) ?? [],
      onUserPrompt: (sessionId) => this.bots?.onMainUserMessage(sessionId),
      onBotWorkActivity: (sessionId, kind) => this.bots?.onLocalSessionActivity(sessionId, kind),
      task: taskHooks,
      cards: {
        waiting: (sessionId) => this.workflowSuggestions.waitingCount(sessionId),
        turnStarted: (sessionId) => void this.workflowSuggestions.turnStarted(sessionId),
      },
      agentInbox: {
        hasTurnItem: (sessionId, turnId, kinds) =>
          this.agentInbox.hasTurnItem(sessionId, turnId, kinds),
        add: (input) => {
          this.agentInbox.add(input)
        },
        blobHashesForSession: (sessionId) => this.agentInbox.blobHashesForSession(sessionId),
        resolveOpenForSessions: (sessionIds, options) => {
          this.agentInbox.resolveOpenForSessions(sessionIds, options)
        },
        removeForSessions: (sessionIds) => {
          this.agentInbox.removeForSessions(sessionIds)
        },
      },
      events: {
        patches: (counted, portIds, legacy) => {
          const batch = { ...counted, epoch: this.epoch }
          if (!legacy) {
            this.hub.send(portIds, { type: 'session.patches', batch })
            return
          }
          const modern: string[] = []
          const older: string[] = []
          for (const portId of portIds) {
            const device = this.hub.deviceOf(portId)
            // 本地桌面窗口（device === null）与已协商 `tool-output-append` 的设备接收增量补丁；
            // 未声明该能力的旧设备透明降级为完整 `entry.update`。
            if (!device || device.toolOutputAppend) modern.push(portId)
            else older.push(portId)
          }
          if (modern.length > 0) this.hub.send(modern, { type: 'session.patches', batch })
          if (older.length > 0) {
            const downgraded = { ...legacy(), epoch: this.epoch }
            this.hub.send(older, { type: 'session.patches', batch: downgraded })
          }
        },
        summary: (summary, portIds, rev) => {
          const event: HostEvent =
            rev !== undefined
              ? { type: 'session.summary', summary, rev }
              : { type: 'session.summary', summary }
          if (portIds) {
            this.hub.send(portIds, event)
            return
          }
          this.hub.broadcast(event)
          this.reminders.store.sessionsChanged()
          this.emitCliSessionEvent({ hostId: null, sessionId: summary.id, kind: 'update' })
          if (summary.scratch || summary.worktree) this.sendFolders()
          this.scheduleActivity()
          void this.bots.onLocalSessionUpdate({
            sessionId: summary.id,
            ...workStateOf(summary),
            ...(summary.directPermissionCount !== undefined
              ? { directPermissionCount: summary.directPermissionCount }
              : {}),
            branch: summary.branch,
            archivedAt: summary.archivedAt,
            origin: summary.origin,
            interrupted: summary.interrupted ?? null,
            worker: workerOfSummary(summary),
          })
          this.syncBotWorking()
        },
        removed: (sessionId, rev, prepared) => {
          if (prepared) {
            this.hub.broadcast({ type: 'session.removed', sessionId, prepared: true })
            return
          }
          const event: HostEvent =
            rev !== undefined
              ? { type: 'session.removed', sessionId, rev }
              : { type: 'session.removed', sessionId }
          this.browserTabs.removeSessions([sessionId])
          this.browserRoutes.removeSessions([sessionId])
          this.bots.clearTemporaryGrantsForSession(sessionId)
          this.sshTools.cleanupSession(sessionId)
          void this.bots.onMainSessionRemoved(sessionId)
          void this.bots.onLocalSessionRemoved(sessionId)
          this.hub.broadcast(event)
          if (!this.sessions.has(sessionId)) this.reminders.store.sessionRemoved(sessionId)
          this.emitCliSessionEvent({ hostId: null, sessionId, kind: 'removed' })
          this.sendFolders()
          this.scheduleActivity()
        },
        ended: (sessionIds) => {
          this.browserTabs.removeSessions(sessionIds)
          this.browserRoutes.removeSessions(sessionIds)
          for (const sid of sessionIds) {
            this.bots.clearTemporaryGrantsForSession(sid)
            this.sshTools.cleanupSession(sid)
          }
          this.htmlPreviews.end(sessionIds)
          options.send({ type: 'host:sessions-ended', sessionIds })
        },
        returned: (sessionId, portIds) => {
          if (portIds) this.hub.send(portIds, { type: 'session.returned', sessionId })
          else this.hub.broadcast({ type: 'session.returned', sessionId })
        },
        returnedCleared: (sessionId, match) => {
          this.hub.broadcast({
            type: 'session.returnedCleared',
            sessionId,
            ...(match?.text !== undefined ? { text: match.text } : {}),
            ...(match?.attachmentIds !== undefined ? { attachmentIds: match.attachmentIds } : {}),
          })
        },
        viewers: (sessionId, showing, to) => {
          for (const portId of to) {
            const viewers = this.hub.viewers(showing, portId)
            this.hub.send([portId], { type: 'session.viewers', sessionId, viewers })
          }
        },
        attention: (sessionId, kind, title, body, request, facts, meta) => {
          if (kind === 'error') this.sessionFailed(sessionId)
          const agentId = this.sessions.has(sessionId)
            ? this.sessions.summary(sessionId).agentId
            : undefined
          if (kind !== 'turn-ended' && this.pluginHooks.wants('session.needsUser')) {
            this.pluginHooks.emit('session.needsUser', this.sessions.summary(sessionId), {
              reason: kind,
            })
          }
          // Bot work sessions (`bot_work`) stay silent on turn-ended/error unless opted in;
          // a Bot's chats and opted-in work still obey the Bot's own notification switches.
          const bot = this.sessions.botRefOf(sessionId)
          const isBotWork = this.sessions.isBotWork(sessionId) || bot?.role === 'work'
          if (
            shouldSuppressBotWorkAttention(
              kind,
              isBotWork,
              this.settings.botWorkNotifications === true,
            )
          ) {
            return
          }
          const moment =
            kind === 'turn-ended'
              ? 'done'
              : kind === 'error'
                ? 'failed'
                : kind === 'permission'
                  ? 'waiting'
                  : null
          if (bot && moment && !this.bots.notifies(bot.botId, moment)) return
          this.attend(
            {
              type: 'host:attention',
              sessionId,
              kind,
              ...(agentId ? { agentId } : {}),
              ...(meta?.changedFiles ? { changedFiles: meta.changedFiles } : {}),
              ...(meta?.backgroundTasks ? { backgroundTasks: meta.backgroundTasks } : {}),
              ...(meta?.soundScenario ? { soundScenario: meta.soundScenario } : {}),
              ...(meta?.parts ? { parts: meta.parts } : {}),
              title,
              body,
              ...(request?.allow
                ? { allowOnce: { requestId: request.id, optionId: request.allow.optionId } }
                : {}),
              ...(request ? { request } : {}),
              front: this.front(sessionId),
            },
            facts,
          )
        },
        badge: (count) => options.send({ type: 'host:badge', count }),
        waiting: (sessions) => {
          options.send({ type: 'host:waiting', sessions })
          this.scheduleActivity()
        },
        seen: (sessionId) => {
          options.send({ type: 'host:seen', sessionId })
          this.scheduleActivity()
          void this.bots.onSessionSeen(sessionId)
        },
        viewed: (sessionId) => {
          void this.bots.onSessionViewed(sessionId)
          void runViewed(this.routines, this.sessions, sessionId)
        },
        busy: (counts) => options.send({ type: 'host:busy-changed', ...counts }),
        subagentEnded: () => options.send({ type: 'host:sound', scenario: 'subtask' }),
        completed: () => void this.star.turnCompleted(),
      },
    })
    // Watch every state file under userDataPath so ENOSPC on sessions.json, agent-processes.json,
    // and other host files surfaces the same disk-full warning as threads.db.
    this.stopStorageWatch = observeStorageWrites(options.userDataPath, (outcome) => {
      if (outcome.ok) this.sessions.noteDiskWriteSucceeded(outcome.file)
      else if (isDiskFullError(outcome.error)) this.sessions.reportDiskFull(outcome.file)
    })
    this.routines = new RoutinesManager({
      runsHeld: () => this.runsHeld(),
      userDataPath: options.userDataPath,
      file: routinesFile(options.userDataPath, log),
      threads: this.threads,
      sessions: routineSessions(this.sessions, () => this.env.ready()),
      agents: {
        limits: (agentId) => this.agents.limitsOf(agentId),
        modelOption: (agentId) =>
          this.toolAgentOptions(agentId)?.config.find((option) => option.category === 'model'),
        readLimits: (agentId) => this.agents.refreshLimits(agentId),
        name: (agentId) => this.agents.name(agentId),
        isOfficialDisabled: (agentId) => this.agentProviders?.isOfficialDisabled(agentId) ?? false,
        added: () => this.settings.addedAgents,
      },
      bots: routineBots(() => this.bots),
      log,
      platform,
      resolveProject: (value) => this.projects.resolveDirectory(value),
      timings: options.routineTimings,
      ...(options.routineClock ? { clock: options.routineClock } : {}),
      limitView: () => this.settings.usage.limits ?? 'used',
      events: {
        changed: (routine) => {
          this.broadcast({ type: 'routine.changed', routine })
          this.sessions.refreshRoutineTitles(routine.id)
        },
        removed: (routineId) => {
          this.broadcast({ type: 'routine.removed', routineId })
          this.sessions.refreshRoutineTitles(routineId)
        },
        run: (run) => this.broadcast({ type: 'routine.run', run }),
        working: (working) => options.send({ type: 'host:routines-working', working }),
        attention: (kind, sessionId, title, body, full) => {
          const front = this.front(sessionId)
          this.attend({ type: 'host:attention', sessionId, kind, title, body, front }, null, full)
        },
        paused: (agentId, title, body) =>
          this.attend({ type: 'host:attention', kind: 'routine-paused', agentId, title, body }),
      },
    })
    this.userSends = new BotWorkUserSends(this.sessions, {
      rearmForRework: (...args) => this.bots.rearmForRework(...args),
    })
    this.terminalRuns = new TerminalRuns({
      runsHeld: () => this.runsHeld(),
      sessions: this.sessions,
      projects: this.projects,
      agents: this.agents,
      userSends: this.userSends,
      terminalCall: (call) => this.terminalCall(call),
    })
    const botRecords = this.threads
    this.bots = new BotManager({
      runsHeld: () => this.folderChange.held,
      userDataPath: options.userDataPath,
      sshAccessChanged: () => this.sshTools.botAccess.changed(),
      ...(botRecords
        ? {
            records: {
              call: (name, params) => botRecords.bots(name, params),
            } satisfies BotRecordStore,
          }
        : {}),
      platform,
      homeDir: options.homeDir ?? os.homedir(),
      git: this.execRunner.exec,
      hostName: () => this.localHostName(),
      locale: () => this.settings.locale,
      settings: () => this.settings,
      projects: () => this.projects.list(),
      projectsScanned: () => this.projects.listScanned(),
      addProject: (folderPath) => this.projects.add(folderPath),
      removeProject: async (projectPath) => {
        const record = this.projects.findPrimary(projectPath)
        if (record) await this.dropProject(record)
        return record !== undefined
      },
      agents: () => this.agents.statuses(),
      agentOptions: (agentId) => this.agentOptions.get(agentId),
      refreshAgentLimits: (agentId) =>
        this.agents.refreshLimits(agentId, { skipCooldown: true, probePlan: false }),
      isOfficialDisabled: (agentId) => this.agentProviders?.isOfficialDisabled(agentId) ?? false,
      hasProviderBinding: (agentId, providerId) =>
        this.agentProviders?.getConfig(agentId).bindings.some((b) => b.providerId === providerId) ??
        true,
      sessions: {
        createMainSession: (params) => this.sessions.createBotMainSession(params),
        prepareMainSession: (params, portId) => this.sessions.prepareBotMainSession(params, portId),
        discardPreparedBotSession: (botId, portId, preparedId) =>
          this.sessions.discardPreparedBotSession(botId, portId, preparedId),
        dropPreparedForBot: (botId) => this.sessions.dropPreparedForBot(botId),
        listCommands: (params) => this.sessions.listCommandsForFolder(params),
        holdOpening: (sessionId) => this.sessions.holdBotMainOpening(sessionId),
        releaseOpeningHold: (sessionId) => this.sessions.releaseBotMainOpening(sessionId),
        botMainSessions: (botId) => this.sessions.botMainSessions(botId),
        chatSessionState: (sessionId, botId) => this.sessions.botChatState(sessionId, botId),
        restoreBotChat: (sessionId) => this.sessions.restoreBotChat(sessionId),
        setBotChatLevel: (sessionId, level) => this.sessions.setBotChatLevel(sessionId, level),
        capBotChat: (sessionId) => this.sessions.capBotChat(sessionId),
        lowerBotWork: (sessionId, level) => this.sessions.lowerBotWork(sessionId, level),
        sessionTitle: (sessionId) =>
          this.sessions.has(sessionId) ? this.sessions.summary(sessionId).title : null,
        renameSession: (sessionId, title) => this.sessions.rename(sessionId, title),
        botToolsChanged: () => this.sessions.botToolsChanged(),
        createWorkSession: async (params) => {
          if (params.worktree || params.level !== 'read') await this.env.ready()
          return this.sessions.createBotWorkSession(params)
        },
        workAsked: (requestId, sessionId) =>
          this.sessions.followedBrowser.workStarted(requestId, { sessionId }),
        sendMessage: async (sessionId, content, options) => {
          const { portId, device, ...queueOptions } = options ?? {}
          await this.sessions.queue(
            sessionId,
            content,
            portId,
            device,
            undefined,
            Object.keys(queueOptions).length > 0 ? queueOptions : undefined,
          )
        },
        sendFromTool: (sessionId, text, from, now) =>
          this.sessions.sendFromTool(sessionId, text, from, now),
        markBotContextDirty: (sessionId) => this.sessions.markBotContextDirty(sessionId),
        starterRank: (sessionId) =>
          this.sessions.has(sessionId) ? this.sessions.starterRank(sessionId) : null,
        pluginCeiling: (id, agentId) => this.sessions.steering.ceiling(id, agentId, null),
        botRefOf: (sessionId) => this.sessions.botRefOf(sessionId),
        syncBotModelOptions: (sessionId, changes) =>
          this.sessions.syncBotModelOptions(sessionId, changes),
        addNotice: (sessionId, notice) => this.sessions.addBotNotice(sessionId, notice),
        addBotEvent: (sessionId, event) => this.sessions.addBotEvent(sessionId, event),
        refreshRelease: (sessionId) => this.sessions.refreshSessionRelease(sessionId),
        readLatestReply: (sessionId) => this.sessions.lastReply(sessionId),
        chatTurn: (sessionId) => this.sessions.chatTurn(sessionId),
        endedEmpty: (sessionId) => this.sessions.endedEmpty(sessionId),
        turnLevel: (sessionId) => this.sessions.turnLevel(sessionId),
        turnOrigin: (sessionId) => this.sessions.turnOrigin(sessionId),
        turnRole: (sessionId) => this.sessions.turnRole(sessionId),
        addChannelReplyEntry: (sessionId, draft) =>
          this.sessions.addBotChannelReplyEntry(sessionId, draft),
        updateChannelReplyEntry: (sessionId, entryId, changes) =>
          this.sessions.updateBotChannelReplyEntry(sessionId, entryId, changes),
        routineResults: async (sessionId) =>
          resultsSinceMessage((await this.sessions.snapshot(sessionId)).entries),
        botChatIdOf: (sessionId) => this.sessions.botChatIdOf(sessionId),
        folderOf: (sessionId) => this.sessions.folderOf(sessionId),
        archiveSession: (sessionId) => this.sessions.archive(sessionId, true),
        resolveWorkAutoInbox: (sessionIds, options) => {
          this.agentInbox.resolveOpenForSessions(sessionIds, {
            kinds: ['report', 'failed'],
            autoGeneratedOnly: true,
            ...(options ? { label: options.label, outcome: options.outcome } : {}),
          })
        },
        deleteSession: async (sessionId) => {
          await this.sessions.delete(sessionId)
          this.options.send({ type: 'host:media-revoke', sessionId })
        },
        cancelSession: (sessionId) => this.sessions.cancel(sessionId),
        cancelContinue: async (sessionId) => {
          if (this.sessions.has(sessionId)) await this.sessions.cancelContinue(sessionId)
        },
        stopSession: async (sessionId) => {
          await this.sessions.stopFromTool(sessionId)
        },
        deliverReport: (sessionId, text, from) =>
          this.sessions.deliverBotReport(sessionId, text, from),
        showReport: (sessionId, text, from) => this.sessions.showBotReport(sessionId, text, from),
        dropPendingReports: (sessionId, stoppedSessionIds, hostId) =>
          this.sessions.dropPendingReports(sessionId, new Set(stoppedSessionIds), hostId ?? null),
        deleteBotSessions: async (botId) => {
          const deleted = await this.sessions.deleteBotSessions(botId)
          for (const sessionId of deleted) {
            this.options.send({ type: 'host:media-revoke', sessionId })
          }
          return deleted
        },
        deleteBotWorkSession: async (sessionId) => {
          await this.sessions.deleteBotWorkSession(sessionId)
          this.options.send({ type: 'host:media-revoke', sessionId })
        },
        isWorkSessionActive: (sessionId) => this.sessions.isWorkSessionActive(sessionId),
        hasRunningWork: (sessionId) => this.sessions.runningWork([sessionId]).length > 0,
        spaceHold: (botId, folders) => spaceHold(this.sessions, botId, folders, platform),
        syncBotIdentity: (botId, identity) => {
          this.sessions.syncBotIdentity(botId, identity)
        },
        movedChats: () => this.sessions.movedChats,
        rebindBotSessionsHome: async (botId, hostId, leaving) => {
          const deleted = await this.sessions.rebindBotSessionsHome(botId, hostId, leaving)
          for (const sessionId of deleted) {
            this.options.send({ type: 'host:media-revoke', sessionId })
          }
          return deleted
        },
        releaseBotSessions: async (botId, spaceDir) => {
          const deleted = await this.sessions.releaseBotSessions(botId, spaceDir)
          for (const sessionId of deleted) {
            this.options.send({ type: 'host:media-revoke', sessionId })
          }
          return deleted
        },
        botChatTurns: (botId) => this.sessions.botChatTurns(botId),
        detachSession: (sessionId) => this.sessions.detachSession(sessionId),
        cameThroughChannel: (sessionId) => this.sessions.cameThroughChannel(sessionId),
        copyBotWorkSession: (sessionId) => this.sessions.copyBotWorkSession(sessionId),
        addBotWorkRequestEntry: (mainSessionId, entry) =>
          this.sessions.addBotWorkRequestEntry(mainSessionId, entry),
        settleBotWorkRequestEntry: (mainSessionId, requestId, result) =>
          this.sessions.settleBotWorkRequestEntry(mainSessionId, requestId, result),
        mirrorComputerAppToBotMain: (
          mainSessionId,
          requestId,
          app,
          workSessionId,
          workSessionTitle,
        ) =>
          this.sessions.mirrorComputerAppToBotMain(
            mainSessionId,
            requestId,
            app,
            workSessionId,
            workSessionTitle,
          ),
        mirrorComputerSetupToBotMain: (
          mainSessionId,
          requestId,
          steps,
          workSessionId,
          workSessionTitle,
        ) =>
          this.sessions.mirrorComputerSetupToBotMain(
            mainSessionId,
            requestId,
            steps,
            workSessionId,
            workSessionTitle,
          ),
        respondWorkPermission: (workSessionId, requestId, answer, device) =>
          this.sessions.respondFromBot(workSessionId, requestId, answer, device),
        pendingWorkPermissions: (workSessionId) =>
          this.sessions.pendingWorkPermissions(workSessionId),
        countBotWorkSessions: (botId) => this.sessions.countBotWorkSessions(botId),
        countBotMainSessions: (botId) => this.sessions.countBotMainSessions(botId),
        isBotMainNonEmpty: (sessionId) => this.sessions.isBotMainNonEmpty(sessionId),
        hasActiveMainSession: (sessionId, botId) => {
          if (!this.sessions.has(sessionId)) return false
          const summary = this.sessions.summary(sessionId)
          return (
            summary.origin === 'bot_main' &&
            summary.archivedAt === null &&
            summary.bot?.botId === botId
          )
        },
        isSessionRunning: (sessionId) => this.sessions.isSessionWorking(sessionId),
        isMarkedUnread: (sessionId) => this.sessions.isMarkedUnread(sessionId),
        workActivity: (sessionId) => this.sessions.workActivity(sessionId),
        sessionHoldReason: (sessionId) => this.sessions.sessionHoldReason(sessionId),
        isSessionWaiting: (sessionId) => this.sessions.isSessionWaiting(sessionId),
        isChatDirectlyWaiting: (sessionId) => this.sessions.isChatDirectlyWaiting(sessionId),
        ...this.sessions.runningTurns.forBots,
        workState: (sessionId) => {
          if (!this.sessions.has(sessionId)) return null
          const summary = this.sessions.summary(sessionId)
          return {
            ...workStateOf(summary),
            ...workerOfSummary(summary),
            ...(summary.botOutsideOnly ? { outsideOnly: true as const } : {}),
            ...(summary.archivedAt !== null ? { archivedAt: summary.archivedAt } : {}),
            ...(summary.pinnedAt !== null ? { pinnedAt: summary.pinnedAt } : {}),
            ...(summary.interrupted ? { interrupted: summary.interrupted } : {}),
          }
        },
        isSessionInFront: (sessionId) => this.sessions.showing(sessionId).length > 0,
        shownChanged: (sessionId) => this.sessions.syncShown(sessionId),
        markRead: (sessionId) => this.sessions.noteSeen(sessionId),
        opened: (sessionId) => this.sessions.noteOpened(sessionId),
        messaged: (sessionId) => this.sessions.dropUnreadMark(sessionId),
        countWorkingSessions: () => this.sessions.countWorkingSessions(),
        upsertReceiptJob: (sessionId, botId, job) =>
          this.sessions.upsertBotReceiptJob(sessionId, botId, job),
        upsertRequestCard: (sessionId, draft, adds) =>
          this.sessions.upsertBotRequestCard(sessionId, draft, adds),
        pendingTargetAsks: (botId) => this.sessions.pendingBotTargetAsks(botId),
        botWorkChange: (sessionId) => this.sessions.botWorkChange(sessionId),
        worktreeState: (sessionId) => this.sessions.worktreeState(sessionId),
        isBotWorktreeMerged: (sessionId) => this.sessions.isBotWorktreeMerged(sessionId),
        removeBotWorktree: (sessionId, why, options) =>
          this.sessions.removeBotWorktree(sessionId, why, options),
        addHandoffEntry: (sessionId, params) => this.sessions.addBotHandoffEntry(sessionId, params),
        updateHandoffEntry: (sessionId, entryId, changes) =>
          this.sessions.updateBotHandoffEntry(sessionId, entryId, changes),
      },
      channelPlugins: {
        installedChannels: () => this.plugins.botChannels(),
        deliver: async (pluginId, trigger, event, payload) => {
          await this.readyPluginHost.activate(pluginId, trigger)
          await this.pluginHost.deliverEvent(pluginId, event, payload)
        },
        hook: async (pluginId, trigger, event, payload) => {
          await this.readyPluginHost.activate(pluginId, trigger)
          return this.pluginHost.hook(pluginId, event, payload, 'call')
        },
        hookReply: async (pluginId, trigger, event, payload, deadline = 'call') => {
          await this.readyPluginHost.activate(pluginId, trigger)
          return this.pluginHost.hookReply(pluginId, event, payload, deadline)
        },
        lendFiles: (pluginId, files, use) => this.outboundFiles.lend(pluginId, files, use),
      },
      remote: (call) => this.botRemoteCall(call),
      onRemoteEventsNeeded: (needed) =>
        this.options.send({ type: 'host:bot-remote-events', needed }),
      memoryCount: async (botId) =>
        (await this.memory.list({ layer: 'bot', botId }).catch(() => [])).length,
      memoryIndex: (botId, sessionId) =>
        this.memory.botEnabled && !this.artifactService.isMemoryGroupDisabled()
          ? this.memory.botIndex(
              botId,
              this.artifactService.memoryAccessFor(sessionId ?? null) ?? true,
            )
          : Promise.resolve(''),
      globalMemoryEnabled: () => this.memory.enabled,
      fetchProject: async (projectPath) => {
        await this.git?.fetch(projectPath)
      },
      revealPath: (targetPath, isDirectory) => this.revealPath(targetPath, isDirectory),
      media: (real, info) => this.media.grantFile(real, info, null, true),
      describeMedia: (real, info) => this.media.describe(real, info, true),
      emit: (event) => this.broadcast(event),
      memoryDir: (botId) => this.memory.botFolder(botId),
      disableRoutines: (botId) => this.routines.disableForBot(botId),
      toolsGiven: (items) => botLibrary.given(items),
      releaseTools: (items, others) => botLibrary.released(items, others),
      routineReportPolicy: (routineId) => this.routines.reportPolicyOf(routineId),
      notify: ({ mainSessionId, title, body }) =>
        this.attend({
          type: 'host:attention',
          sessionId: mainSessionId,
          kind: 'turn-ended',
          soundScenario: 'bot',
          title,
          body,
          front: this.front(mainSessionId),
        }),
      channelCredentials: {
        loaded: () => this.botChannelSecretsLoaded,
        get: (connectionId) =>
          Object.hasOwn(this.botChannelSecrets, connectionId)
            ? this.botChannelSecrets[connectionId]!
            : null,
        set: (connectionId, values) => this.askBotChannelSecret(connectionId, values),
      },
      legacyChannelSettings: {
        read: (pluginId, fields) => {
          if (!this.pluginSecretsLoaded) return null
          const secrets = this.pluginSecrets[pluginId] ?? {}
          const plain = this.plugins.storedValues(pluginId)
          const out: Record<string, string> = {}
          for (const field of fields) {
            const value = field.type === 'secret' ? secrets[field.key] : plain[field.key]
            if (typeof value === 'string' && value.trim() !== '') out[field.key] = value.trim()
          }
          return out
        },
        clear: async (pluginId, fields) => {
          for (const field of fields) {
            if (field.type !== 'secret' || !this.pluginSecrets[pluginId]?.[field.key]) continue
            await this.askPluginSecret(pluginId, field.key, null)
          }
        },
      },
      webhooks: {
        secret: (entryId) =>
          Object.hasOwn(this.botWebhookSecrets, entryId) ? this.botWebhookSecrets[entryId]! : null,
        setSecret: (entryId, secret) => this.askBotWebhookSecret(entryId, secret),
        baseUrl: () => this.resolvedWebhookInfo().baseUrl,
        source: () => {
          const mode = this.resolvedWebhookInfo().mode
          return mode === 'none' ? null : mode
        },
        unavailable: () => this.resolvedWebhookInfo().unavailable ?? null,
        changed: () => this.webhookConnector.sync(),
        fetch: net,
      },
      log,
    })
    this.webhookConnector = new WebhookConnector({
      url: connectorUrl,
      hostId: () => {
        this.webhookHost ??= webhookHostId(path.join(options.userDataPath, 'bot-webhooks.json'))
        const pending = this.webhookHost
        pending.catch(() => {
          if (this.webhookHost === pending) this.webhookHost = null
        })
        return pending
      },
      token: async () => {
        const res = await this.botRemoteCall({ kind: 'account_context' })
        return parseBotAccountContext(res, os.hostname()).accessToken
      },
      target: async () => {
        const res = await this.botRemoteCall({ kind: 'account_context' })
        const ctx = parseBotAccountContext(res, os.hostname())
        if (ctx.webhookRoute !== undefined) {
          return ctx.webhookRoute
            ? {
                url: ctx.webhookRoute.url,
                token: ctx.webhookRoute.token,
                pin: ctx.webhookRoute.pin ?? null,
              }
            : null
        }
        return { url: connectorUrl(), token: ctx.accessToken, pin: null }
      },
      entryIds: () => this.bots.webhookIds(),
      onCall: (call) => this.bots.handleWebhookCall(call),
      open: async (url, headers, pin) => {
        if (pin) {
          // The user's own relay is reached directly, with its certificate pinned.
          // eslint-disable-next-line kettu/one-way-out
          return new WebSocket(url, {
            headers,
            handshakeTimeout: 15_000,
            maxPayload: 512 * 1024,
            createConnection: ((opts: tls.ConnectionOptions) =>
              pinnedConnect(opts, pin)) as unknown as typeof nodeNet.createConnection,
          })
        }
        const agent = await network.socketAgent(new URL(url))
        // eslint-disable-next-line kettu/one-way-out -- it goes through the agent made for it.
        const socket = new WebSocket(url, {
          headers,
          handshakeTimeout: 15_000,
          maxPayload: 512 * 1024,
          ...(agent ? { agent } : {}),
        })
        socket.once('close', () => agent?.destroy())
        return socket
      },
      log: (level, message) => writeLog(level, 'bots', message),
    })
    this.accountId = options.accountId ?? null
    this.webhookRoute = options.settings.webhookRoute
    this.syncWebhookRoute()

    const migratorRunner = new MigratorRunner({
      cacheDir: path.join(options.userDataPath, 'cache', 'kettu-migrate'),
      nodeRuntime: options.nodeRuntime,
      platform,
      homeDir: home,
      getEnv: () => this.env.agentEnv('claude-code'),
      fetchImpl: options.migratorFetch ?? network.fetchFor('claude-code'),
      ...(options.migratorReleaseBaseUrl ? { releaseBaseUrl: options.migratorReleaseBaseUrl } : {}),
      ...(options.migratorPinned ? { pinned: options.migratorPinned } : {}),
      log: (level, message) => writeLog(level, 'migration', message),
    })
    this.migration = new MigrationService({
      platform,
      homeDir: home,
      env: () => this.env.agentEnv('claude-code'),
      runner: migratorRunner,
      listProjects: () => this.projects.list(),
      addProject: (folderPath) => this.projects.add(folderPath),
      updateProjectScripts: async (projectPath, scripts) => {
        const record = this.projects.find(projectPath)
        if (!record) throw notFound(`Project ${projectPath} not found`)
        return this.projects.update(record, { scripts })
      },
      listAgents: () =>
        this.agents
          .statuses()
          .filter((status) => status.registered)
          .map((status) => ({
            id: status.id,
            harnessId: harnessOf(status.id),
            disabled: status.disabled === true,
            configDir: this.agents.configFolder(status.id),
          })),
      defaultAgentId: () => this.settings.defaultAgent,
      findImportedSession: (lookup) => this.sessions.findImportedSession(lookup),
      importSession: (params) => this.sessions.importSession(params),
      readSessionTurns: (source) => this.importDiscovery.extractTurns(source),
      listBots: async () => (await this.bots.list()).bots,
      createBot: (draft) => this.bots.create(draft),
      writeBotWorkspaceFiles: (botId, files) => this.bots.importWorkspaceFiles(botId, files),
      saveBotMemory: (scope, id, draft, by) => this.memory.save(scope, id, draft, by),
      createRoutine: (draft) => this.routines.create(draft),
      onProgress: (progress) => this.hub.broadcast({ type: 'migration.progress', progress }),
      log: (level, message) => writeLog(level, 'migration', message),
    })
    this.memory.onChange((scope) => {
      if (scope?.layer !== 'bot') return
      void this.bots.onBotMemoryChanged(scope.botId).catch((error: unknown) => {
        log(
          'warn',
          `Failed to refresh Bot memory count for ${scope.botId}: ${(error as Error).message}`,
        )
      })
    })
    routineHooks.current = this.routines.hooks
    const threads = this.threads
    this.tasks = new TaskEngine({
      store: threads
        ? {
            put: (task) => threads.task('put', { task }),
            all: () => threads.task('all', undefined),
            remove: (taskId) => threads.task('remove', { taskId }),
          }
        : { put: async () => null, all: async () => [], remove: async () => null },
      library: this.workflowLibrary,
      sessions: {
        createStep: (params) => this.sessions.createStep(params),
        send: (sessionId, text, due, options) =>
          this.sessions.sendFromKettu(sessionId, text, due, options),
        cancel: async (sessionId) => {
          await this.sessions.cancelContinue(sessionId).catch(() => {})
          await this.sessions.cancel(sessionId)
        },
        withdrawPending: (sessionId) => this.sessions.withdrawPending(sessionId),
        hasPending: (sessionId) => this.sessions.hasPending(sessionId),
        pendingRequests: (sessionId) => this.sessions.pendingRequests(sessionId),
        delete: (sessionId) => this.sessions.delete(sessionId),
        has: (sessionId) => this.sessions.has(sessionId),
        usesStructuredReport: (sessionId) => this.sessions.usesStructuredReport(sessionId),
        updateTaskMeta: (sessionId, patch) => this.sessions.updateTaskMeta(sessionId, patch),
      },
      titleTask: (sessionId, text, language, preferred) =>
        this.sessions.titleTask(sessionId, text, language, preferred),
      titleStep: (params) => this.sessions.titleStep(params),
      worktrees: {
        create: (projectPath, request, first) =>
          first
            ? this.sessions.createTaskWorktree(projectPath, request, first)
            : this.worktrees.create(projectPath, request),
        ...taskWorktreeRemoval(this.worktrees, this.sessions.worktrees),
      },
      git: createTaskGit(this.execRunner.exec),
      documents: {
        written: (artifactId, sessionId, since) =>
          this.documentWritten(artifactId, sessionId, since),
        openComments: async (artifactId) =>
          (await this.artifacts.threads(artifactId))
            .filter((thread) => thread.resolvedAt === null)
            .map((thread) => thread.comments.map((comment) => comment.body).join(' / ')),
        createFromRemote: async ({ projectPath, sessionId, title, content, note }) => {
          const { id, version } = await this.artifacts.create({
            project: projectPath,
            sessionId,
            title,
            files: [{ path: CONTENT_ENTRIES.document, data: Buffer.from(content, 'utf8') }],
            pages: 1,
            note: note ?? null,
            type: { name: 'document', format: CURRENT_FORMATS.document },
          })
          return { artifactId: id, version, title }
        },
      },
      resolveProject: (value) => this.projects.resolveDirectory(value),
      fromOutside: (sessionId) => this.sessions.turnOrigin(sessionId) === 'outside',
      agents: () =>
        workflowAgents({
          statuses: this.agents.statuses(),
          options: (agentId) => this.agentOptions.get(agentId),
          catalog: this.catalog,
          marketplace: this.settings.marketplace,
          customModels: this.settings.workflow.customModels,
          customModelTiers: this.settings.workflow.customModelTiers,
          agentProviders: (agentId) => this.agentProviders?.getConfig(agentId),
          providers: this.providers.list(),
        }),
      readAgentOptions: async (agentId) => {
        if (this.agentProviders?.isOfficialDisabled(agentId)) return
        if (
          this.agentOptions.known(agentId) &&
          !(await this.agents.hasStaleConfigOptions(agentId))
        ) {
          return
        }
        await this.agents.readFirstOptions(agentId)
      },
      roleHint: async (ref) => {
        const role = await this.roles.get(ref)
        return role ? { name: role.title, suggests: role.suggests } : null
      },
      roles: () => this.roles.list(),
      optionsOf: (pick) => optionsOfPick(this.agentOptions.get(pick.agentId), pick),
      pickOf: (agentId, values) => pickOfOptions(this.agentOptions.get(agentId), agentId, values),
      sourceAgent: (sessionId) => this.sessions.sessionAgent(sessionId),
      sourceOptions: (sessionId, agentId) => this.sessions.workflowOptions(sessionId, agentId),
      sourcePermission: (sessionId) => this.sessions.workflowPermission(sessionId),
      defaultPermission: (agentId) => this.sessions.workflowDefaultPermission(agentId),
      events: {
        changed: (task) => {
          this.broadcast({ type: 'task.changed', task })
          this.scheduleActivity()
        },
        removed: (taskId) => {
          this.broadcast({ type: 'task.removed', taskId })
          this.scheduleActivity()
        },
        attention: (task, kind) => this.taskAttention(task, kind),
        step: (event, info) => {
          this.scheduleActivity()
          const name = event === 'started' ? 'task.stepStarted' : 'task.stepEnded'
          if (!this.pluginHooks.wants(name)) return
          const step = {
            id: info.stepId,
            name: info.stepName,
            round: info.round,
            agent: info.agentId,
            outcome: info.outcome,
          }
          const { taskId: id, title, workflowName: workflow, projectPath: project } = info
          void this.pluginData
            .taskEvent({ id, title, workflow, project }, project)
            .then(({ task, extra }) => this.pluginHooks.emit(name, null, { task, step }, {}, extra))
        },
        ended: (view, written) => {
          this.scheduleActivity()
          void this.taskEnded(view, written)
        },
        sessionBound: (sessionId) => {
          this.scheduleActivity()
          void this.artifactService.notifySessionToolsChanged(sessionId)
        },
      },
      agentInbox: {
        resolveOpenForTask: (taskId, sessionIds, options) => {
          this.agentInbox.resolveOpenForTasks([taskId], { ...options, sessionIds })
        },
        resolveOpenForSessions: (sessionIds, options) => {
          this.agentInbox.resolveOpenForSessions(sessionIds, options)
        },
        removeForTask: (taskId) => {
          this.agentInbox.removeForTasks([taskId])
        },
      },
      workingLimit: () => (this.folderChange.held ? 0 : this.settings.workflow.maxWorkingSteps),
      defaultStepAgent: () =>
        this.settings.workflow.defaultStepAgent ?? DEFAULT_WORKFLOW_STEP_AGENT,
      pullRequests: (sessionIds) =>
        sessionIds.flatMap((id) =>
          this.sessions.has(id) ? (this.sessions.summary(id).prs ?? []).map((pr) => pr.url) : [],
        ),
      attachments: {
        materialize: (attachmentId) =>
          materializeStepAttachment(this.attachments, attachmentId, {
            ...(options.platform === 'darwin' &&
            (options.isDesktopApp === true || options.hasMainBrowser === true)
              ? {
                  copyProtectedPath: async (realPath: string, sentDir: string) => {
                    if (!classifyProtectedPath(realPath, options.homeDir ?? os.homedir())) {
                      return null
                    }
                    const status = await this.probeFileAccess().catch(() => 'unknown' as const)
                    if (status === 'granted') return null
                    return this.copyProtectedAttachmentViaMain(realPath, sentDir)
                  },
                }
              : {}),
          }),
        release: (ids) => this.attachments.release(ids),
        readRemoteText: (attachment, maxBytes) =>
          readMaterializedAttachmentText(this.attachments, attachment, maxBytes, options.platform),
      },
      remote: {
        selfHostId: () => os.hostname(),
        selfHostName: () => this.localHostName(),
        call: (call) => this.hostBridgeCall(call),
        onEventsNeeded: (needed) => {
          this.tasksNeedBridgeEvents = needed
          this.syncBridgeEventsNeeded()
        },
      },
      log,
    })
    taskHooks.current = this.tasks
    this.autofix = new AutoFixService({
      threads,
      git: () => this.git,
      exec: this.execRunner.exec,
      worktrees: this.worktrees,
      platform: this.options.platform,
      hasActiveSiblingWrites: (projectPath) => this.sessions.hasActiveWritesInProject(projectPath),
      maxFailures: () => this.settings.git.autoFixMaxFailures,
      runFixTurn: async ({ workPath, prompt, title, signal }) => {
        const defaultId = this.settings.defaultAgent
        const statuses = this.agents.statuses()
        const isReady = (s: (typeof statuses)[number]) =>
          s.disabled !== true && s.uninstalled !== true && s.registered !== false
        const chosen =
          statuses.find((s) => s.id === defaultId && isReady(s)) ?? statuses.find(isReady)
        if (!chosen) {
          return {
            ok: false,
            sessionId: null,
            error: 'No enabled coding agent available for AutoFix',
          }
        }
        return this.sessions.runAutoFixTurn({
          agentId: chosen.id,
          projectPath: workPath,
          title,
          prompt,
          signal,
        })
      },
      events: {
        changed: (watch) => {
          this.broadcast({ type: 'autofix.changed', watch })
          this.pluginHooks.emit('autofix.changed', null, {
            prUrl: watch.prUrl,
            owner: watch.owner,
            repo: watch.repo,
            number: watch.number,
            phase: watch.phase,
            attemptCount: watch.attemptCount,
            failCount: watch.failCount,
            pushedSha: watch.pushedSha,
            haltReason: watch.haltReason,
            summary: watch.summary,
            updatedAt: watch.updatedAt,
          })
        },
      },
      log,
    })
    const taskGit = createTaskGit(this.execRunner.exec)
    this.workflowSuggestions = new WorkflowSuggestions({
      file: suggestionsFile(options.userDataPath, log),
      dir: path.join(options.userDataPath, 'workflow-cards'),
      library: this.workflowLibrary,
      market: {
        workflows: () => this.marketCommunity.publicWorkflows(),
        text: (listingId, version) => this.marketCommunity.workflowText(listingId, version),
        add: (listing, text) => this.marketCommunity.addWorkflowVersion(listing, text),
      },
      tools: {
        kept: () => this.settings.marketplace,
        connected: (serverId) => this.marketConnections.view()[serverId]?.state === 'connected',
        resolve: (kind, ref) => this.marketTool(kind, ref),
        install: (tool) => this.installMarketTool(tool),
      },
      tasks: {
        start: (params, from, given) => this.tasks.start(params, from, given),
        started: (taskId, portId) => this.sessions.followedBrowser.workStarted(taskId, { portId }),
        pastRuns: (workflowId) => this.tasks.pastRuns(workflowId),
        draftIds: () => this.tasks.draftIds(),
      },
      sessions: {
        agentOf: (sessionId) => this.sessions.sessionAgent(sessionId),
        projectOf: (sessionId) => this.sessions.sessionProject(sessionId),
        fromOutside: (sessionId) => this.sessions.turnOrigin(sessionId) === 'outside',
        cameThroughChannel: (sessionId) => this.sessions.cameThroughChannel(sessionId),
        optionsOf: (sessionId, agentId) => this.sessions.workflowOptions(sessionId, agentId),
        tell: (sessionId, text) => this.sessions.sendCardAnswer(sessionId, text),
      },
      isRepo: (projectPath) => taskGit.isRepo(projectPath),
      changed: (suggestion) => {
        this.broadcast({ type: 'workflows.suggestion', suggestion })
        if (this.sessions.has(suggestion.sessionId))
          this.sessions.cardsChanged(suggestion.sessionId)
      },
      log,
    })
    this.consents = new ArtifactConsents({
      store: this.artifacts,
      isDevice: (portId) => this.hub.deviceOf(portId) !== null,
      send: (portIds, event) => this.hub.send(portIds, event),
      broadcast: (event) => this.hub.broadcast(event),
      agentName: async (folder) => (await this.sampleAgent(this.projectOf(folder)))?.name ?? null,
    })
    registerCapability(dbCapability(this.artifactData))
    registerCapability(filesCapability(platform))
    registerCapability(
      sampleCapability({
        agentFor: (project) => this.sampleAgent(project),
        answer: (agent, question) => this.answerQuestion(agent, question),
      }),
    )
    this.runtimeRequests = new RuntimeRequests(
      new RuntimeDispatcher({
        artifact: (id) => this.declaredArtifact(id),
        project: (folder) => this.projectOf(folder),
        allowed: (id, capability) => this.consents.allowed(id, capability),
        ask: (artifact, capability, client, waitMs) =>
          this.consents.ask(artifact, capability, client, waitMs),
        log,
      }),
    )
    this.deviceBrowser = new DeviceBrowserCalls({
      send: (portId, event) => this.hub.send([portId], event),
      servicePort: () => this.artifactService.listeningPort,
    })
    this.syncedChanges = watchSyncedChanges(() => options.send({ type: 'host:sync-local-changed' }))
    this.hub = new PortHub({
      handlers: this.handlers(),
      validators: createValidators(platform),
      closed: (portId) => this.portClosed(portId),
      broadcasted: (event) => {
        this.syncedChanges.saw(event)
        this.pluginWorkspace.saw(event)
      },
      log,
    })
    this.projects.setActivityLookup(() => {
      const snapshot = this.sessions.projectActivitySnapshot(this.bots.shownProjectBotIds())
      for (const task of this.tasks.list()) {
        const activityAt = task.updatedAt || 0
        if (!(activityAt > 0)) continue
        const owner = this.projects.find(task.projectPath)
        const key = pathKey(owner?.path ?? task.projectPath, platform)
        const prev = snapshot.byProject.get(key) ?? 0
        if (activityAt > prev) snapshot.byProject.set(key, activityAt)
      }
      return snapshot
    })
    this.projects.onChange((projects, noProject, projectGroups) => {
      this.broadcast({ type: 'projects.changed', projects, noProject, projectGroups })
      this.sendFolders()
      this.system.forgetMounts()
      void this.bots
        .reconcileRegisteredProjects(projects)
        .catch((error: unknown) =>
          log(
            'warn',
            `Could not reconcile Bot grants for registered projects: ${(error as Error).message}`,
          ),
        )
    })
    this.env.onChange((info) => {
      this.broadcast({ type: 'environment.changed', info })
      this.git?.setEnvironment(this.env.agentEnv() as NodeJS.ProcessEnv)
    })
    this.env.onSystemProxy(() => this.git?.setEnvironment(this.env.agentEnv() as NodeJS.ProcessEnv))
    // As Reload does: the fallback's PATH may have missed programs the login shell's finds. Git's
    // tools are probed again by setEnvironment above.
    this.env.onRecovered(() => {
      this.agents
        .redetect()
        .catch((error: unknown) =>
          log('warn', `Could not detect the agents again: ${(error as Error).message}`),
        )
      void this.usage.refreshEnvs()
    })
    this.git =
      typeof options.git === 'function'
        ? options.git({
            env: this.env.agentEnv() as NodeJS.ProcessEnv,
            ready,
            log: (level, message) => log(level, `git: ${message}`),
          })
        : (options.git ?? null)
    if (this.git) this.wireGit(this.git)
    // 聚合 plugins、skills.custom、bots、routines、providers 五个真实 Store 供主进程云同步调用。
    this.syncBridge = new AgentHostSyncBridge({
      plugins: this.plugins,
      marketSkills: this.marketSkills,
      bots: this.bots,
      routines: this.routines,
      providers: this.providerLibrary,
      workflows: this.workflowLibrary,
      memory: this.memory,
      listProjects: () => this.projects.list(),
      listProjectGroups: () => this.projects.listGroups(),
      applyProjectMeta: async (projectPath, patch) => {
        const record = this.projects.match(projectPath)
        let groupId: string | null | undefined
        if (patch.groupName !== undefined) {
          if (patch.groupName === null || patch.groupName.trim() === '') {
            groupId = null
          } else {
            groupId = this.projects.ensureGroupByName(patch.groupName).id
          }
        }
        await this.projects.update(record, {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.icon !== undefined ? { icon: patch.icon } : {}),
          ...(patch.scripts !== undefined ? { scripts: patch.scripts } : {}),
          ...(groupId !== undefined ? { groupId } : {}),
        })
        if (patch.pinnedAt !== undefined && record.pinScope !== 'sidebar') {
          this.projects.pin(record, patch.pinnedAt !== null)
        }
      },
      moveProvider: (fromId, toId) =>
        this.providerReferences.moved(fromId, toId, () => this.providerLibrary.move(fromId, toId), [
          () => this.agentProviders.handleProviderMoved(fromId, toId),
          () => this.sessions.moveProvider(fromId, toId),
          () => this.agentOptions.moveProvider(fromId, toId),
          () => this.bots.moveProvider(fromId, toId),
          () => this.routines.moveProvider(fromId, toId),
          () => this.tasks.moveProvider(fromId, toId),
          // Clients keep a list of recent models themselves.
          () => this.hub.broadcast({ type: 'providers.changed', moved: { fromId, toId } }),
        ]),
      onProviderRemoved: (providerId) => this.providerReferences.removed(providerId),
      onCustomSkillsChanged: async () => {
        await this.skillTerminal.sync()
        this.hub.broadcast({ type: 'market.skillTerminalChanged' })
        this.sessions.libraryChanged(() => true)
      },
      onPluginsChanged: () => this.pluginScripts.whenReady(),
      log,
    })
  }

  /** Loads the state, answers `host:ready`, and resolves the environment in the background. */
  static async start(given: HostOptions): Promise<AgentHost> {
    const { options, moves, last } = await beginFolderChange(given)
    await moveHarnessInstalls(
      path.join(options.userDataPath, 'agents'),
      harnessesFolder(options),
      (message) => writeLog('warn', 'host', message),
    )
    // Before any agent starts: what a run before this one left is no process's any more.
    await clearFlagSettings(flagSettingsFolder(options.userDataPath)).catch((error: unknown) =>
      writeLog('warn', 'host', `Could not clear Claude Code's settings files: ${String(error)}`),
    )
    // Likewise the files of a session on a model provider, which hold its endpoint and headers.
    // A daemon such a session left running reads its folder, so it is stopped first.
    const runsFolder = privateRunsFolder(options.userDataPath)
    await stopLeftoverGateways(runsFolder, {
      platform: options.platform,
      log: (level, message) => writeLog(level, 'host', message),
    }).catch((error: unknown) =>
      writeLog(
        'warn',
        'host',
        `Could not stop the daemons of sessions on model providers: ${String(error)}`,
      ),
    )
    await sweepPrivateRuns(runsFolder).catch((error: unknown) =>
      writeLog(
        'warn',
        'host',
        `Could not clear the files of sessions on model providers: ${String(error)}`,
      ),
    )
    sweepLeftoverWritesLater(options.userDataPath, (message) => writeLog('info', 'host', message))
    const host = new AgentHost(options, moves, last)
    options.onCreated?.(host)
    const [
      ,
      ,
      ,
      remembered,
      updates,
      listing,
      manifest,
      ,
      ,
      ,
      ,
      ,
      ,
      ,
      ,
      ,
      ,
      ,
      ,
      ,
      pendingUpdateResume,
      ,
      loadedAgentProviders,
    ] = await Promise.all([
      host.scratch.ready(),
      host.projects.load(),
      host.sessions.load(),
      host.remembered.load(),
      host.updates.load(),
      host.registryListing.load(),
      host.harnessManifest.load(),
      host.trees.load(),
      host.agentOptions.load(),
      host.preparedRecords.load(),
      host.mcpAnswers.load(),
      host.mcpToolChanges.load(),
      host.findBridge(options.mcpBridgePath ?? null),
      host.attachments.load(),
      host.artifactService.start(),
      host.routines.load(),
      host.memory.load(),
      host.workflowLibrary.load(),
      host.plugins.load(),
      host.workflowSuggestions.load(),
      // Atomically consume update-resume.json before host:ready so a crash or restart can never
      // trigger post-update recovery more than once.
      consumeUpdateResume(options.userDataPath, {
        log: (level, message) => writeLog(level, 'host', message),
      }),
      host.providerLibrary.load(),
      host.agentProvidersStore.load(),
      host.agentInbox.load(),
    ])
    host.sessionsLoaded = true
    const { userDataPath, platform } = options
    await dropAddedWorkspaces(host.projects, host.sessions, userDataPath, platform)
    host.agentProvidersData = loadedAgentProviders
    // Before anything starts a session, so the agents plugins added are there.
    const startedUp = Promise.withResolvers<void>()
    await host.pluginDomains.start(startedUp.promise)
    // Push initial archived bot_work exclusions before the deferred search indexer starts.
    void host.sessions.syncSearchIndexExclusions().catch((error: unknown) => {
      writeLog('warn', 'host', `Could not sync initial search index exclusions: ${String(error)}`)
    })
    // Strip any stale cached Pi permission mode from agent-options.json when the opt-in toggle is off.
    if (!piPermissionModesEnabled(host.settings)) {
      host.agentOptions.dropModeOption('pi')
    }
    // Mark sessions interrupted by the preceding update, restart, or crash before `host:ready`
    // so every client sees them immediately; update-interrupted sessions auto-resume below when
    // enabled once worktree and agent detection finish.
    const interruptedIds = await host.sessions
      .reconcileInterruptedOnStartup(pendingUpdateResume)
      .catch((error: unknown) => {
        writeLog('warn', 'host', `Could not reconcile interrupted sessions: ${String(error)}`)
        return [] as string[]
      })
    if (interruptedIds.length > 0) {
      writeLog('info', 'host', `Flagged ${interruptedIds.length} interrupted session(s) on startup`)
    }
    const pendingFileAccessReopen = await consumeFileAccessReopen(options.userDataPath, {
      log: (level, message) => writeLog(level, 'host', message),
    }).catch(() => null)
    const fileAccessReopenGranted =
      pendingFileAccessReopen && options.platform === 'darwin'
        ? (await host.probeFileAccess().catch(() => 'unknown' as const)) === 'granted'
        : false
    // After sessions and plugins have loaded, so persisted handoff recovery can write back to
    // source threads and Bot channel plugins are already registered.
    await host.bots.load()
    // After sessions have loaded, so persisted cross-host dispatch tracking can reconcile and report back.
    await host.dispatcher.load()
    // After the sessions, whose step sessions it messages when it resumes. Defer remote IPC until
    // after `host:ready` so slow or unreachable paired hosts can never block host startup.
    await host.tasks.load({ deferRemote: true })
    // Before `host:ready`, so no item whose session, task or failure is settled stays stuck open.
    reconcileOpenAgentInbox(host.agentInbox, {
      hasSession: (sessionId) => host.sessions.has(sessionId),
      isUnreadable: (sessionId) => host.sessions.isUnreadable(sessionId),
      sessionSummary: (sessionId) => host.sessions.summary(sessionId),
      tasksById: host.threads ? new Map(host.tasks.list().map((task) => [task.id, task])) : null,
    })
    await host.reminders.store.load()
    await host.autofix.load()
    // After the tasks, whose drafts keep their texts.
    await host.workflowSuggestions.sweep()
    host.agents.restore(remembered)
    host.agents.restoreRegistry(listing)
    host.agents.restoreManifest(manifest)
    host.agents.restoreUpdates(updates)
    // 在发送 host:ready 前完成一次性旧版 API Key 迁移与 OpenCode 注入缓存预热，杜绝与首个 sessions.prepare 竞态。
    await host.migrateLegacyApiKeys(remembered).catch((error: unknown) => {
      writeLog('warn', 'providers', `旧版 API Key 迁移失败: ${(error as Error).message}`)
    })
    await host.providerReferences.start()
    host.agents.refreshProviderStates()
    const notReady = (what: string) => (error: unknown) =>
      writeLog('warn', 'providers', `${what}: ${(error as Error).message}`)
    await host.agentProviders
      .refreshOpenCodeCache(false)
      .catch(notReady('初始化 OpenCode 服务商注入缓存失败'))
    // Not waited for, as it looks for Codex; a session on such an agent waits for its own.
    void host.agentProviders.refreshAddedCodexConfigs().catch(notReady('Codex configurations'))
    host.routines.start()
    void host.marketSkills.sync()
    void host.skillUsage.syncInstalled(host.settings.marketplace.skills)
    // Read before the first script or program of a plugin starts, so that what it names stays off.
    await host.pluginRecalls.read()
    await host.plugins.holdRecalled().catch((error: unknown) => {
      writeLog('error', 'plugins', `Could not hold back plugins: ${(error as Error).message}`)
    })
    host.plugins.start()
    host.applyRecalls()
    host.pluginRecalls.start()
    host.lastPluginTools = JSON.stringify(host.plugins.tools())
    await host.pluginScripts.sync(host.plugins.scripts())
    host.enabledPluginIds = new Set(
      Object.keys(host.plugins.pluginPermissionSnapshot().permissions),
    )
    host.pushPluginState()
    void host.pluginThemes.sync()
    host.sendFolders()
    const worktreesChecked = host.sessions.checkWorktrees()
    host.usage.start()
    host.externalQuotas.start()
    if (pendingFileAccessReopen && fileAccessReopenGranted) {
      setTimeout(() => {
        void host.sessions
          .reconcileFileAccessReopenOnStartup(pendingFileAccessReopen, true)
          .catch((error: unknown) => {
            writeLog(
              'warn',
              'host',
              `Could not resume reopened file access session: ${String(error)}`,
            )
          })
      }, 150).unref?.()
    }
    const legacyOwners = await readLegacyKettuOwners(options.userDataPath)
    if (legacyOwners.length > 0) {
      await host.artifacts.claimOwners(legacyOwners).catch((error: unknown) => {
        writeLog(
          'warn',
          'host',
          `Could not backfill legacy artifact ownership: ${(error as Error).message}`,
        )
      })
    }
    host.artifacts.start()
    host.idleRelease.start()
    host.syncCliAgents()
    await host.syncExternalMcp()
    host.sendServicePorts()
    await host.writeConnect()
    options.send({ type: 'host:ready' })
    host.reminders.start()
    // Re-sync Bot channel plugins now that pluginScripts.sync() has registered every script.
    void host.bots.syncChannels()
    host.tasks.startRemote()
    // 启动加载恢复历史活跃会话与工作流后立即调度一次快照上报，确保重启恢复的工作流及时保活。
    host.scheduleActivity()
    // Rewrites the bridge's path in agents' files when the app moved, and catches up on changes.
    void host.mcpTerminal.sync()
    void host.skillTerminal.sync()
    void host.trees.stopLeftovers()
    host.attachments.sent.start()
    host.agents.startLimitReads()
    void host.agents.removeAntigravityUsageServer()
    const agentsDetected = host.agents.detectAll()
    void host.env
      .ready()
      .then(() => host.proxyHealth.checkActiveProxies())
      .catch(() => {})
    void agentsDetected.then(() => {
      host.agents.scheduleUpdateChecks()
      host.agents.scheduleRegistryReads()
      host.providerLibrary.scheduleManifestRefresh()
      host.providerLibrary.modelFacts.start()
      host.providerModelWatch.start()
      host.agents.startOpenCodeConfigWatch()
      host.firstStart()
      startedUp.resolve()
      void host.sessions.importTitles.fill()
    })
    if (pendingUpdateResume && interruptedIds.length > 0) {
      host.scheduleUpdateAutoResume(interruptedIds, worktreesChecked, agentsDetected)
    }
    void worktreesChecked.catch(() => {}).then(() => host.idleArchiver.start())
    return host
  }

  /** The library, for a change of the user's to this provider. */
  private changeable(id: string, patch?: ProviderPatch): ProviderLibraryService {
    refuseOfPlugin(id, (plugin) => this.plugins.titleOf(plugin, this.settings.locale), patch)
    return this.providers
  }

  /** 将曾使用旧版 API Key 表单的 Claude Code / Codex 平滑迁移至统一静态模型服务商库。 */
  private async migrateLegacyApiKeys(remembered: AgentsFile): Promise<void> {
    if (this.agentProvidersData.legacyMigrated) return
    const candidates: LegacyApiKeyAgent[] = []
    for (const agentId of this.agents.ids()) {
      const harnessId = harnessOf(agentId)
      if (harnessId !== 'claude-code' && harnessId !== 'codex') continue
      if (remembered.agents[agentId]?.apiKey !== true) continue
      candidates.push({
        agentId,
        harnessId,
        hasLegacyApiKey: true,
        configDir: this.agents.configFolder(agentId),
        env: this.env.agentEnv(agentId) as Env,
      })
    }
    if (candidates.length === 0) {
      this.agentProvidersData = { ...this.agentProvidersData, legacyMigrated: true }
      this.agentProvidersStore.save(this.agentProvidersData)
      return
    }
    const result = await migrateLegacyAgentApiKeys({
      agents: candidates,
      existingConfigs: this.agentProvidersData.agents,
      port: createHostProviderLibraryPort(this.providers),
      platform: this.options.platform,
      home: this.options.homeDir ?? os.homedir(),
    })
    const nextAgents: Partial<Record<AgentId, AgentProvidersConfig>> = {
      ...this.agentProvidersData.agents,
    }
    for (const item of result.migrated) {
      const prev = nextAgents[item.agentId] ?? { bindings: [] }
      if (!prev.bindings.some((b) => b.providerId === item.providerId)) {
        nextAgents[item.agentId] = {
          bindings: [...prev.bindings, item.binding],
          defaultSelection: prev.defaultSelection ?? {
            kind: 'provider',
            providerId: item.providerId,
            model: item.defaultModel,
          },
          ...(prev.officialDisabled === true ? { officialDisabled: true } : {}),
        }
      }
      this.agents.clearLegacyApiKeyFlag(item.agentId)
      this.hub.broadcast({ type: 'agentProviders.changed', agentId: item.agentId })
    }
    if (result.errors.length === 0) {
      this.agentProvidersData = {
        ...this.agentProvidersData,
        legacyMigrated: true,
        agents: nextAgents,
      }
    } else {
      this.agentProvidersData = { ...this.agentProvidersData, agents: nextAgents }
      for (const err of result.errors) {
        this.diagnostics.log(
          'warn',
          `Legacy API key migration skipped for ${err.agentId}: ${err.message}`,
        )
      }
    }
    this.agentProvidersStore.save(this.agentProvidersData)
  }

  /**
   * The first start of this host: names the programs it found for the settings' owner to add
   * their agents. A host whose login shell could not be read waits for the next start, since
   * the programs on its `PATH` may be missing.
   */
  private firstStart(): void {
    if (this.settings.initialSetupDone || this.env.info().source === 'fallback') return
    this.options.send({ type: 'host:first-start', harnesses: this.agents.userPrograms() })
  }

  /** The user started a session with this agent, or switched one to it. */
  private noteAgentUsed(agentId: AgentId): void {
    if (!this.agents.has(agentId) || this.agents.isDisabled(agentId)) return
    this.options.send({ type: 'host:agent-used', agentId })
  }

  /** The Claude Code agents of this host and their configuration folders, for memory's import. */
  private claudeAgents(): { agentId: AgentId; name: string; configDir: string }[] {
    return this.agents.ids().flatMap((agentId) => {
      if (harnessOf(agentId) !== 'claude-code') return []
      const configDir = this.agents.configFolder(agentId)
      return configDir ? [{ agentId, name: this.agents.name(agentId), configDir }] : []
    })
  }

  private wireGit(git: GitServiceApi): void {
    git.setBackgroundFetch(this.settings.git.backgroundFetch)
    this.gitUnsubscribe = [
      git.onChanged((status) => {
        this.sendToRetainers(status.projectPath, { type: 'git.changed', status })
        this.pluginDomains.gitChanged(status)
      }),
      git.onPullRequest((projectPath, pr) => {
        this.sendToRetainers(projectPath, { type: 'git.pr', projectPath, pr })
        if (pr) this.autofix.enqueueEvaluate(pr)
      }),
      git.onTools((tools) => {
        this.broadcast({ type: 'git.tools', tools })
        this.star.recheck()
      }),
      git.onBranchPullRequests((projectPath) => this.sessions.pullRequestsChanged(projectPath)),
      git.onReferenceChanged((url, found) => {
        this.hub.send(git.referenceWatchers(url), { type: 'git.reference', url, found })
        if (found.kind === 'pull') {
          this.sessions.pullRequestLoaded(found.pullRequest.url)
          this.autofix.enqueueEvaluate(found.pullRequest)
        }
      }),
      git.onAutoFixPullRequest((pr) => {
        this.autofix.enqueueEvaluate(pr)
      }),
      git.onSessionEvents((sessionId, events) => this.sessions.gitEvents(sessionId, events)),
    ]
  }

  /**
   * The folders terminals may open in, sent when they change: the projects, discovered repository
   * roots, scratch folders and sessions' worktrees.
   */
  private sendFolders(): void {
    const paths = [...this.projects.terminalPaths(), ...this.sessions.sessionFolders()]
    const key = paths.join('\n')
    if (key === this.sentFolders) return
    this.sentFolders = key
    this.options.send({ type: 'host:projects', paths })
  }

  private broadcast(event: HostEvent): void {
    this.hub.broadcast(event)
  }

  /** The workflow settings: suggestions, and which installed agents Auto may pick. */
  private workflowSettings(): WorkflowSettings {
    const agents = this.agents
      .statuses()
      .filter(
        (status) =>
          status.harnessId !== 'fake-agent' &&
          STEP_HARNESSES.has(status.harnessId) &&
          status.registered !== false,
      )
      .filter((status) => status.disabled !== true && status.uninstalled !== true)
      .map((status) => {
        const apiKey = status.account?.kind === 'api_key' || status.apiKey?.set === true
        return { agentId: status.id, ...this.workflowLibrary.autoPick(status.id, apiKey) }
      })
    return {
      suggest: this.workflowLibrary.suggest,
      agents,
      autoModelPool: this.workflowLibrary.autoModelPool(),
    }
  }

  /** Whether `sessionId` wrote a version of the document artifact at or after `since`. */
  private async documentWritten(
    artifactId: string,
    sessionId: string,
    since: number,
  ): Promise<WrittenDocument> {
    let found
    try {
      found = await this.artifacts.get(artifactId)
    } catch {
      return { ok: false, why: 'not_found' }
    }
    if (found.type?.name !== 'document') return { ok: false, why: 'not_document' }
    const versions = await this.artifacts.versions(artifactId)
    const own = versions.find((v) => v.author === sessionId && v.createdAt >= since)
    if (!own) return { ok: false, why: 'not_written' }
    return { ok: true, version: found.version.version, title: found.artifact.title }
  }

  /**
   * A task's notification, which opens the task whether or not any step has a session; devices,
   * which open sessions, get it through its latest step's session.
   */
  private taskAttention(task: TaskSummary, kind: 'needs-you' | 'ended'): void {
    const steps = [...task.steps].reverse()
    const step =
      steps.find((s) => s.question) ??
      steps.find((s) => s.state === 'needs_you' || s.state === 'error')
    const sessionId = step?.sessionId ?? steps.find((s) => s.sessionId !== null)?.sessionId
    const title =
      kind === 'needs-you'
        ? t('tasks.needsYou', { title: task.title })
        : task.status === 'cancelled'
          ? t('tasks.cancelled', { title: task.title })
          : task.end === 'done'
            ? t('tasks.done', { title: task.title })
            : t('tasks.dropped', { title: task.title })
    const body =
      kind === 'needs-you'
        ? needsYouBody(task, step)
        : t('tasks.endedBody', { workflow: task.workflowName, steps: task.steps.length })
    this.attend({
      type: 'host:attention',
      kind: kind === 'needs-you' ? 'task-needs-you' : 'task-ended',
      taskId: task.id,
      title,
      body,
      ...(sessionId ? { sessionId, front: this.front(sessionId) } : {}),
    })
  }

  /** What a status changed in the agent's plan limit windows, said as notices. */
  private limitsNoticed(status: AgentStatus): void {
    for (const notice of this.limitNotices.observe(status, Date.now())) {
      // A used-up window waits a moment for the turn it stopped to fail, so the two say it once.
      if (notice.level === 'reached') {
        setTimeout(() => this.sendLimitNotice(notice), this.options.limitMergeMs ?? LIMIT_MERGE_MS)
      } else this.sendLimitNotice(notice)
    }
  }

  private sessionFailed(sessionId: string): void {
    if (!this.sessions.has(sessionId)) return
    this.lastFailed.set(this.sessions.summary(sessionId).agentId, { sessionId, at: Date.now() })
  }

  /** Tells main, which shows the notice and pushes it to devices, then the plugin channels. */
  private attend(
    message: Extract<HostToMain, { type: 'host:attention' }>,
    facts?: RequestFacts | null,
    full?: string,
  ): void {
    this.options.send(message)
    try {
      this.pluginChannels.notice(message, facts, full)
    } catch (error) {
      writeLog(
        'warn',
        'plugins',
        `A notice could not go to the channels: ${(error as Error).message}`,
      )
    }
  }

  private sendLimitNotice(notice: LimitNotice): void {
    const now = Date.now()
    let sessionId: string | undefined
    if (notice.level === 'reached') {
      const failed = this.lastFailed.get(notice.agentId)
      if (
        failed &&
        now - failed.at < LIMIT_FAILED_WITHIN_MS &&
        this.sessions.has(failed.sessionId)
      ) {
        const status = this.agents.status(notice.agentId)
        const failedSummary = this.sessions.summary(failed.sessionId)
        const lastTurn = failedSummary.lastTurn
        const model = sessionModel(
          this.agentOptions.get(notice.agentId) ?? undefined,
          failedSummary.model,
        )
        const candidates = status.limits.some((limit) => limit.window === notice.limit.window)
          ? status.limits
          : [...status.limits, notice.limit]
        const applies =
          failedSummary.status !== 'auth_required' &&
          lastTurn !== null &&
          lastTurn !== undefined &&
          (lastTurn.reason === 'failed' ||
            (lastTurn.reason === 'limit' &&
              lastTurn.limit?.resetsAt == null &&
              lastTurn.continuesAt === undefined &&
              notice.limit.resetsAt !== null)) &&
          !isNonLimitTurnError(lastTurn.error) &&
          limitsHoldingModel(candidates, model).some(
            (limit) => limit.window === notice.limit.window,
          )
        if (applies) {
          sessionId = failed.sessionId
          this.stoppedBy.set(notice.key, sessionId)
          this.sessions.turnLimited(sessionId, status, notice.limit)
        }
      }
    } else if (notice.level === 'reset') {
      sessionId = this.stoppedBy.get(notice.key)
      this.stoppedBy.delete(notice.key)
    }
    const summary =
      sessionId && this.sessions.has(sessionId) ? this.sessions.summary(sessionId) : null
    const { title, body } = limitNoticeText(
      notice,
      summary?.title ?? null,
      now,
      this.settings.usage.limits ?? 'used',
    )
    this.attend({
      type: 'host:attention',
      kind: 'plan-limit',
      agentId: notice.agentId,
      level: notice.level,
      key: notice.key,
      usedPercent: notice.limit.usedPercent,
      ...(summary ? { sessionId: summary.id } : {}),
      title,
      body,
    })
  }

  /** A task that ended tells the conversation it started from what it delivered. */
  private async taskEnded(view: TaskView, written: boolean): Promise<void> {
    const from = view.from
    if (!from) return
    const writtenBy = written
      ? (this.workflowSuggestions.draftAgent(view.workflowId) ??
        this.sessions.sessionAgent(from.sessionId))
      : null
    try {
      await this.sessions.taskDelivered(from.sessionId, deliveryOf(view, writtenBy, Date.now()))
    } catch (error) {
      this.diagnostics.log('warn', `Could not deliver task ${view.id}: ${(error as Error).message}`)
    }
    if (view.status !== 'done' && view.status !== 'dropped') return
    try {
      const finalRounds = selectFinalTaskRounds(view)
      const finalSteps: FinalStepOutcome[] = await Promise.all(
        finalRounds.map(async (round) => {
          let latestReply: string | null = null
          if (round.sessionId) {
            if (round.hostId) {
              try {
                const inspected = await this.dispatcher.inspectRemoteSession(
                  round.hostId,
                  round.sessionId,
                )
                latestReply = inspected.lastReply
              } catch (error) {
                this.diagnostics.log(
                  'warn',
                  `Could not inspect remote workflow step ${round.hostId}:${round.sessionId}: ${(error as Error).message}`,
                )
              }
            } else if (this.sessions.has(round.sessionId)) {
              await this.sessions.waitForTurnIdle(round.sessionId, 15_000).catch(() => {})
              latestReply = await this.sessions.lastReply(round.sessionId).catch(() => null)
            }
          }
          const agentName = round.by ? this.agents.name(round.by.agentId) || round.by.agentId : null
          return {
            round,
            stepName: finalStepDisplayName(view, round),
            agentName,
            latestReply,
          }
        }),
      )
      const reportText = formatWorkflowCompletionReport(view, finalSteps)
      const reportFrom: FromSession = {
        ...workflowCompletionFromSession(view, finalSteps, Date.now()),
        ...(this.tasks.fromOutside(view.id) ? { outside: true as const } : {}),
      }
      await this.sessions.deliverWorkflowReport(from.sessionId, reportText, reportFrom)
    } catch (error) {
      this.diagnostics.log(
        'warn',
        `Could not report workflow completion for task ${view.id}: ${(error as Error).message}`,
      )
    }
  }

  /** Save as my workflow, on a task that ran on a workflow its agent wrote for it and ended done. */
  private async saveTaskWorkflow(taskId: string): Promise<WorkflowEntry> {
    const draft = this.tasks.writtenDraft(taskId)
    if (!draft) throw new HostError('conflict', t('tasks.notWritten'))
    return this.workflowSuggestions.saveDraft(draft)
  }

  /** Where a task's workflow is kept while it is published, as the Marketplace tools write it. */
  private taskPublishFolder(taskId: string): string {
    return path.join(this.options.userDataPath, 'workflows-to-publish', taskId)
  }

  /**
   * Publish to the Marketplace: the agent of the conversation the task started from gets the
   * task's workflow and is asked to make it general and publish it, handing the text back to the
   * Marketplace tools, so it writes no file of its own.
   */
  private async publishTaskWorkflow(taskId: string): Promise<void> {
    const draft = this.tasks.writtenDraft(taskId)
    if (!draft) throw new HostError('conflict', t('tasks.notWritten'))
    const view = this.tasks.get(taskId)
    const sessionId = view.from?.sessionId
    if (!sessionId || !this.sessions.has(sessionId)) throw notFound(t('tasks.noOrigin'))
    // The agent's general version is kept when the user asks again.
    const kept = await readFile(
      path.join(this.taskPublishFolder(taskId), 'workflow.yaml'),
      'utf8',
    ).catch(() => null)
    const own = await this.workflowSuggestions.draftText(draft)
    const general = kept !== null && kept !== own
    await this.sessions.sendCardAnswer(
      sessionId,
      publishWorkflowPrompt(view, general ? kept : own, general),
    )
    const entry = await this.sessions.taskDelivery(sessionId, taskId)
    if (entry) this.sessions.taskPublishAsked(sessionId, entry.id)
  }

  /** Who shows a session in front now: any window or device, whether a local window, and which devices. */
  private front(sessionId: string): AttentionFront {
    const ports = this.sessions.showing(sessionId)
    let local = false
    const devices: string[] = []
    for (const portId of ports) {
      const device = this.hub.deviceOf(portId)
      if (device) devices.push(device.id)
      else local = true
    }
    return { any: ports.length > 0, local, devices: [...new Set(devices)] }
  }

  private sendToRetainers(projectPath: string, event: HostEvent): void {
    this.hub.send(this.gitRetains.ports(pathKey(projectPath, this.options.platform)), event)
  }

  private reportProcesses(processes: AgentProcess[]): void {
    const json = JSON.stringify(processes)
    if (json === this.lastProcesses) return
    this.lastProcesses = json
    this.options.send({ type: 'host:agent-processes', processes })
  }

  /**
   * Serves a window's port, or a paired device's when `device` names it; with `events`, the port
   * takes only those events.
   */
  connect(
    channel: PortChannel<FromPort<HostEvent>>,
    device: PortDevice | null = null,
    events: readonly string[] | null = null,
    windowId: number | null = null,
  ): string {
    return this.hub.add(channel, device, events, windowId)
  }

  /** 按窗口设置补丁节流间隔，恢复可见（0ms）时立即冲刷积压补丁。 */
  setWindowPace(windowId: number, paceMs: number): void {
    this.hub.setWindowPace(windowId, paceMs)
  }

  /** `host:battery`: whether the computer runs on battery, which main reads on Windows. */
  battery(onBattery: boolean): void {
    this.onBattery = onBattery
  }

  private portClosed(portId: string): void {
    this.load.portClosed(portId)
    this.mcpDrafts.delete(portId)
    this.runtimeRequests.portClosed(portId)
    this.consents.portClosed(portId)
    this.pluginProjectAdds.portClosed()
    this.deviceBrowser.portClosed(portId)
    this.sshSignIns.portClosed(portId)
    this.browserTurns.portClosed(portId)
    for (const { sessionId, tabs } of this.browserTabs.clearSource(portId, (id) =>
      this.browserTabSource(id),
    )) {
      this.emitBrowserTabs(sessionId, tabs)
    }
    this.bots.portClosed(portId)
    this.sessions.portClosed(portId)
    this.artifacts.portClosed(portId)
    this.gitRetains.dropPort(portId)
    this.git?.releaseAll(portId)
    this.fileWatches.dropPort(portId)
  }

  /** Effective display name of this computer: custom `remote.name` when set, else OS hostname. */
  private localHostName(): string {
    return this.settings.hostName?.trim() || os.hostname()
  }

  /** `host:settings`: binary overrides, the proxy and background fetch, applied live. */
  async updateSettings(next: HostSettings): Promise<void> {
    const previous = this.settings
    const previousHostName = this.localHostName()
    if (JSON.stringify(previous.marketplace.mcp) !== JSON.stringify(next.marketplace.mcp)) {
      // What a server gave can no longer be read once it leaves the library.
      for (const sessionId of this.sessionMcp.keys()) this.toolNamesOf(sessionId)
      this.pluginWorkspace.note('mcpServers')
    }
    if (previous.defaultAgent !== next.defaultAgent) this.pluginWorkspace.note('agents')
    this.settings = next
    if (this.localHostName() !== previousHostName) {
      this.bots.hostNameChanged()
    }
    if ((previous.marketplaceCatalog !== false) !== (next.marketplaceCatalog !== false)) {
      this.marketCommunity.clearCache()
      void this.pluginRecalls.refresh()
    }
    // A skill or server of a recalled plugin that was turned on by itself goes off again.
    if (this.plugins.anyRecalled()) this.applyRecalls()
    if (setLocale(next.locale)) {
      this.broadcast({ type: 'environment.changed', info: this.env.info() })
      this.sessions.localeChanged()
      this.pluginInterface.localeChanged()
      this.pluginEvents.toAll('app.locale', { locale: next.locale })
      this.pushPluginState()
    }
    const proxyChanged = JSON.stringify(previous.proxy) !== JSON.stringify(next.proxy)
    const prevOwnUrls =
      previous.ownRelayUrls ?? (previous.ownRelayUrl ? [previous.ownRelayUrl] : [])
    const nextOwnUrls = next.ownRelayUrls ?? (next.ownRelayUrl ? [next.ownRelayUrl] : [])
    const ownRelayChanged = JSON.stringify(prevOwnUrls) !== JSON.stringify(nextOwnUrls)
    if (proxyChanged || ownRelayChanged) {
      if (proxyChanged) this.env.setProxy(next.proxy)
      if (ownRelayChanged) this.env.setOwnRelayUrls(nextOwnUrls)
      this.git?.setEnvironment(this.env.agentEnv() as NodeJS.ProcessEnv)
      if (proxyChanged) void this.bots.reconnectChannels()
      void this.protocolBridge.refreshProxy()
    }
    const agentProxiesChanged =
      JSON.stringify(previous.agentProxies ?? {}) !== JSON.stringify(next.agentProxies ?? {})
    const disabledAgentsChanged =
      JSON.stringify(previous.disabledAgents) !== JSON.stringify(next.disabledAgents)
    if (agentProxiesChanged) {
      this.env.setAgentProxies(next.agentProxies ?? {})
      void this.protocolBridge.refreshProxy()
    }
    if (proxyChanged || agentProxiesChanged || disabledAgentsChanged) {
      void this.proxyHealth.onSettingsChanged().catch(() => {})
    }
    if ((previous.terminalShellPath ?? null) !== (next.terminalShellPath ?? null)) {
      void this.env.setTerminalShellPath(next.terminalShellPath ?? null)
    }
    const scratchRootChanged = (previous.scratchRoot ?? null) !== (next.scratchRoot ?? null)
    const scratchSubdirsChanged =
      (previous.scratchSessionSubdirs ?? true) !== (next.scratchSessionSubdirs ?? true)
    if (scratchRootChanged || scratchSubdirsChanged) {
      await this.scratch.setCustomRoot(next.scratchRoot ?? null)
      this.scratch.setSessionSubdirs(next.scratchSessionSubdirs ?? true)
      await this.sessions.dropPreparedScratch()
    }
    if (previous.git.backgroundFetch !== next.git.backgroundFetch) {
      this.git?.setBackgroundFetch(next.git.backgroundFetch)
    }
    this.usage.setFromComputer(next.usage.fromComputer)
    void this.usage.setLogOptions(
      next.usage.disabledLogAgents ?? [],
      next.usage.customLogPaths ?? {},
    )
    if (JSON.stringify(previous.computerUse) !== JSON.stringify(next.computerUse)) {
      this.computer?.settingsChanged()
      if (previous.computerUse.enabled !== next.computerUse.enabled) {
        void this.artifactService.notifyBuiltinConfigChanged()
        void this.ownSkillsChanged()
      }
    }
    if (
      shouldExcludeArchivedBotWorkFromSearch(previous.bots) !==
      shouldExcludeArchivedBotWorkFromSearch(next.bots)
    ) {
      void this.sessions.syncSearchIndexExclusions().catch((error: unknown) => {
        this.diagnostics.log(
          'warn',
          `Could not update search index exclusions after settings change: ${String(error)}`,
        )
      })
    }
    const prevFolders = configFolders(this.catalog, previous)
    const nextFolders = configFolders(this.catalog, next)
    this.env.setConfigFolders(nextFolders)
    const prevAddedDirs = previous.addedAgents.map((agent) => ({
      id: agent.id,
      configDir: agent.configDir,
    }))
    const nextAddedDirs = next.addedAgents.map((agent) => ({
      id: agent.id,
      configDir: agent.configDir,
    }))
    const agyAddedChanged =
      JSON.stringify(prevAddedDirs.filter((a) => harnessOf(a.id) === 'antigravity')) !==
      JSON.stringify(nextAddedDirs.filter((a) => harnessOf(a.id) === 'antigravity'))
    const foldersChanged = JSON.stringify(prevFolders) !== JSON.stringify(nextFolders)
    const addedChanged = JSON.stringify(prevAddedDirs) !== JSON.stringify(nextAddedDirs)
    if (addedChanged || foldersChanged) {
      const refreshIds = new Set<AgentId>()
      if (agyAddedChanged) refreshIds.add('antigravity')
      for (const id of new Set([
        ...(Object.keys(prevFolders) as AgentId[]),
        ...(Object.keys(nextFolders) as AgentId[]),
      ])) {
        if (JSON.stringify(prevFolders[id]) !== JSON.stringify(nextFolders[id])) {
          refreshIds.add(id)
        }
      }
      void this.usage.syncAddedAgents(
        next.addedAgents.map((agent) => agent.id),
        [...refreshIds],
      )
    }
    const had = new Set(previous.addedAgents.map((agent) => agent.id))
    for (const { id } of next.addedAgents) if (!had.has(id)) this.sendOptions(id)
    this.startModesChanged(previous, next)
    if (piPermissionModesEnabled(previous) !== piPermissionModesEnabled(next)) {
      this.piPermissionModesChanged(piPermissionModesEnabled(next))
    }
    if (JSON.stringify(previous.idleSessions) !== JSON.stringify(next.idleSessions)) {
      this.idleRelease.notify()
    }
    if (
      JSON.stringify(resolveExternalMcpSettings(previous.mcp.kettu.external)) !==
      JSON.stringify(resolveExternalMcpSettings(next.mcp.kettu.external))
    ) {
      await this.syncExternalMcp()
    }
    if (
      resolveCliAgentsSettings(previous.cli?.agents).enabled !==
      resolveCliAgentsSettings(next.cli?.agents).enabled
    ) {
      this.syncCliAgents()
    }
    if (previous.workflow.enabled !== next.workflow.enabled) {
      void this.ownSkillsChanged()
    }
    if (previous.workflow.maxWorkingSteps !== next.workflow.maxWorkingSteps) {
      this.tasks.limitChanged()
    }
    if (
      JSON.stringify(previous.workflow.defaultStepAgent) !==
        JSON.stringify(next.workflow.defaultStepAgent) ||
      JSON.stringify(previous.workflow.customModels) !==
        JSON.stringify(next.workflow.customModels) ||
      JSON.stringify(previous.workflow.customModelTiers) !==
        JSON.stringify(next.workflow.customModelTiers)
    ) {
      this.tasks.recheck()
    }
    if (previous.continueAfterLimit !== next.continueAfterLimit) {
      this.sessions.continueSettingChanged(next.continueAfterLimit)
    }
    if (previous.autoResumeAfterUpdate !== next.autoResumeAfterUpdate) {
      this.sessions.autoResumeAfterUpdateSettingChanged(
        next.autoResumeAfterUpdate ?? DEFAULT_SETTINGS.general.autoResumeAfterUpdate,
      )
    }
    // A step held for a tool the host lacked may start once it is installed and on.
    if (JSON.stringify(previous.marketplace) !== JSON.stringify(next.marketplace)) {
      this.tasks.recheck()
    }
    this.marketKeysChanged(previous.marketplace.mcp)
    if (JSON.stringify(previous.marketplace.mcp) !== JSON.stringify(next.marketplace.mcp)) {
      void this.marketBundles.sweep()
      for (const waiter of [...this.libraryWaiters])
        if (waiter()) this.libraryWaiters.delete(waiter)
      void this.mcpTerminal.sync()
    }
    if (JSON.stringify(previous.marketplace.skills) !== JSON.stringify(next.marketplace.skills)) {
      void this.skillsChanged(previous.marketplace.skills)
    }
    if (
      JSON.stringify(previous.marketplace.disabledBuiltinSkills ?? []) !==
      JSON.stringify(next.marketplace.disabledBuiltinSkills ?? [])
    ) {
      void this.artifactService.notifyBuiltinConfigChanged()
      void this.ownSkillsChanged()
    }
    if (
      JSON.stringify(previous.mcp.kettu.disabledGroups ?? []) !==
        JSON.stringify(next.mcp.kettu.disabledGroups ?? []) ||
      JSON.stringify(previous.mcp.kettu.disabledTools ?? []) !==
        JSON.stringify(next.mcp.kettu.disabledTools ?? [])
    ) {
      void this.artifactService.notifyBuiltinConfigChanged()
      void this.ownSkillsChanged()
      const prevMemGroup = previous.mcp.kettu.disabledGroups?.includes('memory') === true
      const nextMemGroup = next.mcp.kettu.disabledGroups?.includes('memory') === true
      const prevMemTools = (previous.mcp.kettu.disabledTools ?? []).filter(isMemoryToolName).sort()
      const nextMemTools = (next.mcp.kettu.disabledTools ?? []).filter(isMemoryToolName).sort()
      if (
        prevMemGroup !== nextMemGroup ||
        JSON.stringify(prevMemTools) !== JSON.stringify(nextMemTools)
      ) {
        this.sessions.memorySwitched()
        this.bots.markAllBotContextsDirty()
      }
    }
    if (!previous.unread) this.countCommunity(previous.marketplace, next.marketplace)
    if (JSON.stringify(previous.webhookRoute) !== JSON.stringify(next.webhookRoute)) {
      this.webhookRoute = next.webhookRoute
      this.syncWebhookRoute()
      void this.bots.refreshViews().catch((error: unknown) => {
        writeLog(
          'warn',
          'bots',
          `Could not refresh Bots after webhook route changed: ${String(error)}`,
        )
      })
    }
    const removed = await this.agents.settingsChanged(previous, next)
    if (addedChanged || foldersChanged) {
      void this.agentProviders.refreshAddedCodexConfigs().catch(() => {})
    }
    const turnedOff = next.disabledAgents.filter((id) => !previous.disabledAgents.includes(id))
    const gone = [...removed, ...turnedOff]
    if (gone.length > 0) await this.sessions.agentsRemoved(gone)
  }

  /** `host:market-account`: the Kettu account the Marketplace tools publish with, or none. */
  setMarketAccount(account: unknown): void {
    const value = account as Record<string, unknown> | null
    const before = this.marketAccount
    this.marketAccount =
      value !== null &&
      typeof value === 'object' &&
      typeof value.email === 'string' &&
      (value.name === null || typeof value.name === 'string')
        ? { name: value.name as string | null, email: value.email }
        : null
    if (JSON.stringify(before) !== JSON.stringify(this.marketAccount)) {
      this.hub.broadcast({ type: 'market.publishedChanged' })
      void this.bots.syncChannels()
    }
    if ((before === null) !== (this.marketAccount === null)) void this.ownSkillsChanged()
  }

  /** Resolves the effective public webhook route summary (settings push or legacy account fallback). */
  private resolvedWebhookInfo(): NonNullable<HostSettings['webhookRoute']> {
    if (this.webhookRoute) return this.webhookRoute
    if (this.accountId !== null) {
      return { mode: 'official', baseUrl: `${connectorUrl()}/hooks/`, unavailable: null }
    }
    return { mode: 'none', baseUrl: null, unavailable: null }
  }

  /** Updates `WebhookConnector` route key so switching Official <-> Own Relay reconnects immediately. */
  private syncWebhookRoute(): void {
    const info = this.resolvedWebhookInfo()
    if (info.mode === 'own-relay' && info.baseUrl) {
      this.webhookConnector.setRoute(`own:${info.baseUrl}`)
    } else if (info.mode === 'official' && this.accountId !== null) {
      this.webhookConnector.setRoute(`official:${this.accountId}`)
    } else {
      this.webhookConnector.setRoute(null)
    }
  }

  /** `host:account`: updates the active Kettu account scoping artifact ownership and isolation. */
  setAccount(accountId: string | null): void {
    void this.artifacts.setAccount(accountId)
    if (accountId === this.accountId) return
    this.accountId = accountId
    this.syncWebhookRoute()
    void this.bots.refreshViews().catch((error: unknown) => {
      writeLog('warn', 'bots', `Could not refresh Bots after the account changed: ${String(error)}`)
    })
  }

  /** `host:artifact-claim-owner`: binds Kettu account ownership onto an unowned local artifact. */
  claimArtifactOwner(id: string, accountId: string): void {
    void this.artifacts.claimOwner(id, accountId).catch((error: unknown) => {
      this.diagnostics.log(
        'warn',
        `Could not record owner for artifact ${id}: ${(error as Error).message}`,
      )
    })
  }

  /**
   * A feature that decides Kettu's own skills and guide was turned on or off: Claude Code's
   * plugins follow, and the prepared sessions, which started with the old ones, are replaced.
   */
  private async ownSkillsChanged(): Promise<void> {
    this.sessions.libraryChanged(() => true)
    await this.marketSkills.sync()
    this.sessions.libraryChanged(() => true)
    await this.agents.openCodeSkillsChanged()
  }

  /**
   * The Marketplace entry a workflow names a tool by, as its card shows it: a Kettu Marketplace
   * listing, an MCP Registry server or a skill of the catalog; null when there is none.
   */
  private async marketTool(kind: 'mcp' | 'skill', ref: string): Promise<SuggestedTool | null> {
    const listing = listingIdOf(ref)
    if (kind === 'mcp') {
      let server: CatalogServer | null
      if (listing) {
        const found = await this.marketCommunity.listing(listing)
        server =
          found.state === 'listed' && found.listing.kind === 'mcp-server' ? found.server : null
      } else {
        server = (await this.marketCatalog.search(ref)).items.find((s) => s.id === ref) ?? null
      }
      if (!server) return null
      const setup =
        server.spec.type === 'http' && server.spec.oauth
          ? 'sign-in'
          : specInputs(server.spec).some((input) => input.required)
            ? 'keys'
            : 'none'
      return {
        kind,
        ref,
        title: server.title,
        description: server.description || null,
        server,
        skill: null,
        setup,
      }
    }
    if (listing) {
      const found = await this.marketCommunity.listing(listing)
      if (found.state !== 'listed' || found.listing.kind !== 'skill') return null
      return {
        kind,
        ref,
        title: found.listing.name,
        description: found.listing.description || null,
        server: null,
        skill: { kind: 'kettu', id: listing },
        setup: 'none',
      }
    }
    const skill = (await this.marketSkills.skills()).catalog.find((s) => s.id === ref)
    if (!skill) return null
    return {
      kind,
      ref,
      title: skill.name,
      description: skill.description || null,
      server: null,
      skill: { kind: 'catalog', id: ref },
      setup: 'none',
    }
  }

  /**
   * Installs a tool a workflow card's Start names, for every agent as the Marketplace installs by
   * default, or turns on the one Kettu keeps off. The change is an edit of the list its owner
   * holds, so it never writes over another install made meanwhile.
   */
  private async installMarketTool(tool: SuggestedTool): Promise<void> {
    const { marketplace } = (await this.settingsCall({ kind: 'read' })).file
    if (tool.kind === 'skill') {
      const own = keptTool(marketplace.skills, tool.ref)
      if (own?.on) return
      let entry: MarketSkill
      if (own) {
        entry = { ...own, on: true }
      } else {
        if (!tool.skill) throw notFound(t('workflow.toolGone', { name: tool.title }))
        entry = { ...(await this.marketSkills.add(tool.skill)), agents: 'all', on: true }
      }
      await this.settingsCall({
        kind: 'change',
        patch: { marketplace: { skillsEdit: { put: [entry] } } },
      })
      return
    }
    const own = keptTool(marketplace.mcp, tool.ref)
    if (own?.on) return
    let entry: MarketServer
    if (own) {
      entry = { ...own, on: true }
    } else {
      const server = tool.server
      if (!server) throw notFound(t('workflow.toolGone', { name: tool.title }))
      const kettu = listingIdOf(server.id) !== null
      entry = {
        id: server.id,
        name: serverName(kettu ? server.title : server.id, marketplace.mcp),
        title: server.title,
        source: kettu ? 'kettu' : 'registry',
        version: server.version,
        spec: server.spec,
        agents: 'all',
        on: true,
      }
    }
    await this.settingsCall({
      kind: 'change',
      patch: { marketplace: { mcpEdit: { put: [entry] } } },
    })
  }

  /** Makes a Marketplace API call through main or the daemon, which hold the access token. */
  private marketCall<K extends MarketCall['kind']>(
    call: Extract<MarketCall, { kind: K }>,
  ): Promise<MarketResults[K]> {
    const callId = this.nextMarketCall++
    return new Promise<MarketCallAnswer>((resolve) => {
      this.marketCalls.set(callId, resolve)
      this.options.send({ type: 'host:market-call', callId, call })
    }).then((answer) => {
      if ('error' in answer) throw new MarketCallError(answer.error)
      return answer.result as MarketResults[K]
    })
  }

  /** A first publish's publisher name; a name the service refuses keeps the card waiting. */
  private async setPublisher(handle: string): Promise<void> {
    if (!HANDLE.test(handle))
      throw new HostError('invalid_params', t('marketPublish.handleInvalid'))
    try {
      await this.marketTools.setPublisher(handle)
    } catch (error) {
      if (!(error instanceof MarketCallError)) throw error
      const { code, message } = error.failure
      if (code === 'handle_taken') {
        throw new HostError('conflict', t('marketPublish.handleTaken', { handle }))
      }
      if (code === 'invalid_request') {
        throw new HostError('invalid_params', t('marketPublish.handleInvalid'))
      }
      throw new HostError('unavailable', t('marketPublish.publisherFailed', { reason: message }))
    }
  }

  /** Moves the paths to the system's trash, which only main reaches; the daemon has none. */
  private async trash(paths: string[]): Promise<void> {
    const callId = this.nextTrashCall++
    const error = await new Promise<string | null>((resolve) => {
      this.trashCalls.set(callId, resolve)
      this.options.send({ type: 'host:trash-call', callId, paths })
    })
    if (error !== null) throw new HostError('unavailable', error)
  }

  /** `trash-result`: main's or the daemon's answer to a trash call. */
  trashResult(callId: number, error: string | null): void {
    const resolve = this.trashCalls.get(callId)
    if (!resolve) return
    this.trashCalls.delete(callId)
    resolve(error)
  }

  /** 请求主进程在本地文件管理器中打开目录或高亮文件；无主进程响应时安全超时返回 false。 */
  private async revealPath(targetPath: string, isDirectory: boolean): Promise<boolean> {
    if (this.options.revealPath) {
      return this.options.revealPath(targetPath, isDirectory).catch(() => false)
    }
    const callId = this.nextRevealCall++
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.revealCalls.delete(callId)) return
        resolve(false)
      }, 5_000)
      timer.unref?.()
      this.revealCalls.set(callId, (ok) => {
        clearTimeout(timer)
        resolve(ok)
      })
      this.options.send({ type: 'host:reveal-path', callId, path: targetPath, isDirectory })
    })
  }

  /** `reveal-path-result`: main's answer to a local file-manager reveal request. */
  revealPathResult(callId: number, ok: boolean): void {
    const resolve = this.revealCalls.get(callId)
    if (!resolve) return
    this.revealCalls.delete(callId)
    resolve(ok)
  }

  /** 请求主进程在宿主机系统默认浏览器中打开 http(s) 登录链接；无响应或超时时安全返回 false。 */
  private async openBrowser(url: string): Promise<boolean> {
    const parsed = URL.parse(url)
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return false
    if (this.options.openBrowser) {
      return this.options.openBrowser(url).catch(() => false)
    }
    const callId = this.nextOpenBrowserCall++
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.openBrowserCalls.delete(callId)) return
        resolve(false)
      }, 5_000)
      timer.unref?.()
      this.openBrowserCalls.set(callId, (ok) => {
        clearTimeout(timer)
        resolve(ok)
      })
      this.options.send({ type: 'host:open-browser', callId, url })
    })
  }

  /** `open-browser-result`：接收主进程或无头 daemon 对宿主机打开浏览器请求的应答。 */
  openBrowserResult(callId: number, ok: boolean): void {
    const resolve = this.openBrowserCalls.get(callId)
    if (!resolve) return
    this.openBrowserCalls.delete(callId)
    resolve(ok)
  }

  private focusWindow(): void {
    if (this.options.focusWindow) {
      this.options.focusWindow()
      return
    }
    this.options.send({ type: 'host:focus-window' })
  }

  private async resolveDecisionArtifactFrame(
    projectPath: string,
    artifactId: string,
    frame: string,
  ): Promise<{ version: number; width?: number; height?: number } | { error: string }> {
    try {
      const found = await this.artifacts.read(
        artifactId,
        projectPath ? { project: projectPath } : {},
      )
      const canvasFile = found.files.find((file) => file.path === CANVAS_FILE)
      if (!canvasFile) {
        return {
          error: `Artifact "${artifactId}" is not a canvas artifact (missing ${CANVAS_FILE}).`,
        }
      }
      const raw = (await this.artifacts.bytes(found, canvasFile)).toString('utf8')
      const doc = parseCanvasDoc(raw)
      const page = doc.pages.find((item) => item.id === frame)
      if (!page) {
        const available = doc.pages.map((item) => item.id).join(', ')
        return {
          error: available
            ? `Artifact "${artifactId}" has no frame "${frame}". Available frames: ${available}.`
            : `Artifact "${artifactId}" has no frames in its canvas.`,
        }
      }
      return {
        version: found.version.version,
        width: page.width,
        height: page.height,
      }
    } catch (error) {
      if (error instanceof ArtifactError) return { error: error.english }
      return { error: (error as Error).message || `Could not read artifact "${artifactId}".` }
    }
  }

  private async resolveInboxArtifactInfo(
    projectPath: string,
    artifactId: string,
  ): Promise<{ title: string; version?: number } | null> {
    try {
      const found = await this.artifacts.read(
        artifactId,
        projectPath ? { project: projectPath } : {},
      )
      return {
        title: found.artifact.title,
        version: found.version.version,
      }
    } catch {
      return null
    }
  }

  private postInboxFromTool(sessionId: string, req: PostInboxRequest): PostInboxResult | null {
    const meta = this.sessions.inboxSessionMeta(sessionId)
    if (!meta) return null
    if (req.blobs.length > 0) {
      this.sessions.storeSessionBlobs(sessionId, req.blobs)
    }
    if (req.kind === 'report' || req.kind === 'failed') {
      this.agentInbox.resolveOpenForSessions([sessionId], {
        kinds: ['report', 'failed'],
        autoGeneratedOnly: true,
        ...(meta.turnId !== undefined ? { excludeTurnId: meta.turnId } : {}),
        label: 'Superseded',
        outcome: 'Superseded by a newer turn',
      })
    }
    const created = this.agentInbox.add({
      ...meta,
      kind: req.kind,
      renderKind: req.renderKind,
      title: req.title,
      ...(req.context !== undefined ? { context: req.context } : {}),
      ...(req.options ? { options: req.options } : {}),
      ...(req.facts ? { facts: req.facts } : {}),
      ...(req.suggestions ? { suggestions: req.suggestions } : {}),
      ...(req.link ? { link: req.link } : {}),
      ...(req.artifacts ? { artifacts: req.artifacts } : {}),
      unread: true,
    })
    return { id: created.id, title: created.title, status: 'open' }
  }

  private async answerAgentInbox(
    params: { id: string; answer: AgentInboxAnswer; label?: string },
    portId?: string,
    device?: FromDevice,
  ): Promise<{ item: AgentInboxItem }> {
    const open = this.agentInbox.requireAnswerable(params.id, params.answer)
    const notify = shouldNotifySessionOnInboxAnswer(open, params.answer)
    const resolvedLabel = params.label?.trim() || defaultAgentInboxAnswerLabel(open, params.answer)
    const outcome = notify
      ? 'Sent follow-up to session'
      : params.answer === 'archive'
        ? 'Archived'
        : open.kind === 'default_chosen' && params.answer !== 'decline'
          ? 'Kept the default'
          : params.answer === 'decline'
            ? 'Declined'
            : 'Archived'
    const item = this.agentInbox.markAnswered(params.id, params.answer, {
      label: resolvedLabel,
      outcome,
    })
    if (notify) {
      const text = typeof params.answer === 'object' ? params.answer.text?.trim() : undefined
      const prompt = formatAgentInboxFollowUpPrompt(open, params.answer, resolvedLabel)
      const event: FromKettuEvent = {
        kind: 'inbox_answer',
        inboxId: open.id,
        inboxKind: open.kind,
        title: open.title,
        label: resolvedLabel,
        ...(text ? { note: text } : {}),
      }
      await this.sessions.deliverInboxAnswer(open.sessionId, prompt, event, portId, device)
    }
    return { item }
  }

  private renderDecisionPreviewPng(
    target:
      | { kind: 'html'; html: string; width: number; height: number }
      | { kind: 'artifact'; artifactId: string; version: number; frame: string },
  ): Promise<DecisionRenderedPng | null> {
    if (this.options.isDesktopApp !== true && this.options.hasMainBrowser !== true) {
      return Promise.resolve(null)
    }
    const callId = this.nextDecisionRenderCall++
    return new Promise<DecisionRenderedPng | null>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.decisionRenderCalls.delete(callId)) return
        resolve(null)
      }, 15_000)
      timer.unref?.()
      this.decisionRenderCalls.set(callId, (result) => {
        clearTimeout(timer)
        resolve(result)
      })
      this.options.send({ type: 'host:decision-render', callId, target })
    })
  }

  /** `decision-render-result`: main's offscreen PNG capture for a decision card preview. */
  decisionRenderResult(
    callId: number,
    pngBase64: string | null,
    width?: number,
    height?: number,
  ): void {
    const resolve = this.decisionRenderCalls.get(callId)
    if (!resolve) return
    this.decisionRenderCalls.delete(callId)
    if (!pngBase64) {
      resolve(null)
      return
    }
    const buf = Buffer.from(pngBase64, 'base64')
    resolve({
      bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
    })
  }

  /** Probes macOS Full Disk Access via main (desktop app) or directly from a fresh child process. */
  private probeFileAccess(): Promise<FileAccessStatus> {
    if (this.options.platform !== 'darwin') return Promise.resolve('unknown')
    const isDesktop = this.options.isDesktopApp === true || this.options.hasMainBrowser === true
    if (!isDesktop) return probeFullDiskAccess({ platform: this.options.platform })
    const callId = this.nextFileAccessCall++
    return new Promise<FileAccessStatus>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.fileAccessProbeCalls.delete(callId)) return
        resolve('unknown')
      }, 4_000)
      timer.unref?.()
      this.fileAccessProbeCalls.set(callId, (status) => {
        clearTimeout(timer)
        resolve(status)
      })
      this.options.send({ type: 'host:file-access-probe', callId })
    })
  }

  fileAccessProbeResult(callId: number, status: FileAccessStatus): void {
    const resolve = this.fileAccessProbeCalls.get(callId)
    if (!resolve) return
    this.fileAccessProbeCalls.delete(callId)
    resolve(status)
  }

  private pickAndCopyFileViaMain(
    sessionId: string,
    defaultPath: string,
  ): Promise<{ copied?: FileAccessCopiedFile; cancelled?: boolean; error?: string }> {
    const callId = this.nextFileAccessCall++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.fileAccessPickCalls.delete(callId)) return
        resolve({ cancelled: true })
      }, 10 * 60_000)
      timer.unref?.()
      this.fileAccessPickCalls.set(callId, (res) => {
        clearTimeout(timer)
        resolve(res)
      })
      this.options.send({
        type: 'host:file-access-pick-copy',
        callId,
        sessionId,
        defaultPath,
        destDir: this.attachments.sentFolder,
      })
    })
  }

  fileAccessPickCopyResult(
    callId: number,
    res: { copied?: FileAccessCopiedFile; cancelled?: boolean; error?: string },
  ): void {
    const resolve = this.fileAccessPickCalls.get(callId)
    if (!resolve) return
    this.fileAccessPickCalls.delete(callId)
    resolve(res)
  }

  private copyProtectedAttachmentViaMain(
    sourcePath: string,
    destDir: string,
  ): Promise<string | null> {
    const callId = this.nextFileAccessCall++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.fileAccessCopyProtectedCalls.delete(callId)) return
        resolve(null)
      }, 10_000)
      timer.unref?.()
      this.fileAccessCopyProtectedCalls.set(callId, (res) => {
        clearTimeout(timer)
        resolve(res.copiedPath)
      })
      this.options.send({
        type: 'host:file-access-copy-protected',
        callId,
        sourcePath,
        destDir,
      })
    })
  }

  fileAccessCopyProtectedResult(callId: number, copiedPath: string | null, error?: string): void {
    const resolve = this.fileAccessCopyProtectedCalls.get(callId)
    if (!resolve) return
    this.fileAccessCopyProtectedCalls.delete(callId)
    resolve({ copiedPath, ...(error ? { error } : {}) })
  }

  private requestFileAccessReopenViaMain(params: {
    sessionId: string
    entryId: string
    paths: string[]
    access: FileAccessMode
    source: 'tool' | 'fallback'
  }): Promise<{ ok: boolean; error?: string }> {
    const callId = this.nextFileAccessCall++
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.fileAccessReopenCalls.delete(callId)) return
        resolve({ ok: false, error: 'Timed out waiting to reopen Kettu' })
      }, 10_000)
      timer.unref?.()
      this.fileAccessReopenCalls.set(callId, (res) => {
        clearTimeout(timer)
        resolve(res)
      })
      this.options.send({ type: 'host:file-access-reopen', callId, ...params })
    })
  }

  fileAccessReopenResult(callId: number, ok: boolean, error?: string): void {
    const resolve = this.fileAccessReopenCalls.get(callId)
    if (!resolve) return
    this.fileAccessReopenCalls.delete(callId)
    resolve({ ok, ...(error ? { error } : {}) })
  }

  /** Asks main or the daemon to resolve the OS system proxy for an http(s) URL. */
  private async resolveSystemProxy(url: string): Promise<string | null> {
    if (this.options.resolveSystemProxy) {
      return this.options.resolveSystemProxy(url).catch(() => null)
    }
    if (!this.options.canResolveSystemProxy) return null
    const callId = this.nextProxyCall++
    return new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.proxyCalls.delete(callId)) return
        resolve(null)
      }, 1_500)
      timer.unref?.()
      this.proxyCalls.set(callId, (proxy) => {
        clearTimeout(timer)
        resolve(proxy)
      })
      this.options.send({ type: 'host:resolve-proxy', callId, url })
    })
  }

  /** `proxy-result`: main's or the daemon's answer to an OS system proxy lookup. */
  proxyResult(callId: number, proxy: string | null): void {
    const resolve = this.proxyCalls.get(callId)
    if (!resolve) return
    this.proxyCalls.delete(callId)
    resolve(proxy)
  }

  /**
   * The installed protocol converter, downloaded first when missing. One install runs at a time;
   * its progress and outcome reach every window as `protocolBridge.changed`.
   */
  private installProtocolBridge(): Promise<string> {
    if (this.protocolBridgeInstall) return this.protocolBridgeInstall
    const progress = (percent: number): void => {
      const next = Math.max(0, Math.min(100, Math.round(percent)))
      const current = this.protocolBridgeStatus
      if (current.state === 'downloading' && current.percent === next) return
      this.setProtocolBridgeStatus({ state: 'downloading', percent: next })
    }
    const run = this.options.ensureProtocolBridge
      ? this.options.ensureProtocolBridge(progress)
      : new Promise<string>((resolve, reject) => {
          const callId = this.nextProtocolBridgeCall++
          this.protocolBridgeCalls.set(callId, {
            progress,
            settle: (answer) => {
              if (answer.path) resolve(answer.path)
              else
                reject(
                  new ProtocolBridgeInstallError(
                    answer.error ?? { code: 'unknown', message: 'No answer from the installer' },
                  ),
                )
            },
          })
          this.options.send({ type: 'host:protocol-bridge', callId })
        })
    const task = run.then(
      (binary) => {
        this.setProtocolBridgeStatus({ state: 'ready' })
        return binary
      },
      (error: unknown) => {
        const failure =
          error instanceof ProtocolBridgeInstallError
            ? error.failure
            : { code: 'unknown' as const, message: (error as Error)?.message ?? String(error) }
        this.diagnostics.log('warn', `Could not install the protocol converter: ${failure.message}`)
        this.setProtocolBridgeStatus({ state: 'failed', ...failure })
        throw error instanceof ProtocolBridgeInstallError
          ? error
          : new ProtocolBridgeInstallError(failure)
      },
    )
    this.protocolBridgeInstall = task.finally(() => {
      this.protocolBridgeInstall = null
    })
    return this.protocolBridgeInstall
  }

  private setProtocolBridgeStatus(status: ProtocolBridgeStatus): void {
    this.protocolBridgeStatus = status
    this.hub.broadcast({ type: 'protocolBridge.changed', status })
  }

  /** `protocol-bridge-progress`: how far main's or the daemon's download has come. */
  protocolBridgeProgress(callId: number, percent: number): void {
    this.protocolBridgeCalls.get(callId)?.progress(percent)
  }

  /** `protocol-bridge-result`: main's or the daemon's installed converter, or why it is not. */
  protocolBridgeResult(callId: number, answer: ProtocolBridgeAnswer): void {
    const call = this.protocolBridgeCalls.get(callId)
    if (!call) return
    this.protocolBridgeCalls.delete(callId)
    call.settle(answer)
  }

  /** Low-level settings call returning the full `SettingsCallAnswer` (including `addedAgentId`). */
  private settingsCallRaw(call: SettingsCall): Promise<SettingsCallAnswer> {
    const callId = this.nextSettingsCall++
    return new Promise<SettingsCallAnswer>((resolve) => {
      this.settingsCalls.set(callId, resolve)
      this.options.send({ type: 'host:settings-call', callId, call })
    })
  }

  /** Reads or changes the settings through main or the daemon, which keep the file. */
  private settingsCall(call: SettingsCall): Promise<SettingsSnapshot> {
    return this.settingsCallRaw(call).then((answer) => {
      if ('error' in answer) throw new Error(answer.error)
      return answer.result
    })
  }

  private readonly saveSkill = (skill: MarketSkill): Promise<SettingsSnapshot> =>
    this.settingsCall({
      kind: 'change',
      patch: { marketplace: { skillsEdit: { put: [skill] } } },
      copies: true,
    })

  /**
   * Registers an isolated CLI config directory on disk as an independent Kettu Agent without
   * reading, decrypting, or copying any credentials. Idempotent if the directory is already owned.
   * Main and the daemon take the folder on this host's word, and a paired device may call this, so
   * only a directory discovery finds by itself passes; any other is added in Settings.
   */
  private async registerImportConfigDir(
    params: RegisterImportConfigDirParams,
  ): Promise<RegisterImportConfigDirResult> {
    const { harnessId } = params
    if (!MULTI_AGENT_HARNESSES.includes(harnessId)) {
      throw invalidParams(`Harness "${harnessId}" does not support isolated config directories`)
    }
    const home = this.options.homeDir ?? os.homedir()
    const platform = this.options.platform
    const resolvedDir = await realpath(params.configDir).catch(() => null)
    if (!resolvedDir) {
      throw notFound(`Configuration directory does not exist: ${params.configDir}`)
    }
    const info = await stat(resolvedDir).catch(() => null)
    if (!info?.isDirectory()) {
      throw invalidParams(`Configuration path is not a directory: ${params.configDir}`)
    }

    const wantedKey = await canonicalizeConfigDir(resolvedDir, home, platform)
    await this.env.ready()
    const env = this.env.agentEnv(harnessId)
    const defaultDir = primaryConfigDirFor(
      harnessId,
      env,
      home,
      platform,
      this.settings.agents[harnessId]?.configDir ?? null,
    )
    const defaultKey = await canonicalizeConfigDir(defaultDir, home, platform)
    if (wantedKey === defaultKey) {
      return {
        agentId: harnessId,
        name: this.agents.name(harnessId),
        configDir: defaultDir,
        alreadyRegistered: true,
      }
    }
    for (const added of this.settings.addedAgents) {
      if (harnessOf(added.id) !== harnessId) continue
      const addedKey = await canonicalizeConfigDir(added.configDir, home, platform)
      if (addedKey === wantedKey) {
        return {
          agentId: added.id,
          name: added.name,
          configDir: added.configDir,
          alreadyRegistered: true,
        }
      }
    }

    if (!(await this.importDiscovery.findRegistrable(harnessId, resolvedDir))) {
      throw new HostError(
        'restricted',
        `Not an isolated ${harnessId} configuration directory found on this host: ${params.configDir}`,
      )
    }

    const chosenName =
      params.name?.trim() || suggestAgentNameForConfigDir(harnessId, resolvedDir, platform)
    const answer = await this.settingsCallRaw({
      kind: 'addAgent',
      harnessId,
      name: chosenName,
      configDir: resolvedDir,
    })
    if ('error' in answer) {
      throw new HostError('restricted', answer.error)
    }
    const addedId =
      answer.addedAgentId ??
      answer.result.file.addedAgents.find(
        (item) => harnessOf(item.id) === harnessId && item.configDir === resolvedDir,
      )?.id
    if (!addedId) {
      throw new HostError('internal', 'Failed to register isolated configuration directory')
    }
    // Synchronize the new AddedAgent into this host's in-memory settings immediately so follow-up
    // imports in the same flow can address the newly registered agent without waiting on IPC lag.
    if (!this.settings.addedAgents.some((item) => item.id === addedId)) {
      const addedRecord = answer.result.file.addedAgents.find((item) => item.id === addedId)
      if (addedRecord) {
        await this.updateSettings({
          ...this.settings,
          addedAgents: [...this.settings.addedAgents, addedRecord],
        })
      }
    }
    return {
      agentId: addedId,
      name: chosenName,
      configDir: resolvedDir,
      alreadyRegistered: false,
    }
  }

  /** `settings-result`: main's or the daemon's answer to a settings call. */
  settingsResult(callId: number, answer: SettingsCallAnswer): void {
    const resolve = this.settingsCalls.get(callId)
    if (!resolve) return
    this.settingsCalls.delete(callId)
    resolve(answer)
  }

  /** Lists, installs, or undoes themes via main's or the daemon's ThemeStore. */
  private themeCall(call: ThemeCall): Promise<ThemeCallResult> {
    const callId = this.nextThemeCall++
    return new Promise<ThemeCallAnswer>((resolve) => {
      this.themeCalls.set(callId, resolve)
      this.options.send({ type: 'host:theme-call', callId, call })
    }).then((answer) => {
      if ('error' in answer) throw new Error(answer.error)
      return answer.result
    })
  }

  /** `theme-result`: main's or the daemon's answer to a theme call. */
  themeResult(callId: number, answer: ThemeCallAnswer): void {
    const resolve = this.themeCalls.get(callId)
    if (!resolve) return
    this.themeCalls.delete(callId)
    resolve(answer)
  }

  /** What the settings tools read of the host itself: its agents and harnesses, and their facts. */
  private async settingsLocal(): Promise<LocalFacts> {
    const statuses = this.agents
      .statuses()
      .filter((status) => status.registered !== false && status.uninstalled !== true)
    const facts: SettingFacts = {}
    const modes: Partial<Record<AgentId, { value: string; name: string }[]>> = {}
    for (const status of statuses) {
      const account = status.account
      facts[`agents.account:${status.id}`] =
        account && account.kind !== 'none'
          ? [account.label, account.email].filter(Boolean).join(' · ') || null
          : null
      // Only whether a key is set; its value stays where Kettu keeps it.
      facts[`agents.api-key:${status.id}`] = status.apiKey ? status.apiKey.set : null
      if (
        takesStartMode(status.id) &&
        (!takesOptionalPermissionModes(status.id) || piPermissionModesEnabled(this.settings))
      ) {
        const option = this.optionsShown(status.id)?.config.find(
          (o) => o.category === 'mode' && o.type === 'select' && !!o.choices?.length,
        )
        if (option?.choices) {
          modes[status.id] = option.choices.map((choice) => ({
            value: choice.value,
            name: choice.name,
          }))
        }
      }
    }
    const harnesses = new Map(statuses.map((s) => [s.harnessId, s.harnessName]))
    facts['agents.agents'] = statuses.length
    facts['harnesses.installed'] = harnesses.size
    facts['archived.sessions'] = this.sessions.archivedSessionCount()
    facts['memory.enabled'] = this.memory.enabled
    facts['memory.botEnabled'] = this.memory.botEnabled
    const memoryProviders = this.memory.providersConfig()
    facts['memory.defaultBackend'] = memoryProviders.defaultBackend
    facts['memory.layerOverrides.global'] = memoryProviders.layerOverrides?.global ?? null
    facts['memory.layerOverrides.project'] = memoryProviders.layerOverrides?.project ?? null
    facts['memory.layerOverrides.bot'] = memoryProviders.layerOverrides?.bot ?? null
    facts['agents.workflow-suggest'] = this.workflowLibrary.suggest
    try {
      facts['artifacts.page-permissions'] = (await this.consents.list()).length
    } catch {
      // Unread lists go without a count.
    }
    try {
      await this.deviceAccess.ready
      facts['devices.allowed-devices'] = this.deviceAccess.list().length
    } catch {
      // As above.
    }
    const plugins = pluginCatalog(await this.plugins.list(), this.settings.locale, facts)
    const memoryBackends = this.plugins
      .memoryBackends(this.settings.locale)
      .map(({ id, name, layers }) => ({ id, name, layers }))
    return {
      agents: statuses.map((status) => ({
        id: status.id,
        name: status.name,
        harnessId: status.harnessId,
      })),
      harnesses: [...harnesses].map(([id, name]) => ({ id, name })),
      modes,
      plugins,
      memoryBackends,
      facts,
    }
  }

  /**
   * open_settings: Settings opens at the row in the desktop windows that show the session, a
   * desktop app connected as a device included; a row of the desktop app's own only in this
   * computer's windows. False when no such window shows it.
   */
  private openSettings(sessionId: string, target: SettingsTarget): boolean {
    const page = this.sessions.browserSession(sessionId)
    const candidates = new Set(this.sessions.showing(sessionId))
    if (candidates.size === 0 && page && page !== sessionId) {
      for (const portId of this.sessions.showing(page)) candidates.add(portId)
    }
    const ports = [...candidates].filter((portId) => {
      if (!this.hub.isInteractivePort(portId)) return false
      const device = this.hub.deviceOf(portId)
      return device === null || (!target.desktop && device.browser === true)
    })
    if (ports.length === 0) return false
    this.hub.send(ports, {
      type: 'settings.open',
      section: target.section,
      item: target.item,
      row: target.row,
    })
    return true
  }

  /** Undo on a settings line: the rows go back, unless one changed again since. */
  private async undoSettings(sessionId: string, entryId: string): Promise<void> {
    const items = this.sessions.settingsChange(sessionId, entryId)
    try {
      await this.settingsTools.undo(items)
    } catch (error) {
      if (error instanceof StaleUndo) {
        this.sessions.settingsSettled(sessionId, entryId, { kind: 'changed', stale: true })
        throw new HostError('conflict', error.message)
      }
      throw new HostError('unavailable', (error as Error).message)
    }
    this.sessions.settingsSettled(sessionId, entryId, { kind: 'changed', undone: true })
  }

  /** Undo on the line of an install for one Bot; false for any other line. */
  private async undoBotTool(sessionId: string, entryId: string): Promise<boolean> {
    const given = await this.sessions.botToolOn(sessionId, entryId)
    if (!given) return false
    const settle = (outcome: { kind: 'done'; undone: true } | { kind: 'done'; stale: true }) =>
      given.tool.kind === 'mcp'
        ? this.sessions.mcpSettled(sessionId, entryId, outcome)
        : this.sessions.extensionSettled(sessionId, entryId, outcome)
    try {
      await this.botAdds.undo(given.bot, given.tool)
    } catch (error) {
      settle({ kind: 'done', stale: true })
      throw new HostError('conflict', (error as Error).message)
    }
    settle({ kind: 'done', undone: true })
    return true
  }

  /** Undo on the line of an agent's MCP switches: they go back, unless one changed again since. */
  private async undoMcp(sessionId: string, entryId: string): Promise<void> {
    if (await this.undoBotTool(sessionId, entryId)) return
    const restore = this.sessions.mcpChange(sessionId, entryId)
    try {
      await this.mcpTools.undo(restore)
    } catch (error) {
      if (error instanceof McpStaleUndo) {
        this.sessions.mcpSettled(sessionId, entryId, { kind: 'done', stale: true })
        throw new HostError('conflict', error.message)
      }
      throw new HostError('unavailable', (error as Error).message)
    }
    this.sessions.mcpSettled(sessionId, entryId, { kind: 'done', undone: true })
  }

  /** Undo on an extension install or switch line: reverts unless modified externally since. */
  private async undoExtension(sessionId: string, entryId: string): Promise<void> {
    if (await this.undoBotTool(sessionId, entryId)) return
    const restore = this.sessions.extensionChange(sessionId, entryId)
    try {
      await this.extensionTools.undo(restore)
    } catch (error) {
      if (error instanceof ExtensionStaleUndo) {
        this.sessions.extensionSettled(sessionId, entryId, { kind: 'done', stale: true })
        throw new HostError('conflict', error.message)
      }
      throw new HostError('unavailable', (error as Error).message)
    }
    this.sessions.extensionSettled(sessionId, entryId, { kind: 'done', undone: true })
  }

  private previewMcp(text: string, portId: string): McpDiscoveryRow[] {
    this.mcpDrafts.delete(portId)
    const drafts = new Map(parseMcpPaste(text).map((entry) => [mcpId(), entry]))
    this.mcpDrafts.set(portId, drafts)
    const names = new Set(this.settings.marketplace.mcp.map(({ name }) => name))
    return [...drafts].map(([id, { name, spec, secrets }]) => ({
      id,
      name,
      spec,
      sources: [{ id, path: '', name, keys: Object.keys(secrets) }],
      differentKeys: [],
      existing: [],
      isNew: false,
      nameConflict: !MARKET_NAME.test(name) || names.has(name) || name === 'kettu',
    }))
  }

  private async addMcp(choices: McpImportChoice[], portId: string): Promise<string[]> {
    const drafts = this.mcpDrafts.get(portId)
    const selected = new Set<string>()
    const entries = choices.map(({ id, name, agents }) => {
      const draft = drafts?.get(id)
      if (!draft || selected.has(id) || !MARKET_NAME.test(name) || name === 'kettu') {
        throw new HostError(
          'invalid_params',
          'Review each MCP server and choose an available name.',
        )
      }
      selected.add(id)
      const server = importedServer('manual:' + mcpId(), draft, name, agents, [])
      delete server.importedFrom
      return { server, secrets: draft.secrets }
    })
    const ids = await this.installMcp(entries)
    if (this.mcpDrafts.get(portId) === drafts) this.mcpDrafts.delete(portId)
    return ids
  }

  private async installMcp(entries: PreparedMcpImport[]): Promise<string[]> {
    const callId = this.nextMcpInstall++
    const error = await new Promise<string | null>((resolve) => {
      this.mcpInstallCalls.set(callId, resolve)
      this.options.send({ type: 'host:mcp-install', callId, entries })
    })
    if (error) throw new HostError('unavailable', error)
    for (const { server, secrets, project } of entries) {
      void this.checkMcpServer(server, new Map(Object.entries(secrets)), project)
    }
    this.hub.broadcast({ type: 'market.discoveryChanged' })
    return entries.map(({ server }) => server.id)
  }

  /** A takeover call, its failures told apart: a file that changed, or one Kettu cannot write. */
  private async mcpTerminalCall<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      if (error instanceof HostError) throw error
      if (error instanceof McpTerminalStale) {
        throw new HostError('conflict', formatMcpTerminalError(error))
      }
      throw new HostError('unavailable', formatMcpTerminalError(error))
    }
  }

  mcpBackupKeyResult(callId: number, error: string | null): void {
    const resolve = this.mcpBackupKeyCalls.get(callId)
    this.mcpBackupKeyCalls.delete(callId)
    resolve?.(error)
  }

  /** Has main make the key store's backup key, which arrives with host:market-keys. */
  private async ensureBackupKey(): Promise<void> {
    if (this.backupKey) return
    const callId = this.nextMcpInstall++
    const error = await new Promise<string | null>((resolve) => {
      this.mcpBackupKeyCalls.set(callId, resolve)
      this.options.send({ type: 'host:mcp-backup-key', callId })
    })
    if (error) throw new HostError('unavailable', error)
    if (!this.backupKey) throw new HostError('unavailable', 'The key store sent no backup key')
  }

  /** Settles once the library holds what `done` looks for, or fails after a while. */
  private waitForLibrary(done: () => boolean): Promise<void> {
    if (done()) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.libraryWaiters.delete(check)
        reject(new HostError('unavailable', 'The MCP library did not change in time'))
      }, 15_000)
      const check = (): boolean => {
        if (!done()) return false
        clearTimeout(timer)
        resolve()
        return true
      }
      this.libraryWaiters.add(check)
    })
  }

  /** The apps a takeover can change that are installed, looked for again after a minute. */
  private terminalApps(): Promise<McpTerminalApp[]> {
    const now = Date.now()
    if (!this.appsSeen || now - this.appsSeen.at > 60_000) {
      const { platform } = this.options
      this.appsSeen = {
        at: now,
        apps: installedTerminalApps({
          platform,
          home: this.options.homeDir ?? os.homedir(),
          env: this.env.agentEnv(),
          find: (command) =>
            findCommand(command, {
              platform,
              env: this.env.agentEnv() as Env,
              isExecutable: (file) => isExecutableFile(file, platform),
            }),
        }),
      }
    }
    return this.appsSeen.apps
  }

  /**
   * A file's own entries into the library, as the import window would: an agent's for it alone,
   * an app's for every agent, as the import window offers them.
   */
  private async importOwnMcp(
    target: McpTerminalTarget,
    items: readonly { source: McpConfigSource; name: string }[],
  ): Promise<void> {
    const discovery = await this.mcpDiscovery.scan()
    const choices: McpImportChoice[] = items.map(({ source, name }) => {
      for (const row of discovery.servers) {
        const found = row.sources.find(
          (item) =>
            item.path === source.path &&
            item.agentId === source.agentId &&
            item.app === source.app &&
            item.name === source.entryName &&
            !item.project,
        )
        if (found) {
          const agents = terminalApp(target) ? ('all' as const) : [target as AgentId]
          return { id: row.id, sourceId: found.id, name, agents }
        }
      }
      throw new McpTerminalStale(`${source.entryName ?? name} changed. Review it again.`)
    })
    const ids = await this.installMcp(this.mcpDiscovery.prepare(choices))
    await this.waitForLibrary(() =>
      ids.every((id) => this.settings.marketplace.mcp.some((server) => server.id === id)),
    )
  }

  /** Library servers given to `agentId` too, for the agent's own entries they are. */
  private async giveMcpTo(agentId: AgentId, serverIds: readonly string[]): Promise<void> {
    const put = this.settings.marketplace.mcp
      .filter((server) => serverIds.includes(server.id) && server.agents !== 'all')
      .map((server) => ({
        ...server,
        agents: [...new Set([...(server.agents as AgentId[]), agentId])],
      }))
    if (put.length === 0) return
    await this.settingsCall({ kind: 'change', patch: { marketplace: { mcpEdit: { put } } } })
    await this.waitForLibrary(() =>
      serverIds.every((id) => {
        const server = this.settings.marketplace.mcp.find((item) => item.id === id)
        return !server || serverFor(server, agentId)
      }),
    )
  }

  /** 通知主进程当前内置 MCP 端口与外部 HTTP MCP 端口，防止浏览器页面访问本机服务端点。 */
  private sendServicePorts(): void {
    this.options.send({
      type: 'host:service-port',
      port: this.artifactService.listeningPort,
      externalPort: this.artifactService.externalListeningPort,
    })
  }

  private emitCliSessionEvent(event: CliSessionEvent): void {
    for (const listener of [...this.cliSessionListeners]) {
      try {
        listener(event)
      } catch {
        // Keep session broadcasts resilient to listener errors.
      }
    }
  }

  private syncCliAgents(): void {
    this.artifactService.configureCliAgents(resolveCliAgentsSettings(this.settings.cli?.agents))
  }

  /** 将 `mcp.kettu.external` 设置同步到 `ArtifactService`（必要时生成 0600 令牌并启停独立 HTTP 服务）。 */
  private syncExternalMcp(): Promise<void> {
    const task = this.externalMcpSyncChain.then(async () => {
      const external = resolveExternalMcpSettings(this.settings.mcp.kettu.external)
      if (external.enabled && external.httpEnabled) {
        this.externalMcpToken = await loadOrCreateExternalMcpToken(this.options.userDataPath)
      } else if (this.externalMcpToken === null) {
        this.externalMcpToken = await readExternalMcpToken(this.options.userDataPath)
      }
      await this.artifactService.configureExternal(external, this.externalMcpToken)
      this.sendServicePorts()
    })
    this.externalMcpSyncChain = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  /** 响应 daemon 主进程的状态查询或令牌轮换请求，等待配置落稳后回传最新状态。 */
  async externalMcpStatusForHost(requestId: number, rotateToken = false): Promise<void> {
    if (rotateToken) {
      const task = this.externalMcpSyncChain.then(async () => {
        this.externalMcpToken = await rotateExternalMcpToken(this.options.userDataPath)
        const external = resolveExternalMcpSettings(this.settings.mcp.kettu.external)
        await this.artifactService.configureExternal(external, this.externalMcpToken)
        this.sendServicePorts()
      })
      this.externalMcpSyncChain = task.then(
        () => undefined,
        () => undefined,
      )
      await task
    }
    const status = await this.externalMcpStatus()
    this.options.send({ type: 'host:external-mcp-status', requestId, status })
  }

  /** The agent a tool's caller stands for: a caller without a session, the user's default one. */
  private callerAgent(callerId: string): AgentId | null {
    return isExternalStarter(callerId) || pluginOfCaller(callerId) !== null
      ? (this.settings.defaultAgent ?? 'claude-code')
      : this.sessions.sessionAgent(callerId)
  }

  /** 将外部 MCP 客户端传入的工作目录解析为最深匹配的已注册项目与规范目录。 */
  private resolveExternalMcpContext(rawDir: string | null): { project: string; folder: string } {
    const trimmed = rawDir?.trim() ?? ''
    if (!trimmed || !path.isAbsolute(trimmed)) return { project: '', folder: '' }
    const folder = path.resolve(trimmed)
    const project = this.projects
      .list()
      .map((item) => item.path)
      .filter(
        (item) =>
          folder === item || folder.startsWith(item.endsWith(path.sep) ? item : item + path.sep),
      )
      .sort((a, b) => b.length - a.length)[0]
    return { project: project ?? '', folder }
  }

  /** 外部 MCP 连接断开或插件停用时回收其占用的设备租约、终端、浏览器标签、桌面操控与 SSH 连接，防止资源泄漏。 */
  private async releaseExternalMcpResources(connId: string): Promise<void> {
    this.sshTools.cleanupSession(connId)
    this.computer?.forget(connId)
    this.computerRouter.forget(connId)
    const tasks: Promise<unknown>[] = []
    tasks.push(
      this.deviceCall({ kind: 'list', sessionId: connId })
        .then(async (answer) => {
          if (!('result' in answer)) return
          const devices = (
            answer.result.value as { devices?: { id: string; sessionId: string | null }[] }
          )?.devices
          if (!Array.isArray(devices)) return
          for (const device of devices) {
            if (device.sessionId === connId) {
              await this.deviceCall({
                kind: 'close',
                sessionId: connId,
                deviceId: device.id,
                shutdown: false,
              }).catch(() => {})
            }
          }
        })
        .catch(() => {}),
    )
    tasks.push(
      this.terminalCall({ kind: 'list', sessionId: connId })
        .then(async (answer) => {
          if (!('result' in answer) || answer.result.kind !== 'list') return
          for (const terminal of answer.result.terminals) {
            if (terminal.opener === 'agent') {
              await this.terminalCall({
                kind: 'stop',
                sessionId: connId,
                terminalId: terminal.id,
                close: true,
              }).catch(() => {})
            }
          }
        })
        .catch(() => {}),
    )
    this.browserRoutes.removeSessions([connId])
    if (this.browserSites.has(connId) || pluginOfCaller(connId) !== null) {
      this.browserTurnEnded(connId)
      this.browserSites.delete(connId)
      if (this.options.hasMainBrowser === true) {
        tasks.push(
          this.mainBrowserCall({
            callId: -Math.floor(Math.random() * 1_000_000_000) - 1,
            sessionId: connId,
            tool: 'browser_tabs',
            args: { action: 'list' },
            projectPath: '',
          })
            .then(async (answer) => {
              if (!('result' in answer)) return
              const tabs = (answer.result.value as { tabs?: { id: string }[] })?.tabs
              if (!Array.isArray(tabs)) return
              for (const tab of tabs) {
                await this.mainBrowserCall({
                  callId: -Math.floor(Math.random() * 1_000_000_000) - 1,
                  sessionId: connId,
                  tool: 'browser_tabs',
                  args: { action: 'close', tabId: tab.id },
                  projectPath: '',
                }).catch(() => {})
              }
            })
            .catch(() => {}),
        )
      }
    }
    await Promise.allSettled(tasks)
  }

  /** 汇总对外开放 Kettu MCP 的当前状态与连接配置，供界面与 CLI 展示。 */
  private async externalMcpStatus(): Promise<ExternalMcpStatus> {
    await this.externalMcpSyncChain
    const config = resolveExternalMcpSettings(this.settings.mcp.kettu.external)
    if (config.enabled && config.httpEnabled && this.externalMcpToken === null) {
      this.externalMcpToken = await loadOrCreateExternalMcpToken(this.options.userDataPath)
    } else if (this.externalMcpToken === null) {
      this.externalMcpToken = await readExternalMcpToken(this.options.userDataPath)
    }
    if (this.mcpCommand === null && this.mcpBridge === null) {
      await this.findBridge(this.options.mcpBridgePath ?? null)
    }
    const command = this.mcpCommand ?? this.mcpBridge
    const dataArg = this.bridgeData()
    const bridgeArgs = [
      'mcp',
      'connect',
      EXTERNAL_MCP_SERVER_NAME,
      ...(dataArg ? ['--data', dataArg] : []),
    ]
    return {
      enabled: config.enabled,
      httpEnabled: config.httpEnabled,
      configuredPort: config.port,
      httpUrl: this.artifactService.externalHttpUrl,
      httpPort: this.artifactService.externalListeningPort,
      httpToken: config.enabled && config.httpEnabled ? this.externalMcpToken : null,
      httpError: this.artifactService.externalError,
      bridgeCommand: command,
      bridgeArgs,
      toolCount: this.artifactService.externalTools().length,
      activeConnections: this.artifactService.externalActiveConnections,
    }
  }

  /** The data folder a copied command names, or null where it finds this host's by itself. */
  private bridgeData(): string | null {
    return bridgeDataArg(
      this.options.platform ?? process.platform,
      this.options.homeDir ?? os.homedir(),
      process.env,
      this.options.userDataPath,
    )
  }

  /** What runs `kettu agents` on this computer, for the switch that turns it on. */
  private async cliCommand(): Promise<CliAgentsCommand | null> {
    if (this.mcpCommand === null && this.mcpBridge === null) {
      await this.findBridge(this.options.mcpBridgePath ?? null)
    }
    return cliAgentsCommand({
      daemonCommand: this.mcpCommand,
      bridge: this.mcpBridge,
      appImage: this.options.appImagePath ?? null,
      dataArg: this.bridgeData(),
    })
  }

  /** The connect file a terminal's bridge reads: this start's port and a fresh key. */
  private async writeConnect(): Promise<void> {
    const url = this.artifactService.url
    if (!url) return
    this.terminalKey ??= newTerminalKey()
    try {
      await writeConnectFile(this.options.userDataPath, new URL(url).origin, this.terminalKey)
    } catch (error) {
      this.diagnostics.log(
        'warn',
        `Could not write the MCP bridge's file: ${(error as Error).message}`,
      )
    }
  }

  /**
   * Who a terminal's bridge stands for: the agent it names, while its takeover is on, in the
   * folder it runs in, with the servers that agent gets there. Null answers it with no tools.
   */
  private terminalCaller(agent: string | null, cwd: string): RouterCaller | null {
    if (!agent || !isTerminalTarget(agent) || !this.mcpTerminal.isOn(agent)) return null
    const app = terminalApp(agent)
    const folder = path.isAbsolute(cwd) ? path.resolve(cwd) : (this.options.homeDir ?? os.homedir())
    const project = this.projects
      .list()
      .map((item) => item.path)
      .filter(
        (item) =>
          folder === item || folder.startsWith(item.endsWith(path.sep) ? item : item + path.sep),
      )
      .sort((a, b) => b.length - a.length)[0]
    const servers = this.settings.marketplace.mcp.filter(
      (server) => terminalGets(server, agent) && servedInProject(server.projects, project ?? ''),
    )
    return {
      key: `terminal:${mcpId()}`,
      sessionId: null,
      folder,
      servers: new Set(servers.map((server) => server.id)),
      terminal: app ? { agentId: null, app } : { agentId: agent as AgentId },
    }
  }

  mcpInstallResult(callId: number, error: string | null): void {
    const resolve = this.mcpInstallCalls.get(callId)
    this.mcpInstallCalls.delete(callId)
    resolve?.(error)
  }

  /**
   * A call through the router failed: the server is checked once, as an agent would connect, so
   * its page says why; not again within a minute, however many calls fail meanwhile.
   */
  private checkAfterFailure(serverId: string, sessionId: string | null): void {
    const server = this.settings.marketplace.mcp.find((item) => item.id === serverId)
    if (!server) return
    const now = Date.now()
    if (now - (this.failureChecks.get(serverId) ?? 0) < FAILURE_CHECK_MS) return
    this.failureChecks.set(serverId, now)
    const folder = sessionId
      ? (this.sessions.sessionFolder(sessionId) ?? this.sessions.sessionProject(sessionId))
      : null
    void this.checkMcpServer(
      server,
      this.marketKeys.get(serverId) ?? new Map(),
      folder ?? undefined,
    )
  }

  /** Checks a server, or joins the check already going, and gives what it found. */
  private checkMcpServer(
    server: MarketServer,
    keys: ReadonlyMap<string, string>,
    project?: string,
  ): Promise<McpCheck> {
    const going = this.mcpChecking.get(server.id)
    if (going) return going
    const changed = (check: McpCheck): McpCheck => {
      this.mcpCheckStates.set(server.id, check)
      this.hub.broadcast({ type: 'market.mcpCheckChanged', serverId: server.id, check })
      return check
    }
    changed({ state: 'checking' })
    const token =
      server.spec.type === 'http' && server.spec.oauth
        ? this.marketConnections.token(server.id)
        : null
    const checked = Promise.all([token, import('./marketplace/mcp-check'), this.env.ready()])
      .then(([bearer, { checkMcp }]) =>
        checkMcp(server, keys, {
          env: this.env.agentEnv(),
          home: this.options.homeDir ?? os.homedir(),
          platform: this.options.platform,
          project: project ?? server.importedWith?.project ?? server.importedFrom?.[0]?.project,
          node: this.options.nodeRuntime,
          bearer: bearer ?? undefined,
          fetch: this.net,
          publicFetch: this.publicNet,
          declaredLocal: this.plugins.declaresLocal(server),
          listed: (tools) => this.mcpToolChanges.seen(server.id, tools, 'list'),
        }),
      )
      .then(changed, () => changed({ state: 'error', reason: 'cannot-connect' }))
      .finally(() => this.mcpChecking.delete(server.id))
    this.mcpChecking.set(server.id, checked)
    return checked
  }

  /** `market-result`: main's or the daemon's answer to a Marketplace call. */
  marketResult(callId: number, answer: MarketCallAnswer): void {
    const resolve = this.marketCalls.get(callId)
    if (!resolve) return
    this.marketCalls.delete(callId)
    resolve(answer)
  }

  /** Updates the host-local Managed SSH vault snapshot; turning off immediately disconnects all sessions. */
  setSshVault(vault: SshVaultSnapshot): void {
    const prev = this.sshVault
    this.sshVault = vault
    if (prev.enabled && !vault.enabled) {
      this.sshTools.disconnectAll()
      this.sessions.endSshAsks()
      return
    }
    // Tear down active connections and tunnels when a server is removed or its endpoint, sign-in,
    // credential, or previously trusted host key changes.
    const nextById = new Map(vault.servers.filter((s) => !s.deletedAt).map((s) => [s.id, s]))
    const invalidated: string[] = []
    for (const oldServer of prev.servers) {
      const next = nextById.get(oldServer.id)
      const hostKeyChanged =
        oldServer.hostKey !== undefined &&
        next?.hostKey?.fingerprint !== oldServer.hostKey.fingerprint
      if (
        !next ||
        next.host !== oldServer.host ||
        next.port !== oldServer.port ||
        next.username !== oldServer.username ||
        next.signIn !== oldServer.signIn ||
        next.credentialId !== oldServer.credentialId ||
        next.jumpServerId !== oldServer.jumpServerId ||
        next.proxyJump !== oldServer.proxyJump ||
        hostKeyChanged
      ) {
        invalidated.push(oldServer.id)
      }
    }
    if (invalidated.length > 0) {
      this.sshTools.onVaultServersInvalidated(invalidated)
    }
  }

  /** Replaces Managed SSH secret material in memory (never written by agent-host or sent to clients). */
  setSshSecrets(secrets: SshSecretsPush): void {
    this.sshSecrets = secrets
  }

  /**
   * `host:market-keys`: every value of the Marketplace servers' inputs, replacing those before.
   * They stay in memory and go only into what agents are handed; a malformed message is dropped.
   */
  setMarketKeys(
    values: unknown,
    oauth?: unknown,
    agentEnv?: unknown,
    pluginSecrets?: unknown,
    sealKey?: unknown,
    webhookSecrets?: unknown,
    channelSecrets?: unknown,
    providerKeys?: unknown,
    providerKeysPlainText?: unknown,
    providerKeyAddresses?: unknown,
  ): void {
    if (sealKey !== undefined) this.backupKey = backupKey(sealKey)
    if (providerKeys !== undefined) {
      const clean =
        typeof providerKeys === 'object' && providerKeys !== null && !Array.isArray(providerKeys)
          ? Object.fromEntries(
              Object.entries(providerKeys).filter(
                (entry): entry is [string, string] => typeof entry[1] === 'string',
              ),
            )
          : {}
      const addresses =
        typeof providerKeyAddresses === 'object' && providerKeyAddresses !== null
          ? Object.fromEntries(
              Object.entries(providerKeyAddresses).filter(
                (entry): entry is [string, string[]] =>
                  Array.isArray(entry[1]) && entry[1].every((each) => typeof each === 'string'),
              ),
            )
          : {}
      this.providerLibrary.setSecretKeys(clean, providerKeysPlainText === true, addresses)
    } else {
      this.providerLibrary.setSecretKeys({}, false)
    }
    void this.agentProviders.refreshOpenCodeCache(true).catch(() => {})
    void this.agentProviders.refreshAddedCodexConfigs().catch(() => {})
    // Left out when there are none.
    this.botWebhookSecrets =
      typeof webhookSecrets === 'object' &&
      webhookSecrets !== null &&
      !Array.isArray(webhookSecrets)
        ? Object.fromEntries(
            Object.entries(webhookSecrets).filter(
              (entry): entry is [string, string] => typeof entry[1] === 'string',
            ),
          )
        : {}
    this.channelSecretsPushed(channelSecrets)
    const keys = parseMarketKeys(values)
    const signIns = oauth === undefined ? undefined : parseSignIns(oauth)
    if (!keys || signIns === null) {
      this.diagnostics.log('warn', 'host:market-keys was not a map of values; ignored')
      return
    }
    this.marketInputs = keys
    const previousAgentEnv = this.agentEnvKeys
    if (typeof agentEnv === 'object' && agentEnv !== null && !Array.isArray(agentEnv)) {
      this.agentEnvKeys = Object.fromEntries(
        Object.entries(agentEnv).flatMap(([id, vars]) =>
          typeof vars === 'object' && vars !== null && !Array.isArray(vars)
            ? [
                [
                  id,
                  Object.fromEntries(
                    Object.entries(vars).filter(
                      (entry): entry is [string, string] => typeof entry[1] === 'string',
                    ),
                  ),
                ],
              ]
            : [],
        ),
      )
    }
    for (const agentId of new Set([
      ...Object.keys(previousAgentEnv),
      ...Object.keys(this.agentEnvKeys),
    ])) {
      if (
        JSON.stringify(previousAgentEnv[agentId] ?? {}) !==
        JSON.stringify(this.agentEnvKeys[agentId] ?? {})
      ) {
        void this.agents.agentEnvChanged(agentId as AgentId).catch((error: unknown) => {
          this.diagnostics.log(
            'warn',
            `Could not restart ${agentId} after its key changed: ${(error as Error).message}`,
          )
        })
      }
    }
    this.marketKeysChanged()
    if (signIns) this.signInsPushed(signIns)
    this.hub.broadcast({ type: 'market.keysChanged' })
    const secrets = parseMarketKeys(pluginSecrets ?? {})
    if (secrets) {
      const held = Object.fromEntries(
        [...secrets].map(([id, inputs]) => [id, Object.fromEntries(inputs)]),
      )
      const firstLoad = !this.pluginSecretsLoaded
      this.pluginSecretsLoaded = true
      const changedIds = [
        ...new Set([...Object.keys(this.pluginSecrets), ...Object.keys(held)]),
      ].filter(
        (id) => JSON.stringify(this.pluginSecrets[id] ?? {}) !== JSON.stringify(held[id] ?? {}),
      )
      if (changedIds.length > 0) {
        this.pluginSecrets = held
        this.marketKeysChanged()
        const external = changedIds.filter((id) => !this.pendingPluginSecrets.has(id))
        if (firstLoad) {
          this.memory.invalidateOverviewCache()
          this.hub.broadcast({ type: 'plugins.changed' })
        } else if (external.length > 0) {
          for (const id of external) {
            void this.pluginDomains.changed(id, 'settings')
            void this.plugins.secretChanged(id)
          }
        }
      }
    }
  }

  /**
   * Main's copy of the sign-ins. Every message to main is answered with one, so a sign-in two
   * pushes have not carried back was refused: it keeps working until the host restarts.
   */
  private signInsPushed(signIns: Record<string, string>): void {
    const before = this.marketConnections.view()
    this.marketConnections.load(signIns)
    for (const [serverId, sent] of this.unkept) {
      const kept = Object.hasOwn(signIns, serverId) ? signIns[serverId]! : null
      if (kept === sent.state) {
        this.unkept.delete(serverId)
      } else if (++sent.pushes >= 2) {
        this.unkept.delete(serverId)
        this.diagnostics.log(
          'warn',
          `Main did not keep the sign-in of ${serverId}; it lasts until the host restarts`,
        )
      }
    }
    const after = this.marketConnections.view()
    for (const [serverId, connection] of Object.entries(after)) {
      if (JSON.stringify(before[serverId]) !== JSON.stringify(connection)) {
        this.connectionChanged(serverId, connection)
      }
    }
  }

  /** Asks main to keep a server's sign-in, or to forget it with null. */
  private keepSignIn(serverId: string, state: string | null): void {
    this.unkept.set(serverId, { state, pushes: 0 })
    this.options.send({ type: 'host:market-oauth', serverId, state })
  }

  /**
   * A server's sign-in changed: the clients hear of it, and the prepared sessions of its agents
   * are replaced, since they started with the server or without it.
   */
  private connectionChanged(
    serverId: string,
    connection: MarketConnection,
    loginId?: string,
    error?: string,
  ): void {
    this.hub.broadcast({
      type: 'market.connectionChanged',
      serverId,
      connection,
      ...(loginId !== undefined ? { loginId } : {}),
      ...(error !== undefined ? { error } : {}),
    })
    const server = this.settings.marketplace.mcp.find((item) => item.id === serverId)
    if (server) this.sessions.libraryChanged((agentId) => serverFor(server, agentId))
  }

  /**
   * The bridge where main or the daemon said it is; a build without one hands commands as
   * before.
   */
  private async findBridge(file: string | null): Promise<void> {
    const command = this.options.mcpCommandPath
    if (command && (await isExecutableFile(command, this.options.platform))) {
      this.mcpCommand = command
    }
    if (file && (await isExecutableFile(file, this.options.platform))) {
      this.mcpBridge = file
      return
    }
    this.diagnostics.log(
      'warn',
      `The MCP bridge is not in this build${file ? ` (${file})` : ''}; agents that speak only stdio get commands to run themselves`,
    )
  }

  /**
   * The Marketplace's servers or keys may have changed from `servers` and `keys`: each agent whose
   * servers differ now has its prepared sessions replaced.
   */
  /** The servers the router runs: the library's, then the folders' own the user let start. */
  private routedServers(): MarketServer[] {
    const library = this.settings.marketplace.mcp
    return this.projectServers.size > 0 ? [...library, ...this.projectServers.values()] : library
  }

  private routedKeys(): MarketKeys {
    return this.projectKeys.size > 0
      ? new Map([...this.marketKeys, ...this.projectKeys])
      : this.marketKeys
  }

  /**
   * A folder's own server as the router runs it: by an id from its folder and content, so the
   * same server of two folders, whose values may differ, runs as two. Its tool changes are held
   * like those of a server added by hand.
   */
  private projectServer(server: FolderServer, folder: string): MarketServer {
    const id = `${PROJECT_SERVER}${createHash('sha256')
      .update(JSON.stringify([server.files, server.digest, server.secrets]))
      .digest('hex')
      .slice(0, 24)}`
    const entry: MarketServer = {
      id,
      name: server.name,
      title: server.name,
      source: 'manual',
      version: null,
      spec: server.spec,
      agents: 'all',
      on: true,
    }
    this.projectServers.set(id, entry)
    const keys = new Map(Object.entries(server.secrets))
    this.projectKeys.set(id, keys)
    // The list a first check sees once the user allowed it is what is accepted; later changes
    // are held for the user in the session's context popover.
    if (this.mcpToolChanges.latest(id) === null) void this.checkMcpServer(entry, keys, folder)
    return entry
  }

  /** Masks a server's keys and fixed values, the host's own secrets and the home folder. */
  private mcpMask(serverId: string): (text: string) => string {
    const server = this.routedServers().find((item) => item.id === serverId)
    return serverMasker(server, this.routedKeys(), redactLogText, {
      env: this.env.agentEnv(),
      platform: this.options.platform,
    })
  }

  private mcpState(server: MarketServer): McpRunState {
    const signs = server.spec.type === 'http' && server.spec.oauth !== undefined
    if (signs && this.marketConnections.access(server) === null) return { state: 'needs-sign-in' }
    return this.mcpRouter.state(server)
  }

  /** Each library server's state, its tools as last listed and what each agent pays for them. */
  private mcpInsight(serverId?: string): McpServerInsight[] {
    return this.settings.marketplace.mcp
      .filter((server) => serverId === undefined || server.id === serverId)
      .map((server) => {
        const known = this.mcpRouter.knownTools(server)
        const changes = this.mcpToolChanges.changes(server.id, toolGuard(server))
        const tools = this.mcpToolInfos(server, known, changes)
        const big = known === null || JSON.stringify(known).length > GATED_SERVER_BYTES
        const agents = this.agents.ids().map((agentId) => {
          const carry = carryOf(agentId, this.agents.toolGateway(agentId) && big)
          return { agentId, carry, tokens: tools ? turnTokens(tools, carry, server.name) : 0 }
        })
        return { serverId: server.id, state: this.mcpState(server), tools, agents, changes }
      })
  }

  /**
   * A server's tools as its page lists them: as the router last heard them, with the new ones a
   * check saw since; as the check saw them alone for a server the router never listed.
   */
  private mcpToolInfos(
    server: MarketServer,
    known: readonly unknown[] | null,
    changes: ReturnType<ToolChanges['changes']>,
  ): McpToolInfo[] | null {
    const latest = this.mcpToolChanges.latest(server.id)
    const listed: readonly unknown[] | null = known ?? latest
    if (!listed) return null
    const names = new Set(
      listed.flatMap((tool) =>
        typeof tool === 'object' && tool !== null && 'name' in tool ? [String(tool.name)] : [],
      ),
    )
    const added = (latest ?? []).filter(
      (tool) => changes?.added.includes(tool.name) === true && !names.has(tool.name),
    )
    return toolInfos([...listed, ...added], server.toolsOff, {
      trusted: trustedSource(server),
      changes,
    })
  }

  /** A server's tools differ from what was accepted in another way: clients and agents hear. */
  private mcpToolsChanged(serverId: string): void {
    const server = this.tellMcpToolChanges(serverId)
    if (!server || toolGuard(server) !== 'hold') return
    this.mcpRouter.heldChanged(serverId)
    this.sessions.libraryChanged((agentId) => serverFor(server, agentId))
  }

  /** Clients hear how a server's tools differ from what was accepted. */
  private tellMcpToolChanges(serverId: string): MarketServer | undefined {
    const server = this.routedServers().find((item) => item.id === serverId)
    const changes = server ? this.mcpToolChanges.changes(serverId, toolGuard(server)) : null
    this.hub.broadcast({ type: 'market.mcpToolsChanged', serverId, changes })
    return server
  }

  /**
   * What decides the servers and skills an agent of the record is handed as it starts. Kettu's own
   * tools are not in it: a running agent hears of those by itself.
   */
  private extensionPrint(record: Parameters<SessionMcp['library']>[1]): string {
    const { mcp, skills, disabledBuiltinSkills } = this.settings.marketplace
    const { agentId, projectPath } = record
    const carry = this.toolSets.carryOf(record)
    return createHash('sha256')
      .update(
        JSON.stringify([
          mcp
            .filter((server) => carriesTool('mcp', server, carry, agentId, projectPath))
            .map((server) => [server.id, server.name, server.spec, runOf(server).mode === 'agent']),
          this.marketSkills.loadsSkills(agentId)
            ? [
                skills
                  .filter((skill) => carriesTool('skill', skill, carry, agentId))
                  .map((skill) => [skill.id, skill.name, skill.version]),
                disabledBuiltinSkills ?? [],
              ]
            : [],
          ...this.toolSets.printOf(carry),
        ]),
      )
      .digest('hex')
  }

  /**
   * The tools each server handed to the session gives it, null while they are not known. They are
   * remembered per session, as those of a server that is removed or changed can no longer be read.
   */
  private toolNamesOf(sessionId: string): ReadonlyMap<string, readonly string[] | null> {
    const kept = this.sessionToolNames.get(sessionId) ?? new Map<string, SessionToolNames>()
    this.sessionToolNames.set(sessionId, kept)
    const servers = this.routedServers()
    const out = new Map<string, readonly string[] | null>()
    for (const id of this.sessionMcp.get(sessionId)?.keys() ?? []) {
      const before = kept.get(id)
      const server = servers.find((item) => item.id === id)
      const digest = server ? specDigest(server.spec) : null
      if (server && digest && (!before || before.digest === digest)) {
        const changes = this.mcpToolChanges.changes(id, toolGuard(server))
        const tools = this.mcpToolInfos(server, this.mcpRouter.knownTools(server), changes)
        const names = tools
          ? tools.filter((tool) => !tool.off && !tool.held).map((tool) => tool.name)
          : null
        kept.set(id, { digest, names: names ?? before?.names ?? null })
      }
      out.set(id, kept.get(id)?.names ?? null)
    }
    return out
  }

  /** The library servers a session's agent was handed at its last attach. */
  private sessionMcpServers(sessionId: string): SessionMcpServer[] {
    const handed = this.sessionMcp.get(sessionId)
    if (!handed) return []
    const agentId = this.sessions.sessionAgent(sessionId)
    const off = this.mcpRouter.offIn(sessionId)
    const out: SessionMcpServer[] = []
    const servers = this.routedServers()
    for (const [id, { name, how }] of handed) {
      const server = servers.find((item) => item.id === id)
      if (!server) continue
      const known = this.mcpRouter.knownTools(server)
      const changes = this.mcpToolChanges.changes(server.id, toolGuard(server))
      const tools = this.mcpToolInfos(server, known, changes)
      const carry = agentId ? carryOf(agentId, how === 'gateway') : 'full'
      const project = this.projectServers.has(id)
      out.push({
        serverId: id,
        ...(project ? { project: true as const, changes } : {}),
        // The library's name, though the agent may know it by another, such as with -kettu.
        name: server.name,
        title: server.title,
        site: server.spec.type === 'http' ? server.spec.url : null,
        state: how === 'agent' || how === 'own' ? { state: 'by-agent' } : this.mcpState(server),
        tools: tools ? tools.filter((tool) => !tool.off && !tool.held).length : null,
        tokens: tools ? turnTokens(tools, carry, name) : null,
        off: off.has(id),
        routed: how !== 'agent' && how !== 'own',
      })
    }
    return out
  }

  private async sessionMcpServer(
    sessionId: string,
    serverId: string,
    action: 'reconnect' | 'off' | 'on',
  ): Promise<void> {
    const handed = this.sessionMcp.get(sessionId)?.get(serverId)
    if (!handed) throw new HostError('not_found', 'The session was not handed this server')
    if (handed.how === 'agent' || handed.how === 'own') {
      throw new HostError(
        'conflict',
        'The agent runs this server itself, so Kettu cannot change it',
      )
    }
    if (action === 'reconnect') return this.mcpRouter.reconnect(sessionId, serverId)
    this.mcpRouter.setSessionOff(sessionId, serverId, action === 'off')
  }

  /** Every MCP server instance's stderr for a problem report, with keys masked. */
  private mcpLogs(): NonNullable<DiagnosticsBundle['mcpLogs']> {
    const servers = this.routedServers()
    return this.mcpRouter.logsOf().map((log) => {
      const server = servers.find((item) => item.id === log.serverId)
      return {
        ...log,
        server: server?.name ?? log.serverId,
        folder: redactLogText(log.folder),
        text: this.mcpMask(log.serverId)(log.text),
      }
    })
  }

  /**
   * The servers, their inputs or the secrets their plugins may use changed: what the servers get
   * follows. A server already checked is checked again when its plugin's secret changed.
   */
  private marketKeysChanged(servers = this.settings.marketplace.mcp): void {
    const before = this.marketKeys
    const now = this.settings.marketplace.mcp
    const next = withPluginSecrets(this.marketInputs, now, (pluginId, key) =>
      this.plugins.usesSecret(pluginId, key) ? (this.pluginSecrets[pluginId]?.[key] ?? null) : null,
    )
    const values = (held: MarketKeys) => JSON.stringify([...held].map(([id, of]) => [id, ...of]))
    if (servers === now && values(before) === values(next)) return
    this.marketKeys = next
    this.marketChanged(servers, before)
    for (const server of now) {
      if (!server.on || serverSecretKeys(server).length === 0) continue
      const held = (keys: MarketKeys) => JSON.stringify([...(keys.get(server.id) ?? [])])
      if (held(before) === held(next) || !this.mcpCheckStates.has(server.id)) continue
      const again = () => {
        const current = this.settings.marketplace.mcp.find((item) => item.id === server.id)
        if (current?.on)
          void this.checkMcpServer(current, this.marketKeys.get(server.id) ?? new Map())
      }
      const going = this.mcpChecking.get(server.id)
      if (going) void going.then(again)
      else again()
    }
  }

  private marketChanged(servers: HostSettings['marketplace']['mcp'], keys: MarketKeys): void {
    // Routed servers compare by where they go, without a session's token.
    const oauth = { access: (server: MarketServer) => this.marketConnections.access(server) }
    const router = { origin: '', token: '', allow: () => undefined }
    const options = {
      platform: this.options.platform,
      oauth,
      router,
      bridge: this.mcpBridge,
      env: this.env.agentEnv(),
      node: this.options.nodeRuntime,
    }
    const of = (list: typeof servers, held: MarketKeys, agentId: AgentId): string =>
      JSON.stringify(libraryServers(list, held, agentId, ALL_TRANSPORTS, options))
    const now = this.settings.marketplace.mcp
    if (servers === now && keys === this.marketKeys) return
    // A process runs with the keys and the command it started with, so a change stops it.
    const before = new Map(servers.map((server) => [server.id, server]))
    const changed = new Set(
      now
        .filter((server) => {
          const was = before.get(server.id)
          const runs = (item: MarketServer) => JSON.stringify([item.name, item.spec, item.run])
          const inputs = (held: MarketKeys) => JSON.stringify([...(held.get(server.id) ?? [])])
          return !was || runs(was) !== runs(server) || inputs(keys) !== inputs(this.marketKeys)
        })
        .map((server) => server.id),
    )
    this.mcpRouter.serversChanged(changed)
    // Projects do not change what an agent is handed in general, only which sessions get it.
    const projects = (list: typeof servers, agentId: AgentId): string =>
      JSON.stringify(
        list
          .filter((server) => serverFor(server, agentId))
          .map((server) => [server.projects, (server.toolsOff?.length ?? 0) > 0]),
      )
    this.sessions.libraryChanged(
      (agentId) =>
        of(servers, keys, agentId) !== of(now, this.marketKeys, agentId) ||
        projects(servers, agentId) !== projects(now, agentId),
    )
  }

  /**
   * The skills in the settings changed from `before`: the disk follows, then the prepared sessions
   * of each agent whose skills differ are replaced.
   */
  private async skillsChanged(before: HostSettings['marketplace']['skills']): Promise<void> {
    await this.marketSkills.sync()
    await this.skillUsage.syncInstalled(this.settings.marketplace.skills)
    await this.skillTerminal.sync()
    this.hub.broadcast({ type: 'market.skillTerminalChanged' })
    const now = this.settings.marketplace.skills
    const of = (skills: typeof now, agentId: AgentId): string =>
      JSON.stringify(
        skills.filter((skill) => skillFor(skill, agentId)).map((s) => [s.id, s.name, s.copy]),
      )
    this.sessions.libraryChanged((agentId) => of(before, agentId) !== of(now, agentId))
    await this.agents.openCodeSkillsChanged()
  }

  /**
   * The skills and servers from the Kettu Marketplace that the settings now keep, or keep at
   * another version, are counted once each as an install or an update.
   */
  private countCommunity(
    before: HostSettings['marketplace'],
    after: HostSettings['marketplace'],
  ): void {
    const versions = (list: readonly { id: string; version: string | null }[]) =>
      new Map(
        list.flatMap((item) => {
          const id = listingIdOf(item.id)
          return id ? [[id, item.version] as const] : []
        }),
      )
    for (const kind of ['skills', 'mcp'] as const) {
      const was = versions(before[kind])
      for (const [id, version] of versions(after[kind])) {
        if (!was.has(id)) void this.marketCommunity.count(id, version, 'install')
        else if (was.get(id) !== version) void this.marketCommunity.count(id, version, 'update')
      }
    }
  }

  /** The agents of these harnesses that are turned on and whose program is installed. */
  private async installedAgents(
    harnesses: readonly HarnessId[],
    among: readonly AgentId[] = this.agents.ids(),
  ): Promise<AgentId[]> {
    const wanted = among.filter(
      (id) => harnesses.includes(harnessOf(id)) && !this.settings.disabledAgents.includes(id),
    )
    const found = await Promise.all(wanted.map((id) => this.agents.harnessProgram(id)))
    return wanted.filter((_, index) => found[index] !== null)
  }

  /** The agent's app-server for requests outside a session, started if it is not running. */
  private async appServer(agentId: AgentId): Promise<CodexRequest> {
    const { connection } = await this.agents.ensureReady(agentId)
    const request = connection.request?.bind(connection)
    if (!request) throw new HostError('agent_unavailable', t('hostError.agentNoRequest'))
    return request
  }

  /** The options as New session takes them, with the start mode the settings name for the agent. */
  private optionsShown(
    agentId: AgentId,
    kept: AgentOptions | null = this.agentOptions.get(agentId),
  ): AgentOptions | null {
    const options = shownOptions(agentId, kept)
    const startMode = startModeIn(this.settings, agentId)
    return !options || startMode === undefined ? options : { ...options, startMode }
  }

  private sendOptions(agentId: AgentId, kept?: AgentOptions): void {
    const options = this.optionsShown(agentId, kept)
    if (options) this.hub.broadcast({ type: 'agent.options', options })
  }

  /**
   * An agent's start mode changed: its prepared sessions started in the old one, and the windows
   * learn the new one with its options, after the prepared sessions' removal.
   */
  private startModesChanged(previous: HostSettings, next: HostSettings): void {
    const agentIds = new Set([...Object.keys(previous.startModes), ...Object.keys(next.startModes)])
    for (const agentId of agentIds as Set<AgentId>) {
      if (startModeIn(previous, agentId) === startModeIn(next, agentId)) continue
      this.sessions.startModeChanged(agentId)
      const forgot = this.agentOptions.forgetMode(agentId)
      if (!forgot) this.sendOptions(agentId)
    }
  }

  /**
   * Pi's optional Kettu-managed permission modes toggled on or off: recycle prepared and idle
   * interactive Pi sessions and keep cached options aligned with the new setting.
   */
  private piPermissionModesChanged(enabled: boolean): void {
    this.sessions.piPermissionModesChanged(enabled)
    if (!enabled) {
      const dropped = this.agentOptions.dropModeOption('pi')
      if (!dropped) this.sendOptions('pi')
      return
    }
    const forgot = this.agentOptions.forgetMode('pi')
    if (!forgot) this.sendOptions('pi')
    if (this.agents.has('pi') && !this.agents.isDisabled('pi')) {
      const status = this.agents.status('pi')
      if (
        status.registered !== false &&
        status.uninstalled !== true &&
        status.signIn !== 'required' &&
        (status.state === 'available' || status.state === 'ready')
      ) {
        void this.agents.readFirstOptions('pi').catch(() => {})
      }
    }
  }

  /** `host:color-mode`: the window's color mode, from main at start and whenever it changes. */
  setColorMode(mode: ColorMode): void {
    if (this.colorMode === mode) return
    this.colorMode = mode
    this.pluginEvents.toAll('app.colorMode', { colorMode: mode })
  }

  /** What the parts of the plugin API reach of the host. */
  private pluginParts(): PluginHostParts {
    return {
      ...optionParts(this.options),
      settings: this.settings,
      updateSettings: (next) => this.updateSettings(next),
      agents: this.agents,
      agentOptions: this.pluginControl.agentOptions,
      artifacts: this.artifacts,
      artifactService: this.artifactService,
      bots: this.bots,
      commands: this.commands,
      files: this.files,
      git: this.git,
      hostFs: this.hostFs,
      hub: this.hub,
      memory: this.memory,
      native: this.pluginNative.programs,
      pluginHost: this.pluginHost,
      plugins: this.plugins,
      pluginViews: this.pluginViews,
      pluginFrames: this.pluginInterface.frames,
      pluginTools: this.pluginTools,
      projects: this.projects,
      projectRefs: this.pluginData.refs,
      providers: this.providerLibrary,
      roles: this.roles,
      routines: this.routines,
      sessions: this.sessions,
      sessionInfos: this.pluginData.infos,
      sessionStarts: this.pluginControl.starts,
      tasks: this.tasks,
      usage: this.usage,
      workflows: this.workflowLibrary,
      activity: this.pluginActivity,
      ...this.pluginInterface.shown,
      http: (request) => this.pluginNet.open(request),
      customOrigins: (pluginId) => this.pluginNetworkOrigins(pluginId),
      downloads: this.pluginFiles,
      secret: (pluginId, key) => this.pluginSecret(pluginId, key),
      light: {
        preferred: () => this.preferredAgent(null),
        candidates: () => this.lightCandidates(null),
        withProvider: (target, run) => this.runLightWithProvider(target, null, null, run),
      },
      providerRemoved: (providerId) => this.providerReferences.removed(providerId),
      agentRemoved: async (agentId) => {
        if (!this.agents.has(agentId)) return
        await this.agents.removePluginAgent(agentId)
        await this.sessions.agentsRemoved([agentId])
      },
      system: this.pluginSystem,
      wake: (pluginId, trigger) => this.readyPluginHost.activate(pluginId, trigger),
      trash: (paths) => this.trash(paths),
      tell: (pluginId, event, payload) => this.pluginEvents.to(pluginId, event, payload),
      env: this.env,
      processes: this.trees,
      redact: (text) => this.redactPluginLog(text),
      log: (level, message) => writeLog(level, 'plugins', message),
    }
  }

  /** A secret a plugin's script reads; null while it is not set. */
  private pluginSecret(pluginId: string, key: string): string | null {
    if (!this.plugins.declaresSecret(pluginId, key)) {
      throw new Error(t('plugins.noSecret', { key: key.slice(0, 100) }))
    }
    return this.pluginSecrets[pluginId]?.[key] ?? null
  }

  /**
   * Syncs plugin scripts first, then broadcasts `plugins.changed` and notifies live MCP sessions
   * when plugin tools changed so clients never hit an unload/register race window.
   */
  private syncPluginsChanged(): void {
    // 若有插件被禁用或卸载，立即通知远端宿主清理其归属的活跃端口隧道
    const currentEnabled = new Set(Object.keys(this.plugins.pluginPermissionSnapshot().permissions))
    for (const prevId of this.enabledPluginIds) {
      if (!currentEnabled.has(prevId)) {
        this.options.send({ type: 'host:plugin-tunnels-close', pluginId: prevId })
      }
    }
    this.enabledPluginIds = currentEnabled

    const seq = ++this.pluginSyncSeq
    this.memory.invalidateOverviewCache()
    this.marketKeysChanged()
    this.externalQuotas?.reconcileSources()
    void this.pluginScripts.sync(this.plugins.scripts()).then(() => {
      if (seq !== this.pluginSyncSeq) return
      void this.pluginDomains.listed()
      this.pushPluginState()
      this.hub.broadcast({ type: 'plugins.changed' })
      this.sessions.toolPluginsChanged(this.pluginHooks.wants('session.beforeTool'))
      const nextTools = JSON.stringify(this.plugins.tools())
      if (nextTools !== this.lastPluginTools) {
        this.lastPluginTools = nextTools
        void this.artifactService.notifyToolsChanged()
      }
    })
    // A program that is to end does so at once; one that starts waits for its script.
    this.pluginNative.programs.sync()
  }

  /** 向主进程上报当前已启用插件的同步后端列表与权限快照（带序列化去重）。 */
  private pushPluginState(): void {
    const listed = this.plugins.syncBackends(this.settings.locale)
    const syncBackends = this.pluginSyncBackends.withRevisions(listed)
    const { permissions, titles } = this.plugins.pluginPermissionSnapshot()
    const payload = { syncBackends, permissions, titles }
    const serialized = JSON.stringify(payload)
    if (serialized === this.lastPluginStateJson) return
    this.lastPluginStateJson = serialized
    this.options.send({ type: 'host:plugin-state', ...payload })
  }

  /** Sets or, with null, clears a secret of a plugin in the key store, which main or the daemon keeps. */
  async setPluginSecret(
    pluginId: string,
    key: string,
    value: string | null,
  ): Promise<InstalledKettuPlugin> {
    if (!this.plugins.declaresSecret(pluginId, key)) {
      throw new HostError('invalid_params', t('plugins.noSecret', { key }))
    }
    const before = this.pluginSecrets[pluginId]?.[key] ?? null
    this.pendingPluginSecrets.set(pluginId, (this.pendingPluginSecrets.get(pluginId) ?? 0) + 1)
    try {
      await this.askPluginSecret(pluginId, key, value)
    } finally {
      const left = (this.pendingPluginSecrets.get(pluginId) ?? 1) - 1
      if (left <= 0) this.pendingPluginSecrets.delete(pluginId)
      else this.pendingPluginSecrets.set(pluginId, left)
    }
    if (before !== value) {
      await this.pluginSettingEvent(pluginId, key, true)
      const updated = await this.plugins.secretChanged(pluginId)
      void this.bots.syncChannels()
      if (updated) return updated
    }
    return this.plugins.view(pluginId)
  }

  /**
   * The origins outside its `network:` domains a plugin with `network.custom` may reach: those its
   * URL settings and its Bot channel connections name.
   */
  private pluginNetworkOrigins(pluginId: string): string[] {
    return [
      ...new Set([
        ...this.plugins.customOrigins(pluginId),
        ...this.bots.channels.connectionOrigins(pluginId),
      ]),
    ]
  }

  /** Redacts secret values, common credential shapes, and the home directory in plugin logs. */
  private redactPluginLog(text: string): string {
    if (!this.pluginLogRedactor) {
      this.pluginLogRedactor = createRedactor({
        home: os.homedir(),
        platform: this.options.platform,
        secrets: () => this.allPluginSecretValues(),
      })
    }
    return this.pluginLogRedactor(text)
  }

  private *allPluginSecretValues(): Iterable<string> {
    yield* logSecrets()
    for (const values of Object.values(this.pluginSecrets)) yield* Object.values(values)
  }

  /** Holds the installed plugins against the recalls, behind whatever else changes them. */
  private applyRecalls(): void {
    void this.plugins
      .applyRecalls()
      .catch((error: unknown) =>
        writeLog('error', 'plugins', `Could not apply the recalls: ${(error as Error).message}`),
      )
  }

  /** A removed plugin takes what it kept: its secrets, storage, and active memory routing. */
  private async pluginRemoved(pluginId: string, keepSecrets = false): Promise<void> {
    // Wait for the script unload queued by `syncPluginsChanged()` so the runtime is stopped before
    // `PluginsService` deletes the plugin's folder on disk.
    await this.pluginScripts.whenReady()
    await this.pluginNative.programs.gone(pluginId)
    this.pluginStorage.forget(pluginId)
    await this.pluginActivity.close(pluginId)
    this.pluginChannels.forget(pluginId)
    this.pluginWebSockets.closeAll(pluginId)
    this.pluginFiles.clear(pluginId)
    this.pluginHost.clearLogs(pluginId)
    this.options.send({ type: 'host:plugin-tunnels-close', pluginId })
    this.heldRouting.delete(pluginId)
    const before = this.memory.providersConfig()
    await this.memory
      .onPluginUninstalled(pluginId)
      .then((reset) => {
        if (reset && keepSecrets) {
          this.heldRouting.set(pluginId, { before, after: this.memory.providersConfig() })
        }
      })
      .catch((error: unknown) =>
        writeLog(
          'warn',
          'memory',
          `Could not reset memory routing after removing ${pluginId}: ${(error as Error).message}`,
        ),
      )
    if (!keepSecrets) this.clearPluginSecrets(pluginId)
  }

  /** Clears an uninstalled plugin's secrets from the key store. */
  private clearPluginSecrets(pluginId: string): void {
    if (this.pluginSecrets[pluginId] === undefined) return
    this.askPluginSecret(pluginId, null, null).catch((error: unknown) =>
      writeLog(
        'warn',
        'plugins',
        `Could not clear the secrets of ${pluginId}: ${(error as Error).message}`,
      ),
    )
  }

  private async askPluginSecret(
    pluginId: string,
    key: string | null,
    value: string | null,
  ): Promise<void> {
    const callId = this.nextPluginSecretCall++
    const error = await new Promise<string | null>((resolve) => {
      this.pluginSecretCalls.set(callId, resolve)
      this.options.send({ type: 'host:plugin-secret', callId, pluginId, key, value })
    })
    if (error !== null) throw new HostError('unavailable', `${t('plugins.secretNotKept')} ${error}`)
  }

  /** Main's copy of the Bot channel credentials; left out when there are none. */
  private channelSecretsPushed(raw: unknown): void {
    const held: Record<string, Record<string, string>> = {}
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
      for (const [id, values] of Object.entries(raw)) {
        if (typeof values !== 'object' || values === null || Array.isArray(values)) continue
        held[id] = Object.fromEntries(
          Object.entries(values).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        )
      }
    }
    const firstLoad = !this.botChannelSecretsLoaded
    const changed = JSON.stringify(held) !== JSON.stringify(this.botChannelSecrets)
    this.botChannelSecrets = held
    this.botChannelSecretsLoaded = true
    if (firstLoad || changed) void this.bots.syncChannels()
  }

  /** Keeps a Bot channel connection's credentials in main's or the daemon's key store, or clears them. */
  private async askBotChannelSecret(
    connectionId: string,
    values: Readonly<Record<string, string>> | null,
  ): Promise<void> {
    const callId = this.nextBotChannelSecretCall++
    const error = await new Promise<string | null>((resolve) => {
      this.botChannelSecretCalls.set(callId, resolve)
      this.options.send({
        type: 'host:bot-channel-secret',
        callId,
        connectionId,
        values: values ? { ...values } : null,
      })
    })
    if (error !== null) throw new HostError('unavailable', error)
    // The store pushes its whole contents after a change; until then the host uses what it asked for.
    const next = { ...this.botChannelSecrets }
    if (values) next[connectionId] = { ...values }
    else delete next[connectionId]
    this.botChannelSecrets = next
  }

  /** What the Bots and the workflow tasks know of where a session was started. */
  private sessionStart(sessionId: string): SessionStart {
    const start = this.bots.sessionStart(sessionId)
    const step = this.sessions.sessionTask(sessionId)
    if (!step) return start
    const task = this.tasks.startOf(step.taskId)
    // A step whose task is gone no longer tells which session started it.
    if (!task) return { ...start, channel: true }
    return { channel: start.channel || task.channel, from: [...start.from, ...task.from] }
  }

  /** `bot-channel-secret-result`: main's or the daemon's answer to a credentials change. */
  botChannelSecretResult(callId: number, error: string | null): void {
    const resolve = this.botChannelSecretCalls.get(callId)
    if (!resolve) return
    this.botChannelSecretCalls.delete(callId)
    resolve(error)
  }

  /** 将模型服务商 API Key 持久化到主进程或 daemon 的加密密钥库，传 null 时清除。 */
  private async askProviderKey(
    providerId: string,
    value: string | null,
    addresses?: readonly string[],
  ): Promise<void> {
    const callId = this.nextProviderKeyCall++
    const error = await new Promise<string | null>((resolve) => {
      this.providerKeyCalls.set(callId, resolve)
      this.options.send({
        type: 'host:provider-key',
        callId,
        providerId,
        value,
        ...(addresses ? { addresses: [...addresses] } : {}),
      })
    })
    if (error !== null) throw new HostError('unavailable', error)
  }

  /** `provider-key-result`：接收主进程或 daemon 对服务商密钥写入/清除的应答。 */
  providerKeyResult(callId: number, error: string | null): void {
    const resolve = this.providerKeyCalls.get(callId)
    if (!resolve) return
    this.providerKeyCalls.delete(callId)
    resolve(error)
  }

  /** Keeps a webhook entry's secret in main's or the daemon's key store, or clears it. */
  private async askBotWebhookSecret(entryId: string, value: string | null): Promise<void> {
    const callId = this.nextBotWebhookSecretCall++
    const error = await new Promise<string | null>((resolve) => {
      this.botWebhookSecretCalls.set(callId, resolve)
      this.options.send({ type: 'host:bot-webhook-secret', callId, entryId, value })
    })
    if (error !== null) throw new HostError('unavailable', error)
  }

  /** `bot-webhook-secret-result`: main's or the daemon's answer to a secret's change. */
  botWebhookSecretResult(callId: number, error: string | null): void {
    const resolve = this.botWebhookSecretCalls.get(callId)
    if (!resolve) return
    this.botWebhookSecretCalls.delete(callId)
    resolve(error)
  }

  /** `plugin-secret-result`: main's or the daemon's answer to a secret's change. */
  pluginSecretResult(callId: number, error: string | null): void {
    const resolve = this.pluginSecretCalls.get(callId)
    if (!resolve) return
    this.pluginSecretCalls.delete(callId)
    resolve(error)
  }

  /** Tells a plugin whose script is loaded that one of its settings changed; a secret only by key. */
  private async pluginSettingEvent(pluginId: string, key: string, secret: boolean): Promise<void> {
    if (this.pluginSyncBackends.noteSettings(pluginId)) this.pushPluginState()
    await this.pluginDomains.changed(pluginId, 'settings')
    if (this.pluginHost.status().find((plugin) => plugin.id === pluginId)?.state !== 'active') {
      return
    }
    const value = secret ? null : this.plugins.settingValue(pluginId, key)
    await this.pluginHost
      .deliverEvent(pluginId, 'settings.changed', { key, secret, value })
      .catch((error: unknown) =>
        writeLog(
          'warn',
          'plugins',
          `Could not tell ${pluginId} of ${key}: ${(error as Error).message}`,
        ),
      )
  }

  /** The computer slept or woke, so the routines' timer starts over from the wall clock. */
  power(state: 'suspend' | 'resume'): void {
    // While runs are held the schedule stays stopped, and goes on once they are released.
    if (state === 'suspend' || !this.folderChange.held) this.routines.power(state)
    if (state === 'resume') this.reminders.store.woke()
    void this.bots.power(state).catch((error: unknown) => {
      writeLog('warn', 'bots', `Could not settle Bot work after ${state}: ${String(error)}`)
    })
  }

  /** Tells main whether Bot work runs here, which keeps the computer from idle sleep. */
  private syncBotWorking(): void {
    const working = this.sessions.hasWorkingBotWork()
    if (working === this.botWorking) return
    this.botWorking = working
    this.options.send({ type: 'host:bot-work-working', working })
  }

  /** Why no run may start now: a project's folder is being changed. Null when they may. */
  private runsHeld(): string | null {
    return this.folderChange.held ? t('project.folderChanging') : null
  }

  busy(requestId: number): void {
    try {
      this.options.send({ type: 'host:busy', requestId, sessions: this.sessions.busy() })
    } catch (error) {
      writeLog('warn', 'host', `Could not read busy sessions: ${String(error)}`)
    }
  }

  updateResumeSnapshot(requestId: number): void {
    try {
      this.options.send({
        type: 'host:update-resume',
        requestId,
        sessions: this.sessions.interruptedByUpdate(),
      })
    } catch (error) {
      writeLog('warn', 'host', `Could not capture update-resume sessions: ${String(error)}`)
      this.options.send({
        type: 'host:update-resume',
        requestId,
        sessions: [],
      })
    }
  }

  /** `host:sync-snapshot-request`：读取 agent-host 托管的 5 个云同步域快照并回复主进程。 */
  async readConfigSyncSnapshot(requestId: number): Promise<void> {
    try {
      const snapshot = await this.syncBridge.readSnapshot()
      this.options.send({ type: 'host:sync-snapshot', requestId, snapshot })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.diagnostics.log('warn', `Failed to read config sync snapshot: ${message}`)
      this.options.send({ type: 'host:sync-snapshot', requestId, snapshot: null, error: message })
    }
  }

  /** `host:sync-apply-request`：将云同步增量或回滚变更应用到 agent-host 托管的 5 个真实 Store。 */
  async applyConfigSyncChanges(requestId: number, request: HostSyncApplyRequest): Promise<void> {
    try {
      const result = await this.syncBridge.applyChanges(request)
      this.options.send({ type: 'host:sync-apply', requestId, result })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.diagnostics.log('warn', `Failed to apply config sync changes: ${message}`)
      this.options.send({ type: 'host:sync-apply', requestId, result: null, error: message })
    }
  }

  /** `host:storage-rebuild-search-request`: online lossless rebuild of search.db (threads.db stays untouched). */
  async rebuildSearchIndex(requestId: number): Promise<void> {
    try {
      if (!this.threads) throw new Error('The thread store is not available')
      await this.threads.rebuildSearchIndex(this.sessions.searchExcludedSessionIds())
      this.options.send({ type: 'host:storage-rebuild-search', requestId, ok: true })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.diagnostics.log('warn', `Failed to rebuild search index: ${message}`)
      this.options.send({
        type: 'host:storage-rebuild-search',
        requestId,
        ok: false,
        error: message,
      })
    }
  }

  /** Resolves once startup post-update auto-resume dispatch has settled. */
  updateResumeReady(): Promise<void> {
    return this.updateResumePromise
  }

  /**
   * Schedules throttled post-update auto-resume for sessions freshly reconciled from this launch's
   * `update-resume.json`, waiting until worktree and agent detection finish first.
   */
  private scheduleUpdateAutoResume(
    interruptedIds: readonly string[],
    worktreesChecked: Promise<void>,
    agentsDetected: Promise<void>,
  ): void {
    this.updateResumePromise = Promise.all([
      worktreesChecked.catch(() => {}),
      agentsDetected.catch(() => {}),
    ])
      .then(() => {
        if (this.stopping) return
        return this.sessions.autoResumeAfterUpdate(interruptedIds)
      })
      .catch((error: unknown) => {
        this.diagnostics.log('warn', `Post-update auto-resume failed: ${String(error)}`)
      })
  }

  /** The floating label's buttons and the stop shortcut, from main. */
  computerControl(sessionId: string, action: ComputerControlAction): void {
    this.computer?.control(sessionId, action)
    this.computerRouter.control(sessionId, action)
  }

  /** `host:computer-frame-request`: where the window the holding session uses is now. */
  computerFrame(requestId: number): void {
    const answer = (frame: ComputerFrame | null) =>
      this.options.send({ type: 'host:computer-frame', requestId, frame })
    if (!this.computer) return answer(null)
    this.computer.frame().then(answer, (error: unknown) => {
      this.diagnostics.log('info', `Computer use could not find its window: ${String(error)}`)
      answer(null)
    })
  }

  /**
   * `host:report-request`: a problem report's bundle, written into the data folder's `reports`,
   * which the parent removes once the user saved or dropped it.
   */
  async report(message: Extract<MainToHost, { type: 'host:report-request' }>): Promise<void> {
    let result: ReportBuildResult
    try {
      const request = parseReportRequest(message.request)
      await flushLog()
      result = await writeReport(
        {
          request,
          now: Date.now(),
          parent:
            typeof message.parent === 'object' && message.parent !== null ? message.parent : {},
          settings: message.settings ?? null,
          host: await this.collectDiagnostics(),
          logDir: logFolder(),
          crashDir: typeof message.crashDir === 'string' ? message.crashDir : null,
          screenshot:
            typeof message.screenshot === 'string'
              ? new Uint8Array(Buffer.from(message.screenshot, 'base64'))
              : null,
          redact: redactLogText,
        },
        path.join(this.options.userDataPath, 'reports'),
      )
    } catch (error) {
      result = { ok: false, reason: 'failed', message: (error as Error).message }
    }
    if (!result.ok) this.diagnostics.log('warn', `No problem report: ${result.message}`)
    this.options.send({ type: 'host:report', requestId: message.requestId, result })
  }

  /** 统一受理权限响应：`bot_work` 先经 BotManager 走幂等锁、并发槽位与主对话双向消卡链路，其余交由会话层处理。 */
  private async respondPermission(
    sessionId: string,
    requestId: string,
    answer:
      { optionId: string; note?: string } | { answers: QuestionAnswer[] } | { values: FormValues },
    from?: FromDevice,
  ): Promise<void> {
    if (this.sessions.isBotWork(sessionId)) {
      const handled = await this.bots.answerWorkPermissionFromUser(
        sessionId,
        requestId,
        answer,
        from,
      )
      if (handled) return
    }
    await this.sessions.respond(sessionId, requestId, answer, from)
  }

  /** Allow once from a request's notification; a request already answered elsewhere is left. */
  answerPermission(sessionId: string, requestId: string, optionId: string): void {
    void this.respondPermission(sessionId, requestId, { optionId }).catch((error: unknown) => {
      this.diagnostics.log(
        'info',
        `A notification's answer was not taken: ${(error as Error).message}`,
      )
    })
  }

  /** Takes the paths main granted for attachments, then says so, before main answers the renderer. */
  grant(requestId: number, grants: AttachmentGrant[]): void {
    this.attachments.grant(grants)
    this.options.send({ type: 'host:granted', requestId })
  }

  /** `host:artifact-content-request`: the files of a version, for main's protocol. */
  async artifactContent(requestId: number, id: string, version: number | null): Promise<void> {
    let result: ArtifactContentResult
    try {
      result = { kind: 'found', ...(await this.artifacts.content(id, version ?? undefined)) }
    } catch (error) {
      if (error instanceof ArtifactError) {
        result = { kind: 'not_found' }
      } else {
        this.diagnostics.log('warn', `Could not find ${id}'s content: ${(error as Error).message}`)
        result = { kind: 'failed' }
      }
    }
    this.options.send({ type: 'host:artifact-content', requestId, result })
  }

  /** `host:artifact-runtime`: a page's message main relayed from an artifact origin it serves. */
  artifactRuntime(requestId: number, artifactId: string, message: unknown): void {
    this.runtimeRequests.fromMain(requestId, artifactId, message, (answer: RuntimeAnswer) =>
      this.options.send({ type: 'host:artifact-runtime-answer', requestId, answer }),
    )
  }

  /** `host:artifact-runtime-cancel`: the page closed its request, which ends a stream. */
  artifactRuntimeCancel(requestId: number): void {
    this.runtimeRequests.cancelMain(requestId)
  }

  /** The artifact's folder as a project, or null for a scratch folder, which is No project. */
  private projectOf(folder: string): string | null {
    return this.scratch.contains(folder) ? null : folder
  }

  /**
   * The artifact as the runtime checks a page's request against it: what its latest version
   * declares, and for one made from a type, what its type's viewer uses.
   */
  private async declaredArtifact(id: string): Promise<DeclaredArtifact | null> {
    const [declared, found] = await Promise.all([
      this.artifacts.runtime('declaration', { id, project: null, version: null }),
      this.artifacts.get(id),
    ]).catch(() => [null, null] as const)
    if (!declared || !found?.type) return declared
    const implied = this.artifactTypes.capabilities(found.type.name)
    return { ...declared, capabilities: [...new Set([...declared.capabilities, ...implied])] }
  }

  /**
   * The agent that answers the questions of a page of `project`, null for No project: the agent
   * new sessions start with, else the one its latest session used, when that agent can answer
   * without tools.
   */
  private async sampleAgent(project: string | null): Promise<SampleAgent | null> {
    const agentId = this.preferredAgent(project)
    if (agentId === null || !QUESTION_HARNESSES.has(harnessOf(agentId))) return null
    return { id: agentId, name: this.agents.name(agentId) }
  }

  /**
   * The agent Kettu asks on its own account about `project`, null for No project: the agent new
   * sessions start with, else the one its latest session used; null when it is gone or off.
   */
  private preferredAgent(project: string | null): AgentId | null {
    let agentId = this.settings.defaultAgent
    if (agentId === null) {
      const sessions = project === null ? this.sessions.list() : this.sessions.list(project)
      agentId = sessions.sort((a, b) => b.updatedAt - a.updatedAt)[0]?.agentId ?? null
    }
    if (agentId === null || !this.agents.has(agentId) || this.agents.isDisabled(agentId))
      return null
    return agentId
  }

  /** Inspects an agent's usability, version, and hidden-session capability for lightweight tasks. */
  private inspectLightAgent(agentId: AgentId): LightAgentCandidateInfo | null {
    return inspectLightAgent(this.agents, agentId)
  }

  /** Ordered fallback candidates for a project: extra hints, latest session agent, then host agents. */
  private lightCandidates(project: string | null, extra?: readonly (AgentId | null)[]): AgentId[] {
    const ordered: AgentId[] = []
    if (extra) {
      for (const id of extra) {
        if (id !== null) ordered.push(id)
      }
    }
    const sessions = project === null ? this.sessions.list() : this.sessions.list(project)
    const latest = sessions.sort((a, b) => b.updatedAt - a.updatedAt)[0]?.agentId ?? null
    if (latest !== null) ordered.push(latest)
    ordered.push(...this.agents.ids())
    return ordered
  }

  /** Whether `agentId` currently has at least one routable bound Model API provider. */
  private hasUsableBoundProviderFor(agentId: AgentId): boolean {
    if (!this.agentProviders) return false
    return hasUsableBoundProvider(
      agentId,
      this.agentProviders.getConfig(agentId),
      this.providers.list(),
    )
  }

  /**
   * Returns `AgentOptions` for session tools, routine tools, and `sessions.toolCatalog`,
   * combining cached native options with routable bound Model API provider models while hiding
   * disabled/signed-out official sources.
   */
  private toolAgentOptions(agentId: AgentId): AgentOptions | null {
    const cached = this.agentOptions.withConfig(agentId)
    if (!this.agentProviders) return cached
    const status = this.agents.has(agentId) ? this.agents.status(agentId) : null
    return mergeProviderToolOptions({
      agentId,
      cached,
      config: this.agentProviders.getConfig(agentId),
      providers: this.providers.list(),
      officialSignedOut: status?.signIn === 'required',
    })
  }

  /** Runs a host lightweight task with any Kettu model provider configured for `target.agentId`. */
  private runLightWithProvider<T>(
    target: LightTarget,
    preferredAgentId: AgentId | null,
    preferredProvider: { providerId: string; model?: string | null } | null,
    execute: (providerLaunch: SessionProviderLaunchSpec | undefined) => Promise<T>,
  ): Promise<T> {
    const status = this.agents.status(target.agentId)
    const missingOfficialSignIn = status.signIn === 'required' || status.account?.kind === 'none'
    return this.agentProviders.runLightTaskWithProvider(
      {
        agentId: target.agentId,
        model: target.model,
        preferredProvider: target.agentId === preferredAgentId ? preferredProvider : null,
        missingOfficialSignIn,
      },
      execute,
    )
  }

  /**
   * Generates a Git commit message for the given paths, automatically falling back across
   * hidden-capable lightweight agents when a pinned target is unavailable or fails to start.
   */
  private async commitMessage(projectPath: string, paths: string[]): Promise<string> {
    const context = await this.gitProjectCall(projectPath, (g, p) => g.commitContext(p, paths))
    const dir = path.join(this.options.userDataPath, 'agent-reports')
    try {
      const { value } = await runHiddenLightTask({
        setting: this.settings.lightModel,
        preferredAgentId: this.preferredAgent(projectPath),
        candidates: this.lightCandidates(projectPath),
        inspect: (agentId) => this.inspectLightAgent(agentId),
        ensureReady: (agentId) => this.agents.ensureReady(agentId),
        agentName: (agentId) => this.agents.name(agentId),
        log: (line) => this.diagnostics.log('warn', line),
        run: async (runtime, target) => {
          await mkdir(dir, { recursive: true })
          return this.runLightWithProvider(target, null, null, (providerLaunch) =>
            writeCommitMessage(runtime, {
              dir,
              context,
              model: target.model,
              log: (line) => this.diagnostics.log('warn', line),
              ...(providerLaunch ? { providerLaunch } : {}),
            }),
          )
        },
      })
      return value
    } catch (error) {
      if (error instanceof HiddenLightTargetError) {
        throw new HostError(
          'agent_error',
          formatHiddenLightTargetError(error, COMMIT_MESSAGE_ERROR_KEYS, (id) =>
            this.agents.name(id),
          ),
        )
      }
      const agentId = error instanceof HiddenLightExecutionError ? error.agentId : null
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      const agent = agentId ? this.agents.name(agentId) : ''
      const reason = cause instanceof Error ? cause.message : String(cause)
      this.diagnostics.log('warn', `${agent}: could not write a commit message: ${logText(cause)}`)
      throw new HostError('agent_error', t('git.commitMessageFailed', { agent, reason }))
    }
  }

  /** The publish page's listing text, written by the lightweight model from the folder's files. */
  private async writeListingText(
    request: HostParams<'market.writeListing'>,
  ): Promise<HostResult<'market.writeListing'>> {
    const dir = path.join(this.options.userDataPath, 'agent-reports')
    try {
      const { value } = await runHiddenLightTask({
        setting: this.settings.lightModel,
        preferredAgentId: this.preferredAgent(null),
        candidates: this.lightCandidates(null),
        inspect: (agentId) => this.inspectLightAgent(agentId),
        ensureReady: (agentId) => this.agents.ensureReady(agentId),
        agentName: (agentId) => this.agents.name(agentId),
        log: (line) => this.diagnostics.log('warn', line),
        run: async (runtime, target) => {
          await mkdir(dir, { recursive: true })
          return this.runLightWithProvider(target, null, null, (providerLaunch) =>
            writeListing(runtime, {
              dir,
              request,
              model: target.model,
              log: (line) => this.diagnostics.log('warn', line),
              ...(providerLaunch ? { providerLaunch } : {}),
            }),
          )
        },
      })
      return value
    } catch (error) {
      if (error instanceof HiddenLightTargetError) {
        throw new HostError(
          'agent_error',
          formatHiddenLightTargetError(error, MARKET_LISTING_ERROR_KEYS, (id) =>
            this.agents.name(id),
          ),
        )
      }
      const agentId = error instanceof HiddenLightExecutionError ? error.agentId : null
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      const agent = agentId ? this.agents.name(agentId) : ''
      const reason = cause instanceof Error ? cause.message : String(cause)
      this.diagnostics.log('warn', `${agent}: could not write listing text: ${logText(cause)}`)
      throw new HostError('agent_error', t('marketPublish.writeFailed', { agent, reason }))
    }
  }

  /** Generates or refines a `format: 2` workflow YAML in place using a hidden lightweight session. */
  private async planWorkflow(
    params: HostParams<'workflows.plan'>,
  ): Promise<HostResult<'workflows.plan'>> {
    const dir = path.join(this.options.userDataPath, 'agent-reports')
    const preferredAgentId =
      params.agentId ??
      (params.projectPath ? this.preferredAgent(params.projectPath) : this.settings.defaultAgent)
    const candidates = this.lightCandidates(
      params.projectPath ?? null,
      preferredAgentId ? [preferredAgentId] : undefined,
    )
    const controller = new AbortController()
    const planId = params.planId
    if (planId) {
      this.activeWorkflowPlans.get(planId)?.abort()
      this.activeWorkflowPlans.set(planId, controller)
    }
    try {
      const { value } = await runHiddenLightTask({
        setting: this.settings.lightModel,
        preferredAgentId,
        candidates,
        inspect: (agentId) => this.inspectLightAgent(agentId),
        ensureReady: (agentId) => this.agents.ensureReady(agentId),
        agentName: (agentId) => this.agents.name(agentId),
        log: (line) => this.diagnostics.log('warn', line),
        run: async (runtime, chosen) => {
          await mkdir(dir, { recursive: true })
          return this.runLightWithProvider(chosen, null, null, (providerLaunch) =>
            writePlannedWorkflow(runtime, {
              dir,
              model: chosen.model,
              prompt: params.prompt,
              ...(params.currentYaml ? { currentYaml: params.currentYaml } : {}),
              ...(params.history ? { history: params.history } : {}),
              ...(params.prefs ? { prefs: params.prefs } : {}),
              ...(params.language ? { language: params.language } : {}),
              signal: controller.signal,
              log: (line) => this.diagnostics.log('warn', line),
              ...(providerLaunch ? { providerLaunch } : {}),
            }),
          )
        },
      })
      return value
    } catch (error) {
      if (error instanceof HiddenLightTargetError) {
        throw new HostError(
          'agent_error',
          formatHiddenLightTargetError(error, REPORT_DRAFT_ERROR_KEYS, (id) =>
            this.agents.name(id),
          ),
        )
      }
      const failedId = error instanceof HiddenLightExecutionError ? error.agentId : null
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      const agent = failedId ? this.agents.name(failedId) : 'Agent'
      const reason = cause instanceof Error ? cause.message : String(cause)
      this.diagnostics.log('warn', `${agent}: could not plan workflow: ${logText(cause)}`)
      throw new HostError('agent_error', `${agent}: ${reason}`)
    } finally {
      if (planId && this.activeWorkflowPlans.get(planId) === controller) {
        this.activeWorkflowPlans.delete(planId)
      }
    }
  }

  /** Cancels an in-flight `workflows.plan` request by its client `planId`. */
  private cancelWorkflowPlan(planId: string): { cancelled: boolean } {
    const controller = this.activeWorkflowPlans.get(planId)
    if (!controller) return { cancelled: false }
    this.activeWorkflowPlans.delete(planId)
    controller.abort()
    return { cancelled: true }
  }

  /**
   * Drafts a Pull Request title and body for the current branch, automatically falling back across
   * hidden-capable lightweight agents when a pinned target is unavailable or fails to start.
   */
  private async pullRequestDraft(
    projectPath: string,
    base: string,
  ): Promise<{ title: string; body: string; agent?: string; fallbackFrom?: string }> {
    const context = await this.gitProjectCall(projectPath, (g, p) => g.pullRequestContext(p, base))
    const dir = path.join(this.options.userDataPath, 'agent-reports')
    try {
      const { target, value, fallback } = await runHiddenLightTask({
        setting: this.settings.lightModel,
        preferredAgentId: this.preferredAgent(projectPath),
        candidates: this.lightCandidates(projectPath),
        inspect: (agentId) => this.inspectLightAgent(agentId),
        ensureReady: (agentId) => this.agents.ensureReady(agentId),
        agentName: (agentId) => this.agents.name(agentId),
        log: (line) => this.diagnostics.log('warn', line),
        run: async (runtime, chosen) => {
          await mkdir(dir, { recursive: true })
          return this.runLightWithProvider(chosen, null, null, (providerLaunch) =>
            writePullRequestDraft(runtime, {
              dir,
              context,
              model: chosen.model,
              log: (line) => this.diagnostics.log('warn', line),
              ...(providerLaunch ? { providerLaunch } : {}),
            }),
          )
        },
      })
      const agentName = (id: AgentId): string => this.agents.name(id)
      return fallback
        ? {
            ...value,
            agent: agentName(target.agentId),
            fallbackFrom: formatLightFallbackFrom(fallback, target.agentId, agentName),
          }
        : value
    } catch (error) {
      if (error instanceof HiddenLightTargetError) {
        throw new HostError(
          'agent_error',
          formatHiddenLightTargetError(error, PULL_REQUEST_DRAFT_ERROR_KEYS, (id) =>
            this.agents.name(id),
          ),
        )
      }
      const agentId = error instanceof HiddenLightExecutionError ? error.agentId : null
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      const agent = agentId ? this.agents.name(agentId) : ''
      const reason = cause instanceof Error ? cause.message : String(cause)
      this.diagnostics.log('warn', `${agent}: could not write a pull request: ${logText(cause)}`)
      throw new HostError('agent_error', t('git.draftFailed', { agent, reason }))
    }
  }

  /**
   * Drafts a problem report description, preferring the report's related agent and automatically
   * falling back when a pinned or preferred lightweight target is unavailable or fails to start.
   */
  private async draftReport(
    params: HostParams<'agents.draftReport'>,
  ): Promise<{ draft: string | null; agent: string | null; fallbackFrom?: string }> {
    const session =
      params.sessionId !== null && this.sessions.has(params.sessionId)
        ? this.sessions.summary(params.sessionId)
        : null
    const about = session?.agentId ?? params.agentId
    const known = about !== null && this.agents.has(about)
    const prompt = reportDraftPrompt(
      {
        origin: params.origin,
        language: params.language,
        agent: known ? this.agents.name(about) : null,
        error: params.error,
        log: this.diagnostics.logEntries(),
        events: known ? this.diagnostics.agentEvents(about) : [],
        now: Date.now(),
      },
      redactLogText,
    )
    if (prompt === null) return { draft: null, agent: null }
    const reportProject = session && !session.scratch ? session.projectPath : null
    const preferred = this.preferredAgent(reportProject)
    const agentId = known && !this.agents.isDisabled(about) ? about : preferred
    // Keep the session's model only when the final target matches the session's own agent.
    const model = session && session.agentId === agentId ? session.model : null
    const preferredProvider =
      session && session.agentId === agentId ? (session.provider ?? null) : null
    const dir = path.join(this.options.userDataPath, 'agent-reports')
    try {
      const {
        target,
        value: draft,
        fallback,
      } = await runHiddenLightTask({
        setting: this.settings.lightModel,
        preferredAgentId: agentId,
        preferredModel: model,
        candidates: this.lightCandidates(reportProject, [preferred]),
        inspect: (id) => this.inspectLightAgent(id),
        ensureReady: (id) => this.agents.ensureReady(id),
        agentName: (id) => this.agents.name(id),
        log: (line) => this.diagnostics.log('info', line),
        run: async (runtime, chosen) => {
          await mkdir(dir, { recursive: true })
          return this.runLightWithProvider(chosen, agentId, preferredProvider, (providerLaunch) =>
            writeReportDraft(runtime, {
              dir,
              prompt,
              model: chosen.model,
              log: (line) => this.diagnostics.log('warn', line),
              ...(providerLaunch ? { providerLaunch } : {}),
            }),
          )
        },
      })
      const agentName = (id: AgentId): string => this.agents.name(id)
      return {
        draft,
        agent: agentName(target.agentId),
        ...(fallback
          ? { fallbackFrom: formatLightFallbackFrom(fallback, target.agentId, agentName) }
          : {}),
      }
    } catch (error) {
      if (error instanceof HiddenLightTargetError) {
        throw new HostError(
          'agent_error',
          formatHiddenLightTargetError(error, REPORT_DRAFT_ERROR_KEYS, (id) =>
            this.agents.name(id),
          ),
        )
      }
      const failedId = error instanceof HiddenLightExecutionError ? error.agentId : null
      const cause = error instanceof HiddenLightExecutionError ? error.cause : error
      const agent = failedId ? this.agents.name(failedId) : ''
      const reason = cause instanceof Error ? cause.message : String(cause)
      // Log at info level so a report-draft failure is not sampled as a new fault in later reports.
      this.diagnostics.log('info', `${agent}: could not draft a problem report: ${logText(cause)}`)
      throw new HostError('agent_error', t('report.draftFailed', { agent, reason }))
    }
  }

  /**
   * Translates a displayed thinking summary for a session using the dedicated thinking translation
   * model (or falling back to the lightweight task model) without modifying the stored thread
   * entry. Concurrent identical requests share one run, and an automatic one runs only once.
   */
  private translateThought(
    params: HostParams<'sessions.translateThought'>,
  ): Promise<{ translation: string; agent: string; model: string | null; fallbackFrom?: string }> {
    if (!this.sessions.has(params.sessionId)) {
      return Promise.reject(notFound(t('session.notFound')))
    }
    const digest = createHash('sha256').update(params.text).digest('hex')
    const key = `${params.sessionId}\0${params.entryId}\0${params.language}\0${digest}`
    return this.thoughtTranslations.run(key, params.auto === true, () =>
      this.runThoughtTranslation(params),
    )
  }

  private async runThoughtTranslation(
    params: HostParams<'sessions.translateThought'>,
  ): Promise<{ translation: string; agent: string; model: string | null; fallbackFrom?: string }> {
    const session = this.sessions.summary(params.sessionId)
    const project = session.scratch ? null : session.projectPath
    const preferred = this.preferredAgent(project)
    const lightAgents = this.sessions.lightAgents()
    const override =
      this.settings.thinkingTranslationModel ?? DEFAULT_SETTINGS.general.thinkingTranslationModel
    const overrideInfo =
      override.mode === 'pinned' ? this.inspectLightAgent(override.agentId) : null
    const overrideAvailable =
      overrideInfo !== null && overrideInfo.usable && supportsHiddenCandidate(overrideInfo)
    const dir = path.join(this.options.userDataPath, 'agent-reports')
    let activeAgentId: AgentId | null = null
    try {
      const result = await runThoughtTranslationWithFallback({
        lightModel: this.settings.lightModel,
        thinkingTranslationModel: override,
        thinkingTranslationAgentAvailable: overrideAvailable,
        sessionAgentId: session.agentId,
        sessionAgentAvailable: this.inspectLightAgent(session.agentId)?.usable ?? false,
        sessionModel: session.model,
        preferredAgentId: preferred,
        fallbackLightAgentId: lightAgents[0]?.agentId ?? null,
        fallbackCandidates: this.lightCandidates(project, [
          preferred,
          ...lightAgents.map((candidate) => candidate.agentId),
        ]),
        inspect: (agentId) => this.inspectLightAgent(agentId),
        dir,
        text: params.text,
        language: params.language,
        ensureReady: async (agentId) => {
          activeAgentId = agentId
          await mkdir(dir, { recursive: true })
          return this.agents.ensureReady(agentId)
        },
        runWithProvider: (target, execute) =>
          this.runLightWithProvider(target, session.agentId, session.provider ?? null, execute),
        agentName: (agentId) => this.agents.name(agentId),
        log: (line) => this.diagnostics.log('warn', line),
      })
      return {
        translation: result.translation,
        agent: result.agent,
        model: result.model,
        ...(result.fallbackFrom ? { fallbackFrom: result.fallbackFrom } : {}),
      }
    } catch (error) {
      throw this.translationFailure(error, {
        what: 'a thinking summary',
        text: params.text,
        activeAgentId,
        keys: THOUGHT_TRANSLATION_ERROR_KEYS,
        failed: 'thought.translateFailed',
        targetCode: params.auto ? 'unavailable' : 'agent_error',
      })
    }
  }

  /**
   * Translates a Marketplace listing's description into `language` with the lightweight model,
   * for its page only: nothing is stored. Concurrent identical requests share one run.
   */
  private translateListing(
    params: HostParams<'market.translateListing'>,
  ): Promise<{ translation: string }> {
    const digest = createHash('sha256').update(params.text).digest('hex')
    const key = `listing\0${params.language}\0${digest}`
    const existing = this.inFlightListingTranslations.get(key)
    if (existing) return existing
    const run = this.runListingTranslation(params).finally(() => {
      if (this.inFlightListingTranslations.get(key) === run) {
        this.inFlightListingTranslations.delete(key)
      }
    })
    this.inFlightListingTranslations.set(key, run)
    return run
  }

  private async runListingTranslation(
    params: HostParams<'market.translateListing'>,
  ): Promise<{ translation: string }> {
    const preferred = this.preferredAgent(null)
    const lightAgents = this.sessions.lightAgents()
    const anchorAgent = preferred ?? lightAgents[0]?.agentId ?? null
    if (anchorAgent === null) {
      throw this.translationFailure(new HiddenLightTargetError('no-agent'), {
        what: 'a listing',
        text: params.text,
        activeAgentId: null,
        keys: LISTING_TRANSLATION_ERROR_KEYS,
        failed: 'thought.listingFailed',
        targetCode: 'unavailable',
      })
    }
    const override =
      this.settings.thinkingTranslationModel ?? DEFAULT_SETTINGS.general.thinkingTranslationModel
    const overrideInfo =
      override.mode === 'pinned' ? this.inspectLightAgent(override.agentId) : null
    const dir = path.join(this.options.userDataPath, 'agent-reports')
    let activeAgentId: AgentId | null = null
    try {
      const result = await runThoughtTranslationWithFallback({
        lightModel: this.settings.lightModel,
        thinkingTranslationModel: override,
        thinkingTranslationAgentAvailable:
          overrideInfo !== null && overrideInfo.usable && supportsHiddenCandidate(overrideInfo),
        sessionAgentId: anchorAgent,
        sessionAgentAvailable: this.inspectLightAgent(anchorAgent)?.usable ?? false,
        sessionModel: null,
        preferredAgentId: preferred,
        fallbackLightAgentId: lightAgents[0]?.agentId ?? null,
        fallbackCandidates: this.lightCandidates(null, [
          preferred,
          ...lightAgents.map((candidate) => candidate.agentId),
        ]),
        inspect: (agentId) => this.inspectLightAgent(agentId),
        dir,
        text: params.text,
        language: params.language,
        prompt: listingTranslationPrompt,
        ensureReady: async (agentId) => {
          activeAgentId = agentId
          await mkdir(dir, { recursive: true })
          return this.agents.ensureReady(agentId)
        },
        runWithProvider: (target, execute) =>
          this.runLightWithProvider(target, null, null, execute),
        agentName: (agentId) => this.agents.name(agentId),
        log: (line) => this.diagnostics.log('warn', line),
      })
      return { translation: result.translation }
    } catch (error) {
      throw this.translationFailure(error, {
        what: 'a listing',
        text: params.text,
        activeAgentId,
        keys: LISTING_TRANSLATION_ERROR_KEYS,
        failed: 'thought.listingFailed',
        targetCode: 'unavailable',
      })
    }
  }

  /** Logs why a translation failed, and gives the error its caller is told. */
  private translationFailure(
    error: unknown,
    input: {
      what: string
      text: string
      activeAgentId: AgentId | null
      keys: HiddenLightErrorKeys
      failed: 'thought.translateFailed' | 'thought.listingFailed'
      /** The code when no agent or model can translate at all. */
      targetCode: 'agent_error' | 'unavailable'
    },
  ): HostError {
    const agentName = (id: AgentId): string => this.agents.name(id)
    this.diagnostics.log('warn', translationFailureLog(error, { ...input, agentName }))
    if (error instanceof HostError) return error
    if (error instanceof HiddenLightTargetError) {
      return new HostError(
        input.targetCode,
        formatHiddenLightTargetError(error, input.keys, agentName),
      )
    }
    const failedId =
      error instanceof HiddenLightExecutionError ? error.agentId : input.activeAgentId
    const cause = error instanceof HiddenLightExecutionError ? error.cause : error
    const agent = failedId ? agentName(failedId) : ''
    const reason = cause instanceof Error ? cause.message : String(cause)
    return new HostError('agent_error', t(input.failed, { agent, reason }))
  }

  /** A page's question to the agent, in a hidden session with no tools in the reports' folder. */
  private async answerQuestion(agent: SampleAgent, question: SampleQuestion): Promise<string> {
    const runtime = await this.agents.ensureReady(agent.id as AgentId)
    const { connection } = runtime
    if (!connection.answerQuestion) {
      throw new CapabilityError('unsupported', `${agent.name} cannot answer without tools.`)
    }
    const dir = path.join(this.options.userDataPath, 'agent-reports')
    await mkdir(dir, { recursive: true })
    return connection.answerQuestion(dir, question.prompt, question.onText, question.signal)
  }

  /** `host:artifact-list-request`: every artifact, for main to publish them and unpublish the gone. */
  async artifactList(requestId: number): Promise<void> {
    let result: ArtifactListResult
    try {
      result = {
        kind: 'listed',
        artifacts: await this.artifacts.briefs(),
      }
    } catch (error) {
      this.diagnostics.log('warn', `Could not list the artifacts: ${(error as Error).message}`)
      result = { kind: 'failed' }
    }
    this.options.send({ type: 'host:artifact-list', requestId, result })
  }

  /** `host:artifact-export-request`: a typed version converted for main to save. */
  async artifactExport(
    requestId: number,
    id: string,
    version: number,
    format: ArtifactExportFormat,
    sheet?: number,
    results?: unknown,
    diagrams?: DiagramExportPictures,
  ): Promise<void> {
    let result: ArtifactExportResult
    try {
      const found = await this.artifacts.get(id, { version })
      const files = await exportVersion(this.artifacts, found, format, sheet, results, diagrams)
      result = { kind: 'exported', title: found.artifact.title, files }
    } catch (error) {
      if (error instanceof ArtifactError && error.reason === 'not_found') {
        result = { kind: 'not_found' }
      } else {
        const message = (error as Error).message
        this.diagnostics.log('warn', `Could not export ${id} as ${format}: ${message}`)
        result = { kind: 'failed', message }
      }
    }
    this.options.send({ type: 'host:artifact-export', requestId, result })
  }

  /** `host:artifact-embedded-diagrams-request`: resolved embedded diagrams for main. */
  async artifactEmbeddedDiagrams(
    requestId: number,
    id: string,
    version: number | null,
  ): Promise<void> {
    let result: ArtifactEmbeddedDiagramsResult
    try {
      const found = await this.artifacts.get(id, version === null ? {} : { version })
      result = { kind: 'resolved', resolved: await resolveEmbeddedDiagrams(this.artifacts, found) }
    } catch (error) {
      if (error instanceof ArtifactError && error.reason === 'not_found') {
        result = { kind: 'not_found' }
      } else {
        const message = (error as Error).message
        this.diagnostics.log('warn', `Could not resolve embedded diagrams for ${id}: ${message}`)
        result = { kind: 'failed', message }
      }
    }
    this.options.send({ type: 'host:artifact-embedded-diagrams', requestId, result })
  }

  /**
   * `host:artifact-import-request`: makes an artifact of a file or folder the user chose, in
   * `project` or, when it is null, in a new scratch folder, which the page lists under No project.
   */
  async artifactImport(requestId: number, file: string, project: string | null): Promise<void> {
    let result: NonNullable<ArtifactImportResult>
    try {
      let folder: string | null = null
      if (project !== null) {
        folder = await this.projects.resolveDirectory(project)
        if (!this.scratch.contains(folder)) this.projects.match(folder)
      }
      const read = await readImport(file)
      if ('failed' in read) {
        result = read
      } else {
        // Made only now, so a file that cannot be read leaves no empty folder behind.
        // Imported no-project artifacts always keep an isolated scratch-* subfolder.
        folder ??= await this.scratch.create({ isolated: true })
        const { id } = await this.artifacts.create({
          project: folder,
          sessionId: NO_SESSION,
          title: read.title,
          files: read.files,
          pages: read.pages,
          note: read.note ?? null,
          ...(read.type && {
            type: { name: read.type, format: this.artifactTypes.current(read.type) },
          }),
        })
        result = { id }
      }
    } catch (error) {
      this.diagnostics.log('warn', `Could not import an artifact: ${(error as Error).message}`)
      result = { failed: 'unavailable' }
    }
    this.options.send({ type: 'host:artifact-import', requestId, result })
  }

  /**
   * Makes a typed artifact of an Office file of a project, in that project, linked to the file so
   * it can be saved back. The file is read here, on the host that has it, with its path checked.
   */
  private async openOfficeFile(
    projectPath: string,
    file: string,
    sync: boolean,
  ): Promise<{ id: string }> {
    const { root, bytes, stamp } = await this.filesCall(projectPath, async (root) => ({
      root,
      // Taken before the read, so a write that lands during it still counts as a change.
      stamp: await this.files.fileStamp(root, file),
      bytes: await this.files.fileBytes(root, file, DISK_FILE_BYTES),
    }))
    const read =
      (await readDocumentFile(file, bytes)) ??
      (await readSlidesFile(file, bytes)) ??
      (await readSheetFile(file, bytes))
    if (!read) throw invalidParams(`${file} is no Word, PowerPoint, Excel or CSV file`)
    if ('failed' in read) {
      throw invalidParams(
        read.failed === 'too_large' || read.failed === 'too_many'
          ? t('artifacts.fileTooLarge')
          : t('artifacts.officeUnreadable', { path: file }),
      )
    }
    const { id } = await this.artifacts.create({
      project: root,
      sessionId: NO_SESSION,
      title: read.title,
      files: read.files,
      pages: read.pages,
      note: read.note ?? t('artifacts.importedFrom', { file: path.posix.basename(file) }),
      ...(read.type && {
        type: { name: read.type, format: this.artifactTypes.current(read.type) },
      }),
    })
    await this.artifactProjectFiles.link(
      id,
      file,
      sync,
      stamp,
      officeFormatOf(file) === 'csv' ? csvShapeOf(bytes) : undefined,
      read.lost,
    )
    return { id }
  }

  /** What an Office file of a project holds, read on the host that has it, its path checked. */
  private async officeFileSummary(projectPath: string, file: string): Promise<OfficeSummary> {
    const bytes = await this.filesCall(projectPath, (root) =>
      this.files.fileBytes(root, file, DISK_FILE_BYTES),
    )
    try {
      return await officeSummary(file, bytes)
    } catch (error) {
      if (error instanceof HostError) throw error
      throw invalidParams(t('artifacts.officeUnreadable', { path: file }))
    }
  }

  /** Promotes an inline GenUI card into a standalone versioned project Artifact (idempotent). */
  private async promoteGenUi(
    sessionId: string,
    entryId: string,
    state?: GenUiState,
  ): Promise<{ artifactId: string; version: number }> {
    const { projectPath, entry } = await this.sessions.genuiForPromote(sessionId, entryId, state)
    if (entry.artifactId) {
      try {
        const existing = await this.artifacts.get(entry.artifactId)
        if (existing) {
          return { artifactId: existing.artifact.id, version: existing.artifact.head }
        }
      } catch {
        // Re-create below if the previously promoted artifact was deleted.
      }
    }
    const html = buildGenUiStandaloneArtifactHtml(
      entry.title,
      entry.html,
      entry.state,
      entry.fallbackMarkdown,
    )
    const { id, version } = await this.artifacts.create({
      project: projectPath,
      sessionId,
      title: entry.title,
      files: [{ path: 'index.html', data: new TextEncoder().encode(html) }],
      pages: 1,
      note: 'Promoted from in-session GenUI',
    })
    await this.sessions.genuiPromoted(sessionId, entryId, id)
    return { artifactId: id, version }
  }

  /**
   * Sends a browser call to the desktop app that sent the session's turn, or to main, and settles
   * with its answer, or a failure if the host stops. The caller's turn uses the page from now until
   * it ends; a step the agent asks the user for shows in the page's session's thread meanwhile.
   */
  async browserCall(
    request: BrowserCallRequest,
    caller = request.sessionId,
  ): Promise<BrowserCallAnswer> {
    const page = request.sessionId
    const target = this.resolveBrowserTarget(page)
    if (target.kind === 'gone') {
      return { error: { code: 'unavailable', message: BROWSER_GONE } }
    }
    const routeForCall = routeOfTarget(target, this.hub, this.options.hasMainBrowser === true)
    const left = this.browserTurns.used(caller, page, target)
    if (left) this.tellTurnEnded(page, left)
    const asking = request.tool === 'browser_ask_user'
    const consumingAnswered = asking && this.browserAskAnsweredPending.delete(page)
    const isPageAction =
      !asking && request.tool !== 'browser_targets' && request.tool !== 'browser_select_target'
    if (asking && !consumingAnswered) {
      const { step, reason } = request.args
      this.sessions.controlAsked(page, {
        surface: 'browser',
        step: isControlStep(step) ? step : 'other',
        target: this.browserSites.get(page) ?? null,
        reason: typeof reason === 'string' ? reason : '',
      })
    } else if (isPageAction) {
      this.browserAskAnsweredPending.delete(page)
    }
    const strictOrigins =
      !isExternalStarter(page) && this.sessions.surfaceAccessOf(page).fullAccess
        ? false
        : this.settings.strictPermissions === true ||
          isExternalStarter(page) ||
          this.sessions.requiresStrictBrowserOrigins(page)
    const enrichedRequest: BrowserCallRequest = { ...request, strictOrigins }
    if (asking) {
      this.browserAsksInFlight.set(page, (this.browserAsksInFlight.get(page) ?? 0) + 1)
    }
    let answer: BrowserCallAnswer
    try {
      answer =
        target.kind === 'device'
          ? await this.deviceBrowser.call(target.portId, enrichedRequest)
          : await this.mainBrowserCall(enrichedRequest)
    } finally {
      if (asking) {
        const leftAsks = (this.browserAsksInFlight.get(page) ?? 1) - 1
        if (leftAsks <= 0) this.browserAsksInFlight.delete(page)
        else this.browserAsksInFlight.set(page, leftAsks)
      }
    }
    if (routeForCall && shouldBindBrowserRoute(answer, request.tool)) {
      this.browserRoutes.bind(page, routeForCall)
    }
    if ('result' in answer) {
      const site = siteOf(answer.result.value.url)
      if (site) this.browserSites.set(page, site)
    }
    if (asking) {
      if ('result' in answer) {
        const outcome = answer.result.value.outcome
        this.sessions.controlAskSettled(page, isControlOutcome(outcome) ? outcome : 'ended')
      } else if (answer.error.code !== 'user_has_control') {
        // Only a wait that goes on keeps the card; anything else ended the step.
        this.sessions.controlAskSettled(page, 'ended')
      } else if (consumingAnswered) {
        // Fallback if the surface had no cached answer and entered `asks` anyway.
        const { step, reason } = request.args
        this.sessions.controlAsked(page, {
          surface: 'browser',
          step: isControlStep(step) ? step : 'other',
          target: this.browserSites.get(page) ?? null,
          reason: typeof reason === 'string' ? reason : '',
        })
      }
    } else if (isPageAction && 'result' in answer) {
      // Any other browser call that succeeded means the surface left `asks`, so clear stale cards.
      this.sessions.controlAskSettled(page, 'ended')
    }
    return answer
  }

  /** Sends a browser call to main, which drives the page of the host's own windows. */
  private mainBrowserCall(request: BrowserCallRequest): Promise<BrowserCallAnswer> {
    // The tools' id travels to main unchanged, so its report of a site wait names the same call.
    const callId = request.callId
    return new Promise<BrowserCallAnswer>((resolve) => {
      this.browserCalls.set(callId, resolve)
      this.options.send({
        type: 'host:browser-call',
        callId,
        sessionId: request.sessionId,
        tool: request.tool,
        args: request.args,
        projectPath: request.projectPath,
        ...(request.allowTab ? { allowTab: request.allowTab } : {}),
        ...(request.allowTarget ? { allowTarget: request.allowTarget } : {}),
        ...(request.allowUpload ? { allowUpload: request.allowUpload } : {}),
        ...(request.isolated ? { isolated: true } : {}),
        ...(request.strictOrigins !== undefined ? { strictOrigins: request.strictOrigins } : {}),
      })
    })
  }

  /** A session's turn ended: the pages no running turn uses now are nobody's. */
  private browserTurnEnded(sessionId: string): void {
    for (const { page, target } of this.browserTurns.turnEnded(sessionId)) {
      this.tellTurnEnded(page, target)
    }
  }

  private tellTurnEnded(page: string, target: Exclude<BrowserTarget, { kind: 'gone' }>): void {
    this.browserAskAnsweredPending.delete(page)
    if (target.kind === 'main')
      this.options.send({ type: 'host:browser-turn-ended', sessionId: page })
    else this.hub.send([target.portId], { type: 'browser.turnEnded', sessionId: page })
  }

  /** `host:browser-handed-back`: the user handed main's page back; the thread says for how long. */
  browserHandedBack(sessionId: string, durationMs: number): void {
    this.sessions.controlHandedBack(sessionId, 'browser', durationMs)
  }

  /** `host:browser-ask-answered` / `browser.askSettled`: the user answered via the surface with no waiter. */
  browserAskAnswered(sessionId: string, outcome: ControlOutcome): void {
    this.browserAskAnsweredPending.add(sessionId)
    this.sessions.controlAskSettled(sessionId, outcome)
  }

  /** `host:browser-bound`: main explicitly bound local browser targets for these sessions. */
  browserBound(sessionIds: readonly string[]): void {
    if (this.options.hasMainBrowser !== true) return
    for (const sessionId of sessionIds) {
      const page = this.sessions.browserSession(sessionId)
      if (!page) continue
      this.browserRoutes.bind(page, { kind: 'main' })
    }
  }

  /** `host:browser-tabs`: main reported the open browser tabs for one session. */
  browserTabsChanged(sessionId: string, tabs: SessionBrowserTab[]): void {
    this.reportBrowserTabs(MAIN_BROWSER_SOURCE, sessionId, tabs)
  }

  /** `host:browser-tabs-sync`: main replaced every session's reported tabs (e.g. restart/close). */
  browserTabsSynced(sessions: Record<string, SessionBrowserTab[]>): void {
    const filtered: Record<string, SessionBrowserTab[]> = {}
    for (const [sessionId, tabs] of Object.entries(sessions)) {
      if (tabs.length === 0) continue
      const page = this.sessions.browserSession(sessionId)
      if (!page) continue
      filtered[page] = tabs
      this.bindBrowserRouteFromSource(page, MAIN_BROWSER_SOURCE)
    }
    for (const { sessionId, tabs } of this.browserTabs.syncSource(
      MAIN_BROWSER_SOURCE,
      filtered,
      (id) => this.browserTabSource(id),
    )) {
      this.emitBrowserTabs(sessionId, tabs)
    }
  }

  private resolveBrowserTarget(sessionId: string): BrowserTarget {
    const page = this.sessions.browserSession(sessionId) ?? sessionId
    return browserTarget(
      this.sessions.browserSender(page),
      this.hub,
      this.options.hasMainBrowser === true,
      this.browserRoutes.get(page),
    )
  }

  private bindBrowserRouteFromSource(page: string, source: string): void {
    let route: BrowserRoute | null = null
    if (source === MAIN_BROWSER_SOURCE) {
      if (this.options.hasMainBrowser === true) route = { kind: 'main' }
    } else {
      const device = this.hub.deviceOf(source)
      if (device?.browser) route = { kind: 'device', deviceId: device.id, portId: source }
    }
    if (!route) return
    this.browserRoutes.bindIfUnbound(page, route, this.hub, this.options.hasMainBrowser === true)
  }

  private browserTabSource(sessionId: string): string | null {
    const target = this.resolveBrowserTarget(sessionId)
    if (target.kind === 'main') return MAIN_BROWSER_SOURCE
    if (target.kind === 'device') return target.portId
    return null
  }

  private reportBrowserTabs(source: string, sessionId: string, tabs: SessionBrowserTab[]): void {
    const page = this.sessions.browserSession(sessionId)
    if (tabs.length > 0 && !page) return
    const targetId = page ?? sessionId
    if (tabs.length > 0 && page) {
      this.bindBrowserRouteFromSource(page, source)
    }
    const next = this.browserTabs.report(source, targetId, tabs, (id) => this.browserTabSource(id))
    if (next !== null) this.emitBrowserTabs(targetId, next)
  }

  private emitBrowserTabs(sessionId: string, tabs: SessionBrowserTab[]): void {
    const ports = this.sessions.audience(sessionId)
    if (ports.length > 0) this.hub.send(ports, { type: 'browser.tabs', sessionId, tabs })
  }

  /**
   * `host:browser-waiting`: the call waits on a new origin, so its own time limit grows to that
   * wait and the call fails `not_allowed` rather than timing out first.
   */
  browserWaiting(callId: number, waiting: boolean): void {
    this.artifactService.browserWaiting(callId, waiting)
  }

  /** `host:browser-origin-ask`: main's page waits for a new origin, which the thread shows. */
  browserOriginAsked(requestId: number, sessionId: string, origin: string): void {
    // 外部 MCP 没有 Kettu 会话线程承载域名审批卡，立即拒绝未预授权的外部站点，避免卡死超时。
    // A plugin has none either, and the user agreed to `browser.control` when they installed it.
    const plugin = pluginOfCaller(sessionId) !== null
    if (plugin || isExternalStarter(sessionId)) {
      const decision = plugin ? 'session' : 'deny'
      this.options.send({ type: 'host:browser-origin-decide', sessionId, requestId, decision })
      return
    }
    this.sessions.browserOriginAsked(sessionId, requestId, origin)
  }

  /** `host:browser-origin-answer`: the wait ended, so the session's card takes the answer. */
  browserOriginSettled(requestId: number, decision: BrowserOriginAnswer): void {
    this.sessions.browserOriginSettled(requestId, decision)
  }

  /** Sends an agent's device call to its parent, which hands it to the device host. */
  deviceCall(call: DeviceCall): Promise<DeviceCallAnswer> {
    if (call.kind === 'action') this.deviceTurns.add(call.sessionId)
    const callId = this.nextDeviceCall++
    return new Promise<DeviceCallAnswer>((resolve) => {
      this.deviceCalls.set(callId, resolve)
      this.options.send({ type: 'host:device-call', callId, call })
    })
  }

  /** `host:device-handed-back`: the user handed a device back; the thread says for how long. */
  deviceHandedBack(sessionId: string, durationMs: number): void {
    this.sessions.controlHandedBack(sessionId, 'device', durationMs)
  }

  /** Inspects a session holding a device lease for diagnostics, takeover gating, and reconciliation. */
  inspectDeviceLeaseHolder(sessionId: string): DeviceLeaseHolder {
    const plugin = pluginOfCaller(sessionId) !== null
    if (plugin || isExternalStarter(sessionId)) {
      const connected = this.artifactService.hasExternalSession(sessionId)
      return {
        sessionId,
        title: plugin ? this.sessions.sessionTitle(sessionId) : 'External MCP',
        status: connected ? 'external' : 'missing',
        running: connected,
        showing: false,
        ended: !connected,
      }
    }
    if (!this.sessions.has(sessionId)) {
      return {
        sessionId,
        title: null,
        status: 'missing',
        running: false,
        showing: false,
        ended: true,
      }
    }
    const summary = this.sessions.summary(sessionId)
    if (this.sessions.isSessionArchived(sessionId)) {
      return {
        sessionId,
        title: summary.title,
        status: 'archived',
        running: false,
        showing: false,
        ended: true,
      }
    }
    const running =
      this.sessions.hasOpenSessionWork(sessionId) ||
      isWorkingSessionStatus(summary.status) ||
      hasActiveBackgroundWork(summary) ||
      summary.workPending === true
    const showing = this.sessions.showing(sessionId).length > 0
    return {
      sessionId,
      title: summary.title,
      status: summary.status,
      running,
      showing,
      ended: false,
    }
  }

  /** Answers `host:reconcile-device-leases` with the subset of session IDs that are ended/orphaned. */
  reconcileDeviceLeases(requestId: number, sessionIds: readonly string[]): void {
    const endedSessionIds: string[] = []
    if (this.sessionsLoaded) {
      for (const sessionId of sessionIds) {
        if (this.inspectDeviceLeaseHolder(sessionId).ended) {
          endedSessionIds.push(sessionId)
        }
      }
    }
    this.options.send({ type: 'host:device-leases-reconciled', requestId, endedSessionIds })
  }

  /**
   * The terminals, browser tabs and devices a user's message references: the session's agent may
   * use them from now on, as the user shared them. A terminal of a session that exists gets the
   * allow at once, so its tab says so; the rest is given on the agent's first call, as New
   * session's terminals reach their session only later.
   */
  private shareSurfaces(sessionId: string | null, content: readonly UserContent[]): void {
    for (const item of content) {
      if (item.type !== 'ref') continue
      if (item.ref.kind === 'page') this.sharedTabs.set(item.ref.tabId, sessionId)
      if (item.ref.kind === 'device') this.sharedDevices.set(item.ref.deviceId, sessionId)
      if (item.ref.kind !== 'terminal') continue
      const terminalId = item.ref.terminalId
      this.sharedTerminals.set(terminalId, sessionId)
      if (sessionId === null) continue
      const session = this.sessions.browserSession(sessionId) ?? sessionId
      void this.terminalCall({ kind: 'allow', sessionId: session, terminalId, allowed: true })
    }
  }

  /** Takes back the session's agent the use of a terminal the user opened, from the tab's menu. */
  private async revokeTerminal(sessionId: string, terminalId: string): Promise<void> {
    this.sharedTerminals.delete(terminalId)
    const answer = await this.terminalCall({ kind: 'allow', sessionId, terminalId, allowed: false })
    if ('error' in answer) throw new HostError('not_found', answer.error.message)
    this.sessions.surfaceAccessRevoked(sessionId, terminalId)
  }

  /** Sends an agent's terminal call to its parent, which hands it to the terminal host. */
  terminalCall(call: TerminalCall): Promise<TerminalCallAnswer> {
    // Only these take the terminal for the turn; the terminal host frees it when the turn ends.
    if (call.kind === 'run' || call.kind === 'input' || call.kind === 'stop') {
      this.terminalTurns.add(call.sessionId)
    }
    const callId = this.nextTerminalCall++
    return new Promise<TerminalCallAnswer>((resolve) => {
      this.terminalCalls.set(callId, resolve)
      this.options.send({ type: 'host:terminal-call', callId, call })
    })
  }

  /**
   * Whether ending the session's terminals would take something: one that runs a command, waits for
   * a password, or that the user opened. A host that cannot tell counts as holding one.
   */
  private async terminalsOpen(sessionId: string): Promise<boolean> {
    const answer = await this.terminalCall({ kind: 'list', sessionId })
    // Without a terminal host no terminal is open.
    if ('error' in answer) return answer.error.code !== 'unavailable'
    if (answer.result.kind !== 'list') return true
    return answer.result.terminals.some(
      (item) => item.exitCode === null && (item.busy || item.password || item.opener === 'user'),
    )
  }

  /** `terminal-result`: the terminal host's answer to a call this host forwarded. */
  terminalResult(callId: number, answer: TerminalCallAnswer): void {
    const resolve = this.terminalCalls.get(callId)
    if (!resolve) return
    this.terminalCalls.delete(callId)
    resolve(answer)
  }

  /** Forwards a cross-computer Bot bridge call to main with a bounded timeout. */
  botRemoteCall(call: BotRemoteCall): Promise<BotRemoteAnswer> {
    return this.bridgeCalls.callBots(call)
  }

  /** `bot-remote-result`: delivers main's answer to a pending Bot bridge call. */
  botRemoteResult(callId: number, answer: BotRemoteAnswer): void {
    this.bridgeCalls.botResult(callId, answer)
  }

  /** `host:bot-remote-event`: delivers remote host online/offline and session state updates. */
  botRemoteEvent(event: BotRemoteEvent): void {
    void this.bots.onRemoteEvent(event)
  }

  /** Forwards a cross-host bridge call to main with a bounded timeout. */
  hostBridgeCall(call: HostBridgeCall): Promise<HostBridgeAnswer> {
    return this.options.hostBridge ? this.options.hostBridge(call) : this.bridgeCalls.callHost(call)
  }

  /** `host-bridge-result`: 接收主进程返回的通用跨机调用结果。 */
  hostBridgeResult(callId: number, answer: HostBridgeAnswer): void {
    this.bridgeCalls.hostResult(callId, answer)
  }

  /** 合并 SessionDispatcher 与 TaskEngine 的跨机事件监听需求，避免彼此关闭事件流。 */
  private syncBridgeEventsNeeded(): void {
    const needed = this.dispatcherNeedsBridgeEvents || this.tasksNeedBridgeEvents
    if (needed === this.bridgeEventsNeeded) return
    this.bridgeEventsNeeded = needed
    this.options.send({ type: 'host:bridge-events', needed })
  }

  /** `host:bridge-event`: 接收主进程转发的跨机主机上下线与远端会话事件。 */
  hostBridgeEvent(event: HostBridgeEvent): void {
    void this.dispatcher.onHostBridgeEvent(event)
    this.tasks.onRemoteEvent(event)
  }

  /** `host:sync-backend-call`: 响应主进程发起的第三方插件云同步后端调用并回传结果。 */
  async handleSyncBackendCall(requestId: number, call: PluginSyncBackendCall): Promise<void> {
    const answer = await this.pluginSyncBackends.invoke(call)
    this.options.send({ type: 'host:sync-backend-result', requestId, answer })
  }

  /** 将插件发起的远程数据原语调用转发给主进程（或测试直连回调），并实施超时保护。 */
  pluginRemoteCall(pluginId: string, call: PluginRemoteCall): Promise<PluginRemoteAnswer> {
    if (this.options.pluginRemote) {
      return this.options.pluginRemote(pluginId, call)
    }
    const callId = this.nextPluginRemoteCall++
    const timeoutMs =
      call.kind === 'inbox.send' ? PLUGIN_REMOTE_INBOX_SEND_TIMEOUT_MS : PLUGIN_REMOTE_TIMEOUT_MS
    return new Promise<PluginRemoteAnswer>((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pluginRemoteCalls.delete(callId)) return
        resolve({
          ok: false,
          code: 'timeout',
          message: unansweredCall(
            `Plugin remote call timed out after ${timeoutMs} ms (${call.kind}).`,
            this.mainPaused(),
          ),
        })
      }, timeoutMs)
      timer.unref?.()
      this.pluginRemoteCalls.set(callId, (answer) => {
        clearTimeout(timer)
        resolve(answer)
      })
      this.options.send({ type: 'host:plugin-remote-call', callId, pluginId, call })
    })
  }

  /** `plugin-remote-result`: 接收主进程返回的插件远程数据原语执行结果。 */
  pluginRemoteResult(callId: number, answer: PluginRemoteAnswer): void {
    const resolve = this.pluginRemoteCalls.get(callId)
    if (!resolve) return
    this.pluginRemoteCalls.delete(callId)
    resolve(answer)
  }

  /** `host:plugin-remote-message`: 将远端同插件发来的 Tier 2 轻量消息按命名空间隔离投递。 */
  deliverPluginRemoteMessage(
    pluginId: string,
    fromHostId: string,
    channel: string,
    payload: unknown,
  ): void {
    if (!this.plugins.on(pluginId)) return
    if (!this.plugins.permissionsOf(pluginId).includes('remote.stream')) return
    this.pluginHooks.tell(pluginId, PLUGIN_REMOTE_MESSAGE_EVENT, PLUGIN_REMOTE_MESSAGE_EVENT, {
      fromHostId,
      channel,
      payload,
    })
  }

  /** `host:terminal-handed-back`: the user handed a terminal back; the thread says for how long. */
  terminalHandedBack(sessionId: string, durationMs: number): void {
    this.sessions.controlHandedBack(sessionId, 'terminal', durationMs)
  }

  /** `host:plugin-port`: the plugin host is ready and this is its port. */
  connectPluginHost(port: PortChannel<AgentToPluginHost>): void {
    this.pluginHost.attach(port)
  }

  /** `device-result`: the device host's answer to a call this host forwarded. */
  deviceResult(callId: number, answer: DeviceCallAnswer): void {
    const resolve = this.deviceCalls.get(callId)
    if (!resolve) return
    this.deviceCalls.delete(callId)
    resolve(answer)
  }

  /** `browser-result`: the answer to a call this host forwarded. */
  browserResult(callId: number, result: unknown, problem: unknown): void {
    const resolve = this.browserCalls.get(callId)
    if (!resolve) return
    this.browserCalls.delete(callId)
    resolve(answerOf(result, problem))
  }

  /** Main is gone: every call awaiting it fails with `timeout`, as its own limit would. */
  private failBrowserCalls(): void {
    for (const resolve of this.browserCalls.values()) {
      resolve({
        error: { code: 'timeout', message: 'Main stopped before the browser answered.' },
      })
    }
    this.browserCalls.clear()
    for (const resolve of this.deviceCalls.values()) {
      resolve({
        error: { code: 'unavailable', message: 'Kettu stopped before the device answered.' },
      })
    }
    this.deviceCalls.clear()
    for (const resolve of this.terminalCalls.values()) {
      resolve({
        error: { code: 'unavailable', message: 'Kettu stopped before the terminal answered.' },
      })
    }
    this.terminalCalls.clear()
    this.bridgeCalls.stop()
    for (const resolve of this.pluginRemoteCalls.values()) {
      resolve({
        ok: false,
        code: 'unavailable',
        message: 'Kettu stopped before the remote host answered.',
      })
    }
    this.pluginRemoteCalls.clear()
    for (const resolve of this.marketCalls.values()) {
      resolve({
        error: { code: 'network', status: null, message: 'Kettu stopped before it answered.' },
      })
    }
    this.marketCalls.clear()
    for (const resolve of this.mcpInstallCalls.values()) resolve('The host stopped.')
    this.mcpInstallCalls.clear()
    for (const resolve of this.trashCalls.values()) resolve('Kettu stopped before it answered.')
    this.trashCalls.clear()
    for (const resolve of this.revealCalls.values()) resolve(false)
    this.revealCalls.clear()
    for (const resolve of this.openBrowserCalls.values()) resolve(false)
    this.openBrowserCalls.clear()
    this.pluginSystem.dispose()
    for (const resolve of this.decisionRenderCalls.values()) resolve(null)
    this.decisionRenderCalls.clear()
    for (const resolve of this.fileAccessProbeCalls.values()) resolve('unknown')
    this.fileAccessProbeCalls.clear()
    for (const resolve of this.fileAccessPickCalls.values()) resolve({ cancelled: true })
    this.fileAccessPickCalls.clear()
    for (const resolve of this.fileAccessCopyProtectedCalls.values()) resolve({ copiedPath: null })
    this.fileAccessCopyProtectedCalls.clear()
    for (const resolve of this.fileAccessReopenCalls.values()) resolve({ ok: false })
    this.fileAccessReopenCalls.clear()
    for (const resolve of this.proxyCalls.values()) resolve(null)
    this.proxyCalls.clear()
    for (const call of this.protocolBridgeCalls.values()) {
      call.settle({ path: null, error: { code: 'unknown', message: 'Kettu stopped' } })
    }
    this.protocolBridgeCalls.clear()
    for (const resolve of this.pluginSecretCalls.values())
      resolve('Kettu stopped before it answered.')
    this.pluginSecretCalls.clear()
    for (const resolve of this.botChannelSecretCalls.values())
      resolve('Kettu stopped before it answered.')
    this.botChannelSecretCalls.clear()
    for (const resolve of this.botWebhookSecretCalls.values())
      resolve('Kettu stopped before it answered.')
    this.botWebhookSecretCalls.clear()
    for (const resolve of this.providerKeyCalls.values())
      resolve('Kettu stopped before it answered.')
    this.providerKeyCalls.clear()
  }

  /** Enables or disables periodic `host:live-activity` snapshot builds based on parent demand. */
  setLiveActivityEnabled(enabled: boolean): void {
    if (enabled === this.liveActivityEnabled) return
    this.liveActivityEnabled = enabled
    if (!enabled) {
      if (this.activityTimer) {
        clearTimeout(this.activityTimer)
        this.activityTimer = null
      }
      this.activityReport.reset()
      return
    }
    this.reportActivity()
  }

  /** 250ms 防抖合并实时活动快照上报，仅在摘要内容实际变化时发往父进程与 remote-host。 */
  private scheduleActivity(): void {
    if (this.stopping || !this.liveActivityEnabled || this.activityTimer) return
    this.activityTimer = setTimeout(() => {
      this.activityTimer = null
      this.reportActivity()
    }, 250)
    this.activityTimer.unref?.()
  }

  private reportActivity(): void {
    if (this.stopping || !this.liveActivityEnabled) return
    const now = Date.now()
    // 保持 `sessions.activitySummaries()` 对 `origin === 'task'` 的过滤边界不变，
    // 在实时活动快照层按整个工作流任务聚合，并按需读取本机活跃步骤会话的实时摘要。
    const activity = this.activityReport.next({
      now,
      sessions: this.sessions.activitySummaries(now),
      tasks: this.tasks.activityViews(now),
      stepSessionSummary: (sessionId) =>
        this.sessions.has(sessionId) ? this.sessions.summary(sessionId) : null,
    })
    if (activity) this.options.send({ type: 'host:live-activity', activity })
  }

  /** The state files, by what a quit's log calls them; writing one again when idle costs nothing. */
  private stateFiles(): QuitStep[] {
    return [
      ['writing the provider library', () => this.providerLibrary.flush()],
      ['writing projects', () => this.projects.flush()],
      ['writing sessions', () => this.sessions.flush()],
      ['writing remembered choices', () => this.remembered.flush()],
      ['writing agent providers', () => this.agentProvidersStore.flush()],
      ['writing updates', () => this.updates.flush()],
      ['writing the registry listing', () => this.registryListing.flush()],
      ['writing the harness manifest', () => this.harnessManifest.flush()],
      ['writing the star record', () => this.star.flush()],
      ['writing the process record', () => this.trees.flush()],
      ['writing agent options', () => this.agentOptions.flush()],
      ['writing prepared sessions', () => this.preparedRecords.flush()],
      ['writing attachments', () => this.attachments.flush()],
      ['writing the market catalog', () => this.marketCatalog.flush()],
      ['writing found MCP servers', () => this.mcpDiscovery.flush()],
      ['writing skills', () => this.marketSkills.flush()],
      ['writing skill usage', () => this.skillUsage.flush()],
      ['writing bundles', () => this.marketBundles.flush()],
      ['writing plugins', () => this.plugins.flush()],
      ['writing what plugins did', () => this.pluginActivity.flush()],
      ['writing plugin recalls', () => this.pluginRecalls.flush()],
      ['writing publish drafts', () => this.publishDrafts.flush()],
      ['writing workflows', () => this.workflowLibrary.flush()],
      ['writing workflow suggestions', () => this.workflowSuggestions.flush()],
      ['writing the agent inbox', () => this.agentInbox.flush()],
      ['writing reminders', () => this.reminders.store.flush()],
      ['writing artifact positions', () => this.artifactPositions.flush()],
      ['writing file encodings', () => this.fileEncodings.flush()],
      ['writing artifact files', () => this.artifactProjectFiles.flush()],
    ]
  }

  /**
   * Saves first, then stops: every source of writes ends and its last ones land, the state files
   * are written and the databases closed, and only then the agents, servers and commands stop, so
   * one that hangs costs no data. The files are written once more for what the stops changed, last
   * the process record, from which the next host stops what is left. `QUIT_LIMITS` bounds each
   * stage.
   */
  shutdown(): Promise<void> {
    if (this.activityTimer) {
      clearTimeout(this.activityTimer)
      this.activityTimer = null
    }
    this.folderChange.dispose()
    this.stopping ??= (async () => {
      for (const controller of this.activeWorkflowPlans.values()) controller.abort()
      this.activeWorkflowPlans.clear()
      this.tasks.close()
      this.migration.dispose()
      this.releaseNetwork()
      this.autofix.beginShutdown()
      const log: LogFn = (level, message) => this.diagnostics.log(level, message)
      const routinesSaved = this.routines.shutdown()
      this.webhookConnector.dispose()
      const botsSaved = this.bots.dispose()
      this.pluginWebSockets.dispose()
      this.pluginFiles.dispose()
      this.pluginProjectAdds.dispose()
      const reopenItems = this.fileAccessTools.pendingReopenItems()
      this.fileAccessTools.shutdown()
      this.idleArchiver.stop()
      this.attachments.sent.stop()
      // Stores every thread as it stands; from here on what the agents send changes none.
      this.sessions.shutdown()
      this.sshTools.disconnectAll()
      this.externalQuotas.dispose()
      this.providerLibrary.stop()
      this.providerModelWatch.stop()
      this.agentProviders.dispose()
      this.idleRelease.stop()
      this.plugins.stop()
      this.pluginRecalls.stop()
      this.pluginHost.stop()
      const pluginPartsStopped = this.pluginDomains.dispose()
      this.pluginWorkspace.dispose()
      this.load.stop()
      this.usage.stop()
      this.artifacts.stop()
      this.mcpDiscovery.stop()
      this.fileWatches.stop()
      for (const unsubscribe of this.gitUnsubscribe) unsubscribe()
      // Nothing of these waits for the databases, and auto-fix waits for the git it runs.
      const execStopped = this.execRunner.killAll()
      const gitStopped = this.git?.dispose()
      // Their stages wait for them later; until then a failure must not count as unhandled.
      for (const early of [execStopped, pluginPartsStopped, gitStopped]) early?.catch(() => {})
      await runQuitStage(
        [
          ['saving routines', () => routinesSaved],
          ['saving Bots', () => botsSaved],
          ['saving dispatches', () => this.dispatcher.flush()],
          [
            'saving file access requests',
            () =>
              reopenItems.length > 0 &&
              saveFileAccessReopen(this.options.userDataPath, reopenItems),
          ],
          ['stopping auto-fix', () => this.autofix.dispose()],
          ['waiting for new sessions', () => this.sessions.startsSettled()],
          ['stopping the artifact service', () => this.artifactService.stop()],
          ['saving artifacts', () => this.artifacts.flush()],
        ],
        QUIT_LIMITS.settleMs,
        log,
      )
      this.sessions.endStarts()
      await runQuitStage(
        [
          [
            'closing the thread database',
            async () => {
              // Again, for an edit that came in while the artifact service stopped.
              await runQuitStage(
                [['saving the last artifact edits', () => this.artifacts.flush()]],
                LAST_EDITS_MS,
                log,
              )
              this.artifacts.canvases.dropAll()
              await this.threads?.close()
            },
          ],
          ['closing the usage database', () => this.usage.close()],
          ...this.stateFiles(),
        ],
        QUIT_LIMITS.saveMs,
        log,
      )
      await runQuitStage(
        [
          ['stopping commands', () => Promise.all([execStopped, pluginPartsStopped])],
          ['stopping git', () => gitStopped],
          ['stopping agents', () => this.agents.stopAll()],
          ['stopping the protocol bridge', () => this.protocolBridge.stop()],
          // Before the trees close, so the reaps of what its servers left are waited for.
          ['stopping MCP servers', () => this.mcpRouter.close()],
          ['stopping computer use', () => this.computer?.shutdown()],
          ['releasing remote computers', () => this.computerRouter.shutdown()],
          ['stopping the Antigravity worker', () => stopAgyWorker()],
          ['stopping page previews', () => this.htmlPreviews.stop()],
          ['stopping project watches', () => this.projects.dispose()],
          ['clearing staged publishes', () => this.publishStaging.disposeAll()],
        ],
        QUIT_LIMITS.stopMs,
        log,
      )
      await runQuitStage(
        [...this.stateFiles(), ['closing the process record', () => this.trees.close()]],
        QUIT_LIMITS.finishMs,
        log,
      )
      this.stopStorageWatch()
      this.proxyHealth.stop()
      this.hub.closeAll()
      this.browserRoutes.clear()
      this.failBrowserCalls()
      this.options.send({ type: 'host:stopped' })
    })()
    return this.stopping
  }

  async collectDiagnostics(): Promise<DiagnosticsBundle> {
    const node = this.env.nodeProbe()
    const adapters = await Promise.all(
      this.agents.ids().map((agentId) => this.agents.adapterFiles(agentId).catch(() => null)),
    )
    return {
      createdAt: Date.now(),
      appVersion: this.options.appVersion,
      platform: this.options.platform,
      environment: {
        PATH: this.env.get('PATH') ?? null,
        SHELL: this.env.get('SHELL') ?? null,
        node: node.nodeVersion,
      },
      environmentInfo: this.env.info(),
      agents: this.agents.ids().map((agentId, i) => ({
        status: this.agents.status(agentId),
        capabilities: this.agents.rawCapabilities(agentId),
        ...this.diagnostics.agentRecords(agentId),
        adapter: adapters[i] ?? null,
      })),
      sessions: this.sessions.list(),
      log: this.diagnostics.logEntries(),
      mcpLogs: this.mcpLogs(),
    }
  }

  private requireGit(): GitServiceApi {
    if (!this.git) throw new HostError('git_error', t('git.notReady'))
    return this.git
  }

  /** Runs git with the resolved environment, so git and gh are found as the agents find them. */
  private async gitCall<T>(run: (git: GitServiceApi) => Promise<T>): Promise<T> {
    const git = this.requireGit()
    await this.env.ready()
    try {
      return await run(git)
    } catch (error) {
      if (error instanceof HostError) throw error
      throw new HostError('git_error', (error as Error)?.message ?? String(error))
    }
  }

  /** Runs a git request that reads or writes a registered project or a scratch folder. */
  private async gitProjectCall<T>(
    projectPath: string,
    run: (git: GitServiceApi, canonical: string) => Promise<T>,
  ): Promise<T> {
    const canonical = await this.gitProject(projectPath)
    return this.gitCall((g) => run(g, canonical))
  }

  private async dropProject(record: ProjectRecord): Promise<void> {
    const owned = (record.folders ?? []).filter((folder) => this.projects.find(folder) === record)
    await this.autofix.removeProject(record.path, owned)
    this.projects.remove(record)
    this.options.send({ type: 'host:media-revoke', sessionId: null })
  }

  /**
   * Refuses a canonical folder that is not a registered project folder, a repository found inside
   * one, a scratch folder or a worktree a session works in: files, git and media are read nowhere
   * else.
   */
  private async assertOpenFolder(canonical: string): Promise<void> {
    if (
      this.scratch.contains(canonical) ||
      this.projects.find(canonical) !== undefined ||
      this.sessions.isSessionWorktree(canonical) ||
      this.sessions.isSessionProjectPath(canonical)
    ) {
      return
    }
    try {
      await this.projects.matchOpen(canonical)
    } catch (error) {
      if (await this.bots.isWorkspaceDir(canonical)) return
      throw error
    }
  }

  /**
   * Allows read-only access inside any open folder, or inside a directory explicitly granted on
   * this host to the Bot owning `sessionId`. Write/mutation and Git endpoints continue to enforce
   * `assertOpenFolder` strictly.
   */
  private async assertReadableFolder(canonical: string, sessionId?: string): Promise<void> {
    try {
      await this.assertOpenFolder(canonical)
      return
    } catch (error) {
      if (sessionId && (await this.bots.isGrantedReadRootForSession(sessionId, canonical))) {
        return
      }
      throw error
    }
  }

  /** A registered project, a scratch folder or a session's worktree, canonical; git runs nowhere else. */
  private async gitProject(projectPath: string): Promise<string> {
    this.requireGit()
    const canonical = await this.projects.resolveDirectory(projectPath)
    await this.assertOpenFolder(canonical)
    return canonical
  }

  /**
   * Runs a file request for a registered project or a scratch folder, once the environment git
   * needs is resolved.
   */
  private async filesCall<T>(projectPath: string, run: (root: string) => Promise<T>): Promise<T> {
    const canonical = await this.projects.resolveDirectory(projectPath)
    await this.assertOpenFolder(canonical)
    await this.env.ready()
    return run(canonical)
  }

  /**
   * Runs a read-only file request for an open folder or a directory explicitly granted on this host
   * to the Bot owning `sessionId`.
   */
  private async filesReadCall<T>(
    projectPath: string,
    sessionId: string | undefined,
    run: (root: string) => Promise<T>,
  ): Promise<T> {
    const canonical = await this.projects.resolveDirectory(projectPath)
    await this.assertReadableFolder(canonical, sessionId)
    await this.env.ready()
    return run(canonical)
  }

  /**
   * Where the encoding chosen for `file` is kept: its project, and its path from there. A session's
   * worktree counts as its project, so a choice holds in both.
   */
  private async encodingPlace(root: string, file: string): Promise<[string, string]> {
    const { platform } = this.options
    const paths = platform === 'win32' ? path.win32 : path.posix
    const source = this.sessions.worktreeProject(root)
    const project =
      source ??
      (await this.projects.matchOpen(root).then(
        (record) => record.path,
        () => root,
      ))
    const relative = paths.relative(source === null ? project : root, file)
    const name = relative.split(paths.sep).join('/')
    return [pathKey(project, platform), platform === 'win32' ? name.toLowerCase() : name]
  }

  private async encodingChoice(root: string, file: string): Promise<EncodingChoice> {
    if (await this.fileEncodings.isEmpty()) return NO_CHOICE
    return this.fileEncodings.get(...(await this.encodingPlace(root, file)))
  }

  private async setFileEncoding({
    projectPath,
    path: named,
    encoding,
    repository,
    sessionId,
  }: HostParams<'files.setEncoding'>): Promise<void> {
    await this.filesReadCall(projectPath, sessionId, async (root) => {
      const top = repository
        ? await this.gitProjectCall(projectPath, (g, p) => g.repositoryRoot(p))
        : root
      if (top === null) throw new HostError('git_error', t('git.notRepository'))
      const place = await this.encodingPlace(root, path.join(top, named))
      const insisted = await isInsisted(encoding, (choiceOf) =>
        this.files.read(top, named, true, false, choiceOf),
      )
      await this.fileEncodings.set(...place, encoding, insisted)
      // Nothing changed on disk, but every window that shows the folder reads its files again.
      this.fileWatches.notify(root)
    })
  }

  /** Where a link in an open folder leads, and whether that folder can join the link's project. */
  private linkTarget(projectPath: string, relativePath: string): Promise<ProjectLinkTarget> {
    return this.filesCall(projectPath, async (root) => {
      const link = await this.files.linkTarget(root, relativePath)
      if (link.kind !== 'outside') return link
      const add = this.projects.linkFolderAdd(root, link.target)
      // Whoever made the link chose the folder, not the user, so the wider or secret ones stay out.
      const safe = checkBotExtraFolderSafety(link.target, this.options.platform, {
        homeDir: os.homedir(),
        userDataPath: this.options.userDataPath,
      }).ok
      return { ...link, add: add.state === 'ok' && !safe ? { state: 'restricted' } : add }
    })
  }

  /** Refuses a new project folder unless its link still leads there and it is the one shown. */
  private async checkLinkedFolder(link: ProjectFolderLink, canonical: string): Promise<void> {
    const { platform } = this.options
    const now = await this.linkTarget(link.projectPath, link.path)
    if (
      now.kind !== 'outside' ||
      !samePath(now.target, link.target, platform) ||
      !samePath(canonical, link.target, platform)
    ) {
      throw new HostError('conflict', t('files.linkChanged', { path: link.path }), {
        reason: 'link_changed',
      })
    }
    if (now.add.state !== 'ok') {
      throw new HostError('forbidden', t('files.linkRestricted', { path: link.target }))
    }
  }

  /** For Settings › MCP servers: Kettu's own server and where each agent keeps its own. */
  private async mcpStatus(): Promise<McpStatus> {
    const service = this.artifactService
    return {
      servers: [
        {
          name: SERVICE_NAME,
          title: 'Kettu',
          builtIn: true,
          running: service.listeningPort !== null,
          error: service.error,
          tools: service.toolSummaries(),
        },
      ],
      places: await this.agents.mcpPlaces(),
      external: await this.externalMcpStatus(),
      cli: await this.cliCommand(),
    }
  }

  private handlers(): Handlers {
    const { agents, sessions, projects, artifacts, routines, memory } = this
    return {
      'agents.list': () => agents.list(),
      'agents.check': ({ agentId }) => agents.check(agentId),
      'agents.reloadEnvironment': async () => {
        const result = await agents.reloadEnvironment()
        // A tool installed since the last probe shows up without a restart.
        if (this.git) await this.gitCall((g) => g.reloadTools())
        void this.proxyHealth.onSettingsChanged().catch(() => {})
        return result
      },
      'agents.detectedPrograms': async () => {
        await agents.check()
        return agents.userPrograms()
      },
      'agents.environment': () => this.env.info(),
      'proxy.status': () => this.proxyHealth.status(),
      'proxy.test': (params) => this.proxyHealth.testProxy(params),
      'agents.authenticate': ({ agentId, methodId }, ctx) =>
        agents.authenticate(agentId, methodId, {
          device: ctx.device !== null,
          openLink: (url) =>
            this.hub.send([ctx.portId], { type: 'agents.signInLink', agentId, url }),
        }),
      'agents.cancelSignIn': ({ agentId }) => agents.cancelSignIn(agentId),
      'agents.startAgyLogin': ({ agentId }) => agents.startAntigravityLogin(agentId),
      'agents.finishAgyLogin': ({ agentId, code }) => agents.finishAntigravityLogin(agentId, code),
      'agents.cancelAgyLogin': ({ agentId }) => agents.cancelAntigravityLogin(agentId),
      'agents.probeAgyFolder': ({ folder }) => agents.probeAntigravityFolder(folder),
      'agents.logout': ({ agentId }) => agents.logout(agentId),
      'agents.clearCredentials': ({ agentId }) => agents.clearCredentials(agentId),
      'agents.checkSharedAccount': async ({ agentId, accept }) => ({
        account: await agents.checkSharedAccount(agentId, accept),
      }),
      'agents.providerAction': (input) => agents.providerAction(input),
      'agents.retry': ({ agentId }) => agents.retry(agentId),
      'agents.reinstall': ({ agentId }) => agents.reinstall(agentId),
      'agents.checkUpdates': () => agents.checkUpdates(),
      'agents.skipUpdate': ({ agentId }) => agents.skipUpdate(agentId),
      'agents.unskipUpdate': ({ agentId }) => agents.unskipUpdate(agentId),
      'agents.update': async ({ agentId }) => {
        await agents.update(agentId)
        void agents.refreshStaleConfigOptions()
      },
      'agents.updateCli': async ({ agentId }) => {
        await agents.updateCli(agentId)
        void agents.refreshStaleConfigOptions()
      },
      'agents.setApiKey': ({ agentId, ...input }) => agents.setApiKey(agentId, input),
      'agents.clearApiKey': ({ agentId }) => agents.clearApiKey(agentId),
      'agents.install': ({ agentId, method }) => agents.install(agentId, method),
      'agents.uninstall': ({ agentId, removeProgram }) =>
        agents.uninstall(agentId, removeProgram === true),
      'agents.installOffer': ({ agentId }) => agents.installOffer(agentId),
      'agents.cancelTask': ({ agentId }) => agents.cancelTask(agentId),
      'agents.readOptions': async ({ agentId, projectPath }) => {
        const entry = this.agentOptions.get(agentId)
        const folder =
          projectPath === null
            ? null
            : await projects.resolveDirectory(projectPath).catch(() => null)
        // A provisional entry lacks the agent's defaults and its mode, which a switch to it shows.
        if (
          entry &&
          !entry.provisional &&
          Date.now() - entry.observedAt < OPTIONS_FRESH_MS &&
          !(await agents.hasStaleConfigOptions(agentId, folder ?? undefined))
        ) {
          return
        }
        await agents.readOptions(agentId, folder ?? undefined)
      },
      'agents.readFirstOptions': async ({ agentId }) => {
        if (this.agentOptions.known(agentId) && !(await agents.hasStaleConfigOptions(agentId))) {
          return
        }
        await agents.readFirstOptions(agentId)
      },
      'agents.refreshOptions': async ({ agentId }) => {
        const result = await agents.refreshOptions(agentId)
        if (result === 'read') await sessions.refreshAgentModels(agentId)
        return result
      },
      'agents.refreshLimits': ({ agentId, force }) => agents.refreshLimits(agentId, { force }),
      'agents.spendReset': ({ agentId, creditId, requestId }) =>
        agents.spendReset(agentId, creditId, requestId),
      'agents.details': ({ agentId }) => agents.details(agentId),
      'agents.claudeSettings': ({ agentId }) =>
        agents.claudeSettings(agentId, listedModels(this.agentOptions.get(agentId)?.config)),
      'agents.setClaudeSetting': ({ agentId, change }) => agents.setClaudeSetting(agentId, change),
      'agents.autoCompact': ({ agentId }) =>
        agents.autoCompact(agentId, this.agentOptions.get(agentId)?.config, () =>
          this.appServer(agentId),
        ),
      'agents.setAutoCompact': ({ agentId, change }) =>
        agents.setAutoCompact(agentId, change, () => this.appServer(agentId)),
      'agents.codebuddySettings': ({ agentId }) => agents.codebuddySettings(agentId),
      'agents.setCodebuddySite': ({ agentId, change }) => agents.setCodebuddySite(agentId, change),
      'agents.refreshAccount': ({ agentId, force, afterSignIn }) =>
        agents.refreshAccount(agentId, { force, afterSignIn }),
      'agents.options': () => {
        void agents.refreshStaleConfigOptions()
        const kept = this.agentOptions.list().map((entry) => entry.agentId)
        const ids = new Set([...kept, ...this.agents.statuses().map((status) => status.id)])
        return [...ids].flatMap((agentId) => this.optionsShown(agentId) ?? [])
      },
      'agents.pinModel': ({ agentId, model, pinned }) =>
        this.agentOptions.pin(agentId, model, pinned),
      'agents.setPinnedModels': ({ agentId, models, reorder }) =>
        reorder
          ? this.agentOptions.reorderPinned(agentId, models)
          : this.agentOptions.setPinned(agentId, models),
      'agents.lightAgents': () => ({ agents: this.sessions.lightAgents() }),
      'agents.draftReport': (params) => this.draftReport(params),
      'mcp.status': () => this.mcpStatus(),
      'market.catalog': ({ refresh, cached }) =>
        this.marketCatalog.catalog(refresh === true, cached === true),
      'market.search': ({ query }) => this.marketCatalog.search(query),
      'market.keys': () => keyState(this.settings.marketplace.mcp, this.marketKeys),
      'market.discoverMcp': () => this.mcpDiscovery.scan(),
      'market.dismissMcpNotice': ({ id }) => this.mcpDiscovery.dismiss(id),
      'market.importMcp': ({ choices }) => this.installMcp(this.mcpDiscovery.prepare(choices)),
      'market.mcpTerminal': () => this.mcpTerminal.rows(),
      'market.mcpTerminalPlan': async ({ target }) => {
        await this.ensureBackupKey()
        return this.mcpTerminalCall(() => this.mcpTerminal.plan(target))
      },
      'market.mcpTerminalOn': async ({ target, planId }) => {
        await this.ensureBackupKey()
        await this.mcpTerminalCall(() => this.mcpTerminal.turnOn(target, planId))
      },
      'market.mcpTerminalOffPlan': ({ target }) =>
        this.mcpTerminalCall(() => this.mcpTerminal.offPlan(target)),
      'market.mcpTerminalOff': ({ target }) =>
        this.mcpTerminalCall(() => this.mcpTerminal.turnOff(target)),
      'market.mcpTerminalDrift': ({ target }) =>
        this.mcpTerminalCall(() => this.mcpTerminal.drifts(target)),
      'market.mcpTerminalResolve': ({ target, choices }) =>
        this.mcpTerminalCall(() => this.mcpTerminal.resolve(target, choices)),
      'market.mcpTerminalBackups': ({ target }) =>
        this.mcpTerminalCall(() => this.mcpTerminal.backups(target)),
      'market.mcpTerminalRestore': ({ target, backupId }) =>
        this.mcpTerminalCall(() => this.mcpTerminal.restore(target, backupId)),
      'market.previewMcp': ({ text }, { portId }) => this.previewMcp(text, portId),
      'market.addMcp': ({ choices }, { portId }) => this.addMcp(choices, portId),
      'market.checkMcp': ({ serverId }) => {
        const server = this.settings.marketplace.mcp.find(({ id }) => id === serverId)
        if (!server) throw new HostError('not_found', 'This MCP server is no longer installed.')
        void this.checkMcpServer(server, this.marketKeys.get(server.id) ?? new Map())
      },
      'market.mcpChecks': () => Object.fromEntries(this.mcpCheckStates),
      'market.connect': ({ serverId, openOnHost }) =>
        this.marketConnections.connect(
          serverId,
          openOnHost === undefined ? undefined : { openOnHost },
        ),
      'market.openConnect': ({ loginId }) => this.marketConnections.openConnect(loginId),
      'market.detectSignIn': async ({ url, headers }) => ({
        oauth: await this.marketConnections.detect(
          url,
          Object.fromEntries(headers.map((header) => [header.name, header.value])),
        ),
      }),
      'market.cancelConnect': ({ loginId }) => this.marketConnections.cancel(loginId),
      'market.disconnect': ({ serverId }) => this.marketConnections.disconnect(serverId),
      'market.connections': () => this.marketConnections.view(),
      'market.mcpInsight': ({ serverId }) => this.mcpInsight(serverId),
      'market.mcpInstances': ({ serverId }) => this.mcpRouter.instancesOf(serverId),
      'market.mcpCalls': async (query) => ({ calls: await this.mcpCalls.list(query) }),
      'market.mcpLogs': ({ serverId }) => this.mcpLogs().filter((log) => log.serverId === serverId),
      'market.answerMcpChange': ({ sessionId, entryId, decision }, { device }) =>
        this.sessions.answerMcp(sessionId, entryId, decision, fromDevice(device)),
      'market.undoMcpChange': ({ sessionId, entryId }) => this.undoMcp(sessionId, entryId),
      'market.answerExtensionChange': ({ sessionId, entryId, decision }, { device }) =>
        this.sessions.answerExtension(sessionId, entryId, decision, fromDevice(device)),
      'market.undoExtensionChange': ({ sessionId, entryId }) =>
        this.undoExtension(sessionId, entryId),
      'market.mcpToolChanges': () =>
        this.settings.marketplace.mcp.flatMap(
          (server) => this.mcpToolChanges.changes(server.id, toolGuard(server)) ?? [],
        ),
      'market.mcpToolDiff': ({ serverId }, { device }) =>
        this.mcpToolChanges.show(serverId, device?.id ?? THIS_COMPUTER),
      'market.acceptMcpTools': ({ serverId, names, shown }, { device }) => {
        if (!this.routedServers().some((server) => server.id === serverId)) {
          throw new HostError('not_found', 'This MCP server is no longer installed.')
        }
        const saw = shown
          ? new Map(shown.map((tool) => [tool.name, tool.digest]))
          : this.mcpToolChanges.shownTo(device?.id ?? THIS_COMPUTER, serverId)
        if (this.mcpToolChanges.accept(serverId, names, saw) === 'not-shown') {
          throw new HostError('conflict', t('hostError.mcpToolsChangedAgain'))
        }
      },
      'market.mcpStop': async ({ serverId, instance }) => {
        if (!(await this.mcpRouter.stopInstance(serverId, instance))) {
          throw new HostError('not_found', 'The server has no such instance')
        }
      },
      'market.ownPlugins': ({ refresh }) => this.ownPlugins.plugins(refresh === true),
      'market.skills': ({ refresh, cached }) =>
        this.marketSkills.skills(refresh === true, cached === true),
      'market.skillRepository': ({ id, refresh }) =>
        this.marketSkills.repository(id, refresh === true),
      'market.addSkill': ({ source }) => this.marketSkills.add(source, this.saveSkill),
      'market.cancelAddSkill': ({ id }) => this.marketSkills.cancelAdd(id),
      'market.skillFiles': (params) => this.marketSkills.skillFiles(params),
      'market.reloadSkill': ({ id }) => this.marketSkills.reloadSkill(id, this.saveSkill),
      'market.localSkillSources': ({ ids }) => this.marketSkills.localSources(ids),
      'market.syncLocalSkills': async ({ items }) => ({
        results: await this.marketSkills.syncLocalSkills(items, this.saveSkill),
      }),
      'market.previewLocalSkill': ({ path: folder }) => this.marketSkills.previewLocalSkill(folder),
      'market.importExternalSkill': (params) =>
        this.marketSkills.importExternalSkill(params, this.saveSkill),
      'market.checkSkillUpdates': ({ ids }) => this.marketSkills.checkSkillUpdates(ids),
      'market.skillUsage': async () => {
        const [usage, recentUpdates] = await Promise.all([
          this.skillUsage.snapshot(this.settings.marketplace.skills),
          this.marketSkills.recentUpdates(),
        ])
        return { ...usage, recentUpdates }
      },
      'market.restoreSkill': async ({ id }) => {
        const restored = await this.marketSkills.restoreRemoved(id)
        await this.settingsCall({
          kind: 'change',
          patch: { marketplace: { skillsEdit: { put: [restored] } } },
        })
        return restored
      },
      'market.rollBackSkill': ({ id }) => this.marketSkills.rollBackSkill(id, this.saveSkill),
      'market.builtinSkills': () => this.marketSkills.builtinSkills(),
      'market.skillTerminal': () => this.skillTerminal.rows(),
      'market.setSkillTerminal': async ({ agentId, on }) => {
        const rows = await this.skillTerminal.setEnabled(agentId, on)
        return rows
      },
      'market.commandsAndRoles': async () => {
        const [commands, roles] = await Promise.all([
          this.commands.listDetailed(),
          this.roles.listDetailed(),
        ])
        return {
          commands,
          roles,
          commandsDir: this.commands.userDir,
          rolesDir: this.roles.userDir,
        }
      },
      'settings.answerChange': ({ sessionId, entryId, decision }, { device }) =>
        this.sessions.answerSettings(sessionId, entryId, decision, fromDevice(device)),
      'settings.undoChange': ({ sessionId, entryId }) => this.undoSettings(sessionId, entryId),
      'genui.saveState': ({ sessionId, entryId, state }) =>
        this.sessions.saveGenUiState(sessionId, entryId, state),
      'genui.submit': (params, { portId, device }) =>
        this.sessions.submitGenUi(params, portId, fromDevice(device)),
      'genui.dismiss': ({ sessionId, entryId }, { device }) =>
        this.sessions.dismissGenUi(sessionId, entryId, fromDevice(device)),
      'genui.promote': ({ sessionId, entryId, state }) =>
        this.promoteGenUi(sessionId, entryId, state),
      'decisions.answer': (params, { portId, device }) =>
        this.sessions.answerDecision(params, portId, fromDevice(device)),
      'decisions.undo': ({ sessionId, entryId }, { portId, device }) =>
        this.sessions.undoDecision(sessionId, entryId, portId, fromDevice(device)),
      'agentInbox.list': (params) => this.agentInbox.read(params),
      'agentInbox.answer': (params, { portId, device }) =>
        this.answerAgentInbox(params, portId, fromDevice(device)),
      'agentInbox.markRead': ({ id, unread }) => ({
        item: this.agentInbox.markRead(id, unread ?? false),
      }),
      'agentInbox.markAllRead': () => ({ count: this.agentInbox.markAllRead() }),
      'agentInbox.later': ({ id, until }) => ({ item: this.agentInbox.later(id, until) }),
      'agentInbox.reopen': ({ id }) => ({ item: this.agentInbox.reopen(id) }),
      'agentInbox.archive': ({ id }) => ({ item: this.agentInbox.archive(id) }),
      'reminders.list': (_, { device }) => this.reminders.list(device?.id ?? null),
      'reminders.set': (params) => this.reminders.set(params),
      'reminders.cancel': (params) => this.reminders.cancel(params),
      'reminders.complete': (params) => this.reminders.complete(params),
      'reminders.lastReply': (params) => this.reminders.lastReply(params),
      'reminders.undo': (params) => this.reminders.undo(params),
      'agentInbox.archiveReports': (params) => ({
        count: this.agentInbox.archiveReports(params),
      }),
      'market.answerPublish': ({ sessionId, entryId, ...answer }, { device }) =>
        this.sessions.answerMarket(
          sessionId,
          entryId,
          answer,
          (handle) => this.setPublisher(handle),
          fromDevice(device),
        ),
      'market.publishDrafts': async () => {
        await this.publishDrafts.ready
        return { drafts: this.publishDrafts.list() }
      },
      // Saved as the publisher types, so Published is not told: its list reads drafts on its own.
      'market.saveDraftEdits': ({ path: folder, listingId, manifest, edits }) =>
        this.publishDrafts.saveEdits(folder, listingId, manifest, edits),
      'market.discardPublishDraft': async ({ id }) => {
        await this.publishDrafts.remove(id)
        this.hub.broadcast({ type: 'market.publishedChanged' })
      },
      'market.account': () => ({ account: this.marketAccount }),
      'market.published': async () => {
        await this.publishDrafts.ready
        return this.marketTools.published()
      },
      'market.setPublisher': ({ handle }) => this.marketTools.renamePublisher(handle),
      'market.updateListing': ({ id, change }) => this.marketTools.updateListing(id, change),
      'market.writeListingText': ({ id, locale, text }) =>
        this.marketTools.writeListingText(id, locale, text),
      'market.uploadScreenshot': ({ id, type, data }) =>
        this.marketTools.uploadScreenshot(id, type, data),
      'market.screenshot': ({ shot }) => this.marketIcons.waited(shot, 'preview'),
      'market.withdrawVersion': ({ id, version }) => this.marketTools.withdrawVersion(id, version),
      'market.deleteListing': ({ id }) => this.marketTools.deleteListing(id),
      'market.versionFiles': ({ id, version }) => this.marketTools.versionFiles(id, version),
      'market.checkFolder': async ({ path: folder, draftId }) => {
        await this.publishDrafts.ready
        if (folder.toLowerCase().endsWith('.zip')) {
          const stagedDir = await this.publishStaging.stageLocalZipFile(folder)
          try {
            const plan = await this.marketTools.checkFolder(stagedDir, draftId ?? null)
            const keep =
              Boolean(plan.ask) ||
              Boolean(plan.convertible) ||
              Boolean(plan.candidates && plan.candidates.length > 0)
            if (!keep) {
              await this.publishStaging.discard(stagedDir)
              return { ...plan, sourceLabel: path.basename(folder) }
            }
            return { ...plan, stagedPath: stagedDir, sourceLabel: path.basename(folder) }
          } catch (error) {
            await this.publishStaging.discard(stagedDir)
            throw error
          }
        }
        const github = this.publishStaging.githubOf(folder)
        return this.marketTools.checkFolder(folder, draftId ?? null, github)
      },
      'market.inspectGithub': ({ url }) => inspectGithubToAdd(url, this.options.appVersion),
      'market.inspectLocal': ({ path: target }) => this.marketSkills.inspectLocal(target),
      'market.releaseLocal': ({ path: folder }) => this.marketSkills.releaseLocal(folder),
      'market.installGithubTheme': async ({ url, use }) => {
        const { files, github } = await extractGithubThemeFiles(url)
        const res = await this.themeCall({
          kind: 'installGithub',
          files,
          github,
          use: use !== false,
        })
        if (res.kind !== 'installGithub') {
          throw new HostError('unavailable', 'Unexpected theme install response.')
        }
        return res.result
      },
      'market.installLocalTheme': async ({ path: targetPath, use }) => {
        const res = await this.themeCall({
          kind: 'installLocal',
          path: targetPath,
          use: use !== false,
        })
        if (res.kind !== 'installLocal') {
          throw new HostError('unavailable', 'Unexpected theme install response.')
        }
        return res.result
      },
      'market.localThemes': async () => {
        const res = await this.themeCall({ kind: 'list' })
        if (res.kind !== 'list') {
          throw new HostError('unavailable', 'Unexpected theme list response.')
        }
        const themes: LocalThemePublishCandidate[] = res.themes
          .filter(
            (item): item is HostThemeSummary & { path: string } =>
              (item.source === 'file' || item.source === 'github') &&
              typeof item.path === 'string' &&
              item.path.length > 0,
          )
          .map((item) => ({
            id: item.id,
            name: item.name,
            version: item.version ?? null,
            format: item.format === 1 ? 1 : 2,
            optionsCount: item.optionsCount ?? 0,
            hasCss: item.hasCss === true,
            path: item.path,
            ...(item.github ? { github: item.github } : {}),
            ...(item.swatch ? { swatch: item.swatch } : {}),
          }))
        return { themes }
      },
      'market.checkGithubPublish': async (request) => {
        await this.publishDrafts.ready
        return this.githubPublish.plan(request)
      },
      'market.githubAccess': ({ repository }) => this.marketTools.githubAccess(repository, true),
      'market.claimListing': ({ id }) => this.marketTools.claimListing(id),
      'market.createSourceDraft': ({ id }) => this.marketTools.createSourceDraft(id),
      'market.checkSourceDraft': async ({ id, draft: draftId }) => {
        await this.publishDrafts.ready
        const found = await this.marketTools.sourceDraft(id, draftId)
        const { repository, folder, follow, draft } = found
        const release = draft.tag ? `/releases/tag/${encodeURIComponent(draft.tag)}` : ''
        return this.githubPublish.plan(
          {
            url: `https://github.com/${repository}${release}`,
            subpath: folder,
            follow: draft.tag ? 'release' : follow,
            ...(draft.commit ? { commit: draft.commit } : {}),
          },
          { listing: id, id: draftId },
        )
      },
      'market.dismissSourceDraft': ({ id, draft }) =>
        this.marketTools.dismissSourceDraft(id, draft),
      'market.unpinField': ({ id, path: field }) => this.marketTools.unpinField(id, field),
      'market.checkZipPublish': async ({ fileName, dataBase64 }) => {
        await this.publishDrafts.ready
        const stagedDir = await this.publishStaging.stageZipBuffer(
          Buffer.from(dataBase64, 'base64'),
        )
        try {
          const plan = await this.marketTools.checkFolder(stagedDir, null)
          const keep =
            Boolean(plan.ask) ||
            Boolean(plan.convertible) ||
            Boolean(plan.candidates && plan.candidates.length > 0)
          if (!keep) {
            await this.publishStaging.discard(stagedDir)
            return { ...plan, sourceLabel: fileName }
          }
          return { ...plan, stagedPath: stagedDir, sourceLabel: fileName }
        } catch (error) {
          await this.publishStaging.discard(stagedDir)
          throw error
        }
      },
      'market.discardPublishStaging': async ({ path: targetPath }) => {
        await this.publishStaging.discard(targetPath)
      },
      'market.writeListing': (params) => this.writeListingText(params),
      'market.convertFolder': ({ path: folder }) => this.pluginConverter.folder(folder),
      'market.convertListing': ({ id }) => this.pluginConverter.listing(id),
      'market.publishFolder': async ({
        path: folder,
        draftId,
        visibility,
        notes,
        handle,
        listing,
      }) => {
        await this.publishDrafts.ready
        // A first publish sets the publisher name before anything is uploaded, as the card does.
        if (handle !== undefined) await this.setPublisher(handle)
        const staged = this.publishStaging.isStagedPath(folder)
        const result = await this.marketTools.publishFolder(folder, {
          draftId: draftId ?? null,
          visibility: visibility ?? null,
          notes: notes ?? null,
          listing: listing ?? null,
          ...(staged ? { ephemeral: true, github: this.publishStaging.githubOf(folder) } : {}),
        })
        if (staged) await this.publishStaging.discard(folder)
        return result
      },
      'market.community': ({ refresh, ...query }) =>
        this.marketCommunity.directory(query, refresh === true),
      'market.communityListing': ({ id }) => this.marketCommunity.listing(id),
      'market.sharedListing': ({ address }) => this.marketCommunity.shared(address),
      'market.communityNeeds': ({ id }) => this.marketCommunity.needs(id),
      'market.communityFeatured': ({ refresh }) => this.marketCommunity.featured(refresh === true),
      'market.communityWorkflow': ({ id }) => this.marketCommunity.workflow(id),
      'market.communityInstalled': ({ refresh }) =>
        this.marketCommunity.installed(refresh === true),
      'market.addCommunityWorkflow': ({ id, approve }) =>
        this.marketCommunity.installWorkflow(id, approve ? { approve: true } : undefined),
      'market.reportCommunity': (report) =>
        this.marketCommunity.report({ kind: 'report', ...report }),
      'market.translateListing': (params) => this.translateListing(params),
      'market.bundlePrepare': ({ id }) => this.marketBundles.prepare(id),
      'market.bundlePrepareLocal': ({ path: filePath }) =>
        this.marketBundles.prepareLocal(filePath),
      'market.bundleCommit': ({ token, values }) => this.marketBundles.commit(token, values),
      'market.bundleCancel': ({ token }) => this.marketBundles.cancel(token),
      'mcp.retry': async () => {
        await this.artifactService.start()
        await this.syncExternalMcp()
        await this.writeConnect()
        return this.mcpStatus()
      },
      'mcp.rotateExternalToken': async () => {
        this.externalMcpToken = await rotateExternalMcpToken(this.options.userDataPath)
        const external = resolveExternalMcpSettings(this.settings.mcp.kettu.external)
        await this.artifactService.configureExternal(external, this.externalMcpToken)
        this.sendServicePorts()
        return this.mcpStatus()
      },
      'agents.listSessions': ({ agentId, projectPath, cursor, allFolders }) =>
        sessions.listImportable(agentId, projectPath, cursor ?? null, allFolders === true),
      'projects.list': () => {
        void projects.refreshMissing()
        return projects.listScanned()
      },
      'projects.add': ({ path, asNew }) => projects.add(path, { asNew }),
      'projects.update': ({
        path,
        name,
        folders,
        icon,
        ignoreRepositories,
        scripts,
        groupId,
        folderLink,
      }) =>
        projects.update(projects.matchPrimary(path), {
          ...(name !== undefined ? { name } : {}),
          ...(folders !== undefined ? { folders } : {}),
          ...(icon !== undefined ? { icon } : {}),
          ...(ignoreRepositories !== undefined ? { ignoreRepositories } : {}),
          ...(scripts !== undefined ? { scripts } : {}),
          ...(groupId !== undefined ? { groupId } : {}),
          ...(folderLink !== undefined
            ? { checkNewFolder: (canonical) => this.checkLinkedFolder(folderLink, canonical) }
            : {}),
        }),
      'projects.rescan': ({ path }) => projects.rescan(projects.matchPrimary(path)),
      'projects.detectIcons': ({ path }) => projects.detectIcons(projects.matchPrimary(path)),
      'projects.deepScan': ({ path, scanId }) =>
        projects.deepScan(projects.matchPrimary(path), {
          ...(scanId !== undefined ? { scanId } : {}),
          onProgress: (progress) => this.broadcast({ type: 'projects.deepScanProgress', progress }),
        }),
      'projects.cancelDeepScan': ({ path, scanId }) =>
        projects.cancelDeepScan(projects.matchPrimary(path), scanId),
      'projects.addRepository': ({ path, repositoryPath }) =>
        projects.addRepository(projects.matchPrimary(path), repositoryPath),
      ...this.folderChange.handlers(mcpId),
      'projects.remove': async ({ path }) => {
        const record = projects.matchPrimary(path)
        await sessions.removeProject(record.path, record.folders)
        await this.dropProject(record)
      },
      'projects.archive': async ({ path }) => {
        const record = projects.matchPrimary(path)
        await sessions.archiveProject(record.path, record.folders)
        return projects.archive(record)
      },
      'projects.unarchive': ({ path }) => projects.unarchive(projects.matchPrimary(path)),
      'projects.touch': ({ path }) => projects.touch(projects.match(path)),
      'projects.pin': ({ path, pinned, scope }) =>
        path === null
          ? projects.pinNoProject(pinned, scope)
          : projects.pin(projects.matchPrimary(path), pinned, scope),
      'projects.pinGroup': ({ id, pinned }) => projects.pinGroup(id, pinned),
      'projects.move': ({ path, before, groupId }) =>
        projects.move(
          projects.matchPrimary(path),
          before === null ? null : projects.matchPrimary(before),
          groupId,
        ),
      'projects.groups': () => projects.listGroups(),
      'projects.createGroup': ({ name }) => projects.createGroup(name),
      'projects.renameGroup': ({ id, name }) => projects.renameGroup(id, name),
      'projects.deleteGroup': ({ id }) => projects.deleteGroup(id),
      'projects.reorderGroups': ({ ids }) => projects.reorderGroups(ids),
      'projects.setPinnedOrder': ({ order }) => projects.setPinnedProjectOrder(order),
      'projects.setPinnedProjectSort': ({ sort, order }) =>
        projects.setPinnedProjectSort(sort, order),
      'projects.setPinnedBotOrder': ({ order }) => projects.setPinnedBotOrder(order),
      'projects.followMoves': ({ moves }) => projects.followMoves(moves),
      'projects.setSessionSort': ({ path, pinned, sort, order }) => {
        if (pinned) {
          projects.setPinnedSessionSort(sort, order)
          return
        }
        if (sort === 'pin') {
          throw invalidParams('pin sort is only valid for the pinned group')
        }
        if (path === null || path === undefined) {
          projects.setNoProjectSessionSort(sort, order)
          return
        }
        projects.setSessionSort(projects.matchPrimary(path), sort, order)
      },
      'projects.noProject': () => projects.noProject(),
      'projects.worktreeSettings': ({ path }) =>
        projects.worktreeSettings(projects.match(path).path),
      'projects.setWorktreeSettings': ({ path, settings }) =>
        projects.setWorktreeSettings(projects.match(path).path, settings),
      'projects.updateWorktreeSettings': ({ path, changes }) =>
        projects.updateWorktreeSettings(projects.match(path).path, changes),
      'projects.mcp': ({ path }) => sessions.inspectProjectMcp(projects.match(path).path),
      'paths.complete': ({ path }) =>
        completePath(path, this.options.platform, this.options.homeDir ?? os.homedir()),
      'paths.drives': () => listDrives(this.options.platform),
      'paths.places': () => listPlaces(this.options.platform, this.options.homeDir ?? os.homedir()),
      'paths.mkdir': ({ parent, name }) =>
        createDirectory(parent, name, this.options.platform, this.options.homeDir ?? os.homedir()),
      'sessions.list': ({ projectPath, since, excludeArchived }) => {
        const listOptions = excludeArchived === true ? { excludeArchived: true } : undefined
        return since !== undefined
          ? sessions.listDelta(since, projectPath, listOptions)
          : sessions.list(projectPath, listOptions)
      },
      'sessions.listArchived': (params) => sessions.listArchived(params),
      'sessions.archivedStats': () => sessions.archivedStats(),
      'sessions.summary': ({ sessionId, includeFamily }) =>
        sessions.summaryLookup(sessionId, { includeFamily: includeFamily === true }),
      'sessions.create': async (params, { portId, device }) => {
        if (
          (params.remoteStartedBy !== undefined ||
            (params.from?.hostId !== undefined && params.permissionMode != null)) &&
          !params.bot &&
          !isRanked(harnessOf(params.agentId)) &&
          params.options
        ) {
          const ceiling: ModeRank = params.permissionMode
            ? workflowPermissionRank(params.permissionMode)
            : 1
          if (ceiling < FULL_ACCESS_RANK) {
            const modeOptionIds = new Set<string>(['mode'])
            const cached = this.agentOptions.get(params.agentId)
            for (const opt of cached?.config ?? []) {
              if (opt.category === 'mode') modeOptionIds.add(opt.id)
            }
            for (const id of modeOptionIds) {
              const raw = params.options[id]
              if (typeof raw === 'string' && !unrankedModeAllowed(raw, ceiling)) {
                throw new HostError(
                  'restricted',
                  `${this.agents.name(params.agentId)} mode ${raw} exceeds the remote caller's permission ceiling.`,
                )
              }
            }
          }
        }
        // A worktree is made with git, which is found as the agents find it.
        if (
          params.worktree ||
          params.bot ||
          (params.projectPath !== null &&
            (params.remoteStartedBy !== undefined || params.from !== undefined))
        ) {
          await this.env.ready()
        }
        if (params.prompt) this.shareSurfaces(null, params.prompt)
        // Work a Bot sends from another computer records that computer as its home.
        const bot = params.bot && device ? { ...params.bot, homeHostId: device.id } : params.bot
        const from =
          params.bot && device && params.from
            ? {
                ...params.from,
                hostId: device.id,
                hostName: params.from.hostName || device.name,
              }
            : params.from
        const withHome =
          bot || from !== params.from
            ? { ...params, ...(bot ? { bot } : {}), ...(from ? { from } : {}) }
            : params
        // Not a sub-session, nor one a Bot, a workflow or another session's agent asked for.
        const own =
          params.parentId === undefined &&
          !params.bot &&
          params.from === undefined &&
          params.remoteStartedBy === undefined
        // Noted before the agent answers, so the next New session has it while this one starts.
        if (own) this.noteAgentUsed(params.agentId)
        const summary = await sessions.create(
          device ? { ...withHome, device: fromDevice(device) } : withHome,
          portId,
        )
        // A backup account may have taken it over from one at its limit.
        if (own && summary.agentId !== params.agentId) this.noteAgentUsed(summary.agentId)
        return summary
      },
      'sessions.prepare': (params, { portId }) => sessions.prepare(params, portId),
      'sessions.discard': ({ sessionId }) => sessions.discard(sessionId),
      'sessions.import': (params) => sessions.importSession(params),
      'sessions.discoverImportable': (params) => sessions.discoverImportable(params),
      'sessions.importableTitles': (params) => sessions.importableTitles(params),
      'sessions.previewImportable': (params) => sessions.previewImportable(params),
      'sessions.importBatch': (params) => sessions.importBatch(params),
      'sessions.registerImportConfigDir': (params) => this.registerImportConfigDir(params),
      'sessions.open': async ({ sessionId }, { device }) => {
        const wantsDigest = !device || device.toolDigests
        const snapshot = await sessions.open(sessionId, imagesFor(device), wantsDigest)
        return { ...digestsFor(device, snapshot), epoch: this.epoch }
      },
      'sessions.snapshot': async ({ sessionId, from }, { device }) => {
        const wantsDigest = !device || device.toolDigests
        const snapshot = await sessions.snapshot(sessionId, from, imagesFor(device), wantsDigest)
        return { ...digestsFor(device, snapshot), epoch: this.epoch }
      },
      'sessions.page': async ({ sessionId, before, from }, { device }) => {
        const wantsDigest = !device || device.toolDigests
        return digestsFor(
          device,
          await sessions.page(sessionId, before, from, imagesFor(device), wantsDigest),
        )
      },
      'sessions.pageWindow': async (
        { sessionId, before, from, entryId, alignTurn },
        { device },
      ) => {
        const wantsDigest = !device || device.toolDigests
        return digestsFor(
          device,
          await sessions.pageWindow(
            sessionId,
            before,
            {
              ...(from === undefined ? {} : { from }),
              ...(entryId === undefined ? {} : { entryId }),
              ...(alignTurn === undefined ? {} : { alignTurn }),
            },
            imagesFor(device),
            wantsDigest,
          ),
        )
      },
      'sessions.entry': ({ sessionId, entryId }, { device }) =>
        sessions.entry(sessionId, entryId, imagesFor(device)),
      'sessions.requests': async ({ sessionId }, { device }) => ({
        ...(await sessions.requests(sessionId, imagesFor(device))),
        suggestions: await this.workflowSuggestions.waitingFor(sessionId),
      }),
      'sessions.outline': ({ sessionId }) => sessions.outline(sessionId),
      'sessions.modelRequests': ({ sessionId, before }) =>
        sessions.modelRequests(sessionId, before ?? null),
      'sessions.modelRequestsOverview': ({ sessionId }) =>
        sessions.modelRequestsOverview(sessionId),
      'sessions.modelRequestRaw': ({ sessionId, raw, full }) =>
        sessions.modelRequestRaw(sessionId, raw, full === true),
      'sessions.search': ({ query, includeArchived }) =>
        sessions.search(query, { includeArchived: includeArchived === true }),
      'sessions.find': ({ sessionId, query }) => sessions.find(sessionId, query),
      'sessions.outputs': ({ sessionId }) => sessions.outputs(sessionId),
      'sessions.outlineTitles': ({ sessionId }) => sessions.outlineTitles(sessionId),
      'sessions.translateThought': (params) => this.translateThought(params),
      'sessions.watch': ({ sessionId }, { portId }) => {
        sessions.watch(sessionId, portId)
        const page = sessions.browserSession(sessionId)
        if (page) {
          const tabs = this.browserTabs.list(page, this.browserTabSource(page))
          if (tabs.length > 0)
            this.hub.send([portId], { type: 'browser.tabs', sessionId: page, tabs })
        }
      },
      'sessions.unwatch': ({ sessionId }, { portId }) => sessions.unwatch(sessionId, portId),
      'sessions.show': ({ sessionIds, focused, opened, reminders }, { portId, device }) => {
        this.reminders.shown(opened ?? sessionIds, device?.id ?? null, reminders)
        return sessions.show(sessionIds, portId, focused, opened)
      },
      'sessions.prompt': ({ sessionId, content, language, requestId }, { portId, device }) => {
        sessions.assertUserWritable(sessionId)
        this.shareSurfaces(sessionId, content)
        sessions.dropUnreadMark(sessionId)
        const send = () => sessions.prompt(sessionId, content, portId, fromDevice(device), language)
        const run = () => this.userSends.run(sessionId, send)
        return sessions.sends.onceVoid(sessionId, requestId, run)
      },
      'sessions.checkSend': async ({ scope, requestId }) => ({
        sent: await sessions.sends.ran(scope, requestId),
      }),
      'sessions.attachEarly': ({ sessionId }) => sessions.attachEarly(sessionId),
      'sessions.cancel': ({ sessionId }) => sessions.cancel(sessionId),
      'sessions.runningWork': ({ sessionIds }) => ({ sessions: sessions.runningWork(sessionIds) }),
      'sessions.usages': ({ sessionIds }) =>
        sessions.usages(sessionIds).then((list) => ({ sessions: list })),
      'sessions.idleRelease': () => this.idleRelease.readState(),
      'host.load.watch': (_, { portId }) => this.load.watch(portId),
      'host.load.unwatch': (_, { portId }) => this.load.unwatch(portId),
      'sessions.stopTask': ({ sessionId, taskId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.stopTask(sessionId, taskId)
      },
      'sessions.taskOutput': ({ sessionId, taskId }) => sessions.taskOutput(sessionId, taskId),
      'sessions.taskLog': ({ sessionId, taskId, maxBytes, beforeOffset }) =>
        sessions.taskLog(sessionId, taskId, {
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          ...(beforeOffset !== undefined ? { beforeOffset } : {}),
        }),
      'sessions.retry': async ({ sessionId, switchAgent, startOver }, { portId }) => {
        if (sessions.isBotWork(sessionId)) {
          await sessions.assertUserRetryableBotWork(sessionId)
          await this.userSends.run(sessionId, () => sessions.retryBotWork(sessionId, portId))
          return
        }
        sessions.assertUserWritable(sessionId)
        if (startOver) return sessions.startOver(sessionId, portId)
        return sessions.retry(sessionId, portId, switchAgent)
      },
      'sessions.cancelContinue': ({ sessionId }) => sessions.cancelContinue(sessionId),
      'sessions.resumeInterrupted': ({ sessionId }, { portId, device }) => {
        sessions.assertUserWritable(sessionId)
        return this.userSends.run(sessionId, () =>
          sessions.resumeInterrupted(sessionId, portId, fromDevice(device)),
        )
      },
      'sessions.dismissInterrupted': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.dismissInterrupted(sessionId)
      },
      'sessions.dismissNotice': ({ sessionId, entryId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.dismissNotice(sessionId, entryId)
      },
      'sessions.rewind': ({ sessionId, entryId, draft }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.rewind(sessionId, entryId, draft)
      },
      'sessions.putBack': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.putBack(sessionId)
      },
      'sessions.previewUndoTurn': ({ sessionId, toolIds }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.previewUndoTurn(sessionId, toolIds)
      },
      'sessions.undoTurn': async ({ sessionId, toolIds, expectedDigests }) => {
        sessions.assertUserWritable(sessionId)
        const { result, workDir } = await sessions.undoTurn(sessionId, toolIds, expectedDigests)
        if (result.status === 'applied') {
          this.fileWatches.notify(workDir)
          const canonical = await realpath(workDir).catch(() => null)
          if (canonical && canonical !== workDir) this.fileWatches.notify(canonical)
          if (this.git) {
            void this.git.status(canonical ?? workDir).catch(() => {})
          }
        }
        return result
      },
      'sessions.sideAsk': ({
        sessionId,
        question,
        quote,
        agentId,
        model,
        effort,
        fast,
        mode,
        images,
        requestId,
      }) => {
        sessions.assertUserWritable(sessionId)
        const overrides = sideOverrides({ model, effort, fast })
        sessions.dropUnreadMark(sessionId)
        return sessions.sends.onceSame(sessionId, requestId, () =>
          sessions.sideAsk(
            sessionId,
            question,
            quote ?? null,
            agentId ?? null,
            mode ?? 'queue',
            images,
            overrides,
          ),
        )
      },
      'sessions.sideUnqueue': ({ sessionId, itemId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.sideUnqueue(sessionId, itemId)
      },
      'sessions.sideSteer': ({ sessionId, itemId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.sideSteer(sessionId, itemId)
      },
      'sessions.sideStop': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.sideStop(sessionId)
      },
      'sessions.sideClear': ({ sessionId, undo }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.sideClear(sessionId, undo === true)
      },
      'sessions.sideAgents': ({ sessionId }) => ({ agents: sessions.sideAgents(sessionId) }),
      'sessions.fork': ({ sessionId, entryId, worktree }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.fork(sessionId, entryId, worktree)
      },
      'sessions.branches': ({ sessionId }) => sessions.branches(sessionId),
      'sessions.switchBranch': ({ sessionId, branchId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.switchBranch(sessionId, branchId)
      },
      'worktrees.inspect': ({ sessionId }) =>
        this.gitCall(() => sessions.inspectWorktree(sessionId)),
      'worktrees.remove': ({ sessionId, branch, expected }) => {
        sessions.assertUserWritable(sessionId)
        sessions.assertNotExternalWorktree(sessionId)
        return this.gitCall(() => sessions.removeWorktree(sessionId, branch, expected))
      },
      'worktrees.retrySetup': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.retryWorktreeSetup(sessionId)
      },
      'worktrees.skipSetup': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.skipWorktreeSetup(sessionId)
      },
      'worktrees.setupLog': ({ sessionId, from }) => sessions.worktreeSetupLog(sessionId, from),
      'worktrees.addRepository': ({ sessionId, repositoryPath, base }) => {
        sessions.assertUserWritable(sessionId)
        sessions.assertNotExternalWorktree(sessionId)
        return this.gitCall(async () => {
          const worktree = await sessions.addWorktreeRepository(sessionId, repositoryPath, base)
          this.sendFolders()
          return worktree
        })
      },
      'sessions.switchAgent': async ({ requestId, ...params }, { portId, device }) => {
        sessions.assertUserWritable(params.sessionId)
        this.shareSurfaces(params.sessionId, params.content)
        const send = () => sessions.switchAgent(params, portId, fromDevice(device))
        const run = () => this.userSends.run(params.sessionId, send)
        await sessions.sends.onceVoid(params.sessionId, requestId, run)
        if (sessions.isOwnSession(params.sessionId)) this.noteAgentUsed(params.agentId)
      },
      'sessions.delegateAgents': ({ sessionId }) =>
        sessions.delegateAgents(sessionId, this.agents.statuses(), (agentId, callerId) =>
          this.agents.defaultMode(agentId, sessions.workFolder(callerId)),
        ),
      'sessions.delegate': async ({ requestId, ...params }, { device }) => {
        sessions.assertUserWritable(params.sessionId)
        const send = async () => {
          const child = await sessions.delegate(params, this.agents.statuses(), fromDevice(device))
          this.shareSurfaces(child.id, params.content)
          return child
        }
        const again = (childId: string | null) => sessions.summary(childId!)
        return sessions.sends.onceFor(params.sessionId, requestId, send, again, ({ id }) => id)
      },
      'sessions.recordRemoteDelegation': (params) => sessions.recordRemoteDelegation(params),
      'sessions.toolCatalog': async ({ agentId, limits }): Promise<RemoteAgentCatalog> => {
        const listed = this.agents
          .statuses()
          .filter((status) => agentId === undefined || status.id === agentId)
          .flatMap((status) => {
            const state = toolAgentStatus(status)
            return state ? [{ status, state }] : []
          })
        for (const { status, state } of listed) {
          if (state !== 'ready') continue
          if (status.officialDisabled === true || status.signIn === 'required') continue
          const missing =
            (agentId !== undefined ||
              status.harnessId === 'cursor' ||
              status.harnessId === 'hermes' ||
              status.harnessId === 'zcode') &&
            !this.agentOptions.withConfig(status.id)
          const stale = !missing && (await this.agents.hasStaleConfigOptions(status.id))
          if (missing || stale) {
            await this.agents.readFirstOptions(status.id).catch(() => {})
          }
        }
        const agents = listed.map(({ status, state }) => {
          const cached = this.toolAgentOptions(status.id)
          const offer = offered(cached)
          const effortOptionId = offeredEffortOptionId(cached)
          const unranked = unrankedModesOf(cached)
          const tierMeta = offeredServiceTierMeta(cached)
          return {
            id: status.id,
            name: status.name,
            harnessId: status.harnessId,
            harnessName: status.harnessName,
            status: state,
            offersFullAccess: this.agents.offersFullAccess(status.id),
            ...(status.harnessId === 'pi'
              ? { permissionModes: piPermissionModesEnabled(this.settings) }
              : {}),
            ...(startModeIn(this.settings, status.id) !== undefined
              ? { startMode: startModeIn(this.settings, status.id) }
              : {}),
            ...(unranked ? { modes: unranked.modes } : {}),
            models: offer.models,
            efforts: offer.efforts,
            ...(effortOptionId ? { effortOptionId } : {}),
            ...(tierMeta
              ? {
                  serviceTiers: tierMeta.tiers,
                  serviceTierOptionId: tierMeta.optionId,
                  serviceTierOptionType: tierMeta.type,
                }
              : {}),
          }
        })
        const roles = (await this.roles.list()).map((role) => ({
          id: role.ref,
          name: role.title,
          description: role.description,
          ...role.suggests,
        }))
        return {
          agents,
          roles,
          ...(limits ? { limits: agentLimitWindows(this.agents.cachedUsageLimits(agentId)) } : {}),
        }
      },
      'sessions.toolInspect': ({ sessionId }) => sessions.toolInspectSession(sessionId),
      'sessions.recordStepPaths': ({ sessionId }) => sessions.recordStepPaths(sessionId),
      'sessions.checkStepPaths': ({ sessionId, allowedPaths }) =>
        sessions.checkStepPaths(sessionId, allowedPaths),
      'sessions.toolHistory': async ({ sessionId }): Promise<{ turns: RemoteHistoryTurn[] }> => {
        const rawTurns = await sessions.historyTurns(sessionId)
        const turns: RemoteHistoryTurn[] = rawTurns.map((turn) => {
          const agentName = this.agents.name(turn.agentId)
          return {
            number: turn.number,
            agentId: turn.agentId,
            agentName,
            text: formatHistoryTurn(turn, agentName, 24 * 1024),
          }
        })
        return { turns }
      },
      'sessions.toolSend': ({ sessionId, text, from, now, requestId }, { device }) => {
        const sender = from?.bot ? fromThere(from, device) : from
        const send = () => sessions.sendFromTool(sessionId, text, sender, now === true)
        return sessions.sends.onceSame(sessionId, requestId, send)
      },
      'sessions.botSend': ({ sessionId, text, from, now, requestId }, { device }) => {
        const options = now !== undefined ? { now } : undefined
        const send = () => sessions.sendFromBot(sessionId, text, fromThere(from, device), options)
        return sessions.sends.onceSame(sessionId, requestId, send)
      },
      'sessions.setBotWorkVisibility': ({ sessionId, visibility }) => {
        sessions.setBotWorkVisibility(sessionId, visibility)
      },
      'sessions.toolStop': ({ sessionId, cascade }) =>
        stopForPairedHost(
          { sessions, dispatcher: this.dispatcher, bots: this.bots },
          sessionId,
          cascade !== false,
        ),
      'sessions.toolArchive': ({ sessionId, subSessions }) =>
        sessions.archiveFromTool(sessionId, subSessions ?? true),
      'sessions.toolRename': ({ sessionId, title }) => sessions.rename(sessionId, title),
      'sessions.toolMarkRead': ({ sessionId }) =>
        sessions.markReadFromTool(sessionId, { allowBotMain: false }),
      'sessions.toolSwitchAgent': (params, { device }) =>
        sessions.switchAgentFromTool(params.sessionId, {
          agentId: params.agentId,
          ...(params.options !== undefined ? { options: params.options } : {}),
          ...(params.mode !== undefined ? { mode: params.mode } : {}),
          ...(params.maxRank !== undefined ? { maxRank: params.maxRank } : {}),
          ...(params.summarize === true ? { summarize: true } : {}),
          ...(params.text !== undefined ? { text: params.text } : {}),
          ...(params.from !== undefined
            ? {
                from:
                  params.from.bot && device
                    ? {
                        ...params.from,
                        hostId: device.id,
                        hostName: params.from.hostName || device.name,
                      }
                    : params.from,
              }
            : {}),
          ...(params.botUserSession === true ? { botUserSession: true } : {}),
        }),
      'sessions.toolRespondPermission': async (
        { sessionId, requestId, optionId, note, answers, values },
        { device },
      ) => ({
        permissionResult: await sessions.respondFromBot(
          sessionId,
          requestId,
          answers
            ? { answers }
            : values
              ? { values }
              : { optionId: optionId!, ...(note === undefined ? {} : { note }) },
          fromDevice(device),
        ),
      }),
      'sessions.copyBotWork': async ({ sessionId }) => ({
        session: await sessions.copyBotWorkSession(sessionId),
      }),
      'sessions.botWorkDelivery': ({ sessionId, ...op }, { device }) =>
        sessions.botWorkDelivery(sessionId, op, device?.id ?? null),
      'sessions.deleteBotWork': async ({ sessionId }) => {
        await sessions.deleteBotWorkSession(sessionId)
        this.options.send({ type: 'host:media-revoke', sessionId })
      },
      'sessions.dispatchRemote': (params) =>
        dispatchOnce(sessions.sends, params, {
          dispatch: () => this.dispatcher.dispatchRemoteManual(params),
          inspect: (hostId, id) => this.dispatcher.inspectRemoteSession(hostId, id),
        }),
      'sessions.context': ({ sessionId }) => sessions.context(sessionId),
      'sessions.contextEstimates': ({ sessionId }) => sessions.contextEstimates(sessionId),
      'sessions.queue': (
        { sessionId, content, comments, commentBatch, language, requestId },
        { portId, device },
      ) => {
        sessions.assertUserWritable(sessionId)
        this.shareSurfaces(sessionId, content)
        const queueOptions =
          language !== undefined || requestId !== undefined || commentBatch !== undefined
            ? {
                ...(language !== undefined ? { language } : {}),
                ...(requestId !== undefined ? { requestId } : {}),
                ...(commentBatch !== undefined ? { commentBatch } : {}),
              }
            : undefined
        sessions.dropUnreadMark(sessionId)
        return this.userSends.run(sessionId, () =>
          sessions.queue(sessionId, content, portId, fromDevice(device), comments, queueOptions),
        )
      },
      'sessions.runCommand': (params, { portId, device }) => {
        sessions.assertUserWritable(params.sessionId)
        return this.terminalRuns.command(params, portId, device)
      },
      'sessions.runProjectScript': (params, { device }) => {
        sessions.assertUserWritable(params.sessionId)
        return this.terminalRuns.script(params, device)
      },
      'sessions.unqueue': ({ sessionId, itemId, holdForUndo, holdForEdit }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.unqueue(sessionId, itemId, holdForUndo === true, holdForEdit === true)
      },
      'sessions.restoreUnqueued': ({ sessionId, itemId }) => {
        sessions.assertUserWritable(sessionId)
        return this.userSends.run(sessionId, () => sessions.restoreUnqueued(sessionId, itemId))
      },
      'sessions.discardUnqueued': ({ sessionId, itemId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.discardUnqueued(sessionId, itemId)
      },
      'sessions.steer': ({ sessionId, itemId }) => {
        sessions.assertUserWritable(sessionId)
        return this.userSends.run(sessionId, () => sessions.steer(sessionId, itemId))
      },
      'sessions.retryEmpty': (params, { portId, device }) => {
        sessions.assertUserWritable(params.sessionId)
        sessions.dropUnreadMark(params.sessionId)
        return this.userSends.run(params.sessionId, () =>
          sessions.emptyRetry.retry(params, portId, fromDevice(device)),
        )
      },
      'sessions.sendOriginal': ({ sessionId, entryId }, { portId }) =>
        this.userSends.run(sessionId, () => sessions.sendOriginal(sessionId, entryId, portId)),
      'sessions.sendNow': ({ sessionId, itemId }) => {
        sessions.assertUserWritable(sessionId)
        return this.userSends.run(sessionId, () => sessions.sendNow(sessionId, itemId))
      },
      'sessions.resumeQueue': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        return this.userSends.run(sessionId, () => sessions.resumeQueue(sessionId))
      },
      'sessions.blob': ({ sessionId, hash }) => sessions.blob(sessionId, hash),
      'sessions.setConfigOption': ({ sessionId, optionId, value }) => {
        sessions.assertUserWritable(sessionId)
        sessions.pluginRouting.userPicked(sessionId)
        return sessions.setConfigOption(sessionId, optionId, value)
      },
      'sessions.refreshModels': ({ sessionId }) => sessions.refreshModels(sessionId),
      'sessions.applyMcp': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.applyLibrary(sessionId)
      },
      'sessions.restart': ({ sessionId, when }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.restart(sessionId, when)
      },
      'sessions.cancelRestart': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.cancelRestart(sessionId)
      },
      'sessions.dismissRestartHint': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.dismissRestartHint(sessionId)
      },
      'sessions.mcpServers': ({ sessionId }) => this.sessionMcpServers(sessionId),
      'sessions.mcpServer': ({ sessionId, serverId, action }) => {
        sessions.assertUserWritable(sessionId)
        return this.sessionMcpServer(sessionId, serverId, action)
      },
      'sessions.rename': async ({ sessionId, title }) => {
        sessions.assertUserWritable(sessionId)
        sessions.rename(sessionId, title)
        await this.bots.syncChatRenamedFromSession(sessionId, title)
      },
      'sessions.regenerateTitle': async ({ sessionId, language }) => {
        sessions.assertUserWritable(sessionId)
        const result = await sessions.regenerateTitle(sessionId, language)
        await this.bots.syncChatTitleFromSession(sessionId, result.title, 'regenerate')
        return result
      },
      'sessions.close': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.close(sessionId)
      },
      'sessions.pin': ({ sessionId, pinned, scope }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.pin(sessionId, pinned, scope)
      },
      ...sessionChangeRequests({
        sessions,
        deleted: async (sessionId) => {
          await this.bots.removeEndedRequestsForSession(null, sessionId)
          this.options.send({ type: 'host:media-revoke', sessionId })
        },
      }),
      'sessions.archiveCompletedSubsessions': ({ sessionId, includeFailed, excludeIds }) =>
        sessions.archiveCompletedSubsessions(sessionId, {
          ...(includeFailed === undefined ? {} : { includeFailed }),
          ...(excludeIds === undefined ? {} : { excludeIds }),
        }),
      'sessions.markUnread': ({ sessionId, unread }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.markUnread(sessionId, unread, true)
      },
      'sessions.dismissReference': ({ sessionId, url }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.dismissReference(sessionId, url)
      },
      'sessions.reportDrafts': ({ sessionIds }, { device }) =>
        sessions.noteDrafts(sessionIds, device?.id ?? null),
      'sessions.unreadable': ({ seen }) =>
        unreadableNotices([sessions.unreadable, ...this.bots.unreadable], seen),
      'sessions.countInactive': async ({ days }) => ({
        count: await sessions.countInactive(days * IDLE_DAY_MS),
      }),
      'sessions.removeEmpty': ({ keep }) => sessions.removeEmptyOnce(keep),
      'sessions.takeReturned': ({ sessionId }, { portId }) =>
        sessions.takeReturned(sessionId, portId),
      'routines.list': () => routines.list(),
      'routines.create': (draft) => routines.create(draft),
      'routines.update': ({ routineId, changes }) => routines.update(routineId, changes),
      'routines.delete': ({ routineId }) => routines.delete(routineId),
      'routines.deliveryTargets': ({ botId }) => this.bots.routineResults.choices(botId),
      'routines.setDelivery': async ({ routineId, to }) =>
        routines.setDelivery(routineId, to && (await this.bots.routineResults.pick(to))),
      'routines.runNow': async ({ routineId }, { portId }) => {
        const run = await routines.runNow(routineId)
        sessions.followedBrowser.workStarted(run.id, { portId })
        return run
      },
      'routines.answerChange': ({ sessionId, entryId, decision }, { device }) =>
        this.sessions.answerRoutine(sessionId, entryId, decision, fromDevice(device)),
      'routines.cancelRun': ({ runId }) => routines.cancelRun(runId),
      'routines.runs': ({ routineId, before }) => routines.runsOf(routineId, before),
      'routines.countRemoved': (params) => routines.countRemoved(params),
      'routines.markSeen': ({ routineId }) => routines.markSeen(routineId),
      'bots.list': () => this.bots.list(),
      'bots.get': ({ botId }) => this.bots.get(botId),
      'bots.chats': (params) => this.bots.pages.chats(params),
      'bots.requests': (params) => this.bots.pages.requests(params),
      'bots.keptWork': ({ botId }) => this.bots.pages.keptWork(botId),
      'bots.webhookCalls': (params) => this.bots.pages.webhookCalls(params),
      'bots.channelGroups': (params) => this.bots.pages.channelGroups(params),
      'bots.show': ({ botId, chatSessionId, opened }, { portId }) =>
        this.bots.show(botId, portId, chatSessionId ?? null, opened),
      'bots.create': (draft) => this.bots.create(draft),
      'bots.update': ({ botId, changes }) => this.bots.update(botId, changes),
      'bots.delete': ({ botId, keepSessions }) => this.bots.delete(botId, keepSessions ?? true),
      // A paired device's answer crosses the encrypted channel, which caps one message.
      'bots.export': async ({ botId }, { device }) => {
        const limit = device ? BOT_MOVE_MAX_BYTES : BOT_EXPORT_MAX_BYTES
        const { fileName, bytes } = await this.bots.export(botId, limit)
        return { fileName, bytes: toArrayBuffer(bytes) }
      },
      'bots.setPaused': ({ botId, paused }) => this.bots.setPaused(botId, paused),
      'bots.sendMain': (params, { portId, device }) =>
        this.bots.sendMain(params, { portId, device: fromDevice(device) }),
      'bots.resetMain': ({ botId }) => this.bots.resetMain(botId),
      'bots.newChat': ({ botId }) => this.bots.newChat(botId),
      'bots.prepareChat': (params, { portId }) => this.bots.prepareChat(params, portId),
      'bots.discardPrepared': (params, { portId }) => this.bots.discardPrepared(params, portId),
      'bots.listCommands': ({ botId, agentId, model }) =>
        this.bots.listCommands(botId, {
          ...(agentId !== undefined ? { agentId } : {}),
          ...(model !== undefined ? { model } : {}),
        }),
      'bots.sendChat': ({ requestId, ...params }, { portId, device }) => {
        const send = () => this.bots.sendChat(params, { portId, device: fromDevice(device) })
        const again = async (sessionId: string | null) => ({
          sessionId: sessionId!,
          bot: await this.bots.get(params.botId),
        })
        return sessions.sends.onceFor(params.botId, requestId, send, again, (r) => r.sessionId)
      },
      'bots.archiveChat': ({ botId, chatId }) => this.bots.archiveChat(botId, chatId),
      'bots.deleteChat': ({ botId, chatId }) => this.bots.deleteChat(botId, chatId),
      'bots.renameChat': ({ botId, chatId, title }) => this.bots.renameChat(botId, chatId, title),
      'bots.setDefaultChat': ({ botId, chatId }) => this.bots.setDefaultChat(botId, chatId),
      'bots.restoreChat': ({ botId, chatId }) => this.bots.restoreChat(botId, chatId),
      'bots.setChatLevel': ({ botId, chatId, level }) =>
        this.bots.setChatLevel(botId, chatId, level),
      'bots.dispatch': (params) =>
        this.bots.dispatch({
          ...params,
          source: params.sourceSessionId
            ? {
                kind: 'mention',
                sessionId: params.sourceSessionId,
                hostId: params.sourceHostId ?? null,
              }
            : { kind: 'main' },
        }),
      'bots.retryPending': ({ requestId }) => this.bots.retryPending(requestId),
      'bots.cancelRequest': ({ requestId }) => this.bots.cancelRequest(requestId),
      'bots.deliveryAction': ({ requestId, action, expected }) =>
        this.bots.deliveryAction(requestId, action, expected),
      'bots.moveRequest': ({ requestId, hostId }) => this.bots.moveRequest(requestId, hostId),
      'bots.moveToFront': ({ requestId }) => this.bots.moveToFront(requestId),
      'bots.moveHome': ({ botId, hostId }) => this.bots.moveHome(botId, hostId),
      'bots.moveIn': (bundle, { device }) => {
        // Only another computer moving its Bot here sends this, never a window of this one.
        if (!device) throw new HostError('restricted', 'A Bot moves in only from another computer.')
        return this.bots.moveIn(bundle, device.id)
      },
      'bots.archiveDone': ({ botId }) => this.bots.archiveDone(botId),
      'bots.archiveRequests': ({ requestIds }) => this.bots.archiveRequests(requestIds),
      'bots.cleanupRequests': ({ requestIds }) => this.bots.cleanupRequests(requestIds),
      'bots.unarchiveRequests': ({ requestIds }) => this.bots.unarchiveRequests(requestIds),
      'bots.deleteRequests': ({ requestIds }) => this.bots.deleteRequests(requestIds),
      'bots.answerChange': (
        { sessionId, entryId, decision, keepSessions, createdBotId },
        { device },
      ) =>
        this.sessions.answerBotChange(
          sessionId,
          entryId,
          decision,
          keepSessions,
          fromDevice(device),
          createdBotId,
        ),
      'bots.dismissIdle': ({ botIds }) => this.bots.dismissIdle(botIds),
      'bots.groups': () => this.bots.groups.list(),
      'bots.createGroup': ({ name, botIds }) => this.bots.groups.create(name, botIds),
      'bots.renameGroup': ({ id, name }) => this.bots.groups.rename(id, name),
      'bots.deleteGroup': ({ id }) => this.bots.groups.delete(id),
      'bots.reorderGroups': ({ ids }) => this.bots.groups.reorder(ids),
      'bots.setGroup': ({ botId, groupId }) => this.bots.groups.assign(botId, groupId),
      'bots.pin': ({ botId, pinned, scope }) => this.bots.groups.pinBot(botId, pinned, scope),
      'bots.pinGroup': ({ id, pinned }) => this.bots.groups.pinGroup(id, pinned),
      'bots.uploadAvatar': ({ botId, mimeType, dataBase64, crop }) =>
        this.bots.uploadAvatar(botId, mimeType, dataBase64, crop),
      'bots.applyPackAvatar': ({ botId, packId, avatarId, palette, bundle }) =>
        this.bots.applyPackAvatar(botId, packId, avatarId, palette, bundle),
      'bots.readAvatar': ({ botId, file }) => this.bots.readAvatar(botId, file),
      'avatarPacks.list': async () => ({ packs: await this.bots.avatarPacks.list() }),
      'avatarPacks.installFolder': ({ path: folderPath }) =>
        this.bots.avatarPacks.installFromFolder(folderPath),
      'avatarPacks.installMarketplace': async ({ id }) => {
        const { listing, files } = await this.marketCommunity.download(id, 'avatar-pack')
        const outcome = await this.bots.avatarPacks.installFromFiles(
          files.map((f) => ({ path: f.path, bytes: new Uint8Array(f.data) })),
          {
            kind: 'marketplace',
            listingId: listing.id,
            handle: listing.handle,
            slug: listing.slug,
            version: listing.version,
          },
          { expectedVersion: listing.version },
        )
        if (!outcome.ok) {
          throw new HostError(
            'invalid_params',
            outcome.problems[0]?.message ?? 'Invalid avatar pack package.',
          )
        }
        await this.marketCommunity.count(listing.id, listing.version, 'install')
        return { pack: outcome.pack }
      },
      'avatarPacks.remove': ({ id }) => this.bots.avatarPacks.remove(id),
      'avatarPacks.asset': async ({ packId, path: assetPath }) => {
        const dataUrl = await this.bots.avatarPacks.readAssetDataUrl(packId, assetPath)
        return dataUrl ? { dataUrl } : null
      },
      'avatarPacks.readAvatar': async ({ packId, avatarId }) => {
        const bundle = await this.bots.avatarPacks.readAvatarBundle(packId, avatarId)
        return bundle ? { bundle } : null
      },
      'avatarPacks.previewAsset': async ({ asset }) => {
        const dataUrl = await this.marketIcons.waitedAvatarAsset(asset)
        return dataUrl ? { dataUrl } : null
      },
      'bots.listTargets': async (params) => ({
        targets: await this.bots.listTargets(params?.botId, undefined, {
          allowCached: !params?.force,
        }),
      }),
      'bots.checkFolder': ({ hostId, path }) => this.bots.checkFolder({ hostId, path }),
      // The user's own @handle in a composer reaches even a private Bot.
      'bots.handoff': ({ requestId, ...params }) =>
        sessions.sends.onceSame(params.botId, requestId, () =>
          this.bots.handoff({ ...params, byUser: true }),
        ),
      'bots.detachSession': ({ sessionId }) => this.bots.detachSession(sessionId),
      'bots.copyAsMySession': ({ sessionId }) => this.bots.copyAsMySession(sessionId),
      'bots.channelsList': () => this.bots.listChannels(),
      'bots.channelConfigure': ({ channelKey, config }) =>
        this.bots.configureChannel(channelKey, config),
      'bots.grantConfirm': ({ botId, grant }) => this.bots.confirmGrant(botId, grant),
      'bots.channelBind': ({ botId, channelKey, binding }) =>
        this.bots.bindChannel(botId, channelKey, binding),
      'bots.channelTest': ({ channelKey, botId }) => this.bots.testChannel(channelKey, botId),
      'bots.channelPairStart': ({ channelKey, botId }) =>
        this.bots.startChannelPairing(channelKey, botId),
      'bots.channelConnect': ({ botId, channelKey, credentials }) =>
        this.bots.connectChannel(botId, channelKey, credentials),
      'bots.channelDisconnect': ({ botId, channelKey }) =>
        this.bots.disconnectChannel(botId, channelKey),
      'bots.channelOwnerUnbind': async ({ botId, channelKey, ownerId }) => {
        await this.bots.unbindChannelOwner(botId, channelKey, ownerId)
        return { ok: true as const }
      },
      'bots.channelGroupAnswer': async ({ botId, channelKey, chatId, join }) => {
        await this.bots.answerChannelGroup(botId, channelKey, chatId, join)
        return { ok: true as const }
      },
      'bots.channelGroupRemove': async ({ botId, channelKey, chatId }) => {
        await this.bots.removeChannelGroup(botId, channelKey, chatId)
        return { ok: true as const }
      },
      'bots.channelReplyAnswer': ({ botId, replyId, action, text }) =>
        this.bots.answerChannelReply(botId, replyId, action, text),
      'bots.webhookCreate': ({ botId, webhook }) => this.bots.createWebhook(botId, webhook),
      'bots.webhookUpdate': ({ botId, webhookId, changes }) =>
        this.bots.updateWebhook(botId, webhookId, changes),
      'bots.webhookRotate': ({ botId, webhookId }) =>
        this.bots.rotateWebhookSecret(botId, webhookId),
      'bots.webhookRemove': ({ botId, webhookId }) => this.bots.removeWebhook(botId, webhookId),
      'bots.workspaceList': ({ botId, path }) => this.bots.listWorkspace(botId, path),
      'bots.workspaceRead': ({ botId, path }, { device }) =>
        this.bots.readWorkspaceFile(botId, path, device !== null) as Promise<
          HostResult<'bots.workspaceRead'>
        >,
      'bots.workspaceClean': ({ botId, path }) => this.bots.cleanWorkspace(botId, path),
      'bots.workspaceReveal': ({ botId, path }, { device }) =>
        this.bots.revealWorkspace(botId, path, { remote: device !== null }),
      'bots.spaceList': ({ botId }) => this.bots.listSpace(botId),
      'bots.spaceAdd': ({ botId, name, bytes }) =>
        this.bots.addToSpace(botId, name, new Uint8Array(bytes)),
      'bots.memoryProposals': ({ botId }) => this.bots.listMemoryProposals(botId),
      'bots.answerMemoryProposal': ({ botId, sessionId, entryId, decision }, { device }) =>
        this.bots.answerMemoryProposal(botId, sessionId, entryId, () =>
          memoryCall(() =>
            this.sessions.answerMemory(sessionId, entryId, decision, fromDevice(device)),
          ),
        ),
      'plugins.list': async () => ({ plugins: await this.plugins.list() }),
      'plugins.inspect': ({ source }) => this.plugins.inspect(source),
      'plugins.install': async ({ token, acceptRecall, required }) => {
        const plugin = await this.plugins.install(token, acceptRecall, required)
        await this.pluginScripts.whenReady()
        return plugin
      },
      'plugins.discard': ({ token }) => this.plugins.discard(token),
      'plugins.uninstall': async ({ pluginId, undoable }) => {
        await this.plugins.uninstall(pluginId, { undoable: undoable === true })
        await this.pluginScripts.whenReady()
      },
      'plugins.restore': async ({ pluginId }) => {
        const plugin = await this.plugins.restore(pluginId)
        await this.pluginScripts.whenReady()
        const routing = this.heldRouting.get(pluginId)
        this.heldRouting.delete(pluginId)
        if (routing) {
          await this.memory
            .restoreProviders(routing.after, routing.before)
            .catch((error: unknown) =>
              writeLog(
                'warn',
                'memory',
                `Could not put back memory routing for ${pluginId}: ${(error as Error).message}`,
              ),
            )
        }
        return plugin
      },
      ...this.pluginNative.handlers,
      ...pluginChoiceHandlers(this.plugins, this.pluginDomains),
      'plugins.setSecret': ({ pluginId, key, value }) => this.setPluginSecret(pluginId, key, value),
      'plugins.checkUpdates': async ({ pluginId }) => {
        const plugins = await this.plugins.checkUpdates(pluginId)
        await this.pluginScripts.whenReady()
        return { plugins }
      },
      'plugins.applyUpdate': async ({ pluginId }) => {
        const plugin = await this.plugins.applyUpdate(pluginId)
        await this.pluginScripts.whenReady()
        return plugin
      },
      'plugins.declineUpdate': ({ pluginId }) => this.plugins.declineUpdate(pluginId),
      'plugins.restoreUpdate': ({ pluginId }) => this.plugins.restoreUpdate(pluginId),
      'plugins.rollBack': async ({ pluginId }) => {
        const plugin = await this.plugins.rollBack(pluginId)
        await this.pluginScripts.whenReady()
        return plugin
      },
      ...this.pluginInterface.handlers,
      'plugins.refs': () => ({ plugins: this.plugins.refSources() }),
      'plugins.mentionSearch': ({ pluginId, source, query, locale }) =>
        this.pluginRefs.search(pluginId, source, query, locale),
      'plugins.linkCard': ({ pluginId, link, url, locale }) =>
        this.pluginRefs.card(pluginId, link, url, locale),
      'links.preview': ({ url }) => this.webPreviews.preview(url),
      'plugins.resources': async ({ kind }) => ({ items: await this.plugins.resources(kind) }),
      'plugins.templates': async () => ({
        templates: (await this.pluginTemplates.list()).map((template) => ({
          id: template.id,
          pluginId: template.pluginId,
          name: template.id.slice(template.id.indexOf(':') + 1),
          title: template.title,
          summary: template.summary,
          type: template.type,
          files: template.files.map((file) => file.path),
        })),
      }),
      'plugins.logs': ({ pluginId }) => ({
        logs: this.pluginHost.logs(pluginId),
        limit: PLUGIN_LOG_BUFFER_LIMIT,
      }),
      'plugins.clearLogs': ({ pluginId }) => {
        this.pluginHost.clearLogs(pluginId)
      },
      'plugins.activity': async ({ pluginId }) => {
        await this.plugins.view(pluginId)
        return { entries: await this.pluginActivity.list(pluginId) }
      },
      'plugins.clearActivity': async ({ pluginId }) => {
        await this.plugins.view(pluginId)
        await this.pluginActivity.clear(pluginId)
      },
      'plugins.report': async ({ pluginId, ...report }) => {
        const [plugin, fingerprint] = await Promise.all([
          this.plugins.view(pluginId),
          this.plugins.fingerprint(pluginId),
        ])
        await this.marketCommunity.report(pluginReportCall(plugin, fingerprint, report))
      },
      'plugins.pendingProjectAdds': () => ({ asks: this.pluginProjectAdds.pendingAsks() }),
      'plugins.answerProjectAdd': ({ requestId, allow }, { portId }) =>
        this.pluginProjectAdds.answer(requestId, allow, portId),
      'commands.list': async () => ({ commands: await this.commands.list() }),
      'roles.list': async () => ({ roles: await this.roles.list() }),
      'roles.listEditable': async () => {
        const [roles, occupiedSlugs] = await Promise.all([
          this.roles.listEditable(),
          this.roles.listOccupiedUserSlugs(),
        ])
        return {
          roles,
          rolesDir: this.roles.userDir,
          occupiedSlugs,
        }
      },
      'roles.save': async (params) => ({ role: await this.roles.save(params) }),
      'roles.delete': ({ slug }) => this.roles.delete(slug),
      'workflows.list': () => this.workflowLibrary.list(),
      'workflows.read': ({ workflowId }) => this.workflowLibrary.read(workflowId),
      'workflows.add': (source) => this.workflowLibrary.add(source),
      'workflows.save': (params) => this.workflowLibrary.saveUserWorkflow(params),
      'workflows.plan': (params) => this.planWorkflow(params),
      'workflows.cancelPlan': ({ planId }) => this.cancelWorkflowPlan(planId),
      'workflows.update': ({ workflowId }) => this.workflowLibrary.update(workflowId),
      'workflows.approve': ({ workflowId, hash }) => this.workflowLibrary.approve(workflowId, hash),
      'workflows.keepMine': ({ workflowId, hash }) =>
        this.workflowLibrary.keepMine(workflowId, hash),
      'workflows.undoApprove': ({ workflowId, copyId }) =>
        this.workflowLibrary.undoApprove(workflowId, copyId),
      'workflows.remove': ({ workflowId }) => this.workflowLibrary.remove(workflowId),
      'workflows.suggestions': ({ sessionId }) => this.workflowSuggestions.forSession(sessionId),
      'workflows.suggestionFile': async ({ id }) => ({
        text: await this.workflowSuggestions.file(id),
      }),
      'workflows.answerSuggestion': async (
        { id, answer, reason, ...first },
        { device, portId },
      ) => {
        const from = fromDevice(device)
        switch (answer) {
          case 'start': {
            const { view, done } = await this.workflowSuggestions.start(
              id,
              { ...first, portId },
              from,
            )
            void done.catch((error: unknown) =>
              this.diagnostics.log(
                'warn',
                `Workflow card ${id} stopped: ${(error as Error).message}`,
              ),
            )
            return view
          }
          case 'decline':
          case 'another':
            return this.workflowSuggestions.decline(id, from, answer === 'another')
          case 'reconsider':
            return this.workflowSuggestions.reconsider(id)
          case 'save':
            return this.workflowSuggestions.save(id, from)
          case 'not_save':
            return this.workflowSuggestions.notSave(id, from)
          case 'revoke':
            return this.workflowSuggestions.revoke(id, 'user', {
              ...(reason !== undefined ? { reason } : {}),
              device: from,
            })
        }
      },
      'workflows.pin': async ({ workflowId, stepId, pick }) => {
        const entry = await this.workflowLibrary.setPin(workflowId, stepId, pick)
        this.tasks.recheck()
        return entry
      },
      'workflows.setEnabled': async ({ workflowId, enabled }) => {
        const entry = await this.workflowLibrary.setEnabled(workflowId, enabled)
        this.tasks.recheck()
        return entry
      },
      'workflows.settings': () => {
        void agents.refreshStaleConfigOptions()
        return this.workflowSettings()
      },
      'workflows.setSettings': (change) => {
        const suggested = this.workflowLibrary.suggest
        this.workflowLibrary.setSettings(change)
        if (this.workflowLibrary.suggest !== suggested) void this.ownSkillsChanged()
        this.tasks.recheck()
        return this.workflowSettings()
      },
      'tasks.list': () => this.tasks.list(),
      'tasks.get': ({ taskId }) => this.tasks.get(taskId),
      'tasks.sessions': ({ taskId }) => {
        const ids = new Set(
          this.tasks
            .get(taskId)
            .rounds.flatMap((round) => (!round.hostId && round.sessionId ? [round.sessionId] : [])),
        )
        return [...ids].flatMap((id) => (sessions.has(id) ? [sessions.summary(id)] : []))
      },
      'tasks.checkRoles': (params) => this.tasks.checkRoles(params),
      'tasks.start': ({ from, requestId, ...params }, { portId }) =>
        startTaskOnce(sessions.sends, this.tasks, requestId, async () => {
          const task = await this.tasks.start(params, from)
          sessions.followedBrowser.workStarted(task.id, { portId })
          return task
        }),
      'tasks.review': ({ taskId, roundId, approve, note }) =>
        this.tasks.review(taskId, roundId, approve, note ?? null),
      'tasks.answer': ({ taskId, roundId, outcome, note }) =>
        this.tasks.answer(taskId, roundId, outcome, note ?? null),
      'tasks.triggerInput': ({ taskId, ...rest }) => this.tasks.triggerInput(taskId, rest),
      'tasks.completeStep': ({ taskId, ...rest }) => this.tasks.completeStep(taskId, rest),
      'tasks.retriggerStep': ({ taskId, requestId, ...rest }) => {
        const send = () => this.tasks.retriggerStep(taskId, rest)
        return sessions.sends.onceFor(taskId, requestId, send, () => this.tasks.get(taskId))
      },
      'tasks.retry': ({ taskId, stepId, note }) => this.tasks.retry(taskId, stepId, note ?? null),
      'tasks.clearAsking': ({ taskId, roundId }) => this.tasks.clearAsking(taskId, roundId),
      'tasks.reopenRound': ({ taskId, roundId, note }) =>
        this.tasks.reopenRound(taskId, roundId, note ?? null),
      'tasks.runLocal': ({ taskId, stepId }) => this.tasks.runLocal(taskId, stepId),
      'tasks.extendSendBackLimit': ({ taskId, stepId }) =>
        this.tasks.extendSendBackLimit(taskId, stepId),
      'tasks.extendCircuitBreaker': ({ taskId, addRounds, addDurationMinutes, unlimited, note }) =>
        this.tasks.extendCircuitBreaker(taskId, {
          ...(addRounds !== undefined ? { addRounds } : {}),
          ...(addDurationMinutes !== undefined ? { addDurationMinutes } : {}),
          ...(unlimited !== undefined ? { unlimited } : {}),
          ...(note !== undefined ? { note } : {}),
        }),
      'tasks.ignorePlanLimits': ({ taskId, stepId, note }) =>
        this.tasks.ignorePlanLimits(taskId, stepId ?? null, note ?? null),
      'tasks.setAutoPool': ({ taskId, pool }) => this.tasks.setAutoPool(taskId, pool),
      'tasks.allowSharedReview': ({ taskId, stepId }) =>
        this.tasks.allowSharedReview(taskId, stepId),
      'tasks.cancel': ({ taskId }) => this.tasks.cancel(taskId),
      'tasks.inspectWorktree': ({ taskId, lane }) => this.tasks.inspectWorktree(taskId, lane),
      'tasks.leftWorktrees': ({ taskId }) => this.tasks.leftWorktrees(taskId),
      'tasks.removeWorktree': ({ taskId, lane, expected }) =>
        this.tasks.removeWorktree(taskId, lane, expected),
      'tasks.delete': async ({ taskId }) => {
        await this.tasks.delete(taskId)
        this.projects.refreshActivity()
      },
      'tasks.note': ({ taskId, text }) => this.tasks.note(taskId, text),
      'tasks.pin': ({ taskId, stepId, pick }) => this.tasks.pinStep(taskId, stepId, pick),
      'tasks.update': async ({ taskId, ...change }) => {
        const view = await this.tasks.update(taskId, change)
        if (change.archived !== undefined) this.projects.refreshActivity()
        return view
      },
      'tasks.saveWorkflow': ({ taskId }) => this.saveTaskWorkflow(taskId),
      'tasks.publishWorkflow': ({ taskId }) => this.publishTaskWorkflow(taskId),
      'sessions.removeAll': async () => {
        await sessions.removeAll()
        this.options.send({ type: 'host:media-revoke', sessionId: null })
      },
      'permissions.respond': async (
        { sessionId, requestId, optionId, note, answers, values },
        { device },
      ) => {
        const answer = answers
          ? { answers }
          : values
            ? { values }
            : { optionId: optionId!, ...(note === undefined ? {} : { note }) }
        return this.respondPermission(sessionId, requestId, answer, fromDevice(device))
      },
      'git.status': async ({ projectPath, watcher }, { portId }) => {
        const git = this.requireGit()
        const canonical = await this.gitProject(projectPath)
        await this.env.ready()
        if (!this.hub.has(portId)) return this.gitCall((g) => g.status(canonical))
        const key = pathKey(canonical, this.options.platform)
        if (this.gitRetains.add(key, canonical, portId, watcher ?? '')) {
          git.retain(canonical, portId)
        }
        return this.gitCall((g) => g.status(canonical))
      },
      'git.repositories': ({ projectPath }) =>
        this.gitProjectCall(projectPath, async (g, canonical) => {
          await this.env.ready()
          const taskFolder = sessions.worktreeByFolder(canonical)
          if (taskFolder?.worktree.repositories) {
            const owner =
              projects.find(taskFolder.record.projectOwner ?? taskFolder.record.projectPath) ?? null
            const projectRepos = owner ? await projects.repositoriesOf(owner) : []
            return g.repositories(
              taskFolder.worktree.repositories.map((entry) => {
                const matched = projectRepos.find((r) =>
                  samePath(r.path, entry.repo, this.options.platform),
                )
                return {
                  root: entry.path,
                  name: matched?.name ?? folderName(entry.repo, this.options.platform),
                  source: matched?.source ?? 'discovered',
                }
              }),
            )
          }
          const record = projects.find(canonical) ?? (await projects.matchRepository(canonical))
          if (record) {
            const repositories = await projects.repositoriesOf(record)
            return g.repositories(
              repositories
                .filter((repository) => repository.git && repository.missing !== true)
                .map(({ path, name, source }) => ({ root: path, name, source })),
            )
          }
          if (!(await isInRepository(canonical, this.options.platform))) return []
          return g.repositories([
            {
              root: canonical,
              name: folderName(canonical, this.options.platform),
              source: 'root',
            },
          ])
        }),
      'git.unwatch': async ({ projectPath, watcher }, { portId }) => {
        const git = this.requireGit()
        // The folder may be gone by now; the retained entry still knows its canonical path.
        const canonical = await projects.resolveDirectory(projectPath).catch(() => projectPath)
        const key = pathKey(canonical, this.options.platform)
        const path = this.gitRetains.remove(key, portId, watcher ?? '')
        if (path !== null) git.release(path, portId)
      },
      'git.fetch': ({ projectPath }) => this.gitProjectCall(projectPath, (g, p) => g.fetch(p)),
      'git.pull': ({ projectPath }) => this.gitProjectCall(projectPath, (g, p) => g.pull(p)),
      'git.push': ({ projectPath, remote, branch, tags }) =>
        this.gitProjectCall(projectPath, (g, p) => g.push(p, { remote, branch, tags })),
      'git.pushTags': ({ projectPath, remote, branch }) =>
        this.gitProjectCall(projectPath, (g, p) => g.pushTags(p, remote, branch)),
      'git.publish': ({ projectPath, name, visibility }) =>
        this.gitProjectCall(projectPath, (g, p) => g.publish(p, name, visibility)),
      'git.createPullRequest': ({ projectPath, title, body, base, draft }) =>
        this.gitProjectCall(projectPath, (g, p) =>
          g.createPullRequest(p, { title, body, base, draft }),
        ),
      'git.mergeOptions': ({ projectPath, url }) =>
        this.gitProjectCall(projectPath, (g, p) => g.mergeOptions(p, url)),
      'git.mergePullRequest': ({ projectPath, ...request }, { portId }) => {
        if (!this.hub.isUserPort(portId)) {
          throw new HostError('forbidden', t('git.merge.notUser'))
        }
        return this.gitProjectCall(projectPath, (g, p) => g.mergePullRequest(p, request))
      },
      'git.commit': ({ projectPath, oid }) =>
        this.gitProjectCall(projectPath, (g, p) => g.commit(p, oid)),
      'git.changes': ({ projectPath }) => this.gitProjectCall(projectPath, (g, p) => g.changes(p)),
      'git.commitMessage': ({ projectPath, paths }) => this.commitMessage(projectPath, paths),
      'git.pullRequestDraft': ({ projectPath, base }) => this.pullRequestDraft(projectPath, base),
      'git.incoming': ({ projectPath, from }) =>
        this.gitProjectCall(projectPath, (g, p) => g.incoming(p, from)),
      'git.fileDiff': ({ projectPath, path, oldPath, ref }) =>
        this.gitProjectCall(projectPath, (g, p) =>
          g.fileDiff(p, path, oldPath, ref, (file) => this.encodingChoice(p, file)),
        ),
      'git.diffImages': ({ projectPath, path, oldPath, ref }) =>
        this.gitProjectCall(projectPath, (g, p) => g.diffImages(p, path, oldPath, ref)),
      'git.branches': ({ projectPath }) =>
        this.gitProjectCall(projectPath, (g, p) => g.branches(p)),
      'git.graph': ({ projectPath, limit, skip, head }) =>
        this.gitProjectCall(projectPath, (g, p) => g.graph(p, { limit, skip, head })),
      'git.switchBranch': ({ projectPath, branch, create, ...options }) =>
        this.gitProjectCall(projectPath, (g, p) => g.switchBranch(p, branch, create, options)),
      'git.createBranchWorktree': ({ projectPath, ...params }) =>
        this.gitProjectCall(projectPath, (g, p) =>
          g.createBranchWorktree(p, {
            ...params,
            createWorktree: (repoRoot, branch, base) =>
              this.worktrees.create(repoRoot, {
                branch,
                base,
                singleRepository: true,
                text: branch,
              }),
          }),
        ),
      'git.publishBranch': ({ projectPath, remote, tags }) =>
        this.gitProjectCall(projectPath, (g, p) => g.publishBranch(p, remote, tags)),
      'git.commitChanges': ({ projectPath, message, paths }) =>
        this.gitProjectCall(projectPath, (g, p) => g.commitChanges(p, message, paths)),
      'git.init': ({ projectPath }) =>
        this.gitProjectCall(projectPath, async (g, p) => {
          const done = await g.init(p)
          const record = this.projects.find(p)
          if (record) void this.projects.rescan(record).catch(() => {})
          return done
        }),
      'git.discardChanges': ({ projectPath, paths, entries }) =>
        this.gitProjectCall(projectPath, (g, p) => g.discardChanges(p, entries ?? paths ?? [])),
      'git.stashes': ({ projectPath }) => this.gitProjectCall(projectPath, (g, p) => g.stashes(p)),
      'git.stashPush': ({ projectPath, message, includeUntracked }) =>
        this.gitProjectCall(projectPath, (g, p) => g.stashPush(p, { message, includeUntracked })),
      'git.stashApply': ({ projectPath, ref, oid }) =>
        this.gitProjectCall(projectPath, (g, p) => g.stashApply(p, ref, oid)),
      'git.stashPop': ({ projectPath, ref, oid }) =>
        this.gitProjectCall(projectPath, (g, p) => g.stashPop(p, ref, oid)),
      'git.stashDrop': ({ projectPath, ref, oid }) =>
        this.gitProjectCall(projectPath, (g, p) => g.stashDrop(p, ref, oid)),
      'git.pullRequest': ({ url, fresh }) => this.gitCall((g) => g.pullRequest(url, fresh)),
      'git.issue': ({ url, fresh }) => this.gitCall((g) => g.issue(url, fresh)),
      'git.stack': ({ url, fresh }) => this.gitCall((g) => g.stack(url, fresh)),
      'git.searchReferences': ({ owner, repo, query }) =>
        this.gitCall((g) => g.searchReferences(owner, repo, query)),
      // Its first sweep probes gh, so it waits for the environment as every other git call does.
      'git.watchReferences': ({ urls, boardUrls, refresh }, { portId }) =>
        this.gitCall(async (g) => {
          if (this.hub.has(portId)) {
            g.watchReferences(portId, urls, boardUrls, refresh ? { refresh: true } : undefined)
          }
        }),
      'git.avatarUrl': ({ login }) => this.gitCall((g) => g.avatarUrl(login)),
      'git.currentPullRequest': ({ projectPath }) =>
        this.gitProjectCall(projectPath, (g, p) => g.currentPullRequest(p)),
      'git.tools': () => this.gitCall((g) => g.tools()),
      'autofix.toggle': async ({ projectPath, pr, enabled }) => {
        await this.env.ready()
        const existing = this.autofix.get(pr.url)
        const wantEnable = enabled ?? !this.autofix.hasActiveWatch(pr.url)
        const canonical = wantEnable
          ? await this.gitProject(projectPath)
          : await this.gitProject(projectPath).catch((error: unknown) => {
              if (
                existing &&
                samePath(path.resolve(projectPath), existing.projectPath, this.options.platform)
              ) {
                return existing.projectPath
              }
              throw error
            })
        if (wantEnable) {
          if (pr.crossRepository === true) {
            throw new HostError(
              'invalid_params',
              `Cross-repository (fork) pull request #${pr.number} is not supported by AutoFix`,
            )
          }
          const status = await this.gitCall((g) => g.status(canonical))
          const github = status.remote?.github
          if (
            !github ||
            github.owner.toLowerCase() !== pr.owner.toLowerCase() ||
            github.repo.toLowerCase() !== pr.repo.toLowerCase()
          ) {
            throw new HostError(
              'invalid_params',
              `Pull request #${pr.number} (${pr.owner}/${pr.repo}) does not match this repository's origin remote`,
            )
          }
        }
        return this.autofix.toggle({ projectPath: canonical, pr, enabled: wantEnable })
      },
      'autofix.retry': async ({ prUrl }) => {
        await this.env.ready()
        const existing = this.autofix.get(prUrl)
        if (existing) {
          await this.assertOpenFolder(existing.projectPath)
          const parsed = githubReferenceOf(prUrl)
          if (parsed?.kind === 'pull') {
            const status = await this.gitCall((g) => g.status(existing.projectPath))
            const github = status.remote?.github
            if (
              !github ||
              github.owner.toLowerCase() !== parsed.owner.toLowerCase() ||
              github.repo.toLowerCase() !== parsed.repo.toLowerCase()
            ) {
              throw new HostError(
                'invalid_params',
                `Pull request #${parsed.number} (${parsed.owner}/${parsed.repo}) does not match this repository's origin remote`,
              )
            }
          }
        }
        return this.autofix.retry({ prUrl })
      },
      'autofix.snapshot': async (params) => {
        if (!params?.projectPath) return this.autofix.snapshot()
        const canonical = await this.gitProject(params.projectPath)
        return this.autofix.snapshot(canonical)
      },
      'star.state': async () => {
        await this.env.ready()
        return this.star.state()
      },
      'star.add': async () => {
        await this.env.ready()
        return this.star.star()
      },
      'star.dismiss': () => this.star.dismiss(),
      'star.opened': () => this.star.opened(),
      'attachments.add': ({ source, thumb }) =>
        'projectPath' in source
          ? this.filesCall(source.projectPath, async (root) => {
              const found = await this.files.locate(root, source.path)
              return this.attachments.addPath(found.path, found.kind, thumb)
            })
          : 'folderPath' in source
            ? this.attachments.addFolder(source.folderPath, this.options.platform)
            : 'filePath' in source
              ? this.attachments.addFile(source.filePath, this.options.platform, thumb)
              : this.attachments.add(source, thumb),
      'attachments.read': ({ id }) => this.attachments.read(id),
      'attachments.update': ({ id, thumb, scaled }) => this.attachments.update(id, thumb, scaled),
      'attachments.remove': ({ id }) => this.attachments.remove(id),
      'attachments.held': ({ ids }) => this.attachments.held(ids),
      'files.list': ({ projectPath, known }) =>
        this.filesCall(projectPath, async (root) => {
          const list = await this.files.list(root)
          this.fileWatches.listed(root, list)
          return answerFileList(list, known)
        }),
      'files.watch': async ({ projectPath }, { portId }) => {
        const root = await projects.resolveDirectory(projectPath)
        await this.assertOpenFolder(root)
        if (this.hub.has(portId)) this.fileWatches.add(root, portId, projectPath)
      },
      'files.unwatch': async ({ projectPath }, { portId }) => {
        // The folder may be gone by now, and its watch with it.
        const root = await projects.resolveDirectory(projectPath).catch(() => projectPath)
        this.fileWatches.remove(root, portId)
      },
      'files.listFolder': ({ projectPath, path, sessionId }) =>
        this.filesReadCall(projectPath, sessionId, async (root) => {
          const list = await this.files.listFolder(root, path)
          this.fileWatches.read(root, path)
          return list
        }),
      'files.stat': ({ projectPath, path, sessionId }) =>
        this.filesReadCall(projectPath, sessionId, (root) => this.files.stat(root, path)),
      'files.statOutside': ({ projectPath, path }) =>
        this.filesCall(projectPath, () => statOutsidePath(path, this.options.platform)),
      'files.linkTarget': ({ projectPath, path }) => this.linkTarget(projectPath, path),
      'files.read': ({ projectPath, path, asText, sessionId }, { device }) =>
        this.filesReadCall(projectPath, sessionId, async (root) => {
          // A device's media is read through its remote host, never main's media scheme.
          const content = await readRemembered(
            this.fileEncodings,
            (file) => this.encodingPlace(root, file),
            (choiceOf) => this.files.read(root, path, asText, device !== null, choiceOf),
          )
          this.fileWatches.opened(root, path)
          return content
        }),
      'files.setEncoding': (params) => this.setFileEncoding(params),
      'files.search': ({ projectPath, query }) =>
        this.filesCall(projectPath, (root) => this.files.search(root, query)),
      'files.agentFolder': ({ sessionId }) => this.agentFiles.folder(sessionId),
      'files.readAgentFile': ({ sessionId, path }) => this.agentFiles.read(sessionId, path),
      'files.write': ({ projectPath, path, text, version }) =>
        this.filesCall(projectPath, (root) => this.files.write(root, path, text, version)),
      'files.create': ({ projectPath, path, kind }) =>
        this.filesCall(projectPath, (root) => this.files.create(root, path, kind)),
      'files.rename': ({ projectPath, from, to }) =>
        this.filesCall(projectPath, (root) => this.files.rename(root, from, to)),
      'files.move': ({ projectPath, paths, folder }) =>
        this.filesCall(projectPath, (root) => this.files.move(root, paths, folder)),
      'files.copy': ({ projectPath, paths, folder }) =>
        this.filesCall(projectPath, (root) => this.files.copy(root, paths, folder)),
      'files.upload': ({ projectPath, path, source, replace }) =>
        this.filesCall(projectPath, (root) =>
          this.files.upload(
            root,
            path,
            'grantId' in source
              ? { path: this.attachments.takeGrant(source.grantId).path }
              : source,
            replace === true,
          ),
        ),
      'files.delete': ({ projectPath, paths, permanently }) =>
        this.filesCall(projectPath, (root) => this.files.delete(root, paths, permanently === true)),
      'files.preview': ({ sessionId, path }) => this.htmlPreviews.url(sessionId, path),
      'fs.roots': () => this.hostFs.roots(),
      'fs.listDir': ({ path, includeHidden, limit }) =>
        this.hostFs.listDir({
          path,
          ...(includeHidden === undefined ? {} : { includeHidden }),
          ...(limit === undefined ? {} : { limit }),
        }),
      'fs.stat': ({ path }) => this.hostFs.stat(path),
      'fs.read': ({ path, asText }, { device }) =>
        this.hostFs.read(path, asText === true, device !== null),
      'fs.write': ({ path, text, version }) => this.hostFs.write(path, text, version),
      'fs.mkdir': ({ path }) => this.hostFs.mkdir(path),
      'fs.rename': ({ from, to }) => this.hostFs.rename(from, to),
      'fs.delete': ({ paths, permanently }) => this.hostFs.delete(paths, permanently === true),
      'media.open': async ({ projectPath, path, sessionId }) => {
        const root = await projects.resolveDirectory(projectPath)
        await this.assertReadableFolder(root, sessionId)
        return this.media.open(root, path, sessionId)
      },
      'media.authorize': async ({ projectPath, path, sessionId, grantSessionId }, { device }) => {
        // A window has the media scheme; only a device's remote host streams from the path.
        if (!device) {
          throw new HostError('forbidden', 'Only a paired device may call "media.authorize"')
        }
        const root = await projects.resolveDirectory(projectPath)
        await this.assertReadableFolder(root, grantSessionId ?? sessionId)
        return this.media.authorize(root, path, sessionId ?? null)
      },
      'usage.summary': ({ dayStarts, from, to, scope, clock, model, project }) =>
        this.usage.summary(
          dayStarts,
          from,
          to,
          scope,
          clock,
          model === undefined && project === undefined ? undefined : { model, project },
        ),
      'usage.total': ({ from, to }) => this.usage.total(from, to),
      'usage.status': () => this.usage.status(),
      'usage.sync': () => this.usage.sync(),
      'usage.reimport': ({ agentId }) => this.usage.reimport(agentId),
      'usage.clearRecord': () => this.usage.clearRecord(),
      'usage.externalQuotas': () => this.externalQuotas.snapshot(),
      'usage.refreshExternalQuotas': (params) => this.externalQuotas.refresh(params ?? undefined),
      'artifacts.list': async ({ deleted, types }, { device }) => {
        const [list, synced, office] = await Promise.all([
          artifacts.list({ deleted: deleted ?? false }),
          this.artifactProjectFiles.all(),
          this.artifactProjectFiles.allOffice(),
        ])
        return list.map((artifact) => ({
          ...forCaller(artifact, device, types),
          scratch: this.scratch.contains(artifact.project),
          projectFile: synced.get(artifact.id) ?? null,
          officeFile: office.get(artifact.id) ?? null,
        }))
      },
      'artifacts.hidden': () => artifacts.hiddenIds(),
      'artifacts.read': async ({ id, version, types }, { device }) => {
        const [read, strict] = await Promise.all([
          artifacts.read(id, version === undefined ? {} : { version }),
          artifacts.isStrict(id),
        ])
        return {
          title: read.artifact.title,
          version: read.version.version,
          // A typed artifact's page is its type's viewer, which has no text of its own, and a
          // canvas document need not have an entry page.
          html:
            read.type || !read.files.some((f) => f.path === ARTIFACT_ENTRY)
              ? ''
              : await artifacts.entryText(read),
          type: forCaller(read, device, types).type,
          strict,
          seen: read.artifact.seen,
          files: read.files.map((file) => ({
            path: file.path,
            size: file.size,
            type: artifactFileType(file.path),
            hash: file.hash,
          })),
        }
      },
      'artifacts.file': async ({ id, version, path }) => {
        const found = await artifacts.read(id, { version })
        const file = found.files.find((f) => f.path === path)
        if (!file) throw new HostError('not_found', t('hostError.noArtifactFile', { path }))
        return {
          type: artifactFileType(path),
          bytes: toArrayBuffer(await artifacts.bytes(found, file)),
        }
      },
      'artifacts.content': async ({ id, version }, { device }) => {
        // A window has main's protocol; only a device's remote host serves the files from disk.
        if (!device) {
          throw new HostError('forbidden', 'Only a paired device may call "artifacts.content"')
        }
        return artifacts.content(id, version)
      },
      'artifacts.versions': async ({ id }) => (await artifacts.versions(id)).map(versionSummary),
      'artifacts.changes': async ({ id, from, to, types }, { device }) => ({
        changes: changesFor(await artifacts.changes(id, from, to), device, types),
      }),
      'artifacts.rename': ({ id, title }) => artifacts.rename(id, title),
      'artifacts.saveToProject': async ({ id, version, path: file, sync, replace }) => ({
        path: await this.artifactProjectFiles.save({ id, version, file, sync, replace }),
      }),
      'artifacts.stopSync': async ({ id }) => {
        await artifacts.reaches(id)
        await this.artifactProjectFiles.stop(id)
      },
      'artifacts.openOfficeFile': ({ projectPath, path: file, sync }) =>
        this.openOfficeFile(projectPath, file, sync),
      'artifacts.officeSummary': ({ projectPath, path: file }) =>
        this.officeFileSummary(projectPath, file),
      'artifacts.saveBack': async ({ id, version, sync, ask, replace }) => {
        await artifacts.reaches(id)
        return {
          path: await this.artifactProjectFiles.saveBack({
            id,
            version,
            ...(sync !== undefined && { sync }),
            ...(ask !== undefined && { ask }),
            ...(replace !== undefined && { replace }),
          }),
        }
      },
      'artifacts.delete': async ({ id, permanently }) => {
        if (permanently) await artifacts.erase(id)
        else await artifacts.delete(id)
      },
      'artifacts.undelete': ({ id }) => artifacts.undelete(id),
      'artifacts.restoreVersion': ({ id, version, baseVersion }) =>
        artifacts.restore({ id, version, baseVersion, author: null }),
      'artifacts.watch': async ({ id }, { portId }) => {
        await artifacts.watch(id, portId)
        // Opening a typed artifact moves its content to a newer format, as a new version.
        void upgradeContent(artifacts, this.artifactTypes, id, (level, message) =>
          this.diagnostics.log(level, message),
        ).catch(() => {})
      },
      'artifacts.export': async ({ id, version, format, sheet, results, diagrams }) => {
        const found = await artifacts.read(id, { version })
        try {
          const files = await exportVersion(artifacts, found, format, sheet, results, diagrams)
          return {
            title: found.artifact.title,
            files: files.map((file) => ({ path: file.path, bytes: toArrayBuffer(file.bytes) })),
          }
        } catch (error) {
          if (error instanceof ExportError) throw invalidParams(error.message)
          throw error
        }
      },
      'artifacts.embeddedDiagrams': async ({ id, version }) => {
        const found = await artifacts.get(id, version === undefined ? {} : { version })
        return resolveEmbeddedDiagrams(artifacts, found)
      },
      'artifacts.createDiagram': ({ fromId, title, starter, locale }) =>
        createDiagramArtifact(artifacts, fromId, title, starter, locale),
      'artifacts.unwatch': ({ id }, { portId }) => artifacts.unwatch(id, portId),
      'artifacts.comments': ({ id }) => artifacts.threads(id),
      'artifacts.comment': ({ id, anchor, body }) =>
        artifacts.addThread(id, { anchor, body, author: { person: OWNER, session: null } }),
      'artifacts.reply': ({ id, threadId, body }) =>
        artifacts.reply(id, threadId, { body, author: { person: OWNER, session: null } }),
      'artifacts.resolve': ({ id, threadId, resolved }) =>
        artifacts.resolve(id, threadId, resolved),
      'artifacts.deleteComment': ({ id, threadId }) => artifacts.deleteThread(id, threadId),
      'artifacts.deleteCommentMessage': ({ id, threadId, commentN }) =>
        artifacts.deleteComment(id, threadId, commentN),
      'artifacts.repin': ({ id, threadId, anchor }) => artifacts.repin(id, threadId, anchor),
      'artifacts.markSent': ({ id, threadIds, sessionId, sentComments }) =>
        artifacts.markSent(id, threadIds, sessionId, sentComments),
      'artifacts.commentBatches': ({ id }) => artifacts.commentBatches(id),
      'artifacts.startCommentBatch': (params) => artifacts.startCommentBatch(params),
      'artifacts.stopCommentBatch': ({ id, batchId }) => artifacts.stopCommentBatch(id, batchId),
      'artifacts.reconcileCommentBatch': ({ id, batchId, requestId }) =>
        artifacts.reconcileCommentBatch(id, batchId, requestId),
      'artifacts.dismissCommentBatch': ({ id, batchId }) =>
        artifacts.dismissCommentBatch(id, batchId),
      'artifacts.editCommentMessage': ({ id, threadId, commentN, body }) =>
        artifacts.editComment(id, threadId, commentN, body),
      'artifacts.editElement': ({ style, text, ...edit }) =>
        artifacts.editElement({ ...edit, change: { style, text } }),
      'artifacts.view': ({ id, page }, { portId }) => artifacts.view(id, portId, page),
      'artifacts.seen': async ({ id, version }) => ({ seen: await artifacts.see(id, version) }),
      'artifacts.position': async ({ id }, { portId }) => {
        await artifacts.reaches(id)
        return this.artifactPositions.get(this.hub.deviceOf(portId)?.id ?? LOCAL_DEVICE, id)
      },
      'artifacts.keepPosition': async ({ id, position }, { portId }) => {
        await artifacts.reaches(id)
        await this.artifactPositions.keep(
          this.hub.deviceOf(portId)?.id ?? LOCAL_DEVICE,
          id,
          position,
        )
      },
      'artifacts.setParams': (params) => artifacts.setParams(params),
      ...unsavedHandlers(artifacts, this.artifactTypes),
      'artifacts.runtime': ({ artifactId, message, stream }, { portId, device }) => {
        // A window's frames reach the runtime through main; only a device's remote host relays.
        if (!device) {
          throw new HostError('forbidden', 'Only a paired device may call "artifacts.runtime"')
        }
        return this.runtimeRequests.fromPort(portId, artifactId, message, stream, (answer) => {
          if (stream !== undefined) {
            this.hub.send([portId], { type: 'artifacts.runtime', stream, answer })
          }
        })
      },
      'artifacts.consent': ({ requestId, allow }, { portId }) =>
        this.consents.answer(requestId, allow, portId),
      'artifacts.consents': () => this.consents.list(),
      'artifacts.revokeConsent': ({ id }) => this.consents.revoke(id),
      'browser.answer': ({ callId, answer }, ctx) => {
        browserApp(ctx)
        if (!this.deviceBrowser.answer(ctx.portId, callId, answer)) {
          throw new HostError('not_found', 'This port was sent no such browser call')
        }
      },
      'browser.waiting': ({ callId, waiting }, ctx) => {
        browserApp(ctx)
        if (this.deviceBrowser.owns(ctx.portId, callId)) {
          this.artifactService.browserWaiting(callId, waiting)
        }
      },
      'browser.origin': ({ sessionId, requestId, origin }, ctx) => {
        browserApp(ctx)
        // Only the app the session's calls go to asks for its page.
        const page = sessions.browserSession(sessionId) ?? sessionId
        const target = this.browserTurns.targetOf(page) ?? this.resolveBrowserTarget(page)
        if (target.kind !== 'device' || target.portId !== ctx.portId) {
          throw new HostError('forbidden', 'This port does not drive the session’s browser')
        }
        sessions.browserOriginAsked(sessionId, requestId, origin, ctx.portId)
      },
      'browser.originSettled': ({ requestId, decision }, ctx) => {
        browserApp(ctx)
        sessions.browserOriginSettled(requestId, decision, ctx.portId, fromDevice(ctx.device))
      },
      'browser.handedBack': ({ sessionId, durationMs }, ctx) => {
        browserApp(ctx)
        const target = this.browserTurns.targetOf(sessionId)
        if (target?.kind !== 'device' || target.portId !== ctx.portId) {
          throw new HostError('forbidden', 'This port does not drive the session’s browser')
        }
        sessions.controlHandedBack(sessionId, 'browser', durationMs)
      },
      'browser.askSettled': ({ sessionId, outcome }, ctx) => {
        browserApp(ctx)
        const target = this.browserTurns.targetOf(sessionId)
        if (target?.kind !== 'device' || target.portId !== ctx.portId) {
          throw new HostError('forbidden', 'This port does not drive the session’s browser')
        }
        this.browserAskAnswered(sessionId, outcome)
      },
      'browser.tabs': ({ sessionId }) => {
        const page = sessions.browserSession(sessionId)
        return {
          tabs: page ? this.browserTabs.list(page, this.browserTabSource(page)) : [],
        }
      },
      'browser.reportTabs': ({ sessionId, tabs }, ctx) => {
        browserApp(ctx)
        this.reportBrowserTabs(ctx.portId, sessionId, tabs)
      },
      'browser.bind': ({ sessionId }, ctx) => {
        browserApp(ctx)
        const page = sessions.browserSession(sessionId)
        if (!page || !ctx.device?.browser) return
        this.browserRoutes.bind(page, {
          kind: 'device',
          deviceId: ctx.device.id,
          portId: ctx.portId,
        })
      },
      // 允许在普通会话与 Bot 工作会话中回应控制步骤交接，避免 bot_work 触发浏览器人工登录时被误拦。
      'control.answerAsk': ({ sessionId, entryId, outcome }, { device }) => {
        sessions.answerControlAsk(sessionId, entryId, outcome, fromDevice(device))
        if ((this.browserAsksInFlight.get(sessionId) ?? 0) === 0) {
          this.browserAskAnsweredPending.add(sessionId)
        }
        const page = sessions.browserSession(sessionId) ?? sessionId
        const target = this.browserTurns.targetOf(page) ?? this.resolveBrowserTarget(page)
        if (target.kind === 'main') {
          this.options.send({ type: 'host:browser-ask-answer', sessionId, outcome })
        } else if (target.kind === 'device') {
          this.hub.send([target.portId], { type: 'browser.askAnswered', sessionId, outcome })
        }
      },
      'computer.answerApp': ({ sessionId, entryId, decision }, { device }) => {
        const requestId = sessions.answerComputerApp(
          sessionId,
          entryId,
          decision,
          fromDevice(device),
        )
        if (!this.computer?.answer(requestId, decision)) {
          throw new HostError('not_found', t('session.waiting.app.gone'))
        }
      },
      'sessions.answerProjectMcp': ({ sessionId, entryId, decision }, { device }) => {
        return sessions.answerProjectMcp(sessionId, entryId, decision, fromDevice(device))
      },
      'sessions.answerProjectHooks': ({ sessionId, entryId }) => {
        sessions.answerProjectHooks(sessionId, entryId)
      },
      'sessions.allowProjectConfig': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.allowSessionProjectConfig(sessionId)
      },
      'sessions.trustGeminiFolder': ({ sessionId, optionId, value }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.trustGeminiFolder(
          sessionId,
          optionId !== undefined && value !== undefined ? { optionId, value } : undefined,
        )
      },
      'projectConfig.consents': () => sessions.listProjectConfigConsents(this.projects.list()),
      'projectConfig.allow': ({ folder }) => {
        sessions.allowProjectConfigFolder(folder)
      },
      'projectConfig.reset': ({ folder }) => {
        sessions.resetProjectConfigFolder(folder)
      },
      'sessions.answerReport': ({ sessionId, entryId, outcome }, { device }) =>
        sessions.answerReport(sessionId, entryId, outcome, fromDevice(device)),
      'sessions.answerMemory': async ({ sessionId, entryId, decision }, { device }) => {
        await memoryCall(() =>
          sessions.answerMemory(sessionId, entryId, decision, fromDevice(device)),
        )
        this.bots.dropMemoryProposal(sessionId, entryId)
      },
      'sessions.answerBotTargetAccess': (
        {
          sessionId,
          entryId,
          decision,
          projectMode,
          projectPaths,
          level,
          registerProject,
          unregisterProject,
        },
        { device },
      ) =>
        sessions.answerBotTargetAccess(
          sessionId,
          entryId,
          decision,
          projectMode,
          projectPaths,
          fromDevice(device),
          level,
          registerProject,
          unregisterProject,
        ),
      'sessions.undoMemory': ({ sessionId, entryId }) => {
        sessions.assertUserWritable(sessionId)
        return memoryCall(() => sessions.undoMemory(sessionId, entryId))
      },
      'sessions.answerBotSshAccess': ({ sessionId, entryId, decision, level }, { device }) =>
        sessions.answerBotSshAccess(sessionId, entryId, decision, level, fromDevice(device)),
      'sessions.answerSshAccess': ({ sessionId, entryId, decision, durationMinutes }, { device }) =>
        sessions.answerSshAccess(sessionId, entryId, decision, durationMinutes, fromDevice(device)),
      'sessions.answerSshExec': (
        { sessionId, entryId, decision, canary, canaryAlias },
        { device },
      ) =>
        sessions.answerSshExec(
          sessionId,
          entryId,
          decision,
          canary,
          canaryAlias,
          fromDevice(device),
        ),
      'sessions.answerSshRollout': ({ sessionId, entryId, decision }, { device }) =>
        sessions.answerSshRollout(sessionId, entryId, decision, fromDevice(device)),
      'ssh.listLeases': (params) => this.sshTools.leases.listActive(params?.sessionId),
      'ssh.revokeLease': (params) => {
        if (!params.all && !params.leaseId) {
          throw invalidParams('leaseId or all: true is required')
        }
        return { revoked: this.sshTools.revokeLeasesFromUi(params) }
      },
      'ssh.listForwards': (params) => this.sshTools.portForwards.list(params?.sessionId),
      'ssh.stopForward': ({ id, sessionId, all }) => ({
        stopped: this.sshTools.stopForwardsFromUi({ id, sessionId, all }),
      }),
      'ssh.probeServers': async ({ serverIds, signIn }, ctx) => {
        const snap = this.sshVault
        const targets = serverIds
          .map((id) => snap.servers.find((s) => s.id === id))
          .filter((s): s is NonNullable<typeof s> => Boolean(s))
        const results = await this.sshTools.pool.probeServers(
          targets,
          snap.servers,
          snap.credentials,
          this.sshSecrets,
          signIn ? this.sshSignIns.forPort(ctx.portId) : undefined,
        )
        if (results.length > 0) {
          this.options.send({ type: 'host:ssh-probe-results', results })
        }
        return results
      },
      'ssh.probeDraft': async (params, ctx) => {
        this.sshDraftProbes.get(params.requestId)?.abort()
        const controller = new AbortController()
        this.sshDraftProbes.set(params.requestId, controller)
        try {
          const snap = this.sshVault
          return await probeSshDraft(params, {
            servers: snap.servers,
            credentials: snap.credentials,
            secrets: this.sshSecrets,
            signal: controller.signal,
            signIn: params.signIn ? this.sshSignIns.forPort(ctx.portId) : undefined,
            dataPath: this.options.userDataPath,
          })
        } finally {
          if (this.sshDraftProbes.get(params.requestId) === controller) {
            this.sshDraftProbes.delete(params.requestId)
          }
        }
      },
      'ssh.cancelDraftProbe': ({ requestId }) => {
        this.sshDraftProbes.get(requestId)?.abort()
        this.sshDraftProbes.delete(requestId)
      },
      'ssh.claimSignIn': ({ askId }, { portId }) => ({
        taken: this.hub.isUserPort(portId) && this.sshSignIns.claim(portId, askId),
      }),
      'ssh.answerSignIn': ({ askId, round, answers }, { portId }) => ({
        accepted: this.sshSignIns.answer(portId, askId, round, answers),
      }),
      'ssh.listKeyFiles': () => listLocalSshKeyFiles(),
      'ssh.listAgentKeys': (params) => listSshAgentKeys(params),
      'memory.overview': () => memoryCall(() => memory.overview()),
      'memory.list': ({ scope, query, offset, limit }) =>
        memoryCall(() => memory.list(scope, { query, offset, limit })),
      'memory.query': ({ scope, query, offset, limit }) =>
        memoryCall(() => memory.listPage(scope, { query, offset, limit })),
      'memory.get': ({ scope, id }) => memoryCall(() => memory.get(scope, id)),
      'memory.save': ({ scope, id, draft }) =>
        memoryCall(async () => (await memory.save(scope, id, draft, BY_USER)).entry),
      'memory.remove': ({ scope, id }) =>
        memoryCall(async () => {
          await memory.remove(scope, id, BY_USER)
        }),
      'memory.undo': ({ undo }) => memoryCall(() => memory.undo(undo)),
      'memory.moveToGlobal': ({ project, id }) =>
        memoryCall(() => memory.moveToGlobal(project, id)),
      'memory.setEnabled': ({ enabled }) =>
        memoryCall(async () => {
          const was = memory.enabled
          await memory.setEnabled(enabled)
          if (memory.enabled !== was) {
            sessions.memorySwitched()
            this.bots.markAllBotContextsDirty()
            void this.artifactService.notifyMemoryConfigChanged()
            void this.ownSkillsChanged()
          }
        }),
      'memory.setBotEnabled': ({ enabled }) =>
        memoryCall(async () => {
          const was = memory.botEnabled
          await memory.setBotEnabled(enabled)
          if (memory.botEnabled !== was) {
            sessions.memorySwitched()
            this.bots.markAllBotContextsDirty()
            void this.artifactService.notifyMemoryConfigChanged()
            void this.ownSkillsChanged()
          }
        }),
      'memory.setProviders': (providers) =>
        memoryCall(async () => {
          const updated = await memory.setProviders(providers)
          this.hub.broadcast({ type: 'plugins.changed' })
          return updated
        }),
      'memory.backendStatus': ({ backendId }) => memoryCall(() => memory.backendStatus(backendId)),
      'memory.importScan': () => memoryCall(() => memory.importScan()),
      'memory.import': ({ sources, global }) => memoryCall(() => memory.import(sources, global)),
      'computer.stop': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        this.computer?.stop(sessionId)
        this.computerRouter.control(sessionId, 'stop')
      },
      'computer.takeOver': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        this.computer?.takeOver(sessionId)
        this.computerRouter.control(sessionId, 'take-over')
      },
      'computer.handBack': ({ sessionId }) => {
        sessions.assertUserWritable(sessionId)
        this.computer?.handBack(sessionId)
        this.computerRouter.control(sessionId, 'hand-back')
      },
      'computer.show': async ({ sessionId }, { device }) => {
        // The window comes forward on this computer, for someone in front of it.
        if (device) throw new HostError('forbidden', t('hostError.showHere'))
        await this.computer?.show(sessionId)
      },
      'computer.declineSetup': ({ sessionId, entryId }, { device }) => {
        const requestId = sessions.declineComputerSetup(sessionId, entryId, fromDevice(device))
        if (!this.computer?.declineSetup(requestId)) {
          throw new HostError('not_found', t('session.waiting.setup.gone'))
        }
      },
      'computer.remoteCall': async ({ caller, tool, input }, { device }) => {
        if (!device) {
          throw new HostError(
            'forbidden',
            'computer.remoteCall is only available to paired computers.',
          )
        }
        if (isComputerScreenToolName(tool)) {
          const answer = await this.hostBridgeCall({
            kind: 'remote_desktop_agent_call',
            deviceId: device.id,
            caller,
            tool,
            input,
          })
          if (!answer.ok) {
            return {
              content: [{ type: 'text' as const, text: answer.message }],
              structuredContent: {
                code: answer.code === 'conflict' ? 'busy' : 'unavailable',
                message: answer.message,
              },
              isError: true,
              hold: null,
            }
          }
          return answer.data as RemoteComputerCallResult
        }
        if (!this.computer) {
          const message = `Computer use is not available on “${this.localHostName()}”: it runs only in the Kettu desktop app.`
          return {
            content: [{ type: 'text' as const, text: message }],
            structuredContent: { code: 'unavailable', message },
            isError: true,
            hold: null,
          }
        }
        return this.computer.callRemote(device.id, caller, tool, input)
      },
      'computer.remoteControl': async ({ sourceSessionId, action }, { device }) => {
        if (!device) {
          throw new HostError(
            'forbidden',
            'computer.remoteControl is only available to paired computers.',
          )
        }
        const windowHold = this.computer?.controlRemote(device.id, sourceSessionId, action) ?? null
        const screenAnswer = await this.hostBridgeCall({
          kind: 'remote_desktop_agent_control',
          deviceId: device.id,
          sourceSessionId,
          action,
        }).catch(() => null)
        const screenHold =
          screenAnswer?.ok && typeof screenAnswer.data === 'object' && screenAnswer.data !== null
            ? ((screenAnswer.data as { hold?: RemoteComputerHoldSnapshot | null }).hold ?? null)
            : null
        return { hold: windowHold ?? screenHold }
      },
      'fileAccess.decline': ({ sessionId, entryId }, { device }) => {
        const requestId = sessions.declineFileAccess(sessionId, entryId, fromDevice(device))
        if (!this.fileAccessTools.decline(requestId)) {
          throw new HostError('not_found', t('session.waiting.fileAccess.gone'))
        }
      },
      'fileAccess.pickFile': async (
        { sessionId, entryId, path: pickedDefault, runningSend },
        { device, portId },
      ) => {
        if (device) throw new HostError('forbidden', t('hostError.fileAccessHere'))
        const found = sessions.findFileAccessEntry(sessionId, entryId)
        if (!found) throw new HostError('not_found', t('session.waiting.fileAccess.gone'))
        const targetPath = pickedDefault ?? found.entry.paths[0] ?? ''
        const res = await this.pickAndCopyFileViaMain(sessionId, targetPath)
        if (res.error) throw new HostError('unavailable', res.error)
        if (res.cancelled || !res.copied) return { cancelled: true }
        if (found.entry.source === 'tool') {
          if (
            found.requestId === null ||
            !this.fileAccessTools.completeCopied(found.requestId, [res.copied])
          ) {
            throw new HostError('not_found', t('session.waiting.fileAccess.gone'))
          }
          return { cancelled: false, copiedPath: res.copied.copiedPath }
        }
        await sessions.completeFileAccessFallback(sessionId, entryId, {
          mode: 'copied',
          copied: [res.copied],
          runningSend,
          portId,
        })
        return { cancelled: false, copiedPath: res.copied.copiedPath }
      },
      'fileAccess.probe': async () => {
        const granted = await this.fileAccessTools.probeNow()
        return { granted }
      },
      'fileAccess.reopen': async ({ sessionId, entryId }, { device }) => {
        if (device) throw new HostError('forbidden', t('hostError.fileAccessHere'))
        const found = sessions.findFileAccessEntry(sessionId, entryId)
        if (!found) throw new HostError('not_found', t('session.waiting.fileAccess.gone'))
        const res = await this.requestFileAccessReopenViaMain({
          sessionId,
          entryId,
          paths: found.entry.paths,
          access: found.entry.access,
          source: found.entry.source,
        })
        if (!res.ok && res.error) throw new HostError('unavailable', res.error)
        return { ok: res.ok }
      },
      'fileAccess.dismissFallback': ({ sessionId, entryId }) => {
        sessions.dismissFileAccessFallback(sessionId, entryId)
      },
      'fileAccess.completeFallback': async ({ sessionId, entryId, runningSend }, { portId }) => {
        const sent = await sessions.completeFileAccessFallback(sessionId, entryId, {
          mode: 'fda',
          runningSend,
          portId,
        })
        return { sent }
      },
      'browser.answerOrigin': ({ sessionId, entryId, decision }, { device }) => {
        const { owner, requestId } = sessions.answerOrigin(
          sessionId,
          entryId,
          decision,
          fromDevice(device),
        )
        if (owner === '') {
          this.options.send({ type: 'host:browser-origin-decide', sessionId, requestId, decision })
        } else {
          this.hub.send([owner], { type: 'browser.originDecided', sessionId, requestId, decision })
        }
      },
      'devices.answerAccess': ({ sessionId, entryId, decision }, { device }) => {
        sessions.answerDeviceAccess(sessionId, entryId, decision, fromDevice(device))
      },
      'surfaces.answerAccess': ({ sessionId, entryId, decision }, { device }) => {
        sessions.answerSurfaceAccess(sessionId, entryId, decision, fromDevice(device))
      },
      'terminals.revokeAccess': ({ sessionId, terminalId }) => {
        sessions.assertUserWritable(sessionId)
        return this.revokeTerminal(sessionId, terminalId)
      },
      'devices.revokeAccess': ({ sessionId, deviceId }) => {
        sessions.assertUserWritable(sessionId)
        this.artifactService.revokeDevice(sessionId, deviceId)
        sessions.deviceAccessRevoked(sessionId, deviceId)
      },
      'devices.allowed': async () => {
        await this.deviceAccess.ready
        return { deviceIds: this.deviceAccess.list() }
      },
      'devices.forget': ({ deviceId }) => this.deviceAccess.remove(deviceId),
      'providers.list': () => this.providers.list(),
      'providers.get': ({ providerId }) => this.providers.get(providerId),
      'providers.presets': (params) => this.providers.presets(params ?? undefined),
      'providers.create': (input) => this.providers.create(input),
      'providers.update': ({ providerId, patch }) =>
        this.changeable(providerId, patch).update(providerId, patch),
      'providers.setKey': ({ providerId, apiKey }) =>
        this.changeable(providerId).setKey(providerId, apiKey),
      'providers.confirmKey': ({ providerId, endpoints }) =>
        this.providers.confirmKey(providerId, endpoints),
      'providers.clearKey': ({ providerId }) => this.changeable(providerId).clearKey(providerId),
      'providers.remove': async ({ providerId }) => {
        await this.changeable(providerId).remove(providerId)
        await this.providerReferences.removed(providerId)
      },
      'providers.test': (input) => this.providers.test(input),
      'providers.refreshBalance': ({ providerId }) => this.providers.refreshBalance(providerId),
      'providers.refreshBalances': (input) => this.providers.refreshBalances(input ?? undefined),
      'providers.syncModels': ({ providerId }) => this.providers.syncModels(providerId),
      'providers.applyModelSync': (input) => this.providers.applyModelSync(input),
      'providers.refreshModels': (input) => this.providers.refreshModels(input ?? undefined),
      'providers.discover': (input) =>
        input?.agentId
          ? this.agentProviders.discoverForAgent(input.agentId)
          : this.agentProviders.discoverAll(),
      'providers.import': async (input) => {
        const result = await this.agentProviders.importDiscoveredProvider(input)
        this.hub.broadcast({ type: 'providers.changed' })
        void this.providers
          .refreshModels({ providerIds: [result.provider.id], force: true })
          .catch(() => {})
        return { provider: result.provider, agentId: input.agentId }
      },
      'agentProviders.listAll': () => ({ ...this.agentProvidersData.agents }),
      'agentProviders.get': ({ agentId }) => this.agentProviders.getConfig(agentId),
      'agentProviders.setSelected': ({ agentId, selections }) =>
        this.agentProviders.setSelectedProviders(agentId, selections),
      'agentProviders.updateBinding': ({ agentId, binding }) =>
        this.agentProviders.updateBinding(agentId, binding),
      'protocolBridge.ensure': () =>
        this.installProtocolBridge().then(
          () => this.protocolBridgeStatus,
          () => this.protocolBridgeStatus,
        ),
      'agentProviders.disconnect': ({ agentId, providerId }) =>
        this.agentProviders.disconnectProvider(agentId, providerId),
      'agentProviders.setDefault': ({ agentId, choice }) =>
        this.agentProviders.setDefaultSelection(agentId, choice),
      'agentProviders.setOfficialDisabled': ({ agentId, disabled }) =>
        this.agentProviders.setOfficialDisabled(agentId, disabled),
      'agentProviders.discover': ({ agentId }) => this.agentProviders.discoverForAgent(agentId),
      'agentProviders.import': async (params) => {
        const result = await this.agentProviders.importDiscoveredProvider(params)
        void this.providers
          .refreshModels({ providerIds: [result.provider.id], force: true })
          .catch(() => {})
        return result
      },
      'sessions.setProvider': ({ sessionId, provider, sameProtocol }) => {
        sessions.assertUserWritable(sessionId)
        return sessions.setProvider(sessionId, provider, sameProtocol === true)
      },
      'migration.detect': () => this.migration.detect(),
      'migration.cacheStatus': () => this.migration.cacheStatus(),
      'migration.clearCache': () => this.migration.clearCache(),
      'migration.scan': (params) => this.migration.scan(params),
      'migration.cancelScan': ({ scanId }) => this.migration.cancelScan(scanId),
      'migration.inspectOffline': (params) => this.migration.inspectOffline(params),
      'migration.apply': (params) => this.migration.apply(params),
    }
  }
}
